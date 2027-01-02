# Roadmap

This roadmap covers the latest releases, stabilization of the Windows workflow, and the path to v1.0.0. See [GitHub Releases](https://github.com/YT-TechDev/local-virtual-kit/releases) for published versions. Avoid speculative architecture work and new qualification frameworks.

## v0.16.0 — Local Upper-Body Tracking (Released)

v0.16.0 introduced experimental Face + Pose tracking on Windows.

- Native Core runs Face and Pose tracking regions concurrently on shared camera frames. The experimental route emits MotionFrame v2. Face-only tracking still defaults to v1.
- Windows Job Objects contain the native process tree. Startup fails closed if containment cannot be established.
- Web Preview maps torso, upper-arm, and forearm motion to the built-in primitive avatar alongside facial animation.

In a Windows development smoke test with a real camera, the owner observed facial and arm movement in Web Preview and successful cleanup on stop, restart, and application quit. This evidence covers the tested setup only.

Both the MediaPipe Face Landmarker and Face + Pose routes require explicit opt-in, an unpackaged development build, and locally configured Python, MediaPipe, and model assets. Pose inference runs on a nominal 5 Hz schedule. Tracking accuracy, responsiveness, startup latency, and long-running stability still need work. Formal Windows qualification, broader hardware coverage, packaged application validation, and comprehensive OBS compatibility remain unverified.

## v0.17.0 — Rust / Tauri Desktop (Released)

[v0.17.0](https://github.com/YT-TechDev/local-virtual-kit/releases/tag/v0.17.0) made LVK Studio, built with Rust and Tauri v2, the default desktop application for development. It is a source-based development release without prebuilt binaries or installers.

- [The desktop switch](https://github.com/YT-TechDev/local-virtual-kit/pull/690) made Studio the default for `pnpm dev:desktop`. The Electron app was still available in this release.
- Studio provides desktop controls, runtime configuration, settings, calibration, and diagnostics. It supervises Native Core and preserves Windows process containment, confirmed cleanup, restart fencing, and privacy boundaries.
- An explicitly enabled OBS output sends the motion data of Native Core sessions to Web Preview over localhost.
- Tracking diagnostics cover Pose timing, freshness, and failure reasons, as well as helper session failures.
- Native Core recovers from eligible Pose result timeouts with [a bounded number of helper replacements](https://github.com/YT-TechDev/local-virtual-kit/pull/696). Other Pose failures remain terminal for the session (`TRACKING_SPEC.md` §18.8).

Camera tracking, upper-body tracking, and OBS integration remain experimental. OBS integration may be unstable, particularly under resource constraints. Formal Windows qualification, long-running stability, and packaged applications remain unverified. [Windows lifecycle evidence](https://github.com/YT-TechDev/local-virtual-kit/issues/672#issuecomment-8194806527) is tracked separately from [OBS Browser Source qualification](https://github.com/YT-TechDev/local-virtual-kit/issues/612).

## v0.18.0 — Foundation & Stability

Make Windows setup reproducible and tracking interruptions easier to diagnose. Track the remaining Windows checks in [#672](https://github.com/YT-TechDev/local-virtual-kit/issues/672).

### Implemented on main

- **Windows setup** ([#705](https://github.com/YT-TechDev/local-virtual-kit/pull/705), issue #697) adds [prerequisite checks, guided setup and Native Core build tools](../scripts/windows/README.md). Personal settings stay local.
- **Pose diagnostics** ([#708](https://github.com/YT-TechDev/local-virtual-kit/pull/708), issue #700) adds the latest validated [recovery record](POSE_RUNTIME_DIAGNOSTICS.md) to Studio diagnostics and copied text. Native Core retains the retry policy and the existing result deadline.
- **Studio browser tests** ([#707](https://github.com/YT-TechDev/local-virtual-kit/pull/707), issue #703) cover simulation start and stop, navigation, tracking mode, language and invalid camera settings. They run without a camera or Native Core.
- **Desktop migration** ([ADR 0007](ADR/0007-retire-electron.md)) retires the Electron app. LVK Studio is the only desktop app, and the verification of Native Core, containment, admission, and the local bridge that Electron checks provided moved to Studio and Native Core checks.

### Remaining work

- **Windows verification** — Check a clean setup and repeat it with existing settings. Verify desktop persistence, process cleanup and camera access separately from the browser tests.
- **Tracking reliability** (#586, #589, #624, #701) — Exercise long sessions. Distinguish detection loss from failed Face processing. Compare any naturally observed Pose recovery with Studio diagnostics and measure helper startup and replacement latency before changing deadlines.
- **Performance** (#622, #623, #673, #704) — Compare matched Windows runs at different resolutions. Record observation age, frame cadence and load with and without preview output. Keep ordinary browser results separate from actual OBS measurements.
- **Dependencies** (#702) — Review locked versions and reachable code paths of the remaining applications. The desktop migration removed the Electron toolchain from the dependency graph.

The diagnostic work in #616, the deadline investigation in #675 and bounded Pose recovery in #676 are complete. Long-session Face reliability and the causes of timeouts remain open.

## Proposed milestones after v0.18.0

The sequence below is a working plan. Combine or split releases as evidence changes. Address serious regressions when found and run targeted OBS checks whenever a change affects compatibility.

### v0.19.0 — Studio Experience

Improve navigation, preview controls, settings, diagnostics, accessibility, and Japanese and English guidance. Explain missing tracking prerequisites (#679), keep controls reachable across Windows display settings (#680), and use measured rendering costs to guide preview frame-rate controls.

### v0.20.0 — Built-in Avatars

Offer a gallery with a remembered selection. Aim for five original stylized 3D characters: Cat, Mouse, a redesigned Robot, Dog, and Human. Frame them from the waist up. In Face mode, use a natural resting pose for the arms. In Face + Upper Body mode, drive the torso and arms from existing motion data. Check framing and motion across Studio and Web Preview.

### v0.21.0 — Custom Avatars

Bring local GLB import, framing, and saved selection to Studio. Web Preview already stores local GLB workspaces per browser profile, and OBS uses its own profile. Keep assets local and evaluate VRM 1.0, skeletal mapping, and facial expressions separately. Loading a model alone does not establish rig compatibility.

### v0.22.0 — Tracking Quality

Use comparable measurements to reduce observation age and gaps (#677). Separate recognition quality (#678) from rendering jitter. Check reacquisition, latency, and resource use on lower-spec hardware while protecting Face responsiveness.

### v0.23.0 — Broadcast Integration

Compare Studio and Web Preview under the same workload (#674). Verify transparency, motion continuity, reconnection, and sustained operation in an actual OBS Browser Source (#612). Measure simultaneous rendering costs and evaluate how to coordinate local avatar settings. Published frame counts alone cannot confirm presentation.

### v0.24.0 — Windows Distribution

Move Windows packaging and installation out of v0.18.0 into this milestone. Verify Native Core, OpenCV, Python, MediaPipe, and model availability on a clean machine. Check distribution licenses and obtain owner approval before expanding runtime or model distribution. Exercise installation, launch, and removal.

### v0.25.0 — Stable Release Preparation

Run regression, compatibility, privacy, security, and long-session checks against the Windows release candidate. Review performance against the baseline, resolve release blockers, and verify user-facing setup and troubleshooting instructions.

## v1.0.0 — Stable Release

Ship the first stable Windows release once the required functional, privacy, packaging and installation, OBS, and runtime checks pass. Do not expand the stable release scope with additional tracking features.

## Post-v1.0.0

Future candidates include cross-platform desktop support, hand and finger tracking, full-body tracking, an in-app avatar creator, and additional avatar formats and rendering capabilities. These are uncommitted options.

## Constraints across releases

- Keep camera frames and sensitive tracking data local. Do not introduce telemetry, analytics, cloud inference, hidden network behavior, or runtime downloads.
- Keep camera access, tracking, helper lifecycle, and MotionFrame production in C++ Native Core.
- Preserve the MotionFrame v1 and v2 contracts and keep Web Preview rendering independent of the tracking backend.

---

**Implementation history**

The phases and release records below document earlier plans and outcomes. Before choosing a task, check the current implementation and open PRs to avoid repeating completed work.

## Phase 0 - Documentation and Foundation

Goal:

- define product scope
- define architecture boundaries
- define MotionFrame protocol
- define development policy

Expected output:

- focused `docs/*.md` files
- no duplicated implementation instructions
- clear source-of-truth rules

---

## Phase 1 - Workspace and Protocol

Goal:

- set up pnpm workspace
- create `packages/motion-protocol`
- add MotionFrame types
- add dummy MotionFrame generator
- add basic protocol tests where useful

Notes:

- If this already exists, do not recreate it.
- If another package imports `@lvk/motion-protocol`, make sure clean dev/build flows can resolve it.

---

## Phase 2 - Basic R3F Preview

Goal:

- create plain R3F preview
- drive a primitive avatar with dummy MotionFrame
- keep mapping typed and readable
- add or prepare an OBS-friendly preview route

Quality bar:

- avoid one-line compressed core components
- avoid `any` in shared mapping paths
- keep dummy mode independent from native tracking
- run available web-preview checks before merge

---

## Phase 3 - Native Tracker Skeleton

Goal:

- create C++ / CMake native skeleton
- produce MotionFrame-shaped dummy output
- prepare local transport integration

Do not start heavy camera/tracking dependencies before the skeleton and protocol output are clear.

---

## Phase 4 - Local Transport

Goal:

- send MotionFrame over localhost WebSocket JSON
- reconnect safely
- tolerate missing/delayed/out-of-order frames in the renderer

Draft endpoint:

```txt
ws://127.0.0.1:45731/motion
```

---

## Phase 5 - Electron Shell (retired)

LVK Studio replaced this shell in v0.17.0 and v0.18.0. The original goal was:

- start/stop native tracker process
- display preview URL and tracker status
- provide settings/calibration placeholders
- keep process management out of the renderer

---

## Phase 6 - Camera Input

Goal:

- add camera capture abstraction
- log camera state and FPS
- keep raw frames local

---

## Phase 6.5 - Tracking Backend Evaluation / v0.2.0 Local OpenCV MVP

Goal:

- evaluate a product-quality local tracking backend before the full Face Tracking MVP
- treat OpenCV Haar detection as a baseline/smoke path only
- compare dedicated local landmark/model options behind Native Core abstractions
- keep dummy mode and current MotionFrame output working during evaluation

---

## Phase 7 - Face Tracking MVP

Goal:

- add face detection or landmark extraction
- estimate head rotation
- estimate eye openness/gaze
- estimate mouth open/smile
- emit current MotionFrame schema

---

## Phase 8 - Smoothing and Calibration

Goal:

- add smoothing
- add deadzone
- add neutral pose calibration
- expose basic calibration UI through the desktop app

---

## Phase 9 - OBS Workflow Polish

Goal:

- improve preview route
- improve setup docs
- prepare public demo workflow

Implementation outcome for v0.9.0:

- typed Electron runtime-status exposure for the OBS dummy URL
- dedicated Desktop OBS Browser Source setup panels with Copy/Open actions for dummy and native routes
- recommended `1920 × 1080` starting dimensions and localhost/privacy guidance
- focused Web Preview OBS route-contract checker coverage
- persisted renderer calibration remains compatible with OBS rendering
- no MotionFrame, Motion Protocol, Native Core, dependency, telemetry, cloud, remote inference, runtime download, or network-behavior expansion

---

## Phase 10 - Optional Flow Avatar Example

Prerequisite:

- the user's R3F flow library is public and stable

Goal:

- add optional `examples/flow-avatar`
- keep it separate from the core renderer
- keep the plain R3F preview as the stable baseline

---

## v0.15.0 — Native Tracking Performance & Reliability Improvements

- Native FNV-1a32 accelerates the two mandatory helper checksum stages. The locally configured MediaPipe development route requires the executable-adjacent library and fails closed when loading or compatibility validation fails.
- Windows helper IPC uses session-owned high-resolution idle waits with bounded Sleep fallback.
- Electron preserves bounded helper-session diagnostics, including per-generation terminal ResultTimeout timing evidence from Native Core.
- The OBS-profile avatar workspace has a documented setup and deterministic shared-storage coverage.

The [v0.15.0 release-readiness notes](releases/v0.15.0.md) record synthetic benchmarks, bounded owner-reported Windows evidence, failed gates, and the owner-approved integration exception for PR #621.

## v0.14.0 - Desktop Real Tracking Workflow

Implementation outcome for v0.14.0:

- closed typed Electron backend selection containing only `face-pipeline` and
  `mediapipe-face-landmarker`
- backward-compatible `face-pipeline` default
- persistence of only the approved fixed backend token
- one accessible development backend selector in the existing Electron Runtime
  controls
- MediaPipe/OpenCV camera-source compatibility enforcement without silently
  rewriting unrelated settings
- Electron-main-only Python and model configuration through the two approved
  environment-variable keys
- repository-derived helper script configuration
- pre-spawn file validation and fixed sanitized failures
- typed existing-IPC launch using argument-array spawning with `shell: false`
- fixed renderer-visible backend and route-readiness categories
- sentinel-based source-contract coverage proving private values do not reach
  renderer-facing status or copied diagnostics
- Windows OpenCV development runtime-adjacency proof owned by the Native build
- bounded owner-performed Windows validation of Electron -> Native Core ->
  MediaPipe helper -> MotionFrame bridge -> Web Preview using camera index 0
- owner-observed tracking, intentional loss, same-session reacquisition, head,
  eye, mouth, explicit Stop, and normal application-quit behavior
- no MotionFrame, WebSocket, Web Preview backend, camera-ownership, network,
  telemetry, cloud, or remote-inference expansion

The merged source implementation landed through Issue #595 / PR #600, Issue
#596 / PR #601, Issue #597 / PR #602, and the Windows development runtime
adjacency follow-up Issue #603 / PR #604. Issue #598 contains the accepted
Windows workflow evidence; Issue #605 contains the bounded camera-start
diagnostic evidence that preceded the accepted index-0 run.

v0.14.0 is not production backend selection. It does not bundle or distribute
Python, MediaPipe, the model asset, or a packaged Electron application. OBS,
cross-machine hardware coverage, final accuracy/performance approval, and the
long-running #586/#589 recovery outcome remain unverified or open as recorded in
`docs/releases/v0.14.0.md`.

## v0.10.0 - Local Avatar Preview Foundation

Implementation outcome for v0.10.0:

- local-only single-file `.glb` selection in the standard Web Preview
- in-memory loader/controller state owned by the Web Preview renderer
- external resource blocking while permitting generated local `blob:` and `data:` resources
- explicit load, error, reset, unsupported-selection fallback, failed-load fallback, and primitive fallback behavior
- loaded GLB rendering through the existing `AvatarMotionState` renderer path
- preservation of the built-in primitive avatar as the default and fail-safe fallback
- dummy and native MotionFrame source compatibility
- renderer calibration compatibility
- avatar-selection control exclusion from standard OBS output
- focused automated local-avatar contract coverage
- no MotionFrame, Native Core, Electron, dependency, persistence, privacy, or network expansion

The merged implementation landed through Issue #507 / PR #511, Issue #508 / PR #512, and Issue #509 / PR #513. This roadmap does not approve VRM, Live2D, MediaPipe integration, a new tracking backend, or another major avatar format as the next milestone.

## v0.2.0 Release-Prep Target

v0.2.0 is the Local OpenCV Face-Following MVP release-prep target. It covers local OpenCV Haar-style face detection, Native Core diagnostics and stabilization, native `MotionFrame.face.position.x/y/z` output from face bounds, Electron development native runtime root-resolution fixes, Web Preview native MotionFrame consumption, status/fallback improvements, and renderer-side smoothing.

Known v0.2.0 limits remain explicit: no real eye, mouth, expression, or landmark tracking; no GLB/VRM/custom avatar loader; no bone or morph target mapping; no MotionFrame schema change; and no packaged Electron validation claim unless owner-performed smoke explicitly records it.

v0.3.0 followed up with post-v0.2 documentation navigation consolidation, local face-following calibration/sensitivity baseline work, packaged Electron runtime validation follow-up preparation, H2 helper-runtime supervisor planning and fail-closed guard coverage, helper launch-failure / ready-timeout guard coverage, and no-dependency synthetic helper adapter smoke coverage behind the Native Core boundary.

v0.4.0 followed up with local runtime confidence work: native dummy pipeline WebSocket smoke coverage, Electron native runtime readiness status, Electron no-frame startup warning behavior, Web Preview native-source guidance, and renderer-side calibration preset polish. v0.4.0 does not select a production backend/model/runtime, add runtime downloads, change MotionFrame or Motion Protocol, or claim new webcam / OBS / packaged Electron / local hardware readiness validation.

v0.5.0 followed up with Native Core backend evaluation foundation work: a `TrackingBackend` / `FaceTrackingPipelineBackend` seam, dummy/noop boundary preservation, optional OpenCV Haar-style baseline boundary preservation, backend parity `MotionFrame` checker coverage, and backend evaluation evidence notes. v0.5.0 does not select a production backend/model/runtime, add runtime downloads, change MotionFrame or Motion Protocol, or claim new webcam / OBS / packaged Electron / local hardware readiness validation.

v0.6.0 followed up with Local backend candidate validation spike work: OpenCV cascade-backed baseline evidence, a first local backend candidate route decision choosing MediaPipe Face Landmarker as a feasibility spike route, a no-dependency fail-closed MediaPipe candidate scaffold behind the Native Core boundary, and MotionFrame compatibility evidence for default vs explicit face-pipeline behavior. v0.6.0 does not select a production backend/model/runtime, add MediaPipe or ONNX dependencies, add runtime downloads, change MotionFrame or Motion Protocol, or claim new webcam / OBS / Electron GUI / packaged Electron / hardware readiness validation.

v0.7.0 followed up with MediaPipe local feasibility foundation work: a source-grounded dependency and task/model asset route decision, a disabled-by-default CMake feasibility option that fails fast at configure time when enabled, and automated checker evidence for that boundary. v0.7.0 does not integrate or enable MediaPipe, add dependencies or task/model assets, add runtime downloads or inference, change MotionFrame or Motion Protocol, or claim new webcam / OBS / Electron GUI / packaged Electron / hardware readiness validation.

v0.8.0 followed up with the first user-facing Web Preview renderer calibration workflow: persistent Balanced / Steady / Responsive preset selection, versioned fail-safe browser-local renderer calibration state, native neutral-pose capture/reset, calibration panel UX/accessibility improvements, and OBS control exclusion. v0.8.0 does not expand MotionFrame, Motion Protocol, Native Core, localhost transport, camera access, tracking backend selection, network behavior, telemetry, cloud upload, remote inference, or privacy scope.

v0.9.0 followed up with OBS Browser Source workflow polish: Electron OBS dummy URL exposure, Desktop OBS setup Copy/Open actions for dummy and native routes, focused Web Preview OBS route-contract checker coverage, and renderer calibration compatibility with OBS rendering. v0.9.0 keeps architecture and privacy boundaries unchanged: no MotionFrame or Motion Protocol changes, no Native Core behavior changes, no dependencies, no telemetry, no cloud upload, no remote inference, no runtime downloads, and no new network behavior.

## Release Entry Points

- [v0.17.0 published release](https://github.com/YT-TechDev/local-virtual-kit/releases/tag/v0.17.0).
- [v0.16.0 published release](https://github.com/YT-TechDev/local-virtual-kit/releases/tag/v0.16.0).
- [v0.15.0 development release-readiness notes](releases/v0.15.0.md).
- v0.14.0 release-readiness notes: `docs/releases/v0.14.0.md`.
- v0.10.0 release-readiness notes: `docs/releases/v0.10.0.md`.
- v0.9.0 release-readiness notes: `docs/releases/v0.9.0.md`.
- v0.8.0 release-readiness notes: `docs/releases/v0.8.0.md`.
- v0.7.0 release-readiness notes: `docs/releases/v0.7.0.md`.
- v0.6.0 release-readiness notes: `docs/releases/v0.6.0.md`.
- v0.5.0 release-readiness notes: `docs/releases/v0.5.0.md`.
- v0.4.0 release-readiness notes: `docs/releases/v0.4.0.md`.
- v0.3.0 release-readiness notes: `docs/releases/v0.3.0.md`.
- v0.2.0 baseline notes: `docs/releases/v0.2.0.md`.

## v0.2.0 Entry Points

Use these focused documents instead of expanding `docs/AGENTS.md` with issue details:

- OBS Browser Source validation: `docs/OBS_BROWSER_SOURCE_GUIDE.md` and `docs/LOCAL_RUNTIME_CHECKLIST.md`.
- OpenCV/local camera validation: `docs/LOCAL_RUNTIME_CHECKLIST.md`.
- Local diagnostics evidence and tracking backend evaluation: `docs/TRACKING_BACKEND_EVALUATION.md`.
- Web Preview native status fixes: `docs/LOCAL_RUNTIME_CHECKLIST.md`, then current Web Preview source.

OBS, webcam/OpenCV, LVK Studio GUI, OS camera permission, and native hardware validation are local/manual checks. Do not claim them from Codex Cloud or headless CI alone.
