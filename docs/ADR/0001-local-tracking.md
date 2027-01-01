# ADR 0001 — Keep capture and helper IPC inside Native Core

Status — Implemented (retrospective)

## Context

Face and Pose need the same camera input. Opening the device in each helper or desktop would create competing capture sessions and give multiple processes control of the camera.

## Decision

Native Core opens the selected camera and owns the tracking helpers. For the upper-body route it shares captured input across the Face and Pose lanes. Helper frames and results travel through private local channels. Only validated motion reaches the renderer.

## Consequences

Both desktop shells can use the same tracking pipeline. Native Core must bound frame transport, validate helper replies, and clean up children on every exit path. A new backend must meet these requirements without exposing images or helper output to the UI.

## Evidence

[Tracking specification](../TRACKING_SPEC.md) · [Helper session](../../native/tracker-core/src/helper_process_session.cpp) · [Original IPC decision](legacy/TRACKING_HELPER_PROCESS_H2_IPC_DECISION.md)

[Decision index](README.md)
