import { useFrame, useThree } from "@react-three/fiber";
import { useEffect, useRef } from "react";
import { MathUtils, type Group, type Mesh } from "three";
import { upperBodyAt } from "../runtime/nativeUpperBody";
import {
  MOUTH_OPEN_GAIN,
  MOUTH_SMILE_GAIN,
  NEUTRAL_FACE_POSE,
  eyeScale,
  nativePoseAt,
} from "./nativePose";
import type { AvatarViewProps } from "./types";
import { UpperBodyPresentation } from "./upperBodyPresentation";

// Procedural dummy avatar from the approved prototype. With the simulation
// driver all motion is synthetic (sine waves). With the native driver it only
// follows received native MotionFrames, Face and upper body independently, and
// holds the neutral pose otherwise; nothing here reads camera input.

type Vec3 = [number, number, number];

function Ball({
  p,
  s,
  c,
  rough = 0.65,
}: {
  p: Vec3;
  s: Vec3;
  c: string;
  rough?: number;
}) {
  return (
    <mesh position={p} scale={s}>
      <sphereGeometry args={[1, 32, 24]} />
      <meshStandardMaterial color={c} roughness={rough} />
    </mesh>
  );
}

function Capsule({
  p,
  r,
  l,
  c,
  rotation = [0, 0, 0],
}: {
  p: Vec3;
  r: number;
  l: number;
  c: string;
  rotation?: Vec3;
}) {
  return (
    <mesh position={p} rotation={rotation}>
      <capsuleGeometry args={[r, l, 8, 24]} />
      <meshStandardMaterial color={c} roughness={0.7} />
    </mesh>
  );
}

/** Renders on demand at the target preview FPS. */
export function FrameLimiter({ fps }: { fps: number }) {
  const invalidate = useThree((state) => state.invalidate);
  useEffect(() => {
    let id = 0;
    let last = 0;
    const tick = (now: number) => {
      if (now - last >= 1000 / fps - 1) {
        last = now;
        invalidate();
      }
      id = requestAnimationFrame(tick);
    };
    id = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(id);
  }, [fps, invalidate]);
  return null;
}

const BONE = "#d9dce6";
const DARK = "#27283b";
const EYE_X = 0.135;
const EYE_Y = 0.06;
// Gaze offsets scaled from the Web Preview avatar to this head size.
const GAZE_X = 0.05;
const GAZE_Y = 0.03;
const ARM_REST = 0.16;
const TORSO_Y = 1.55;
const ELBOW_Y = -0.64;

export function Character({
  settings,
  driver,
  angle,
  zoom,
  onFps,
}: AvatarViewProps) {
  const root = useRef<Group>(null!);
  const head = useRef<Group>(null!);
  // Arms by the viewer's side: rest and simulated motion.
  const left = useRef<Group>(null!);
  const right = useRef<Group>(null!);
  // Joints of the tracked upper body, by anatomical side.
  const torso = useRef<Group>(null!);
  const leftUpperArm = useRef<Group>(null!);
  const leftForearm = useRef<Group>(null!);
  const rightUpperArm = useRef<Group>(null!);
  const rightForearm = useRef<Group>(null!);
  const upperBody = useRef<UpperBodyPresentation>(null);
  const lastFrameMs = useRef<number>(null);
  const eye1 = useRef<Mesh>(null!);
  const eye2 = useRef<Mesh>(null!);
  const mouth = useRef<Mesh>(null!);
  const elapsed = useRef(0);
  const sample = useRef({ time: 0, frames: 0 });
  const { mode, smoothing, amplitude } = settings.tracking;

  const sampleFps = (delta: number) => {
    sample.current.frames++;
    sample.current.time += delta;
    if (sample.current.time >= 1) {
      onFps(Math.round(sample.current.frames / sample.current.time));
      sample.current.time = 0;
      sample.current.frames = 0;
    }
  };

  /**
   * Applies the tracked upper body on top of the arms' current rest rotation.
   * Without one, every joint returns to (or stays at) the identity. Called at
   * every rendered frame of either driver, so blends start at the last one.
   */
  const poseUpperBody = (now: number) => {
    const body = driver.kind === "native" ? driver.readUpperBody() : null;
    upperBody.current ??= new UpperBodyPresentation();
    const pose = upperBody.current.update(
      body && body.sessionId,
      body && upperBodyAt(body, now),
      // The avatar faces the viewer: its left arm is on their right.
      { left: right.current.rotation.z, right: left.current.rotation.z },
      now,
      lastFrameMs.current ?? now,
    );
    lastFrameMs.current = now;
    torso.current.quaternion.copy(pose.torso);
    leftUpperArm.current.quaternion.copy(pose.leftUpperArm);
    leftForearm.current.quaternion.copy(pose.leftForearm);
    rightUpperArm.current.quaternion.copy(pose.rightUpperArm);
    rightForearm.current.quaternion.copy(pose.rightForearm);
  };

  useFrame((state, delta) => {
    const now = performance.now();
    const lambda = 12 - smoothing * 0.1;
    const damp = (from: number, to: number) =>
      MathUtils.damp(from, to, lambda, delta);
    const running = driver.kind === "simulation" && driver.running;
    if (running) elapsed.current += delta;
    const t = elapsed.current;
    const a = amplitude / 100;

    root.current.rotation.y = damp(root.current.rotation.y, angle);
    state.camera.position.z = damp(state.camera.position.z, zoom);
    state.camera.lookAt(0, 1.65, 0);

    if (driver.kind === "native") {
      const pose =
        nativePoseAt(driver.readFrame(), now, settings.calibration) ??
        NEUTRAL_FACE_POSE;
      const [x, y, z] = pose.rootPosition;
      root.current.position.set(
        damp(root.current.position.x, x),
        damp(root.current.position.y, y),
        damp(root.current.position.z, z),
      );
      const [pitch, yaw, roll] = pose.headRotation;
      head.current.rotation.x = damp(head.current.rotation.x, pitch);
      head.current.rotation.y = damp(head.current.rotation.y, yaw);
      head.current.rotation.z = damp(head.current.rotation.z, roll);
      left.current.rotation.z = damp(left.current.rotation.z, -ARM_REST);
      right.current.rotation.z = damp(right.current.rotation.z, ARM_REST);
      poseUpperBody(now);
      const [gx, gy] = pose.gaze;
      for (const [eye, side, open] of [
        [eye1.current, -1, pose.eyeOpen.left],
        [eye2.current, 1, pose.eyeOpen.right],
      ] as const) {
        eye.scale.y = damp(eye.scale.y, eyeScale(open));
        eye.position.x = damp(eye.position.x, side * EYE_X + gx * GAZE_X);
        eye.position.y = damp(eye.position.y, EYE_Y + gy * GAZE_Y);
      }
      mouth.current.scale.x = damp(
        mouth.current.scale.x,
        1 + pose.mouth.smile * MOUTH_SMILE_GAIN,
      );
      mouth.current.scale.y = damp(
        mouth.current.scale.y,
        1 + pose.mouth.open * MOUTH_OPEN_GAIN,
      );
      sampleFps(delta);
      return;
    }

    // Values the native driver sets return to neutral in the simulation.
    root.current.position.set(
      damp(root.current.position.x, 0),
      damp(root.current.position.y, 0),
      damp(root.current.position.z, 0),
    );
    for (const [eye, side] of [
      [eye1.current, -1],
      [eye2.current, 1],
    ] as const) {
      eye.position.x = damp(eye.position.x, side * EYE_X);
      eye.position.y = damp(eye.position.y, EYE_Y);
    }
    mouth.current.scale.x = damp(mouth.current.scale.x, 1);

    head.current.rotation.y = damp(
      head.current.rotation.y,
      running ? Math.sin(t * 1.5) * 0.32 * a : 0,
    );
    head.current.rotation.x = damp(
      head.current.rotation.x,
      running ? Math.sin(t * 1.1) * 0.12 * a : 0,
    );
    head.current.rotation.z = damp(
      head.current.rotation.z,
      running ? Math.sin(t * 0.8) * 0.12 * a : 0,
    );

    const upper = running && mode === "faceUpperBody";
    left.current.rotation.z = damp(
      left.current.rotation.z,
      upper ? -0.45 - Math.sin(t * 1.3) * 0.4 * a : -ARM_REST,
    );
    right.current.rotation.z = damp(
      right.current.rotation.z,
      upper ? 0.45 + Math.sin(t * 1.3 + 1) * 0.4 * a : ARM_REST,
    );
    poseUpperBody(now);

    const blink = running && t % 4 > 3.83 ? 0.12 : 1;
    eye1.current.scale.y = damp(eye1.current.scale.y, blink);
    eye2.current.scale.y = eye1.current.scale.y;
    mouth.current.scale.y = damp(
      mouth.current.scale.y,
      running ? 0.7 + Math.abs(Math.sin(t * 4)) * 1.5 * a : 1,
    );
    sampleFps(delta);
  });

  const c = settings.avatar.color;
  return (
    <group ref={root}>
      <group ref={torso} position={[0, TORSO_Y, 0]}>
        <Ball p={[0, 0, 0]} s={[0.48, 0.6, 0.3]} c={c} />
        <Ball p={[0, -0.07, 0.255]} s={[0.27, 0.28, 0.065]} c="#a7a8f6" />
        {([-1, 1] as const).map((side, i) => (
          <group
            key={side}
            ref={i === 0 ? left : right}
            position={[side * 0.45, 1.91 - TORSO_Y, 0]}
          >
            <group ref={i === 0 ? rightUpperArm : leftUpperArm}>
              <Ball p={[0, 0, 0]} s={[0.19, 0.19, 0.19]} c={BONE} />
              <Capsule p={[0, -0.35, 0]} r={0.145} l={0.38} c={c} />
              <group
                ref={i === 0 ? rightForearm : leftForearm}
                position={[0, ELBOW_Y, 0]}
              >
                <Ball p={[0, 0, 0]} s={[0.135, 0.135, 0.135]} c={DARK} />
                <Capsule
                  p={[0, -0.87 - ELBOW_Y, 0]}
                  r={0.12}
                  l={0.29}
                  c={BONE}
                />
                <Ball
                  p={[0, -1.1 - ELBOW_Y, 0]}
                  s={[0.15, 0.195, 0.11]}
                  c={BONE}
                />
              </group>
            </group>
          </group>
        ))}
      </group>
      <Capsule p={[0, 2.04, 0]} r={0.145} l={0.18} c={DARK} />
      <group ref={head} position={[0, 2.4, 0]}>
        <Ball p={[0, 0.05, 0]} s={[0.48, 0.5, 0.42]} c={BONE} />
        <Ball
          p={[0, 0.025, 0.3]}
          s={[0.385, 0.285, 0.17]}
          c="#25263c"
          rough={0.3}
        />
        <Ball p={[-0.47, 0.04, 0]} s={[0.112, 0.19, 0.145]} c={c} />
        <Ball p={[0.47, 0.04, 0]} s={[0.112, 0.19, 0.145]} c={c} />
        <mesh ref={eye1} position={[-EYE_X, EYE_Y, 0.454]}>
          <sphereGeometry args={[0.075, 24, 16]} />
          <meshStandardMaterial
            color="#c8e9ff"
            emissive="#7c8dff"
            emissiveIntensity={0.65}
          />
        </mesh>
        <mesh ref={eye2} position={[EYE_X, EYE_Y, 0.454]}>
          <sphereGeometry args={[0.075, 24, 16]} />
          <meshStandardMaterial
            color="#c8e9ff"
            emissive="#7c8dff"
            emissiveIntensity={0.65}
          />
        </mesh>
        <mesh ref={mouth} position={[0, -0.12, 0.454]}>
          <boxGeometry args={[0.12, 0.027, 0.018]} />
          <meshStandardMaterial
            color="#acb4ff"
            emissive="#7a83d9"
            emissiveIntensity={0.3}
          />
        </mesh>
        <Ball p={[0, 0.49, 0]} s={[0.13, 0.055, 0.12]} c={c} />
      </group>
      <Ball p={[0, 0.99, 0]} s={[0.37, 0.17, 0.27]} c={DARK} />
      {([-1, 1] as const).map((side) => (
        <group key={side}>
          <Capsule p={[side * 0.23, 0.67, 0]} r={0.185} l={0.43} c={c} />
          <Ball p={[side * 0.23, 0.3, 0]} s={[0.157, 0.15, 0.15]} c={DARK} />
          <Ball p={[side * 0.23, 0.13, 0.08]} s={[0.21, 0.13, 0.3]} c={BONE} />
        </group>
      ))}
    </group>
  );
}
