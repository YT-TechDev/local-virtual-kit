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
// The production adapter requires a job-free owner. When this process is in
// a job (nested owner profile) the production adapter must refuse
// (owner-in-job) and the admitted cases use the test-seam build's nested
// allowance. No breakaway is ever requested. Nothing here is Windows client
// (build 26200) qualification evidence.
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
const KILL_ON_JOB_CLOSE = 0x2000;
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
let n = 0;
setInterval(() => {
  process.stdout.write('{"fixture":"stdout-marker","n":' + n++ + "}\n");
}, 20);
if (mode === "crash") setTimeout(() => process.exit(3), 800);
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
    testSeam: { allowNestedOwner: true },
  },
  (kind, payload) => {
    if (kind !== "stderr" || reported) return;
    text += payload.toString();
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
b.resume(admission.session);
setInterval(() => {}, 1000);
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

const NESTED = { allowNestedOwner: true };

// Collects a raw-binding session's events.
const openSession = (binding, plan) => {
  const ev = {
    stdout: [],
    stderr: [],
    stdoutEnd: false,
    stderrEnd: false,
    trackerExit: null,
  };
  const admission = binding.createSession(plan, (kind, payload) => {
    if (kind === "stdout") ev.stdout.push(payload);
    else if (kind === "stderr") ev.stderr.push(payload);
    else if (kind === "stdout-end") ev.stdoutEnd = true;
    else if (kind === "stderr-end") ev.stderrEnd = true;
    else if (kind === "tracker-exit") ev.trackerExit = payload;
  });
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
  record("A", "A02 owner profile observed", "pass", `owner-profile=${profile}`);

  await runCase(
    "A",
    "A03 production admission requires a job-free owner",
    async () => {
      const { admission } = openSession(
        production,
        fixturePlan("serve", "none"),
      );
      if (profile === "nested") {
        assert(
          admission.prepared === false &&
            admission.stage === "owner-in-job" &&
            admission.childCreated === false &&
            admission.session === null,
          `nested owner must be refused (stage=${admission.stage})`,
        );
        return "nested owner refused: stage=owner-in-job, no child";
      }
      assert(profile === "job-free", `owner profile ${profile}`);
      assert(
        admission.prepared,
        `job-free admission (stage=${admission.stage})`,
      );
      const resumed = production.resume(admission.session);
      assert(resumed.resumed && resumed.previousSuspendCount === 1, "resume");
      production.terminateTracker(admission.session, 1);
      const end = await production.confirmEnd(admission.session, 2000, 2000);
      assert(end.released, "job-free session released");
      return "job-free owner admitted, released";
    },
  );

  await runCase("A", "A04 production adapter refuses test-seam plans", () => {
    const { admission } = openSession(
      production,
      fixturePlan("serve", "none", { seam: NESTED }),
    );
    assert(
      admission.stage === "seam-unavailable" && !admission.childCreated,
      `stage=${admission.stage}`,
    );
    return "stage=seam-unavailable";
  });

  await runCase(
    "A",
    "A05 test seam refuses a nested owner without the allowance",
    () => {
      if (profile !== "nested") return "not applicable (owner is job-free)";
      const { admission } = openSession(
        seam,
        fixturePlan("serve", "none", { seam: {} }),
      );
      assert(admission.stage === "owner-in-job", `stage=${admission.stage}`);
      return "stage=owner-in-job";
    },
  );

  await runCase("A", "A06 invalid plans are refused before any child", () => {
    const relative = openSession(seam, {
      ...fixturePlan("serve", "none", { seam: NESTED }),
      file: "relative.exe",
    }).admission;
    const badEnv = openSession(seam, {
      ...fixturePlan("serve", "none", { seam: NESTED }),
      env: ["=C:=C:\\"],
    }).admission;
    const duplicateEnv = openSession(seam, {
      ...fixturePlan("serve", "none", { seam: NESTED }),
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
          seam: NESTED,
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
        fixturePlan("serve", "none", { seam: NESTED }),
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
          fixturePlan("serve", "none", { seam: { ...NESTED, fault } }),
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
          seam: { ...NESTED, fault: "resume-count" },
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
        fixturePlan("serve", "none", { seam: NESTED }),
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
        fixturePlan("crash", "outer-only", { seam: NESTED }),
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
          fixturePlan("serve", "none", { seam: { ...NESTED, fault } }),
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

  await runCase(
    "A",
    "A14 owner termination closes the outer Job and ends its members",
    async () => {
      const child = spawn(
        process.execPath,
        [ownerScript, SEAM_ADAPTER, fixtureScript, helperScript],
        { stdio: ["ignore", "pipe", "ignore"] },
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
    { cwd: desktopDir, encoding: "utf8", timeout: 180000 },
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
      testSeam: { ...NESTED, ...(fault ? { fault } : {}) },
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
        testSeam: { ...NESTED, fault },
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
    "B03 production launcher: no fallback to ordinary spawning",
    async () => {
      const env = createEnv(
        new session.WindowsContainedTrackerLauncher(productionBinding),
      );
      const status = env.manager.startContainedTracker(plan());
      if (profile === "nested") {
        assert(
          /stage=owner-in-job/.test(status.lastError),
          `refused: ${status.lastError}`,
        );
        assert(
          env.spawnCalls === 0 && env.starts.length === 0,
          "no spawn, no bridge",
        );
        const again = env.manager.startContainedTracker(plan());
        assert(again.lastError !== UNRESOLVED_START_ERROR, "nothing retained");
        return "nested owner refused (stage=owner-in-job), spawn=0";
      }
      assert(
        status.nativeTrackerStatus === "running",
        "job-free owner admitted",
      );
      await env.manager.stop();
      return "job-free owner admitted and stopped";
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

  return { session };
};

// ---- group C: actual Electron main process ---------------------------------------

const ELECTRON_MAIN = String.raw`"use strict";
const { app } = require("electron");
const { writeFileSync } = require("node:fs");
const [resultPath, sessionBundle, productionAdapter, seamAdapter, fixture, helper, cwd] = process.argv.slice(2);
const out = { electron: process.versions.electron, runAsNode: process.env.ELECTRON_RUN_AS_NODE === "1" };
const finish = () => { writeFileSync(resultPath, JSON.stringify(out)); app.exit(0); };
setTimeout(() => { out.timeout = true; finish(); }, 30000).unref();
app.whenReady().then(async () => {
  try {
    const session = require(sessionBundle);
    const production = session.loadWindowsJobOwnerBinding(productionAdapter, "production");
    out.productionLoaded = production !== null && production.flavor === "production";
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
    const seamLauncher = new session.WindowsContainedTrackerLauncher(capturing, { testSeam: { allowNestedOwner: true } });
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
      const result = spawnSync(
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
        { env, timeout: 60000, stdio: "ignore", windowsHide: true },
      );
      assert(existsSync(resultPath), `no result (status ${result.status})`);
      const out = JSON.parse(readFileSync(resultPath, "utf8"));
      assert(!out.error, `error: ${out.error}`);
      assert(!out.timeout, "timed out");
      assert(out.runAsNode === false, "real Electron main process");
      assert(out.productionLoaded, "production adapter loaded in Electron");
      if (out.ownerProfile === "nested") {
        assert(
          out.productionStage === "owner-in-job" &&
            out.productionProcess === "none",
          "production refused nested owner",
        );
      } else {
        assert(
          out.productionStage === "prepared" && out.productionReleased,
          "production admitted job-free owner",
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
      return `electron=${out.electron}, owner-profile=${out.ownerProfile}, production=${out.productionStage}, seam session released, max gap under 200 ms, ${Math.ceil((Date.now() - started) / 1000)} s`;
    },
  );
};

// ---- main -------------------------------------------------------------------------

writeFileSync(join(tmpRoot, ".keep"), "");
spawnSync(process.execPath, [
  "-e",
  `require("node:fs").mkdirSync(${JSON.stringify(fixtureDir)}, { recursive: true })`,
]);
writeFileSync(fixtureScript, TRACKER_FIXTURE);
writeFileSync(helperScript, HELPER_FIXTURE);
writeFileSync(ownerScript, OWNER_FIXTURE);

let exitCode = 0;
try {
  const { profile } = await groupA();
  if (bindingOnly) {
    record("B", "B session and manager", "not-run", "--binding-only");
    record("C", "C actual Electron main process", "not-run", "--binding-only");
  } else {
    const built = await groupB(profile);
    await groupC(profile, built);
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

for (const { group, name, status, detail } of results) {
  console.log(
    `[${status.toUpperCase()}] ${name}${detail ? ` — ${detail}` : ""}`,
  );
}
const count = (status) => results.filter((r) => r.status === status).length;
console.log(
  `Electron Windows external Job ownership: ${count("pass")} passed, ${count("fail")} failed, ${count("not-run")} not run.`,
);
if (count("fail") > 0) exitCode = 1;
process.exit(exitCode);
