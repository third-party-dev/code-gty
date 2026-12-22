# code-gty

A VS Code extension that shows a Ghostty-emulated terminal in an editor tab. It implements [PLAN.md](PLAN.md), with the terminal itself rebuilt on libghostty-vt as described in [PLAN-redo.md](PLAN-redo.md). The user-facing description is in [extension/README.md](extension/README.md).

## Layout

| Path | What it is |
| --- | --- |
| `sidecar/` | Rust PTY broker (`gty-sidecar`, also a library the app links): spawns shells with `portable-pty`, multiplexes sessions over stdin/stdout frames, handles flow control, coalescing, the replay buffer and process-group kill |
| `extension/vt/` | gty-vt: TypeScript bindings for libghostty-vt (WASM), shared by host and webview. `layout.generated.ts` comes from the module's own type manifest (`scripts/gen-vt-layout.mjs`) |
| `extension/src/engine/` | The authoritative engine per session: every byte from the sidecar goes through it; it owns replies and effects and snapshots for webviews |
| `extension/src/core/` | Shared by the extension and the native app, free of `vscode` and Node: the per-tab session (`session.ts`), the sidecar protocol client over any transport, settings to page config, and the `Platform`/`TerminalView` interfaces each host implements |
| `extension/src/` | Extension host (TypeScript): the VS Code platform and panel view, manager, settings, environment, profiles, links, clipboard, serializer, exported API |
| `extension/native/` | The native app's page host: the core session with a window view, a native platform and the daemon over a WebSocket (bundled to `app/assets/app.js`) |
| `app/` | [`gty`](app/README.md), the terminal as a desktop app (Rust: tao + wry, the sidecar linked in as its daemon), one file per platform: Linux (x64, arm64, armhf) and Alpine (x64, arm64) as self-launching scripts, Windows (x64, arm64) as exes |
| `app/browser/` | `gty-browser`: browser mode for Linux, static, built into each Linux file beside the app, which carries the page once for both (the `page-payload` feature); `sidecar/src/native/` has the code it shares with the app (daemon client, bridge, browser mode) |
| `extension/src/shared/` | Code used by both the host and the webview: message schema and validation, key pass-through, paste preparation |
| `extension/term/` | gty-term: the browser terminal on a mirror engine: canvas renderer, sprites, keyboard/IME, mouse, selection, find, links, images |
| `extension/webview/` | Webview glue (bundled to `media/webview.js`): messages, settings, pass-through keys, clipboard |
| `vt-wasm/` | `build.sh` builds `extension/media/ghostty-vt.wasm` (libghostty-vt 1.0.2, wasm32-wasi, Zig 0.17) with the patches in `vt-wasm/patches` |
| `extension/shell-integration/` | bash, zsh, fish and PowerShell scripts that emit OSC 133 and OSC 7 |
| `extension/test/` | `unit`, `conformance` (real sidecar), `webview` (Chromium), `integration` (VS Code under Xvfb), `e2e` (code-server) |
| `docs/` | [Protocol](docs/protocol.md), [spike findings](docs/spikes.md) (including the libghostty-vt Phase 0 measurements), [release checklist](docs/release-checklist.md) |

## Building and testing

Docker with BuildKit is the only requirement. `build.sh` runs the builds:

```sh
./build.sh              # everything, every platform: VSIXes into ./dist, native apps into ./dist/app
./build.sh vsix --linux # just the Linux and Alpine VSIXes (faster)
./build.sh test         # all container tests
./build.sh --help       # the rest: app, audit, wasm, --out DIR, --no-cache
```

The same with Docker directly, and the targets `build.sh` does not cover:

```sh
# VSIXes for linux-x64, linux-arm64, alpine-x64 and alpine-arm64, plus SHA256SUMS, into ./dist
docker build --target dist --output type=local,dest=dist .

# Every platform (adds darwin-x64, darwin-arm64, win32-x64, win32-arm64)
docker build --target dist --build-arg SIDECAR_TARGETS=all --output type=local,dest=dist .

# All container tests: clippy + cargo test, conformance and shell integration,
# Debian/Alpine portability, webview in Chromium, Firefox and WebKit, VS Code
# integration under Xvfb
docker build --target ci .

# Licence and advisory audit of the Rust dependencies
docker build --target sidecar-audit .

# Browser end to end against code-server (needs ./dist from the first command);
# GTY_BROWSER=firefox or webkit for the other engines
docker compose run --rm e2e

# Just the libghostty-vt module, into extension/media
docker build --target vt-wasm-out --output type=local,dest=extension/media .

# Try it in a browser at http://localhost:8080
docker compose up dev

# The native app (app/README.md) for every platform, into ./dist/app: Linux,
# Alpine and Windows, and macOS cross-built with Apple's SDK (development only)
docker build --target app-out --output type=local,dest=dist/app .
```

Individual test stages can be built on their own, for example `docker build --target test-webview .`. The integration stage tests against VS Code 1.90.0 (the minimum supported version) by default; use `--build-arg VSCODE_TEST_VERSION=stable` for the latest.

### Local development

Open the repo in the dev container (`.devcontainer/`), or with Node 22 and Rust installed:

```sh
cd sidecar && cargo build
# extension/media/ghostty-vt.wasm: docker build --target vt-wasm-out (above),
# or vt-wasm/build.sh extension/media with Zig 0.17 and minisign installed
cd ../extension && npm ci && npm run build
npm run test:unit && npm run test:conformance
```

Then press F5 from the `extension` folder, or start VS Code with `--extensionDevelopmentPath=extension`. Without a packaged `bin/` folder, the extension falls back to `../sidecar/target/{release,debug}/gty-sidecar` and logs that the binary is unverified.

## Continuous integration and releases

GitHub Actions builds and tests everything on each push to the `publish` branch and each pull request into it, and when started by hand ([.github/workflows/build.yml](.github/workflows/build.yml)). Nothing runs for `main`: push or merge into `publish` to build.

| Job | Runs on | Does |
|---|---|---|
| `test` | Ubuntu | `docker build --target ci` (every container test above) |
| `docker` | Ubuntu | the eight VSIXes (`dist`, every platform), the Linux and Windows apps (`app-out-linux-windows`), and the page the macOS app embeds |
| `macos` | macOS (Apple Silicon) | the macOS app for arm64 and x64 with Apple's toolchain: clippy, `--selftest`, the `.app` bundle, signing and notarization when the signing secrets are set (ad hoc otherwise) |
| `windows` | Windows x64 and arm64 | the Windows exes start and run `cmd.exe` in a ConPTY |
| `linux-arm64` | Ubuntu on arm64 | `gty-linux-arm64` end to end under Xvfb (window, typing, clipboard) |

The arm64 runners are free for public repositories only, so a private repository runs the x64 jobs alone.

A tag `vX.Y.Z` on a commit of `publish` releases that version ([.github/workflows/release.yml](.github/workflows/release.yml), steps below): a **draft** GitHub release with every file, and the extension published to the VS Code Marketplace (for VS Code) and Open VSX (for VSCodium, code-server and Coder).

| Secret | For |
|---|---|
| `VSCE_PAT` | VS Code Marketplace (skipped when unset) |
| `OVSX_PAT` | Open VSX (skipped when unset) |
| `MACOS_CERTIFICATE`, `MACOS_CERTIFICATE_PASSWORD` | a Developer ID Application certificate (`.p12`, base64) to sign the macOS app |
| `APPLE_ID`, `APPLE_TEAM_ID`, `APPLE_APP_PASSWORD` | notarizing it (an app-specific password) |

### Release flow

**Once, before the first release**

1. Set the real `publisher` and `repository` in `extension/package.json` (they are placeholders, see the decisions below), and create the publisher on the [VS Code Marketplace](https://marketplace.visualstudio.com/manage) and a namespace of the same name on [Open VSX](https://open-vsx.org).
2. Create the `publish` branch: `git push origin main:publish`. Protecting it (Settings > Branches: pull requests only, the `build` checks required) makes every release go through a reviewed, green build.
3. Add the secrets from the table above (Settings > Secrets and variables > Actions). Each one is optional; without them that step is skipped.
4. Create the `marketplace` environment (Settings > Environments) and add yourself as a required reviewer, so that publishing waits for an approval. Limiting its deployment tags to `v*` keeps anything else out.
5. Keep the workflow files on `main` as well: GitHub only offers **Run workflow** for workflows on the default branch. Nothing on `main` runs them.

**Each release**

1. On `main`, set the new version:

   ```sh
   ./bump-version.sh minor        # or patch, major, or X.Y.Z; --dry-run shows the changes first
   ./build.sh test
   ```

   The script sets it in `extension/package.json`, the three `Cargo.toml` files, their lock files, and the `Dockerfile`'s `BUILD_ID`s (the build id in `--version` and the unpack directory). `./bump-version.sh --check` checks that they all agree.

   `release.yml` checks the tag against `extension/package.json`. The Cargo versions are the app's (and browser mode's) `--version`, and both unpack their files into a directory named after it.
2. Commit, and bring it to `publish` (a pull request from `main`, or `git push origin main:publish`). `build.yml` runs; its run page has every file as an artifact (`vsix`, `app-linux-windows`, `app-darwin`).
3. Run [docs/release-checklist.md](docs/release-checklist.md) on real machines with those files.
4. Tag the commit on `publish` and push the tag:

   ```sh
   git fetch origin publish
   git tag -a v0.3.0 -m "code-gty 0.3.0" origin/publish
   git push origin v0.3.0
   ```

5. `release.yml` then:
   1. checks that the tagged commit is on `publish`;
   2. builds and tests everything again;
   3. makes a draft GitHub release of the tag, with every VSIX and app file and one `SHA256SUMS`;
   4. waits for approval in the `marketplace` environment, then publishes the eight VSIXes to the VS Code Marketplace and Open VSX.
6. Open the draft (Releases), edit the generated notes, and **Publish release**.
7. Check the listings: install from the Extensions view in VS Code (Marketplace) and in VSCodium or code-server (Open VSX).

**When something fails**

- **Before the publish job:** fix it on `main`, bring it to `publish`, then delete the draft release and the tag and tag again:

  ```sh
  git push --delete origin v0.3.0 && git tag -d v0.3.0
  ```

- **After publishing to a marketplace:** a version cannot be published twice to either marketplace, so release the fix as the next patch version. If only one of them failed (Open VSX after the Marketplace succeeded, say), publish to that one from a local machine with the VSIXes from the run, `npx --yes ovsx@1.3.0 publish code-gty-*.vsix`, because re-running the job would fail on the one already done.

**From a local machine**

Publishing from a local machine still works, with the same files:

```sh
docker build --target release \
  --secret id=vsce_pat,env=VSCE_PAT --secret id=ovsx_pat,env=OVSX_PAT \
  --build-arg SIDECAR_TARGETS=all .
```

The tokens are BuildKit secrets, so they never end up in an image layer, and no test stage can read them. Before publishing, run [docs/release-checklist.md](docs/release-checklist.md) on real machines.

## Decisions taken for the plan's open questions

These are defaults to confirm or change:

1. **Windows** is built (GNU target, cross-compiled with Zig) but untested. Treat it as preview until the checklist has been run on Windows.
2. **Sessions survive reloads and closed windows** (`codeGty.persistentSessions`, on by default, following `terminal.integrated.enablePersistentSessions`). A per-user sidecar daemon keeps them, and the next window of the workspace reattaches its tabs with an exact snapshot of the screen. **Ghostty: Manage Sessions…** lists them, opens one in the current window (moving it from another window, like `tmux attach -d`) or kills it. With the setting off, a reload restores the tab with a fresh shell in the same directory.
3. **Oldest VS Code version** is 1.90 (`engines.vscode`). Floating editor windows need 1.85 or later.
4. **Manual checklist** for Windows, macOS, Remote SSH and WSL, in `docs/release-checklist.md`.
5. **Name, publisher and licence** are placeholders: `code-gty`, publisher `code-gty`, MIT. libghostty-vt is MIT, so it is compatible with MIT and most other licences. Change `publisher` and `repository` in `extension/package.json` before publishing.
6. **No telemetry.**

## Decisions taken for PLAN-redo.md

1. **Two engines**: an authoritative libghostty-vt terminal in the extension host and a mirror in the webview, fed the same bytes in order.
2. **Kitty graphics** ship: the module is built from source for wasm32-wasi (the official wasm32-freestanding module disables Kitty graphics). Building it needed two small fixes to upstream, in `vt-wasm/patches`; both are worth sending upstream.
3. **Migration in one release**: ghostty-web and its patches are gone; there is no `codeGty.engine` switch.
4. **`retainContextWhenHidden`** stays on by default. With exact snapshot restore it can be turned off with no loss other than a redraw.
5. **Notifications and progress** are on by default; notifications only when the tab is not focused.
6. **Upstream contributions**: not sent. The two patches and the JavaScript bindings are candidates, if you agree.

