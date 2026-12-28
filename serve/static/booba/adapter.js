/**
 * Booba's BubbleTea Communication Adapter
 *
 * Provides an abstraction layer for communicating with BubbleTea programs.
 * Supports both WebSocket (backend-server) and WASM (pure embedding) modes.
 */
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
export class BoobaWasmAdapter {
    /**
     * @param pollMs How often to poll a program that does not push its output,
     *   in milliseconds (default 16, ~60fps). A program that pushes is polled
     *   only as a safety net, every 250 ms or `pollMs` if that is longer.
     */
    constructor(pollMs = 16) {
        this.pollMs = pollMs;
        this.pollInterval = null;
        this.waitInterval = null;
        this.onDataCallback = null;
        this.onStateChangeCallback = null;
        this.exited = false;
        /** Whether the running poll timer is the slow one for a program that pushes. */
        this.pollingForPush = false;
        /** Set once a safety poll finds output that no notification announced. */
        this.pushFailed = false;
        this.readQueued = false;
        /**
         * Registered as window.bubbletea_notify. The Go program calls it in the
         * middle of a write, so it only queues the read: bubbletea_read would
         * re-enter Go from here.
         */
        this.notify = () => {
            if (this.readQueued)
                return;
            this.readQueued = true;
            queueMicrotask(() => {
                this.readQueued = false;
                if (this.waitInterval !== null) {
                    // Still waiting for the program: its first write says it is here.
                    // start() queues the read.
                    if (typeof window.bubbletea_read === 'function')
                        this.start();
                    return;
                }
                if (this.pollInterval !== null)
                    this.poll();
            });
        };
    }
    boobaRead() {
        if (this.exited)
            return null;
        if (typeof window.bubbletea_read !== 'function') {
            console.warn('bubbletea_read not available');
            return null;
        }
        const data = window.bubbletea_read();
        return data || null;
    }
    /**
     * Whether the program has returned, so that no call into it can be made.
     * A program can return inside the very call that hands it the key it quits
     * on, and the adapter acts on an exit only in its next read; input or a
     * resize that comes in between finds the exit flag here and brings that
     * read forward.
     */
    programGone() {
        if (this.exited)
            return true;
        if (window.bubbletea_exited !== true)
            return false;
        this.notify();
        return true;
    }
    boobaWrite(data) {
        if (this.programGone())
            return;
        if (typeof window.bubbletea_write !== 'function') {
            console.warn('bubbletea_write not available');
            return;
        }
        const dataStr = typeof data === 'string' ? data : new TextDecoder().decode(data);
        try {
            window.bubbletea_write(dataStr);
        }
        catch {
            // The bridge throws once the runtime is gone. The read finds out.
            this.notify();
        }
    }
    boobaResize(cols, rows, _widthPx, _heightPx) {
        if (this.programGone())
            return;
        if (typeof window.bubbletea_resize !== 'function') {
            console.warn('bubbletea_resize not available');
            return;
        }
        try {
            window.bubbletea_resize(cols, rows);
        }
        catch {
            this.notify();
            return;
        }
        console.log('Sent resize to WASM:', cols, rows);
    }
    /** Stops the timers and takes back window.bubbletea_notify, unless a later adapter owns it. */
    stop() {
        if (this.pollInterval !== null) {
            window.clearInterval(this.pollInterval);
            this.pollInterval = null;
        }
        if (this.waitInterval !== null) {
            window.clearInterval(this.waitInterval);
            this.waitInterval = null;
        }
        if (window.bubbletea_notify === this.notify) {
            delete window.bubbletea_notify;
        }
    }
    /** Called when the Go program has returned: flush its last output and end the session. */
    handleExit() {
        if (this.exited)
            return;
        this.exited = true;
        this.stop();
        const final = window.bubbletea_final;
        if (typeof final === 'string' && final.length > 0) {
            this.onDataCallback?.(final);
        }
        this.onStateChangeCallback?.('disconnected', 'Program exited');
    }
    /** Reads once and hands on what there is. Reports whether there was output. */
    poll() {
        if (window.bubbletea_exited === true) {
            this.handleExit();
            return false;
        }
        let data;
        try {
            data = this.boobaRead();
        }
        catch {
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
    programPushes() {
        return !this.pushFailed && window.bubbletea_push === true;
    }
    startPollTimer() {
        if (this.pollInterval !== null)
            window.clearInterval(this.pollInterval);
        this.pollingForPush = this.programPushes();
        const ms = this.pollingForPush ? Math.max(this.pollMs, PUSH_SAFETY_POLL_MS) : this.pollMs;
        this.pollInterval = window.setInterval(() => this.timedPoll(), ms);
    }
    timedPoll() {
        // A browser runs the read that a notification queued before any timer.
        // Where a timer does come first (fake timers in a test), what this
        // poll finds was announced all the same.
        const announced = this.readQueued;
        const hadOutput = this.poll();
        if (this.pollInterval === null)
            return; // exited, or disconnected by a callback
        // Every write of a program that pushes is announced and read before a
        // timer can fire. Output found here was not, so stop relying on push.
        if (hadOutput && this.pollingForPush && !announced)
            this.pushFailed = true;
        // Another program may have taken over the bridge since the timer was set.
        if (this.programPushes() !== this.pollingForPush)
            this.startPollTimer();
    }
    /** Begins reading once the program's bridge functions exist. */
    start() {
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
    connect(onData, onStateChange) {
        this.stop();
        this.onDataCallback = onData;
        this.onStateChangeCallback = onStateChange;
        this.exited = false;
        this.pushFailed = false;
        // Registered before the program is looked for, so that a program that
        // starts later announces itself with its first write.
        window.bubbletea_notify = this.notify;
        if (typeof window.bubbletea_read === 'function') {
            this.start();
            return;
        }
        // Wait for WASM module to initialize
        let attempts = 0;
        this.waitInterval = window.setInterval(() => {
            if (typeof window.bubbletea_read === 'function') {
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
    disconnect() {
        this.stop();
        this.onDataCallback = null;
        this.onStateChangeCallback = null;
    }
}
