import type { UpperBodyParts, UpperBodyRegion } from "@lvk/motion-protocol";
import { describe, expect, it } from "vitest";
import { UpperBodyReads as WebUpperBodyReads } from "../../../web-preview/src/motion/upperBodyReads";
import { UpperBodyReads } from "./upperBodyReads";

const UP = { x: 0, y: 1, z: 0 };
const NO_PARTS = {
  shoulderLine: 0,
  leftUpperArm: 0,
  leftForearm: 0,
  rightUpperArm: 0,
  rightForearm: 0,
};
const NO_STATES = {
  observed: 0,
  partial: 0,
  no_detection: 0,
  unobserved: 0,
  unavailable: 0,
  failed: 0,
  none: 0,
};
const partial = (
  observationId: number,
  ...parts: (keyof UpperBodyParts)[]
): UpperBodyRegion => ({
  state: "partial",
  observationId,
  ageMs: 0,
  parts: Object.fromEntries(parts.map((part) => [part, UP])),
});
const steady = (ms: number) => ({ lastMs: ms, meanMs: ms, maxMs: ms });

// The Web Preview has its own copy, for a report that means the same.
describe.each([
  ["LVK Studio", UpperBodyReads],
  ["the Web Preview", WebUpperBodyReads],
])("the counts of the upper body reads in %s", (_, Reads) => {
  it("begin with the first session", () => {
    const reads = new Reads();
    reads.record(null, null, null, 0);
    expect(reads.report()).toBeNull();
    reads.record("a", null, null, 100);
    expect(reads.report()).toEqual({
      frames: 1,
      states: { ...NO_STATES, none: 1 },
      usable: NO_PARTS,
      dropped: NO_PARTS,
      observations: 0,
      interruptions: 0,
      frameIntervalMs: null,
      observationAgeMs: null,
      interruptionMs: null,
    });
  });

  it("tell a part that is missing from an upper body that is", () => {
    const reads = new Reads();
    reads.record("a", partial(1, "shoulderLine", "leftUpperArm"), 10, 0);
    reads.record("a", partial(1, "shoulderLine", "leftUpperArm"), 30, 20);
    reads.record("a", partial(2, "shoulderLine"), 5, 60);
    expect(reads.report()).toMatchObject({
      dropped: { ...NO_PARTS, leftUpperArm: 1 },
      interruptions: 0,
    });
    reads.record("a", { state: "unobserved" }, null, 80);
    reads.record("a", { state: "unobserved" }, null, 100);
    expect(reads.report()).toMatchObject({
      interruptions: 1,
      interruptionMs: null,
    });
    // The same observation again, as after a frame that left it out.
    reads.record("a", partial(2, "shoulderLine"), 75, 130);
    expect(reads.report()).toEqual({
      frames: 6,
      states: { ...NO_STATES, partial: 4, unobserved: 2 },
      usable: { ...NO_PARTS, shoulderLine: 4, leftUpperArm: 2 },
      dropped: { ...NO_PARTS, shoulderLine: 1, leftUpperArm: 1 },
      observations: 2,
      interruptions: 1,
      frameIntervalMs: { lastMs: 30, meanMs: 26, maxMs: 40 },
      observationAgeMs: { lastMs: 75, meanMs: 30, maxMs: 75 },
      interruptionMs: steady(50),
    });
  });

  it("go on while the session is interrupted, and start over with the next one", () => {
    const reads = new Reads();
    reads.record("a", partial(7, "leftForearm"), 0, 0);
    reads.record(null, null, null, 20);
    const interrupted = reads.report();
    expect(interrupted).toMatchObject({
      frames: 2,
      states: { ...NO_STATES, partial: 1, none: 1 },
      interruptions: 1,
      frameIntervalMs: steady(20),
    });

    reads.record("b", partial(7, "leftForearm"), 0, 40);
    expect(reads.report()).toMatchObject({
      frames: 1,
      observations: 1,
      interruptions: 0,
      frameIntervalMs: null,
    });
    // A report does not change afterwards.
    expect(interrupted).toMatchObject({ frames: 2, interruptions: 1 });
  });

  it("hold no direction", () => {
    const reads = new Reads();
    const { x, y, z } = { x: 0.123, y: 0.456, z: 0.789 };
    reads.record(
      "a",
      { ...partial(1), parts: { leftForearm: { x, y, z } } } as UpperBodyRegion,
      0,
      0,
    );
    expect(JSON.stringify([reads, reads.report()])).not.toMatch(/123|456|789/);
  });
});
