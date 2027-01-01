# LVK Studio (Tauri v2)

Run `pnpm dev:desktop` from the repository root to launch Studio. For the Electron app, use `pnpm dev:desktop:electron`. Both commands run from a source checkout.

Studio previews a built-in avatar. For Native Core sessions, you can also [send motion to Web Preview](#obs-output) for rendering in OBS.

| Source                                          | What runs after Start                                                                                                          | Where                                                                                                      |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| Simulation (default)                            | synthetic motion in the webview; no process, no camera                                                                         | everywhere                                                                                                 |
| Native Core (Dummy)                             | the local Native Core build with its synthetic dummy camera                                                                    | desktop app (Windows, Linux dev)                                                                           |
| Native Core (Camera, experimental)              | Native Core with the [selected webcam](#camera-settings) (OpenCV) and its MediaPipe Face Landmarker helper; face tracking only | desktop app on Windows                                                                                     |
| Native Core (Camera + Upper Body, experimental) | the same with the MediaPipe Pose Landmarker helper as well; face, shoulders, and arms                                          | desktop app on Windows 11, only after a [development opt-in](#native-core-camera--upper-body-experimental) |

Nothing starts by itself. Selecting a source, or turning on the OBS output, starts no process and opens no camera and no port; that takes a separate Start. The source, the OBS choice, and the session are never saved, so every launch begins with Simulation stopped and the OBS output off. Only one source runs at a time.

## Layout

```txt
apps/desktop-tauri/
  src/                     React UI (layout, theme, i18n, dummy avatar, simulation)
  src/runtime/             Runtime sources and the typed Native Core session client
  src-tauri/               Rust backend (window lifecycle, settings, Native Core supervision)
  src-tauri/src/native_runtime/  Routes, launch configuration, process containment, frame validation
  src-tauri/src/motion_bridge/   Localhost MotionFrame WebSocket bridge, the transport of the OBS output
  src-tauri/src/local_preview/   Opens one of the two fixed Web Preview pages in the default browser
  fixtures/settings/       Shared settings defaults and vectors checked by Rust and TypeScript tests
  fixtures/motion-frames/  Shared MotionFrame v1 and v2 vectors checked by Rust and TypeScript tests
```

## Responsibilities

| Layer       | Owns                                                                                                                                                                                                                                                                                                                                                       | Does not own                                                                     |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| React       | layout, UI state, theme, translations, R3F dummy avatar, simulated tracking, source selection, mapping of received frames to the avatar, face-following calibration                                                                                                                                                                                        | filesystem, processes, camera, tracking, network                                 |
| Rust        | window creation, navigation, and close policy; typed, versioned, validated settings persistence through `settings_load`, `settings_save`, `settings_reset`; Native Core launch configuration, containment, and session state through `native_runtime_start`, `_stop`, `_snapshot`; opening one of two fixed Web Preview pages through `local_preview_open` | tracking, camera access, MotionFrame schema, any other command or plugin surface |
| Native Core | camera access, tracking, the MediaPipe helper process, MotionFrame output (unchanged by this app)                                                                                                                                                                                                                                                          | UI, sessions                                                                     |

The settings model and store in `src-tauri/src/settings/` do not depend on Tauri.

## Commands

Prerequisites: Rust 1.92 or newer. Windows needs the Microsoft C++ Build Tools and the WebView2 Runtime (preinstalled on current Windows 10/11). Linux needs `libwebkit2gtk-4.1-dev`.

Run from the repository root after `pnpm install --frozen-lockfile`. For a first run, use `pnpm dev:desktop` and click **Start simulation**. This needs no tracker build, model, webcam or Web Preview server.

```bash
# Desktop window loading the Vite dev server (same as: pnpm dev:desktop)
pnpm --filter @lvk/desktop-tauri tauri:dev

# Release build of the app binary, no installer bundle
pnpm --filter @lvk/desktop-tauri tauri:build

# Browser-only UI development (in-memory mock persistence, nothing is saved, no Native Core).
# The root command pnpm dev:web is a different one: it starts the Web Preview.
pnpm --filter @lvk/desktop-tauri dev:web

# Frontend checks
pnpm --filter @lvk/desktop-tauri typecheck
pnpm --filter @lvk/desktop-tauri lint
pnpm --filter @lvk/desktop-tauri test
pnpm --filter @lvk/desktop-tauri build

# Studio in a real browser (needs an installed Chrome or Edge)
pnpm --filter @lvk/desktop-tauri test:e2e
```

### Browser E2E tests

`test:e2e` starts `dev:web`, opens the Studio in a headless Chrome or Edge, and stops both at the end. It covers the essential interactions: Simulation stopped on entry, start and stop, moving between sections, a changed tracking mode and language, and the error for an invalid camera size. It uses no camera, Native Core, OBS or personal browser profile. A request to another host, an uncaught exception or a `console.error` fails a test, and nothing is retried.

- It uses Vitest and a browser that is already installed, without another package. `LVK_E2E_BROWSER` sets the path of the executable if none is found in the usual places.
- It needs port 1420, so stop `dev:web` or `tauri:dev` first. A server that already runs there is neither tested nor stopped.
- Tests are in `e2e/studio.e2e.mjs`. Find elements by role and accessible name, and wait for a visible state instead of a fixed time. Rules that need no browser belong in the unit tests.
- `e2e/browser.mjs` is a deliberately small driver. If a test needs much more than it has, reconsider a browser testing framework instead of growing it.

A passing run says nothing about saved settings, the desktop window or WebView2, Native Core processes and their cleanup, cameras, MediaPipe, OBS, or a real GPU: settings are kept in memory there, and WebGL is rendered in software. It checks that the preview draws frames, not what they look like.

Rust checks, from `apps/desktop-tauri/src-tauri` (the crate embeds `../dist`, so build the frontend first):

```bash
cargo fmt --all -- --check
cargo check --locked
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked

# Real Native Core through the Rust supervisor (needs a native/tracker-core build; uses no camera)
cargo test --locked -- --ignored real_native_core
```

The tests of the OBS output use its real port, 127.0.0.1:45731, so the Electron app, the standalone bridge, and an LVK Studio session with the OBS output must not run at the same time. Its compatibility check also needs the Native Core build and runs from the repository root:

```bash
pnpm test:tauri-motion-bridge
```

The release binary is written to `src-tauri/target/release/lvk-studio` (`lvk-studio.exe` on Windows).

## Native Core sources

For a camera-free native check, build the tracker using the [root instructions](../../README.md#desktop-sources-and-native-preview). Select **Native Core (Dummy)** under **Runtime source** and press **Start Native Core**. Stop the session before changing sources.

All Native Core sources use the development build in this repository. The app walks up from its own executable to the repository root and starts the first existing file of `native/tracker-core/build/` + (none, `Debug/`, `Release/`, `RelWithDebInfo/`, `MinSizeRel/`) + `lvk-tracker-core(.exe)`. A binary copied out of the repository finds no Native Core.

### Native Core (Camera, experimental): prerequisites

Windows only. Nothing is downloaded or installed by the app; all of this must exist locally first:

1. **Native Core built with OpenCV**, with its runtime DLLs next to `lvk-tracker-core.exe` (including `lvk-fnv1a32.dll`, which the build puts there). See the Windows runtime DLL adjacency contract in [`docs/LOCAL_RUNTIME_CHECKLIST.md`](../../docs/LOCAL_RUNTIME_CHECKLIST.md). A build without OpenCV can run the dummy source only.
2. **A virtual environment of its own with the pinned packages** (Windows x64, CPython 3.11) and a **Face Landmarker model** (`.task`). Other MediaPipe versions are refused, see [MediaPipe version](#mediapipe-version). From the repository root, with any local Python 3.11:

   ```powershell
   python -m venv <new-folder>
   <new-folder>\Scripts\python.exe -m pip install --require-hashes --only-binary :all: -r apps\desktop-tauri\mediapipe\requirements-windows-py311.txt
   ```

   This setup step downloads from PyPI; the app itself never does.

3. Two environment variables, set before LVK Studio starts:

   | Variable                         | Value                                              |
   | -------------------------------- | -------------------------------------------------- |
   | `LVK_MEDIAPIPE_SMOKE_PYTHON`     | absolute path of `<new-folder>\Scripts\python.exe` |
   | `LVK_MEDIAPIPE_MODEL_ASSET_PATH` | absolute path of the local model file              |

   `PYTHONPATH` and `PYTHONHOME` must not be set: they could make Python load other packages.

4. Windows camera permission for desktop apps, and no other app using the camera.

Rust checks both files and the repository's helper script before it starts anything: absolute path on a local drive (no network share, also not behind a link or a mapped drive), existing file, an `.exe` as Python, no quotes or control characters, and only characters of the system's ANSI code page, because Native Core receives its arguments in it. A failed check refuses the start with a message that names the variable but never its value. Last, it checks the MediaPipe package. Passing all of this is no proof of function: whether Python, MediaPipe, the model, and the camera work shows when frames arrive.

The webview can name only the route (`dummy`, `camera`, or `cameraUpperBody`), the four numbers of the [camera settings](#camera-settings), and whether to open the OBS output; never a path, argument, or environment value. Everything else is fixed.

### Camera settings

Settings > Camera holds what the next camera session requests from the camera, for both camera sources:

| Setting               | Accepted values      | Default |
| --------------------- | -------------------- | ------- |
| Camera number (index) | whole number, 0-16   | 0       |
| Requested width       | whole number, 1-7680 | 640     |
| Requested height      | whole number, 1-4320 | 480     |
| Requested capture FPS | number, 1-240        | 60      |

- These are requests. The camera or its driver may deliver another size or frame rate, and the app does not measure it. The preview FPS is a separate setting.
- LVK Studio does not search for cameras or test them, and editing a value opens nothing.
- An invalid value is shown as such and is not saved or corrected. Until it is fixed, the camera sources cannot be started.
- Each Start sends the values shown at that moment. Rust checks them again before it opens a port, prepares a tracker, or launches anything, and refuses the start if one is invalid (`cameraConfigInvalid`). Nothing else is tried instead.
- A session keeps the values it was started with, and the session panel shows those. While a session exists or may exist, the settings can be neither edited nor reset.
- The MediaPipe helper takes frames of up to 32 MiB (width x height x 3 bytes). No face can be tracked in larger ones, such as 7680x4320, although the setting allows them. The page says so while the values on it ask for such a size. That is only advice: the values are kept and sent as they are, and the camera may deliver another size.

### Native Core (Camera + Upper Body, experimental)

This experimental development route requires explicit opt-in and is unsupported in releases. [Windows webcam testing](https://github.com/YT-TechDev/local-virtual-kit/issues/672#issuecomment-8194806527) showed face and upper-body movement in Studio and Web Preview, with some partial or interrupted observations. Platform qualification remains pending (see [Tracking specification](../../docs/TRACKING_SPEC.md) §20.12).

It needs everything from the previous section, and:

1. **An x64 Windows 11 workstation, build 26200 or later.** Native Core checks this itself and refuses any other host, including Windows Server.
2. **A local Pose Landmarker model** (`.task`).
3. Two more environment variables, set before LVK Studio starts:

   | Variable                              | Value                                 |
   | ------------------------------------- | ------------------------------------- |
   | `LVK_DEV_UPPER_BODY_TRACKING`         | exactly `1`                           |
   | `LVK_MEDIAPIPE_POSE_MODEL_ASSET_PATH` | absolute path of the local model file |

The opt-in only makes the source selectable; like every source it runs after a separate Start and is not remembered. The Pose model, the repository's Pose helper script, and `lvk-fnv1a32.dll` next to `lvk-tracker-core.exe` are checked by the same rules as the other files, and the same verified MediaPipe build is required.

If the route cannot start, the session ends with an error; the face-only source is never started in its place.

Face and upper body are tracked independently. If only the Pose helper fails, the face goes on. What happens to the upper body depends on the failure:

- **An eligible result timeout is recovered automatically**, within limits. Native Core, not LVK Studio, replaces the Pose helper. This requires an earlier successful Pose exchange in the session, verified process integrity, and the confirmed end of the previous helper. Each failure streak has three attempts, after delays of 1, 3, and 5 seconds. Successful exchanges that continue for at least 60 seconds without a long gap restore all three.
- **Any other Pose failure is final for the session.** Examples are a first or replacement helper that does not start or become ready, invalid output, and a result timeout with no attempt left. The upper body is shown as failed until the session is restarted. A loss of containment integrity ends the whole session.
- **Losing the body is not a failure.** If no body is found, an arm is hidden, or an observation expires, the helper keeps running and nothing is restarted.

Process containment, confirmed cleanup, and Stop work the same during a recovery. A recovery does not remove the cause of a timeout. The exact rules are in the [Tracking specification](../../docs/TRACKING_SPEC.md#188-bounded-automatic-recovery-676) §18.8; for what LVK Studio shows, see [Diagnostics](#diagnostics).

What is tracked depends only on the source. The tracking mode in the settings applies to the simulation.

### MediaPipe version

LVK is local-only, but published MediaPipe versions differ in this respect. Before every camera start, Rust therefore requires the verified build, `mediapipe` 0.10.33 on Python 3.11: an isolated virtual environment (no system packages) with exactly this version, and with exactly the native library of its PyPI wheel, compared by size and SHA-256. Anything else is refused before a process starts.

What the choice rests on (December 2026):

| `mediapipe`    | Windows wheel: networking libraries linked by its native files | Unmodified helper on Linux without network, 45 s of frames and a normal stop |
| -------------- | -------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| 0.10.33        | none                                                           | no socket was ever created, also not in 5 minutes                            |
| 0.10.35        | WinINet, with an uploader for `play.googleapis.com/log`        | tried to resolve a host name when the session ended                          |
| 1.0.0 to 1.5.0 | WinINet, same uploader                                         | not run                                                                      |

0.10.33 is the newest version without the uploader. Its Python code differs from 0.10.35, the version of this repository's earlier Windows validation reports, only in the CA certificates it passes to the native library and in converter tools that the helper does not use. The tracking results of both for the same frames were identical.

Two other packages of the environment have code that could use a network: OpenCV's FFmpeg plugin, which is loaded only to open videos, and Python's own `socket` module. The helper uses neither, and created no socket in those runs.

Limits of this safeguard:

- It checks files, not traffic. LVK neither observes nor blocks network traffic. Real Windows behavior has to be confirmed there with a network trace.
- It checks only the native library and version of the MediaPipe package. The other packages are pinned by the requirements file, not checked at start.
- It covers this app only. The Electron app and its development routes accept any MediaPipe version.
- 0.10.33 is from March 2026 and will not get fixes. Of the 18 pinned packages, only `pillow` 13.0.0 has a known advisory, CVE-2026-137940 (a crash in `ImageMath`), without a fixed version. No package of the set other than Pillow itself uses `ImageMath`.

To move to another version, repeat both checks above, check the resolved packages for known advisories, and then change the constant in `src-tauri/src/native_runtime/mediapipe_package.rs` and the requirements file together.

### What the UI tells apart

- **Starting** → process started, no valid MotionFrame yet. **Receiving** → frames arrive. **Face tracked / No face tracked** → the tracking status inside those frames. Without a tracked face, or without fresh frames, the avatar is neutral; nothing is synthesized. With the dummy and the face-only camera source the arms stay neutral, because these send face data only.
- **No current frames** → the latest frame is more than 1800 ms old. The avatar, the status, and "Use current position" follow one rule (`runtime/frameFreshness.ts`): the age that Rust reports, plus the whole duration of the request, plus the time since. It takes effect on time, also while a request stays unanswered, and ends with the next fresh frame. It does not mean that Native Core stopped, that the camera was released, or that the OBS output ended.
- The upper body expires on its own, earlier or later than the face. While only the upper body is current, the preview says so instead of reporting that nothing is tracked.
- If the backend has not answered for 1800 ms during a session, the last reported state is shown as such, and the state of the OBS output as unknown until the next answer.
- If Native Core cannot start MediaPipe or open the camera, it exits and the session ends with an error. No other source, camera backend, or tracking backend takes its place.
- If the result of a request is lost, or after a webview reload, the state is unknown until the backend answers. Until then Start and source changes are refused, Stop is available, and the session is not labeled with a route unless that is known.

### Upper-body data

Only the upper-body source sends MotionFrame v2; the other two send Face-only v1. On the way from Native Core to the 3D avatar:

- **Rust, per frame** (`native_runtime/frame.rs`): a session has one MotionFrame version, fixed by its route. Frames of the other version, invalid or oversized frames, and non-increasing timestamps are counted and change nothing else.
- **Rust, per observation** (`native_runtime/upper_body.rs`): the ordering, repeat, 400 ms, and terminal-failure rules of [`docs/MOTION_PROTOCOL.md`](../../docs/MOTION_PROTOCOL.md) §10.14 run on every accepted frame, not on the frames a poll happens to see. The result is a private addition to the snapshot, `effectiveUpperBody`: the region that may be shown and how many milliseconds it stays usable, or `null` without v2 frames. It is not part of MotionFrame.
- **Webview** (`runtime/nativeUpperBody.ts`): validates that value with `@lvk/motion-protocol` and counts the remaining time from its own request, so a slow, repeated, or missing response never extends it. The frame's own `upperBody` is never passed on.
- **Avatar** (`avatar/upperBodyMapping.ts`, `avatar/upperBodyPresentation.ts`): turns the torso, upper arms, and forearms as described in [`docs/MOTION_MAPPING.md`](../../docs/MOTION_MAPPING.md) §8, independent of the Face. The one difference from Web Preview is neutral: arm segments without data point along this avatar's slightly spread rest pose instead of straight down. The 2D fallback shows the Face only.

### Process containment (Windows)

Native Core is created suspended in a Job Object owned by LVK Studio, its membership is verified, and only then is it resumed; if that fails, it never runs. The Python helper and everything it starts inherit the Job. Stop, a normal close, and an exit of Native Core end the whole tree and confirm it; an unconfirmed end blocks the next start and keeps the window open. The same holds for the end of the [OBS output](#obs-output). If LVK Studio itself is terminated, Windows closes the Job and ends the tree.

The upper-body source needs more: Native Core runs its two helpers only for an owner that proves this containment (contained tracker admission, `docs/TRACKING_SPEC.md` §20.10). For this source, Rust passes a private, inheritable, wait-only event handle to the suspended process, starts the session's observers, repeats every ownership check, signals the event, and only then resumes the process, once. Without a signaled event Native Core refuses to start, so it cannot be launched by hand with the same arguments. If LVK Studio itself runs inside a Job Object with UI restrictions, the source is refused.

## OBS output

A Native Core session can offer its motion to the Web Preview in an OBS Browser Source, at the one address that the Web Preview expects: `ws://127.0.0.1:45731/motion`. The address is fixed in Rust; nothing in the app or its settings can change it.

1. Choose a Native Core source, turn on **OBS output for the next session** on the OBS Output page, and press Start.
2. Start the Web Preview yourself, from the repository root: `pnpm dev:web`. LVK Studio does not start it and serves no page.
3. To choose an avatar, open `http://localhost:5173/?source=native` in the OBS Browser Source with **Interact**, then set the Browser Source to `http://localhost:5173/?mode=obs&source=native`. Details are in [`docs/OBS_BROWSER_SOURCE_GUIDE.md`](../../docs/OBS_BROWSER_SOURCE_GUIDE.md).

The page has buttons for these addresses. They act only when pressed:

| Address                                         | Copy | Open in browser |
| ----------------------------------------------- | ---- | --------------- |
| `http://localhost:5173/?source=native`          | yes  | yes             |
| `http://localhost:5173/?mode=obs&source=native` | yes  | yes             |
| `ws://127.0.0.1:45731/motion`                   | yes  | no              |

- **Copy** puts exactly the address on the clipboard and never reads it. If the WebView does not allow that, the page says so. The addresses always stay selectable, so they can be copied by hand.
- **Open in browser** asks the system to open the page in the default browser. The webview names the page, `setup` or `obs`; the address behind it is fixed in Rust (`local_preview/`), and anything else is refused. It works only in the desktop app.
- **Opening starts nothing else**: neither the Web Preview (step 2) nor Native Core, a camera, or OBS. LVK Studio does not check whether the page is reachable. "The system was asked" means only that; without a running Web Preview the browser shows its own error.
- The browser is good for checking that the page loads. OBS has its own browser storage, so an avatar chosen in the default browser is not used there.

What to expect:

- **Off by default, for one session at a time.** The choice is kept in memory only and applies to sessions started while it is on. To change it, stop the session. The simulation has no OBS output.
- **Motion only.** OBS gets the validated MotionFrames, not the picture in LVK Studio. The Web Preview draws its own avatar; the avatar, background, and canvas size chosen in LVK Studio are not sent. LVK Studio does not control OBS.
- **If the port is in use**, for example by the Electron app, the start is refused before Native Core or a camera starts, with a message. Nothing is retried, no other port is tried, and the other program is left alone. Close it, or start with the OBS output off.
- **If the output ends on its own** during a session, the page says so. Tracking in LVK Studio goes on. It is not reopened: stop and start again.
- **Stop, an exit of Native Core, and closing LVK Studio** close the listener and every connection. Only when both the process and the output are confirmed as ended can the next session start and the window close; otherwise Stop, or closing again, retries.

**It is not protected by a password.** The listener accepts connections from this computer only, and its Host and Origin policy keeps other web pages out. Any other program on this computer can connect while the output is open and read the motion data. Camera images, landmarks, raw helper output, and paths are never sent.

In Rust, the native runtime (`native_runtime/supervisor.rs`) owns the only bridge (`motion_bridge/`), opens it for a session before it launches Native Core, and passes it each frame that the session has just accepted. The contract, the limits, and the exact order are in [`docs/MOTION_PROTOCOL.md`](../../docs/MOTION_PROTOCOL.md) §10.16 and [`docs/ARCHITECTURE.md`](../../docs/ARCHITECTURE.md).

## Face-following calibration

Settings > Calibration sets how the avatar in LVK Studio moves with the position of the face, with the bounds and the calculation of the Web Preview. Per axis: subtract the center, clamp to -1..1, take off the deadzone, multiply by the sensitivity.

| Value            | Range   | Default (x / y / z) |
| ---------------- | ------- | ------------------- |
| Neutral position | -1..1   | 0 / 0 / 0           |
| Sensitivity      | 0..8    | 3.2 / 2.4 / 0.9     |
| Deadzone         | 0..0.45 | 0 / 0 / 0           |

- "Use current position" takes the neutral position once, from the latest frame of a running camera session, and only if that frame is fresh and has a tracked face. It is not available for the simulation, the dummy source, or a session whose state is not known, and it is checked again when it is pressed.
- Only the resulting numbers are saved, never frames or other tracking data.
- It applies only where the app draws its own avatar. The tracking, the MotionFrames, the OBS output, head rotation, expression, and the upper body do not change, and without a tracked face the avatar is neutral as before.
- The Web Preview, also in OBS, has its own calibration and does not receive this one.

## Settings

Settings are stored as `settings.json` in the platform config directory under the app identifier `io.github.yt-techdev.lvk-studio`:

| Platform | Path                                                                           |
| -------- | ------------------------------------------------------------------------------ |
| Windows  | `%APPDATA%\io.github.yt-techdev.lvk-studio\settings.json`                      |
| Linux    | `$XDG_CONFIG_HOME/io.github.yt-techdev.lvk-studio/settings.json` (`~/.config`) |
| macOS    | `~/Library/Application Support/io.github.yt-techdev.lvk-studio/settings.json`  |

- The document is `{ "schemaVersion": 2, "settings": { ... } }`; the defaults are in `fixtures/settings/default-settings.v2.json`.
- A valid version 1 file is read with all its values, and the camera and calibration settings, which it does not have, get their defaults. The file itself stays as it is until the next change is saved as version 2. App versions before this one do not read version 2 files.
- Rust validates every load and save (unknown fields, out-of-range values, and unsupported versions are rejected).
- Writes are atomic: a temporary file in the same directory is flushed and then renamed over `settings.json`.
- A malformed, invalid, or unsupported file is kept as `settings.rejected-<timestamp>.json` and defaults are used.
- If that file cannot be moved aside, or a file exists but cannot be opened, it is left untouched and the UI shows that changes are not saved. Rust itself refuses to save or reset over a file it cannot use (error `recoveryFailed`), so the original is never overwritten or discarded.
- Closing the window waits for the latest change to be written. If that write fails, a dialog offers to keep the app open (to try again) or to close without saving. If the page never answers the close request, a repeated close after 3 seconds exits anyway.
- The runtime source, the OBS output choice, and the state of the simulation or Native Core are never persisted.
- Outside Tauri (`dev:web`) an in-memory mock is used and the UI says so. Inside Tauri there is no mock fallback: a backend failure is reported as such.

## Diagnostics

Settings > Diagnostics sums up what the app already knows: its version and environment, the Native Core session and its route, frames and tracking, the requested camera capture, the OBS output, error codes, and whether the settings are stored. Opening the page starts, asks for, and collects nothing.

- **Current, last reported, unknown.** A value from the backend is shown as current only while the backend answers. After a failed or overdue answer it is marked as last reported. While a start or stop is in progress, or its outcome is not known, the state is unknown. The frame counts are from the latest change or refresh of the status.
- **What it does not show.** The requested capture is not what the camera delivers, a started process is not a received frame, and nothing here measures the FPS of the camera or of the tracking.
- **Avatar.** For the upper-body source the text also counts what the avatar of this window found at its rendered frames (`avatar.*`). The Web Preview shows the same counts with `debug=motion`, see `docs/UPPER_BODY_PRESENTATION_DIAGNOSTICS.md`.
- **Tracking helper records (experimental).** For the two camera sources, the page and the text (`helperSession.*`) list what Native Core wrote about a failed helper session: the failure and its category, the timing of a result timeout, how the process of the failed helper was released, and whether the one recovery of that helper session succeeded. Native Core attempts that recovery only after a result timeout; after any other failure no recovery is listed. The automatic Pose recovery is separate and writes none of these records (see below). Rust reads these five kinds of record from the error output of the tracker with a closed grammar (`native_runtime/helper_diagnostics.rs`) and passes on only their listed words and numbers. Every other line is discarded, not stored.
  - The newest 20 records of a session are kept, oldest first, also after it stopped or failed, until the next start. They are held in memory only.
  - `none` means that no record was received, not that the helper is well. `unavailable` is a time that Native Core did not have, unlike a measured `0`. For the inference times alone, `0` can also mean that the helper reported none, because Native Core writes both the same way. A record that comes after a stop was requested is not kept, because the stop itself can end the helper first.
  - A record does not name its helper. With the face source it is the face helper; with the upper-body source, where a face and a pose helper run, it is `unknown`. Why the pose helper failed is in the Pose section.
  - They are evidence for a report. No state, recovery, or decision of the app depends on them, and they do not say why a face was lost.
- **Pose recovery (experimental).** For the upper-body source, the page and the text (`poseRecovery.*`) show the latest record of the [automatic Pose recovery](#native-core-camera--upper-body-experimental) in the running session: its state, the attempts in use and their limit, the latest failure, and the counts of timeouts, replacements, and restored budgets. Rust reads it from the separate `[pose-recovery] v=1` lines of Native Core with a closed grammar (`native_runtime/pose_recovery.rs`). It is cleared when the session ends.
  - Losing sight of the body is not a recovery: the Pose state stays running, and results without a body increase. During a recovery the recovery state says so, the Pose state can be shown as starting, and the upper body as not running.
  - `none` means that no record was received. Native Core writes the first one only after a recoverable timeout, so this says neither that nothing failed nor that a recovery succeeded.
  - Only the latest record is kept. Short states can be missing but are still counted, and waiting times and durations are not reported. The fields are described in [`docs/POSE_RUNTIME_DIAGNOSTICS.md`](../../docs/POSE_RUNTIME_DIAGNOSTICS.md) §5.
- **Refresh status** asks the backend once for its state, with the same read-only request as the automatic polling, also without a session. It starts, stops, and changes nothing. It is off during a start or stop. The time it shows is that of the window, and it means only that the backend answered.
- **Copy diagnostics** puts the text of the preview on the clipboard, exactly as shown and only when pressed. If the WebView does not allow that, the page says so, and the text can be selected and copied by hand.

The text (`app/diagnosticsText.ts`) is a fixed list of lines in English. Each value is a word from a fixed list, a checked number, or the app version; anything else becomes `unrecognized`. So it holds no camera images, tracking data, error messages, paths, file names, environment values, or names of the user or computer. It is not saved and not sent.

## Security

- LVK Studio has no microphone, telemetry, remote asset, or runtime download code, and no outbound network code. [Open in browser](#obs-output) passes one of two fixed `localhost` addresses to the system and contacts nothing itself. Its one listener is the loopback-only [OBS output](#obs-output), open only during a session that was started with it. Other programs on this computer can connect to it. The webview has no camera access; only Native Core opens the webcam, and only during a session of one of the two camera sources.
- Camera images stay in Native Core and its local helper. They are not saved or uploaded, and neither they nor landmarks, raw helper output, or local paths reach the webview.
- MediaPipe is third-party software from Google, and some versions contain an uploader for usage statistics. The app starts only one verified version without it, see [MediaPipe version](#mediapipe-version).
- Capability `main-window` grants only the three settings commands, `app_close_response` (the page's answer to a close request), the three native runtime commands, and `local_preview_open`, which accepts only the names of the two fixed pages; no core, shell, opener, or other plugin permissions. `withGlobalTauri` is off.
- The production CSP allows only bundled assets and Tauri IPC (`connect-src ipc: http://ipc.localhost`); it is enforced on `tauri:build` binaries. `devCsp` keeps the development allowances (inline styles, the Vite HMR socket) separate, but on desktop `tauri:dev` loads the Vite page directly, so check CSP behavior with a built binary.
- Navigation is limited to the bundled app origin (plus the Vite dev URL in development builds); new windows are denied.

## Known limitations

- Cameras are selected by number. The app does not list them or show their names.
- [Windows desktop checks](https://github.com/YT-TechDev/local-virtual-kit/pull/690#issuecomment-8201304756) covered both launch commands. [Copy and browser actions](https://github.com/YT-TechDev/local-virtual-kit/issues/685#issuecomment-8194814975) were exercised separately.
- [Windows webcam observations](https://github.com/YT-TechDev/local-virtual-kit/issues/672#issuecomment-8194806527) covered face and upper-body tracking, browser preview reconnection and cleanup. Upper-body observations can be partial or interrupted. Actual [OBS Browser Source qualification](https://github.com/YT-TechDev/local-virtual-kit/issues/612) remains separate.
- The OBS workflow needs a repository checkout, because the Web Preview runs from its development server.
- Only the built-in dummy avatar is available.
- For the upper-body source, CI also runs the contained tracker admission with real Windows objects and Native Core's test-only admission fixture. CI hosts are Windows Server, where the production Native Core always refuses this source, so CI has never admitted it.
- If the MediaPipe face helper stops working during a session, Native Core may keep sending frames without a tracked face. Stop and start again. (Long sessions losing tracking are a known finding of the route itself, see `docs/reports/v0.13.0-local-face-landmark-validation-follow-up-2026-07-17.md`.)
- A MediaPipe helper has 10 seconds to become ready. If the first import of the face helper is slower, the start ends with an error; try again. If the pose helper is slower, at the start or as a replacement, the upper body stays failed until the session is restarted.
- Windows (WebView2) runtime behavior must be checked manually.
- React Three Fiber 9.6 with three r184 logs a `THREE.Clock` deprecation warning to the WebView console (third-party, harmless).
