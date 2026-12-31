# MotionFrame Protocol

This document is the schema reference for MotionFrame. Keep it focused on the data contract. Do not add renderer behavior or agent workflow here.

---

## 1. Purpose

`MotionFrame` is the shared contract between the C++ Native Core and the Web Preview renderer.

It must remain:

- small
- normalized
- framework-independent
- transport-friendly
- independent from React, Three.js, R3F, Electron, OpenCV, MediaPipe, and native platform APIs

MotionFrame is a data contract, not a rendering contract.

---

## 2. Source of Truth

The implementation source of truth is:

```txt
packages/motion-protocol/src/motion-frame.ts
```

When changing the schema, update all affected producers and consumers in the same PR:

- `packages/motion-protocol`
- dummy frame generator
- renderer mapping
- native serializer draft or implementation
- this document

Exception (MotionFrame v2 only, owner decision OD-D2): v2 is introduced through a staged, consumer-first sequence instead of one atomic PR. The invariant is that no commit on `main` lets an in-repository producer emit a schema version that an in-repository consumer rejects. See §10.9.

---

## 3. Current TypeScript Shape

```ts
export type MotionFrameSource = "dummy" | "native";

export type TrackingStatus = "not_started" | "tracking" | "lost";

export type Vector2 = {
  x: number;
  y: number;
};

export type Vector3 = {
  x: number;
  y: number;
  z: number;
};

export type EulerRotation = {
  pitch: number;
  yaw: number;
  roll: number;
};

export type MotionFrame = {
  schemaVersion: 1;
  timestampMs: number;
  source: MotionFrameSource;
  tracking: {
    status: TrackingStatus;
    confidence: number;
  };
  face: {
    position: Vector3;
    rotation: EulerRotation;
  };
  eyes: {
    leftOpen: number;
    rightOpen: number;
    gaze: Vector2;
  };
  mouth: {
    open: number;
    smile: number;
  };
};
```

---

## 4. Field Rules

| Field                          | Rule                                                                                |
| ------------------------------ | ----------------------------------------------------------------------------------- |
| `schemaVersion`                | v0.1 uses `1`. Increment only for breaking schema changes.                          |
| `timestampMs`                  | milliseconds from producer perspective; monotonic when possible.                    |
| `source`                       | `dummy` for TypeScript dummy frames, `native` for Native Core output.               |
| `tracking.status`              | `not_started`, `tracking`, or `lost`. Replaces older `face.detected` boolean style. |
| `tracking.confidence`          | normalized `0.0` to `1.0`.                                                          |
| `face.position.x/y/z`          | normalized face position values.                                                    |
| `face.rotation.pitch/yaw/roll` | normalized or stable small-angle head rotation values.                              |
| `eyes.leftOpen/rightOpen`      | normalized eye openness, `0.0` closed to `1.0` open.                                |
| `eyes.gaze.x/y`                | normalized gaze direction.                                                          |
| `mouth.open`                   | normalized mouth opening, `0.0` to `1.0`.                                           |
| `mouth.smile`                  | normalized smile value, `0.0` to `1.0`.                                             |

Do not add `face.detected`, `head.*`, `eyes.blink`, or `emotion` fields in v0.1 unless the protocol is intentionally changed in the same PR.

---

## 5. JSON Example

```json
{
  "schemaVersion": 1,
  "timestampMs": 0,
  "source": "native",
  "tracking": {
    "status": "tracking",
    "confidence": 1
  },
  "face": {
    "position": { "x": 0, "y": 0, "z": 0 },
    "rotation": { "pitch": 0, "yaw": 0, "roll": 0 }
  },
  "eyes": {
    "leftOpen": 1,
    "rightOpen": 1,
    "gaze": { "x": 0, "y": 0 }
  },
  "mouth": {
    "open": 0,
    "smile": 0
  }
}
```

---

## 6. Transport Policy

v0.1 uses local WebSocket + JSON.

The renderer should tolerate:

- missing frames
- disconnects
- reconnects
- delayed frames
- out-of-order frames
- out-of-range values
- `tracking.status = "not_started"`
- `tracking.status = "lost"`

The renderer should clamp values or fall back to safe defaults.

---

## 7. Dummy MotionFrame

`@lvk/motion-protocol` should provide dummy frames for renderer development without native tracking.

Dummy frames should:

- use `schemaVersion: 1`
- use `source: "dummy"`
- normally use `tracking.status: "tracking"`
- animate face position and rotation
- animate eye openness and gaze
- animate mouth open and smile

Dummy frames are protocol development tools. They must not become renderer-specific.

---

## 8. Renderer-Derived Values

The renderer may derive values such as:

- blink from `eyes.leftOpen/rightOpen`
- smoothed rotation
- idle motion
- avatar-specific bones
- avatar-specific morph target weights

Do not add derived renderer-only values to MotionFrame unless they are required shared protocol data.

---

## 9. Compatibility Policy

Avoid breaking MotionFrame after the first working MVP.

If a breaking change is necessary:

1. increment `schemaVersion`
2. update all producers and consumers in the same PR
3. include migration notes in this document

MotionFrame v2 follows steps 1 and 3. For step 2 it uses the consumer-first exception in §2 (OD-D2): consumers gain v2 support before any producer can emit v2. v1 is not replaced or retired; v2 is an additional version. Retiring v1 would be a separate, separately authorized migration.

---

## 10. MotionFrame v2 (experimental)

**Status.** The shared protocol defines v2 and provides a synthetic v2 dummy generator. The standalone development bridge and the Electron in-process bridge can relay canonical v1 and v2 (§10.11, §10.13). Web Preview accepts both versions on the native path and renders their Face fields through the existing mapping (§10.14). Native Core emits v1 by default. Only the explicitly selected experimental Windows development route emits v2 (§10.15, `TRACKING_SPEC.md` §20.12).

### 10.1 v1 compatibility

v2 does not change v1. The following exports keep their signatures and behavior:

- `MotionFrame` (still the v1 type, not a union)
- `MOTION_FRAME_SCHEMA_VERSION` (still `1`)
- `createNeutralMotionFrame` and `createDummyMotionFrame` (still emit v1)
- `isMotionFrame` and `isNativeMotionFrame` (still v1-only and lenient about unknown properties)
- `parseNativeMotionFrameJson` (still v1-only; still returns the parsed object, unknown properties included; no size limit)

These legacy entry points reject `schemaVersion: 2`. The new hardened parsing path is a separate API (§10.6).

### 10.2 Shape

```ts
export type UpperBodyState =
  | "observed"
  | "partial"
  | "no_detection"
  | "unobserved"
  | "unavailable"
  | "failed";

export type Direction3 = Vector3;

export type UpperBodyParts = {
  shoulderLine?: Direction3; // right shoulder -> left shoulder
  leftUpperArm?: Direction3; // left shoulder -> left elbow
  leftForearm?: Direction3; // left elbow -> left wrist
  rightUpperArm?: Direction3; // right shoulder -> right elbow
  rightForearm?: Direction3; // right elbow -> right wrist
};

export type UpperBodyRegion =
  | {
      state: "observed";
      observationId: number;
      ageMs: number;
      parts: Required<UpperBodyParts>;
    }
  | {
      state: "partial";
      observationId: number;
      ageMs: number;
      parts: UpperBodyParts;
    }
  | { state: "no_detection"; observationId: number; ageMs: number }
  | { state: "unobserved" | "unavailable" | "failed" };

export type MotionFrameV2 = Omit<MotionFrame, "schemaVersion"> & {
  schemaVersion: 2;
  upperBody: UpperBodyRegion;
};

export type AnyMotionFrame = MotionFrame | MotionFrameV2;
```

All v1 fields keep their v1 meaning, accepted numeric domain, and serialization. `tracking.status` and `tracking.confidence` stay Face-specific. They never describe whole-body or upper-body quality.

### 10.3 Upper-body state rules

| `state`        | Meaning                                                  | `observationId` | `ageMs`   | `parts`         |
| -------------- | -------------------------------------------------------- | --------------- | --------- | --------------- |
| `observed`     | Current observation, all parts present                   | required        | required  | exactly 5 parts |
| `partial`      | Current observation, some parts present                  | required        | required  | 1 to 4 parts    |
| `no_detection` | Current observation, no usable upper body                | required        | required  | forbidden       |
| `unobserved`   | Lane running; no current observation published           | forbidden       | forbidden | forbidden       |
| `unavailable`  | Lane not running yet, or not running                     | forbidden       | forbidden | forbidden       |
| `failed`       | Ordinary terminal Pose failure for this producer session | forbidden       | forbidden | forbidden       |

Validation rules (stateless):

- `observationId`: safe integer, `>= 1`.
- `ageMs`: integer, `0` to `400` inclusive (`PUBLIC_MAX_OBSERVATION_AGE_MS`).
- Every direction component is a finite number in `[-1, 1]`.
- V-DIR: `abs(norm - 1) <= 1e-3`, evaluated in IEEE-754 double precision exactly as written.
- V-HEMI: `shoulderLine.x > 0` (strict) whenever `shoulderLine` is present.
- V-DEP: `leftForearm` requires `leftUpperArm`; `rightForearm` requires `rightUpperArm`.
- A missing part is an omitted property. `null`, empty objects, zero vectors, sentinel numbers, unknown part names, and empty part sets are invalid.
- v2 requires exact keys at every object level. Any unknown key rejects the frame, including `__proto__`, which `JSON.parse` creates as an own property.
- Any state and field combination not in the table is invalid.

Invalid input is rejected whole. Directions are never renormalized, values are never clamped, and missing observations are never synthesized.

**Face and body independence.** Face Lost (`tracking.status: "lost"`) does not invalidate a valid upper-body observation in the same frame. Body states never change the meaning of the Face fields.

### 10.4 Coordinates: Camera Frame C

- Directions are unit vectors in Camera Frame C. It is right-handed and direction-only (no origin, no scale). Its axes are fixed to the camera and do not rotate with the subject.
- +X points toward the right edge of the **unmirrored** camera image, +Y toward the top edge, and +Z from the scene toward the camera.
- Part labels (`left…`, `right…`) name the subject's **anatomical** side, not an image side. An upright subject facing the camera has their anatomical left toward +X, so `shoulderLine.x > 0`.
- All directions are absolute in Camera Frame C, not relative to the torso.
- V-HEMI is a scope restriction. `shoulderLine` is published only while the torso faces the camera hemisphere. V-HEMI does **not** detect a mirrored capture source: a mirrored image yields a self-consistent mirror-world pose. v1 `face.position.x` mirrors the same way.
- Backend conversion to Camera Frame C is a producer responsibility. Presentation mirroring is a renderer responsibility. Neither is implemented in this package.

### 10.5 `observationId`, `ageMs`, and `failed`

- `observationId` identifies one upper-body observation within one producer session. Repeated frames may carry the same id. It is not a capture sequence number or a helper request id. It does not persist across producer sessions.
- `ageMs` is the producer-measured time, in whole milliseconds, from completion of the camera read of the observed frame to the snapshot taken for serialization. It is a lower bound on the true observation age. It excludes sensor exposure and driver buffering, serialization, pipes, bridges, sockets, browser delivery, and renderer scheduling.
- The 400 ms bound is a publication and expiry contract. It is **not** a measured or guaranteed physical end-to-end latency. Consumer freshness rules (per-observation deadlines, high-water marks) belong to the consuming units, not to this package.
- `failed` means that the Pose lane of this producer session failed terminally for an ordinary reason, and no further upper-body values will be published in that session. It says nothing about helper-process cleanup and never implies that cleanup succeeded.
- A containment-integrity failure is never represented as `failed`, `unavailable`, or `unobserved`. Its public handling is stream suppression (owner decision OD-D11), implemented by Native Core (§10.15).

### 10.6 Hardened parser and projection API

| Export                          | Purpose                                                                                     |
| ------------------------------- | ------------------------------------------------------------------------------------------- |
| `parsePublicMotionFrameText`    | Bounded text parser for v1 and v2; returns a canonical projection                           |
| `projectMotionFrameV1`          | Canonical copy of a valid v1 frame without unknown properties; throws `TypeError` otherwise |
| `isMotionFrameV2`               | Strict v2 type guard (exact keys, state, and numeric rules)                                 |
| `PUBLIC_MOTION_FRAME_MAX_BYTES` | `2048`: UTF-8 byte limit for one public MotionFrame text                                    |
| `PUBLIC_MAX_OBSERVATION_AGE_MS` | `400`: maximum `upperBody.ageMs`                                                            |
| `createDummyMotionFrameV2`      | Explicitly selected synthetic v2 generator (§10.8)                                          |

`parsePublicMotionFrameText(text: unknown)` returns:

```ts
| { ok: true; version: 1; frame: MotionFrame }
| { ok: true; version: 2; frame: MotionFrameV2 }
| { ok: false; reason: "not_string" | "too_large" | "invalid_json" | "unsupported_version" | "invalid_frame" }
```

Processing order:

1. Reject non-string input.
2. Reject text longer than 2048 UTF-8 bytes **before** JSON parsing.
3. `JSON.parse`. Duplicate keys keep the last value, as in standard JSON parsing. No custom grammar is used.
4. Discriminate `schemaVersion` exactly: `1` or `2`. Anything else, including `"2"`, is `unsupported_version`.
5. v1: existing lenient validation (`isMotionFrame`). v2: strict validation (`isMotionFrameV2`).
6. Build a new canonical object by explicit allowlisted projection, and return only that object.

Failure reasons are fixed strings. They never contain input text. The parser does not log.

**UTF-8 accounting.** The limit counts UTF-8 bytes, not UTF-16 string length. Surrogate pairs count 4 bytes. Unpaired surrogates count 3 bytes, as if encoded as U+FFFD. Input longer than 2048 code units is rejected without scanning. The implementation uses only ECMAScript string operations, with no DOM, Node.js, Electron, React, or Three.js dependency.

### 10.7 Canonical projection and privacy

- The projection rebuilds every nested object, reading only allowlisted keys. It never spreads input objects and never returns the parsed object.
- Key order: `schemaVersion, timestampMs, source, tracking, face, eyes, mouth, upperBody`. Inside `upperBody`: `state, observationId, ageMs, parts`. Part order: `shoulderLine, leftUpperArm, leftForearm, rightUpperArm, rightForearm`.
- v1: unknown properties are accepted under the existing lenient rules (subject to the 2048-byte limit) and removed at every nesting level.
- v2: unknown properties are rejected. The projection is still built independently of the validator.
- The serialized projection of any accepted input is at most **1229 bytes**. That is a construction bound: every unconstrained number at the 25-character JSON maximum, `observationId` at 2^53−1, and `ageMs` at 400.
- Raw landmarks, matrices, blendshapes, model indices, pixels, helper identifiers, request ids, paths, and diagnostics must never appear in a public frame. The projection guarantees that unapproved fields cannot survive re-serialization.

**Native-source requirement.** The general schema accepts both `source: "native"` and `source: "dummy"`. Both bridges and the Web Preview native path require `frame.source === "native"` after a successful parse.

### 10.8 Synthetic v2 dummy frames

`createDummyMotionFrameV2(timestampMs?, observation?)` is a separate, explicitly selected development generator. `createDummyMotionFrame` remains the default and still emits v1.

- `source` is `"dummy"`. Face fields equal `createDummyMotionFrame(timestampMs)` and keep animating with the timestamp.
- A non-finite `timestampMs` (`NaN`, `Infinity`, `-Infinity`) throws `RangeError`. The v1 generators are unchanged.
- Without `observation`, `upperBody` is `{ state: "unobserved" }`. The generator never invents observation identity or timing.
- With `observation: { observationId, ageMs }` (validated; out-of-range values throw `RangeError`), `upperBody` is `observed` with five synthetic directions that satisfy V-DIR, V-HEMI, and V-DEP.
- The directions are derived statelessly from `observationId` alone, never from `timestampMs` or `ageMs`. Frames with the same `observationId` therefore carry the same state and byte-identical parts. A new `observationId` may carry a different pose.
- The generator keeps no state. The caller is responsible for observation-id ordering and for non-decreasing `ageMs` across a synthetic sequence.
- It never accesses a camera, backend, model, or network. No application selects it automatically.

### 10.9 Migration and rollback boundaries

Consumer-first sequence (OD-D2): this shared protocol unit first, then the standalone bridge, the Electron bridge, and Web Preview acceptance, each adopting `parsePublicMotionFrameText`. Only after every consumer accepts v2, and every other required gate is satisfied, may a producer emit v2. Native output checkers keep using `parseNativeMotionFrameJson` for v1 output.

- **Version selection.** A producer process chooses its schema version once at startup. The bridges lock the version per producer session. Web Preview locks the version per WebSocket connection (§10.14).
- **Rollback:** before any dependent unit adopts it, this protocol unit can be reverted without affecting runtime behavior. After a v2 producer runs, returning to v1 needs a new producer session (and, for the standalone bridge, a bridge restart).

### 10.10 Activation restrictions

The v2 contract does not by itself enable multi-region tracking, Pose inference, camera use, v2 emission, or body rendering, and nothing in this package selects v2 at runtime. The experimental Windows development route (`TRACKING_SPEC.md` §20.12) is the only producer that emits v2, and the Web Preview primitive avatar maps its accepted observations (F1, `MOTION_MAPPING.md` §8). Stable release activation, other platforms, and formal platform qualification remain gated by the project owner.

### 10.11 Standalone bridge transport (P2)

`tools/motion-ws-bridge.mjs` keeps its endpoint (`ws://127.0.0.1:45731/motion`), its unmasked single-frame server-to-client text framing, and its single-chunk handshake. It imports `parsePublicMotionFrameText` from the source module, so it still runs before `@lvk/motion-protocol/dist` exists. It relays v1, and v2 for synthetic input. No producer emits v2.

**Input (stdin).** Input is framed at the byte level on LF. A line may be at most 2048 bytes, and a trailing CR counts toward the limit; the CR is stripped only after the size check. An oversized line is dropped and counted once, and parsing resumes after the next LF. Retained carry never exceeds 2048 bytes. Each complete line is decoded with a fatal UTF-8 decoder, so invalid UTF-8 is dropped rather than replaced. An unterminated final line at EOF is dropped. Empty and whitespace-only lines are ignored.

**Per line.** The bridge parses with the shared parser, requires `source === "native"`, and then applies the session checks. It serializes and encodes only the canonical projection, once per line. It never forwards raw input. A rejected line changes no state and is never logged.

**Producer session.** One bridge process is one producer session.

- The first accepted frame fixes the schema version. Frames of the other version are rejected.
- `timestampMs` must strictly increase across accepted frames.
- Client connects and disconnects, rejected input, and stdin EOF never reset this state. Only a new bridge process does.

**Replay.** For v1, the latest accepted projected frame is replayed to each new client, including after stdin EOF. v2 frames are never cached or replayed: a new or reconnecting client receives only later live frames.

**Connection bounds.** Each accepted socket gets a connection record in one of four states: `Handshaking`, `Rejecting`, `Open`, or `Closing`. A record holds at most one timer.

| Bound                                                     | Value   |
| --------------------------------------------------------- | ------- |
| Connection records                                        | 24      |
| Open clients                                              | 8       |
| Pending handshakes                                        | 8       |
| Handshake request (first chunk)                           | 4096 B  |
| Handshake timeout                                         | 2000 ms |
| Pending output per client (`writableLength` + next frame) | 8192 B  |
| Fixed rejection response                                  | ≤ 160 B |
| Rejection linger before destroy                           | 1000 ms |

- If 24 records or 8 pending handshakes already exist, a new socket is destroyed at once. It gets no record, response, or timer.
- A valid upgrade beyond 8 Open clients gets a fixed `503`. Other handshake failures keep their existing `400`, `404`, or `426`, now as fixed responses. Request values are never reflected.
- A client is disconnected, without waiting for `drain`, if the next frame would push its pending output above 8192 B. Other clients keep receiving. There is no per-client retry queue.
- Any client data after the upgrade closes that client.
- `destroy()` is only a termination request. A record releases its total capacity only on the socket's `'close'` event. An `Open` record that moves to `Closing` also keeps its Open-client charge until `'close'`. This is because Node.js keeps queued output and write callbacks alive until then (verified on Node.js v24 on Windows).
- **SIGINT:** the bridge stops listening, input, and broadcasting, then destroys every record in any state. It exits once all records have closed, and does not wait for peers to cooperate. No exit deadline is guaranteed beyond that.

**Retained payload budget.** The bridge enforces a budget of 106 240 B for retained payload:

- Open client queues: 8 × 8192 B.
- Handshake input: 8 × 4096 B.
- Rejection output: 24 × 160 B.
- Line carry: 2048 B.
- Cached v1 frame: 1233 B or less, budgeted as 2048 B.

This is **not** a process memory limit. It excludes Node.js runtime overhead, transient per-event allocations, and the bounded number of records, timers, and listeners. It also excludes OS socket and pipe buffers and browser receive queues. Sockets destroyed at acceptance are not counted as records. Event-loop delay and stdout pipe backpressure are not eliminated.

**Approved v1 behavior changes (OD-D5, OD-D12).**

- Unknown v1 properties are no longer relayed.
- Lines over 2048 bytes, invalid UTF-8, and an unterminated final line are dropped.
- Clients and handshakes are capped, and slow clients are disconnected.
- On SIGINT, open connections are destroyed instead of ended.

**Not in this unit.** Electron bridge changes (P3), Web Preview acceptance (P4), and stateful body freshness rules are out of scope. The Host and Origin policy is added by P2-O (§10.12). Revert this unit only while no v2 producer is enabled.

### 10.12 Bridge Host and Origin policy (P2-O standalone, P3-O Electron)

**Status:** implemented in both bridges: the standalone `tools/motion-ws-bridge.mjs` (P2-O) and the Electron in-process `apps/desktop/src/main/motionBridgeServer.ts` (P3-O). Both use the same allowlists, header parsing, rejection precedence, and fixed responses described below. Neither allowlist can be configured, extended, or bypassed through the environment. The endpoint is unchanged: `ws://127.0.0.1:45731/motion`, IPv4 loopback only.

The policy is checked during the handshake, before any upgrade. A rejected connection gets no `101`, no cached v1 frame, and no live v1 or v2 frame. It takes no Open-client charge and changes no producer-session state (version lock, timestamp, or cache). The policy applies to v1 and v2 alike, and the version lock is never consulted. This changes existing v1 behavior (owner decision OD-D7).

**Allowlists.** Values are compared exactly, after trimming only HTTP optional whitespace (ASCII SP and HTAB). There is no case folding, URL normalization, or prefix, suffix, substring, or wildcard matching.

| Header | Allowed values                                   | Missing                      | Present but not allowed (including empty) |
| ------ | ------------------------------------------------ | ---------------------------- | ----------------------------------------- |
| Host   | `127.0.0.1:45731`, `localhost:45731`             | `400`                        | `400`                                     |
| Origin | `http://localhost:5173`, `http://127.0.0.1:5173` | allowed (non-browser client) | `403`                                     |

Header names are compared case-insensitively.

- **Duplicates.** A second `Host` or `Origin` line gets `400`, even when the values are identical or the names differ only in case. Duplicates are detected before a value is stored, so a later line never overwrites an earlier one.
- **Malformed header lines.** Any of the following gets `400`, and the line is never skipped: a line without a colon, a header name that is not an HTTP token (including whitespace before the colon, an empty name, or non-ASCII characters), obsolete line folding (a line starting with SP or HTAB), or a bare CR or LF.
- **Present Origin.** A present but invalid Origin, including an empty value and `null`, is never treated as absent.

**Rejection precedence.** The first matching rule wins:

1. A request over 4096 B, without a header terminator, or with a malformed header line: `400`.
2. A duplicate `Host` or `Origin`: `400`.
3. A method other than `GET`, or a path other than `/motion`: `404`.
4. Not a WebSocket upgrade: `426`.
5. `Host` missing, empty, or not allowlisted: `400`.
6. `Origin` present and not allowlisted: `403`.
7. Open-client capacity reached: `503`.

Steps 3 and 4 keep the existing `404` and `426` responses for ordinary non-WebSocket requests. Those requests are rejected either way, so the order cannot authorize a connection. The `403` response is a fixed 116-byte constant. Every rejection response stays at most 160 B and reflects no request value.

**Resource rules unchanged.** Policy rejections use the existing `Rejecting` lifecycle: a fixed response, 1000 ms linger, then `destroy()`. The record keeps its total capacity until `'close'`. All §10.11 bounds, the connection-record rules, the D-N03 Open-charge retention, and the 106 240 B retained-payload budget are unchanged.

**Compatibility.** Node.js checkers and native tools that send `Host: 127.0.0.1:45731` and no `Origin` still connect. A Web Preview page loaded from `http://localhost:5173` (the OBS guide's URLs, such as `http://localhost:5173/?mode=obs&source=native`) or `http://127.0.0.1:5173` is expected to send an allowlisted `Origin`. This is **unverified**: no browser or OBS Browser Source run has exercised it. That manual check (AG-Priv-M) remains open. Pages on other ports, including `vite preview` on 4173, are rejected.

**Trust limits.** This policy is not authentication.

- It constrains only browser-originated subscriptions, because browsers set `Origin` themselves.
- Any local process can omit `Origin` or send an allowed value, and is trusted with MotionFrame content.
- Another local web application serving on `localhost:5173` or `127.0.0.1:5173` (for example, while the LVK dev server is not running) cannot be told apart from the Web Preview.
- Browser private-network or local-network restrictions are not relied on.
- No credentials, cookies, tokens, or negotiation are used.

**Automated qualification.** The two bridges are checked against one set of synthetic request vectors, `tools/motion-ws-origin-policy-cases.mjs`. That module writes the expected outcomes and the exact response bytes as literals and imports nothing from either bridge. Phase D-R1 refers to fixtures "O1–O15" and "H1–H5", but no design artifact defines them, so explicit case tables are used instead.

- `tools/check-motion-ws-origin-policy.mjs` (P2-O) checks the standalone bridge with in-memory sockets, real loopback sockets, and the bridge process on the production endpoint.
- `tools/check-electron-motion-bridge-origin-policy.mjs` (P3-O) builds the Electron bridge with electron-vite into a temporary directory outside the repository and checks the built output with in-memory sockets and fake timers, and with real loopback sockets.
- The P3-O checker runs 410 vectors against both the actual standalone bridge and the built Electron bridge, in memory and over real loopback. It compares each bridge with the expected contract, not with the other bridge. It compares the outcome, the exact response bytes, the `Sec-WebSocket-Accept` value, frame visibility (replay and live), Open-client capacity use, and producer-session state.
- The vectors cover all allowed combinations of both Host values, both Origin values or no Origin, header-name case, SP/HTAB trimming, and header order. They also cover the rejected Host, Origin, duplicate, malformed, and precedence cases.
- P3-O ran on Node.js 24.16.0 and on Electron 39.8.10's embedded Node.js 22.22.1 (`ELECTRON_RUN_AS_NODE=1`).
- No browser, OBS Browser Source, Electron window, packaged app, tracker, or camera was used.

**Gates.** AG-Priv requires both P2-O and P3-O on `main`, under the adopted gate contract (OD-D7). AG-Priv-M, the manual check that a browser and the OBS Browser Source connect with an allowlisted `Origin`, is not qualified. Synthetic HTTP requests do not establish browser or OBS compatibility. This policy does not activate v2.

### 10.13 Electron in-process bridge (P3a) and pipeline producer (P3b)

**Status:** `apps/desktop/src/main/motionBridgeServer.ts` validates, projects, and bounds its output like the standalone bridge (P3a). The endpoint is unchanged: `ws://127.0.0.1:45731/motion`, IPv4 loopback only. The exported functions and their synchronous call model are unchanged: `startMotionBridgeServer(onError?)`, `stopMotionBridgeServer()`, and `publishMotionFrameLine(line): boolean`. P3b changes only the producer side, in `nativePipeline.ts` and its internal stdout framer `trackerStdoutFramer.ts`: tracker stdout is framed with the bounded rules of §10.11 (TB-1), each line is published once (TB-2), and every pipeline run owns its tracker and its bridge session (P3b-F01, P3b-F02). P3b does not change the bridge module. P3-O adds the Host and Origin policy of §10.12 to this bridge's handshake, with the same allowlists, parsing, precedence, and fixed responses as the standalone bridge.

**Shared parser (OD-D5, OD-D8).** `@lvk/desktop` lists `@lvk/motion-protocol` (`workspace:*`) in `devDependencies`. electron-vite bundles `devDependencies` into the main-process output and externalizes only `dependencies`, so the parser is inlined into `out/main/index.js`. At runtime the app needs neither the workspace package, its `dist` directory, nor any repository path. Typechecking and building the desktop app therefore require `@lvk/motion-protocol` to be built first (`pnpm --filter @lvk/motion-protocol build`, as CI already does).

**Per line.** `publishMotionFrameLine` passes the line to `parsePublicMotionFrameText` (§10.6). It then requires `source === "native"`, the session's version lock, and a strictly increasing `timestampMs`. It serializes only the canonical projection, checks the 1229-byte payload bound, and encodes the frame once. It then commits the session state and writes the same buffer to each Open client of the current session.

- It returns `true` when the frame was accepted into the active producer session, whether or not a client is connected.
- It returns `false` for rejected input and when no session is active. Rejected input changes no state and is never logged.
- Rejected input includes JSON objects that only carry a `timestampMs`, dummy-source frames, and lines over 2048 bytes. Native Core always writes `source: "native"`.

**Producer session.** One bridge start is one producer session and one server generation. In the desktop app, one pipeline run starts exactly one bridge session and spawns at most one tracker (see **Pipeline ownership** below).

- The first accepted frame fixes the schema version. Frames of the other version are rejected.
- `timestampMs` must strictly increase within the session.
- v1: the latest accepted projected frame is replayed to each new client of the same session. v2: nothing is cached or replayed.
- A repeated start while a session is active changes nothing: same session, server, and error callback.
- Stop resets the version lock, the timestamp high-water mark, and the cache. The next start opens a new timestamp domain and may use the other version.

**Connection bounds.** The bounds, states, and rules of §10.11 apply unchanged: 24 records, 8 Open, 8 Handshaking, a 4096 B first chunk, a 2000 ms handshake timeout, 8192 B pending output per client, responses of at most 160 B, a 1000 ms linger, and CR-1 to CR-9. Pending output includes an unsent `101` response. The existing Electron handshake checks are kept; their `400`, `404`, and `426` responses are now fixed constants. A valid upgrade beyond 8 Open clients gets the new fixed `503`. P3-O inserts the §10.12 checks in the adopted order, with the fixed 116-byte `403`. Policy rejections use the same `Rejecting` lifecycle, the shared cross-generation record table, and the D-N03 Open-charge rule. A rejected request takes no Open charge, gets no `101`, replay, or live frame, and changes no version lock, timestamp, or cache. The non-policy upgrade test keeps its existing Electron semantics: the `Upgrade` value must contain `websocket`, while the standalone bridge requires exactly `websocket`. This difference only affects `426`; every upgrade in either bridge still passes the Host and Origin policy first.

**Shared ownership across server generations.** The bridge runs in the Electron main process. A stop does not end that process, and old sockets can outlive their server.

- The connection-record table and its Open and Handshaking charges are module-scoped and shared by every server generation. A restart never gets a fresh budget.
- Every record carries its owning generation. Only Open records of the current generation receive frames.
- Stop retires the session at once: no further publication or upgrade for that generation. It closes the listener, resets the session state, cancels timers, and destroys every record in any state without waiting for peers.
- A destroyed record keeps its total capacity until its socket's `'close'`. An Open record that moves to Closing also keeps its Open charge until then (D-N03). Each record is released exactly once.
- A new session may start while old records are still Closing. It can use only the capacity they do not hold. It never sees their frames, cache, timestamps, or version lock.
- Late events from an old generation are ignored. Its listener errors never reach the current `onError`. A late `'listening'` closes that listener again, and its connections are destroyed without a record. Socket data, errors, write-callback errors, and timers of its records change nothing. Its listener's `'close'` changes nothing.
- A bind error of the current listener still reaches `onError`. There are no retries, fallbacks, or extra listeners.
- No list of retired servers or sessions is kept.

**Stop status and resource release.** `stopMotionBridgeServer()` is a synchronous request. When the pipeline reports `motionBridgeStatus: "exited"`, the listener is closed, but old sockets may still be closing. Their capacity is released on their `'close'` events. The pipeline status contract is unchanged.

**Tracker stdout (P3b, TB-1 and TB-2).** The pipeline reads tracker stdout with a byte-level framer instead of `readline`. Tracker stderr keeps its `readline` reader. The framing rules are those of §10.11 for stdin:

- LF is the only delimiter. A line may be at most 2048 bytes, and a trailing CR counts toward the limit; the CR is stripped only after the size check.
- An oversized line is counted once and dropped, and framing resumes after the next LF. An oversized line still being discarded at EOF is not counted again.
- Each complete line is decoded with a fatal UTF-8 decoder, including multibyte sequences split across chunks. Invalid UTF-8 is counted and dropped, never replaced. A BOM is not stripped, as in P2: a BOM-only line is blank, and a BOM-prefixed frame is rejected by the parser.
- Empty and whitespace-only lines are ignored. An unterminated line at stdout EOF is counted and dropped, never parsed.
- The carry is one owned 2048-byte allocation. Input chunks are never retained.
- Each eligible line is passed to `publishMotionFrameLine` exactly once and synchronously. Only a `true` result counts as a received MotionFrame, so rejected lines never clear the no-frame startup warning.
- Stdout is never paused, throttled, or queued because of clients. There is no drain wait and no retry queue; a slow client is disconnected by the bridge (§10.11).
- The overflow, invalid-UTF-8, and EOF-partial counters are private bounded integers. They are not status fields, are never logged, and raw stdout is never stored or logged.

**Pipeline ownership (P3b-F01).** The bridge API carries no session token, so the pipeline enforces ownership. Each start opens a new run, which owns the tracker it spawns, that tracker's stdout and stderr readers, its no-frame startup timer, and the bridge session it starts.

- A retired run's callbacks change nothing: stdout data and EOF, stderr lines, tracker `'error'` and `'exit'`, bridge `onError`, and the startup timer. Only the current run's own tracker changes tracker status.
- Retiring a run detaches its stdout reader, resets its framing state, closes its stderr reader, and clears its timer. A retired tracker's stdout keeps draining and its output is discarded.
- One stop owns cleanup at a time; a repeated stop returns the same pending result. Stop retires the run before signalling, terminates only the tracker it captured, stops only the bridge session it captured, and clears the pipeline's tracker reference only while it still refers to that tracker. Old cleanup cannot stop a newer bridge session or clear a newer tracker.
- Termination escalation is unchanged: `SIGTERM`, then `SIGKILL` after 1500 ms. Each tracker has exactly one termination sequence. A stop that follows a bridge failure joins the sequence the failure started, and a sequence that already escalated is not restarted. The force-kill timeout is not treated as a confirmed exit. A tracker without a confirmed `'exit'` stays owned, the stop result keeps the `exited` status values but says in `lastMessage` that the exit is unconfirmed, and `start()` changes nothing except a fixed `lastError` until that tracker exits.
- Quit cleanup kills the tracker, retires the run, and stops the bridge session it owns.
- Every tracker keeps its `'error'` listener, and its stdout keeps an error absorber, so a late error is never an unhandled event.
- The public API stays synchronous, and the status contract is unchanged.

**Startup failures (P3b-F02).** If spawning the tracker throws synchronously after the bridge session started, the run is retired and that bridge session is stopped directly. This does not depend on status values. The status keeps the spawn error (`error` for both components), and a later stop changes nothing. An asynchronous spawn failure (`'error'` without `'exit'`) also retires the run and stops its bridge session. A bridge bind failure detaches the run's stdout reader, stops its bridge session, and terminates its tracker. The run ends when that tracker exits, and the tracker stays owned until then. The next start opens a fresh session: a new listener, clean framing, a new version lock and timestamp domain, and no replayed frame. There are no retries or fallbacks.

**Retained payload budget.** The adopted budget is 106 240 B (§10.11). It applies once to all server generations and pipeline runs together, not once per generation or run. The Electron path retains at most:

- Open client queues: 8 × 8192 B.
- Handshake input: 8 × 4096 B.
- Rejection output: 24 × 160 B.
- Producer carry: 2048 B. At most one stdout reader is attached at a time, and a retired reader holds no carry.
- One cached v1 frame: 1233 B or less, budgeted as 2048 B.

This is **not** a process memory limit. It does not cover Node.js and Electron runtime overhead or transient per-chunk and per-line allocations. It also does not cover the bounded number of records, timers, listeners, and retained tracker handles, or OS socket and pipe buffers and browser queues. Tracker stderr is outside the budget: its `readline` reader is unchanged and has no line bound. Event-loop delay and stdout pipe backpressure are not eliminated. No process memory, latency, or shutdown-time limit is claimed.

**Runtime qualification.** `tools/check-electron-motion-bridge-bounds.mjs` builds the bridge with electron-vite into a temporary directory outside the repository. It runs the built output with in-memory fake sockets and with real loopback sockets. It was run with Node.js 24.16.0 and with Electron 39.8.10's embedded Node.js 22.22.1 (`ELECTRON_RUN_AS_NODE=1`). On both, `destroy()` leaves queued output and pending write callbacks in place, all of them are released by `'close'`, and none run after it. Node's own connection count drops at `destroy()`, so it is not relied on. No Electron window, packaged app, tracker, or camera was used.

`tools/check-electron-motion-bridge-origin-policy.mjs` (P3-O, §10.12) checks the same electron-vite build of the bridge. Besides the shared vectors, it qualifies session isolation before the first frame, in a v1 session with a cached frame, in a v2-locked session, and across stop and restart. It also qualifies resource accounting for policy rejections:

- Rejection linger and delayed `'close'`.
- 24 lingering rejections exhausting record capacity.
- 10,000 repeated rejections with delayed closes.
- Stop while records are `Rejecting`.
- Restart while rejected records are still `Closing`.
- Late events from a retired generation.

Over real loopback, it checks the fixed endpoint, allowed and rejected requests, a half-open rejected peer destroyed by the linger, and stop and restart with a lingering peer.

`tools/check-electron-native-stdout-framing.mjs` (P3b) builds the stdout framer and the pipeline with electron-vite into a temporary directory outside the repository. It builds the pipeline twice: once with the bridge module external, so calls into the real built bridge can be recorded, and once with the bridge inlined as in the app. It runs them with fake processes, streams, sockets, and timers. It compares the framer with the P2 framer over seeded random streams and also spawns a local Node.js fixture over real pipes. It was run with Node.js 24.16.0 and with Electron 39.8.10's embedded Node.js 22.22.1. On Windows, a child's stdout EOF reaches the parent only when the child exits, and that exit retires the run first. EOF accounting is therefore qualified with fake streams. No Electron window, packaged app, native tracker, camera, or OBS was used.

**Known limits.**

- A tracker that never confirms its exit keeps `start()` refused until it exits or the app quits. There is no automatic recovery.
- Tracker stderr is still read by `readline` without a line bound.
- The stdout reader never pauses the tracker, so event-loop delay and OS pipe buffering remain the only backpressure. No latency bound is claimed.
- The Host and Origin policy filters browser origins; it is not authentication. Any local process can omit or forge `Origin`, and another local application serving from an allowlisted origin cannot be told apart from the Web Preview (§10.12, trust limits).

**Approved v1 behavior changes (OD-D5, OD-D7, OD-D12).**

- Unknown v1 properties are no longer relayed.
- Non-MotionFrame JSON, dummy-source frames, and lines over 2048 bytes are rejected. Such lines no longer clear the pipeline's no-frame startup warning.
- Clients and handshakes are capped, and slow clients are disconnected.
- Rejected sockets are destroyed after a 1000 ms linger.
- Stop destroys every connection, not only upgraded clients.
- Handshakes with a missing or non-allowlisted `Host`, a present non-allowlisted `Origin`, a duplicate `Host` or `Origin`, or a malformed header line are rejected (OD-D7). Clients that send `Host: 127.0.0.1:45731` and no `Origin` still connect.

**Tracker stdout behavior changes (P3b, TB-1).**

- Only LF ends a line; a lone CR no longer does.
- Lines over 2048 bytes and lines with invalid UTF-8 are dropped before publication.
- An unterminated final line at stdout EOF is dropped.

### 10.14 Web Preview native acceptance and observation freshness (P4)

The native WebSocket path uses `parsePublicMotionFrameText`. It accepts canonical v1 and v2 with `source: "native"` and applies the 2048-byte UTF-8 limit before JSON parsing. v1 keeps its existing numeric validation, and the projection drops unknown v1 properties at every level. v2 requires the exact public shape.

The first valid frame locks the connection to its schema version. Every accepted `timestampMs` must be strictly greater than the last accepted timestamp. Rejected frames leave the accepted frame, version and timestamp, body state, accepted-frame metrics, and whole-frame stale timer as they were. Rejections are counted privately with saturation. A valid frame with a body-only anomaly still updates Face, frame metrics, timestamp ordering, and the whole-frame stale timer.

Web Preview samples the renderer's monotonic `performance.now()` once at message-handler entry. For receipt time `r` and producer `ageMs = a`, the candidate deadline is `r + (400 - a)`. A valid repeat of the current observation can only tighten its deadline, using the minimum of the established and candidate deadlines. The producer timestamp is only for ordering. The 400 ms contract excludes unknown delays from capture, serialization, transport, and scheduling and provides no physical end-to-end latency guarantee.

- `observed` and `partial` supply usable parts through the inclusive deadline when their observation id equals the connection high-water mark. `readUpperBody()` evaluates the deadline at each use, including when no further messages arrive. The first evaluation after expiry releases the observation data and keeps only its id and deadline, so a later frame cannot revive the same id.
- Higher ids establish a new deadline and release the previous parts. A newer `no_detection` advances the high-water mark without supplying parts. Lower ids make that frame's effective body `unobserved`.
- Repeated ids require non-decreasing age, identical state, and identical canonical parts. An inconsistent repeat makes the effective body `unobserved` while preserving the last valid observation and deadline. Missing parts stay absent.
- `unobserved` and `unavailable` temporarily invalidate usable parts while preserving the high-water mark and deadline. A valid repeat can recover only within the original non-extending deadline. `failed` releases the observation data, latches for the remainder of the connection, and counts each subsequent non-failed body state as a violation. Valid Face data continues to flow.
- One observation and a fixed set of saturating counters give O(1) retention. A disconnect retires the whole connection. Reconnect, source switch, enable toggle, and unmount discard the old session state. An open connection's 1800 ms whole-frame stale fallback only clears its displayed Face frame and evaluates existing body expiry. Its version, timestamp, observation high-water mark, and terminal latch persist. Reconnect uses the existing 1000 ms delay.

The Face path receives the existing Face fields with their actual schema version, and avatar Face rendering continues to use the existing Face mapping. v1 supplies no body capability. The primitive avatar (F1) reads the effective body through `readUpperBodySession()` at every rendered frame. This read returns the same effective body as `readUpperBody()` together with an opaque identity of the current WebSocket connection. A new identity is created for every socket, so observation ids, which are scoped to one connection, never carry presentation state across a reconnect (P4-N04). The P4 acceptance, freshness, ordering, version-lock, and reset rules are unchanged. See `MOTION_MAPPING.md` §8 for the mapping and presentation rules.

**Deterministic evidence.** On Node.js 24.22.3, `tools/check-web-preview-motionframe-v2-acceptance.mjs` passed 34 cases against the production acceptance, freshness, connection, and hook code with an injected clock and fake WebSockets. Phase D-R1 S1–S14 passed, including the inclusive deadline, S9's deadline of 1314.2 ms and S10's deadline of 380 ms. N18 rejected both ASCII and multibyte input at 2049 bytes before `JSON.parse` and the checker accepted schema-valid 2048-byte input. The checker also covered both version-mix directions, the accepted-frame metrics, sticky failure, and retired socket and timer isolation.

**Gates.** P4 and F1 are dormant consumer support (AL-0). AG-P requires integration and verification of P1 through P4 on `main`. AG-Priv is satisfied by P2-O and P3-O. AG-Priv-M remains unqualified, and AL-1 through AL-4 remain blocked for stable release. The experimental Windows development route (`TRACKING_SPEC.md` §20.12) is separate from these levels. AG-F (F1 green, GLB unchanged) needs the project owner's acceptance of the F1 evidence. Renderer-visible body (AL-3) also needs AL-1 and AL-2. The 400 ms observation freshness contract is unchanged, and no physical end-to-end latency guarantee or #626 (AG-G) qualification is claimed.

### 10.15 Native Core v2 output (E7a)

`writeMotionFrameV2Json` (`motion_frame_writer.{h,cpp}`) writes the v1 fields with the same code as `writeMotionFrameJson`, then `upperBody`. The v1 output bytes are unchanged. The multi-region coordinator selects the version from `MultiRegionCoordinatorOptions::outputVersion`, which defaults to v1 and is read once per run. The production tracker's contained multi-region route selects v2 as a constant, so a session never switches versions. There is no option for it, and the Face-only routes always emit v1.

Each frame maps the existing non-blocking Pose snapshot. The first matching row applies:

| Private condition                                                             | Public result                         |
| ----------------------------------------------------------------------------- | ------------------------------------- |
| Containment compromise, at either integrity check or in the Pose lane outcome | no frame                              |
| Ordinary terminal Pose failure, also when the snapshot is contended           | `failed`                              |
| Snapshot contended                                                            | `unobserved`                          |
| No Pose worker; or lane not started, starting, stopping, or stopped           | `unavailable`                         |
| No record, or a record that is malformed or from another lane generation      | `unobserved`                          |
| Age above the lane's expiry or above 400 ms                                   | `unobserved`                          |
| Current record                                                                | `observed`, `partial`, `no_detection` |

- A lane that replaces its helper after a result timeout (`TRACKING_SPEC.md` §18.8) is not running, so it maps to `unavailable`, never to `failed`, which stays terminal.
- `observationId` is a per-session counter starting at 1. It advances when a newer record is first mapped to a public observation. Records that are never published take no id, and the capture sequence is never exposed.
- The age limit is compared in nanoseconds, inclusive. `ageMs` is then rounded down to whole milliseconds.
- Directions are written with 17 significant digits, so rounding cannot move a valid direction outside V-DIR or V-HEMI. The near-worst-case frame in the qualification smoke is 966 bytes, within the 2048-byte limit.

`tools/check-native-motion-frame-v2.mjs` parses the native lines with `parsePublicMotionFrameText` and checks the session rules of §10.5. It uses synthetic capture and helpers only. No camera, real Pose model, bridge, or Web Preview was used with native v2 output.

### 10.16 Rust bridge of LVK Studio

**Status:** implemented in `apps/desktop-tauri/src-tauri/src/motion_bridge/` and used by LVK Studio for its OBS output. The public contract does not change: the endpoint, the message format, the §10.12 policy, and the §10.11 bounds are those of the existing bridges.

**Activation.** Off by default. No port is open at launch, for the simulation, after selecting a source or the OBS output, or in a native session started without it. Only an explicit start of a native session with the OBS output opens the bridge, for exactly that session. The webview passes one boolean; the address is fixed.

**Handshake.** The same allowlists, header parsing, precedence, and fixed responses as §10.12. Like the Electron bridge that it is meant to replace, it requires the `Upgrade` value to contain `websocket`, ignores bytes after the header terminator of the first chunk, and does not check the HTTP version, `Sec-WebSocket-Version`, or the form of `Sec-WebSocket-Key`.

**Publication.** It takes only frames that the Rust native runtime has validated (`NativeMotionFrame`), never text. The rules are those of §10.13: the first published frame fixes the version, `timestampMs` strictly increases, the serialized projection is at most 1229 bytes, v1 replays its latest frame to a new client of the same session, and v2 is never cached. A refused frame changes nothing. Each frame is serialized once. The text can differ from the Electron bridge in how a number is written (`5.0` for `5`, `-0.0` for `0`), never in its numeric value, key order, or keys.

**Producer.** The producer is the stdout reader of one native session. It publishes each frame after the runtime has accepted it: valid, of the version of the session's route (v1 for the dummy and the face-only camera route, v2 for the upper-body route), and with a greater `timestampMs` than the one before. Rejected and repeated lines are never published. Nothing is synthesized: when Native Core sends nothing, for example after it has ended, clients get nothing. A v2 frame is sent with the `upperBody` of Native Core as defined in §10.3; the private `effectiveUpperBody` of the app is not part of it.

**Session and generation.** One start is one producer session and one generation. Listener, connections, and publication state are one value behind one lock, and at most one exists.

- Ending a session drops that value: the listener and every connection are closed, in any state and without waiting for peers, before the call returns. A handle of an ended session can never publish again, also not into a later session.
- A second start is refused while a session is active. An occupied port fails the start with its own error; no other port is tried, and the other socket is left alone.
- One worker thread per session accepts connections, reads, and retries unsent output every 5 ms, because the Rust standard library cannot wait for several sockets. Its end is confirmed for at most 1 s. If it is not confirmed, the result says so, and no session starts until it is.
- There is no automatic restart.
- In LVK Studio the bridge listens before Native Core is launched, and a start without a listener launches nothing. The generation ends with the native session, however that ends, before the runtime waits for the process. The next session starts only when the end of both is confirmed.

**Bounds.** The table of §10.11 applies unchanged. A record owns its socket and its unsent output and leaves the table only by being dropped, which releases both at once. Capacity is therefore never free while its resources are still held, and since generations never exist side by side, a restart neither multiplies nor loses capacity. The application buffers that can be retained at one time are:

- Unsent output: 8 Open clients × 8192 B. It includes an unsent `101` response and the rest of a partial write.
- Input: one buffer of 4097 B for all connections. Nothing a client sends is kept.
- Rejection output: none. The responses are constants.
- Messages: the v1 frame for replay and the frame being published, at most 1233 B each.

That is 72 099 B, within the adopted budget of 106 240 B. It is **not** a process memory limit: it excludes the records themselves, the worker's stack, and short-lived allocations during a handshake or publication. It also excludes the socket buffers of the operating system, which can be much larger. The system may keep a closed socket's unsent data for a while, and new connections wait in its backlog until the worker accepts them.

A publication writes to the clients on the caller's thread. It never waits for one: a client that would need more than 8192 B is closed.

**Trust limits** are those of §10.12: the policy restricts browser pages and authenticates nobody. Any local process can connect without an `Origin`.

**Qualification.** The Rust tests cover the bounds, partial writes, and deadlines with fake streams and a controlled clock, and the lifecycle over real loopback sockets. `tools/check-tauri-motion-bridge.mjs` runs the actual bridge at its endpoint against the shared vectors of §10.12 in a v1 and a v2 session, the shared MotionFrame vectors, and the unchanged Web Preview connection module with Node.js's WebSocket. It then runs the native runtime of LVK Studio with the real Native Core dummy route as the producer and the same module as the consumer: output off and on, an occupied port, stop, restart, and shutdown. The camera routes are covered with fake trackers. All of this runs on Linux and on Windows Server in CI. No OBS Browser Source, LVK Studio window on Windows, or camera was used.
