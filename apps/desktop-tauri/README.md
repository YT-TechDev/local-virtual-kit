# LVK Studio (Tauri desktop foundation)

`@lvk/desktop-tauri` is the v0.17.0 foundation for a Tauri v2 desktop app that can later replace the Electron shell in `apps/desktop` without changing Native Core, the MotionFrame contract, or Web Preview behavior.

**Current scope:** the app runs a built-in dummy avatar driven by **simulated** motion. It does not access a camera, does not start or talk to Native Core, does not consume MotionFrame data, and does not serve an OBS endpoint. Electron remains the working desktop app.

## Layout

```txt
apps/desktop-tauri/
  src/                React UI (layout, theme, i18n, dummy avatar, simulation)
  src-tauri/          Rust backend (window lifecycle, settings persistence)
  fixtures/settings/  Shared settings fixture checked by Rust and TypeScript tests
```

## Responsibilities

| Layer | Owns                                                                                                                                                       | Does not own                                                    |
| ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| React | layout, UI state, theme, translations, R3F dummy avatar, simulated tracking                                                                                | filesystem, processes, camera, tracking, network                |
| Rust  | window creation, navigation, and close policy; typed, versioned, validated settings persistence through `settings_load`, `settings_save`, `settings_reset` | tracking, MotionFrame, OBS, any other command or plugin surface |

The settings model and store in `src-tauri/src/settings/` do not depend on Tauri.

## Commands

Run from the repository root after `pnpm install --frozen-lockfile`.

```bash
# Desktop window loading the Vite dev server
pnpm --filter @lvk/desktop-tauri tauri:dev

# Release build of the app binary, no installer bundle
pnpm --filter @lvk/desktop-tauri tauri:build

# Browser-only UI development (in-memory mock persistence, nothing is saved)
pnpm --filter @lvk/desktop-tauri dev:web

# Frontend checks
pnpm --filter @lvk/desktop-tauri typecheck
pnpm --filter @lvk/desktop-tauri lint
pnpm --filter @lvk/desktop-tauri test
pnpm --filter @lvk/desktop-tauri build
```

Rust checks, from `apps/desktop-tauri/src-tauri` (the crate embeds `../dist`, so build the frontend first):

```bash
cargo fmt --all -- --check
cargo check --locked
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
```

The release binary is written to `src-tauri/target/release/lvk-studio` (`lvk-studio.exe` on Windows).

Prerequisites: Rust 1.92 or newer. Windows needs the Microsoft C++ Build Tools and the WebView2 Runtime (preinstalled on current Windows 10/11). Linux needs `libwebkit2gtk-4.1-dev`.

## Settings

Settings are stored as `settings.json` in the platform config directory under the app identifier `io.github.yt-techdev.lvk-studio`:

| Platform | Path                                                                           |
| -------- | ------------------------------------------------------------------------------ |
| Windows  | `%APPDATA%\io.github.yt-techdev.lvk-studio\settings.json`                      |
| Linux    | `$XDG_CONFIG_HOME/io.github.yt-techdev.lvk-studio/settings.json` (`~/.config`) |
| macOS    | `~/Library/Application Support/io.github.yt-techdev.lvk-studio/settings.json`  |

- The document is `{ "schemaVersion": 1, "settings": { ... } }`; the defaults are in `fixtures/settings/default-settings.v1.json`.
- Rust validates every load and save (unknown fields, out-of-range values, and unsupported versions are rejected).
- Writes are atomic: a temporary file in the same directory is flushed and then renamed over `settings.json`.
- A malformed, invalid, or unsupported file is kept as `settings.rejected-<timestamp>.json` and defaults are used.
- If that file cannot be moved aside, or a file exists but cannot be opened, it is left untouched and the UI shows that changes are not saved. Rust itself refuses to save or reset over a file it cannot use (error `recoveryFailed`), so the original is never overwritten or discarded.
- Closing the window waits for the latest change to be written. If that write fails, a dialog offers to keep the app open (to try again) or to close without saving. If the page never answers the close request, a repeated close after 3 seconds exits anyway.
- The simulation state is never persisted.
- Outside Tauri (`dev:web`) an in-memory mock is used and the UI says so. Inside Tauri there is no mock fallback: a backend failure is reported as such.

## Security

- No camera, microphone, network, telemetry, remote assets, or runtime downloads.
- Capability `main-window` grants only the three settings commands and `app_close_response` (the page's answer to a close request); no core or plugin permissions. `withGlobalTauri` is off.
- The production CSP allows only bundled assets and Tauri IPC (`connect-src ipc: http://ipc.localhost`); it is enforced on `tauri:build` binaries. `devCsp` keeps the development allowances (inline styles, the Vite HMR socket) separate, but on desktop `tauri:dev` loads the Vite page directly, so check CSP behavior with a built binary.
- Navigation is limited to the bundled app origin (plus the Vite dev URL in development builds); new windows are denied.

## Known limitations

- Simulation only; Native Core, MotionFrame bridge, camera, calibration, and OBS output are not implemented.
- Only the built-in dummy avatar is available.
- Validation so far ran on Linux (webkit2gtk). Windows (WebView2) runtime behavior must be checked manually.
- React Three Fiber 9.6 with three r184 logs a `THREE.Clock` deprecation warning to the WebView console (third-party, harmless).
