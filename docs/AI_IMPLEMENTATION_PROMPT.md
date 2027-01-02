# AI Implementation Prompt

Fill in the task details before handing this prompt to an implementation agent. Use the current Issue or PR for scope and the repository for commands.

Use Codex for focused documentation, tooling, tests and isolated fixes. Route complex Native Core, desktop lifecycle, privacy, packaging and cross-runtime work to Claude Code. Reserve hardware checks and product decisions for the owner.

## Copy-ready prompt

```txt
Work only in YT-TechDev/local-virtual-kit.

Task and rationale: [Issue or PR, expected behavior and why it matters]
Starting point: [latest verified main or the existing PR head for a correction]
Allowed changes: [files or subsystem]
Non-goals: [excluded changes]
Acceptance criteria: [observable outcomes and regression cases]
Validation: [exact commands, required environment and manual checks]
Authorized actions: [local edits, commit, push or Draft PR as requested]
Stop conditions: [task-specific blockers]

Before editing
1. Read docs/AGENTS.md first. Verify the current GitHub base, target Issue or PR,
   branch state and relevant checks. Preserve unrelated local changes.
2. Read the relevant source and tests. Consult only the focused documents below.
3. If the target, ownership, approval or required evidence is unclear, report the
   smallest missing item. Do not silently expand scope or weaken checks.

Where to look
- Product scope and ownership: docs/REQUIREMENTS.md and docs/ARCHITECTURE.md.
- Decision rationale: docs/ADR/README.md. Historical approvals apply only to their
  original tasks.
- Studio controls, runtime sources and browser tests: apps/desktop-tauri/README.md.
- Windows setup and Native Core builds: scripts/windows/README.md.
- Native tracking and recovery: docs/TRACKING_SPEC.md and docs/POSE_RUNTIME_DIAGNOSTICS.md.
- Backend evaluation: docs/TRACKING_BACKEND_EVALUATION.md.
- MotionFrame and rendering: docs/MOTION_PROTOCOL.md, packages/motion-protocol
  and docs/MOTION_MAPPING.md.
- Web Preview and OBS: docs/OBS_BROWSER_SOURCE_GUIDE.md and the relevant renderer code.
- Checks and evidence: docs/DEVELOPMENT_POLICY.md and docs/LOCAL_RUNTIME_CHECKLIST.md.

Implementation
- Use a dedicated branch for new work. For corrections, keep the existing PR branch.
  Never push directly to main, rewrite shared history or merge a PR.
- In Codex Cloud, use the provided checkout and UI for GitHub operations.
  Do not run git fetch, git pull, git remote add, git push or gh commands there.
- Keep the diff focused. Do not change dependencies, public contracts, permissions
  or network behavior without explicit scope.
- Keep camera access, tracking and helper lifecycle in Native Core. The desktop
  supervises Native Core. Keep Web Preview independent of the tracking backend.
- Preserve explicit camera activation, local-only processing and bounded diagnostics.
  Do not add telemetry, cloud upload, remote inference or runtime downloads.
- Keep MotionFrame framework-independent. Change fields or semantics only for an
  explicit contract task with matching source, tests and documentation.
- Keep renderer mapping typed. The separate R3F flow library remains optional.

Verification and delivery
- Run the specified checks and report exact commands and results. Distinguish
  browser simulation from desktop persistence, camera, hardware and real OBS tests.
- Use English for code, repository text, commits and PRs. Keep private data,
  raw tracking data, helper output and session URLs out of public artifacts.
- Only perform authorized GitHub actions. Do not merge, tag, release, publish
  or submit external records as part of an implementation handoff.
- Report in Japanese using docs/AGENTS.md. Include the branch and SHA, PR URL
  if created, changes, validation, untested behavior, blockers and follow-up.
```

## Maintenance

Keep shared rules in [AGENTS.md](AGENTS.md) and verification policy in [DEVELOPMENT_POLICY.md](DEVELOPMENT_POLICY.md). Keep release plans, version pins and task-specific commands out of the reusable prompt.
