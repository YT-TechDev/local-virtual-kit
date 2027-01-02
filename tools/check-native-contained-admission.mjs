#!/usr/bin/env node
// Native Core's own side of the contained tracker admission
// (contained_tracker_admission.h, TRACKING_SPEC sections 20.9 and 20.10):
//
//   node tools/check-native-contained-admission.mjs --static [--root <tree>]
//   node tools/check-native-contained-admission.mjs <native-bin-dir>
//
// Groups:
//   S  static, on every platform: the locator exists only in the external
//      owner (the Rust launcher of LVK Studio), Native Core, and the
//      qualification target.
//   N  Windows: the in-process cases of lvk-contained-admission-smoke.
//   P  Windows: the production lvk-tracker-core refuses a direct request with
//      the fixed line; locator text and environment values alone never admit,
//      neither there nor at the qualified gate of the qualification target.
//
// <native-bin-dir> holds lvk-tracker-core, lvk-contained-admission-smoke and
// lvk-synthetic-helper. The owner's side, and both sides together with a real
// capability, are covered by the Rust tests of LVK Studio
// (src/native_runtime/windows_admission_tests.rs, `real_native_core_*`).
//
// The qualification target's evidence is a compile-time test seam: nothing
// here is platform qualification. Output is fixed names and tokens; no pid,
// handle value, path, environment value, or raw tracker output is printed.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PREFIX = "[contained-admission-check]";
const ABORT_LINE = "[multi-region] containment unavailable; startup aborted";
const LOCATOR = "--lvk-contained-admission";
const LOCATOR_FILES = [
  "apps/desktop-tauri/src-tauri/src/native_runtime/windows_admission.rs",
  "native/tracker-core/src/contained_admission_smoke.cpp",
  "native/tracker-core/src/contained_tracker_admission.h",
];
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

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const argv = process.argv.slice(2);
const staticOnly = argv.includes("--static");
const rootAt = argv.indexOf("--root");
const root = rootAt >= 0 ? resolve(argv[rootAt + 1] ?? "") : repoRoot;
const nativeBin = staticOnly ? undefined : argv[0];

let failures = 0;
const scrub = (text) =>
  String(text)
    .split(repoRoot)
    .join("<repo>")
    .split(os.homedir())
    .join("<home>")
    .replace(/0x[0-9a-f]+/gi, "<hex>")
    .replace(/\b\d{3,}\b/g, "<n>");
const assert = (condition, message) => {
  if (!condition) throw new Error(message);
};
const runCase = (name, fn) => {
  try {
    console.log(`${PREFIX} PASS ${name} — ${fn()}`);
  } catch (error) {
    failures += 1;
    console.error(`${PREFIX} FAIL ${name} — ${scrub(error?.message ?? error)}`);
  }
};

// ---- S: static ownership -----------------------------------------------------

const SKIPPED_DIRECTORIES = new Set([
  "node_modules",
  "dist",
  "build",
  "target",
  "gen",
]);
const listSources = (directory, found = []) => {
  if (!existsSync(directory)) return found;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRECTORIES.has(entry.name)) listSources(path, found);
    } else if (
      /\.(c|cc|cpp|h|hpp|py|rs|ts|tsx|js|mjs|cjs|json|html|ps1|bat)$/.test(
        entry.name,
      )
    ) {
      found.push(path);
    }
  }
  return found;
};

runCase("S locator ownership", () => {
  const holders = [
    "apps",
    "packages",
    "scripts",
    "native/tracker-core/src",
    "native/tracker-core/helpers",
  ]
    .flatMap((directory) => listSources(join(root, directory)))
    .filter((path) => readFileSync(path, "utf8").includes(LOCATOR))
    .map((path) => relative(root, path).replaceAll("\\", "/"))
    .sort();
  assert(
    holders.join("\n") === LOCATOR_FILES.join("\n"),
    `unexpected locator files: ${holders.filter((file) => !LOCATOR_FILES.includes(file)).join(", ") || "none"}; missing: ${LOCATOR_FILES.filter((file) => !holders.includes(file)).join(", ") || "none"}`,
  );
  return "the Rust owner, Native Core, and the qualification target only";
});

// ---- N and P: Windows runtime ------------------------------------------------

const runWindows = (bin) => {
  const [tracker, smoke, helper] = [
    "lvk-tracker-core.exe",
    "lvk-contained-admission-smoke.exe",
    "lvk-synthetic-helper.exe",
  ].map((name) => join(bin, name));
  for (const path of [tracker, smoke, helper]) {
    if (!existsSync(path)) {
      console.error(`${PREFIX} FAIL a required build output is missing`);
      process.exit(1);
    }
  }
  // Detached: Node.js would otherwise put this process into a Job of its own.
  const run = (file, args, env = process.env) => {
    const result = spawnSync(file, args, {
      env,
      encoding: "utf8",
      timeout: 60000,
      windowsHide: true,
      detached: true,
    });
    assert(!result.error && result.signal === null, "the process completed");
    return {
      status: result.status,
      out: result.stdout.replaceAll("\r\n", "\n"),
      err: result.stderr.replaceAll("\r\n", "\n"),
    };
  };

  for (const name of NATIVE_CASES) {
    runCase(`N ${name}`, () => {
      const { status, out, err } = run(smoke, ["--case", name, helper]);
      assert(status === 0, `exit ${status}`);
      assert(
        out.includes(`[admission] case ${name} result=pass\n`),
        "the case passed",
      );
      assert(
        !/FAILED/.test(err) && !/result=fail/.test(out),
        "no failure line",
      );
      const vectors = out.match(/^\[admission\] vector /gm)?.length ?? 0;
      return (
        /^\[admission\] ((?:gate-|probe ).*)$/m.exec(out)?.[1] ??
        `vectors=${vectors}`
      );
    });
  }

  const assertRefused = ({ status, out, err }) => {
    assert(status === 1, `exit ${status}`);
    assert(out === "", "nothing on stdout");
    assert(err === `${ABORT_LINE}\n`, "only the fixed line on stderr");
  };
  // Every handle value that a small process is likely to have open.
  const forgedLocators = Array.from(
    { length: 64 },
    (_, index) => `${LOCATOR}=0x${((index + 1) * 4).toString(16)}`,
  );

  runCase("P a direct production request is refused", () => {
    assertRefused(run(tracker, ["--dev-multi-region"]));
    return "exit 1, fixed line only";
  });

  runCase("P locator text and environment never admit (production)", () => {
    for (const locator of forgedLocators) {
      assertRefused(run(tracker, [locator, "--dev-multi-region"]));
    }
    for (const forged of [
      { LVK_CONTAINED_ADMISSION: "0x4" },
      { LVK_MULTI_REGION_FORCE: "1" },
    ]) {
      assertRefused(
        run(tracker, ["--dev-multi-region"], { ...process.env, ...forged }),
      );
    }
    return `locators=${forgedLocators.length} environment=2`;
  });

  // The same with qualification evidence, so that only the admission decides.
  runCase("P locator text and environment never admit (qualified gate)", () => {
    const role = [
      "--tracker-role",
      "--qualification",
      "both",
      "--helper",
      helper,
      "--stop-file",
      join(bin, "lvk-admission-check-never-written"),
    ];
    const verdictOf = ({ status, out, err }) => {
      const gate =
        /^\[admission\] gate verdict=([a-z-]+) decision=([a-z]+)$/m.exec(out);
      assert(gate !== null && gate[2] === "none", "no decision");
      assert(gate[1] !== "admitted" && status === 1, "never admitted");
      assert(err === `${ABORT_LINE}\n`, "only the fixed line on stderr");
      return gate[1];
    };
    const verdicts = new Set(
      forgedLocators.map((locator) =>
        verdictOf(run(smoke, [locator, ...role])),
      ),
    );
    const fromEnvironment = verdictOf(
      run(smoke, role, { ...process.env, LVK_CONTAINED_ADMISSION: "0x4" }),
    );
    assert(
      fromEnvironment === "locator-missing",
      "the environment is no locator",
    );
    return `locators=${forgedLocators.length} verdicts=${[...verdicts].sort().join(",")}`;
  });

  runCase("P the locator is undocumented and --help is unaffected", () => {
    const { status, out } = run(tracker, ["--help"]);
    assert(status === 0 && out.length > 0, "--help works");
    assert(!out.includes(LOCATOR), "undocumented");
    return "--help exit 0";
  });
};

if (!staticOnly) {
  if (!nativeBin) {
    console.error(
      "usage: check-native-contained-admission.mjs --static [--root <tree>] | <native-bin-dir>",
    );
    process.exit(2);
  }
  if (process.platform !== "win32") {
    console.error(
      `${PREFIX} FAIL the runtime groups need Windows; use --static here`,
    );
    process.exit(1);
  }
  runWindows(resolve(nativeBin));
}

if (failures > 0) {
  console.error(`${PREFIX} ${failures} failed`);
  process.exit(1);
}
console.log(`${PREFIX} all checks passed`);
