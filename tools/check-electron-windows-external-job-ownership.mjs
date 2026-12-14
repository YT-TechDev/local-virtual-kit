#!/usr/bin/env node
// v0.16.0 Phase E / E6-QW-B3 (AL-0): Electron Windows external per-session Job
// ownership checker.
//
//   node tools/check-electron-windows-external-job-ownership.mjs
//       [--adapter-dir <dir>] [--binding-only]
//
// Groups:
//   A  the Node-API adapter itself (production and test-seam builds) with
//      synthetic Node.js tracker/helper fixtures over real processes;
//   B  ContainedTrackerProcess and NativePipelineManager as built by
//      electron-vite (bridge replaced by a recording stub, no listener);
//   C  a bounded actual Electron main-process smoke (electron.exe, not
//      ELECTRON_RUN_AS_NODE).
// --binding-only runs group A alone (no electron-vite, no Electron), for the
// Windows CI runner. Run the full set under `ELECTRON_RUN_AS_NODE=1 electron`
// to qualify Electron's embedded Node.js for groups A and B.
//
// E6-QW-B5/B6: both adapter builds admit a job-free owner, or a nested owner
// whose immediate Job is readable and has no UI restriction
// ('host-policy-unsupported' otherwise; SILENT_BREAKAWAY_OK is admitted
// since E6-QW-B6); there is no nested-owner allowance. This process first records the ambient owner's
// decision (group O: the production adapter, in this process). When the
// ambient Job is unsupported, every other group runs again inside one
// disposable, ordinary laboratory Host Job (lvk_host_job_fixture, built with
// the adapter): the controlled-fixture evidence stays separate from the
// ambient row. Owner child processes are spawned detached, so Node.js does
// not add this process to its own (silent-breakaway) Job and they inherit
// this process's Jobs. No breakaway is ever requested. Nothing here is Windows
// client (build 26200) qualification evidence.
//
// Output is fixed names, results, and fixed observation tokens. No pid,
// handle value, path, environment value, or raw fixture output is printed.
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
import { dirname, join } from "node:path";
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

if (process.platform !== "win32") {
  console.log(
    "Electron Windows external Job ownership: not applicable on this platform (Windows only).",
  );
  process.exit(0);
}

const PRODUCTION_ADAPTER = join(adapterDir, "lvk_windows_job_owner.node");
const SEAM_ADAPTER = join(adapterDir, "lvk_windows_job_owner_test_seam.node");
// E6-QW-B5: the disposable laboratory Host Job supervisor.
const HOST_JOB_FIXTURE = join(adapterDir, "lvk_host_job_fixture.exe");
const HOST_JOB_ENV = "LVK_B5_HOST_JOB";
const insideHostJob = process.env[HOST_JOB_ENV] === "ordinary";
const KILL_ON_JOB_CLOSE = 0x2000;
// E6-QW-B5: every child is spawned detached. A non-detached spawn would add
// this process to the runtime's own Job (libuv's process-global Job with
// SILENT_BREAKAWAY_OK, E6-QW-B6) and change the immediate Job that the
// ambient row and every owner child start from. E6-QW-B6 admits that policy,
// but the recorded ambient observation must stay the host's own. Detached
// children inherit this process's Jobs unchanged only while this process has
// not joined such a Job, which it never does here.
const ISOLATED = Object.freeze({ windowsHide: true, detached: true });

const OWNER_KILL_BUDGET_MS = 2000;

// ---- harness ------------------------------------------------------------------

const results = [];
const tmpRoot = mkdtempSync(join(os.tmpdir(), "lvk-b3-job-owner-"));
const scrub = (text) =>
  String(text)
    .split(tmpRoot)
    .join("<tmp>")
    .split(repoRoot)
    .join("<repo>")
    .split(os.homedir())
    .join("<home>")
    .replace(/\b\d{3,}\b/g, "<n>");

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

// ---- fixtures -------------------------------------------------------------------

const fixtureDir = join(tmpRoot, "fixture cwd");
const fixtureScript = join(fixtureDir, "tracker-fixture.cjs");
const helperScript = join(fixtureDir, "helper-fixture.cjs");
const ownerScript = join(tmpRoot, "owner-fixture.cjs");
const lifetimeScript = join(tmpRoot, "lifetime-fixture.cjs");

const TRACKER_FIXTURE = String.raw`"use strict";
const { spawn } = require("node:child_process");
const [mode, helper, helperScript, ...vectors] = process.argv.slice(2);
const err = (line) => process.stderr.write(line + "\n");
err("[fixture] argv-json=" + JSON.stringify(vectors));
err("[fixture] cwd-json=" + JSON.stringify(process.cwd()));
err("[fixture] token-json=" + JSON.stringify(process.env.LVK_B3_FIXTURE_TOKEN ?? null));
if (helper === "outer-only") {
  const child = spawn(process.execPath, [helperScript], { detached: true, stdio: "ignore" });
  err("[fixture] helper-pid=" + child.pid);
}
err("[fixture] stderr-marker");
if (mode === "flood") {
  // Unbounded output with backpressure; total bytes written go to a progress
  // file so the checker can see whether the writes are blocked.
  const { writeFileSync } = require("node:fs");
  const progress = vectors[0];
  let written = 0;
  let line = 0;
  const chunk = () => {
    let text = "";
    while (text.length < 65536) text += "flood:" + line++ + ":" + "x".repeat(48) + "\n";
    return text;
  };
  const pump = () => {
    for (;;) {
      const text = chunk();
      const ok = process.stdout.write(text);
      written += text.length;
      writeFileSync(progress, String(written));
      if (!ok) return void process.stdout.once("drain", pump);
    }
  };
  pump();
} else if (mode === "count") {
  // Exactly N sequenced lines, then a natural exit (code 0).
  const total = Number(vectors[0]);
  let i = 0;
  const pad = "y".repeat(100);
  const pump = () => {
    while (i < total) {
      if (!process.stdout.write("count:" + i++ + ":" + pad + "\n")) {
        return void process.stdout.once("drain", pump);
      }
    }
  };
  pump();
} else {
  let n = 0;
  setInterval(() => {
    process.stdout.write('{"fixture":"stdout-marker","n":' + n++ + "}\n");
  }, 20);
  if (mode === "crash") setTimeout(() => process.exit(3), 800);
}
`;

const HELPER_FIXTURE = `"use strict";\nsetInterval(() => {}, 1000);\n`;

const OWNER_FIXTURE = String.raw`"use strict";
const { dirname } = require("node:path");
const [adapter, fixture, helper] = process.argv.slice(2);
const module_ = { exports: {} };
process.dlopen(module_, adapter);
const b = module_.exports;
let text = "";
let reported = false;
const admission = b.createSession(
  {
    file: process.execPath,
    args: [fixture, "serve", "outer-only", helper],
    cwd: dirname(fixture),
    env: null,
  },
  (kind) => {
    if (kind !== "stderr-readable" || reported) return;
    for (;;) {
      const chunk = b.readOutput(admission.session, 1, 65536);
      if (chunk === false || chunk === null) break;
      text += chunk.toString();
    }
    const match = /helper-pid=(\d+)/.exec(text);
    if (!match) return;
    reported = true;
    const tracker = b.testSeamOpenExact(admission.pid);
    const helperProcess = b.testSeamOpenExact(Number(match[1]));
    process.stdout.write(JSON.stringify({
      trackerPid: admission.pid,
      trackerCreation: tracker && tracker.creationTime,
      helperPid: Number(match[1]),
      helperCreation: helperProcess && helperProcess.creationTime,
      facts: b.inspect(admission.session),
    }) + "\n");
  },
);
if (!admission.prepared) {
  process.stdout.write(JSON.stringify({ refused: admission.stage }) + "\n");
  process.exit(2);
}
b.readOutput(admission.session, 1, 65536);
b.resume(admission.session);
setInterval(() => {}, 1000);
`;

// E6-QW-B3-R1 F02: owner processes whose own exit or environment teardown is
// the observation. Each prints one JSON line.
const LIFETIME_FIXTURE = String.raw`"use strict";
const { dirname, join } = require("node:path");
const { Worker, isMainThread, parentPort, workerData } = require("node:worker_threads");
const load = (adapter) => { const m = { exports: {} }; process.dlopen(m, adapter); return m.exports; };
const report = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const plan = (fixture, mode, vectors, fault) => ({
  file: process.execPath, args: [fixture, mode, "none", "unused", ...vectors],
  cwd: dirname(fixture), env: null,
  ...(fault ? { testSeam: { fault } } : {}),
});
const drain = (b, session, stream) => {
  for (;;) { const c = b.readOutput(session, stream, 65536); if (c === false || c === null) return; }
};
const floodSession = (b, fixture) => {
  const progress = join(dirname(fixture), "lifetime-progress-" + process.pid + "-" + (isMainThread ? "m" : "w"));
  const a = b.createSession(plan(fixture, "flood", [progress]), (kind) => { if (kind === "stderr-readable") drain(b, a.session, 1); });
  drain(b, a.session, 1); // stdout is never read: its buffer fills and stays full
  b.resume(a.session);
  return a;
};
const untilReleased = async (b, session) => {
  for (let i = 0; i < 20; i += 1) { if ((await b.confirmEnd(session, 1000, 1000)).released) return true; }
  return false;
};
const waitClosed = async (b, session) => {
  for (let i = 0; i < 300; i += 1) { const f = b.inspect(session); if (f.eventReferences === 0 && f.eventsFinalized && f.activeObservers === 0) return f; await sleep(10); }
  return b.inspect(session);
};
if (!isMainThread && workerData.register) {
  // Arrive at the barrier, then register at the same time as the others.
  Atomics.add(workerData.barrier, 0, 1);
  while (Atomics.load(workerData.barrier, 0) < workerData.workers) Atomics.wait(workerData.barrier, 0, Atomics.load(workerData.barrier, 0), 5);
  const first = load(workerData.adapter);
  const again = load(workerData.adapter);
  parentPort.postMessage({ flavor: first.flavor, again: again.flavor });
} else if (!isMainThread) {
  const b = load(workerData.adapter);
  const a = floodSession(b, workerData.fixture);
  setTimeout(() => parentPort.postMessage({ pid: a.pid, prepared: a.prepared }), 500);
  setInterval(() => {}, 1000);
} else {
  const [mode, adapter, fixture] = process.argv.slice(2);
  const b = load(adapter);
  (async () => {
    if (mode === "release" || mode === "partial") {
      const fault = mode === "partial" ? "observer-partial" : undefined;
      let lines = 0; let session = null;
      const a = b.createSession(plan(fixture, "count", ["2000"], fault), (kind) => {
        if (kind === "stdout-readable") { for (;;) { const c = b.readOutput(session, 0, 65536); if (c === false || c === null) break; lines += c.toString().split("\n").length - 1; } }
        else if (kind === "stderr-readable") drain(b, session, 1);
      });
      session = a.session;
      if (mode === "release") { drain(b, session, 0); drain(b, session, 1); b.resume(session); }
      const released = await untilReleased(b, session);
      const facts = await waitClosed(b, session);
      report({ stage: a.stage, childCreated: a.childCreated, released, lines, eventReferences: facts.eventReferences, eventsFinalized: facts.eventsFinalized, activeObservers: facts.activeObservers, violations: b.testSeamLifetimeViolations() });
      return; // nothing else keeps the loop alive: the process must exit by itself
    }
    if (mode === "exit-active") {
      const a = floodSession(b, fixture);
      await sleep(500);
      const exact = b.testSeamOpenExact(a.pid);
      report({ pid: a.pid, creation: exact && exact.creationTime, prepared: a.prepared, buffered: b.inspect(a.session).stdoutBuffered });
      process.stdin.once("data", () => process.exit(0));
      return;
    }
    if (mode === "concurrent-registration") {
      // Observers of a running session stay active while 8 workers register
      // the module at the same instant (a shared barrier), twice each.
      const total = 30000;
      let text = ""; let ended = false; let session = null;
      const a = b.createSession(plan(fixture, "count", [String(total)]), (kind) => {
        if (kind === "stdout-readable") { for (;;) { const c = b.readOutput(session, 0, 65536); if (c === false) break; if (c === null) { ended = true; break; } text += c.toString(); } }
        else if (kind === "stderr-readable") drain(b, session, 1);
      });
      session = a.session;
      drain(b, session, 0); drain(b, session, 1);
      b.resume(session);
      const workers = 8;
      const barrier = new Int32Array(new SharedArrayBuffer(4));
      const results = await Promise.all(Array.from({ length: workers }, () => new Promise((resolve) => {
        const w = new Worker(__filename, { workerData: { adapter, register: true, barrier, workers } });
        w.once("message", (m) => { resolve(m); w.terminate(); });
        w.once("error", (e) => resolve({ error: String(e && e.message || e) }));
      })));
      for (let i = 0; i < 1000 && !ended; i += 1) await sleep(10);
      const released = await untilReleased(b, session);
      const facts = await waitClosed(b, session);
      const lines = text.split("\n"); lines.pop();
      const pad = "y".repeat(100);
      const exact = lines.length === total && lines.every((line, i) => line === "count:" + i + ":" + pad);
      report({
        prepared: a.prepared, workers: results.length,
        workerFlavors: results.every((m) => m.flavor === "test-seam" && m.again === "test-seam"),
        workerErrors: results.filter((m) => m.error).length,
        exact, released, eventReferences: facts.eventReferences, eventsFinalized: facts.eventsFinalized,
        resolutions: b.testSeamNapiResolutions(), violations: b.testSeamLifetimeViolations(),
      });
      return;
    }
    if (mode === "worker-terminate") {
      const worker = new Worker(__filename, { workerData: { adapter, fixture } });
      const message = await new Promise((resolve) => worker.once("message", resolve));
      const exact = b.testSeamOpenExact(message.pid);
      const aliveBefore = exact !== null && !(await b.testSeamWaitExact(exact.process, 0));
      await worker.terminate();
      const ended = exact !== null && (await b.testSeamWaitExact(exact.process, 3000));
      await sleep(200);
      report({ prepared: message.prepared, aliveBefore, ended, violations: b.testSeamLifetimeViolations() });
      return;
    }
    report({ error: "unknown mode" });
  })().catch((error) => { report({ error: String(error && error.message || error).slice(0, 200) }); });
}
`;

const QUOTING_VECTORS = [
  "plain",
  "with space",
  'q"uote',
  "trail\\",
  'back\\\\slash "mix"',
  "",
  "tab\there",
];

const environmentEntries = (env) =>
  Object.entries(env)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}=${value}`);

const fixturePlan = (
  mode,
  helper,
  { env = undefined, seam = undefined, vectors = [] } = {},
) => ({
  file: process.execPath,
  args: [fixtureScript, mode, helper, helperScript, ...vectors],
  cwd: fixtureDir,
  env: env === undefined ? null : environmentEntries(env),
  ...(seam === undefined ? {} : { testSeam: seam }),
});

// A test-seam plan without a fault (E6-QW-B5: no allowance exists).
const SEAM = {};

// Collects a raw-binding session's output by pulling it (stdout only while
// `pullStdout` and not `paused`) and records its notifications.
const openSession = (binding, plan, { pullStdout = true } = {}) => {
  const ev = {
    stdout: [],
    stderr: [],
    stdoutEnd: false,
    stderrEnd: false,
    trackerExit: null,
    observersDone: false,
    paused: !pullStdout,
  };
  let session = null;
  const pull = (stream) => {
    if (session === null || (stream === 0 && ev.paused)) return;
    for (;;) {
      const chunk = binding.readOutput(session, stream, 65536);
      if (chunk === false) return;
      if (chunk === null) {
        if (stream === 0) ev.stdoutEnd = true;
        else ev.stderrEnd = true;
        return;
      }
      (stream === 0 ? ev.stdout : ev.stderr).push(chunk);
    }
  };
  const admission = binding.createSession(plan, (kind, payload) => {
    if (kind === "stdout-readable") pull(0);
    else if (kind === "stderr-readable") pull(1);
    else if (kind === "tracker-exit") ev.trackerExit = payload;
    else if (kind === "observers-done") ev.observersDone = true;
  });
  session = admission.session;
  pull(0);
  pull(1);
  ev.pause = () => {
    ev.paused = true;
  };
  ev.unpause = () => {
    ev.paused = false;
    pull(0);
  };
  ev.stdoutText = () => Buffer.concat(ev.stdout).toString("utf8");
  ev.stderrText = () => Buffer.concat(ev.stderr).toString("utf8");
  ev.field = (name) => {
    const match = new RegExp(`\\[fixture\\] ${name}=(.*)`).exec(
      ev.stderrText(),
    );
    return match ? match[1].replace(/\r$/, "") : undefined;
  };
  return { admission, ev };
};

const exactAlive = async (seam, exact) =>
  !(await seam.testSeamWaitExact(exact.process, 0));

// E6-QW-B5: the production adapter (P) in this process follows the observed
// host policy. An admissible owner is admitted with exact facts, resumed
// once, and released only after a confirmed end; any other decision refuses
// with exactly that stage and no child.
const productionFollowsPolicy = async (production, policy) => {
  const { admission } = openSession(production, fixturePlan("serve", "none"));
  if (policy.decision !== "admissible") {
    assert(
      admission.stage === policy.decision &&
        !admission.prepared &&
        !admission.childCreated &&
        admission.session === null,
      `refused with the observed decision (stage=${admission.stage})`,
    );
    return `refused: stage=${admission.stage}, no child`;
  }
  assert(admission.prepared, `admitted (stage=${admission.stage})`);
  const facts = production.inspect(admission.session);
  assert(
    facts.limitFlagsExact &&
      facts.jobHandleInheritable === false &&
      facts.ownerInOuter === false &&
      facts.trackerInOuter === true &&
      facts.outerActive === 1,
    "exact outer facts before resume",
  );
  const resumed = production.resume(admission.session);
  assert(
    resumed.resumed && resumed.previousSuspendCount === 1,
    "resumed once (previous count 1)",
  );
  production.terminateTracker(admission.session, 1);
  const end = await production.confirmEnd(admission.session, 2000, 2000);
  assert(
    end.released && end.trackerExited && end.drained,
    "released after a confirmed exit and drain",
  );
  return "admitted, exact facts, resumed once, released after exit and drain";
};

// ---- group O: the ambient owner (E6-QW-B5) ----------------------------------------

let ambientDecision = null;
const groupO = async () => {
  await runCase(
    "O",
    "O01 ambient owner: production admission follows the host policy (P)",
    async () => {
      assert(
        existsSync(PRODUCTION_ADAPTER) && existsSync(SEAM_ADAPTER),
        "build the adapter first (cmake, see apps/desktop/native/windows-job-owner/CMakeLists.txt)",
      );
      const production = loadAdapter(PRODUCTION_ADAPTER);
      const seam = loadAdapter(SEAM_ADAPTER);
      const policy = seam.testSeamOwnerPolicy();
      ambientDecision = policy.decision;
      const detail = await productionFollowsPolicy(production, policy);
      return `ambient owner-profile=${policy.profile} decision=${policy.decision}; ${detail}`;
    },
  );
};

// ---- group A: the adapter -------------------------------------------------------

const groupA = async () => {
  let production;
  let seam;
  await runCase("A", "A01 adapters load (production, test-seam)", () => {
    assert(
      existsSync(PRODUCTION_ADAPTER) && existsSync(SEAM_ADAPTER),
      "build the adapter first (cmake, see apps/desktop/native/windows-job-owner/CMakeLists.txt)",
    );
    production = loadAdapter(PRODUCTION_ADAPTER);
    seam = loadAdapter(SEAM_ADAPTER);
    assert(production.flavor === "production", "production flavor");
    assert(seam.flavor === "test-seam", "test-seam flavor");
    const productionSeamExports = Object.keys(production).filter((key) =>
      key.startsWith("testSeam"),
    );
    assert(
      productionSeamExports.length === 0,
      "production adapter exports no test seam",
    );
    return `runtime=${process.versions.electron ? `electron-${process.versions.electron}` : "node"} node=${process.versions.node}`;
  });
  if (!production || !seam) return { profile: "unknown" };

  const profile = production.ownerProfile();
  const policy = seam.testSeamOwnerPolicy();
  record(
    "A",
    "A02 owner profile and host policy observed",
    policy.profile === profile ? "pass" : "fail",
    `owner-profile=${profile} decision=${policy.decision} environment=${insideHostJob ? "controlled-ordinary-host-job" : "ambient"}`,
  );

  await runCase(
    "A",
    "A03 production admission follows the host policy (P)",
    async () => {
      if (insideHostJob) {
        assert(
          policy.decision === "admissible",
          `the ordinary fixture Job is admissible (${policy.decision})`,
        );
      }
      return productionFollowsPolicy(production, policy);
    },
  );

  await runCase("A", "A04 production adapter refuses test-seam plans", () => {
    const { admission } = openSession(
      production,
      fixturePlan("serve", "none", { seam: SEAM }),
    );
    assert(
      admission.stage === "seam-unavailable" && !admission.childCreated,
      `stage=${admission.stage}`,
    );
    return "stage=seam-unavailable";
  });

  await runCase(
    "A",
    "A05 the obsolete nested-owner allowance input is refused",
    () => {
      const attempts = seam.testSeamCreateAttempts();
      for (const value of [true, false]) {
        const { admission } = openSession(
          seam,
          fixturePlan("serve", "none", {
            seam: { allowNestedOwner: value },
          }),
        );
        assert(
          admission.stage === "invalid-plan" &&
            !admission.childCreated &&
            admission.session === null,
          `allowNestedOwner=${value}: stage=${admission.stage}`,
        );
      }
      const { admission } = openSession(
        production,
        fixturePlan("serve", "none", { seam: { allowNestedOwner: true } }),
      );
      assert(admission.stage === "seam-unavailable", "production refuses");
      assert(
        seam.testSeamCreateAttempts() === attempts,
        "no creation attempted",
      );
      return "test seam: invalid-plan (true and false), production: seam-unavailable, creations=0";
    },
  );

  await runCase("A", "A06 invalid plans are refused before any child", () => {
    const relative = openSession(seam, {
      ...fixturePlan("serve", "none", { seam: SEAM }),
      file: "relative.exe",
    }).admission;
    const badEnv = openSession(seam, {
      ...fixturePlan("serve", "none", { seam: SEAM }),
      env: ["=C:=C:\\"],
    }).admission;
    const duplicateEnv = openSession(seam, {
      ...fixturePlan("serve", "none", { seam: SEAM }),
      env: ["A=1", "a=2"],
    }).admission;
    for (const admission of [relative, badEnv, duplicateEnv]) {
      assert(
        admission.stage === "invalid-plan" && !admission.childCreated,
        `stage=${admission.stage}`,
      );
    }
    return "relative file, '=' key, duplicate key: invalid-plan";
  });

  await runCase(
    "A",
    "A07 admission: exact membership before resume, then exact once",
    async () => {
      const env = { ...process.env, LVK_B3_FIXTURE_TOKEN: "b3-token" };
      const { admission, ev } = openSession(
        seam,
        fixturePlan("serve", "none", {
          env,
          seam: SEAM,
          vectors: QUOTING_VECTORS,
        }),
      );
      assert(admission.prepared, `prepared (stage=${admission.stage})`);
      const before = seam.inspect(admission.session);
      assert(before.phase === "prepared" && !before.resumeAttempted, "phase");
      assert(
        before.limitFlags === KILL_ON_JOB_CLOSE && before.limitFlagsExact,
        "flags exact",
      );
      assert(before.breakawayAllowed === false, "no breakaway");
      assert(
        before.jobHandleInheritable === false,
        "job handle non-inheritable",
      );
      assert(before.ownerInOuter === false, "owner outside the outer Job");
      assert(before.trackerInOuter === true, "tracker in the outer Job");
      assert(
        before.outerActive === 1 && before.outerTotal === 1,
        "outer holds exactly the tracker",
      );
      await sleep(300);
      assert(
        ev.stdout.length === 0 && ev.stderr.length === 0,
        "no output before resume",
      );
      const resumed = seam.resume(admission.session);
      assert(
        resumed.resumed && resumed.previousSuspendCount === 1,
        "previous suspend count 1",
      );
      const again = seam.resume(admission.session);
      assert(
        !again.resumed && again.stage === "not-prepared",
        "resume exactly once",
      );
      assert(
        await waitFor(
          () =>
            ev.stdoutText().includes("stdout-marker") &&
            ev.field("token-json") !== undefined,
          5000,
        ),
        "fixture output",
      );
      assert(
        JSON.stringify(JSON.parse(ev.field("argv-json"))) ===
          JSON.stringify(QUOTING_VECTORS),
        "argv preserved",
      );
      assert(
        JSON.parse(ev.field("cwd-json")).toLowerCase() ===
          fixtureDir.toLowerCase(),
        "cwd preserved",
      );
      assert(
        JSON.parse(ev.field("token-json")) === "b3-token",
        "environment preserved",
      );
      assert(
        !ev.stdoutText().includes("[fixture]"),
        "stderr kept out of stdout",
      );
      assert(
        !ev.stderrText().includes("stdout-marker"),
        "stdout kept out of stderr",
      );
      seam.terminateTracker(admission.session, 1);
      const end = await seam.confirmEnd(admission.session, 2000, 2000);
      assert(
        end.released &&
          end.trackerExited &&
          end.drained &&
          end.outerActive === 0,
        "released",
      );
      assert(
        seam.inspect(admission.session).jobHeld === false,
        "outer Job closed after release",
      );
      assert(
        await waitFor(() => ev.stdoutEnd && ev.stderrEnd, 3000),
        "streams end",
      );
      return "flags=0x2000 exact, non-inheritable, owner outside, outer={tracker}, previous-suspend-count=1, argv/cwd/env preserved, stdout/stderr separate";
    },
  );

  await runCase(
    "A",
    "A08 inherited environment (env omitted) matches spawn()",
    async () => {
      const { admission, ev } = openSession(
        seam,
        fixturePlan("serve", "none", { seam: SEAM }),
      );
      assert(admission.prepared, "prepared");
      seam.resume(admission.session);
      assert(
        await waitFor(() => ev.field("token-json") !== undefined, 5000),
        "fixture output",
      );
      const inherited = JSON.parse(ev.field("token-json"));
      seam.terminateTracker(admission.session, 1);
      const end = await seam.confirmEnd(admission.session, 2000, 2000);
      assert(end.released, "released");
      assert(
        inherited === (process.env.LVK_B3_FIXTURE_TOKEN ?? null),
        "inherited value",
      );
      return "inherited";
    },
  );

  for (const fault of ["not-member", "query-failure"]) {
    await runCase(
      "A",
      `A09 refused admission (${fault}): never resumed, exact termination`,
      async () => {
        const { admission, ev } = openSession(
          seam,
          fixturePlan("serve", "none", { seam: { fault } }),
        );
        const expected =
          fault === "not-member" ? "not-member" : "membership-query-failed";
        assert(
          !admission.prepared && admission.stage === expected,
          `stage=${admission.stage}`,
        );
        assert(
          admission.childCreated && admission.session !== null,
          "child created and owned",
        );
        const facts = seam.inspect(admission.session);
        assert(
          facts.phase === "refused" && !facts.resumeAttempted,
          "never resumed",
        );
        const end = await seam.confirmEnd(admission.session, 2000, 2000);
        assert(end.released, "refused end confirmed");
        await sleep(100);
        assert(ev.stdout.length === 0 && ev.stderr.length === 0, "no output");
        return `stage=${expected}, resumed=no, end confirmed`;
      },
    );
  }

  await runCase(
    "A",
    "A10 previous suspend count other than one is refused",
    async () => {
      const { admission, ev } = openSession(
        seam,
        fixturePlan("serve", "none", {
          seam: { fault: "resume-count" },
        }),
      );
      assert(admission.prepared, "prepared");
      const resumed = seam.resume(admission.session);
      assert(
        !resumed.resumed &&
          resumed.stage === "resume-count" &&
          resumed.previousSuspendCount === 2,
        "refused at count 2",
      );
      const end = await seam.confirmEnd(admission.session, 2000, 2000);
      assert(end.released, "end confirmed");
      assert(ev.stdout.length === 0, "the tracker never produced output");
      return "previous-suspend-count=2 refused, end confirmed";
    },
  );

  await runCase(
    "A",
    "A11 confirmation waits stay off the JavaScript thread",
    async () => {
      const { admission, ev } = openSession(
        seam,
        fixturePlan("serve", "none", { seam: SEAM }),
      );
      seam.resume(admission.session);
      await waitFor(() => ev.stdout.length > 0, 5000);
      let last = Date.now();
      let maxGap = 0;
      const ticker = setInterval(() => {
        const now = Date.now();
        maxGap = Math.max(maxGap, now - last);
        last = now;
      }, 5);
      const started = Date.now();
      const pending = await seam.confirmEnd(admission.session, 800, 0);
      const waited = Date.now() - started;
      clearInterval(ticker);
      assert(
        !pending.trackerExited && !pending.released,
        "a running tracker is not confirmed",
      );
      assert(waited >= 700, "the bounded wait ran");
      assert(maxGap < 200, `event loop gap ${maxGap} ms`);
      seam.terminateTracker(admission.session, 1);
      assert(
        (await seam.confirmEnd(admission.session, 2000, 2000)).released,
        "released",
      );
      return `bounded 800 ms wait, max event-loop gap under 200 ms`;
    },
  );

  await runCase(
    "A",
    "A12 tracker exit with a surviving outer-only helper is not a release",
    async () => {
      const { admission, ev } = openSession(
        seam,
        fixturePlan("crash", "outer-only", { seam: SEAM }),
      );
      seam.resume(admission.session);
      assert(
        await waitFor(() => ev.field("helper-pid") !== undefined, 5000),
        "helper started",
      );
      const helper = seam.testSeamOpenExact(Number(ev.field("helper-pid")));
      assert(helper !== null, "exact helper handle");
      assert(
        await waitFor(() => ev.trackerExit !== null, 5000),
        "tracker exit observed",
      );
      assert(await exactAlive(seam, helper), "helper survives the tracker");
      const natural = await seam.confirmEnd(admission.session, 0, 250);
      assert(
        natural.trackerExited && !natural.drained && !natural.released,
        "exit alone does not release",
      );
      assert(natural.outerActive >= 1, "outer Job still has a member");
      assert(seam.inspect(admission.session).jobHeld, "outer Job retained");
      assert(seam.terminateJob(admission.session, 1), "TerminateJobObject");
      const end = await seam.confirmEnd(admission.session, 2000, 2000);
      assert(end.released, "released after force cleanup");
      const helperWaitStart = Date.now();
      assert(
        await seam.testSeamWaitExact(helper.process, 2000),
        "helper exit confirmed by exact handle",
      );
      const helperLagMs = Date.now() - helperWaitStart;
      return `tracker exit code=${ev.trackerExit}, drain unconfirmed until TerminateJobObject, released; helper exact-handle exit ${helperLagMs < 5 ? "<5" : helperLagMs < 50 ? "<50" : "<2000"} ms after drain`;
    },
  );

  for (const fault of ["termination-unconfirmed", "drain-unconfirmed"]) {
    await runCase(
      "A",
      `A13 unconfirmed end keeps ownership (${fault})`,
      async () => {
        const { admission, ev } = openSession(
          seam,
          fixturePlan("serve", "none", { seam: { fault } }),
        );
        seam.resume(admission.session);
        await waitFor(() => ev.stdout.length > 0, 5000);
        seam.terminateJob(admission.session, 1);
        const end = await seam.confirmEnd(admission.session, 500, 500);
        assert(!end.released, "not released");
        assert(seam.inspect(admission.session).jobHeld, "outer Job retained");
        seam.testSeamClearFault(admission.session);
        const later = await seam.confirmEnd(admission.session, 2000, 2000);
        assert(later.released, "released once confirmable");
        return "unresolved while unconfirmed; released after confirmation";
      },
    );
  }

  // ---- E6-QW-B5: host policy, final barrier, retention ---------------------------

  // P1 at admission and P2 before creation: refused before any CreateProcessW.
  for (const [fault, expected] of [
    ["owner-profile-query-failure", "owner-profile-unverified"],
    ["host-limit-query-failure", "owner-profile-unverified"],
    ["host-ui-query-failure", "owner-profile-unverified"],
    // E6-QW-B6: a UI restriction observed immediately before creation.
    ["host-policy-change-before-create", "host-policy-unsupported"],
  ]) {
    await runCase(
      "A",
      `A25 host policy refused before creation (${fault})`,
      () => {
        const attempts = seam.testSeamCreateAttempts();
        const { admission } = openSession(
          seam,
          fixturePlan("serve", "none", { seam: { fault } }),
        );
        assert(
          admission.stage === expected &&
            !admission.prepared &&
            !admission.childCreated &&
            admission.outerRetained !== true &&
            admission.session === null,
          `stage=${admission.stage}`,
        );
        assert(
          seam.testSeamCreateAttempts() === attempts,
          "no creation attempted",
        );
        return `stage=${expected}, creations=0, no child`;
      },
    );
  }

  // E6-QW-B6: a synthetic SILENT_BREAKAWAY_OK observation at admission is a
  // positive control: admitted with the exact outer Job, resumed, released.
  await runCase(
    "A",
    "A25 silent-breakaway host policy admitted (host-silent-observed)",
    async () => {
      const { admission, ev } = openSession(
        seam,
        fixturePlan("serve", "none", {
          seam: { fault: "host-silent-observed" },
        }),
      );
      assert(admission.prepared, `stage=${admission.stage}`);
      const facts = seam.inspect(admission.session);
      assert(
        facts.limitFlagsExact === true &&
          facts.jobHandleInheritable === false &&
          facts.ownerInOuter === false &&
          facts.trackerInOuter === true &&
          facts.outerActive === 1,
        "exact outer Job facts",
      );
      const resumed = seam.resume(admission.session);
      assert(resumed.resumed, `resumed (${resumed.stage})`);
      await waitFor(() => ev.stdout.length > 0, 5000);
      seam.terminateJob(admission.session, 1);
      const end = await seam.confirmEnd(admission.session, 2000, 2000);
      assert(end.released, "released after confirmation");
      return "admitted, exact outer Job, resumed once, released";
    },
  );

  // P5, the final barrier inside resume(): refused before the signal and the
  // resume; the tracker never ran and its end is confirmed.
  for (const [fault, expected] of [
    ["host-policy-change-at-resume", "host-policy-unsupported"],
    ["host-query-failure-at-resume", "owner-profile-unverified"],
    ["owner-profile-change-at-resume", "owner-profile-unverified"],
    ["final-not-member", "not-member"],
    ["final-query-failure", "membership-query-failed"],
    ["final-limits-changed", "job-limits-failed"],
    ["final-tracker-not-live", "tracker-not-live"],
  ]) {
    await runCase(
      "A",
      `A26 final barrier refuses resume (${fault})`,
      async () => {
        const { admission, ev } = openSession(
          seam,
          fixturePlan("serve", "none", { seam: { fault } }),
        );
        assert(admission.prepared, `prepared (${admission.stage})`);
        const resumed = seam.resume(admission.session);
        assert(
          !resumed.resumed &&
            resumed.stage === expected &&
            resumed.previousSuspendCount === -1,
          `stage=${resumed.stage}`,
        );
        const facts = seam.inspect(admission.session);
        assert(
          facts.phase === "refused" && facts.outputRetired,
          "refused, output retired",
        );
        const again = seam.resume(admission.session);
        assert(again.stage === "not-prepared", "never resumed later");
        const end = await seam.confirmEnd(admission.session, 2000, 2000);
        assert(end.released, "end confirmed, released");
        await sleep(100);
        assert(
          ev.stdout.length === 0 && ev.stderr.length === 0,
          "the tracker never ran",
        );
        return `stage=${expected}, no signal or resume, no output, released`;
      },
    );
  }

  await runCase(
    "A",
    "A27 a failed resume call forces the whole outer Job (resume-failed)",
    async () => {
      const { admission, ev } = openSession(
        seam,
        fixturePlan("serve", "none", { seam: { fault: "resume-failure" } }),
      );
      assert(admission.prepared, "prepared");
      const resumed = seam.resume(admission.session);
      assert(
        !resumed.resumed &&
          resumed.stage === "resume-failed" &&
          resumed.previousSuspendCount === -1,
        `stage=${resumed.stage}`,
      );
      const end = await seam.confirmEnd(admission.session, 2000, 2000);
      assert(end.released && end.drained, "end and drain confirmed");
      assert(ev.stdout.length === 0, "nothing published");
      return "stage=resume-failed, outer Job force-ended, released after confirmation";
    },
  );

  await runCase(
    "A",
    "A28 cancellation before resume: never resumed, released after confirmation",
    async () => {
      for (const cancel of ["terminateTracker", "terminateJob"]) {
        const { admission } = openSession(
          seam,
          fixturePlan("serve", "none", { seam: SEAM }),
        );
        assert(admission.prepared, "prepared");
        seam[cancel](admission.session, 1);
        const resumed = seam.resume(admission.session);
        assert(
          !resumed.resumed && resumed.stage === "not-prepared",
          `${cancel}: resume after cancellation refused (${resumed.stage})`,
        );
        const end = await seam.confirmEnd(admission.session, 2000, 2000);
        assert(end.released, `${cancel}: released`);
      }
      return "terminateTracker and terminateJob both cancel; resume=not-prepared; released";
    },
  );

  await runCase(
    "A",
    "A29 creation failure without a returned process",
    async () => {
      const missing = join(tmpRoot, "absent", "missing-tracker.exe");
      const base = seam.testSeamUnpublishedFacts();
      const plain = seam.createSession(
        { file: missing, args: [], cwd: fixtureDir, env: null },
        () => {},
      );
      assert(
        plain.stage === "create-process-failed" &&
          !plain.childCreated &&
          plain.session === null &&
          plain.outerRetained !== true,
        `confirmed empty: stage=${plain.stage}`,
      );
      assert(
        seam.testSeamUnpublishedFacts().retained === base.retained,
        "nothing retained when the outer Job is confirmed empty",
      );
      const held = seam.createSession(
        {
          file: missing,
          args: [],
          cwd: fixtureDir,
          env: null,
          testSeam: { fault: "create-failure-accounting-unconfirmed" },
        },
        () => {},
      );
      assert(
        held.stage === "create-process-failed" &&
          !held.childCreated &&
          held.session === null &&
          held.outerRetained === true,
        `outer-only retention (stage=${held.stage})`,
      );
      const facts = seam.testSeamUnpublishedFacts();
      assert(
        facts.retained === base.retained + 1 &&
          facts.outerOnly === base.outerOnly + 1 &&
          facts.allJobsHeld,
        "retained process-wide as outer-only",
      );
      assert(
        seam.sweepUnpublished() >= 1,
        "unconfirmed accounting is never a release",
      );
      seam.testSeamReleaseUnpublishedHold();
      assert(
        await waitFor(() => seam.sweepUnpublished() === 0, 2000),
        "released once accounting confirms the outer Job empty",
      );
      return "confirmed-empty: not retained; unconfirmed: outer-only retained, released only after accounting";
    },
  );

  await runCase(
    "A",
    "A30 abandoned handoff: exact termination, process-wide retention",
    async () => {
      const { admission, ev } = openSession(
        seam,
        fixturePlan("serve", "none", { seam: SEAM }),
      );
      assert(admission.prepared, "prepared");
      const base = seam.testSeamUnpublishedFacts();
      assert(seam.abandonSession(admission.session) === true, "retained");
      const resumed = seam.resume(admission.session);
      assert(resumed.stage === "not-prepared", "never resumed");
      assert(
        seam.testSeamUnpublishedFacts().retained >= 1 &&
          seam.testSeamUnpublishedFacts().allJobsHeld,
        "outer Job held while retained",
      );
      assert(
        await waitFor(() => seam.sweepUnpublished() === 0, 2000),
        "released after the exact exit and an empty outer Job",
      );
      assert(ev.stdout.length === 0, "nothing published");
      return `retained (${base.retained} before), never resumed, released by the sweep`;
    },
  );

  // E6-QW-B5-R1: an outer-only retained creation failure whose result
  // publication then fails is reported with its own code, stays fenced
  // process-wide, and is released only by successful empty accounting.
  await runCase(
    "A",
    "A31 publication failure after outer-only retention: distinct code, fence kept",
    async () => {
      const missing = join(tmpRoot, "absent", "missing-tracker.exe");
      const base = seam.testSeamUnpublishedFacts();
      const attempts = seam.testSeamCreateAttempts();
      let thrown = null;
      try {
        seam.createSession(
          {
            file: missing,
            args: [],
            cwd: fixtureDir,
            env: null,
            testSeam: {
              fault: "create-failure-unconfirmed-publication-failure",
            },
          },
          () => {},
        );
      } catch (error) {
        thrown = error;
      }
      assert(
        thrown?.code === "ERR_LVK_JOB_OWNER_OUTER_ONLY_PUBLICATION",
        `outer-only publication code (${thrown?.code ?? "no throw"})`,
      );
      assert(
        seam.testSeamCreateAttempts() === attempts + 1,
        "exactly one creation attempt (failed, no process)",
      );
      const facts = seam.testSeamUnpublishedFacts();
      assert(
        facts.retained === base.retained + 1 &&
          facts.outerOnly === base.outerOnly + 1 &&
          facts.allJobsHeld,
        "retained process-wide as outer-only, never as a tracker",
      );
      const fenced = openSession(
        seam,
        fixturePlan("serve", "none", { seam: SEAM }),
      );
      assert(
        fenced.admission.stage === "unpublished-unresolved" &&
          !fenced.admission.childCreated,
        `later admission fenced (${fenced.admission.stage})`,
      );
      assert(
        seam.sweepUnpublished() >= 1,
        "unconfirmed accounting is never a release",
      );
      seam.testSeamReleaseUnpublishedHold();
      assert(
        await waitFor(() => seam.sweepUnpublished() === 0, 2000),
        "released once accounting confirms the outer Job empty",
      );
      const { admission } = openSession(
        seam,
        fixturePlan("serve", "none", { seam: SEAM }),
      );
      assert(admission.prepared, "admission resumes after release");
      seam.terminateTracker(admission.session, 1);
      assert(
        (await seam.confirmEnd(admission.session, 2000, 2000)).released,
        "released",
      );
      return "code=ERR_LVK_JOB_OWNER_OUTER_ONLY_PUBLICATION, outer-only retained, later admission unpublished-unresolved, released only after accounting, then admitted";
    },
  );

  await runCase(
    "A",
    "A14 owner termination closes the outer Job and ends its members",
    async () => {
      const child = spawn(
        process.execPath,
        [ownerScript, SEAM_ADAPTER, fixtureScript, helperScript],
        { stdio: ["ignore", "pipe", "ignore"], ...ISOLATED },
      );
      let text = "";
      child.stdout.on("data", (chunk) => {
        text += chunk.toString();
      });
      try {
        assert(
          await waitFor(() => text.includes("\n"), 10000),
          "owner reported",
        );
        const report = JSON.parse(text.split("\n")[0]);
        assert(!report.refused, `owner admission refused (${report.refused})`);
        assert(
          report.facts.limitFlagsExact && report.facts.ownerInOuter === false,
          "owner's outer Job facts",
        );
        const tracker = seam.testSeamOpenExact(report.trackerPid);
        const helper = seam.testSeamOpenExact(report.helperPid);
        assert(
          tracker?.creationTime === report.trackerCreation &&
            helper?.creationTime === report.helperCreation,
          "exact identities (pid and creation time)",
        );
        assert(await exactAlive(seam, tracker), "tracker alive");
        assert(await exactAlive(seam, helper), "helper alive");
        const started = Date.now();
        child.kill("SIGKILL");
        const [trackerExited, helperExited] = await Promise.all([
          seam.testSeamWaitExact(tracker.process, OWNER_KILL_BUDGET_MS),
          seam.testSeamWaitExact(helper.process, OWNER_KILL_BUDGET_MS),
        ]);
        const elapsed = Date.now() - started;
        assert(trackerExited && helperExited, "tracker and helper ended");
        return `tracker and outer-only helper ended within ${OWNER_KILL_BUDGET_MS} ms (${elapsed < 100 ? "<100" : elapsed < 500 ? "<500" : "<2000"} ms)`;
      } finally {
        child.kill("SIGKILL");
      }
    },
  );

  // ---- E6-QW-B3-R1 F01: bounded output ownership ----------------------------------

  const readProgress = (path) => {
    try {
      return Number(readFileSync(path, "utf8")) || 0;
    } catch {
      return 0;
    }
  };
  const capacity = seam.outputBufferCapacity;
  // What a blocked writer can have handed off beyond the adapter's ring: the
  // pipe buffer and the fixture's own stream buffering. Generous, but finite.
  const WRITER_SLACK = 512 * 1024;

  await runCase(
    "A",
    "A15 paused consumer: bounded buffer, blocked writer, exit still observed",
    async () => {
      assert(capacity === 1048576, `capacity ${capacity}`);
      const progress = join(fixtureDir, "progress-a15");
      const { admission, ev } = openSession(
        seam,
        fixturePlan("flood", "none", { seam: SEAM, vectors: [progress] }),
        { pullStdout: false },
      );
      assert(admission.prepared, `prepared (stage=${admission.stage})`);
      seam.resume(admission.session);
      assert(
        await waitFor(
          () => seam.inspect(admission.session).stdoutBuffered === capacity,
          8000,
        ),
        "the bounded buffer fills",
      );
      await sleep(300);
      const first = readProgress(progress);
      await sleep(500);
      const second = readProgress(progress);
      const facts = seam.inspect(admission.session);
      assert(second === first, "the writer is blocked (backpressure)");
      assert(
        first <= capacity + WRITER_SLACK,
        `bytes written while paused are bounded (${Math.ceil(first / 1024)} KiB)`,
      );
      assert(
        facts.stdoutPeak <= capacity && facts.stdoutBuffered <= capacity,
        "buffer never exceeds its bound",
      );
      assert(ev.stdout.length === 0, "nothing delivered to a paused consumer");
      assert(ev.trackerExit === null, "tracker still running");
      const started = Date.now();
      seam.terminateTracker(admission.session, 1);
      assert(
        await waitFor(() => ev.trackerExit !== null, 2000),
        "tracker exit observed while output is congested",
      );
      const exitLag = Date.now() - started;
      const end = await seam.confirmEnd(admission.session, 2000, 2000);
      assert(end.released, "released");
      const held = seam.inspect(admission.session);
      assert(
        held.activeObservers >= 1 &&
          held.eventReferences >= 1 &&
          !held.eventsFinalized,
        "the parked reader and its event reference remain until retirement",
      );
      seam.retireOutput(admission.session);
      assert(
        await waitFor(() => {
          const f = seam.inspect(admission.session);
          return (
            f.activeObservers === 0 &&
            f.eventReferences === 0 &&
            f.eventsFinalized &&
            f.stdoutBuffered === 0
          );
        }, 3000),
        "retirement drains to EOF, observers finish, event reference ends",
      );
      return `buffer=${capacity} B bound held (peak=${facts.stdoutPeak === capacity ? "full" : "below"}), writer blocked under ${Math.ceil((capacity + WRITER_SLACK) / 1024)} KiB, exit observed ${exitLag < 100 ? "<100" : "<2000"} ms, retired: drained and closed`;
    },
  );

  await runCase(
    "A",
    "A16 retired consumer: output drained and discarded, writer not blocked",
    async () => {
      const progress = join(fixtureDir, "progress-a16");
      const { admission } = openSession(
        seam,
        fixturePlan("flood", "none", { seam: SEAM, vectors: [progress] }),
        { pullStdout: false },
      );
      seam.resume(admission.session);
      assert(
        await waitFor(
          () => seam.inspect(admission.session).stdoutBuffered === capacity,
          8000,
        ),
        "the bounded buffer fills",
      );
      const before = readProgress(progress);
      seam.retireOutput(admission.session);
      assert(
        seam.readOutput(admission.session, 0, 65536) === null,
        "a retired stream reads as ended",
      );
      assert(
        await waitFor(
          () => readProgress(progress) > before + 8 * capacity,
          5000,
        ),
        "the writer keeps writing after retirement",
      );
      const facts = seam.inspect(admission.session);
      assert(
        facts.outputRetired && facts.stdoutBuffered === 0,
        "nothing is buffered after retirement",
      );
      seam.terminateJob(admission.session, 1);
      assert(
        (await seam.confirmEnd(admission.session, 2000, 2000)).released,
        "released",
      );
      assert(
        await waitFor(() => {
          const f = seam.inspect(admission.session);
          return (
            f.activeObservers === 0 &&
            f.eventReferences === 0 &&
            f.eventsFinalized
          );
        }, 3000),
        "observers finish, event reference ends",
      );
      return "retired: buffer 0, writer advanced over 8 MiB, released, observers closed";
    },
  );

  await runCase(
    "A",
    "A17 slow consumer: complete, ordered, uncorrupted stream",
    async () => {
      const total = 60000;
      const { admission, ev } = openSession(
        seam,
        fixturePlan("count", "none", {
          seam: SEAM,
          vectors: [String(total)],
        }),
      );
      seam.resume(admission.session);
      for (let i = 0; i < 4; i += 1) {
        ev.pause();
        await sleep(250);
        ev.unpause();
        await sleep(50);
      }
      assert(await waitFor(() => ev.stdoutEnd, 20000), "stream ends");
      const text = ev.stdoutText();
      const lines = text.split("\n");
      assert(lines.pop() === "", "ends with a newline");
      assert(lines.length === total, `line count ${lines.length}`);
      const pad = "y".repeat(100);
      for (let i = 0; i < total; i += 1) {
        if (lines[i] !== `count:${i}:${pad}`) {
          throw new Error(`line ${i} differs`);
        }
      }
      const facts = seam.inspect(admission.session);
      assert(facts.stdoutPeak <= capacity, "bounded");
      assert(await waitFor(() => ev.trackerExit !== null, 5000), "exit");
      assert(ev.trackerExit === 0, `exit code ${ev.trackerExit}`);
      assert(
        (await seam.confirmEnd(admission.session, 2000, 2000)).released,
        "released",
      );
      return `${total} lines (${Math.round(text.length / 1048576)} MiB) exact and in order across 4 pauses, peak ${facts.stdoutPeak === capacity ? "reached" : "below"} the bound`;
    },
  );

  // ---- E6-QW-B3-R1 F02: Node-API shutdown safety ----------------------------------

  const runLifetime = (mode, { handshake = false } = {}) =>
    new Promise((resolve) => {
      const child = spawn(
        process.execPath,
        [lifetimeScript, mode, SEAM_ADAPTER, fixtureScript],
        { stdio: ["pipe", "pipe", "ignore"], ...ISOLATED },
      );
      let text = "";
      let report = null;
      const started = Date.now();
      const timer = setTimeout(() => child.kill("SIGKILL"), 20000);
      child.stdout.on("data", async (chunk) => {
        text += chunk.toString();
        if (report !== null || !text.includes("\n")) return;
        report = JSON.parse(text.split("\n")[0]);
        if (handshake) {
          report.exact = report.pid ? seam.testSeamOpenExact(report.pid) : null;
          child.stdin.write("go\n");
        }
      });
      child.on("exit", (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal, report, ms: Date.now() - started });
      });
    });

  await runCase(
    "A",
    "A18 normal release ends the event reference; the owner exits by itself",
    async () => {
      const before = seam.testSeamLifetimeViolations();
      const run = await runLifetime("release");
      const r = run.report ?? {};
      assert(!r.error, `error: ${r.error}`);
      assert(r.released && r.lines === 2000, "released with all output");
      assert(
        r.eventReferences === 0 &&
          r.eventsFinalized === true &&
          r.activeObservers === 0,
        "observers finished and reference ended",
      );
      assert(r.violations === 0, `child lifetime violations ${r.violations}`);
      assert(run.code === 0 && run.signal === null, `exit ${run.code}`);
      assert(
        seam.testSeamLifetimeViolations() === before,
        "no violations here",
      );
      return "released, observers=0, reference ended, owner exited on its own (code 0)";
    },
  );

  await runCase(
    "A",
    "A19 partial observer startup: refused, confirmed, no leaked reference",
    async () => {
      const run = await runLifetime("partial");
      const r = run.report ?? {};
      assert(!r.error, `error: ${r.error}`);
      assert(
        r.stage === "observer-failed" && r.childCreated && r.released,
        `stage=${r.stage}`,
      );
      assert(
        r.eventReferences === 0 &&
          r.eventsFinalized === true &&
          r.activeObservers === 0,
        "started observers finished and the reference ended",
      );
      assert(r.violations === 0, `violations ${r.violations}`);
      assert(run.code === 0 && run.signal === null, `exit ${run.code}`);
      return "stage=observer-failed, end confirmed, owner exited on its own (code 0)";
    },
  );

  await runCase(
    "A",
    "A20 environment closing: napi_closing ends the reference, never touched again",
    async () => {
      const before = seam.testSeamLifetimeViolations();
      const { admission } = openSession(
        seam,
        fixturePlan("serve", "none", {
          seam: { fault: "environment-closing" },
        }),
      );
      assert(admission.prepared, "prepared");
      const probe = seam.testSeamSimulateEnvironmentClosing(admission.session);
      assert(
        probe.first === "closing" && probe.second === "skipped",
        `first=${probe.first} second=${probe.second}`,
      );
      assert(
        await waitFor(
          () => seam.inspect(admission.session).eventsFinalized,
          2000,
        ),
        "the closing function is finalized",
      );
      const whileHeld = seam.inspect(admission.session);
      assert(
        whileHeld.activeObservers === 3 && whileHeld.eventReferences === 3,
        "finalized while every observer still holds its reference",
      );
      // The observers now end (exit notification, EOF, observers-done) after
      // the function is gone: they must neither call nor release it.
      seam.terminateTracker(admission.session, 1);
      assert(
        (await seam.confirmEnd(admission.session, 2000, 2000)).released,
        "released without notifications",
      );
      assert(
        await waitFor(() => {
          const f = seam.inspect(admission.session);
          return f.activeObservers === 0 && f.eventReferences === 0;
        }, 3000),
        "observers ended and dropped their references",
      );
      await sleep(200);
      assert(
        seam.testSeamLifetimeViolations() === before,
        "no call or release after the function closed",
      );
      return "probe call napi_closing then skipped; finalized with 3 observer references held; observers shut down without touching it; violations=0";
    },
  );

  await runCase(
    "A",
    "A21 owner exit with congested output: clean exit, Job backstop ends the tracker",
    async () => {
      const run = await runLifetime("exit-active", { handshake: true });
      const r = run.report ?? {};
      assert(!r.error, `error: ${r.error}`);
      assert(r.prepared && r.buffered > 0, "flooding, consumer paused");
      assert(
        r.exact && r.exact.creationTime === r.creation,
        "exact tracker identity",
      );
      assert(run.code === 0 && run.signal === null, `owner exit ${run.code}`);
      assert(
        await seam.testSeamWaitExact(r.exact.process, OWNER_KILL_BUDGET_MS),
        "tracker ended by KILL_ON_JOB_CLOSE",
      );
      return "owner process.exit(0) with a full buffer: exit code 0, tracker ended";
    },
  );

  await runCase(
    "A",
    "A22 worker environment teardown with congested output",
    async () => {
      const run = await runLifetime("worker-terminate");
      const r = run.report ?? {};
      assert(!r.error, `error: ${r.error}`);
      assert(r.prepared && r.aliveBefore, "worker session running");
      assert(r.ended, "worker teardown ended the tracker (Job backstop)");
      assert(r.violations === 0, `violations ${r.violations}`);
      assert(run.code === 0 && run.signal === null, `exit ${run.code}`);
      return "worker terminated: no crash, tracker ended, violations=0, owner exited on its own";
    },
  );

  await runCase(
    "A",
    "A24 concurrent module registration with active observers",
    async () => {
      const run = await runLifetime("concurrent-registration");
      const r = run.report ?? {};
      assert(!r.error, `error: ${r.error}`);
      assert(r.prepared, "session admitted");
      assert(
        r.workers === 8 && r.workerErrors === 0 && r.workerFlavors,
        "8 workers registered twice each",
      );
      assert(r.resolutions === 1, `table resolved ${r.resolutions} times`);
      assert(r.exact && r.released, "the active session's stream is exact");
      assert(
        r.eventReferences === 0 && r.eventsFinalized,
        "observers released their references",
      );
      assert(r.violations === 0, `violations ${r.violations}`);
      assert(run.code === 0 && run.signal === null, `exit ${run.code}`);
      assert(
        seam.testSeamNapiResolutions() === 1,
        "resolved once in this process too",
      );
      return "16 concurrent registrations during an active session: table resolved once, stream exact, released, references 0, violations=0";
    },
  );

  // ---- E6-QW-B3-R1 F03: admission publication failure ------------------------------

  await runCase(
    "A",
    "A23 publication failure: tracker ended, ownership retained, admission refused",
    async () => {
      let thrown = null;
      try {
        seam.createSession(
          fixturePlan("serve", "none", {
            seam: { fault: "publication-failure-held" },
          }),
          () => {},
        );
      } catch (error) {
        thrown = error;
      }
      assert(
        thrown?.code === "ERR_LVK_JOB_OWNER_PUBLICATION",
        `publication error (${thrown?.code})`,
      );
      assert(
        await waitFor(
          () => seam.testSeamUnpublishedFacts().allTrackersExited,
          2000,
        ),
        "the exact tracker was terminated",
      );
      const facts = seam.testSeamUnpublishedFacts();
      assert(
        facts.retained === 1 && facts.allJobsHeld,
        "process and Job retained",
      );
      const refused = openSession(
        seam,
        fixturePlan("serve", "none", { seam: SEAM }),
      ).admission;
      assert(
        refused.stage === "unpublished-unresolved" && !refused.childCreated,
        `stage=${refused.stage}`,
      );
      assert(seam.sweepUnpublished() === 1, "still retained");
      seam.testSeamReleaseUnpublishedHold();
      assert(seam.sweepUnpublished() === 0, "confirmed end releases it");
      const admitted = openSession(
        seam,
        fixturePlan("serve", "none", { seam: SEAM }),
      ).admission;
      assert(admitted.prepared, `admitted again (stage=${admitted.stage})`);
      seam.terminateTracker(admitted.session, 1);
      assert(
        (await seam.confirmEnd(admitted.session, 2000, 2000)).released,
        "released",
      );
      let plain = null;
      try {
        seam.createSession(
          fixturePlan("serve", "none", {
            seam: { fault: "publication-failure" },
          }),
          () => {},
        );
      } catch (error) {
        plain = error;
      }
      assert(plain?.code === "ERR_LVK_JOB_OWNER_PUBLICATION", "thrown again");
      assert(
        await waitFor(() => seam.sweepUnpublished() === 0, 3000),
        "an unheld unpublished session is confirmed by the adapter",
      );
      return "thrown, exact tracker terminated, Job retained, next admission refused (unpublished-unresolved) until confirmed, then admitted";
    },
  );

  return { profile, seam };
};

// ---- group B: session and manager as built ----------------------------------------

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
  const requests = [];
  compiled(
    module.exports,
    (id) => {
      requests.push(id);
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
  return { exports: module.exports, requests };
};

const UNRESOLVED_START_ERROR =
  "The previous native tracker has not confirmed its exit yet. Stop the pipeline if it is still active, wait for the tracker to exit, then start again.";
const UNCONFIRMED_EXIT_MESSAGE =
  "Native MotionFrame pipeline stopped, but the native tracker has not confirmed its exit yet. A new start waits for that exit.";
const STOPPED_MESSAGE = "Native MotionFrame pipeline stopped.";

const groupB = async (profile) => {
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
    const pipelineCode = readFileSync(pipelineBundle, "utf8");
    assert(
      !/containedTrackerSession/.test(pipelineCode),
      "the pipeline bundle does not include the contained module",
    );
    return "pipeline (bridge external) and contained session";
  });
  if (!pipelineBundle || !sessionBundle) return null;

  const session = createRequire(sessionBundle)(sessionBundle);
  const productionBinding = session.loadWindowsJobOwnerBinding(
    PRODUCTION_ADAPTER,
    "production",
  );
  const seamBinding = session.loadWindowsJobOwnerBinding(
    SEAM_ADAPTER,
    "test-seam",
  );

  const createEnv = (launcher) => {
    const env = { spawnCalls: 0, starts: [], stops: 0, published: [] };
    const bridge = {
      startMotionBridgeServer: (onError) => {
        env.starts.push(onError);
        // E6-QW-B5: an optional synchronous misbehaviour of the bridge start.
        if (env.onStart) env.onStart(onError);
      },
      stopMotionBridgeServer: () => {
        env.stops += 1;
      },
      publishMotionFrameLine: (text) => {
        env.published.push(text);
        return true;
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
    env.manager = new pipeline.exports.NativePipelineManager(
      launcher ? { containedTrackerLauncher: launcher } : {},
    );
    env.status = () => env.manager.getStatus();
    return env;
  };
  const plan = (mode = "serve", helper = "none") => ({
    executablePath: process.execPath,
    args: [fixtureScript, mode, helper, helperScript],
    cwd: fixtureDir,
  });
  const seamLauncher = (fault) =>
    new session.WindowsContainedTrackerLauncher(seamBinding, {
      ...(fault ? { testSeam: { fault } } : {}),
    });
  // Test-side wrapper that records the native session so a seam fault can be
  // cleared; the session object itself never exposes it.
  const capturingSeamLauncher = (fault) => {
    let nativeSession = null;
    const binding = Object.create(seamBinding);
    binding.createSession = (planArg, onEvent) => {
      const admission = seamBinding.createSession(planArg, onEvent);
      nativeSession = admission.session;
      return admission;
    };
    return {
      launcher: new session.WindowsContainedTrackerLauncher(binding, {
        testSeam: { fault },
      }),
      nativeSession: () => nativeSession,
    };
  };

  await runCase(
    "B",
    "B01 loader: production and test-seam flavors are distinct",
    () => {
      assert(productionBinding !== null && seamBinding !== null, "both load");
      assert(
        session.loadWindowsJobOwnerBinding(SEAM_ADAPTER, "production") === null,
        "a seam build is never loaded as production",
      );
      assert(
        session.loadWindowsJobOwnerBinding(join(tmpRoot, "missing.node")) ===
          null,
        "missing module: null",
      );
      return "flavor-checked";
    },
  );

  await runCase(
    "B",
    "B02 AL-0: no launcher, the contained route refuses without spawn()",
    () => {
      const env = createEnv(null);
      const status = env.manager.startContainedTracker(plan());
      assert(
        status.nativeTrackerStatus === "error" &&
          status.motionBridgeStatus === "not_started",
        "refused",
      );
      assert(
        /contained native tracker route is not available/.test(
          status.lastError,
        ),
        "fixed error",
      );
      assert(
        env.spawnCalls === 0 && env.starts.length === 0,
        "no spawn, no bridge",
      );
      return "refused, spawn=0, bridge=0";
    },
  );

  await runCase(
    "B",
    "B03 production launcher follows the host policy, never a spawn fallback (P)",
    async () => {
      const policy = seamBinding.testSeamOwnerPolicy();
      const env = createEnv(
        new session.WindowsContainedTrackerLauncher(productionBinding),
      );
      const status = env.manager.startContainedTracker(plan());
      if (policy.decision !== "admissible") {
        assert(
          status.lastError?.includes(`stage=${policy.decision}`),
          `refused: ${status.lastError}`,
        );
        assert(
          env.spawnCalls === 0 && env.starts.length === 0,
          "no spawn, no bridge",
        );
        const again = env.manager.startContainedTracker(plan());
        assert(again.lastError !== UNRESOLVED_START_ERROR, "nothing retained");
        return `refused (stage=${policy.decision}), spawn=0`;
      }
      assert(
        status.nativeTrackerStatus === "running" &&
          env.spawnCalls === 0 &&
          env.starts.length === 1,
        `admitted (${status.lastError ?? "running"})`,
      );
      await env.manager.stop();
      assert(
        await waitFor(
          () =>
            env.manager.unresolvedTrackerProcesses.size === 0 &&
            env.manager.trackerProcess === null,
          4000,
        ),
        "released after a confirmed end",
      );
      return `admitted (profile=${policy.profile}), stopped, released, spawn=0`;
    },
  );

  await runCase(
    "B",
    "B04 contained run: framing, stderr, stop releases only on confirmation",
    async () => {
      const env = createEnv(seamLauncher());
      const status = env.manager.startContainedTracker(plan());
      assert(
        status.nativeTrackerStatus === "running" &&
          status.motionBridgeStatus === "running",
        "running",
      );
      assert(
        env.spawnCalls === 0 && env.starts.length === 1,
        "one bridge, no spawn",
      );
      const tracker = env.manager.trackerProcess;
      assert(tracker?.inspect().phase === "running", "resumed");
      assert(
        await waitFor(() => env.published.length >= 3, 5000),
        "stdout lines published",
      );
      assert(
        env.published.every((line) =>
          line.startsWith('{"fixture":"stdout-marker"'),
        ),
        "one publication per line",
      );
      assert(
        await waitFor(
          () => /stderr-marker|token-json/.test(env.status().lastMessage ?? ""),
          5000,
        ),
        "stderr diagnostics",
      );
      const stopped = await env.manager.stop();
      assert(
        stopped.nativeTrackerStatus === "exited" &&
          stopped.lastMessage === STOPPED_MESSAGE,
        "stopped",
      );
      assert(
        tracker.released && tracker.signalCode === "SIGTERM",
        "released after confirmation",
      );
      assert(env.stops === 1, "bridge stopped once");
      assert(
        tracker.stdout.listenerCount("data") === 0,
        "stdout observer detached",
      );
      const restart = env.manager.startContainedTracker(plan());
      assert(
        restart.nativeTrackerStatus === "running",
        "restart admitted after a confirmed end",
      );
      await env.manager.stop();
      return "published, stderr routed, released on confirmed exit+drain, restart admitted";
    },
  );

  await runCase(
    "B",
    "B05 tracker crash with a surviving outer-only helper",
    async () => {
      const env = createEnv(seamLauncher());
      env.manager.startContainedTracker(plan("crash", "outer-only"));
      const tracker = env.manager.trackerProcess;
      let helper = null;
      tracker.stderr.on("data", (chunk) => {
        const match = /helper-pid=(\d+)/.exec(chunk.toString());
        if (match && helper === null)
          helper = seamBinding.testSeamOpenExact(Number(match[1]));
      });
      let atExit = null;
      tracker.on("tracker-exit", () => {
        atExit = {
          released: tracker.released,
          status: env.status(),
          restart: env.manager.startContainedTracker(plan()).lastError,
        };
      });
      assert(
        await waitFor(() => atExit !== null, 6000),
        "tracker exit observed",
      );
      assert(!atExit.released, "not released at the tracker's exit");
      assert(
        atExit.status.nativeTrackerStatus === "error" &&
          atExit.status.motionBridgeStatus === "exited",
        "run retired",
      );
      assert(
        atExit.restart === UNRESOLVED_START_ERROR,
        "restart refused while unresolved",
      );
      assert(
        await waitFor(() => tracker.released, 6000),
        "released after force cleanup",
      );
      assert(
        helper !== null &&
          (await seamBinding.testSeamWaitExact(helper.process, 2000)),
        "helper ended (exact handle)",
      );
      assert(tracker.exitCode === 3, `tracker exit code ${tracker.exitCode}`);
      assert(tracker.inspect().outputRetired, "output retired with the run");
      const restart = env.manager.startContainedTracker(plan());
      assert(
        restart.nativeTrackerStatus === "running",
        "restart admitted after release",
      );
      await env.manager.stop();
      return "exit alone kept ownership; restart refused; outer-only helper force-cleaned; released";
    },
  );

  for (const fault of ["termination-unconfirmed", "drain-unconfirmed"]) {
    await runCase(
      "B",
      `B06 unconfirmed end refuses restart until confirmed (${fault})`,
      async () => {
        const capture = capturingSeamLauncher(fault);
        const env = createEnv(capture.launcher);
        env.manager.startContainedTracker(plan());
        const tracker = env.manager.trackerProcess;
        await waitFor(() => env.published.length > 0, 5000);
        const stopped = await env.manager.stop();
        assert(
          stopped.lastMessage === UNCONFIRMED_EXIT_MESSAGE,
          "unconfirmed message",
        );
        assert(await waitFor(() => tracker.unresolved, 6000), "end unresolved");
        assert(
          !tracker.released && tracker.inspect().jobHeld,
          "ownership and outer Job retained",
        );
        assert(
          env.manager.startContainedTracker(plan()).lastError ===
            UNRESOLVED_START_ERROR,
          "restart refused",
        );
        seamBinding.testSeamClearFault(capture.nativeSession());
        assert(
          await waitFor(() => tracker.released, 4000),
          "a later confirmed end releases it",
        );
        const restart = env.manager.startContainedTracker(plan());
        assert(restart.nativeTrackerStatus === "running", "restart admitted");
        await env.manager.stop();
        return "unresolved: outer Job kept, restart refused; confirmed later: released, restart admitted";
      },
    );
  }

  await runCase(
    "B",
    "B08 stale callbacks cannot affect a replacement generation",
    async () => {
      const env = createEnv(seamLauncher());
      env.manager.startContainedTracker(plan());
      const first = env.manager.trackerProcess;
      const firstBridgeError = env.starts[0];
      await waitFor(() => env.published.length > 0, 5000);
      await env.manager.stop();
      assert(first.released, "first released");
      env.manager.startContainedTracker(plan());
      const second = env.manager.trackerProcess;
      assert(second !== first, "replacement session");
      await waitFor(() => env.published.length > 0, 5000);
      const before = env.status();
      const stopsBefore = env.stops;
      first.emit("tracker-exit", 9);
      first.emit("exit", 9, null);
      firstBridgeError(new Error("stale bridge error"));
      await sleep(50);
      const after = env.status();
      assert(
        env.manager.trackerProcess === second,
        "current tracker unchanged",
      );
      assert(
        after.nativeTrackerStatus === "running" &&
          after.motionBridgeStatus === "running",
        "status unchanged",
      );
      assert(after.lastError === before.lastError, "no stale error");
      assert(
        env.stops === stopsBefore,
        "the replacement bridge is not stopped",
      );
      assert(
        first.stdout.listenerCount("data") === 0 &&
          first.stderr.listenerCount("data") === 0,
        "old observers detached",
      );
      await env.manager.stop();
      return "stale tracker-exit, exit, and bridge error ignored";
    },
  );

  await runCase(
    "B",
    "B09 refused contained admissions are owned until confirmed",
    async () => {
      const env = createEnv(seamLauncher("not-member"));
      const refused = env.manager.startContainedTracker(plan());
      assert(
        /stage=not-member/.test(refused.lastError) && env.starts.length === 0,
        "refused before bridge",
      );
      assert(
        env.manager.unresolvedTrackerProcesses.size === 1 &&
          env.manager.startContainedTracker(plan()).lastError ===
            UNRESOLVED_START_ERROR,
        "the refused tracker is owned and restart refused until its end is confirmed",
      );
      assert(
        await waitFor(
          () => env.manager.unresolvedTrackerProcesses.size === 0,
          4000,
        ),
        "released after confirmation",
      );
      const resumeEnv = createEnv(seamLauncher("resume-count"));
      const atResume = resumeEnv.manager.startContainedTracker(plan());
      assert(/stage=resume-count/.test(atResume.lastError), "resume refusal");
      assert(
        atResume.motionBridgeStatus === "exited" && resumeEnv.stops === 1,
        "bridge retired",
      );
      assert(
        resumeEnv.spawnCalls === 0 && env.spawnCalls === 0,
        "no spawn fallback",
      );
      assert(
        resumeEnv.manager.trackerProcess === null &&
          resumeEnv.manager.unresolvedTrackerProcesses.size === 1 &&
          resumeEnv.manager.startContainedTracker(plan()).lastError ===
            UNRESOLVED_START_ERROR,
        "the resume-refused tracker is owned and restart refused",
      );
      assert(
        await waitFor(
          () => resumeEnv.manager.unresolvedTrackerProcesses.size === 0,
          4000,
        ),
        "released after confirmation",
      );
      await resumeEnv.manager.stop();
      await env.manager.stop();
      return "not-member and resume-count: retained until confirmed, no fallback";
    },
  );

  await runCase(
    "B",
    "B10 quit cleanup force-cleans the contained session",
    async () => {
      const env = createEnv(seamLauncher());
      env.manager.startContainedTracker(plan("serve", "outer-only"));
      const tracker = env.manager.trackerProcess;
      let helper = null;
      tracker.stderr.on("data", (chunk) => {
        const match = /helper-pid=(\d+)/.exec(chunk.toString());
        if (match && helper === null)
          helper = seamBinding.testSeamOpenExact(Number(match[1]));
      });
      assert(await waitFor(() => helper !== null, 5000), "helper started");
      env.manager.cleanupOnQuit();
      assert(await waitFor(() => tracker.released, 4000), "released");
      assert(tracker.signalCode === "SIGKILL", "explicit force cleanup");
      assert(
        await seamBinding.testSeamWaitExact(helper.process, 2000),
        "helper ended",
      );
      return "TerminateJobObject, confirmed, released";
    },
  );

  // ---- E6-QW-B3-R1 -----------------------------------------------------------------

  const readProgress = (path) => {
    try {
      return Number(readFileSync(path, "utf8")) || 0;
    } catch {
      return 0;
    }
  };

  await runCase(
    "B",
    "B11 Readable backpressure: paused consumer bounded, resumed without loss",
    async () => {
      const progress = join(fixtureDir, "progress-b11");
      const prep = seamLauncher().prepare({
        executablePath: process.execPath,
        args: [fixtureScript, "flood", "none", helperScript, progress],
        cwd: fixtureDir,
      });
      assert(prep.kind === "prepared", "prepared");
      const tracker = prep.process;
      const capacity = seamBinding.outputBufferCapacity;
      const hwm = session.CONTAINED_OUTPUT_HIGH_WATER_MARK;
      let received = 0;
      let text = "";
      let pauseOnce = true;
      tracker.stdout.on("data", (chunk) => {
        received += chunk.length;
        if (text.length < 4096) text += chunk.toString("latin1");
        if (pauseOnce && received > 256 * 1024) {
          pauseOnce = false;
          tracker.stdout.pause();
        }
      });
      tracker.resume();
      assert(
        await waitFor(
          () => tracker.inspect().stdoutBuffered === capacity,
          8000,
        ),
        "adapter buffer fills behind the paused Readable",
      );
      await sleep(300);
      const first = readProgress(progress);
      await sleep(400);
      assert(readProgress(progress) === first, "writer blocked");
      assert(
        tracker.stdout.readableLength <= hwm + 65536,
        `Readable buffer ${tracker.stdout.readableLength} bounded`,
      );
      assert(text.startsWith("flood:0:"), "stream starts at the first line");
      const pausedAt = received;
      try {
        tracker.stdout.resume();
        assert(
          await waitFor(() => received > pausedAt + 4 * capacity, 5000),
          "resumed flow continues",
        );
      } finally {
        tracker.retireOutput();
        const exited = new Promise((resolve) => tracker.once("exit", resolve));
        tracker.kill("SIGKILL");
        await exited;
      }
      assert(tracker.released, "released");
      return `paused: Readable<=${hwm / 1024}+64 KiB, adapter=${capacity / 1048576} MiB, writer blocked; resumed: flowing; released`;
    },
  );

  await runCase(
    "B",
    "B12 a retired generation retires its contained output",
    async () => {
      const progress = join(fixtureDir, "progress-b12");
      const env = createEnv(seamLauncher());
      const status = env.manager.startContainedTracker({
        executablePath: process.execPath,
        args: [fixtureScript, "flood", "none", helperScript, progress],
        cwd: fixtureDir,
      });
      assert(status.nativeTrackerStatus === "running", "running");
      const tracker = env.manager.trackerProcess;
      assert(await waitFor(() => readProgress(progress) > 0, 5000), "writing");
      const stopped = await env.manager.stop();
      assert(stopped.nativeTrackerStatus === "exited", "stopped");
      const facts = tracker.inspect();
      assert(
        facts.outputRetired &&
          tracker.stdout.destroyed &&
          tracker.stderr.destroyed,
        "output retired with the run",
      );
      assert(tracker.released, "released");
      assert(
        await waitFor(() => {
          const f = tracker.inspect();
          return (
            f.activeObservers === 0 &&
            f.eventReferences === 0 &&
            f.eventsFinalized
          );
        }, 3000),
        "observers finished, event reference ended",
      );
      const crashEnv = createEnv(seamLauncher());
      crashEnv.manager.startContainedTracker(plan("crash"));
      const crashed = crashEnv.manager.trackerProcess;
      assert(
        await waitFor(() => crashed.trackerExited, 6000),
        "tracker exit observed",
      );
      assert(crashed.inspect().outputRetired, "retired at the tracker's exit");
      assert(await waitFor(() => crashed.released, 6000), "released");
      return "stop and unexpected exit both retire output; observers closed";
    },
  );

  await runCase(
    "B",
    "B13 publication failure: retained, restart refused until confirmed",
    async () => {
      const env = createEnv(seamLauncher("publication-failure-held"));
      const refused = env.manager.startContainedTracker(plan());
      assert(
        /stage=publication-failed/.test(refused.lastError) &&
          env.starts.length === 0 &&
          env.spawnCalls === 0,
        `refused: ${refused.lastError}`,
      );
      assert(
        env.manager.unresolvedTrackerProcesses.size === 1,
        "retained by the manager",
      );
      assert(
        env.manager.startContainedTracker(plan()).lastError ===
          UNRESOLVED_START_ERROR,
        "restart refused",
      );
      const other = createEnv(seamLauncher());
      assert(
        /stage=unpublished-unresolved/.test(
          other.manager.startContainedTracker(plan()).lastError,
        ),
        "the adapter refuses any admission meanwhile",
      );
      seamBinding.testSeamReleaseUnpublishedHold();
      assert(
        await waitFor(
          () => env.manager.unresolvedTrackerProcesses.size === 0,
          4000,
        ),
        "released after the adapter confirms",
      );
      assert(
        env.manager.startContainedTracker(plan()).lastError !==
          UNRESOLVED_START_ERROR,
        "the manager no longer refuses",
      );
      // That attempt (same faulting launcher) is retained again; confirm it.
      seamBinding.testSeamReleaseUnpublishedHold();
      assert(
        await waitFor(
          () => env.manager.unresolvedTrackerProcesses.size === 0,
          4000,
        ),
        "released again",
      );
      const restart = other.manager.startContainedTracker(plan());
      assert(restart.nativeTrackerStatus === "running", "admission resumes");
      await other.manager.stop();
      return "stage=publication-failed, retained, restarts refused (manager and adapter), admitted after confirmation";
    },
  );

  // ---- E6-QW-B5: manager boundary -------------------------------------------------

  // A launcher whose native sessions the test can inspect (never exposed by
  // the session object itself).
  const observedSeamLauncher = (wrap = (admission) => admission) => {
    const natives = [];
    const binding = Object.create(seamBinding);
    binding.createSession = (planArg, onEvent) => {
      const admission = seamBinding.createSession(planArg, onEvent);
      if (admission.session) natives.push(admission.session);
      return wrap(admission);
    };
    return {
      launcher: new session.WindowsContainedTrackerLauncher(binding, {
        testSeam: {},
      }),
      natives,
    };
  };
  const neverResumed = (native) => {
    const facts = seamBinding.inspect(native);
    return facts.resumeAttempted === false && facts.resumed === false;
  };
  const awaitRelease = (env) =>
    waitFor(
      () =>
        env.manager.unresolvedTrackerProcesses.size === 0 &&
        env.manager.trackerProcess === null,
      4000,
    );

  for (const [label, misbehave] of [
    ["synchronous bridge error", (onError) => onError(new Error("bind"))],
    [
      "bridge start throws",
      () => {
        throw new Error("bind");
      },
    ],
    ["stop during bridge start", (_onError, env) => void env.manager.stop()],
  ]) {
    await runCase(
      "B",
      `B14 no resume after setup failure or cancellation (${label})`,
      async () => {
        const { launcher, natives } = observedSeamLauncher();
        const env = createEnv(launcher);
        // The bridge start of this run misbehaves synchronously, once.
        env.onStart = (onError) => {
          env.onStart = null;
          misbehave(onError, env);
        };
        const status = env.manager.startContainedTracker(plan());
        assert(natives.length === 1, "one admitted native session");
        assert(
          status.nativeTrackerStatus !== "running",
          `not running (${status.nativeTrackerStatus})`,
        );
        assert(neverResumed(natives[0]), "never resumed");
        assert(await awaitRelease(env), "released after a confirmed end");
        assert(neverResumed(natives[0]), "still never resumed");
        assert(env.published.length === 0, "nothing published");
        assert(env.spawnCalls === 0, "no spawn fallback");
        return "never resumed, nothing published, released after confirmation, spawn=0";
      },
    );
  }

  await runCase(
    "B",
    "B15 handoff failure: the adapter retains, the manager never releases early",
    async () => {
      let poison = true;
      const { launcher, natives } = observedSeamLauncher((admission) =>
        poison
          ? new Proxy(admission, {
              get(target, key) {
                if (key === "pid") throw new Error("handoff");
                return target[key];
              },
            })
          : admission,
      );
      const env = createEnv(launcher);
      const refused = env.manager.startContainedTracker(plan());
      assert(
        /stage=handoff-failed/.test(refused.lastError) &&
          env.starts.length === 0,
        `refused before the bridge (${refused.lastError})`,
      );
      assert(natives.length === 1, "one native session");
      assert(neverResumed(natives[0]), "never resumed");
      assert(
        seamBinding.testSeamUnpublishedFacts().retained >= 1 ||
          seamBinding.sweepUnpublished() === 0,
        "retained by the adapter until confirmed",
      );
      assert(await awaitRelease(env), "released after the adapter confirms");
      poison = false;
      const restart = env.manager.startContainedTracker(plan());
      assert(restart.nativeTrackerStatus === "running", "next admission runs");
      await env.manager.stop();
      assert(await awaitRelease(env), "released");
      return "stage=handoff-failed, abandoned to adapter retention, never resumed, released by the sweep, restart admitted";
    },
  );

  await runCase(
    "B",
    "B16 no returned process: outer-only retention is never a tracker exit",
    async () => {
      const env = createEnv(
        seamLauncher("create-failure-accounting-unconfirmed"),
      );
      const missing = {
        executablePath: join(tmpRoot, "absent", "missing-tracker.exe"),
        args: [],
        cwd: fixtureDir,
      };
      const refused = env.manager.startContainedTracker(missing);
      assert(
        /stage=create-process-failed/.test(refused.lastError) &&
          env.starts.length === 0,
        `refused (${refused.lastError})`,
      );
      const [record] = [...env.manager.unresolvedTrackerProcesses];
      assert(
        record?.sessionlessRetention === "no-returned-process",
        "retained session-less as no-returned-process",
      );
      assert(
        env.manager.startContainedTracker(plan()).lastError ===
          UNRESOLVED_START_ERROR,
        "restart refused while the outer Job is unconfirmed",
      );
      await sleep(300);
      assert(!record.released, "unconfirmed accounting is never a release");
      seamBinding.testSeamReleaseUnpublishedHold();
      assert(await awaitRelease(env), "released once confirmed empty");
      assert(
        record.trackerExited === false,
        "never reported as a tracker exit",
      );
      return "stage=create-process-failed, outer-only retained, restart refused, released after accounting; trackerExited=false";
    },
  );

  await runCase(
    "B",
    "B17 final-barrier refusal through the manager: no publication, retained until confirmed",
    async () => {
      const env = createEnv(seamLauncher("host-policy-change-at-resume"));
      const refused = env.manager.startContainedTracker(plan());
      assert(
        /stage=host-policy-unsupported/.test(refused.lastError) &&
          refused.nativeTrackerStatus === "error",
        `refused at resume (${refused.lastError})`,
      );
      assert(env.published.length === 0, "nothing published");
      assert(await awaitRelease(env), "released after confirmation");
      assert(env.spawnCalls === 0, "no spawn fallback");
      return "stage=host-policy-unsupported at the final barrier, bridge session stopped, released, spawn=0";
    },
  );

  // E6-QW-B5-R1: the combined outer-only retention and publication failure
  // through the wrapper and the manager.
  await runCase(
    "B",
    "B18 publication failure after outer-only retention: never a tracker exit",
    async () => {
      const env = createEnv(
        seamLauncher("create-failure-unconfirmed-publication-failure"),
      );
      const missing = {
        executablePath: join(tmpRoot, "absent", "missing-tracker.exe"),
        args: [],
        cwd: fixtureDir,
      };
      const refused = env.manager.startContainedTracker(missing);
      assert(
        /stage=publication-failed/.test(refused.lastError) &&
          env.starts.length === 0 &&
          env.spawnCalls === 0,
        `refused (${refused.lastError})`,
      );
      const [record] = [...env.manager.unresolvedTrackerProcesses];
      assert(
        record?.sessionlessRetention === "no-returned-process",
        `classified as no-returned-process (${record?.sessionlessRetention})`,
      );
      assert(
        env.manager.startContainedTracker(plan()).lastError ===
          UNRESOLVED_START_ERROR,
        "same-manager restart refused",
      );
      const other = createEnv(seamLauncher());
      assert(
        /stage=unpublished-unresolved/.test(
          other.manager.startContainedTracker(plan()).lastError,
        ),
        "the adapter fences any admission meanwhile",
      );
      await sleep(300);
      assert(!record.released, "unconfirmed accounting is never a release");
      seamBinding.testSeamReleaseUnpublishedHold();
      assert(await awaitRelease(env), "released once confirmed empty");
      assert(
        record.trackerExited === false,
        "never reported as a tracker exit",
      );
      assert(record.exitCode === -1, "no fabricated tracker exit code");
      const restart = other.manager.startContainedTracker(plan());
      assert(restart.nativeTrackerStatus === "running", "admission resumes");
      await other.manager.stop();
      assert(await awaitRelease(other), "released");
      return "stage=publication-failed, no-returned-process, fenced (manager and adapter), released after accounting, trackerExited=false, then admitted";
    },
  );

  await runCase(
    "B",
    "B19 unknown adapter outcome: never a tracker exit",
    async () => {
      const binding = Object.create(seamBinding);
      binding.createSession = () => {
        throw new Error("unrecognized");
      };
      const env = createEnv(
        new session.WindowsContainedTrackerLauncher(binding, { testSeam: {} }),
      );
      const refused = env.manager.startContainedTracker(plan());
      assert(
        /stage=adapter-error/.test(refused.lastError),
        `refused (${refused.lastError})`,
      );
      const [record] = [...env.manager.unresolvedTrackerProcesses];
      assert(
        record === undefined ||
          record.sessionlessRetention === "unknown-outcome",
        `classified as unknown-outcome (${record?.sessionlessRetention})`,
      );
      assert(
        await awaitRelease(env),
        "released once the adapter retains nothing",
      );
      if (record) {
        assert(
          record.trackerExited === false,
          "never reported as a tracker exit",
        );
      }
      assert(
        env.spawnCalls === 0 && env.starts.length === 0,
        "no spawn, no bridge",
      );
      return "stage=adapter-error, unknown-outcome, released only when nothing is retained, trackerExited=false";
    },
  );

  return { session };
};

// ---- group C: actual Electron main process ---------------------------------------

const ELECTRON_MAIN = String.raw`"use strict";
const { app } = require("electron");
const { writeFileSync } = require("node:fs");
const [resultPath, sessionBundle, productionAdapter, seamAdapter, fixture, helper, cwd] = process.argv.slice(2);
const out = { electron: process.versions.electron, runAsNode: process.env.ELECTRON_RUN_AS_NODE === "1" };
const finish = () => { writeFileSync(resultPath, JSON.stringify(out)); setTimeout(() => app.quit(), 1500); };
setTimeout(() => { out.timeout = true; finish(); }, 30000).unref();
app.whenReady().then(async () => {
  try {
    const session = require(sessionBundle);
    const production = session.loadWindowsJobOwnerBinding(productionAdapter, "production");
    out.productionLoaded = production !== null && production.flavor === "production";
    const policySource = session.loadWindowsJobOwnerBinding(seamAdapter, "test-seam");
    out.policy = policySource ? policySource.testSeamOwnerPolicy() : null;
    const launcher = new session.WindowsContainedTrackerLauncher(production);
    out.ownerProfile = launcher.ownerProfile();
    const plan = { executablePath: process.execPath, args: [fixture, "serve", "none", helper], cwd, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } };
    const productionPrep = launcher.prepare(plan);
    out.productionStage = productionPrep.kind === "prepared" ? "prepared" : productionPrep.stage;
    out.productionProcess = productionPrep.kind === "refused" && productionPrep.process === null ? "none" : "created";
    if (productionPrep.kind === "prepared") {
      productionPrep.process.resume();
      productionPrep.process.kill("SIGTERM");
      await new Promise((resolve) => productionPrep.process.once("exit", resolve));
      out.productionReleased = productionPrep.process.released;
    }
    const seam = session.loadWindowsJobOwnerBinding(seamAdapter, "test-seam");
    let nativeSession = null;
    const capturing = Object.create(seam);
    capturing.createSession = (p, onEvent) => { const a = seam.createSession(p, onEvent); nativeSession = a.session; return a; };
    const seamLauncher = new session.WindowsContainedTrackerLauncher(capturing);
    const prep = seamLauncher.prepare(plan);
    out.seamStage = prep.kind === "prepared" ? "prepared" : prep.stage;
    if (prep.kind === "prepared") {
      const tracker = prep.process;
      let stdout = "";
      tracker.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
      out.resumed = tracker.resume();
      const deadline = Date.now() + 10000;
      while (!stdout.includes("stdout-marker") && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
      out.stdout = stdout.includes("stdout-marker");
      let last = Date.now(); let maxGap = 0;
      const ticker = setInterval(() => { const now = Date.now(); maxGap = Math.max(maxGap, now - last); last = now; }, 5);
      const pending = await seam.confirmEnd(nativeSession, 800, 0);
      clearInterval(ticker);
      out.boundedWaitUnconfirmed = !pending.trackerExited && !pending.released;
      out.maxGapMs = maxGap;
      const exited = new Promise((resolve) => tracker.once("exit", resolve));
      tracker.kill("SIGTERM");
      await exited;
      out.released = tracker.released;
      out.signal = tracker.signalCode;
    }
    // R1: quit with an active, congested contained session.
    const flood = seamLauncher.prepare({ ...plan, args: [fixture, "flood", "none", helper, require("node:path").join(cwd, "progress-c02")] });
    if (flood.kind === "prepared") {
      flood.process.resume();
      const deadline = Date.now() + 8000;
      while (flood.process.inspect().stdoutBuffered < seam.outputBufferCapacity && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
      out.floodFull = flood.process.inspect().stdoutBuffered === seam.outputBufferCapacity;
      out.floodPid = flood.process.pid;
      out.floodCreation = (seam.testSeamOpenExact(flood.process.pid) || {}).creationTime;
      out.violations = seam.testSeamLifetimeViolations();
    }
  } catch (error) {
    out.error = String(error && error.message || error).slice(0, 200);
  }
  finish();
});
`;

const groupC = async (profile, built) => {
  const electronExe = join(
    desktopDir,
    "node_modules",
    "electron",
    "dist",
    "electron.exe",
  );
  if (!existsSync(electronExe) || !built) {
    record(
      "C",
      "C01 actual Electron main-process adapter smoke",
      "not-run",
      "Electron binary or build unavailable",
    );
    return;
  }
  const sessionBundle = join(
    tmpRoot,
    "session",
    readdirSync(join(tmpRoot, "session")).find((f) => /\.c?js$/.test(f)),
  );
  const mainScript = join(tmpRoot, "electron-main.cjs");
  const resultPath = join(tmpRoot, "electron-result.json");
  writeFileSync(mainScript, ELECTRON_MAIN);
  await runCase(
    "C",
    "C01 actual Electron main-process adapter smoke",
    async () => {
      const env = { ...process.env };
      delete env.ELECTRON_RUN_AS_NODE;
      const started = Date.now();
      const seamBinding = loadAdapter(SEAM_ADAPTER);
      let floodExact = null;
      const child = spawn(
        electronExe,
        [
          mainScript,
          resultPath,
          sessionBundle,
          PRODUCTION_ADAPTER,
          SEAM_ADAPTER,
          fixtureScript,
          helperScript,
          fixtureDir,
        ],
        { env, stdio: "ignore", ...ISOLATED },
      );
      const killTimer = setTimeout(() => child.kill("SIGKILL"), 60000);
      // The result is written about 1.5 s before Electron quits with its
      // contained flood session still active; its tracker is opened exactly
      // meanwhile.
      const exited = new Promise((resolve) =>
        child.once("exit", (code, signal) => resolve({ code, signal })),
      );
      await waitFor(() => existsSync(resultPath), 60000, 50);
      await sleep(50);
      const out = existsSync(resultPath)
        ? JSON.parse(readFileSync(resultPath, "utf8"))
        : {};
      if (out.floodPid)
        floodExact = seamBinding.testSeamOpenExact(out.floodPid);
      const result = await exited;
      clearTimeout(killTimer);
      assert(Object.keys(out).length > 0, `no result (status ${result.code})`);
      assert(!out.error, `error: ${out.error}`);
      assert(!out.timeout, "timed out");
      assert(out.runAsNode === false, "real Electron main process");
      assert(out.productionLoaded, "production adapter loaded in Electron");
      const decision = out.policy?.decision;
      if (decision === "admissible") {
        assert(
          out.productionStage === "prepared" && out.productionReleased,
          "production admitted and released in the Electron main process",
        );
      } else {
        assert(
          out.productionStage === decision && out.productionProcess === "none",
          `production refused with the observed decision (${out.productionStage})`,
        );
      }
      assert(
        out.seamStage === "prepared" && out.resumed && out.stdout,
        "seam session ran",
      );
      assert(
        out.released && out.signal === "SIGTERM",
        "released after confirmation",
      );
      assert(
        out.boundedWaitUnconfirmed,
        "a running tracker is not confirmed by a bounded wait",
      );
      assert(
        out.maxGapMs < 200,
        `main-process event loop gap ${out.maxGapMs} ms`,
      );
      assert(out.floodFull, "quit-time session flooding with a full buffer");
      assert(out.violations === 0, `lifetime violations ${out.violations}`);
      assert(
        floodExact !== null && floodExact.creationTime === out.floodCreation,
        "exact quit-time tracker identity",
      );
      assert(
        result.code === 0 && result.signal === null,
        `Electron quit cleanly (code ${result.code})`,
      );
      assert(
        await seamBinding.testSeamWaitExact(
          floodExact.process,
          OWNER_KILL_BUDGET_MS,
        ),
        "the quit-time tracker ended (Job backstop)",
      );
      return `electron=${out.electron}, owner-profile=${out.ownerProfile}, decision=${out.policy?.decision}, production=${out.productionStage}${out.productionReleased ? " (released)" : ""}, seam session released, max gap under 200 ms; quit with a congested session: exit 0, tracker ended, violations=0; ${Math.ceil((Date.now() - started) / 1000)} s`;
    },
  );
};

// ---- main -------------------------------------------------------------------------

writeFileSync(join(tmpRoot, ".keep"), "");
spawnSync(
  process.execPath,
  [
    "-e",
    `require("node:fs").mkdirSync(${JSON.stringify(fixtureDir)}, { recursive: true })`,
  ],
  ISOLATED,
);
writeFileSync(fixtureScript, TRACKER_FIXTURE);
writeFileSync(helperScript, HELPER_FIXTURE);
writeFileSync(ownerScript, OWNER_FIXTURE);
writeFileSync(lifetimeScript, LIFETIME_FIXTURE);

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
    const { profile } = await groupA();
    if (bindingOnly) {
      record("B", "B session and manager", "not-run", "--binding-only");
      record(
        "C",
        "C actual Electron main process",
        "not-run",
        "--binding-only",
      );
    } else {
      const built = await groupB(profile);
      await groupC(profile, built);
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
for (const { group, name, status, detail } of results) {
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
  `Electron Windows external Job ownership${insideHostJob ? " (controlled ordinary Host Job)" : delegated === "pending" ? " (ambient owner)" : ""}: ${count("pass")} passed, ${count("fail")} failed, ${count("not-run")} not run.`,
);
if (count("fail") > 0) exitCode = 1;
process.exit(exitCode);
