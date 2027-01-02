# Motion Mapping

This document defines how renderer code should map MotionFrame values into avatar-specific motion. It should not redefine the MotionFrame schema.

---

## 1. Purpose

Tracking emits normalized MotionFrame values. The renderer decides how those values affect a specific avatar.

Keep this layer readable and typed. Avoid compressed one-line mapping code for core avatar behavior.

---

## 2. Mapping Pipeline

```txt
MotionFrame
  ↓
validation / clamping
  ↓
sensitivity adjustment
  ↓
deadzone
  ↓
smoothing
  ↓
avatar-specific mapping
  ↓
R3F scene update
```

Early v0.1 code may implement only a subset of this pipeline, but the boundary should remain clear.

---

## 3. Current Field Mapping

| MotionFrame field     | Renderer meaning                                  |
| --------------------- | ------------------------------------------------- |
| `tracking.status`     | tracking state such as active/lost/not started    |
| `tracking.confidence` | confidence-based visibility or smoothing strength |
| `face.position.x/y/z` | avatar root/head position offset                  |
| `face.rotation.pitch` | avatar head rotation X                            |
| `face.rotation.yaw`   | avatar head rotation Y                            |
| `face.rotation.roll`  | avatar head rotation Z                            |
| `eyes.leftOpen`       | left eyelid or morph target                       |
| `eyes.rightOpen`      | right eyelid or morph target                      |
| `eyes.gaze.x/y`       | eye target or pupil offset                        |
| `mouth.open`          | jaw open or mouth morph                           |
| `mouth.smile`         | smile/happy morph blend                           |
| `upperBody` (v2 only) | primitive avatar torso and arm rotations (§8)     |

Do not map from older field names such as `face.detected`, `head.yaw`, or `eyes.blink` unless the protocol is intentionally changed.

---

## 4. Blink Policy

v0.1 does not require a separate `eyes.blink` protocol field.

If blink is needed, derive it in the renderer or mapping layer from eye openness, for example:

```txt
blink = 1 - min(eyes.leftOpen, eyes.rightOpen)
```

The exact formula may be avatar-specific.

---

## 5. Tracking Lost Mapping

When `tracking.status` is `lost`:

- enter tracking-lost state
- hold the last valid pose briefly when possible
- return toward neutral smoothly
- avoid snapping
- optionally lower avatar responsiveness based on confidence

When `tracking.status` is `not_started`:

- show neutral or idle avatar state
- do not assume camera failure

---

## 6. Type Policy

Renderer mapping should use explicit types.

Prefer clear output names such as:

```ts
export type AvatarMotionState = {
  position: [number, number, number];
  rotation: [number, number, number];
  eyeOpen: {
    left: number;
    right: number;
  };
  gaze: [number, number];
  mouth: {
    open: number;
    smile: number;
  };
};
```

Avoid opaque names such as `p`, `r`, `e`, `g`, and `m` in shared mapping code.

---

## 7. Flow Avatar Example Policy

The future `examples/flow-avatar` may use the user's R3F flow library to manage avatar states such as:

- booting
- calibrating
- idle
- talking
- trackingLost
- streaming

This must remain optional until the flow library is public and stable.

---

## 8. Upper-Body Mapping (F1, primitive avatar)

F1 maps the effective MotionFrame v2 `upperBody` observation onto the built-in primitive avatar. The protocol is defined in `MOTION_PROTOCOL.md` §10, and observation freshness in §10.14 (P4). The mapping is part of every Web Preview, but the body moves only while the native source receives v2. The only producer is the experimental Windows upper-body route, which needs an explicit activation and is not formally qualified (`TRACKING_SPEC.md` §20.12). With v1, the body stays neutral. The loaded GLB avatar does not use body data.

Code:

- `apps/web-preview/src/motion/upperBodyMapping.ts`: pure direction-to-rotation math and presentation mirroring.
- `apps/web-preview/src/motion/upperBodyPresentation.ts`: renderer-local targets, interpolation, and ownership.
- `apps/web-preview/src/components/DummyAvatar.tsx`: geometry and the per-frame P4 read.

### 8.1 Primitive avatar hierarchy

```txt
root (position = Face rootPosition)
├─ torso (pivot (0, -1.15, 0), rotation from shoulderLine)
│  ├─ torso mesh (unchanged size and world placement)
│  ├─ left shoulder attachment (0.55, 0.55, 0)
│  │  └─ left upper arm (length 0.6) ─ left elbow attachment (0, -0.6, 0) ─ left forearm (length 0.55)
│  └─ right shoulder attachment (-0.55, 0.55, 0)
│     └─ right upper arm (length 0.6) ─ right elbow attachment (0, -0.6, 0) ─ right forearm (length 0.55)
└─ head (rotation = Face headRotation; eyes, gaze, mouth unchanged)
```

- Each arm segment rests along its local `(0, -1, 0)`.
- The head is a sibling of the torso, so torso rotation never moves the head or the Face.
- There are no fingers, legs, IK, physics, VRM, or skeletal assets.

### 8.2 Coordinates and anatomical sides

- Public directions are absolute in Camera Frame C: +X toward the right edge of the unmirrored image, +Y up, +Z toward the camera.
- The primitive avatar faces +Z toward the viewer, so its anatomical left is on +X. The mapping `A` from C into avatar space is therefore the identity. The avatar shows the subject as the unmirrored camera sees it, consistent with the existing Face mapping of `face.position.x` to root +X.
- The primitive avatar has no framing rotation, and its root translation does not rotate the body, so `A` is applied exactly once.
- Part names are anatomical. `leftUpperArm` drives the arm attached at avatar +X, which is the viewer's right in a front view.

### 8.3 Torso

For a usable `shoulderLine` `s` (normalized):

- `yaw = atan2(-s.z, s.x)` and `roll = asin(clamp(s.y, -1, 1))`.
- The torso rotation is `R = Ry(yaw) * Rz(roll)`: roll about the torso's own Z after yaw about Y. Then `R * (1, 0, 0) = s`, so the shoulder axis is reconstructed exactly.
- Torso pitch is not defined by a shoulder line and stays 0. No other angle clamp is applied. V-HEMI (`x > 0`) bounds yaw to (−90°, 90°), roll lies in [−90°, 90°], and a clamp would prevent exact reconstruction.
- A shoulder line with `x <= 0` is rejected by the shared validator. The mapping also treats it defensively as unusable, so the torso never turns its back to the viewer.

### 8.4 Arm segments

For each usable segment direction `d`, with `Rp` the parent's target world rotation:

```txt
localTarget = inverse(Rp) * (A * d)
local       = shortestArc((0, -1, 0), localTarget)
```

- The upper-arm parent is the torso. The forearm parent is the torso followed by its upper arm. Each parent rotation is applied once.
- The shortest arc adds no twist, because a direction does not define one.
- Antiparallel: when `dot(rest, localTarget) < -1 + 1e-6`, the rotation is π about local +Z, which is perpendicular to the rest direction. The result is within 1.42e-3 rad of the target. Otherwise the quaternion `(rest × target, 1 + dot)` is normalized; its norm is at least `sqrt(2e-6)`, so there is no near-zero division.
- Non-finite, zero, or near-zero vectors are treated as unusable. They are already rejected publicly by V-DIR; this is local defense only.

### 8.5 Presentation mirroring

The pure transform from Phase D-R1 §5.6.5 is implemented and qualified, with `M = diag(-1, 1, 1)`:

| Mirrored part    | Formula                           |
| ---------------- | --------------------------------- |
| `leftUpperArm'`  | `M * rightUpperArm`               |
| `leftForearm'`   | `M * rightForearm`                |
| `rightUpperArm'` | `M * leftUpperArm`                |
| `rightForearm'`  | `M * leftForearm`                 |
| `shoulderLine'`  | `(x, -y, -z)` (not the limb rule) |

Absent parts stay absent. Web Preview has no mirrored presentation mode, so this transform is not wired into rendering, and no body-only mirror option exists. Face mirroring semantics are unchanged. A mirrored capture source still produces a self-consistent mirror-world pose that nothing can detect (Phase D-R1 X8).

### 8.6 Usability and neutral targets

- Only the P4 effective states `observed` and `partial` supply parts. Each part is independent.
- `no_detection`, `unobserved`, `unavailable`, `failed`, an expired or superseded observation, a disconnected session, v1, and a missing body capability supply none. A v1 frame never shows a body failure.
- Every unusable part targets its Phase D §10.3 neutral direction immediately: `shoulderLine` `(1, 0, 0)` and every limb `(0, -1, 0)`, converted through the same hierarchy. It never reuses an earlier value, another observation's part, or an extrapolation.
- Body usability never depends on Face tracking status, Face confidence, Face-following calibration, the Face lost hold, or the renderer idle eye and mouth approximation.

### 8.7 Interpolation and ownership

Durations are renderer-local presentation constants. They are not observation-age limits:

| Constant                       | Value  |
| ------------------------------ | ------ |
| `UPPER_BODY_TRACKING_BLEND_MS` | 100 ms |
| `UPPER_BODY_NEUTRAL_BLEND_MS`  | 100 ms |

- `DummyAvatar` calls `readUpperBodySession()` at every rendered frame. P4 evaluates freshness inside that read on its own monotonic clock, including when no message arrives. F1 never uses producer timestamps, Three.js time, or wall-clock time for freshness.
- Each joint is interpolated in parent-local space with a smoothstep-eased shortest-path slerp from the displayed pose. Every target is computed against the parent's target, so a completed transition reconstructs the intended absolute directions exactly.
- A transition starts at the avatar's previous rendered frame, because the pose it leaves was displayed until then. The renderer can be slower than the producer, so every rendered frame can find a new observation. Each frame then still advances by the time since the previous one, and by the whole blend from 100 ms per frame on. The first rendered frame of a mounted avatar starts its transitions at that frame. This timing never affects usability, which P4 decides at every read.
- LVK Studio's `Character` has its own copy of this presentation with the same timing. Its previous rendered frame counts whether the native or the simulation driver rendered it. Its usability comes from the snapshot deadline instead of a P4 read.
- A usable observation with a new id starts one tracking transition. Repeated frames with the same id, including age-only changes, do not restart it.
- A same-id recovery after a temporary invalidation (P4 FR-7) is not a new observation. It retargets on the observation's original timeline. If that timeline has ended, the pose returns to the observation values at once. It never extends the timeline or P4's deadline.
- At the first evaluation where a part is unusable, its target becomes neutral and it is reported unusable, whatever its displayed residual pose. A 100 ms neutral blend starts once. Repeated unusable reads do not restart it, and there is no body hold window. At the exact P4 deadline the observation is still usable. Immediately after it, the observation is not.
- Ownership is scoped to the connection identity returned with each read. A new identity, including none for disconnect, source switch, or enable toggle, clears the observation timeline and every joint transition. The same numeric observation id on a new connection is a new observation, even without an intermediate render.
- Presentation state belongs to the mounted primitive avatar. Unmounting it or switching to a GLB discards the state. Switching back starts at neutral.

### 8.8 Face, GLB, and dummy compatibility

- Face mapping, smoothing, calibration, lost fallback, idle approximation, root position, and head rotation are unchanged. The head, eyes, gaze, and mouth geometry and the torso mesh placement are unchanged.
- `LoadedGlbAvatar` is unchanged and ignores body data.
- The default dummy source still uses the v1 generator, so its body stays neutral. `createDummyMotionFrameV2` is used only in tests. Web Preview has no development flag or source selector of its own for the upper body: it follows the version of the native session (`MOTION_PROTOCOL.md` §10.14).

### 8.9 Qualification status

On Node.js 24.16.0, `tools/check-web-preview-upper-body-mapping.mjs` passed 32 cases against the production mapping, presentation, P4 freshness, connection, hook, and `DummyAvatar` code. It used an injected clock, fake WebSockets, and a fake React, React Three Fiber, and JSX runtime. Expected directions come from fixture joint positions and the checker's own rotation-matrix forward kinematics.

- Phase D-R1 fixtures: X1–X7, X9 (validator boundary), X10–X14, and PM1 passed. X8 passed as a documented limitation: a mirrored capture is accepted and cannot be detected.
- A 20,000-case seeded sweep of the valid domain and 1,000 `createDummyMotionFrameV2` observations stayed finite and normalized and were reconstructed. The worst error was below 1.5e-3 rad, which happens only on the antiparallel fallback.
- The checker also ran P4 and F1 together through the freshness, interpolation, reconnect, reset, and GLB-switch sequences, and checked the rendered hierarchy and the Face-independent body path.
- The checker's cadence cases play synthetic v2 streams of 10 to 60 frames per second, with repeated, irregular, mixed, and short-lived observations, at 8 to 60 rendered frames per second. The arms must follow the observations at every combination.
- The LVK Studio tests play the same random sessions through both presentations, with and without the time of the previous rendered frame, and require the same pose at every frame. They also render the real `Character` without WebGL at up to 250 ms per frame, including 5 Hz observations.
- These are headless checks. They include no manual browser, WebGL, OBS, Electron, camera, or Native Core v2 rendering. Manual observations of the experimental route are listed in `TRACKING_SPEC.md` §20.12; they are not part of this qualification.
