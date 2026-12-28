/**
 * Booba's BubbleTea Communication Adapter
 * 
 * Provides an abstraction layer for communicating with BubbleTea programs.
 * Supports both WebSocket (backend-server) and WASM (pure embedding) modes.
 */

export type BoobaConnectionState = 'connecting' | 'connected' | 'disconnected' | 'reconnecting';

export interface BoobaAdapter {
    /**
     * Read output from the BubbleTea program
     * @returns Data from the program, or null if no data available
     */
    boobaRead(): string | Uint8Array | null;

    /**
     * Write input to the BubbleTea program
     * @param data User input to send
     */
    boobaWrite(data: string | Uint8Array): void;

    /**
     * Notify the BubbleTea program of a terminal resize
     * @param cols Number of columns
     * @param rows Number of rows
     * @param widthPx Optional canvas width in pixels (forwarded to PTY for kitty graphics tools)
     * @param heightPx Optional canvas height in pixels
     */
    boobaResize(cols: number, rows: number, widthPx?: number, heightPx?: number): void;

    /**
     * Set up the connection and start listening for data
     * @param onData Callback when data is received from BubbleTea
     * @param onStateChange Callback when connection state changes
     */
    connect(
        onData: (data: string | Uint8Array) => void,
        onStateChange: (state: BoobaConnectionState, message: string) => void
    ): void;

    /**
     * Disconnect and clean up resources
     */
    disconnect(): void;
}

/**
 * How often the WASM adapter polls a program that pushes, in milliseconds.
 * Output and the exit arrive by notification; this poll only catches a program
 * that died without announcing it, or a notification that never came.
 */
const PUSH_SAFETY_POLL_MS = 250;

/**
 * WASM-based adapter for pure embedding mode
 *
 * Communicates with BubbleTea via global functions the Go program registers:
 * - window.bubbletea_write(data: string): void
 * - window.bubbletea_read(): string
 * - window.bubbletea_resize(cols: number, rows: number): void
 *
 * Output is pushed when the program supports it. A program built with a booba
 * that pushes sets window.bubbletea_push to true and, after every write of
 * output, calls the function this adapter registers as window.bubbletea_notify.
 * The adapter then reads once in a microtask, which runs when the Go program
 * next yields to the browser, so a frame written in several pieces is one
 * read. With such a program the adapter polls only every 250 ms (or `pollMs`,
 * if that is longer) as a safety net. A program that does not set
 * window.bubbletea_push is polled every `pollMs`, as is one whose output a
 * safety poll finds unannounced.
 *
 * Once the Go program returns, none of them can be called again, so booba's
 * wasm package announces the exit first: window.bubbletea_exited becomes true
 * and window.bubbletea_final holds the unread output. The adapter delivers that
 * final frame, stops polling, and reports 'disconnected' with "Program exited".
 */
export class BoobaWasmAdapter implements BoobaAdapter {
    private pollInterval: number | null = null;
    private waitInterval: number | null = null;
    private onDataCallback: ((data: string | Uint8Array) => void) | null = null;
    private onStateChangeCallback: ((state: BoobaConnectionState, message: string) => void) | null = null;
    private exited = false;
    /** Whether the running poll timer is the slow one for a program that pushes. */
    private pollingForPush = false;
    /** Set once a safety poll finds output that no notification announced. */
    private pushFailed = false;
    private readQueued = false;

    /**
     * Registered as window.bubbletea_notify. The Go program calls it in the
     * middle of a write, so it only queues the read: bubbletea_read would
     * re-enter Go from here.
     */
    private readonly notify = (): void => {
        if (this.readQueued) return;
        this.readQueued = true;
        queueMicrotask(() => {
            this.readQueued = false;
            if (this.waitInterval !== null) {
                // Still waiting for the program: its first write says it is here.
                // start() queues the read.
                if (typeof (window as any).bubbletea_read === 'function') this.start();
                return;
            }
            if (this.pollInterval !== null) this.poll();
        });
    };

    /**
     * @param pollMs How often to poll a program that does not push its output,
     *   in milliseconds (default 16, ~60fps). A program that pushes is polled
     *   only as a safety net, every 250 ms or `pollMs` if that is longer.
     */
    constructor(private pollMs: number = 16) { }

    boobaRead(): string | null {
        if (this.exited) return null;
        if (typeof (window as any).bubbletea_read !== 'function') {
            console.warn('bubbletea_read not available');
            return null;
        }
        const data = (window as any).bubbletea_read();
        return data || null;
    }

    /**
     * Whether the program has returned, so that no call into it can be made.
     * A program can return inside the very call that hands it the key it quits
     * on, and the adapter acts on an exit only in its next read; input or a
     * resize that comes in between finds the exit flag here and brings that
     * read forward.
     */
    private programGone(): boolean {
        if (this.exited) return true;
        if ((window as any).bubbletea_exited !== true) return false;
        this.notify();
        return true;
    }

    boobaWrite(data: string | Uint8Array): void {
        if (this.programGone()) return;
        if (typeof (window as any).bubbletea_write !== 'function') {
            console.warn('bubbletea_write not available');
            return;
        }
        const dataStr = typeof data === 'string' ? data : new TextDecoder().decode(data);
        try {
            (window as any).bubbletea_write(dataStr);
        } catch {
            // The bridge throws once the runtime is gone. The read finds out.
            this.notify();
        }
    }

    boobaResize(cols: number, rows: number, _widthPx?: number, _heightPx?: number): void {
        if (this.programGone()) return;
        if (typeof (window as any).bubbletea_resize !== 'function') {
            console.warn('bubbletea_resize not available');
            return;
        }
        try {
            (window as any).bubbletea_resize(cols, rows);
        } catch {
            this.notify();
            return;
        }
        console.log('Sent resize to WASM:', cols, rows);
    }

    /** Stops the timers and takes back window.bubbletea_notify, unless a later adapter owns it. */
    private stop(): void {
        if (this.pollInterval !== null) {
            window.clearInterval(this.pollInterval);
            this.pollInterval = null;
        }
        if (this.waitInterval !== null) {
            window.clearInterval(this.waitInterval);
            this.waitInterval = null;
        }
        if ((window as any).bubbletea_notify === this.notify) {
            delete (window as any).bubbletea_notify;
        }
    }

    /** Called when the Go program has returned: flush its last output and end the session. */
    private handleExit(): void {
        if (this.exited) return;
        this.exited = true;
        this.stop();
        const final = (window as any).bubbletea_final;
        if (typeof final === 'string' && final.length > 0) {
            this.onDataCallback?.(final);
        }
        this.onStateChangeCallback?.('disconnected', 'Program exited');
    }

    /** Reads once and hands on what there is. Reports whether there was output. */
    private poll(): boolean {
        if ((window as any).bubbletea_exited === true) {
            this.handleExit();
            return false;
        }
        let data: string | null;
        try {
            data = this.boobaRead();
        } catch {
            // The bridge throws "Go program has already exited" once the runtime is gone.
            this.handleExit();
            return false;
        }
        if (data && data.length > 0 && this.onDataCallback) {
            this.onDataCallback(data);
            return true;
        }
        return false;
    }

    private programPushes(): boolean {
        return !this.pushFailed && (window as any).bubbletea_push === true;
    }

    private startPollTimer(): void {
        if (this.pollInterval !== null) window.clearInterval(this.pollInterval);
        this.pollingForPush = this.programPushes();
        const ms = this.pollingForPush ? Math.max(this.pollMs, PUSH_SAFETY_POLL_MS) : this.pollMs;
        this.pollInterval = window.setInterval(() => this.timedPoll(), ms);
    }

    private timedPoll(): void {
        // A browser runs the read that a notification queued before any timer.
        // Where a timer does come first (fake timers in a test), what this
        // poll finds was announced all the same.
        const announced = this.readQueued;
        const hadOutput = this.poll();
        if (this.pollInterval === null) return; // exited, or disconnected by a callback
        // Every write of a program that pushes is announced and read before a
        // timer can fire. Output found here was not, so stop relying on push.
        if (hadOutput && this.pollingForPush && !announced) this.pushFailed = true;
        // Another program may have taken over the bridge since the timer was set.
        if (this.programPushes() !== this.pollingForPush) this.startPollTimer();
    }

    /** Begins reading once the program's bridge functions exist. */
    private start(): void {
        if (this.waitInterval !== null) {
            window.clearInterval(this.waitInterval);
            this.waitInterval = null;
        }
        this.startPollTimer();
        this.onStateChangeCallback?.('connected', 'Connected');
        console.log('WASM adapter connected,', this.pollingForPush
            ? 'reading when the program notifies'
            : `polling every ${this.pollMs} ms`);
        // Read what the program wrote before this adapter was listening.
        this.notify();
    }

    connect(
        onData: (data: string | Uint8Array) => void,
        onStateChange: (state: BoobaConnectionState, message: string) => void
    ): void {
        this.stop();
        this.onDataCallback = onData;
        this.onStateChangeCallback = onStateChange;
        this.exited = false;
        this.pushFailed = false;
        // Registered before the program is looked for, so that a program that
        // starts later announces itself with its first write.
        (window as any).bubbletea_notify = this.notify;

        if (typeof (window as any).bubbletea_read === 'function') {
            this.start();
            return;
        }

        // Wait for WASM module to initialize
        let attempts = 0;
        this.waitInterval = window.setInterval(() => {
            if (typeof (window as any).bubbletea_read === 'function') {
                this.start();
                return;
            }
            attempts++;
            if (attempts > 100) { // 100 * 50ms = 5 seconds timeout
                this.stop();
                onStateChange('disconnected', 'WASM functions not available');
                console.error('WASM BubbleTea functions not found. Ensure the WASM module is loaded.');
            }
        }, 50);
    }

    disconnect(): void {
        this.stop();
        this.onDataCallback = null;
        this.onStateChangeCallback = null;
    }
}
