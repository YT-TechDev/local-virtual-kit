"""Standard-library tests for pose_landmarker_result_json.py (E4a).

Run directly: python -B test_pose_landmarker_result_json.py

Covers the exact private Pose envelope (Phase D-R1 §5.3, Option A), the
composer's numeric and grammar validation, and the 2047/2048-byte emission
boundary. No MediaPipe, NumPy, model, camera, or network is used.
"""

from __future__ import annotations

import json
import math
import unittest
from unittest import mock

import pose_landmarker_result_json as composer
from pose_landmarker_result_json import (
    MAX_EMITTED_CONTENT_BYTES,
    POSE_PART_NAMES,
    PoseDirection,
    PoseFrameAck,
    PoseResultOutcome,
    compose_pose_result_line,
    pose_outcome_for_part_count,
)

_INT64_MIN = -(1 << 63)
_INT64_MAX = (1 << 63) - 1

_NEUTRAL = {
    "shoulderLine": PoseDirection(1.0, 0.0, 0.0),
    "leftUpperArm": PoseDirection(0.0, -1.0, 0.0),
    "leftForearm": PoseDirection(0.0, -1.0, 0.0),
    "rightUpperArm": PoseDirection(0.0, -1.0, 0.0),
    "rightForearm": PoseDirection(0.0, -1.0, 0.0),
}


def _parts(*names: str, directions: dict | None = None) -> tuple:
    source = directions if directions is not None else _NEUTRAL
    return tuple((name, source[name]) for name in names)


def _compose(**overrides) -> str | None:
    arguments = dict(
        request_id=42,
        frame_timestamp_ms=1400,
        outcome=PoseResultOutcome.OBSERVED,
        parts=_parts(*POSE_PART_NAMES),
        frame_ack=PoseFrameAck(sequence=42, payload_bytes=921600, checksum=123456789),
        inference_ms=61.25,
    )
    arguments.update(overrides)
    return compose_pose_result_line(**arguments)


def _strict_load(content: str) -> dict:
    def pairs(items):
        result = {}
        for key, value in items:
            if key in result:
                raise AssertionError("duplicate key")
            result[key] = value
        return result

    return json.loads(content, object_pairs_hook=pairs)


class EnvelopeShapeTest(unittest.TestCase):
    """A19-A21, A23, A27, A29."""

    def test_a19_five_part_observed_exact_line(self) -> None:
        line = _compose()
        self.assertEqual(
            line,
            '{"type":"poseResult","schemaVersion":1,"requestId":42,"frameTimestampMs":1400,'
            '"outcome":"observed","parts":{'
            '"shoulderLine":{"x":1.000000,"y":0.000000,"z":0.000000},'
            '"leftUpperArm":{"x":0.000000,"y":-1.000000,"z":0.000000},'
            '"leftForearm":{"x":0.000000,"y":-1.000000,"z":0.000000},'
            '"rightUpperArm":{"x":0.000000,"y":-1.000000,"z":0.000000},'
            '"rightForearm":{"x":0.000000,"y":-1.000000,"z":0.000000}},'
            '"frameAck":{"sequence":42,"payloadBytes":921600,"checksum":123456789},'
            '"diag":{"inferenceMs":61.250}}\n',
        )

    def test_a20_partial_matches_prompt_example(self) -> None:
        line = _compose(
            outcome=PoseResultOutcome.PARTIAL_OBSERVED,
            parts=_parts("shoulderLine", "leftUpperArm"),
        )
        self.assertEqual(
            line,
            '{"type":"poseResult","schemaVersion":1,"requestId":42,"frameTimestampMs":1400,'
            '"outcome":"partialObserved","parts":{"shoulderLine":{"x":1.000000,"y":0.000000,'
            '"z":0.000000},"leftUpperArm":{"x":0.000000,"y":-1.000000,"z":0.000000}},'
            '"frameAck":{"sequence":42,"payloadBytes":921600,"checksum":123456789},'
            '"diag":{"inferenceMs":61.250}}\n',
        )

    def test_a20_every_partial_count_from_one_to_four(self) -> None:
        for count in range(1, 5):
            with self.subTest(count=count):
                names = POSE_PART_NAMES[:count]
                if "leftForearm" in names and "leftUpperArm" not in names:
                    continue
                line = _compose(
                    outcome=PoseResultOutcome.PARTIAL_OBSERVED, parts=_parts(*names)
                )
                self.assertIsNotNone(line)
                document = _strict_load(line[:-1])
                self.assertEqual(list(document["parts"].keys()), list(names))

    def test_a21_no_detection_omits_parts_key(self) -> None:
        line = _compose(outcome=PoseResultOutcome.NO_DETECTION, parts=())
        self.assertEqual(
            line,
            '{"type":"poseResult","schemaVersion":1,"requestId":42,"frameTimestampMs":1400,'
            '"outcome":"noDetection","frameAck":{"sequence":42,"payloadBytes":921600,'
            '"checksum":123456789},"diag":{"inferenceMs":61.250}}\n',
        )
        self.assertNotIn("parts", line)

    def test_diag_is_optional(self) -> None:
        line = _compose(inference_ms=None, outcome=PoseResultOutcome.NO_DETECTION, parts=())
        self.assertNotIn("diag", line)
        self.assertEqual(set(_strict_load(line[:-1]).keys()), {
            "type", "schemaVersion", "requestId", "frameTimestampMs", "outcome", "frameAck"})

    def test_a23_object_form_keys_and_six_decimals(self) -> None:
        direction = PoseDirection(0.998001, 0.0499, -0.03992)
        norm = math.sqrt(0.998001**2 + 0.0499**2 + 0.03992**2)
        direction = PoseDirection(direction.x / norm, direction.y / norm, direction.z / norm)
        line = _compose(
            outcome=PoseResultOutcome.PARTIAL_OBSERVED,
            parts=(("shoulderLine", direction),),
        )
        part_text = line.split('"shoulderLine":', 1)[1].split("}", 1)[0] + "}"
        self.assertRegex(
            part_text, r'^\{"x":-?[01]\.\d{6},"y":-?[01]\.\d{6},"z":-?[01]\.\d{6}\}$'
        )
        part = _strict_load(part_text)
        self.assertEqual(list(part.keys()), ["x", "y", "z"])
        self.assertAlmostEqual(part["x"], direction.x, delta=5e-7)
        self.assertIn('"inferenceMs":61.250}', line)

    def test_negative_zero_is_emitted_as_valid_json(self) -> None:
        line = _compose(
            outcome=PoseResultOutcome.PARTIAL_OBSERVED,
            parts=(("leftUpperArm", PoseDirection(-1e-9, -1.0, 0.0)),),
        )
        self.assertIn('"leftUpperArm":{"x":-0.000000,"y":-1.000000,"z":0.000000}', line)

    def test_a27_frame_ack_identity_is_preserved_exactly(self) -> None:
        line = _compose(
            request_id=7,
            frame_timestamp_ms=-5,
            frame_ack=PoseFrameAck(sequence=7, payload_bytes=12, checksum=4294967295),
        )
        document = _strict_load(line[:-1])
        self.assertEqual(document["requestId"], 7)
        self.assertEqual(document["frameTimestampMs"], -5)
        self.assertEqual(
            document["frameAck"], {"sequence": 7, "payloadBytes": 12, "checksum": 4294967295}
        )
        self.assertEqual(list(document["frameAck"].keys()), ["sequence", "payloadBytes", "checksum"])

    def test_a29_only_approved_keys_and_ascii_lf_line(self) -> None:
        line = _compose()
        self.assertTrue(line.endswith("\n"))
        self.assertEqual(line.count("\n"), 1)
        self.assertNotIn("\r", line)
        line.encode("ascii")
        document = _strict_load(line[:-1])
        self.assertEqual(
            list(document.keys()),
            ["type", "schemaVersion", "requestId", "frameTimestampMs", "outcome", "parts",
             "frameAck", "diag"],
        )
        self.assertEqual(list(document["diag"].keys()), ["inferenceMs"])
        for forbidden in ("[", "null", "true", "false", "landmark", "world", "visibility"):
            self.assertNotIn(forbidden, line)


class OutcomeRuleTest(unittest.TestCase):
    """A25: invalid outcome/part combinations are refused."""

    def test_outcome_for_part_count(self) -> None:
        self.assertIs(pose_outcome_for_part_count(0), PoseResultOutcome.NO_DETECTION)
        for count in range(1, 5):
            self.assertIs(pose_outcome_for_part_count(count), PoseResultOutcome.PARTIAL_OBSERVED)
        self.assertIs(pose_outcome_for_part_count(5), PoseResultOutcome.OBSERVED)
        for invalid in (-1, 6, True, 5.0, None):
            self.assertIsNone(pose_outcome_for_part_count(invalid))

    def test_a25_mismatched_combinations(self) -> None:
        cases = {
            "observed-with-four": (PoseResultOutcome.OBSERVED, _parts(*POSE_PART_NAMES[:4])),
            "observed-with-none": (PoseResultOutcome.OBSERVED, ()),
            "partial-with-five": (PoseResultOutcome.PARTIAL_OBSERVED, _parts(*POSE_PART_NAMES)),
            "partial-with-none": (PoseResultOutcome.PARTIAL_OBSERVED, ()),
            "nodetection-with-parts": (PoseResultOutcome.NO_DETECTION, _parts("shoulderLine")),
            "outcome-as-string": ("observed", _parts(*POSE_PART_NAMES)),
        }
        for label, (outcome, parts) in cases.items():
            with self.subTest(label):
                self.assertIsNone(_compose(outcome=outcome, parts=parts))

    def test_a25_malformed_part_collections(self) -> None:
        neutral = _NEUTRAL["shoulderLine"]
        cases = {
            "list-not-tuple": [("shoulderLine", neutral)],
            "dict": {"shoulderLine": neutral},
            "unknown-name": (("leftHand", neutral),),
            "duplicate": (("shoulderLine", neutral), ("shoulderLine", neutral)),
            "non-canonical-order": (
                ("leftUpperArm", _NEUTRAL["leftUpperArm"]),
                ("shoulderLine", neutral),
            ),
            "three-tuple-entry": (("shoulderLine", neutral, 1),),
            "tuple-direction": (("shoulderLine", (1.0, 0.0, 0.0)),),
            "none-direction": (("shoulderLine", None),),
        }
        for label, parts in cases.items():
            with self.subTest(label):
                self.assertIsNone(
                    _compose(outcome=PoseResultOutcome.PARTIAL_OBSERVED, parts=parts)
                )


class DirectionRuleTest(unittest.TestCase):
    """A26: component range, norm, hemisphere, and dependency."""

    def _partial(self, name: str, direction: object) -> str | None:
        parts = ((name, direction),)
        if name.endswith("Forearm"):
            upper = name.replace("Forearm", "UpperArm")
            parts = ((upper, _NEUTRAL[upper]), (name, direction))
        return _compose(outcome=PoseResultOutcome.PARTIAL_OBSERVED, parts=parts)

    def test_a26_invalid_components(self) -> None:
        cases = {
            "zero": PoseDirection(0.0, 0.0, 0.0),
            "short": PoseDirection(0.0, -0.998, 0.0),
            "long": PoseDirection(0.0, -1.0, 0.1),
            "above-one": PoseDirection(1.0000001, 0.0, 0.0),
            "nan": PoseDirection(0.0, -1.0, math.nan),
            "inf": PoseDirection(0.0, -math.inf, 0.0),
            "int-component": PoseDirection(0, -1, 0),
            "bool-component": PoseDirection(False, -1.0, 0.0),
        }
        for label, direction in cases.items():
            with self.subTest(label):
                self.assertIsNone(self._partial("leftUpperArm", direction))

    def test_norm_tolerance_boundary(self) -> None:
        self.assertIsNotNone(self._partial("leftUpperArm", PoseDirection(0.0, -0.9995, 0.0)))
        self.assertIsNone(self._partial("leftUpperArm", PoseDirection(0.0, -0.9985, 0.0)))

    def test_a26_hemisphere_is_strict_on_serialized_value(self) -> None:
        self.assertIsNone(self._partial("shoulderLine", PoseDirection(-1.0, 0.0, 0.0)))
        self.assertIsNone(self._partial("shoulderLine", PoseDirection(0.0, 1.0, 0.0)))
        # Positive raw x that serializes to 0.000000 fails the strict rule.
        self.assertIsNone(self._partial("shoulderLine", PoseDirection(4e-7, 1.0, 0.0)))
        self.assertIsNotNone(self._partial("shoulderLine", PoseDirection(1e-6, 1.0, 0.0)))
        # The composer enforces the acceptance rule, not the producer policy.
        self.assertIsNotNone(self._partial("shoulderLine", PoseDirection(0.1, 0.0, math.sqrt(0.99))))

    def test_a26_forearm_requires_same_side_upper_arm(self) -> None:
        for forearm in ("leftForearm", "rightForearm"):
            with self.subTest(forearm):
                self.assertIsNone(
                    _compose(
                        outcome=PoseResultOutcome.PARTIAL_OBSERVED,
                        parts=_parts("shoulderLine", forearm),
                    )
                )
        crossed = _compose(
            outcome=PoseResultOutcome.PARTIAL_OBSERVED,
            parts=_parts("leftUpperArm", "rightForearm"),
        )
        self.assertIsNone(crossed)


class MetadataRuleTest(unittest.TestCase):
    """A24: invalid metadata, overflow, and bool rejection."""

    def test_a24_request_and_timestamp_domains(self) -> None:
        self.assertIsNotNone(
            _compose(
                request_id=_INT64_MAX,
                frame_timestamp_ms=_INT64_MIN,
                frame_ack=PoseFrameAck(_INT64_MAX, 921600, 1),
            )
        )
        invalid_request_ids = (0, -1, _INT64_MAX + 1, True, 42.0, "42", None)
        for request_id in invalid_request_ids:
            with self.subTest(request_id=request_id):
                self.assertIsNone(
                    _compose(request_id=request_id, frame_ack=PoseFrameAck(42, 921600, 1))
                )
        for timestamp in (_INT64_MIN - 1, _INT64_MAX + 1, False, 1400.0, "1400"):
            with self.subTest(timestamp=timestamp):
                self.assertIsNone(_compose(frame_timestamp_ms=timestamp))

    def test_a24_frame_ack_domains(self) -> None:
        invalid_acks = {
            "sequence-mismatch": PoseFrameAck(43, 921600, 1),
            "sequence-bool": PoseFrameAck(True, 921600, 1),
            "payload-zero": PoseFrameAck(42, 0, 1),
            "payload-over-packet-limit": PoseFrameAck(42, 32 * 1024 * 1024 + 1, 1),
            "payload-bool": PoseFrameAck(42, True, 1),
            "checksum-negative": PoseFrameAck(42, 921600, -1),
            "checksum-over-uint32": PoseFrameAck(42, 921600, 1 << 32),
            "checksum-float": PoseFrameAck(42, 921600, 1.0),
            "checksum-bool": PoseFrameAck(42, 921600, False),
        }
        for label, ack in invalid_acks.items():
            with self.subTest(label):
                self.assertIsNone(_compose(frame_ack=ack))
        self.assertIsNone(_compose(frame_ack=(42, 921600, 1)))

    def test_inference_ms_formatting_and_clamping(self) -> None:
        cases = {
            0.0: "0.000",
            -3.5: "0.000",
            61.25: "61.250",
            999999999.999: "999999999.999",
            1e12: "999999999.999",
        }
        for value, token in cases.items():
            with self.subTest(value=value):
                line = _compose(inference_ms=value)
                self.assertIn('"diag":{"inferenceMs":%s}}' % token, line)
        for invalid in (math.nan, math.inf, -math.inf, 61, True, "61.250"):
            with self.subTest(invalid=invalid):
                self.assertIsNone(_compose(inference_ms=invalid))


class SizeBoundaryTest(unittest.TestCase):
    """A28: maximum-width valid envelope and the 2047/2048 boundary."""

    _LIMB = PoseDirection(-0.57735, -0.57735, -0.57735)
    _SHOULDER = PoseDirection(0.57735, -0.57735, -0.57735)

    def _maximum_line(self) -> str:
        directions = dict.fromkeys(POSE_PART_NAMES, self._LIMB)
        directions["shoulderLine"] = self._SHOULDER
        return _compose(
            request_id=_INT64_MAX,
            frame_timestamp_ms=_INT64_MIN,
            parts=_parts(*POSE_PART_NAMES, directions=directions),
            frame_ack=PoseFrameAck(_INT64_MAX, 32 * 1024 * 1024, 4294967295),
            inference_ms=999999999.999,
        )

    def test_a28_maximum_valid_composer_output_is_563_bytes(self) -> None:
        line = self._maximum_line()
        self.assertIsNotNone(line)
        # Phase D-R2 §7.1: PP3 with payloadBytes at the packet limit = 563 B.
        self.assertEqual(len(line[:-1].encode("ascii")), 563)

    def test_a28_pp3_parser_domain_fixture_is_574_bytes(self) -> None:
        # PP3 (Phase D-R1 §7.1) is a parser-domain text fixture: payloadBytes
        # 2^63-1 is not physically valid, so the composer refuses it.
        line = self._maximum_line()
        pp3 = line[:-1].replace(
            '"payloadBytes":33554432', '"payloadBytes":9223372036854775807'
        )
        self.assertEqual(len(pp3.encode("ascii")), 574)
        self.assertIsNone(
            _compose(frame_ack=PoseFrameAck(42, _INT64_MAX, 1))
        )

    def test_a28_conservative_bound_is_585_bytes_and_not_composable(self) -> None:
        # Phase D §13.1 / D-R1 §8.1 arithmetic bound: the four 64-bit integers
        # at 20 characters, the uint32 checksum at 10, every component at 9
        # characters, the longest outcome literal with all five parts, and
        # the maximum diag. It is an upper bound, not a valid envelope.
        integer = "9" * 20
        checksum = "4294967295"
        component = "-0.577350"
        part = '{"x":%s,"y":%s,"z":%s}' % (component, component, component)
        bound = (
            '{"type":"poseResult","schemaVersion":1,"requestId":%s,"frameTimestampMs":%s,'
            '"outcome":"partialObserved","parts":{%s},"frameAck":{"sequence":%s,'
            '"payloadBytes":%s,"checksum":%s},"diag":{"inferenceMs":999999999.999}}'
            % (
                integer,
                integer,
                ",".join('"%s":%s' % (name, part) for name in POSE_PART_NAMES),
                integer,
                integer,
                checksum,
            )
        )
        self.assertEqual(len(bound), 585)
        self.assertIsNone(
            _compose(
                outcome=PoseResultOutcome.PARTIAL_OBSERVED, parts=_parts(*POSE_PART_NAMES)
            )
        )
        self.assertLess(585, MAX_EMITTED_CONTENT_BYTES)

    def test_a28_emission_limit_2047_accepted_2048_refused(self) -> None:
        self.assertEqual(MAX_EMITTED_CONTENT_BYTES, 2047)
        self.assertEqual(composer._finalize_line("a" * 2047), "a" * 2047 + "\n")
        self.assertIsNone(composer._finalize_line("a" * 2048))
        self.assertIsNone(composer._finalize_line("a\rb"))
        self.assertIsNone(composer._finalize_line("a\nb"))
        self.assertIsNone(composer._finalize_line("é"))

    def test_a28_composer_output_passes_through_the_limit(self) -> None:
        calls = []
        real = composer._finalize_line

        def recording(content):
            calls.append(len(content))
            return real(content)

        with mock.patch.object(composer, "_finalize_line", side_effect=recording):
            self.assertIsNotNone(_compose())
        self.assertEqual(len(calls), 1)
        # A composer that cannot finalize refuses the whole line.
        with mock.patch.object(composer, "_finalize_line", return_value=None):
            self.assertIsNone(_compose())

    def test_serialized_text_verification_refuses_drift(self) -> None:
        with mock.patch.object(composer, "_verify_serialized", return_value=False):
            self.assertIsNone(_compose())


if __name__ == "__main__":
    unittest.main()
