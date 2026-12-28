# Booba Adapter Usage Guide

The BubbleTea adapter abstraction allows you to connect to Booba-based BubbleTea programs in multiple ways. For the full `BoobaTerminal` API reference, see [docs/TYPESCRIPT_API.md](./docs/TYPESCRIPT_API.md).

## Touch gestures

When a program enables terminal mouse tracking, the terminal canvas translates
touches into SGR mouse input over any adapter (WASM, WebSocket or WebTransport):

- One finger presses the left button; dragging sends held-button motion as the
  finger crosses cells, at most once per animation frame. Lifting or cancelling
  releases the button. A tap sends one press/release click pair.
- Pinching out sends wheel up (zoom in); pinching in sends wheel down (zoom out),
  anchored at the cell between the fingers. Each 40 CSS pixels of distance change
  produces a wheel step.
- Moving two fingers vertically scrolls by wheel steps: up scrolls down, and
  down scrolls up, with the same 40 CSS pixel threshold.

Tracked touches prevent page scrolling and suppress duplicate compatibility mouse
clicks. Ghostty's existing touchend focus behavior remains active. With mouse
tracking disabled, touches retain the existing browser scrolling behavior.
Touch modifiers are not supported. Read-only terminals and `disableStdin` do not
send gesture input.

Try the [touch and mouse tracking demo](https://nimbleterminal.github.io/booba/demos/tracking/)
to inspect press, motion, release, and wheel input without running a Go program.
Its keyboard starts off so gestures do not open the on-screen keyboard. This is
a demo-specific policy: it makes the editable input read-only and uses
`inputmode="none"` until Keyboard is enabled. Booba's default touchend focus
behavior remains unchanged. Do not use `disableStdin` to hide the keyboard while
testing gestures, since it disables touch input too.

## 1. WebSocket Mode (Backend Server)

Connect to a BubbleTea application running on a backend server via WebSocket.

```javascript
import { BoobaTerminal } from './booba/booba.js';

const booba = new BoobaTerminal('terminal-container', {
    cols: 80,
    rows: 24,
    scrollback: 1000,
    cursorBlink: true,
});

booba.onStatusChange = (state, message) => {
    console.log(`Connection ${state}: ${message}`);
};

booba.onTitleChange = (title) => {
    document.title = title || 'My Terminal';
};

await booba.init();
booba.connectWebSocket('ws://localhost:8080/ws');
booba.focus();
```

**Protocol**: Uses the Sip-compatible binary protocol (v2). Each message is `[type byte][payload]`, where the type byte is an ASCII digit:
- `0x30` `'0'` — Input (user input data)
- `0x31` `'1'` — Output (program output data)
- `0x32` `'2'` — Resize, JSON payload `{"cols": N, "rows": M, "widthPx": W, "heightPx": H}` (`widthPx`/`heightPx` optional)
- `0x33` `'3'` — Ping
- `0x34` `'4'` — Pong
- `0x35` `'5'` — Title
- `0x36` `'6'` — Options, JSON payload `{"readOnly": bool}`
- `0x37` `'7'` — Close
- `0x38` `'8'` — Kitty keyboard, JSON payload `{"flags": N}`

WebTransport frames the same messages with a 4-byte big-endian length prefix: `[length][type byte][payload]`.

## 1.5. Auto Mode (WebTransport with WebSocket Fallback)

`connectAuto` tries WebTransport first when the browser supports it and a certificate hash endpoint is available, then falls back to WebSocket automatically.

```javascript
const wsUrl = 'ws://localhost:8080/ws';
const wtUrl = 'https://localhost:8080/wt';
const certHashUrl = 'https://localhost:8080/cert-hash';

await booba.init();
booba.connectAuto(wsUrl, wtUrl, certHashUrl);
```

If you disable WebTransport on the server, pass `null` for `wtUrl` and `certHashUrl` or use `connectWebSocket(...)` directly.

## 2. WASM Mode (Pure Embedding)

Connect to a BubbleTea application compiled to WebAssembly and running in the browser.

Prefer `await booba.init()` (compiling `app.wasm` in parallel if desired) **before** calling `go.run(instance)` and `booba.connectWasm()`. `booba.init()` initializes `ntwebterm`'s async WebGPU/WebGL renderer, measures cell pixel geometry, and installs `globalThis.ghosttyKittySharedMemory`; starting Go first can cause early Kitty graphics and cell-size probes (e.g. `ntpicture`'s 250 ms probe) to time out or contend on `navigator.gpu` before `connectWasm()` attaches.

```javascript
import { BoobaTerminal } from './booba/booba.js';

const booba = new BoobaTerminal('terminal-container');
const [, appModule] = await Promise.all([
    booba.init(),
    WebAssembly.compileStreaming(fetch('app.wasm')),
]);

const go = new Go();
const instance = await WebAssembly.instantiate(appModule, go.importObject);
go.run(instance);

booba.connectWasm();
booba.focus();
```

**Output is pushed, with polling as the fallback.** A program built with a booba later than v0.15.0 tells the page each time it writes output, and the adapter reads it at once instead of waiting for a poll. A frame the program writes in several pieces is still one read. When the program exits, the page learns of that in the same way.

`connectWasm(pollMs = 16)` takes the interval of the polling that remains:

- A program that pushes is polled only as a safety net, every 250 ms, or every `pollMs` if that is longer. This poll notices a program that died without announcing its exit. If it ever finds output that the program did not announce, the adapter stops relying on push and polls every `pollMs` until it is connected again.
- A program built with an older booba does not push. It is polled every `pollMs`, as before, so a page with new assets runs an old `app.wasm` unchanged.

A page with older assets never asks to be told, and polls a new program every `pollMs` as before. The two halves can be upgraded in either order.

Legacy pages can call `go.run(instance)` first if they start `booba.init()` in the same turn and call `booba.connectWasm()` as soon as initialization resolves. The bridge waits for initialization and uses the latest valid dimensions for Bubble Tea's first frame. During a resize burst it coalesces pending sizes while the model is busy.

**Go side**: Use `booba.Run` or `booba.NewProgram` (from `nimbleterminal.dev/booba`) as the entry point — these wire up the JS bridge automatically when compiled with `GOARCH=wasm GOOS=js`. It needs Bubble Tea v2.3.0 or later, which booba's `go.mod` already requires. Build with a standard Go build:

```sh
GOOS=js GOARCH=wasm go build -o web/app.wasm ./cmd/myapp/
```

**Scaffolding the `web/` directory**: The compiled `app.wasm` needs supporting files alongside it — Go's `wasm_exec.js` runtime shim, the `booba/` terminal wrapper, the `ntwebterm/` emulator assets, and an `index.html` host page. The `booba-assets` tool populates all of these:

```sh
go run nimbleterminal.dev/booba/cmd/booba-assets web/
GOOS=js GOARCH=wasm go build -o web/app.wasm ./cmd/myapp/
```

This produces a `web/` directory ready to serve with any static file server. The generated `index.html` is a starter template — it is left untouched on re-runs unless you pass `--force`, so your customizations survive. Re-run `booba-assets` (without `--force`) after upgrading the Booba dependency to refresh `wasm_exec.js`, `booba/`, and `ntwebterm/`.

For advanced use cases that need direct control over the JS bridge (custom `js.FuncOf` callbacks, manual buffer management, etc.), the [`wasm`](./wasm) subpackage exposes the low-level API.

**Required JS globals** (registered automatically by `booba.Run` / `booba.NewProgram`):
- `window.bubbletea_write(data: string): void`
- `window.bubbletea_read(): string` returns all pending output and empties the buffer
- `window.bubbletea_resize(cols: number, rows: number): void`

**Globals for pushed output** (the Go side in versions later than v0.15.0; `connectWasm()` handles the page side):
- `window.bubbletea_push`: the program sets this to `true` to say that it announces its output.
- `window.bubbletea_notify(): void`: registered by the page. The program calls it, with no arguments, after every write of output and after publishing its exit. The call arrives while Go is in the middle of a write, so keep it short. `BoobaWasmAdapter` only queues a microtask there and calls `bubbletea_read` from the microtask, which runs once Go has yielded to the browser. Calling `bubbletea_read` directly from the function is allowed.
- `window.bubbletea_program`: an opaque value the program uses to tell whether a later program has replaced it on the bridge. A replaced program neither notifies nor announces its exit. Leave this value alone. The bridge functions may be wrapped, for example to time them: push and the exit announcement go by this value, not by the functions.

**Exit**: before the Go program returns it sets `window.bubbletea_final` to its unread output and `window.bubbletea_exited` to `true`, then calls `window.bubbletea_notify`.

## 3. Custom Adapter

Implement your own `BoobaAdapter` for custom transport mechanisms:

```typescript
import { BoobaAdapter, BoobaConnectionState } from './booba/adapter.js';

class MyCustomAdapter implements BoobaAdapter {
    boobaRead(): string | Uint8Array | null {
        // Your implementation
    }
    
    boobaWrite(data: string | Uint8Array): void {
        // Your implementation
    }
    
    boobaResize(cols: number, rows: number, widthPx?: number, heightPx?: number): void {
        // Your implementation
    }
    
    connect(
        onData: (data: string | Uint8Array) => void,
        onStateChange: (state: BoobaConnectionState, message: string) => void
    ): void {
        // Your implementation
    }
    
    disconnect(): void {
        // Your implementation
    }
}

const adapter = new MyCustomAdapter();
booba.connectAdapter(adapter);
```

## TypeScript Naming Conventions

The adapter follows TypeScript naming conventions:

- **Interface names**: `PascalCase` (e.g., `BoobaAdapter`)
- **Method names**: `camelCase` (e.g., `boobaRead`, `boobaWrite`, `boobaResize`)
- **Type names**: `PascalCase` (e.g., `ConnectionState`)

## Adapter Methods

### `boobaRead(): string | Uint8Array | null`
Read output from the BubbleTea program. Returns `null` if no data is available.

### `boobaWrite(data: string | Uint8Array): void`
Send user input to the BubbleTea program.

### `boobaResize(cols: number, rows: number, widthPx?: number, heightPx?: number): void`
Notify the BubbleTea program of a terminal resize event. `widthPx`/`heightPx` are the optional canvas pixel dimensions, forwarded to the PTY for kitty graphics support.

### `connect(onData, onStateChange): void`
Set up the connection and register callbacks for received data and connection state changes.

### `disconnect(): void`
Close the connection and clean up resources.

## Terminal Features Available Across All Adapters

Regardless of which adapter you use, all `BoobaTerminal` features work the same way. The adapter only handles the transport (how data gets to/from the BubbleTea program). Features like selection, scrollback, paste, focus, link detection, and events are handled by the terminal layer above the adapter.

**Mouse tracking**: If your BubbleTea program enables mouse tracking (e.g., via `tea.WithMouseCellMotion()`), mouse events are encoded as escape sequences by ntwebterm and flow through the adapter's `boobaWrite` as regular input data. No adapter changes are needed.

**Bracketed paste**: Similarly, `booba.paste(data)` wraps the text in bracketed paste escape sequences when the program has enabled bracketed paste mode. The escape sequences flow through `boobaWrite` transparently.

**Lifecycle**: Always call `booba.dispose()` when tearing down the terminal to clean up event listeners and resources. This automatically calls `disconnect()` on the adapter.
