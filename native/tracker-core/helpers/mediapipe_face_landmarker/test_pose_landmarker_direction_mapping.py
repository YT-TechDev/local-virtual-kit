"""Standard-library tests for pose_landmarker_direction_mapping.py (E4a).

Run directly: python -B test_pose_landmarker_direction_mapping.py

Fixtures are specified in Camera Frame C (Phase D-R1 §5.6.4) and converted
into MediaPipe-native normalized image landmarks by an independent,
test-only inverse written out below (it does not call the production
transform):

    x_norm = offset_x + scale * X
    y_norm = offset_y - scale * Y * W / H
    z_norm = -scale * Z

That inverse encodes the documented backend convention: x right and y down
in the image (normalized by width and height), and a smaller z closer to
the camera, on roughly the same scale as x.
"""

from __future__ import annotations

import math
import types
import unittest

import pose_landmarker_direction_mapping as mapping_module
from pose_landmarker_direction_mapping import (
    MIN_SEGMENT_LENGTH,
    SHOULDER_LINE_MIN_X,
    PoseDirectionMappingStatus,
    map_pose_result_to_directions,
)
from pose_landmarker_result_json import POSE_PART_NAMES

_TOLERANCE = 1e-9

LS, RS, LE, RE, LW, RW = 11, 12, 13, 14, 15, 16

# X1 neutral, Camera Frame C: an upright subject facing the camera has the
# anatomical left on +X.
_NEUTRAL_C = {
    LS: (0.2, 1.4, 0.0),
    RS: (-0.2, 1.4, 0.0),
    LE: (0.2, 1.1, 0.0),
    RE: (-0.2, 1.1, 0.0),
    LW: (0.2, 0.8, 0.0),
    RW: (-0.2, 0.8, 0.0),
}
_DOWN = (0.0, -1.0, 0.0)


class _Landmark:
    __slots__ = ("x", "y", "z", "visibility", "presence")

    def __init__(self, x, y, z, visibility=0.99, presence=0.99):
        self.x = x
        self.y = y
        self.z = z
        self.visibility = visibility
        self.presence = presence


class _Result:
    """Fake PoseLandmarkerResult. World landmarks must never be read."""

    def __init__(self, poses, segmentation_masks=None):
        self.pose_landmarks = poses
        self.segmentation_masks = segmentation_masks
        self.world_reads = 0

    @property
    def pose_world_landmarks(self):
        self.world_reads += 1
        raise AssertionError("pose_world_landmarks must not be read")


def _backend_landmarks(
    joints_c: dict,
    *,
    width: int = 640,
    height: int = 480,
    scale: float = 0.5,
    offset: tuple = (0.5, 1.25),
    overrides: dict | None = None,
) -> list:
    """Independent test-side inverse of the documented convention."""
    landmarks = [_Landmark(0.5, 0.5, 0.0) for _ in range(33)]
    for index, (X, Y, Z) in joints_c.items():
        x_norm = offset[0] + scale * X
        y_norm = offset[1] - scale * Y * width / height
        z_norm = -scale * Z
        landmarks[index] = _Landmark(x_norm, y_norm, z_norm)
    for index, fields in (overrides or {}).items():
        for name, value in fields.items():
            setattr(landmarks[index], name, value)
    return landmarks


def _map(joints_c: dict, *, width: int = 640, height: int = 480, **kwargs):
    landmarks = _backend_landmarks(joints_c, width=width, height=height, **kwargs)
    result = _Result([landmarks])
    mapped = map_pose_result_to_directions(result, width, height)
    assert result.world_reads == 0
    return mapped


def _parts(mapped) -> dict:
    assert mapped.status is PoseDirectionMappingStatus.MAPPED
    return {name: (d.x, d.y, d.z) for name, d in mapped.parts}


def _unit(vector) -> tuple:
    length = math.sqrt(sum(c * c for c in vector))
    return tuple(c / length for c in vector)


def _rotate_y(point, degrees):
    phi = math.radians(degrees)
    x, y, z = point
    return (x * math.cos(phi) + z * math.sin(phi), y, -x * math.sin(phi) + z * math.cos(phi))


class _Base(unittest.TestCase):
    def assertDirection(self, actual, expected, tolerance=_TOLERANCE):
        self.assertEqual(len(actual), 3)
        for a, e in zip(actual, expected):
            self.assertAlmostEqual(a, e, delta=tolerance)


class CameraFrameFixtureTest(_Base):
    """A07-A12: Phase D-R1 §5.6.4 fixtures through the production mapping."""

    def test_a07_neutral_upright_front_facing(self) -> None:
        parts = _parts(_map(_NEUTRAL_C))
        self.assertEqual(list(parts.keys()), list(POSE_PART_NAMES))
        self.assertDirection(parts["shoulderLine"], (1.0, 0.0, 0.0))
        for name in POSE_PART_NAMES[1:]:
            self.assertDirection(parts[name], _DOWN)

    def test_a08_asymmetric_anatomical_sides_come_from_identities(self) -> None:
        # X6: raised left arm with depth; the right arm stays neutral.
        joints = dict(_NEUTRAL_C)
        joints.update({LS: (0.2, 1.5, 0.05), LE: (0.5, 1.5, 0.1), LW: (0.6, 1.8, 0.3)})
        parts = _parts(_map(joints))
        self.assertDirection(parts["leftUpperArm"], _unit((0.3, 0.0, 0.05)))
        self.assertDirection(parts["leftForearm"], _unit((0.1, 0.3, 0.2)))
        self.assertDirection(parts["rightUpperArm"], _DOWN)
        self.assertDirection(parts["rightForearm"], _DOWN)
        self.assertDirection(parts["shoulderLine"], _unit((0.4, 0.1, 0.05)))

    def test_a08_crossed_arm_keeps_anatomical_label(self) -> None:
        # The left wrist crosses to the image-left of the right shoulder: it
        # is still the left forearm (labels never come from image position).
        joints = dict(_NEUTRAL_C)
        joints.update({LE: (0.0, 1.1, 0.1), LW: (-0.4, 1.2, 0.1)})
        parts = _parts(_map(joints))
        self.assertDirection(parts["leftForearm"], _unit((-0.4, 0.1, 0.0)))
        self.assertDirection(parts["rightForearm"], _DOWN)

    def test_a09_forearm_toward_camera_has_positive_z(self) -> None:
        joints = dict(_NEUTRAL_C)
        joints[LW] = (0.2, 1.1, 0.3)
        parts = _parts(_map(joints))
        self.assertDirection(parts["leftForearm"], (0.0, 0.0, 1.0))
        self.assertGreater(parts["leftForearm"][2], 0.0)

    def test_a10_forearm_away_from_camera_has_negative_z(self) -> None:
        joints = dict(_NEUTRAL_C)
        joints[RW] = (-0.2, 1.1, -0.3)
        parts = _parts(_map(joints))
        self.assertDirection(parts["rightForearm"], (0.0, 0.0, -1.0))
        self.assertLess(parts["rightForearm"][2], 0.0)

    def test_x4_torso_turn_toward_subject_right(self) -> None:
        joints = {index: _rotate_y(point, -45.0) for index, point in _NEUTRAL_C.items()}
        parts = _parts(_map(joints))
        self.assertDirection(parts["shoulderLine"], (math.sqrt(0.5), 0.0, math.sqrt(0.5)))
        self.assertAlmostEqual(
            math.degrees(math.atan2(-parts["shoulderLine"][2], parts["shoulderLine"][0])), -45.0
        )

    def test_a11_horizontal_arms(self) -> None:
        # X2 / X3 T-poses.
        joints = dict(_NEUTRAL_C)
        joints.update({LE: (0.5, 1.4, 0.0), LW: (0.8, 1.4, 0.0)})
        joints.update({RE: (-0.5, 1.4, 0.0), RW: (-0.8, 1.4, 0.0)})
        parts = _parts(_map(joints, offset=(0.5, 1.0)))
        self.assertDirection(parts["leftUpperArm"], (1.0, 0.0, 0.0))
        self.assertDirection(parts["leftForearm"], (1.0, 0.0, 0.0))
        self.assertDirection(parts["rightUpperArm"], (-1.0, 0.0, 0.0))
        self.assertDirection(parts["rightForearm"], (-1.0, 0.0, 0.0))

    def test_a11_raised_arm(self) -> None:
        joints = dict(_NEUTRAL_C)
        joints.update({LE: (0.2, 1.7, 0.0), LW: (0.2, 2.0, 0.0)})
        parts = _parts(_map(joints, offset=(0.5, 1.4)))
        self.assertDirection(parts["leftUpperArm"], (0.0, 1.0, 0.0))
        self.assertDirection(parts["leftForearm"], (0.0, 1.0, 0.0))

    def test_a12_translation_scale_and_aspect_invariance(self) -> None:
        joints = dict(_NEUTRAL_C)
        joints.update({LS: (0.2, 1.5, 0.05), LE: (0.5, 1.5, 0.1), LW: (0.6, 1.8, 0.3)})
        reference = _parts(_map(joints))
        variants = [
            dict(scale=0.25, offset=(0.4, 0.9)),
            dict(scale=0.6, offset=(0.45, 1.5)),
            dict(scale=0.5, offset=(0.45, 1.65), width=1280, height=720),
            dict(scale=0.3, offset=(0.5, 1.0), width=480, height=640),
        ]
        for variant in variants:
            with self.subTest(**variant):
                parts = _parts(_map(joints, **variant))
                self.assertEqual(parts.keys(), reference.keys())
                for name in parts:
                    self.assertDirection(parts[name], reference[name])


class OmissionTest(_Base):
    """A13-A17: ordinary unavailability omits parts; nothing is repaired."""

    def test_a13_low_visibility_and_presence_omit_dependent_parts(self) -> None:
        cases = {
            "wrist-visibility": ({LW: {"visibility": 0.49}}, {"leftForearm"}),
            "wrist-presence": ({RW: {"presence": 0.4999}}, {"rightForearm"}),
            "elbow-visibility": ({LE: {"visibility": 0.1}}, {"leftUpperArm", "leftForearm"}),
            "outside-right-edge": ({RW: {"x": 1.0001}}, {"rightForearm"}),
            "outside-top-edge": ({LW: {"y": -0.0001}}, {"leftForearm"}),
        }
        for label, (overrides, omitted) in cases.items():
            with self.subTest(label):
                parts = _parts(_map(_NEUTRAL_C, overrides=overrides))
                self.assertEqual(set(POSE_PART_NAMES) - set(parts), omitted)

    def test_thresholds_are_inclusive(self) -> None:
        parts = _parts(
            _map(_NEUTRAL_C, overrides={LW: {"visibility": 0.5, "presence": 0.5}})
        )
        self.assertIn("leftForearm", parts)

    def test_a13_degenerate_segments_are_omitted(self) -> None:
        joints = dict(_NEUTRAL_C)
        joints[LW] = joints[LE]
        parts = _parts(_map(joints))
        self.assertNotIn("leftForearm", parts)
        self.assertIn("leftUpperArm", parts)

    def test_a13_minimum_length_is_strict(self) -> None:
        # Segment length in image widths equals scale * |delta C| (scale 1).
        def forearm_length(length):
            joints = dict(_NEUTRAL_C)
            joints[LW] = (0.2, 1.1 - length, 0.0)
            return _parts(_map(joints, scale=1.0, offset=(0.5, 1.95)))

        self.assertEqual(MIN_SEGMENT_LENGTH, 0.02)
        self.assertNotIn("leftForearm", forearm_length(0.0199))
        self.assertIn("leftForearm", forearm_length(0.0201))

    def test_a14_producer_shoulder_threshold_boundary(self) -> None:
        self.assertAlmostEqual(SHOULDER_LINE_MIN_X, 0.17364817766693033, places=15)

        def shoulder_at(angle_degrees):
            # Shoulder direction at `angle` from +X, turned toward the camera.
            half = (
                0.2 * math.cos(math.radians(angle_degrees)),
                0.0,
                0.2 * math.sin(math.radians(angle_degrees)),
            )
            joints = dict(_NEUTRAL_C)
            joints[LS] = (half[0], 1.4, half[2])
            joints[RS] = (-half[0], 1.4, -half[2])
            joints[LE] = (half[0], 1.1, half[2])
            joints[RE] = (-half[0], 1.1, -half[2])
            joints[LW] = (half[0], 0.8, half[2])
            joints[RW] = (-half[0], 0.8, -half[2])
            return _parts(_map(joints))

        inside = shoulder_at(79.9999)
        self.assertIn("shoulderLine", inside)
        self.assertGreaterEqual(inside["shoulderLine"][0], SHOULDER_LINE_MIN_X)
        outside = shoulder_at(80.0001)
        self.assertNotIn("shoulderLine", outside)
        # x in (0, cos 80) would pass V-HEMI but is still omitted by policy.
        self.assertNotIn("shoulderLine", shoulder_at(85.0))
        # Arms are unaffected by the shoulder omission.
        self.assertEqual(len(outside), 4)

    def test_a15_back_facing_shoulder_is_omitted_not_repaired(self) -> None:
        joints = {index: _rotate_y(point, 180.0) for index, point in _NEUTRAL_C.items()}
        parts = _parts(_map(joints))
        self.assertNotIn("shoulderLine", parts)
        for name in POSE_PART_NAMES[1:]:
            self.assertDirection(parts[name], _DOWN)

    def test_a15_label_swap_without_reflection_is_omitted(self) -> None:
        # X9: shoulder identities swapped, geometry unchanged.
        joints = dict(_NEUTRAL_C)
        joints[LS], joints[RS] = _NEUTRAL_C[RS], _NEUTRAL_C[LS]
        parts = _parts(_map(joints))
        self.assertNotIn("shoulderLine", parts)

    def test_a16_forearm_requires_same_side_upper_arm(self) -> None:
        # Left shoulder unusable: the left forearm endpoints are valid, but
        # V-DEP omits it with the upper arm.
        parts = _parts(_map(_NEUTRAL_C, overrides={LS: {"presence": 0.2}}))
        self.assertNotIn("leftUpperArm", parts)
        self.assertNotIn("leftForearm", parts)
        self.assertIn("rightForearm", parts)
        # Degenerate right upper arm: the right forearm is also omitted.
        joints = dict(_NEUTRAL_C)
        joints[RE] = joints[RS]
        joints[RW] = (-0.2, 1.1, 0.0)
        parts = _parts(_map(joints))
        self.assertNotIn("rightUpperArm", parts)
        self.assertNotIn("rightForearm", parts)

    def test_a17_missing_shoulder_line_keeps_valid_arms(self) -> None:
        joints = dict(_NEUTRAL_C)
        joints[RS] = (0.2 - 0.01, 1.4, 0.0)  # shoulders closer than the minimum
        joints[RE] = (0.19, 1.1, 0.0)
        joints[RW] = (0.19, 0.8, 0.0)
        parts = _parts(_map(joints))
        self.assertNotIn("shoulderLine", parts)
        self.assertEqual(
            list(parts), ["leftUpperArm", "leftForearm", "rightUpperArm", "rightForearm"]
        )

    def test_partial_x10_and_no_usable_parts(self) -> None:
        parts = _parts(
            _map(_NEUTRAL_C, overrides={RE: {"visibility": 0.0}, RW: {"visibility": 0.0}})
        )
        self.assertEqual(list(parts), ["shoulderLine", "leftUpperArm", "leftForearm"])
        everything_hidden = {index: {"visibility": 0.0} for index in _NEUTRAL_C}
        self.assertEqual(_parts(_map(_NEUTRAL_C, overrides=everything_hidden)), {})

    def test_zero_poses_is_an_empty_mapping(self) -> None:
        mapped = map_pose_result_to_directions(_Result([]), 640, 480)
        self.assertIs(mapped.status, PoseDirectionMappingStatus.MAPPED)
        self.assertEqual(mapped.parts, ())
        empty_masks = map_pose_result_to_directions(_Result([], segmentation_masks=[]), 640, 480)
        self.assertIs(empty_masks.status, PoseDirectionMappingStatus.MAPPED)

    def test_a22_mapping_is_stateless(self) -> None:
        full = _parts(_map(_NEUTRAL_C))
        self.assertEqual(len(full), 5)
        partial = _parts(_map(_NEUTRAL_C, overrides={LE: {"visibility": 0.0}}))
        self.assertEqual(list(partial), ["shoulderLine", "rightUpperArm", "rightForearm"])
        empty = map_pose_result_to_directions(_Result([]), 640, 480)
        self.assertEqual(empty.parts, ())

    def test_unused_landmarks_are_not_validated(self) -> None:
        landmarks = _backend_landmarks(_NEUTRAL_C)
        landmarks[0] = _Landmark(math.nan, None, "x", visibility=7.0, presence=None)
        mapped = map_pose_result_to_directions(_Result([landmarks]), 640, 480)
        self.assertEqual(len(_parts(mapped)), 5)


class StructuralFailureTest(_Base):
    """A18: malformed model output is a structural failure, never a part."""

    def _status(self, result) -> PoseDirectionMappingStatus:
        return map_pose_result_to_directions(result, 640, 480).status

    def test_a18_non_finite_or_malformed_required_values(self) -> None:
        cases = {
            "nan-x": {LS: {"x": math.nan}},
            "inf-z": {RW: {"z": math.inf}},
            "negative-inf-y": {LE: {"y": -math.inf}},
            "none-z": {LW: {"z": None}},
            "int-x": {RS: {"x": 1}},
            "bool-y": {RE: {"y": True}},
            "string-x": {LS: {"x": "0.5"}},
            "visibility-none": {LW: {"visibility": None}},
            "presence-none": {LS: {"presence": None}},
            "visibility-nan": {RE: {"visibility": math.nan}},
            "visibility-above-one": {RW: {"visibility": 1.5}},
            "presence-negative": {LE: {"presence": -0.1}},
        }
        for label, overrides in cases.items():
            with self.subTest(label):
                landmarks = _backend_landmarks(_NEUTRAL_C, overrides=overrides)
                self.assertIs(
                    self._status(_Result([landmarks])),
                    PoseDirectionMappingStatus.MALFORMED_RESULT,
                )

    def test_a18_malformed_result_structure(self) -> None:
        good = _backend_landmarks(_NEUTRAL_C)
        broken_landmark = list(good)
        broken_landmark[LW] = types.SimpleNamespace(x=0.5, y=0.5, z=0.0)
        cases = {
            "two-poses": _Result([good, good]),
            "short-pose": _Result([good[:32]]),
            "long-pose": _Result([good + [good[0]]]),
            "pose-not-sequence": _Result([iter(good)]),
            "poses-none": _Result(None),
            "poses-generator": _Result(iter([good])),
            "segmentation-mask-present": _Result([good], segmentation_masks=[object()]),
            "segmentation-mask-object": _Result([good], segmentation_masks=object()),
            "landmark-missing-field": _Result([broken_landmark]),
            "no-pose-attribute": types.SimpleNamespace(segmentation_masks=None),
            "no-mask-attribute": types.SimpleNamespace(pose_landmarks=[good]),
        }
        for label, result in cases.items():
            with self.subTest(label):
                self.assertIs(self._status(result), PoseDirectionMappingStatus.MALFORMED_RESULT)
                self.assertEqual(map_pose_result_to_directions(result, 640, 480).parts, ())

    def test_invalid_frame_dimensions_raise(self) -> None:
        result = _Result([_backend_landmarks(_NEUTRAL_C)])
        for width, height in ((0, 480), (640, 0), (7681, 480), (640, 4321), (640.0, 480), (True, 480)):
            with self.subTest(width=width, height=height):
                with self.assertRaises(ValueError):
                    map_pose_result_to_directions(result, width, height)


class TransformConstantTest(unittest.TestCase):
    def test_t_backend_is_a_proper_rotation(self) -> None:
        t = mapping_module.T_BACKEND
        self.assertEqual(t, ((1.0, 0.0, 0.0), (0.0, -1.0, 0.0), (0.0, 0.0, -1.0)))
        determinant = (
            t[0][0] * (t[1][1] * t[2][2] - t[1][2] * t[2][1])
            - t[0][1] * (t[1][0] * t[2][2] - t[1][2] * t[2][0])
            + t[0][2] * (t[1][0] * t[2][1] - t[1][1] * t[2][0])
        )
        self.assertEqual(determinant, 1.0)


if __name__ == "__main__":
    unittest.main()
