import { describe, expect, it } from "vitest";
import {
  CAMERA_FIELDS,
  NO_CAMERA_DRAFT,
  cameraText,
  cameraWithText,
  draftAfterLeaving,
  draftWithText,
  isCameraDraftValid,
  parseCameraText,
} from "./cameraInput";
import {
  CAMERA_BOUNDS,
  DEFAULT_SETTINGS,
  type CameraField,
  type CameraSettings,
} from "./types";

const CAMERA = DEFAULT_SETTINGS.camera;

/** The page: the preferences and the texts, changed as `App` does. */
function page(camera: CameraSettings = CAMERA) {
  let draft = NO_CAMERA_DRAFT;
  return {
    type(field: CameraField, text: string) {
      camera = cameraWithText(camera, field, text);
      draft = draftWithText(draft, field, text);
    },
    leave(field: CameraField) {
      draft = draftAfterLeaving(draft, field);
    },
    text: (field: CameraField) => cameraText(camera, draft, field),
    camera: () => camera,
    valid: () => isCameraDraftValid(draft),
  };
}

describe("camera setting texts", () => {
  it("accepts the bounds and nothing beyond them", () => {
    for (const field of CAMERA_FIELDS) {
      const { min, max } = CAMERA_BOUNDS[field];
      expect(parseCameraText(field, String(min))).toBe(min);
      expect(parseCameraText(field, String(max))).toBe(max);
      expect(parseCameraText(field, String(max + 1))).toBeNull();
      expect(parseCameraText(field, String(min - 1))).toBeNull();
    }
    expect(parseCameraText("fps", "29.97")).toBe(29.97);
    expect(parseCameraText("fps", "0.999")).toBeNull();
    expect(parseCameraText("fps", "240.001")).toBeNull();
    expect(parseCameraText("width", " 1280 ")).toBe(1280);
  });

  it.each([
    "",
    " ",
    "abc",
    "-1",
    "+1",
    "1e1",
    "0x10",
    "007",
    "1,0",
    "1 0",
    "10px",
    ".5",
    "10.",
    "NaN",
    "Infinity",
    "１０",
  ])("rejects %j in every field", (text) => {
    for (const field of CAMERA_FIELDS) {
      expect(parseCameraText(field, text), field).toBeNull();
    }
  });

  it("rejects a fraction where only whole numbers exist", () => {
    for (const field of ["index", "width", "height"] as const) {
      expect(parseCameraText(field, "10.5"), field).toBeNull();
      expect(parseCameraText(field, "10.0"), field).toBeNull();
    }
  });
});

describe("editing the camera settings", () => {
  it("applies a valid text at once", () => {
    const p = page();
    p.type("index", "1");
    p.type("fps", "29.97");
    expect(p.camera()).toEqual({ ...CAMERA, index: 1, fps: 29.97 });
    expect(p.valid()).toBe(true);
    expect(p.text("fps")).toBe("29.97");
  });

  it("keeps an invalid text as typed and the preference as it was", () => {
    const p = page();
    p.type("width", "99999");
    p.leave("width");
    expect(p.text("width")).toBe("99999");
    expect(p.camera()).toBe(CAMERA);
    expect(p.valid()).toBe(false);
    // Another field does not make up for it.
    p.type("height", "720");
    expect(p.valid()).toBe(false);
    p.type("width", "1280");
    expect(p.valid()).toBe(true);
    expect(p.camera()).toEqual({ ...CAMERA, width: 1280, height: 720 });
  });

  it("does not rewrite a valid text while it is being typed", () => {
    const p = page();
    p.type("fps", "30.0");
    expect(p.text("fps")).toBe("30.0");
    expect(p.camera().fps).toBe(30);
    expect(p.valid()).toBe(true);
    p.leave("fps");
    expect(p.text("fps")).toBe("30");
  });

  it("changes nothing for the same value", () => {
    expect(cameraWithText(CAMERA, "width", "640")).toBe(CAMERA);
  });
});
