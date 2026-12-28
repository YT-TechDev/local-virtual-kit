import type { UpperBodyParts, UpperBodyRegion } from "@lvk/motion-protocol";

/**
 * Counts what the avatar finds when it reads the effective upper body. It
 * reads once per rendered frame, so a read stands for a frame. Nothing
 * decides by these counts, and they hold no directions: only how often and
 * how long (`docs/UPPER_BODY_PRESENTATION_DIAGNOSTICS.md`).
 *
 * They cover one session, which is a connection here. They begin with its
 * first read, go on while it is interrupted, and start over with the next
 * one. LVK Studio counts the same with a copy of this file
 * (`apps/desktop-tauri/src/runtime/upperBodyReads.ts`), so that the reports
 * of both can be compared.
 */

export type DurationReport = {
  readonly lastMs: number;
  readonly meanMs: number;
  readonly maxMs: number;
};

export class Duration {
  private count = 0;
  private totalMs = 0;
  private lastMs = 0;
  private maxMs = 0;

  add(ms: number): void {
    this.count++;
    this.totalMs += ms;
    this.lastMs = ms;
    this.maxMs = Math.max(this.maxMs, ms);
  }

  /** Whole milliseconds; null if nothing was measured. */
  report(): DurationReport | null {
    if (this.count === 0) return null;
    return {
      lastMs: Math.round(this.lastMs),
      meanMs: Math.round(this.totalMs / this.count),
      maxMs: Math.round(this.maxMs),
    };
  }
}

const PARTS = [
  "shoulderLine",
  "leftUpperArm",
  "leftForearm",
  "rightUpperArm",
  "rightForearm",
] as const satisfies readonly (keyof UpperBodyParts)[];

const perPart = () => ({
  shoulderLine: 0,
  leftUpperArm: 0,
  leftForearm: 0,
  rightUpperArm: 0,
  rightForearm: 0,
});

const createCounts = () => ({
  frames: 0,
  /** Frames by state; `none` is without a session or without a body. */
  states: {
    observed: 0,
    partial: 0,
    no_detection: 0,
    unobserved: 0,
    unavailable: 0,
    failed: 0,
    none: 0,
  } satisfies Record<UpperBodyRegion["state"] | "none", number>,
  /** Frames on which a part was usable. */
  usable: perPart(),
  /** How often a part was usable on one frame and not on the next one. */
  dropped: perPart(),
  /** Observations that reached a frame. */
  observations: 0,
  /** How often no part was left after a frame with some. */
  interruptions: 0,
});

export type UpperBodyReadReport = Readonly<ReturnType<typeof createCounts>> & {
  readonly frameIntervalMs: DurationReport | null;
  /** Age of the observation, on the frames that had one. */
  readonly observationAgeMs: DurationReport | null;
  /** From the first frame without a part to the next one with some. */
  readonly interruptionMs: DurationReport | null;
};

const createTally = (owner: unknown) => ({
  owner,
  counts: createCounts(),
  frameInterval: new Duration(),
  observationAge: new Duration(),
  interruption: new Duration(),
  lastReadMs: null as number | null,
  lastObservationId: null as number | null,
  lastUsable: [] as (typeof PARTS)[number][],
  interruptedAtMs: null as number | null,
});

export class UpperBodyReads {
  private tally: ReturnType<typeof createTally> | null = null;

  /** `ageMs` is null for a body without an observation. */
  record(
    owner: unknown,
    body: UpperBodyRegion | null,
    ageMs: number | null,
    nowMs: number,
  ): void {
    if (owner !== null && owner !== this.tally?.owner) {
      this.tally = createTally(owner);
    }
    const tally = this.tally;
    if (tally === null) return;
    const { counts } = tally;

    counts.frames++;
    counts.states[body?.state ?? "none"]++;
    if (tally.lastReadMs !== null) {
      tally.frameInterval.add(nowMs - tally.lastReadMs);
    }
    tally.lastReadMs = nowMs;
    if (ageMs !== null) tally.observationAge.add(ageMs);
    if (
      body !== null &&
      "observationId" in body &&
      body.observationId !== tally.lastObservationId
    ) {
      tally.lastObservationId = body.observationId;
      counts.observations++;
    }

    const last = tally.lastUsable;
    const usable =
      body !== null && "parts" in body
        ? PARTS.filter((part) => body.parts[part])
        : [];
    tally.lastUsable = usable;
    for (const part of usable) counts.usable[part]++;
    for (const part of last) {
      if (!usable.includes(part)) counts.dropped[part]++;
    }
    if (usable.length === 0 && last.length > 0) {
      counts.interruptions++;
      tally.interruptedAtMs = nowMs;
    } else if (usable.length > 0 && tally.interruptedAtMs !== null) {
      tally.interruption.add(nowMs - tally.interruptedAtMs);
      tally.interruptedAtMs = null;
    }
  }

  /** Null before the first session. */
  report(): UpperBodyReadReport | null {
    if (this.tally === null) return null;
    const { counts, frameInterval, observationAge, interruption } = this.tally;
    return {
      ...structuredClone(counts),
      frameIntervalMs: frameInterval.report(),
      observationAgeMs: observationAge.report(),
      interruptionMs: interruption.report(),
    };
  }
}
