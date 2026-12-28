# JavaScript distribution

The JavaScript package `@nimbleterminal/booba` is published to npmjs.com with
signed provenance and mirrored to GitHub Packages. Native binary archives are on
GitHub Releases.

```sh
npm install @nimbleterminal/booba
```

## Package contents

`npm run build` compiles Booba and copies the pinned ntwebterm prebuilt ESM runtime,
Vite chunks, declarations, WASM, and license notices into `dist/ntwebterm/`.
Both JS and declaration imports are rewritten to relative paths. The only published
dependency is `@webgpu/types`, needed by the renderer declarations. The pinned
`@nimbleterminal/ntwebterm` dependency is development-only. Consumers do not need Bun, Zig, or a
separate ntwebterm install.

The package is ESM and browser-oriented; import from `@nimbleterminal/booba`.
The upstream bundle loads its inline WASM payload by default. There is no runtime
CDN dependency. The standalone binary is also exported as
`@nimbleterminal/booba/ghostty-vt.wasm` for applications that need to copy/serve it.
This is the terminal engine, not the application's Go WASM.
Source maps are omitted because packaging rewrites imports after compilation.

The only build prerequisite is `npm ci`.
`npm pack` runs the build through `prepack`, preventing stale dist files from
being shipped. `npm run test:package` installs that tarball in a temporary project
outside the checkout, checks JS imports and strict NodeNext/Bundler declarations,
and exercises the real default and exported WASM. The Node harness supplies
`self.location` for the browser bundle and rejects non-data WASM fetches.
It does not substitute for interactive browser rendering tests.

## Go and TinyGo applications

The developer chooses the compiler for their app. This package ships neither
`app.wasm` nor `wasm_exec.js`, so it does not tie the app to standard Go or TinyGo.
The `connectWasm()` bridge expects `bubbletea_read`, `bubbletea_write`, and
`bubbletea_resize` globals, plus the documented exit notifications; arbitrary
WASM exports alone do not implement that interface. A program that also sets
`bubbletea_push` and calls `bubbletea_notify` has its output read as it is
written; one that does not is polled. See
[WASM mode](../ADAPTER_USAGE.md#2-wasm-mode-pure-embedding).

`booba-assets` selects the runtime shim from the compiler you specify:

```sh
go tool booba-assets web/                     # standard Go (default)
go tool booba-assets --toolchain tinygo web/  # TinyGo from PATH
```

Standard Go uses `go env GOROOT` plus `lib/wasm/wasm_exec.js`; TinyGo uses
`tinygo env TINYGOROOT` plus `targets/wasm_exec.js`. Use the same compiler
installation and environment that built your app. For a versioned or custom
installation, provide the file directly (no compiler lookup is then needed):

```sh
go tool booba-assets --wasm-exec /path/to/compiler/wasm_exec.js web/
```

These options also work with the standalone `booba-assets` binary. The output
reports the source path. Repeat the selection on each scaffold run; the tool
cannot infer the compiler from app.wasm. It reads the shim before changing any
output, so an invalid selection leaves existing assets untouched.

TinyGo documents the requirement to match its shim to its compiler in
[Using WASM](https://tinygo.org/docs/guides/webassembly/wasm/).
This shim choice is necessary, but does not establish that a particular app,
Bubble Tea version, or Booba Go bridge compiles and runs with TinyGo. That needs
a representative TinyGo build-and-browser test. The current demo generator uses
standard Go.

## Publishing

The release workflow's `publish-npm` job runs after the binary release job. It
checks the tag against package.json, runs the package test, packs the tarball
once, attests it, and stages it on npmjs.com. Each target has a repository
variable: `NPMJS_ENABLED=true` for npmjs.com and `GH_PACKAGES_ENABLED=true` for
GitHub Packages. A version already staged or on a registry is skipped, so the
job can be re-run at any point.

With both enabled, a release takes two runs of the job. The first stages the
version on npmjs.com. After you approve it there, re-run the `publish-npm` job
from the release run's page: it finds the version live, checks that npm's tarball
carries this workflow's build attestation for the tag's commit, and copies it to
GitHub Packages. The mirror therefore never carries a version that npmjs.com
does not, nor one that was published by hand. Re-running the job before
approving fails, by design, with instructions. With only `GH_PACKAGES_ENABLED` set, the job publishes there directly.

### npmjs.com

The job stages the release with `npm stage publish`; it is not installable until
a maintainer approves it with two-factor authentication:

```sh
npm stage list @nimbleterminal/booba
npm stage approve <stage-id>
```

No token is stored. The job authenticates with npm trusted publishing (OIDC),
and npm records signed provenance naming this repository and
`.github/workflows/release.yml`. Consumers can check it with
`npm audit signatures`.

One-time setup, by a maintainer of the `nimbleterminal` npm organization with
two-factor authentication enabled and npm 11.15 or later:

1. Create the package by hand. npm can only attach a trusted publisher to a
   package that already exists. Publish a placeholder rather than a real
   release, so that every real version comes from the workflow with provenance:
   in an empty directory, write a `package.json` with only
   `"name": "@nimbleterminal/booba"` and `"version": "0.0.0"`, then run
   `npm publish --access public`. If your `.npmrc` routes the `@nimbleterminal`
   scope to GitHub Packages, remove that line first.
2. Register the trusted publisher:
   `npm trust github @nimbleterminal/booba --repo NimbleTerminal/booba --file release.yml --allow-stage-publish`.
3. Set the repository variable `NPMJS_ENABLED=true`.

The placeholder carries no provenance; every release does. Deprecate it once a
real version is out: `npm deprecate @nimbleterminal/booba@0.0.0 "placeholder"`.

### GitHub Packages

Publishing uses the repository's `GITHUB_TOKEN` with `packages: write`. Check the
package settings after a first publication: GitHub documents private as the
initial default, and `--access public` alone does not establish visibility.

Installing from GitHub Packages needs a scope route and authentication, even for
public packages. Add this to the consumer project's `.npmrc`:

```ini
@nimbleterminal:registry=https://npm.pkg.github.com
```

Then log in with your GitHub username and a personal access token (classic) with
`read:packages` as the password. Keep credentials out of tracked files.

```sh
npm login --scope=@nimbleterminal --auth-type=legacy --registry=https://npm.pkg.github.com
```

That scope route sends every `@nimbleterminal` package to GitHub Packages. Remove
it to install from npmjs.com. See
[GitHub's npm registry documentation](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-npm-registry).
