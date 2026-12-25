import { useFrame } from "@react-three/fiber";
import { useRef, useState } from "react";
import type { AvatarMotionState } from "../motion/mapMotionFrameToAvatar";
import type { NativeMotionFrameConnection } from "../motion/nativeMotionFrameConnection";
import type { PrimitiveUpperBodyPose } from "../motion/upperBodyMapping";
import {
  UpperBodyPresentation,
  createNeutralUpperBodyPresentationFrame,
} from "../motion/upperBodyPresentation";

type DummyAvatarProps = {
  motion: AvatarMotionState;
  /** P4 body read for the native source; null keeps the body neutral. */
  readUpperBodySession?:
    | NativeMotionFrameConnection["readUpperBodySession"]
    | null;
};

type DummyAvatarModelProps = {
  motion: AvatarMotionState;
  upperBodyPose: PrimitiveUpperBodyPose;
};

type PrimitiveArmProps = {
  side: "left" | "right";
  upperArm: PrimitiveUpperBodyPose["leftUpperArm"];
  forearm: PrimitiveUpperBodyPose["leftForearm"];
};

// Deterministic primitive geometry. The avatar faces +Z toward the viewer, so
// its anatomical left shoulder is on +X. Each arm segment rests along its
// local (0, -1, 0).
const TORSO_PIVOT: [number, number, number] = [0, -1.15, 0];
const SHOULDER_OFFSET_X = 0.55;
const SHOULDER_OFFSET_Y = 0.55;
const UPPER_ARM_LENGTH = 0.6;
const FOREARM_LENGTH = 0.55;

function PrimitiveArm({ side, upperArm, forearm }: PrimitiveArmProps) {
  const sideSign = side === "left" ? 1 : -1;

  return (
    <group
      name={`${side}-shoulder`}
      position={[sideSign * SHOULDER_OFFSET_X, SHOULDER_OFFSET_Y, 0]}
    >
      <group name={`${side}-upper-arm`} quaternion={upperArm}>
        <mesh
          position={[0, -UPPER_ARM_LENGTH / 2, 0]}
          scale={[0.16, UPPER_ARM_LENGTH, 0.16]}
        >
          <boxGeometry />
          <meshNormalMaterial />
        </mesh>
        <group name={`${side}-elbow`} position={[0, -UPPER_ARM_LENGTH, 0]}>
          <group name={`${side}-forearm`} quaternion={forearm}>
            <mesh
              position={[0, -FOREARM_LENGTH / 2, 0]}
              scale={[0.14, FOREARM_LENGTH, 0.14]}
            >
              <boxGeometry />
              <meshNormalMaterial />
            </mesh>
          </group>
        </group>
      </group>
    </group>
  );
}

function DummyAvatarModel({ motion, upperBodyPose }: DummyAvatarModelProps) {
  const leftEyeHeight = 0.04 + motion.eyeOpen.left * 0.12;
  const rightEyeHeight = 0.04 + motion.eyeOpen.right * 0.12;
  const gazeX = motion.gaze[0] * 0.08;
  const gazeY = motion.gaze[1] * 0.05;
  const mouthWidth = 0.28 + motion.mouth.smile * 0.3;
  const mouthHeight = 0.05 + motion.mouth.open * 0.22;

  return (
    <group position={motion.rootPosition}>
      {/* The torso is a sibling of the head, so it never rotates the Face. */}
      <group
        name="torso"
        position={TORSO_PIVOT}
        quaternion={upperBodyPose.torso}
      >
        <mesh scale={[0.9, 1.35, 0.45]}>
          <boxGeometry />
          <meshNormalMaterial />
        </mesh>
        <PrimitiveArm
          side="left"
          upperArm={upperBodyPose.leftUpperArm}
          forearm={upperBodyPose.leftForearm}
        />
        <PrimitiveArm
          side="right"
          upperArm={upperBodyPose.rightUpperArm}
          forearm={upperBodyPose.rightForearm}
        />
      </group>
      <group rotation={motion.headRotation}>
        <mesh position={[0, 0.25, 0]} scale={[0.95, 1.05, 0.9]}>
          <sphereGeometry args={[0.75, 32, 32]} />
          <meshNormalMaterial />
        </mesh>
        <mesh
          position={[-0.27, 0.35, 0.68]}
          scale={[0.14, leftEyeHeight, 0.04]}
        >
          <sphereGeometry args={[1, 16, 16]} />
          <meshBasicMaterial />
        </mesh>
        <mesh
          position={[0.27, 0.35, 0.68]}
          scale={[0.14, rightEyeHeight, 0.04]}
        >
          <sphereGeometry args={[1, 16, 16]} />
          <meshBasicMaterial />
        </mesh>
        <mesh
          position={[-0.27 + gazeX, 0.35 + gazeY, 0.73]}
          scale={[0.045, 0.045, 0.02]}
        >
          <sphereGeometry args={[1, 12, 12]} />
          <meshNormalMaterial />
        </mesh>
        <mesh
          position={[0.27 + gazeX, 0.35 + gazeY, 0.73]}
          scale={[0.045, 0.045, 0.02]}
        >
          <sphereGeometry args={[1, 12, 12]} />
          <meshNormalMaterial />
        </mesh>
        <mesh
          position={[0, -0.12, 0.72]}
          scale={[mouthWidth, mouthHeight, 0.04]}
        >
          <boxGeometry />
          <meshNormalMaterial />
        </mesh>
      </group>
    </group>
  );
}

export function DummyAvatar({
  motion,
  readUpperBodySession = null,
}: DummyAvatarProps) {
  // Presentation state lives only as long as this primitive avatar is mounted,
  // so unmounting or switching to a GLB discards it.
  const presentationRef = useRef<UpperBodyPresentation | null>(null);
  const lastFrameMsRef = useRef<number | null>(null);
  const [upperBody, setUpperBody] = useState(
    createNeutralUpperBodyPresentationFrame,
  );

  useFrame(() => {
    presentationRef.current ??= new UpperBodyPresentation();
    // P4 evaluates freshness on its monotonic clock inside this read, at
    // every rendered frame, including when no new message has arrived.
    const session = readUpperBodySession?.() ?? null;
    const nowMs = performance.now();
    // Blends start at the previous frame, so they advance at every frame even
    // when each one finds a new observation.
    const lastFrameMs = lastFrameMsRef.current ?? nowMs;
    lastFrameMsRef.current = nowMs;
    setUpperBody(presentationRef.current.update(session, nowMs, lastFrameMs));
  });

  return <DummyAvatarModel motion={motion} upperBodyPose={upperBody.pose} />;
}
