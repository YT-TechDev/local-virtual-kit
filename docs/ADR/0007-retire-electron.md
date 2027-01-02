# ADR 0007 — Retire Electron

Status — Implemented

## Context

[ADR 0003](0003-studio.md) made LVK Studio the default desktop and left the removal of Electron as a separate decision. Until then, two apps owned the same responsibilities: shell, settings, Native Core supervision, Windows containment and the local OBS output. Every change to the admission contract or to the bridge needed two implementations and two sets of checks.

The Electron app also brought its own toolchain. It accounted for 462 of the 734 packages in the lockfile, and every workspace install downloaded an Electron binary and ran Electron's native module step, also for work on Studio or Web Preview alone.

An inventory before the removal found that Studio covers the supported workflows: the dummy, camera and upper-body routes, settings, face calibration, diagnostics, the OBS output and the contained Windows launch. What only Electron offered is a set of development options, listed under Consequences.

## Decision

LVK Studio (`apps/desktop-tauri`, Rust / Tauri v2) is the only desktop app. `apps/desktop`, its Node-API Job owner, its packaging configuration, its dependencies, commands and checkers are removed. There is no second desktop framework and no compatibility layer.

`pnpm dev:desktop` keeps its meaning, and `pnpm dev` is a shorter name for it. Before, `pnpm dev` started Electron and Web Preview together. Starting Studio does not automatically activate the camera, tracking, or OBS output. Development mode starts a loopback-only Vite server.

Checks of contracts that outlive Electron moved to the remaining components before the Electron checkers were removed.

## Alternatives considered

- **Keep both apps.** This preserves a fallback, but each containment or transport change stays twice as expensive, and the larger dependency graph has to be maintained for an app that is no longer the default.
- **Keep the source outside the workspace.** It would stop being built and tested while looking supported. Git history and the v0.17.0 source archive already preserve it.
- **Keep only the Job owner and its checkers.** They verify an owner that no longer ships, and would keep Node-API and Electron requirements in the native checks.
- **Wait for Windows distribution.** Packaging does not depend on Electron. Waiting would prolong the double maintenance without adding evidence about Studio.

## Consequences

The workspace has four importers instead of five and 272 lockfile packages instead of 734. No other package was added or changed. A clean install runs no dependency install script and downloads no Electron binary. `electron-to-chromium`, which stays in the lockfile, is browser version data of `browserslist` and not part of Electron.

Some development options of the Electron app have no counterpart in Studio:

- The OpenCV Haar cascade detector and `LVK_FACE_CASCADE_PATH`. Native Core keeps the detector on its command line.
- Camera tracking started from the desktop on Linux or macOS. Studio's camera sources are Windows-only; elsewhere, use the Native Core command line with the standalone bridge.
- Camera tracking with any installed MediaPipe version. Studio accepts only the verified build.
- The runtime capabilities panel. Use `lvk-tracker-core --print-runtime-capabilities`, or the doctor on Windows.
- The packaging and updater skeleton. LVK never published an Electron build.

Studio does not read the settings of the Electron app. Specifications that recorded Electron qualification results keep them as marked history. They are not evidence for Studio.

## Preserved runtime boundaries

- On Windows, the tracker starts suspended inside a private kill-on-close Job Object with verified membership. There is no uncontained fallback ([ADR 0004](0004-windows-containment.md)).
- The upper-body route needs the explicit development opt-in and the private admission capability. Native Core still decides, and a direct `--dev-multi-region` start is refused.
- A session ends only after confirmed cleanup, which also fences restarts. Frames and diagnostics of an earlier session cannot reach a later one.
- The OBS output is off at every launch, binds only to loopback and keeps its Host and Origin policy, connection bounds and frame validation ([ADR 0005](0005-obs-output.md)).
- Camera activation stays explicit. Camera frames, private paths and raw helper output stay out of the webview.
- Native Core tracking, recovery budgets, deadlines and the MotionFrame schema are unchanged.

The activation guard now permits the upper-body flag in exactly one source file, Studio's launch plan, and its negative controls include the return of the retired Electron path.

## Verification evidence

- [Activation guard](../../tools/check-multi-region-activation.mjs) — static checks of the single launch path, with 26 mutations that it must detect.
- [Native admission](../../tools/check-native-contained-admission.mjs) — Native Core's admission cases and production refusals, which only an Electron checker ran before.
- [Launcher admission tests](../../apps/desktop-tauri/src-tauri/src/native_runtime/windows_admission_tests.rs) — the actual Rust launcher against Native Core's gate, including complete admitted sessions with test qualification evidence, and hosts that are refused before the capability is examined.
- [Bridge compatibility](../../tools/check-tauri-motion-bridge.mjs) — the Rust bridge against the Host and Origin vectors and the MotionFrame vectors that the Electron bridge was checked with.
- [Tracking specification](../TRACKING_SPEC.md) §20.9 to §20.12 and [Motion protocol](../MOTION_PROTOCOL.md) §10.12 to §10.16 — the contracts, their current owners and the earlier Electron records.

[Daily CI](../../.github/workflows/ci.yml) runs these on Linux and on Windows Server.

## Remaining limitations

- Windows Server results are not client qualification. Formal Windows qualification of the upper-body route remains open.
- The owner decision OD-D11-B1-WIN rests on fault injection with the Electron owner. Studio's launcher has its own tests with real Windows objects, but those campaigns were not repeated with it.
- No automated check observes the console of a tracker started by a windowed Studio process, or Studio inside several nested Jobs of its host.
- Camera tracking, upper-body tracking and OBS output stay experimental. This decision adds no evidence about cameras, MediaPipe, GPUs, the desktop GUI, OBS or long sessions.
- Studio has no installer or packaged build that contains Native Core.

[Decision index](README.md)
