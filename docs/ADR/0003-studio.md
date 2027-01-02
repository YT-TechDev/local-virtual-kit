# ADR 0003 — Use LVK Studio as the default development desktop

Status — Implemented (retrospective)

Later change — [ADR 0007](0007-retire-electron.md) retires the separate Electron command described below. The original text is unchanged.

## Context

The desktop needs a local 3D preview and controls for starting and stopping a native session. Those controls must also work when OBS and Web Preview are absent.

## Decision

The desktop development command starts Studio with Tauri v2. React renders the interface and reads session snapshots. Rust owns process supervision, validates tracker output and exposes bounded state over Tauri IPC. Simulation starts stopped. Starting a camera session requires explicit user action.

## Consequences

Studio can run without a browser server. The polling UI may miss intermediate frames, so Rust handles frame acceptance before updating the snapshot. The separate Electron command still exists at this baseline. Removing it is a separate decision.

## Evidence

[Desktop commands](../../package.json) · [Studio](../../apps/desktop-tauri/README.md) · [Launch boundary](../../apps/desktop-tauri/src-tauri/src/native_runtime/process.rs) · [v0.17.0](../releases/v0.17.0.md)

[Decision index](README.md)
