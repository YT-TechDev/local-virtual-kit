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
- **Availability**, from lane status: `Available` maps to Available; `NotStarted` and `Starting` map to Unavailable; `Failed` maps to Failed; `Stopping`, `Stopped`, `StopDeferred`, and `StopUnknown` map to Stopped.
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
- `Starting` or `Available` → `Failed`: the record is cleared, and the private terminal outcome (`OrdinaryFailure` or `ContainmentIntegrityFailure`) latches on the first writer and is never cleared.
- `Available` or `Failed` → `Stopping`: the record is cleared and the slot is closed.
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

Every counter saturates at 999,999,999 (the #616 cap) and never wraps. The counters produce no logs, public statistics, or MotionFrame fields.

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
