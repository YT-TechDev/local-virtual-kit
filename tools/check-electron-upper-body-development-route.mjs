#!/usr/bin/env node
// Electron upper-body development route checker (TRACKING_SPEC section 20.12).
//
// Builds nativePipeline.ts and upperBodyDevelopmentRoute.ts with electron-vite
// into a temporary repository-shaped tree and drives NativePipelineManager
// with a fake contained launcher, a fake spawn(), and a fake bridge:
//   - the opt-in is exact and limited to unpackaged builds;
//   - without it, and for the face-pipeline backend, the legacy argv and
//     spawn() route are unchanged;
//   - with it, the MediaPipe backend uses only the contained launcher with the
//     private admission, and never falls back to spawn();
//   - every missing prerequisite gives its fixed error before any launch, and
//     no status text holds a configured value or path.
//
// No tracker, camera, model, adapter, Electron GUI, or network is used.
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const desktopDir = join(repoRoot, "apps", "desktop");
const mainSourceDir = join(desktopDir, "src", "main");
const tmpRoot = mkdtempSync(join(tmpdir(), "lvk-upper-body-route-"));
process.on("exit", () => rmSync(tmpRoot, { recursive: true, force: true }));

// ---- build and fixture tree --------------------------------------------------

const fakeRepo = join(tmpRoot, "repo");
const bundleDir = join(fakeRepo, "apps", "desktop", "out", "main");
const helperDir = join(
  fakeRepo,
  "native/tracker-core/helpers/mediapipe_face_landmarker",
);
const binDir = join(fakeRepo, "native/tracker-core/build");
const assetDir = join(tmpRoot, "private-assets");
for (const dir of [bundleDir, helperDir, binDir, assetDir]) {
  mkdirSync(dir, { recursive: true });
}
writeFileSync(
  join(fakeRepo, "package.json"),
  JSON.stringify({ name: "local-virtual-kit" }),
);
const files = {
  tracker: join(
    binDir,
    process.platform === "win32" ? "lvk-tracker-core.exe" : "lvk-tracker-core",
  ),
  library: join(binDir, "lvk-fnv1a32.dll"),
  faceHelper: join(helperDir, "face_landmarker_helper_session.py"),
  poseHelper: join(helperDir, "pose_landmarker_helper_session.py"),
  python: join(assetDir, "python"),
  faceModel: join(assetDir, "face.task"),
  poseModel: join(assetDir, "pose.task"),
};
for (const file of Object.values(files)) writeFileSync(file, "");

const electronVite = createRequire(join(desktopDir, "package.json")).resolve(
  "electron-vite",
);
const { build } = await import(pathToFileURL(electronVite).href);
const require = createRequire(import.meta.url);
const cwd = process.cwd();
process.chdir(desktopDir);
const loadSource = async (name) => {
  const outDir = join(bundleDir, name);
  const configFile = join(tmpRoot, `${name}.config.mjs`);
  writeFileSync(
    configFile,
    `export default { main: { build: { lib: { entry: ${JSON.stringify(join(mainSourceDir, `${name}.ts`))} }, outDir: ${JSON.stringify(outDir)}, emptyOutDir: true, rollupOptions: { external: [/motionBridgeServer(\\.ts)?$/] } } } };\n`,
  );
  await build({ configFile, logLevel: "warn", ignoreConfigWarning: true });
  const code = readFileSync(join(outDir, `${name}.js`), "utf8");
  return (mocks) => {
    const module = { exports: {} };
    const load = (request) =>
      mocks[request] ??
      (/motionBridgeServer/.test(request) ? mocks.bridge : require(request));
    new Function("require", "module", "exports", "__dirname", code)(
      load,
      module,
      module.exports,
      outDir,
    );
    return module.exports;
  };
};
const loadPipeline = await loadSource("nativePipeline");
const route = (await loadSource("upperBodyDevelopmentRoute"))({});
process.chdir(cwd);

// ---- environment ---------------------------------------------------------------

const POSE_MODEL_ENV = "LVK_MEDIAPIPE_POSE_MODEL_ASSET_PATH";
const baseEnv = {
  LVK_MEDIAPIPE_SMOKE_PYTHON: files.python,
  LVK_MEDIAPIPE_MODEL_ASSET_PATH: files.faceModel,
  [POSE_MODEL_ENV]: files.poseModel,
};
const MEDIAPIPE = {
  cameraSource: "opencv",
  trackingBackend: "mediapipe-face-landmarker",
};

class FakeTracker extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid = 1;
  exitCode = null;
  signalCode = null;
  released = false;
  refusalStage = null;
  resumes = 0;
  resume() {
    this.resumes += 1;
    return true;
  }
  retireOutput() {}
  kill(signal) {
    this.signalCode = signal;
    this.released = true;
    this.emit("exit", null, signal);
    return true;
  }
}

const createEnv = ({ optIn = true, adapter = true, refuse = null } = {}) => {
  Object.assign(process.env, baseEnv);
  const env = { spawns: [], plans: [], published: [], bridgeStarts: 0 };
  const launcher = {
    prepare(plan) {
      env.plans.push(plan);
      if (refuse) return { kind: "refused", stage: refuse, process: null };
      env.tracker = new FakeTracker();
      return { kind: "prepared", process: env.tracker };
    },
  };
  const pipeline = loadPipeline({
    "node:child_process": {
      spawn(file, args) {
        env.spawns.push({ file, args });
        env.tracker = new FakeTracker();
        return env.tracker;
      },
    },
    bridge: {
      startMotionBridgeServer: () => (env.bridgeStarts += 1),
      stopMotionBridgeServer: () => {},
      publishMotionFrameLine: (line) => env.published.push(line) > 0,
    },
  });
  env.manager = new pipeline.NativePipelineManager({
    containedTrackerLauncher: adapter ? launcher : null,
    upperBodyDevelopmentRoute: optIn,
  });
  return env;
};

const assertNothingStarted = (env, status) => {
  assert.equal(status.nativeTrackerStatus, "error");
  assert.equal(status.motionBridgeStatus, "not_started");
  assert.deepEqual([env.spawns.length, env.bridgeStarts], [0, 0]);
  assert.ok(!JSON.stringify(status).includes("private-assets"));
  assert.ok(!status.lastError.includes(tmpRoot));
};

let passed = 0;
const test = async (name, fn) => {
  try {
    await fn();
    passed += 1;
  } catch (error) {
    console.error(`Upper-body development route check failed: ${name}`);
    console.error(error);
    process.exit(1);
  }
};

// ---- cases -----------------------------------------------------------------------

await test("the opt-in is exact and unpackaged only", () => {
  const optIn = (value, packaged = false) =>
    route.isUpperBodyDevelopmentOptIn(
      value === undefined ? {} : { [route.UPPER_BODY_OPT_IN_ENV_VAR]: value },
      packaged,
    );
  assert.equal(optIn("1"), true);
  for (const value of [undefined, "", "0", "true", "yes", " 1"]) {
    assert.equal(optIn(value), false);
  }
  assert.equal(optIn("1", true), false);
});

await test("without the opt-in the Face-only route is unchanged", async () => {
  const env = createEnv({ optIn: false });
  const status = env.manager.start(MEDIAPIPE);
  assert.equal(status.nativeTrackerStatus, "running");
  assert.deepEqual([env.spawns.length, env.plans.length], [1, 0]);
  assert.ok(!env.spawns[0].args.some((arg) => arg.startsWith("--dev-")));
  await env.manager.stop();
});

await test("the face-pipeline default ignores the opt-in", async () => {
  const env = createEnv();
  env.manager.start();
  assert.deepEqual([env.spawns.length, env.plans.length], [1, 0]);
  assert.ok(!env.spawns[0].args.some((arg) => /--(dev|media)/.test(arg)));
  await env.manager.stop();
});

await test("the opted-in route is contained, admitted, and described", async () => {
  const env = createEnv();
  const status = env.manager.start(MEDIAPIPE);
  assert.equal(status.nativeTrackerStatus, "running");
  assert.equal(status.pipelineTrackingBackend, "mediapipe-face-landmarker");
  assert.equal(status.pipelineRouteReadiness, "ready");
  assert.equal(status.pipelineCameraSource, "opencv");
  assert.deepEqual([env.spawns.length, env.plans.length], [0, 1]);
  const [plan] = env.plans;
  assert.equal(plan.privateAdmission, true);
  assert.equal(plan.executablePath, files.tracker);
  const valueOf = (flag) => plan.args[plan.args.indexOf(flag) + 1];
  assert.equal(plan.args.filter((a) => a === "--dev-multi-region").length, 1);
  assert.equal(valueOf("--dev-pose-helper-script"), files.poseHelper);
  assert.equal(valueOf("--dev-pose-model-asset"), files.poseModel);
  assert.equal(valueOf("--mediapipe-helper-script"), files.faceHelper);
  assert.equal(valueOf("--mediapipe-model-asset"), files.faceModel);
  assert.equal(env.tracker.resumes, 1);
  await env.manager.stop();
  assert.equal(env.manager.start(MEDIAPIPE).nativeTrackerStatus, "running");
  assert.deepEqual([env.spawns.length, env.plans.length], [0, 2]);
  env.manager.cleanupOnQuit();
  assert.equal(env.tracker.released, true);
});

await test("a missing adapter refuses without a fallback", () => {
  const env = createEnv({ adapter: false });
  const status = env.manager.start(MEDIAPIPE);
  assertNothingStarted(env, status);
  assert.equal(status.lastError, route.UPPER_BODY_ADAPTER_ERROR);
});

await test("a refused contained launch refuses without a fallback", () => {
  const env = createEnv({ refuse: "host-policy-unsupported" });
  const status = env.manager.start(MEDIAPIPE);
  assertNothingStarted(env, status);
  assert.match(status.lastError, /\(stage=host-policy-unsupported\)$/);
  assert.equal(status.pipelineTrackingBackend, "mediapipe-face-landmarker");
});

await test("missing Pose prerequisites give fixed errors", () => {
  const refuses = (error, readiness) => {
    const env = createEnv();
    return (change) => {
      const undo = change();
      const status = env.manager.start(MEDIAPIPE);
      undo();
      assertNothingStarted(env, status);
      assert.equal(env.plans.length, 0);
      assert.equal(status.lastError, error);
      assert.equal(status.pipelineRouteReadiness, readiness);
    };
  };
  const model = refuses(route.UPPER_BODY_POSE_MODEL_ERROR, "model-unavailable");
  for (const value of [
    "",
    "pose.task",
    join(assetDir, "absent.task"),
    assetDir,
  ]) {
    model(() => {
      process.env[POSE_MODEL_ENV] = value;
      return () => (process.env[POSE_MODEL_ENV] = files.poseModel);
    });
  }
  const withoutFile = (file) => () => {
    rmSync(file);
    return () => writeFileSync(file, "");
  };
  refuses(
    route.UPPER_BODY_POSE_HELPER_ERROR,
    "helper-unavailable",
  )(withoutFile(files.poseHelper));
  refuses(
    route.UPPER_BODY_NATIVE_LIBRARY_ERROR,
    "helper-unavailable",
  )(withoutFile(files.library));
});

await test("an exit before the first frame explains the requirements", async () => {
  const early = createEnv();
  early.manager.start(MEDIAPIPE);
  early.tracker.emit("tracker-exit", 1);
  assert.ok(
    early.manager
      .getStatus()
      .lastError.endsWith(route.UPPER_BODY_STARTUP_EXIT_HINT),
  );
  // Ownership is still held until release, so a restart is fenced.
  early.manager.start(MEDIAPIPE);
  assert.equal(early.plans.length, 1);
  early.tracker.kill("SIGTERM");
  early.manager.start(MEDIAPIPE);
  assert.equal(early.plans.length, 2);
  await early.manager.stop();

  const late = createEnv();
  late.manager.start(MEDIAPIPE);
  late.tracker.stdout.write("{}\n");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(late.published.length, 1);
  late.tracker.emit("tracker-exit", 1);
  assert.match(late.manager.getStatus().lastError, /rebuild and retry\.$/);
  late.tracker.kill("SIGTERM");
});

// The same closed-literal rule that
// check-electron-mediapipe-development-route-status.mjs applies to
// nativePipeline.ts, for the refusals this module owns.
await test("the route module assigns only fixed readiness and error texts", () => {
  const source = readFileSync(
    join(mainSourceDir, "upperBodyDevelopmentRoute.ts"),
    "utf8",
  );
  const values = (field) =>
    [...source.matchAll(new RegExp(`${field}:\\s*([^,\\n]+)`, "g"))].map(
      ([, value]) => value.trim(),
    );
  assert.deepEqual(values("pipelineRouteReadiness"), [
    "'model-unavailable'",
    "'helper-unavailable'",
    "'helper-unavailable'",
  ]);
  assert.deepEqual(values("lastError"), [
    "UPPER_BODY_POSE_MODEL_ERROR",
    "UPPER_BODY_POSE_HELPER_ERROR",
    "UPPER_BODY_NATIVE_LIBRARY_ERROR",
  ]);
});

await test("index.ts gates the launcher and no renderer file names the route", () => {
  const index = readFileSync(join(mainSourceDir, "index.ts"), "utf8");
  assert.match(
    index,
    /if \(!isUpperBodyDevelopmentOptIn\(process\.env, app\.isPackaged\)\) \{\s*return new NativePipelineManager\(\)\s*\}/,
  );
  assert.equal(index.split("new WindowsContainedTrackerLauncher(").length, 2);
  const grep = spawnSync(
    "git",
    [
      "grep",
      "-lE",
      "LVK_DEV_UPPER_BODY|upperBodyDevelopment|privateAdmission",
      "--",
      "apps/desktop/src/preload",
      "apps/desktop/src/renderer",
      "apps/web-preview/src",
    ],
    { cwd: repoRoot, encoding: "utf8" },
  );
  assert.equal(grep.status, 1, grep.stdout);
});

console.log(`Electron upper-body development route OK: ${passed} cases.`);
process.exit(0);
