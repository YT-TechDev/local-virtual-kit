import type { UpperBodyParts, UpperBodyRegion } from "@lvk/motion-protocol";
import { act, createRoot, extend } from "@react-three/fiber";
import { createElement, type ReactElement, type ReactNode } from "react";
import * as THREE from "three";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import WebPreviewApp from "../../../web-preview/src/App";
import { UpperBodyFreshness } from "../../../web-preview/src/motion/upperBodyFreshness";
import { UpperBodyPresentation as WebPresentation } from "../../../web-preview/src/motion/upperBodyPresentation";
import fixture from "../../fixtures/motion-frames/native-v2-session.json";
import { diagnosticsText } from "../app/diagnosticsText";
import { createNativeRuntimeClient } from "../runtime/nativeRuntime";
import {
  NATIVE_POLL_INTERVAL_MS,
  createNativeSession,
} from "../runtime/nativeSession";
import { DEFAULT_SETTINGS } from "../settings/types";
import { Character } from "./Character";
import { DEFAULT_ZOOM } from "./types";
import { UpperBodyPresentation as StudioPresentation } from "./upperBodyPresentation";

// One producer and three ways to show it: the Web Preview at its standard and
// at its OBS address, and LVK Studio (docs/
// UPPER_BODY_PRESENTATION_DIAGNOSTICS.md). The Web Preview is its whole `App`,
// which takes the route from `window.location` as in a browser, down to the
// scene graph. Studio is the real client, session and `Character`. Time, the
// WebSocket, `invoke` and WebGL are fake, HTML elements only pass on their
// children, and the scene is rendered in the same root as the page. This is
// no evidence about a browser, OBS, a camera or Native Core.

const { html } = vi.hoisted(() => ({
  html: {
    /** The latest properties of every HTML element, by its class name. */
    byClass: new Map<string, Record<string, unknown>>(),
    canvas: null as { gl?: { alpha?: boolean } } | null,
  },
}));
vi.mock("react/jsx-dev-runtime", async (importOriginal) => {
  const { jsxDEV, ...rest } =
    await importOriginal<typeof import("react/jsx-dev-runtime")>();
  const { Children, isValidElement } = await import("react");
  const three = await import("three");
  const Html = (props: { className?: string; children?: ReactNode }) => {
    if (props.className) html.byClass.set(props.className, props);
    return Children.toArray(props.children).filter(isValidElement);
  };
  const isHtml = (type: unknown) =>
    typeof type === "string" &&
    !(type[0].toUpperCase() + type.slice(1) in three);
  return {
    ...rest,
    jsxDEV: (...[type, ...args]: Parameters<typeof jsxDEV>) =>
      jsxDEV(isHtml(type) ? Html : type, ...args),
  };
});
vi.mock("@react-three/fiber", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@react-three/fiber")>()),
  Canvas: ({ children, ...props }: { children: ReactNode }) => {
    html.canvas = props;
    return children;
  },
}));

const PARTS = [
  "shoulderLine",
  "leftUpperArm",
  "leftForearm",
  "rightUpperArm",
  "rightForearm",
] as const;
type Part = (typeof PARTS)[number];
type AllParts = Required<UpperBodyParts>;
type Directions = Record<Part, THREE.Vector3>;

type Path = "standard" | "obs" | "studio";
const WEB_ADDRESS = {
  standard: "?source=native&debug=motion",
  obs: "?mode=obs&source=native&debug=motion",
};

/** What happens to the producer, in the order of time. */
type Step = { readonly atMs: number } & (
  | { readonly body: UpperBodyRegion }
  /** The page loses its connection; the session goes on. */
  | { readonly drop: true }
  /** The session ends, and the next one starts at once. */
  | { readonly restart: true }
);

/** One rendered frame. */
interface Shown {
  readonly atMs: number;
  /** What the presentation was given. */
  readonly state: UpperBodyRegion["state"] | "none";
  readonly observationId: number | null;
  readonly usable: readonly Part[];
  /** Where the meshes are after this frame, and as WebGL was called for it. */
  readonly pose: Directions;
  readonly drawn: Directions;
}

beforeAll(() => {
  extend(THREE as unknown as Parameters<typeof extend>[0]);
  // R3F still uses the clock that this version of three.js deprecates.
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const position = (object: THREE.Object3D) =>
  new THREE.Vector3().setFromMatrixPosition(object.matrixWorld);
const between = (from: THREE.Object3D, to: THREE.Object3D) =>
  position(to).sub(position(from)).normalize();

/** The joints and the ends of the arms, by anatomical side. */
function armsOf(scene: THREE.Object3D, path: Path) {
  if (path !== "studio") {
    return (["left", "right"] as const).map((side) => {
      const forearm = scene.getObjectByName(`${side}-forearm`)!;
      return {
        shoulder: scene.getObjectByName(`${side}-shoulder`)!,
        elbow: forearm,
        hand: forearm.children[0],
      };
    });
  }
  // The avatar faces +Z: the arm at -X is its right one, and comes first.
  const [right, left] = scene.children[0].children[0].children.slice(2);
  return [left, right].map((shoulder) => {
    const forearm = shoulder.children[0].children[2];
    return { shoulder, elbow: forearm, hand: forearm.children[2] };
  });
}
function directionsOf(scene: THREE.Object3D, path: Path): Directions {
  scene.updateMatrixWorld(true);
  const [left, right] = armsOf(scene, path);
  return {
    shoulderLine: between(right.shoulder, left.shoulder),
    leftUpperArm: between(left.shoulder, left.elbow),
    leftForearm: between(left.elbow, left.hand),
    rightUpperArm: between(right.shoulder, right.elbow),
    rightForearm: between(right.elbow, right.hand),
  };
}

/** A React Three Fiber root without WebGL. */
async function mount(element: ReactElement, onDraw: () => void) {
  const events = { addEventListener() {}, removeEventListener() {} };
  const gl = {
    domElement: events,
    shadowMap: {},
    xr: events,
    renderLists: { dispose() {} },
    setPixelRatio() {},
    setSize() {},
    render: onDraw,
    forceContextLoss() {},
  };
  const root = createRoot(events as unknown as HTMLCanvasElement);
  await root.configure({
    gl: () => gl as unknown as THREE.WebGLRenderer,
    frameloop: "never",
    size: { width: 100, height: 100, top: 0, left: 0 },
  });
  const store = await act(async () => root.render(element));
  cleanups.push(() => act(async () => root.unmount()));
  return store;
}

const RUNNING = fixture.steps.find(
  ({ name }) => name === "all parts observed",
)!.snapshot;

/** The localhost bridge and the page that is connected to it. */
async function webPreview(path: "standard" | "obs", onDraw: () => void) {
  const OPEN = 1;
  const sockets: FakeSocket[] = [];
  class FakeSocket {
    static OPEN = OPEN;
    readyState = 0;
    onopen = () => {};
    onclose = () => {};
    onmessage: (event: { data: string }) => void = () => {};
    constructor() {
      sockets.push(this);
    }
    close() {
      this.readyState = 3;
      this.onclose();
    }
  }
  html.byClass.clear();
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("document", { documentElement: { dataset: {} } });
  vi.stubGlobal("window", {
    location: { search: WEB_ADDRESS[path] },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  });
  const store = await mount(createElement(WebPreviewApp), onDraw);
  let timestampMs = 0;
  const socket = () => sockets.at(-1)!;
  return {
    store,
    /** The bridge accepts every connection that the page has asked for. */
    settle() {
      if (socket().readyState !== 0) return;
      socket().readyState = OPEN;
      socket().onopen();
    },
    apply(step: Step) {
      if ("drop" in step || "restart" in step) return socket().close();
      timestampMs++;
      if (socket().readyState !== OPEN) return;
      const frame = { ...RUNNING.frame, timestampMs, upperBody: step.body };
      socket().onmessage({ data: JSON.stringify(frame) });
    },
    report(): string[] {
      const { children } = html.byClass.get(
        "motion-debug-overlay__diagnostics",
      )! as { children: ReactElement<{ children: ReactElement[] }>[] };
      return children.map((row) =>
        row.props.children
          .map((cell) => (cell.props as { children: string }).children)
          .join(": "),
      );
    },
  };
}

/** The native runtime behind `invoke`, and the avatar of LVK Studio. */
async function studio(onDraw: () => void) {
  let sessionId = 1;
  let timestampMs = 0;
  let framesAccepted = 0;
  let receivedAtMs = 0;
  // Rust applies the rules of this reference to every accepted frame; the
  // vectors of `nativeUpperBody.test.ts` hold both to the same results.
  let freshness = new UpperBodyFreshness();
  const snapshot = () => {
    const nowMs = performance.now();
    const region = freshness.read(nowMs);
    const ageMs = freshness.readAgeMs(nowMs);
    return {
      ...RUNNING,
      sessionId,
      framesAccepted,
      frame: framesAccepted ? { ...RUNNING.frame, timestampMs } : null,
      frameAgeMs: framesAccepted ? Math.floor(nowMs - receivedAtMs) : null,
      effectiveUpperBody: framesAccepted
        ? {
            region,
            remainingMs: ageMs === null ? null : Math.floor(400 - ageMs),
          }
        : null,
    };
  };
  const session = createNativeSession(
    createNativeRuntimeClient(async () => structuredClone(snapshot())),
  );
  const store = await mount(
    createElement(Character, {
      settings: DEFAULT_SETTINGS,
      driver: {
        kind: "native",
        readFrame: session.latestFrame,
        readUpperBody: session.latestUpperBody,
      },
      angle: 0,
      zoom: DEFAULT_ZOOM,
      output: false,
      onFps() {},
    }),
    onDraw,
  );
  const detach = session.attach();
  cleanups.unshift(async () => detach());
  return {
    store,
    settle() {},
    apply(step: Step) {
      if ("drop" in step) return;
      if ("restart" in step) {
        sessionId++;
        framesAccepted = 0;
        freshness = new UpperBodyFreshness();
        return;
      }
      timestampMs++;
      framesAccepted++;
      receivedAtMs = performance.now();
      freshness.accept(step.body, receivedAtMs);
    },
    report: () =>
      diagnosticsText({
        version: "0.17.0",
        adapterKind: "tauri",
        status: session.getStatus(),
        counters: session.getCounters(),
        upperBodyReads: session.upperBodyReads(),
        persistence: { kind: "saved" },
        loadIssue: null,
      })
        .split("\n")
        .filter((line) => line.startsWith("avatar.")),
  };
}

/** Time for the page to connect and for Studio's arms to come to rest. */
const START_MS = 1000;

/**
 * Plays the steps, and renders at the given times; both count from the start.
 * What happens at the time of a frame happens before it.
 */
async function play(
  path: Path,
  steps: readonly Step[],
  renderAtMs: readonly number[],
) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({
    now: 0,
    toFake: [
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "performance",
      "Date",
    ],
  });
  let drawn: Directions | null = null;
  const onDraw = () => (drawn = directionsOf(scene(), path));
  const consumer = await (path === "studio"
    ? studio(onDraw)
    : webPreview(path, onDraw));
  const scene = () => consumer.store.getState().scene;
  const given = vi.spyOn(
    path === "studio"
      ? StudioPresentation.prototype
      : WebPresentation.prototype,
    "update",
  );
  const advanceTo = async (atMs: number) => {
    await act(() => vi.advanceTimersByTimeAsync(atMs - performance.now()));
    await act(async () => consumer.settle());
  };
  const frame = (atMs: number) =>
    act(async () => consumer.store.getState().advance(atMs / 1000));

  await advanceTo(0);
  await frame(0);
  await advanceTo(START_MS);
  await frame(START_MS);

  const shown: Shown[] = [];
  const times = new Set([...steps.map(({ atMs }) => atMs), ...renderAtMs]);
  const renders = new Set(renderAtMs);
  for (const atMs of [...times].sort((a, b) => a - b)) {
    await advanceTo(START_MS + atMs);
    for (const step of steps) {
      if (step.atMs === atMs) await act(async () => consumer.apply(step));
    }
    if (!renders.has(atMs)) continue;
    await frame(START_MS + atMs);
    const [first, second] = given.mock.lastCall as unknown[];
    const region = (
      path === "studio"
        ? second
        : (first as { body: UpperBodyRegion | null } | null)?.body
    ) as UpperBodyRegion | null | undefined;
    const parts = region && "parts" in region ? region.parts : {};
    shown.push({
      atMs,
      state: region?.state ?? "none",
      observationId:
        region && "observationId" in region ? region.observationId : null,
      usable: PARTS.filter((part) => parts[part]),
      pose: directionsOf(scene(), path),
      drawn: drawn!,
    });
  }
  // The overlay takes its counts once per second.
  await act(() => vi.advanceTimersByTimeAsync(1000));
  given.mockRestore();
  return { shown, report: consumer.report() };
}

const every = (ms: number, untilMs: number, fromMs = 0) =>
  Array.from(
    { length: Math.floor((untilMs - fromMs) / ms) + 1 },
    (_, index) => fromMs + index * ms,
  );

const direction = (x: number, y: number, z: number) => {
  const { x: a, y: b, z: c } = new THREE.Vector3(x, y, z).normalize();
  return { x: a, y: b, z: c };
};
const RAISED: AllParts = {
  shoulderLine: direction(1, 0.1, 0.2),
  leftUpperArm: direction(1, 0.4, 0),
  leftForearm: direction(0.2, 1, 0.3),
  rightUpperArm: direction(-1, 0.2, 0.1),
  rightForearm: direction(-0.3, 1, 0),
};
const FORWARD: AllParts = {
  shoulderLine: direction(1, -0.1, -0.3),
  leftUpperArm: direction(0.2, -0.5, 1),
  leftForearm: direction(-0.4, 0.3, 1),
  rightUpperArm: direction(-0.6, -0.8, 0.4),
  rightForearm: direction(0.5, 0, 1),
};
const without = (parts: AllParts, ...names: Part[]): UpperBodyParts =>
  Object.fromEntries(
    Object.entries(parts).filter(([name]) => !names.includes(name as Part)),
  );
/** Of the joints without data; Studio's arms rest slightly spread. */
const restOf = (path: Path): AllParts => {
  const x = path === "studio" ? Math.sin(0.16) : 0;
  const y = path === "studio" ? -Math.cos(0.16) : -1;
  return {
    shoulderLine: { x: 1, y: 0, z: 0 },
    leftUpperArm: { x, y, z: 0 },
    leftForearm: { x, y, z: 0 },
    rightUpperArm: { x: -x, y, z: 0 },
    rightForearm: { x: -x, y, z: 0 },
  };
};

const FRAME_MS = 50;
const body = (
  observationId: number,
  parts: UpperBodyParts,
  ageMs: number,
): UpperBodyRegion => ({
  state: Object.keys(parts).length === 5 ? "observed" : "partial",
  observationId,
  ageMs,
  parts: parts as AllParts,
});
/** A MotionFrame every 50 ms that says the same about the body. */
const saying = (region: UpperBodyRegion, fromMs: number, toMs: number) =>
  every(FRAME_MS, toMs - FRAME_MS, fromMs).map(
    (atMs): Step => ({ atMs, body: region }),
  );
/** One observation in the frames of 400 ms, just captured in the first one. */
const observed = (
  observationId: number,
  parts: UpperBodyParts,
  fromMs: number,
  forMs = 400,
) =>
  every(FRAME_MS, fromMs + forMs - FRAME_MS, fromMs).map(
    (atMs): Step => ({ atMs, body: body(observationId, parts, atMs - fromMs) }),
  );
const UNOBSERVED: UpperBodyRegion = { state: "unobserved" };
const FAILED: UpperBodyRegion = { state: "failed" };

/** What the last frame up to a time has to show. */
interface Expected {
  readonly state: Shown["state"];
  readonly parts: UpperBodyParts;
}
type Check = Expected & {
  readonly atMs: number;
  /** If Studio shows something else, for a reason that the name gives. */
  readonly studio?: Expected;
};
const shows = (
  atMs: number,
  state: Shown["state"],
  parts: UpperBodyParts = {},
  studio?: Expected,
): Check => ({ atMs, state, parts, studio });

const SEQUENCES: Record<string, { steps: Step[]; checks: Check[] }> = {
  "valid observations": {
    steps: [
      ...observed(1, RAISED, 0),
      ...observed(2, FORWARD, 400),
      ...observed(3, RAISED, 800),
    ],
    checks: [
      shows(390, "observed", RAISED),
      shows(790, "observed", FORWARD),
      shows(1190, "observed", RAISED),
    ],
  },
  "partial observations": {
    steps: [
      ...observed(1, RAISED, 0),
      ...observed(2, without(FORWARD, "leftForearm"), 400),
      ...observed(3, without(RAISED, "rightUpperArm", "rightForearm"), 800),
      ...observed(4, { shoulderLine: FORWARD.shoulderLine }, 1200),
      ...observed(5, RAISED, 1600),
    ],
    checks: [
      shows(790, "partial", without(FORWARD, "leftForearm")),
      shows(1190, "partial", without(RAISED, "rightUpperArm", "rightForearm")),
      shows(1590, "partial", { shoulderLine: FORWARD.shoulderLine }),
      shows(1990, "observed", RAISED),
    ],
  },
  "an observation without a body": {
    steps: [
      ...observed(1, RAISED, 0),
      ...saying(
        { state: "no_detection", observationId: 2, ageMs: 0 },
        400,
        800,
      ),
      ...observed(3, FORWARD, 800),
    ],
    checks: [
      shows(390, "observed", RAISED),
      shows(790, "no_detection"),
      shows(1190, "observed", FORWARD),
    ],
  },
  "a repeated observation that expires, and frames without one": {
    steps: [
      ...observed(1, RAISED, 0),
      ...saying(UNOBSERVED, 400, 800),
      ...observed(2, FORWARD, 800),
      ...saying({ state: "unavailable" }, 1200, 1600),
    ],
    checks: [
      shows(390, "observed", RAISED),
      shows(790, "unobserved"),
      shows(1190, "observed", FORWARD),
      shows(1590, "unavailable"),
    ],
  },
  "an observation that is missing for a while and comes back": {
    steps: [
      ...observed(1, RAISED, 0, 150),
      ...saying(UNOBSERVED, 150, 200),
      ...every(FRAME_MS, 350, 200).map(
        (atMs): Step => ({ atMs, body: body(1, RAISED, atMs) }),
      ),
    ],
    checks: [shows(390, "observed", RAISED), shows(790, "unobserved")],
  },
  "frames that stop": {
    steps: observed(1, RAISED, 0, 200),
    checks: [shows(390, "observed", RAISED), shows(790, "unobserved")],
  },
  "a terminal failure, and an observation after it": {
    steps: [
      ...observed(1, RAISED, 0),
      ...saying(FAILED, 400, 800),
      ...observed(2, FORWARD, 800),
    ],
    checks: [
      shows(390, "observed", RAISED),
      shows(790, "failed"),
      shows(1190, "failed"),
    ],
  },
  // The page asks for a new connection after a second. Studio needs none.
  "a lost connection of the page": {
    steps: [
      ...observed(1, RAISED, 0),
      { atMs: 400, drop: true },
      ...[2, 3, 4, 5].flatMap((id) => observed(id, FORWARD, (id - 1) * 400)),
    ],
    checks: [
      shows(390, "observed", RAISED),
      shows(1390, "none", {}, { state: "observed", parts: FORWARD }),
      shows(1990, "observed", FORWARD),
    ],
  },
  // The ids start over: the next session has its own observation 4.
  "a restarted session with the same observation ids": {
    steps: [
      ...observed(4, RAISED, 0),
      { atMs: 400, restart: true },
      ...[1, 2, 3, 4].flatMap((id) => observed(id, FORWARD, id * 400)),
    ],
    checks: [
      shows(390, "observed", RAISED),
      shows(1390, "none", {}, { state: "observed", parts: FORWARD }),
      shows(1990, "observed", FORWARD),
    ],
  },
};

const IRREGULAR_MS = [16, 200, 33, 90, 5, 120, 40];
const irregular = (untilMs: number) => {
  const times = [0];
  for (let index = 0; times.at(-1)! < untilMs; index++) {
    times.push(times.at(-1)! + IRREGULAR_MS[index % IRREGULAR_MS.length]);
  }
  return times;
};
const CADENCES: Record<string, (untilMs: number) => number[]> = {
  "every 17 ms": (untilMs) => every(17, untilMs),
  "every 125 ms": (untilMs) => every(125, untilMs),
  "every 5 to 200 ms": irregular,
};

/** Joints with data point along it, the others in their direction of rest. */
function expectPose(path: Path, pose: Directions, parts: UpperBodyParts) {
  const rest = restOf(path);
  for (const part of PARTS) {
    const { x, y, z } = parts[part] ?? rest[part];
    expect(
      pose[part].angleTo(new THREE.Vector3(x, y, z)),
      `${path} ${part}`,
    ).toBeLessThan(1e-4);
  }
}

describe("the same MotionFrames in every presentation path", () => {
  it("takes the path from the address of the page", async () => {
    await play("standard", [], [0]);
    expect(html.canvas?.gl?.alpha).toBe(false);
    expect(html.byClass.has("preview-shell preview-shell--default")).toBe(true);
    expect(html.byClass.has("preview-calibration-panel")).toBe(true);
    for (const cleanup of cleanups.splice(0)) await cleanup();

    await play("obs", [], [0]);
    expect(html.canvas?.gl?.alpha).toBe(true);
    expect(html.byClass.has("preview-shell preview-shell--obs")).toBe(true);
    expect(html.byClass.has("preview-calibration-panel")).toBe(false);
  });

  describe.each(Object.entries(SEQUENCES))("%s", (_, { steps, checks }) => {
    it.each(Object.entries(CADENCES))("rendered %s", async (__, cadence) => {
      const renderAtMs = cadence(checks.at(-1)!.atMs);
      const standard = await play("standard", steps, renderAtMs);
      const obs = await play("obs", steps, renderAtMs);
      const native = await play("studio", steps, renderAtMs);

      // The OBS address changes nothing about the avatar at any frame.
      expect(obs.shown).toEqual(standard.shown);
      expect(obs.report).toEqual(standard.report);

      for (const [path, { shown }] of [
        ["standard", standard],
        ["obs", obs],
        ["studio", native],
      ] as const) {
        for (const { atMs, studio: other, ...common } of checks) {
          const { state, parts } = (path === "studio" && other) || common;
          const last = shown.findLast((frame) => frame.atMs <= atMs)!;
          const label = `${path} at ${atMs}`;
          expect(last.state, label).toBe(state);
          expect(last.usable, label).toEqual(PARTS.filter((p) => parts[p]));
          expectPose(path, last.pose, parts);
        }
      }
    });
  });
});

/** The first frame that was given an observation. */
const firstWith = (shown: readonly Shown[], observationId: number) =>
  shown.find((frame) => frame.observationId === observationId)!.atMs;
const angles = (a: Directions, b: Directions) =>
  PARTS.map((part) => a[part].angleTo(b[part]));

describe("when a presentation path shows it", () => {
  const { steps } = SEQUENCES["valid observations"];

  it("gives a page every observation at its next frame, and Studio at the one after its next poll", async () => {
    const RENDER_MS = 5;
    const renderAtMs = every(RENDER_MS, 1200);
    const page = await play("standard", steps, renderAtMs);
    const native = await play("studio", steps, renderAtMs);
    const delays = [1, 2, 3].map((id) => {
      expect(firstWith(page.shown, id)).toBe((id - 1) * 400);
      return firstWith(native.shown, id) - (id - 1) * 400;
    });
    expect(Math.max(...delays)).toBeGreaterThan(0);
    expect(Math.max(...delays)).toBeLessThanOrEqual(
      NATIVE_POLL_INTERVAL_MS + RENDER_MS,
    );
  });

  it("ends an observation at the same age everywhere when the frames stop", async () => {
    const steps = observed(1, RAISED, 0, 200);
    for (const path of ["standard", "obs", "studio"] as const) {
      const { shown } = await play(path, steps, every(5, 600));
      const last = shown.findLast(({ usable }) => usable.length > 0)!;
      expect(last.atMs, path).toBe(400);
    }
  });

  // A page hands the pose to React, which applies it after the frame is drawn.
  it("draws the pose of a page one rendered frame late, and that of Studio at once", async () => {
    const renderAtMs = every(125, 1200);
    for (const path of ["standard", "obs", "studio"] as const) {
      const { shown } = await play(path, steps, renderAtMs);
      const lag = path === "studio" ? 0 : 1;
      let moved = 0;
      for (let index = 1; index < shown.length; index++) {
        const { drawn, pose } = shown[index];
        const label = `${path} at ${shown[index].atMs}`;
        expect(
          Math.max(...angles(drawn, shown[index - lag].pose)),
          label,
        ).toBeLessThan(1e-6);
        moved = Math.max(moved, ...angles(pose, shown[index - 1].pose));
      }
      // Otherwise both would pass whatever the lag is.
      expect(moved, path).toBeGreaterThan(0.5);
    }
  });

  // As in a tab or a source that is not visible: no frame is rendered.
  it("goes on with the current observation after a time without rendered frames", async () => {
    const renderAtMs = [...every(17, 300), 1000, 1017];
    for (const path of ["standard", "obs", "studio"] as const) {
      const { shown } = await play(path, steps, renderAtMs);
      const [resumed, next] = shown.slice(-2);
      expect(resumed.observationId, path).toBe(3);
      expectPose(path, resumed.pose, RAISED);
      expectPose(path, next.drawn, RAISED);
    }
  });

  // With the mean intervals that the owner reported on December 28: a frame
  // every 51 ms, a result every 204 ms, 164 ms after its capture. A result can
  // then be 214 ms old in its first frame. It expires 186 ms later, 18 ms
  // before the next one. Pages that render every 102 ms meet that gap at every
  // second frame or never, depending only on when they started.
  it("shows a gap between two observations or not, depending on the time of the frames alone", async () => {
    const steps = every(51, 2050, 214).map((atMs): Step => {
      const index = Math.floor((atMs - 164) / 204);
      return { atMs, body: body(index + 1, RAISED, atMs - index * 204) };
    });
    for (const path of ["standard", "obs"] as const) {
      const never = await play(path, steps, every(102, 2000, 254));
      expect(new Set(never.shown.map(({ state }) => state))).toEqual(
        new Set(["observed"]),
      );
      const always = await play(path, steps, every(102, 2000, 306));
      always.shown.forEach(({ state, pose }, index) => {
        expect(state).toBe(index % 2 ? "unobserved" : "observed");
        expectPose(path, pose, index % 2 ? {} : RAISED);
      });
    }
  });
});

describe("the report of a presentation path", () => {
  // Studio has polled every change before the next one of these frames.
  it("says what its frames were given, under the same names", async () => {
    const steps = [
      ...observed(1, RAISED, 0),
      ...saying(
        { state: "no_detection", observationId: 2, ageMs: 0 },
        400,
        600,
      ),
      ...observed(3, without(FORWARD, "leftForearm"), 600),
    ];
    const reports = {} as Record<Path, string[]>;
    for (const path of ["standard", "obs", "studio"] as const) {
      reports[path] = (await play(path, steps, every(100, 900, 50))).report;
    }

    const found = [
      "avatar.states: observed 4, partial 3, no_detection 2, unobserved 0, unavailable 0, failed 0, none 0",
      "avatar.usable: shoulderLine 7, leftUpperArm 7, leftForearm 4, rightUpperArm 7, rightForearm 7",
      "avatar.dropped: shoulderLine 1, leftUpperArm 1, leftForearm 1, rightUpperArm 1, rightForearm 1",
      "avatar.observations: 3",
      "avatar.observationAgeMs: last 250, mean 161, max 350",
      "avatar.interruptions: 1",
      "avatar.interruptionMs: last 200, mean 200, max 200",
    ];
    expect(reports.studio).toEqual([
      "avatar.frames: 9",
      "avatar.frameIntervalMs: last 100, mean 100, max 100",
      ...found,
    ]);
    // A page also counts its two frames before the first MotionFrame.
    expect(reports.standard).toEqual([
      "connections: 1",
      "frames: accepted 20, rejected 0",
      "receiptIntervalMs: last 50, mean 50, max 50",
      "avatar.frames: 11",
      "avatar.frameIntervalMs: last 100, mean 185, max 1000",
      found[0].replace("none 0", "none 2"),
      ...found.slice(1),
    ]);
    expect(reports.obs).toEqual(reports.standard);
  });
});
