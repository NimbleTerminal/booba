# Development Guide

## BubbleTea Integration

booba builds against upstream Bubble Tea (`charm.land/bubbletea/v2`), v2.3.0 or later. That release added `GOOS=js` and WASI support, so `go.mod` no longer carries a `replace` directive for the `neomantra/bubbletea` fork, and consumers need none either. Versions of booba up to v0.13.1 required the fork.

## Building from Source

The pre-commit hook and `task go-lint` select the Go version declared in
`go.mod`, matching CI. This prevents a newer system Go from causing the
installed golangci-lint binary to panic while analyzing the standard library.
The hook also uses that toolchain's `gofmt`. Go downloads the selected toolchain
automatically if it is not already installed.

Booba consumes [`ntwebterm`](https://github.com/NimbleTerminal/ntwebterm) as a signed npm release, pinned to an exact version in `package.json` and by SHA-512 in `package-lock.json`. A plain clone plus `npm ci` (which the build tasks run for you) is all the setup needed.

The package ships the prebuilt `dist/` (wasm + JS + .d.ts). `task build` copies the browser runtime `.js` and `.wasm` files and writes their combined `THIRD-PARTY-NOTICES.txt` into `serve/static/ntwebterm/`, runs the booba TypeScript embed, and produces `bin/booba` — no `bun` or `zig` toolchain needed locally. The copy script prunes obsolete chunks and non-runtime artifacts. Upstream declarations remain available through the installed npm package.

The embedded `serve/static/booba/*.js` and `serve/static/ntwebterm/*` files are committed so Go builds need no JS toolchain. They're refreshed by bumping the pinned `@nimbleterminal/ntwebterm` version and re-running `task build-serve-assets` locally before committing.

The `serve/static` package (`serve/static/embed.go`) `go:embed`s these same files, so both the `serve` package and the `booba-assets` scaffolding tool ship them inside their binaries. Explicit `*.js` and `*.wasm` patterns include underscore-prefixed Vite chunks while excluding CJS bundles, declarations, and maps left over from older builds. The embed build emits JavaScript only; `npm run build` emits declarations and a self-contained ntwebterm distribution into `dist/` for npm consumers. Source maps are omitted because the packaging step rewrites imports. See [npm packaging and publication](docs/NPM.md).

### Local CI preflight

Run `task ci` before pushing. Install Go, Node/npm (CI uses Node 24), Task,
golangci-lint v2.15.0, actionlint, and GoReleaser v2 first. The task uses the Go
version from go.mod and `GOWORK=off`, following the portable CI tasks in the other
NimbleTerminal modules.

Preflight checks formatting, module tidiness and downloaded modules, regenerates
embedded assets, runs native/WASM Go and TypeScript tests, vet and lint, builds
Go packages and the WASM demo site, validates the packed JavaScript consumer,
lints workflows, checks GoReleaser configuration, and checks whitespace. Terminal
identity variables are unset for tests so the WASM environment defaults are
independent of the terminal running Task.

Asset generation bypasses Task timestamps and checks all three embedded runtime
directories, including the ghostty-web compatibility alias, against HEAD. Commit
intentional generated-asset changes before expecting this check to pass. It also
verifies npm registry signatures and ntwebterm's signed provenance
(`task assets-provenance`), which needs network access. Module tidiness uses
`go mod tidy -diff` and does not rewrite go.mod/go.sum.

The task may install npm dependencies, regenerates embedded assets and `web/`, and
replaces `dist/` during the package test. For cross-platform release archives, run
`task release:snapshot` afterward; it also replaces `dist/`. Neither command
publishes. Browser interaction, signing credentials, remote CI, and registry access
still need their release checks.

Remote CI runs these checks on Linux. For `main` and pull requests it then runs
the native Go tests (`go test ./...`) on macOS, on the runner named by the
`MACOS_RUNNER` repository or organization variable, or GitHub's `macos-latest`
when it is unset.

### Updating ntwebterm

```sh
npm install --save-dev --save-exact @nimbleterminal/ntwebterm@<version>
task assets-provenance
task build-serve-assets
task build-npm
task test
npm run test:package
```

Commit `package.json`, the lockfile, and embedded assets together. CI rebuilds
the assets and checks that the committed copies match, verifies the package's
signed provenance, and `task test` runs both Go and TypeScript tests.

`task assets-provenance` fails unless the pinned ntwebterm tarball carries
Sigstore provenance from the fork's `publish` workflow on `main`; see
"Provenance of the committed binaries" in [AGENTS.md](./AGENTS.md).

To try an unreleased build, use a disposable Booba checkout. Run `npm ci`,
then `npm install --no-save ../ntwebterm` against a built sibling checkout.
Run `npm run build:embed` and `node scripts/copy-ntwebterm-assets.mjs` directly.
Task tracks the lockfile and can skip a changed local build. Keep preview
assets and tarballs local. Only the published package can supply the release
integrity and provenance.

#### Mouse and link regression checks

Use the [browser smoke harness](docs/RELEASE_VALIDATION.md) against the
regenerated assets to check the behavior introduced in ntwebterm 0.6.3.

- Choose **Check delayed links**. The first click should activate once while
  another row changes. The second should be ignored when its text is replaced.
  The harness reports **Passed** only if both hold. Version 0.6.2 activates
  the replaced link too.
- In a mouse-tracking TUI with continuous output, move and drag across rows,
  then type. Check that the app receives motion and release events and that
  keystrokes echo promptly. With Canvas2D at 125% scale, watch for seams
  and leftover pixels during partial redraws.

## Building WASM Applications with booba

To compile a BubbleTea application to WebAssembly for use in the browser:

```sh
GOOS=js GOARCH=wasm go build -o app.wasm ./cmd/myapp/
```

Bubble Tea provides the WASM stubs (signal handling, TTY initialization) itself — see [BubbleTea Integration](#bubbletea-integration). No custom build tool or `replace` directive is needed.

`app.wasm` needs supporting files alongside it to run in a browser. The `booba-assets` tool scaffolds a complete `web/` directory (`wasm_exec.js`, `booba/`, `ntwebterm/`, starter `index.html`):

```sh
go get -tool nimbleterminal.dev/booba/cmd/booba-assets@latest
go tool booba-assets web/
GOOS=js GOARCH=wasm go build -o web/app.wasm ./cmd/myapp/
```

Run these commands in the consumer module. Version-suffixed `go run` and
`go install` commands work too. Alternatively, use a release binary; its assets
are embedded, but it still needs the matching compiler shim for `wasm_exec.js`.
Use `go tool booba-assets --toolchain tinygo web/` for TinyGo's shim, or
`--wasm-exec /path/to/wasm_exec.js` for an explicit file. See
[compiler compatibility](docs/NPM.md#go-and-tinygo-applications).

See [ADAPTER_USAGE.md](./ADAPTER_USAGE.md) for the full WASM embedding workflow.

**Requirements:**
- Go 1.26.8+ (matching the `go` directive in `go.mod`; WebAssembly support is built-in). The `toolchain` line is the Go that release programs are built with, and CI tests both.
- Bubble Tea v2.3.0+ (booba's `go.mod` requires it)

**Runtime:**
The generated `.wasm` file needs a host environment that provides:
- A way to accept input (keyboard, resize events)
- A way to render output (terminal emulator frontend)

The booba library provides:
- `booba.Run()` — automatically picks native or WASM runtime based on build target
- `booba.NewProgram()` — for more control, returns a `booba.Program` that wraps `*tea.Program`
- `wasm` subpackage — low-level browser bridge for custom implementations

See the example at `cmd/booba-view-example/` for a full working application that builds for both native and WASM targets.

## Renderer Configuration

The booba frontend supports multiple rendering backends:
- **WebGPU** — Modern hardware-accelerated rendering (requires compatible browser)
- **Canvas2D** — Fallback canvas-based rendering
- **Auto** — Automatically selects WebGPU if available, falls back to Canvas2D

Configure the default renderer via the `--renderer` CLI flag:

```sh
booba serve --renderer webgpu    # Force WebGPU
booba serve --renderer canvas2d  # Force Canvas2D
booba serve --renderer auto      # Auto-select (default)
```

Clients can override the server's default via the `?renderer=` query parameter:
- `http://localhost:8080/?renderer=canvas2d` — Force Canvas2D
- `http://localhost:8080/?renderer=webgpu` — Force WebGPU
- `http://localhost:8080/?renderer=auto` — Auto-select

In the browser, click the renderer badge in the bottom-right corner to toggle between WebGPU and Canvas2D.

## Command Documentation

The `booba` CLI is built on [spf13/cobra](https://github.com/spf13/cobra) and ships generated documentation alongside the binary:

- **Man pages** — `docs/man/booba.1` and one file per subcommand. Install with `cp docs/man/*.1 /usr/local/share/man/man1/`.
- **Markdown** — `docs/markdown/booba.md` and subcommand files, suitable for wikis or docs sites.
- **Shell completions** — `completions/booba.{bash,zsh,fish}`. Source the appropriate file from your shell rc, or install to your system's completion directory.

Regenerate everything after changing commands or flags:

```sh
task docs:build
```

The hidden `booba docs` subcommand drives this: `booba docs man -o <dir>`, `booba docs markdown -o <dir>`, and `booba completion <shell>`.

## Releasing

A release is a `v<major>.<minor>.<patch>` tag pushed to `main`; `.github/workflows/release.yml` does the rest.

1. Set `toolchain` in `go.mod` to the newest Go patch release: it builds the programs we publish, standard library fixes included. Set the version in `package.json` (and `package-lock.json`) and date the `CHANGELOG.md` section. Run `task ci`, commit, and push `main`.
2. Tag that commit and push the tag. The tag must equal the `package.json` version, or the npm job stops.
3. The `release-binaries` job re-checks the embedded assets and ntwebterm's provenance, then runs [GoReleaser](https://goreleaser.com) and attests the archives.
4. The `publish-npm` job packs and attests the npm tarball and stages it on npmjs.com. Approve it there with 2FA (`npm stage list @nimbleterminal/booba`, `npm stage approve <stage-id>`), then re-run the `publish-npm` job to publish the GitHub Packages mirror. [docs/NPM.md](docs/NPM.md#publishing) has the details and the one-time setup.

Repository variables switch the jobs on:

| Variable | Effect when `true` |
|----------|--------------------|
| `RELEASE_ENABLED` | Run the binary release job. Everything else depends on it. |
| `NPMJS_ENABLED` | Stage the npm package on npmjs.com. |
| `GH_PACKAGES_ENABLED` | Publish the npm package to GitHub Packages: after npmjs.com has the version when `NPMJS_ENABLED` is set, directly otherwise. |

Verify a downloaded archive or tarball with `gh attestation verify <file> --repo NimbleTerminal/booba`.

### Release CI secrets

Every release needs these secrets. Without them the release stops before it publishes anything, because we do not publish unsigned macOS programs. Snapshots, in CI and locally, are not signed.

| Secret | Purpose |
|--------|---------|
| `GITHUB_TOKEN` | Automatically provided by GitHub Actions. Used to create the GitHub Release and upload artifacts. |
| `MACOS_SIGN_P12` | Base64-encoded Apple Developer ID Application certificate (`.p12`). Enables macOS code signing. |
| `MACOS_SIGN_PASSWORD` | Password for the `MACOS_SIGN_P12` certificate. |
| `MACOS_NOTARY_ISSUER_ID` | Apple App Store Connect Team / Notary issuer ID. |
| `MACOS_NOTARY_KEY_ID` | App Store Connect API key ID for notarization. |
| `MACOS_NOTARY_KEY` | App Store Connect API private key (PKCS8 `.p8` content). |

To set up macOS signing:
1. Export your Developer ID Application certificate from Keychain as `.p12`.
2. Base64-encode it: `base64 -i cert.p12 | pbcopy`
3. Paste the result into a repository secret named `MACOS_SIGN_P12`.
4. Add the certificate password as `MACOS_SIGN_PASSWORD`.
5. Create an App Store Connect API key with **Developer** role and copy the Issuer ID, Key ID, and private key content into the corresponding secrets.

The `etc/entitlements.plist` file relaxes the macOS hardened runtime for Go binaries (JIT, unsigned executable memory, and library validation are allowed). Adjust it if you introduce features that require additional entitlements.

## Served Bubble Tea shutdown

A native PTY session reserves its terminal for the Bubble Tea run after the model
factory returns. Closing the session cancels its context, requests a graceful
`Program.Quit`, and waits for `Run` to finish before closing the PTY. A disconnect
also drains terminal output so the renderer can finish without a client reader.
Resizes stop once closing begins. This ordering prevents a BSD/macOS cancelreader
from accessing a file descriptor concurrently with `os.File.Close`.

Do not replace graceful quit with `Program.Kill` or context-forced program
shutdown: Bubble Tea's forced path can skip joining its input reader. Model
factories may decline a session by closing it before returning.

## Dependency refresh notes

Booba uses Bubble Tea v2.5.0 (upstream, no fork) since January 2027. The
December 2026 refresh brought `@nimbleterminal/ntwebterm` v0.7.1, Vitest 5,
Happy DOM 21, and golangci-lint v2.15.0. TypeScript remains at 5.9.3: TypeScript 7.0.2's
built-in WebGPU declarations conflict with the packaged `@webgpu/types`
reference during strict consumer checks. Revisit that upgrade with a declaration
strategy that also supports existing TypeScript consumers; do not hide the
conflict with `skipLibCheck` in the package test.

quic-go (v0.66.0) and webtransport-go (v0.14.0) must be upgraded together:
webtransport-go compiles only against the quic-go `HTTPStream` signature it was
written for.
