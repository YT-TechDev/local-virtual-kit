"""Standard-library fake-based tests for pose_landmarker_runtime.py (E4a).

Run directly: python -B test_pose_landmarker_runtime.py

Uses fake MediaPipe/NumPy surfaces only: no real MediaPipe, NumPy, model,
camera, or network.
"""

from __future__ import annotations

import math
import types
import unittest

from helper_frame_rgb import ValidatedHelperRgb24Frame
from pose_landmarker_runtime import (
    PoseLandmarkerImageApi,
    PoseLandmarkerInferenceStatus,
    PoseLandmarkerRuntime,
    PoseLandmarkerRuntimeCloseStatus,
    PoseLandmarkerRuntimeCreationStatus,
    create_pose_landmarker_runtime,
    run_pose_landmarker_inference,
)

_SECRET = "very-secret-runtime-text-51d0e"


class _FakeBackend:
    def __init__(self, detect=None, close_error=None):
        self.detect_calls = []
        self.close_calls = 0
        self._detect = detect
        self._close_error = close_error

    def detect(self, image):
        self.detect_calls.append(image)
        if self._detect is not None:
            return self._detect(image)
        return types.SimpleNamespace(pose_landmarks=[], segmentation_masks=None)

    def close(self):
        self.close_calls += 1
        if self._close_error is not None:
            raise self._close_error


def _fake_mediapipe(backend=None, *, create_error=None, records=None):
    records = records if records is not None else {}

    def base_options(**kwargs):
        records["base_options"] = kwargs
        return ("base", kwargs)

    def options(**kwargs):
        records["options"] = kwargs
        return ("options", kwargs)

    def create_from_options(value):
        records["create"] = value
        if create_error is not None:
            raise create_error
        return backend if backend is not None else _FakeBackend()

    image_mode = object()
    records["image_mode"] = image_mode
    vision = types.SimpleNamespace(
        PoseLandmarkerOptions=options,
        RunningMode=types.SimpleNamespace(IMAGE=image_mode),
        PoseLandmarker=types.SimpleNamespace(create_from_options=create_from_options),
    )
    return types.SimpleNamespace(tasks=types.SimpleNamespace(BaseOptions=base_options, vision=vision))


class _FakeArray:
    def __init__(self, shape, dtype, data=None):
        self.shape = shape
        self.dtype = dtype
        self.flags = types.SimpleNamespace(c_contiguous=True)
        self.data = data

    def reshape(self, shape):
        return _FakeArray(shape, self.dtype, self.data)


def _image_api(records=None):
    records = records if records is not None else {}
    uint8 = object()

    def frombuffer(data, dtype):
        records["frombuffer"] = data
        return _FakeArray((len(data),), dtype, data)

    def ascontiguousarray(array, dtype):
        return _FakeArray(array.shape, dtype, array.data)

    def image(*, image_format, data):
        records["image"] = (image_format, data)
        return ("image", data)

    return PoseLandmarkerImageApi(
        numpy_frombuffer=frombuffer,
        numpy_uint8=uint8,
        numpy_ascontiguousarray=ascontiguousarray,
        image_constructor=image,
        srgb_image_format="SRGB",
    )


def _rgb_frame(width=2, height=2):
    payload = bytes(range(width * height * 3))
    return ValidatedHelperRgb24Frame(
        request_id=7,
        frame_timestamp_ms=1000,
        width=width,
        height=height,
        row_stride_bytes=width * 3,
        payload_bytes=len(payload),
        rgb24_bytes=payload,
        source_checksum=1,
    )


def _runtime(backend=None):
    creation = create_pose_landmarker_runtime("/abs/model.task", _fake_mediapipe(backend))
    assert creation.status is PoseLandmarkerRuntimeCreationStatus.SUCCESS
    return creation.runtime


class _Clock:
    def __init__(self, *samples):
        self._samples = list(samples)

    def __call__(self):
        value = self._samples.pop(0)
        if isinstance(value, BaseException):
            raise value
        return value


class RuntimeCreationTest(unittest.TestCase):
    def test_fixed_image_mode_one_pose_no_masks_no_callback(self) -> None:
        records = {}
        creation = create_pose_landmarker_runtime(
            "/abs/model.task", _fake_mediapipe(records=records)
        )
        self.assertIs(creation.status, PoseLandmarkerRuntimeCreationStatus.SUCCESS)
        self.assertEqual(records["base_options"], {"model_asset_path": "/abs/model.task"})
        options = records["options"]
        self.assertIs(options["running_mode"], records["image_mode"])
        self.assertEqual(options["num_poses"], 1)
        self.assertIs(options["output_segmentation_masks"], False)
        self.assertNotIn("result_callback", options)
        self.assertEqual(
            (
                options["min_pose_detection_confidence"],
                options["min_pose_presence_confidence"],
                options["min_tracking_confidence"],
            ),
            (0.5, 0.5, 0.5),
        )
        self.assertEqual(set(options), {
            "base_options", "running_mode", "num_poses", "min_pose_detection_confidence",
            "min_pose_presence_confidence", "min_tracking_confidence",
            "output_segmentation_masks"})

    def test_a05_creation_failures_return_fixed_statuses(self) -> None:
        broken_api = types.SimpleNamespace(tasks=types.SimpleNamespace())
        cases = {
            "empty-path": ("", _fake_mediapipe(), PoseLandmarkerRuntimeCreationStatus.INVALID_MODEL_ASSET_PATH),
            "bytes-path": (b"/abs", _fake_mediapipe(), PoseLandmarkerRuntimeCreationStatus.INVALID_MODEL_ASSET_PATH),
            "newline-path": ("/abs\n", _fake_mediapipe(), PoseLandmarkerRuntimeCreationStatus.INVALID_MODEL_ASSET_PATH),
            "api-missing": ("/abs", broken_api, PoseLandmarkerRuntimeCreationStatus.API_RESOLUTION_FAILED),
            "init-raises": (
                "/abs",
                _fake_mediapipe(create_error=RuntimeError(_SECRET)),
                PoseLandmarkerRuntimeCreationStatus.RUNTIME_INITIALIZATION_FAILED,
            ),
        }
        for label, (path, module, expected) in cases.items():
            with self.subTest(label):
                creation = create_pose_landmarker_runtime(path, module)
                self.assertIs(creation.status, expected)
                self.assertIsNone(creation.runtime)

    def test_a05_options_constructor_failure(self) -> None:
        module = _fake_mediapipe()

        def failing(**kwargs):
            raise ValueError(_SECRET)

        module.tasks.vision.PoseLandmarkerOptions = failing
        creation = create_pose_landmarker_runtime("/abs", module)
        self.assertIs(creation.status, PoseLandmarkerRuntimeCreationStatus.OPTIONS_CONSTRUCTION_FAILED)

    def test_a05_runtime_without_detect_is_closed_and_rejected(self) -> None:
        backend = types.SimpleNamespace(close_calls=0)

        def close():
            backend.close_calls += 1

        backend.close = close
        creation = create_pose_landmarker_runtime("/abs", _fake_mediapipe(backend))
        self.assertIs(creation.status, PoseLandmarkerRuntimeCreationStatus.RUNTIME_INITIALIZATION_FAILED)
        self.assertEqual(backend.close_calls, 1)


class RuntimeCloseTest(unittest.TestCase):
    def test_close_at_most_once(self) -> None:
        backend = _FakeBackend()
        runtime = _runtime(backend)
        self.assertTrue(runtime.is_ready)
        self.assertIs(runtime.close(), PoseLandmarkerRuntimeCloseStatus.CLOSED)
        self.assertIs(runtime.close(), PoseLandmarkerRuntimeCloseStatus.CLOSED)
        self.assertEqual(backend.close_calls, 1)
        self.assertFalse(runtime.is_ready)
        self.assertIsNone(runtime.borrow_ready_runtime())

    def test_close_failure_is_reported_once(self) -> None:
        backend = _FakeBackend(close_error=RuntimeError(_SECRET))
        runtime = _runtime(backend)
        self.assertIs(runtime.close(), PoseLandmarkerRuntimeCloseStatus.CLOSE_FAILED)
        self.assertIs(runtime.close(), PoseLandmarkerRuntimeCloseStatus.CLOSE_FAILED)
        self.assertEqual(backend.close_calls, 1)


class InferenceTest(unittest.TestCase):
    def test_exactly_one_detect_per_frame_with_rgb_bytes(self) -> None:
        backend = _FakeBackend()
        records = {}
        frame = _rgb_frame(3, 2)
        outcome = run_pose_landmarker_inference(
            frame, _runtime(backend), _image_api(records), _Clock(1.0, 1.0625)
        )
        self.assertIs(outcome.status, PoseLandmarkerInferenceStatus.SUCCESS)
        self.assertEqual(len(backend.detect_calls), 1)
        self.assertIs(records["frombuffer"], frame.rgb24_bytes)
        self.assertEqual(records["image"][0], "SRGB")
        self.assertEqual(records["image"][1].shape, (2, 3, 3))
        self.assertEqual(outcome.inference_ms, 62.5)
        self.assertIsNotNone(outcome.raw_result)

    def test_failures_are_failures_never_empty_observations(self) -> None:
        def raising(image):
            raise RuntimeError(_SECRET)

        closed = _runtime()
        closed.close()
        cases = {
            "detect-raises": (
                _runtime(_FakeBackend(detect=raising)), _image_api(), _Clock(1.0, 2.0),
                PoseLandmarkerInferenceStatus.DETECTION_FAILED),
            "detect-returns-none": (
                _runtime(_FakeBackend(detect=lambda image: None)), _image_api(), _Clock(1.0, 2.0),
                PoseLandmarkerInferenceStatus.DETECTION_FAILED),
            "runtime-closed": (closed, _image_api(), _Clock(1.0, 2.0),
                               PoseLandmarkerInferenceStatus.RUNTIME_UNAVAILABLE),
            "runtime-wrong-type": (object(), _image_api(), _Clock(1.0, 2.0),
                                   PoseLandmarkerInferenceStatus.RUNTIME_UNAVAILABLE),
            "image-api-wrong-type": (_runtime(), object(), _Clock(1.0, 2.0),
                                     PoseLandmarkerInferenceStatus.IMAGE_ADAPTATION_FAILED),
            "clock-nan": (_runtime(), _image_api(), _Clock(math.nan, 2.0),
                          PoseLandmarkerInferenceStatus.CLOCK_FAILED),
            "clock-backwards": (_runtime(), _image_api(), _Clock(2.0, 1.0),
                                PoseLandmarkerInferenceStatus.CLOCK_FAILED),
            "clock-raises": (_runtime(), _image_api(), _Clock(1.0, RuntimeError(_SECRET)),
                             PoseLandmarkerInferenceStatus.CLOCK_FAILED),
        }
        for label, (runtime, api, clock, expected) in cases.items():
            with self.subTest(label):
                outcome = run_pose_landmarker_inference(_rgb_frame(), runtime, api, clock)
                self.assertIs(outcome.status, expected)
                self.assertIsNone(outcome.raw_result)
                self.assertNotIn(_SECRET, repr(outcome))

    def test_image_adaptation_failure(self) -> None:
        api = _image_api()

        def image(**kwargs):
            raise RuntimeError(_SECRET)

        api = PoseLandmarkerImageApi(
            numpy_frombuffer=api.numpy_frombuffer,
            numpy_uint8=api.numpy_uint8,
            numpy_ascontiguousarray=api.numpy_ascontiguousarray,
            image_constructor=image,
            srgb_image_format="SRGB",
        )
        backend = _FakeBackend()
        outcome = run_pose_landmarker_inference(_rgb_frame(), _runtime(backend), api)
        self.assertIs(outcome.status, PoseLandmarkerInferenceStatus.IMAGE_ADAPTATION_FAILED)
        self.assertEqual(backend.detect_calls, [])

    def test_invalid_frame_is_rejected_before_detect(self) -> None:
        backend = _FakeBackend()
        frame = _rgb_frame()
        bad = ValidatedHelperRgb24Frame(
            request_id=frame.request_id,
            frame_timestamp_ms=frame.frame_timestamp_ms,
            width=frame.width,
            height=frame.height,
            row_stride_bytes=frame.row_stride_bytes,
            payload_bytes=frame.payload_bytes,
            rgb24_bytes=frame.rgb24_bytes[:-1],
            source_checksum=frame.source_checksum,
        )
        for candidate in (bad, object()):
            outcome = run_pose_landmarker_inference(candidate, _runtime(backend), _image_api())
            self.assertIs(outcome.status, PoseLandmarkerInferenceStatus.INVALID_FRAME)
        self.assertEqual(backend.detect_calls, [])

    def test_runtime_type_is_exact(self) -> None:
        class _Sub(PoseLandmarkerRuntime):
            pass

        outcome = run_pose_landmarker_inference(_rgb_frame(), _Sub(_FakeBackend()), _image_api())
        self.assertIs(outcome.status, PoseLandmarkerInferenceStatus.RUNTIME_UNAVAILABLE)


if __name__ == "__main__":
    unittest.main()
