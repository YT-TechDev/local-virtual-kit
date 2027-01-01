# ADR 0005 — Make OBS output an explicit local session

Status — Implemented (retrospective)

## Context

Studio can render directly from its session snapshot. An OBS Browser Source runs separately and needs a way to receive validated motion without camera access.

## Decision

Start the Studio bridge only when the user starts a session with OBS output enabled. Bind the fixed loopback endpoint, enforce the Host and Origin policy, and limit each producer session to validated MotionFrames. Retire the listener and clients with that session.

## Consequences

Local preview needs no listener. OBS still needs the separate Web Preview server. A port conflict can block an output-enabled start. Studio must leave the other process alone and report the conflict.

## Evidence

[Bridge](../../apps/desktop-tauri/src-tauri/src/motion_bridge/mod.rs) · [Handshake](../../apps/desktop-tauri/src-tauri/src/motion_bridge/handshake.rs) · [OBS guide](../OBS_BROWSER_SOURCE_GUIDE.md)

[Decision index](README.md)
