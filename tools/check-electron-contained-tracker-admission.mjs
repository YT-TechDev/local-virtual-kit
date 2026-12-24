#!/usr/bin/env node
// v0.16.0 Phase E / E6-QW-B4 (AL-0): cross-runtime contained tracker
// admission checker. The Electron external Job owner adapter
// (apps/desktop/native/windows-job-owner) creates the private admission
// capability; Native Core (contained_tracker_admission.h) consumes it.
//
//   node tools/check-electron-contained-tracker-admission.mjs
//       [--adapter-dir <dir>] [--native-bin <dir>] [--binding-only]
//       [--electron <electron.exe>]
//
// Groups:
//   S  static: the locator and capability stay inside the owner adapters
//      (this one, and the Rust one of apps/desktop-tauri) and Native Core;
//      no renderer, preload, IPC, or settings caller, and one opt-in
//      production caller (the upper-body development route).
//   N  Native Core in-process cases (lvk-contained-admission-smoke --case).
//   O  (E6-QW-B5) the ambient owner: the production adapter in this process
//      follows the observed host policy. When the ambient Job is unsupported
//      every other group runs again inside one disposable, ordinary
//      laboratory Host Job (lvk_host_job_fixture), kept separate from it.
//   A  the actual adapter (test-seam build; no nested-owner allowance exists
//      since E6-QW-B5) launching the
//      native qualification target's tracker role: valid admission, missing,
//      invalid, and unsignaled capability, membership refusal, capability
//      setup and signal failure, cleanup after a refused launch, owner
//      termination during admission, and non-inheritance by helpers.
//   W  console isolation (E6-QW-B4-R2): the tracker is created with
//      CREATE_NO_WINDOW, so under any owner (Node, electron.exe as Node, and
//      an actual Electron main process) it runs on its own windowless
//      console shared only by its helper and probe, the outer Job holds
//      exactly {tracker, its console host, helper, probe}, no default
//      terminal (OpenConsole.exe / WindowsTerminal.exe) is started, and an
//      owner terminated during admission leaves none of them behind.
//   P  production lvk-tracker-core: with the capability, an ineligible
//      host keeps the fixed rejection and an eligible one (Windows client
//      build 26200 or later, experimental development) passes the gate; CLI
//      text and environment values alone never admit.
//   B  NativePipelineManager and ContainedTrackerProcess as built by
//      electron-vite: admitted run, refused admission retained until
//      confirmed, restart fencing, stale generations.
// --binding-only skips group B (no electron-vite), for the Windows CI runner.
// The Electron main-process owner cases (W) run when an Electron executable
// is available (--electron, or the desktop workspace's electron package).
//
// Groups A, W, and B use only the qualification target's named qualification
// evidence (a compile-time test seam). The compiled qualified-platform set
// stays empty: experimental eligibility is not qualification. A laboratory Host Job is controlled-fixture evidence, not
// an ambient or qualified profile, and this host's build is not Windows 11
// 25H2 (26200) client evidence.
//
// Output is fixed names, results, and fixed tokens. No pid, handle value,
// path, environment value, or raw tracker output is printed.
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const desktopDir = join(repoRoot, "apps", "desktop");
const mainSourceDir = join(desktopDir, "src", "main");
const argv = process.argv.slice(2);
const argAfter = (name) => {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
};
const bindingOnly = argv.includes("--binding-only");
const adapterDir =
  argAfter("--adapter-dir") ??
  join(desktopDir, "native", "windows-job-owner", "build", "Release");
const nativeBin =
  argAfter("--native-bin") ??
  join(repoRoot, "native", "tracker-core", "build", "Release");

if (process.platform !== "win32") {
  console.log(
    "Electron contained tracker admission: not applicable on this platform (Windows only).",
  );
  process.exit(0);
}

const PRODUCTION_ADAPTER = join(adapterDir, "lvk_windows_job_owner.node");
const SEAM_ADAPTER = join(adapterDir, "lvk_windows_job_owner_test_seam.node");
const SMOKE = join(nativeBin, "lvk-contained-admission-smoke.exe");
const HELPER = join(nativeBin, "lvk-synthetic-helper.exe");
const TRACKER = join(nativeBin, "lvk-tracker-core.exe");
const ABORT_LINE = "[multi-region] containment unavailable; startup aborted";
const LOCATOR_PREFIX = "--lvk-contained-admission=";
const OWNER_KILL_BUDGET_MS = 2000;
// E6-QW-B5: the disposable laboratory Host Job supervisor.
const HOST_JOB_FIXTURE = join(adapterDir, "lvk_host_job_fixture.exe");
const HOST_JOB_ENV = "LVK_B5_HOST_JOB";
const insideHostJob = process.env[HOST_JOB_ENV] === "ordinary";
// E6-QW-B5: every child is spawned detached. A non-detached spawn would add
// this process to the runtime's own Job (libuv's process-global Job with
// SILENT_BREAKAWAY_OK, E6-QW-B6) and change the immediate Job that the
// ambient row and every owner child start from. E6-QW-B6 admits that policy,
// but the recorded ambient observation must stay the host's own. Detached
// children inherit this process's Jobs unchanged only while this process has
// not joined such a Job, which it never does here.
const ISOLATED = Object.freeze({ windowsHide: true, detached: true });
// A console tool that writes nothing without a console of its own
// (powershell.exe) runs through a short-lived detached Node.js relay: the
// relay has no console, so its ordinary child gets its own hidden one, and
// this process never makes a non-detached spawn.
const RELAY =
  "const r=require('node:child_process').spawnSync(process.argv[1],JSON.parse(process.argv[2]),{windowsHide:true,encoding:'utf8',timeout:60000});" +
  "process.stdout.write(r.stdout??'');process.exitCode=r.status??1;";
const relayedSync = (file, args) =>
  spawnSync(process.execPath, ["-e", RELAY, file, JSON.stringify(args)], {
    ...ISOLATED,
    encoding: "utf8",
    timeout: 90000,
  });
// The outer Job of an admitted tracker-role run at ready, as the seam fact
// outerMembers (sorted image names): the tracker and the worst-case probe
// (the same image), the contained helper, and the console host of the
// tracker's own windowless console (CREATE_NO_WINDOW). Nothing else.
const EXPECTED_MEMBERS = [
  "conhost.exe",
  "lvk-contained-admission-smoke.exe",
  "lvk-contained-admission-smoke.exe",
  "lvk-synthetic-helper.exe",
].join(",");
// The tracker's console: no window, shared by exactly tracker, helper, probe.
const EXPECTED_CONSOLE = "console window=none processes=3";
const resolveElectron = () => {
  const explicit = argAfter("--electron");
  if (explicit) return existsSync(explicit) ? explicit : null;
  try {
    const path = createRequire(join(desktopDir, "package.json"))("electron");
    return typeof path === "string" && existsSync(path) ? path : null;
  } catch {
    return null;
  }
};

// ---- harness ------------------------------------------------------------------

const results = [];
const tmpRoot = mkdtempSync(join(os.tmpdir(), "lvk-b4-admission-"));
const scrub = (text) =>
  String(text)
    .split(tmpRoot)
    .join("<tmp>")
    .split(repoRoot)
    .join("<repo>")
    .split(os.homedir())
    .join("<home>")
    .replace(/\b\d{3,}\b/g, "<n>")
    .replace(/0x[0-9a-f]+/gi, "<hex>");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = async (predicate, ms, step = 10) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (predicate()) return true;
    await sleep(step);
  }
  return predicate();
};
const assert = (condition, message) => {
  if (!condition) throw new Error(message);
};
const record = (group, name, status, detail = "") =>
  results.push({ group, name, status, detail });
const runCase = async (group, name, fn) => {
  try {
    const detail = await fn();
    record(group, name, "pass", detail ?? "");
  } catch (error) {
    record(group, name, "fail", scrub(error?.message ?? error));
  }
};
const loadAdapter = (path) => {
  const module = { exports: {} };
  process.dlopen(module, path);
  return module.exports;
};
let stopCounter = 0;
const newStopFile = () => join(tmpRoot, `stop-${stopCounter++}`);

// The tracker role of the native qualification target.
const trackerRole = (
  stopFile,
  { qualification = "both", pause = false, extra = [] } = {},
) => [
  "--tracker-role",
  "--qualification",
  qualification,
  "--helper",
  HELPER,
  "--stop-file",
  stopFile,
  ...(pause ? ["--pause-in-gate"] : []),
  ...extra,
];

const rolePlan = (stopFile, options = {}) => ({
  file: SMOKE,
  args: trackerRole(stopFile, options),
  cwd: tmpRoot,
  env: null,
  ...(options.admission === false ? {} : { admission: true }),
  testSeam: options.fault ? { fault: options.fault } : {},
});

// A raw-binding session whose output is pulled as it arrives.
const openSession = (binding, plan) => {
  const ev = { stdout: [], stderr: [], trackerExit: null };
  let session = null;
  const pull = (stream) => {
    if (session === null) return;
    for (;;) {
      const chunk = binding.readOutput(session, stream, 65536);
      if (chunk === false || chunk === null) return;
      (stream === 0 ? ev.stdout : ev.stderr).push(chunk);
    }
  };
  const admission = binding.createSession(plan, (kind, payload) => {
    if (kind === "stdout-readable") pull(0);
    else if (kind === "stderr-readable") pull(1);
    else if (kind === "tracker-exit") ev.trackerExit = payload;
  });
  session = admission.session;
  pull(0);
  pull(1);
  ev.out = () => {
    pull(0);
    return Buffer.concat(ev.stdout).toString("utf8");
  };
  ev.err = () => {
    pull(1);
    return Buffer.concat(ev.stderr).toString("utf8");
  };
  ev.errBytes = () => {
    pull(1);
    return Buffer.concat(ev.stderr);
  };
  return { admission, ev };
};

const lineValue = (text, key) => {
  const match = new RegExp(`\\[admission\\] ${key}(.*)`).exec(text);
  return match ? match[1].replace(/\r$/, "").trim() : undefined;
};
const verdictOf = (text) =>
  /\[admission\] gate verdict=([a-z-]+) decision=([a-z]+)/.exec(text);

// Runs one tracker-role session to its confirmed release and returns facts.
const runRoleSession = async (binding, plan, { atReady } = {}) => {
  const stopFile = plan.args[plan.args.indexOf("--stop-file") + 1];
  const { admission, ev } = openSession(binding, plan);
  const facts = { admission, ev, before: null, resume: null, ready: null };
  if (!admission.session) return facts;
  facts.before = binding.inspect(admission.session);
  if (admission.prepared) {
    facts.resume = binding.resume(admission.session);
  }
  await waitFor(
    () =>
      /\[admission\] ready/.test(ev.out()) ||
      ev.trackerExit !== null ||
      ev.err().includes(ABORT_LINE),
    15000,
  );
  if (/\[admission\] ready/.test(ev.out())) {
    facts.ready = binding.inspect(admission.session);
    if (atReady) await atReady(admission, ev);
    writeFileSync(stopFile, "");
  }
  facts.confirm = await binding.confirmEnd(admission.session, 15000, 2000);
  facts.after = binding.inspect(admission.session);
  facts.out = ev.out();
  facts.err = ev.err();
  return facts;
};

const expectDenied = (facts, verdict) => {
  assert(facts.admission.prepared, `prepared (${facts.admission.stage})`);
  assert(
    facts.resume?.resumed === true && facts.resume.previousSuspendCount === 1,
    "resumed once",
  );
  const v = verdictOf(facts.out);
  assert(v && v[1] === verdict && v[2] === "none", `verdict ${v?.[1]}`);
  assert(
    facts.err.replace(/\r/g, "") === `${ABORT_LINE}\n`,
    "only the fixed OD-17(b) line on stderr",
  );
  assert(!/helper started|\[admission\] ready/.test(facts.out), "no helper");
  assert(
    facts.confirm.released && facts.confirm.exitCode === 1,
    `released with exit 1 (exit=${facts.confirm.exitCode})`,
  );
};

// ---- group S: static boundaries ------------------------------------------------

const listFiles = (dir, out = []) => {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "build") continue;
    if (entry.name === "out" || entry.name === "dist") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) listFiles(path, out);
    else out.push(path);
  }
  return out;
};

const groupS = async () => {
  await runCase(
    "S",
    "S01 the locator exists only in the owner adapters and Native Core",
    () => {
      const allowed = new Set([
        "apps/desktop/native/windows-job-owner/src/windows_job_owner.cpp",
        // The Rust-owned outer Job of the Tauri upper-body route.
        "apps/desktop-tauri/src-tauri/src/native_runtime/windows_admission.rs",
        "native/tracker-core/src/contained_tracker_admission.h",
        // The qualification target's locator vectors (test seam only).
        "native/tracker-core/src/contained_admission_smoke.cpp",
      ]);
      const offenders = [];
      for (const root of [
        "apps",
        "packages",
        "native/tracker-core/src",
        "native/tracker-core/helpers",
      ]) {
        for (const file of listFiles(join(repoRoot, root))) {
          if (
            !/\.(c|cc|cpp|h|hpp|py|rs|ts|tsx|js|mjs|cjs|json|html)$/.test(file)
          )
            continue;
          const rel = relative(repoRoot, file).replaceAll("\\", "/");
          if (allowed.has(rel)) continue;
          if (
            readFileSync(file, "utf8").includes(LOCATOR_PREFIX.slice(0, -1))
          ) {
            offenders.push(rel);
          }
        }
      }
      assert(offenders.length === 0, `offending-files=${offenders.length}`);
      return "owner adapters, Native Core header, and the qualification target only";
    },
  );

  await runCase(
    "S",
    "S02 only the opted-in development route requests admission",
    () => {
      const offenders = [];
      for (const file of listFiles(join(desktopDir, "src"))) {
        if (!/\.(ts|tsx|js|mjs|cjs)$/.test(file)) continue;
        const rel = relative(repoRoot, file).replaceAll("\\", "/");
        if (rel === "apps/desktop/src/main/containedTrackerSession.ts")
          continue;
        const text = readFileSync(file, "utf8");
        const uses =
          text.match(/privateAdmission|admission\s*:\s*true/g)?.length ?? 0;
        // One plan, built only under the route's opt-in.
        const allowed =
          rel === "apps/desktop/src/main/nativePipeline.ts" &&
          /if \(this\.upperBodyDevelopmentRoute && trackingBackend === 'mediapipe-face-landmarker'\) \{/.test(
            text,
          )
            ? 1
            : 0;
        if (uses !== allowed) {
          offenders.push(rel);
        }
      }
      const index = readFileSync(join(mainSourceDir, "index.ts"), "utf8");
      assert(
        /if \(!isUpperBodyDevelopmentOptIn\(process\.env, app\.isPackaged\)\) \{\s*return new NativePipelineManager\(\)\s*\}/.test(
          index,
        ) && index.split("new WindowsContainedTrackerLauncher(").length === 2,
        "index.ts constructs the launcher only after the opt-in",
      );
      assert(offenders.length === 0, `offending-files=${offenders.length}`);
      return "one opt-in caller in nativePipeline.ts";
    },
  );

  await runCase(
    "S",
    "S03 the adapter keeps capability values out of JavaScript",
    () => {
      const source = readFileSync(
        join(
          desktopDir,
          "native",
          "windows-job-owner",
          "src",
          "windows_job_owner.cpp",
        ),
        "utf8",
      ).replace(/\r\n/g, "\n"); // a CRLF checkout (core.autocrlf)
      const seamAt = source.indexOf(
        '#if LVK_WINDOWS_JOB_OWNER_TEST_SEAM\n  if (session->admissionEvent != nullptr) {\n    setProperty(env, out, "admissionHandleCount"',
      );
      assert(seamAt > 0, "the handle count fact is seam-only");
      // Every published value is a label, a number from a fixed fact, or a
      // seam-only handle count; never a handle or the locator.
      const published = source
        .replaceAll("\n", " ")
        .replace("admissionHandleCount(session->admissionEvent)", "<count>");
      assert(
        !/(setProperty|publishProperty)\([^;]*\b(admissionEvent|admissionChildEnd|locator)\b[^;]*\)/.test(
          published,
        ),
        "no capability handle or locator is published",
      );
      return "admission label only; handle count seam-only";
    },
  );
};

// ---- group N: Native Core in-process cases --------------------------------------

const NATIVE_CASES = [
  "locator-vectors",
  "handle-validation",
  "capability-probe",
  "gate-unqualified",
  "gate-prerequisite-unmet",
  "gate-qualified-missing",
  "gate-qualified-unsignaled",
  "gate-admitted",
  "gate-experimental-prerequisite-unmet",
  "gate-experimental-missing",
  "gate-experimental-admitted",
];

const groupN = async () => {
  for (const name of NATIVE_CASES) {
    await runCase("N", `N ${name}`, () => {
      const result = spawnSync(SMOKE, ["--case", name, HELPER], {
        ...ISOLATED,
        encoding: "utf8",
        timeout: 60000,
      });
      assert(result.status === 0, `exit ${result.status}`);
      assert(
        result.stdout.includes(`[admission] case ${name} result=pass`),
        "case passed",
      );
      assert(!/FAILED/.test(result.stderr), "no failure line");
      const vectors = (result.stdout.match(/\[admission\] vector /g) ?? [])
        .length;
      const gate = /\[admission\] ((?:gate-[a-z-]+|probe) .*)/.exec(
        result.stdout,
      );
      return gate ? gate[1].replace(/\r$/, "") : `vectors=${vectors}`;
    });
  }
};

// ---- group A: adapter and Native Core ---------------------------------------------

const OWNER_FIXTURE = String.raw`"use strict";
const [adapter, smoke, helper, stopFile, mode, cwd] = process.argv.slice(2);
const m = { exports: {} };
process.dlopen(m, adapter);
const b = m.exports;
let out = "";
let session = null;
const report = (value) =>
  process.stdout.write("[owner-report] " + JSON.stringify(value) + "\n");
const pull = () => {
  if (!session) return;
  for (;;) {
    const c = b.readOutput(session, 0, 65536);
    if (c === false || c === null) return;
    out += c.toString();
  }
};
const args = ["--tracker-role", "--qualification", "both", "--helper", helper, "--stop-file", stopFile];
if (mode === "gate") args.push("--pause-in-gate");
const a = b.createSession(
  { file: smoke, args, cwd, env: null, admission: true, testSeam: {} },
  (kind) => { if (kind === "stdout-readable") pull(); },
);
session = a.session;
report({ stage: a.stage, pid: a.pid, facts: session ? b.inspect(session) : null });
if (mode !== "prepared" && a.prepared) {
  const r = b.resume(session);
  const want = mode === "gate" ? "[admission] paused-in-gate" : "[admission] ready";
  const t = setInterval(() => {
    pull();
    if (out.includes(want)) {
      clearInterval(t);
      const h = /\[admission-internal\] helper-pid=(\d+)/.exec(out);
      const p = /\[admission-internal\] probe-pid=(\d+)/.exec(out);
      const c = /\[admission\] (console [^\r\n]*)/.exec(out);
      report({
        resumed: r.resumed, reached: true,
        helperPid: h ? Number(h[1]) : 0, probePid: p ? Number(p[1]) : 0,
        console: c ? c[1] : "", facts: b.inspect(session),
      });
    }
  }, 10);
}
setInterval(() => {}, 1000);
`;

const ownerScript = join(tmpRoot, "admission-owner.cjs");

// Starts an owner fixture and collects its JSON report lines. The owner is
// this runtime (Node, or electron.exe as Node), or with `electron` an actual
// Electron main process (GUI subsystem, no console of its own).
const startOwner = (mode, stopFile, electron = null) => {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(
    electron ?? process.execPath,
    [ownerScript, SEAM_ADAPTER, SMOKE, HELPER, stopFile, mode, tmpRoot],
    {
      stdio: ["ignore", "pipe", "pipe"],
      ...ISOLATED,
      ...(electron ? { env } : {}),
    },
  );
  const reports = [];
  let buffer = "";
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let at;
    while ((at = buffer.indexOf("\n")) >= 0) {
      const text = buffer.slice(0, at).replace(/\r$/, "");
      buffer = buffer.slice(at + 1);
      // An Electron main process writes its own lines too: only the
      // fixture's marked lines are reports.
      if (!text.startsWith("[owner-report] ")) continue;
      try {
        reports.push(JSON.parse(text.slice("[owner-report] ".length)));
      } catch {
        reports.push({ error: "unparsable" });
      }
    }
  });
  child.stderr.resume();
  const exited = new Promise((resolve) => child.once("exit", resolve));
  return { child, reports, exited };
};

// Console hosts whose parent is the given (live, exactly held) process.
// Internal to exact-handle observation: never printed.
const consoleHostsOf = (pid) => {
  const result = relayedSync("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    `Get-CimInstance Win32_Process -Filter "Name='conhost.exe' and ParentProcessId=${Number(pid)}" | ForEach-Object { $_.ProcessId }`,
  ]);
  return (result.stdout ?? "")
    .split(/\r?\n/)
    .map((text) => Number(text.trim()))
    .filter((value) => value > 0);
};

// Default-terminal hosts present system-wide (Windows Terminal delegation).
const terminalHostCount = () => {
  let count = 0;
  for (const image of ["OpenConsole.exe", "WindowsTerminal.exe"]) {
    const result = spawnSync(
      "tasklist.exe",
      ["/FI", `IMAGENAME eq ${image}`, "/FO", "CSV", "/NH"],
      { ...ISOLATED, encoding: "utf8", timeout: 60000 },
    );
    count += (result.stdout ?? "")
      .split(/\r?\n/)
      .filter((text) =>
        text.toLowerCase().startsWith(`"${image.toLowerCase()}"`),
      ).length;
  }
  return count;
};

// Terminates an owner fixture at one point of the admission and confirms,
// through exact handles opened while each process was alive, that the
// tracker and every other outer member it had at that point ended.
const ownerTermination = async (seam, mode, electron = null) => {
  const stopFile = newStopFile();
  const terminalsBefore = terminalHostCount();
  const owner = startOwner(mode, stopFile, electron);
  const want = mode === "prepared" ? 1 : 2;
  try {
    assert(
      await waitFor(() => owner.reports.length >= want, 30000),
      "owner reports",
    );
    const first = owner.reports[0];
    assert(first.stage === "prepared" && first.pid > 0, `stage=${first.stage}`);
    const exact = [["tracker", seam.testSeamOpenExact(first.pid)]];
    assert(exact[0][1] !== null, "exact tracker handle");
    let consoleText = "";
    if (mode === "prepared") {
      assert(
        first.facts.admission === "unsignaled",
        "unsignaled while prepared",
      );
      assert(
        first.facts.outerMembers === "lvk-contained-admission-smoke.exe",
        `outer members while prepared: ${first.facts.outerMembers}`,
      );
    } else {
      const second = owner.reports[1];
      assert(second.resumed && second.reached, "reached the pause point");
      assert(
        second.facts.admission === "signaled",
        "signaled before the pause point",
      );
      if (mode === "running") {
        assert(second.helperPid > 0 && second.probePid > 0, "helper and probe");
        exact.push(["helper", seam.testSeamOpenExact(second.helperPid)]);
        exact.push(["probe", seam.testSeamOpenExact(second.probePid)]);
        assert(second.facts.admissionHandleCount === 1, "capability consumed");
        assert(
          second.facts.outerMembers === EXPECTED_MEMBERS &&
            second.facts.outerActive === 4,
          `outer members: ${second.facts.outerMembers}`,
        );
        assert(second.console === EXPECTED_CONSOLE, second.console);
        consoleText = second.console;
      } else {
        assert(second.helperPid === 0, "no helper before the gate completes");
        assert(
          second.facts.outerMembers ===
            "conhost.exe,lvk-contained-admission-smoke.exe",
          `outer members in the gate: ${second.facts.outerMembers}`,
        );
      }
      const hosts = consoleHostsOf(first.pid);
      assert(
        hosts.length === 1,
        `console hosts of the tracker: ${hosts.length}`,
      );
      exact.push(["console host", seam.testSeamOpenExact(hosts[0])]);
    }
    for (const [name, handle] of exact) {
      assert(handle !== null, `exact ${name} handle`);
    }
    assert(
      terminalHostCount() === terminalsBefore,
      "no default terminal host started",
    );
    owner.child.kill();
    await owner.exited;
    for (const [name, handle] of exact) {
      assert(
        await seam.testSeamWaitExact(handle.process, OWNER_KILL_BUDGET_MS),
        `${name} ended within ${OWNER_KILL_BUDGET_MS} ms`,
      );
    }
    return `${exact.map(([name]) => name).join(", ")} ended within ${OWNER_KILL_BUDGET_MS} ms${consoleText ? `; ${consoleText}` : ""}`;
  } finally {
    owner.child.kill();
    writeFileSync(stopFile, "");
  }
};

// E6-QW-B5: the production adapter (P) alone. An admissible owner launches
// the qualification target's tracker role with the capability, resumes it
// once, the role consumes the capability at its gate and reaches ready, and
// the session is released only after a confirmed exit and drain. Any other
// decision refuses with exactly that stage, before any child or capability.
const productionAdmission = async (production, policy, profile) => {
  assert(policy.profile === profile, "profile observations agree");
  const stopFile = newStopFile();
  const { admission, ev } = openSession(production, {
    file: SMOKE,
    args: trackerRole(stopFile),
    cwd: tmpRoot,
    env: null,
    admission: true,
  });
  if (policy.decision !== "admissible") {
    assert(
      admission.stage === policy.decision &&
        !admission.prepared &&
        !admission.childCreated &&
        admission.session === null,
      `refused with the observed decision (stage=${admission.stage})`,
    );
    return `owner-profile=${profile}: refused, stage=${admission.stage}, no child, no capability`;
  }
  assert(admission.prepared, `admitted (stage=${admission.stage})`);
  const before = production.inspect(admission.session);
  assert(
    before.limitFlagsExact &&
      before.jobHandleInheritable === false &&
      before.ownerInOuter === false &&
      before.trackerInOuter === true &&
      before.outerActive === 1,
    "exact outer facts before resume",
  );
  const resumed = production.resume(admission.session);
  assert(
    resumed.resumed && resumed.previousSuspendCount === 1,
    "resumed once (previous count 1)",
  );
  assert(
    await waitFor(() => ev.out().includes("[admission] ready"), 15000),
    "the tracker role consumed the capability and reached ready",
  );
  const verdict = verdictOf(ev.out());
  assert(verdict?.[1] === "admitted", `gate verdict ${verdict?.[1]}`);
  writeFileSync(stopFile, "stop");
  const end = await production.confirmEnd(admission.session, 15000, 2000);
  assert(
    end.released && end.trackerExited && end.drained,
    "released after a confirmed exit and drain",
  );
  return `owner-profile=${profile}: admitted, gate=admitted, resumed once, released after exit and drain`;
};

// ---- group O: the ambient owner (E6-QW-B5) ----------------------------------------

let ambientDecision = null;
const groupO = async () => {
  await runCase(
    "O",
    "O01 ambient owner: production admission follows the host policy (P)",
    async () => {
      for (const path of [PRODUCTION_ADAPTER, SEAM_ADAPTER, SMOKE, HELPER]) {
        assert(existsSync(path), "a required build output is missing");
      }
      const production = loadAdapter(PRODUCTION_ADAPTER);
      const seam = loadAdapter(SEAM_ADAPTER);
      const policy = seam.testSeamOwnerPolicy();
      ambientDecision = policy.decision;
      const detail = await productionAdmission(
        production,
        policy,
        production.ownerProfile(),
      );
      return `ambient decision=${policy.decision}; ${detail}`;
    },
  );
};

const groupA = async () => {
  let seam = null;
  let production = null;
  await runCase("A", "A00 adapters and native targets load", () => {
    for (const path of [
      PRODUCTION_ADAPTER,
      SEAM_ADAPTER,
      SMOKE,
      HELPER,
      TRACKER,
    ]) {
      assert(existsSync(path), "a required build output is missing");
    }
    production = loadAdapter(PRODUCTION_ADAPTER);
    seam = loadAdapter(SEAM_ADAPTER);
    assert(
      production.flavor === "production" && seam.flavor === "test-seam",
      "flavors",
    );
    return `owner-profile=${seam.ownerProfile()}`;
  });
  if (!seam) return { seam: null, production: null };
  const profile = seam.ownerProfile();

  await runCase("A", "A01 plans: only the adapter places a locator", () => {
    const stopFile = newStopFile();
    const forged = rolePlan(stopFile, { extra: [`${LOCATOR_PREFIX}0x4`] });
    for (const binding of [seam, production]) {
      const a = binding.createSession(forged, () => {});
      assert(
        a.stage === "invalid-plan" && !a.childCreated,
        "forged locator refused",
      );
      const b = binding.createSession(
        { ...rolePlan(stopFile), admission: "yes" },
        () => {},
      );
      assert(
        b.stage === "invalid-plan" && !b.childCreated,
        "non-boolean admission refused",
      );
    }
    const prefixOnly = seam.createSession(
      rolePlan(stopFile, { extra: ["--lvk-contained-admission"] }),
      () => {},
    );
    assert(prefixOnly.stage === "invalid-plan", "reserved prefix refused");
    return "invalid-plan before any child (production and test-seam)";
  });

  await runCase(
    "A",
    "A02 production adapter follows the host policy through admission (P)",
    () => productionAdmission(production, seam.testSeamOwnerPolicy(), profile),
  );

  await runCase(
    "A",
    "A03 valid admission: signaled only at resume, consumed before helpers",
    async () => {
      let atReadyFacts = null;
      let exactSet = null;
      const facts = await runRoleSession(seam, rolePlan(newStopFile()), {
        atReady: async (admission, ev) => {
          atReadyFacts = seam.inspect(admission.session);
          // E6-QW-B5: the outer Job is exactly these live identities (pid
          // and creation time), not only these image names.
          const text = ev.out();
          const pidOf = (key) =>
            Number(
              new RegExp(`\\[admission-internal\\] ${key}=(\\d+)`).exec(
                text,
              )?.[1] ?? 0,
            );
          const hosts = consoleHostsOf(admission.pid);
          const exact = [
            admission.pid,
            pidOf("helper-pid"),
            pidOf("probe-pid"),
            ...hosts,
          ].map((pid) => (pid ? seam.testSeamOpenExact(pid) : null));
          exactSet =
            hosts.length === 1 && exact.every((e) => e !== null)
              ? seam.testSeamOuterSetMatches(
                  admission.session,
                  exact.map((e) => e.process),
                )
              : { setEqual: false, hosts: hosts.length };
        },
      });
      assert(facts.admission.prepared, `prepared (${facts.admission.stage})`);
      assert(
        facts.before.admission === "unsignaled" &&
          facts.before.admissionHandleCount === 2,
        `before resume: ${facts.before.admission}/${facts.before.admissionHandleCount}`,
      );
      assert(
        facts.resume.resumed && facts.resume.previousSuspendCount === 1,
        "resumed once",
      );
      const v = verdictOf(facts.out);
      assert(
        v && v[1] === "admitted" && v[2] === "contained",
        `verdict ${v?.[1]}`,
      );
      assert(
        /helper started=yes verified=yes inner-active=1/.test(facts.out),
        "contained helper in the inner Job",
      );
      assert(
        /probe started=yes capability=absent/.test(facts.out),
        "worst-case inheritance probe sees no capability",
      );
      assert(
        atReadyFacts.admission === "signaled" &&
          atReadyFacts.admissionHandleCount === 1,
        `at ready: ${atReadyFacts.admission}/${atReadyFacts.admissionHandleCount}`,
      );
      assert(
        atReadyFacts.outerActive === 4 &&
          atReadyFacts.outerMembers === EXPECTED_MEMBERS,
        `outer members ${atReadyFacts.outerMembers}`,
      );
      assert(
        exactSet?.setEqual === true && exactSet.outerCount === 4,
        `exact outer identity set (${JSON.stringify(exactSet)})`,
      );
      assert(
        lineValue(facts.out, "console ") === EXPECTED_CONSOLE.slice(8),
        "a private windowless console",
      );
      assert(
        /done stopped=yes disposition=confirmed-release/.test(facts.out),
        "helper released",
      );
      assert(facts.err === "", "no stderr");
      assert(
        facts.confirm.released && facts.confirm.exitCode === 0,
        "released, exit 0",
      );
      return "handles 2->1 (owner only) with tracker, helper, and all-inherit probe alive; outer={tracker, console host, helper, probe} by exact identity; windowless console; exit 0";
    },
  );

  await runCase(
    "A",
    "A04 host prerequisite composes (real predicate)",
    async () => {
      const facts = await runRoleSession(
        seam,
        rolePlan(newStopFile(), { qualification: "host-prerequisite" }),
      );
      const v = verdictOf(facts.out);
      assert(v, "gate line");
      assert(facts.confirm.released, "released");
      if (v[1] === "admitted") {
        assert(facts.confirm.exitCode === 0, "admitted run exits 0");
        return "prerequisite met on this host: admitted";
      }
      assert(
        v[1] === "not-examined" && facts.err.includes(ABORT_LINE),
        `verdict ${v[1]}`,
      );
      return "prerequisite not met on this host: rejected before admission";
    },
  );

  for (const [name, options, verdict] of [
    [
      "A05 missing capability (no admission requested)",
      { admission: false },
      "locator-missing",
    ],
    [
      "A06 missing locator with an inherited capability",
      { fault: "admission-locator-omitted" },
      "locator-missing",
    ],
    [
      "A07 ambiguous locator",
      { fault: "admission-locator-duplicated" },
      "locator-ambiguous",
    ],
    [
      "A08 malformed locator",
      { fault: "admission-locator-malformed" },
      "locator-malformed",
    ],
    [
      "A09 locator naming a foreign inherited handle",
      { fault: "admission-locator-foreign" },
      "object-type-mismatch",
    ],
    [
      "A10 over-privileged capability",
      { fault: "admission-full-access" },
      "access-mismatch",
    ],
    [
      "A11 unsignaled capability",
      { fault: "admission-unsignaled" },
      "unsignaled",
    ],
  ]) {
    await runCase("A", name, async () => {
      const facts = await runRoleSession(
        seam,
        rolePlan(newStopFile(), options),
      );
      expectDenied(facts, verdict);
      return `verdict=${verdict}, fixed line, exit 1, released`;
    });
  }

  await runCase(
    "A",
    "A12 qualification first: an unqualified host never examines the capability",
    async () => {
      let during = null;
      const facts = await runRoleSession(
        seam,
        rolePlan(newStopFile(), { qualification: "unqualified" }),
      );
      during = facts.before;
      expectDenied(facts, "not-examined");
      assert(during.admissionHandleCount === 2, "capability inherited");
      const prereq = await runRoleSession(
        seam,
        rolePlan(newStopFile(), { qualification: "prerequisite-unmet" }),
      );
      expectDenied(prereq, "not-examined");
      return "unqualified and prerequisite-unmet: not-examined, fixed line";
    },
  );

  await runCase(
    "A",
    "A13 external membership refusal: never signaled, exact termination",
    async () => {
      const { admission, ev } = openSession(
        seam,
        rolePlan(newStopFile(), { fault: "not-member" }),
      );
      assert(
        admission.stage === "not-member" &&
          admission.childCreated &&
          !admission.prepared,
        `stage=${admission.stage}`,
      );
      const facts = seam.inspect(admission.session);
      assert(facts.admission === "unsignaled", "never signaled");
      const resumed = seam.resume(admission.session);
      assert(
        !resumed.resumed && resumed.stage === "not-prepared",
        "never resumed",
      );
      const confirm = await seam.confirmEnd(admission.session, 5000, 2000);
      assert(confirm.released, "end confirmed");
      assert(
        seam.inspect(admission.session).admission === "unsignaled",
        "still never signaled",
      );
      assert(ev.out() === "" && ev.err() === "", "no output");
      return "stage=not-member, unsignaled, no output, released";
    },
  );

  await runCase("A", "A14 capability setup failure: no child", () => {
    const a = seam.createSession(
      rolePlan(newStopFile(), { fault: "admission-setup-failure" }),
      () => {},
    );
    assert(
      a.stage === "admission-setup-failed" &&
        !a.childCreated &&
        a.session === null,
      `stage=${a.stage}`,
    );
    return "stage=admission-setup-failed, childCreated=false";
  });

  await runCase(
    "A",
    "A15 signal failure: refused at resume, cleanup, then a clean admission",
    async () => {
      const { admission, ev } = openSession(
        seam,
        rolePlan(newStopFile(), { fault: "admission-signal-failure" }),
      );
      assert(admission.prepared, "prepared");
      const r = seam.resume(admission.session);
      assert(
        !r.resumed &&
          r.stage === "admission-signal-failed" &&
          r.previousSuspendCount === -1,
        `stage=${r.stage}`,
      );
      const f = seam.inspect(admission.session);
      assert(
        f.phase === "refused" &&
          f.resumed === false &&
          f.admission === "unsignaled",
        "refused unresumed, unsignaled",
      );
      const confirm = await seam.confirmEnd(admission.session, 5000, 2000);
      assert(
        confirm.released && confirm.outerActive === 0,
        "cleanup confirmed",
      );
      assert(ev.out() === "", "the tracker never ran");
      const next = await runRoleSession(seam, rolePlan(newStopFile()));
      const v = verdictOf(next.out);
      assert(
        v && v[1] === "admitted" && next.confirm.released,
        "the next admission is clean",
      );
      return "stage=admission-signal-failed, never ran, released; next session admitted";
    },
  );

  for (const mode of ["prepared", "gate", "running"]) {
    await runCase("A", `A16 owner termination during admission (${mode})`, () =>
      ownerTermination(seam, mode),
    );
  }

  return { seam, production, profile };
};

// ---- group W: console isolation under an actual Electron main process ----------

const groupW = async (seam) => {
  const electron = resolveElectron();
  if (!seam || !electron) {
    record(
      "W",
      "W Electron main-process owner",
      "not-run",
      seam ? "no Electron executable" : "no adapter",
    );
    return;
  }
  for (const mode of ["prepared", "gate", "running"]) {
    await runCase(
      "W",
      `W01 Electron main-process owner: windowless console, exact cleanup (${mode})`,
      () => ownerTermination(seam, mode, electron),
    );
  }
};

// ---- group P: production tracker -----------------------------------------------

// Hand-written from the Windows client policy, independently of Native Core.
const EXPERIMENTAL_HOST = (() => {
  const [major, minor, build] = os.release().split(".").map(Number);
  return (
    process.arch === "x64" &&
    major === 10 &&
    minor === 0 &&
    build >= 26200 &&
    !/server/i.test(os.version())
  );
})();

const groupP = async (seam) => {
  const direct = (args, env) =>
    spawnSync(TRACKER, args, {
      ...ISOLATED,
      timeout: 30000,
      env: env ?? process.env,
      encoding: "buffer",
    });
  let baseline = null;
  await runCase("P", "P01 production rejection baseline (direct)", () => {
    baseline = direct(["--dev-multi-region"]);
    assert(baseline.status === 1, `exit ${baseline.status}`);
    assert(baseline.stdout.length === 0, "no stdout");
    assert(
      baseline.stderr.toString("utf8").replace(/\r/g, "") === `${ABORT_LINE}\n`,
      "the fixed line",
    );
    return "exit 1, fixed line only";
  });
  if (!baseline || !seam) return;

  await runCase(
    "P",
    "P02 an admitted capability passes the gate only on an eligible host",
    async () => {
      const { admission, ev } = openSession(seam, {
        file: TRACKER,
        args: ["--dev-multi-region"],
        cwd: tmpRoot,
        env: null,
        admission: true,
        testSeam: {},
      });
      assert(admission.prepared, `prepared (${admission.stage})`);
      const before = seam.inspect(admission.session);
      const r = seam.resume(admission.session);
      assert(r.resumed, "resumed");
      const confirm = await seam.confirmEnd(admission.session, 15000, 2000);
      assert(
        confirm.released && confirm.exitCode === 1,
        `exit ${confirm.exitCode}`,
      );
      assert(ev.out() === "", "no stdout");
      assert(before.admissionHandleCount === 2, "the capability was inherited");
      const after = ev.errBytes();
      if (EXPERIMENTAL_HOST) {
        // Past the gate: the incomplete request is refused by the route's own
        // option check, before any helper or camera.
        assert(
          /^--dev-multi-region requires /.test(after.toString("utf8")),
          "the route's own refusal, not the gate's",
        );
        return "eligible host: gate passed; incomplete route refused; exit 1";
      }
      assert(
        Buffer.compare(after, baseline.stderr) === 0,
        "stderr bytes equal the baseline",
      );
      return "ineligible host: stderr identical to the direct baseline; exit 1";
    },
  );

  await runCase(
    "P",
    "P03 CLI text and environment values alone never admit",
    () => {
      let runs = 0;
      for (let value = 4; value <= 0x100; value += 4) {
        const forged = direct([
          `${LOCATOR_PREFIX}0x${value.toString(16)}`,
          "--dev-multi-region",
        ]);
        runs += 1;
        assert(
          forged.status === 1 &&
            Buffer.compare(forged.stderr, baseline.stderr) === 0,
          "production: the fixed rejection",
        );
      }
      for (const env of [
        { ...process.env, LVK_CONTAINED_ADMISSION: "0x4" },
        { ...process.env, LVK_MULTI_REGION_FORCE: "1" },
      ]) {
        const result = direct(["--dev-multi-region"], env);
        runs += 1;
        assert(
          result.status === 1 &&
            Buffer.compare(result.stderr, baseline.stderr) === 0,
          "environment ignored",
        );
      }
      // The qualified gate (test seam) with forged locators and no capability.
      const verdicts = new Set();
      for (let value = 4; value <= 0x100; value += 4) {
        const forged = spawnSync(
          SMOKE,
          [
            `${LOCATOR_PREFIX}0x${value.toString(16)}`,
            ...trackerRole(newStopFile()),
          ],
          { ...ISOLATED, encoding: "utf8", timeout: 30000 },
        );
        runs += 1;
        const v = verdictOf(forged.stdout);
        assert(
          v && v[1] !== "admitted" && forged.status === 1,
          "a forged locator never admits",
        );
        verdicts.add(v[1]);
      }
      const envOnly = spawnSync(SMOKE, trackerRole(newStopFile()), {
        ...ISOLATED,
        encoding: "utf8",
        timeout: 30000,
        env: { ...process.env, LVK_CONTAINED_ADMISSION: "0x4" },
      });
      runs += 1;
      assert(
        verdictOf(envOnly.stdout)?.[1] === "locator-missing",
        "environment is not a locator",
      );
      return `runs=${runs}; qualified-gate verdicts={${[...verdicts].sort().join(",")}}`;
    },
  );

  await runCase(
    "P",
    "P04 Face-only startup is unaffected by an unrequested capability",
    () => {
      const help = direct(["--help"]);
      assert(help.status === 0 && help.stdout.length > 0, "--help unchanged");
      assert(
        !help.stdout.toString("utf8").includes("contained-admission"),
        "undocumented",
      );
      return "--help exit 0, locator undocumented";
    },
  );
};

// ---- group B: manager (electron-vite) ------------------------------------------------

const BRIDGE_EXTERNAL_PATTERN = String.raw`/(^|[\\/])motionBridgeServer(\.ts)?$/`;
const BRIDGE_REQUEST_PATTERN = /(^|[\\/])motionBridgeServer$/;

const buildWithElectronVite = (targets) => {
  const electronViteEntry = createRequire(
    join(desktopDir, "package.json"),
  ).resolve("electron-vite");
  const configFiles = targets.map(({ name, entry, externalBridge }) => {
    const configFile = join(tmpRoot, `${name}.electron-vite.config.mjs`);
    const config = {
      main: {
        build: {
          lib: { entry },
          outDir: join(tmpRoot, name),
          emptyOutDir: true,
        },
      },
    };
    const extra = externalBridge
      ? `config.main.build.rollupOptions = { external: [${BRIDGE_EXTERNAL_PATTERN}] };\n`
      : "";
    writeFileSync(
      configFile,
      `const config = ${JSON.stringify(config)};\n${extra}export default config;\n`,
    );
    return configFile;
  });
  const script =
    'import { pathToFileURL } from "node:url";' +
    "const [entry, ...configFiles] = process.argv.slice(1);" +
    "const { build } = await import(pathToFileURL(entry).href);" +
    "for (const configFile of configFiles) {" +
    '  await build({ configFile, logLevel: "warn", ignoreConfigWarning: true });' +
    "}";
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", script, electronViteEntry, ...configFiles],
    { cwd: desktopDir, encoding: "utf8", timeout: 180000, ...ISOLATED },
  );
  if (result.status !== 0) {
    throw new Error(`electron-vite build failed (status ${result.status})`);
  }
  return targets.map(({ name }) => {
    const outDir = join(tmpRoot, name);
    const files = readdirSync(outDir).filter((file) => /\.c?js$/.test(file));
    assert(files.length === 1, `${name} build emits one entry file`);
    return join(outDir, files[0]);
  });
};

const instantiate = (path, overrides) => {
  const code = readFileSync(path, "utf8");
  const compiled = vm.compileFunction(
    code,
    ["exports", "require", "module", "__filename", "__dirname"],
    { filename: path },
  );
  const realRequire = createRequire(path);
  const module = { exports: {} };
  compiled(
    module.exports,
    (id) => {
      for (const [pattern, value] of overrides) {
        if (typeof pattern === "string" ? pattern === id : pattern.test(id))
          return value;
      }
      return realRequire(id);
    },
    module,
    path,
    dirname(path),
  );
  return module.exports;
};

const UNRESOLVED_START_ERROR =
  "The previous native tracker has not confirmed its exit yet. Stop the pipeline if it is still active, wait for the tracker to exit, then start again.";

const groupB = async () => {
  let pipelineBundle;
  let sessionBundle;
  await runCase("B", "B00 electron-vite main-process builds", () => {
    [pipelineBundle, sessionBundle] = buildWithElectronVite([
      {
        name: "pipeline",
        entry: join(mainSourceDir, "nativePipeline.ts"),
        externalBridge: true,
      },
      {
        name: "session",
        entry: join(mainSourceDir, "containedTrackerSession.ts"),
      },
    ]);
    assert(
      !/containedTrackerSession|lvk-contained-admission/.test(
        readFileSync(pipelineBundle, "utf8"),
      ),
      "the pipeline bundle includes neither the contained module nor a locator",
    );
    return "pipeline (bridge external) and contained session";
  });
  if (!pipelineBundle || !sessionBundle) return;
  const session = createRequire(sessionBundle)(sessionBundle);
  const seamBinding = session.loadWindowsJobOwnerBinding(
    SEAM_ADAPTER,
    "test-seam",
  );

  const createEnv = (launcher) => {
    const env = { spawnCalls: 0, published: 0 };
    const bridge = {
      startMotionBridgeServer: () => {},
      stopMotionBridgeServer: () => {},
      publishMotionFrameLine: () => {
        env.published += 1;
        return false;
      },
    };
    const childProcess = {
      spawn: () => {
        env.spawnCalls += 1;
        throw new Error("the contained route must never call spawn()");
      },
    };
    const pipeline = instantiate(pipelineBundle, [
      ["node:child_process", childProcess],
      [BRIDGE_REQUEST_PATTERN, bridge],
    ]);
    env.manager = new pipeline.NativePipelineManager({
      containedTrackerLauncher: launcher,
    });
    env.status = () => env.manager.getStatus();
    return env;
  };
  // Records each created native session so the checker can inspect it; the
  // session object itself never exposes it.
  const recordingLauncher = (fault) => {
    const sessions = [];
    const binding = Object.create(seamBinding);
    binding.createSession = (plan, onEvent) => {
      const admission = seamBinding.createSession(plan, onEvent);
      sessions.push({ plan, admission });
      return admission;
    };
    return {
      launcher: new session.WindowsContainedTrackerLauncher(binding, {
        testSeam: fault ? { fault } : {},
      }),
      sessions,
    };
  };
  const plan = (stopFile) => ({
    executablePath: SMOKE,
    args: trackerRole(stopFile),
    cwd: tmpRoot,
    privateAdmission: true,
  });

  await runCase(
    "B",
    "B01 privateAdmission reaches the adapter; the run is admitted and released",
    async () => {
      const { launcher, sessions } = recordingLauncher();
      const env = createEnv(launcher);
      const stopFile = newStopFile();
      const status = env.manager.startContainedTracker(plan(stopFile));
      assert(
        status.nativeTrackerStatus === "running",
        `status=${status.nativeTrackerStatus}`,
      );
      assert(
        sessions.length === 1 && sessions[0].plan.admission === true,
        "admission requested",
      );
      assert(
        !sessions[0].plan.args.some((a) => a.startsWith(LOCATOR_PREFIX)),
        "no locator in JavaScript",
      );
      const native = sessions[0].admission.session;
      assert(
        await waitFor(
          () =>
            seamBinding.inspect(native).admissionHandleCount === 1 &&
            seamBinding.inspect(native).outerMembers === EXPECTED_MEMBERS,
          15000,
        ),
        "admitted: capability consumed with tracker, helper, probe alive",
      );
      assert(seamBinding.inspect(native).admission === "signaled", "signaled");
      writeFileSync(stopFile, "");
      await env.manager.stop();
      assert(
        await waitFor(
          () => seamBinding.inspect(native).phase === "released",
          15000,
        ),
        "released",
      );
      assert(env.spawnCalls === 0, "never spawn()");
      return "running; capability consumed; released; spawn()=0";
    },
  );

  await runCase(
    "B",
    "B02 refused admission is owned until confirmed; restart fenced, then admitted",
    async () => {
      const refused = recordingLauncher("admission-signal-failure");
      const env = createEnv(refused.launcher);
      const status = env.manager.startContainedTracker(plan(newStopFile()));
      assert(status.nativeTrackerStatus === "error", "refused");
      assert(
        /stage=admission-signal-failed/.test(status.lastError ?? ""),
        "stage reported",
      );
      // Confirmation is asynchronous: the refused tracker is still owned.
      const again = env.manager.startContainedTracker(plan(newStopFile()));
      assert(
        again.lastError === UNRESOLVED_START_ERROR,
        "restart fenced while unresolved",
      );
      assert(refused.sessions.length === 1, "no admission while unresolved");
      const native = refused.sessions[0].admission.session;
      assert(
        await waitFor(
          () => seamBinding.inspect(native).phase === "released",
          15000,
        ),
        "refused tracker released",
      );
      // A clean launcher on the same manager after release.
      const clean = recordingLauncher();
      const env2 = createEnv(clean.launcher);
      const stopFile = newStopFile();
      const ok = env2.manager.startContainedTracker(plan(stopFile));
      assert(ok.nativeTrackerStatus === "running", "the next admission runs");
      writeFileSync(stopFile, "");
      await env2.manager.stop();
      assert(
        await waitFor(
          () =>
            seamBinding.inspect(clean.sessions[0].admission.session).phase ===
            "released",
          15000,
        ),
        "released",
      );
      return "stage=admission-signal-failed; restart fenced while unresolved; released; next run admitted";
    },
  );

  await runCase(
    "B",
    "B03 restart fencing and stale generations across admitted runs",
    async () => {
      const { launcher, sessions } = recordingLauncher();
      const env = createEnv(launcher);
      const stop1 = newStopFile();
      assert(
        env.manager.startContainedTracker(plan(stop1)).nativeTrackerStatus ===
          "running",
        "gen 1 running",
      );
      const gen1 = sessions[0].admission.session;
      assert(
        await waitFor(
          () => seamBinding.inspect(gen1).admissionHandleCount === 1,
          15000,
        ),
        "gen 1 admitted",
      );
      // Stop without letting the tracker finish by itself: SIGTERM, then the
      // release must be confirmed before a new generation is admitted.
      const stopping = env.manager.stop();
      env.manager.startContainedTracker(plan(newStopFile()));
      assert(sessions.length === 1, "no admission while gen 1 is stopping");
      await stopping;
      assert(
        await waitFor(
          () => seamBinding.inspect(gen1).phase === "released",
          15000,
        ),
        "gen 1 released",
      );
      const stop2 = newStopFile();
      const second = env.manager.startContainedTracker(plan(stop2));
      assert(
        second.nativeTrackerStatus === "running",
        `gen 2 running (${second.lastError ?? ""})`,
      );
      const gen2 = sessions[sessions.length - 1].admission.session;
      assert(gen2 !== gen1, "a new native session");
      assert(
        await waitFor(
          () => seamBinding.inspect(gen2).admissionHandleCount === 1,
          15000,
        ),
        "gen 2 admitted with its own capability",
      );
      await sleep(200);
      assert(
        env.status().nativeTrackerStatus === "running",
        "gen 1's late events do not touch gen 2",
      );
      writeFileSync(stop2, "");
      await env.manager.stop();
      assert(
        await waitFor(
          () => seamBinding.inspect(gen2).phase === "released",
          15000,
        ),
        "gen 2 released",
      );
      return "no admission while gen 1 stops; gen 2 admitted after release with its own capability; status kept";
    },
  );
};

// ---- main ------------------------------------------------------------------------

writeFileSync(ownerScript, OWNER_FIXTURE);
let exitCode = 0;
let delegated = null;
try {
  if (!insideHostJob) {
    await groupO();
  }
  if (!insideHostJob && ambientDecision !== "admissible") {
    // E6-QW-B5: the ambient Job is unsupported (or unreadable). The other
    // groups run once more inside a disposable ordinary laboratory Host Job.
    delegated = existsSync(HOST_JOB_FIXTURE) ? "pending" : "missing";
  } else {
    await groupS();
    await groupN();
    const { seam } = await groupA();
    await groupW(seam);
    await groupP(seam);
    if (bindingOnly) {
      record("B", "B session and manager", "not-run", "--binding-only");
    } else {
      await groupB();
    }
  }
} finally {
  try {
    rmSync(tmpRoot, {
      recursive: true,
      force: true,
      maxRetries: 20,
      retryDelay: 100,
    });
  } catch (error) {
    record("E", "temporary directory removed", "fail", error.code ?? "error");
  }
}

if (delegated === "missing") {
  record(
    "O",
    "O02 controlled ordinary Host Job run",
    "fail",
    "lvk_host_job_fixture is missing: build the adapter project",
  );
}
for (const { name, status, detail } of results) {
  console.log(
    `[${status.toUpperCase()}] ${name}${detail ? ` — ${detail}` : ""}`,
  );
}
const count = (status) => results.filter((r) => r.status === status).length;
if (delegated === "pending") {
  console.log(
    "Ambient owner recorded above. The remaining groups run inside one disposable ordinary laboratory Host Job (controlled-fixture evidence):",
  );
  const inner = spawnSync(
    HOST_JOB_FIXTURE,
    [
      "--level",
      "ordinary",
      "--",
      process.execPath,
      ...process.execArgv,
      fileURLToPath(import.meta.url),
      ...argv,
    ],
    {
      stdio: "inherit",
      ...ISOLATED,
      env: { ...process.env, [HOST_JOB_ENV]: "ordinary" },
    },
  );
  if (inner.status !== 0) exitCode = 1;
}
console.log(
  `Electron contained tracker admission${insideHostJob ? " (controlled ordinary Host Job)" : delegated === "pending" ? " (ambient owner)" : ""}: ${count("pass")} passed, ${count("fail")} failed, ${count("not-run")} not run.`,
);
if (count("fail") > 0) exitCode = 1;
process.exit(exitCode);
