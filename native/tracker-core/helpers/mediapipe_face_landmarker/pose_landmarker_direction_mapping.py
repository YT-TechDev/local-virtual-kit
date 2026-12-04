"""Derives bounded upper-body directions in Camera Frame C (E4a).

v0.16.0 Phase E unit E4a. Dependency-free (standard library only). This
module reads exactly six landmarks of at most one pose from a MediaPipe Pose
Landmarker result and returns at most five unit directions in Camera Frame
C (Phase D-R1 §5.6). Nothing else of the backend result is read or kept: no
world landmarks, other landmarks, segmentation masks, or raw values leave
this module.

Camera Frame C: right-handed, direction-only, camera-fixed. +X toward the
right edge of the unmirrored camera image, +Y toward the top edge, +Z from
the scene toward the camera.

Backend coordinates and ``T_BACKEND`` (evidence recorded in
docs/TRACKING_SPEC.md §11):

* Only ``pose_landmarks`` (normalized image coordinates) is used, for every
  endpoint. ``pose_world_landmarks`` is never read, so image and world
  coordinates are never mixed. The current MediaPipe guide states no axis
  directions for world landmarks.
* x and y are normalized by the image width and height. The image origin is
  the top-left corner, so +x points to the image right and +y points down
  (installed MediaPipe ``NormalizedRect`` / ``RectF`` documentation).
* z is depth relative to the hip midpoint. A smaller z is closer to the
  camera, and its magnitude uses roughly the same scale as x (MediaPipe Pose
  documentation). +z therefore points away from the camera.
* Backend-isotropic coordinates, in image widths: ``b = (x, y * H / W, z)``.
* ``C = T_BACKEND * b`` with ``T_BACKEND = diag(1, -1, -1)`` (a rotation by
  180 degrees about X; determinant +1, no reflection).

Anatomical sides come only from the backend landmark identities
(``PoseLandmark`` 11-16), never from image position.

Classification:

* Structural contract failures return ``MALFORMED_RESULT``: a missing or
  non-sequence ``pose_landmarks``, more than one pose, a pose that does not
  have exactly 33 landmarks, segmentation masks present, or a required
  landmark whose x/y/z/visibility/presence is not a finite float (with
  visibility and presence in [0, 1]).
* Ordinary unavailability omits parts: no pose (zero parts), an endpoint
  below the visibility or presence threshold or outside the image, a segment
  not longer than the minimum, a shoulder line below the hemisphere policy,
  or a forearm without its upper arm. Nothing is repaired or reused.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from enum import Enum

from pose_landmarker_result_json import PoseDirection, satisfies_v_dir

# MediaPipe PoseLandmark identities (anatomical).
_LEFT_SHOULDER = 11
_RIGHT_SHOULDER = 12
_LEFT_ELBOW = 13
_RIGHT_ELBOW = 14
_LEFT_WRIST = 15
_RIGHT_WRIST = 16
_REQUIRED_LANDMARKS = (
    _LEFT_SHOULDER,
    _RIGHT_SHOULDER,
    _LEFT_ELBOW,
    _RIGHT_ELBOW,
    _LEFT_WRIST,
    _RIGHT_WRIST,
)
_POSE_LANDMARK_COUNT = 33
_MAX_POSES = 1

# Producer thresholds (internal, not configurable). See TRACKING_SPEC §11.
MIN_VISIBILITY = 0.5
MIN_PRESENCE = 0.5
# Minimum pre-normalization segment length, in image widths (3D,
# backend-isotropic). Strictly greater is required.
MIN_SEGMENT_LENGTH = 0.02
# Producer hemisphere policy (Phase D §7.4): omit shoulderLine when
# x < cos(80 degrees).
SHOULDER_LINE_MIN_X = math.cos(math.radians(80.0))

# Fixed backend-to-C transform applied to backend-isotropic coordinates.
T_BACKEND = (
    (1.0, 0.0, 0.0),
    (0.0, -1.0, 0.0),
    (0.0, 0.0, -1.0),
)

_FRAME_MAX_WIDTH = 7680
_FRAME_MAX_HEIGHT = 4320


class PoseDirectionMappingStatus(Enum):
    MAPPED = "mapped"
    MALFORMED_RESULT = "malformed_result"


@dataclass(frozen=True)
class PoseDirectionMapping:
    status: PoseDirectionMappingStatus
    # Present parts only, in canonical order: ((name, PoseDirection), ...).
    parts: tuple


_MALFORMED = PoseDirectionMapping(PoseDirectionMappingStatus.MALFORMED_RESULT, ())
_NO_PARTS = PoseDirectionMapping(PoseDirectionMappingStatus.MAPPED, ())


@dataclass(frozen=True)
class _Endpoint:
    usable: bool
    camera: tuple  # (x, y, z) in C, image widths


def _read_landmark(landmark: object) -> tuple | None:
    """Reads one landmark's five values, or None if structurally invalid."""
    try:
        values = (
            landmark.x,
            landmark.y,
            landmark.z,
            landmark.visibility,
            landmark.presence,
        )
    except Exception:
        return None
    for value in values:
        if type(value) is not float or not math.isfinite(value):
            return None
    if not (0.0 <= values[3] <= 1.0) or not (0.0 <= values[4] <= 1.0):
        return None
    return values


def _to_camera_frame(x: float, y: float, z: float, aspect: float) -> tuple:
    backend = (x, y * aspect, z)
    return tuple(
        row[0] * backend[0] + row[1] * backend[1] + row[2] * backend[2]
        for row in T_BACKEND
    )


def _endpoint(values: tuple, aspect: float) -> _Endpoint:
    x, y, z, visibility, presence = values
    usable = (
        visibility >= MIN_VISIBILITY
        and presence >= MIN_PRESENCE
        and 0.0 <= x <= 1.0
        and 0.0 <= y <= 1.0
    )
    return _Endpoint(usable=usable, camera=_to_camera_frame(x, y, z, aspect))


def _direction(start: _Endpoint, end: _Endpoint) -> PoseDirection | None:
    if not (start.usable and end.usable):
        return None
    delta = (
        end.camera[0] - start.camera[0],
        end.camera[1] - start.camera[1],
        end.camera[2] - start.camera[2],
    )
    length = math.hypot(*delta)
    if not math.isfinite(length) or not (length > MIN_SEGMENT_LENGTH):
        return None
    unit = (delta[0] / length, delta[1] / length, delta[2] / length)
    if not satisfies_v_dir(*unit):
        return None
    return PoseDirection(x=unit[0], y=unit[1], z=unit[2])


def _is_sequence(value: object) -> bool:
    return type(value) is list or type(value) is tuple


def map_pose_result_to_directions(
    raw_result: object, width: int, height: int
) -> PoseDirectionMapping:
    """Maps one raw Pose Landmarker result to Camera Frame C directions.

    ``width`` and ``height`` are the validated frame dimensions; invalid
    dimensions raise ``ValueError`` (a caller contract violation).
    """
    if type(width) is not int or not (1 <= width <= _FRAME_MAX_WIDTH):
        raise ValueError("invalid frame width")
    if type(height) is not int or not (1 <= height <= _FRAME_MAX_HEIGHT):
        raise ValueError("invalid frame height")

    try:
        poses = raw_result.pose_landmarks
        segmentation_masks = raw_result.segmentation_masks
    except Exception:
        return _MALFORMED
    if not _is_sequence(poses) or len(poses) > _MAX_POSES:
        return _MALFORMED
    if segmentation_masks is not None and not (
        _is_sequence(segmentation_masks) and len(segmentation_masks) == 0
    ):
        return _MALFORMED
    if len(poses) == 0:
        return _NO_PARTS

    pose = poses[0]
    if not _is_sequence(pose) or len(pose) != _POSE_LANDMARK_COUNT:
        return _MALFORMED

    aspect = height / width
    endpoints = {}
    for index in _REQUIRED_LANDMARKS:
        values = _read_landmark(pose[index])
        if values is None:
            return _MALFORMED
        endpoints[index] = _endpoint(values, aspect)

    parts = []
    shoulder_line = _direction(endpoints[_RIGHT_SHOULDER], endpoints[_LEFT_SHOULDER])
    if shoulder_line is not None and shoulder_line.x >= SHOULDER_LINE_MIN_X:
        parts.append(("shoulderLine", shoulder_line))

    for prefix, shoulder, elbow, wrist in (
        ("left", _LEFT_SHOULDER, _LEFT_ELBOW, _LEFT_WRIST),
        ("right", _RIGHT_SHOULDER, _RIGHT_ELBOW, _RIGHT_WRIST),
    ):
        upper_arm = _direction(endpoints[shoulder], endpoints[elbow])
        if upper_arm is None:
            continue  # V-DEP: no forearm without its upper arm
        parts.append((prefix + "UpperArm", upper_arm))
        forearm = _direction(endpoints[elbow], endpoints[wrist])
        if forearm is not None:
            parts.append((prefix + "Forearm", forearm))

    return PoseDirectionMapping(PoseDirectionMappingStatus.MAPPED, tuple(parts))
