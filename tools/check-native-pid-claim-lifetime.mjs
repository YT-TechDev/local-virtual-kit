#!/usr/bin/env node
// v0.16.0 Phase E / E0a (Phase C R7, T-F01-4): POSIX pid-claim static
// lifetime qualification.
//
// Runs every exit case of lvk-helper-frame-transport-smoke
// (`<helper> --exit-case <name>`) in its own fresh process and process
// group, under a finite watchdog. Each case returns normally from main(), so
// ordinary C++ static destruction tears down the cleanup registry singleton
// and then the pid-claim state. A case passes only with exit 0, its fixed
// pre-exit marker, exactly one `verdict=ok` lifetime-witness line, no
// witness violation, no failed assertion, no sanitizer report, and no live
// process left in its process group.
//
// Usage:
//   node tools/check-native-pid-claim-lifetime.mjs <frame-transport-smoke> <synthetic-helper> [--sanitized]
//   node tools/check-native-pid-claim-lifetime.mjs <frame-transport-smoke> <synthetic-helper> --sanitized --expect-detected <M01|M02|M03>
//   node tools/check-native-pid-claim-lifetime.mjs --apply-mutation <M01|M02|M03> <isolated-tree-root>
//
// --sanitized runs the cases with fixed fail-fast ASan/UBSan options and
// first requires the smoke to carry an active AddressSanitizer runtime.
// --expect-detected inverts the check for a mutated build: each case listed
// for the mutation must be detected by that mutation's required detector.
// --apply-mutation edits an isolated copy of the tree (never this checkout)
// with exact, single-occurrence replacements.
//
// Output holds fixed tokens and counts only: no pid, path, raw helper
// output, or raw sanitizer report is printed. POSIX-only; elsewhere the
// exit cases are skipped.
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const PREFIX = "[pid-claim-lifetime-check]";
const WATCHDOG_MS = 30000;
const SURVIVOR_SETTLE_MS = 3000;
const OUTPUT_LIMIT = 1 << 20;

const ASAN_OPTIONS = [
  "halt_on_error=1",
  "abort_on_error=0",
  "detect_leaks=1",
  "detect_stack_use_after_return=1",
  "check_initialization_order=1",
  "strict_init_order=1",
  "detect_odr_violation=2",
  "allocator_may_return_null=0",
].join(":");
const UBSAN_OPTIONS = ["halt_on_error=1", "print_stacktrace=1"].join(":");

const CASES = [
  ["A01", "registry-first"],
  ["A02", "pid-state-first"],
  ["A03", "identity"],
  ["A04", "concurrent-first-access"],
  ["A05", "empty-exit"],
  ["A06", "pending-child-exit"], // T-F01-4
  ["A07", "mixed-lanes-exit"],
  ["A08", "final-poll-resolves"],
  ["A09", "residual-destruction"],
  ["A10", "worker-live-exit"],
];

const REGISTRY_SOURCE =
  "native/tracker-core/src/helper_process_cleanup_registry.cpp";
const SESSION_SOURCE = "native/tracker-core/src/helper_process_session.cpp";
const REMOVE_REGISTRY_INIT = {
  file: REGISTRY_SOURCE,
  find:
    "  [[maybe_unused]] auto& pidClaimState = pid_claim_state::state();\n" +
    "  LVK_PID_CLAIM_WITNESS(noteRegistryInitializedState(pidClaimState));\n",
  replace: "  // E0a mutation: pid-claim state initialization removed.\n",
};
const MUTATIONS = {
  // The initialization-order guarantee is removed: the registry completes
  // construction first, as at the pre-fix baseline.
  M01: {
    detector: "witness-order",
    cases: [
      "pending-child-exit",
      "final-poll-resolves",
      "residual-destruction",
    ],
    edits: [REMOVE_REGISTRY_INIT],
  },
  // Distinct claim state: the registry initializes the shared state, but the
  // session's pid claims use their own function-local statics again.
  M02: {
    detector: "identity",
    cases: ["pending-child-exit", "identity"],
    edits: [
      {
        file: SESSION_SOURCE,
        find:
          "using pid_claim_state::ownedPidMutex;\n" +
          "using pid_claim_state::ownedPidSet;\n",
        replace:
          "std::mutex& ownedPidMutex() {\n  static std::mutex m;\n  return m;\n}\n" +
          "std::set<pid_t>& ownedPidSet() {\n  static std::set<pid_t> s;\n  return s;\n}\n",
      },
    ],
  },
  // No second singleton construction path exists (copy and move are
  // deleted). The nearest distinct placement initializes the state on the
  // singleton accessor only after the registry has completed construction.
  M03: {
    detector: "witness-order",
    cases: ["pending-child-exit"],
    edits: [
      REMOVE_REGISTRY_INIT,
      {
        file: REGISTRY_SOURCE,
        find: "  static HelperProcessCleanupRegistry registry;\n  return registry;\n",
        replace:
          "  static HelperProcessCleanupRegistry registry;\n" +
          "  static_cast<void>(pid_claim_state::state());\n" +
          "  return registry;\n",
      },
    ],
  },
};

function fail(message, details = []) {
  console.error(`${PREFIX} FAILED: ${message}`);
  for (const line of details) {
    console.error(`${PREFIX}   ${line}`);
  }
  process.exit(1);
}

function applyMutation(id, rootArgument) {
  const mutation = MUTATIONS[id];
  if (!mutation) {
    fail(`unknown mutation ${id}`);
  }
  if (!rootArgument || !existsSync(rootArgument)) {
    fail("the isolated tree root does not exist");
  }
  const root = realpathSync(resolve(rootArgument));
  const checkout = realpathSync(repoRoot);
  const fromCheckout = relative(checkout, root);
  if (
    fromCheckout === "" ||
    (!fromCheckout.startsWith("..") && !isAbsolute(fromCheckout))
  ) {
    fail("refusing to mutate this checkout; pass an isolated copy outside it");
  }
  const contents = new Map();
  for (const edit of mutation.edits) {
    const file = join(root, edit.file);
    if (!contents.has(file)) {
      if (!existsSync(file)) {
        fail(`mutation ${id}: ${edit.file} is missing from the isolated tree`);
      }
      contents.set(file, readFileSync(file, "utf8"));
    }
    const text = contents.get(file);
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    const find = edit.find.replaceAll("\n", eol);
    const occurrences = text.split(find).length - 1;
    if (occurrences !== 1) {
      fail(
        `mutation ${id}: anchor in ${edit.file} occurs ${occurrences} times, expected 1`,
      );
    }
    contents.set(file, text.replace(find, edit.replace.replaceAll("\n", eol)));
  }
  for (const [file, text] of contents) {
    writeFileSync(file, text);
  }
  console.log(
    `${PREFIX} applied mutation ${id} (${mutation.edits.length} edit(s)) to the isolated tree`,
  );
}

// Live (non-zombie) processes in a process group, from /proc on Linux. Null
// when /proc is unavailable.
function liveGroupMembers(pgid) {
  if (!existsSync("/proc/self/stat")) {
    return null;
  }
  let live = 0;
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) {
      continue;
    }
    let stat;
    try {
      stat = readFileSync(`/proc/${entry}/stat`, "utf8");
    } catch {
      continue; // exited while scanning
    }
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (Number(fields[2]) === pgid && fields[0] !== "Z") {
      live += 1;
    }
  }
  return live;
}

function groupExists(pgid) {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function killGroup(pgid) {
  try {
    process.kill(-pgid, "SIGKILL");
  } catch {
    // The group is already gone.
  }
}

async function settleSurvivors(pgid) {
  const deadline = Date.now() + SURVIVOR_SETTLE_MS;
  while (true) {
    const live = liveGroupMembers(pgid);
    const remaining = live === null ? (groupExists(pgid) ? 1 : 0) : live;
    if (remaining === 0 || Date.now() >= deadline) {
      return remaining;
    }
    await new Promise((done) => setTimeout(done, 20));
  }
}

function runCase(smoke, helper, name, env) {
  return new Promise((done) => {
    let stdout = "";
    let stderr = "";
    let exited = false;
    let timedOut = false;
    const append = (current, chunk) =>
      current.length >= OUTPUT_LIMIT
        ? current
        : current + chunk.toString("utf8");
    const child = spawn(smoke, [helper, "--exit-case", name], {
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    // The watchdog signals only the case's own process group, and only while
    // its unreaped leader or another live member still holds the group id.
    const timer = setTimeout(() => {
      timedOut = true;
      const live = liveGroupMembers(child.pid);
      if (!exited || (live === null ? groupExists(child.pid) : live > 0)) {
        killGroup(child.pid);
      }
      child.stdout.destroy();
      child.stderr.destroy();
    }, WATCHDOG_MS);
    child.stdout.on("data", (chunk) => {
      stdout = append(stdout, chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr = append(stderr, chunk);
    });
    child.on("exit", () => {
      exited = true;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      done({ error, stdout, stderr, timedOut, survivors: 0 });
    });
    child.on("close", async (code, signal) => {
      clearTimeout(timer);
      const survivors = await settleSurvivors(child.pid);
      if (survivors > 0) {
        // A live member still holds the group id, so it cannot be reused.
        killGroup(child.pid);
      }
      done({ code, signal, stdout, stderr, timedOut, survivors });
    });
  });
}

function classifySanitizer(text) {
  const findings = new Set();
  for (const match of text.matchAll(/ERROR: AddressSanitizer: ([A-Za-z-]+)/g)) {
    findings.add(`asan:${match[1]}`);
  }
  if (/AddressSanitizer:DEADLYSIGNAL/.test(text)) {
    findings.add("asan:deadly-signal");
  }
  if (/ERROR: LeakSanitizer: detected memory leaks/.test(text)) {
    findings.add("lsan:detected-memory-leaks");
  }
  if (
    /LeakSanitizer has encountered a fatal error|LeakSanitizer does not work under ptrace/.test(
      text,
    )
  ) {
    findings.add("lsan:host-unsupported");
  }
  if (/runtime error:/.test(text)) {
    findings.add("ubsan:runtime-error");
  }
  if (/UndefinedBehaviorSanitizer:DEADLYSIGNAL/.test(text)) {
    findings.add("ubsan:deadly-signal");
  }
  return [...findings];
}

function analyze(name, result) {
  const stderrLines = result.stderr.split(/\r?\n/);
  const witness = stderrLines
    .filter((line) => line.startsWith("[pid-claim-lifetime-witness] "))
    .map((line) => line.slice("[pid-claim-lifetime-witness] ".length));
  const marker = `[pid-claim-lifetime] case=${name} pre-exit=`;
  const markerLine = result.stdout
    .split(/\r?\n/)
    .find((line) => line.startsWith(marker));
  return {
    witnessOk: witness.filter((line) => line.startsWith("verdict=ok ")),
    violations: witness.filter((line) => line.startsWith("verdict=violation ")),
    preExit: markerLine ? markerLine.slice(marker.length) : "missing",
    assertions: stderrLines
      .filter((line) =>
        line.startsWith("[helper-frame-transport-smoke] FAILED: "),
      )
      .map((line) => line.slice("[helper-frame-transport-smoke] ".length)),
    sanitizer: classifySanitizer(result.stderr),
  };
}

function outcomeDetails(result, analysis) {
  return [
    `exit=${result.code ?? "none"} signal=${result.signal ?? "none"} timed-out=${result.timedOut} live-survivors=${result.survivors}`,
    `pre-exit=${analysis.preExit} sanitizer=${analysis.sanitizer.join(",") || "none"}`,
    ...analysis.witnessOk.map((line) => `witness ${line}`),
    ...analysis.violations.map((line) => `witness ${line}`),
    ...analysis.assertions,
  ];
}

function requireInstrumentedSmoke(smoke) {
  const probe = spawnSync(smoke, [], {
    env: { ...process.env, ASAN_OPTIONS: "help=1" },
    encoding: "utf8",
    timeout: WATCHDOG_MS,
  });
  if (!(probe.stderr ?? "").includes("Available flags for AddressSanitizer")) {
    fail(
      "--sanitized requires a smoke built with an active AddressSanitizer runtime",
    );
  }
  console.log(
    `${PREFIX} sanitizer runtime control: AddressSanitizer runtime active in the smoke`,
  );
}

async function runPositive(smoke, helper, env) {
  for (const [id, name] of CASES) {
    const result = await runCase(smoke, helper, name, env);
    if (result.error) {
      fail(`${id} ${name}: the smoke could not be launched`);
    }
    const analysis = analyze(name, result);
    const passed =
      !result.timedOut &&
      result.code === 0 &&
      result.signal === null &&
      result.survivors === 0 &&
      analysis.preExit === "ok" &&
      analysis.witnessOk.length === 1 &&
      analysis.violations.length === 0 &&
      analysis.assertions.length === 0 &&
      analysis.sanitizer.length === 0;
    if (!passed) {
      fail(`${id} ${name}`, outcomeDetails(result, analysis));
    }
    console.log(
      `${PREFIX} ${id} ${name} exit=0 pre-exit=ok witness ${analysis.witnessOk[0]}`,
    );
  }
}

async function runDetection(smoke, helper, env, id) {
  const mutation = MUTATIONS[id];
  if (!mutation) {
    fail(`unknown mutation ${id}`);
  }
  for (const name of mutation.cases) {
    const result = await runCase(smoke, helper, name, env);
    if (result.error) {
      fail(`${id} ${name}: the smoke could not be launched`);
    }
    const analysis = analyze(name, result);
    if (result.timedOut) {
      fail(
        `${id} ${name}: inconclusive (watchdog)`,
        outcomeDetails(result, analysis),
      );
    }
    const detectors = [];
    if (
      analysis.violations.some((line) =>
        /reasons=\S*(pid-state-after-registry|registry-teardown-incomplete)/.test(
          line,
        ),
      )
    ) {
      detectors.push("witness-order");
    }
    if (
      analysis.violations.some((line) => line.includes("use-after-destruction"))
    ) {
      detectors.push("witness-use-after-destruction");
    }
    if (analysis.witnessOk.length === 0 && analysis.violations.length === 0) {
      detectors.push("witness-missing");
    }
    if (
      analysis.preExit === "failed" &&
      analysis.assertions.some((line) => /pid-claim (set|state)/.test(line))
    ) {
      detectors.push("identity");
    }
    detectors.push(...analysis.sanitizer);
    if (result.code !== 0 || result.signal !== null) {
      detectors.push(`exit=${result.code ?? result.signal}`);
    }
    if (!detectors.includes(mutation.detector)) {
      fail(
        `${id} ${name}: not detected by ${mutation.detector}`,
        outcomeDetails(result, analysis),
      );
    }
    console.log(`${PREFIX} ${id} ${name} detected-by=${detectors.join(",")}`);
    for (const line of analysis.violations) {
      console.log(`${PREFIX}   witness ${line}`);
    }
    if (result.survivors !== 0) {
      fail(
        `${id} ${name}: a live process survived in the case's process group`,
      );
    }
  }
  console.log(
    `${PREFIX} OK mutation=${id} detected cases=${mutation.cases.length}`,
  );
}

const args = process.argv.slice(2);
if (args[0] === "--apply-mutation") {
  applyMutation(args[1], args[2]);
  process.exit(0);
}
if (process.platform === "win32") {
  console.log(`${PREFIX} skipped: the exit cases are POSIX-only`);
  process.exit(0);
}
const [smokeArgument, helperArgument, ...flags] = args;
if (!smokeArgument || !helperArgument) {
  fail(
    "usage: <frame-transport-smoke> <synthetic-helper> [--sanitized] [--expect-detected <M01|M02|M03>]",
  );
}
const smoke = resolve(smokeArgument);
const helper = resolve(helperArgument);
if (!existsSync(smoke) || !existsSync(helper)) {
  fail("the smoke or the synthetic helper does not exist");
}
const sanitized = flags.includes("--sanitized");
const detectIndex = flags.indexOf("--expect-detected");
const env = { ...process.env };
if (sanitized) {
  requireInstrumentedSmoke(smoke);
  env.ASAN_OPTIONS = ASAN_OPTIONS;
  env.UBSAN_OPTIONS = UBSAN_OPTIONS;
  console.log(`${PREFIX} ASAN_OPTIONS=${ASAN_OPTIONS}`);
  console.log(`${PREFIX} UBSAN_OPTIONS=${UBSAN_OPTIONS}`);
} else {
  delete env.ASAN_OPTIONS;
  delete env.UBSAN_OPTIONS;
}
if (detectIndex >= 0) {
  await runDetection(smoke, helper, env, flags[detectIndex + 1]);
} else {
  await runPositive(smoke, helper, env);
  console.log(
    `${PREFIX} OK cases=${CASES.length} sanitized=${sanitized ? "yes" : "no"}`,
  );
}
