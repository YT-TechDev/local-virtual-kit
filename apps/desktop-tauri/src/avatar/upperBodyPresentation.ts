import type { UpperBodyParts, UpperBodyRegion } from "@lvk/motion-protocol";
import { Quaternion } from "three";
import {
  UPPER_BODY_JOINTS,
  upperBodyTarget,
  type ShoulderSpread,
  type UpperBodyJoint,
  type UpperBodyPose,
} from "./upperBodyMapping";

/**
 * Duration (ms) of the blend toward a new observation, and of the blend back
 * to neutral. It only smooths what is displayed: whether an observation is
 * usable is decided before it gets here.
 */
export const UPPER_BODY_BLEND_MS = 100;

/** The observation a joint follows, or neutral. */
type TransitionKey = number | "neutral";

interface Transition {
  readonly key: TransitionKey;
  readonly from: Quaternion;
  readonly startMs: number;
}

const smoothstep = (t: number) => t * t * (3 - 2 * t);

function observedParts(
  region: UpperBodyRegion | null,
): { id: number; parts: UpperBodyParts } | null {
  return region?.state === "observed" || region?.state === "partial"
    ? { id: region.observationId, parts: region.parts }
    : null;
}

/**
 * Displayed upper-body pose of one mounted avatar, evaluated at every
 * rendered frame (`docs/MOTION_MAPPING.md` §8.7).
 *
 * - Observations belong to an owner, the native session. With another owner,
 *   or none, everything known about them is forgotten: the same id is then a
 *   new observation.
 * - A new observation starts one blend from the displayed pose. Its repeats
 *   do not restart it, and when it returns after an interruption it continues
 *   on its original timeline.
 * - A joint without data blends to neutral once, from the first frame on
 *   which it has none.
 * - A blend starts at `displayedMs`, the time of the last rendered frame,
 *   because the pose it leaves was displayed until then. Started at `nowMs`,
 *   it would never advance while every rendered frame finds a new observation.
 */
export class UpperBodyPresentation {
  private owner: number | null = null;
  private observation: { id: number; startMs: number } | null = null;
  private transitions: Partial<Record<UpperBodyJoint, Transition>> = {};
  private readonly pose: UpperBodyPose = {
    torso: new Quaternion(),
    leftUpperArm: new Quaternion(),
    leftForearm: new Quaternion(),
    rightUpperArm: new Quaternion(),
    rightForearm: new Quaternion(),
  };

  /** Returns the pose to display at `nowMs`; it is reused by later calls. */
  update(
    owner: number | null,
    region: UpperBodyRegion | null,
    spread: ShoulderSpread,
    nowMs: number,
    displayedMs: number = nowMs,
  ): UpperBodyPose {
    if (owner !== this.owner) {
      this.owner = owner;
      this.observation = null;
      this.transitions = {};
    }
    const observed = observedParts(region);
    if (observed && observed.id !== this.observation?.id) {
      this.observation = { id: observed.id, startMs: displayedMs };
    }
    const target = upperBodyTarget(observed?.parts ?? null, spread);
    for (const joint of UPPER_BODY_JOINTS) {
      const { rotation, usable } = target[joint];
      const followed = usable ? this.observation : null;
      const key = followed?.id ?? "neutral";
      let transition = this.transitions[joint];
      if (transition?.key !== key) {
        transition = {
          key,
          from: this.pose[joint].clone(),
          startMs: followed?.startMs ?? displayedMs,
        };
        this.transitions[joint] = transition;
      }
      const elapsed = Math.max(0, nowMs - transition.startMs);
      const progress = smoothstep(Math.min(1, elapsed / UPPER_BODY_BLEND_MS));
      this.pose[joint].slerpQuaternions(transition.from, rotation, progress);
    }
    return this.pose;
  }
}
