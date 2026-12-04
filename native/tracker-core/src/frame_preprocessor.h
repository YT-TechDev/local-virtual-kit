#pragma once

#include "camera_source.h"

#if LVK_HAS_OPENCV_IMAGE
#include "captured_frame.h"

#include <chrono>
#endif

namespace lvk::tracker {

struct PreprocessedFrame {
  CameraFrame cameraFrame;
  int width;
  int height;
#if LVK_HAS_OPENCV_IMAGE
  // Legacy routes only (face-pipeline cascade, noop, synthetic-helper): a
  // shallow cv::Mat alias of the captured image. Always empty on the
  // frame-helper routes, which consume capturedFrame instead.
  cv::Mat image;
  // v0.16.0 Phase E / E1: frame-helper routes only (synthetic-frame-helper,
  // mediapipe-face-landmarker). The immutable normalized frame published by
  // CapturedFramePreparer, or null when this read's image was rejected.
  // Legacy routes leave it null.
  FrameRef capturedFrame;
#endif
};

class FramePreprocessor {
 public:
  virtual ~FramePreprocessor() = default;

  virtual PreprocessedFrame process(const CameraFrame& frame) = 0;
};

// Legacy routes: forwards the captured frame and a shallow image alias
// unchanged, so the cascade detector keeps its grayscale/BGR/BGRA handling.
class NoopFramePreprocessor final : public FramePreprocessor {
 public:
  PreprocessedFrame process(const CameraFrame& frame) override;
};

#if LVK_HAS_OPENCV_IMAGE
// v0.16.0 Phase E / E1: the capture-owned preparation boundary for the
// frame-helper routes (Phase C ADR-C1, original section 7.1). main.cpp
// selects it from the existing --tracking-backend choice; there is no
// separate option and no fallback to the legacy shallow-alias path.
//
// prepare() must be called exactly once per successful CameraSource::
// nextFrame(), with that read's steady-clock completion time. It:
//   1. issues the next process-wide captureSeq (also for rejected images);
//   2. validates the image (non-empty 2-D CV_8UC3, rows/cols equal to the
//      frame metadata, LVKF bounds, stride, 32 MiB) and normalizes it once
//      into a new immutable CapturedFrame (createCapturedFrame);
//   3. releases capturedFrame.image -- the only capture-owned cv::Mat alias --
//      on success and on rejection alike, keeping every metadata field;
//   4. publishes the FrameRef into a metadata-only PreprocessedFrame whose
//      image and cameraFrame.image are never assigned.
// On rejection the result carries a null FrameRef: never a previous frame.
//
// Holds no FrameRef and no cv::Mat between calls; its only state is the
// capture sequence (and the last status).
class CapturedFramePreparer final {
 public:
  CapturedFramePreparer() noexcept = default;
  CapturedFramePreparer(const CapturedFramePreparer&) = delete;
  CapturedFramePreparer& operator=(const CapturedFramePreparer&) = delete;

  PreprocessedFrame prepare(
      CameraFrame& capturedFrame,
      std::chrono::steady_clock::time_point captureReadDoneAt);

#ifdef LVK_CAPTURED_FRAME_TEST_SEAM
  // Test-target-only accessors; compiled out of lvk-tracker-core.
  CapturedFrameStatus testOnlyLastStatus() const noexcept {
    return lastStatus_;
  }
  void testOnlyResumeCaptureSequenceAfter(std::uint64_t lastIssued) noexcept {
    captureSequence_.testOnlyResumeAfter(lastIssued);
  }
#endif

 private:
  CaptureSequence captureSequence_;
  CapturedFrameStatus lastStatus_ = CapturedFrameStatus::MissingIdentity;
};
#endif

}  // namespace lvk::tracker
