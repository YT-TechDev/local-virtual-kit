# ADR 0002 — Use MotionFrame as the renderer contract

Status — Implemented (retrospective)

## Context

The renderer needs stable motion semantics across simulated input, camera backends and desktop shells. Upper-body results can arrive less often than facial motion.

## Decision

Keep MotionFrame independent of the tracking library and UI framework. The existing face-only routes use v1. The opt-in upper-body route adds observations in v2 while retaining the face semantics. Consumers validate the version and freshness before applying motion.

## Consequences

Web Preview can use the same mapping across producers. A new facial frame alone cannot establish that an earlier Pose observation is fresh. Protocol changes require coordinated producer and consumer tests across languages.

## Evidence

[Protocol](../MOTION_PROTOCOL.md) · [Mapping](../MOTION_MAPPING.md) · [Shared package](../../packages/motion-protocol/src/index.ts) · [Preview acceptance](../../apps/web-preview/src/motion/nativeMotionFrameAcceptance.ts)

[Decision index](README.md)
