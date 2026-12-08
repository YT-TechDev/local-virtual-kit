#!/usr/bin/env node
// v0.16.0 Phase E / E3 region model checker (dormant).
//
// 1. Static dormancy checks (always run, no build required):
//    - no lvk-tracker-core source or any target other than
//      lvk-region-model-smoke compiles an E3 source,
//    - E3 headers are included only by E3 files and the smoke (plus
//      region_observation.h alone by the E4b Pose envelope parser and its
//      smoke),
//    - E3 production files include only an allowlisted set of standard
//      headers and each other,
//    - E3 production code contains no threads, locks, atomics, clock reads,
//      I/O, environment access, dynamic containers, or MotionFrame mapping.
// 2. Runs lvk-region-model-smoke and verifies exit 0, empty stderr, and the
//    exact one-line summary with per-group check-count floors.
//
// Pure, local, deterministic: no camera, no OpenCV, no helper process, no
// network. CI-safe.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const trackerRoot = join(repoRoot, "native", "tracker-core");
const srcRoot = join(trackerRoot, "src");

const fail = (message, result) => {
  console.error(`Region model check failed: ${message}`);
  if (result) {
    console.error(`Exit status: ${result.status ?? "unknown"}`);
    console.error(`stderr: ${(result.stderr ?? "").trim() || "(empty)"}`);
    console.error(`stdout: ${(result.stdout ?? "").trim() || "(empty)"}`);
  }
  process.exit(1);
};

const e3Headers = [
  "region_schedule_policy.h",
  "region_observation.h",
  "region_fusion.h",
];
const e3ProductionFiles = [...e3Headers, "region_fusion.cpp"];
const e3SmokeFile = "region_model_smoke.cpp";
const e3Files = new Set([...e3ProductionFiles, e3SmokeFile]);

// v0.16.0 Phase E / E4b: the private Pose envelope parser reuses the E3 value
// types and V-DIR predicate. Only these files may include an E3 header, and
// only region_observation.h (never the scheduling policy or fusion).
const e3ObservationHeader = "region_observation.h";
const e3ObservationConsumers = new Set([
  "helper_message.h",
  "helper_pose_envelope_smoke.cpp",
]);

// v0.16.0 Phase E / E5: the dormant Pose lane worker composes the E3 model
// (gate, dispatch predicate, slot). Only these exact files may include any E3
// header, and only the test-only target lvk-pose-lane-worker-smoke may
// compile an E3 source (exactly region_fusion.cpp). lvk-tracker-core stays
// E3-free.
const e5WorkerConsumers = new Set([
  "pose_lane_worker.h",
  "pose_lane_worker.cpp",
  "pose_lane_worker_smoke.cpp",
  // E6-D: the dormant coordinator consumes E3 values through the worker
  // (snapshot terminal outcome) and its qualification smoke.
  "multi_region_coordinator.h",
  "multi_region_coordinator.cpp",
  "multi_region_coordinator_smoke.cpp",
]);
const e5WorkerTarget = "lvk-pose-lane-worker-smoke";
// E6-D: the coordinator targets compile exactly region_fusion.cpp of E3, and
// lvk-tracker-core only together with multi_region_coordinator.cpp (AL-0
// reachability: tools/check-multi-region-activation.mjs).
const e6CoordinatorTargets = new Set([
  "lvk-multi-region-coordinator-smoke",
  "lvk-tracker-core",
  // E6-QW-A: the OpenCV recovery smoke runs the integrated #589 replacement
  // cases inside the coordinator (test target only).
  "lvk-tracking-backend-result-timeout-recovery-smoke",
]);

const allowedStandardHeaders = new Set([
  "array",
  "cmath",
  "cstddef",
  "cstdint",
  "limits",
  "optional",
]);

// Checked against production code with comments removed. Word-bounded.
const forbiddenProductionTokens = [
  "thread",
  "jthread",
  "mutex",
  "shared_mutex",
  "lock_guard",
  "unique_lock",
  "scoped_lock",
  "atomic",
  "condition_variable",
  "chrono",
  "steady_clock",
  "system_clock",
  "high_resolution_clock",
  "sleep_for",
  "sleep_until",
  "printf",
  "fprintf",
  "puts",
  "cout",
  "cerr",
  "clog",
  "fopen",
  "fstream",
  "ifstream",
  "ofstream",
  "getenv",
  "socket",
  "malloc",
  "new",
  "make_unique",
  "make_shared",
  "vector",
  "string",
  "deque",
  "list",
  "map",
  "unordered_map",
  "MotionFrame",
  "motionFrame",
  "json",
];

// The smoke may use std::string/std::vector for labels and fixtures, but it
// must stay clock-free and single-threaded.
const forbiddenSmokeTokens = [
  "thread",
  "mutex",
  "atomic",
  "condition_variable",
  "chrono",
  "steady_clock",
  "system_clock",
  "sleep_for",
  "sleep_until",
  "getenv",
  "fopen",
  "socket",
];

const stripComments = (source) =>
  source.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, " ");

const includesOf = (source) =>
  [...source.matchAll(/^\s*#\s*include\s*([<"])([^>"]+)[>"]/gm)].map(
    (match) => ({ quoted: match[1] === '"', name: match[2] }),
  );

const readSource = (name) => {
  const path = join(srcRoot, name);
  if (!existsSync(path)) {
    fail(`missing E3 source ${name}`);
  }
  return readFileSync(path, "utf8");
};

function checkCMakeDormancy() {
  const cmake = readFileSync(join(trackerRoot, "CMakeLists.txt"), "utf8");
  const blocks = [
    ...cmake.matchAll(/add_(?:executable|library)\(\s*([\w-]+)([^)]*)\)/g),
  ].map((match) => ({ target: match[1], body: match[2] }));

  const core = blocks.find((block) => block.target === "lvk-tracker-core");
  if (!core) {
    fail("lvk-tracker-core target not found in CMakeLists.txt");
  }
  for (const block of blocks) {
    const regionSources = [...block.body.matchAll(/src\/(region_[\w.]+)/g)].map(
      (match) => match[1],
    );
    if (block.target === "lvk-region-model-smoke") {
      const expected = ["region_fusion.cpp", e3SmokeFile];
      if (
        regionSources.length !== expected.length ||
        !expected.every((name) => regionSources.includes(name))
      ) {
        fail("lvk-region-model-smoke must build exactly the E3 sources");
      }
    } else if (e6CoordinatorTargets.has(block.target)) {
      if (
        regionSources.length !== 1 ||
        regionSources[0] !== "region_fusion.cpp" ||
        !block.body.includes("src/multi_region_coordinator.cpp")
      ) {
        fail(
          `${block.target} may compile E3 (exactly region_fusion.cpp) only with the coordinator`,
        );
      }
    } else if (block.target === e5WorkerTarget) {
      if (
        regionSources.length !== 1 ||
        regionSources[0] !== "region_fusion.cpp"
      ) {
        fail(`${e5WorkerTarget} must build exactly region_fusion.cpp of E3`);
      }
    } else if (regionSources.length > 0) {
      fail(`target ${block.target} must not compile E3 sources (dormant)`);
    }
  }
  if (!blocks.some((block) => block.target === "lvk-region-model-smoke")) {
    fail("lvk-region-model-smoke target not found in CMakeLists.txt");
  }
}

function checkIncludeBoundary() {
  for (const name of readdirSync(srcRoot)) {
    if (!/\.(?:h|hpp|cpp|cc)$/.test(name)) {
      continue;
    }
    const includes = includesOf(readFileSync(join(srcRoot, name), "utf8"));
    const e3Includes = includes.filter(
      (include) => include.quoted && e3Headers.includes(include.name),
    );
    const observationOnly =
      e3ObservationConsumers.has(name) &&
      e3Includes.every((include) => include.name === e3ObservationHeader);
    if (
      e3Includes.length > 0 &&
      !e3Files.has(name) &&
      !observationOnly &&
      !e5WorkerConsumers.has(name)
    ) {
      fail(`${name} includes an E3 header; E3 is dormant`);
    }
  }

  for (const name of e3ProductionFiles) {
    const source = readSource(name);
    for (const include of includesOf(source)) {
      const allowed = include.quoted
        ? e3Headers.includes(include.name)
        : allowedStandardHeaders.has(include.name);
      if (!allowed) {
        fail(`${name} has a non-allowlisted include: ${include.name}`);
      }
    }
    const code = stripComments(source);
    for (const token of forbiddenProductionTokens) {
      if (new RegExp(`\\b${token}\\b`).test(code)) {
        fail(`${name} uses forbidden token "${token}"`);
      }
    }
  }

  const smoke = stripComments(readSource(e3SmokeFile));
  for (const token of forbiddenSmokeTokens) {
    if (new RegExp(`\\b${token}\\b`).test(smoke)) {
      fail(`${e3SmokeFile} uses forbidden token "${token}"`);
    }
  }
}

// Minimum per-group check counts of the qualified smoke. Adding checks is
// fine; removing or skipping checks fails this checker.
const groupFloors = {
  policy: 66,
  scheduling: 75,
  time: 27,
  axes: 745,
  adversarial: 36,
  retention: 5,
};
const totalFloor = 954;
const summaryPattern =
  /^\[region-model-smoke\] ok checks=(\d+) policy=(\d+) scheduling=(\d+) time=(\d+) axes=(\d+) adversarial=(\d+) retention=(\d+)\r?\n$/;

function resolveExecutable() {
  const provided = process.argv[2];
  if (provided) {
    return provided;
  }
  const buildRoot = join(trackerRoot, "build");
  const candidates = [
    join(buildRoot, "Debug", "lvk-region-model-smoke.exe"),
    join(buildRoot, "Release", "lvk-region-model-smoke.exe"),
    join(buildRoot, "lvk-region-model-smoke"),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

function runSmoke(executablePath) {
  const result = spawnSync(executablePath, [], {
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
    timeout: 120000,
  });
  if (result.error) {
    fail(`could not run ${executablePath}: ${result.error.message}`, result);
  }
  if (result.status !== 0) {
    fail("expected exit status 0", result);
  }
  if ((result.stderr ?? "") !== "") {
    fail("expected empty stderr", result);
  }
  const match = summaryPattern.exec(result.stdout ?? "");
  if (!match) {
    fail("expected exactly one summary line on stdout", result);
  }
  const [total, ...groups] = match.slice(1).map(Number);
  const names = Object.keys(groupFloors);
  if (groups.reduce((sum, count) => sum + count, 0) !== total) {
    fail("group check counts do not add up to the total", result);
  }
  if (total < totalFloor) {
    fail(`expected at least ${totalFloor} checks, got ${total}`, result);
  }
  names.forEach((name, index) => {
    if (groups[index] < groupFloors[name]) {
      fail(
        `expected at least ${groupFloors[name]} ${name} checks, got ${groups[index]}`,
        result,
      );
    }
  });
  return total;
}

checkCMakeDormancy();
checkIncludeBoundary();
console.log("Region model dormancy checks passed.");

const executablePath = resolveExecutable();
if (!executablePath) {
  console.log(
    "Region model smoke run skipped: native binary not found. " +
      "Build lvk-region-model-smoke first, or pass the binary path as the first argument.",
  );
  process.exit(0);
}
const total = runSmoke(executablePath);
console.log(`Region model smoke check passed (${total} checks).`);
