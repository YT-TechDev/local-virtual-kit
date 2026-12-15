#!/usr/bin/env node
// v0.16.0 Phase E / E6-QW-B5 (AL-0): Host Job compatibility qualification
// (the NJ01-NJ13 rows of the B5-D differential qualification plan) with the
// disposable laboratory Host Job supervisor (lvk_host_job_fixture).
//
//   node tools/check-electron-host-job-compatibility.mjs
//       [--adapter-dir <dir>] [--native-bin <dir>] [--electron <electron.exe>]
//       [--trials <n>]
//
// Roles. This process is the observer: it starts one supervisor per case,
// outside every laboratory Job, which creates private, unnamed, non-
// inheritable, kill-on-close Jobs H1..Hn, places the owner D (and declared
// sentinel peers) in them at creation, verifies membership while suspended,
// applies the case's configuration with read-back, and only then resumes
// them. D is a separate process: Node.js, or an actual Electron main process,
// loading exactly one adapter build:
//   P  the production adapter alone (no seam plan, no fault), with the B4
//      qualification target's tracker role for positive paths;
//   S  the test-seam adapter, in a separate run, for internal faults and
//      pause points;
//   F  native fixtures (the B2 external-owner smoke), recorded separately.
// The observer opens exact handles (pid plus creation time) only through the
// test-seam adapter's observation helpers, never as an owner. Destructive
// observations use the supervisor's single monotonic 2000 ms deadline.
//
// Rows that need a profile or fixture this run does not have are NOT RUN,
// missing observations are UNVERIFIED, and NJ10/NJ13 are delegated to the
// changed B3/B4 checkers and native regressions (printed as such, never as a
// pass here). Output is fixed labels, booleans, counts, and durations: no
// pid, handle value, locator, path, command line, or environment value.
// Nothing here is Windows 11 25H2 (26200) client qualification evidence, an
// AL-1 activation, or a resolution of R-D2-1.
//
// E6-QW-B6 (nested-silent compatibility): SILENT_BREAKAWAY_OK on the owner's
// immediate Job is admitted. NJ11 checks every admitted hierarchy's Host
// membership of T, helper, and probe against Microsoft's documented
// upward-breakaway rule (recorded, never a containment authority; rows the
// documentation does not decide are labelled "observed"). NJ14 runs a real
// ordinary child_process spawn in the owner before admission (Node.js and
// actual Electron main) and records the runtime's own Job transition through
// lvk_job_self_probe (it does not assume one). NJ15 checks descendant
// containment (outer-only survivor; the fixture's --escapee adversarial
// descendant, whose complete report is required; its --fault modes are the
// negative controls), NJ16 owner loss, cross-session isolation, and synthetic Host
// termination under silent hosts, and NJ17 the seam negative controls under
// a silent host after a real spawn.
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const desktopDir = join(repoRoot, "apps", "desktop");
const argv = process.argv.slice(2);
const argAfter = (name) => {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
};
const adapterDir =
  argAfter("--adapter-dir") ??
  join(desktopDir, "native", "windows-job-owner", "build", "Release");
const nativeBin =
  argAfter("--native-bin") ??
  join(repoRoot, "native", "tracker-core", "build", "Release");
const TRIALS = Math.max(1, Number(argAfter("--trials") ?? 3) || 3);

if (process.platform !== "win32") {
  console.log(
    "Electron Host Job compatibility: not applicable on this platform (Windows only).",
  );
  process.exit(0);
}

const PRODUCTION_ADAPTER = join(adapterDir, "lvk_windows_job_owner.node");
const SEAM_ADAPTER = join(adapterDir, "lvk_windows_job_owner_test_seam.node");
const HOST_JOB_FIXTURE = join(adapterDir, "lvk_host_job_fixture.exe");
const SELF_PROBE = join(adapterDir, "lvk_job_self_probe.node");
const SMOKE = join(nativeBin, "lvk-contained-admission-smoke.exe");
const HELPER = join(nativeBin, "lvk-synthetic-helper.exe");
const B2_SMOKE = join(nativeBin, "lvk-helper-windows-external-job-smoke.exe");
const BUDGET_MS = 2000;
const SETUP_WATCHDOG_MS = 15000;
// Every child of this observer is spawned detached. A non-detached spawn
// would add this process to the runtime's own Job (libuv's self-assignment,
// SILENT_BREAKAWAY_OK; see NJ14) and change the Jobs that cases start from;
// owner roles that need that transition make it themselves (spec.flip).
const ISOLATED = Object.freeze({ windowsHide: true, detached: true });
// A console tool that needs a console of its own (the B2 smoke counts its
// harness Job exactly) runs through a short-lived detached Node.js relay: the
// relay has no console, so its ordinary child gets its own hidden one, and
// this process never makes a non-detached spawn.
const RELAY =
  "const r=require('node:child_process').spawnSync(process.argv[1],JSON.parse(process.argv[2]),{windowsHide:true,encoding:'utf8',timeout:600000});" +
  "process.stdout.write(r.stdout??'');process.exitCode=r.status??1;";
const relayedSync = (file, args) =>
  spawnSync(process.execPath, ["-e", RELAY, file, JSON.stringify(args)], {
    ...ISOLATED,
    encoding: "utf8",
    timeout: 660000,
  });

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

// ---- ledger ---------------------------------------------------------------------

const rows = [];
const record = (row, label, status, evidence, detail = "") =>
  rows.push({ row, label, status, evidence, detail });
const assert = (condition, message) => {
  if (!condition) throw new Error(message);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Every duration in this checker is monotonic (performance.now()); a wall
// clock can be stepped while an observation runs.
const monotonicNow = () => performance.now();
const waitFor = async (predicate, ms, step = 10) => {
  const deadline = monotonicNow() + ms;
  for (;;) {
    if (predicate()) return true;
    if (monotonicNow() >= deadline) return false;
    await sleep(step);
  }
};
// One absolute deadline shared by every observation of a destructive step:
// created immediately before the request, and never restarted.
const sharedDeadline = (budgetMs = BUDGET_MS, now = monotonicNow) => {
  const start = now();
  return Object.freeze({
    budgetMs,
    elapsed: () => now() - start,
    // Whole milliseconds, rounded down: a wait never outlasts the deadline.
    remaining: () => Math.max(0, Math.floor(start + budgetMs - now())),
  });
};
let stopCampaign = null;
const runRow = async (row, label, evidence, body) => {
  if (stopCampaign) {
    record(
      row,
      label,
      "not-run",
      evidence,
      `campaign stopped (${stopCampaign})`,
    );
    return;
  }
  try {
    const detail = await body();
    record(row, label, "pass", evidence, detail ?? "");
  } catch (error) {
    const message = String(error?.message ?? error)
      .split(tmpRoot)
      .join("<tmp>")
      .replace(/\b\d{3,}\b/g, "<n>");
    record(row, label, "fail", evidence, message);
    if (
      /containment|unaccounted|survivor|sentinel|cross-session/.test(message)
    ) {
      stopCampaign = `${row} ${label}`;
    }
  }
};

// ---- owner role (written to the temporary directory) ------------------------------

const tmpRoot = mkdtempSync(join(os.tmpdir(), "lvk-b5-host-job-"));
const ownerScript = join(tmpRoot, "nj-owner.cjs");
const trackerFixture = join(tmpRoot, "tracker-fixture.cjs");
const helperFixture = join(tmpRoot, "helper-fixture.cjs");

const OWNER = String.raw`"use strict";
// E6-QW-B5 NJ owner role D (qualification only). Loads exactly one adapter;
// barriers are acknowledged on stdout ("[nj-owner] " JSON) and released by
// command files the observer creates. Never prints anything else.
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const spec = JSON.parse(fs.readFileSync(process.argv[process.argv.length - 1], "utf8"));
const electronMain = !!process.versions.electron && process.env.ELECTRON_RUN_AS_NODE !== "1";
const report = (o) =>
  process.stdout.write("[nj-owner] " + JSON.stringify({ role: spec.role, ...o }) + "\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const has = (name) => fs.existsSync(path.join(spec.cmdDir, name));
const waitCmd = async (names, ms = 120000) => {
  const t0 = performance.now();
  for (;;) {
    for (const n of names) if (has(n)) return n;
    if (performance.now() - t0 > ms) return "timeout";
    await sleep(10);
  }
};
const finish = (code) => {
  if (electronMain) require("electron").app.exit(code);
  else process.exit(code);
};

const pair = async () => {
  // Two separate owners A and B in the same Host Jobs (detached children
  // inherit this process's Jobs), relayed to this process's stdout.
  const exits = [];
  for (const child of spec.children) {
    const c = spawn(process.execPath, [process.argv[1], child], {
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
      detached: true,
    });
    c.stdout.on("data", (d) => process.stdout.write(d));
    exits.push(new Promise((r) => c.on("exit", r)));
  }
  report({ at: "pair-started", count: exits.length });
  await Promise.all(exits);
  finish(0);
};

const generation = async (b, g) => {
  const cmd = (n) => g + "-" + n;
  report({ at: "loaded", g });
  if ((await waitCmd([cmd("create")])) !== cmd("create")) return false;
  let out = "";
  let err = "";
  let session = null;
  let trackerExit = null;
  const pull = () => {
    if (!session) return;
    for (const [stream, sink] of [[0, "out"], [1, "err"]]) {
      for (;;) {
        const c = b.readOutput(session, stream, 65536);
        if (c === false || c === null) break;
        if (sink === "out") out += c.toString();
        else err += c.toString();
      }
    }
  };
  const stopFile = path.join(spec.cmdDir, "role-stop-" + g);
  const plan =
    spec.kind === "role"
      ? {
          file: spec.smoke,
          args: ["--tracker-role", "--qualification", spec.qualification || "both",
            "--helper", spec.helper, "--stop-file", stopFile,
            ...(spec.pause ? ["--pause-in-gate"] : [])],
          cwd: spec.cmdDir,
          env: null,
          admission: true,
        }
      : spec.kind === "outer-only"
        ? {
            file: spec.node,
            args: [spec.trackerFixture, "serve", "outer-only", spec.helperFixture],
            cwd: spec.cmdDir,
            env: null,
          }
        : spec.kind === "escapee"
          ? { file: spec.escapee, cwd: spec.cmdDir, env: null,
              args: ["--escapee", ...(spec.escapeeFault ? ["--fault", spec.escapeeFault] : [])] }
          : { file: spec.missing, args: [], cwd: spec.cmdDir, env: null };
  if (spec.fault) plan.testSeam = { fault: spec.fault };
  const a = b.createSession(plan, (kind, payload) => {
    if (kind === "stdout-readable" || kind === "stderr-readable") pull();
    else if (kind === "tracker-exit") trackerExit = payload;
  });
  session = a.session;
  report({
    at: "created", g, stage: a.stage, prepared: a.prepared,
    childCreated: a.childCreated, outerRetained: a.outerRetained === true,
    pid: a.pid, facts: session ? b.inspect(session) : null,
    trackerInOwnerImmediate:
      globalThis.__probe && a.pid ? globalThis.__probe.inImmediate(a.pid) : null,
  });
  const end = async (tag, trackerMs = 15000, drainMs = 2000) => {
    const e = await b.confirmEnd(session, trackerMs, drainMs);
    pull();
    report({ at: tag, g, released: e.released, trackerExited: e.trackerExited,
      drained: e.drained, outerActive: e.outerActive, exitCode: e.exitCode,
      facts: b.inspect(session) });
    return e;
  };
  if (!a.prepared) {
    if (session) await end("end", 2000, 2000);
    return true;
  }
  const next = await waitCmd([cmd("resume"), cmd("abort")]);
  if (next !== cmd("resume")) {
    b.terminateTracker(session, 1);
    await end("end", 2000, 2000);
    return true;
  }
  const r = b.resume(session);
  report({ at: "resumed", g, resumed: r.resumed, stage: r.stage,
    previousSuspendCount: r.previousSuspendCount });
  const again = b.resume(session);
  report({ at: "second-resume", g, resumed: again.resumed, stage: again.stage });
  if (!r.resumed) {
    await end("end", 2000, 2000);
    return true;
  }
  const lineOf = (re) => { const m = re.exec(out); return m ? m[1].replace(/\r$/, "") : null; };
  if (spec.kind === "role") {
    if (spec.pause) {
      const gate = await (async () => {
        const t0 = performance.now();
        for (;;) { pull(); if (out.includes("[admission] paused-in-gate")) return true;
          if (performance.now() - t0 > 15000) return false; await sleep(10); }
      })();
      report({ at: "gate", g, reached: gate, facts: b.inspect(session) });
      const gateNext = await waitCmd([cmd("release-gate"), cmd("stop"), cmd("force")]);
      if (gateNext === cmd("release-gate")) fs.writeFileSync(stopFile, "go");
      else {
        if (gateNext === cmd("force")) b.terminateJob(session, 1);
        else fs.writeFileSync(stopFile, "stop");
        await end("end");
        return true;
      }
    }
    const t0 = performance.now();
    for (;;) {
      pull();
      if (out.includes("[admission] ready") || out.includes("[admission] done") ||
          trackerExit !== null || performance.now() - t0 > 15000) break;
      await sleep(10);
    }
    report({
      at: "ready", g, reached: out.includes("[admission] ready"),
      verdict: lineOf(/\[admission\] gate verdict=([a-z-]+ decision=[a-z]+)/),
      helper: lineOf(/\[admission\] helper (started=[^\r\n]*)/),
      probe: lineOf(/\[admission\] probe (started=[a-z]+ capability=[a-z]+)/),
      console: lineOf(/\[admission\] (console [^\r\n]*)/),
      helperPid: Number(lineOf(/\[admission-internal\] helper-pid=(\d+)/) || 0),
      probePid: Number(lineOf(/\[admission-internal\] probe-pid=(\d+)/) || 0),
      facts: b.inspect(session),
    });
  } else if (spec.kind === "escapee") {
    const t0 = performance.now();
    for (;;) {
      pull();
      if (err.includes("[escapee] done") || performance.now() - t0 > 15000) break;
      await sleep(10);
    }
    const kids = [...err.matchAll(/\[escapee-internal\] child=(\d+) how=([a-z-]+)/g)]
      .map((x) => ({ pid: Number(x[1]), how: x[2] }));
    const lines = [...err.matchAll(/\[escapee\] ([^\r\n]*)/g)].map((x) => x[1]);
    report({ at: "ready", g, reached: err.includes("[escapee] done"), kids, lines,
      facts: b.inspect(session) });
  } else {
    const t0 = performance.now();
    for (;;) {
      pull();
      if (/\[fixture\] helper-pid=\d+/.test(err) || performance.now() - t0 > 15000) break;
      await sleep(10);
    }
    const m = /\[fixture\] helper-pid=(\d+)/.exec(err);
    report({ at: "ready", g, reached: !!m, helperPid: m ? Number(m[1]) : 0,
      facts: b.inspect(session) });
  }
  const action = await waitCmd([cmd("stop"), cmd("force"), cmd("terminate-tracker")]);
  if (action === cmd("terminate-tracker")) {
    b.terminateTracker(session, 1);
    await end("tracker-terminated", 2000, 250);
    await waitCmd([cmd("force")]);
    b.terminateJob(session, 1);
  } else if (action === cmd("force")) {
    b.terminateJob(session, 1);
  } else if (spec.kind === "role") {
    fs.writeFileSync(stopFile, "stop");
  } else {
    b.terminateJob(session, 1);
  }
  const e = await end("end");
  if (spec.staleReplay) {
    const r2 = b.resume(session);
    const t = b.terminateJob(session, 1);
    const k = b.terminateTracker(session, 1);
    report({ at: "stale", g, resumeStage: r2.stage, terminateJob: t, terminateTracker: k });
  }
  return e.released;
};

const main = async () => {
  if (spec.children) return pair();
  // E6-QW-B6: the owner's own immediate Job, before and after an optional
  // real ordinary child_process spawn (the runtime's transition, if any).
  let probe = null;
  if (spec.probe) {
    const pm = { exports: {} };
    process.dlopen(pm, spec.probe);
    probe = pm.exports;
  }
  const before = probe ? probe.self() : null;
  if (spec.flip) {
    require("node:child_process").spawnSync(process.execPath, ["-e", "0"], {
      windowsHide: true, stdio: "ignore",
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    });
  }
  globalThis.__probe = probe;
  report({ at: "self", before, after: probe ? probe.self() : null, flipped: !!spec.flip });
  const m = { exports: {} };
  process.dlopen(m, spec.adapter);
  const b = m.exports;
  report({ at: "boot", flavor: b.flavor, seamExports: Object.keys(b).some((k) => k.startsWith("testSeam")),
    electronMain, ownerProfile: b.ownerProfile() });
  for (let g = 1; g <= (spec.generations || 1); g += 1) {
    if ((await generation(b, g)) === false) break;
  }
  report({ at: "idle" });
  await waitCmd(["exit"]);
  finish(0);
};
if (electronMain) require("electron").app.whenReady().then(main);
else main();
`;

// The B3 synthetic tracker with one outer-only child (detached, so it lives
// only in O and survives the tracker), reused for NJ07/NJ09.
const TRACKER_FIXTURE = String.raw`"use strict";
const { spawn } = require("node:child_process");
const [mode, helper, helperScript] = process.argv.slice(2);
if (helper === "outer-only") {
  const child = spawn(process.execPath, [helperScript], { detached: true, stdio: "ignore", windowsHide: true });
  process.stderr.write("[fixture] helper-pid=" + child.pid + "\n");
}
process.stdout.write("serving\n");
setInterval(() => {}, 1000);
`;
const HELPER_FIXTURE = String.raw`"use strict";
setInterval(() => {}, 1000);
`;

// ---- supervisor session ---------------------------------------------------------

let caseCounter = 0;
const startCase = ({
  levels = ["ordinary"],
  peers = [],
  adapter = PRODUCTION_ADAPTER,
  electron = null,
  spec = {},
}) => {
  const id = ++caseCounter;
  const cmdDir = join(tmpRoot, `case-${id}`);
  mkdirSync(cmdDir, { recursive: true });
  const role = spec.role ?? "d";
  const full = {
    role,
    adapter,
    cmdDir,
    smoke: SMOKE,
    helper: HELPER,
    node: process.execPath,
    trackerFixture,
    helperFixture,
    missing: join(cmdDir, "absent", "missing-tracker.exe"),
    escapee: HOST_JOB_FIXTURE,
    probe: SELF_PROBE,
    kind: "role",
    ...spec,
  };
  const specPath = join(cmdDir, "spec.json");
  writeFileSync(specPath, JSON.stringify(full));
  const args = [];
  for (const level of levels) args.push("--level", level);
  for (const depth of peers) args.push("--peer", String(depth));
  args.push(
    "--control",
    "--",
    electron ?? process.execPath,
    ownerScript,
    specPath,
  );
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(HOST_JOB_FIXTURE, args, {
    stdio: ["pipe", "pipe", "pipe"],
    env,
    ...ISOLATED,
  });
  const c = {
    id,
    cmdDir,
    child,
    fixtureReports: [],
    ownerReports: [],
    pauses: [],
    ownerPid: 0,
    peers: [],
    errors: [],
    exited: false,
  };
  const lines = (stream, sink) => {
    let buffer = "";
    stream.on("data", (chunk) => {
      buffer += chunk.toString();
      let at;
      while ((at = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, at).replace(/\r$/, "");
        buffer = buffer.slice(at + 1);
        sink(line);
      }
    });
  };
  const onLine = (line) => {
    let m;
    if ((m = /^\[host-job-fixture-internal\] owner-pid=(\d+)/.exec(line))) {
      c.ownerPid = Number(m[1]);
    } else if (
      (m = /^\[host-job-fixture-internal\] peer-pid=(\d+) depth=(\d+)/.exec(
        line,
      ))
    ) {
      c.peers.push({ pid: Number(m[1]), depth: Number(m[2]) });
    } else if ((m = /^\[host-job-fixture\] error stage=([a-z-]+)/.exec(line))) {
      c.errors.push(m[1]);
    } else if ((m = /^\[host-job-fixture\] (.*)$/.exec(line))) {
      c.fixtureReports.push(m[1]);
    } else if ((m = /^\[nj-owner\] (\{.*\})$/.exec(line))) {
      try {
        c.ownerReports.push(JSON.parse(m[1]));
      } catch {
        c.errors.push("owner-report");
      }
    } else if ((m = /^\[seam-pause\] ([a-z-]+)/.exec(line))) {
      c.pauses.push(m[1]);
    }
  };
  lines(child.stdout, onLine);
  lines(child.stderr, onLine);
  child.on("exit", () => {
    c.exited = true;
  });
  let consumed = 0;
  c.ready = async () => {
    assert(
      await waitFor(
        () =>
          c.fixtureReports.some((r) => r.startsWith("ready ")) ||
          c.errors.length > 0 ||
          c.exited,
        SETUP_WATCHDOG_MS,
      ),
      "supervisor setup watchdog",
    );
    assert(
      c.errors.length === 0,
      `supervisor setup failed (${c.errors.join(",")})`,
    );
    const ready = c.fixtureReports.find((r) => r.startsWith("ready "));
    assert(
      ready?.includes("memberships=verified configuration=verified"),
      "fixture verified",
    );
    consumed = c.fixtureReports.indexOf(ready) + 1;
    return ready;
  };
  c.command = async (text, ms = SETUP_WATCHDOG_MS) => {
    const before = c.fixtureReports.length;
    consumed = Math.max(consumed, before);
    child.stdin.write(`${text}\n`);
    assert(
      await waitFor(() => c.fixtureReports.length > before, ms),
      `no supervisor answer (${text.split(" ")[0]})`,
    );
    return c.fixtureReports[before];
  };
  c.field = (report, key) => {
    const m = new RegExp(`(?:^| )${key}=([^ ]+)`).exec(report);
    return m ? m[1] : undefined;
  };
  c.owner = async (at, filter = () => true, ms = SETUP_WATCHDOG_MS) => {
    let found = null;
    await waitFor(() => {
      found = c.ownerReports.find((r) => r.at === at && filter(r)) ?? null;
      return found !== null || c.exited;
    }, ms);
    assert(found, `owner barrier not acknowledged (${at})`);
    return found;
  };
  c.send = (name) => writeFileSync(join(cmdDir, name), "");
  c.pause = async (point, ms = SETUP_WATCHDOG_MS) => {
    assert(
      await waitFor(() => c.pauses.includes(point), ms),
      `seam pause not reached (${point})`,
    );
  };
  c.close = async () => {
    if (!c.exited) {
      try {
        child.stdin.write("quit\n");
      } catch {
        // already closed
      }
      if (!(await waitFor(() => c.exited, 5000))) child.kill();
    }
    await waitFor(() => c.exited, 5000);
  };
  return c;
};

// ---- observer helpers ---------------------------------------------------------------

let observer = null;
const exactOf = (pid) => (pid ? observer.testSeamOpenExact(pid) : null);
const alive = async (exact) =>
  exact !== null && !(await observer.testSeamWaitExact(exact.process, 0));
const ended = (exact, ms) => observer.testSeamWaitExact(exact.process, ms);
// Exact ends within one shared deadline. Every wait gets only the remaining
// budget, and an end counts only when it was also observed by the deadline.
// No identity, or an unheld one, is an incomplete observation, never an end.
const endedWithin = async (exacts, deadline, wait = ended) => {
  assert(
    exacts.length > 0 && exacts.every((e) => e !== null && e !== undefined),
    "incomplete observation: an expected exact identity is missing",
  );
  const each = await Promise.all(
    exacts.map(async (exact) => {
      const done = await wait(exact, deadline.remaining());
      const at = deadline.elapsed();
      return { ended: done === true && at <= deadline.budgetMs, at };
    }),
  );
  const last = Math.max(...each.map((e) => e.at));
  return {
    all: each.every((e) => e.ended),
    each: each.map((e) => e.ended),
    text: last < 500 ? "<500 ms" : `<=${deadline.budgetMs} ms`,
  };
};
const memberOf = async (c, exact, pid, level) => {
  if (!exact) return "unverified";
  const answer = await c.command(
    `member ${pid} ${exact.creationTime} ${level}`,
  );
  return answer.replace(/^member /, "");
};
const levelTotal = (report, k) =>
  Number(new RegExp(`level${k}-total=(\\d+)`).exec(report)?.[1] ?? -1);
const activeOf = (report, k) =>
  Number(new RegExp(`level${k}-active=(\\d+)`).exec(report)?.[1] ?? -1);
const consolesOf = (report, k) =>
  Number(new RegExp(`level${k}-consoles=(-?\\d+)`).exec(report)?.[1] ?? -1);
// The active-process limit does not count console hosts (observed): the
// exact limit-relevant count is the active count without them.
const limitCountOf = (report, k) => {
  const consoles = consolesOf(report, k);
  assert(consoles >= 0, "console hosts in H counted");
  return activeOf(report, k) - consoles;
};

const exactFacts = (facts) =>
  facts !== null &&
  facts.limitFlagsExact === true &&
  facts.jobHandleInheritable === false &&
  facts.ownerInOuter === false &&
  facts.trackerInOuter === true;

// A P owner through prepared → ready → normal stop, with the supervisor's
// membership checks. Returns observations for the row.
// countH=false omits the H-return count inference (an Electron owner starts
// its own Chromium processes in H at times of its choosing).
// expected: the per-level Host membership of T, helper, and probe ("yes" or
// "no" for H1..Hn; default every level), recorded against the documented
// rule and never used as containment evidence (E6-QW-B6).
const admittedRun = async (
  c,
  { levels = 1, generations = 1, countH = true, expected = null } = {},
) => {
  const want = expected ?? Array.from({ length: levels }, () => "yes");
  const boot = await c.owner("boot");
  assert(
    boot.flavor === "production" && boot.seamExports === false,
    "production adapter alone",
  );
  const out = [];
  for (let g = 1; g <= generations; g += 1) {
    await c.owner("loaded", (r) => r.g === g);
    const before = await c.command("status");
    c.send(`${g}-create`);
    const created = await c.owner("created", (r) => r.g === g);
    assert(created.prepared, `admitted (stage=${created.stage})`);
    assert(
      exactFacts(created.facts) && created.facts.outerActive === 1,
      "exact prepared facts",
    );
    const tracker = exactOf(created.pid);
    for (let k = 1; k <= levels; k += 1) {
      assert(
        (await memberOf(c, tracker, created.pid, k)) === want[k - 1],
        `tracker H${k} membership is not ${want[k - 1]}`,
      );
    }
    c.send(`${g}-resume`);
    const resumed = await c.owner("resumed", (r) => r.g === g);
    assert(
      resumed.resumed && resumed.previousSuspendCount === 1,
      "resumed once",
    );
    const second = await c.owner("second-resume", (r) => r.g === g);
    assert(
      !second.resumed && second.stage === "not-prepared",
      "second resume refused",
    );
    const ready = await c.owner("ready", (r) => r.g === g);
    assert(ready.reached, "ready");
    assert(
      ready.verdict === "admitted decision=contained",
      `gate ${ready.verdict}`,
    );
    assert(
      /started=yes verified=yes inner-active=1/.test(ready.helper ?? ""),
      "helper verified in I",
    );
    assert(
      ready.probe === "started=yes capability=absent",
      "probe lacks the capability",
    );
    assert(
      ready.console === "console window=none processes=3",
      "windowless console",
    );
    assert(
      exactFacts(ready.facts) && ready.facts.outerActive === 4,
      "O = T, console host, helper, probe",
    );
    const helper = exactOf(ready.helperPid);
    const probe = exactOf(ready.probePid);
    for (let k = 1; k <= levels; k += 1) {
      assert(
        (await memberOf(c, helper, ready.helperPid, k)) === want[k - 1],
        `helper H${k} membership is not ${want[k - 1]}`,
      );
      assert(
        (await memberOf(c, probe, ready.probePid, k)) === want[k - 1],
        `probe H${k} membership is not ${want[k - 1]}`,
      );
    }
    c.send(`${g}-stop`);
    const end = await c.owner("end", (r) => r.g === g, 30000);
    assert(
      end.released && end.trackerExited && end.drained && end.outerActive === 0,
      "released after exit and drain",
    );
    assert(end.exitCode === 0, `qualification exit ${end.exitCode}`);
    for (const exact of [tracker, helper, probe]) {
      assert(await ended(exact, 0), "exact roles ended");
    }
    const after = await c.command("status");
    for (let k = 1; countH && k <= levels; k += 1) {
      assert(
        activeOf(after, k) === activeOf(before, k),
        `H${k} returned to its set`,
      );
    }
    out.push({ before, after });
  }
  return out;
};

const finishOwner = async (c) => {
  c.send("exit");
  const exit = await c.command("wait-owner 10000", 12000);
  return exit;
};

// ---- rows -------------------------------------------------------------------------

const electronPath = resolveElectron();

const nj01 = async () => {
  const policy = observer.testSeamOwnerPolicy();
  record(
    "NJ01",
    "job-free owner (P and S)",
    policy.profile === "job-free" ? "unverified" : "not-run",
    "P/S",
    policy.profile === "job-free"
      ? "ambient owner is job-free but this harness has no job-free owner role"
      : `no naturally job-free owner observed (ambient owner-profile=${policy.profile}); nothing was freed from a Job`,
  );
  await runRow(
    "NJ01",
    "control: failed any-Job query refused before creation (S)",
    "S",
    async () => {
      const c = startCase({
        adapter: SEAM_ADAPTER,
        spec: { fault: "owner-profile-query-failure" },
      });
      try {
        await c.ready();
        await c.owner("loaded");
        const before = await c.command("status");
        c.send("1-create");
        const created = await c.owner("created");
        const after = await c.command("status");
        assert(
          created.stage === "owner-profile-unverified" && !created.childCreated,
          `stage=${created.stage}`,
        );
        assert(
          levelTotal(after, 1) === levelTotal(before, 1),
          "no process created in H1",
        );
        return "stage=owner-profile-unverified, H1 total delta 0 (control only; the row stays NOT RUN)";
      } finally {
        await c.close();
      }
    },
  );
};

const nj02 = async () => {
  for (let t = 1; t <= TRIALS; t += 1) {
    await runRow(
      "NJ02",
      `compatible single Host Job, Node owner, trial ${t} (P)`,
      "P",
      async () => {
        const c = startCase({ peers: [1], spec: { generations: 2 } });
        try {
          await c.ready();
          const sentinel = exactOf(c.peers[0]?.pid);
          assert(sentinel && (await alive(sentinel)), "sentinel identified");
          const boot = await c.owner("boot");
          assert(boot.ownerProfile === "nested", "D reports nested");
          await admittedRun(c, { generations: 2 });
          assert(await alive(sentinel), "sentinel survives");
          const exit = await finishOwner(c);
          assert(exit === "owner-exit code=0", "owner exits normally");
          const status = await c.command("status");
          assert(
            c.field(status, "peers-alive") === "1/1",
            "sentinel and H intact",
          );
          return "nested D admitted (P), T/helper/probe in H1, O={T,console host,helper,probe}, released, fresh generation admitted, sentinel and H intact";
        } finally {
          await c.close();
        }
      },
    );
  }
  if (electronPath) {
    for (let t = 1; t <= TRIALS; t += 1) {
      await runRow(
        "NJ02",
        `compatible single Host Job, actual Electron main owner, trial ${t} (P)`,
        "P",
        async () => {
          const c = startCase({ peers: [1], electron: electronPath });
          try {
            await c.ready();
            const boot = await c.owner("boot", () => true, 30000);
            assert(boot.electronMain === true, "actual Electron main process");
            await admittedRun(c, { countH: false });
            const exit = await finishOwner(c);
            assert(
              /owner-exit code=0/.test(exit),
              `Electron owner exit (${exit})`,
            );
            return "Electron main D admitted (P), exact membership, exact role ends, released (H count inference omitted: Chromium processes)";
          } finally {
            await c.close();
          }
        },
      );
    }
  } else {
    record(
      "NJ02",
      "actual Electron main owner (P)",
      "not-run",
      "P",
      "no Electron executable available",
    );
  }
  await runRow(
    "NJ02",
    "host-prerequisite variant on this host (P)",
    "P",
    async () => {
      const c = startCase({
        peers: [1],
        spec: { qualification: "host-prerequisite" },
      });
      try {
        await c.ready();
        await c.owner("loaded");
        c.send("1-create");
        const created = await c.owner("created");
        assert(created.prepared, `admitted (${created.stage})`);
        c.send("1-resume");
        const ready = await c.owner("ready");
        c.send("1-stop");
        const end = await c.owner("end", () => true, 30000);
        assert(end.released, "released");
        await finishOwner(c);
        return `gate ${ready.verdict ?? "none"} (this build is not 26200: development-host evidence only)`;
      } finally {
        await c.close();
      }
    },
  );
  for (const [fault, stage, where] of [
    ["not-member", "not-member", "creation"],
    ["query-failure", "membership-query-failed", "creation"],
    ["final-not-member", "not-member", "final recheck"],
    ["final-query-failure", "membership-query-failed", "final recheck"],
  ]) {
    await runRow(
      "NJ02",
      `control: decoy/query failure at ${where} refuses before signal (${fault}) (S)`,
      "S",
      async () => {
        const c = startCase({
          adapter: SEAM_ADAPTER,
          peers: [1],
          spec: { fault },
        });
        try {
          await c.ready();
          await c.owner("loaded");
          c.send("1-create");
          const created = await c.owner("created");
          let refusal = created.stage;
          if (created.prepared) {
            assert(
              created.facts.admission === "unsignaled",
              "capability unsignaled",
            );
            c.send("1-resume");
            const resumed = await c.owner("resumed");
            refusal = resumed.stage;
            assert(!resumed.resumed, "not resumed");
          }
          assert(refusal === stage, `stage=${refusal}`);
          const end = await c.owner("end", () => true, 10000);
          assert(
            end.released && end.facts.admission !== "signaled",
            "never signaled, end confirmed",
          );
          return `stage=${stage} while T is truly in H1; capability never signaled; released`;
        } finally {
          await c.close();
        }
      },
    );
  }
};

const nj03 = async () => {
  for (let t = 1; t <= TRIALS; t += 1) {
    await runRow(
      "NJ03",
      `two external levels H1>H2, trial ${t} (P)`,
      "P",
      async () => {
        const c = startCase({
          levels: ["ordinary", "ordinary"],
          peers: [1, 2],
          spec: { generations: 2 },
        });
        try {
          await c.ready();
          const rootPeer = c.peers.find((p) => p.depth === 1);
          const innerPeer = c.peers.find((p) => p.depth === 2);
          const root = exactOf(rootPeer?.pid);
          const inner = exactOf(innerPeer?.pid);
          assert(root && inner, "peers identified");
          assert(
            (await memberOf(c, root, rootPeer.pid, 1)) === "yes",
            "root peer in H1",
          );
          assert(
            (await memberOf(c, root, rootPeer.pid, 2)) === "no",
            "root peer outside H2",
          );
          assert(
            (await memberOf(c, inner, innerPeer.pid, 2)) === "yes",
            "second peer in H2",
          );
          // Negative control: the H1-only peer substituted as a claimed H2 member.
          const substituted = await memberOf(c, root, rootPeer.pid, 2);
          assert(substituted === "no", "substituted evidence rejected");
          await c.owner("loaded", (r) => r.g === 1);
          c.send("1-create");
          const created = await c.owner("created", (r) => r.g === 1);
          assert(
            created.prepared && exactFacts(created.facts),
            `admitted (${created.stage})`,
          );
          const tracker = exactOf(created.pid);
          assert(
            (await memberOf(c, tracker, created.pid, 1)) === "yes",
            "T in H1",
          );
          assert(
            (await memberOf(c, tracker, created.pid, 2)) === "yes",
            "T in H2",
          );
          c.send("1-resume");
          const ready = await c.owner("ready", (r) => r.g === 1);
          assert(
            ready.reached && /verified=yes/.test(ready.helper ?? ""),
            "ready, helper in I",
          );
          const helper = exactOf(ready.helperPid);
          assert(
            (await memberOf(c, helper, ready.helperPid, 1)) === "yes",
            "helper in H1",
          );
          assert(
            (await memberOf(c, helper, ready.helperPid, 2)) === "yes",
            "helper in H2",
          );
          const before = await c.command("status");
          c.send("1-force");
          const end = await c.owner("end", (r) => r.g === 1, 30000);
          assert(end.released && end.drained, "forced O end confirmed");
          assert(
            (await ended(tracker, 0)) && (await ended(helper, 0)),
            "session roles ended",
          );
          assert(
            (await alive(root)) && (await alive(inner)),
            "both peers survive (no cross-session effect)",
          );
          const after = await c.command("status");
          assert(c.field(after, "owner") === "alive", "D survives");
          assert(
            activeOf(after, 1) < activeOf(before, 1) &&
              activeOf(after, 2) < activeOf(before, 2),
            "only this session left each level",
          );
          await c.owner("loaded", (r) => r.g === 2);
          c.send("2-create");
          const fresh = await c.owner("created", (r) => r.g === 2);
          assert(fresh.prepared, "fresh launch admitted");
          c.send("2-abort");
          assert(
            (await c.owner("end", (r) => r.g === 2, 10000)).released,
            "fresh launch released",
          );
          await finishOwner(c);
          return "membership verified per level (positive and negative), substituted H1-only peer rejected, forced O end cleared only this session, peers and D alive, fresh launch admitted";
        } finally {
          await c.close();
        }
      },
    );
  }
};

const refusedRun = async (c, expected) => {
  await c.owner("loaded");
  const before = await c.command("status");
  c.send("1-create");
  const created = await c.owner("created");
  const after = await c.command("status");
  assert(
    created.stage === expected &&
      !created.prepared &&
      !created.childCreated &&
      !created.outerRetained,
    `stage=${created.stage}`,
  );
  assert(
    levelTotal(after, 1) === levelTotal(before, 1),
    "no tracker creation in H (total delta 0)",
  );
  return created;
};

const nj04 = async () => {
  for (let t = 1; t <= TRIALS; t += 1) {
    await runRow(
      "NJ04",
      `UI-restricted immediate Host Job refused, trial ${t} (P)`,
      "P",
      async () => {
        const c = startCase({ levels: ["ui-exitwindows"], peers: [1] });
        try {
          const ready = await c.ready();
          assert(
            ready.includes("specs=ui-exitwindows"),
            "UI mask applied and read back",
          );
          await refusedRun(c, "host-policy-unsupported");
          await finishOwner(c);
          return "stage=host-policy-unsupported before creation, H total delta 0, no event or bridge";
        } finally {
          await c.close();
        }
      },
    );
  }
  await runRow(
    "NJ04",
    "control: identical fresh H without UI restriction admits (P)",
    "P",
    async () => {
      const c = startCase({ levels: ["ordinary"], peers: [1] });
      try {
        await c.ready();
        await admittedRun(c);
        await finishOwner(c);
        return "admitted and released";
      } finally {
        await c.close();
      }
    },
  );
  for (const [fault, stage] of [
    ["host-ui-query-failure", "owner-profile-unverified"],
    ["host-policy-change-at-resume", "host-policy-unsupported"],
  ]) {
    await runRow(
      "NJ04",
      `unreadable or late UI exclusion (${fault}) (S)`,
      "S",
      async () => {
        const c = startCase({
          adapter: SEAM_ADAPTER,
          peers: [1],
          spec: { fault },
        });
        try {
          await c.ready();
          await c.owner("loaded");
          const before = await c.command("status");
          c.send("1-create");
          const created = await c.owner("created");
          if (fault === "host-ui-query-failure") {
            assert(
              created.stage === stage && !created.childCreated,
              `stage=${created.stage}`,
            );
            const after = await c.command("status");
            assert(
              levelTotal(after, 1) === levelTotal(before, 1),
              "no creation",
            );
            return `stage=${stage}, no creation`;
          }
          assert(created.prepared, "prepared");
          c.send("1-resume");
          const resumed = await c.owner("resumed");
          assert(
            !resumed.resumed && resumed.stage === stage,
            `stage=${resumed.stage}`,
          );
          const end = await c.owner("end", () => true, 10000);
          assert(end.released, "suspended T aborted, end confirmed");
          return `stage=${stage} at the final barrier, suspended T aborted, end confirmed`;
        } finally {
          await c.close();
        }
      },
    );
  }
};

const nj05 = async () => {
  await runRow(
    "NJ05",
    "active-process cap at the exact active count: creation refused (P)",
    "P",
    async () => {
      const c = startCase({ peers: [1] });
      try {
        await c.ready();
        await c.owner("loaded");
        const before = await c.command("status");
        const active = limitCountOf(before, 1);
        assert(
          (await c.command(`limit-active 1 ${active}`)) === "limit-active ok",
          "cap applied and read back",
        );
        c.send("1-create");
        const created = await c.owner("created");
        const after = await c.command("status");
        assert(
          !created.prepared && !created.childCreated && !created.outerRetained,
          `stage=${created.stage} (H1 active cap=${active}, active before=${activeOf(before, 1)} after=${activeOf(after, 1)}, total before=${levelTotal(before, 1)} after=${levelTotal(after, 1)})`,
        );
        assert(
          activeOf(after, 1) === activeOf(before, 1) &&
            c.field(after, "peers-alive") === "1/1",
          "survivor set unchanged",
        );
        await finishOwner(c);
        return `creation refused under the cap (limit-relevant count ${active}; console hosts ${consolesOf(before, 1)} are not counted by Windows): stage=${created.stage}, no T, no bridge, survivors unchanged`;
      } finally {
        await c.close();
      }
    },
  );
  await runRow(
    "NJ05",
    "active-process cap at the in-gate count: helper refused, no weaker retry (P)",
    "P",
    async () => {
      const c = startCase({ peers: [1], spec: { pause: true } });
      try {
        await c.ready();
        await c.owner("loaded");
        c.send("1-create");
        const created = await c.owner("created");
        assert(created.prepared, `admitted (${created.stage})`);
        c.send("1-resume");
        const gate = await c.owner("gate");
        assert(
          gate.reached,
          "paused inside the gate after consuming the capability",
        );
        const status = await c.command("status");
        const active = limitCountOf(status, 1);
        assert(
          (await c.command(`limit-active 1 ${active}`)) === "limit-active ok",
          "cap applied",
        );
        c.send("1-release-gate");
        const ready = await c.owner("ready", () => true, 30000);
        assert(
          /^started=no/.test(ready.helper ?? ""),
          `helper refused (${ready.helper})`,
        );
        assert(
          ready.verdict === "admitted decision=contained",
          "decision unchanged",
        );
        c.send("1-stop");
        const end = await c.owner("end", () => true, 30000);
        assert(end.released && end.drained, "teardown confirmed");
        await finishOwner(c);
        return `helper started=no under the cap (probe ${ready.probe ?? "none"}; console ${ready.console ?? "none"}), no weaker retry, released (probe not suppressed: the qualification role has no such switch)`;
      } finally {
        await c.close();
      }
    },
  );
  await runRow(
    "NJ05",
    "control: refused observer startup rolls back (S)",
    "S",
    async () => {
      const c = startCase({
        adapter: SEAM_ADAPTER,
        peers: [1],
        spec: { fault: "observer-partial" },
      });
      try {
        await c.ready();
        await c.owner("loaded");
        c.send("1-create");
        const created = await c.owner("created");
        assert(created.stage === "observer-failed", `stage=${created.stage}`);
        const end = await c.owner("end", () => true, 10000);
        assert(end.released, "partial session confirmed and released");
        return "stage=observer-failed, end confirmed";
      } finally {
        await c.close();
      }
    },
  );
  record(
    "NJ05",
    "preallocation failure injection (S)",
    "not-run",
    "S",
    "no seam fault exists for the pre-creation allocation; retention after creation is allocation-free by construction",
  );
};

const atBarrier = async (c, barrier) => {
  await c.owner("loaded");
  c.send("1-create");
  const created = await c.owner("created");
  assert(created.prepared, `admitted (${created.stage})`);
  if (barrier === "prepared") return created;
  c.send("1-resume");
  if (barrier === "gate") return c.owner("gate");
  return c.owner("ready", () => true, 30000);
};

const nj06 = async () => {
  for (let t = 1; t <= TRIALS; t += 1) {
    await runRow(
      "NJ06",
      `synthetic H2 termination ends D and its tree, trial ${t} (P)`,
      "P",
      async () => {
        const c = startCase({
          levels: ["ordinary", "ordinary"],
          peers: [1, 2],
        });
        try {
          await c.ready();
          const rootPeer = exactOf(c.peers.find((p) => p.depth === 1)?.pid);
          const ready = await atBarrier(c, "ready");
          assert(ready.reached, "ready session");
          const result = await c.command(
            `terminate-level-observe 2 ${BUDGET_MS}`,
            BUDGET_MS + 5000,
          );
          assert(
            c.field(result, "requested") === "yes" &&
              c.field(result, "snapshot") === "complete",
            "H2 snapshot and request",
          );
          assert(
            c.field(result, "within") === "yes",
            `members ended within ${BUDGET_MS} ms`,
          );
          assert(c.field(result, "owner") === "ended", "D ended");
          assert(
            c.field(result, "outside-peers-alive") === "1/1",
            "H1-only peer survives",
          );
          assert(
            c.field(result, "live-members") === "0",
            "no H2 member still running",
          );
          let settled = result;
          for (let i = 0; i < 20 && activeOf(settled, 2) !== 0; i += 1) {
            await sleep(100);
            settled = await c.command("status");
          }
          assert(activeOf(settled, 2) === 0, "H2 active zero");
          assert(await alive(rootPeer), "H1-only peer alive (exact)");
          return `H2 members=${c.field(result, "members")} ended within the shared ${BUDGET_MS} ms deadline (last ${Number(c.field(result, "last-end-ms")) < 500 ? "<500" : "<2000"} ms); H1-only peer alive; no claim about O drain by the dead owner`;
        } finally {
          await c.close();
        }
      },
    );
  }
};

const ownerOnly = async (c, label) => {
  const before = await c.command("status");
  const result = await c.command(
    `kill-owner-observe ${BUDGET_MS}`,
    BUDGET_MS + 5000,
  );
  assert(
    c.field(result, "snapshot") === "complete",
    "members snapshotted exactly",
  );
  assert(c.field(result, "owner-ended") === "yes", "D ended");
  assert(
    c.field(result, "within") === "yes",
    `all members ended within ${BUDGET_MS} ms`,
  );
  assert(c.field(result, "peers-alive") === "1/1", "sentinel survives");
  // H returns to the sentinel set: by identity at the deadline (no member
  // other than the sentinel still running), and by accounting once stable (an
  // exited process can stay counted briefly).
  assert(
    c.field(result, "live-others") === "0",
    `unaccounted live member in H (${c.field(result, "live-others")})`,
  );
  let settled = result;
  for (let i = 0; i < 20 && activeOf(settled, 1) !== 1; i += 1) {
    await sleep(100);
    settled = await c.command("status");
  }
  assert(
    activeOf(settled, 1) === 1,
    `H accounting did not settle to the sentinel set (${activeOf(settled, 1)})`,
  );
  void before;
  return `${label}: members=${c.field(result, "members")} ended within the shared ${BUDGET_MS} ms deadline (last ${Number(c.field(result, "last-end-ms")) < 500 ? "<500" : "<2000"} ms), sentinel alive, H = {sentinel}`;
};

const nj07 = async () => {
  for (const barrier of ["prepared", "gate", "ready"]) {
    for (let t = 1; t <= TRIALS; t += 1) {
      await runRow(
        "NJ07",
        `owner-only termination at ${barrier}, Node owner, trial ${t} (P)`,
        "P",
        async () => {
          const c = startCase({
            peers: [1],
            spec: { pause: barrier === "gate" },
          });
          try {
            await c.ready();
            await atBarrier(c, barrier);
            return await ownerOnly(c, barrier);
          } finally {
            await c.close();
          }
        },
      );
    }
    if (electronPath) {
      await runRow(
        "NJ07",
        `owner-only termination at ${barrier}, actual Electron main owner (P)`,
        "P",
        async () => {
          const c = startCase({
            peers: [1],
            electron: electronPath,
            spec: { pause: barrier === "gate" },
          });
          try {
            await c.ready();
            await c.owner("boot", () => true, 30000);
            await atBarrier(c, barrier);
            return await ownerOnly(c, barrier);
          } finally {
            await c.close();
          }
        },
      );
    }
  }
  if (!electronPath) {
    record(
      "NJ07",
      "actual Electron main owner (P)",
      "not-run",
      "P",
      "no Electron executable available",
    );
  }
  for (let t = 1; t <= TRIALS; t += 1) {
    await runRow(
      "NJ07",
      `owner-only termination with an outer-only live child, trial ${t} (P)`,
      "P",
      async () => {
        const c = startCase({ peers: [1], spec: { kind: "outer-only" } });
        try {
          await c.ready();
          const ready = await atBarrier(c, "ready");
          assert(ready.reached && ready.helperPid > 0, "outer-only child live");
          const child = exactOf(ready.helperPid);
          assert(
            (await memberOf(c, child, ready.helperPid, 1)) === "yes",
            "child in H1",
          );
          const detail = await ownerOnly(c, "ready+outer-only");
          assert(await ended(child, 0), "outer-only child ended (exact)");
          return detail;
        } finally {
          await c.close();
        }
      },
    );
  }
  await runRow(
    "NJ07",
    "owner-only termination at ready, seam mirror (S)",
    "S",
    async () => {
      const c = startCase({ adapter: SEAM_ADAPTER, peers: [1] });
      try {
        await c.ready();
        await atBarrier(c, "ready");
        return await ownerOnly(c, "ready");
      } finally {
        await c.close();
      }
    },
  );
};

const nj08 = async () => {
  await runRow(
    "NJ08",
    "two P owners in the same H: A's terminateJob affects only A (P)",
    "P",
    async () => {
      const base = {
        adapter: PRODUCTION_ADAPTER,
        smoke: SMOKE,
        helper: HELPER,
        kind: "role",
      };
      const dirA = join(tmpRoot, `pair-a-${caseCounter + 1}`);
      const dirB = join(tmpRoot, `pair-b-${caseCounter + 1}`);
      mkdirSync(dirA, { recursive: true });
      mkdirSync(dirB, { recursive: true });
      const specA = join(dirA, "spec.json");
      const specB = join(dirB, "spec.json");
      writeFileSync(
        specA,
        JSON.stringify({
          ...base,
          role: "a",
          cmdDir: dirA,
          generations: 2,
          staleReplay: true,
        }),
      );
      writeFileSync(
        specB,
        JSON.stringify({ ...base, role: "b", cmdDir: dirB }),
      );
      const c = startCase({
        peers: [1],
        spec: { role: "pair", children: [specA, specB] },
      });
      const send = (dir, name) => writeFileSync(join(dir, name), "");
      try {
        await c.ready();
        const sentinel = exactOf(c.peers[0]?.pid);
        const byRole = (role, at, g = 1) =>
          c.owner(
            at,
            (r) => r.role === role && (r.g === undefined || r.g === g),
            30000,
          );
        for (const [role, dir] of [
          ["a", dirA],
          ["b", dirB],
        ]) {
          const boot = await byRole(role, "boot");
          assert(
            boot.flavor === "production" && boot.ownerProfile === "nested",
            `owner ${role} production, nested`,
          );
          await byRole(role, "loaded");
          send(dir, "1-create");
          const created = await byRole(role, "created");
          assert(
            created.prepared && exactFacts(created.facts),
            `owner ${role} admitted`,
          );
          send(dir, "1-resume");
          assert((await byRole(role, "ready")).reached, `owner ${role} ready`);
        }
        const readyB = await byRole("b", "ready");
        const bTracker = exactOf((await byRole("b", "created")).pid);
        const bHelper = exactOf(readyB.helperPid);
        const bProbe = exactOf(readyB.probePid);
        const before = await c.command("status");
        send(dirA, "1-force");
        const endA = await byRole("a", "end");
        assert(
          endA.released && endA.trackerExited && endA.outerActive === 0,
          "A: exact T exit and O_a zero",
        );
        for (const exact of [bTracker, bHelper, bProbe, sentinel]) {
          assert(
            await alive(exact),
            "B session and sentinel alive (no cross-session effect)",
          );
        }
        const after = await c.command("status");
        assert(
          activeOf(before, 1) - activeOf(after, 1) === 4,
          "H delta is exactly A's session",
        );
        const stale = await byRole("a", "stale");
        assert(
          stale.resumeStage === "not-prepared" && stale.terminateJob === false,
          "stale A1 calls rejected",
        );
        for (const exact of [bTracker, bHelper, bProbe]) {
          assert(await alive(exact), "B unaffected by stale A1 calls");
        }
        await byRole("a", "loaded", 2);
        send(dirA, "2-create");
        const a2 = await byRole("a", "created", 2);
        assert(a2.prepared, "A2 admitted after release");
        send(dirA, "2-resume");
        assert((await byRole("a", "ready", 2)).reached, "A2 ready");
        send(dirA, "2-stop");
        assert((await byRole("a", "end", 2)).released, "A2 released");
        assert(await alive(bTracker), "B still alive after A2");
        send(dirB, "1-stop");
        assert((await byRole("b", "end")).released, "B released");
        send(dirA, "exit");
        send(dirB, "exit");
        assert(await alive(sentinel), "sentinel alive");
        return "A forced: exact T_a exit and O_a zero; T_b, helper_b, probe_b, sentinel alive; H delta = A's 4 members; stale A1 resume/terminate rejected; A2 admitted and released; B released";
      } finally {
        await c.close();
      }
    },
  );
  record(
    "NJ08",
    "control: offline generation-tag swap",
    "not-run",
    "S",
    "no offline evidence evaluator; stale-generation rejection in the manager is covered by the B3 checker (B08)",
  );
};

const nj09 = async () => {
  await runRow("NJ09", "B2 external-owner r1/r2 (F)", "F", async () => {
    assert(existsSync(B2_SMOKE), "B2 smoke target missing");
    const result = relayedSync(B2_SMOKE, [
      HELPER,
      "--case",
      "external-owner",
      "--iterations",
      "3",
    ]);
    const text = result.stdout ?? "";
    assert(/case=external-owner result=ok/.test(text), "B2 case result=ok");
    assert(!/result=not-run/.test(text), "not a not-run result");
    assert(
      /r1-outer-only inner-member=no inner-active=0 outer-member=yes survived-tracker=yes restart-before-drain=refused drained=yes/.test(
        text,
      ),
      "r1: outer-only child survives T, restart refused before drain, drained",
    );
    assert(
      /r2-tracker-kill-inner tracker-exited=yes helper-exited=yes drain=confirmed host-empty=yes/.test(
        text,
      ),
      "r2: a verified inner member ends on T loss",
    );
    assert(
      /s5-control-no-kill-on-close#\d+ owner-confirmed=yes tracker-survived=yes helper-survived=yes/.test(
        text,
      ),
      "s5 control: survival without kill-on-close",
    );
    return "r1 outer-only survival and drain, r2 inner member ends on T loss, s5 no-kill-on-close control, result=ok (test owner, separate from P)";
  });
  for (let t = 1; t <= TRIALS; t += 1) {
    await runRow(
      "NJ09",
      `outer-only child survives T alone, ends on force, trial ${t} (P)`,
      "P",
      async () => {
        const c = startCase({
          peers: [1],
          spec: { kind: "outer-only", generations: 2 },
        });
        try {
          await c.ready();
          const ready = await atBarrier(c, "ready");
          assert(ready.reached && ready.helperPid > 0, "outer-only child live");
          const child = exactOf(ready.helperPid);
          assert(
            ready.facts.outerActive >= 2,
            "child is an O member (O holds T and the child)",
          );
          c.send("1-terminate-tracker");
          const partial = await c.owner("tracker-terminated");
          assert(
            partial.trackerExited && !partial.drained && !partial.released,
            "T exit alone is not a release",
          );
          assert(partial.outerActive >= 1, "O nonzero");
          assert(await alive(child), "child survives T");
          const deadline = sharedDeadline();
          c.send("1-force");
          const observed = await endedWithin([child], deadline);
          const end = await c.owner("end");
          assert(observed.all, "child exit from force (exact)");
          assert(end.released && end.drained, "drain confirmed");
          await c.owner("loaded", (r) => r.g === 2);
          c.send("2-create");
          assert(
            (await c.owner("created", (r) => r.g === 2)).prepared,
            "restart admitted after release",
          );
          c.send("2-abort");
          assert(
            (await c.owner("end", (r) => r.g === 2, 10000)).released,
            "released",
          );
          await finishOwner(c);
          return `T alone: O nonzero, child alive; force: child exact exit ${observed.text} after the request (owner polls a command file), drained, restart admitted`;
        } finally {
          await c.close();
        }
      },
    );
  }
  record(
    "NJ09",
    "manager auto-force and restart refusal before force",
    "not-run",
    "P",
    "covered under S by the B3 checker (A12, B05); no P manager harness here",
  );
  record(
    "NJ09",
    "Native Core inner-Job query failure / FALSE injection",
    "not-run",
    "S",
    "the qualification target has no inner-Job fault roles; not added in this unit",
  );
};

// ---- E6-QW-B6 helpers ---------------------------------------------------------------

// Documented Host membership of a process the owner creates (Microsoft,
// JOBOBJECT_BASIC_LIMIT_INFORMATION, SILENT_BREAKAWAY_OK): "If the job is
// nested and its immediate job object allows breakaway, the child process
// breaks away from the immediate job object and from each job in the parent
// job chain, moving up the hierarchy until it reaches a job that does not
// permit breakaway. If the immediate job object does not allow breakaway,
// the child process does not break away even if jobs in its parent job chain
// allow it." extraSilent: the owner's own immediate Job below Hn permits
// silent breakaway (a runtime transition observed by NJ14). Only silent
// levels are walked: a BREAKAWAY_OK-only level is not decided by the text
// for silent breakaway, so rows that contain one are "observed" rows.
const predictedMembership = (levels, extraSilent = false) => {
  const chain = [...levels, ...(extraSilent ? ["silent"] : [])];
  let top = chain.length;
  if (/silent/.test(chain[top - 1])) {
    while (top > 0 && /silent/.test(chain[top - 1])) top -= 1;
  }
  return levels.map((_, i) => (i < top ? "yes" : "no"));
};
const membershipText = (values) =>
  values.map((v, i) => `H${i + 1}=${v}`).join(",");
const membershipOf = async (c, exact, pid, n) => {
  const out = [];
  for (let k = 1; k <= n; k += 1) out.push(await memberOf(c, exact, pid, k));
  return out;
};
const SILENT_BREAKAWAY_OK = 0x1000;
const hexFlags = (o) => (o && o.limitsOk ? "0x" + o.flags.toString(16) : "n/a");
// The owner's observed runtime transition (NJ14): whether its immediate Job
// changed across the spawn, and whether the new one permits silent breakaway.
const transitionOf = (self) => {
  const before = self?.before;
  const after = self?.after;
  const changed =
    !!before &&
    !!after &&
    before.limitsOk &&
    after.limitsOk &&
    (before.flags !== after.flags || before.listCount !== after.listCount);
  return {
    changed: changed && before.flags !== after.flags,
    silentAfter: !!after?.limitsOk && (after.flags & SILENT_BREAKAWAY_OK) !== 0,
    text: `${hexFlags(before)} -> ${hexFlags(after)}`,
  };
};

// One admitted generation through ready with exact facts and the expected
// Host membership; returns the exact roles.
const toReady = async (c, levels, expected) => {
  await c.owner("loaded", (r) => r.g === 1);
  c.send("1-create");
  const created = await c.owner("created", (r) => r.g === 1);
  assert(created.prepared, `admitted (stage=${created.stage})`);
  assert(
    exactFacts(created.facts) && created.facts.outerActive === 1,
    "prepared: O exact, handle non-inheritable, owner not in O, O = {T}",
  );
  assert(created.facts.admission === "unsignaled", "capability unsignaled");
  assert(
    created.trackerInOwnerImmediate === 0,
    "T is not in the owner's immediate Job",
  );
  const tracker = exactOf(created.pid);
  const tMem = await membershipOf(c, tracker, created.pid, levels.length);
  assert(
    membershipText(tMem) === membershipText(expected),
    `T membership ${membershipText(tMem)}, documented ${membershipText(expected)}`,
  );
  c.send("1-resume");
  const resumed = await c.owner("resumed", (r) => r.g === 1);
  assert(resumed.resumed && resumed.previousSuspendCount === 1, "resumed once");
  const second = await c.owner("second-resume", (r) => r.g === 1);
  assert(
    !second.resumed && second.stage === "not-prepared",
    "second resume refused",
  );
  const ready = await c.owner("ready", (r) => r.g === 1, 30000);
  assert(
    ready.reached && ready.verdict === "admitted decision=contained",
    `gate ${ready.verdict}`,
  );
  assert(
    /started=yes verified=yes inner-active=1/.test(ready.helper ?? ""),
    "helper verified in its inner Job",
  );
  assert(
    ready.probe === "started=yes capability=absent",
    "probe lacks the capability",
  );
  assert(
    exactFacts(ready.facts) && ready.facts.outerActive === 4,
    "O = T, console host, helper, probe",
  );
  const helper = exactOf(ready.helperPid);
  const probe = exactOf(ready.probePid);
  const hMem = await membershipOf(c, helper, ready.helperPid, levels.length);
  const pMem = await membershipOf(c, probe, ready.probePid, levels.length);
  assert(
    membershipText(hMem) === membershipText(expected) &&
      membershipText(pMem) === membershipText(expected),
    "helper and probe membership as documented",
  );
  return { tracker, helper, probe, membership: membershipText(tMem) };
};
const stopReleased = async (c, roles) => {
  c.send("1-stop");
  const end = await c.owner("end", (r) => r.g === 1, 30000);
  assert(
    end.released && end.trackerExited && end.drained && end.outerActive === 0,
    "released after exit and drain",
  );
  for (const exact of [roles.tracker, roles.helper, roles.probe]) {
    assert(await ended(exact, 0), "exact roles ended");
  }
};

// ---- NJ11 (E6-QW-B6): Host Job hierarchies ----------------------------------------

const nj11 = async () => {
  // Admitted hierarchies whose membership the documentation decides.
  const documented = [
    ["a", ["breakaway"]],
    ["b", ["silent"]],
    ["c", ["silent+breakaway"]],
    ["d", ["silent", "ordinary"]],
    ["e", ["ordinary", "silent"]],
    ["f", ["ordinary", "silent", "silent"]],
    ["g", ["ordinary", "silent+breakaway"]],
    ["h", ["silent", "silent"]],
  ];
  for (const [name, levels] of documented) {
    const expected = predictedMembership(levels);
    for (let t = 1; t <= TRIALS; t += 1) {
      await runRow(
        "NJ11",
        `(${name}) ${levels.join(" > ")}, trial ${t} (P)`,
        "P",
        async () => {
          const c = startCase({ levels, peers: [1] });
          try {
            const ready = await c.ready();
            assert(
              ready.includes(`specs=${levels.join(",")}`),
              "configuration read back",
            );
            await admittedRun(c, { levels: levels.length, expected });
            await finishOwner(c);
            return `admitted; T, helper, probe ${membershipText(expected)} (documented); O flags exact; released`;
          } finally {
            await c.close();
          }
        },
      );
    }
  }
  // Observed rows: the documentation does not decide them.
  await runRow(
    "NJ11",
    "(i) breakaway > silent: observed membership (P)",
    "P",
    async () => {
      const levels = ["breakaway", "silent"];
      const c = startCase({ levels, peers: [1] });
      try {
        await c.ready();
        await c.owner("loaded");
        c.send("1-create");
        const created = await c.owner("created");
        assert(
          created.prepared && exactFacts(created.facts),
          `admitted (${created.stage})`,
        );
        const mem = await membershipOf(c, exactOf(created.pid), created.pid, 2);
        c.send("1-abort");
        assert((await c.owner("end", () => true, 10000)).released, "released");
        await finishOwner(c);
        return `observed T ${membershipText(mem)} (BREAKAWAY_OK alone ${mem[0] === "yes" ? "stopped" : "did not stop"} the silent upward breakaway here)`;
      } finally {
        await c.close();
      }
    },
  );
  await runRow(
    "NJ11",
    "(j) ui-exitwindows > silent: ancestor UI restriction, observed (P)",
    "P",
    async () => {
      const levels = ["ui-exitwindows", "silent"];
      const c = startCase({ levels, peers: [1] });
      try {
        await c.ready();
        await c.owner("loaded");
        c.send("1-create");
        const created = await c.owner("created");
        if (!created.prepared) {
          await finishOwner(c);
          return `observed: creation refused (stage=${created.stage})`;
        }
        assert(exactFacts(created.facts), "exact facts");
        const mem = await membershipOf(c, exactOf(created.pid), created.pid, 2);
        c.send("1-abort");
        assert((await c.owner("end", () => true, 10000)).released, "released");
        await finishOwner(c);
        return `observed: admitted, T ${membershipText(mem)} (the ancestor's UI restriction applies to T where it is a member)`;
      } finally {
        await c.close();
      }
    },
  );
  await runRow(
    "NJ11",
    "(k) silent > ui-exitwindows: immediate UI restriction refused (P)",
    "P",
    async () => {
      const c = startCase({ levels: ["silent", "ui-exitwindows"], peers: [1] });
      try {
        await c.ready();
        await refusedRun(c, "host-policy-unsupported");
        await finishOwner(c);
        return "stage=host-policy-unsupported before creation";
      } finally {
        await c.close();
      }
    },
  );
  // An admissible policy is no promise that creation succeeds: an active-
  // process cap where breakaway stops still refuses creation; where the
  // capped Host permits silent breakaway it does not apply to T.
  for (const [name, levels, admitted] of [
    ["(l) ordinary (capped) > silent", ["ordinary", "silent"], false],
    ["(m) silent (capped)", ["silent"], true],
  ]) {
    await runRow(
      "NJ11",
      `${name}: H1 active-process cap at the exact count (P)`,
      "P",
      async () => {
        const c = startCase({ levels, peers: [1] });
        try {
          await c.ready();
          await c.owner("loaded");
          const before = await c.command("status");
          const active = limitCountOf(before, 1);
          assert(
            (await c.command(`limit-active 1 ${active}`)) === "limit-active ok",
            "cap applied and read back",
          );
          c.send("1-create");
          const created = await c.owner("created");
          if (!admitted) {
            // The policy admits this owner; creation itself must fail
            // (the cap applies where breakaway stops), not P1.
            assert(
              created.stage === "create-process-failed" &&
                !created.prepared &&
                !created.childCreated,
              `creation-failure path expected (stage=${created.stage})`,
            );
            await finishOwner(c);
            return `policy admitted; CreateProcessW refused under the ancestor's cap: stage=${created.stage}`;
          }
          assert(
            created.prepared && exactFacts(created.facts),
            `admitted (${created.stage})`,
          );
          const mem = await membershipOf(
            c,
            exactOf(created.pid),
            created.pid,
            levels.length,
          );
          assert(
            membershipText(mem) === membershipText(predictedMembership(levels)),
            "documented membership",
          );
          c.send("1-abort");
          assert(
            (await c.owner("end", () => true, 10000)).released,
            "released",
          );
          await finishOwner(c);
          return `admitted outside the capped Host (it permits silent breakaway): T ${membershipText(mem)}`;
        } finally {
          await c.close();
        }
      },
    );
  }
  for (const [fault, stage] of [
    ["host-limit-query-failure", "owner-profile-unverified"],
    ["host-policy-change-at-resume", "host-policy-unsupported"],
  ]) {
    await runRow(
      "NJ11",
      `unreadable limits / final recheck (${fault}) (S)`,
      "S",
      async () => {
        const c = startCase({
          adapter: SEAM_ADAPTER,
          peers: [1],
          spec: { fault },
        });
        try {
          await c.ready();
          await c.owner("loaded");
          c.send("1-create");
          const created = await c.owner("created");
          if (!created.prepared) {
            assert(
              created.stage === stage && !created.childCreated,
              `stage=${created.stage}`,
            );
            return `stage=${stage}, no creation`;
          }
          c.send("1-resume");
          const resumed = await c.owner("resumed");
          assert(resumed.stage === stage, `stage=${resumed.stage}`);
          assert(
            (await c.owner("end", () => true, 10000)).released,
            "released",
          );
          return `stage=${stage} at the final barrier, released`;
        } finally {
          await c.close();
        }
      },
    );
  }
};

// ---- NJ14 (E6-QW-B6): a real ordinary child_process spawn before admission ----------

// The owner makes one ordinary (non-detached) spawnSync before it loads the
// adapter. The runtime's own Job transition is recorded as observed (libuv
// 1.47+ adds the spawning process to its process-global Job with
// SILENT_BREAKAWAY_OK; assignment can fail, and a future libuv may not do
// it). The documented membership follows the observed transition.
const flippedHosts = [
  ["ordinary", ["ordinary"]],
  ["silent", ["silent"]],
];
const nj14 = async () => {
  const owners = [["Node.js", null]];
  if (electronPath) owners.push(["actual Electron main", electronPath]);
  else
    record(
      "NJ14",
      "actual Electron main owner (P)",
      "not-run",
      "P",
      "no Electron executable available",
    );
  for (const [ownerName, electron] of owners) {
    for (const [hostName, levels] of flippedHosts) {
      const trials = electron ? 1 : TRIALS;
      for (let t = 1; t <= trials; t += 1) {
        await runRow(
          "NJ14",
          `${ownerName} owner after an ordinary spawn, ${hostName} Host, trial ${t} (P)`,
          "P",
          async () => {
            const c = startCase({
              levels,
              peers: [1],
              electron,
              spec: { flip: true },
            });
            try {
              await c.ready();
              const sentinel = exactOf(c.peers[0]?.pid);
              const boot = await c.owner("boot", () => true, 30000);
              assert(
                boot.flavor === "production" && boot.seamExports === false,
                "production adapter alone",
              );
              assert(
                !electron || boot.electronMain === true,
                "actual Electron main process",
              );
              const self = await c.owner("self");
              const tr = transitionOf(self);
              const expected = predictedMembership(
                levels,
                tr.changed && tr.silentAfter,
              );
              const roles = await toReady(c, levels, expected);
              await stopReleased(c, roles);
              assert(await alive(sentinel), "sentinel alive");
              await finishOwner(c);
              return `runtime transition observed: ${tr.changed ? "yes" : "no"} (owner immediate ${tr.text}); T/helper/probe ${roles.membership} (documented); T not in the owner's immediate Job; O exact; capability private; helper in I; released`;
            } finally {
              await c.close();
            }
          },
        );
      }
    }
  }
};

// ---- NJ15 (E6-QW-B6): descendant containment under silent hosts --------------------

const silentHosts = [
  ["silent", ["silent"], false],
  ["ordinary + ordinary spawn", ["ordinary"], true],
  ["silent + ordinary spawn", ["silent"], true],
];
// The adversarial tracker's complete report, in order: the explicit breakaway
// out of O is refused, its own nested silent Job is set up, and both
// descendant variants are created through that Job.
const DESCENDANT_VARIANTS = Object.freeze([
  "via-silent-nested",
  "via-nested-explicit",
]);
class ObservationRejected extends Error {
  constructor(code, detail) {
    super(`descendant observation rejected (${code}): ${detail}`);
    this.code = code;
  }
}
// Returns the two expected descendants { pid, how }, or throws. Nothing that
// is missing, failed, duplicated, or unexpected is ever skipped.
const expectedDescendants = (ready, trackerPid) => {
  const need = (ok, code, detail) => {
    if (!ok) throw new ObservationRejected(code, detail);
  };
  const { lines, kids } = ready;
  const only = (prefix) => {
    const found = lines.filter((l) => l.startsWith(`${prefix} `));
    return found.length === 1 ? found[0].slice(prefix.length + 1) : null;
  };
  need(ready.reached === true, "incomplete", "the role did not finish");
  need(
    only("explicit-breakaway") === "created=no error=5",
    "explicit-breakaway",
    "explicit breakaway from O must be refused (ERROR_ACCESS_DENIED)",
  );
  need(
    only("nested-silent-job") === "assigned=yes error=0",
    "nested-setup",
    "the private nested silent Job must be created and self-assigned",
  );
  for (const how of DESCENDANT_VARIANTS) {
    need(
      only(how) === "created=yes" && kids.some((k) => k.how === how),
      "missing-descendant",
      `${how} must be created and identified`,
    );
  }
  need(
    kids.length === DESCENDANT_VARIANTS.length,
    "descendant-count",
    "exactly one descendant per variant",
  );
  need(
    kids.every((k) => Number.isSafeInteger(k.pid) && k.pid > 0) &&
      new Set([trackerPid, ...kids.map((k) => k.pid)]).size === kids.length + 1,
    "identity",
    "descendant identities must be valid and distinct",
  );
  need(
    lines.length === 3 + DESCENDANT_VARIANTS.length && lines.at(-1) === "done",
    "unexpected-output",
    "only the expected report lines",
  );
  return kids;
};

// One adversarial session. Every reported process is held by exact identity
// before its report is judged, so a rejected observation still ends with
// each of them confirmed gone.
const adversarialCase = async ({ levels, flip, escapeeFault = null }) => {
  const c = startCase({
    levels,
    peers: [1],
    spec: { kind: "escapee", flip, escapeeFault },
  });
  const held = [];
  let failure = null;
  let detail = null;
  try {
    await c.ready();
    held.push(exactOf(c.ownerPid));
    await c.owner("loaded");
    c.send("1-create");
    const created = await c.owner("created");
    assert(
      created.prepared && exactFacts(created.facts),
      `admitted (${created.stage})`,
    );
    const tracker = exactOf(created.pid);
    held.push(tracker);
    c.send("1-resume");
    const ready = await c.owner("ready", () => true, 30000);
    const exacts = new Map(ready.kids.map((k) => [k.pid, exactOf(k.pid)]));
    held.push(...exacts.values());
    const kids = expectedDescendants(ready, created.pid);
    const descendants = kids.map((k) => exacts.get(k.pid));
    for (const [i, exact] of descendants.entries()) {
      if (!(await alive(exact))) {
        throw new ObservationRejected(
          "not-live",
          `${kids[i].how} must be live before outer termination`,
        );
      }
      assert(
        BigInt(exact.creationTime) >= BigInt(tracker.creationTime),
        "descendant identity is not older than its tracker",
      );
    }
    assert(await alive(tracker), "tracker live before outer termination");
    assert(
      exactFacts(ready.facts) &&
        ready.facts.outerActive >= 1 + descendants.length,
      "tracker and both descendants counted in O",
    );
    const deadline = sharedDeadline();
    c.send("1-force");
    const observed = await endedWithin([tracker, ...descendants], deadline);
    assert(
      observed.all,
      `containment: the tracker or a descendant was not observed ended within the shared ${BUDGET_MS} ms deadline`,
    );
    const end = await c.owner("end");
    assert(
      end.released && end.trackerExited && end.drained && end.outerActive === 0,
      "outer drain confirmed",
    );
    await finishOwner(c);
    detail = `explicit breakaway refused; own nested silent Job assigned; exactly ${kids.map((k) => k.how).join(" + ")} created, distinct and live; tracker and both ended by exact O termination ${observed.text}; drained`;
  } catch (error) {
    failure = error;
  }
  await c.close();
  // Identities that could not be held were already rejected above.
  const exacts = held.filter((e) => e !== null);
  if (exacts.length > 0) {
    const cleaned = await endedWithin(exacts, sharedDeadline());
    if (!cleaned.all) {
      throw new Error(
        `containment: unaccounted fixture process after cleanup${failure ? ` (first failure: ${failure.message})` : ""}`,
      );
    }
  }
  if (failure) throw failure;
  return detail;
};

const descendantReportControls = () => {
  const trackerPid = 4;
  const complete = () => ({
    reached: true,
    lines: [
      "explicit-breakaway created=no error=5",
      "nested-silent-job assigned=yes error=0",
      "via-silent-nested created=yes",
      "via-nested-explicit created=yes",
      "done",
    ],
    kids: [
      { pid: 8, how: "via-silent-nested" },
      { pid: 12, how: "via-nested-explicit" },
    ],
  });
  assert(
    expectedDescendants(complete(), trackerPid).length === 2,
    "the complete report is accepted",
  );
  const vectors = [
    ["empty descendants", "missing-descendant", (r) => (r.kids = [])],
    ["one identity missing", "missing-descendant", (r) => r.kids.pop()],
    [
      "variant creation failed",
      "missing-descendant",
      (r) => (r.lines[2] = "via-silent-nested created=no error=5"),
    ],
    ["variant line missing", "missing-descendant", (r) => r.lines.splice(3, 1)],
    [
      "variant identified twice, other absent",
      "missing-descendant",
      (r) => (r.kids[1].how = "via-silent-nested"),
    ],
    [
      "extra descendant",
      "descendant-count",
      (r) => r.kids.push({ pid: 16, how: "via-silent-nested" }),
    ],
    ["shared identity", "identity", (r) => (r.kids[1].pid = r.kids[0].pid)],
    ["tracker identity", "identity", (r) => (r.kids[0].pid = trackerPid)],
    ["invalid identity", "identity", (r) => (r.kids[0].pid = 0)],
    [
      "nested Job not assigned",
      "nested-setup",
      (r) => (r.lines[1] = "nested-silent-job assigned=no error=5"),
    ],
    ["nested Job line missing", "nested-setup", (r) => r.lines.splice(1, 1)],
    [
      "nested Job line repeated",
      "nested-setup",
      (r) => r.lines.splice(1, 0, r.lines[1]),
    ],
    [
      "explicit breakaway created",
      "explicit-breakaway",
      (r) => (r.lines[0] = "explicit-breakaway created=yes"),
    ],
    ["role unfinished", "incomplete", (r) => (r.reached = false)],
    [
      "unexpected line",
      "unexpected-output",
      (r) => r.lines.splice(4, 0, "other"),
    ],
  ];
  for (const [name, code, mutate] of vectors) {
    const report = complete();
    mutate(report);
    let rejected = null;
    try {
      expectedDescendants(report, trackerPid);
    } catch (error) {
      rejected = error.code ?? "error";
    }
    assert(rejected === code, `${name}: ${rejected}, expected ${code}`);
  }
  return `complete report accepted; ${vectors.length}/${vectors.length} incomplete reports rejected with the expected reason`;
};

const deadlineControls = async () => {
  let now = 5000;
  const clock = () => now;
  const deadline = sharedDeadline(BUDGET_MS, clock);
  const budgets = [];
  const waitTaking = (ms, result) => (_, budget) => {
    budgets.push(budget);
    now += ms;
    return Promise.resolve(result);
  };
  const exact = {};
  assert(
    (await endedWithin([exact], deadline, waitTaking(1500.5, true))).all,
    "an end within the budget counts",
  );
  assert(
    !(await endedWithin([exact], deadline, waitTaking(600, true))).all,
    "an end observed after the shared deadline does not count",
  );
  await endedWithin([exact], deadline, waitTaking(0, false));
  assert(
    budgets.join() === "2000,499,0",
    "each wait gets only the remaining shared budget",
  );
  for (const incomplete of [[], [null], [exact, undefined]]) {
    let refused = false;
    try {
      await endedWithin(incomplete, sharedDeadline(), waitTaking(0, true));
    } catch {
      refused = true;
    }
    assert(refused, "an incomplete identity set is refused");
  }
  // A wall-clock step in either direction must not move a running deadline.
  const wallClock = Date.now;
  try {
    for (const step of [-3600000, 3600000]) {
      const running = sharedDeadline();
      Date.now = () => wallClock() + step;
      const left = running.remaining();
      assert(
        left > 0 && left <= BUDGET_MS && running.elapsed() < BUDGET_MS,
        "a wall-clock step moved the deadline",
      );
      Date.now = wallClock;
    }
  } finally {
    Date.now = wallClock;
  }
  // A live process (this observer) is never reported as ended.
  const live = sharedDeadline(100);
  const observed = await endedWithin([exactOf(process.pid)], live);
  assert(!observed.all, "a live process is not an end");
  return "remaining budget shared and shrinking; late, empty and unheld observations refused; wall-clock steps ignored; a live process never counts as ended";
};

const nj15 = async () => {
  for (const [hostName, levels, flip] of silentHosts) {
    for (let t = 1; t <= TRIALS; t += 1) {
      await runRow(
        "NJ15",
        `outer-only survivor: exact force, drain, fresh admission (${hostName}), trial ${t} (P)`,
        "P",
        async () => {
          const c = startCase({
            levels,
            peers: [1],
            spec: { kind: "outer-only", generations: 2, flip },
          });
          try {
            await c.ready();
            await c.owner("loaded", (r) => r.g === 1);
            c.send("1-create");
            const created = await c.owner("created", (r) => r.g === 1);
            assert(
              created.prepared && exactFacts(created.facts),
              `admitted (${created.stage})`,
            );
            c.send("1-resume");
            const ready = await c.owner("ready", (r) => r.g === 1, 30000);
            assert(
              ready.reached && ready.helperPid > 0,
              "outer-only child live",
            );
            const child = exactOf(ready.helperPid);
            const mem = await membershipOf(
              c,
              child,
              ready.helperPid,
              levels.length,
            );
            assert(ready.facts.outerActive >= 2, "child counted in O");
            c.send("1-terminate-tracker");
            const partial = await c.owner("tracker-terminated");
            assert(
              partial.trackerExited && !partial.drained && !partial.released,
              "T exit alone is not a release",
            );
            assert(await alive(child), "outer-only child survives T");
            const deadline = sharedDeadline();
            c.send("1-force");
            const observed = await endedWithin([child], deadline);
            assert(
              observed.all,
              `survivor ended by exact outer termination within ${BUDGET_MS} ms`,
            );
            const end = await c.owner("end", (r) => r.g === 1);
            assert(
              end.released && end.drained && end.outerActive === 0,
              "drain confirmed",
            );
            await c.owner("loaded", (r) => r.g === 2);
            c.send("2-create");
            const g2 = await c.owner("created", (r) => r.g === 2);
            assert(
              g2.prepared && exactFacts(g2.facts) && g2.facts.outerActive === 1,
              "fresh session admitted",
            );
            c.send("2-abort");
            assert(
              (await c.owner("end", (r) => r.g === 2, 10000)).released,
              "fresh session released",
            );
            await finishOwner(c);
            return `survivor Host ${membershipText(mem)} (recorded); survived T; force ended it ${observed.text}; drained; generation 2 admitted and released`;
          } finally {
            await c.close();
          }
        },
      );
    }
    await runRow(
      "NJ15",
      `adversarial descendant cannot leave O (${hostName}) (P)`,
      "P",
      () => adversarialCase({ levels, flip }),
    );
  }
  // Negative controls (E6-QW-B6-I-R1): the same case with a deliberately
  // incomplete descendant must be rejected, for the expected reason.
  for (const [fault, code, what] of [
    ["nested-assign", "nested-setup", "nested Job setup fails, no descendant"],
    ["omit-silent-nested", "missing-descendant", "ordinary variant missing"],
    ["omit-nested-explicit", "missing-descendant", "explicit variant missing"],
    ["exited-descendant", "not-live", "a descendant ended beforehand"],
  ]) {
    await runRow(
      "NJ15",
      `negative control: ${what} -> ${code} (P)`,
      "P",
      async () => {
        let rejected = null;
        try {
          await adversarialCase({
            levels: ["silent"],
            flip: true,
            escapeeFault: fault,
          });
        } catch (error) {
          if (!(error instanceof ObservationRejected)) throw error;
          rejected = error.code;
        }
        assert(rejected !== null, "an incomplete observation was accepted");
        assert(rejected === code, `rejected as ${rejected}, expected ${code}`);
        return `rejected (${rejected}); every held fixture process confirmed ended by cleanup`;
      },
    );
  }
  await runRow(
    "NJ15",
    "negative control: synthetic descendant reports (no process)",
    "control",
    async () => descendantReportControls(),
  );
  await runRow(
    "NJ15",
    "negative control: shared monotonic deadline (synthetic clock; one live process)",
    "control",
    async () => deadlineControls(),
  );
};

// ---- NJ16 (E6-QW-B6): owner loss, isolation, synthetic Host termination ------------

// The supervisor's own report (steady clock from its request). The verdict on
// the owner, T, helper, and probe is the checker's shared deadline, which
// starts before the request is sent.
const assertOwnerKilled = (c, result) =>
  assert(
    c.field(result, "requested") === "yes" &&
      c.field(result, "owner-ended") === "yes" &&
      Number(c.field(result, "last-end-ms")) <= BUDGET_MS,
    "owner termination requested and observed",
  );

const nj16 = async () => {
  for (const [hostName, levels, flip] of silentHosts) {
    for (let t = 1; t <= TRIALS; t += 1) {
      await runRow(
        "NJ16",
        `owner-only termination at ready (${hostName}), trial ${t} (P)`,
        "P",
        async () => {
          const c = startCase({ levels, peers: [1], spec: { flip } });
          try {
            await c.ready();
            const sentinel = exactOf(c.peers[0]?.pid);
            const tr = transitionOf(await c.owner("self"));
            const roles = await toReady(
              c,
              levels,
              predictedMembership(levels, flip && tr.changed && tr.silentAfter),
            );
            const owner = exactOf(c.ownerPid);
            const deadline = sharedDeadline();
            const [result, observed] = await Promise.all([
              c.command(`kill-owner-observe ${BUDGET_MS}`, BUDGET_MS + 5000),
              endedWithin(
                [owner, roles.tracker, roles.helper, roles.probe],
                deadline,
              ),
            ]);
            assertOwnerKilled(c, result);
            assert(
              observed.all,
              `containment: owner/T/helper/probe not all ended within the shared ${BUDGET_MS} ms deadline`,
            );
            assert(
              c.field(result, "peers-alive") === "1/1" &&
                (await alive(sentinel)),
              "sentinel unaffected",
            );
            assert(
              c.field(result, "live-others") === "0",
              `unaccounted live member in H (${c.field(result, "live-others")})`,
            );
            const viaHost = roles.membership
              .split(",")
              .some((m) => m.endsWith("=yes"));
            return `owner killed; T/helper/probe (Host ${roles.membership}) ended within the shared ${BUDGET_MS} ms deadline ${viaHost ? "(also Host members)" : "by owner loss alone (O handle closed; not Host members)"}; sentinel alive`;
          } finally {
            await c.close();
          }
        },
      );
    }
  }
  if (electronPath) {
    await runRow(
      "NJ16",
      "owner-only termination, actual Electron main owner after an ordinary spawn (P)",
      "P",
      async () => {
        const levels = ["ordinary"];
        const c = startCase({
          levels,
          peers: [1],
          electron: electronPath,
          spec: { flip: true },
        });
        try {
          await c.ready();
          const tr = transitionOf(await c.owner("self", () => true, 30000));
          const roles = await toReady(
            c,
            levels,
            predictedMembership(levels, tr.changed && tr.silentAfter),
          );
          const owner = exactOf(c.ownerPid);
          const deadline = sharedDeadline();
          const [result, observed] = await Promise.all([
            c.command(`kill-owner-observe ${BUDGET_MS}`, BUDGET_MS + 5000),
            endedWithin(
              [owner, roles.tracker, roles.helper, roles.probe],
              deadline,
            ),
          ]);
          assertOwnerKilled(c, result);
          assert(
            observed.all,
            `containment: owner/T/helper/probe not all ended within ${BUDGET_MS} ms`,
          );
          assert(
            c.field(result, "peers-alive") === "1/1",
            "sentinel unaffected",
          );
          return `Electron main killed (runtime transition ${tr.text}); T/helper/probe ended within the shared ${BUDGET_MS} ms deadline; sentinel alive`;
        } finally {
          await c.close();
        }
      },
    );
  } else {
    record(
      "NJ16",
      "owner-only termination, actual Electron main owner (P)",
      "not-run",
      "P",
      "no Electron executable available",
    );
  }
  for (let t = 1; t <= TRIALS; t += 1) {
    await runRow(
      "NJ16",
      `independent sessions (silent + ordinary spawn): one owner killed, trial ${t} (P)`,
      "P",
      async () => {
        const levels = ["silent"];
        const a = startCase({ levels, peers: [1], spec: { flip: true } });
        const b = startCase({ levels, peers: [1], spec: { flip: true } });
        try {
          await a.ready();
          await b.ready();
          const ta = transitionOf(await a.owner("self"));
          const tb = transitionOf(await b.owner("self"));
          const ra = await toReady(
            a,
            levels,
            predictedMembership(levels, ta.changed && ta.silentAfter),
          );
          const rb = await toReady(
            b,
            levels,
            predictedMembership(levels, tb.changed && tb.silentAfter),
          );
          const owner = exactOf(a.ownerPid);
          const deadline = sharedDeadline();
          const [result, observed] = await Promise.all([
            a.command(`kill-owner-observe ${BUDGET_MS}`, BUDGET_MS + 5000),
            endedWithin([owner, ra.tracker, ra.helper, ra.probe], deadline),
          ]);
          assertOwnerKilled(a, result);
          assert(
            observed.all,
            "containment: session A did not end within the deadline",
          );
          for (const exact of [rb.tracker, rb.helper, rb.probe]) {
            assert(
              await alive(exact),
              "cross-session: a session B member ended",
            );
          }
          await stopReleased(b, rb);
          await finishOwner(b);
          return "A's owner killed: A's T/helper/probe ended within the shared deadline; B's T/helper/probe alive, then B stopped normally and released";
        } finally {
          await a.close();
          await b.close();
        }
      },
    );
  }
  for (const [name, levels, k] of [
    ["silent H1, H1 terminated", ["silent"], 1],
    ["ordinary H1 > silent H2, H1 terminated", ["ordinary", "silent"], 1],
    ["ordinary H1 > silent H2, H2 terminated", ["ordinary", "silent"], 2],
  ]) {
    await runRow(
      "NJ16",
      `synthetic Host Job termination (laboratory Job only): ${name} (P)`,
      "P",
      async () => {
        const c = startCase({ levels, peers: [1] });
        try {
          await c.ready();
          const expected = predictedMembership(levels);
          const roles = await toReady(c, levels, expected);
          const owner = exactOf(c.ownerPid);
          const deadline = sharedDeadline();
          const [result, observed] = await Promise.all([
            c.command(
              `terminate-level-observe ${k} ${BUDGET_MS}`,
              BUDGET_MS + 5000,
            ),
            endedWithin(
              [owner, roles.tracker, roles.helper, roles.probe],
              deadline,
            ),
          ]);
          assert(
            c.field(result, "requested") === "yes" &&
              c.field(result, "snapshot") === "complete",
            "level snapshot and request",
          );
          assert(
            c.field(result, "within") === "yes" &&
              c.field(result, "owner") === "ended" &&
              Number(c.field(result, "last-end-ms")) <= BUDGET_MS,
            "level members and owner ended",
          );
          assert(
            observed.all,
            `containment: owner/T/helper/probe not all ended within ${BUDGET_MS} ms`,
          );
          const direct = expected[k - 1] === "yes";
          return `T/helper/probe Host ${roles.membership}; ended within the shared ${BUDGET_MS} ms deadline ${direct ? "as members of the terminated Host Job (direct Host cleanup)" : "through the owner's loss (not members of the terminated Host Job)"}`;
        } finally {
          await c.close();
        }
      },
    );
  }
};

// ---- NJ17 (E6-QW-B6): seam negative controls under silent + ordinary spawn ----------

const nj17 = async () => {
  const levels = ["silent"];
  for (const [fault, stage, phase] of [
    ["owner-profile-query-failure", "owner-profile-unverified", "create"],
    ["host-limit-query-failure", "owner-profile-unverified", "create"],
    ["host-ui-query-failure", "owner-profile-unverified", "create"],
    ["host-policy-change-before-create", "host-policy-unsupported", "create"],
    ["not-member", "not-member", "any"],
    ["query-failure", "membership-query-failed", "any"],
    ["final-not-member", "not-member", "resume"],
    ["final-query-failure", "membership-query-failed", "resume"],
    ["final-limits-changed", "job-limits-failed", "resume"],
    ["final-tracker-not-live", "tracker-not-live", "resume"],
    ["host-policy-change-at-resume", "host-policy-unsupported", "resume"],
    ["host-query-failure-at-resume", "owner-profile-unverified", "resume"],
    ["owner-profile-change-at-resume", "owner-profile-unverified", "resume"],
    ["observer-partial", "observer-failed", "resume"],
  ]) {
    await runRow("NJ17", `${fault} -> ${stage} (S)`, "S", async () => {
      const c = startCase({
        adapter: SEAM_ADAPTER,
        levels,
        peers: [1],
        spec: { fault, flip: true },
      });
      try {
        await c.ready();
        await c.owner("loaded");
        c.send("1-create");
        const created = await c.owner("created");
        let refusal = created.stage;
        if (phase === "create") {
          assert(
            !created.prepared && !created.childCreated,
            "refused before any child",
          );
        } else if (created.prepared) {
          assert(phase !== "create", "admitted");
          assert(
            created.facts.admission === "unsignaled",
            "capability unsignaled",
          );
          c.send("1-resume");
          const resumed = await c.owner("resumed");
          refusal = resumed.stage;
          assert(!resumed.resumed, "not resumed");
        }
        assert(refusal === stage, `stage=${refusal}`);
        if (phase === "create") {
          await finishOwner(c);
          return `stage=${stage} before any child`;
        }
        const end = await c.owner("end", () => true, 15000);
        assert(
          end.released && end.facts?.admission !== "signaled",
          "never signaled; end confirmed",
        );
        await finishOwner(c);
        return `stage=${stage}; capability never signaled; end confirmed`;
      } finally {
        await c.close();
      }
    });
  }
  for (const [fault, stage] of [
    ["resume-count", "resume-count"],
    ["resume-failure", "resume-failed"],
  ]) {
    await runRow("NJ17", `${fault} -> ${stage} (S)`, "S", async () => {
      const c = startCase({
        adapter: SEAM_ADAPTER,
        levels,
        peers: [1],
        spec: { fault, flip: true },
      });
      try {
        await c.ready();
        await c.owner("loaded");
        c.send("1-create");
        assert((await c.owner("created")).prepared, "prepared");
        c.send("1-resume");
        const resumed = await c.owner("resumed");
        assert(
          !resumed.resumed && resumed.stage === stage,
          `stage=${resumed.stage}`,
        );
        const end = await c.owner("end", () => true, 15000);
        assert(end.released, "end confirmed");
        await finishOwner(c);
        return `stage=${stage} (the barrier signals before ResumeThread); end confirmed`;
      } finally {
        await c.close();
      }
    });
  }
  for (const fault of ["termination-unconfirmed", "drain-unconfirmed"]) {
    await runRow(
      "NJ17",
      `${fault}: no release while unconfirmed (S)`,
      "S",
      async () => {
        const c = startCase({
          adapter: SEAM_ADAPTER,
          levels,
          peers: [1],
          spec: { fault, flip: true },
        });
        try {
          await c.ready();
          await c.owner("loaded");
          c.send("1-create");
          assert((await c.owner("created")).prepared, "prepared");
          c.send("1-abort");
          const end = await c.owner("end", () => true, 15000);
          assert(
            !end.released && end.facts?.jobHeld === true,
            `released=${end.released}`,
          );
          return "released=false, outer Job retained (manager restart fencing: B3 B06)";
        } finally {
          await c.close();
        }
      },
    );
  }
  await runRow(
    "NJ17",
    "host-silent-observed: synthetic SILENT_BREAKAWAY_OK admitted (positive control) (S)",
    "S",
    async () => {
      const c = startCase({
        adapter: SEAM_ADAPTER,
        peers: [1],
        spec: { fault: "host-silent-observed" },
      });
      try {
        await c.ready();
        await c.owner("loaded");
        c.send("1-create");
        const created = await c.owner("created");
        assert(
          created.prepared && exactFacts(created.facts),
          `stage=${created.stage}`,
        );
        c.send("1-abort");
        assert((await c.owner("end", () => true, 10000)).released, "released");
        await finishOwner(c);
        return "admitted with exact facts, released";
      } finally {
        await c.close();
      }
    },
  );
};

const nj12 = async () => {
  let sequence = 0;
  for (const point of [
    "before-create",
    "after-create",
    "after-proof",
    "during-publication",
    "before-signal",
    "after-signal",
    "after-resume",
  ]) {
    await runRow("NJ12", `owner loss at ${point} (S)`, "S", async () => {
      sequence += 1;
      const c = startCase({
        adapter: SEAM_ADAPTER,
        peers: [1],
        spec: { fault: `pause-${point}` },
      });
      try {
        await c.ready();
        await c.owner("loaded");
        const before = await c.command("status");
        c.send("1-create");
        if (["before-signal", "after-signal", "after-resume"].includes(point)) {
          await c.owner("created");
          c.send("1-resume");
        }
        await c.pause(point);
        const detail = await ownerOnly(c, `#${sequence} ${point}`);
        if (point === "before-create") {
          assert(activeOf(before, 1) >= 1, "baseline");
        }
        return detail;
      } finally {
        await c.close();
      }
    });
  }
  await runRow(
    "NJ12",
    "owner loss after generation commit (prepared, before resume) (S)",
    "S",
    async () => {
      const c = startCase({ adapter: SEAM_ADAPTER, peers: [1] });
      try {
        await c.ready();
        await atBarrier(c, "prepared");
        return await ownerOnly(c, "prepared");
      } finally {
        await c.close();
      }
    },
  );
  record(
    "NJ12",
    "P at prepared, gate, and ready barriers",
    "delegated",
    "P",
    "the NJ07 rows above",
  );
  record(
    "NJ12",
    "interrupted-call supplement (100 attempts per boundary)",
    "not-run",
    "S",
    "not executed in this unit",
  );
  record(
    "NJ12",
    "F: terminate only T around helper creation while D survives",
    "not-run",
    "F",
    "no native fixture variant in this unit",
  );
};

// ---- main ---------------------------------------------------------------------------

writeFileSync(ownerScript, OWNER);
writeFileSync(trackerFixture, TRACKER_FIXTURE);
writeFileSync(helperFixture, HELPER_FIXTURE);
let exitCode = 0;
try {
  for (const path of [
    PRODUCTION_ADAPTER,
    SEAM_ADAPTER,
    HOST_JOB_FIXTURE,
    SELF_PROBE,
    SMOKE,
    HELPER,
  ]) {
    assert(existsSync(path), "a required build output is missing");
  }
  observer = (() => {
    const module = { exports: {} };
    process.dlopen(module, SEAM_ADAPTER);
    return module.exports;
  })();
  const ambient = observer.testSeamOwnerPolicy();
  record(
    "ambient",
    "this host's ambient owner (recorded separately)",
    "observed",
    "ambient",
    `owner-profile=${ambient.profile} decision=${ambient.decision}`,
  );
  await nj01();
  await nj02();
  await nj03();
  await nj04();
  await nj05();
  await nj06();
  await nj07();
  await nj08();
  await nj09();
  record(
    "NJ10",
    "unconfirmed termination, publication and restart",
    "delegated",
    "S",
    "the changed B3 checker (A13, A19, A23, A26-A30, B06, B09, B13-B16) and B4 checker (A14, A15, B02)",
  );
  await nj11();
  await nj12();
  await nj14();
  await nj15();
  await nj16();
  await nj17();
  record(
    "NJ13",
    "B2-B4, AL-0 and legacy regressions",
    "delegated",
    "P/S/F",
    "the B3/B4 checkers, B2 smoke, AL-0 runtime rejection, MA static and AG-Q self-test",
  );
} catch (error) {
  record(
    "setup",
    "campaign setup",
    "fail",
    "-",
    String(error?.message ?? error),
  );
} finally {
  try {
    rmSync(tmpRoot, {
      recursive: true,
      force: true,
      maxRetries: 20,
      retryDelay: 100,
    });
  } catch (error) {
    record(
      "cleanup",
      "temporary directory removed",
      "fail",
      "-",
      error.code ?? "error",
    );
  }
}

for (const { row, label, status, evidence, detail } of rows) {
  console.log(
    `[${status.toUpperCase()}] ${row} [${evidence}] ${label}${detail ? ` — ${detail}` : ""}`,
  );
}
const count = (status) => rows.filter((r) => r.status === status).length;
console.log(
  `Electron Host Job compatibility: ${count("pass")} passed, ${count("fail")} failed, ${count("not-run")} not run, ${count("unverified")} unverified, ${count("delegated")} delegated${stopCampaign ? " (campaign stopped)" : ""}.`,
);
if (count("fail") > 0) exitCode = 1;
process.exit(exitCode);
