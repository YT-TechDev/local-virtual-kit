import {
  PUBLIC_MAX_OBSERVATION_AGE_MS,
  type UpperBodyRegion,
} from "@lvk/motion-protocol";

type Observation = Extract<UpperBodyRegion, { observationId: number }>;
type InactiveBodyState = Exclude<UpperBodyRegion, Observation>["state"];

type CurrentObservation = {
  id: number;
  deadlineMs: number;
  observation: Observation | null;
};

const MAX_ANOMALY_COUNT = 65_535;

// The shared parser projects all accepted parts and vectors into canonical key order.
const canonicalParts = (observation: Observation) =>
  "parts" in observation ? JSON.stringify(observation.parts) : undefined;

export class UpperBodyFreshness {
  // The current id is also the connection's observation high-water mark.
  private current: CurrentObservation | null = null;
  private inactiveState: InactiveBodyState | null = null;
  private readonly anomalies = {
    superseded: 0,
    inconsistent: 0,
    afterFailure: 0,
  };

  private countAnomaly(kind: keyof UpperBodyFreshness["anomalies"]): void {
    this.anomalies[kind] = Math.min(
      this.anomalies[kind] + 1,
      MAX_ANOMALY_COUNT,
    );
  }

  accept(body: UpperBodyRegion, receivedAtMs: number): void {
    if (this.inactiveState === "failed") {
      if (body.state !== "failed") {
        this.countAnomaly("afterFailure");
      }
      return;
    }

    this.expire(receivedAtMs);
    const current = this.current;
    if (!("observationId" in body)) {
      this.inactiveState = body.state;
      if (body.state === "failed" && current !== null) {
        current.observation = null;
      }
      return;
    }

    const candidateDeadline =
      receivedAtMs + (PUBLIC_MAX_OBSERVATION_AGE_MS - body.ageMs);

    if (current === null || body.observationId > current.id) {
      this.current = {
        id: body.observationId,
        deadlineMs: candidateDeadline,
        observation: body,
      };
      this.inactiveState = null;
      return;
    }

    if (body.observationId < current.id) {
      this.countAnomaly("superseded");
      this.inactiveState = "unobserved";
      return;
    }

    const previous = current.observation;
    if (previous === null) {
      this.inactiveState = "unobserved";
      return;
    }

    if (
      body.ageMs < previous.ageMs ||
      body.state !== previous.state ||
      canonicalParts(body) !== canonicalParts(previous)
    ) {
      this.countAnomaly("inconsistent");
      this.inactiveState = "unobserved";
      return;
    }

    current.deadlineMs = Math.min(current.deadlineMs, candidateDeadline);
    current.observation = body;
    this.inactiveState = null;
  }

  expire(nowMs: number): void {
    if (this.current !== null && nowMs > this.current.deadlineMs) {
      // Keep only the id and deadline after expiry, including across invalidation.
      this.current.observation = null;
    }
  }

  read(nowMs: number): UpperBodyRegion {
    this.expire(nowMs);

    if (this.inactiveState !== null) {
      return { state: this.inactiveState };
    }

    const observation = this.current?.observation;
    // Keep the retained observation independent of a consumer's snapshot.
    return observation ? structuredClone(observation) : { state: "unobserved" };
  }

  /** Age of the observation that `read` returns at `nowMs`, if it has one. */
  readAgeMs(nowMs: number): number | null {
    this.expire(nowMs);
    if (this.inactiveState !== null || !this.current?.observation) {
      return null;
    }
    return PUBLIC_MAX_OBSERVATION_AGE_MS - (this.current.deadlineMs - nowMs);
  }
}
