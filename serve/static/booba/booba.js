import { init, Terminal, FitAddon } from '../ntwebterm/ntwebterm.js';
import { BoobaWasmAdapter } from './adapter.js';
import { BoobaProtocolAdapter } from './websocket_adapter.js';
import { BoobaAutoAdapter } from './auto_adapter.js';
import { encodeKey as encodeLegacyKey } from './key_encoder.js';
import { ActionController } from './actions.js';
import { ActionStatusBridge } from './action_status.js';
import { ProgramStatusStore } from './program_status_store.js';
import { TerminalSequenceObserver } from './terminal_sequences.js';
import { applyThemeProperties } from './theme_properties.js';
import { TouchInput } from './touch_input.js';
const BOOBA_PENDING_INITS_KEY = '__boobaPendingInits';
function pendingInitSet() {
    const g = globalThis;
    let set = g[BOOBA_PENDING_INITS_KEY];
    if (!(set instanceof Set)) {
        set = new Set();
        g[BOOBA_PENDING_INITS_KEY] = set;
    }
    return set;
}
export class BoobaTerminal {
    /** Install a mode-aware encoder; no gestures are enabled without one. */
    setActionKeyEncoder(encoder) {
        this.actionKeyEncoder = encoder;
        this.actions.clear();
    }
    /** Encode a legacy VT/xterm gesture using current cursor, backarrow and newline modes.
     * Opt-in only: ntwebterm cannot report Kitty/modifyOtherKeys state. Hosts using
     * those protocols must supply their own ActionKeyEncoder instead.
     */
    encodeKey(gesture) {
        if (!this.term)
            return null;
        return encodeLegacyKey(gesture, {
            applicationCursor: this.getMode(1),
            backarrow: this.getMode(67),
            newline: this.getMode(20, true),
        });
    }
    /** Available when the loaded ntwebterm runtime provides OSC 7501 events. */
    get supportsProgramStatus() {
        return typeof this.term?.onProgramStatus === 'function';
    }
    get onProgramStatus() {
        return this.programStatusCallback;
    }
    set onProgramStatus(callback) {
        this.programStatusCallback = callback;
        this.syncProgramStatus();
    }
    get consumesProgramStatus() {
        return !!(this.options.allowOSC7501Actions || this.programStatusCallback || this.programStatus.listenerCount > 0);
    }
    syncProgramStatus() {
        this.programStatusSubscription?.dispose();
        this.programStatusSubscription = null;
        const source = this.term;
        if (this.consumesProgramStatus && source?.onProgramStatus) {
            this.programStatusSubscription = source.onProgramStatus(report => {
                const display = this.options.allowOSC7501Actions ? this.actionStatus.receive(report) : report;
                this.programStatus.apply(display);
                this.programStatusCallback?.(display);
            });
        }
    }
    get onWriteParsed() {
        return this.writeParsedCallback;
    }
    set onWriteParsed(callback) {
        this.writeParsedCallback = callback;
        this.syncWriteParsed();
    }
    // Subscribe only when a caller observes onWriteParsed so ntwebterm keeps its
    // zero-copy write path when nobody is listening.
    syncWriteParsed() {
        this.writeParsedSubscription?.dispose();
        this.writeParsedSubscription = null;
        if (this.writeParsedCallback && this.term) {
            this.writeParsedSubscription = this.term.onWriteParsed((data) => {
                this.writeParsedCallback?.(data);
            });
        }
    }
    constructor(containerId, options = {}) {
        this.container = null;
        this.term = null;
        this.adapter = null;
        this.fitAddon = null;
        this._resizeHandler = null;
        this._dprCleanup = null;
        this.touchInput = null;
        this.actionKeyEncoder = null;
        this.actionReadOnly = false;
        this.terminalWriteDepth = 0;
        this.lifecycleBoundaries = [];
        this.onActionError = null;
        this.programStatusSubscription = null;
        this.programStatusCallback = null;
        // --- Event Callbacks ---
        this.onStatusChange = null;
        this.onBell = null;
        this.onSelectionChange = null;
        this.onKey = null;
        this.onTitleChange = null;
        this.onScroll = null;
        this.onRender = null;
        this.onCursorMove = null;
        this.onClipboardWrite = null;
        this.onPwdChange = null;
        this.onNotification = null;
        this.onProgress = null;
        this.onSemanticPrompt = null;
        this.onResizeRequest = null;
        this.writeParsedSubscription = null;
        this.writeParsedCallback = null;
        this.container = document.getElementById(containerId);
        const allowOSC52 = options.allowOSC52 ?? false;
        const clipboardWrite = options.clipboardWrite ?? (allowOSC52 ? 'browser' : 'deny');
        this.options = {
            fontSize: 15,
            cols: 80,
            rows: 24,
            convertEol: true,
            theme: {
                background: '#1e1e1e',
                foreground: '#d4d4d4',
            },
            ...options,
            allowOSC52,
            clipboardWrite,
            fontFamily: options.fontFamily ?? '"JetBrains Mono", "Iosevka", "Cascadia Code", ui-monospace, monospace',
        };
        this.actions = new ActionController({
            canSendKey: gesture => !!(this.term && this.adapter && !this.actionReadOnly &&
                !this.options.disableStdin && !this.term.options.disableStdin &&
                this.actionKeyEncoder?.canEncode(gesture)),
            sendKey: gesture => {
                const encoded = this.actionKeyEncoder?.encode(gesture);
                if (!encoded || !this.term || !this.adapter || this.actionReadOnly ||
                    this.options.disableStdin || this.term.options.disableStdin)
                    return false;
                this.term.input(encoded, true);
                return true;
            },
        });
        this.actionStatus = new ActionStatusBridge(this.actions, error => this.onActionError?.(error));
        this.programStatus = new ProgramStatusStore(Date.now, () => this.syncProgramStatus());
        this.sequenceObserver = new TerminalSequenceObserver({
            osc: () => { },
            lifecycle: (reason, end) => this.lifecycleBoundaries.push({ reason, end }),
        });
    }
    // Split only at lifecycle boundaries so native onProgramStatus events and
    // clears retain wire order even when multiple sequences share one write.
    writeLiveOutput(data) {
        if (!this.consumesProgramStatus) {
            this.writeTerminal(data);
            return;
        }
        this.lifecycleBoundaries = [];
        this.sequenceObserver.scan(data);
        let start = 0;
        for (const { reason, end } of this.lifecycleBoundaries) {
            this.writeTerminal(data.slice(start, end));
            this.actionStatus.clear();
            // Records belong to the terminal, not the screen: a full reset drops
            // them all, a shell prompt ends in-flight work, a screen switch is nothing.
            if (reason === 'reset')
                this.programStatus.clear();
            else if (reason === 'prompt')
                this.programStatus.prompt();
            start = end;
        }
        if (start < data.length)
            this.writeTerminal(data.slice(start));
    }
    /**
     * Write to the terminal. Replies the terminal generates while parsing
     * (query responses) arrive on onData synchronously inside this call, which
     * is how forwardInput tells them apart from user input.
     */
    writeTerminal(data, callback) {
        this.terminalWriteDepth++;
        try {
            this.term?.write(data, callback);
        }
        finally {
            this.terminalWriteDepth--;
        }
    }
    /**
     * Send user input to the program. The user has now seen any finished or
     * failed status, which the protocol retires on the next interaction.
     * Terminal-generated replies arrive here synchronously inside a write and
     * are not user input, so they never dismiss.
     * @internal exposed for tests; terminal input normally arrives here via onData.
     */
    forwardInput(data) {
        if (this.terminalWriteDepth === 0 && this.programStatus.records.some(r => r.state === 'done' || r.state === 'error')) {
            this.programStatus.dismissSettled();
        }
        this.adapter?.boobaWrite(data);
    }
    async init() {
        if (!this.container) {
            throw new Error('BoobaTerminal.init: container element is null');
        }
        const pending = pendingInitSet();
        let resolvePending;
        const initGate = new Promise(resolve => { resolvePending = resolve; });
        pending.add(initGate);
        try {
            await this._initOpen();
        }
        finally {
            pending.delete(initGate);
            resolvePending();
        }
    }
    async _initOpen() {
        if (!this.container) {
            throw new Error('BoobaTerminal.init: container element is null');
        }
        await init();
        const term = new Terminal(this.options);
        this.term = term;
        this.syncProgramStatus();
        this.syncWriteParsed();
        this.fitAddon = new FitAddon();
        term.loadAddon(this.fitAddon);
        // CRITICAL: term.open() is async and must be awaited. Without the await,
        // callers that call init() then immediately connectWasm() will race the
        // renderer's async initialization. If WebGPU adapter is slow (cold cache),
        // term.write() will call assertOpen() before isOpen flips true, causing
        // "Terminal must be opened" error. See ntwebterm.js:8055-8067 for details.
        // ntwebterm sets an inline "outline: none" when attaching input.
        // Restore each longhand so host stylesheets and partial inline
        // overrides (including !important) still control keyboard focus.
        const style = this.container.style;
        const outline = ['outline-color', 'outline-style', 'outline-width'].map(name => ({
            name, value: style.getPropertyValue(name), priority: style.getPropertyPriority(name),
        }));
        try {
            await term.open(this.container);
        }
        finally {
            style.removeProperty('outline');
            for (const { name, value, priority } of outline) {
                if (value)
                    style.setProperty(name, value, priority);
            }
        }
        applyThemeProperties(this.container, this.options.theme);
        this.fitAddon.fit();
        this.fitAddon.observeResize();
        // Handle window resize as fallback
        this._resizeHandler = () => { this.fitAddon?.fit(); };
        window.addEventListener('resize', this._resizeHandler);
        // Watch for devicePixelRatio changes (browser zoom, display switch)
        this._dprCleanup = this._watchDevicePixelRatio();
        // Listen for resize events from the terminal (triggered by fit addon)
        term.onResize((size) => {
            const px = this._pixelDims(size.cols, size.rows);
            this.adapter?.boobaResize(size.cols, size.rows, px.widthPx, px.heightPx);
        });
        console.log('Terminal opened. Size:', term.cols, 'x', term.rows);
        // Send user input through adapter
        term.onData((data) => this.forwardInput(data));
        this.touchInput = new TouchInput(this.container, {
            hasMouseTracking: () => this.hasMouseTracking() && !this.options.disableStdin && !term.options.disableStdin && !this.actionReadOnly,
            getCellSize: () => term.renderer?.getMetrics(),
            getSize: () => ({ cols: term.cols, rows: term.rows }),
            sendInput: data => this.forwardInput(data),
        });
        term.onBell(() => {
            this.onBell?.();
        });
        term.onSelectionChange(() => {
            this.onSelectionChange?.();
        });
        term.onKey((event) => {
            this.onKey?.(event);
        });
        term.onTitleChange((title) => {
            this.onTitleChange?.(title);
        });
        term.onScroll((viewportY) => {
            this.onScroll?.(viewportY);
        });
        term.onRender((event) => {
            this.onRender?.(event);
        });
        term.onCursorMove(() => {
            this.onCursorMove?.();
        });
        term.onClipboardWrite((event) => {
            this.onClipboardWrite?.(event);
        });
        term.onPwdChange((pwd) => {
            this.onPwdChange?.(pwd);
        });
        term.onNotification((notification) => {
            this.onNotification?.(notification);
        });
        term.onProgress((report) => {
            this.onProgress?.(report);
        });
        term.onSemanticPrompt((event) => {
            this.onSemanticPrompt?.(event);
        });
        term.onResizeRequest((request) => {
            this.onResizeRequest?.(request);
        });
    }
    /**
     * Connect to a BubbleTea backend via WebSocket
     * @param url WebSocket URL (e.g., 'ws://localhost:8080/ws')
     */
    connectWebSocket(url) {
        this.disconnect();
        this.actionReadOnly = true;
        const callbacks = {
            onTitle: (title) => { if (this.adapter === adapter)
                this.onTitleChange?.(title); },
            onOptions: (opts) => {
                if (this.adapter !== adapter)
                    return;
                this.actionReadOnly = opts.readOnly !== false;
                this.actions.setReadOnly(this.actionReadOnly);
            },
            onClose: (reason) => {
                if (this.adapter !== adapter)
                    return;
                this.term?.write(`\r\n${reason}\r\n`);
            },
        };
        const adapter = new BoobaProtocolAdapter(url, callbacks);
        this.adapter = adapter;
        this._setupAdapter();
    }
    /**
     * Connect with auto-detection: tries WebTransport first, falls back to WebSocket.
     * @param wsUrl WebSocket URL (e.g., 'ws://localhost:8080/ws')
     * @param wtUrl WebTransport URL (e.g., 'https://localhost:8080/wt'), or null to skip
     * @param certHashUrl URL to fetch cert hash (e.g., 'https://localhost:8080/cert-hash'), or null
     */
    connectAuto(wsUrl, wtUrl = null, certHashUrl = null) {
        this.disconnect();
        this.actionReadOnly = true;
        const callbacks = {
            onTitle: (title) => { if (this.adapter === adapter)
                this.onTitleChange?.(title); },
            onOptions: (opts) => {
                if (this.adapter !== adapter)
                    return;
                this.actionReadOnly = opts.readOnly !== false;
                this.actions.setReadOnly(this.actionReadOnly);
            },
            onClose: (reason) => { if (this.adapter !== adapter)
                return; this.term?.write(`\r\n${reason}\r\n`); },
        };
        const adapter = new BoobaAutoAdapter(wsUrl, wtUrl, certHashUrl, callbacks);
        this.adapter = adapter;
        this._setupAdapter();
    }
    /**
     * Connect to a BubbleTea program running in WASM.
     *
     * A program built with a booba that pushes its output tells the page when
     * it has written, and the terminal reads at once. Such a program is polled
     * only as a safety net, every 250 ms or `pollMs` if that is longer.
     * @param pollMs How often to poll a program that does not push its output,
     *   in milliseconds (default: 16ms / ~60fps)
     */
    connectWasm(pollMs = 16) {
        this.disconnect();
        this.actionReadOnly = false;
        this.adapter = new BoobaWasmAdapter(pollMs);
        this._setupAdapter();
    }
    /**
     * Use a custom adapter implementation
     * @param adapter Custom BubbleTeaAdapter
     */
    connectAdapter(adapter) {
        this.disconnect();
        this.actionReadOnly = false;
        this.adapter = adapter;
        this._setupAdapter();
    }
    _setupAdapter() {
        if (!this.adapter)
            return;
        const adapter = this.adapter;
        this.actions.setConnected(false);
        this.actions.setReadOnly(this.actionReadOnly);
        adapter.connect((data) => {
            if (this.adapter !== adapter)
                return;
            this.writeLiveOutput(data);
        }, (state, message) => {
            if (this.adapter !== adapter)
                return;
            this.sequenceObserver.reset();
            this.actionStatus.clear();
            if (state === 'connected')
                this.programStatus.clear();
            else if (state === 'disconnected')
                this.programStatus.exit();
            this.actions.setConnected(state === 'connected');
            this._updateStatus(state, message);
            const term = this.term;
            if (state === 'connected' && term) {
                const px = this._pixelDims(term.cols, term.rows);
                this.adapter?.boobaResize(term.cols, term.rows, px.widthPx, px.heightPx);
            }
            if (state === 'disconnected') {
                term?.write('\r\nConnection closed.\r\n');
            }
        });
    }
    disconnect() {
        const adapter = this.adapter;
        this.adapter = null;
        this.sequenceObserver.reset();
        this.actionStatus.clear();
        this.programStatus.exit();
        this.actions.setConnected(false);
        adapter?.disconnect();
        if (adapter)
            this._updateStatus('disconnected', 'Disconnected');
    }
    // --- Selection & Clipboard ---
    /** Get the currently selected text */
    getSelection() {
        return this.term?.getSelection() ?? '';
    }
    /** Check if there's an active selection */
    hasSelection() {
        return this.term?.hasSelection() ?? false;
    }
    /** Clear the current selection */
    clearSelection() {
        this.term?.clearSelection();
    }
    /** Copy the current selection to clipboard. Returns true if text was copied. */
    copySelection() {
        return this.term?.copySelection() ?? false;
    }
    /** Select all text in the terminal */
    selectAll() {
        this.term?.selectAll();
    }
    /** Select text at a specific position */
    select(column, row, length) {
        this.term?.select(column, row, length);
    }
    /** Select entire lines from start to end (inclusive) */
    selectLines(start, end) {
        this.term?.selectLines(start, end);
    }
    /** Get the selection position as a buffer range, or undefined if no selection */
    getSelectionPosition() {
        return this.term?.getSelectionPosition();
    }
    // --- Scrollback & Viewport ---
    /** Scroll by a number of lines (positive = down, negative = up into history) */
    scrollLines(amount) {
        this.term?.scrollLines(amount);
    }
    /** Scroll by a number of pages */
    scrollPages(amount) {
        this.term?.scrollPages(amount);
    }
    /** Scroll to the top of the scrollback buffer */
    scrollToTop() {
        this.term?.scrollToTop();
    }
    /** Scroll to the bottom (current output) */
    scrollToBottom() {
        this.term?.scrollToBottom();
    }
    /** Scroll to a specific line in the buffer */
    scrollToLine(line) {
        this.term?.scrollToLine(line);
    }
    /** Get the current viewport Y position (lines scrolled back from bottom) */
    getViewportY() {
        return this.term?.getViewportY() ?? 0;
    }
    // --- Terminal Control ---
    /** Paste text into the terminal (uses bracketed paste if the program supports it) */
    paste(data) {
        this.term?.paste(data);
    }
    /** Input data as if typed by the user */
    input(data) {
        this.term?.input(data, true);
    }
    /** Encode a key event using the terminal's current keyboard modes and send it as input */
    sendKey(event) {
        this.term?.sendKey(event);
    }
    /** Focus the terminal */
    focus() {
        this.term?.focus();
    }
    /** Remove focus from the terminal */
    blur() {
        this.term?.blur();
    }
    /** Clear the terminal screen */
    clear() {
        this.term?.clear();
    }
    /** Reset the terminal state */
    reset() {
        this.sequenceObserver.reset();
        this.actionStatus.clear();
        this.programStatus.clear();
        this.term?.reset();
    }
    /** Write data to the terminal display */
    write(data, callback) {
        this.writeTerminal(data, callback);
    }
    /** Write data with a trailing newline */
    writeln(data, callback) {
        this.terminalWriteDepth++;
        try {
            this.term?.writeln(data, callback);
        }
        finally {
            this.terminalWriteDepth--;
        }
    }
    // --- Terminal Mode Queries ---
    /** Check if the program has enabled mouse tracking */
    hasMouseTracking() {
        return this.term?.hasMouseTracking() ?? false;
    }
    /** Check if the program has enabled bracketed paste mode */
    hasBracketedPaste() {
        return this.term?.hasBracketedPaste() ?? false;
    }
    /** Check if the program has enabled focus event reporting */
    hasFocusEvents() {
        return this.term?.hasFocusEvents() ?? false;
    }
    /** Query an arbitrary terminal mode by number */
    getMode(mode, isAnsi) {
        return this.term?.getMode(mode, isAnsi) ?? false;
    }
    // --- Link Detection ---
    /**
     * Register a link provider for detecting clickable links in terminal output.
     */
    registerLinkProvider(provider) {
        this.term?.registerLinkProvider(provider);
    }
    // --- Custom Event Handlers ---
    /** Attach a custom keyboard event handler. Return true to prevent default handling. */
    attachCustomKeyEventHandler(handler) {
        this.term?.attachCustomKeyEventHandler(handler);
    }
    /** Attach a custom wheel event handler. Return true to prevent default scroll handling. */
    attachCustomWheelEventHandler(handler) {
        this.term?.attachCustomWheelEventHandler(handler);
    }
    // --- Lifecycle ---
    /** Dispose the terminal and clean up all resources */
    dispose() {
        this.touchInput?.dispose();
        this.touchInput = null;
        this.disconnect();
        if (this._resizeHandler) {
            window.removeEventListener('resize', this._resizeHandler);
            this._resizeHandler = null;
        }
        this._dprCleanup?.();
        this._dprCleanup = null;
        this.programStatusSubscription?.dispose();
        this.programStatusSubscription = null;
        this.writeParsedSubscription?.dispose();
        this.writeParsedSubscription = null;
        this.programStatus.clear();
        this.term?.dispose();
        this.term = null;
        this.fitAddon = null;
    }
    // --- Advanced Access ---
    /** Get the underlying ntwebterm Terminal instance for advanced use cases */
    get terminal() {
        return this.term;
    }
    /** Get the current number of columns */
    get cols() {
        return this.term?.cols ?? 0;
    }
    /** Get the current number of rows */
    get rows() {
        return this.term?.rows ?? 0;
    }
    /** Working directory the shell last reported (OSC 7 / 9;9 / 1337), or empty string if none */
    get pwd() {
        return this.term?.pwd ?? '';
    }
    /** Version of the libghostty-vt this terminal runs on, e.g. "1.0.0" */
    get ghosttyVersion() {
        return this.term?.ghosttyVersion;
    }
    /** Compile-time configuration of the loaded libghostty-vt */
    get ghosttyBuildInfo() {
        return this.term?.ghosttyBuildInfo;
    }
    _updateStatus(state, message) {
        if (this.onStatusChange) {
            this.onStatusChange(state, message);
        }
    }
    /**
     * Compute the canvas pixel dimensions corresponding to a (cols, rows) grid.
     * Returns zeros when the renderer hasn't measured yet so the server-side
     * resize falls back to character-only dimensions.
     */
    _pixelDims(cols, rows) {
        const renderer = this.term?.renderer;
        if (!renderer)
            return { widthPx: 0, heightPx: 0 };
        const m = renderer.getMetrics();
        return {
            widthPx: Math.max(0, Math.round(m.width * cols)),
            heightPx: Math.max(0, Math.round(m.height * rows)),
        };
    }
    /**
     * Watch for devicePixelRatio changes (browser zoom, moving between displays).
     * ntwebterm re-measures fonts and resizes the canvas internally on DPR change;
     * we refit the grid here in case cell dimensions shifted.
     */
    _watchDevicePixelRatio() {
        let currentDpr = window.devicePixelRatio;
        let mql = null;
        const onChange = () => {
            const newDpr = window.devicePixelRatio;
            if (newDpr !== currentDpr) {
                currentDpr = newDpr;
                this.fitAddon?.fit();
            }
            // Re-register: matchMedia for DPR is a one-shot per value
            listen();
        };
        const listen = () => {
            mql?.removeEventListener('change', onChange);
            mql = window.matchMedia(`(resolution: ${currentDpr}dppx)`);
            mql.addEventListener('change', onChange);
        };
        listen();
        return () => {
            mql?.removeEventListener('change', onChange);
        };
    }
}
// Re-export adapter types for convenience
export { BoobaWasmAdapter };
export { BoobaProtocolAdapter } from './websocket_adapter.js';
export { BoobaAutoAdapter } from './auto_adapter.js';
export { BoobaWebTransportAdapter } from './webtransport_adapter.js';
export { OSC52Scanner } from './clipboard.js';
export { resolveBoobaURLs } from './urls.js';
// HUD, Search, Automation, Clipboard, and Notification utilities — re-exported from ntwebterm
export { installRendererHud, parseRendererFromURL, SearchAddon, AutomationAddon, Key, KeyAction, Mods, forwardNotificationsToBrowser, writeTextToClipboard, } from '../ntwebterm/ntwebterm.js';
// Transport-independent terminal actions and optional host UI.
export { ActionController, ACTION_LIMITS, validateActionSnapshot, decodeActionSnapshot } from './actions.js';
export { installActionBar, ACTION_BAR_CSS } from './action_bar.js';
export { ProgramStatusStore, MAX_PROGRAM_STATUS_RECORDS } from './program_status_store.js';
export { installStatusBar, STATUS_BAR_CSS } from './status_bar.js';
export { decodeActionStatus, actionStatusID, ACTION_MESSAGE_MARKER, ACTION_STATUS_NAMESPACE } from './action_status.js';
export { encodeKey } from './key_encoder.js';
