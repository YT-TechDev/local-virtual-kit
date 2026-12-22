import type { UpperBodyRegion } from "@lvk/motion-protocol";
import { describe, expect, it } from "vitest";
import { UpperBodyFreshness } from "../../../web-preview/src/motion/upperBodyFreshness";
import vectors from "../../fixtures/motion-frames/upper-body-freshness-vectors.json";
import type { EffectiveUpperBody } from "./nativeRuntime";
import { createUpperBodyReceiver, upperBodyAt } from "./nativeUpperBody";

type Step = { atMs: number } & (
  | { accept: UpperBodyRegion }
  | { read: EffectiveUpperBody }
);
const sequences = vectors.sequences as { name: string; steps: Step[] }[];

const partial = (observationId: number, ageMs = 0): UpperBodyRegion => ({
  state: "partial",
  observationId,
  ageMs,
  parts: { leftUpperArm: { x: 0, y: -1, z: 0 } },
});
const body = (
  region: UpperBodyRegion,
  remainingMs: number | null,
): EffectiveUpperBody => ({ region, remainingMs });
const UNOBSERVED = { state: "unobserved" };

describe.each(sequences)("freshness sequence: $name", ({ steps }) => {
  // The backend is checked against the same file, so this ties it to the
  // Web Preview's implementation.
  it("states what the Web Preview shows", () => {
    const replay = (count: number) => {
      const reference = new UpperBodyFreshness();
      for (const step of steps.slice(0, count)) {
        if ("accept" in step) reference.accept(step.accept, step.atMs);
        else reference.read(step.atMs);
      }
      return reference;
    };
    steps.forEach((step, index) => {
      if (!("read" in step)) return;
      const { region, remainingMs } = step.read;
      expect(replay(index).read(step.atMs)).toEqual(region);
      if (remainingMs === null) return;
      const last = step.atMs + remainingMs;
      expect(replay(index).read(last)).toEqual(region);
      expect(replay(index).read(last + 1)).toEqual(UNOBSERVED);
    });
  });

  it("is shown the same way from snapshots alone", () => {
    const receiver = createUpperBodyReceiver();
    for (const step of steps) {
      if (!("read" in step)) continue;
      const { region, remainingMs } = step.read;
      const sample = receiver.receive(1, step.read, step.atMs);
      expect(upperBodyAt(sample, step.atMs)).toEqual(region);
      if (remainingMs === null) continue;
      const last = step.atMs + remainingMs;
      expect(upperBodyAt(sample, last)).toEqual(region);
      expect(upperBodyAt(sample, last + 1)).toEqual(UNOBSERVED);
    }
  });
});

describe("upper body received from snapshots", () => {
  it("never extends or revives an observation, whatever snapshots say", () => {
    const receiver = createUpperBodyReceiver();
    const first = receiver.receive(1, body(partial(3), 100), 1000);
    expect(first.deadlineMs).toBe(1100);
    for (const at of [1010, 1100, 1101, 5000]) {
      const repeated = receiver.receive(1, body(partial(3), 400), at);
      expect(repeated.deadlineMs).toBe(1100);
      expect(upperBodyAt(repeated, at).state).toBe(
        at <= 1100 ? "partial" : "unobserved",
      );
    }
    // The backend may shorten it.
    expect(receiver.receive(1, body(partial(4), 400), 2000).deadlineMs).toBe(
      2400,
    );
    expect(receiver.receive(1, body(partial(4), 50), 2010).deadlineMs).toBe(
      2060,
    );
  });

  it("keeps the deadline while the body is not usable", () => {
    const receiver = createUpperBodyReceiver();
    receiver.receive(1, body(partial(3), 100), 1000);
    receiver.receive(1, body({ state: "unavailable" }, null), 1010);
    expect(receiver.receive(1, body(partial(3), 400), 1020).deadlineMs).toBe(
      1100,
    );
  });

  it("does not go back to an earlier observation of the session", () => {
    const receiver = createUpperBodyReceiver();
    receiver.receive(1, body(partial(3), 400), 1000);
    const earlier = receiver.receive(1, body(partial(2), 400), 1001);
    expect(upperBodyAt(earlier, 1001)).toEqual(UNOBSERVED);
    // Another session has its own ids.
    const next = receiver.receive(2, body(partial(1), 400), 1002);
    expect(next).toEqual({
      sessionId: 2,
      region: partial(1),
      deadlineMs: 1402,
    });
  });
});
