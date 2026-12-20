# Building InstitutionalCharts

## Requirements

| | Version | Notes |
|---|---|---|
| Rust | stable ≥ the `rust-version` in `Cargo.toml` | via <https://rustup.rs> |
| Node.js | 20 LTS or newer, with npm | builds the web front end |
| C compiler | any | `ring` (TLS) and the bundled SQLite compile C code |

Platform packages (Tauri 2 prerequisites, <https://v2.tauri.app/start/prerequisites/>):

* **Debian/Ubuntu:** `sudo apt install libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev libayatana-appindicator3-dev build-essential pkg-config libssl-dev`
* **Fedora:** `sudo dnf install webkit2gtk4.1-devel gtk3-devel librsvg2-devel libappindicator-gtk3-devel @development-tools`
* **Windows:** Visual Studio Build Tools (MSVC, "Desktop development with C++").
  WebView2 ships with Windows 10/11.
* **macOS:** Xcode Command Line Tools (`xcode-select --install`).

No CMake, NASM, OpenSSL or system SQLite is needed.

## Release packages

Build each package on its own operating system, from the same source folder. First install
the requirements above, then run in the source folder:

```sh
npm ci                     # the app's web dependencies
npm ci --prefix vela       # the charting library's dependencies (vendored source)
```

| Platform | Command | Installers written to |
|---|---|---|
| Linux (x86_64) | `npm run build:release -- --bundles deb,rpm` | `target/release/bundle/deb/`, `target/release/bundle/rpm/` |
| Windows (x64) | `npm run build:release` | `target\release\bundle\msi\` and `target\release\bundle\nsis\` (`-setup.exe`) |
| macOS, Apple Silicon | `npm run build:release -- --target aarch64-apple-darwin --bundles app,dmg` | `target/aarch64-apple-darwin/release/bundle/dmg/` |
| macOS, Intel | `npm run build:release -- --target x86_64-apple-darwin --bundles app,dmg` | `target/x86_64-apple-darwin/release/bundle/dmg/` |

With `CARGO_TARGET_DIR` set, `target` is that folder.

`npm run build:release` runs `tauri build` with the arguments after `--`, adding rustc's
`--remap-path-prefix` for the home, source, Cargo and target folders
(`scripts/release-build.mjs`). The executables then name source files as `/cargo/registry/…`
or relative paths, not the build machine's folders and user name. Plain `npx tauri build`
makes the same app, with those folder names left in.

* **Linux:** the package works on systems at least as new as the one it was built on (glibc).
  Release 0.5.7 was built on Ubuntu 26.04 and needs glibc 2.34: Ubuntu 22.04+, Debian 12+
  or Fedora 36+.
* **Windows:** the `.msi` needs Windows' optional feature VBSCRIPT (Tauri prerequisites). If
  Windows lacks the WebView2 runtime, the installer downloads it.
* **macOS:** install both Rust targets once: `rustup target add aarch64-apple-darwin
  x86_64-apple-darwin`. Either Mac builds both `.dmg` files. Each one packs Claude Desktop's
  extension server for its own processor.

### Signing

* **macOS** (Apple Developer account; <https://v2.tauri.app/distribute/sign/macos/>): with a
  *Developer ID Application* certificate in the keychain, set these before the build
  commands above. Tauri then signs, notarizes and staples the `.app` and `.dmg`:

  ```sh
  export APPLE_SIGNING_IDENTITY="Developer ID Application: <Name> (<TEAMID>)"
  export APPLE_ID="<apple id email>" APPLE_PASSWORD="<app-specific password>" APPLE_TEAM_ID="<TEAMID>"
  ```

  (Alternatively, an App Store Connect API key: `APPLE_API_ISSUER`, `APPLE_API_KEY`,
  `APPLE_API_KEY_PATH`.) `security find-identity -v -p codesigning` lists the identity.
* **Windows** (<https://v2.tauri.app/distribute/sign/windows/>): unsigned installers run,
  but SmartScreen warns. To sign, set `bundle.windows.certificateThumbprint`,
  `digestAlgorithm` (`sha256`) and `timestampUrl` in `src-tauri/tauri.conf.json` for a
  code-signing certificate installed on the build machine, or a `signCommand` for a cloud
  signing service.
* **Linux:** none needed. The `.rpm` can be GPG-signed with `TAURI_SIGNING_RPM_KEY` and
  `TAURI_SIGNING_RPM_KEY_PASSPHRASE`.

### Checksums

```sh
sha256sum <installer files> > SHA256SUMS            # macOS: shasum -a 256 <files>
                                                    # Windows: Get-FileHash <file> -Algorithm SHA256
```

The build also makes Claude Desktop's extension, `src-tauri/resources/institutionalcharts.mcpb`
(`npm run build:mcpb`, run by `tauri build` before bundling): the standalone
`institutionalcharts-mcp` server and `src-tauri/mcpb/manifest.json`, checked and packed with
Anthropic's `mcpb` CLI (a pinned dev dependency). Run it alone with `npm run build:mcpb`.

Gemini and Grok are postponed (release builds have no relay). For development, a build that knows a relay's address offers them:

```sh
INSTITUTIONALCHARTS_RELAY_URL=https://relay.example.org npm run build
```

### The relay (`relay/`)

A Cloudflare Worker with a Durable Object (see ARCHITECTURE.md, "Chat apps on the web").

```sh
cd relay && npm ci
npm run typecheck
npm run dev            # wrangler dev --local on 127.0.0.1:8787: no account, nothing published
npm run deploy         # wrangler deploy: needs a Cloudflare account (npx wrangler login)
```

A debug build can use a local relay: run the app with
`INSTITUTIONALCHARTS_RELAY_URL=http://127.0.0.1:8787`.

## Develop

```sh
npm run dev            # Vite dev server on 127.0.0.1:5199 + the app with hot reload
npm run typecheck
npm test               # front-end unit tests (vitest)
cargo test --workspace # Rust unit tests
cargo clippy --workspace --all-targets
```

Vela's own checks (run inside `vela/`): `npm ci && npm run typecheck && npx vitest run`.

### Live exchange probe

`cargo run -p institutionalcharts-market --example live_probe -- [venue ids]` walks real history
on each venue back to its start. It checks continuity (no gaps the exchange does not
have, no duplicates), opens live streams and prints request and weight accounting. It
uses the network, within each exchange's public limits.

### In-app self-test (debug builds only)

```sh
npm run build:web
cargo build -p institutionalcharts --features tauri/custom-protocol
INSTITUTIONALCHARTS_SELFTEST=/tmp/cd-test INSTITUTIONALCHARTS_DATA_DIR=/tmp/cd-data \
  target/debug/institutionalcharts
```

This drives the real window against the live exchanges:

* instrument lists and live candles
* scroll-back to the start of history on several venues
* per-instrument drawings, rapid switching, alerts, stream release and rate-limit counters

`INSTITUTIONALCHARTS_SELFTEST_SUITES` picks the suites (comma-separated, default `all` =
`core,tour,ws`):

* `core`: the checks above;
* `ws`: watchlists (ticker coverage and traffic for 300 instruments), symbol search and
  the indicator library (every indicator added and removed);
* `persist1` then `persist2`: restart persistence. Run `persist1`, let the app exit, wait
  a minute or more, then run `persist2` **with the same `INSTITUTIONALCHARTS_DATA_DIR`**. Phase 2
  checks the restored chart, drawing, indicator and watchlist, and that alerts caught up
  on the downtime exactly as the exchange's 1-minute candles crossed their levels.

It writes `report.json` and screenshots into `INSTITUTIONALCHARTS_SELFTEST`, and uses a throwaway
data directory. Release builds ignore all three variables.

## Reproducibility

* `Cargo.lock` and `package-lock.json` are part of the source tree. Use `npm ci` and
  `cargo build --locked`.
* The Vela charting library is vendored as source in `vela/`, so no unpublished package
  is fetched. Its changes are listed in `vela/INSTITUTIONALCHARTS-PATCHES.md`.
* LICENSE, NOTICE and the third-party licence lists ship in every package, in the app's
  `licenses/` resource folder (`bundle.resources`), and on Linux also under
  `/usr/share/doc/institutional-charts/` (`bundle.linux.deb.files` / `rpm.files`):
  * npm: Vite's built-in `build.license` writes `dist/licenses/web-dependencies.md` on
    every web build, listing exactly the bundled packages;
  * Rust: `npm run licenses` (cargo-about, `cargo install cargo-about --features cli`)
    regenerates `licenses/rust-crates.txt` from `about.toml` and `about.hbs`. Run it
    before a release whenever `Cargo.lock` changed. It fails on a licence not listed in
    `about.toml`.
* The app icons in `src-tauri/icons/` are generated from `assets/icon.svg` (the brand
  logo's mark and colours) with Tauri's `npx tauri icon assets/icon.svg`. The command also
  writes `android/` and `ios/` folders there; the app has no mobile build, so they are not
  kept.

## Note for development on a slow or non-POSIX data drive

The toolchain, `node_modules` and build outputs can live on a native filesystem while
the source stays elsewhere:

* set `CARGO_TARGET_DIR`;
* install `node_modules` into a native directory and symlink it into the project.
  `vite.config.ts` allows symlinked module paths.
