# LVK Tracker Core

This is the first minimal C++ Native Tracker skeleton for LVK.

The executable can always run with the safest default dummy camera source. When CMake finds OpenCV, it can also build a local OpenCV camera source for Native Core-only webcam capture. The default `noop` face detector still passes frame metadata to `DummyMotionTracker` and writes deterministic MotionFrame-shaped dummy JSON lines to stdout so that the desktop app and the local transport can integrate against the current protocol shape. Explicit non-noop detectors use the existing MotionFrame schema and report lost tracking when no face is detected instead of hiding that state behind dummy motion.

## Build

```bash
cmake -S native/tracker-core -B native/tracker-core/build -DCMAKE_BUILD_TYPE=Release
cmake --build native/tracker-core/build --config Release
```

Use a Release build for tracking, runtime evaluation, and measurements. The two options make the same commands work with every CMake generator:

| Generator                                               | Uses               | Without it  | Executable                           |
| ------------------------------------------------------- | ------------------ | ----------- | ------------------------------------ |
| Single-config (Unix Makefiles, Ninja)                   | `CMAKE_BUILD_TYPE` | Unoptimized | `native/tracker-core/build/`         |
| Multi-config (Visual Studio, Xcode, Ninja Multi-Config) | `--config`         | Debug       | `native/tracker-core/build/Release/` |

CMake may warn that `CMAKE_BUILD_TYPE` is unused with a multi-config generator; that is harmless. The commands below use the single-config location. On Windows, [`build-native.ps1`](../../scripts/windows/README.md#native-core) builds Release by default. For debugging, choose another configuration on purpose.

### Confirm the Release executable

LVK Studio starts the first existing file of `native/tracker-core/build/` + (none, `Debug/`, `Release/`, `RelWithDebInfo/`, `MinSizeRel/`) + `lvk-tracker-core(.exe)`, no matter which one is newest. An older unoptimized or Debug build can therefore hide the new Release build. Before you measure anything:

- Check which of these files exist. The one that you just built must be the first.
- With a single-config generator, `cmake -L -N native/tracker-core/build` must list `CMAKE_BUILD_TYPE:STRING=Release`. If it does not, run both build commands again; they convert the existing build directory.
- On Windows, `build-native.ps1 -VerifyOnly` checks the existing build and reports `MISMATCH` if LVK Studio would start another executable than the Release one.
- If another build comes first, rename it or move it out of `native/tracker-core/build`. LVK Studio has no setting for the executable.
- To measure Native Core without LVK Studio, you can also build into a separate directory, such as `-B native/tracker-core/build-release`, and run that executable by its path. The native check tools in `tools/` take the path as their first argument. LVK Studio does not search there.

### Optional components

The dummy camera source builds without OpenCV. Optional OpenCV camera and face-detector paths are gated separately: camera capture is enabled when CMake finds OpenCV `core` + `videoio`, while the face detector is enabled when CMake finds OpenCV `core` + `imgproc` + `objdetect`. CMake configure prints a short OpenCV feature summary showing which optional Native Core paths are enabled. When found, OpenCV is linked only into the native `lvk-tracker-core` executable; LVK Studio, Web Preview, and `packages/motion-protocol` do not gain OpenCV dependencies.

Building `lvk-tracker-core` also builds the standalone `lvk-fnv1a32` checksum library next to it in the same output directory (`lvk-fnv1a32.dll` per Windows configuration, `liblvk-fnv1a32.so` on Linux); it is a build-order dependency, never linked into the tracker. The opt-in development `mediapipe-face-landmarker` route requires it: Native Core derives the library path from its own running executable location (never `argv[0]`, the working directory, `PATH`, or an environment variable) and passes it to the Python helper through the private startup contract `--model-asset-path <model> --native-fnv-library-path <library>`. The helper loads and self-tests the library once before `ready` and uses it for both mandatory frame checksums; a missing or incompatible library fails the route closed before `ready`, with no pure-Python fallback. There is no CLI flag or environment variable to override the location, and Windows paths must be representable in the active ANSI code page. The route remains development-only: the packaged native-runtime staging (`.lvk-native-runtime/bin`) does not include `lvk-fnv1a32`, so a packaged tracker fails this route closed rather than enabling it.

## Run

```bash
./native/tracker-core/build/lvk-tracker-core
```

By default, the executable emits 120 JSON lines.

A smaller finite frame count can be requested with:

```bash
./native/tracker-core/build/lvk-tracker-core --frames 10
```

For development flows that need progressive dummy output, add `--realtime` to pace stdout at approximately the dummy camera source nominal FPS while preserving deterministic `timestampMs` values:

```bash
./native/tracker-core/build/lvk-tracker-core --frames 600 --realtime
```

Without `--realtime`, the executable preserves the default fast deterministic output behavior.

To inspect the current local dummy camera source state without changing stdout, add `--log-camera-status`:

```bash
./native/tracker-core/build/lvk-tracker-core --frames 10 --log-camera-status
```

Camera diagnostics are written to stderr only. Stdout remains newline-delimited MotionFrame JSON, so the desktop and WebSocket bridge pipelines can keep treating stdout as protocol data. The diagnostics report the source name, running state, dimensions, nominal or effective FPS, emitted frame count, camera index, backend name, failed read count, and shutdown effective FPS when available. Raw frames are never printed or written.

The native CLI now makes the camera source and dummy source parameters explicit:

- `--camera-source dummy` selects the dummy camera source. `dummy` remains the default and safest development source.
- `--camera-source opencv` selects the Native Core-only OpenCV local camera source when this binary was configured with OpenCV support.
- `--camera-index N` configures the OpenCV camera device index. `N` must be an integer from 0 to 16.
- `--camera-width N` configures the requested camera source width. `N` must be an integer from 1 to 7680.
- `--camera-height N` configures the requested camera source height. `N` must be an integer from 1 to 4320.
- `--camera-fps N` configures the requested camera source nominal FPS. `N` must be between 1 and 240.
- `--camera-status-interval N` writes periodic camera diagnostics every `N` emitted frames when `--log-camera-status` is also set. `N` must be between 1 and 100000. If omitted, diagnostics remain startup/shutdown only.
- `--log-face-status` writes safe face detection diagnostics to stderr only, including `detectionDurationMs` timing metadata for the most recent detector call. Stdout remains newline-delimited MotionFrame JSON only.
- `--face-status-interval N` writes periodic face diagnostics every `N` emitted frames when `--log-face-status` is also set. `N` must be between 1 and 100000. If omitted, face diagnostics use the safe default interval of 60 emitted frames.
- `--log-pipeline-status` writes safe Native Core pipeline timing diagnostics to stderr only for Phase 6.5 backend evaluation. Each compact `[pipeline] periodic:` line includes emitted frame count plus capture, preprocess, tracking, write, and total frame durations. In `--realtime` mode, `writeDurationMs` includes the stdout flush cost before pacing; realtime sleep/pacing remains outside `totalFrameDurationMs`. Stdout remains newline-delimited MotionFrame JSON only.
- `--pipeline-status-interval N` writes periodic pipeline diagnostics every `N` emitted frames when `--log-pipeline-status` is also set. `N` must be between 1 and 100000. If omitted, pipeline diagnostics use the safe default interval of 60 emitted frames.

For example:

```bash
./native/tracker-core/build/lvk-tracker-core --frames 3 --camera-source dummy --camera-width 1280 --camera-height 720 --camera-fps 30 --log-camera-status
```

The dummy source is still a metadata-only source with dummy tracking values. The OpenCV source reads local webcam frames into Native Core memory. The default face detector remains `noop`, so dummy tracking values are preserved unless the optional OpenCV face detector is explicitly selected with an external cascade path. Face diagnostics include detector name, face presence, confidence, coarse bounds, fallback usage, and `detectionDurationMs` safe metadata for local backend evaluation. Pipeline diagnostics provide stderr-only safe timing metadata for comparing current frame-stage costs before selecting or adding a product-quality tracking backend; see `docs/TRACKING_BACKEND_EVALUATION.md` for the Phase 6.5 scorecard context. Diagnostics never log raw frames, raw pixels, frame buffers, cascade file contents, model paths, MotionFrame JSON, or image dumps. Raw frames are not logged, written, uploaded, or exposed outside Native Core memory. Landmark extraction, head pose, gaze, mouth, expression, and full VTuber tracking are not implemented yet.

## Summarize stderr diagnostics logs

Native Core pipeline and face diagnostics can be captured as a stderr-only log and summarized with the local dependency-free Node.js utility for Phase 6.5 backend evaluation comparisons:

```bash
./native/tracker-core/build/lvk-tracker-core \
  --frames 120 \
  --realtime \
  --log-pipeline-status \
  --pipeline-status-interval 10 \
  --log-face-status \
  --face-status-interval 10 \
  2>/tmp/lvk-native-diagnostics.log

node tools/summarize-native-diagnostics.mjs /tmp/lvk-native-diagnostics.log
```

The summarizer consumes only safe `[pipeline] periodic:` and `[face] periodic:` stderr diagnostics lines, then prints compact JSON with counts and min/avg/max timing summaries for fields such as `captureDurationMs`, `trackingDurationMs`, `totalFrameDurationMs`, and `detectionDurationMs`. It ignores unrelated stderr lines and does not consume raw frames, raw pixels, frame buffers, image dumps, or MotionFrame stdout JSON. Keep stdout separate when generating diagnostics logs so MotionFrame JSON can continue to flow to the bridge or other protocol consumers unchanged.

For desktop-managed development pipelines that should keep running until stopped by the parent process, use continuous realtime mode:

```bash
./native/tracker-core/build/lvk-tracker-core --continuous --realtime
```

## Local OpenCV face detection smoke workflow

Use this workflow when manually verifying the optional OpenCV camera and face-detection pipeline before deeper native camera or tracking work. It is intentionally smoke-test oriented: confirm the process boundaries, CLI flags, desktop-started pipeline behavior, and MotionFrame-compatible output without adding new tracking behavior.

### Local-first privacy expectations

- Raw camera frames stay local to Native Core memory.
- LVK does not upload camera frames, cascade files, or MotionFrame data to external services.
- The development bridge uses localhost WebSocket transport only at `ws://127.0.0.1:45731/motion`.
- Keep cascade XML files outside the repository; provide the local path at run time.

### Prerequisites

- Install workspace dependencies: `pnpm install --frozen-lockfile`.
- Build the native tracker before LVK Studio tries to start it.
- OpenCV must be available locally for `--camera-source opencv` and `--face-detector opencv` smoke checks.
- A Haar cascade XML path is user-provided for face detection and must not be committed. Use placeholder paths in docs and scripts, for example `/path/to/haarcascade.xml`.

### Build

```bash
pnpm install --frozen-lockfile
cmake -S native/tracker-core -B native/tracker-core/build -DCMAKE_BUILD_TYPE=Release
cmake --build native/tracker-core/build --config Release
```

### 1. Dummy native smoke

```bash
./native/tracker-core/build/lvk-tracker-core --frames 3
```

Expected result: exactly 3 newline-delimited MotionFrame JSON lines on stdout. This uses the safe dummy camera source and default `noop` face detector.

### 2. OpenCV camera capture-only smoke

```bash
./native/tracker-core/build/lvk-tracker-core --camera-source opencv --frames 3 --log-camera-status
```

Expected result when OpenCV and a camera are available: MotionFrame JSON lines on stdout and camera status logs on stderr. This may fail in Codex/cloud, CI, WSL without camera forwarding, or on machines without local OpenCV/camera permission. A failure in those environments is not proof that local camera capture is broken.

### 3. Optional OpenCV face detection smoke

Direct CLI runs must pass the cascade path with `--face-cascade`:

```bash
./native/tracker-core/build/lvk-tracker-core \
  --camera-source opencv \
  --face-detector opencv \
  --face-cascade /path/to/haarcascade.xml \
  --frames 3 \
  --log-face-status
```

LVK Studio does not offer this detector, and no environment variable selects it.

### 4. Local bridge smoke

Terminal 1:

```bash
pnpm dev:web
```

Terminal 2:

```bash
./native/tracker-core/build/lvk-tracker-core --camera-source dummy --face-detector noop --continuous --realtime | node tools/motion-ws-bridge.mjs
```

Browser:

```text
http://localhost:5173/?source=native
```

Expected result: Web Preview connects to the localhost bridge and consumes native MotionFrame JSON. Only MotionFrame JSON is piped to the bridge; raw frames are not piped.

Stop the manual bridge process from Terminal 2 before starting the LVK Studio smoke. Studio's OBS output uses the same address, `127.0.0.1:45731`, and refuses to start while it is in use.

### 5. LVK Studio native session smoke

This is an alternative to the manual bridge smoke above when validating startup and shutdown by the desktop app.

Terminal 1:

```bash
pnpm dev:web
```

Terminal 2:

```bash
pnpm dev:desktop
```

In LVK Studio, select **Native Core (Dummy)**, turn on the OBS output, start the session, and verify:

- The session reports received MotionFrames, or a clear error.
- The Web Preview at `http://localhost:5173/?source=native` follows the session.
- Stop ends the session, the output, and the `lvk-tracker-core` process.

The [local runtime checklist](../../docs/LOCAL_RUNTIME_CHECKLIST.md#lvk-studio-desktop-app) has the full set of checks, including the camera sources.

### Troubleshooting

- **OpenCV reported OFF during CMake**: install or expose local OpenCV development files, then re-run CMake configure. Dummy mode should still build.
- **Camera permission denied**: grant OS camera permission to the terminal or LVK Studio process, then retry.
- **Camera index not found**: try a different `--camera-index` value, or another camera number in LVK Studio's camera settings.
- **Cascade path missing**: locate a trusted local Haar cascade XML and pass it with `--face-cascade`. Do not commit cascade XML assets.
- **Bridge port already in use**: stop the existing `tools/motion-ws-bridge.mjs` process using `127.0.0.1:45731`, then restart the smoke flow.
- **Web Preview not running**: start `pnpm dev:web` before opening `http://localhost:5173/?source=native` or before using the desktop preview links.

### Explicit limitations

- No landmark extraction yet.
- No head pose estimation yet.
- No eye, gaze, or mouth tracking yet.
- Face bounds may only drive coarse MotionFrame-compatible values.
- Real tracking quality is not the goal of this smoke workflow.
- This workflow does not change the MotionFrame schema, native tracking behavior, desktop app, renderer behavior, dependencies, CI, or camera automation.

## OpenCV camera source

`--camera-source opencv` is available only in native builds where CMake found OpenCV. In those builds it opens a local webcam through OpenCV `VideoCapture`, reads frames inside the native process, and emits the existing MotionFrame JSON schema through the unchanged dummy tracker pipeline. Raw frame pixels remain local to Native Core memory; they are not written to disk and are not printed to stdout or stderr.

Example finite smoke test:

```bash
cmake -S native/tracker-core -B native/tracker-core/build -DCMAKE_BUILD_TYPE=Release
cmake --build native/tracker-core/build --config Release
./native/tracker-core/build/lvk-tracker-core --camera-source opencv --frames 3 --log-camera-status
```

Example continuous local capture:

```bash
./native/tracker-core/build/lvk-tracker-core --camera-source opencv --continuous --realtime --log-camera-status
```

Example OpenCV diagnostics with periodic status every 60 emitted frames:

```bash
./native/tracker-core/build/lvk-tracker-core --camera-source opencv --camera-index 0 --continuous --realtime --log-camera-status --camera-status-interval 60
```

To choose a camera device explicitly:

```bash
./native/tracker-core/build/lvk-tracker-core --camera-source opencv --camera-index 0 --continuous --realtime --log-camera-status --camera-status-interval 60
```

This is local camera capture only unless `--face-detector opencv` is explicitly selected. The default detector remains `noop`; only that noop path falls back to `DummyMotionTracker` when no face is detected so deterministic development output stays unchanged. Explicit non-noop detectors such as `opencv` emit `tracking.status: "lost"` with the existing MotionFrame schema when no face is detected. If the required OpenCV components are not found at configure time, dummy builds still succeed; requesting `--camera-source opencv` without camera support or `--face-detector opencv` without detector support fails clearly at runtime. LVK Studio, Web Preview, and `packages/motion-protocol` do not gain OpenCV dependencies.

## OpenCV face detector local validation

`--face-detector opencv --face-cascade PATH` enables a minimal Native Core-only OpenCV Haar-cascade detector behind the generic `FaceDetector` interface. The detector is opt-in; `--face-detector noop` remains the default path and preserves the existing dummy fallback output. When an explicit non-noop detector such as `opencv` runs but does not detect a face, Native Core emits `tracking.status: "lost"` and `tracking.confidence: 0` through the existing MotionFrame schema instead of falling back to dummy tracking.

`--face-cascade PATH` points to a local Haar cascade XML file. LVK does not bundle cascade XML files, does not download them, and does not print or send cascade file contents anywhere. The user must provide a path from their local OpenCV installation or another trusted local source. The path is passed only to Native Core so OpenCV can load the classifier.

Cascade files are intentionally not bundled so the repository stays small, model/data redistribution assumptions remain explicit, the first detector implementation stays local and opt-in, and local validation environments remain transparent.

Environment-dependent cascade path examples include:

```text
/usr/share/opencv4/haarcascades/haarcascade_frontalface_default.xml
/usr/local/share/opencv4/haarcascades/haarcascade_frontalface_default.xml
C:\path\to\opencv\sources\data\haarcascades\haarcascade_frontalface_default.xml
```

These examples are not guaranteed to exist. Locate the cascade XML file in your local OpenCV installation or another trusted local source before running the OpenCV detector. Do not add cascade files to this repository.

OpenCV Haar cascade detection remains a smoke/baseline path for validating local detector wiring and diagnostics; it is not product-quality VTuber face tracking. For broader adoption context, see `docs/ADR/legacy/OPENCV_ADOPTION.md`.

### Native CLI validation sequence

Use this safe progression for local validation. These commands do not download cascade files and should not be treated as proof of real-device validation unless they are actually run on the target machine.

1. Confirm the default dummy path still works:

```bash
./native/tracker-core/build/lvk-tracker-core --frames 3
```

2. Confirm the explicit noop face detector path:

```bash
./native/tracker-core/build/lvk-tracker-core \
  --camera-source dummy \
  --face-detector noop \
  --frames 3
```

3. Confirm the expected OpenCV detector failure without a cascade path:

```bash
./native/tracker-core/build/lvk-tracker-core \
  --face-detector opencv \
  --frames 3
```

This should fail clearly because `--face-detector opencv` requires `--face-cascade PATH`. That failure is expected and useful because it confirms the detector does not silently fall back to `noop` when required local detector data is missing.

4. Run the OpenCV camera and OpenCV face detector with a local cascade path:

```bash
./native/tracker-core/build/lvk-tracker-core \
  --camera-source opencv \
  --camera-index 0 \
  --face-detector opencv \
  --face-cascade /path/to/haarcascade_frontalface_default.xml \
  --frames 60 \
  --realtime \
  --log-camera-status \
  --log-face-status \
  --face-status-interval 10
```

5. Run a continuous local test:

```bash
./native/tracker-core/build/lvk-tracker-core \
  --camera-source opencv \
  --camera-index 0 \
  --face-detector opencv \
  --face-cascade /path/to/haarcascade_frontalface_default.xml \
  --continuous \
  --realtime \
  --log-camera-status \
  --camera-status-interval 60 \
  --log-face-status \
  --face-status-interval 60
```

Stop continuous runs with Ctrl+C. Camera and face diagnostics go to stderr. MotionFrame JSON remains newline-delimited stdout only, so do not redirect stdout into diagnostic logs unless you intentionally want MotionFrame JSON logs.

### stdout and stderr separation

- stdout: newline-delimited MotionFrame JSON only.
- stderr: camera diagnostics and face diagnostics only.

This separation allows stdout to be piped safely to the development MotionFrame bridge while diagnostics remain visible on stderr:

```bash
./native/tracker-core/build/lvk-tracker-core \
  --camera-source opencv \
  --camera-index 0 \
  --face-detector opencv \
  --face-cascade /path/to/haarcascade_frontalface_default.xml \
  --continuous \
  --realtime \
  --log-camera-status \
  --camera-status-interval 60 \
  --log-face-status \
  --face-status-interval 60 \
  | node tools/motion-ws-bridge.mjs
```

Only MotionFrame JSON is piped to the bridge. Diagnostics still appear on stderr. Raw frames are not piped.

### Common failure cases

- OpenCV was not found at CMake configure time.
- The OpenCV build is missing required modules such as `videoio`, `imgproc`, or `objdetect`.
- `--face-detector opencv` was used without `--face-cascade`.
- The cascade path has a typo or points to a missing/unreadable file.
- The camera index is wrong.
- Camera permission is denied by the OS.
- WSL cannot access the host webcam directly.
- The camera opens but frame reads fail.
- No face is detected in the camera frame.
- Diagnostics are enabled but the interval is too high for a short run.

### Local-first privacy note

Camera frames remain local to Native Core memory. Raw frames are not written to disk, printed to stdout or stderr, exposed to the LVK Studio webview, exposed to Web Preview, or sent to external servers. The cascade path is local-only and is used only by Native Core to load the local OpenCV classifier.

### Current limitations

- Haar cascade face detection is only a minimal first detector.
- No landmarks.
- No head pose.
- No eye tracking.
- No mouth or expression tracking.
- No smoothing or calibration yet.
- No-face behavior depends on the selected detector: only the default `noop` detector path falls back to `DummyMotionTracker`; explicit non-noop detectors such as `opencv` emit `tracking.status: "lost"` with confidence `0` when no face is detected.
- Desktop UI does not yet expose OpenCV face detector settings.
- Desktop integration should happen after Native CLI local validation.

### Local validation checklist

- [ ] Build Native Core with OpenCV enabled.
- [ ] Locate a local Haar cascade XML file.
- [ ] Confirm default dummy output still works.
- [ ] Confirm missing cascade path fails clearly.
- [ ] Run OpenCV camera with `--log-camera-status`.
- [ ] Run OpenCV face detector with `--log-face-status`.
- [ ] Confirm MotionFrame JSON remains stdout-only.
- [ ] Confirm diagnostics appear on stderr.
- [ ] Confirm no raw frames are written or logged.

## Development WebSocket bridge

For local Web Preview development with `?source=native`, pipe the native dummy stdout into the development-only MotionFrame WebSocket bridge:

```bash
cmake -S native/tracker-core -B native/tracker-core/build -DCMAKE_BUILD_TYPE=Release
cmake --build native/tracker-core/build --config Release
./native/tracker-core/build/lvk-tracker-core --camera-source dummy --continuous --realtime --log-pipeline-status --pipeline-status-interval 60 | node tools/motion-ws-bridge.mjs
```

For OpenCV-backed local capture in builds configured with OpenCV support:

```bash
./native/tracker-core/build/lvk-tracker-core --camera-source opencv --camera-index 0 --continuous --realtime --log-pipeline-status --pipeline-status-interval 60 --log-camera-status --camera-status-interval 60 | node tools/motion-ws-bridge.mjs
```

The bridge binds only to `ws://127.0.0.1:45731/motion`, accepts newline-delimited MotionFrame JSON from stdin, and broadcasts valid native frames to connected browser previews. It is temporary development tooling, not the final production native transport.

## Desktop development pipeline

After the native tracker has been built, LVK Studio can start and stop it. Studio chooses the arguments of a fixed set of routes, reads the MotionFrames from stdout, and, with its OBS output on, serves them at `ws://127.0.0.1:45731/motion` for the Web Preview native source URL. See [the sources of LVK Studio](../../apps/desktop-tauri/README.md#native-core-sources).

With the default `noop` face detector, `DummyMotionTracker` provides deterministic MotionFrame values. Explicit non-noop face detectors can report existing-schema lost tracking when no face is detected. Product-quality face tracking and the final production native transport remain out of scope.

## Camera input status

Native camera input supports a local dummy abstraction and, when enabled at configure time, a Native Core-only OpenCV camera source. `DummyCameraSource` creates synthetic frame metadata such as sequence number, timestamp, dimensions, and nominal FPS. Its diagnostics use `cameraIndex=-1`, `backendName=dummy`, and `failedReadCount=0`. `OpenCvCameraSource` reads local webcam frames through OpenCV and keeps optional image data inside Native Core memory so native-only preprocessing or detection seams can inspect it. Its diagnostics include the requested camera index, OpenCV backend name when available, and a count of failed or empty `VideoCapture::read` attempts. Raw image output, telemetry, upload, and external network behavior are intentionally not implemented.

## Frame preprocessing boundary

The native pipeline now includes a small `FramePreprocessor` seam between `CameraSource` and `MotionTracker`. The current implementation uses `NoopFramePreprocessor`, which returns metadata matching the original `CameraFrame` dimensions and, in OpenCV-enabled native builds, passes along optional Native Core-only image data without exposing it outside the native process.

This boundary intentionally does not resize, crop, color-convert, grayscale-convert, equalize, extract landmarks, or produce real VTuber tracking values yet. Raw camera frames remain local to Native Core and are not exposed to LVK Studio, Web Preview, stdout, stderr, or disk. Future local preprocessing should live behind this Native Core abstraction after the pipeline boundary is stable; real-device camera validation is intentionally deferred until then.

## Face tracking pipeline boundary

The native pipeline now includes a generic `FaceDetector` interface and a `FaceTrackingPipeline` seam on top of the existing `FramePreprocessor` boundary. The default implementation uses `NoopFaceDetector`, which returns no detected face, zero confidence, and zeroed bounds without inspecting image data or using OpenCV face-detection modules. OpenCV-enabled native builds also include an explicit `--face-detector opencv --face-cascade PATH` path for minimal Haar-cascade face detection.

`FaceTrackingPipeline` maps positive `FaceDetectionResult` metadata into safe `TrackingSample` values through a small factory layer. The mapper clamps confidence, derives only a coarse normalized face position from detector bounds, and keeps rotation, eyes, gaze, and mouth values neutral until local landmarks exist.

The default `NoopFaceDetector` still returns no face, so the pipeline keeps falling back to `DummyMotionTracker` for the same deterministic MotionFrame values as before. Explicit non-noop detectors, including the optional OpenCV detector when requested and configured with a user-provided cascade, emit the existing lost sample (`tracking.status: "lost"`, confidence `0`) when no face is detected. Landmark extraction and product-quality VTuber tracking values are not implemented yet.

Raw frames remain local to Native Core memory and are not exposed to LVK Studio, Web Preview, stdout, stderr, or disk. Opt-in face diagnostics report safe metadata only, including stderr-only detector timing via `detectionDurationMs`, and keep the MotionFrame schema unchanged. This timing supports Phase 6.5 backend evaluation before adding heavier local backends, but it does not make the OpenCV Haar path product-quality VTuber tracking. Local real-device validation remains deferred until the camera, preprocessing, and tracking boundaries are stable.

## Tracking abstraction

Current native tracking is provided by `DummyMotionTracker`. It is a small replacement point between the camera frame source and MotionFrame JSON output, preserving the existing deterministic dummy values while keeping real face tracking out of scope for this skeleton.

`TrackingSample` owns the native tracking status and confidence used by MotionFrame serialization. The current dummy tracker emits `TrackingStatus::Tracking` with confidence `1.0`; explicit non-noop face detection can set `lost` with confidence `0` when no face is detected without changing the MotionFrame writer shape.

MotionFrame JSON serialization is handled by the native MotionFrame writer module, keeping stdout formatting separate from CLI parsing, camera source lifecycle, realtime pacing, and tracking/value estimation.

## Output policy

- Emits one JSON object per line.
- Uses `schemaVersion: 1`.
- Uses `source: "native"`.
- Uses tracking status and confidence from `TrackingSample`; current dummy output remains `tracking.status: "tracking"` and `tracking.confidence: 1`.
- Emits the current `face.position`, `face.rotation`, `eyes`, and `mouth` MotionFrame fields.
- Does not emit stale fields such as `face.detected`, `head.*`, `eyes.blink`, or `emotion`.

## Out of scope

- Full face tracking, landmark extraction, head pose, gaze, mouth, or expression tracking.
- Real VTuber tracking values beyond optional coarse OpenCV face bounds.
- MediaPipe, ONNX Runtime, or other face-tracking dependencies.
- Production native WebSocket or localhost transport.
- Production desktop/native transport packaging.
- Remote processing, telemetry, analytics, or cloud upload.
