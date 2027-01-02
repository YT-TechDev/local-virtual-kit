# Development Policy

This document defines workflow, verification, reporting, and documentation maintenance rules.

---

## 1. Core Principles

- Design before implementation.
- Keep boundaries explicit.
- Prefer small PRs.
- Avoid unrelated edits.
- Make debugging easy.
- Keep camera processing local.
- Do not over-engineer early-release work.
- Do not repeat completed setup work.

---

## 2. Git Policy

- Never push directly to `main`.
- Use a dedicated branch for each task.
- Create a PR for changes.
- Keep PRs small and reviewable.
- Do not mix docs cleanup, dependency changes, and feature work unless required.

Branch examples:

```txt
docs/streamline-agent-instructions
chore/setup-workspace
feat/motion-protocol
feat/basic-r3f-preview
feat/native-tracker-skeleton
feat/electron-shell
```

---

## 3. Change Policy

Before editing:

1. inspect the current branch and target branch state
2. read `docs/AGENTS.md`
3. read only task-relevant docs
4. identify the smallest useful change

During editing:

- preserve architecture boundaries
- avoid unrelated refactors
- avoid compressed unreadable implementation
- keep shared types explicit
- do not add dependencies unless needed for the current task

---

## 4. Verification Policy

Run available checks only. Do not claim success for commands that were not run.

- Daily CI provides build and regression feedback on pull requests to `main` and pushes to `main`.
- Run targeted detailed native validation when a change affects the behavior it covers. Changes to Core lifecycle, containment, privacy, IPC, concurrency, or public contracts require relevant focused validation.
- Platform activation and release decisions require the complete applicable qualification evidence. Daily CI success does not replace any required qualification evidence.
- Reserve proofs of concept for material technical uncertainty, substantial Core changes, or release preparation. Independent audits and exhaustive campaigns are outside routine development.

For documentation-only changes, `pnpm format:check` is the minimum expected check unless the task says otherwise. Runtime and hardware checks may be marked not run when they are outside the change scope.

Local/manual validation claims require real local evidence. Do not claim OBS Browser Source, webcam/OpenCV, LVK Studio GUI, OS camera permission, or native hardware validation from Codex Cloud, headless CI, or a machine without the required GUI, camera, permissions, native build, and application under test. Use `docs/LOCAL_RUNTIME_CHECKLIST.md` for local runtime evidence, `docs/OBS_BROWSER_SOURCE_GUIDE.md` for OBS Browser Source validation, and `docs/TRACKING_BACKEND_EVALUATION.md` for diagnostics evidence and backend evaluation notes.

Common workspace checks:

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
pnpm lint
```

Targeted examples:

```bash
pnpm --filter @lvk/motion-protocol build
pnpm --filter @lvk/motion-protocol typecheck
pnpm --filter @lvk/web-preview build
pnpm --filter @lvk/web-preview typecheck
```

Current native and local transport checks:

```bash
cmake -S native/tracker-core -B native/tracker-core/build -DCMAKE_BUILD_TYPE=Release
cmake --build native/tracker-core/build --config Release
node tools/check-native-tracker-output.mjs native/tracker-core/build/lvk-tracker-core
pnpm test:motion-ws-bridge
```

Use targeted smoke checks when they match the change. If a script does not exist, say so clearly.

For manual checks of LVK Studio, including its native session controls, diagnostics, and settings, use the [LVK Studio part of the local runtime checklist](LOCAL_RUNTIME_CHECKLIST.md#lvk-studio-desktop-app). Keep validation local-only: do not send diagnostics over the network. A check of the Studio UI does not imply camera, hardware, OBS Browser Source, Native Core tracking, or frame-processing behavior unless those paths were actually exercised.

---

## 5. Documentation Policy

Use documentation as source-of-truth, not as a prompt dump.

Rules:

- Keep `docs/AGENTS.md` short and global.
- Put product scope only in `REQUIREMENTS.md`.
- Put system boundaries only in `ARCHITECTURE.md`.
- Put technology/package/dependency rules only in `TECH_STACK.md`.
- Put native tracking output intent only in `TRACKING_SPEC.md`.
- Put MotionFrame schema only in `MOTION_PROTOCOL.md`.
- Put renderer mapping rules only in `MOTION_MAPPING.md`.
- Put sequencing only in `ROADMAP.md`.
- Put workflow/reporting/checks only in this file.
- Put reusable copy-ready prompts only in `AI_IMPLEMENTATION_PROMPT.md`.

Avoid:

- fixed stale "next task" instructions
- duplicating the same architecture paragraph in every file
- telling agents to read every document for every task
- embedding long coding prompts inside design docs
- adding fields to docs that do not exist in current code

---

## 6. PR Body Policy

A PR body should include:

```txt
## Summary
- ...

## Changes
- ...

## Verification
- [ ] command — result or reason not run

## Notes
- ...

## Notion
- updated, or Notion-ready log provided
```

---

## 7. Final Report Format

Final responses to the project owner should be written in Japanese and include:

```txt
作業ブランチ:
PR URL:
作業概要:
変更ファイル:
修正箇所:
実行した確認:
エラー・未解決事項:
Notion記録:
次にやるべきこと:
```

---

## 8. Notion Policy

At the end of each implementation task, update the Notion note named `Local Virtual Kit` or `LVK` when available.

The Notion log must be written in Japanese.

Record:

- implemented changes
- errors
- decisions
- verification results
- PR URL
- next actions

If Notion is unavailable, output a Japanese Notion-ready work log in the final report.

---

## 9. Definition of Done

A task is done when:

- requested files are changed
- unrelated files are not changed
- available checks are run or honestly marked as not run
- limitations are documented
- PR is created when changes exist
- Notion work log is updated or provided
- next step is clear
