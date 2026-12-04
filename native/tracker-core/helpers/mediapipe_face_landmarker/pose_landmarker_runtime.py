"""One MediaPipe Pose Landmarker runtime and its single-frame inference (E4a).

v0.16.0 Phase E unit E4a. This module owns only:

* construction of exactly one Pose Landmarker runtime from an
  already-imported MediaPipe module surface and an explicit, caller-supplied
  model asset path (no import, download, search, or substitution here);
* the fixed option set: IMAGE running mode, one pose, segmentation-mask
  output disabled, no result callback;
* at-most-once runtime close;
* exactly one synchronous ``detect()`` call per validated RGB24 frame.

It does not interpret the model output (see
``pose_landmarker_direction_mapping``), compose results, read input, write
output, log, retry, buffer, or start threads. It retains no frame, image,
or result: the returned outcome carries one transient raw-result reference
for immediate consumption by the caller.

Unlike the Face inference adapter, every failure here is reported as a
failure: the Pose session never turns a runtime or detection failure into
an ordinary "no detection" observation.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from enum import Enum
from time import monotonic
from typing import Callable

from helper_frame_rgb import ValidatedHelperRgb24Frame

_INT64_MAX = (1 << 63) - 1
_FRAME_MAX_WIDTH = 7680
_FRAME_MAX_HEIGHT = 4320

# Approved E4a option values. The documented MediaPipe defaults are passed
# explicitly so a later library default change cannot alter behavior.
_NUM_POSES = 1
_MIN_POSE_DETECTION_CONFIDENCE = 0.5
_MIN_POSE_PRESENCE_CONFIDENCE = 0.5
_MIN_TRACKING_CONFIDENCE = 0.5
_OUTPUT_SEGMENTATION_MASKS = False


class PoseLandmarkerRuntimeCreationStatus(Enum):
    SUCCESS = "success"
    INVALID_MODEL_ASSET_PATH = "invalid_model_asset_path"
    API_RESOLUTION_FAILED = "api_resolution_failed"
    OPTIONS_CONSTRUCTION_FAILED = "options_construction_failed"
    RUNTIME_INITIALIZATION_FAILED = "runtime_initialization_failed"


class PoseLandmarkerRuntimeCloseStatus(Enum):
    CLOSED = "closed"
    CLOSE_FAILED = "close_failed"
    NOT_READY = "not_ready"


class PoseLandmarkerInferenceStatus(Enum):
    SUCCESS = "success"
    RUNTIME_UNAVAILABLE = "runtime_unavailable"
    INVALID_FRAME = "invalid_frame"
    IMAGE_ADAPTATION_FAILED = "image_adaptation_failed"
    CLOCK_FAILED = "clock_failed"
    DETECTION_FAILED = "detection_failed"


@dataclass(frozen=True)
class PoseLandmarkerImageApi:
    """Minimal NumPy/MediaPipe image surface, resolved once by the session."""

    numpy_frombuffer: Callable[..., object]
    numpy_uint8: object
    numpy_ascontiguousarray: Callable[..., object]
    image_constructor: Callable[..., object]
    srgb_image_format: object


@dataclass(frozen=True)
class PoseLandmarkerInferenceOutcome:
    status: PoseLandmarkerInferenceStatus
    inference_ms: float
    raw_result: object | None = field(repr=False)


def _is_valid_model_asset_path(model_asset_path: object) -> bool:
    if type(model_asset_path) is not str:
        return False
    if len(model_asset_path) == 0:
        return False
    if "\0" in model_asset_path or "\r" in model_asset_path or "\n" in model_asset_path:
        return False
    return True


class PoseLandmarkerRuntime:
    """Owns exactly one Pose Landmarker runtime; closes it at most once."""

    __slots__ = ("_runtime", "_close_status", "_closed")

    def __init__(self, runtime: object) -> None:
        self._runtime = runtime
        self._closed = False
        self._close_status = PoseLandmarkerRuntimeCloseStatus.NOT_READY

    @property
    def is_ready(self) -> bool:
        return not self._closed and self._runtime is not None

    def borrow_ready_runtime(self) -> object | None:
        if self._closed:
            return None
        return self._runtime

    def close(self) -> PoseLandmarkerRuntimeCloseStatus:
        if self._closed:
            return self._close_status
        self._closed = True
        runtime = self._runtime
        self._runtime = None
        if runtime is None:
            self._close_status = PoseLandmarkerRuntimeCloseStatus.NOT_READY
            return self._close_status
        self._close_status = PoseLandmarkerRuntimeCloseStatus.CLOSE_FAILED
        try:
            runtime.close()
        except Exception:
            return self._close_status
        self._close_status = PoseLandmarkerRuntimeCloseStatus.CLOSED
        return self._close_status


@dataclass(frozen=True)
class PoseLandmarkerRuntimeCreation:
    status: PoseLandmarkerRuntimeCreationStatus
    runtime: PoseLandmarkerRuntime | None


def _creation_failed(
    status: PoseLandmarkerRuntimeCreationStatus,
) -> PoseLandmarkerRuntimeCreation:
    return PoseLandmarkerRuntimeCreation(status=status, runtime=None)


def create_pose_landmarker_runtime(
    model_asset_path: str, mediapipe_module: object
) -> PoseLandmarkerRuntimeCreation:
    """Creates exactly one Pose Landmarker runtime, or reports a fixed status.

    The path is passed through unchanged. Exceptions from the MediaPipe
    surface are mapped to fixed statuses and never retained.
    """
    if not _is_valid_model_asset_path(model_asset_path):
        return _creation_failed(PoseLandmarkerRuntimeCreationStatus.INVALID_MODEL_ASSET_PATH)

    try:
        tasks = mediapipe_module.tasks
        base_options_constructor = tasks.BaseOptions
        vision = tasks.vision
        options_constructor = vision.PoseLandmarkerOptions
        image_running_mode = vision.RunningMode.IMAGE
        create_from_options = vision.PoseLandmarker.create_from_options
    except Exception:
        return _creation_failed(PoseLandmarkerRuntimeCreationStatus.API_RESOLUTION_FAILED)

    if not callable(base_options_constructor):
        return _creation_failed(PoseLandmarkerRuntimeCreationStatus.API_RESOLUTION_FAILED)
    if not callable(options_constructor):
        return _creation_failed(PoseLandmarkerRuntimeCreationStatus.API_RESOLUTION_FAILED)
    if image_running_mode is None:
        return _creation_failed(PoseLandmarkerRuntimeCreationStatus.API_RESOLUTION_FAILED)
    if not callable(create_from_options):
        return _creation_failed(PoseLandmarkerRuntimeCreationStatus.API_RESOLUTION_FAILED)

    try:
        base_options = base_options_constructor(model_asset_path=model_asset_path)
        options = options_constructor(
            base_options=base_options,
            running_mode=image_running_mode,
            num_poses=_NUM_POSES,
            min_pose_detection_confidence=_MIN_POSE_DETECTION_CONFIDENCE,
            min_pose_presence_confidence=_MIN_POSE_PRESENCE_CONFIDENCE,
            min_tracking_confidence=_MIN_TRACKING_CONFIDENCE,
            output_segmentation_masks=_OUTPUT_SEGMENTATION_MASKS,
        )
    except Exception:
        return _creation_failed(PoseLandmarkerRuntimeCreationStatus.OPTIONS_CONSTRUCTION_FAILED)

    try:
        runtime = create_from_options(options)
    except Exception:
        return _creation_failed(PoseLandmarkerRuntimeCreationStatus.RUNTIME_INITIALIZATION_FAILED)
    if runtime is None:
        return _creation_failed(PoseLandmarkerRuntimeCreationStatus.RUNTIME_INITIALIZATION_FAILED)

    owner = PoseLandmarkerRuntime(runtime)
    try:
        detect = runtime.detect
        runtime_close = runtime.close
    except Exception:
        owner.close()
        return _creation_failed(PoseLandmarkerRuntimeCreationStatus.RUNTIME_INITIALIZATION_FAILED)
    if not callable(detect) or not callable(runtime_close):
        owner.close()
        return _creation_failed(PoseLandmarkerRuntimeCreationStatus.RUNTIME_INITIALIZATION_FAILED)

    return PoseLandmarkerRuntimeCreation(
        status=PoseLandmarkerRuntimeCreationStatus.SUCCESS, runtime=owner
    )


def _is_valid_image_api(api: object) -> bool:
    if type(api) is not PoseLandmarkerImageApi:
        return False
    if not callable(api.numpy_frombuffer):
        return False
    if api.numpy_uint8 is None:
        return False
    if not callable(api.numpy_ascontiguousarray):
        return False
    if not callable(api.image_constructor):
        return False
    if api.srgb_image_format is None:
        return False
    return True


def _is_valid_frame(frame: object) -> bool:
    if type(frame) is not ValidatedHelperRgb24Frame:
        return False
    if type(frame.request_id) is not int or not (1 <= frame.request_id <= _INT64_MAX):
        return False
    width = frame.width
    height = frame.height
    if type(width) is not int or not (1 <= width <= _FRAME_MAX_WIDTH):
        return False
    if type(height) is not int or not (1 <= height <= _FRAME_MAX_HEIGHT):
        return False
    if type(frame.rgb24_bytes) is not bytes:
        return False
    if len(frame.rgb24_bytes) != width * height * 3:
        return False
    return True


def _failed_inference(
    status: PoseLandmarkerInferenceStatus,
) -> PoseLandmarkerInferenceOutcome:
    return PoseLandmarkerInferenceOutcome(status=status, inference_ms=0.0, raw_result=None)


def run_pose_landmarker_inference(
    frame: ValidatedHelperRgb24Frame,
    runtime: PoseLandmarkerRuntime,
    api: PoseLandmarkerImageApi,
    monotonic_clock: Callable[[], float] | None = None,
) -> PoseLandmarkerInferenceOutcome:
    """Runs exactly one synchronous IMAGE-mode detect() on one frame.

    Returns SUCCESS with the transient raw result, or a fixed failure
    status. An exception from detect() or a None result is a failure, never
    an empty observation. ``monotonic_clock`` defaults to this module's
    ``monotonic``, resolved at call time.
    """
    if monotonic_clock is None:
        monotonic_clock = monotonic
    if not _is_valid_frame(frame):
        return _failed_inference(PoseLandmarkerInferenceStatus.INVALID_FRAME)
    if type(runtime) is not PoseLandmarkerRuntime:
        return _failed_inference(PoseLandmarkerInferenceStatus.RUNTIME_UNAVAILABLE)
    backend = runtime.borrow_ready_runtime()
    if backend is None:
        return _failed_inference(PoseLandmarkerInferenceStatus.RUNTIME_UNAVAILABLE)
    try:
        detect = backend.detect
    except Exception:
        return _failed_inference(PoseLandmarkerInferenceStatus.RUNTIME_UNAVAILABLE)
    if not callable(detect):
        return _failed_inference(PoseLandmarkerInferenceStatus.RUNTIME_UNAVAILABLE)
    if not _is_valid_image_api(api):
        return _failed_inference(PoseLandmarkerInferenceStatus.IMAGE_ADAPTATION_FAILED)
    if not callable(monotonic_clock):
        return _failed_inference(PoseLandmarkerInferenceStatus.CLOCK_FAILED)

    width = frame.width
    height = frame.height
    try:
        flat = api.numpy_frombuffer(frame.rgb24_bytes, dtype=api.numpy_uint8)
        shaped = flat.reshape((height, width, 3))
        contiguous = api.numpy_ascontiguousarray(shaped, dtype=api.numpy_uint8)
        if contiguous.shape != (height, width, 3):
            return _failed_inference(PoseLandmarkerInferenceStatus.IMAGE_ADAPTATION_FAILED)
        if contiguous.dtype != api.numpy_uint8:
            return _failed_inference(PoseLandmarkerInferenceStatus.IMAGE_ADAPTATION_FAILED)
        if contiguous.flags.c_contiguous is not True:
            return _failed_inference(PoseLandmarkerInferenceStatus.IMAGE_ADAPTATION_FAILED)
        image = api.image_constructor(image_format=api.srgb_image_format, data=contiguous)
    except Exception:
        return _failed_inference(PoseLandmarkerInferenceStatus.IMAGE_ADAPTATION_FAILED)
    if image is None:
        return _failed_inference(PoseLandmarkerInferenceStatus.IMAGE_ADAPTATION_FAILED)

    try:
        start_seconds = monotonic_clock()
    except Exception:
        return _failed_inference(PoseLandmarkerInferenceStatus.CLOCK_FAILED)
    if type(start_seconds) is not float or not math.isfinite(start_seconds):
        return _failed_inference(PoseLandmarkerInferenceStatus.CLOCK_FAILED)

    try:
        raw_result = detect(image)
    except Exception:
        return _failed_inference(PoseLandmarkerInferenceStatus.DETECTION_FAILED)
    if raw_result is None:
        return _failed_inference(PoseLandmarkerInferenceStatus.DETECTION_FAILED)

    try:
        end_seconds = monotonic_clock()
    except Exception:
        return _failed_inference(PoseLandmarkerInferenceStatus.CLOCK_FAILED)
    if type(end_seconds) is not float or not math.isfinite(end_seconds):
        return _failed_inference(PoseLandmarkerInferenceStatus.CLOCK_FAILED)
    elapsed_ms = (end_seconds - start_seconds) * 1000.0
    if not math.isfinite(elapsed_ms) or elapsed_ms < 0.0:
        return _failed_inference(PoseLandmarkerInferenceStatus.CLOCK_FAILED)

    return PoseLandmarkerInferenceOutcome(
        status=PoseLandmarkerInferenceStatus.SUCCESS,
        inference_ms=elapsed_ms,
        raw_result=raw_result,
    )
