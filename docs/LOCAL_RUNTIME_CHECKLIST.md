# Local Runtime Verification Checklist

This checklist verifies the current post-v0.2 LVK local runtime validation scope without changing runtime behavior, dependencies, or the `MotionFrame` schema. Use it for local release smoke testing and PR validation when runtime paths are affected.

## Scope and privacy rule

- Verify only local runtime behavior: Web Preview, LVK Studio and Electron startup, Native Core startup/build, localhost MotionFrame transport, OBS Browser Source preview, and optional local camera access.
- Preserve LVK's local-first rule: raw camera frames must stay on the local machine and must not be sent to external servers during local-first releases.
- Do not claim real webcam/OpenCV validation unless it was performed on a local machine with a camera, OS camera permission, and an OpenCV-enabled native build.
- LVK Studio, Electron, webcam, OBS, and OS camera permission checks are local/manual checks. They are not expected to pass in headless CI, Codex, cloud runners, or machines without camera forwarding.

## Current local runtime verification status

The completed 2026-06-26 local verification pass is recorded in [`docs/reports/local-runtime-verification-2026-06-26.md`](./reports/local-runtime-verification-2026-06-26.md). That pass confirmed automated checks, native dummy output, MotionFrame bridge smoke, Web Preview dummy/native modes, and Electron native pipeline start/stop for the current local-first dummy/native-dummy runtime paths.

OBS Browser Source validation and OpenCV camera validation remain environment-dependent follow-up checks. Do not claim OBS, webcam/OpenCV, or OS camera permission validation unless those checks are performed in an environment that provides the required local tools, hardware, and permissions.

The 2026-06-29 OBS Browser Source validation pass is recorded in [`docs/reports/obs-browser-source-validation-2026-06-29.md`](./reports/obs-browser-source-validation-2026-06-29.md). That pass confirmed packaged resources, capability preflight, Web Preview HTTP (including `?mode=obs&source=native`), and continuous pipeline through `motion-ws-bridge`. OBS Studio 32.1.2 was confirmed installed and running with the browser plugin present. OBS Browser Source scene configuration and visual rendering in OBS canvas remain MANUAL — direct GUI interaction is required to add the Browser Source to an OBS scene and observe the canvas.

The 2026-06-30 packaged Electron GUI native pipeline validation pass is recorded in [`docs/reports/packaged-electron-gui-native-pipeline-validation-2026-06-30.md`](./reports/packaged-electron-gui-native-pipeline-validation-2026-06-30.md). That pass validated the full packaged Electron GUI path: packaged app launch → Electron UI pipeline start (camera-source=opencv) → packaged `lvk-tracker-core.exe` spawn → in-process MotionFrame bridge at `ws://127.0.0.1:45731/motion` (loopback-only confirmed) → 3 MotionFrame frames received (source=native, tracking=tracking) → Electron UI pipeline stop (clean: nativeTrackerStatus=Exited, motionBridgeStatus=Exited). A bug was found and fixed: `NativePipelineManager.start()` used `cwd: repoRoot` which is a non-existent fallback path in packaged mode, causing ENOENT. Fixed to use `dirname(packagedTrackerPath)` as cwd when the packaged path is used.

The 2026-06-30 packaged Electron native visual output validation pass is recorded in [`docs/reports/packaged-electron-native-visual-output-validation-2026-06-30.md`](./reports/packaged-electron-native-visual-output-validation-2026-06-30.md). That pass confirmed browser-visible avatar animation at `http://localhost:5173/?source=native` (MANUAL — human observation) and OBS Browser Source visual output at `http://localhost:5173/?mode=obs&source=native` (MANUAL — human observation) while the packaged Electron-owned native pipeline was running. Programmatic checks: 3 MotionFrame frames received from the in-process bridge (source=native, tracking=tracking, ~30 fps), loopback-only binding confirmed, tracker process and bridge confirmed stopped cleanly.

The 2026-07-01 Web Preview face tracking sensitivity local smoke is recorded in [`docs/reports/web-preview-face-tracking-sensitivity-local-smoke-2026-07-01.md`](./reports/web-preview-face-tracking-sensitivity-local-smoke-2026-07-01.md). That owner-performed local manual validation confirmed that Web Preview received native frames from the packaged Electron / OpenCV path and that avatar movement followed face/person position after PR #385; Codex did not perform this local GUI/webcam validation. The follow-up analysis of why eye/mouth/expression movement remains weak, and the local-only options for improving it, is recorded in [`docs/reports/local-only-landmark-expression-tracking-investigation-2026-07-01.md`](./reports/local-only-landmark-expression-tracking-investigation-2026-07-01.md).

The 2026-07-01 Web Preview renderer approximation local smoke after PR #388 is recorded in [`docs/reports/web-preview-renderer-approximation-local-smoke-2026-07-01.md`](./reports/web-preview-renderer-approximation-local-smoke-2026-07-01.md). It records owner-performed local manual validation of the packaged Electron / OpenCV / Web Preview native-frame path and the expected limitation that the renderer-side idle approximation is not real eye, mouth, expression, or landmark tracking.

The 2026-07-02 Native OpenCV stability and Electron dev root local smoke is recorded in [`docs/reports/native-opencv-stability-and-electron-dev-root-local-smoke-2026-07-02.md`](./reports/native-opencv-stability-and-electron-dev-root-local-smoke-2026-07-02.md). That owner-performed local validation recorded Native Core OpenCV stabilization and `resultSource=fresh|held|none` diagnostics after PR #391 and PR #392, plus Electron dev native runtime root-resolution validation after PR #393. It also records that the mouth-open position jump was improved/fixed in Web Preview behavior while movement remains angular/blocky.

For future packaged Electron builds, see [`docs/NATIVE_OPENCV_RUNTIME_PACKAGING_STRATEGY.md`](./NATIVE_OPENCV_RUNTIME_PACKAGING_STRATEGY.md) for the Windows/vcpkg OpenCV runtime DLL handling strategy. Local/dev validation keeps the explicit `PATH` guidance below; packaged app behavior should be addressed in a separate implementation PR.

The 2026-07-08 packaged Electron runtime validation follow-up is recorded in [`docs/reports/packaged-electron-runtime-validation-follow-up-2026-07-08.md`](./reports/packaged-electron-runtime-validation-follow-up-2026-07-08.md). That pass found the local `.lvk-native-runtime/bin/lvk-tracker-core.exe` staging binary was stale relative to the H2 helper-runtime guard work merged through 2026-07-08, refreshed it locally (git-ignored, not committed), and confirmed the packaged build (`apps/desktop` `npm run build:unpack`), the packaged tracker binary's dummy-mode output, and packaged-app process launch/clean-exit all succeed on this machine. It does not claim in-app native-pipeline GUI validation or browser/OBS visual observation against current `main`; the most recent full owner-performed pass for those remains the 2026-06-30 reports above, which predate the H2 helper-runtime guard commits.

## Automated checks

Run these checks from the repository root when preparing a full local runtime verification pass. For a documentation-only change, `pnpm format:check` is the minimum required check; other runtime checks may be documented as not run when they are outside the change scope.

| Check                          | Command                                                                                 | Expected result                                                                                                                   |
| ------------------------------ | --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Install workspace dependencies | `pnpm install`                                                                          | Dependencies install without lockfile or package changes unless intentionally updated.                                            |
| Formatting                     | `pnpm format:check`                                                                     | Prettier reports all checked files as formatted.                                                                                  |
| Workspace build                | `pnpm build`                                                                            | Package build scripts complete successfully.                                                                                      |
| Type checks                    | `pnpm typecheck`                                                                        | TypeScript checks complete successfully.                                                                                          |
| Tests                          | `pnpm test`                                                                             | Workspace and tool tests complete successfully.                                                                                   |
| Lint                           | `pnpm lint`                                                                             | Lint scripts complete successfully where present.                                                                                 |
| Native configure               | `cmake -S native/tracker-core -B native/tracker-core/build`                             | CMake configures the native tracker build. OpenCV may be reported unavailable on machines without local OpenCV development files. |
| Native build                   | `cmake --build native/tracker-core/build`                                               | The `lvk-tracker-core` executable builds.                                                                                         |
| Native dummy output smoke      | `node tools/check-native-tracker-output.mjs native/tracker-core/build/lvk-tracker-core` | The native executable emits MotionFrame-shaped dummy output accepted by the checker.                                              |
| Motion WebSocket bridge smoke  | `pnpm test:motion-ws-bridge`                                                            | The development bridge accepts valid MotionFrame JSON over localhost-only transport.                                              |

### Development server smoke checks

These commands start long-running local development processes. They are automated commands, but their visual/runtime confirmation is manual.

| Runtime path             | Command                     | Confirm locally                                                                                                                                 |
| ------------------------ | --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Web Preview dummy mode   | `pnpm dev:web`              | Open `http://localhost:5173/?source=dummy` and confirm the preview animates from frontend dummy MotionFrame data.                               |
| Web Preview native mode  | `pnpm dev:web`              | With the native bridge running, open `http://localhost:5173/?source=native` and confirm frames are consumed from `ws://127.0.0.1:45731/motion`. |
| LVK Studio startup       | `pnpm dev:desktop`          | Confirm the LVK Studio window opens with Simulation stopped, no camera open, and the OBS output off.                                            |
| Electron desktop startup | `pnpm dev:desktop:electron` | Confirm the Electron window opens, shows preview URLs/status, and does not require external network or camera upload.                           |

## Local/manual checks

Use this section for machine-local smoke testing. Mark each item with the OS, hardware, and whether the check was actually performed.

### LVK Studio (default desktop app)

This is the primary desktop workflow for development. It is a local/manual check because Studio requires a graphical desktop session. The Electron workflow in section 5 remains available and is checked separately. The dated passes above did not test Studio, and an Electron result does not qualify Studio.

See the [LVK Studio README](../apps/desktop-tauri/README.md) for prerequisites, sources, and settings. Run the parts that your change affects and your machine supports, and report the others as not run. The browser-only UI (`pnpm --filter @lvk/desktop-tauri dev:web`) has mock settings and no Native Core, so it is not evidence for the desktop app.

If the system freezes, the GPU resets, or resources run out, stop testing on that setup and record what is known. Do not reproduce such failures deliberately.

#### Startup

- [ ] Run `pnpm dev:desktop` from the repository root and confirm the LVK Studio window opens.
- [ ] Confirm Simulation is the selected source and is stopped.
- [ ] Confirm no Native Core process starts and no camera opens by itself.
- [ ] Confirm the OBS output is off.

#### Simulation

- [ ] Press **Start simulation** and confirm the built-in avatar moves.
- [ ] Press **Stop simulation** and confirm the simulated motion ends.
- [ ] Open the Tracking, Avatar, OBS Output, and Settings pages and confirm navigation starts no process, camera, or OBS output.

#### Settings

- [ ] Change the language and the theme and confirm the UI follows.
- [ ] Change the settings relevant to the test, such as the camera request or the calibration, close Studio normally, and start it again. Confirm the values were kept.
- [ ] Confirm the restart did not restore a session: Simulation is selected and stopped, the OBS output is off, and no camera opens.

#### Native Core (Dummy)

- [ ] Build the native tracker (section 2).
- [ ] Select **Native Core (Dummy)** and confirm the selection alone starts nothing.
- [ ] Press **Start Native Core**. Confirm MotionFrames are received and the avatar responds.
- [ ] Press **Stop Native Core**. Confirm Studio reports the session as stopped and its `lvk-tracker-core` process has ended.
- [ ] Start again after the confirmed stop and confirm frames arrive in the new session.

#### Camera sources (experimental, Windows only)

- [ ] Check the local [camera prerequisites](../apps/desktop-tauri/README.md#native-core-camera-experimental-prerequisites) first. For upper-body tracking, also check the [additional requirements and opt-in](../apps/desktop-tauri/README.md#native-core-camera--upper-body-experimental).
- [ ] Select a camera source and confirm the camera opens only after you press **Start camera tracking**.
- [ ] With **Native Core (Camera, experimental)**, confirm the avatar follows the head and the facial expression.
- [ ] With **Native Core (Camera + Upper Body, experimental)**, confirm the avatar also follows the shoulders and arms. Record partial or interrupted tracking.
- [ ] Leave the camera view and return. Record this ordinary detection loss and reacquisition separately from a failed tracking lane, which Studio shows as "Tracking failed; restart the session" for the upper body. For the face, Studio shows "No face tracked" in both cases. A helper record in Settings > Diagnostics is further evidence, but does not establish the cause.
- [ ] Stop and confirm the camera is released.

#### Pose recovery observations

Native Core can replace the Pose helper after an eligible result timeout ([`docs/TRACKING_SPEC.md`](./TRACKING_SPEC.md#188-bounded-automatic-recovery-676) §18.8). Record this only when it happens naturally. Do not overload the hardware or change production timeouts to force it, and record "not observed" otherwise.

- [ ] In Settings > Diagnostics, distinguish a recovery from ordinary reacquisition. Press **Refresh status** before reading the counts. **Pose recovery** shows the recovery state, the attempts in use, and the cumulative counts. During a recovery, the Pose state leaves "Running", can show "Starting", and returns to "Running" in the same session. During ordinary detection loss it stays "Running" while results without a body or partial results increase. Returning arm movement alone does not show a recovery.
- [ ] Record whether Face tracking continued meanwhile.
- [ ] Record a terminal failure separately, with the Pose state "Failed" and its failure reason.
- [ ] State which evidence is incomplete or unavailable. Studio shows only the latest recovery record and can miss brief states, which are still counted. "None received" is not a successful recovery. The record omits the backoff duration ([`docs/POSE_RUNTIME_DIAGNOSTICS.md`](./POSE_RUNTIME_DIAGNOSTICS.md) §5).

#### Local OBS output (experimental)

- [ ] Run `pnpm dev:web` in a separate terminal. Studio does not start the Web Preview.
- [ ] Select a Native Core source, turn on **OBS output for the next session**, and then start the session. Simulation has no OBS output.
- [ ] Open `http://localhost:5173/?source=native` in an ordinary browser and confirm the avatar responds. Record this as browser presentation, not as an OBS result.
- [ ] Use `http://localhost:5173/?mode=obs&source=native` in an actual OBS Browser Source and follow section 7. Record as an OBS result only what is visible in OBS.
- [ ] Record the transparency, motion continuity, and connection behavior that you exercised.
- [ ] Record "Connected clients" and "Frames sent" separately from what was visible. These counts do not identify a client or prove that it received or rendered the frames.
- [ ] Stop the session and confirm the output is off and the preview receives no more frames.

OBS integration remains experimental. A successful check covers only the tested setup and duration.

#### Lifecycle

- [ ] Stop and restart each source that you exercised.
- [ ] Close Studio normally during a running session and confirm the window closes.
- [ ] After each stop and after closing, confirm the Native Core and helper processes of the tested session have ended. Do not end unrelated Python processes.
- [ ] If Studio reports an unconfirmed end, confirm it refuses a new start until the end is confirmed. Record this only when it happens naturally.

#### Evidence

- [ ] Record the exact tested revision when known, the build type, and which executable ran.
- [ ] Record sanitized hardware and software details, and the camera configuration and OBS state when exercised.
- [ ] Record the runtime duration, the observed results, and every condition that remains unverified.
- [ ] Do not record camera images, landmarks, raw helper output, local paths, credentials, or names of users or machines.

### 1. Web Preview dummy mode

- [ ] Run `pnpm dev:web`.
- [ ] Open `http://localhost:5173/?source=dummy`.
- [ ] Confirm the avatar preview animates using dummy MotionFrame data.
- [ ] Confirm no native tracker, webcam, or OS camera permission is required for dummy mode.

### 2. Native tracker build

- [ ] Run `cmake -S native/tracker-core -B native/tracker-core/build`.
- [ ] Run `cmake --build native/tracker-core/build`.
- [ ] Record whether CMake found OpenCV. If OpenCV is unavailable, continue with dummy pipeline checks and mark OpenCV camera checks as not run.

### 3. Native dummy pipeline

- [ ] Run `node tools/check-native-tracker-output.mjs native/tracker-core/build/lvk-tracker-core`.
- [ ] For an end-to-end local bridge smoke, run the native dummy tracker through the development bridge:

```bash
./native/tracker-core/build/lvk-tracker-core --camera-source dummy --continuous --realtime --log-pipeline-status --pipeline-status-interval 60 | node tools/motion-ws-bridge.mjs
```

- [ ] For a bounded, dependency-free version of the same end-to-end path, run `pnpm smoke:native-dummy-pipeline:local` (or `node tools/check-native-dummy-pipeline-ws-smoke.mjs [path-to-lvk-tracker-core]`). It resolves the built tracker executable, pipes its dummy/noop MotionFrame stdout into `tools/motion-ws-bridge.mjs`, connects a WebSocket client to `ws://127.0.0.1:45731/motion`, validates 3 native MotionFrame messages, and cleans up both child processes on success or failure.

- [ ] Open `http://localhost:5173/?source=native` while `pnpm dev:web` is running.
- [ ] Confirm the Web Preview receives MotionFrame data through `ws://127.0.0.1:45731/motion`.
- [ ] Confirm only MotionFrame JSON is piped to the bridge; raw camera frames are not piped, printed, uploaded, or written by this path.

### 4. MotionFrame bridge smoke path

- [ ] Run `pnpm test:motion-ws-bridge`.
- [ ] Confirm the bridge binds to localhost for development (`127.0.0.1:45731`) and broadcasts validated MotionFrame JSON to native-source previews.
- [ ] Confirm this smoke path does not add or require new MotionFrame fields.

### 5. Electron desktop startup

This is a local/manual check because Electron requires a graphical desktop session. It covers the Electron app only; see [LVK Studio](#lvk-studio-default-desktop-app) for the default desktop app.

- [ ] Build the native tracker first if testing Electron-started native pipeline controls.
- [ ] Run `pnpm dev:web` in one terminal.
- [ ] Run `pnpm dev:desktop:electron` in another terminal.
- [ ] Confirm the Electron window opens.
- [ ] Confirm native pipeline controls can start/stop the current development native pipeline or report a clear local error.
- [ ] Confirm the preview URLs shown by Electron remain local, including `http://localhost:5173/?source=native` and `http://localhost:5173/?mode=obs&source=native`.

### 6. OpenCV camera pipeline when available

This is a local/manual check because it requires local OpenCV support, a webcam, and OS camera permission.

Use [`docs/reports/opencv-camera-smoke-template.md`](./reports/opencv-camera-smoke-template.md) when recording future OpenCV camera smoke results.

- [ ] Confirm CMake found OpenCV during native configure.
- [ ] **Windows development runtime DLL adjacency contract (#603):** the supported Windows OpenCV-enabled Native Core development build configures with the vcpkg CMake toolchain and `-DVCPKG_APPLOCAL_DEPS=ON` (for example `-DCMAKE_TOOLCHAIN_FILE=<vcpkg-root>/scripts/buildsystems/vcpkg.cmake -DVCPKG_TARGET_TRIPLET=x64-windows -DVCPKG_APPLOCAL_DEPS=ON`). vcpkg app-local deployment is the supported staging route: it copies the complete dependent runtime DLL set beside the built `lvk-tracker-core.exe`. **Real execution — not a configure-time cache variable — is the authoritative proof** that the runtime closure is actually complete; CMake does not attempt to authenticate which package manager produced the artifact.
- [ ] **Route A (default build, no `--target`):** `cmake --build <dir> --config <Debug|Release|RelWithDebInfo|MinSizeRel>` is the repository's standard Windows OpenCV-enabled Native Core development build and includes a mandatory automatic `ALL`-target gate. That gate runs only after `lvk-tracker-core` (including vcpkg's app-local `POST_BUILD` staging) has finished, executes the exact built `lvk-tracker-core.exe --print-runtime-capabilities` under a deliberately minimal Windows-only PATH (no vcpkg/OpenCV directory), and fails the build with one fixed safe category if that real execution proof does not pass. A successful Route A build is therefore authoritative evidence of runtime adjacency for that configuration; the gate re-runs on every build, including no-op rebuilds.
- [ ] **Route B (explicit target or direct IDE project build):** `cmake --build <dir> --target lvk-tracker-core --config <cfg>`, or building the executable project directly from an IDE, can bypass the Route A automatic gate by construction. **Route B build success alone is INCOMPLETE / UNVERIFIED** for runtime adjacency. Before a Route B artifact is used by Electron development startup, direct runtime commands, or reported as runtime-adjacency-safe, run the matching explicit-configuration checker command:

```bash
pnpm smoke:native-dev-runtime-adjacency:local -- --config Debug
pnpm smoke:native-dev-runtime-adjacency:local -- --config Release
pnpm smoke:native-dev-runtime-adjacency:local -- --config RelWithDebInfo
pnpm smoke:native-dev-runtime-adjacency:local -- --config MinSizeRel
```

Only the command matching the configuration actually built is required. Its real minimal-PATH execution PASS completes the Route B proof. **The no-argument form of the checker (below) does not substitute for this exact-configuration Route B proof** — it only exercises the same candidate-resolution order Electron's development spawn uses, and could silently accept a stale executable from a different configuration.

- [ ] The explicit `PATH` guidance below is still required for legacy, externally supplied, CMake-unmanaged, or otherwise unstaged binaries (for example a binary built without the app-local contract, or moved outside its build output directory). For those cases, confirm the relevant vcpkg OpenCV DLL directory is available on `PATH` before running native runtime commands. Placeholder examples: `<vcpkg-root>/installed/x64-windows/bin` for release builds or `<vcpkg-root>/installed/x64-windows/debug/bin` for debug builds. If this runtime DLL path is missing for such a binary, it can fail to start with `STATUS_DLL_NOT_FOUND` / `0xC0000135`.
- [ ] Do not commit local absolute vcpkg paths to docs, PR bodies, reports, logs, or source comments; use placeholders such as `<vcpkg-root>/installed/x64-windows/bin` instead.
- [ ] For Electron-candidate-order testing only (not a substitute for Route A or the Route B exact-`--config` proof above), the owner-local real-execution smoke can also be run with no arguments. It spawns the resolved `lvk-tracker-core.exe --print-runtime-capabilities` with a deliberately minimal Windows-only child `PATH` (no vcpkg/OpenCV directory) and requires real process success:

```bash
pnpm smoke:native-dev-runtime-adjacency:local
```

- [ ] OpenCV-disabled Windows builds and non-Windows builds (macOS/Linux) are unchanged by this contract: no cross-compiling rejection, no build-time gate, and no `--config` requirement apply to them. Packaged (Release manifest / `extraResources`) runtime staging is also unchanged; this contract governs only Windows OpenCV-enabled Native Core development builds.

- [ ] Confirm the OS grants camera permission to the terminal or Electron host process being tested.
- [ ] Run a finite local camera smoke only when a webcam is available. Use the helper script (which first checks `--print-runtime-capabilities` and skips honestly when OpenCV is unavailable):

```bash
node tools/check-native-opencv-camera-smoke.mjs
# or with an explicit binary path:
node tools/check-native-opencv-camera-smoke.mjs native/tracker-core/build/lvk-tracker-core
# or via the package script:
pnpm smoke:native-opencv-camera:local
```

Alternatively, run the raw smoke command directly:

```bash
./native/tracker-core/build/lvk-tracker-core --camera-source opencv --frames 3 --log-camera-status
```

- [ ] If validating browser preview with OpenCV-backed frames, run:

```bash
./native/tracker-core/build/lvk-tracker-core --camera-source opencv --camera-index 0 --continuous --realtime --log-pipeline-status --pipeline-status-interval 60 --log-camera-status --camera-status-interval 60 | node tools/motion-ws-bridge.mjs
```

- [ ] Open `http://localhost:5173/?source=native` while `pnpm dev:web` is running.
- [ ] Confirm MotionFrame output reaches the preview.
- [ ] Confirm raw image data remains inside Native Core memory and is not printed to stdout/stderr, written to disk, uploaded, or sent to external servers.

### Native runtime staging for packaged builds (local prep)

This stages the required Windows x64 **release** OpenCV runtime DLLs into the git-ignored `.lvk-native-runtime/bin/` directory so that Electron packaging (`extraResources`) and the later packaged runtime smoke PR have a verified set of DLLs to copy and check. It is local prep only and does not perform packaged runtime smoke.

The authoritative release manifest lives at `native/tracker-core/manifests/opencv-runtime-windows-x64-release.json` and lists the verified static transitive runtime DLL set for the current Windows x64 Release OpenCV-enabled Native Core build: the 4 direct OpenCV modules (`core`, `imgproc`, `videoio`, `objdetect`), 5 additional OpenCV transitive modules (`imgcodecs`, `dnn`, `calib3d`, `features2d`, `flann`), and 12 non-OpenCV vcpkg runtime DLLs (`z`, `jpeg62`, `libpng16`, `tiff`, `liblzma`, `libwebp`, `libwebpdecoder`, `libwebpdemux`, `libwebpmux`, `libsharpyuv`, `libprotobuf`, `abseil_dll`). Windows platform DLLs are not included. VC++ redistributable DLLs remain a separate packaging decision.

- [ ] Copy the manifest-listed release DLLs from the local vcpkg OpenCV bin into the staging directory. Use the `<vcpkg-root>` placeholder; do not commit a local absolute path.

```bash
pnpm copy:opencv-runtime-dlls:local -- \
  --manifest native/tracker-core/manifests/opencv-runtime-windows-x64-release.json \
  --source-dir <vcpkg-root>/installed/x64-windows/bin \
  --dest-dir .lvk-native-runtime/bin
```

- [ ] Verify the staged DLLs satisfy the manifest. This script already targets the manifest path and `--dest-dir .lvk-native-runtime/bin`:

```bash
pnpm prep:native-runtime:verify:local
```

- [ ] Confirm `.lvk-native-runtime/` is **not** committed (it is git-ignored). Do not commit actual DLLs, native binaries, build artifacts, or local absolute paths.
- [ ] The manifest now covers the full verified static transitive runtime DLL set from the 2026-06-27 dependency inspection report. Re-run packaged runtime smoke after staging to confirm the expanded manifest resolves the `STATUS_DLL_NOT_FOUND` failure recorded in [`docs/reports/packaged-native-runtime-smoke-2026-06-27.md`](./reports/packaged-native-runtime-smoke-2026-06-27.md). Clean-machine VC++ redistributable independence is not yet proven. Do not claim packaged runtime smoke or clean-machine independence until those are explicitly validated. See [`docs/ADR/legacy/WINDOWS_VC_REDIST_STRATEGY.md`](ADR/legacy/WINDOWS_VC_REDIST_STRATEGY.md) for the VC++ redistributable handling strategy and follow-up clean-machine validation checklist.

### 7. OBS Browser Source preview URL

This is a local/manual check because it requires OBS or equivalent Browser Source validation, including the OBS-profile-local avatar workspace setup approved by #610/#611. See [`docs/OBS_BROWSER_SOURCE_GUIDE.md`](./OBS_BROWSER_SOURCE_GUIDE.md) for the full setup procedure and troubleshooting reference this checklist follows.

- [ ] Record the exact environment and tested commit before starting (OS, OBS version, tested `git` SHA).
- [ ] Run `pnpm dev:web` and use `localhost` consistently for every URL below (not `127.0.0.1`).
- [ ] Confirm the final Browser Source URL used is exactly `http://localhost:5173/?mode=obs&source=native`.
- [ ] Before any OBS-profile-local avatar workspace exists, confirm the final route renders the built-in primitive avatar.
- [ ] Temporarily change that same Browser Source to `http://localhost:5173/?source=native`.
- [ ] Use OBS **Interact** on that source to select one compatible, non-sensitive local `.glb` and set clearly non-default scale, vertical offset, and yaw.
- [ ] Record all three numeric framing values and confirm both exact persistence messages appear:
      `Saved in browser-local storage` and `Framing saved · OBS may need a refresh or reopen to update.`
- [ ] Return the source to the final URL and confirm the restored GLB/framing render **without an initial refresh**.
- [ ] Record the restore result: GLB restored, framing restored, management controls absent, transparent background, full viewport.
- [ ] Check a Browser Source refresh (right-click → Refresh) separately and confirm the same output.
- [ ] Check a scene switch away and back separately and confirm the same output.
- [ ] Check a normal OBS restart separately, without opening Interact first, and confirm the same output.
- [ ] Treat source removal/recreation as a bounded diagnostic only: recreate using the exact final URL, then inspect the three numeric framing values through Standard Preview via Interact. Record whether they were retained or reset to defaults. If reset, recover only through the documented Standard Preview re-entry flow. Do not claim a root cause for any observed reset.
- [ ] Exercise **Clear local avatar** in Standard Preview and confirm the workspace becomes empty.
- [ ] Confirm the final `mode=obs` route falls back to the built-in primitive after Clear, remaining control-free, transparent, and full viewport.
- [ ] Do not record or publish raw/private evidence (GLB bytes, absolute paths, OBS profile contents, or screenshots of private local state).

### 8. Local-first privacy confirmation

- [ ] Confirm Web Preview dummy mode uses generated MotionFrame values only.
- [ ] Confirm native dummy mode emits MotionFrame JSON only.
- [ ] Confirm the MotionFrame bridge receives newline-delimited MotionFrame JSON on stdin and serves previews over localhost.
- [ ] Confirm OpenCV camera checks, when run, keep raw camera frames local to Native Core memory.
- [ ] Confirm no check requires telemetry, analytics, cloud upload, remote camera processing, or new external network behavior.

## Reporting template

Use this template when recording a verification pass:

```txt
Environment:
- Tested revision (git SHA or unknown):
- Build type and executable provenance:
- OS:
- Hardware (sanitized CPU/GPU/memory):
- Node/pnpm:
- Rust (for LVK Studio):
- CMake:
- OpenCV found by CMake: yes/no/not checked
- Webcam available: yes/no/not checked
- OS camera permission granted: yes/no/not checked
- Camera configuration (requested size/FPS, when exercised):
- OBS checked: yes/no/not checked
- OBS version and state (when exercised):
- Runtime duration:

Automated checks:
- pnpm install:
- pnpm format:check:
- pnpm build:
- pnpm typecheck:
- pnpm test:
- pnpm lint:
- cmake -S native/tracker-core -B native/tracker-core/build:
- cmake --build native/tracker-core/build:
- node tools/check-native-tracker-output.mjs native/tracker-core/build/lvk-tracker-core:
- pnpm test:motion-ws-bridge:

Local/manual checks:
- Web Preview dummy mode:
- Web Preview native mode:
- LVK Studio startup and defaults:
- LVK Studio simulation, navigation, and settings persistence:
- LVK Studio Native Core dummy session:
- LVK Studio camera session (face):
- LVK Studio camera session (face + upper body):
- LVK Studio Pose recovery (observed/not observed, missing evidence):
- LVK Studio terminal tracking failures:
- LVK Studio OBS output, ordinary browser:
- LVK Studio OBS output, actual OBS Browser Source:
- LVK Studio stop, restart, quit, and process cleanup:
- Electron desktop startup:
- Native dummy pipeline:
- OpenCV camera pipeline:
- MotionFrame bridge smoke path:
- OBS Browser Source preview URL:
- OBS-profile-local avatar setup (Interact, same Browser Source):
- Final route no-refresh restore:
- Refresh/reopen recovery path:
- Numeric framing checkpoint (source recreation):
- Clear + primitive fallback:
- Raw camera frames stayed local:
- Checks not run (list):
- Unverified conditions (list):

Notes / unresolved items:
-
```
