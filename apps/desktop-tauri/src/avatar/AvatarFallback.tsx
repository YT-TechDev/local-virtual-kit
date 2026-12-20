import { useEffect, useLayoutEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import type { AvatarViewProps } from "./types";
import { DEFAULT_ZOOM } from "./types";

// Canvas 2D rendering of the same synthetic avatar, used when WebGL is
// unavailable. Clearly labeled as a fallback in the viewport.

export function AvatarFallback(props: AvatarViewProps) {
  const ref = useRef<HTMLCanvasElement>(null);
  const latest = useRef(props);
  const { t } = useTranslation();

  useLayoutEffect(() => {
    latest.current = props;
  });

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    let id = 0;
    let last = 0;
    let t = 0;
    let head = 0;
    let l = 0;
    let r = 0;
    let frames = 0;
    let sample = 0;

    const draw = (now: number) => {
      const p = latest.current;
      id = requestAnimationFrame(draw);
      if (now - last < 1000 / p.settings.performance.previewFps - 1) return;
      const delta = last ? Math.min((now - last) / 1000, 0.1) : 0;
      last = now;
      const w = canvas.clientWidth;
      const h = canvas.clientHeight;
      const dpr = Math.min(devicePixelRatio, 1.5);
      if (!w || !h) return;
      const dw = Math.round(w * dpr);
      const dh = Math.round(h * dpr);
      if (canvas.width !== dw || canvas.height !== dh) {
        canvas.width = dw;
        canvas.height = dh;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      const scale = Math.min(h / 370, w / 330) * (DEFAULT_ZOOM / p.zoom);
      ctx.translate(w / 2, h * 0.53);
      ctx.scale(scale, scale);

      const { mode, smoothing, amplitude } = p.settings.tracking;
      if (p.running) t += delta;
      const a = amplitude / 100;
      const k = 1 - Math.exp(-(12 - smoothing * 0.1) * delta);
      const upper = p.running && mode === "faceUpperBody";
      head += ((p.running ? Math.sin(t * 1.5) * 0.16 * a : 0) - head) * k;
      l += ((upper ? -0.35 - Math.sin(t * 1.3) * 0.6 * a : -0.13) - l) * k;
      r += ((upper ? 0.35 + Math.sin(t * 1.3 + 1) * 0.6 * a : 0.13) - r) * k;

      const ellipse = (
        x: number,
        y: number,
        rx: number,
        ry: number,
        c: string,
      ) => {
        ctx.beginPath();
        ctx.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2);
        ctx.fillStyle = c;
        ctx.fill();
      };
      const shape = (
        x: number,
        y: number,
        sw: number,
        sh: number,
        radius: number,
        c: string,
      ) => {
        ctx.beginPath();
        ctx.roundRect(x, y, sw, sh, radius);
        ctx.fillStyle = c;
        ctx.fill();
      };
      const bone = "#d9dce6";
      const dark = "#303245";
      const accent = p.settings.avatar.color;

      if (!p.output) {
        if (p.settings.avatar.grid) {
          ctx.strokeStyle = "#353743";
          ctx.lineWidth = 1;
          for (let i = -6; i <= 6; i++) {
            ctx.beginPath();
            ctx.moveTo(i * 20, 112);
            ctx.lineTo(i * 60, 225);
            ctx.stroke();
          }
          for (let y = 115; y <= 225; y += 19) {
            ctx.beginPath();
            ctx.moveTo(-400, y);
            ctx.lineTo(400, y);
            ctx.stroke();
          }
        }
        ellipse(0, 145, 105, 18, "#15161d");
        ellipse(0, 141, 82, 12, "#30313a");
      }
      ctx.scale(p.angle ? 0.88 : 1, 1);
      for (const side of [-1, 1]) {
        const x = side * 24;
        shape(x - 17, 40, 34, 63, 17, accent);
        ellipse(x, 100, 14, 14, dark);
        shape(x - 19, 101, 38, 30, 14, bone);
        ellipse(x + 3, 128, 23, 8, "#a6aaba");
      }
      shape(-37, 28, 74, 28, 14, dark);
      shape(-49, -63, 98, 104, 36, accent);
      ellipse(0, -13, 28, 31, "#a7a8f6");
      shape(-13, -83, 26, 29, 10, dark);
      for (const side of [-1, 1]) {
        ctx.save();
        ctx.translate(side * 48, -50);
        ctx.rotate(side === -1 ? -l : -r);
        ellipse(0, 0, 19, 19, bone);
        shape(-15, 13, 30, 52, 14, accent);
        ellipse(0, 65, 13, 13, dark);
        shape(-12, 71, 24, 42, 11, bone);
        ellipse(0, 118, 15, 18, bone);
        ctx.restore();
      }
      ctx.save();
      ctx.translate(0, -112);
      ctx.rotate(head);
      ellipse(-48, -5, 11, 21, accent);
      ellipse(48, -5, 11, 21, accent);
      ellipse(0, -7, 50, 48, bone);
      ellipse(0, -3, 43, 32, dark);
      ellipse(0, -49, 13, 5, accent);
      const blink = p.running && t % 4 > 3.83 ? 1 : 9;
      ellipse(-15, -7, 8, blink, "#bfcfff");
      ellipse(15, -7, 8, blink, "#bfcfff");
      shape(
        -7,
        12,
        14,
        p.running ? 3 + Math.abs(Math.sin(t * 4)) * 4 * a : 3,
        2,
        "#aab6ff",
      );
      ctx.restore();

      frames++;
      sample += delta;
      if (sample >= 1) {
        p.onFps(Math.round(frames / sample));
        frames = 0;
        sample = 0;
      }
    };
    id = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(id);
  }, []);

  return (
    <div className="fallback-preview">
      <canvas ref={ref} aria-label={t("fallbackAria")} />
      <span className="fallback-label">{t("fallbackLabel")}</span>
    </div>
  );
}
