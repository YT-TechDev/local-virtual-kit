"""Standard-library tests for pose_landmarker_helper_session.py (E4a).

Run directly:

    python -B test_pose_landmarker_helper_session.py
    python -B test_pose_landmarker_helper_session.py --native-library <absolute path>

The session runs with the real frame reader, the real LVKF v1 header and
control-line parsing, and the real RGB conversion. Frames travel over a real
OS pipe, which the reader adopts through its existing private platform
seams (no fd 3 or Windows handle inheritance is needed). MediaPipe and NumPy
are fakes, so no model, MediaPipe installation, camera, or network is used.

Without ``--native-library`` the checksum is a test-only pure-Python FNV-1a32
oracle. With ``--native-library`` the NativeTransportIntegrationTest cases
load the actual compiled ``lvk-fnv1a32`` library through the session's real
loader; they fail (never skip) when the argument is given, and the run fails
if any of them is skipped.

Process-level fixture (used by ProcessLevelTest; runs the real ``main()`` with
the real stdin/stdout/stderr):

    python -B test_pose_landmarker_helper_session.py --process-fixture <scenario>
"""

from __future__ import annotations

import contextlib
import gc
import io
import json
import os
import struct
import subprocess
import sys
import tempfile
import threading
import types
import unittest
import weakref
from unittest import mock

import helper_frame_reader
from helper_frame_input import ValidatedHelperFrameInput
from helper_frame_reader import HelperFrameInputReadOutcome, HelperFrameInputReadStatus
import pose_landmarker_helper_session as session
import pose_landmarker_runtime
from helper_native_fnv import load_native_fnv1a32
from pose_landmarker_helper_session import (
    READY_LINE,
    STOPPED_EOF_LINE,
    STOPPED_EXPLICIT_LINE,
    STOPPING_LINE,
    PoseLandmarkerHelperSessionStatus as Status,
    parse_startup_arguments,
    run_pose_landmarker_helper_session,
)

_NATIVE_LIBRARY_PATH: str | None = None

_SECRET_EXCEPTION = "very-secret-pose-exception-7e2c91"
_SECRET_MODEL_MARKER = "very-secret-pose-model-marker-a83f"
_SECRET_LIBRARY_MARKER = "very-secret-pose-library-marker-55b2"
_SECRET_LANDMARK_NAME = "very-secret-landmark-name-0c4d"

_ABS_MODEL_PATH = os.path.join(tempfile.gettempdir(), _SECRET_MODEL_MARKER, "pose.task")
_ABS_LIBRARY_PATH = os.path.join(
    tempfile.gettempdir(),
    _SECRET_LIBRARY_MARKER,
    "lvk-fnv1a32.dll" if sys.platform == "win32" else "liblvk-fnv1a32.so",
)

_DOWN = {"x": 0.0, "y": -1.0, "z": 0.0}
_NEUTRAL_PARTS = {
    "shoulderLine": {"x": 1.0, "y": 0.0, "z": 0.0},
    "leftUpperArm": _DOWN,
    "leftForearm": _DOWN,
    "rightUpperArm": _DOWN,
    "rightForearm": _DOWN,
}


def _reference_fnv1a32(data: bytes) -> int:
    """Test-only FNV-1a32 oracle (never a production fallback)."""
    value = 2166136261
    for byte in data:
        value ^= byte
        value = (value * 16777619) & 0xFFFFFFFF
    return value


def _oracle_loader(path: str):
    return _reference_fnv1a32


# =============================================================================
# Transport: control lines, LVKF v1 frames over a real pipe
# =============================================================================


def _bgr_payload(width: int, height: int, seed: int) -> bytes:
    return bytes((seed * 31 + index * 7) & 0xFF for index in range(width * height * 3))


def _lvkf_packet(sequence: int, timestamp_ms: int, width: int, height: int, payload: bytes) -> bytes:
    header = struct.pack(
        "<4sHHQqIIIIQ", b"LVKF", 1, 48, sequence, timestamp_ms, width, height,
        width * 3, 1, len(payload),
    )
    assert len(header) == 48
    return header + payload


def _request_line(request_id: int, timestamp_ms: int) -> bytes:
    return (
        '{"type":"request","schemaVersion":1,"requestId":%d,"frameTimestampMs":%d}\n'
        % (request_id, timestamp_ms)
    ).encode("ascii")


_STOP_LINE = b'{"type":"stop","schemaVersion":1}\n'


class _Frame:
    def __init__(self, request_id, timestamp_ms=None, width=2, height=2, seed=None):
        self.request_id = request_id
        self.timestamp_ms = 1000 * request_id if timestamp_ms is None else timestamp_ms
        self.width = width
        self.height = height
        self.payload = _bgr_payload(width, height, request_id if seed is None else seed)

    @property
    def checksum(self) -> int:
        return _reference_fnv1a32(self.payload)

    def control(self) -> bytes:
        return _request_line(self.request_id, self.timestamp_ms)

    def packet(self) -> bytes:
        return _lvkf_packet(self.request_id, self.timestamp_ms, self.width, self.height, self.payload)


class _PipeTransport:
    """Real OS pipe adopted by the real reader through its platform seams."""

    def __init__(self, frame_bytes: bytes) -> None:
        self.read_fd, self.write_fd = os.pipe()
        self.closed_fds: list[int] = []
        self._data = frame_bytes
        self._thread = threading.Thread(target=self._write_all, daemon=True)
        self._patchers = [
            mock.patch.object(helper_frame_reader, "_detect_platform_kind", return_value="posix"),
            mock.patch.object(
                helper_frame_reader, "_resolve_posix_frame_fd", return_value=self.read_fd
            ),
            mock.patch.object(helper_frame_reader, "_close_fd", side_effect=self._close_fd),
        ]

    def _close_fd(self, fd: int) -> None:
        self.closed_fds.append(fd)
        os.close(fd)

    def _write_all(self) -> None:
        view = memoryview(self._data)
        offset = 0
        try:
            while offset < len(view):
                offset += os.write(self.write_fd, view[offset : offset + 65536])
        except OSError:
            pass
        finally:
            with contextlib.suppress(OSError):
                os.close(self.write_fd)

    def __enter__(self) -> "_PipeTransport":
        for patcher in self._patchers:
            patcher.start()
        self._thread.start()
        return self

    def __exit__(self, *exc) -> None:
        for patcher in reversed(self._patchers):
            patcher.stop()
        if self.read_fd not in self.closed_fds:
            with contextlib.suppress(OSError):
                os.close(self.read_fd)
        self._thread.join(10)
        assert not self._thread.is_alive(), "frame writer thread did not finish"


# =============================================================================
# Fakes: NumPy / MediaPipe, landmarks, output stream
# =============================================================================


class _Landmark:
    __slots__ = ("x", "y", "z", "visibility", "presence", "name")

    def __init__(self, x, y, z=0.0, visibility=0.99, presence=0.99):
        self.x, self.y, self.z = x, y, z
        self.visibility, self.presence = visibility, presence
        self.name = _SECRET_LANDMARK_NAME


def _neutral_landmarks(hidden: tuple = ()) -> list:
    landmarks = [_Landmark(0.5, 0.5) for _ in range(33)]
    for index, (x, y) in {
        11: (0.6, 0.3), 12: (0.4, 0.3), 13: (0.6, 0.5), 14: (0.4, 0.5), 15: (0.6, 0.7), 16: (0.4, 0.7),
    }.items():
        landmarks[index] = _Landmark(x, y)
    for index in hidden:
        landmarks[index].visibility = 0.1
    return landmarks


def _result(poses, masks=None):
    return types.SimpleNamespace(
        pose_landmarks=poses,
        pose_world_landmarks=[[_Landmark(0.31415926, 0.27182818, 0.14142135)] * 33],
        segmentation_masks=masks,
    )


OBSERVED = _result([_neutral_landmarks()])
PARTIAL_NO_LEFT_ARM = _result([_neutral_landmarks(hidden=(13,))])
NO_DETECTION = _result([])
TWO_POSES = _result([_neutral_landmarks(), _neutral_landmarks()])


class _FakeBackend:
    def __init__(self, results=(), *, close_error=None, events=None):
        self._results = list(results)
        self.detect_calls = 0
        self.close_calls = 0
        self._close_error = close_error
        self._events = events if events is not None else []

    def detect(self, image):
        self.detect_calls += 1
        self._events.append("detect")
        value = self._results.pop(0)
        if isinstance(value, BaseException):
            raise value
        return value

    def close(self):
        self.close_calls += 1
        self._events.append("runtime-close")
        if self._close_error is not None:
            raise self._close_error


class _FakeArray:
    def __init__(self, shape, data):
        self.shape = shape
        self.dtype = "uint8"
        self.flags = types.SimpleNamespace(c_contiguous=True)
        self.data = data

    def reshape(self, shape):
        return _FakeArray(shape, self.data)


def _fake_modules(backend, *, create_error=None, events=None, images=None):
    events = events if events is not None else []
    images = images if images is not None else []

    def create_from_options(options):
        events.append("create-runtime")
        if create_error is not None:
            raise create_error
        return backend

    vision = types.SimpleNamespace(
        PoseLandmarkerOptions=lambda **kwargs: kwargs,
        RunningMode=types.SimpleNamespace(IMAGE="IMAGE"),
        PoseLandmarker=types.SimpleNamespace(create_from_options=create_from_options),
    )

    def image(*, image_format, data):
        images.append(data.data)
        return object()

    mediapipe = types.SimpleNamespace(
        tasks=types.SimpleNamespace(BaseOptions=lambda **kwargs: kwargs, vision=vision),
        Image=image,
        ImageFormat=types.SimpleNamespace(SRGB="SRGB"),
    )
    numpy = types.SimpleNamespace(
        frombuffer=lambda data, dtype: _FakeArray((len(data),), data),
        uint8="uint8",
        ascontiguousarray=lambda array, dtype: _FakeArray(array.shape, array.data),
    )

    def importer(name):
        events.append("import:" + name)
        if name == "numpy":
            return numpy
        if name == "mediapipe":
            return mediapipe
        raise AssertionError("unexpected import " + name)

    return importer


class _Output:
    """Text output recording writes and flushes, with fault injection."""

    def __init__(self, *, short_write_on=None, flush_error_on=None):
        self.lines: list[str] = []
        self.flushes_after: list[int] = []
        self._short_write_on = short_write_on
        self._flush_error_on = flush_error_on

    def write(self, text):
        index = len(self.lines)
        self.lines.append(text)
        if self._short_write_on == index:
            return len(text) - 1
        return len(text)

    def flush(self):
        index = len(self.lines) - 1
        if self._flush_error_on == index:
            raise OSError(_SECRET_EXCEPTION)
        self.flushes_after.append(index)

    def text(self) -> str:
        return "".join(self.lines)


class _Clock:
    def __init__(self):
        self.now = 10.0

    def __call__(self):
        self.now += 0.03125
        return self.now


def _run(
    frames=(),
    results=(),
    *,
    tail=b"",
    control=None,
    output=None,
    loader=_oracle_loader,
    backend=None,
    create_error=None,
    events=None,
    images=None,
    model_path=_ABS_MODEL_PATH,
    library_path=_ABS_LIBRARY_PATH,
):
    events = events if events is not None else []
    backend = backend if backend is not None else _FakeBackend(results, events=events)
    output = output if output is not None else _Output()
    error = io.StringIO()
    control_bytes = control if control is not None else b"".join(f.control() for f in frames) + tail
    control_stream = io.BytesIO(control_bytes)
    importer = _fake_modules(backend, create_error=create_error, events=events, images=images)

    def logging_loader(path):
        events.append("load-fnv")
        return loader(path)

    with _PipeTransport(b"".join(f.packet() for f in frames)) as transport, mock.patch.object(
        pose_landmarker_runtime, "monotonic", _Clock()
    ):
        status = run_pose_landmarker_helper_session(
            model_path,
            library_path,
            control_stream,
            output,
            error,
            module_importer=importer,
            native_fnv_loader=logging_loader,
        )
    return types.SimpleNamespace(
        status=status,
        output=output,
        stdout=output.text(),
        stderr=error.getvalue(),
        backend=backend,
        events=events,
        transport=transport,
        control_position=control_stream.tell(),
        control_length=len(control_bytes),
    )


def _results(stdout: str) -> list[dict]:
    documents = []
    for line in stdout.splitlines(keepends=True):
        assert line.endswith("\n") and "\r" not in line
        document = json.loads(line)
        if document["type"] == "poseResult":
            documents.append(document)
    return documents


def _diag_line(status: Status) -> str:
    return "[helper] session: failed (code=%s)\n" % status.value


# =============================================================================
# Startup (A01-A06)
# =============================================================================


class StartupArgumentTest(unittest.TestCase):
    def test_a01_exact_arguments_accepted(self) -> None:
        argv = ["--model-asset-path", _ABS_MODEL_PATH, "--native-fnv-library-path", _ABS_LIBRARY_PATH]
        self.assertEqual(parse_startup_arguments(argv), (_ABS_MODEL_PATH, _ABS_LIBRARY_PATH))

    def test_a02_invalid_arguments_rejected(self) -> None:
        m, l = _ABS_MODEL_PATH, _ABS_LIBRARY_PATH
        cases = {
            "missing-all": [],
            "missing-library": ["--model-asset-path", m],
            "missing-value": ["--model-asset-path", m, "--native-fnv-library-path"],
            "reordered": ["--native-fnv-library-path", l, "--model-asset-path", m],
            "duplicate-model": ["--model-asset-path", m, "--model-asset-path", m],
            "extra": ["--model-asset-path", m, "--native-fnv-library-path", l, "--verbose"],
            "relative-model": ["--model-asset-path", "pose.task", "--native-fnv-library-path", l],
            "relative-library": ["--model-asset-path", m, "--native-fnv-library-path", "lib.dll"],
            "empty-model": ["--model-asset-path", "", "--native-fnv-library-path", l],
            "newline-model": ["--model-asset-path", m + "\n", "--native-fnv-library-path", l],
            "nul-library": ["--model-asset-path", m, "--native-fnv-library-path", l + "\0"],
            "equals-form": ["--model-asset-path=" + m, "--native-fnv-library-path=" + l],
            "unknown-flag": ["--model", m, "--native-fnv-library-path", l],
            "tuple": ("--model-asset-path", m, "--native-fnv-library-path", l),
        }
        for label, argv in cases.items():
            with self.subTest(label):
                self.assertIsNone(parse_startup_arguments(argv))

    def test_a02_main_rejects_before_any_load(self) -> None:
        loader = mock.Mock()
        stderr = io.StringIO()
        stdout = io.StringIO()
        with mock.patch.object(session, "load_native_fnv1a32", loader), mock.patch.object(
            sys, "stdout", stdout
        ), mock.patch.object(sys, "stderr", stderr):
            self.assertEqual(session.main(["--model-asset-path", "relative.task"]), 1)
        loader.assert_not_called()
        self.assertEqual(stdout.getvalue(), "")
        self.assertEqual(stderr.getvalue(), _diag_line(Status.STARTUP_FAILED))


class StartupOrderTest(unittest.TestCase):
    def test_a03_native_fnv_loaded_once_before_runtime(self) -> None:
        paths = []

        def loader(path):
            paths.append(path)
            return _reference_fnv1a32

        run = _run(loader=loader)
        self.assertIs(run.status, Status.EOF_STOPPED)
        self.assertEqual(paths, [_ABS_LIBRARY_PATH])
        self.assertEqual(
            run.events[:4], ["load-fnv", "import:numpy", "import:mediapipe", "create-runtime"]
        )

    def test_a04_fnv_load_or_abi_failure_has_no_ready(self) -> None:
        def raising(path):
            raise RuntimeError(_SECRET_EXCEPTION)

        for label, loader in {
            "raises": raising,
            "not-callable": lambda path: 12345,
        }.items():
            with self.subTest(label):
                run = _run(loader=loader)
                self.assertIs(run.status, Status.STARTUP_FAILED)
                self.assertEqual(run.stdout, "")
                self.assertEqual(run.stderr, _diag_line(Status.STARTUP_FAILED))
                self.assertEqual(run.events, ["load-fnv"])

    def test_a04_real_loader_rejects_non_library_file(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            name = "lvk-fnv1a32.dll" if sys.platform == "win32" else "liblvk-fnv1a32.so"
            path = os.path.join(directory, name)
            with open(path, "wb") as handle:
                handle.write(b"not a shared library " + _SECRET_EXCEPTION.encode())
            run = _run(loader=load_native_fnv1a32, library_path=path)
        self.assertIs(run.status, Status.STARTUP_FAILED)
        self.assertEqual(run.stdout, "")
        self.assertNotIn(directory, run.stderr)
        self.assertEqual(run.events, ["load-fnv"])

    def test_a05_runtime_creation_failure_has_no_ready(self) -> None:
        run = _run(create_error=RuntimeError(_SECRET_EXCEPTION))
        self.assertIs(run.status, Status.STARTUP_FAILED)
        self.assertEqual(run.stdout, "")
        self.assertEqual(run.stderr, _diag_line(Status.STARTUP_FAILED))
        self.assertEqual(run.control_position, 0)

    def test_a05_mediapipe_import_failure_has_no_ready(self) -> None:
        events = []

        def importer(name):
            raise ImportError(_SECRET_EXCEPTION)

        error = io.StringIO()
        output = _Output()
        status = run_pose_landmarker_helper_session(
            _ABS_MODEL_PATH, _ABS_LIBRARY_PATH, io.BytesIO(b""), output, error,
            module_importer=importer, native_fnv_loader=_oracle_loader,
        )
        self.assertIs(status, Status.STARTUP_FAILED)
        self.assertEqual(output.text(), "")
        self.assertEqual(events, [])

    def test_a06_ready_is_exact_and_first(self) -> None:
        self.assertEqual(
            READY_LINE, '{"type":"ready","schemaVersion":1,"source":"mediapipe-pose-landmarker"}\n'
        )
        run = _run()
        self.assertEqual(run.output.lines[0], READY_LINE)
        self.assertEqual(run.output.flushes_after[0], 0)


# =============================================================================
# Session lifecycle (A22, A30-A42)
# =============================================================================


class RequestTest(unittest.TestCase):
    def test_a30_one_valid_request_one_result_one_flush(self) -> None:
        frame = _Frame(7, 1000)
        run = _run([frame], [OBSERVED])
        self.assertIs(run.status, Status.EOF_STOPPED)
        self.assertEqual(len(run.output.lines), 3)
        self.assertEqual(run.output.lines[0], READY_LINE)
        self.assertEqual(run.output.lines[2], STOPPED_EOF_LINE)
        self.assertEqual(run.output.flushes_after, [0, 1, 2])
        self.assertEqual(run.backend.detect_calls, 1)
        self.assertEqual(
            run.output.lines[1],
            '{"type":"poseResult","schemaVersion":1,"requestId":7,"frameTimestampMs":1000,'
            '"outcome":"observed","parts":{'
            '"shoulderLine":{"x":1.000000,"y":0.000000,"z":0.000000},'
            '"leftUpperArm":{"x":0.000000,"y":-1.000000,"z":0.000000},'
            '"leftForearm":{"x":0.000000,"y":-1.000000,"z":0.000000},'
            '"rightUpperArm":{"x":0.000000,"y":-1.000000,"z":0.000000},'
            '"rightForearm":{"x":0.000000,"y":-1.000000,"z":0.000000}},'
            '"frameAck":{"sequence":7,"payloadBytes":12,"checksum":%d},'
            '"diag":{"inferenceMs":31.250}}\n' % frame.checksum,
        )
        self.assertEqual(run.stderr, "")

    def test_a31_sequential_requests_preserve_exact_identities(self) -> None:
        frames = [
            _Frame(1, 0, 2, 2),
            _Frame(2, -40, 3, 1),
            _Frame((1 << 63) - 1, (1 << 63) - 1, 4, 3),
        ]
        run = _run(frames, [OBSERVED, OBSERVED, OBSERVED])
        documents = _results(run.stdout)
        self.assertEqual(len(documents), 3)
        for frame, document in zip(frames, documents):
            self.assertEqual(document["requestId"], frame.request_id)
            self.assertEqual(document["frameTimestampMs"], frame.timestamp_ms)
            self.assertEqual(
                document["frameAck"],
                {"sequence": frame.request_id, "payloadBytes": len(frame.payload),
                 "checksum": frame.checksum},
            )

    def test_a32_and_a22_observed_partial_no_detection_without_retention(self) -> None:
        frames = [_Frame(1), _Frame(2), _Frame(3), _Frame(4)]
        run = _run(frames, [OBSERVED, PARTIAL_NO_LEFT_ARM, NO_DETECTION, PARTIAL_NO_LEFT_ARM])
        documents = _results(run.stdout)
        self.assertEqual(
            [d["outcome"] for d in documents],
            ["observed", "partialObserved", "noDetection", "partialObserved"],
        )
        self.assertEqual(documents[0]["parts"], _NEUTRAL_PARTS)
        self.assertEqual(
            list(documents[1]["parts"]), ["shoulderLine", "rightUpperArm", "rightForearm"]
        )
        self.assertNotIn("parts", documents[2])
        self.assertEqual(documents[3]["parts"], documents[1]["parts"])

    def test_rgb_conversion_feeds_inference(self) -> None:
        images = []
        frame = _Frame(5, width=3, height=2)
        _run([frame], [OBSERVED], images=images)
        self.assertEqual(len(images), 1)
        self.assertEqual(images[0][0::3], frame.payload[2::3])
        self.assertEqual(images[0][1::3], frame.payload[1::3])
        self.assertEqual(images[0][2::3], frame.payload[0::3])


class FailureTest(unittest.TestCase):
    def _assert_terminal(self, run, status, *, results=0):
        self.assertIs(run.status, status)
        self.assertEqual(run.stderr, _diag_line(status))
        self.assertEqual(len(_results(run.stdout)), results)
        self.assertEqual(run.output.lines[0], READY_LINE)
        self.assertNotIn(STOPPED_EOF_LINE, run.output.lines)
        self.assertNotIn(STOPPED_EXPLICIT_LINE, run.output.lines)
        self.assertEqual(run.backend.close_calls, 1)

    def test_a33_malformed_control_or_frame_terminates(self) -> None:
        good = _Frame(1)
        cases = {
            "bad-json": dict(frames=(), control=b'{"type":"request"\n'),
            "unknown-control": dict(frames=(), control=b'{"type":"ping","schemaVersion":1}\n'),
            "crlf-control": dict(frames=(), control=good.control()[:-1] + b"\r\n"),
            "incomplete-control": dict(frames=(), control=b'{"type":"stop","schemaVersion":1}'),
            "missing-frame": dict(frames=(), control=good.control()),
        }
        for label, kwargs in cases.items():
            with self.subTest(label):
                run = _run(**kwargs)
                self._assert_terminal(run, Status.INPUT_FAILED)
                self.assertEqual(run.backend.detect_calls, 0)

    def test_a33_bad_frame_header_terminates(self) -> None:
        frame = _Frame(1)
        bad_magic = types.SimpleNamespace(
            control=frame.control, packet=lambda: b"LVKX" + frame.packet()[4:], payload=frame.payload
        )
        wrong_sequence = types.SimpleNamespace(
            control=frame.control,
            packet=lambda: _lvkf_packet(2, frame.timestamp_ms, 2, 2, frame.payload),
            payload=frame.payload,
        )
        for label, item in {"bad-magic": bad_magic, "wrong-sequence": wrong_sequence}.items():
            with self.subTest(label):
                run = _run([item], [OBSERVED])
                self._assert_terminal(run, Status.INPUT_FAILED)
                self.assertEqual(run.backend.detect_calls, 0)

    def test_a34_checksum_failure_in_either_stage(self) -> None:
        def stage_loader(fail_call, mode):
            calls = []

            def checksum(data):
                calls.append(data)
                if len(calls) == fail_call:
                    if mode == "raise":
                        raise RuntimeError(_SECRET_EXCEPTION)
                    return _reference_fnv1a32(data) ^ 1
                return _reference_fnv1a32(data)

            return lambda path: checksum

        cases = {
            "assembly-raises": (stage_loader(1, "raise"), Status.INPUT_FAILED),
            "assembly-out-of-range": (lambda path: lambda data: 1 << 32, Status.INPUT_FAILED),
            "rgb-mismatch": (stage_loader(2, "mismatch"), Status.FRAME_CONVERSION_FAILED),
            "rgb-raises": (stage_loader(2, "raise"), Status.FRAME_CONVERSION_FAILED),
        }
        for label, (loader, status) in cases.items():
            with self.subTest(label):
                run = _run([_Frame(1), _Frame(2)], [OBSERVED, OBSERVED], loader=loader)
                self._assert_terminal(run, status)
                self.assertEqual(run.backend.detect_calls, 0)

    def test_a35_inference_malformed_and_composition_failures(self) -> None:
        cases = {
            "detect-raises": ([RuntimeError(_SECRET_EXCEPTION)], Status.INFERENCE_FAILED),
            "detect-none": ([None], Status.INFERENCE_FAILED),
            "two-poses": ([TWO_POSES], Status.MALFORMED_RUNTIME_OUTPUT),
            "mask-present": ([_result([], masks=[object()])], Status.MALFORMED_RUNTIME_OUTPUT),
            "no-landmarks-attr": ([types.SimpleNamespace()], Status.MALFORMED_RUNTIME_OUTPUT),
        }
        for label, (results, status) in cases.items():
            with self.subTest(label):
                run = _run([_Frame(1)], results)
                self._assert_terminal(run, status)
        with mock.patch.object(session, "compose_pose_result_line", return_value=None):
            run = _run([_Frame(1)], [OBSERVED])
        self._assert_terminal(run, Status.COMPOSITION_FAILED)
        with mock.patch.object(
            session, "compose_pose_result_line", side_effect=ValueError(_SECRET_EXCEPTION)
        ):
            run = _run([_Frame(1)], [OBSERVED])
        self._assert_terminal(run, Status.COMPOSITION_FAILED)

    def test_a36_no_request_is_processed_after_a_failure(self) -> None:
        frames = [_Frame(1), _Frame(2), _Frame(3)]
        run = _run(frames, [OBSERVED, RuntimeError(_SECRET_EXCEPTION), OBSERVED])
        self._assert_terminal(run, Status.INFERENCE_FAILED, results=1)
        self.assertEqual(run.backend.detect_calls, 2)
        consumed = len(frames[0].control()) + len(frames[1].control())
        self.assertEqual(run.control_position, consumed)
        self.assertLess(run.control_position, run.control_length)
        self.assertEqual(_results(run.stdout)[0]["requestId"], 1)

    def test_a41_short_write_or_flush_failure_is_terminal(self) -> None:
        for label, output in {
            "short-write": _Output(short_write_on=1),
            "flush-raises": _Output(flush_error_on=1),
        }.items():
            with self.subTest(label):
                run = _run([_Frame(1), _Frame(2)], [OBSERVED, OBSERVED], output=output)
                self.assertIs(run.status, Status.OUTPUT_FAILED)
                self.assertEqual(run.stderr, _diag_line(Status.OUTPUT_FAILED))
                self.assertEqual(run.backend.detect_calls, 1)
                self.assertEqual(len(run.output.lines), 2)
        run = _run(output=_Output(short_write_on=0))
        self.assertIs(run.status, Status.STARTUP_FAILED)
        self.assertEqual(run.control_position, 0)


class _ReaderProxy:
    """Counts the session's own close() calls on a real reader."""

    def __init__(self, reader):
        self._reader = reader
        self.close_calls = 0

    def read_next(self):
        return self._reader.read_next()

    def close(self):
        self.close_calls += 1
        return self._reader.close()


class LifecycleTest(unittest.TestCase):
    def test_a37_explicit_stop_sequence(self) -> None:
        events = []
        run = _run([_Frame(1)], [OBSERVED], tail=_STOP_LINE, events=events)
        self.assertIs(run.status, Status.STOPPED)
        self.assertEqual(run.output.lines[0], READY_LINE)
        self.assertEqual(run.output.lines[2:], [STOPPING_LINE, STOPPED_EXPLICIT_LINE])
        self.assertEqual(run.output.flushes_after, [0, 1, 2, 3])
        self.assertEqual(run.stderr, "")
        self.assertEqual(run.control_position, run.control_length)
        self.assertEqual(events[-1], "runtime-close")

    def test_a38_eof_sequence(self) -> None:
        run = _run()
        self.assertIs(run.status, Status.EOF_STOPPED)
        self.assertEqual(run.output.lines, [READY_LINE, STOPPED_EOF_LINE])
        self.assertEqual(run.stderr, "")

    def test_a39_runtime_and_reader_cleanup_at_most_once(self) -> None:
        scenarios = {
            "stop": dict(frames=[_Frame(1)], results=[OBSERVED], tail=_STOP_LINE),
            "eof": dict(frames=[_Frame(1)], results=[OBSERVED]),
            "inference-failure": dict(frames=[_Frame(1)], results=[RuntimeError("x")]),
            "input-failure": dict(frames=(), control=b"garbage\n"),
        }
        for label, kwargs in scenarios.items():
            with self.subTest(label):
                proxies = []
                real_reader = session.HelperFrameInputReader

                def make_reader(*args):
                    proxies.append(_ReaderProxy(real_reader(*args)))
                    return proxies[-1]

                with mock.patch.object(session, "HelperFrameInputReader", side_effect=make_reader):
                    run = _run(**kwargs)
                self.assertEqual(run.backend.close_calls, 1)
                # The session's cleanup closes the reader exactly once, and the
                # endpoint descriptor itself is closed at most once.
                self.assertEqual(len(proxies), 1)
                self.assertEqual(proxies[0].close_calls, 1)
                self.assertLessEqual(run.transport.closed_fds.count(run.transport.read_fd), 1)

    def test_a40_both_cleanups_attempted_when_one_fails(self) -> None:
        class _FailingReader:
            def __init__(self, *args):
                self.close_calls = 0

            def read_next(self):
                return helper_frame_reader.HelperFrameInputReadOutcome(
                    helper_frame_reader.HelperFrameInputReadStatus.EOF, None
                )

            def close(self):
                self.close_calls += 1
                raise OSError(_SECRET_EXCEPTION)

        readers = []

        def factory(*args):
            readers.append(_FailingReader())
            return readers[-1]

        with mock.patch.object(session, "HelperFrameInputReader", side_effect=factory):
            run = _run()
        self.assertIs(run.status, Status.CLOSE_FAILED)
        self.assertEqual(readers[0].close_calls, 1)
        self.assertEqual(run.backend.close_calls, 1)
        self.assertEqual(run.output.lines, [READY_LINE])
        self.assertEqual(run.stderr, _diag_line(Status.CLOSE_FAILED))

        backend = _FakeBackend([OBSERVED], close_error=RuntimeError(_SECRET_EXCEPTION))
        run = _run([_Frame(1)], backend=backend, tail=_STOP_LINE)
        self.assertIs(run.status, Status.CLOSE_FAILED)
        self.assertEqual(backend.close_calls, 1)
        self.assertEqual(run.transport.closed_fds, [run.transport.read_fd])
        self.assertEqual(run.output.lines[0], READY_LINE)
        self.assertEqual(run.output.lines[2:], [STOPPING_LINE])
        self.assertEqual(run.stderr, _diag_line(Status.CLOSE_FAILED))

    def test_a42_sensitive_values_never_written(self) -> None:
        def raising(path):
            raise RuntimeError(_SECRET_EXCEPTION + _SECRET_LIBRARY_MARKER)

        runs = [
            _run([_Frame(1), _Frame(2)], [OBSERVED, RuntimeError(_SECRET_EXCEPTION)]),
            _run([_Frame(1)], [OBSERVED], tail=_STOP_LINE),
            _run(loader=raising),
            _run(create_error=RuntimeError(_SECRET_EXCEPTION + _SECRET_MODEL_MARKER)),
            _run([_Frame(1)], [_result([[_Landmark(1.0, 1.0)] * 32])]),
        ]
        for run in runs:
            combined = run.stdout + run.stderr
            for secret in (
                _SECRET_EXCEPTION, _SECRET_MODEL_MARKER, _SECRET_LIBRARY_MARKER,
                _SECRET_LANDMARK_NAME, "0.31415926", "Traceback", "pose.task",
            ):
                self.assertNotIn(secret, combined)
            for line in run.stderr.splitlines(keepends=True):
                self.assertRegex(line, r"^\[helper\] session: failed \(code=[a-z_]+\)\n$")


# =============================================================================
# E4a-R1: frame lifetime (current-request-only ownership, E4a-F01)
# =============================================================================


class _LifetimeReader:
    """Synthetic reader driven by the real session loop.

    Each outcome is built on demand. The reader keeps only a weak reference
    to the frame input it issued, so it never retains a frame itself. At the
    start of every read it records whether the previously issued frame input
    is still alive.
    """

    def __init__(self, plan, checksum):
        self._plan = list(plan)
        self._checksum = checksum
        self.previous = None
        self.alive_at_read: list[bool] = []
        self.reads = 0
        self.close_calls = 0

    def read_next(self):
        self.reads += 1
        if self.previous is not None:
            self.alive_at_read.append(self.previous() is not None)
        step = self._plan.pop(0)
        if step == "stop":
            return HelperFrameInputReadOutcome(HelperFrameInputReadStatus.STOP, None)
        if step == "eof":
            return HelperFrameInputReadOutcome(HelperFrameInputReadStatus.EOF, None)
        request_id, timestamp_ms, width, height = step
        payload = _bgr_payload(width, height, request_id)
        frame_input = ValidatedHelperFrameInput(
            request_id=request_id,
            frame_timestamp_ms=timestamp_ms,
            width=width,
            height=height,
            row_stride_bytes=width * 3,
            payload_bytes=len(payload),
            bgr24_bytes=payload,
            checksum=self._checksum(payload),
        )
        self.previous = weakref.ref(frame_input)
        return HelperFrameInputReadOutcome(HelperFrameInputReadStatus.FRAME, frame_input)

    def close(self):
        self.close_calls += 1
        return True


class _LifetimeBackend:
    """Fake runtime. A failure raises a fresh exception inside detect(), so
    no pre-built exception (or its traceback) outlives the failure."""

    def __init__(self, results, fail_on=None):
        self._results = tuple(results)
        self._fail_on = fail_on
        self.detect_calls = 0
        self.close_calls = 0

    def detect(self, image):
        self.detect_calls += 1
        if self.detect_calls == self._fail_on:
            raise RuntimeError("synthetic detect failure")
        return self._results[(self.detect_calls - 1) % len(self._results)]

    def close(self):
        self.close_calls += 1


def _run_lifetime(plan, results=(OBSERVED,), fail_on=None):
    backend = _LifetimeBackend(results, fail_on)
    readers = []

    def factory(control_stream, checksum):
        readers.append(_LifetimeReader(plan, checksum))
        return readers[-1]

    output = _Output()
    error = io.StringIO()
    # Garbage collection is disabled so that any release observed comes
    # from the session dropping its reference, never from a collection.
    gc_was_enabled = gc.isenabled()
    gc.disable()
    try:
        with mock.patch.object(
            session, "HelperFrameInputReader", side_effect=factory
        ), mock.patch.object(pose_landmarker_runtime, "monotonic", _Clock()):
            status = run_pose_landmarker_helper_session(
                _ABS_MODEL_PATH, _ABS_LIBRARY_PATH, io.BytesIO(b""), output, error,
                module_importer=_fake_modules(backend), native_fnv_loader=_oracle_loader,
            )
        reader = readers[0]
        released_after_return = reader.previous is not None and reader.previous() is None
    finally:
        if gc_was_enabled:
            gc.enable()
    return types.SimpleNamespace(
        status=status,
        reader=reader,
        backend=backend,
        output=output,
        stdout=output.text(),
        stderr=error.getvalue(),
        released_after_return=released_after_return,
    )


class FrameLifetimeTest(unittest.TestCase):
    def test_fixture_does_not_retain_issued_frames(self) -> None:
        reader = _LifetimeReader([(1, 0, 2, 2)], _reference_fnv1a32)
        gc_was_enabled = gc.isenabled()
        gc.disable()
        try:
            outcome = reader.read_next()
            self.assertIsNotNone(reader.previous())
            del outcome
            self.assertIsNone(reader.previous())
        finally:
            if gc_was_enabled:
                gc.enable()

    def test_previous_frame_released_before_next_read(self) -> None:
        plan = [(1, 0, 2, 2), (2, 33, 64, 48), (3, -40, 3, 1), ((1 << 63) - 1, 99, 4, 3), "eof"]
        run = _run_lifetime(plan, results=(OBSERVED, PARTIAL_NO_LEFT_ARM, NO_DETECTION))
        self.assertIs(run.status, Status.EOF_STOPPED, run.stderr)
        self.assertEqual(run.reader.alive_at_read, [False, False, False, False])
        self.assertTrue(run.released_after_return)
        documents = _results(run.stdout)
        self.assertEqual(
            [d["outcome"] for d in documents],
            ["observed", "partialObserved", "noDetection", "observed"],
        )
        for step, document in zip(plan, documents):
            request_id, timestamp_ms, width, height = step
            payload = _bgr_payload(width, height, request_id)
            self.assertEqual(document["requestId"], request_id)
            self.assertEqual(document["frameTimestampMs"], timestamp_ms)
            self.assertEqual(
                document["frameAck"],
                {"sequence": request_id, "payloadBytes": len(payload),
                 "checksum": _reference_fnv1a32(payload)},
            )
        self.assertEqual(documents[0]["parts"], _NEUTRAL_PARTS)
        self.assertEqual(run.output.lines[-1], STOPPED_EOF_LINE)
        self.assertEqual((run.reader.close_calls, run.backend.close_calls), (1, 1))

    def test_stop_path_releases_frames(self) -> None:
        run = _run_lifetime([(1, 0, 2, 2), (2, 33, 2, 2), "stop"])
        self.assertIs(run.status, Status.STOPPED, run.stderr)
        self.assertEqual(run.reader.alive_at_read, [False, False])
        self.assertTrue(run.released_after_return)
        self.assertEqual(len(_results(run.stdout)), 2)
        self.assertEqual(run.output.lines[-2:], [STOPPING_LINE, STOPPED_EXPLICIT_LINE])
        self.assertEqual(run.stderr, "")
        self.assertEqual((run.reader.close_calls, run.backend.close_calls), (1, 1))

    def test_terminal_failure_releases_owned_resources(self) -> None:
        run = _run_lifetime([(1, 0, 2, 2), (2, 33, 2, 2), (3, 66, 2, 2), "eof"], fail_on=2)
        self.assertIs(run.status, Status.INFERENCE_FAILED)
        self.assertEqual(run.reader.alive_at_read, [False])
        self.assertEqual(run.reader.reads, 2)
        self.assertTrue(run.released_after_return)
        self.assertEqual(len(_results(run.stdout)), 1)
        self.assertEqual(run.stderr, _diag_line(Status.INFERENCE_FAILED))
        self.assertEqual((run.reader.close_calls, run.backend.close_calls), (1, 1))


# =============================================================================
# E4a-R1: local absolute path forms (lexical; no filesystem or network access)
# =============================================================================

# Rejected on every host: UNC, device and NT namespaces, root-relative,
# drive-relative, and relative forms.
_NON_LOCAL_OR_RELATIVE_FORMS = {
    "unc": r"\\server\share\pose.task",
    "unc-forward": "//server/share/pose.task",
    "device-unc": r"\\?\UNC\server\share\pose.task",
    "device-drive": r"\\?\C:\models\pose.task",
    "device-dot": r"\\.\C:\models\pose.task",
    "device-forward": "//?/C:/models/pose.task",
    "nt-object": r"\??\C:\models\pose.task",
    "root-relative": r"\models\pose.task",
    "drive-relative": "C:pose.task",
    "relative": "pose.task",
    "dot-relative": "./pose.task",
}


class LocalPathBoundaryTest(unittest.TestCase):
    def test_windows_lexical_rule(self) -> None:
        for path in (r"C:\models\pose.task", "C:/models/pose.task", r"z:\a b\pose.task"):
            with self.subTest(path):
                self.assertTrue(session._is_local_absolute_windows_path(path))
        rejected = dict(_NON_LOCAL_OR_RELATIVE_FORMS)
        rejected.update({"posix-root": "/models/pose.task", "drive-only": "C:", "empty": ""})
        for label, path in rejected.items():
            with self.subTest(label):
                self.assertFalse(session._is_local_absolute_windows_path(path))

    def test_posix_lexical_rule(self) -> None:
        for path in ("/models/pose.task", "/a"):
            with self.subTest(path):
                self.assertTrue(session._is_local_absolute_posix_path(path))
        rejected = dict(_NON_LOCAL_OR_RELATIVE_FORMS)
        rejected.update({"windows-drive": r"C:\models\pose.task", "empty": ""})
        for label, path in rejected.items():
            with self.subTest(label):
                self.assertFalse(session._is_local_absolute_posix_path(path))

    def test_parse_rejects_non_local_forms_for_both_paths(self) -> None:
        for label, path in _NON_LOCAL_OR_RELATIVE_FORMS.items():
            with self.subTest(label):
                self.assertIsNone(parse_startup_arguments(
                    ["--model-asset-path", path, "--native-fnv-library-path", _ABS_LIBRARY_PATH]
                ))
                self.assertIsNone(parse_startup_arguments(
                    ["--model-asset-path", _ABS_MODEL_PATH, "--native-fnv-library-path", path]
                ))

    def test_direct_session_entry_rejects_before_any_load(self) -> None:
        cases = {"model-" + k: (v, _ABS_LIBRARY_PATH) for k, v in _NON_LOCAL_OR_RELATIVE_FORMS.items()}
        cases["library-relative"] = (_ABS_MODEL_PATH, "lvk-fnv1a32.dll")
        cases["library-unc"] = (_ABS_MODEL_PATH, r"\\server\share\lvk-fnv1a32.dll")
        for label, (model_path, library_path) in cases.items():
            with self.subTest(label):
                loader = mock.Mock(side_effect=_oracle_loader)
                importer = mock.Mock(side_effect=_fake_modules(_FakeBackend([OBSERVED])))
                output = _Output()
                error = io.StringIO()
                status = run_pose_landmarker_helper_session(
                    model_path, library_path, io.BytesIO(b""), output, error,
                    module_importer=importer, native_fnv_loader=loader,
                )
                self.assertIs(status, Status.STARTUP_FAILED)
                loader.assert_not_called()
                importer.assert_not_called()
                self.assertEqual(output.text(), "")
                self.assertEqual(error.getvalue(), _diag_line(Status.STARTUP_FAILED))


# =============================================================================
# Actual native FNV library through the real session (requires the library)
# =============================================================================


class _CountingChecksum:
    def __init__(self, native, corrupt_call=None):
        self.native = native
        self.calls: list[bytes] = []
        self._corrupt_call = corrupt_call

    def __call__(self, data):
        self.calls.append(data)
        value = self.native(data)
        if self._corrupt_call == len(self.calls):
            return value ^ 1
        return value


@unittest.skipIf(
    _NATIVE_LIBRARY_PATH is None and "--native-library" not in sys.argv,
    "requires --native-library <absolute path> (always supplied by Native CI)",
)
class NativeTransportIntegrationTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        if _NATIVE_LIBRARY_PATH is None:
            raise RuntimeError("--native-library <absolute path> is required")
        cls.library_path = _NATIVE_LIBRARY_PATH

    def test_actual_library_through_both_stages(self) -> None:
        frames = [_Frame(1, 0, 2, 2), _Frame(2, 33, 64, 48), _Frame(3, 66, 640, 480)]
        images = []
        loads = []
        counters = []

        def counting_loader(path):
            loads.append(path)
            counters.append(_CountingChecksum(load_native_fnv1a32(path)))
            return counters[-1]

        run = _run(
            frames, [OBSERVED, PARTIAL_NO_LEFT_ARM, NO_DETECTION],
            loader=counting_loader, library_path=self.library_path, tail=_STOP_LINE,
            images=images,
        )
        self.assertIs(run.status, Status.STOPPED, run.stderr)
        self.assertEqual(loads, [self.library_path])
        checksum = counters[0]
        self.assertEqual(len(checksum.calls), 2 * len(frames))
        documents = _results(run.stdout)
        for index, (frame, document) in enumerate(zip(frames, documents)):
            self.assertIs(checksum.calls[2 * index], checksum.calls[2 * index + 1])
            self.assertEqual(checksum.calls[2 * index], frame.payload)
            self.assertEqual(document["requestId"], frame.request_id)
            self.assertEqual(document["frameTimestampMs"], frame.timestamp_ms)
            self.assertEqual(
                document["frameAck"],
                {"sequence": frame.request_id, "payloadBytes": len(frame.payload),
                 "checksum": checksum.native(frame.payload)},
            )
            if len(frame.payload) <= 64 * 48 * 3:
                self.assertEqual(document["frameAck"]["checksum"], frame.checksum)
            self.assertEqual(images[index][0::3], frame.payload[2::3])
            self.assertEqual(images[index][2::3], frame.payload[0::3])

    def test_session_default_loader_is_the_native_loader(self) -> None:
        output = _Output()
        error = io.StringIO()
        backend = _FakeBackend([OBSERVED])
        frame = _Frame(9)
        with _PipeTransport(frame.packet()), mock.patch.object(
            pose_landmarker_runtime, "monotonic", _Clock()
        ):
            status = run_pose_landmarker_helper_session(
                _ABS_MODEL_PATH, self.library_path, io.BytesIO(frame.control()), output, error,
                module_importer=_fake_modules(backend),
            )
        self.assertIs(status, Status.EOF_STOPPED, error.getvalue())
        self.assertEqual(_results(output.text())[0]["frameAck"]["checksum"], frame.checksum)

    def test_second_stage_mismatch_rejected_without_result(self) -> None:
        def loader(path):
            return _CountingChecksum(load_native_fnv1a32(path), corrupt_call=2)

        run = _run([_Frame(1)], [OBSERVED], loader=loader, library_path=self.library_path)
        self.assertIs(run.status, Status.FRAME_CONVERSION_FAILED)
        self.assertEqual(_results(run.stdout), [])
        self.assertEqual(run.backend.detect_calls, 0)

    def test_exact_path_handling(self) -> None:
        relative = os.path.basename(self.library_path)
        for label, path in {
            "relative": relative,
            "missing": os.path.join(os.path.dirname(self.library_path), "missing-" + relative),
        }.items():
            with self.subTest(label):
                run = _run(loader=load_native_fnv1a32, library_path=path)
                self.assertIs(run.status, Status.STARTUP_FAILED)
                self.assertEqual(run.stdout, "")


# =============================================================================
# Process level: the real main() with real stdin/stdout/stderr
# =============================================================================

_PROCESS_FIXTURE_LIBRARY = os.path.join(
    tempfile.gettempdir(), "lvk-fnv1a32.dll" if sys.platform == "win32" else "liblvk-fnv1a32.so"
)
_PROCESS_FIXTURE_MODEL = os.path.join(tempfile.gettempdir(), _SECRET_MODEL_MARKER + ".task")


def _run_process_fixture(scenario: str) -> int:
    argv = ["--model-asset-path", _PROCESS_FIXTURE_MODEL,
            "--native-fnv-library-path", _PROCESS_FIXTURE_LIBRARY]
    if scenario == "startup-failure":
        return session.main(argv[:2])
    results = {
        "frame-stop": [OBSERVED],
        "clean-eof": [],
        "inference-failure": [RuntimeError(_SECRET_EXCEPTION)],
    }[scenario]
    frames = [_Frame(7, 1000)] if results else []
    backend = _FakeBackend(results)
    with _PipeTransport(b"".join(f.packet() for f in frames)), mock.patch.object(
        session, "import_module", _fake_modules(backend)
    ), mock.patch.object(session, "load_native_fnv1a32", _oracle_loader), mock.patch.object(
        pose_landmarker_runtime, "monotonic", _Clock()
    ):
        return session.main(argv)


class ProcessLevelTest(unittest.TestCase):
    def _spawn(self, scenario: str, control: bytes):
        return subprocess.run(
            [sys.executable, "-B", os.path.abspath(__file__), "--process-fixture", scenario],
            input=control,
            capture_output=True,
            timeout=60,
            cwd=os.path.dirname(os.path.abspath(__file__)),
        )

    def test_frame_stop_exact_lf_bytes(self) -> None:
        frame = _Frame(7, 1000)
        completed = self._spawn("frame-stop", frame.control() + _STOP_LINE)
        self.assertEqual(completed.returncode, 0, completed.stderr)
        self.assertEqual(completed.stderr, b"")
        self.assertNotIn(b"\r", completed.stdout)
        lines = completed.stdout.split(b"\n")
        self.assertEqual(lines[-1], b"")
        self.assertEqual(lines[0] + b"\n", READY_LINE.encode())
        self.assertEqual(lines[2] + b"\n", STOPPING_LINE.encode())
        self.assertEqual(lines[3] + b"\n", STOPPED_EXPLICIT_LINE.encode())
        self.assertEqual(len(lines), 5)
        document = json.loads(lines[1])
        self.assertEqual(document["outcome"], "observed")
        self.assertEqual(document["frameAck"]["checksum"], frame.checksum)

    def test_clean_eof(self) -> None:
        completed = self._spawn("clean-eof", b"")
        self.assertEqual(completed.returncode, 0, completed.stderr)
        self.assertEqual(completed.stdout, (READY_LINE + STOPPED_EOF_LINE).encode())
        self.assertEqual(completed.stderr, b"")

    def test_startup_failure(self) -> None:
        completed = self._spawn("startup-failure", b"")
        self.assertEqual(completed.returncode, 1)
        self.assertEqual(completed.stdout, b"")
        self.assertEqual(
            completed.stderr.replace(b"\r\n", b"\n"),
            _diag_line(Status.STARTUP_FAILED).encode(),
        )

    def test_inference_failure_is_sanitized(self) -> None:
        frame = _Frame(7, 1000)
        completed = self._spawn("inference-failure", frame.control() + frame.control())
        self.assertEqual(completed.returncode, 1)
        self.assertEqual(completed.stdout, READY_LINE.encode())
        self.assertEqual(
            completed.stderr.replace(b"\r\n", b"\n"),
            _diag_line(Status.INFERENCE_FAILED).encode(),
        )
        for secret in (_SECRET_EXCEPTION, _SECRET_MODEL_MARKER):
            self.assertNotIn(secret.encode(), completed.stdout + completed.stderr)


def main(argv: list[str]) -> int:
    global _NATIVE_LIBRARY_PATH
    if len(argv) == 3 and argv[1] == "--process-fixture":
        return _run_process_fixture(argv[2])
    remaining = [argv[0]]
    index = 1
    while index < len(argv):
        if argv[index] == "--native-library":
            if index + 1 >= len(argv):
                sys.stderr.write("--native-library requires a value\n")
                return 2
            _NATIVE_LIBRARY_PATH = argv[index + 1]
            index += 2
            continue
        remaining.append(argv[index])
        index += 1
    program = unittest.main(module=__name__, argv=remaining, exit=False)
    result = program.result
    if not result.wasSuccessful():
        return 1
    if _NATIVE_LIBRARY_PATH is not None:
        native_skips = [
            test for test, _ in result.skipped if isinstance(test, NativeTransportIntegrationTest)
        ]
        if native_skips or result.testsRun == 0:
            sys.stderr.write("native integration tests were skipped\n")
            return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
