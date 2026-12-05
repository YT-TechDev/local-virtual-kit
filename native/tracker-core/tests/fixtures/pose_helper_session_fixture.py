"""Test-only fixture for the E4b private Pose envelope qualification.

This file is NOT part of the production helper: it lives outside
native/tracker-core/helpers/mediapipe_face_landmarker, is never selected by
any runtime or backend route, and is never packaged.

It adds the existing production helper directory to sys.path lexically (from
__file__, never cwd or a resolved/existence-checked path) and reuses the E4a
production code unchanged. Two modes:

``--emit-parity-lines``
    Composes a fixed table of Pose result lines with the real E4a composer
    (pose_landmarker_result_json.compose_pose_result_line) and writes one
    ``<case-id>\\t<line>`` record per case to stdout. The C++ parser smoke
    checks every parsed field against its own independent table. It also
    asserts that the composer refuses envelopes no real frame can produce,
    including the parser-domain-only PP3 fixture (payloadBytes 2^63-1).

``--model-asset-path <abs> --native-fnv-library-path <abs>``
    Runs the real E4a session (run_pose_landmarker_helper_session) with only
    NumPy/MediaPipe faked. The native FNV-1a32 library is the actually
    compiled one, loaded by the production default loader. The fake
    detect() is ordinal-based: the first request sees a full upper body, the
    second hides the left elbow, every later request sees no pose. Used by
    lvk-helper-pose-session-smoke S20.

Standard library only: no file I/O beyond the lexical sys.path setup, no
child process, no network, no thread, no environment-based selection, and no
inspection of the supplied model path.
"""

from __future__ import annotations

import os
import sys
import types

_FIXTURE_DIR = os.path.dirname(__file__)
_PRODUCTION_HELPER_DIR = os.path.normpath(
    os.path.join(_FIXTURE_DIR, "..", "..", "helpers", "mediapipe_face_landmarker")
)
sys.path.insert(0, _PRODUCTION_HELPER_DIR)

from pose_landmarker_helper_session import (  # noqa: E402
    PoseLandmarkerHelperSessionStatus,
    _configure_lf_output,
    parse_startup_arguments,
    run_pose_landmarker_helper_session,
)
from pose_landmarker_result_json import (  # noqa: E402
    PoseDirection,
    PoseFrameAck,
    PoseResultOutcome,
    compose_pose_result_line,
)

_INT64_MAX = 9223372036854775807
_INT64_MIN = -9223372036854775808
_LVKF_MAX_PAYLOAD_BYTES = 33554432

_SUCCESS_STATUSES = (
    PoseLandmarkerHelperSessionStatus.STOPPED,
    PoseLandmarkerHelperSessionStatus.EOF_STOPPED,
)

_STARTUP_FAILED_LINE = "[helper] session: failed (code=startup_failed)\n"


# =============================================================================
# Parity table (composer side). Field values only; expectations live in the
# C++ smoke.
# =============================================================================


def _d(x: float, y: float, z: float) -> PoseDirection:
    return PoseDirection(x=x, y=y, z=z)


_LIMB = _d(-0.57735, -0.57735, -0.57735)

_PARITY_CASES = (
    (
        "observed-axes",
        42,
        1400,
        PoseResultOutcome.OBSERVED,
        (
            ("shoulderLine", _d(1.0, 0.0, 0.0)),
            ("leftUpperArm", _d(0.0, -1.0, 0.0)),
            ("leftForearm", _d(0.0, 0.0, 1.0)),
            ("rightUpperArm", _d(0.0, 0.0, -1.0)),
            ("rightForearm", _d(-1.0, 0.0, 0.0)),
        ),
        (42, 921600, 123456789),
        61.25,
    ),
    (
        "partial-pp1",
        42,
        1400,
        PoseResultOutcome.PARTIAL_OBSERVED,
        (
            ("shoulderLine", _d(0.998001, 0.0499, -0.03992)),
            ("leftUpperArm", _d(0.1, -0.99, 0.099)),
        ),
        (42, 921600, 123456789),
        61.25,
    ),
    (
        "partial-right-arm",
        7,
        -1,
        PoseResultOutcome.PARTIAL_OBSERVED,
        (
            ("rightUpperArm", _d(0.0, -1.0, 0.0)),
            ("rightForearm", _d(0.707107, 0.0, 0.707107)),
        ),
        (7, 12, 0),
        None,
    ),
    (
        "partial-small-shoulder",
        3,
        0,
        PoseResultOutcome.PARTIAL_OBSERVED,
        (("shoulderLine", _d(0.01, 0.99995, 0.0)),),
        (3, 1, 1),
        0.0,
    ),
    (
        "no-detection",
        43,
        1600,
        PoseResultOutcome.NO_DETECTION,
        (),
        (43, 921600, 987654321),
        None,
    ),
    (
        "no-detection-diag",
        1,
        _INT64_MIN,
        PoseResultOutcome.NO_DETECTION,
        (),
        (1, _LVKF_MAX_PAYLOAD_BYTES, 4294967295),
        999999999.999,
    ),
    (
        "maximum-composable",
        _INT64_MAX,
        _INT64_MIN,
        PoseResultOutcome.OBSERVED,
        (
            ("shoulderLine", _d(0.57735, -0.57735, -0.57735)),
            ("leftUpperArm", _LIMB),
            ("leftForearm", _LIMB),
            ("rightUpperArm", _LIMB),
            ("rightForearm", _LIMB),
        ),
        (_INT64_MAX, _LVKF_MAX_PAYLOAD_BYTES, 4294967295),
        999999999.999,
    ),
    (
        "timestamp-max",
        _INT64_MAX,
        _INT64_MAX,
        PoseResultOutcome.PARTIAL_OBSERVED,
        (("shoulderLine", _d(1.0, 0.0, 0.0)),),
        (_INT64_MAX, 3, 3000000000),
        0.001,
    ),
    (
        "inference-clamped-low",
        5,
        5,
        PoseResultOutcome.NO_DETECTION,
        (),
        (5, 3, 5),
        -5.0,
    ),
    (
        "inference-clamped-high",
        6,
        6,
        PoseResultOutcome.NO_DETECTION,
        (),
        (6, 3, 6),
        5.0e12,
    ),
)

# Envelopes no real frame exchange can produce; the composer must refuse all.
_REFUSED_CASES = (
    # PP3 (parser-domain only): payloadBytes beyond the LVKF payload cap.
    (_INT64_MAX, _INT64_MIN, (_INT64_MAX, _INT64_MAX, 4294967295)),
    (1, 0, (1, _LVKF_MAX_PAYLOAD_BYTES + 1, 0)),
    (1, 0, (1, 0, 0)),
    (0, 0, (0, 1, 0)),
    (_INT64_MAX + 1, 0, (_INT64_MAX + 1, 1, 0)),
    (2, 0, (3, 1, 0)),
    (1, 0, (1, 1, 4294967296)),
    (1, 0, (1, 1, -1)),
    (1, _INT64_MAX + 1, (1, 1, 0)),
)


def _compose(request_id, timestamp, outcome, parts, ack, inference):
    return compose_pose_result_line(
        request_id=request_id,
        frame_timestamp_ms=timestamp,
        outcome=outcome,
        parts=parts,
        frame_ack=PoseFrameAck(sequence=ack[0], payload_bytes=ack[1], checksum=ack[2]),
        inference_ms=inference,
    )


def _emit_parity_lines() -> int:
    records = []
    for case_id, request_id, timestamp, outcome, parts, ack, inference in _PARITY_CASES:
        line = _compose(request_id, timestamp, outcome, parts, ack, inference)
        if type(line) is not str or not line.endswith("\n"):
            sys.stderr.write("pose parity fixture: composer refused a case\n")
            return 1
        records.append(case_id + "\t" + line[:-1] + "\n")
    for request_id, timestamp, ack in _REFUSED_CASES:
        refused = _compose(
            request_id, timestamp, PoseResultOutcome.NO_DETECTION, (), ack, None
        )
        if refused is not None:
            sys.stderr.write("pose parity fixture: composer accepted a refused case\n")
            return 1
    if not _configure_lf_output(sys.stdout):
        return 1
    sys.stdout.write("".join(records))
    sys.stdout.flush()
    return 0


# =============================================================================
# Helper mode: fake NumPy / MediaPipe (standard library only)
# =============================================================================


class _Landmark:
    __slots__ = ("x", "y", "z", "visibility", "presence")

    def __init__(self, x: float, y: float, visibility: float = 0.99) -> None:
        self.x = x
        self.y = y
        self.z = 0.0
        self.visibility = visibility
        self.presence = 0.99


def _upper_body(hidden: tuple = ()) -> list:
    landmarks = [_Landmark(0.5, 0.5) for _ in range(33)]
    for index, (x, y) in {
        11: (0.6, 0.3),
        12: (0.4, 0.3),
        13: (0.6, 0.5),
        14: (0.4, 0.5),
        15: (0.6, 0.7),
        16: (0.4, 0.7),
    }.items():
        landmarks[index] = _Landmark(x, y)
    for index in hidden:
        landmarks[index].visibility = 0.1
    return landmarks


class _OrdinalBackend:
    """detect(): full upper body, then left elbow hidden, then no pose."""

    def __init__(self) -> None:
        self._calls = 0

    def detect(self, image: object) -> object:
        self._calls += 1
        if self._calls == 1:
            poses = [_upper_body()]
        elif self._calls == 2:
            poses = [_upper_body(hidden=(13,))]
        else:
            poses = []
        return types.SimpleNamespace(pose_landmarks=poses, segmentation_masks=None)

    def close(self) -> None:
        return None


class _FakeArray:
    __slots__ = ("shape", "dtype", "flags")

    def __init__(self, shape: tuple, dtype: object) -> None:
        self.shape = shape
        self.dtype = dtype
        self.flags = types.SimpleNamespace(c_contiguous=True)

    def reshape(self, shape: tuple) -> "_FakeArray":
        return _FakeArray(shape, self.dtype)


def _fake_module_importer(name: str) -> object:
    if name == "numpy":
        return types.SimpleNamespace(
            frombuffer=lambda data, dtype: _FakeArray((len(data),), dtype),
            uint8="uint8",
            ascontiguousarray=lambda array, dtype: _FakeArray(array.shape, dtype),
        )
    if name == "mediapipe":
        backend = _OrdinalBackend()
        vision = types.SimpleNamespace(
            PoseLandmarkerOptions=lambda **kwargs: kwargs,
            RunningMode=types.SimpleNamespace(IMAGE="IMAGE"),
            PoseLandmarker=types.SimpleNamespace(
                create_from_options=lambda options: backend
            ),
        )
        return types.SimpleNamespace(
            tasks=types.SimpleNamespace(
                BaseOptions=lambda **kwargs: kwargs, vision=vision
            ),
            Image=lambda *, image_format, data: object(),
            ImageFormat=types.SimpleNamespace(SRGB="SRGB"),
        )
    raise ValueError("unsupported module request")


def _run_helper(argv: list) -> int:
    startup_arguments = parse_startup_arguments(argv)
    if startup_arguments is None or not _configure_lf_output(sys.stdout):
        sys.stderr.write(_STARTUP_FAILED_LINE)
        sys.stderr.flush()
        return 1
    model_asset_path, native_fnv_library_path = startup_arguments
    status = run_pose_landmarker_helper_session(
        model_asset_path,
        native_fnv_library_path,
        sys.stdin.buffer,
        sys.stdout,
        sys.stderr,
        module_importer=_fake_module_importer,
    )
    return 0 if status in _SUCCESS_STATUSES else 1


def main(argv: list | None = None) -> int:
    if argv is None:
        argv = sys.argv[1:]
    if argv == ["--emit-parity-lines"]:
        return _emit_parity_lines()
    return _run_helper(argv)


if __name__ == "__main__":
    sys.exit(main())
