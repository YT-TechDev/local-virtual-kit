import { CAMERA_BOUNDS, type CameraField, type CameraSettings } from "./types";
import { isWithinBounds } from "./validate";

/**
 * Editing the requested camera capture as text.
 *
 * A valid text becomes the preference at once. An invalid one is kept as it
 * was typed, next to the preference it did not change, and is never corrected
 * into something else: until it is fixed, no camera session can be started
 * with the older value behind it.
 */

export const CAMERA_FIELDS = ["index", "width", "height", "fps"] as const;

/** Texts that differ from the preference they belong to. */
export type CameraDraft = { readonly [field in CameraField]?: string };

export const NO_CAMERA_DRAFT: CameraDraft = Object.freeze({});

// Plain decimal notation only: no sign, exponent, separator or leading zero.
const INTEGER = /^(?:0|[1-9]\d*)$/;
const DECIMAL = /^(?:0|[1-9]\d*)(?:\.\d+)?$/;

/** The number a text stands for if it is valid for the field, or null. */
export function parseCameraText(
  field: CameraField,
  text: string,
): number | null {
  const bounds = CAMERA_BOUNDS[field];
  const trimmed = text.trim();
  if (!(bounds.integer ? INTEGER : DECIMAL).test(trimmed)) return null;
  const value = Number(trimmed);
  return isWithinBounds(value, bounds) ? value : null;
}

/** The text to show in a field. */
export function cameraText(
  camera: CameraSettings,
  draft: CameraDraft,
  field: CameraField,
): string {
  return draft[field] ?? String(camera[field]);
}

/** The preferences after `text` was typed into a field. */
export function cameraWithText(
  camera: CameraSettings,
  field: CameraField,
  text: string,
): CameraSettings {
  const value = parseCameraText(field, text);
  return value === null || value === camera[field]
    ? camera
    : { ...camera, [field]: value };
}

function withoutField(draft: CameraDraft, field: CameraField): CameraDraft {
  return Object.fromEntries(
    Object.entries(draft).filter(([key]) => key !== field),
  );
}

/** The draft after `text` was typed into a field. */
export function draftWithText(
  draft: CameraDraft,
  field: CameraField,
  text: string,
): CameraDraft {
  const value = parseCameraText(field, text);
  // Kept if it is invalid, or another notation such as "60.0" for 60.
  return value !== null && String(value) === text
    ? withoutField(draft, field)
    : { ...draft, [field]: text };
}

/** The draft after a field was left: a valid text gives way to its value. */
export function draftAfterLeaving(
  draft: CameraDraft,
  field: CameraField,
): CameraDraft {
  return isTextValid(draft, field) ? withoutField(draft, field) : draft;
}

function isTextValid(draft: CameraDraft, field: CameraField): boolean {
  const text = draft[field];
  return text === undefined || parseCameraText(field, text) !== null;
}

/** True while every shown text stands for the preference behind it. */
export function isCameraDraftValid(draft: CameraDraft): boolean {
  return CAMERA_FIELDS.every((field) => isTextValid(draft, field));
}
