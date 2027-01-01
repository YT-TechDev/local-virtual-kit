# Architecture

This document defines system boundaries. It should not duplicate Git workflow or coding-agent instructions.

See the [architecture decision records](ADR/README.md) for the rationale, trade-offs and implementation evidence behind these boundaries.

---

## 1. Overview

LVK uses a hybrid native + web architecture.

`pnpm dev:desktop` launches LVK Studio (Tauri v2). `pnpm dev:desktop:electron` launches the existing Electron shell. The root `pnpm dev` command still runs the workspace `dev` scripts for Electron and Web Preview.

The system should be developed layer by layer, with `MotionFrame` as the stable contract between tracking and rendering.

---

## 2. Architectural Goals

- Keep raw camera processing local.
- Keep tracking independent from UI.
- Keep rendering independent from native implementation details.
- Allow renderer development with dummy data.
- Allow each desktop app, LVK Studio or Electron, to manage its own Native Core process.
- Keep each layer replaceable behind clear contracts.

---

## 3. Components

### Native Tracking Core

Planned location:

```txt
native/tracker-core/
```

Owns:

- camera input
- frame preprocessing
- face detection
- landmark or feature extraction
- head pose estimation
- eye/mouth value estimation
- normalization
- smoothing
- tracking helper lifecycle
- MotionFrame output

Does not own:

- React UI
- desktop settings UI
- avatar rendering
- cloud sync
- account/payment logic

### Motion Protocol

Location:

```txt
packages/motion-protocol/
```

Owns:

- TypeScript MotionFrame types
- dummy frame generation
- schema compatibility rules
- future validation helpers

Does not own:

- React components
- Three.js/R3F objects
- desktop process management
- OpenCV/MediaPipe runtime logic
- native platform APIs

### Web Preview / Avatar Renderer

Current location:

```txt
apps/web-preview/
```

Possible future package:

```txt
packages/avatar-renderer/
```

Owns:

- consuming MotionFrame data
- mapping MotionFrame values to avatar-specific motion
- R3F rendering
- dummy preview mode
- OBS-friendly preview route

Does not own:

- native tracking implementation
- raw camera frame processing in v0.1
- native process lifecycle management
- desktop settings persistence

### Electron Desktop App

Location:

```txt
apps/desktop/
```

Owns:

- app shell
- settings UI
- calibration UI
- native process start/stop
- preview URL/status display
- local configuration management

Does not own:

- tracking algorithms
- deep avatar rendering internals
- camera frame upload
- server-side processing

### Electron Security Boundary

The Electron renderer is UI-only and must not have Node.js access. Keep context isolation and sandbox enabled for desktop windows, and expose privileged behavior only through explicit LVK preload/IPC APIs. External URL opening is restricted to the local preview URLs, while camera frames and tracking data remain local to the native/local runtime boundary.

### LVK Studio (Tauri v2)

Location:

```txt
apps/desktop-tauri/
```

Studio supports three Native Core routes. Dummy and Camera use MotionFrame v1. The opt-in Camera + Upper Body route uses v2. The runtime source determines the tracking pipeline. The separate Face and Face + Upper Body controls apply to Simulation. See [Studio setup](../apps/desktop-tauri/README.md#native-core-sources) for prerequisites.

- React owns layout, UI, theme, translations, the built-in dummy avatar, simulated tracking, and the runtime source choice (Simulation by default, or one of the three native routes after an explicit Start; never persisted or restarted automatically). It validates received frames with `@lvk/motion-protocol` and maps face data to the avatar with the Web Preview conventions and its own persisted face-following calibration (the avatar's root position only; the Web Preview and OBS keep theirs), holding the neutral pose when no fresh tracking frame exists. It has no filesystem, process, camera, or network access.
- Rust owns the window lifecycle and typed, versioned settings persistence in the platform config directory, exposed only through the `settings_load`, `settings_save`, and `settings_reset` commands. The settings logic does not depend on Tauri. Rust refuses to save or reset over a settings file it could not use or move aside. The document has schema version 2; a valid version 1 file is migrated when it is read, and rewritten only by the next save.
- Rust also supervises Native Core (`src-tauri/src/native_runtime/`): it resolves the repo-owned `lvk-tracker-core` build with the Electron discovery conventions, launches it directly with the arguments of one of three routes, constant except for four numbers on the camera routes (no shell, no renderer-provided path, argument, or environment), and exposes only `native_runtime_start`, `native_runtime_stop`, and `native_runtime_snapshot`. The only arguments are the closed route (`dummy`, `camera`, or `cameraUpperBody`) of a start, the requested capture of a camera route (index 0-16, width 1-7680, height 1-4320, FPS 1-240), and a boolean that opens the OBS output for that session; the snapshot names the route and the requested capture that the backend actually admitted. Rust validates the capture itself, before any port, preparation, or launch, refuses an invalid one with `cameraConfigInvalid`, and writes the arguments from the numbers. They are fixed for the session; the preferences they come from are read once, at the start. Dummy: `--camera-source dummy --face-detector noop --tracking-backend face-pipeline --continuous --realtime`. Camera: `--camera-source opencv` with `--camera-index`, `--camera-width`, `--camera-height`, and `--camera-fps` (by default 0, 640x480, 60), `--face-detector noop --tracking-backend mediapipe-face-landmarker --continuous --realtime`, the repo-owned helper script, and the Python and model named by `LVK_MEDIAPIPE_SMOKE_PYTHON` and `LVK_MEDIAPIPE_MODEL_ASSET_PATH`. Rust reads these variables, checks the three local files before it launches anything, requires the Python environment to contain exactly the verified MediaPipe build (native files compared by SHA-256, because some published versions contain a usage statistics uploader), and refuses with a fixed code that contains no path; a refused or failed camera start is never replaced by another source or backend. On Windows the process is created suspended inside a Rust-owned Job Object with kill-on-close, membership is verified before it runs, and there is no uncontained fallback. The MediaPipe helper is an ordinary child of Native Core on the face-only route, so it and its descendants are members of the same Job; that route does not use the multi-region admission. stdout is framed by newline with a 2048-byte bound before JSON parsing; only canonical frames of the selected route version with `source: "native"` are accepted and projected field by field, checked against the shared vectors in `fixtures/motion-frames/`. Only the latest frame, at most one upper-body observation (v2 only), and bounded counters are kept for motion. Camera diagnostics retain bounded, typed helper summaries and, for the upper-body route, the latest valid Pose report. Raw process output and private paths stay outside the webview. Sessions are fenced by id and an unconfirmed end blocks restart. Application shutdown (a committed close, or app exit) first raises a terminal admission fence, so no queued or later start can launch, and then waits, bounded, for the process and the OBS output to end; on Windows, closing the Job Object also ends the process if the app itself goes away, but that is a backstop, not confirmation. The webview never treats a lost or malformed start/stop result as proof of either outcome: the state is uncertain (Start and source changes are refused, Stop stays available) until a current response that reports no pending backend operation settles it. Any start/stop result or snapshot that reports a pending operation keeps or makes the state uncertain; commands are registered as pending when the backend accepts them, before they wait for a thread, and the pending count is read together with the state. Requests still in transit to the backend are not covered. A reloaded webview starts uncertain and finds an existing session, with its route, instead of starting another; until the route is known the session is labeled as neither. Frame reception and face tracking are reported separately.
- The upper-body route (`cameraUpperBody`) is the only one that emits MotionFrame v2 and the only one that uses the contained tracker admission of `TRACKING_SPEC.md` §20.9 and §20.10. It exists only on Windows and only if `LVK_DEV_UPPER_BODY_TRACKING` was exactly `1` when the app started. It adds `--dev-multi-region`, the repo-owned Pose helper script, and the Pose model named by `LVK_MEDIAPIPE_POSE_MODEL_ASSET_PATH` to the camera arguments, and checks those files and the adjacent `lvk-fnv1a32.dll` by the same rules. Its launch has three steps, all under the supervisor's operation lock: _prepare_ (owner checks, outer Job, private admission event, suspended creation inside the Job with an explicit inherited-handle list, exact ownership check), _commit_ (the session becomes the live one and its stdout, stderr, and exit observers start), and _resume_ (all checks again, signal and confirm the event, resume once). Any failure ends the exact tracker and its Job, reports only `containmentFailed`, and blocks a restart until the end is confirmed; a shutdown that has begun ends the prepared tracker without running it. The admission lives in `windows_admission.rs`; the event, its locator argument, and the failed check never leave Rust. Native Core's own gate is unchanged and still decides.
- A session accepts only the MotionFrame version of its route, and nothing but the route selects it. For v2, Rust applies the observation rules of `MOTION_PROTOCOL.md` §10.14 to every accepted frame, because the webview polls and can miss frames, and adds the result to the snapshot as `effectiveUpperBody` (region and remaining usable time; `null` in v1 sessions), a private Tauri type and not a MotionFrame field. React shows only that value, never past the remaining time, and maps it to the torso and arms as in `MOTION_MAPPING.md` §8.
- The Rust bridge (`src-tauri/src/motion_bridge/`) is the transport of the OBS output, with the contract of the Electron bridge (`MOTION_PROTOCOL.md` §10.16): validated frames of one producer session to browser sources on this machine, at `ws://127.0.0.1:45731/motion` only. It owns the listener, the bounded clients, and one generation per producer session. It does not parse tracker output, supervise processes, or know about cameras: it takes only the `NativeMotionFrame` that `native_runtime/frame.rs` creates.
- The native runtime owns the application's only bridge and serializes it with the native lifecycle, under the same operation lock and shutdown fence. Creating it opens nothing; only a start that asks for the OBS output does, for exactly that session:
  - _Start_: every check of the route comes first. Then the bridge listens, and only then is Native Core launched or prepared. If the bridge cannot listen, the start fails with a fixed code (`obsPortInUse` or `obsOutputFailed`) and nothing is launched; a session never runs silently without the output it was started with. A shutdown that begins while the bridge opens prevents the launch.
  - _Publication_: the stdout reader of the session holds the session's own producer handle from the start. It publishes each frame right after accepting it, once, in order, and outside the state lock. There is no second parser, queue, or thread, and neither polling nor the webview is involved. A handle is worthless once its session has ended, so a delayed frame cannot reach a later session.
  - _End_: a stop, a failed start, a missing observer, a refused admission, an unexpected exit, and application shutdown all retire the process and the output together. The listener and all connections are closed first, then the process is ended. The session is over only when both ends are confirmed. Each unconfirmed end is retained separately, is reported (`cleanupPending`, `obsCleanupUnresolved`), blocks every start with or without the OBS output, and is retried by the next start, Stop, or close.
  - _Failure of the output_: if the bridge ends on its own, the session goes on without it and the snapshot says so. Nothing is reopened; that takes a Stop and a Start.
- React keeps the OBS output preference in memory. It starts off, stays locked while a session exists or may exist, and is unavailable in Simulation. The `obsOutput` snapshot reports the phase, generation, client count and frame count. Studio shows the output as unknown while the backend state is uncertain.
- On the OBS Output page, users can copy both Web Preview URLs and the MotionFrame WebSocket endpoint. Only the setup and OBS presentation pages offer **Open in browser**. On request, `local_preview_open` resolves a destination identifier to a fixed HTTP URL in Rust and asks the system browser to open it. Success confirms that the system accepted the request. Studio does not check whether the page loaded, start the Web Preview server, control OBS, or transmit its avatar or canvas settings.
- The webview decides how long a report counts as current, without another answer and with one clock. A frame counts for 1800 ms, from the age that Rust reports, the whole duration of the request, and the time since; rendering, status, and calibration share this rule, and the upper body has its own. An answer about a live session counts for as long from its request; after that it is the last reported state. Neither says that the process, the camera, or the OBS output ended. Settings > Diagnostics shows this state and can repeat the snapshot request once. Its copyable text consists only of listed words and checked numbers; it is not stored or sent, and it needs no command, plugin, or permission of its own.
- A normal window close is held until React has written the latest settings (`app_close_response`); a failed write is reported to the user instead of being dropped. The window is destroyed only after the end of both Native Core and the OBS output is confirmed; otherwise it stays open, the user is told, and can try again or keep Studio open. Without a responding frontend, a repeated close request after a grace period still runs the same confirmed cleanup.
- The production window loads bundled assets under a restrictive CSP and denies remote navigation and new windows. The main window can invoke the three settings commands, `app_close_response`, the three native runtime commands, and `local_preview_open`.

It does not own tracking algorithms, camera access, MotionFrame production, or the rendering in OBS, and it must not introduce a second MotionFrame contract.

---

## 4. Process Model

Studio starts in a stopped simulation. On explicit native start, Rust supervises a separate tracker process. Native Core owns capture, inference and helper lifecycle. Rust validates the tracker’s stdout and exposes a session snapshot over Tauri IPC. The Studio webview polls that snapshot for local rendering.

Electron uses its own main process to supervise Native Core. Neither desktop app needs Web Preview to start a native session.

---

## 5. Communication

Studio can also publish accepted MotionFrames through its local WebSocket bridge. The user enables OBS output before starting a native session. The bridge sends motion data only. Web Preview renders its own avatar in a browser or OBS Browser Source.

Only one producer can listen on the fixed loopback endpoint at a time:

```txt
ws://127.0.0.1:45731/motion
```

Future options may include compact JSON, binary WebSocket, UDP, shared memory, or a native OBS bridge. Do not introduce these until needed.

---

## 6. Runtime Modes

- **Dummy Preview Mode**: frontend-only renderer development using TypeScript dummy MotionFrame data.
- **Native Dummy Mode**: native process emits artificial MotionFrame data.
- **Real Tracking Mode**: webcam → native tracker → MotionFrame → preview.

---

## 7. Privacy Model

- Raw camera frames stay local.
- MotionFrame values are transmitted locally by default.
- No external camera upload in v0.1.
- Cloud features are out of scope for v0.1.

---

## 8. Optional Flow Avatar Example

v0.1 core uses plain R3F.

A future optional example may use the user's R3F flow library only after that library is public and stable:

```txt
examples/flow-avatar
```

This must remain optional and must not replace the stable baseline preview.
