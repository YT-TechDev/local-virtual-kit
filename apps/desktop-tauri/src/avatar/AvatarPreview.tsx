import { Canvas } from "@react-three/fiber";
import { Component, useState, type ReactNode } from "react";
import { AvatarFallback } from "./AvatarFallback";
import { Character, FrameLimiter } from "./Character";
import type { AvatarViewProps } from "./types";
import { isWebgl2Available } from "./webgl";

/** Shows the 2D fallback if the scene throws while rendering. */
class WebglBoundary extends Component<
  { children: ReactNode; fallback: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

// Canvas props such as `camera` and `gl` are read only when the renderer is
// created; language, theme and settings changes re-render the scene graph
// without recreating the WebGL context.
const CAMERA = { position: [0, 1.7, 5.8] as [number, number, number], fov: 39 };
const GL = { alpha: true, antialias: true };
const DPR: [number, number] = [1, 1.5];

export function AvatarPreview(props: AvatarViewProps) {
  const [webgl] = useState(isWebgl2Available);
  const fallback = <AvatarFallback {...props} />;
  // The 2D fallback is rendered instead of the Canvas, never inside it: R3F
  // mounts a Canvas `fallback` as hidden <canvas> children, which would run
  // a second animation loop alongside the WebGL renderer.
  if (!webgl) return fallback;
  return (
    <WebglBoundary fallback={fallback}>
      <Canvas camera={CAMERA} dpr={DPR} gl={GL} frameloop="demand">
        <ambientLight intensity={1.1} />
        <directionalLight position={[3, 5, 4]} intensity={2.25} />
        <directionalLight
          position={[-4, 2, -2]}
          intensity={1.4}
          color="#909bff"
        />
        <FrameLimiter fps={props.settings.performance.previewFps} />
        <Character {...props} />
        {props.settings.avatar.grid && !props.output && (
          <gridHelper
            args={[20, 40, "#424450", "#292b35"]}
            position={[0, -0.015, 0]}
          />
        )}
        {!props.output && (
          <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, -0.022, 0]}>
            <circleGeometry args={[0.78, 64]} />
            <meshStandardMaterial color="#242630" roughness={1} />
          </mesh>
        )}
      </Canvas>
    </WebglBoundary>
  );
}
