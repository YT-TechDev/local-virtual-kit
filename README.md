# Local Virtual Kit (LVK)

Local Virtual Kit is a local-first avatar tracking and rendering kit for VTuber and virtual character workflows.

These instructions follow `main`, where **LVK Studio (Tauri v2)** is the default desktop app for development. Electron remains available. For version-specific notes and source archives, see [GitHub Releases](https://github.com/YT-TechDev/local-virtual-kit/releases).

To try the avatar without a camera, follow the [desktop quick start](#desktop-quick-start) and select **Start simulation**. For local webcam tracking, see the [Windows camera setup](apps/desktop-tauri/README.md#native-core-camera-experimental-prerequisites).

## Release status

[v0.17.0](https://github.com/YT-TechDev/local-virtual-kit/releases/tag/v0.17.0) is a source-based development release. It includes no official prebuilt binaries or installers. The release notes list its known issues.

- Camera and upper-body tracking are experimental.
- OBS integration is experimental and may be unstable, particularly when CPU, GPU, or memory is limited.
- Test your complete local setup before you rely on it for a broadcast.

## Core principles

- Keep camera frames local.
- Do not send camera frames to external servers.
- Do not add telemetry, analytics, cloud upload, remote inference, external frame processing, hidden network behavior, or runtime downloads without explicit future approval.
- Keep tracking, protocol, desktop, and renderer responsibilities separate.
- Use `MotionFrame` as the stable contract between the native core and renderer.
- Keep the baseline renderer in plain React Three Fiber.

## Current architecture

Native Core captures and tracks locally. The desktop app validates MotionFrames and can forward them to Web Preview on the same computer. Studio also renders its own preview. OBS Browser Source loads Web Preview and renders independently of the Studio window.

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

### Desktop quick start

From the repository root, use Node.js 22 (as in CI) and the pnpm version in `package.json`. For Studio, install Rust 1.92 or newer. Windows also needs Microsoft C++ Build Tools and the WebView2 Runtime. Linux needs `libwebkit2gtk-4.1-dev`.

```bash
pnpm install --frozen-lockfile
pnpm dev:desktop
```

On Windows, the optional [development scripts](scripts/windows/README.md) check these prerequisites, help to install what is missing, build Native Core, and keep local settings in a dedicated shell.

Studio starts its own Vite server on port 1420 and compiles the Rust app on the first run. Leave the terminal open. Studio opens with Simulation stopped, with OBS output off. For the previous Electron workflow, run `pnpm dev:desktop:electron` instead.

### Web Preview

To use Web Preview, run this in a separate terminal from the repository root:

```bash
pnpm dev:web
```

Open one of the local preview URLs:

- `http://localhost:5173/?source=dummy` uses frontend dummy `MotionFrame` data.
- `http://localhost:5173/?source=native` connects to the local `MotionFrame` endpoint at `ws://127.0.0.1:45731/motion`.
- `http://localhost:5173/?mode=obs&source=dummy` uses built-in local demo MotionFrames with the OBS-friendly preview layout.
- `http://localhost:5173/?mode=obs&source=native` uses the localhost native MotionFrame path with the OBS-friendly preview layout.

### Desktop sources and native preview

See [Studio setup and runtime sources](apps/desktop-tauri/README.md#native-core-sources) for the separate Native Core build and camera prerequisites.

- Select a Native Core source and press Start to launch the tracker. Only the camera routes request webcam access.
- The camera sources are experimental and Windows-only. Upper-body tracking is a separate experimental source that also needs a development opt-in.
- The OBS output is off at every launch. Turn it on for a session to send its motion to the Web Preview.
- `pnpm --filter @lvk/desktop-tauri dev:web` shows only the LVK Studio UI in a browser, with mock settings and without Native Core. It is neither the desktop app nor the Web Preview.

The Electron desktop app shows the preview URLs above, provides focused Copy/Open actions for both OBS routes, and can start or stop the development native pipeline after the native tracker has been built.

Build the native tracker for the dummy route (see the [camera prerequisites](apps/desktop-tauri/README.md#native-core-camera-experimental-prerequisites) for OpenCV):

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

Start with the [architecture](docs/ARCHITECTURE.md) and [roadmap](docs/ROADMAP.md). Earlier release notes describe their respective versions.

- [v0.15.0 release-readiness notes](docs/releases/v0.15.0.md) - Native tracking performance and reliability.
- `docs/releases/v0.14.0.md` - Desktop Real Tracking Workflow release-readiness notes.
- `docs/releases/v0.10.0.md` - earlier Local Avatar Preview Foundation release-readiness notes.
- `docs/releases/v0.9.0.md` - previous OBS Browser Source Workflow Polish release-readiness notes.
- `docs/releases/v0.8.0.md` - Renderer Calibration Workflow release-readiness notes.
- `docs/releases/v0.7.0.md` - MediaPipe local feasibility foundation release-readiness notes.
- `docs/releases/v0.6.0.md` - Local backend candidate validation spike release-readiness notes.
- `docs/releases/v0.5.0.md` - Native Core backend evaluation foundation release-readiness notes.
- `docs/releases/v0.4.0.md` - local runtime confidence and native pipeline readiness notes.
- `docs/releases/v0.3.0.md` - local tracking quality and release-readiness notes.
- `docs/releases/v0.2.0.md` - Local OpenCV Face-Following MVP baseline and known limitations.
- `docs/ROADMAP.md` - released milestones, tracking stabilization, and stable release plans.
- `docs/LOCAL_RUNTIME_CHECKLIST.md` - local/manual validation boundaries and runtime checklist.

Start contributor or agent work with `docs/AGENTS.md`, then read only the focused document relevant to the task.

Architecture, MotionFrame, and development policy references remain focused here:

- `docs/ARCHITECTURE.md` - Native Core, Motion Protocol, Web Preview, LVK Studio, and Electron boundaries.
- `docs/TECH_STACK.md` - workspace packages, dependencies, and commands.
- `docs/MOTION_PROTOCOL.md` - stable `MotionFrame` schema and compatibility rules.
- `docs/MOTION_MAPPING.md` - renderer-side mapping from `MotionFrame` values.
- `docs/DEVELOPMENT_POLICY.md` - workflow, checks, PR, and validation-claim rules.

## Git policy

Do not push directly to `main`. Use a dedicated branch and open a small, reviewable pull request for changes.

## License

Local Virtual Kit is licensed under the [MIT License](LICENSE.md).
