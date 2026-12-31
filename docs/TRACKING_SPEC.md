# Tracking Specification

This document describes native tracking output intent. The exact shared schema is defined in `docs/MOTION_PROTOCOL.md` and `packages/motion-protocol`.

---

## 1. Purpose

The tracking layer converts local webcam frames into normalized MotionFrame-compatible values.

The renderer should consume MotionFrame data and must not depend on tracking implementation details.

---

## 2. Pipeline

```txt
Camera Frame
  ↓
Frame Capture
  ↓
Preprocessing
  ↓
Face Detection / Landmark or Feature Extraction
  ↓
Head Pose Estimation
  ↓
Eye / Gaze / Mouth Value Estimation
  ↓
Normalization
  ↓
Smoothing
  ↓
MotionFrame Output
```

---

## 3. Output Categories

The tracker should produce values that can fill the current MotionFrame shape:

| Category       | Current MotionFrame field      |
| -------------- | ------------------------------ |
| schema version | `schemaVersion`                |
| timestamp      | `timestampMs`                  |
| source         | `source`                       |
| tracking state | `tracking.status`              |
| confidence     | `tracking.confidence`          |
| face position  | `face.position.x/y/z`          |
| head rotation  | `face.rotation.pitch/yaw/roll` |
| eye openness   | `eyes.leftOpen/rightOpen`      |
| gaze           | `eyes.gaze.x/y`                |
| mouth values   | `mouth.open/smile`             |

Do not use older field names such as `face.detected`, `head.yaw`, or `eyes.blink` unless the protocol is intentionally changed in the same PR.

---

## 4. Normalization

| Value type           | Expected range                                                   |
| -------------------- | ---------------------------------------------------------------- |
| confidence           | `0.0` to `1.0`                                                   |
| face position        | usually `-1.0` to `1.0`                                          |
| rotation-like values | renderer-defined normalized radians or stable small-angle values |
| eye openness         | `0.0` to `1.0`                                                   |
| gaze                 | usually `-1.0` to `1.0`                                          |
| mouth values         | `0.0` to `1.0`                                                   |

The producer should clamp values when practical. The renderer should still tolerate out-of-range values.

---

## 5. Tracking Status

Use `tracking.status`:

| Status        | Meaning                                            |
| ------------- | -------------------------------------------------- |
| `not_started` | tracking has not started                           |
| `tracking`    | face is currently tracked                          |
| `lost`        | tracking was active but the face is currently lost |

When tracking is lost:

- set `tracking.status` to `lost`
- lower `tracking.confidence`
- keep emitting safe MotionFrame-shaped data if possible
- let the renderer hold or smooth the last valid pose
- let Electron display tracker status

---

## 6. Smoothing

v0.1 may use simple exponential smoothing:

```txt
smoothed = previous * smoothing + current * (1 - smoothing)
```

Smoothing may be applied in the tracker, renderer, or both. Avoid hiding raw protocol issues behind excessive smoothing.

---

## 7. Calibration

Calibration is a future feature but should be considered in design.

Possible calibration targets:

- neutral head pose
- eye open baseline
- mouth closed baseline
- camera framing
- sensitivity values

Do not block early dummy preview or native skeleton work on calibration.

---

## 8. Internal Region Model (v0.16.0 E3, dormant)

Status: a pure, deterministic model qualified only by `lvk-region-model-smoke` and `tools/check-native-region-model.mjs`. It is not compiled into `lvk-tracker-core`, has no CLI, environment, Electron, persisted, or renderer setting, and nothing in it is serialized into MotionFrame. It is not multi-region tracking. Sources: `native/tracker-core/src/region_schedule_policy.h`, `region_observation.h`, `region_fusion.h`, `region_fusion.cpp`.

### 8.1 Schedule Policy

| Region    | Mode                                 | Expiry                       |
| --------- | ------------------------------------ | ---------------------------- |
| Face      | frame-driven, synchronous (OD-6)     | none; timing diagnostic only |
| UpperBody | grid-gated per captured frame (OD-7) | `E = 2P`, enforced           |

- UpperBody rate: nominal 5 Hz, valid range 1–10 Hz. Any other rate fails closed: no clamp, no default.
- `P = ceil(1e9 / rate)` ns. This is exact for 1, 2, 4, 5, 8, and 10 Hz; at 3, 6, 7, and 9 Hz P is rounded up by under 1 ns, so the grid never runs faster than nominal. `E = 2P` exactly. At 5 Hz, P = 200 ms and E = 400 ms.
- All times are caller-supplied Native Core steady-clock nanoseconds. The model never reads a clock.

### 8.2 Grid Gate

For each captured frame with read-completion time `t` and an explicit grid origin `t0`:

```txt
lane not Available  -> skippedLaneUnavailable
t < nextDue         -> skippedRate
otherwise           -> offer
                       missedTicks += floor((t - nextDue) / P)
                       nextDue = t0 + (floor((t - t0) / P) + 1) * P
```

- The gate makes at most one offer per grid interval and never catches up. Offers have no minimum spacing, so two offers on either side of a grid point can be less than P apart.
- Arithmetic is exact integer arithmetic over the full `int64` range. If the next grid point is not representable, the gate is exhausted and only rate-skips from then on.
- A lane-unavailable skip leaves `nextDue` unchanged. The first offer afterwards therefore counts the grid points that passed as `missedTicks` (the literal formula).

### 8.3 Axes and Usability

- **Detection** (of the last published record): `None` (no record), `Observed` (all five parts), `PartialObserved` (one to four parts), `NoDetection` (no values).
- **Freshness**, evaluated at each consumption from `captureReadDone`: `Fresh` (age ≤ P), `Retained` (P < age ≤ E), `Stale` (age > E). Two further values are never usable: `NoRecord`, and `InconsistentTime` (consumption earlier than the record's accepted publication time; see §8.4).
- **Availability**, from lane status: `Available` maps to Available; `NotStarted`, `Starting`, and `Recovering` map to Unavailable; `Failed` maps to Failed; `Stopping`, `Stopped`, `StopDeferred`, and `StopUnknown` map to Stopped.
- A part is usable only when all of these hold: the lane is Available, detection is `Observed` or `PartialObserved`, the part is present, freshness is `Fresh` or `Retained`, and the record's generation equals the lane generation.
- **Content invariants (Phase D):** the five parts are shoulderLine, leftUpperArm, leftForearm, rightUpperArm, and rightForearm.
  - V-DIR: every component is finite and in [−1, 1], and |norm − 1| ≤ 1e−3.
  - V-HEMI: shoulderLine.x > 0.
  - V-DEP: a forearm requires its same-side upper arm.

### 8.4 Single Record, Publication, and Consumption

Each lane owns one slot holding at most one record. `publish(observation, publicationNs)` applies these checks in order:

0. Invalid content, or `completed < captureReadDone`, or `publicationNs < completed`, is rejected with no counter and no mutation.
1. If the slot is closed (closed at Stopping), the result is `publishRejectedAfterStop`.
2. If the status is not `Available`, the observation is rejected with no counter.
3. If `publicationNs − captureReadDone > E`, the result is `expiredAtPublication`. Expiry is always judged at publication, never at completion.
4. If the generation differs from the lane generation, the result is `rejectedPreviousGeneration`. If the capture sequence is ≤ the last accepted one, the result is `rejectedDuplicateOrOlder`.
5. Otherwise the whole record is replaced (no part merge, no re-stamping), `publicationNs` is kept as the record's private accepted publication time, and `completed<Kind>` is incremented. The observation counts as `lateAccepted` if age > P, otherwise as `onTime`.

A rejected publication never changes the retained record, its accepted publication time, or the capture-sequence high-water mark.

Lane transitions:

- `NotStarted` → `Starting` → `Available`.
- `Available` → `Recovering` (#676, §18.8): the record is cleared and the lane generation advances. No terminal outcome latches, no counter changes, the slot stays open, and the capture-sequence high-water mark is kept. It is rejected when the generation counter is at its maximum. `Recovering` → `Starting` admits the next session.
- `Starting`, `Available`, or `Recovering` → `Failed`: the record is cleared, and the private terminal outcome (`OrdinaryFailure` or `ContainmentIntegrityFailure`) latches on the first writer and is never cleared.
- `Available`, `Failed`, or `Recovering` → `Stopping`: the record is cleared and the slot is closed.
- `Stopping` → `Stopped` on `ConfirmedRelease`, → `StopDeferred` on `DeferredRegistryTransfer`, and → `StopUnknown` on `Unknown` or any other value. `StopUnknown` never becomes `Stopped`.
- Every other request is either rejected or idempotent.

Consumption ordering: a retained record cannot be observed before it was published. If `consumedNs` is earlier than the accepted publication time, the result is `InconsistentTime` with no usable parts and no counter change. Because publication ≥ completion ≥ capture, this also covers consumption before completion or before capture. At or after publication, freshness is the age since the original `captureReadDone`, with the exact P and E boundaries above. Failure and stop clear the record together with its publication time.

Consumption never mutates the record. A stale consumption increments `expiredAtConsumption`.

### 8.5 Counters

There are 21 private diagnostic counters:

- **Scheduling:** `offered`, `skippedRate`, `skippedLaneUnavailable`, `skippedContention`, `missedTicks`, `superseded`.
- **Dispatch:** `unfinishedAtStop`, `expiredBeforeDispatch`, `dispatched`, `inferenceFailed` (reserved), `sessionFailed`.
- **Publication:** `completedObserved`, `completedPartial`, `completedNoDetection`, `onTime`, `lateAccepted`, `expiredAtPublication`, `publishRejectedAfterStop`, `rejectedPreviousGeneration`, `rejectedDuplicateOrOlder`.
- **Consumption:** `expiredAtConsumption`.

Every counter saturates at 999,999,999 (the #616 cap) and never wraps. The counters produce no MotionFrame fields and no logs, except that the bounded Pose report of the experimental route shows some of them in LVK Studio (#673, `POSE_RUNTIME_DIAGNOSTICS.md`).

Deadline-miss ratio:

- misses = `lateAccepted + expiredAtPublication`
- completions = `completedObserved + completedPartial + completedNoDetection + expiredAtPublication`

The ratio is undefined when completions = 0. Skipped, superseded, unfinished, expired-before-dispatch, rejected, and after-stop work are excluded.

### 8.6 Reconciliation Notes

- `expiredAtPublication` (Phase C-R2) replaces the earlier `expiredAfterCompletion`. It is one counter, never double-counted.
- On-time versus late is classified at the publication step, so `onTime + lateAccepted` equals the sum of the `completed*` counters. The equality holds before saturation: each counter saturates independently, so it is not guaranteed once any of them reaches the cap.
- Invalid content, inconsistent time ordering, and a non-Available status have result codes but no adopted counter.
- Closing a `NotStarted` or `Starting` lane has no adopted Stopping edge. E3 rejects it, and it remains an explicit E5 integration item.
- The grid origin is an explicit input that the integration unit chooses.
- Any generation mismatch, including a future generation, is counted as `rejectedPreviousGeneration`.
- `observationId` and the public `min(E, 400 ms)` bound belong to the MotionFrame mapping unit.
- Face independence is structural: no UpperBody API accepts Face input.

### 8.7 Qualification and Later Units

- `lvk-region-model-smoke` covers six groups: policy; scheduling, including T-F05-5; time arithmetic; axes, including the T-F06-1 event table and T-F06-2 to T-F06-5; adversarial sequences 1–18; and a 100,000-step bounded-retention run against an independent reference model.
- `node tools/check-native-region-model.mjs <smoke>` adds the dormancy checks.
- Out of scope for E3:
  - Threads, the mailbox, try-lock contention, the atomic terminal-outcome mirror, and real interleavings (E5).
  - The helper envelope and T-F06-6 (E4).
  - Any MotionFrame mapping (E7a).

---

## 9. Immutable Captured Frame (v0.16.0 E1)

Status: active for the frame-helper routes only (`synthetic-frame-helper`, `mediapipe-face-landmarker`). Default Face, noop/dummy, synthetic helper without frame transport, and OpenCV cascade routes keep the existing `NoopFramePreprocessor` path and their existing grayscale/BGRA handling. The route is resolved from the existing `--tracking-backend` value; there is no new option and no hidden fallback. Sources: `native/tracker-core/src/captured_frame.h`, `captured_frame.cpp`, `frame_preprocessor.h`, `frame_preprocessor.cpp`.

### 9.1 Representation

- `CapturedFrame` is a private, non-copyable, non-movable value shared read-only as `FrameRef = std::shared_ptr<const CapturedFrame>`.
- Metadata and pixels are `const` members fixed at construction. Pixels are tightly packed BGR24 (`width * height * 3` bytes, row stride `width * 3`), exclusively owned, and moved in without a second copy.
- The only accessor is `const std::uint8_t* pixels() const`. There is no writable accessor, `cv::Mat`, driver buffer, model or helper data, history, or pool.
- The only constructor is private and reachable only through `createCapturedFrame()`, which validates first and never retains caller storage.

### 9.2 Capture Identity and Clock

| Field               | Meaning                                                                                        |
| ------------------- | ---------------------------------------------------------------------------------------------- |
| `captureSeq`        | process-wide `uint64`, +1 per successful capture read, including reads whose image is rejected |
| `captureReadDoneNs` | signed 64-bit steady-clock ns taken immediately after a successful `nextFrame()` (E3 domain)   |
| `legacyTimestampMs` | the unchanged nominal camera timestamp used by Face tracking and MotionFrame v1                |

- `captureSeq` starts at 1, is owned by the capture loop's `CapturedFramePreparer`, is never derived from a helper `requestId` or session generation, and is never reset by #589 recovery.
- The sequence never wraps: the read after `UINT64_MAX` produces no frame (fail closed to Lost).
- `captureReadDoneNs` reuses the existing capture-completion time point. It is a read-completion time, not a sensor exposure time.
- Neither value is exposed in MotionFrame, stdout, diagnostics, or any public interface.

### 9.3 Single Normalization Boundary

The only production call of `normalizeBgr24Rows` is in `createCapturedFrame()`, reached only from `CapturedFramePreparer::prepare()`. `FrameHelperTrackingBackend` never normalizes and never reads a `cv::Mat`.

Before any narrowing, allocation, or pixel access, preparation requires:

- a non-empty, 2-D, `CV_8UC3` image with non-null data;
- positive metadata dimensions that equal the image rows and columns;
- the LVKF bounds (1–7680 by 1–4320);
- a source row stride of at least `width * 3` that fits `uint32`;
- an overflow-safe (`uint64`) payload size within the 32 MiB LVKF limit.

Any failure publishes no frame. The frame-helper backend then returns the existing safe Lost result for that call, dispatches no helper request, and never reuses an earlier frame.

Allocation failure keeps the existing limitation: as before E1, `std::bad_alloc` from the payload allocation is not caught and is not converted to Lost. E1 adds no exception handling.

### 9.4 Mat Release and Lifetime

For each frame-helper iteration, `main.cpp` performs these steps in order:

1. Read with `nextFrame()`.
2. Take the read-completion time.
3. `prepare()`: assign identity, validate, normalize, release `CameraFrame.image` (the only capture-owned alias), then publish the `FrameRef` in a metadata-only `PreprocessedFrame`. Its `image` and `cameraFrame.image` fields stay empty.
4. Run the synchronous `track()`.
5. Write output.

The `PreprocessedFrame` is local to the loop body, so its `FrameRef` is released before the next read.

On rejection the source is released too. Pacing and diagnostics use only the retained metadata.

The backend borrows a read-only `FramePixelView` for the single `trackWithFrame` exchange. It dispatches only when the frame's legacy timestamp and dimensions match the call's metadata, and it retains neither the view nor the `FrameRef`.

#589 recovery is still evaluated at `track()` entry before any prepared-frame access, so a missing frame never skips it. #587, #592, and #616 behavior is unchanged.

### 9.5 Qualification

- `lvk-captured-frame-smoke` (pure, OpenCV-free) covers:
  - compile-time immutability and non-copyability;
  - contiguous and strided normalization with padding exclusion;
  - source independence;
  - every rejection status, including the exact 32 MiB boundary, `uint32` stride narrowing, and sequence exhaustion;
  - a 2,000-iteration lifetime run.
- `lvk-captured-frame-opencv-smoke` drives the production preparer and frame-helper backend against `lvk-synthetic-helper` with synthetic in-memory `cv::Mat`s (no camera). It covers:
  - a counting `cv::MatAllocator` to prove source aliases are released at publication, including the ROI parent refcount;
  - 240 valid frames with and without interleaved rejected images, where valid-frame MotionFrames are byte-identical, so no request is dispatched for rejected images;
  - a bad-ack failure path;
  - #589 recovery on a missing-frame call, with `captureSeq` continuing across generations.
- `tools/check-native-frame-helper-backend-boundary.mjs` enforces:
  - the single production normalization call;
  - release-before-publication ordering;
  - read-only, non-retaining backend consumption;
  - recovery-before-exchange ordering.
- Proven E1 bound: at most one live `CapturedFrame`, at most one capture-owned source `Mat` allocation, no source alias at publication, and zero live frames after the run. Counters are test-only (`LVK_CAPTURED_FRAME_TEST_SEAM`), and there is no production telemetry.
- These counts cover normalized payload storage and the synthetic source `Mat` only. Camera-driver buffers, the encoded LVKF session packet, the existing Windows writer copy, and allocator overhead are separate and unmeasured. No process RSS bound is claimed.
- LVKF v1 (48-byte header, FNV-1a32 frameAck) and MotionFrame v1 output are unchanged. Byte-identity was qualified against the pre-E1 baseline with synthetic images only; this is not real-camera evidence.

### 9.6 Remaining for E5

E1 is synchronous and single-consumer. The following remain E5 ownership and concurrency qualification:

- the three-`CapturedFrame` multi-region bound;
- the Pose-pending and Pose-inflight portions of T-F05-3;
- cross-thread `FrameRef` hand-off, the mailbox, and worker lifetimes.

E1 does not activate multi-region tracking and makes no physical end-to-end latency claim.

## 10. Durable helper cleanup (v0.16.0 E2)

Each helper session has one private transport lane for its lifetime. All production sessions use the default `Face` lane. Only qualification fixtures select `UpperBody`. A durable registry entry owns one cleanup resource and records its lane, its kind (`Writer` or `ChildProcess`), and its session generation. The Face backend passes its existing generation to the initial session and to the #589 replacement. This diagnostic metadata is independent of the capture sequence and helper request ID. Generation 1 can still block a writer from generation 2 in the same lane.

Under the registry mutex, a Windows frame write first polls pending entries from its own lane. It can reserve that lane's writer slot when the lane has zero writer reservations, zero pending writers and zero pending children. Outstanding child-fallback reservations allow writes to proceed. Child launch reserves its own fallback without polling, even if that lane already has an unresolved writer. The generic registry imposes no cap on child reservations or pending children. POSIX retains its existing pipe write and reap paths.

One vector holds committed resources from both lanes. Before granting either kind of reservation, the registry checks that the vector can hold every committed entry and all outstanding reservations across both lanes, including the new reservation. A move-only token carries the lane, kind and generation. If reservation or preparation fails, the caller retains its resource and any acquired token rolls back. Commit consumes the token, moves the prepared owner into the pre-grown vector without allocation, and increments its lane's pending count. Worker startup follows that transfer. If startup fails, the registry still owns the entry.

The public pump, the short-lived worker's 25 ms polling loop, and the final teardown drain cover both lanes and kinds. A confirmed release removes one entry and decrements its matching count. A lane-scoped writer reserve never polls the other lane. Both share a mutex and vector capacity. The mutex provides no fairness guarantee or bound on lock wait time.

The registry smoke uses deterministic resources on both platforms to exercise rollback, mixed commit order, generation attribution, concurrent accounting and teardown. The transport smoke uses synthetic child sessions for cross-lane child cleanup on Windows and POSIX. On Windows it also exercises unresolved writer cancellation and the real same-lane writer admission path.

E5/E6 will qualify the coordinator's production topology (T-R2-02-3): at most one live child reservation per lane, two total, with at most two lifetime Face generations and one Pose generation. That topology permits at most three pending children, two reserved or pending writers, and five pending entries. E2 enforces the per-lane writer slot. The remaining limits depend on future session ownership by the coordinator.

## 11. Isolated Pose Landmarker helper (v0.16.0 E4a, dormant)

Status: a Python helper qualified only by direct tests. No Native Core route launches it. E4b adds the C++ `poseResult` parser and the Pose ready identity to Native Core. E4c adds the Pose route factory. It has no CLI, Electron, environment, or renderer surface, and no MediaPipe installation or model is needed to qualify it. Sources: `native/tracker-core/helpers/mediapipe_face_landmarker/pose_landmarker_helper_session.py`, `pose_landmarker_runtime.py`, `pose_landmarker_direction_mapping.py`, `pose_landmarker_result_json.py`.

### 11.1 Session

- Startup arguments are exactly `--model-asset-path <abs> --native-fnv-library-path <abs>`, as for Face.
- Both paths must have a local absolute form. `main()` and direct session entry both check this, before the native load, any import, or runtime initialization.
  - Windows accepts only drive-qualified paths (`C:\` or `C:/`). It rejects UNC, device (`\\?\`, `\\.\`), NT-object, root-relative, and drive-relative forms.
  - POSIX requires a single leading `/` and rejects a leading `//`.
  - The check is lexical only. It does not show that a mapped drive, symlink, reparse point, or mounted filesystem is physically local.
- The native `lvk-fnv1a32` library loads once, before NumPy and MediaPipe are imported and before READY. The same callable validates frame assembly and the RGB stage. There is no Python checksum fallback.
- The helper reuses `helper_frame_reader`, `helper_frame_rgb`, and `helper_native_fnv` unchanged. LVKF v1 and the control lines are unchanged.
- READY is `{"type":"ready","schemaVersion":1,"source":"mediapipe-pose-landmarker"}`. STOP and EOF produce the same lifecycle lines, in the same order, as Face. Every line is LF-terminated and flushed. `main()` disables newline translation, so Windows emits no CR.
- The runtime is one MediaPipe Tasks `PoseLandmarker` in IMAGE mode. It uses `num_poses=1` and `output_segmentation_masks=False`. Detection, presence, and tracking confidences are 0.5, and there is no result callback. Each validated request runs exactly one synchronous `detect()`.
- These failures end the session with one fixed stderr code: transport, checksum, inference (`detect()` raising or returning `None`), malformed runtime output, composition, and output. No later request is read. Unlike the Face helper, an inference failure is never reported as an empty observation.
- The session never retains parts, frames, or results between requests. Each frame input and its BGR24 payload are released before the next blocking read. This describes object lifetime only; no process memory or RSS bound is claimed. The reader and runtime are each closed at most once. Both closes are attempted even if one fails.

### 11.2 Camera Frame C conversion

Only `pose_landmarks` (normalized image coordinates) is read for every endpoint. `pose_world_landmarks` is never read, because current MediaPipe documentation gives no axis directions for world landmarks.

| Backend fact                                                                  | Source                                                                                                                                      |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| x and y are normalized by image width and height                              | MediaPipe Tasks `NormalizedLandmark` API reference (Web and Android); Pose Landmarker guide; legacy MediaPipe Pose docs (v0.8.11, v0.10.14) |
| Image origin is the top-left corner (+x right, +y down)                       | Installed `mediapipe` 0.10.35 `NormalizedRect` / `RectF` docstrings                                                                         |
| z is depth with its origin at the hip midpoint                                | Pose Landmarker guide; legacy MediaPipe Pose docs (v0.8.11, v0.10.14)                                                                       |
| Smaller z is closer to the camera; z magnitude is roughly the same scale as x | MediaPipe Tasks `NormalizedLandmark` API reference (Web and Android); legacy MediaPipe Pose docs (v0.8.11, v0.10.14)                        |
| Landmarks 11-16 are left/right shoulder, elbow, wrist                         | Installed `PoseLandmark` enum; Pose Landmarker guide                                                                                        |

The backend-isotropic point, in image widths, is `b = (x, y * H / W, z)`. The camera-frame point is `C = T_backend * b`, with `T_backend = diag(1, -1, -1)`: a rotation of 180 degrees about X, with no reflection. Native Core never mirrors frames. Tests derive backend input independently from the Phase D-R1 §5.6.4 fixtures, including both depth signs.

Assumptions, not verified with a real model:

- The depth sign and scale come from the generic Tasks `NormalizedLandmark` container reference, which is shared by several tasks. No Pose-specific or Python reference states them, so they are assumed to apply to the Python Pose Landmarker's `pose_landmarks`.
- `left_*` landmarks are the subject's anatomical left. If they were image-left, V-HEMI would omit every front-facing `shoulderLine` (Phase D-R1 X9).
- The z scale is approximate, so depth components are less reliable than x and y.

### 11.3 Producer thresholds (internal, not configurable)

| Constant                  | Value                    | Rationale                                                                                         |
| ------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------- |
| Endpoint visibility       | >= 0.5                   | Same as the Phase B predicate and MediaPipe's own drawing utilities                               |
| Endpoint presence         | >= 0.5                   | Same as above                                                                                     |
| Endpoint position         | x and y in [0, 1]        | Out-of-image landmarks are extrapolations (Phase B `OUT_OF_IMAGE`)                                |
| Minimum segment length    | > 0.02 image widths (3D) | Prevents near-degenerate normalization; far below plausible segment lengths at upper-body framing |
| `shoulderLine` hemisphere | omit when x < cos 80°    | Phase D §7.4 producer policy; the V-HEMI acceptance rule (x > 0) is unchanged                     |

These values were not tuned on camera input. They need owner review before activation.

### 11.4 Omission and failure

- **Omitted (an ordinary result):** no pose, which gives `noDetection`; an endpoint below a threshold or outside the image; a segment at or below the minimum length; a `shoulderLine` below the hemisphere policy; a forearm without its same-side upper arm (V-DEP). Missing parts are absent properties. Nothing is repaired, sign-flipped, or inherited.
- **Malformed runtime output (terminal):** a missing or non-list `pose_landmarks`; more than one pose; a pose without exactly 33 landmarks; segmentation masks present. Also any required landmark whose x, y, z, visibility, or presence is not a finite float, or whose visibility or presence is outside [0, 1].

### 11.5 Envelope

The envelope is Phase D-R1 §5.3, Option A. Directions use 6 fixed decimals and `diag.inferenceMs` uses 3, clamped to [0, 999999999.999]. The composer validates V-DIR, V-HEMI, V-DEP, and the outcome/part-count rule against both the input values and a strict re-parse of its own text. It returns a complete line or nothing. Emitted content is capped at 2047 bytes, and the 2048-byte parser cap is unchanged.

| Envelope                                                                       | Content bytes |
| ------------------------------------------------------------------------------ | ------------- |
| Largest composable line (i64 extremes, payload 33554432, widest five-part set) | 563           |
| PP3 parser-domain fixture (payload 2^63-1, which the composer refuses)         | 574           |
| Conservative arithmetic bound (not a valid envelope)                           | 585           |

### 11.6 Qualification and limits

- Fake-runtime unit and process tests: `test_pose_landmarker_result_json.py`, `test_pose_landmarker_direction_mapping.py`, `test_pose_landmarker_runtime.py`, `test_pose_landmarker_helper_session.py`.
- Native CI runs the session test with `--native-library`. That run sends the actual `lvk-fnv1a32` library through the real reader on a real pipe and through the RGB stage. Any skip fails the step.
- No real-model execution, physical accuracy, latency, memory bound, Native Core parsing (E4b), route factory (E4c), lane worker (E5), or activation is claimed. The helper is AL-0.

## 12. Private Pose envelope and session identity (v0.16.0 E4b, dormant)

Status: AL-0. Native Core can parse a `poseResult` line and run a Pose frame exchange, but no production route, CLI flag, Electron setting, or renderer path selects the Pose result kind. E4c adds the route factory. Sources: `native/tracker-core/src/helper_message.h/.cpp` (`parsePoseResultEnvelope`, `correlatePoseResult`) and `helper_process_session.h/.cpp` (`HelperResultKind`, `trackPoseWithFrame`).

### 12.1 Identity and result kind

- The supported ready identities are exactly `synthetic-helper`, `mediapipe-face-landmarker`, and `mediapipe-pose-landmarker` (exact, case-sensitive). The ready-line grammar is unchanged.
- `HelperResultKind` is closed: `FaceV1` (the default) or `Pose`. It is fixed in the session configuration for the session's lifetime and is never inferred from child output.
- `start()` validates the configuration before launch. `FaceV1` requires a non-Pose identity. `Pose` requires the Pose identity and frame transport. Any other selector value or combination fails with `MalformedMessage`, and no process is launched.
- A call for the wrong kind returns not-ok immediately. It sends no request, consumes no request id, and does not change state. This covers `track()` and `trackWithFrame()` on a Pose session, and `trackPoseWithFrame()` on a FaceV1 or non-frame session.

### 12.2 Parser (Phase D-R1 §5.3, Option A)

Rules are checked in this order. A rejection reports only the first failing rule as a fixed reason, and the reason never contains input text.

| Rule  | Requirement                                                                                                                                                                              |
| ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PV-1  | The line is at most 2048 bytes (`scanBoundedLine` counts a trailing CR before stripping it)                                                                                              |
| PV-2  | The existing strict grammar: objects, strings, and numbers only. No arrays, `null`, booleans, or `\u` escapes; duplicate keys rejected. Leading-zero integers are inherited, not changed |
| PV-3  | A top-level object with exactly the required keys `type`, `schemaVersion`, `requestId`, `frameTimestampMs`, `outcome`, `frameAck`, plus optional `parts` and `diag`                      |
| PV-4  | `type` is `poseResult`; `schemaVersion` is the integer 1                                                                                                                                 |
| PV-5  | `requestId` is an integer in [1, 2^63-1]                                                                                                                                                 |
| PV-6  | `frameTimestampMs` is a signed 64-bit integer                                                                                                                                            |
| PV-7  | `outcome` is `observed`, `partialObserved`, or `noDetection`                                                                                                                             |
| PV-8  | `noDetection` has no `parts`. Otherwise `parts` is an object of known part names: 5 for `observed`, 1-4 for `partialObserved`                                                            |
| PV-9  | Each part is an object with exactly `x`, `y`, `z`, all finite numbers, satisfying the E3 V-DIR predicate (`isValidUnitDirection`)                                                        |
| PV-10 | V-HEMI: `shoulderLine.x > 0` (strict, so -0.0 fails). V-DEP: a forearm requires its same-side upper arm                                                                                  |
| PV-11 | `frameAck` is an object with exactly `sequence`, `payloadBytes`, `checksum`: non-negative 64-bit integers, with `checksum` at most 2^32-1                                                |
| PV-12 | `diag`, if present, is an object whose only allowed key is `inferenceMs`, a finite number                                                                                                |

Values are never clamped, normalized, or repaired. The output is assigned only after every rule passes, and a rejection resets it to the default, so no partial or earlier value is observable. The parser reuses the E3 value types (`RegionDetection`, `UnitDirection3`, `UpperBodyPart`) but constructs no E3 observation.

### 12.3 Exchange and correlation

- The exchange is the Face frame exchange unchanged: the Ready to Running transition, the next request id, the control line, the LVKF v1 frame, and the bounded result wait.
- Before anything is sent, a session whose next request id would exceed 2^63-1 fails closed with `MalformedMessage`.
- `requestId` and `frameTimestampMs` must equal the outstanding request; otherwise the result is `MalformedMessage`. A structurally valid `frameAck` must then match the sent frame exactly (`sequence == requestId`, `payloadBytes`, `checksum`); otherwise the result is `FrameAckMismatch`. Every rejection is terminal.
- The #616 timing aggregates update only after a complete, correlated success. An absent `diag.inferenceMs` counts as 0, as for Face.
- `HelperPoseTrackOutcome.result` is complete only when `ok` is true; otherwise it is the default value. The Face `HelperTrackOutcome` contract and Face line classification are unchanged, so a `poseResult` line on a FaceV1 session is still `MalformedMessage`.

Result deadline (Face and Pose, #675). `resultTimeoutMs` bounds when the parent may start reading, not when the helper produced the result:

- A complete line already in the parent's buffer is accepted whenever it is scanned, even after the deadline. No pump starts at or after the deadline. Input that is still in the pipe then stays unread and unclassified, and the exchange ends as `ResultTimeout`.
- **Limitation.** A `ResultTimeout` after a parent stall does not show that the helper was late. The pipe carries no write time, so a parent that resumes after the deadline cannot tell a result written before it from one written after it. Reading once more would accept both. In the #616 timing, a large `overshootMs` shows such a stall, not that a result was ready.
- The outcome of a stall inside a pump depends on the platform. The POSIX pump waits in `poll()`, which reports readiness again on resume, so a result written during the stall is accepted, even one written after the deadline. The Windows pump looks before its idle wait and not after it, so the same result ends as `ResultTimeout`.

### 12.4 Qualification and limits

- `lvk-helper-pose-envelope-smoke` covers PP1-PP3 and PN0-PN19 (each with its exact first failing rule), PV boundary tables, line framing at 2047/2048/2049 bytes, and agreement with `isWellFormedUpperBodyContent`. It also checks a 45-line Face corpus pinned from the pre-E4b parser.
- `lvk-helper-pose-session-smoke` runs S01-S19 against a synthetic self-exec child, and S20 against the real E4a helper (fake NumPy/MediaPipe, real `lvk-fnv1a32`).
- S22 (#675) stalls the parent between two pumps across the result deadline, with the child's write ordered against it. A line buffered before the deadline is accepted. A line written before it, a line written after it, a partial line, and a malformed line all stay `ResultTimeout`. A stall inside a pump is not covered.
- Ten lines from the real E4a composer parse field-for-field against an independent C++ table, including the 563-byte composable maximum. The PP1, PP2, and 563-byte texts are byte-identical to the fixtures, and the composer refuses PP3.
- `tools/check-native-pose-envelope.mjs` runs all of the above in Linux and Windows Native CI, plus static checks that no production route references the Pose kind.
- Not claimed: real-model execution, the route factory (E4c), the lane worker (E5), the coordinator (E6), MotionFrame v2 serialization (E7), or activation.

## 13. Pose route factory (v0.16.0 E4c, dormant)

Status: AL-0. `createMediaPipePoseHelperRouteConfig()` in `native/tracker-core/src/mediapipe_helper_route_config.h/.cpp` builds the complete trusted session configuration for the E4a Pose helper. No production caller, CLI flag, Electron setting, or coordinator invokes it; only deterministic qualification does.

### 13.1 Configuration (Phase C R4)

- Input: the existing `MediaPipeHelperRouteConfigInput` (interpreter, helper script, model asset, and native FNV library paths). It is not a configurable factory: result kind, lane, identity, and policies are fixed.
- Output: `executablePath` is the interpreter. `ExactArguments` passes `-B <script> --model-asset-path <model> --native-fnv-library-path <library>` verbatim, with no shell and empty `extraArgs`. The ready identity is `mediapipe-pose-landmarker`, the result kind `Pose`, the cleanup lane `UpperBody`, and frame transport is on.
- R4 gives the Pose factory the two overrides the Face factory already selects, with the same constants: `readyTimeoutMs` 10000 (`kMediaPipeHelperRouteReadyTimeoutMs`) and `BoundedOpaqueDiscard` (the existing 64 KiB per-session cap). Exactly these two factories select them. The generic defaults (ready 2000 ms, `StrictPrefixedDiagnostics`), every other timeout, and the opaque stderr handling itself are unchanged.
- The factory launches nothing, creates no thread or frame, reads no model, loads no library, and makes no filesystem or network query.

### 13.2 Path rules

- All four paths: non-empty, at most 4096 bytes, and no byte 0x00-0x1F or 0x7F (the Face rules), plus the E4a-R1 lexical local-absolute form.
- Windows: an ASCII drive letter, `:`, then `\` or `/`. UNC, `\?\`, `\.\`, `\??\`, root-relative, and drive-relative forms are rejected.
- Linux: exactly one leading `/`. A leading `//` is rejected.
- The library path also keeps the stricter native-loader rule: on Windows `X:\` and backslash-only, and on both platforms the exact filename (`lvk-fnv1a32.dll` or `liblvk-fnv1a32.so`). Native Core derives it only through the unchanged `resolveMediaPipeHelperNativeFnvLibraryPath()`; no CLI or configuration surface can supply it. The factory validates the value but does not authenticate the adjacent binary.
- Deliberately stricter than E4a-R1: any control byte is rejected (E4a-R1 rejects only NUL, CR, and LF), and so is a path over 4096 bytes.
- Lexical only: no normalization, canonicalization, symbolic-link resolution, or existence check. It cannot show that a mapped drive, symbolic link, reparse point, or mounted filesystem is physically local; those stay inside the trusted owner and environment boundary.
- An unsupported platform always gets `std::nullopt`.
- The Face factory's path acceptance set is unchanged. It still accepts what `std::filesystem::is_absolute` accepts, including UNC paths on Windows and `//` on Linux.

### 13.3 Qualification and limits

- `lvk-mediapipe-helper-route-config-smoke` adds the configuration, per-path rejection tables, E4a-R1 agreement, Face field-for-field and generic-default locks, the Face/Pose path divergence, and acceptance of the resolved library path. Windows Native CI now runs it as well as Linux.
- `lvk-helper-pose-session-smoke` S21 runs the unmodified factory configuration against the synthetic self-exec child. READY after 2500 ms (between the 2000 ms generic and 10000 ms R4 budgets), preceded by unprefixed native-style stderr, is accepted. With exactly 65536 cumulative opaque bytes, exchanges succeed and STOP is clean, and a withheld result ends as `ResultTimeout`. With 65537 bytes the exchange fails closed with `MalformedMessage`. The sentinel inside those bytes never reaches any output.
- S20 takes its configuration, unmodified, from the factory and runs the real E4a helper (fake NumPy/MediaPipe, real `lvk-fnv1a32`). A derived run with the strict stderr policy keeps E4b's evidence that the helper itself writes only prefixed diagnostics.
- Static checks: `check-native-mediapipe-helper-route-config.mjs` requires each R4 override exactly once in each of the two factory bodies and nowhere else in the route source. `check-native-pose-envelope.mjs` allows the factory name only in its own sources and the two smokes, and rejects it, and the Pose ready identity, in Electron, Web Preview, and protocol sources.
- Not claimed: production activation, containment (E0), the lane worker (E5), coordination (E6), MotionFrame v2 output (E7), Pose recovery, or real-model execution.

## 14. POSIX pid-claim static lifetime (v0.16.0 E0a)

Status: AL-0. E0a fixes a pre-existing POSIX defect (Phase C R7, OD-16). It is independent of E0b–E0d, E5, and E6.

### 14.1 Defect

`PidCleanup` serializes pid claims, its claim-aware reap, and claim release on a process-wide mutex and set. Before E0a, both were function-local statics that were first constructed by `PidCleanup::prepareClaim()`. `platformLaunch()` obtains the registry singleton before that call, so the registry completed construction first. At normal exit the mutex and set could therefore be destroyed before the registry. The registry destructor's final drain (`PidCleanup::poll()` → `reapAndReleaseLocked()`) and the destruction of residual entries (`~PidCleanup()` → `releasePidOwnership()`) could then use the destroyed set.

### 14.2 Correction

- `native/tracker-core/src/helper_pid_claim_state.h` (private, POSIX-only) holds the single `PidClaimState`, one mutex and one set, behind the inline accessor `pid_claim_state::state()`. The session's `ownedPidMutex()` and `ownedPidSet()` resolve to it, so every claim operation uses the same objects.
- On POSIX, the `HelperProcessCleanupRegistry` constructor calls `state()` before it completes. This applies to every registry, not just one launch call site. The state therefore finishes construction first, and its destruction begins only after the registry's destruction has completed: worker join, final drain, and residual entries ([basic.start.term]/3).
- First-use initialization stays thread-safe under C++17. The state never calls into the registry, so there is no recursive initialization and no new lock-order edge (the registry mutex is still taken before the pid mutex). Nothing is leaked, no `atexit` handler is registered, and the constructor keeps its `noexcept` specification.
- Unchanged: pre-fork claim-node allocation, allocation-free activation and commit, atomic reap-and-erase, duplicate and reuse protection, EINTR and ECHILD handling, kill delivery, E2 lane accounting, worker behavior, the final non-blocking drain, residual destruction, and every timeout. Windows behavior and the Windows class layout are unchanged. The registry-only smoke still links without the session translation unit.

### 14.3 Qualification

- The transport smoke's exit cases (`<helper> --exit-case <name>`) each run in a fresh process and return normally from `main()`, with no drain, `_exit`, or `abort`. `check-native-pid-claim-lifetime.mjs` runs them under a watchdog, each in its own process group. Cases: registry first (A01), pid state first (A02), identity (A03), concurrent first access (A04), empty registry (A05), T-F01-4 (A06), mixed Face/UpperBody entries (A07), a final poll that releases the claim (A08), residual destruction (A09), and a live worker joined at exit (A10).
- A test-only lifetime witness, compiled into seam targets only, records construction of the pid state, construction completion and teardown steps of the registry, final-drain polls, residual destruction, registry destruction completion, and the start of pid-state destruction. Its storage is constant-initialized and trivially destructible. It reports fixed tokens and counts only.
- The Linux Native CI job `linux-pid-claim-lifetime` runs the cases uninstrumented and with ASan/UBSan (fail-fast, LeakSanitizer enabled), after sanitizer runtime controls. It then builds isolated copies of the committed tree with three mutations, which must be detected: no initialization (M01), distinct session claim state (M02), and initialization only after registry construction (M03).
- Not claimed: E0b–E0d, AG-CN01, G-L1, C-N04, AG-C, containment, termination of an unresolved child at parent exit, or any activation level above AL-0.

## 15. POSIX launch hardening and Linux child contract (v0.16.0 E0b)

Status: AL-0. E0b implements Phase C R5 (OD-13) and the bounded E0b part of R6 / C-R2 §5 (OD-11). No production route, CLI flag, environment variable, Electron setting, or public API selects containment, and `kMultiRegionQualifiedPlatforms` is neither introduced nor changed (it does not exist on the base). Platform qualification stays with E6-Q.

E0b-R2 adopted owner decisions: OD-E0b-R2-01 (the session retains sole ownership of a child whose launch-time transfer failed, conditional on completing the whole ownership lifecycle; §15.3), OD-E0b-R2-02 (an undelivered child notification stays `NoFailureReported`; §15.2), OD-E0b-R2-03 (native ELF only, on the containment-enabled path only; §15.2), and OD-E0b-R2-04 (explicit target-scoped immediate binding; §15.6). E0b-R2-C closeout: OD-E0b-R2-C-01 (bounded residual-risk acceptance for four invariant-breaking ownership outcomes; §15.3). E0b-R closeout: OD-E0b-R-01 (combined G-L1 evidence accepted for the reference libc, for the current E0b merge gate only; §15.6). The independent runtime qualification is recorded in §15.8.

### 15.1 Launch hardening (R5)

- Linux creates every session pipe (stdin, stdout, stderr, exec status, and the optional frame pipe) with `pipe2(O_CLOEXEC)`. A failure fails the launch before fork; there is no fallback. Other POSIX platforms keep the checked `pipe()` + `FD_CLOEXEC` path, which runs inside the launch critical section.
- Every session pipe end is moved to a descriptor ≥ 4 with `F_DUPFD_CLOEXEC` when it lands on 0–3. No `dup2` source can then be overwritten by an earlier `dup2`, and the exec-status write end can never be overwritten by stdio or frame setup, whatever descriptors were closed when the launch began. A failed relocation closes everything and fails before fork.
- `PosixLaunchPlan` holds the complete null-terminated argv (pointing into strings the parent keeps alive), every child descriptor, the containment flag, and the launching pid, all prepared before fork. The child runs only `runPosixLaunchChild(const PosixLaunchPlan&) noexcept`, between the `LVK-E0B-CHILD-PATH` markers: no allocation, container, logging, exception, or lock.
- One process-wide `std::mutex` (constant-initialized) is acquired before the first pipe is created and released after the parent has closed its child-side ends. The exec-status wait, READY, I/O, bounded child cleanup, and registry transfer all run after release. No registry or pid-claim lock is taken inside it, so it adds no lock-order edge. Windows has no launch mutex. No fairness, lock-freedom, or wall-clock bound is claimed.
- Accepted residual (R1 §5.3): a concurrent child may transiently hold another launch's close-on-exec parent-side descriptors between its own fork and exec.

### 15.2 Linux child contract (C-R2 §5.1–§5.4)

- `HelperSessionConfig::launchContainment` is a closed internal policy: `None` (default) or `LinuxParentDeathSignal` (E0c-W adds the Windows-only `WindowsJobObject`; §16). `start()` rejects an out-of-range value as `MalformedMessage` and an unavailable value (any non-Linux platform) as `LaunchFailure`, before any reservation, descriptor, or child. A containment request is never downgraded to an uncontained launch.
- With `LinuxParentDeathSignal`, the parent checks the executable before fork (E0b-R1 F03, F07). The kernel clears the parent-death signal when exec changes credentials, so only a file that runs with its own unchanged credentials is eligible:
  - `stat(path)` must name a regular file. The file is then opened once (`O_RDONLY | O_CLOEXEC | O_NONBLOCK | O_NOCTTY`, following symbolic links as `execv` does), and `fstat` must report the same regular file (device and inode) without `S_ISUID` or `S_ISGID`.
  - The first 64 bytes must be a complete native ELF executable header: `ELFCLASS64`, `ELFDATA2LSB`, `EV_CURRENT`, `ET_EXEC` or `ET_DYN`, and the build's `e_machine` (`EM_X86_64` or `EM_AARCH64`; any other build accepts no file). Scripts (`#!`), non-ELF files, foreign or truncated ELF files, directories, and missing paths are rejected. A Python helper stays supported in the usual form: the native interpreter is the executable and the script is an argument. A shell-script shim (pyenv, asdf, or a wrapper script) is rejected under containment.
  - `fgetxattr(fd, "security.capability")` is classified: a size ≥ 0 is Present (reject), `ENODATA` is Absent, `ENOTSUP` is Unsupported (the file system cannot hold the attribute), and every other result is an inspection error (reject). Only Absent and Unsupported are eligible.
  - Adopted as OD-E0b-R2-03. It applies only when containment is requested; the default `None` path keeps every executable form, including a Python interpreter with a script argument. No universal executable-identity claim is made.
  - A rejection is `LaunchFailure` before any fork. Accepted residuals (R2-R3): the path is resolved again by `execv`, so the file or a path component can change after the check (paths are local and owner-supplied); host `binfmt_misc` registrations that claim native ELF images, LSM exec transitions, and the ELF's `PT_INTERP` loader are outside the check.
- The child then runs, in order: a checked `prctl(PR_SET_PDEATHSIG, SIGKILL)`, a `getppid()` recheck against the launching pid, `dup2` of the stdio (and frame) descriptors, and `execv`. A failure at any step is reported as one `int` on the private exec-status pipe (E0b-R1 F02): at most 8 `write` calls, retrying `EINTR` and continuing after a short count; any other error stops. The child exits 127 when every byte was written and 126 otherwise.
- The parent classifies only what it reads. A complete value is `ChildReportedFailure` and a partial value is `Ambiguous`; both fail `start()` as `LaunchFailure`. EOF with zero bytes is `NoFailureReported`. That is not proof of exec, because an undelivered notification looks the same. Startup is proven only by the unchanged READY handshake. A child whose notification was lost exits before READY, which is the existing `ChildExit` (or the applicable READY failure). Bounded retry is not claimed to guarantee delivery. Adopted as OD-E0b-R2-02: no new handshake or diagnostic category, and a session never reports a successful start without the existing READY contract.
- `PR_SET_PDEATHSIG` is tied to the thread that forked. A helper launched from a worker thread receives `SIGKILL` when that thread exits. Registry ownership is unaffected: only the registry's reap confirms release.
- No Job Objects (E0c-W, §16), cgroups, supervisor, or E0d `ContainmentSetup`. Containment covers the direct helper only; a process-group observation is not universal descendant containment.

### 15.3 Launch-failure ownership (E0b-R1 F01, E0b-R2)

A failed `start()` keeps the public `LaunchFailure` (or `ChildExit`) result and now records the cleanup disposition that `resolveChildCleanup()` returns:

| Launch result                | When                                                                                                             | Disposition                |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------- | -------------------------- |
| `FailedBeforeChild`          | Before fork: policy, plan, pipes, relocation, pid-claim preparation, executable eligibility.                     | `NotApplicable`            |
| `FailedChildReleased`        | After fork: the bounded `failAfterChild` cleanup confirmed the reap.                                             | `ConfirmedRelease`         |
| `FailedOwnershipTransferred` | Not reaped, and `transferPidToRegistry` reported a committed claim.                                              | `DeferredRegistryTransfer` |
| `FailedOwnershipUnconfirmed` | Not reaped, and the transfer did not report a commit (or the pid was dropped as a duplicate of an active owner). | `Unknown`                  |

- A delivered kill, a transfer attempt, or a release of the launch mutex never yields `ConfirmedRelease` or `DeferredRegistryTransfer` on its own.
- When no claim was committed and the pid is still held (`NoPreparedNode`), the session keeps sole ownership of the child and its fallback reservation (OD-E0b-R2-01). The disposition is `Unknown` until a later resolution. No second owner is created.

E0b-R2 ownership states of a created child:

| State                                       | Session holds                                           | Registry holds                                                   | Disposition                                                  |
| ------------------------------------------- | ------------------------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------ |
| No child created                            | nothing                                                 | nothing                                                          | `NotApplicable`                                              |
| Conclusively released                       | nothing (the reap was confirmed)                        | nothing                                                          | `ConfirmedRelease`                                           |
| Transfer confirmed                          | nothing                                                 | the entry, its activated claim, and the consumed reservation     | `DeferredRegistryTransfer`                                   |
| Transfer unconfirmed, direct ownership gone | nothing                                                 | the committed entry, or the already active owner (duplicate pid) | `Unknown`                                                    |
| Direct ownership remains                    | the pid, `launched`, the fallback entry and reservation | nothing                                                          | `Unknown` until `stop()`, the emergency path, or destruction |

From "direct ownership remains", `stop()`, the emergency path, and the destructor run the existing bounded sequence: wait, force termination and reap, and otherwise a registry transfer. A confirmed reap gives `ConfirmedRelease` and a committed transfer gives `DeferredRegistryTransfer`. The real missing claim node is permanent: `activateClaim()` reports `NoPreparedNode` for this and every later transfer of the same child. The test seam `ClaimUnavailable` models only a temporary rejection with the prepared node intact. Production cannot produce that rejection, and it proves nothing about recoverability.

#### Accepted residual risk (OD-E0b-R2-C-01, adopted)

OD-E0b-R2-C-01 replaces the owner decision that was pending in E0b-R2.

**Decision.** The existing PID ownership architecture is retained (Alternative 1). The owner accepts the residual risk only when both of these hold:

1. The prepared claim-node invariant is violated after a successful preparation.
2. The existing bounded cleanup sequence does not conclusively terminate or reap the directly owned child.

Under that invariant-breaking condition, the session's cleanup and destruction may complete without establishing another durable owner of the child.

**Observed behavior (unchanged by the decision).** `stop()` and the emergency path report `Unknown`, release the fallback reservation, clear `launched`, and mark cleanup complete while the pid is still recorded. Neither the session nor the registry waits for that child again, and destruction drops the pid.

**Why no other owner exists.** In this case the existing design cannot keep both bounded destruction and durable ownership:

- The #592 contract runs `stop()` once, and later calls and destruction are inert.
- Every step is bounded and `noexcept`.
- No registry entry is committed without an activated claim (the E0a exact-once `waitpid` invariant).

**Alternatives not adopted.**

- Session-lifetime retention would change the #592 lifecycle contract and still leave a residual at destruction.
- A registry entry without a pid claim would change the E0a/E2 ownership invariant.
- Terminating the process as a fallback is not authorized.

The E0a, E2, and #592 semantics are unchanged.

The accepted outcomes are reproduced only with the `MissingClaimNode` test seam. Recorded by Native CI runs 47547460805 (`6508f46`) and 47547963518 (`b7d8bf5`), uninstrumented and with ASan/UBSan:

| Outcome                      | Condition                                                                 | Recorded consequence                                                                                                                                        |
| ---------------------------- | ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `r2-o03-terminate-failed`    | Missing claim node, and the bounded termination request in `stop()` fails | `Unknown`. Reservation released, cleanup complete, pid still recorded. The child was still running after a second resolution, and no durable owner remains. |
| `r2-o03-reap-timeout`        | Missing claim node; `SIGKILL` delivered, reap unconfirmed                 | `Unknown`. Reservation released, and the killed child stays unreaped. No durable owner remains.                                                             |
| `r2-o04-emergency-permanent` | Missing claim node, and the emergency path's termination fails            | `Unknown`. Reservation released, the child is still running, and no durable owner remains.                                                                  |
| `r2-o08-destructor`          | Missing claim node, and termination fails during destruction              | Reservation released, the child is still running after destruction, and no durable owner remains.                                                           |

In every run the test fixture itself killed and reaped the child within a bound (`fixture=fixture-reaped`).

These outcomes are **not**:

- fixed defects;
- recovered ownership;
- passed ownership-resolution requirements;
- a confirmed release or a confirmed transfer;
- evidence of general cleanup safety.

**Outside the acceptance.** Each of the following remains a defect:

- claim-node loss on a reachable production path;
- abandoning a child during an ordinary launch or shutdown failure;
- reporting an unconfirmed transfer as confirmed;
- duplicate pid ownership;
- a registry entry without a pid claim;
- weaker pre-fork preparation;
- unbounded cleanup;
- any general resource leak;
- removing or weakening a regression test;
- any other invariant violation.

**Ownership with its invariants intact.** When the invariants hold, allocation failures, termination failures, reap timeouts, and registry transfers stay within the existing contract. Evidence:

- R2-O01: confirmed release for both models.
- R2-O02: durable transfer.
- R2-O04: the emergency reap, and `stop()` throwing.
- R2-O06: the committed-but-unconfirmed and retained cases are told apart.
- R2-O07: accounting at each step.
- R2-O08: bounded destruction.
- MB20 and MB21 detect premature completion and an early reservation release.

**Reachability.** This is a source-grounded assessment, not a formal proof:

- The fallback entry is created and its node prepared strictly before fork. A failed preparation fails the launch before any child exists.
- The node is assigned only by `prepareClaim()` and the duplicate-claim recovery.
- The single production `activateClaim()` call is the registry transfer.
- Only the `MissingClaimNode` test seam replaces the entry.
- S20 anchors all four points.
- No production path that loses the prepared node before its use was found.

**Reassess the decision if any of these occur:**

- A reachable production path can lose or invalidate a prepared claim node.
- An ordinary launch or cleanup failure abandons ownership.
- A pid ownership duplication or reuse defect is found.
- E5/E6 integration introduces new ownership transitions.
- Runtime evidence contradicts the invariant assumptions.
- A future change modifies registry ownership or session destruction.

The intended follow-up is an evidence-driven reassessment during integrated lifecycle qualification and later stabilization. A speculative redesign is not intended.

Unchanged: the meaning of every disposition, `ChildReportedFailure`, `Ambiguous`, the `TerminateFailed` versus confirmed-kill distinction, every timeout, registry accounting, E0a lifetime semantics, the Windows launch path, Python inference, public protocols, Electron, and Web Preview.

### 15.5 Qualification

- `lvk-helper-posix-launch-smoke <helper> --case <name>` (seams compiled into this target only) runs one case per process under the watchdog of `tools/check-native-posix-launch.mjs`. Cases: `plan` (T-F03-3, A01), `concurrent-fd-inheritance` (T-F03-1: 200 barrier iterations, A02, A10), `concurrent-exit-isolation` (T-F03-2, F04), `allocator-contention` (T-F03-3 stress, 1000 launches, probabilistic), `concurrent-failure-isolation` (T-F03-5, A09, A13), `launch-serialization` (A07, A08), `descriptor-failure` (A03), `low-descriptors` (A03–A05), `termination-outcomes` (T-R2-03-7), `launch-disposition` (F01: before fork, post-fork release, confirmed and unconfirmed transfer, retained child with the intact-node model, repeated resolution, destruction after a failed start), `ownership-resolution` (E0b-R2 R2-O01–O08 with a live blocking helper and both the missing-node and intact-node models: confirmed release, later durable transfer, repeated rejection, the emergency path, repeated resolution, committed-unconfirmed versus retained, reservation, claim, and lane accounting at each step, and destruction, with `unresolved` lines for the four accepted residual outcomes of §15.3), `deadline-boundary` (E0b-R2; every platform), `notification-delivery` (F02: complete, interrupted, short-then-complete, short-then-failure, permanent failure, interruption bound exhausted), `containment-setup-failure` (T-R2-03-1, A12), `containment-parent-mismatch` (T-R2-03-2, A12), `containment-thread-lifetime` (T-R2-03-3), `containment-credentials` (T-R2-03-4, F03, F07), `containment-parent-exit` (T-R2-03-5, F05), and `containment-policy` (A11, A16; also on Windows).
- The synthetic helper gains three test-only session modes: `--session-expect-open-fds N` (POSIX; reports the count of open descriptors ≥ 3 on one `[helper] ` line and exits before ready on a mismatch), `--session-native-block` (after ready it ignores stop and stdin EOF, bounded to 20 s), and `--session-kill-on-request` (terminates itself with `SIGKILL` on the first request; `TerminateProcess` on Windows).
- Structural checks S01–S20 cover atomic close-on-exec creation, relocation, the child-path signature and call allow-list (A06), the child order, the critical-section scope, the single mutex, the pre-fork plan, executable eligibility (S09), the closed policy, dormancy (A17), helper sources (T-R2-03-6), E0a anchors (A14), the runtime-smoke exclusion (T-F03-6), termination semantics, timeouts, the launch-failure disposition (S17), the checked child notification (S18), the immediate-binding scope (S19), and the claim-node invariant (S20). `--tracker` adds the T-F03-6 CLI run against every helper-session backend.
- T-F03-2 observes EOF directly (F04). In 20 exit-on-request and 20 kill-on-request iterations of an `UpperBody`-lane helper beside a healthy Face lane, each iteration must show the request written, a zero-byte stdout EOF (not a read error) on the result read path, and `ChildExit` within the 2000 ms result timeout. A negative control keeps a duplicate of the child's stdout writer open, and the same assertion must reject it.
- T-R2-03-5 uses one absolute 2000 ms deadline (F05). E0b-R2:
  - One monotonic time point is taken immediately before the `SIGKILL` request to the intermediate parent, and the deadline is that point plus 2000 ms.
  - The time points at which the parent's and the helper's reaps were observed are each compared with it (`completedByDeadline`: at or before). Whole milliseconds are only reported.
  - The parent's termination by `SIGKILL`, and the helper's termination by `SIGKILL` and its reap, must all meet it. A control that starts observing 2300 ms late must fail the same decision.
  - `deadline-boundary` applies the same function to synthetic time points, with no scheduling dependence: 1 ns before and exactly at the deadline are accepted, and 1 ns, 1 µs, and 999 µs after are rejected. A truncated millisecond comparison would accept those later points (MB19). A missing observation never meets the deadline.
  - An intermediate parent that was not observed terminating is killed and reaped with a bounded `WNOHANG` poll (5 s), never a blocking wait.
  - The uncontained control must find the helper still alive at the deadline (`waitpid` `WNOHANG` and `kill(pid, 0)`, observation errors reported separately). This is a fixture qualification on the CI runner, not an operating-system termination bound.
- Comparison (F08): `--compare-baseline <baseline-tracker> <baseline-helper> <candidate-tracker> <candidate-helper>` runs six Face (MotionFrame v1) and helper-failure cases for baseline+baseline (the reference), candidate+candidate, and both cross combinations. Termination (exit status or signal) is compared exactly. Stdout (public MotionFrame) and stderr (private diagnostics) are compared as the original bytes; `raw-equal` means byte equality only. The single approved normalization is the integer value of `timestampMs` in a stdout line that starts `{"schemaVersion":1,`, reported as `equal-after-normalization(timestampMs)`; stderr is never normalized. Each helper is staged in turn at one private path, so argv bytes match without substitution. `--compare-self-test` (12 fixtures, including CRLF, a trailing empty line, field order, numbers other than `timestampMs`, and exit and signal differences) and `--g-l1-self-test` (10 fixtures) check the checker itself.
- The Linux Native CI job `linux-posix-launch` records the G-L1 platform evidence and the caller binding (§15.6), runs every case uninstrumented and with ASan/UBSan, runs the comparison against baseline `8f5d10e`, and runs mutations MB01–MB22 on isolated copies of the committed tree with controls before and after. E0b-R2 adds:
  - MB19, deadline truncation.
  - MB20, premature ownership completion after a failed transfer.
  - MB21, release of the reservation that retained ownership needs.
  - MB22, lazy binding (structural S19, plus an isolated ELF build whose link command must lack the option).

  Reporting categories:
  - PASS: `OK` and `cases-passed`.
  - FAIL: exit 1 with the reason.
  - ACCEPTED RESIDUAL RISK: `ACCEPTED-RESIDUAL-RISK` and `cases-with-accepted-residual`. Such a case is never counted as passed, and the run never ends `OK`.
  - ENVIRONMENT-BLOCKED: `environment-blocked`, never a pass.
  - NOT RUN: `cases-skipped`, for cases limited to another platform.

  The residual outcomes are matched against OD-E0b-R2-C-01 (`--accepted-residual OD-E0b-R2-C-01`): exactly the four ids of `ownership-resolution`, each with every recorded observation (`reason`, `disposition`, reservation, child state, `durable-owner=none`, `fixture=fixture-reaped`).
  - An unexpected, missing, duplicate, or differently observed outcome fails the run.
  - A run without the flag fails on any such outcome.
  - Ordinary failures (exit, signal, assertion, sanitizer, survivor, watchdog) stay blocking.
  - `--accepted-residual-self-test` checks the matcher and the case gate.

  The E0b-R2 runs before the decision (47547460805 and 47547963518) used the count-only `--declared-unresolved 4` and ended `NOT-QUALIFIED`. That record stands as evidence of the reproduced condition and is not relabeled.

  Each mutation names its category and intended assertion. It counts as detected only when that assertion fails with no signal and no sanitizer report. A watchdog expiry, an unrelated assertion, a missing binary, a build failure, or an environment block is never a detection. An environment-blocked case is never a pass.

- T-F03-4 belongs to E0c-W (§16.4) and is not part of E0b.

### 15.6 Gate G-L1 evidence (T-R2-03-8)

Recorded by Native CI `linux-posix-launch` (run 47519432054, commit `bf6bbda`; the caller binding and the libc build identity by run 47539484574, commit `5c25fdc`, with the same loaded libc sha256). The gate applies to this exact libc build only (identified by its sha256 and build ID, not its version string). Any other distribution, libc version, build variant, or architecture needs its own record (E6-Q).

| Item                         | Value                                                                                                                                                                                                                                                                                    |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Distribution / arch / kernel | Ubuntu 26.04.1 LTS (resolute), x86_64, 7.0.0-1020-azure (GitHub-hosted `ubuntu-latest`)                                                                                                                                                                                                  |
| Compiler / build tool        | g++ (Ubuntu 15.2.0-16ubuntu1) 15.2.0; CMake 4.5.1                                                                                                                                                                                                                                        |
| libc                         | glibc 2.43, package `libc6` 2.43-2ubuntu2.7 amd64 (source package `glibc`), installed from archive file `libc6_2.43-2ubuntu2.7_amd64v3.deb` (the x86-64-v3 build variant); GNU build ID `86304dcc94791043688c314c38955023b3ccc64a`                                                       |
| Loaded libc                  | `/usr/lib/x86_64-linux-gnu/libc.so.6`, sha256 `883d187bcffe07c648cc89570f75fc7fccbedb56bc2b960b070271ae7b191126`                                                                                                                                                                         |
| Build / link                 | `CMAKE_BUILD_TYPE` empty, no extra compile or link flags; `c++ -DLVK_HELPER_LIFECYCLE_TEST_SEAM=1 -Wall -Wextra -Wpedantic` (no `-std` flag: GCC 15 defaults to gnu++17, satisfying `cxx_std_17`); PIE, dynamically linked (`libstdc++.so.6`, `libm.so.6`, `libgcc_s.so.1`, `libc.so.6`) |

- Definition: glibc 2.43 has no `prctl.c` or `prctl.S` on the x86_64 sysdeps path (the only ones are `sysdeps/unix/sysv/linux/or1k/prctl.c` and `sysdeps/unix/sysv/linux/x86_64/x32/prctl.S`, neither applicable). `prctl` is generated from `sysdeps/unix/sysv/linux/syscalls.list:50` (`prctl EXTRA prctl i:iiiii __prctl prctl __prctl_time64`) through `sysdeps/unix/syscall-template.S` (`T_PSEUDO` … `ret` … `T_PSEUDO_END`). Errors are handled by the x86_64 `SYSCALL_SET_ERRNO` (`sysdeps/unix/sysv/linux/x86_64/sysdep.h:142-145`: `movq SYSCALL_ERROR_ERRNO@GOTTPOFF(%rip), %rcx; neg %eax; movl %eax, %fs:(%rcx)`).
- Source identity: `glibc_2.43.orig.tar.xz` sha256 `d9c86c6b5dbddb43a3e08270c5844fc5177d19442cf5b8df4be7c07cd5fa3831`; `syscalls.list` `03f686b820b2bff6b4e19ca0463267148ab2e49386ea58abca6dc7fcd0725660`; `syscall-template.S` `93d2c8438888861ecbf31a8038fc6ef475f91ceec505ec038a15702d15f9e85c`; x86_64 `sysdep.h` `aaef8552a67a3ddec15707ec70cb74197c6b25bb34f319756b74e9a090d64d79`. No Ubuntu patch touches the prctl definition.
- Disassembly of the loaded `prctl@@GLIBC_2.2.5` (0x13fc20, 40 bytes, 12 instructions): `endbr64`; `mov %rcx,%r10`; `mov $0x9d,%eax` (`SYS_prctl` 157); `syscall`; `cmp $-4095,%rax`; `jae`; `ret`; then the error path `mov <errno TLS offset>(%rip),%rcx`; `neg %eax`; `mov %eax,%fs:(%rcx)`; `or $-1,%rax`; `ret`.
- Findings: no allocation, no lock or atomic instruction, no call or indirect jump, and exactly one system call. The only state written is the calling thread's TLS `errno`, and only on failure. No process-wide shared state is read or written.
- The `errno` check is positive (E0b-R1 F06): the definition must contain exactly one `%fs` access, a `mov %eax,%fs:(%reg)` preceded by `neg %eax` and a RIP-relative load of the TLS offset into the same register. The earlier check accepted the absence of any store. The self-test fixtures cover a missing store, a missing offset load, a missing `neg`, an extra `%fs` read, an added call, a `lock` prefix, a second `syscall`, an indirect jump, and empty input.
- Caller binding (F06): `--g-l1-caller` checks the production `lvk-tracker-core` (no test seam) and the instrumented smoke. The four child functions must exist, call only each other and the allow-listed PLT symbols (`prctl`, `getppid`, `dup2`, `fcntl`, `execv`, `write`, `_exit`, `__errno_location`, `__stack_chk_fail`, and `poll` in the seam build only), and make no indirect call. `prctl@plt` must be called exactly once. Every called symbol must have a GOT relocation, `prctl` versioned `GLIBC_2.2.5`, and the `prctl` PLT stub must jump through that slot. The dynamic section must request immediate binding (`BIND_NOW` or `FLAGS_1 NOW`) with a `GNU_RELRO` segment. An `LD_DEBUG=bindings` run that exits before any launch must show every called symbol bound at startup to the loaded libc. With immediate binding, the forked child never enters the dynamic linker's lazy resolver. The loader environment (`LD_PRELOAD`, `LD_AUDIT`, `LD_BIND_NOW`, `LD_BIND_NOT`, `LD_LIBRARY_PATH`, `/etc/ld.so.preload`), the libc build ID, the ISA level selected by the loader, and the libc6 archive record are logged. The ASan/UBSan build is recorded as report-only: its instrumentation is not a qualified child path.
- Caller binding record (run 47539484574). Both `lvk-tracker-core` and the instrumented smoke have `FLAGS BIND_NOW`, `FLAGS_1 NOW PIE`, `GNU_RELRO`, and interpreter `/lib64/ld-linux-x86-64.so.2`. The child functions call `prctl` once, plus `getppid`, `dup2`, `fcntl`, `execv`, `write`, `_exit`, and `__errno_location` (and `poll` in the instrumented build only). Every call goes through a `R_X86_64_JUMP_SLOT` versioned `GLIBC_2.2.5`, and every symbol was bound at startup to the loaded libc. The `prctl` stub uses its own slot. There are no indirect calls. The loader environment was clean (no preload, audit, or binding overrides; no `/etc/ld.so.preload`). In that R1 record, immediate binding came from the toolchain default: the project set no link flag, and `CMAKE_EXE_LINKER_FLAGS` was empty. The ASan/UBSan smoke (`-O1`) inlines the child path and calls sanitizer runtime functions in it (including `__asan_stack_malloc_0`); it is recorded, not qualified.
- Explicit immediate binding (E0b-R2, OD-E0b-R2-04):
  - Scope. `target_link_options(<target> PRIVATE "LINKER:-z,now")` applies on Linux only, to each executable that compiles `helper_process_session.cpp` and so contains the forked child's startup path: `lvk-tracker-core`, `lvk-helper-frame-transport-smoke`, `lvk-helper-posix-launch-smoke`, `lvk-mediapipe-helper-frame-bridge-smoke`, `lvk-tracking-backend-terminal-failure-smoke`, `lvk-tracking-backend-result-timeout-recovery-smoke` (OpenCV only), `lvk-captured-frame-opencv-smoke` (OpenCV only), and `lvk-helper-pose-session-smoke`. Each is guarded by `if(TARGET)`, so a target that is not configured is skipped.
  - Unchanged. No global linker flag, no other target, no Windows or macOS change, and no dependency.
  - Rationale. The child must never enter the lazy resolver, and that should not depend on a toolchain default.
  - Checks. S19 requires the list to equal the set of child-path executables and forbids global link flags. `--immediate-binding <build>` checks the actual link command (`CMakeFiles/<target>.dir/link.txt`, Unix Makefiles), the ELF dynamic flags, `GNU_RELRO`, and every GOT section inside `GNU_RELRO`, and reports the jump-slot relocation count. It also requires that no other target's link command carries the option.
  - Limits. The option alone does not establish G-L1. The startup binding to the identified libc is still `--g-l1-caller`. The sanitizer build stays report-only.
  - Record (Native CI run 47547460805, commit `6508f46`; same loaded libc sha256 and build ID as above):
    - `native` full build: 6 child-path targets configured, all 6 linked with `-Wl,-z,now`, and all 6 ELF files with `BIND_NOW`, `FLAGS_1 NOW`, and `GNU_RELRO` covering the only GOT section (`.got`). None of the 13 other targets carries the option.
    - OpenCV build: 8 configured and linked with the option; the 3 that were built pass the ELF checks.
    - `linux-posix-launch`: `lvk-tracker-core` (86 jump-slot relocations) and the smoke (96) pass. The caller binding (production and instrumented) is OK.
    - MB22 negative control: the isolated copy's link command carried `-Wl,-z,lazy`, and both ELF files lost `BIND_NOW` and `FLAGS_1 NOW` and gained a `.got.plt` outside `GNU_RELRO`. An explicit link option overrides the toolchain default, so immediate binding now rests on the project's explicit option.
- Owner decision OD-E0b-R-01 (adopted, E0b-R closeout):
  - The owner accepts combined G-L1 evidence for the exact reference libc above (Ubuntu 26.04.1, GCC 15.2, glibc `2.43-2ubuntu2.7`, x86-64-v3 variant, sha256 `883d187b…191126`, build ID `86304dcc…b3ccc64a`). It replaces an additional independent runtime execution against that libc, for the current E0b merge gate only.
  - The combined evidence consists of five parts:
    1. GitHub-hosted Linux CI qualification of the reference libc: source, disassembly, explicit immediate binding, and actual caller binding. Candidate `a2c2241`, Native CI run 47550823759, observed the exact libc identity, the G-L1 source and disassembly checks, the production and uninstrumented test-seam caller binding, and explicit immediate binding all OK.
    2. Independent verification that the reference libc binary and its distribution source are identical, retrieved through signed archive metadata.
    3. Independent reproduction of the static G-L1 checker result for the reference libc (the unmodified checker exited 0).
    4. Independent caller-binding qualification in a separate Cloud Linux environment.
    5. Independent execution of the remaining Linux runtime requirements (§15.8).
  - The reference libc was not loaded or executed in the independent environment. Independent end-to-end runtime qualification of the reference libc was not performed.
  - The decision does not establish G-L1 for glibc 2.39 or for any other unqualified libc. It does not establish general POSIX async-signal-safety, and it does not authorize production containment. AL-0 remains mandatory.
- Independent environment, G-L1 NOT ESTABLISHED (E0b-R):
  - Environment: Ubuntu 24.04.5 LTS, x86_64, kernel `6.18.44-fc-v1252`, GCC 13.3.0, GNU ld 2.42, CMake 3.28.3, Node.js v22.23.5, glibc `2.39-0ubuntu8.12` (build ID `8cebda42d140fc2b09639f8b13a5d5f2e617ef09`).
  - Its loaded `prctl` is a different wrapper from the reference syscall-template implementation, and it includes a stack-protector failure call path.
  - The unmodified `--g-l1` exited 1, with `no-call` and `errno-single-tls-store-present` both FAILED. This is recorded as G-L1 NOT ESTABLISHED, not as a pass.
  - The failure alone does not show that the wrapper is unsafe. Equally, passing caller binding and runtime smoke tests does not qualify it.
  - No production defect was established.
- Not claimed: async-signal-safety of `prctl` in general (POSIX does not list it), or any property of another libc build. `tools/check-native-posix-launch.mjs --g-l1` re-derives the definition in sysdeps search order and re-checks the disassembly on every CI run.

### 15.7 Limits

- A real `security.capability` fixture needs privilege. Unprivileged `setxattr` failing with `EPERM` is reported as `environment-blocked` (`insufficient-permission`), and `ENOTSUP` as `fs-unsupported`. Any other error fails the case, and a blocked fixture is never a pass.
  - On GitHub-hosted CI the case stays ENVIRONMENT-BLOCKED (`EPERM`). That record is not relabeled.
  - The E0b-R requirement for real-attribute rejection is closed as PASS by the independent Cloud execution (§15.8).
- The real classifier is exercised with injected inspection results (a size, `EIO`, `EACCES`, `ENODATA`, `ENOTSUP`). Set-user-ID, set-group-ID, script, non-ELF, foreign ELF, truncated ELF, symbolic link, directory, and missing-path fixtures are real. A set-user-ID or set-group-ID fixture that cannot be created fails the case.
- Accepted residual risk (OD-E0b-R2-C-01, §15.3): four ownership outcomes occur under a broken claim-node invariant combined with a failed bounded termination or reap. They remain reproduced, visible, and not passed. Reassess the decision on any trigger listed in §15.3.
- T-F03-2 and T-R2-03-3 use an `UpperBody`-lane synthetic helper as the Pose stand-in. T-R2-03-5 uses a Face-lane helper launched by a separate intermediate process; the lane does not affect parent-death delivery. Integration with the E5 lane worker and the E6 coordinator is deferred to those units.
- The allocator-contention stress (1000 launches, zero `Ambiguous`) is probabilistic evidence, not proof. Removing the launch mutex (MB05) is detected by the critical-section counters; with atomic `O_CLOEXEC` no inheritance difference was observed in 200 iterations.
- Containment covers the direct helper only. Descendants, third-party native libraries (R2-R4), an `execv` of a file changed after the eligibility check (R2-R3), `binfmt_misc` registrations that claim native ELF, and LSM exec transitions are accepted residuals.
- Linux evidence comes from two sources: GitHub-hosted CI, and the independent E0b-R Cloud execution (§15.8). No local Linux runtime was used. The only G-L1 records are the reference libc under OD-E0b-R-01 and glibc 2.39, which is NOT ESTABLISHED (§15.6).
- Platform qualification is deferred to E6-Q. The owner's sequence is:
  1. Establish the necessary safety invariants.
  2. Complete the component implementation.
  3. Integrate the complete system.
  4. Reassess the guarantee boundaries against actual integrated behavior.
  5. Complete the applicable platform qualification before production activation and stable release.
- Before the production containment path is enabled, E6-Q requires:
  - identification of the actual supported libc and platform;
  - matching libc source and binary evidence;
  - actual caller-binding qualification;
  - integrated lifecycle and ownership evidence;
  - resolution of any newly identified production defects.
- No distribution or platform support commitment is made here. This deferral does not apply to known ordinary-path safety defects.

### 15.8 Independent runtime qualification (E0b-R)

The results below were reported by the independent E0b-R Cloud Linux session (environment in §15.6) for candidate `a2c2241`. They are not GitHub-hosted CI records, and the implementing session did not execute them. Candidate source integrity was reported unchanged.

- Structure and build:
  - S01–S20: 20/20.
  - Self-tests: G-L1 10/10, compatibility 12/12, immediate binding 13/13, accepted residual 21/21.
  - The uninstrumented build passed, with the production test seams absent.
  - Explicit immediate binding and the relevant ELF protections: PASS.
- Runtime:
  - Concurrent launch 400/400.
  - Direct stdout EOF 40/40.
  - Concurrent failure isolation 80/80.
  - Allocator contention: 1000 launches, 0 `Ambiguous`.
  - Deadline boundary: 6 cases correct.
  - Containment parent exit: within the 2000 ms deadline. The retained-writer and delayed-observation negative controls were detected.
  - CLI exclusion: 3/3.
  - No owned fixture process or directory remained.
- Sanitizers:
  - The ASan and UBSan positive controls were detected.
  - The uninstrumented and ASan/UBSan suites each gave 18 cases passed, 1 accepted-residual case, and 0 environment-blocked, with 0 sanitizer reports.
  - The four accepted outcomes of OD-E0b-R2-C-01 (`r2-o03-terminate-failed`, `r2-o03-reap-timeout`, `r2-o04-emergency-permanent`, `r2-o08-destructor`) matched their ids and observations exactly. They remain ACCEPTED RESIDUAL RISK, never PASS. The decision and its reassessment triggers are unchanged.
- Compatibility: 6 cases × 3 combinations, 18/18 `raw-equal`, 0 normalized, termination equal.
- Mutation and regression:
  - MB01–MB22: 22/22 detected, with the controls passing before and after.
  - E0a: 10/10, and 10/10 sanitized; M01–M03 detected.
  - E2: 1206 checks in each of the uninstrumented and sanitized runs.
  - The existing helper-lifecycle and Face focused checks: 10/10, exit 0.
- Real `security.capability` (PASS):
  - The environment already had the fixture capability; no privilege escalation was performed. A disposable synthetic fixture received the real attribute (`setxattr` returned 0; 20 bytes, empty capability set).
  - The real eligibility inspection returned `fgetxattr` = 20, and the classifier reported `Present`. Syscall tracing distinguished this from an inspection error.
  - The launch was rejected before fork:
    - the fork count was unchanged;
    - `credentialRejections` increased by 1;
    - the cleanup disposition stayed `NotApplicable`.
  - The normal control returned `ENODATA` and launched. Fixture cleanup was confirmed.
- G-L1 is limited as described in §15.6. Any qualification outside OD-E0b-R-01 needs E6-Q.

## 16. Windows Job Object containment (v0.16.0 E0c-W)

Status: AL-0, dormant. E0c-W implements the Windows containment component of Phase C-R2 §3.1–§3.5 (OD-8). No production route, CLI flag, environment variable, Electron setting, protocol field, or public API selects or prepares it. `kMultiRegionQualifiedPlatforms` is neither introduced nor changed. The E0d coordinator (`ContainmentSetup`), E5, E6-D, and E6-Q are out of scope. The preserved behaviors are E0a, E2, #534, #592, the Face default, MotionFrame v1, Linux behavior, OD-E0b-R2-C-01, OD-E0b-R-01, and every cleanup deadline.

### 16.1 Policy

- `HelperLaunchContainment` is the closed set `None` (default), `LinuxParentDeathSignal`, `WindowsJobObject`. An out-of-range value is still `MalformedMessage`. An unavailable value is `LaunchFailure`, decided in `start()` before any reservation, descriptor, or child. `LinuxParentDeathSignal` is unchanged.
- `WindowsJobObject` is available only on Windows and only after the process-lifetime holder reports `Ready`. `start()` never prepares the holder. A future coordinator decides the mode once (R-CONT-1) by calling `prepareWindowsJobContainment()` before the first launch.
- A request is never downgraded. No launch is retried without `JOB_LIST`, and the implementation uses no `CREATE_SUSPENDED` + `AssignProcessToJobObject`, no `CREATE_BREAKAWAY_FROM_JOB`, and no attempt to leave a host job.

### 16.2 Job holder

- `prepareWindowsJobContainment()` runs under one mutex and is decided once: the status is `NotPrepared`, then `Ready` or `Unavailable`, and never changes afterwards. Concurrent callers create exactly one Job Object.
- Preparation calls `CreateJobObjectW(nullptr, nullptr)`, which gives an unnamed job with a non-inheritable HANDLE. It then sets `JobObjectExtendedLimitInformation` with exactly `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`: no `BREAKAWAY_OK`, no `SILENT_BREAKAWAY_OK`, and no UI restriction (a UI restriction would also prevent nesting).
- Every call is checked. A failed limit configuration closes the only HANDLE before any process is associated, and nothing is published. A failed preparation is `Unavailable` for the life of the process.
- The published HANDLE is never closed during ordinary operation, never duplicated, never placed in `HANDLE_LIST`, and never passed to a child. It closes only when the process ends, and `KILL_ON_JOB_CLOSE` then terminates every remaining member.
- If the SDK does not define `PROC_THREAD_ATTRIBUTE_JOB_LIST`, the holder is always `Unavailable` (fail closed). No OS-version helper is consulted.

### 16.3 Launch, verification, and ownership

- A contained launch uses one attribute list with two attributes: `PROC_THREAD_ATTRIBUTE_HANDLE_LIST`, which keeps the exact existing stdio (and frame) list, and `PROC_THREAD_ATTRIBUTE_JOB_LIST` holding the holder's job. A `None` launch keeps the single `HANDLE_LIST` attribute. Argv, quoting, environment, creation flags, and stdio inheritance are unchanged. The attribute storage lives until `CreateProcessA` returns.
- A failure of initialization, `HANDLE_LIST`, or `JOB_LIST` fails the launch before `CreateProcessA` (`FailedBeforeChild`).
- After `CreateProcessA`, `IsProcessInJob(child, ourJob, &inJob)` must both succeed and report `TRUE` before the session continues to READY. A requested assignment is never treated as confirmed membership.
- If verification fails (the query fails, or the child is not in the job), the launch fails closed:
  - The session takes the child's handles and its preallocated registry fallback, and runs the existing bounded terminate-and-confirm path (`kDefaultChildCleanupDeadlineMs`).
  - A confirmed exit is `FailedChildReleased`.
  - Any other outcome (`StillRunning`, `TerminateFailed`, or `WaitFailed`) commits the prepared entry through the infallible `transferChildProcessToRegistry` (`FailedOwnershipTransferred`, `DeferredRegistryTransfer`).
  - A successful termination call is never treated as an exit.
  - This mirrors the POSIX post-create path. No new ownership-loss path was identified.
- Diagnostics stay generic. Test seams (`LVK_HELPER_LIFECYCLE_TEST_SEAM`, qualification targets only) inject preparation, attribute, and membership faults and expose counters. Nothing prints pids, HANDLE values, or paths.

### 16.4 Qualification

`lvk-helper-windows-job-smoke` (Windows only) runs one case per process under `tools/check-native-windows-job.mjs`, with a finite watchdog. A run also checks that no `lvk-synthetic-helper` process survives it. That image-name count is supplementary: it never replaces the owned identity and Job-membership evidence, nothing is terminated by image name, and an unavailable count fails the run.

Observation and deadline semantics (E0c-W-R1):

- A harness-job observation succeeds only when the membership query succeeds. A failed query is never an observed empty job.
- Each listed member is classified as gone (no such process, or already exited), reused (confirmed not a member), a helper, another live image (counted, never discarded), or unresolved (any open, membership, or image inspection failure of a member not established to be gone).
- Containment after a parent termination needs a confirmed parent exit and a successful observation with no live helper, no other live member, and nothing unresolved. Any failed query inside the deadline also fails it.
- One absolute monotonic (`steady_clock`) 2000 ms deadline starts immediately before the parent termination request. It covers the parent's confirmation, the helpers' exit, and the mandatory membership observation. It is never restarted, extended, or rounded. This is not a hard real-time guarantee.
- Deadline boundaries (E0c-W-R2), compared at full clock precision, never on truncated milliseconds:
  - A qualified wait or observation starts strictly before the deadline. Nothing starts at or after it.
  - It is accepted only when its completion time, taken after it returns, is no later than the deadline. Completion exactly at the deadline is accepted; any later completion, including a sub-millisecond overrun, is rejected.
  - `WAIT_FAILED`, `WAIT_ABANDONED`, and unexpected wait results are never success. Each wait's timeout is the remaining time rounded up to whole milliseconds, so the loop never spins; the completion check rejects a wait that returns late.
  - A late observation never establishes containment. Its failed query is still counted, and the absence of a timely observation is recorded explicitly.
- Cleanup of owned fixtures (terminating the harness job and confirming it empty) runs separately afterwards. Its success never changes a containment or observation result.

The cases:

- W01 `default-policy`: the default lifecycle, one attribute, the exact `HANDLE_LIST`, and no holder preparation. A prepared holder leaves the default path unassigned.
- W02 `job-holder` and `setup-concurrent`: exactly one job across 16 concurrent preparations; the HANDLE is not inheritable and `KILL_ON_JOB_CLOSE` is the only limit flag, with no breakaway and no UI restriction; the HANDLE is still open after ordinary operation.
- W03 `setup-create-failure`, `setup-limit-failure`, and `setup-unavailable`:
  - Each failed preparation is `Unavailable` and final, with no leaked handle.
  - The partial job is closed.
  - A contained start fails closed before `platformLaunch`.
  - `start()` never prepares the holder.
  - An out-of-range value stays `MalformedMessage`.
- W04 `attribute-list`: two attributes when contained and one otherwise; the job HANDLE is never in `HANDLE_LIST`. Each attribute failure fails closed with no `CreateProcess`. A fault armed for one lane is consumed only by that lane.
- W05 `assignment`: Face and UpperBody helpers are verified members of the job before READY, both exchange results, and both stop with `ConfirmedRelease`.
- W06 `verification-failure`: `QueryFailure` and `NotInJob` are tested separately on both lanes, each ending in `ConfirmedRelease`. The mode is unchanged and the next launch is verified.
- W07 `durable-fallback`: an unconfirmed termination (wait timeout, or termination failure with the child still alive) gives `DeferredRegistryTransfer`, with one durable owner on the launching lane and no duplicate owner. The registry then confirms release.
- W08 `concurrent-isolation` (T-F03-4): 21 iterations, one in deterministic order and 20 barrier-concurrent.
  - Only the Pose session's stdin is closed. The Pose helper exits on EOF, observed by a process-handle wait within `stopTimeoutMs`. Face stays alive and exchanges.
  - Control: without EOF, the helper survives the 1000 ms deadline.
- W09 `concurrent-failure-isolation` (T-F03-5, Windows part): reserve, `JOB_LIST`, and membership failures (released and transferred) are each injected on one lane. The healthy lane starts verified and stays functional, lane accounting is exact, and no writer reservation remains.
- W10 `parent-termination`:
  - An owned parent runs inside a harness job and holds a contained blocking helper that ignores stop and EOF.
  - The harness opens the actual helper handle, requests the parent's termination, and then confirms the parent's exit and waits on the helper's handle within one deadline. The helper exits within 2000 ms of the request on both lanes.
  - Negative control: an uncontained helper is still alive when the deadline is reached.
- W11 `startup-interruption`: the parent is killed at four points: after job setup, during the Face ready wait, after Face READY, and during the UpperBody ready wait.
  - The pause-point snapshot must be a successful, fully resolved observation with the expected helpers and the live parent as the only other member. This includes the point with zero expected helpers.
  - After the termination request, the helpers' handles and a mandatory job observation must show containment within the same deadline.
- W11 `createprocess-campaign` (T-R2-01-8):
  - 1000 iterations with seed 5002827. The kill is aimed at the parent's contained `CreateProcessA` call.
  - Instrumentation: a test-only observer increments an attempt sequence and stores a pre-call marker immediately before the call, and stores a post-call marker immediately after it returns.
    - The markers bracket the API call. A final pre-call marker means that the post-call marker of that attempt was not observed. It does not identify an instruction or a kernel stage.
    - The attempt sequence read when the kill is aimed and after the parent's death shows whether both refer to the same launch attempt.
    - Job association counts are aggregate and do not establish per-attempt ordering.
  - Revised run (E0c-W-R1, local Windows 11):
    - 1000 of 1000 iterations completed and were observed.
    - 989 kills with the pre-call marker of the same attempt, 0 with a changed attempt, 11 with the post-call marker, and 0 with another marker. Targeting timeouts: 0.
    - The job association count increased after aiming in 784 iterations.
    - Failed observations 0, failed queries 0, unconfirmed parents 0, survivors 0, unexpected live members 0, unresolved members 0, cleanup failures 0.
  - Earlier runs (before E0c-W-R1) reported "kills inside the call" and "after child association". That wording overstated what the markers show and is withdrawn.
  - Each completed iteration records exactly one containment verdict (`containment-successes` / `containment-failures`, E0c-W-R2). The campaign passes only when every requested iteration has a successful verdict; zero survivor, unresolved, or cleanup counts are never a substitute.
  - Revised run (E0c-W-R2, local Windows 11): 1000 of 1000 iterations completed and were observed. Containment verdicts: 1000 successes and 0 failures. Markers: pre-call with the same attempt 999, pre-call with a changed attempt 0, post-call 1, other 0. The association count increased in 821 iterations. Failed observations, failed queries, unconfirmed parents, survivors, unexpected live members, unresolved members, and cleanup failures: all 0.
  - The runner rejects a campaign report that does not account for every iteration exactly once, whose verdict counts do not reconcile with completed iterations, or that shows any failure count, including any containment failure.
  - This is empirical coverage, not proof. Atomicity of `CreateProcess` with respect to termination is not claimed (residual R2-R1).
- W12 `host-job`, with the parent inside a host job:
  - Basic nesting: verified.
  - Active-process limit at the host's current count: the launch fails at `CreateProcess`, and no child is left.
  - UI-restricted host: verified on the measured system.
  - Host with `SILENT_BREAKAWAY_OK`: verified, and the helper is not a member of the host job.
  - The invariant held in every configuration: a launch never succeeds unverified, and a failed launch leaves no child.
  - A terminating host job is NOT RUN; no deterministic arrangement exists without racing job termination.
- W13: `check-native-posix-launch.mjs` S10, S11, and S19 are updated for the extended enum and the new target. The containment-policy case also checks that `WindowsJobObject` fails closed where it is unavailable.
- W14 (AL-0): WS07 confirms that only the session, its header, and the two qualification smokes refer to the policy or the holder.
- Structural checks WS01–WS09 cover the closed policy, the holder contract, HANDLE ownership, attribute order and verification, the absence of downgrades, verification-failure ownership, dormancy, seam scope, and CI wiring.
- Negative controls MW01–MW09 run on isolated copies and must each be detected by their intended assertion. MW01–MW08 are runtime controls and MW09 is structural:
  - MW01: no `KILL_ON_JOB_CLOSE` (W10).
  - MW02: no `JOB_LIST` (W05).
  - MW03: an inheritable job HANDLE (W02).
  - MW04: the job HANDLE in `HANDLE_LIST` (W04).
  - MW05: verification ignored (W06).
  - MW06: a downgrade when unavailable (W03).
  - MW07: an early release instead of transfer (W07).
  - MW08: `HANDLE_LIST` isolation removed (W08).
  - MW09: the job HANDLE duplicated (WS03).
- `observation-verdict` (F01) checks the verdict and deadline rules deterministically. It covers a failed query, a recovered query, unresolved or unexpected members, an unconfirmed parent, an injected query failure on the real observation path, and the deadline boundary. Since E0c-W-R2 it also runs DV01–DV11 through the qualification's own `waitUntilDeadline`, `observeUntilDeadline`, `containmentObserved`, and campaign-verdict functions, using scripted time sources so that boundaries do not depend on scheduler timing:
  - DV01–DV04 cover waits: a signal before the deadline, exactly at it, after it (1 ms, 1 µs, and one clock tick late), and a wait that would start at or after it. They also check timeout and failed, abandoned, or unexpected results.
  - DV05–DV08 cover observations in the same way, including a late failed query.
  - DV09: a parent confirmation that consumes the whole deadline allows no qualified observation.
  - DV10–DV11: a failed verdict with zero survivor and unresolved counts fails the campaign, and successful cleanup leaves it failed.
- Observation controls MO01–MO03 use the smoke's test-only `--observation-fault` on the real observation path. Each must fail through its intended assertion while its report shows that fixture cleanup succeeded:
  - MO01: a failed membership query in the campaign.
  - MO02: a failed membership query at the zero-expected-helper pause point.
  - MO03: unresolved member identities at the pause points.
- `--report-self-test` checks the campaign-report classification on fixed vectors. DV12 adds a nonzero, missing, malformed, or unreconciled containment-failure result.
- Deadline controls MD01–MD03 (isolated mutations of the smoke, run like MW01–MW08) each reintroduce one original defect class and must be detected by `observation-verdict`:
  - MD01: no wait-completion deadline check (DV03).
  - MD02: no observation-completion deadline check (DV07).
  - MD03: the direct containment-failure count ignored (DV10).
- The Native CI job `windows-job-containment` runs the structural checks, every case (including the 1000-iteration campaign), the observation controls and report self-test, and the negative-control campaign. All existing jobs are kept.

### 16.5 Limits and deferrals

- Prerequisite: Windows 10 / Server 2016 or later, for `PROC_THREAD_ATTRIBUTE_JOB_LIST` and nested jobs. Unsupported cases fail closed.
- Nested-job limits:
  - A host job with UI restrictions may prevent nesting on other Windows versions. The launch then fails closed.
  - A host job with an active-process limit can refuse the child.
  - A host breakaway setting is not used and not relied on.
- Not claimed:
  - Hard real-time termination.
  - Containment during `CreateProcess` itself (residual R2-R1).
  - Containment of descendants created outside the job's rules.
  - Full platform qualification.
- Evidence comes from the local Windows 11 run recorded in the PR and from GitHub-hosted Windows CI. No other Windows version was measured.
- Integration tests are deferred:
  - T-R2-01-3 and T-R2-01-7 (the OD-17 transition and replacement): E0d and E6-D.
  - T-R2-01-5 (#589 replacement under containment): E5 and E6-D.
  - Tests 52–54: E6-D.
  - AG-C (Windows): E6-Q.
  - Actual Pose tracking evidence under containment: later units.

## 17. Containment-mode selection (v0.16.0 E0d)

Status: AL-0, dormant. E0d implements the pre-launch `ContainmentSetup` decision of Phase C-R2 §3.1 (R-CONT-1), §3.4, and §8.1 with the adopted OD-17(b) transition, and applies the Phase D-R2 §3.2 platform fail-closed rule (OD-D14). It composes the existing E0b (`LinuxParentDeathSignal`) and E0c-W (`WindowsJobObject`) primitives without changing them. `containment_setup.{h,cpp}` is compiled only into the qualification target `lvk-helper-containment-setup-smoke`. `lvk-tracker-core` does not compile it, and `main.cpp`, `tracking_backend.cpp`, every other production source, Electron, the Web Preview, and MotionFrame v1 are unchanged. No CLI flag, environment variable, Electron setting, protocol field, or public API reaches it. `kMultiRegionQualifiedPlatforms` is not introduced (E6-D).

### 17.1 Decision

- Request: `FaceOnly` or `MultiRegion`. Result: the closed `ContainmentDecisionKind` `LegacyFaceOnly`, `Contained`, or `Rejected`. Only the component constructs a decision.
  - `LegacyFaceOnly` carries policy `None`. It authorizes only Face / `FaceV1` configurations (E0d-F01).
  - `Contained` carries `WindowsJobObject` or `LinuxParentDeathSignal`, never `None`.
  - `Rejected` carries no policy: `launchContainment()` and `authorizeLaunch()` return nothing, so it cannot be used as a legacy launch or as a contained launch with `None`.
- A Face-only request is `LegacyFaceOnly`. It consults no evidence and prepares nothing.
- A multi-region request is evaluated in this order. Every step that does not end in `Contained` ends in `Rejected`, with no edge to `LegacyFaceOnly` and no weaker policy:
  1. Platform: macOS (OD-15) and unsupported platforms are rejected.
  2. Qualification: the caller-supplied `platformQualified` (membership of the compiled qualified-platform set; E6-D introduces it empty, and E6-Q(p) adds p).
  3. Prerequisite: the caller-supplied `platformPrerequisiteMet` (on Windows, the x64 client admission predicate of section 20.1; on Linux, a libc identity recorded by G-L1, C-N02).
  4. Capability, established by the component itself. Windows: exactly one `prepareWindowsJobContainment()` call, and `Contained` only for `Ready`. Linux: a Linux build only. The build target alone is never qualification.
- Qualification and capability are separate. E0d evaluates neither the Windows version nor the libc identity. Both are inputs that default to false (deny), and E0d never derives them from the build target, a flag, an environment variable, a file, or a download. Refused qualification or prerequisites never create a Job Object.
- Selection success is not launch success. It proves neither child-side `prctl` and exec on Linux nor Job membership on Windows. Each launch still runs the existing E0b / E0c-W fail-closed path.

### 17.2 OD-17(b) outcome

- `startupAbort()` exists only for `Rejected`: the single fixed, generic line `[multi-region] containment unavailable; startup aborted` and exit status 1. The reason (`PlatformUnsupported`, `PlatformNotQualified`, `PrerequisiteNotMet`, `ContainmentUnavailable`) is internal and never printed.
- The component itself prints nothing and reads no configuration. The startup boundary (E6-D) writes the line once to stderr and returns the status before any helper launch, camera start, or MotionFrame. There is no Face-only fallback and no retry with a weaker policy.

### 17.3 Immutability and propagation (R-CONT-1)

- `establishContainmentDecision(request, qualification)` decides once per process under one mutex. Every later or concurrent call returns the established decision unchanged, whatever it requests. A rejection is never retried into an accepted or legacy mode, and a legacy decision is never followed by a preparation. No setter, reset, or override exists.
- `authorizeLaunch(config)` replaces the route's `launchContainment` with the decision's policy, or returns nothing when the launch is not authorized:
  - `Rejected`: nothing, for every configuration.
  - `LegacyFaceOnly` (E0d-F01): only a configuration with `transportLane == CleanupLane::Face` and `resultKind == HelperResultKind::FaceV1`, which then gets `None`. Every other lane or result kind, including an out-of-range value, is refused, so no uncontained UpperBody or Pose configuration can be authorized. A preset policy never changes this. A refusal is an authorization result, not a new startup decision: it changes neither the decision nor the holder, launches nothing, and adds no diagnostic.
  - `Contained`: every configuration, with the decided policy.
- Under `Contained`, initial Face, the #589 replacement Face (built from the retained, already authorized configuration), and Pose therefore always use one policy, and no route can keep its own.
- A failed contained launch changes neither the decision nor the holder, causes no retry and no `None` launch, and keeps the existing release, registry transfer, and ownership accounting.
- The test seam alone adds a simulated-platform establish path and counters. Capability is never simulated: a simulated Windows decision still needs the real Job holder, and a simulated Linux decision still needs a Linux build.

### 17.4 Qualification

`tools/check-native-containment-setup.mjs` runs each row and case of the smoke in a fresh process under a finite watchdog, because the decision is process-wide. `select` rows are compared with the checker's own expectation table (`--oracle-self-test` covers it), computed from the row inputs and the actual host. Rows that name another platform are simulated and labelled as such.

| ID      | Rows / cases                                      | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------- | ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C01     | R01–R03                                           | Face-only stays `LegacyFaceOnly` / `None` with or without evidence. No preparation and no diagnostic.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| C02     | R04, R12 (Windows host)                           | `Contained` / `WindowsJobObject` after one preparation, holder `Ready`, and no launch during selection. Child membership is shown separately (C09).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| C03     | R08, R09 (Windows); R12 (non-Windows host)        | Job create or limit failure (existing seam), or no holder on the host, gives `Rejected` / `ContainmentUnavailable`. A repeat neither re-prepares nor downgrades.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| C04     | R04, R15 (Linux host)                             | `Contained` / `LinuxParentDeathSignal` with controlled qualification inputs only. This does not establish G-L1.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| C05     | R05, R06, R10, R13, R15 (non-Linux host), R16–R18 | Unqualified Windows or Linux, macOS, and unsupported platforms are rejected.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| C06     | R07, R11, R14                                     | A failed prerequisite is rejected with no preparation, and the Windows holder stays `NotPrepared`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| C07     | I01–I04                                           | Accepted, rejected, and legacy decisions are final across conflicting requests: one selection and no extra preparation. 16 concurrent mixed requests observe one decision (8 runs).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| C08     | B01–B06                                           | The owned startup boundary decides first. A rejection (B01–B04, including the T-R2-01-3 job-setup failure) prints exactly the fixed line, exits 1, writes nothing to stdout, launches no helper, and starts no camera. The accepted and legacy controls decide, launch, and then start the camera stub.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| C09     | P01                                               | Initial Face, replacement Face, and UpperBody configurations preset to other policies are all authorized to the one decided policy, and each runs contained on the real platform.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| C10     | F01                                               | Windows: `NotInJob` released, `NotInJob` transferred, and a `JOB_LIST` attribute failure. Linux: `prctl` failure released and transferred, and a parent mismatch. Each fails closed once with no retry and its existing ownership outcome, the decision is unchanged, and the next launch is contained.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| C11     | D01                                               | The default session never consults the component: uncontained, holder `NotPrepared`, and no decision. Existing E0b / E0c-W qualification is rerun unchanged.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| C12     | CS05, CS06, S11, WS07                             | Production dormancy (§17.5).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| E0d-F01 | A01                                               | E0d-F01 (L01–L08) under `LegacyFaceOnly`, through the real `authorizeLaunch()`. L01 Face / `FaceV1` is authorized with `None`. L02 UpperBody / `Pose`, L03 Face / `Pose`, L04 UpperBody / `FaceV1`, L05 an out-of-range lane, and L06 an out-of-range result kind are refused, including with contained presets. L07 Face / `FaceV1` with a `WindowsJobObject` or `LinuxParentDeathSignal` preset is authorized with `None`. L08 Face / `FaceV1` after the refusals is still authorized, the decision is unchanged, and nothing was prepared. Only that authorized configuration is started (uncontained), so there is exactly one launch. Every decision shape check also probes an UpperBody / `Pose` route: refused for legacy and rejected decisions, and authorized with the decided policy for contained ones. |

Structural checks CS01–CS07 cover the closed decision type, the selection order, the single latch write, the abort outcome, dormancy, seam scope, and CI wiring.

Negative controls run on isolated copies. Each must be detected by its intended assertion; a watchdog expiry, a crash, or another assertion alone is not a detection.

- MC01: the qualification check is removed (rows R05, R10, R13).
- MC02: a rejection becomes legacy `None` (R05, R16).
- MC03: the latch re-selects (I01–I03).
- MC04: an `Unavailable` holder is accepted (R08, R09, R12).
- MC05: `main.cpp` calls the selector (CS05, structural).
- MC06: `lvk-tracker-core` compiles the selector (CS05, structural).
- MC07: the legacy Face-only authorization guard is removed, restoring E0d-F01 (A01, `l02`–`l06` refusal assertions; also CS01).

The Native CI job `containment-selection` runs all of this on `windows-latest` and `ubuntu-latest`. Every existing job is kept.

### 17.5 AL-0

- CS05: only the component and its smoke refer to the selector symbols. `lvk-tracker-core` does not compile `containment_setup.cpp`, the qualification target is the only one that does, and `main.cpp` and `tracking_backend.cpp` do not refer to it.
- CS06: the simulated-platform path and the counters exist only under `LVK_HELPER_LIFECYCLE_TEST_SEAM`, which only qualification targets define. The smoke is in the Linux immediate-binding list (S19).
- S11 and WS07 allow exactly the three new files, and their patterns now also cover the selector symbols. S11 and WS07 also require that `lvk-tracker-core` compiles no selection source.

### 17.6 Deferred to later units

The rows above are component evidence only. They are not counted as integrated test passes.

- Actual coordinator startup ordering (T-R2-01-3 in production), dev-flag parsing, and the empty compiled `kMultiRegionQualifiedPlatforms`: E6-D.
- Runtime evaluation of the Windows 10 / Server 2016 prerequisite and the G-L1 libc identity (the qualification predicate itself): E6-Q(p).
- #589 replacement Face lifecycle under containment (T-R2-01-5, T-R2-01-7): E5 / E6-D.
- Real Pose lane integration: E5 / E6-D.
- C-N01 and tests 52–54: E6-D.
- Supported-platform activation and full AG-C qualification: E6-Q.
- macOS was not executed. Its rows are simulated, and it stays unqualified (OD-15).
- Existing residuals (R2-R1, OD-E0b-R2-C-01, OD-E0b-R-01, G-L1 limits) are unchanged.

## 18. Native Pose lane worker (v0.16.0 E5)

Status: AL-0, dormant. E5 implements the Pose lane worker of Phase C-R2 §6.4 and §7, with the Phase D-R2 §6.3 terminal latch. It composes E1 (`FrameRef`), E3 (grid gate, dispatch predicate, observation slot, transition predicates, saturated counters), E4 (`trackPoseWithFrame`, the Pose route factory), E0d (`ContainmentDecision::authorizeLaunch`), and the E2 `UpperBody` lane, and changes none of their contracts. `pose_lane_worker.{h,cpp}` is compiled only into the qualification target `lvk-pose-lane-worker-smoke`. `lvk-tracker-core` does not compile it, and `main.cpp`, `tracking_backend.cpp`, every other production source, Electron, the Web Preview, and MotionFrame v1 are unchanged. No CLI flag, environment variable, Electron setting, protocol field, or public API reaches it.

### 18.1 Worker and ownership

- `PoseLaneWorker::create(decision, poseRouteConfig, policy)` refuses, launching nothing, unless:
  - the decision is `Contained`;
  - the configuration is the Pose route (`HelperResultKind::Pose`, `CleanupLane::UpperBody`);
  - `authorizeLaunch()` authorizes it;
  - the authorized policy equals the decided policy and is not `None`.
    `LegacyFaceOnly` and `Rejected` decisions never produce a worker, and there is no fallback to `None` or to a weaker decision. Unsupported platforms (no native timed join) are refused.
- One native thread per worker: `_beginthreadex` on Windows, `pthread_create` on Linux. Never `std::thread`, and never detached. The thread constructs the Pose session, launches it, exchanges with it, runs `resolveChildCleanup()`, and destroys it. Cleanup reuses the existing session dispositions and registry transfer.
- The completion signal (`waitForCompletion`, `completionSignaled`) is a notification only. Termination is confirmed only by `timedJoin(ms)` returning `Joined`, via `WaitForSingleObject` + `CloseHandle` on Windows and `pthread_timedjoin_np` (absolute `CLOCK_REALTIME`, Phase C-R2 R2-R8) on Linux. Worker counters are readable only after `Joined`.
- Termination ownership (E5-R1, C-R2 §6.4):
  - Everything the worker thread can reach (mailbox, slot, stop flag, worker counters, completion, configuration, clock, native handle) lives in one private `State`. The `PoseLaneWorker` object is only the coordinator's and capture thread's handle to it.
  - Only a successful native confirmation establishes `Joined`: `WAIT_OBJECT_0` on Windows, and `pthread_timedjoin_np` returning 0 on Linux. Only then is the Windows handle closed.
  - `TimedOut` (wait timeout, `ETIMEDOUT`) and `JoinError` (any other native result, including `WAIT_FAILED`) change nothing: the thread, its handle, and the `State` stay owned. A later `timedJoin` may try again with a new deadline. Every wait is bounded (strictly below `INFINITE` on Windows, at most 24 h on Linux). There is no `pthread_join` and no detach.
  - Destruction never waits without a deadline. A never-started worker frees its `State`. Otherwise destruction calls `requestStop()` and makes one zero-deadline termination probe. If termination is confirmed, the `State` is freed. If not, the `State` and the native thread stay owned by the process for its lifetime ("the thread stays owned by the process"). They are never freed, never detached, and the handle is never closed. This applies at most once per unconfirmed worker.
  - The completion notification never stands in for termination.
  - Bounding the unconfirmed case (`J_lane`, fast exit) belongs to the E6-D coordinator, which destroys the worker only after `timedJoin() == Joined`.
- `start()` is refused after `requestStop()`. `requestStop()` follows the C-R2 §6.3 C0 order: `stopRequested` (release), then mailbox close, then slot close.
- When the worker loop ends for any reason (stop, launch or exchange failure, or exception), the worker itself closes the mailbox before `beginStopping` (E5-N01). `close` is idempotent and drains outside the lock. A frame accepted before the lane left `Available` is released at worker finish rather than at the coordinator's stop, and every later offer is `SkippedClosed`, so nothing can be left pending in a lane that will never take again.

### 18.2 Mailbox (C-R2 §7.3)

- One pending `FrameRef`. `offer` uses `try_lock`, so contention gives `SkippedContention` and never waits. A closed mailbox gives `SkippedClosed`. Otherwise the new frame replaces the pending one, the lock is released, `notify_one` runs, and only then is a displaced frame released (`AcceptedDisplacingPending`).
- `take` waits on `pending || closed`, returns null once closed, and otherwise moves the frame out under the lock (the take linearization point).
- `close` sets `closed`, moves the pending frame out, unlocks, notifies all, and then releases the frame. It is idempotent. No take returns a frame after close.

### 18.3 Scheduling, dispatch, and publication

- The capture thread owns the reused E3 `UpperBodyGridGate`. Its origin is the first evaluated capture, with policy 5 Hz and E = 2P by default. At most one offer is made per grid interval, with no catch-up, exact `missedTicks`, and no minimum spacing. There is no second scheduler and no public rate.
- The worker copies the capture sequence, read-done time, and legacy timestamp before the frame can be released. `decideUpperBodyDispatch` observes `stopRequested` (acquire) immediately before `trackPoseWithFrame`. Stop takes precedence over expiry. A frame taken before stop counts as `unfinishedAtStop` and is never dispatched. Frames past E and inconsistent times are not dispatched. There is no retry, and nothing is counted twice.
- The frame and its pixel view are released before publication. `publish` samples the publication time inside the slot's critical section, so closure, status, expiry (`expiredAtPublication`), generation, and sequence are all judged at the actual publication. Records are replaced whole.

### 18.4 Synchronized slot and terminal latch

- One mutex holds the E3 slot (status, record, and terminal outcome together). The atomic `statusMirror` and `terminalOutcomeMirror` are stored inside the critical section and are for gating only.
- `trySnapshot` uses `try_lock`. It samples the consumption time inside the critical section, never blocks, never re-stamps, and counts contention.
- The terminal latch is the E3 first-writer-wins `fail()`. The worker records only `OrdinaryFailure` (launch failure, exchange failure, unexpected exception). `ContainmentIntegrityFailure` is kept distinct by the slot but is not classified here: the E6-D integrity classifier and emission authority are not invented. The latch is never reset or overwritten, including by stop. (E6-D, §19.2: a launch failure the session classifies as a containment compromise now latches `ContainmentIntegrityFailure`; everything else is unchanged.) A recoverable result timeout (#676, §18.8) latches nothing, because the lane has not failed.
- Cleanup mapping (C-R2 §7.4): `ConfirmedRelease` → `Stopped`, `DeferredRegistryTransfer` → `StopDeferred`, and `Unknown` or `NotApplicable` → `StopUnknown`, never `Stopped`.

### 18.5 Counters and resources

- Capture counters (gate, mailbox offer, consumption, snapshot contention) have the capture thread as their single writer. Worker counters (dispatch, failure, publication) have the worker thread as their single writer. Both saturate at `kRegionCounterSaturationCap` (999 999 999).
- At most three `CapturedFrame`s are live per lane: capture, pending, and in-flight. The worker adds no buffer, queue, or allocation per frame. The Face path, the #589 replacement path, and E1 are unchanged.

### 18.6 Qualification

`tools/check-native-pose-lane-worker.mjs` runs each case of the smoke in a fresh process under a finite watchdog, then prints the acceptance matrix. Integrated cases run the real E0d decision, the E4c route, the session, the registry, and contained launch. The Pose child is the smoke itself: a synthetic self-exec helper that reads the private LVKF packet, checks the real FNV-1a32 checksum, and returns a private `poseResult`. Ordering uses deterministic test-seam pause points, an injected clock, and bounded waits, never sleeps alone.

| Obligation      | Cases                                          | Level                  |
| --------------- | ---------------------------------------------- | ---------------------- |
| T-R2-05-1, -2   | mailbox                                        | component              |
| T-R2-05-3       | stop-before-dispatch                           | integrated             |
| T-R2-05-4       | slot, publish-after-stop                       | component + integrated |
| T-R2-05-5       | slot, publication-expiry                       | component + integrated |
| T-R2-05-6       | slot (mapping), cleanup-unknown                | component + integrated |
| T-R2-05-7       | slot (10 000 randomized interleavings)         | component              |
| T-F05-1, -4, -7 | mailbox, slot                                  | component              |
| T-F05-2         | lifecycle                                      | integrated             |
| T-F05-3         | frame-lifetime (10 000 unpaced, 500 ms)        | integrated             |
| T-F05-5, -6     | grid, saturation                               | integrated             |
| T-F02-3         | face-pose-isolation                            | integrated             |
| T-F04-4         | stop-ignored                                   | integrated             |
| Latch, failure  | slot, launch-failure, exchange-failure         | component + integrated |
| Containment     | lifecycle, containment-{legacy,rejected,route} | integrated             |
| Join ownership  | join-error, destroy-confirmed                  | integrated             |
| Destruction     | destroy-unconfirmed, destroy-confirmed         | integrated             |
| E5-N01          | exchange-failure-pending                       | integrated             |
| Recovery (#676) | recovery-{policy,fencing} and nine more        | component + integrated |

Structural checks PW01–PW09 cover:

- the single target and its seam scope;
- the native thread with no detach;
- the mailbox protocol;
- AL-0;
- no I/O or network;
- linearization, stop, mapping, and authorization order;
- CI wiring;
- termination ownership: `Joined` only on native success, the handle closed only then, no unbounded wait, and the `State` freed only after confirmation;
- the recovery path of §18.8: its order, its single admission, and its fixed limits.

Negative controls MW01–MW34 run on isolated copies. Each must be detected by its intended assertion:

- MW01: notify removed;
- MW02: blocking offer;
- MW03: pending capacity greater than one;
- MW04: dispatch after stop;
- MW05: expiry taken from completion time;
- MW06: expiry sampled before the lock;
- MW07: publication after closure;
- MW08: incoherent snapshot;
- MW09: Unknown mapped to Stopped;
- MW10: latch overwrite;
- MW11: latch reset;
- MW12: downgraded containment;
- MW13: Pose launch without `Contained`;
- MW14 and MW15: production activation (structural);
- MW16: detach (structural);
- MW17: a native join failure treated as `Joined`;
- MW18: `State` freed without confirmed termination;
- MW19: an unbounded join fallback in destruction;
- MW20: the completion notification treated as termination;
- MW21: the mailbox left open at worker finish (E5-N01);
- MW22: no recovery at all (the behavior before #676);
- MW23: an attempt beyond the third;
- MW24: a delay that is not waited out;
- MW25: a budget restored by a replacement's start;
- MW26: idle time counted as health;
- MW27: other failures treated as recoverable;
- MW28: a replacement without the confirmed release of the old child;
- MW29: a replacement in a compromised process;
- MW30: a replacement in the old lane generation;
- MW31: a frame of the ended session accepted for the next one;
- MW32 and MW34: an admission that ignores a stop (runtime and structural);
- MW33: a stop reported as an elapsed delay.

The join-failure cases inject the native result (`WAIT_FAILED` / `EINVAL`) through the target-local test seam, so production code has no fault path. If an ownership assertion fails while the fixture still blocks a worker thread, the smoke reports it and ends the process without releasing that thread. Detection therefore never depends on a crash or the watchdog. Fixture cleanup joins are bounded.

The Native CI job `pose-lane-worker` runs this on `windows-latest` and `ubuntu-latest`. On Linux it adds ThreadSanitizer and ASan/UBSan builds, each preceded by a runtime control. The S11, WS07, CS05, region-model, and Pose-envelope allowlists name exactly the three new files and the one new target.

### 18.7 Deferred to E6-D / E6-Q

These cases are component and integrated-unit evidence for E5. They are not coordinator test passes.

- E6-D:
  - coordinator integration;
  - the `J_lane` coordinator deadline and fast exit (T-F01-3, T-F04-1);
  - shutdown checkpoints;
  - the process-integrity latch and the `ContainmentIntegrityFailure` classifier;
  - the dev flag and `kMultiRegionQualifiedPlatforms`;
  - MotionFrame emission;
  - capture Mat ≤ 1 with a real camera loop (rest of T-F05-3);
  - the coordinator-thread Face lane (rest of T-F02-3).
- E6-Q: supported-platform activation, including G-L1 for Linux. The Linux worker is exercised in CI only.
- T-F04-2 and T-F04-5 (session frame-write and control-line bounds) are session properties. The worker adds no write path, and they are not re-run here.

### 18.8 Bounded automatic recovery (#676)

One Pose result timeout no longer ends the lane for the whole camera session. The worker thread itself replaces the helper session, a bounded number of times. Nothing else changes: the deadlines, the Face lane and its own #589 replacement, the camera, the MotionFrame fields, and every other failure.

**Eligibility.** A failed exchange is recoverable only if all of these hold. Anything else, including an unknown category, takes the terminal path of §18.4.

- The session's category is exactly `ResultTimeout`, and its stderr limit was not exceeded.
- The session's launch was `Verified`, and the process latch `P` is `Intact`.
- The lane completed at least one valid exchange earlier in this camera session. An exchange without a detected body is valid.
- The streak has an attempt left, and no stop was requested.

Startup failures are therefore never retried, neither the first session's nor a replacement's. Losing the person, an occluded arm, an expired pose, or a skipped frame is a normal result or schedule event and never reaches this decision.

**Budget** (`pose_recovery_policy.h`, fixed). A failure streak has three attempts, with delays of 1000, 3000, and 5000 ms. An attempt is consumed when its timeout is handled, before anything is launched, and a successful start does not return it. An eligible timeout with no attempt left is terminal: the lane stays `Failed` until the camera session is restarted.

**Healthy reset.** The streak ends, and all three attempts return, once successful exchanges span at least 60 s. Only exchange completion times on the lane's monotonic clock count.

- The period starts at the first successful exchange of a replacement.
- If two consecutive successful exchanges are more than 2000 ms apart (ten 5 Hz periods, equal to the result deadline), or time runs backward, the period starts again at the later one. Suspension, stalls, and idle time therefore never count.
- Observed, partial, and no-detection results all count, also when they expire before publication.
- Another eligible timeout ends the period.

**Sequence.** All of it runs on the worker thread, so there is never more than one session.

1. `Available` → `Recovering`: the record is cleared, the generation advances, and the public region becomes `unavailable`. The mailbox releases its pending frame and accepts no other.
2. The old session's `resolveChildCleanup()` must return `ConfirmedRelease`. A deferred or unknown release ends the lane as `Failed`, and the child stays with its existing owner (§18.4).
3. The delay is a wait on the mailbox's condition variable. A stop ends it at once.
4. `P` is checked again. A compromise means no launch.
5. `Recovering` → `Starting` admits the replacement. This transition and a stop's `Recovering` → `Stopping` exclude each other under the slot mutex, so a stop that comes first prevents the launch, and one that comes later meets an ordinary starting session.
6. A new session is constructed from the same authorized configuration and containment policy. After READY the mailbox accepts only frames captured since then.

Steps 1 and 6 fence each generation: a frame, result, or record of an ended session is neither dispatched, published, nor consumed in a later one. The generation never wraps and is not public. `observationId` stays strictly increasing.

**Shutdown.** `J_lane` (§19.3) is unchanged and needs no new term. During steps 1 to 4 a stop waits at most for the cleanup of a failed session, which the budget already contains after a full exchange. After step 5 it is a stop during an initial start.

**Diagnostics.** The `[pose-diag] v=1` line keeps its grammar and shows a recovering lane as `starting`. A separate `[pose-recovery] v=1` line carries the recovery (`POSE_RUNTIME_DIAGNOSTICS.md` §5). No decision reads either.

Not claimed: recovery with a real Pose model or camera, and any cause of the timeouts seen in the field.

## 19. Multi-region coordinator integration (v0.16.0 E6-D, AL-0)

Status: AL-0, dormant. E6-D integrates the E0–E5 components into one coordinator (`multi_region_coordinator.{h,cpp}`) and adds the process containment-integrity latch (`containment_integrity.{h,cpp}`). It does not activate multi-region tracking on any platform. OD-D11 Option C stays in force and R-D2-1 is not resolved here. Electron, the Web Preview, packaging, the public protocol, and MotionFrame v1 are unchanged; there is no v2 output.

### 19.1 Activation boundary

Section 20.12 supersedes the activation statements of sections 19–20.11 for experimental Windows development only. The formally qualified set is still empty.

- `kMultiRegionQualifiedPlatforms` is compiled empty and pinned by a `static_assert`. Only E6-Q(p) may add a platform, together with its AG-C(p) test list.
- `multiRegionQualificationForHost()` is the only qualification evidence production code passes to E0d. It reports set membership and keeps the platform prerequisite denied until E6-Q(p) implements the Windows version / G-L1 libc predicate. No environment variable, file, registry value, or remote input feeds it.
- `lvk-tracker-core --dev-multi-region` (undocumented, not in `--help`) is decided first in `main()`, directly after the signal handlers: `establishContainmentDecision(MultiRegion, multiRegionQualificationForHost())`. At AL-0 the decision is `Rejected` on every platform, so the process writes exactly `[multi-region] containment unavailable; startup aborted` to stderr, nothing to stdout, and exits 1 (OD-17(b)). No other option is interpreted, and no helper, camera, or MotionFrame exists. Without the flag the gate is skipped and startup is unchanged. E6-D-R1 (F03): the flag is recognized only as an option token. `requestsDevMultiRegion()` walks argv with the parser's value-consumption rule: each option in `kTrackerValueOptions` (the 21 value-taking options of `parseTrackerOptions`, including the two dev options) skips its next element, so the literal as an option value (for example `--helper-arg --dev-multi-region` or a path-valued option) keeps its legacy value meaning. A genuine, repeated, or malformed request (unknown or missing values around the flag) still takes the gate and fails closed. MA-S07 keeps the table equal to the parser's value-consuming branches.
- The coordinator path (`runDevMultiRegion`) is reachable only with a `Contained` decision: in production never; in qualification only through the target-local `LVK_HELPER_LIFECYCLE_TEST_SEAM` of `lvk-multi-region-coordinator-smoke`.
- E6-QW-B4: the gate now runs through `establishAdmittedMultiRegionDecision()` (section 20.10). It still decides qualification first, with the same `Rejected` decision, fixed line, and exit status at AL-0. For a qualified host only, it also requires the external owner's private admission capability before E0d prepares the inner Job.

### 19.2 Launch classification and the integrity latch

`HelperProcessSession::launchIntegrity()` classifies each launch from exact launch evidence, never from diagnostics:

| Classification         | Evidence                                                                                            | Compromise |
| ---------------------- | --------------------------------------------------------------------------------------------------- | ---------- |
| `NotContained`         | policy `None` (legacy Face-only)                                                                    | no         |
| `FailedBeforeChild`    | no child exists (descriptor/attribute failure, or launch refused after exit admission)              | no         |
| `Verified`             | membership affirmatively verified (Windows `IsProcessInJob` before READY; Linux a valid READY line) | no         |
| `UnverifiedReleased`   | membership unverified and the child's exit confirmed before return                                  | no         |
| `UnverifiedUnresolved` | membership unverified and the child transferred to the cleanup registry                             | yes        |
| `UnverifiedUnknown`    | membership unverified and the registry transfer unconfirmed (POSIX only)                            | yes        |

- Windows: membership is unverified when `IsProcessInJob` fails or reports not-in-job; success is affirmative evidence before READY, so a later READY failure of that launch is an ordinary contained-session failure of a `Verified` launch. `UnverifiedUnknown` is unreachable on Windows (the prepared transfer is infallible).
- Linux (E6-D-R1 F01): a child-reported failure or an ambiguous exec status is unverified. A clean exec-status EOF (`NoFailureReported`) only means no setup failure was reported; it is not affirmative verification (Phase C-R2 §5.2), so `platformLaunch` never affirms membership on POSIX. Such a launch stays unclassified, and its contained launch stays in flight (exit admission closed), through the READY handshake. A valid READY line, which only an exec'd helper can emit (exec required the checked `PR_SET_PDEATHSIG` and parent re-check), classifies it `Verified`. A READY failure (timeout, child exit, or malformed READY) resolves the child inside `start()` through the existing shared cleanup entry point (the bounded `stop()` sequence; later calls are inert) and classifies the launch from that outcome: the session's own confirmed reap is `UnverifiedReleased`; otherwise `P` and the child's witness are stored before the registry commit (`recordUnreleasedUnverifiedChild`) and the launch is `UnverifiedUnresolved` (committed) or `UnverifiedUnknown` (commit unconfirmed). An exception during the READY wait takes the same path before the launch leaves flight (E6-D-R2: the `start()` scope guard runs that classification during unwinding, so the classification it establishes is the one callers read, and the exception then propagates unchanged). A parent-side frame-descriptor (`O_NONBLOCK`) failure after a clean EOF occurs before READY and is unverified.
- The ownership hold uses only the registry pump, so a compromised child that its session still owns directly would never be observed released by it. Before the Face-start-failure hold the coordinator therefore calls the Face backend's existing `stop()`, the direct owner's authorized cleanup (it confirms the exact witness on its own confirmed reap, or commits the child with its witness). Pose and replacement sessions reach their owner's cleanup through the worker's stop and the C2 Face stop.
- Exceptional startup exits (E6-D-R2):
  - Initial Face start: the coordinator catches an exception out of the Face backend's `start()`. With `P` compromised it takes the existing compromise path: the Face backend's `stop()`, the ownership hold until release, and exit 1. With `P` intact the ordinary exception is rethrown unchanged, but only after `tryAdmitContainedExit()` (holding while EE is false). It never bypasses EE or the hold.
  - Pose start: the worker's outer catch reads the session's own classification. A compromise latches `ContainmentIntegrityFailure`, exactly as on the non-exceptional path. A missing session or a non-compromise classification stays `OrdinaryFailure`.
  - #589 replacement: the existing catch in `FrameHelperTrackingBackend` contains the exception (the replacement session is reset and the budget is spent). `P` and the witness were stored by the scope guard before the exception reached that catch, so the next iteration's `P` check ends the frame loop.
  - The process latch stays independent and monotonic. Legacy flag-off behavior is unchanged: the coordinator is unreachable without a `Contained` decision, and a session without containment has no scope guard.
- OD-E0b-R2-C-01 interaction: under that accepted invariant breach (the real missing claim node, `NoPreparedNode`, combined with an unconfirmed bounded termination or reap), the session's cleanup still completes without another durable owner and the pid is dropped, exactly as before. If that child's membership is unverified, its witness was already recorded and can never be released, so EE stays false and the process stays in the ownership hold for its life (no self-initiated exit). This is a fail-closed consequence only. An unresolved witness is not evidence that the child is still owned, and it does not resolve or narrow the ownership-loss residual. The decision's scope and reassessment triggers are unchanged.
- The process latch `P` (Intact → Compromised, release store, never reset) is stored inside `recordContainmentCompromise()` before the launching call returns, before the lane is marked, and before any registry transfer. Each compromised child gets a witness (16-slot pool plus an overflow witness) attached to its cleanup entry. Only a confirmed exit/reap releases a witness: the registry's confirmed `poll()` or the session's `ConfirmedRelease`. Registry transfer or retention is never release.
- The Pose worker latches `ContainmentIntegrityFailure` when its session start fails with a compromise classification; any other failure stays `OrdinaryFailure`. The coordinator reads `P`, never only the lane, so an earlier ordinary Pose latch cannot conceal a later Face or replacement compromise.
- Exit eligibility EE = no contained launch in flight and every witness released. `tryAdmitContainedExit()` is linearized with contained-launch admission under one mutex; once an exit is admitted, every later contained launch is refused (`FailedBeforeChild`).

### 19.3 Coordinator

- Startup: decision (caller) → authorized contained Face start → exactly one Pose worker (`PoseLaneWorker::create` with the same decision) → camera start. A Pose refusal or ordinary Pose failure is lane-local and Face continues contained. The worker's bounded recovery of a result timeout (§18.8) reuses its authorized configuration; there is no second worker and no retry with weaker containment. A Face start failure with `P` compromised, whether returned or thrown (E6-D-R2), starts no camera, holds ownership, and exits 1. A camera start or read failure ends through the shutdown checkpoints with status 1.
- Per frame: one capture read prepared by E1 (`createPreparedCoordinatorCapture`), one synchronous Face exchange on the coordinator thread, the same `FrameRef` offered to the Pose mailbox (never waits), then the LP-INT write cycle: P1 (`P` acquire) → `trySnapshot` (suppress if the lane terminal is `ContainmentIntegrityFailure`) → serialize the v1 line into a buffer → P2 (`P` again) → write + flush. A compromise stored before P2 discards that frame; at most one admitted frame completes after the store.
- #589 replacement under containment rebuilds each generation from the backend's retained, authorized configuration (no downgrade, one attempt, budget unchanged).
- T0 (Phase C-R2 §6.2, E6-D-R1 F02) is read immediately at the main thread's first end observation, which is the stop flag, a camera start failure, a capture read failure, integrity, or completion. It is read before any diagnostic is written and passed into shutdown, which derives the single deadline from it once and never re-reads, resets, or extends it.
- Shutdown (one absolute deadline `J_lane` from T0, never reset): C0 `requestStop` → C1 deadline check, camera stop → C2 deadline check, Face stop → C3 `timedJoin(remaining)`; only `Joined` confirms termination (completion, timeout, and join error do not) → C4 normal destruction. `J_lane` is 15000 ms on Windows and 17000 ms on POSIX (compile-time).
- Exits: a fast exit (`[multi-region] shutdown budget exceeded; fast exit`, written non-blocking; `TerminateProcess`/`_exit(1)`; no static destructors or atexit handlers) is taken only after `tryAdmitContainedExit()` succeeds. While EE is false the coordinator enters the ownership hold: the existing registry `pump()` and admission retry every 25 ms, silent, no kill, no new mechanism, for the life of the process if release never comes. A normal return also requires admission. The status is 1 on capture failure, integrity end, or `P` compromised.

### 19.4 Qualification

`tools/check-multi-region-coordinator.mjs` runs each case of `lvk-multi-region-coordinator-smoke` in a fresh process under a finite watchdog. Integrated cases use real contained `HelperProcessSession`s (Face: the synthetic helper; Pose: the smoke's self-exec child), the E0d decision through the test seam, the registry, and a synthetic capture. Fault injection uses only existing target-local seams.

| Obligation                   | Cases                                                                                             | Level                      |
| ---------------------------- | ------------------------------------------------------------------------------------------------- | -------------------------- | ---------- |
| Activation, T-R2-01-3        | activation (component); production binary (activation checker)                                    | component + binary         |
| Test 50, B-V1, T-R2-04-1     | startup-order                                                                                     | integrated                 |
| Startup failures             | face-start-failure, camera-start-failure, capture-failure                                         | integrated                 |
| Pose lane failure            | pose-ordinary-failure, pose-compromise                                                            | integrated                 |
| Test 52                      | class-verified, -not-contained, -before-child, -unverified-{released,unresolved,unknown}          | session                    |
| Test 53                      | pose-compromise, ordinary-then-face-compromise, recovery `--e6d-contained-replacement compromise` | integrated                 |
| Test 54                      | class-unverified-_, lp-int-_, ee-false-c1/c2/c3, hold-forever                                     | session + integrated       |
| T-R2-01-5, T-R2-01-7         | recovery smoke `--e6d-contained-replacement inherit                                               | compromise` (OpenCV build) | integrated |
| Test 61 (six positions)      | lp-int-before-p1, -after-p1, -after-snapshot, -after-serialize, -after-p2, -after-flush           | integrated                 |
| T-F05-3, T-F02-3, Pose stall | startup-order, pose-stall (synthetic capture)                                                     | integrated                 |
| T-R2-04-2 … -6               | completion-not-termination, deadline-_, join-error, ee-false-_, late-classification               | integrated                 |
| EE linearization             | ee-admission (2000+ concurrent launches), late-classification                                     | component                  |

E6-D-R1 adds:

| Obligation                                | Cases                                                                                                                                                                     | Level      |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| F01: clean EOF is not verification        | class-ready-eof-no-ready, class-ready-verified, class-ready-fail-released, class-ready-fail-unresolved, class-ready-fail-unknown (Linux)                                  | session    |
| F01: pre-READY descriptor failure (Linux) | class-descriptor-unverified                                                                                                                                               | session    |
| F01: EE closed while unclassified (Linux) | class-ready-pending-admission                                                                                                                                             | session    |
| F01: initial Face, Pose, replacement      | face-start-compromise, face-ready-unresolved, pose-ready-unresolved, replacement-ready-unresolved                                                                         | integrated |
| F01: directly retained child (Linux)      | face-retained-compromise                                                                                                                                                  | integrated |
| F02: T0 at the first end observation      | t0-stop, t0-capture-failure, t0-camera-start-failure, t0-integrity (the injected clock passes the whole budget between observation and shutdown entry; C1 must fast-exit) | integrated |
| R2: READY-wait exception (session)        | class-ready-exception-released, class-ready-exception-unresolved (Linux)                                                                                                  | session    |
| R2: Face / Pose start exception           | face-start-exception-ordinary, face-start-exception-compromise (Linux), pose-start-exception-ordinary, pose-start-exception-compromise (Linux)                            | integrated |
| R2: #589 replacement exception            | recovery smoke `--e6d-contained-replacement exception` (OpenCV build)                                                                                                     | integrated |

On Windows the READY-failure cases assert the Windows rule (`Verified` before READY, ordinary failure, `P` intact); the Linux-only cases report not-applicable there and are qualified in Linux CI.

`class-unverified-unknown` runs on Linux only (POSIX registry-transfer fault). Structural checks MS01–MS10 cover startup order, the LP-INT cycle, the shutdown checkpoints and single deadline, EE-gated exits and the hold, no new thread or I/O, the latch store and witness release sites, classification evidence, replacement policy inheritance, seam scope, and CI wiring. Negative controls MR01–MR18 run on isolated copies and must be detected by their intended assertion. `tools/check-multi-region-activation.mjs` adds MA-S01–MA-S06 (empty set, denying host evidence, gate first, no production seam, no shell wiring, v1 only / undocumented flag), MA01–MA06 negative controls, and the production-binary AL-0 run.

E6-D-R1 additions:

- MS03 now requires T0 from `observeEnd()` before every diagnostic. MS06 requires the R1 unverified-child hook before both transfer sites. MS07 requires both pre-READY failure paths to be unverified. The new MS11 requires affirmative verification only: the Windows affirmation after `IsProcessInJob`, the POSIX pending path through READY, the exceptional-exit classification, and the direct-owner cleanup before the Face hold. MS10 requires every control in CI, the sanitizer runtime controls, and no job-wide thread-leak suppression.
- Negative controls:
  - MR19: premature `Verified`.
  - MR20: premature exit admission.
  - MR21: T0 reset at shutdown entry.
  - MR22: hold without the direct owner's cleanup.
  - MR23: verified pre-READY descriptor failure.

  MR19, MR20, MR22, and MR23 are Linux-only by design; on Windows they are detected structurally and reported NOT RUN at runtime.

- The activation checker adds MA-S07 (the value-option table equals the parser grammar), value-position runtime vectors, genuine, repeated, and malformed request vectors, and the MA07 lexical-scan control. Each value-position vector must produce output identical to the same vector with a neutral value in that position.
- E6-D-R2 additions:
  - Test-only seams: `test_seam::setNextReadyWaitException(lane)` throws at the READY wait, and `test_seam::setUnverifiedClassificationHook` observes the start of an unverified classification. Through the hook, the cases assert that the launch is still in flight and EE is false while the exceptional exit's classification runs.
  - MS12 requires the Face start only inside the coordinator's catch, the rethrow only after admission, and a classification-based Pose catch.
  - Negative controls:
    - MR24: a bypassing Face start exception.
    - MR25: an unconditional `OrdinaryFailure` in the Pose catch.
    - MR26: an exceptional exit leaving flight before its classification.

    MR25 and MR26 are Linux-only.

  - The E5 `publication-expiry` and `exchange-failure-pending` fixtures wait (bounded) for an idle worker in `take()` before each offer they require to be accepted. A non-blocking offer that meets the worker holding the mailbox mutex inside `take()` is a valid `SkippedContention`. Each such offer's actual gate decision and mailbox outcome is reported. Linux TSan repeats both cases 100 times.

- Sanitizers: the Linux job first proves each runtime active with a known violation built with the coordinator's exact flags, recognized by its expected diagnostic. The violations are a TSan data race, a TSan thread leak under the case `TSAN_OPTIONS`, an ASan heap use-after-free, and a UBSan signed overflow. The instrumented smoke then runs every applicable case. `report_thread_leaks=0` is set only in the child environment of the 13 enumerated fast-exit cases (the oracle checks the set equals the fast-exit cases). It suppresses every thread-leak report within such a case, not only the intended unjoined Pose thread. It never suppresses data-race, memory, or UB reports, and normal-termination cases keep thread-leak detection. Fast exit and the owned lifecycle keep their independent event-stream assertions.

The S11, WS07, CS05, PW01/PW04, region-model, Pose-envelope, and frame-bridge guards were widened only to name the coordinator files and targets; `lvk-tracker-core` may compile the worker and `region_fusion.cpp` only together with `multi_region_coordinator.cpp`, and `main.cpp` may name the Pose route factory only once, inside `runDevMultiRegion`.

### 19.5 Not established here

- Real webcam / OpenCV camera loop, actual MediaPipe Pose, OBS, Electron GUI, and hardware were not exercised by E6-D qualification (synthetic helper and synthetic capture only).
- Supported-platform activation, the G-L1 prerequisite predicate, and AG-C(p): E6-Q. The Windows client admission predicate and the Windows AG-Q evidence pipeline: E6-QW-A and E6-QW-B1 (section 20), still AL-0.
- Public v2 output and renderer consumption: E7a–E7c.
- Existing residuals (R2-R1, OD-E0b-R2-C-01, OD-E0b-R-01, G-L1 limits, R-D2-1 under OD-D11 Option C) are unchanged. The E6-D-R1 Linux READY-based classification is qualified on the CI reference libc only; G-L1 is not established beyond it, and R-D2-1 is not accepted here.
- OD-E0b-R2-C-01 reassessment: E6-D adds ownership transitions (witness attachment, registry-confirmed witness release, and READY-failure resolution inside `start()`), so the §15.3 trigger "E5/E6 integration introduces new ownership transitions" applies. E6-D-R2 records evidence only. The reassessment and any change to the acceptance remain owner decisions; the decision text in §15.3 is unchanged.

## 20. Windows activation qualification evidence (v0.16.0 E6-QW-A / E6-QW-B1, AL-0)

Section 20.12 enables an experimental Windows development route separately from this qualification evidence. Where sections 20–20.11 say that production rejects every multi-region request or never evaluates the prerequisite, section 20.12 applies instead.

Status: AL-0. `kMultiRegionQualifiedPlatforms` stays empty, so `--dev-multi-region` still writes the fixed OD-17(b) line and exits 1 on every host. E6-QW-A adds the Windows runtime prerequisite predicate, the missing integrated lifecycle cases, and the AG-Q(win) evidence pipeline. It does not activate Windows (AL-1), does not change MotionFrame, the helper protocol, the Job mechanism, or ownership, and accepts no residual risk. E6-QW-B1 revises the prerequisite to the Windows 11 25H2 x64 client policy and validates the activation profiles from observed evidence (N01, section 20.6).

### 20.1 Windows runtime prerequisite

`windows_multi_region_prerequisite.{h,cpp}` is a pure predicate over two compile-time capabilities (an x64 build, the SDK's `PROC_THREAD_ATTRIBUTE_JOB_LIST`) and one observation of `ntdll.dll!RtlGetVersion`.

- Resolution: `GetModuleHandleW(L"ntdll.dll")` (the already loaded module, never loaded by name or path) and `GetProcAddress`.
- Query: a zero-initialized `RTL_OSVERSIONINFOEXW` with `dwOSVersionInfoSize` set.
- Admission: an x64 build on `VER_NT_WORKSTATION`, version exactly 10.0, build 26200 (Windows 11 25H2) or later.
- Decision order: x64 build → SDK `PROC_THREAD_ATTRIBUTE_JOB_LIST` capability → API resolved → successful status → `VER_PLATFORM_WIN32_NT` → not a server → not a domain controller → known product type → nonzero build → exactly 10.0 → build floor. Servers and domain controllers are rejected at every build.
- Admission is not product support. A later client build is admitted at run time, but the formally qualified product is only the configuration with recorded evidence: initially Windows 11 25H2 x64 Home / Pro, build 26200. Windows Server is a hosted CI environment, not a supported production host.
- No marketing-name branching, no `GetVersionEx` / `VerifyVersionInfo` / manifest fallback, and no environment, file, registry, or remote override.

`multiRegionQualificationForHost()` sets `platformPrerequisiteMet = platformQualified && hostRuntimePrerequisiteMet(host)`. The predicate is therefore evaluated only for a host in the compiled set. At AL-0 it is never evaluated in production and the route stays denied. Linux (G-L1) and other platforms remain unimplemented and denied. A met prerequisite is not containment evidence.

`lvk-windows-prerequisite-smoke` (Windows, test seam) covers:

| Case | Evidence              | Content                                                                                |
| ---- | --------------------- | -------------------------------------------------------------------------------------- |
| P01  | synthetic vector      | the EX structure is zeroed and sized                                                   |
| P02  | synthetic vector      | missing API, failed status, not queried                                                |
| P03  | synthetic vector      | 26199 / 26200 / 26201, other versions, and servers and domain controllers at any build |
| P04  | synthetic vector      | unknown product types, non-NT platforms, missing SDK capability, non-x64 build         |
| P05  | actual OS observation | the production entry equals the predicate of the actual observation                    |
| P06  | actual OS observation | the runner's version, build, product type, and verdict                                 |
| P07  | actual compat probe   | a child under `__COMPAT_LAYER=WIN7RTM`; its observation and verdict are recorded       |
| P08  | actual manifest probe | embedded manifest, `supportedOS` entries, and the legacy `GetVersionExW` contrast      |

Compatibility mode: on the development host (Windows 11, 10.0.26300, workstation) the WIN7RTM child observed 6.1.7600 through `RtlGetVersion`. The predicate rejected it (`unsupported-version`). `RtlGetVersion` is therefore not immune to compatibility layers, and the predicate fails closed under them. No immunity is claimed.

### 20.2 Integrated lifecycle cases

| Requirement  | Case                                                                                     | Level              |
| ------------ | ---------------------------------------------------------------------------------------- | ------------------ |
| T-R2-01-4    | coordinator smoke `pose-not-in-job` (Windows)                                            | integrated         |
| T-R2-01-5    | recovery smoke `--windows-e6q t-r2-01-5` (OpenCV build)                                  | integrated harness |
| T-R2-01-7    | recovery smoke `--windows-e6q t-r2-01-7`                                                 | integrated         |
| D-R2 test 53 | recovery smoke `--windows-e6q test-53` (no prior Pose latch, controlled delayed release) | integrated         |
| D-R2 test 54 | recovery smoke `--windows-e6q test-54` (prior ordinary Pose latch)                       | integrated         |

- `pose-not-in-job`: the Pose `IsProcessInJob` seam reports not-in-job and the release is confirmed exactly. The result is an ordinary Pose failure at C0. Face continues with every line written, `P` stays intact, the established decision is unchanged, and there is no uncontained launch.
- `t-r2-01-5`: an owned parent runs a contained Face backend inside a harness Job. Gen-1 reaches ResultTimeout, and the single #589 replacement starts a gen-2 child that blocks natively (READY, then no stdin reads). The parent reports exact Job membership. The harness holds exact process handles (pid, then harness-Job membership confirmation; no process-name search). It confirms gen-2 is alive, then terminates the parent. One absolute 2000 ms deadline starts immediately before the request and covers the parent, gen-2, and gen-1. Cleanup is verified separately by terminating the harness Job and observing zero active processes.
- `t-r2-01-7`: a `JobListFailure` is armed on the replacement launch. Expected outcomes:
  - no `CreateProcess` attempt and no launch without JOB_LIST;
  - the existing `confirmed-release` and `recovery failed (category=launch-failure)` lines;
  - Face `Lost`;
  - the budget is spent exactly once (`FailedBeforeChild`, no second attempt);
  - the retained policy is unchanged and `P` stays intact.

  A READY failure is not a substitute (MA-S09). W12 is unchanged.

- Tests 53 and 54: the real `FrameHelperTrackingBackend` runs as the coordinator's Face lane, with the real E5 worker and a self-exec synthetic Pose child. Frames are OpenCV-prepared. Gen-1 ResultTimeout occurs at frame 5. At frame 6 the replacement's verification fails (not-in-job) with an unconfirmed release.
  - `P` is stored before the transfer and frame 6 is suppressed at P1.
  - C0–C3 run in order, and the hold is entered after C3.
  - Exit admission is denied on every hold slice until the controlled release at slice 10, which is confirmed exactly (compromised = released = 1, pending 0).
  - The exit status is 1 and no exception escapes. The earlier v1 lines are complete.
  - Test 54 first establishes the ordinary Pose latch (the Pose child exits before READY).

  Tests 52 and 61 are unchanged.

### 20.3 AG-Q(win) evidence

`tools/ag-q-windows-manifest.json` is hand-authored. It lists every Windows requirement (W01–W14, DV01–DV12, C01–C12, E2, E5 and T-R2-05-1..7, E6-D, T-R2-01-1..8, T-R2-02-1, C-N01/C-N03/C-N04, D-R2 tests 50/52–54/61/64, C0–C4, prerequisite and nested-host evidence, flag-off differential and v1 golden). For each requirement it names the producer job, suite, case, and expected evidence type. It is never generated from emitted test IDs.

Producer jobs wrap each qualification command with `--ag-q-exec`. Each record carries:

- platform, profile, and OS build;
- SHA, tree, run ID, attempt, and job;
- suite, case, result, and evidence type. The evidence type is taken from the producer's own label where it prints one, and simulated rows are labeled synthetic.

The Windows leg packs its records into a job output. The `ag-q-windows-evidence` job (`needs` all producers, `if: always()`) unpacks them and validates them. It rejects evidence that is:

- missing, unexpected, duplicated, skipped, or failed;
- from a cancelled or missing producer;
- stale (SHA), or mismatched in tree, run, attempt, profile, job, or platform;
- falsely classified (for example, a synthetic vector labeled as an OS observation).

It reports two states:

1. AL-0 infrastructure: `VALIDATED` or `FAILED`. The job fails on `FAILED`.
2. Full activation qualification: `QUALIFIED` or `BLOCKED`. It stays `BLOCKED` while any activation requirement of section 20.6 is not PASS or R-D2-1 is unresolved. GitHub-hosted `windows-latest` is none of its profiles.

Test 64: a non-empty qualified set without `QUALIFIED` fails the checker. `--ag-q-self-test` drives synthetic vectors (V00–V83) through the same aggregation, each rejected with its intended reason code. V83 also fails when the Pose lane worker, coordinator, or activation checker declares a literal case name that the manifest lacks.

### 20.4 Checks and negative controls

- `tools/check-multi-region-activation.mjs`:
  - MA-S02: the qualification evaluates the prerequisite only inside the compiled set.
  - MA-S08: the pinned predicate, resolution, structure, client policy, seam scope, and callers.
  - MA-S09: the four integrated cases and their intended assertions.
  - MA-S10: AG-Q CI wiring.
- Negative controls run on isolated copies and must be detected by their intended assertion:
  - MA01, MA02, MA05, MA06: unauthorized activation, prerequisite bypass, seam leakage, helper or camera before qualification.
  - MA08–MA10: always-true entry, override input, prerequisite seam leakage.
  - MA11–MA14: missing JobListFailure case, READY failure substitution, parent kill before gen-2, missing exact release evidence.
  - MA15: missing producer job.
  - MA16: v2 or private-field leakage.
  - MP01–MP04 (runtime, prerequisite smoke): always-true predicate, below-minimum accepted, API lookup failure accepted, unknown product type accepted.
  - MP05–MP09 (runtime, prerequisite smoke): server or domain controller above the floor accepted, newer major accepted, the floor itself rejected, non-x64 build accepted.
  - MN01–MN06 (evaluator self-test): the N01 false positives of section 20.6.
  - MR04, MR07, MR08, MR14 (runtime, `test-53`): premature `P`, transfer as release, premature EE, hold exit.
  - AG-Q record faults: the self-test vectors.
- Guards widened only to name the OpenCV recovery smoke target for the integrated cases: PW01/PW04, the region model, and the Pose envelope. The guard checks themselves are unchanged.

### 20.5 E6-QW-A-R2: evidence transport integrity and the v1 golden

F01, the AG-Q evidence transport, fails closed end to end:

- `--ag-q-pack` rejects any malformed or non-object row, a missing directory, or an empty one. It writes no output line and fails the step, so the producer job cannot succeed. Rows are never dropped.
- `--ag-q-unpack-needs` writes every decoded row exactly as received. An output that is not strict base64 or not a complete gzip stream is listed in `transport.json`.
- `--ag-q` rejects:
  - listed outputs (`transport-malformed`);
  - a missing `transport.json` when a needs context is present;
  - malformed rows (`malformed`).
- `--ag-q-self-test` runs the real pack, unpack, and aggregate CLI in temporary directories (`ag-q-transport` T01–T09):
  - a valid round trip;
  - malformed-row and malformed-only producers;
  - damaged packed output;
  - a decoded malformed row;
  - missing output and missing directory;
  - duplicate and stale rows;
  - a failed producer.

F02, the MotionFrame v1 golden:

- FLAG-OFF and V1-GOLDEN are independent obligations. FLAG-OFF is only the baseline/candidate differential. V1-GOLDEN is only the `v1-golden` suite. The aggregation rejects a manifest that lets either satisfy the other.
- `lvk-tracking-backend-result-timeout-recovery-smoke --windows-e6q-golden` runs each case in its own process. Each case runs two arm processes and compares their raw stdout bytes:
  - Face-only: `main.cpp`'s frame-helper loop (prepare, track, `writeMotionFrameJson(std::cout)`, flush), uncontained.
  - Multi-region: `runMultiRegionCoordinator` under a Contained decision, with the same `MediaPipeFaceLandmarkerHelperTrackingBackend` configuration authorized by the decision, the production capture owner (`createPreparedCoordinatorCapture`), the real E5 Pose worker, and `std::cout`.
- Both arms read the same deterministic camera:
  - BGR24 pixels, timestamps `5000000 + 16 * i`, 30 frames at 50 ms pacing;
  - the same self-exec Face child, whose results depend only on the frame position and the payload checksum (one lost frame).
- Cases:
  - `golden-pose-available`;
  - `golden-pose-ordinary-failure` (the Pose child exits before READY);
  - `golden-pose-varying` (Pose observations differ per request while the Face inputs stay identical).
- Assertions (stderr IDs): G-RUN, G-COUNT, G-ORDER, G-COMPLETE, G-V1, G-PRIVATE, G-FACE, G-POSE, G-BYTES. Nothing is normalized; timestamps are controlled at the camera.
- Scope: the production multi-region route exists only with OpenCV (`runDevMultiRegion` refuses without it). The golden runs in the OpenCV build. An OpenCV-off build is not applicable, never passed (MA-S11, requirement V1-GOLDEN-SCOPE).
- Containment compromise is outside golden equivalence. LP-INT suppression keeps its own tests.

Negative controls added:

- MA17 (byte comparison weakened) and MA18 (OpenCV-off route no longer refuses): MA-S11.
- MG01–MG04 (coordinator copy publishes a changed v1 value, a private `upperBody` field, swapped frames, or a dropped frame): detected by G-BYTES, G-PRIVATE, G-ORDER, and G-COUNT in `golden-pose-available`.
- MT01 (the original malformed-row discard in pack) and MT02 (an undecodable output silently dropped by unpack): the copy's own self-test fails T02 (with T03) or T04, and nothing else.
- AG-Q self-test V28–V30: missing golden evidence, flag-off evidence reused as golden (manifest), and differential evidence labeled as golden.

### 20.6 E6-QW-B1: client activation evidence (N01)

Before E6-QW-B1 the activation evaluator checked pass tokens and a numeric build range. It ignored the product type, the observed verdict, the producer's status, extra cases, and `#exit`; a non-numeric build passed the range; and an empty profile set passed vacuously. A hosted Windows Server run could therefore satisfy a client profile.

| Requirement               | Profile          | Required operating system                              | Verdict                |
| ------------------------- | ---------------- | ------------------------------------------------------ | ---------------------- |
| ACT-WIN11-CLIENT          | `win11-client`   | Windows 11 25H2 x64 Home / Pro, exactly build 26200    | `met`                  |
| ACT-PREDECESSOR-REJECTION | `predecessor-os` | Windows 11 24H2 x64 workstation, exactly build 26100   | `below-client-minimum` |
| ACT-MANIFEST-COMPAT-MIN   | `win11-client`   | the same client, with an effective compatibility layer | `met`                  |

A requirement is PASS only when:

- the profile's own producer job succeeded, and every record comes from it and carries this candidate's SHA, tree, run, and attempt;
- the records are exactly the expected suites, cases, evidence types, and `#exit` rows;
- the P05–P08 observations, carried verbatim in the records, are well formed, mutually consistent, and from a successful direct `RtlGetVersion` query;
- product type, edition, version, architecture, and verdict match the profile. Numbers are strict decimal integers, and the build is exact: 26300, or any other later build, is admitted but is not 26200 evidence.

The evaluator pins these requirements independently of the manifest, so an empty, extra, or weakened declaration fails AL-0 validation. The hosted observation is pinned as a rejected Windows Server. An owner decision counts as resolved only with a reference.

The producer jobs do not exist: no client runner is provisioned. Until then the three requirements are NOT RUN and activation is BLOCKED. The E6-QW-A profiles (Windows 10 10240, Server 2016, a predecessor below 10240, and the former minimum-OS probes) were never run; the manifest keeps them as deferred, NOT RUN, with reasons.

Daily CI runs the prerequisite smoke and `--ag-q-self-test` as regression checks only. Evidence is collected only by the manually dispatched Native CI.

Negative controls: MN01 (server as client), MN02 (verdict ignored), MN03 (producer status ignored), MN04 (unexpected case ignored), MN05 (non-decimal number accepted), MN06 (ineffective compatibility layer accepted).

### 20.7 E6-QW-B2-R1: external per-session Job ownership (test-only)

Status: AL-0, test-only. `lvk-helper-windows-external-job-smoke` (Windows only; `helper_windows_external_job_smoke.cpp`) qualifies a candidate external owner for R-D2-1 with a test owner process. It reuses the E0c-W smoke harness by inclusion and changes no production target, Native Core inner Job ownership, `P`, LP-INT, EE, the cleanup registry, the shutdown deadlines, the AL-0 rejection, or MotionFrame v1. It does not resolve R-D2-1 and does not supersede OD-D11 Option C.

The candidate mechanism, as exercised by the test owner:

- One private outer Job per session: unnamed, with a non-inheritable handle held only by the owner, and limits read back as exactly `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` (no breakaway).
- The owner is never a member of the outer Job.
- The tracker is created `CREATE_SUSPENDED` with `PROC_THREAD_ATTRIBUTE_JOB_LIST` {outer} and an exact `HANDLE_LIST`. `IsProcessInJob` must affirm membership before `ResumeThread`. Otherwise the tracker is terminated unresumed through its exact handle.
- A session end is resolved only by confirmed exact-handle exit of the tracker (and of any helper handle the owner holds) and a confirmed drain (a successful outer accounting query reporting zero active processes).
- A new session (new outer Job) is admitted only after a resolved end. There is no weaker retry, alternate parent, breakaway, or pid-based termination.

| Case                                                    | Evidence                                                                                                                                                                                                                                                                                        |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| B2: admission, nested membership, normal teardown (s1)  | flags read back exactly; owner outside; resume count 1; outer list exactly {tracker, helper}; helper verified in the inner Job; confirmed exit and drain                                                                                                                                        |
| B2: refused admission (s2: not-member, query-failure)   | never resumed, no output, exit `0xB2` seen by the driver's exact handle, no helper                                                                                                                                                                                                              |
| B2: owner termination (s3), next session (s4)           | tracker and helper exits by exact handles and an empty harness Job within 2000 ms; the next outer Job holds only its own two processes                                                                                                                                                          |
| B2 negative control (s5)                                | without `KILL_ON_JOB_CLOSE` tracker and helper survive the owner beyond 2000 ms                                                                                                                                                                                                                 |
| Outer-only helper, tracker terminated, owner alive (r1) | test-only legacy (`None`) helper after the inner holder is prepared: outer member, inner accounting query succeeds with zero members; survives the tracker; restart refused (`drain-unconfirmed`); `TerminateJobObject(outer)` ends it with exit `0xB3` within 2000 ms; restart then admitted   |
| Inner helper, tracker terminated (r2)                   | the inner helper ends with its tracker; the owner confirms exit and drain without terminating anything                                                                                                                                                                                          |
| Owner termination at checkpoints (r3)                   | after inner Job setup before launch, Face READY wait, after Face READY, upper-body READY wait: tracker and every helper exit within 2000 ms; harness Job empty                                                                                                                                  |
| Refused restart (r4)                                    | injected unconfirmed termination (wait without `SYNCHRONIZE`) or unconfirmed drain (query without `JOB_OBJECT_QUERY`): end unresolved, outer Job kept, restart refused with no new process; a refused admission whose termination is unconfirmed refuses restart, and a confirmed one admits it |
| Owner profile                                           | every admission reports the observed profile (`nested`: the owner is in a job; `job-free`: in none). The job-free case runs only when the smoke itself is in no job; otherwise it reports `result=not-run`                                                                                      |

Daily CI runs `--case external-owner --iterations 3` on its Windows Server runner as regression only. It is neither Windows client qualification evidence nor AG-Q(win) evidence. Processes ended by `KILL_ON_JOB_CLOSE` were observed with exit code 0, so an exit code alone never attributes a termination. Attribution comes from exact handles, timing, and the controls.

### 20.8 Not established here

- Actual camera, MediaPipe, OBS, Electron GUI, and hardware: not exercised.
- E6-QW-B2-R1: a job-free owner profile, a Windows 11 25H2 client (build 26200), and R-D2-1 resolution: not established. The Electron owner adapter exists dormant at AL-0 (section 20.9); its own gaps are listed there.
- A Windows 11 25H2 client (build 26200), the Windows 11 24H2 rejection, and the minimum-client manifest and compat probes: NOT RUN. Activation qualification is BLOCKED.
- R-D2-1 (OD-D11 Option C) remains an owner decision. OD-E0b-R2-C-01 is unchanged (AL-0 only). AL-1 requires a separate owner decision.

### 20.9 E6-QW-B3: Electron external Job owner adapter (AL-0)

Status: AL-0, dormant. The Electron main process can own the outer Job of section 20.7 through a small Windows Node-API adapter, and `NativePipelineManager` can drive such a contained session. Nothing activates it: there is no production caller, no IPC/preload/renderer/settings/environment entry, and no fallback from a refused contained launch to `spawn()`. The legacy Face-only route, the capabilities probe, Native Core (inner Job, helpers, cleanup registry, `P`, EE, deadlines), OD-D11 Option C, the empty qualified-platform set, and MotionFrame v1 are unchanged. R-D2-1 is not resolved.

Components:

- `apps/desktop/native/windows-job-owner/` (CMake, MSVC `/W4 /WX`, static CRT): the targets `lvk_windows_job_owner` (production) and `lvk_windows_job_owner_test_seam` (the same source with `LVK_WINDOWS_JOB_OWNER_TEST_SEAM=1`). The Node-API C ABI subset is declared in `node_api_abi.h` and resolved from the host executable at load. There are no Node headers, import library, download, or dependency. Build with `pnpm build:electron-windows-job-owner`. `node_api_abi_check.cpp` verifies that subset against official headers (see Resource integrity below); it is built only on request and never ships.
- `apps/desktop/src/main/containedTrackerSession.ts`: the flavor-checked loader (`process.dlopen`; a test-seam build is never accepted as production), `ContainedTrackerProcess`, and `WindowsContainedTrackerLauncher`.
- `nativePipeline.ts`: the narrow `TrackerProcessHandle` type, an optional constructor launcher (none in `index.ts`), and `startContainedTracker()`. The contained module is a type-only import, so the production main bundle and its require set are unchanged.

Admission (`createSession` then `resume`; each refusal is a fixed stage label):

1. The owner profile must be verified (E6-QW-B5 host policy P1, see "E6-QW-B5: Host Job compatibility" below): a job-free owner, or a nested owner whose immediate Job is readable and has no UI restriction (`SILENT_BREAKAWAY_OK` is admitted since E6-QW-B6, see "E6-QW-B6: nested-silent compatibility" below). Otherwise the stage is `owner-profile-unverified` or `host-policy-unsupported`. Before E6-QW-B5 the owner had to be job-free, and a nested owner was refused with `owner-in-job`, which is no longer emitted.
2. One unnamed Job per session, created with a non-inheritable handle. Its limits are set and read back as exactly `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, and the owner is verified not to be a member.
3. `CreateProcessW` with `CREATE_SUSPENDED`, `CREATE_NO_WINDOW` (E6-QW-B4-R2, section 20.10), `STARTUPINFOEXW`, `JOB_LIST {outer}`, and a `HANDLE_LIST` of exactly the three stdio child ends. The pipes are created non-inheritable, and only the child ends are made inheritable. Executable and cwd must be absolute. argv is quoted with the libuv/MSVCRT rule. The environment is either inherited (as `spawn()` does without `env`) or a sorted block with keys validated. stdout and stderr stay separate.
4. Before the tracker runs: `IsProcessInJob(tracker, outer)` must be true and the outer process list must be exactly `{tracker}` (E6-QW-B5: the common ownership verifier P4, which also checks the outer Job handle, its limits and UI restrictions, the owner's exclusion, and that the tracker is live).
5. Observation exists before resume: two reader threads, an exit waiter, and one thread-safe function for wake-ups. Its rings, scratch chunks, and thread-safe function are created before the tracker. The manager commits generation ownership, handlers, and readers between `prepare()` and `resume()`.
6. `resume()` runs exactly once and requires a previous suspend count of 1. E6-QW-B5: it first passes the final barrier P5 (intact observers, the host policy again, and the ownership verifier again), for every launch, with or without an admission capability.

Any refusal after the child exists terminates it unresumed through its exact handle. Its end is then confirmed like any other, and it stays owned until then. Every API result and handle is checked.

Lifecycle:

- `ContainedTrackerProcess` `exit` and a non-null `exitCode`/`signalCode` mean released ownership. Release requires the exact tracker handle signaled and a successful outer accounting query reporting zero active processes. The owner retains no other process handle. The tracker's exit alone is only `tracker-exit`: the manager retires the run and its bridge and moves the session to its unresolved set.
- `kill('SIGTERM')` terminates the exact tracker. `kill('SIGKILL')` (the manager's existing escalation after `FORCE_KILL_TIMEOUT_MS`, and quit cleanup) calls `TerminateJobObject` and keeps the Job until confirmation. A tracker exit that does not drain within 250 ms is always force-cleaned. Bounds: 1500 ms for the tracker, 2000 ms after force cleanup.
- An unconfirmed end keeps the session, its tracker handle, and its outer Job, and refuses restart. A zero-wait observation every 1000 ms can release it later. There is no new launch and no automatic restart.
- Waits run in Node-API async work or on owned threads, never on the main event loop.
- Closing the last Job handle (owner death or an unreleased, garbage-collected session) is only the kernel backstop of `KILL_ON_JOB_CLOSE`.
- No Job or process handle value reaches JavaScript. Sessions are opaque externals.

Resource integrity (E6-QW-B3-R1):

- Bounded output (F01):
  - stdout and stderr are pulled. Each stream has a fixed 1 MiB ring (`outputBufferCapacity`).
  - A reader thread reads only into free ring space. A paused consumer therefore stops the reads and, through the full 64 KiB pipe, blocks the tracker's writes. Nothing is dropped from an active stream.
  - `readOutput(session, stream, maxBytes)` hands bytes to JavaScript only on request. The `ContainedTrackerProcess` Readables (`highWaterMark` 64 KiB) call it only while `push()` accepts more.
  - When the manager retires a run (`retireCurrentRun`: stop, unexpected exit, failed start), it calls `retireOutput()`. Buffered output is then discarded and the readers drain and discard until EOF, so a retired consumer never blocks the tracker.
  - Termination observation shares no queue with output.
- Node-API lifetime (F02, R2):
  - One thread-safe function per session carries only coalesced wake-ups: at most one queued call and no payload. `max_queue_size` is 0 and calls are non-blocking, so no thread ever waits inside Node-API.
  - Ownership follows the documented acquisition and release contract:
    - The function is created with one reference per observer thread (`initial_thread_count` 3: stdout reader, stderr reader, exit waiter).
    - The creating JavaScript thread holds each reference until its thread starts, and releases any never handed over (a refused admission, or a partial observer start).
    - Each thread calls the function only through its own reference and releases it exactly once when it finishes. The last observer reports `observers-done` first.
    - Calls and releases happen under the session's observation lock, which the function's finalizer also takes.
  - A call that returns `napi_closing` consumed its caller's reference. That thread never touches the function again, and no thread calls it after that. After the finalizer (which runs before Node frees the function, also at environment teardown) nothing touches it at all. The function ends when its last reference is released, independently of `confirmEnd`.
  - A dropped session (garbage collection or environment teardown) retires its output, so parked readers drain to EOF and release their references.
  - The Node-API function table is resolved once per process by a thread-safe block-scope static and is immutable afterwards. Concurrent or later registrations (workers, other environments) read the same table, and none rewrites one that observer threads use.
- Admission publication (F03):
  - The result object, the session external, the observation, and the event function are created before the tracker.
  - If publishing an admitted session still fails, the adapter terminates the exact tracker and retains the session process-wide. It throws `ERR_LVK_JOB_OWNER_PUBLICATION`, which the launcher reports as stage `publication-failed` with a session-less handle. The manager retains that handle like any refused session.
  - Every later admission is refused with `unpublished-unresolved` until `sweepUnpublished()` (non-blocking, also run at each admission) confirms the exact tracker's exit and zero active outer processes. Closing the Job is never that confirmation.
- ABI verification: dynamic resolution is retained because the declared subset matches the official headers of every supported runtime. On x64, Electron 39.8.10's headers are byte-identical to Node.js 22.22.1's; Node.js 24.16.0 was also checked. To reproduce:
  1. Download `node-v<version>-headers.tar.gz` and its `SHASUMS256.txt`. Node.js uses `https://nodejs.org/dist/v<version>/` and Electron uses `https://artifacts.electronjs.org/headers/dist/v<version>/`.
  2. Verify the SHA-256 checksum and extract the archive outside the repository.
  3. Configure a fresh build directory with `cmake -S apps/desktop/native/windows-job-owner -B <new dir> -DLVK_NODE_API_HEADERS_DIR=<extracted>/include/node`.
  4. Run `cmake --build <new dir> --config Release --target lvk_node_api_abi_check`.

  The check `static_assert`s:
  - every resolved function's exact type, including `__cdecl`, after mapping the opaque types;
  - the five callback types and the two entry points (`napi_register_module_v1`, `node_api_module_get_api_version_v1`, `NAPI_MODULE_VERSION` 1);
  - the layout and value of every enum constant used;
  - availability at `NAPI_VERSION` 8 with no experimental API.

  Negative controls fail as intended: a changed parameter type, a changed `napi_closing` value, a module version of 7, and a function that exists only at version 9. Neither the build nor CI downloads anything.

Qualification (`tools/check-electron-windows-external-job-ownership.mjs`, synthetic Node.js tracker/helper fixtures, fixed-token output):

| Group                                        | Cases                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A: adapter                                   | O01 (E6-QW-B5) the ambient owner: the production adapter follows the observed host policy, recorded separately; when it is unsupported every other group runs again inside a disposable ordinary laboratory Host Job; A01 load, flavors, no seam exports in production; A02 owner profile and host-policy decision; A03 (E6-QW-B5) the production adapter follows the host policy: admitted with exact facts, resumed once, released after a confirmed exit and drain, or refused with exactly the observed stage and no child; A04 production refuses seam plans; A05 (E6-QW-B5) the obsolete `allowNestedOwner` input is refused (`invalid-plan` in the seam, `seam-unavailable` in production, no creation); A06 invalid plans; A07 admission facts (flags exactly `0x2000`, no breakaway, non-inheritable, owner outside, outer = {tracker}, no output before resume, previous count 1, resume once, argv/cwd/env preserved, stdout/stderr separate, Job closed after release); A08 inherited environment; A09 `not-member` / `query-failure` refusals; A10 previous count 2 refused; A11 bounded wait off the event loop; A12 tracker exit with a surviving outer-only helper is not a release, `TerminateJobObject` ends it; A13 `termination-unconfirmed` / `drain-unconfirmed` keep ownership; A14 owner termination ends the tracker and an outer-only helper (exact handles, pid plus creation time); A15 paused consumer: 1 MiB bound held, writer blocked, exit still observed, retirement drains and closes; A16 retired consumer: discarded, writer advances; A17 60000 sequenced lines exact through pauses; A18 normal release ends the reference and the owner exits by itself; A19 partial observer startup (`observer-partial`); A20 `napi_closing` consumes the probe's reference and the next call is skipped, the function is finalized while all three observers hold references, and they then end without calling or releasing it; A21 owner `process.exit(0)` with congested output; A22 worker environment teardown with congested output; A23 publication failure retained and admission refused until confirmed; A24 8 workers register the module at once (twice each) while a session's observers are active: table resolved once, stream exact, references released; (E6-QW-B5) A25 P1/P2 faults refused before any `CreateProcessW`; A26 final-barrier faults (host policy, profile, membership, limits, tracker not live) refused before the signal and the resume, never ran, released; A27 a failed `ResumeThread` (`resume-failed`) force-ends the outer Job; A28 cancellation before resume; A29 creation failure without a returned process: not retained when the outer Job is confirmed empty, outer-only retention otherwise; A30 `abandonSession` |
| B: session and manager (electron-vite build) | B01 loader flavors; B02 AL-0 refusal without a launcher (no spawn, no bridge); B03 production launcher, no fallback; B04 framing, stderr, stop, release, restart; B05 crash with a surviving helper (restart refused until release); B06 unconfirmed end refuses restart until a later confirmed release; B08 stale `tracker-exit`, `exit`, and bridge error after a replacement; B09 refused admissions owned until confirmed; B10 quit cleanup; B11 Readable backpressure (paused Readable bounded, resumed flow continues); B12 a retired run retires its output (stop and unexpected exit); B13 `publication-failed` retained, restarts refused until confirmed; (E6-QW-B5) B03 the production launcher follows the host policy; B14 a synchronous bridge error, a throwing bridge start, and a stop during the bridge start never reach `resume()`; B15 `handoff-failed`: adapter retention, released only by the sweep; B16 `no-returned-process` retention is never a tracker exit; B17 a final-barrier refusal through the manager                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| C: Electron main process                     | C01 `electron.exe` (not `ELECTRON_RUN_AS_NODE`) loads the production adapter, applies the profile rule (E6-QW-B5: the host policy; admitted and released when admissible), runs and releases a seam session, main-loop gap under 200 ms during a bounded native wait; quitting with a congested seam session exits 0, ends the tracker (exact handle), and records no lifetime violation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

The test seam (target-local) adds only:

- the nested-owner allowance (removed in E6-QW-B5: a plan carrying `allowNestedOwner` is refused with `invalid-plan`);
- the faults `not-member`, `query-failure`, `resume-count`, `termination-unconfirmed`, `drain-unconfirmed`, `observer-partial`, `environment-closing` (two extra references: one is aborted to start the closing, and the probe calls through the other so that `napi_closing` is returned deterministically), `publication-failure`, and `publication-failure-held`;
- a thread-safe function lifetime ledger (`testSeamLifetimeViolations`, which counts calls or releases without a live reference), kept in shadow state that the production guards do not read;
- the table resolution count (`testSeamNapiResolutions`);
- aggregate unpublished facts and their hold (`testSeamUnpublishedFacts`, `testSeamReleaseUnpublishedHold`);
- exact-handle observation (`testSeamOpenExact`, `testSeamWaitExact`, `testSeamClearFault`);
- (E6-QW-B5) the faults of the host policy, the final barrier, retention, and owner-loss pause points (listed below), `testSeamCreateAttempts`, `testSeamOwnerPolicy` (labels only), and `testSeamOuterSetMatches` (booleans and counts only). Daily CI builds both targets on its Windows Server runner and runs group A (`--binding-only`) as regression only.

Observations on the development host (Windows 11 Pro 10.0.26300, nested owner profile; E6-QW-B3, before E6-QW-B5):

- The production adapter refused with `owner-in-job` in Node.js, Electron-as-Node, and the Electron main process. Admitted cases used the seam allowance. No breakaway was requested.
- After a confirmed drain, an outer-only helper's exact handle became signaled within 50 ms (not immediately). A zero active count can precede the process object's signal. Release does not depend on helper handles the owner does not hold.
- A locally built `lvk-tracker-core` (dummy camera; not rebuilt at this change) ran admitted under the outer Job through the seam adapter and was released after a confirmed end.

Not established here:

- A job-free owner (the production admission path): NOT RUN locally. Every owner observed so far was nested.
- Windows 11 25H2 client build 26200, Windows 11 24H2 rejection, and AG-Q(win) evidence. Windows Server and build 26300 results are not client qualification.
- Packaged staging of the `.node` module (an electron-builder/packaging decision), the actual multi-region tracker, camera, MediaPipe, OBS, and an Electron GUI start through the contained route.
- R-D2-1 resolution and AL-1. Both remain separate owner decisions.

#### E6-QW-B5: Host Job compatibility (2026-12-14, AL-0)

Status: AL-0, dormant. The unconditional job-free owner requirement is replaced by a fail-closed host policy, so a nested owner inside a compatible Host Job can own the outer Job. Nothing is activated: there is still no production caller, no new launcher, IPC, preload, renderer, or settings entry, and no spawn fallback. Native Core, MotionFrame v1, the helper protocol, OD-D11 Option C, the empty qualified-platform set, the OS floor, and the AG-Q manifest are unchanged. R-D2-1 is not resolved, and no historical decision is superseded.

Host policy (adapter, both builds):

- P1, owner profile. `IsProcessInJob(self, NULL)` must succeed; otherwise `owner-profile-unverified`. A job-free owner uses the existing procedure. For a nested owner, two read-only queries of its immediate Job (`QueryInformationJobObject(NULL, ...)`: `JobObjectExtendedLimitInformation` and `JobObjectBasicUIRestrictions`) must succeed with exactly the structure's length; otherwise `owner-profile-unverified`. Any UI restriction gives `host-policy-unsupported`. `JOB_OBJECT_LIMIT_BREAKAWAY_OK` is allowed. (E6-QW-B5 also refused `JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK`; E6-QW-B6 admits it, see below.) Breakaway is never requested, no process is assigned to a Job after creation, and there is no alternate parent. An actual Host Job is only read, never changed, terminated, or escaped.
- P2, the same observation again immediately before `CreateProcessW`. A changed profile or decision refuses before any creation.
- P3, creation-time association only: the tracker is created suspended with `JOB_LIST {outer}`, `CREATE_NO_WINDOW`, the explicit `HANDLE_LIST`, and separate pipes (unchanged).
- P4, one ownership verifier, used after creation and again at the final barrier. In this order: the outer Job handle is held and non-inheritable (`job-handle-inheritable`); its limits read back exactly `0x2000` and its UI restrictions 0 (`job-limits-failed`); the owner is not a member (`owner-in-outer`); the tracker is live at a zero wait (`tracker-not-live`); `IsProcessInJob(tracker, outer)` succeeds and is true (`membership-query-failed`, `not-member`); the fixed process id list is complete and exactly `{tracker}` (`membership-inexact`).
- P5, the final barrier inside `resume()`, after the caller committed its generation and observers. All three observers must be active and the output not retired (`observer-failed`), then P1 again (the same profile), then P4. Only then is the admission capability signaled (when present; the barrier applies to every launch), and then `ResumeThread` runs exactly once. A previous count of 1 is required. Two or more leaves the tracker suspended (`resume-count`). Zero or a failed call cannot show that the tracker never ran, so the exact tracker and the outer Job are force-ended (`resume-failed`). Every refusal ends the exact tracker unresumed and retires its output, and its end is confirmed like any other.

Retention (allocation-free after creation):

- The session object is allocated before the tracker exists. Retention is an intrusive process-wide list, and linking is `noexcept` and allocates nothing.
- A refused or unpublished tracker keeps its exact handle and outer Job even when membership could not be verified.
- Creation failure without a returned process: when the outer Job's accounting cannot confirm it empty, the adapter calls `TerminateJobObject` and retains the outer Job alone (`outerRetained`). Only a successful accounting query with zero active processes releases it, and that release is never reported as a tracker exit.
- `abandonSession` (a production export): when the wrapper cannot take over a session the adapter returned, the adapter ends the exact tracker (and the outer Job when it may have run), retires its output, and retains it process-wide (`handoff-failed`). Every later admission is refused with `unpublished-unresolved` until the sweep confirms it.
- Release is never inferred from a termination request, end of output, a closed Job, or an unsuccessful accounting query.
- E6-QW-B5-R1: if publishing the result fails after an outer-only retention, the adapter throws `ERR_LVK_JOB_OWNER_OUTER_ONLY_PUBLICATION` (not `ERR_LVK_JOB_OWNER_PUBLICATION`, which still means a retained tracker). The wrapper records it as `publication-failed` with `no-returned-process`. Any other thrown or malformed result is `adapter-error` with `unknown-outcome`, which is also never a tracker exit. Both stay fenced by the adapter until its sweep confirms the retention (successful empty accounting, and the exact tracker's exit where there is one).

`containedTrackerSession.ts`: the `allowNestedOwner` field is removed from the plan type, and the stages gain `host-policy-unsupported`, `tracker-not-live`, `resume-failed`, and `handoff-failed`. A session-less handle records what it retains: `unpublished-tracker`, `no-returned-process` (never a tracker exit), or `handoff-unretained` (never released by the wrapper). A thrown or malformed `resume()` result force-ends the outer Job. `nativePipeline.ts` (contained route only): `resume()` is called only while the run is still current, still owns its bridge session, and is not stopping. Otherwise the tracker is ended unresumed and kept until its confirmed end. Restart fencing, bounded output, asynchronous waits, and generation callbacks are unchanged.

Test seam additions: `owner-profile-query-failure`, `host-limit-query-failure`, `host-ui-query-failure`, `host-silent-observed` (since E6-QW-B6 a positive control: a synthetic `SILENT_BREAKAWAY_OK` observation that must be admitted), `host-policy-change-before-create` (since E6-QW-B6 a synthetic UI restriction immediately before creation; it was a synthetic silent observation before), `host-policy-change-at-resume`, `host-query-failure-at-resume`, `owner-profile-change-at-resume`, `final-not-member`, `final-query-failure`, `final-limits-changed` (sets `BREAKAWAY_OK` on the session's own outer Job), `final-tracker-not-live` (really ends the tracker), `resume-failure` (a real failed call on a duplicate without resume access), `create-failure-accounting-unconfirmed`, `create-failure-unconfirmed-publication-failure` (E6-QW-B5-R1: that retention followed by a failed publication), and `pause-<point>` (the owner reports one fixed marker on standard error and blocks: `before-create`, `after-create`, `after-proof`, `during-publication`, `before-signal`, `after-signal`, `after-resume`). Real query failures use a weakened handle or a short buffer; policy changes are synthetic observations.

Laboratory Host Job supervisor `lvk_host_job_fixture` (qualification only, built with the adapter, never shipped): private, unnamed, non-inheritable, kill-on-close Jobs H1..Hn; the owner and sentinel peers placed in them at creation with ordered `JOB_LIST`, membership verified positive and negative while suspended, then each level configured (`ordinary`, `breakaway`, `silent`, `silent+breakaway`, `ui-exitwindows`) with read-back. Controls: status (counts and console hosts per level), exact membership by pid plus creation time, owner-only termination and synthetic level termination observed against one shared monotonic deadline (with an identity count of members still running), an active-process cap, and a bounded owner wait. Owners get a private windowless console; peers have no console. It never touches a Job it did not create.

Qualification:

- `tools/check-electron-host-job-compatibility.mjs` (`pnpm test:electron-host-job-compatibility`): the NJ rows. P runs use a separate Node.js or actual Electron main owner with the production adapter alone; S runs use the seam adapter in a separate owner; F runs use the B2 external-owner smoke. The observer opens exact identities only through the seam's observation helpers. Rows without the required profile or fixture print NOT RUN; NJ10 and NJ13 are delegated to the checkers below.
- The B3 and B4 checkers (group O, A25–A31, B03, B14–B19; B4 O01, A02 through admission, resume, and confirmed release; A03 exact outer identity set via `testSeamOuterSetMatches`).

Observations on the development host (Windows 11 Pro 10.0.26300; Node.js 24.16.0, Electron 39.8.10):

- The ambient owner (this host's shell session) is nested, and its immediate Job has `SILENT_BREAKAWAY_OK`. The production adapter refused it with `host-policy-unsupported` before any child, as designed. The admitted rows ran inside laboratory Host Jobs.
- A Node.js process that has made any non-detached `child_process` spawn (`spawn`, `spawnSync`, `execSync`) afterwards observes an immediate Job with `SILENT_BREAKAWAY_OK`, and its non-detached children run in such a Job. P1 refuses both. Detached children inherit the parent's Jobs unchanged, so the checkers spawn every child detached. A desktop main process that has spawned an ordinary child before a contained admission would be refused (fail-closed). The legacy route's `spawn()` is one such call.
  - E6-QW-B6 correction (historical observation kept above): the mechanism is libuv's own self-assignment (see "E6-QW-B6: nested-silent compatibility"), and P1 no longer refuses it. "Detached children inherit the parent's Jobs unchanged" holds only while the parent has not joined such a Job: afterwards a detached child leaves the runtime's silent Job, moving up to the first Job that does not permit breakaway.
- An active-process limit on a Host Job does not count console host processes. A creation into a nested Job (outer or inner) under an ancestor's limit fails with `ERROR_NOT_ENOUGH_QUOTA`.
- A process whose exit is already signaled can remain counted in a Job's `ActiveProcesses` for about 100 ms. Owner-loss observations therefore decide "nothing left running" by identity, not by count alone.
- No naturally job-free owner was available. NJ01 is NOT RUN.

Not established here:

- A job-free owner (NJ01), Windows 11 25H2 client build 26200, and AG-Q(win) evidence. Build 26300 and Windows Server results are not client qualification.
- The NJ12 interrupted-call supplement (100 attempts per boundary), the NJ09 inner-Job fault injection in Native Core, the NJ05 pre-creation allocation fault, the NJ08 offline generation-tag proof, and the NJ12 native fixture variant: NOT RUN.
- Packaging, AL-1, R-D2-1, the actual multi-region tracker with camera, MediaPipe, OBS, and an Electron GUI start through the contained route.

#### E6-QW-B6: nested-silent compatibility (2026-12-14, AL-0)

Status: AL-0, dormant. The owner authorized design Option B ("nested-silent" compatibility profile) at AL-0. This is not Windows client (26200) or packaged-app qualification, does not resolve R-D2-1, accepts no residual risk, and activates nothing. There is still no production caller, launcher, IPC, preload, renderer, or settings entry. Native Core, MotionFrame v1, the helper protocol, OD-D11 Option C, the qualified-platform set, the OS floor, and the AG-Q manifest are unchanged.

Policy delta (adapter, both builds; the only production change): in P1, and therefore P2 and the P5 recheck, `JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK` on the owner's immediate Job, alone or with `BREAKAWAY_OK`, no longer refuses. Everything else stays as it was:

- the mandatory `IsProcessInJob(self, NULL)` query;
- both complete, exact-length immediate-Job queries;
- the UI-restriction refusal;
- the profile consistency across checkpoints;
- P2 through P5;
- the outer Job's exact `0x2000` limits;
- the Native Core inner Job;
- allocation-free retention;
- the E6-QW-B5-R1 publication classification.

The existing `nested` profile is reused. There is no new profile, API, switch, or diagnostic. The limit flags are read, but they are never treated as evidence of who configured the Job.

Containment contract:

- LVK guarantees its own verified containment, not membership in every external Host Job. The outer Job permits no breakaway and is verified by P4, and it is the immediate Job of the tracker and of every descendant that is not in a nested Job of its own. A descendant can therefore never break away past it, whatever its ancestors permit.
- Under a Host whose Jobs permit silent breakaway, the tracker and its descendants can be outside those Host Jobs. This follows the OS-defined meaning of a permission the Host granted. Host membership is never a containment, release, or cleanup input.
- An admissible policy does not promise that creation succeeds under every external restriction. Limits of Jobs that withhold breakaway still apply to the tracker. For example, an ancestor's active-process cap refuses creation through the existing creation-failure path.
- LVK cleanup on owner loss closes the outer Job when the owner ends. External Host cleanup is a separate mechanism:
  - Terminating a Host Job ends the tracker directly only where the tracker is a member.
  - Elsewhere, the tracker ends only because the owner (a Host member) ends.
  - Host cleanup that leaves the owner running is outside the guaranteed LVK lifecycle contract.

Observed runtime mechanism (sources and versions as tested on 2026-12-14):

- Node.js 24.16.0 bundles libuv 1.52.1. Electron 39.8.10 (embedded Node.js 22.22.1) bundles libuv 1.51.0.
- In both, `uv__init_global_job_handle` (`src/win/process.c`; present since libuv v1.47.0, commit `c03569f0df`) runs on the first non-detached `uv_spawn`. It creates a process-global Job with `BREAKAWAY_OK | SILENT_BREAKAWAY_OK | DIE_ON_UNHANDLED_EXCEPTION | KILL_ON_JOB_CLOSE` (`0x3C00`) and assigns the calling process to it.
- `ERROR_ACCESS_DENIED` from that assignment is ignored, so the transition can be absent in some environments. Not every Windows environment necessarily experiences it.
- Upstream commit `50aba601f5` (one Job per child, no self-assignment) was verified on 2026-12-14 to come after the latest tag, v1.53.0, so it is in no tagged release. A runtime that includes it would not make the transition. The policy does not depend on either behavior, and NJ14 records what the runtime actually does.
- On the development host, a Node.js owner, an Electron-as-Node owner, and an actual Electron main owner each read their Host Job before the first ordinary child (for example `0x2000` in an ordinary laboratory Job) and `0x3C00` afterwards. That Job's complete list held only the owner and its live ordinary children. Chromium's own child processes did not cause the transition.

Qualification (Host Job compatibility checker, plus the B3 and B4 checkers):

- NJ11: admitted hierarchies are checked against Microsoft's documented upward-breakaway rule for T, helper, and probe: silent, silent+breakaway, silent > ordinary, ordinary > silent, ordinary > silent > silent, ordinary > silent+breakaway, and silent > silent. Further rows:
  - "Observed" rows record what the documentation does not decide: a `BREAKAWAY_OK`-only ancestor above a silent immediate Job, and a UI-restricted ancestor.
  - The immediate UI restriction is refused.
  - An ancestor's active-process cap refuses creation where breakaway stops, and does not apply where the capped Host permits silent breakaway.
- NJ14: a real ordinary `spawnSync` in the owner before admission (Node.js and actual Electron main; ordinary and silent laboratory Hosts). The transition is recorded through the qualification-only `lvk_job_self_probe` Node-API probe, which only reads the caller's own immediate Job. Each row verifies: T not in the owner's immediate Job; exact outer facts; the private capability (the probe child lacks it); the helper in its inner Job; and release after exit and drain.
- NJ15: an outer-only survivor ended by exact outer termination, followed by drain and fresh admission. The fixture's qualification-only `--escapee` role acts as an adversarial tracker. Its explicit `CREATE_BREAKAWAY_FROM_JOB` child is refused, its own nested silent Job must be assigned, and exactly two distinct, live children created through that Job must end on outer termination, followed by confirmed drain (tightened in E6-QW-B6-I-R1, below).
- NJ16: owner-only termination (Node.js; actual Electron main), independent-session survival, and synthetic laboratory Host termination. The exact owner, T, helper, and probe are observed against one shared monotonic 2000 ms deadline. Direct Host cleanup and owner-loss cleanup are recorded separately.
- NJ17: the seam negative controls under a silent laboratory Host after a real spawn: unreadable queries, the UI restriction, membership, limits, liveness, observer, resume count and failure, and unconfirmed termination and drain. The `host-silent-observed` positive control is included.
- B3 A25 keeps every refusal (query failures, the before-create UI change) and adds the `host-silent-observed` positive control. The B3 and B4 "ambient unsupported → laboratory Host" fallback is unchanged and still applies to genuinely unsupported ambients.
- Mutation sensitivity is checked with a disposable copy of the adapter with the B5 condition restored, `(flags & JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK) != 0 || ui != 0`. The new positive controls (A25 `host-silent-observed`, NJ11 silent rows, NJ14 to NJ17 admissions) must fail against it.

Qualification corrections (E6-QW-B6-I-R1, 2026-12-15; checker and fixture only, no production change):

- F01: the NJ15 adversarial row could pass vacuously. With a failed nested Job setup the role created no descendant, and "every descendant ended" held for the empty set. The B6-I runs recorded the setup as assigned and both variants as created, so they were not vacuous, but the row did not require it. It now requires the complete fixture report: refused explicit breakaway, assigned nested silent Job, both variants created, and exactly two distinct identities. Both must be live by exact handle before outer termination. The tracker and both descendants must then end within the shared deadline, and the drain must be confirmed.
- F01 negative controls: the fixture's `--escapee --fault` modes (a really refused nested assignment, each variant omitted, a descendant that already ended) must each be rejected for the expected reason, with every held fixture process confirmed ended by cleanup. Synthetic incomplete reports (empty, missing, failed, duplicate, extra) are rejected as well.
- F02: the checker measured its termination deadlines with the wall clock. It now uses one absolute monotonic deadline per destructive step, created before the request. Every wait gets only the remaining budget, and an end counts only when it was also observed by the deadline. The supervisor fixture already used a steady clock. A synthetic-clock control covers late, empty, and unheld observations and wall-clock steps.
- Coverage: the Host Job compatibility checker (all NJ rows) is run locally only and is not part of Daily CI. Daily CI runs the B3 and B4 checkers with `--binding-only`, so their session, manager, and actual Electron groups are not CI evidence.

Still not established here:

- Windows 11 client build 26200, AG-Q(win), and packaged/MSIX application-silo behavior.
- NJ01 (job-free owner), the NJ12 interrupted-call supplement, and the NJ12 native fixture variant.
- The development host's ambient `0x1800` Job re-captured a detached grandchild that the documented rule says should have left it. This is unattributed, and it does not affect outer-Job containment.

### 20.10 E6-QW-B4: contained tracker admission (AL-0)

Status: AL-0. The Electron external Job owner (section 20.9) and Native Core now share a private, per-launch admission capability. Native Core requires it on the multi-region route, but only for a host that is already qualified. The compiled qualified-platform set stays empty, so production `lvk-tracker-core --dev-multi-region` still rejects first and byte-for-byte as before (section 19.1). Positive admission runs only in the test-only qualification target. OD-D11 Option C, R-D2-1, MotionFrame v1, legacy Face-only startup, the capabilities probe, POSIX behavior, inner Job ownership, `P`, LP-INT, EE, the cleanup registry, and the shutdown deadlines are unchanged.

Capability (adapter, `apps/desktop/native/windows-job-owner`; opt-in per plan with `admission: true`, or `privateAdmission` on `ContainedTrackerLaunchPlan`):

- Before the tracker is created, the adapter creates one unnamed, manual-reset, initially unsignaled event. The owner holds its only full handle, which is non-inheritable. One inheritable duplicate restricted to exactly `SYNCHRONIZE` is made for the tracker.
- The existing explicit `HANDLE_LIST` grows by exactly that duplicate. The locator `--lvk-contained-admission=0x<hex handle value>` becomes argv[1]. The owner closes its copy of the duplicate once the tracker exists.
- A plan whose own arguments start with `--lvk-contained-admission` is refused (`invalid-plan`), so only the adapter places a locator.
- JavaScript never sees the event, the duplicate, or the locator. `inspect()` reports only the label `admission`: `none`, `unsignaled`, or `signaled`, read from the event itself while the owner holds it.
- Setup failures refuse with `admission-setup-failed` before any child exists.
- The tracker is still created suspended with the creation-time `JOB_LIST {outer}`, and exact membership is verified (section 20.9).
- `resume()` performs these steps in order:
  1. re-verify exact outer membership (E6-QW-B5: the final barrier P5 of section 20.9, which also rechecks the observers and the host policy);
  2. signal the event;
  3. confirm the event is signaled;
  4. resume exactly once.

  The manager commits generation ownership and observers between `prepare()` and `resume()`.

- A failed signal (`admission-signal-failed`) or a failed membership re-check ends the exact tracker unresumed, and its end is confirmed like any other refusal. There is never a retry with weaker containment.
- The owner's event handle is closed with the session's other handles at release.

Startup gate (Native Core, `contained_tracker_admission.{h,cpp}`, compiled into `lvk-tracker-core`). `main()` calls `establishAdmittedMultiRegionDecision(multiRegionQualificationForHost(), arguments)`:

1. Compiled platform qualification and the OS prerequisite are independent mandatory conditions. If either is false, E0d decides `Rejected` from that evidence, and the admission evidence is never examined. This is the only path at AL-0.
2. The capability is consumed:
   - The locator must be argv[1] and the only argument with the prefix. Otherwise the verdict is missing, ambiguous, or misplaced.
   - The value is `0x` followed by 1–8 lowercase hex digits, nonzero and a multiple of 4. Otherwise it is malformed.
   - The handle must be open, and its object type, read with `NtQueryObject` resolved from the loaded `ntdll.dll`, must be `Event`.
   - Its granted access must be exactly `SYNCHRONIZE`.
   - It must already be signaled at a zero-timeout wait. The check never blocks.
   - It is then closed.
   - The process's affirmative membership in a job (`IsProcessInJob(self, NULL)`) is the final sanity check.

   The locator element is removed from argv before option parsing. An event handle is closed whatever the verdict. Any other object (for example a standard stream) is left open.

3. E0d establishes the decision from the same evidence, which prepares the inner Job. A denial at step 2 establishes no decision, so no inner Job, helper, camera, or MotionFrame exists.

Every refusal writes the unchanged OD-17(b) line and exits 1. The verdict is internal: production prints nothing else. On non-Windows builds the verdict is `platform-unsupported`. Linux is unqualified at AL-0, so this path is unreachable there, but a POSIX admission mechanism is a prerequisite of any future Linux activation.

Trust boundary. The capability proves only that the launcher handed the tracker a signaled, `SYNCHRONIZE`-only event through inheritance, and that it did so after its outer-ownership checks. It prevents CLI text or environment values alone from admitting a launch, and it prevents the tracker from proceeding before the trusted local launcher has verified and committed its ownership. It is not authentication. A malicious launcher with the user's privileges can create and signal its own event and pass the locator, and nothing here claims protection against that. The job-membership check cannot show that the job is the owner's outer Job.

Qualification (`tools/check-electron-contained-tracker-admission.mjs`, `pnpm test:electron-contained-tracker-admission`):

| Group                            | Cases                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S: static                        | S01 the locator prefix exists only in the adapter, the Native Core header, and the qualification target; S02 no renderer, preload, IPC, settings, or production caller requests admission (`index.ts` constructs no launcher); S03 no handle or locator is published, and the handle count fact is seam-only                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| N: Native Core (in process)      | `lvk-contained-admission-smoke --case`: 22 locator vectors (missing, CLI-only text, ambiguous, ambiguous as an option value, misplaced, 17 malformed forms); 11 handle vectors (closed handle, pipe, semaphore, and standard error left open; `EVENT_ALL_ACCESS` and `SYNCHRONIZE\|EVENT_MODIFY_STATE` refused and closed; unsignaled refused without waiting; admitted and closed; not-in-job and failed membership query through a seam; the real membership); the gate in one process per case (unqualified and prerequisite-unmet: `Rejected`, capability untouched; qualified with missing or unsignaled evidence: no decision, no inner Job; admitted: capability closed before E0d, `Contained` with the Windows Job policy)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| A: adapter + Native Core         | The actual adapter (test-seam build; E6-QW-B5: no allowance, the owner runs in the ambient Job when supported or else in a laboratory Host Job) launches the qualification target's tracker role, which runs the production gate function with named qualification evidence and then one real contained helper (inner Job) and one worst-case probe child (`bInheritHandles` without a handle list). A01 forged locator and non-boolean `admission` refused (both builds); A02 (E6-QW-B5) the production adapter alone follows the host policy: admitted, the tracker role consumes the capability and reaches ready, resumed once, released after a confirmed exit and drain, or refused with the observed stage before any capability; A03 valid admission: event handle count 2 (owner, tracker) before resume, 1 at ready with tracker, helper, and probe alive, probe sees no capability, exit 0; A04 the real prerequisite composes; A05–A11 missing (no capability; capability without locator), ambiguous, malformed, foreign-handle, over-privileged, and unsignaled evidence each deny with the fixed line and exit 1; A12 unqualified and prerequisite-unmet never examine it; A13 membership refusal (`not-member`): never signaled, no output, released; A14 setup failure: no child; A15 signal failure: never ran, released, next admission clean; A16 owner termination while prepared, while paused inside the gate after admission, and after helper start: every outer member at that point (tracker; its console host; helper and probe) ends by exact handles within 2000 ms. A03 and A16 also pin the exact outer membership (seam fact `outerMembers`, image names): the tracker alone while prepared, tracker and console host in the gate, and tracker, console host, helper, and probe at ready (E6-QW-B5: at ready also as an exact identity set, pid plus creation time, through `testSeamOuterSetMatches`); and the tracker's console: no window, shared by exactly tracker, helper, and probe |
| W: console isolation             | The A16 owner-termination cases with an actual Electron main process (GUI subsystem, no console) as the owner: the same exact membership, a windowless console, no default terminal host (`OpenConsole.exe`, `WindowsTerminal.exe`) started, and exact cleanup. Not run without an Electron executable (`--electron`, or the desktop workspace's `electron` package)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| P: production tracker            | P01 direct AL-0 baseline; P02 the same request through the adapter with a capability: stderr byte-identical, exit 1, capability never examined; P03 64 forged locators and two environment values against production (unchanged AL-0), and 64 forged locators against the qualified gate (never admitted) plus an environment-only run (`locator-missing`); P04 `--help` unchanged                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| B: manager (electron-vite build) | B01 `privateAdmission` reaches the adapter, no locator in JavaScript, admitted and released, `spawn()` never called; B02 a refused admission (`admission-signal-failed`) stays owned, a restart is fenced while it is unresolved, then admitted; B03 no new admission while generation 1 stops, generation 2 admitted after release with its own capability, generation 1's late events do not touch it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

Static guards: MA-S03 pins `main()`'s new gate. MA-S12 pins the gate order, the capability checks, the absence of environment, file, and registry input, seam scoping, and target wiring. The negative controls MA19 (admission examined before qualification), MA20 (environment bypass), MA21 (blocking wait), and MA22 (any access containing `SYNCHRONIZE`) are detected by MA-S12. S11, WS07, and CS05 allow the new files by name and pin the new `main()` call.

Daily CI builds the qualification target, runs groups S, N, A, and P (`--binding-only`) on its Windows Server runner as regression only, and runs MA19–MA22 on isolated copies. Group W does not run there because that job installs no Electron.

Console isolation (E6-QW-B4-R2). The tracker is created with `CREATE_NO_WINDOW`, so it always runs on its own windowless console, whatever the owner is. Its helpers and the probe share that console, and its console host joins the outer Job. Without the flag, the tracker behaves differently by owner:

- Under a console owner (Node in a terminal), it shared the owner's console.
- Under a GUI-subsystem owner (Electron), the system allocated a new console for it with a window. Where Windows Terminal is the default terminal application, that console was handed to Windows Terminal (an `OpenConsole.exe` host was started). Group W's negative control, the adapter built without the flag, observed this: `console window=visible` and a new default terminal host.

The legacy `spawn()` route is unchanged.

Not established here:

- A job-free owner (the production adapter's admission path): NOT RUN. Every owner observed was nested, and the admitted cases used the seam allowance. A nested test-seam run is not production job-free qualification. (E6-QW-B5: production admission of a nested owner in a laboratory Host Job is now observed, section 20.9; a job-free owner remains NOT RUN.)
- Windows 11 25H2 client build 26200 and AG-Q(win) evidence. Build 26300 and Windows Server results are not client evidence.
- Packaging, AL-1, R-D2-1, the actual multi-region tracker with camera, MediaPipe, OBS, and an Electron GUI start through the contained route.

### 20.11 E6-QW-B7: OD-D11 owner decision (AL-0)

Decision ID: `OD-D11-B1-WIN`. Owner: YT-TechDev. Effective date: 2026-12-16. Evidence baseline: `d029dfc1bb6a3980902831b3adb427a97d77a785` (tree `fdda0f6879b69e64f6c9f305f85d4bf72bd68e84`), integrated PR #655, main CI [49485079288](https://github.com/YT-TechDev/local-virtual-kit/actions/runs/49485079288).

The owner selects Phase D-R2 section 4.6 Option B, mechanism B1 (external per-session Job ownership), for the specified Windows development launcher. R-D2-1 is resolved for this ownership mechanism and scope, not by accepting the residual risk under Option A. This decision prospectively supersedes the Windows R-D2-1/Option C hold in the [#646 integrated decision](https://github.com/YT-TechDev/local-virtual-kit/commit/bd48356232dc0394b43085a60e9d4c36dd3f3dbc) and the corresponding historical unresolved statements in sections 19–20.10 only for the covered route. It does not rewrite historical decisions, resolve other platform residuals, or authorize activation. Phase C-R2 sections 3.2–3.3 and 6.7 gain the independent outer ownership described below; Phase D-R2 sections 4.2–4.5, the other section 8 decisions, and the section 9 acceptance tests remain in force. The Phase D-R2 recovered text matched its pinned SHA-256 `cc0ff6b459d49c8655d847c47605181a49ac1f252562bde6b8e8f36ec9fa5998`. The original separate Option C selection wording was not recovered; this new explicit owner decision does not depend on reconstructing it.

**Scope and ownership contract.** The trusted local Electron main owner uses the integrated B3–B6 adapter, session wrapper, manager and private admission gate. Each admitted Windows multi-region session has an unnamed non-inheritable outer Job with exactly kill-on-close limits, no UI restrictions and no breakaway, held independently of and excluding the tracker. Creation-time JOB_LIST assignment, suspended creation, P1–P5, exact tracker membership, observer and generation commitment, and the private admission event remain mandatory. The inner Job remains Native Core's responsibility. There is no alternate parent, post-creation assignment, explicit breakaway, weaker fallback or external Host Job modification. Nested-silent compatibility does not guarantee retention in every external Host Job.

**Release contract.** An owner that survives tracker loss retains its outer Job and recovers remaining members. Owner loss closes its last handle as a kernel backstop. The owner confirms release through the returned tracker's exact process handle and successful zero-active outer accounting (and exact termination of any additional process handle it actually holds); it does not fabricate tracker termination for a no-returned-process or unknown outcome. Unconfirmed outcomes retain ownership and fence restart. Outer drain can precede an unheld helper's process-object signal; the owner does not claim that individual signal or wait for an unheld handle. Native confirmed release, P, LP-INT, per-child witnesses, registry, EE, ownership hold and existing C0–C4 deadlines are unchanged. External termination and outer drain do not synthesize Native confirmed release.

**Basis.** Integrated PRs #651–#655 supply the external ownership, admission, host compatibility and retention evidence. The owner-reviewed B7-Q report dated 2026-12-15 records 35/35 PASS (1,589 assertions) on Windows 11 Pro x64 build 26300.10251 with Node.js 24.16.0 and Electron main 39.8.10. These are reported local results, not an independent rerun or AG-Q client evidence:

- Q01: 6/6, initial Face, Pose and single #589 replacement belong to the same outer Job while live, with exact old Face release.
- Q02: 6/6, real successful inner-negative and outer-positive membership queries, one live affected helper with an unreleased witness, registry retention, P, suppressed emission, EE false and actual hold. Tracker-only termination leaves the helper alive. The surviving owner refuses restart, forces outer cleanup, confirms drain and admits a fresh generation only after release.
- Q03: 6/6, tracker-only loss at the helper-created/READY-wait checkpoint, exact termination and confirmed drain before new admission.
- Q04: 12/12, internal owner access-violation crash during normal operation and during hold; exact termination of known targets within the shared monotonic 2,000 ms test deadline (maximum observed 114.3 ms), unrelated session survives.
- Five negative controls/calibrations passed. The reported regression checks include static activation, 72 AL-0 runtime rejections, four recovery cases and B2/B3/B4/coordinator checks.

The tracker was an isolated qualification build with test-only platform qualification input and a one-launch fault omitting the inner JOB_LIST and removing termination rights. Membership and termination outcomes were real OS observations. The production owner adapter/wrapper/manager were used with a test bridge. Production AL-0 rejection was verified separately. No production fault route or qualification override is authorized. Q02 reported outer drain/release preceding the separately observed helper signal in five of six runs by at most 11 ms, consistent with section 20.9. The source and raw logs of the isolated qualification harness were not independently re-executed in the review; the report and evidence identifiers below identify the submitted artifacts, not public download locations.

- `LVK-E6-QW-B7-Q-Report.md` SHA-256: `eac2bb774c110fca545f9e653b59f33505a9da2082407247c294105fa337e832`.
- `LVK-E6-QW-B7-Q-Evidence.md` SHA-256: `13fef6d1a1c67d5d24a8fc3f35885980f1553013b851064af7b805209119d66c`.
- `reproduce.sh` SHA-256: `c619102e8a9a39f8556b76875dc6b9b2bf087ec333a69ab536179f275c3ea00b` (commands recorded; not executed as a single script).

**Limits and subsequent gates.** This disposition applies to the verified external ownership mechanism for admitted Windows sessions, not arbitrary launchers, malicious same-privilege actors, unestablished outer membership, arbitrary API interruption, owner hangs, or durable restart fencing across whole-owner crashes. Preserve R2-R1, G-L1, OD-E0b-R2-C-01's AL-0-only scope and all existing non-Windows decisions. Job-free, remaining NJ cases, ambient Job recapture attribution, exact Windows client builds, packaged/MSIX, actual camera/MediaPipe/GUI/OBS and full product qualification remain unverified as applicable. No general residual risk is accepted. AG-Q's three client requirements remain NOT RUN until their actual producer evidence exists. The compiled qualified-platform set stays empty; AL-0, Face-only, MotionFrame v1 and local privacy remain unchanged. No release or activation is authorized by this record. Windows activation requires separately satisfied AG-Q evidence and explicit owner approval; the actual contained desktop launch and functional/release checks remain subsequent gates.

### 20.12 Experimental Windows development route

Owner direction (2026-12-20): enable Windows upper-body tracking as an explicitly selected experimental development route, separately from formal platform qualification.

**Status.** Formal Windows qualification is UNVERIFIED. `kMultiRegionQualifiedPlatforms` stays empty, and the AG-Q client requirements stay NOT RUN. This route is not release, packaged-app, or platform-support evidence. Exact-build qualification, client runners, and full AG-Q evidence are deferred to stable release preparation.

**Native Core eligibility.** `kMultiRegionExperimentalPlatforms` holds exactly Windows. `multiRegionQualificationForHost()` reports `platformQualified` and `platformExperimental` separately. A multi-region start needs all of these, in order:

1. An eligible platform: qualified or experimental.
2. The unchanged Windows prerequisite of section 20.1: x64 workstation, version 10.0, build 26200 or later.
3. The unchanged private admission capability of section 20.10.
4. The unchanged inner Job preparation of section 17.

Any failure writes the fixed OD-17(b) line and exits 1 before any helper, camera, or MotionFrame. Launching `--dev-multi-region` directly is therefore still refused. No CLI flag, environment variable, or file changes a predicate. Linux and macOS stay refused.

**Ownership.** OD-D11-B1-WIN applies unchanged: suspended creation, outer Job membership, the final barrier, confirmed release, and restart fencing. Two desktop owners implement it, each without the other's runtime: the Electron adapter of section 20.9, and since v0.17.0 the Rust launcher of LVK Studio (below). Neither falls back to an uncontained start. The remaining limits of section 20.11 still apply.

**Output.** The route emits MotionFrame v2 for its whole producer session (`MOTION_PROTOCOL.md` section 10.15). Every other route emits v1.

**Development opt-in (Electron).** It applies only to an unpackaged desktop app on Windows. Nothing is downloaded.

1. Build `native/tracker-core/build` with OpenCV, then run `pnpm build:electron-windows-job-owner`. The desktop app uses a `Debug` tracker before a `Release` one, so rebuild the configuration that is present.
2. Set these variables in the shell that starts `pnpm dev:desktop:electron`:

   | Variable                              | Value                                            |
   | ------------------------------------- | ------------------------------------------------ |
   | `LVK_DEV_UPPER_BODY_TRACKING`         | exactly `1`                                      |
   | `LVK_MEDIAPIPE_SMOKE_PYTHON`          | local Python with MediaPipe (existing variable)  |
   | `LVK_MEDIAPIPE_MODEL_ASSET_PATH`      | local Face Landmarker model (existing variable)  |
   | `LVK_MEDIAPIPE_POSE_MODEL_ASSET_PATH` | absolute path of the local Pose Landmarker model |

3. In the desktop app, select the OpenCV camera and the MediaPipe Face Landmarker development backend, then start the pipeline.

Without the opt-in, or with the default `face-pipeline` backend, every start keeps its Face-only route. A missing adapter, Python, model, helper script, or native checksum library gives a fixed error that names the requirement and no configured value. If the tracker exits before its first frame, the status lists the host and runtime requirements.

**Development opt-in (LVK Studio, Tauri).** The same `LVK_DEV_UPPER_BODY_TRACKING=1` only makes the separate source "Native Core (Camera + Upper Body, experimental)" selectable. It starts nothing: the source must be selected and then started, and neither is saved. The variables are those of the table above, but the Python environment must hold the verified MediaPipe build. Setup and limits: `apps/desktop-tauri/README.md`.

**Rust owner (LVK Studio).** `apps/desktop-tauri/src-tauri/src/native_runtime/windows_admission.rs` applies the checks of sections 20.9 and 20.10 for this route only:

| Check | In the Rust owner                                                                                                                                                                                              |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1    | The owner is Job-free, or in a host Job whose limits are readable and which has no UI restrictions.                                                                                                            |
| P2    | P1 gives the same result immediately before the creation.                                                                                                                                                      |
| P3    | `CREATE_SUSPENDED` with the outer Job in the creation attributes. Inherited: the three stdio ends and one duplicate of the unnamed admission event with `SYNCHRONIZE` only. Its locator is the first argument. |
| P4    | The Job handle is not inheritable, the Job has exactly kill-on-close and no UI restrictions, the owner is outside it, and the live tracker is its only member.                                                 |
| P5    | The supervisor has committed the session and its stdout, stderr, and exit observers run; P1 and P4 hold again; the event is signaled and read back; `ResumeThread` reports exactly one suspension.             |

A failure at any point ends the exact tracker and the Job and is final for that start. Until the end is confirmed, the session keeps both, and no other session starts.

**Checks.** `tools/check-multi-region-activation.mjs` (MA-S01, S02, S05, S06, S12 and the unadmitted runtime requests), the `gate-experimental-*` cases and P02 of `tools/check-electron-contained-tracker-admission.mjs`, `tools/check-electron-upper-body-development-route.mjs`, and for the Rust owner the tests of `windows_admission_tests.rs` and `windows_tree_tests.rs` with real Windows objects. On a Windows Server runner, the positive admission uses the test-only `lvk-contained-admission-smoke`; the production tracker is only shown to refuse there.
