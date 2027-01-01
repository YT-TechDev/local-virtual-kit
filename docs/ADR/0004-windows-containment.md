# ADR 0004 — Require contained Windows tracking sessions

Status — Implemented (retrospective)

## Context

A tracker can own several helper processes. Losing the desktop or restarting before a previous session has stopped can leave processes using the camera.

## Decision

For Studio on Windows, Rust owns the session Job Object. The upper-body path additionally requires contained admission before Native Core runs the multi-region pipeline. If ownership cannot be established, refuse the start. Confirm cleanup before permitting a replacement session.

## Consequences

Some host Job configurations can prevent startup. Falling back to an uncontained process would defeat the cleanup guarantee. Native Core still controls the helpers within an admitted session.

## Evidence

[Windows launcher](../../apps/desktop-tauri/src-tauri/src/native_runtime/windows_job.rs) · [Upper-body admission](../../apps/desktop-tauri/src-tauri/src/native_runtime/windows_admission.rs) · [Native contract](../TRACKING_SPEC.md)

[Decision index](README.md)
