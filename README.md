# Local Virtual Kit (LVK)

Local Virtual Kit is a local-first avatar tracking and rendering kit for VTuber and virtual character workflows.

LVK is currently in early development. The latest published release is **v0.14.0 — Desktop Real Tracking Workflow**. The v0.2.0 baseline can produce MotionFrame face-position output from local OpenCV face bounds, and the Web Preview can consume that localhost MotionFrame stream.

v0.14.0 connects the existing opt-in Native Core MediaPipe Face Landmarker development route to Electron through a fixed persisted backend selector, main-process-only local configuration, sanitized readiness/status categories, typed start IPC, and Electron-owned process lifecycle. Owner-performed Windows validation exercised the Electron-to-Web Preview development workflow with a real local camera and MediaPipe environment. The route remains development-only and non-packaged; MotionFrame stays at schema version 1, private paths stay out of renderer-facing state, and #586/#589 remain open reliability work.

The current development release candidate is **v0.15.0 — Native Tracking Performance & Reliability Improvements**. It accelerates both mandatory MediaPipe helper checksums through the native FNV-1a32 library, reduces Windows helper IPC observation delay in synthetic tests through high-resolution idle waits, and preserves bounded helper lifecycle and timeout diagnostics. The opt-in, locally configured MediaPipe route requires the executable-adjacent library and remains development-only. Real OBS integration remains unqualified. See the [v0.15.0 release-readiness notes](docs/releases/v0.15.0.md) for the evidence and failed performance gates.

## Core principles

- Keep camera frames local.
- Do not send camera frames to external servers.
- Do not add telemetry, analytics, cloud upload, remote inference, external frame processing, hidden network behavior, or runtime downloads without explicit future approval.
- Keep tracking, protocol, desktop, and renderer responsibilities separate.
- Use `MotionFrame` as the stable contract between the native core and renderer.
- Keep the baseline renderer in plain React Three Fiber.

## Current architecture

```txt
Webcam
  ↓
C++ Native Tracking Core
  ↓
MotionFrame Protocol
  ↓
React / Three.js / React Three Fiber Web Preview
  ↓
Desktop App (LVK Studio or Electron) and OBS Browser Source workflow
```

## Workspace layout

```txt
apps/
  desktop-tauri/  LVK Studio, the default desktop app for development (Tauri v2)
  desktop/        Electron desktop shell
  web-preview/    React / Three.js / R3F preview
native/
  tracker-core/   C++ / CMake native tracker skeleton
packages/
  motion-protocol/ MotionFrame types and dummy frame helpers
```

## Packages

- `@lvk/desktop-tauri` is LVK Studio, the default desktop app for development. It owns the desktop shell, settings, calibration UI, and native process lifecycle.
- `@lvk/desktop` is the Electron desktop app, which remains available. It has its own implementation of the same responsibilities.
- `@lvk/web-preview` owns MotionFrame consumption, mapping, and avatar rendering.
- `@lvk/motion-protocol` owns shared MotionFrame types, constants, and dummy MotionFrame generation.

`@lvk/motion-protocol` must remain framework-independent. It should not depend on React, Three.js, React Three Fiber, Electron, OpenCV, or native platform APIs.

## Development

Install dependencies:

```bash
pnpm install
```

Run the web preview:

```bash
pnpm dev:web
```

Open one of the local preview URLs:

- `http://localhost:5173/?source=dummy` uses frontend dummy `MotionFrame` data.
- `http://localhost:5173/?source=native` connects to the local `MotionFrame` endpoint at `ws://127.0.0.1:45731/motion`.
- `http://localhost:5173/?mode=obs&source=dummy` uses built-in local demo MotionFrames with the OBS-friendly preview layout.
- `http://localhost:5173/?mode=obs&source=native` uses the localhost native MotionFrame path with the OBS-friendly preview layout.

Run the desktop app, LVK Studio (Tauri v2):

```bash
pnpm dev:desktop
```

This also needs Rust 1.92 or newer. Windows needs the Microsoft C++ Build Tools and the WebView2 Runtime, and Linux needs `libwebkit2gtk-4.1-dev`. The full setup, including the camera sources, is in [`apps/desktop-tauri/README.md`](apps/desktop-tauri/README.md).

- LVK Studio opens with a stopped simulation. Native Core runs, and a camera opens, only after you select a Native Core source and press Start.
- The camera sources are experimental and Windows-only. Upper-body tracking is a separate experimental source that also needs a development opt-in.
- The OBS output is off at every launch. Turn it on for a session to send its motion to the Web Preview.
- LVK Studio does not start the Web Preview. Run `pnpm dev:web` in another terminal when you need it.
- `pnpm --filter @lvk/desktop-tauri dev:web` shows only the LVK Studio UI in a browser, with mock settings and without Native Core. It is neither the desktop app nor the Web Preview.

Run the Electron desktop app instead:

```bash
pnpm dev:desktop:electron
```

The Electron desktop app shows the preview URLs above, provides focused Copy/Open actions for both OBS routes, and can start or stop the development native pipeline after the native tracker has been built.

Build the native tracker:

```bash
cmake -S native/tracker-core -B native/tracker-core/build
cmake --build native/tracker-core/build
```

For native preview development, build the tracker, start `pnpm dev:web`, then run one of the desktop apps. In LVK Studio, select a Native Core source, turn on the OBS output, and press Start. In the Electron app, start the development native pipeline. Both use `127.0.0.1:45731`, so only one can send motion at a time. Raw camera frames stay local, and `MotionFrame` transport is localhost-only.

`pnpm dev` runs the `dev` script of every package that has one: the Electron app and the Web Preview, not LVK Studio.

Build all packages:

```bash
pnpm build
```

Run type checks:

```bash
pnpm typecheck
```

Run tests where package test scripts exist:

```bash
pnpm test
```

Run lint where package lint scripts exist:

```bash
pnpm lint
```

## MotionFrame

`MotionFrame` is the shared data contract between the native tracking core and the renderer. The current schema lives in `packages/motion-protocol` and is documented in `docs/MOTION_PROTOCOL.md`.

Renderer-specific values such as avatar bones, morph target weights, smoothing, or blink derivation should stay in the renderer or mapping layer unless the protocol is intentionally changed.

## Privacy model

LVK is local-first. Raw camera frames must remain local. Telemetry, analytics, cloud upload, remote inference, remote camera processing, external frame processing, runtime downloads, and hidden network behavior are out of scope unless explicitly approved for a future version.

## Documentation

For the post-v0.2 entrypoint, use these current source-of-truth documents first:

- [v0.15.0 release-readiness notes](docs/releases/v0.15.0.md) - current development candidate.
- `docs/releases/v0.14.0.md` - latest published Desktop Real Tracking Workflow release-readiness notes.
- `docs/releases/v0.10.0.md` - earlier Local Avatar Preview Foundation release-readiness notes.
- `docs/releases/v0.9.0.md` - previous OBS Browser Source Workflow Polish release-readiness notes.
- `docs/releases/v0.8.0.md` - Renderer Calibration Workflow release-readiness notes.
- `docs/releases/v0.7.0.md` - MediaPipe local feasibility foundation release-readiness notes.
- `docs/releases/v0.6.0.md` - Local backend candidate validation spike release-readiness notes.
- `docs/releases/v0.5.0.md` - Native Core backend evaluation foundation release-readiness notes.
- `docs/releases/v0.4.0.md` - local runtime confidence and native pipeline readiness notes.
- `docs/releases/v0.3.0.md` - local tracking quality and release-readiness notes.
- `docs/releases/v0.2.0.md` - Local OpenCV Face-Following MVP baseline and known limitations.
- `docs/ROADMAP.md` - implementation sequence, v0.15.0 development scope, and tracking priorities.
- `docs/LOCAL_RUNTIME_CHECKLIST.md` - local/manual validation boundaries and runtime checklist.

Start contributor or agent work with `docs/AGENTS.md`, then read only the focused document relevant to the task.

Architecture, MotionFrame, and development policy references remain focused here:

- `docs/ARCHITECTURE.md` - Native Core, Motion Protocol, Web Preview, and Electron boundaries.
- `docs/TECH_STACK.md` - workspace packages, dependencies, and commands.
- `docs/MOTION_PROTOCOL.md` - stable `MotionFrame` schema and compatibility rules.
- `docs/MOTION_MAPPING.md` - renderer-side mapping from `MotionFrame` values.
- `docs/DEVELOPMENT_POLICY.md` - workflow, checks, PR, and validation-claim rules.

## Git policy

Do not push directly to `main`. Use a dedicated branch and open a small, reviewable pull request for changes.

## License

Local Virtual Kit is licensed under the [MIT License](LICENSE.md).
