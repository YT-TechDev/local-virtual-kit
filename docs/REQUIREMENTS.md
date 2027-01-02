# Requirements

Local Virtual Kit (LVK) lets a user animate an avatar locally, inspect tracking in LVK Studio and optionally show the avatar in a browser or OBS Browser Source. The current distribution is a source-based development release. Camera tracking, upper-body tracking and OBS output remain experimental.

## 1. Desktop workflow

[LVK Studio](../apps/desktop-tauri/README.md) is the default desktop app. The Electron app remains available in this checkout. The following requirements describe Studio.

- Open with Simulation selected and stopped, the camera inactive and OBS output off. Selecting a source or enabling output must not start a session.
- Let the user preview the built-in avatar with simulated motion without a camera, tracker build, model files or a Web Preview server.
- Support one active source at a time. Offer Native Core with dummy input for camera-free integration checks. On Windows, offer camera tracking for Face and a separately opted-in Camera + Upper Body route.
- Use the Face and Face + Upper Body mode controls for Simulation. The selected native source determines the actual tracking pipeline. Changing simulation mode must never activate a camera or launch a helper.
- Provide local settings, face calibration, English and Japanese controls, and session diagnostics. Restore saved preferences without resuming a session or enabling OBS output.
- Explain failed starts and missing prerequisites. Require confirmed cleanup before starting a replacement session.

## 2. Tracking and privacy

Native Core owns capture, tracking and helper lifecycle. Keep camera frames, model inputs and private helper messages local. Do not upload frames, send telemetry, run remote inference, download models at runtime or start hidden network services.

The renderer consumes validated [MotionFrame](MOTION_PROTOCOL.md) data independently of the tracking backend. Face-only native routes use v1. The experimental upper-body route uses v2. Preserve facial motion when Pose observations are partial, stale or unavailable and Face is still producing valid results. Apply the [renderer mapping](MOTION_MAPPING.md) for missing observations.

Distinguish ordinary loss of detection from a failed helper. Show the latest available [Pose recovery evidence](POSE_RUNTIME_DIAGNOSTICS.md) for the current session. Missing evidence does not establish recovery. Native Core controls retries. Diagnostics must not expose camera images, raw landmarks, private paths or raw helper output.

## 3. Web Preview and OBS

Studio must support local preview without an output listener. For an explicitly enabled native session, publish validated motion on loopback only. If the output port is occupied, report the conflict and leave the other process alone. Stop output with the session.

[Web Preview](OBS_BROWSER_SOURCE_GUIDE.md) renders its own avatar and requires a separate server in the development workflow. Its local GLB workspace belongs to the browser profile and origin. An OBS Browser Source has its own profile. Studio currently uses the built-in avatar.

## 4. Success criteria

- A user can start and stop simulation, navigate Studio and change settings without opening a camera.
- A dummy Native Core session drives the avatar and stops cleanly. The next session starts without stale motion or diagnostics.
- On supported Windows hardware, a user can explicitly start and stop camera tracking. Face and upper-body behavior must be checked separately.
- A user can enable local output and view motion in Web Preview. Verify OBS presentation and reconnection in an actual OBS Browser Source before claiming OBS compatibility.

These are acceptance criteria. See the [local runtime checklist](LOCAL_RUNTIME_CHECKLIST.md) for the evidence each check requires. Browser tests alone cannot establish desktop persistence, hardware behavior or broadcast stability.

## 5. Scope limits

Current scope excludes full Live2D or VRM support, hand and full-body tracking, a native OBS plugin, accounts, payments, a marketplace and cloud sync. The separate R3F flow library remains optional. Do not assume a packaged installer or production readiness.

See the [architecture](ARCHITECTURE.md) for ownership boundaries, the [roadmap](ROADMAP.md) for planned work and the [release history](releases/README.md) for earlier milestones.
