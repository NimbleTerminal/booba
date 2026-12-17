# Agents

This document defines the agents and personas associated with the `booba` project.

## Project Roles

### 🤖 Antigravity (AI)
- **Role**: Senior Software Engineer & Pair Programmer
- **Responsibilities**:
  - Writing and refactoring Go code
  - Managing WASM build targets
  - Implementing BubbleTea TUI components
  - Ensuring code quality and documentation

### 👤 User
- **Role**: Project Lead & Architect
- **Responsibilities**:
  - Defining requirements and scope
  - Reviewing code and architectural decisions
  - Managing project direction

## Upstream Reference: libghostty-vt Demo Implementations

Booba's VT-to-web bridge is derived from the reference demo implementations
shipped with libghostty-vt (ntwebterm). These demos show how to wire
ntwebterm's WASM-based terminal emulator to WebSocket and WebTransport
backends using the Sip protocol.

We consume ntwebterm as the signed `@nimbleterminal/ntwebterm` npm release published by
our long-term fork at `github.com/NimbleTerminal/ntwebterm`. It is an
exact-version dev dependency, pinned by SHA-512 in `package-lock.json`.
The package carries prebuilt dist/ + ghostty-vt.wasm, so booba doesn't run
a zig/bun toolchain — `task build-serve-assets` just copies the prebuilt
files into `serve/static/ntwebterm/`. We adapted the demo's terminal
initialization patterns into our own TypeScript wrapper; the transport
protocol (Sip-compatible binary framing, WebTransport, etc.) is entirely
booba's own — the upstream demo uses raw strings over WebSocket.

As ntwebterm evolves (new Terminal API, bug fixes, renderer
improvements), we should periodically bump the pinned npm version and
adjust our wrapper code for API changes.

### Upstream tracking

- **Fork repo (consumed):** `github.com/NimbleTerminal/ntwebterm`, as the
  `@nimbleterminal/ntwebterm` package on npmjs.com. Releases are built by the fork's
  `build-artifacts` workflow on a `v*` tag and published with provenance by
  its `publish` workflow. Only tagged releases are consumable; to try an
  unreleased build locally, `npm install --no-save ../ntwebterm` against a
  built checkout.
- **Source branch:** `main` — NimbleTerminal’s browser layer, descended from Coder’s wrapper.
- **Coder upstream:** `github.com/coder/ghostty-web`. Parity checks for
  the Terminal API surface are manual.
- **Last fork API parity check:** 2026-12-17 (`@nimbleterminal/ntwebterm` v0.6.3 from npm, tag `42950f9`; libghostty-vt 1.0.2; no Booba wrapper changes required)
- **Last coder upstream API parity check:** 2026-04-15

### What comes from upstream

#### Pre-built ntwebterm distribution (from the npm package)

| File | Description |
|------|-------------|
| `serve/static/ntwebterm/ntwebterm.js` | Terminal emulation engine + public API (including `SearchAddon`, `AutomationAddon`, `installRendererHud`, `parseRendererFromURL`, `forwardNotificationsToBrowser`, `writeTextToClipboard`) compiled from libghostty |
| `serve/static/ntwebterm/ghostty-vt.wasm` | WASM binary for VT100 parsing |
| `serve/static/ntwebterm/__vite-*.js` | Runtime chunks imported by the ESM bundle |

These are copies of the browser runtime files in `node_modules/@nimbleterminal/ntwebterm/dist/` from the
pinned npm release; we commit them so
`go install .../cmd/booba` works without a JS toolchain.
`scripts/copy-ntwebterm-assets.mjs` copies the runtime `.js` and `.wasm` files, writes their `THIRD-PARTY-NOTICES.txt`, and
prunes obsolete copies. The UMD/CJS bundle, declarations, and source maps are
not embedded. TypeScript resolves upstream declarations through the installed
ntwebterm development package. `npm run build` emits booba's declarations and
packages the pinned runtime and declarations under `dist/ntwebterm/`, rewriting
self-contained imports. Source maps are omitted because imports are rewritten.
Run `npm run test:package` to validate the tarball in an isolated consumer.

To update: `npm install --save-dev --save-exact @nimbleterminal/ntwebterm@<version>`, then
run `task build-serve-assets` to refresh the embedded copies and
`task assets-provenance` to verify the package. Commit `package.json`,
`package-lock.json` and the statics together.

#### Provenance of the committed binaries

We commit compiled files we do not build, so three checks tie them to source:

1. **Pinned bytes.** `package-lock.json` pins the ntwebterm tarball by
   SHA-512; `npm ci` refuses anything else.
2. **Signed by the fork's CI.** `scripts/verify-ntwebterm-provenance.mjs`
   (`task assets-provenance`) runs `npm audit signatures` and then requires
   ntwebterm to carry verified Sigstore provenance whose signing
   certificate was issued to `NimbleTerminal/ntwebterm`'s
   `.github/workflows/publish.yml` on `refs/heads/main`, on a GitHub-hosted
   runner, for the pinned tarball. Needs npm >= 11.12.
3. **Equal to the pin.** CI regenerates `serve/static/ntwebterm/` from the
   installed package and fails on any difference (`task assets-check`).

CI runs all three; the release workflow repeats 2 and 3 before GoReleaser.
The provenance covers publication: the fork's publish workflow re-publishes
the tarball its build workflow attached to the GitHub Release. Booba's own
release archives and npm tarball are attested by
`.github/workflows/release.yml`; verify a download with
`gh attestation verify <file> --repo NimbleTerminal/booba`.

#### Terminal initialization pattern (adapted from demo)

The upstream demo (`demo/index.html`, `demo/bin/demo.js`) shows the
canonical way to initialize and wire ntwebterm. Our `ts/booba.ts`
follows this pattern:

```
init() → new Terminal(opts) → loadAddon(FitAddon) → open(container)
  → fitAddon.fit() → fitAddon.observeResize()
  → term.onData() for input, term.write() for output
  → term.onResize() for dimension changes
```

### What is booba's own (not from upstream)

These files implement booba-specific functionality with no upstream equivalent:

| File | What it does |
|------|-------------|
| `ts/protocol.ts` | Sip-compatible binary protocol (`'0'`-`'8'` message types, WS + WT framing) |
| `ts/websocket_adapter.ts` | WebSocket adapter with binary Sip framing, exponential backoff reconnection, ping/pong |
| `ts/webtransport_adapter.ts` | WebTransport/QUIC adapter with length-prefixed framing and cert pinning |
| `ts/auto_adapter.ts` | Auto-detection: tries WebTransport first, falls back to WebSocket |
| `ts/adapter.ts` | `BoobaAdapter` interface + WASM polling adapter |
| `ts/clipboard.ts` | OSC 52 clipboard sequence scanner |
| `ts/types.ts` | Booba-specific type re-exports and definitions |
| `sip/protocol.go` | Go-side Sip protocol encode/decode |
| `serve/handlers.go` | Go-side WebSocket + WebTransport session handling |

The upstream demo uses raw UTF-8 strings for I/O and JSON
`{ type: 'resize', cols, rows }` for resize — no binary framing.

### Areas to watch for parity

When upstream ntwebterm updates, check:

1. **Terminal constructor options** — New options in `ITerminalOptions`
   (upstream `lib/interfaces.ts`) that `BoobaTerminalOptions` should mirror.
   Currently booba surfaces: `fontSize`, `fontFamily`, `fontFaces`, `cols`, `rows`,
   `cursorBlink`, `cursorStyle`, `scrollback`, `allowTransparency`,
   `convertEol`, `disableStdin`, `macOptionIsMeta`, `smoothScrollDuration`, `theme`,
   `renderer`, `clipboardWrite`, `clipboardRead`, `allowUnsafePaste`, `colorScheme`,
   plus booba-specific `allowOSC52` and `allowOSC7501Actions`. Watch for additions upstream.

2. **Terminal API surface** — New public methods/getters on `Terminal` (upstream
   `lib/terminal.ts`) that `BoobaTerminal` should proxy. Currently booba
   covers: write, writeln, paste, input, sendKey, focus, blur, clear, reset,
   selection, scrolling, link providers, mode queries, custom event handlers,
   `pwd`, `ghosttyVersion`, `ghosttyBuildInfo`, and re-exports `SearchAddon`,
   `AutomationAddon`, `Key`, `KeyAction`, `Mods`, `forwardNotificationsToBrowser`,
   and `writeTextToClipboard`.

3. **FitAddon / SearchAddon / AutomationAddon changes** — The `fit()` / `observeResize()` API in upstream
   `lib/addons/fit.ts`, `SearchAddon` in `lib/addons/search.ts`, and `AutomationAddon` in `lib/addons/automation.ts`.

4. **Event surface** — Booba wires all upstream events: onWriteParsed, onData, onResize,
   onBell, onSelectionChange, onKey, onTitleChange, onScroll, onRender,
   onCursorMove, onProgramStatus, onClipboardWrite, onPwdChange,
   onNotification, onProgress, onSemanticPrompt, onResizeRequest. Watch for new events upstream.

5. **Build artifacts** — When `ntwebterm.js`, `ghostty-vt.wasm`, or
   `ntwebterm.d.ts` change upstream, refresh by bumping the pinned
   `@nimbleterminal/ntwebterm` npm version and running `task build-serve-assets`. Verify our TypeScript
   still compiles against the new types (`task build-assets`).

6. **Renderer HUD API** — Booba re-exports `installRendererHud`, `parseRendererFromURL`,
   and `RendererHudOptions` from ntwebterm. Watch for new options (e.g., `cycle`,
   `clickToToggle`, `bindToggleHotkey`) and sync changes if breaking.

7. **Mobile viewport handling** — Both booba and upstream use a
   `visualViewport` handler for mobile keyboards. Keep in sync.
