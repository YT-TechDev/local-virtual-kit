# Architecture decision records

Read the [architecture](../ARCHITECTURE.md) for current responsibilities. These records explain why the boundaries exist and which trade-offs follow. The linked specifications define the exact contracts.

## Implemented decisions

Records 0001 to 0006 are retrospective and describe [the reviewed implementation](https://github.com/YT-TechDev/local-virtual-kit/tree/662a64e3a399fe343ebd52db1cc1ff62f9b5e766). Numbers identify records, not the order in which features shipped.

- [0001 — Keep capture and helper IPC inside Native Core](0001-local-tracking.md)
- [0002 — Use MotionFrame as the renderer contract](0002-motionframe.md)
- [0003 — Use LVK Studio as the default development desktop](0003-studio.md)
- [0004 — Require contained Windows tracking sessions](0004-windows-containment.md)
- [0005 — Make OBS output an explicit local session](0005-obs-output.md)
- [0006 — Bound Pose recovery in Native Core](0006-pose-recovery.md)
- [0007 — Retire Electron](0007-retire-electron.md)

## Earlier decisions

The [historical index](legacy/README.md) separates technical choices from approvals for individual implementation steps. Each approval applies only to its recorded scope. The [H2 index](../archive/helper-process/TRACKING_HELPER_PROCESS_H2_DOCS_INDEX.md) also covers proposals, tests and closeouts.

## Maintaining the record

Use a new numbered record for a lasting decision that changes a component boundary or constrains future implementations. Include the context, choice, consequences and evidence. Mark proposals explicitly. When a decision changes, link the new record from the old one and retain the original rationale. Keep operational steps, test reports and release notes in their own documents.
