import type { UpperBodyParts, UpperBodyRegion } from "@lvk/motion-protocol";
import type {
  NativeMotionConnectionIdentity,
  NativeUpperBodySession,
} from "./nativeMotionFrameConnection";
import {
  PRIMITIVE_UPPER_BODY_JOINTS,
  computePrimitiveUpperBodyTarget,
  createNeutralPrimitiveUpperBodyPose,
  slerpQuaternions,
  type PrimitiveUpperBodyJoint,
  type PrimitiveUpperBodyPose,
  type PrimitiveUpperBodyUsability,
  type QuaternionTuple,
} from "./upperBodyMapping";

// Renderer-local presentation of the primitive avatar's upper body. These
// durations are presentation constants only. They are not observation-age
// limits and never extend P4 freshness: usability is decided by the P4 read
// at every evaluation, and an unusable part targets neutral at once.

/** Ease from the displayed pose toward a new observation's target. */
export const UPPER_BODY_TRACKING_BLEND_MS = 100;

/** Ease from the displayed pose toward neutral after invalidation. */
export const UPPER_BODY_NEUTRAL_BLEND_MS = 100;

export type UpperBodyPresentationFrame = {
  /** Displayed local joint rotations. */
  pose: PrimitiveUpperBodyPose;
  /** Usability of each joint's target at this evaluation. */
  usable: PrimitiveUpperBodyUsability;
};

/** Observation id of the current tracking target, or neutral. */
type TransitionKey = number | "neutral";

type JointTransition = {
  key: TransitionKey;
  from: QuaternionTuple;
  startMs: number;
  durationMs: number;
};

/** Easing timeline of one observation within one connection. */
type ObservationTimeline = {
  observationId: number;
  startMs: number;
};

type UsableObservation = {
  observationId: number;
  parts: UpperBodyParts;
};

const usableObservation = (
  body: UpperBodyRegion | null,
): UsableObservation | null => {
  if (body === null) {
    return null;
  }
  // Only P4's effective observed and partial states supply parts.
  if (body.state === "observed" || body.state === "partial") {
    return { observationId: body.observationId, parts: body.parts };
  }
  return null;
};

const smoothstep = (amount: number): number =>
  amount * amount * (3 - 2 * amount);

const blendProgress = (transition: JointTransition, nowMs: number): number => {
  const elapsedMs = nowMs - transition.startMs;
  if (!(elapsedMs < transition.durationMs)) {
    return 1;
  }
  return smoothstep(Math.max(0, elapsedMs) / transition.durationMs);
};

const sameQuaternion = (a: QuaternionTuple, b: QuaternionTuple): boolean =>
  a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];

export const createNeutralUpperBodyPresentationFrame =
  (): UpperBodyPresentationFrame => ({
    pose: createNeutralPrimitiveUpperBodyPose(),
    usable: {
      torso: false,
      leftUpperArm: false,
      leftForearm: false,
      rightUpperArm: false,
      rightForearm: false,
    },
  });

/**
 * Per-avatar presentation state. Create one per mounted primitive avatar and
 * evaluate it at every rendered frame with the P4 session read.
 *
 * - Ownership is scoped to the connection identity. A different identity,
 *   including null for a disconnected, disabled, or non-native source, clears
 *   the observation timeline and every joint transition, so the same numeric
 *   observation id on a new connection is a new observation.
 * - A transition starts at `displayedMs`, the time of the last rendered frame,
 *   because the pose it leaves was displayed until then. Started at the
 *   evaluation that finds the new target, it would lose one frame interval per
 *   observation. With a new observation at every rendered frame that is all of
 *   it, and the pose would never move.
 * - A usable observation with a new id starts one tracking transition per
 *   usable joint, from the displayed pose. Repeated reads of the same id do not
 *   restart it. A same-id recovery after a temporary invalidation retargets on
 *   the observation's original timeline, so a completed timeline returns to
 *   the observation's values at once and nothing is extended.
 * - An unusable joint targets neutral at the first evaluation and is reported
 *   unusable at once, whatever its displayed residual pose. Its neutral
 *   transition starts once and is not restarted by repeated unusable reads.
 * - Interpolation is per joint in parent-local space. Each target is computed
 *   against the parent's target, so a completed transition reconstructs the
 *   intended absolute directions exactly.
 */
export class UpperBodyPresentation {
  private connection: NativeMotionConnectionIdentity | null = null;
  private timeline: ObservationTimeline | null = null;
  private transitions: Partial<
    Record<PrimitiveUpperBodyJoint, JointTransition>
  > = {};
  private frame: UpperBodyPresentationFrame =
    createNeutralUpperBodyPresentationFrame();

  update(
    session: NativeUpperBodySession | null,
    nowMs: number,
    displayedMs: number = nowMs,
  ): UpperBodyPresentationFrame {
    const connection = session?.connection ?? null;
    if (connection !== this.connection) {
      this.connection = connection;
      this.timeline = null;
      this.transitions = {};
    }

    const observation = usableObservation(session?.body ?? null);
    if (
      observation !== null &&
      this.timeline?.observationId !== observation.observationId
    ) {
      this.timeline = {
        observationId: observation.observationId,
        startMs: displayedMs,
      };
    }

    const target = computePrimitiveUpperBodyTarget(observation?.parts ?? null);
    const timeline = this.timeline;
    const pose = {} as PrimitiveUpperBodyPose;
    for (const joint of PRIMITIVE_UPPER_BODY_JOINTS) {
      const tracking = target.usable[joint] && timeline !== null;
      const key: TransitionKey = tracking ? timeline.observationId : "neutral";
      let transition = this.transitions[joint];
      if (transition?.key !== key) {
        transition = {
          key,
          from: this.frame.pose[joint],
          startMs: tracking ? timeline.startMs : displayedMs,
          durationMs: tracking
            ? UPPER_BODY_TRACKING_BLEND_MS
            : UPPER_BODY_NEUTRAL_BLEND_MS,
        };
        this.transitions[joint] = transition;
      }
      pose[joint] = slerpQuaternions(
        transition.from,
        target.pose[joint],
        blendProgress(transition, nowMs),
      );
    }

    const previous = this.frame;
    const unchanged = PRIMITIVE_UPPER_BODY_JOINTS.every(
      (joint) =>
        sameQuaternion(previous.pose[joint], pose[joint]) &&
        previous.usable[joint] === target.usable[joint],
    );
    if (!unchanged) {
      this.frame = { pose, usable: target.usable };
    }
    return this.frame;
  }
}
