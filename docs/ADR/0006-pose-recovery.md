# ADR 0006 — Bound Pose recovery in Native Core

Status — Implemented (retrospective)

## Context

Pose may time out while Face continues. Unbounded retries could repeatedly launch a slow helper, and the desktop may miss short recovery states.

## Decision

Native Core classifies the failure, confirms cleanup and applies the bounded replacement budget. A sustained healthy period can restore that budget. Studio validates the available recovery records and displays the latest evidence for the active session.

## Consequences

Pose can remain unavailable after exhaustion or a terminal failure. Missing evidence does not establish success. Diagnostics cannot initiate retries or change the budget. Recovery stays outside the public MotionFrame contract.

## Evidence

[Worker](../../native/tracker-core/src/pose_lane_worker.cpp) · [Budget](../../native/tracker-core/src/pose_recovery_policy.h) · [Studio parser](../../apps/desktop-tauri/src-tauri/src/native_runtime/pose_recovery.rs) · [Diagnostics](../POSE_RUNTIME_DIAGNOSTICS.md)

[Decision index](README.md)
