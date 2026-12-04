"""Isolated MediaPipe Pose Landmarker helper session entry point (E4a).

v0.16.0 Phase E unit E4a. Dormant: no Native Core route launches this
helper yet (E4b adds the C++ parser, E4c the route factory). It is executed
only by direct qualification.

The session reuses the existing validated transport boundaries unchanged:
``helper_frame_reader`` (control line + LVKF v1 frame), ``helper_frame_rgb``
(BGR24 -> RGB24 with checksum revalidation), and ``helper_native_fnv`` (the
native ``lvk-fnv1a32`` callable). Pose-specific work is delegated to
``pose_landmarker_runtime``, ``pose_landmarker_direction_mapping``, and
``pose_landmarker_result_json``.

Private startup contract (identical to the Face helper):

    --model-asset-path <abs-model> --native-fnv-library-path <abs-library>

The native FNV library is loaded exactly once, before NumPy/MediaPipe are
imported and before READY. The same verified callable is passed explicitly
to frame assembly (through the reader) and to RGB conversion. There is no
pure-Python checksum fallback.

Per valid request the session runs exactly one synchronous inference and
writes exactly one ``poseResult`` line. Any transport, checksum, inference,
malformed-output, composition, or output failure ends the session with one
fixed stderr code; no later request is read and no later result is written.
An ordinary absence of usable parts is a ``noDetection`` or
``partialObserved`` result, never a failure. Nothing is carried between
requests.

Every protocol line is compact ASCII, LF-terminated, and flushed. Model
paths, library paths, frames, landmarks, and exception text are never
written anywhere.
"""

from __future__ import annotations

import re
import sys
from enum import Enum
from importlib import import_module
from typing import Callable

from helper_frame_input import ValidatedHelperFrameInput
from helper_frame_reader import (
    HelperFrameInputReadOutcome,
    HelperFrameInputReadStatus,
    HelperFrameInputReader,
)
from helper_frame_rgb import (
    ValidatedHelperRgb24Frame,
    convert_validated_helper_frame_input_to_rgb24,
)
from helper_native_fnv import load_native_fnv1a32
from pose_landmarker_direction_mapping import (
    PoseDirectionMapping,
    PoseDirectionMappingStatus,
    map_pose_result_to_directions,
)
from pose_landmarker_result_json import (
    PoseFrameAck,
    compose_pose_result_line,
    pose_outcome_for_part_count,
)
from pose_landmarker_runtime import (
    PoseLandmarkerImageApi,
    PoseLandmarkerInferenceOutcome,
    PoseLandmarkerInferenceStatus,
    PoseLandmarkerRuntime,
    PoseLandmarkerRuntimeCloseStatus,
    PoseLandmarkerRuntimeCreationStatus,
    create_pose_landmarker_runtime,
    run_pose_landmarker_inference,
)

# Mirrors kHelperMaxLineBytes; lifecycle lines are far shorter.
_MAX_LINE_CONTENT_BYTES = 2048

READY_LINE = '{"type":"ready","schemaVersion":1,"source":"mediapipe-pose-landmarker"}\n'
STOPPING_LINE = '{"type":"stopping","schemaVersion":1,"reason":"session-stop"}\n'
STOPPED_EXPLICIT_LINE = '{"type":"stopped","schemaVersion":1,"reason":"session-stop"}\n'
STOPPED_EOF_LINE = '{"type":"stopped","schemaVersion":1,"reason":"session-eof"}\n'

_MODEL_ASSET_PATH_FLAG = "--model-asset-path"
_NATIVE_FNV_LIBRARY_PATH_FLAG = "--native-fnv-library-path"
# Windows startup paths must be drive-qualified absolute paths ("C:\" or "C:/").
_WINDOWS_DRIVE_ABSOLUTE_PATH = re.compile(r"[A-Za-z]:[\\/]")


class PoseLandmarkerHelperSessionStatus(Enum):
    STOPPED = "stopped"
    EOF_STOPPED = "eof_stopped"
    STARTUP_FAILED = "startup_failed"
    INPUT_FAILED = "input_failed"
    FRAME_CONVERSION_FAILED = "frame_conversion_failed"
    INFERENCE_FAILED = "inference_failed"
    MALFORMED_RUNTIME_OUTPUT = "malformed_runtime_output"
    COMPOSITION_FAILED = "composition_failed"
    OUTPUT_FAILED = "output_failed"
    CLOSE_FAILED = "close_failed"
    INTERNAL_FAILURE = "internal_failure"


_SUCCESS_STATUSES = (
    PoseLandmarkerHelperSessionStatus.STOPPED,
    PoseLandmarkerHelperSessionStatus.EOF_STOPPED,
)


def _is_valid_startup_path(value: object) -> bool:
    if type(value) is not str or len(value) == 0:
        return False
    if "\0" in value or "\r" in value or "\n" in value:
        return False
    return True


def _is_local_absolute_windows_path(value: str) -> bool:
    """Drive-qualified absolute form only: "C:\\..." or "C:/...".

    Rejects UNC ("\\\\server\\share", "//server/share"), device and NT
    namespaces ("\\\\?\\", "\\\\.\\", "\\??\\"), root-relative ("\\x", "/x"),
    and drive-relative ("C:x") forms.
    """
    return _WINDOWS_DRIVE_ABSOLUTE_PATH.match(value) is not None


def _is_local_absolute_posix_path(value: str) -> bool:
    """A single leading "/". A leading "//" is implementation-defined in
    POSIX (and names a network share on some systems), so it is rejected."""
    return value.startswith("/") and not value.startswith("//")


def _are_valid_session_paths(*paths: object) -> bool:
    """Lexical local-absolute check for both startup paths.

    It touches no filesystem or network, and cannot show that a mapped
    drive, symlink, reparse point, or mounted filesystem is physically
    local. The native FNV loader keeps its own stricter library-path rule.
    """
    is_local_absolute = (
        _is_local_absolute_windows_path
        if sys.platform == "win32"
        else _is_local_absolute_posix_path
    )
    return all(
        _is_valid_startup_path(path) and is_local_absolute(path) for path in paths
    )


def parse_startup_arguments(argv: object) -> tuple[str, str] | None:
    """Accepts exactly the private startup contract, in order, nothing else."""
    if type(argv) is not list or len(argv) != 4:
        return None
    if argv[0] != _MODEL_ASSET_PATH_FLAG or argv[2] != _NATIVE_FNV_LIBRARY_PATH_FLAG:
        return None
    model_asset_path = argv[1]
    native_fnv_library_path = argv[3]
    if not _are_valid_session_paths(model_asset_path, native_fnv_library_path):
        return None
    return model_asset_path, native_fnv_library_path


def _is_valid_protocol_line(line: object) -> bool:
    if type(line) is not str or not line.endswith("\n") or line.count("\n") != 1:
        return False
    content = line[:-1]
    if "\r" in content:
        return False
    try:
        encoded = content.encode("ascii")
    except UnicodeEncodeError:
        return False
    return len(encoded) <= _MAX_LINE_CONTENT_BYTES


def _write_protocol_line(output_stream: object, line: str) -> bool:
    """Writes and flushes one complete line; a short write is a failure."""
    if not _is_valid_protocol_line(line):
        return False
    try:
        written = output_stream.write(line)
        if type(written) is not int or written != len(line):
            return False
        output_stream.flush()
    except (KeyboardInterrupt, SystemExit):
        raise
    except Exception:
        return False
    return True


def _write_stderr_diagnostic(
    error_stream: object, status: PoseLandmarkerHelperSessionStatus
) -> None:
    try:
        error_stream.write(f"[helper] session: failed (code={status.value})\n")
        error_stream.flush()
    except (KeyboardInterrupt, SystemExit):
        raise
    except Exception:
        pass


class _SessionCleanup:
    """Closes the reader and the runtime at most once each.

    Both closes are always attempted, even when the other one fails or
    raises.
    """

    __slots__ = ("_reader", "_runtime", "_done", "_result")

    def __init__(self) -> None:
        self._reader: object | None = None
        self._runtime: PoseLandmarkerRuntime | None = None
        self._done = False
        self._result = True

    def register_reader(self, reader: object) -> None:
        self._reader = reader

    def register_runtime(self, runtime: PoseLandmarkerRuntime) -> None:
        self._runtime = runtime

    def close_all(self) -> bool:
        if self._done:
            return self._result
        self._done = True

        reader_ok = True
        if self._reader is not None:
            try:
                reader_ok = self._reader.close() is True
            except (KeyboardInterrupt, SystemExit):
                raise
            except Exception:
                reader_ok = False

        runtime_ok = True
        if self._runtime is not None:
            try:
                runtime_ok = self._runtime.close() in (
                    PoseLandmarkerRuntimeCloseStatus.CLOSED,
                    PoseLandmarkerRuntimeCloseStatus.NOT_READY,
                )
            except (KeyboardInterrupt, SystemExit):
                raise
            except Exception:
                runtime_ok = False

        self._result = reader_ok and runtime_ok
        return self._result


def _frame_identity_matches(
    frame_input: ValidatedHelperFrameInput, rgb_frame: ValidatedHelperRgb24Frame
) -> bool:
    return (
        rgb_frame.request_id == frame_input.request_id
        and rgb_frame.frame_timestamp_ms == frame_input.frame_timestamp_ms
        and rgb_frame.payload_bytes == frame_input.payload_bytes
        and rgb_frame.payload_bytes == len(frame_input.bgr24_bytes)
        and rgb_frame.source_checksum == frame_input.checksum
        and rgb_frame.width == frame_input.width
        and rgb_frame.height == frame_input.height
    )


def _run_one_frame(
    frame_input: object,
    checksum: Callable[[bytes], int],
    runtime: PoseLandmarkerRuntime,
    image_api: PoseLandmarkerImageApi,
    output_stream: object,
) -> PoseLandmarkerHelperSessionStatus | None:
    """Runs exactly one request. Returns None on success, else a failure."""
    if type(frame_input) is not ValidatedHelperFrameInput:
        return PoseLandmarkerHelperSessionStatus.INPUT_FAILED

    try:
        rgb_frame = convert_validated_helper_frame_input_to_rgb24(frame_input, checksum)
    except (KeyboardInterrupt, SystemExit):
        raise
    except Exception:
        return PoseLandmarkerHelperSessionStatus.FRAME_CONVERSION_FAILED
    if type(rgb_frame) is not ValidatedHelperRgb24Frame:
        return PoseLandmarkerHelperSessionStatus.FRAME_CONVERSION_FAILED
    if not _frame_identity_matches(frame_input, rgb_frame):
        return PoseLandmarkerHelperSessionStatus.FRAME_CONVERSION_FAILED

    # Transport identity comes only from the validated input, never from
    # model output.
    request_id = frame_input.request_id
    frame_timestamp_ms = frame_input.frame_timestamp_ms
    frame_ack = PoseFrameAck(
        sequence=request_id,
        payload_bytes=frame_input.payload_bytes,
        checksum=frame_input.checksum,
    )
    width = rgb_frame.width
    height = rgb_frame.height

    try:
        inference = run_pose_landmarker_inference(rgb_frame, runtime, image_api)
    except (KeyboardInterrupt, SystemExit):
        raise
    except Exception:
        return PoseLandmarkerHelperSessionStatus.INFERENCE_FAILED
    del rgb_frame
    if type(inference) is not PoseLandmarkerInferenceOutcome:
        return PoseLandmarkerHelperSessionStatus.INFERENCE_FAILED
    if inference.status is not PoseLandmarkerInferenceStatus.SUCCESS:
        return PoseLandmarkerHelperSessionStatus.INFERENCE_FAILED

    try:
        mapping = map_pose_result_to_directions(inference.raw_result, width, height)
    except (KeyboardInterrupt, SystemExit):
        raise
    except Exception:
        return PoseLandmarkerHelperSessionStatus.MALFORMED_RUNTIME_OUTPUT
    inference_ms = inference.inference_ms
    del inference
    if type(mapping) is not PoseDirectionMapping:
        return PoseLandmarkerHelperSessionStatus.MALFORMED_RUNTIME_OUTPUT
    if mapping.status is not PoseDirectionMappingStatus.MAPPED:
        return PoseLandmarkerHelperSessionStatus.MALFORMED_RUNTIME_OUTPUT

    outcome = pose_outcome_for_part_count(len(mapping.parts))
    if outcome is None:
        return PoseLandmarkerHelperSessionStatus.COMPOSITION_FAILED
    try:
        line = compose_pose_result_line(
            request_id=request_id,
            frame_timestamp_ms=frame_timestamp_ms,
            outcome=outcome,
            parts=mapping.parts,
            frame_ack=frame_ack,
            inference_ms=inference_ms,
        )
    except (KeyboardInterrupt, SystemExit):
        raise
    except Exception:
        return PoseLandmarkerHelperSessionStatus.COMPOSITION_FAILED
    if line is None or not _is_valid_protocol_line(line):
        return PoseLandmarkerHelperSessionStatus.COMPOSITION_FAILED

    if not _write_protocol_line(output_stream, line):
        return PoseLandmarkerHelperSessionStatus.OUTPUT_FAILED
    return None


def _finish_stop(
    cleanup: _SessionCleanup, output_stream: object, error_stream: object
) -> PoseLandmarkerHelperSessionStatus:
    stopping_ok = _write_protocol_line(output_stream, STOPPING_LINE)
    cleanup_ok = cleanup.close_all()
    if not cleanup_ok:
        status = PoseLandmarkerHelperSessionStatus.CLOSE_FAILED
    elif not stopping_ok:
        status = PoseLandmarkerHelperSessionStatus.OUTPUT_FAILED
    elif not _write_protocol_line(output_stream, STOPPED_EXPLICIT_LINE):
        status = PoseLandmarkerHelperSessionStatus.OUTPUT_FAILED
    else:
        return PoseLandmarkerHelperSessionStatus.STOPPED
    _write_stderr_diagnostic(error_stream, status)
    return status


def _finish_eof(
    cleanup: _SessionCleanup, output_stream: object, error_stream: object
) -> PoseLandmarkerHelperSessionStatus:
    if not cleanup.close_all():
        status = PoseLandmarkerHelperSessionStatus.CLOSE_FAILED
    elif not _write_protocol_line(output_stream, STOPPED_EOF_LINE):
        status = PoseLandmarkerHelperSessionStatus.OUTPUT_FAILED
    else:
        return PoseLandmarkerHelperSessionStatus.EOF_STOPPED
    _write_stderr_diagnostic(error_stream, status)
    return status


def run_pose_landmarker_helper_session(
    model_asset_path: str,
    native_fnv_library_path: str,
    control_stream: object,
    output_stream: object,
    error_stream: object,
    *,
    module_importer: Callable[[str], object] | None = None,
    native_fnv_loader: Callable[[str], Callable[[bytes], int]] | None = None,
) -> PoseLandmarkerHelperSessionStatus:
    """Runs one bounded Pose Landmarker helper session to completion.

    ``module_importer`` and ``native_fnv_loader`` default to this module's
    ``import_module`` and ``load_native_fnv1a32``, resolved at call time.
    """
    if module_importer is None:
        module_importer = import_module
    if native_fnv_loader is None:
        native_fnv_loader = load_native_fnv1a32
    cleanup = _SessionCleanup()
    failed = PoseLandmarkerHelperSessionStatus

    def _fail(status: PoseLandmarkerHelperSessionStatus) -> PoseLandmarkerHelperSessionStatus:
        final_status = status if cleanup.close_all() else failed.CLOSE_FAILED
        _write_stderr_diagnostic(error_stream, final_status)
        return final_status

    def _body() -> PoseLandmarkerHelperSessionStatus:
        # Direct entry applies the same local-absolute rule as main(), before
        # the native load, any import, or runtime initialization.
        if not _are_valid_session_paths(model_asset_path, native_fnv_library_path):
            return _fail(failed.STARTUP_FAILED)
        if not callable(module_importer) or not callable(native_fnv_loader):
            return _fail(failed.STARTUP_FAILED)

        # Exactly one native load + ABI/self-test per session, before any
        # MediaPipe import and before READY. No fallback on failure.
        try:
            checksum = native_fnv_loader(native_fnv_library_path)
        except Exception:
            return _fail(failed.STARTUP_FAILED)
        if not callable(checksum):
            return _fail(failed.STARTUP_FAILED)

        try:
            numpy_module = module_importer("numpy")
            mediapipe_module = module_importer("mediapipe")
        except Exception:
            return _fail(failed.STARTUP_FAILED)

        try:
            image_api = PoseLandmarkerImageApi(
                numpy_frombuffer=numpy_module.frombuffer,
                numpy_uint8=numpy_module.uint8,
                numpy_ascontiguousarray=numpy_module.ascontiguousarray,
                image_constructor=mediapipe_module.Image,
                srgb_image_format=mediapipe_module.ImageFormat.SRGB,
            )
        except Exception:
            return _fail(failed.STARTUP_FAILED)
        if not callable(image_api.numpy_frombuffer) or image_api.numpy_uint8 is None:
            return _fail(failed.STARTUP_FAILED)
        if not callable(image_api.numpy_ascontiguousarray):
            return _fail(failed.STARTUP_FAILED)
        if not callable(image_api.image_constructor) or image_api.srgb_image_format is None:
            return _fail(failed.STARTUP_FAILED)

        try:
            creation = create_pose_landmarker_runtime(model_asset_path, mediapipe_module)
        except Exception:
            return _fail(failed.STARTUP_FAILED)
        if creation.runtime is not None:
            cleanup.register_runtime(creation.runtime)
        if creation.status is not PoseLandmarkerRuntimeCreationStatus.SUCCESS:
            return _fail(failed.STARTUP_FAILED)
        if type(creation.runtime) is not PoseLandmarkerRuntime or not creation.runtime.is_ready:
            return _fail(failed.STARTUP_FAILED)
        runtime = creation.runtime

        try:
            reader = HelperFrameInputReader(control_stream, checksum)
        except Exception:
            return _fail(failed.STARTUP_FAILED)
        cleanup.register_reader(reader)

        if not _write_protocol_line(output_stream, READY_LINE):
            return _fail(failed.STARTUP_FAILED)

        while True:
            try:
                outcome = reader.read_next()
            except (KeyboardInterrupt, SystemExit):
                raise
            except Exception:
                return _fail(failed.INPUT_FAILED)
            if type(outcome) is not HelperFrameInputReadOutcome:
                return _fail(failed.INPUT_FAILED)

            status = outcome.status
            if status is HelperFrameInputReadStatus.FRAME:
                frame_failure = _run_one_frame(
                    outcome.frame_input, checksum, runtime, image_api, output_stream
                )
                if frame_failure is not None:
                    return _fail(frame_failure)
                # Current-request-only ownership: drop this frame before the
                # next blocking read, which would otherwise run while the
                # previous outcome (and its BGR24 payload) is still bound.
                del outcome
                continue
            if status is HelperFrameInputReadStatus.STOP:
                return _finish_stop(cleanup, output_stream, error_stream)
            if status is HelperFrameInputReadStatus.EOF:
                return _finish_eof(cleanup, output_stream, error_stream)
            return _fail(failed.INPUT_FAILED)

    try:
        return _body()
    except (KeyboardInterrupt, SystemExit):
        raise
    except Exception:
        return _fail(failed.INTERNAL_FAILURE)


def _configure_lf_output(stream: object) -> bool:
    """Disables newline translation so every line ends in LF only (Windows)."""
    try:
        stream.reconfigure(newline="\n")
    except (KeyboardInterrupt, SystemExit):
        raise
    except Exception:
        return False
    return True


def main(argv: list[str] | None = None) -> int:
    if argv is None:
        argv = sys.argv[1:]
    startup_arguments = parse_startup_arguments(argv)
    if startup_arguments is None or not _configure_lf_output(sys.stdout):
        _write_stderr_diagnostic(sys.stderr, PoseLandmarkerHelperSessionStatus.STARTUP_FAILED)
        return 1
    model_asset_path, native_fnv_library_path = startup_arguments
    status = run_pose_landmarker_helper_session(
        model_asset_path,
        native_fnv_library_path,
        sys.stdin.buffer,
        sys.stdout,
        sys.stderr,
    )
    return 0 if status in _SUCCESS_STATUSES else 1


if __name__ == "__main__":
    sys.exit(main())
