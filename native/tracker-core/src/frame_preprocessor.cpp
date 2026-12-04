#include "frame_preprocessor.h"

#include <utility>

namespace lvk::tracker {

PreprocessedFrame NoopFramePreprocessor::process(const CameraFrame& frame) {
#if LVK_HAS_OPENCV_IMAGE
  return PreprocessedFrame{
      frame,
      frame.width,
      frame.height,
      frame.image,
      FrameRef{},
  };
#else
  return PreprocessedFrame{
      frame,
      frame.width,
      frame.height,
  };
#endif
}

#if LVK_HAS_OPENCV_IMAGE
namespace {

// Validates the captured cv::Mat against the frame metadata and, only if it
// is eligible, hands a borrowed row view to createCapturedFrame(). Never
// narrows, allocates, or reads pixels before these checks.
CapturedFrameResult createFromCapturedImage(
    const CaptureIdentity& identity, const CameraFrame& capturedFrame) {
  CapturedFrameResult rejected;
  const cv::Mat& image = capturedFrame.image;
  if (image.empty() || image.dims != 2 || image.type() != CV_8UC3 ||
      image.data == nullptr) {
    rejected.status = CapturedFrameStatus::InvalidImage;
    return rejected;
  }
  if (capturedFrame.width <= 0 || capturedFrame.height <= 0 ||
      image.cols != capturedFrame.width ||
      image.rows != capturedFrame.height) {
    rejected.status = CapturedFrameStatus::DimensionMismatch;
    return rejected;
  }

  Bgr24SourceRows source;
  source.data = image.data;
  // Positive int -> std::uint32_t is lossless; createCapturedFrame() applies
  // the LVKF bounds.
  source.width = static_cast<std::uint32_t>(image.cols);
  source.height = static_cast<std::uint32_t>(image.rows);
  // cv::Mat row stride as size_t; createCapturedFrame() validates it before
  // narrowing it for the normalizer.
  source.rowStrideBytes = image.step[0];
  return createCapturedFrame(identity, source);
}

}  // namespace

PreprocessedFrame CapturedFramePreparer::prepare(
    CameraFrame& capturedFrame,
    std::chrono::steady_clock::time_point captureReadDoneAt) {
  CaptureIdentity identity;
  identity.captureReadDoneNs = steadyClockNanoseconds(captureReadDoneAt);
  identity.legacyTimestampMs = capturedFrame.timestampMs;
  const bool hasIdentity = captureSequence_.next(identity.captureSeq);

  CapturedFrameResult result;
  if (hasIdentity) {
    result = createFromCapturedImage(identity, capturedFrame);
  } else {
    result.status = CapturedFrameStatus::MissingIdentity;
  }
  lastStatus_ = result.status;

  // Release the only capture-owned cv::Mat alias before publication, on
  // success and on rejection alike. Every metadata field stays intact for
  // diagnostics and pacing.
  capturedFrame.image.release();

  // Metadata-only copy: neither image field below is ever assigned, so the
  // prepared frame cannot keep the source allocation alive.
  PreprocessedFrame prepared{};
  prepared.cameraFrame.sequenceNumber = capturedFrame.sequenceNumber;
  prepared.cameraFrame.timestampMs = capturedFrame.timestampMs;
  prepared.cameraFrame.width = capturedFrame.width;
  prepared.cameraFrame.height = capturedFrame.height;
  prepared.cameraFrame.nominalFps = capturedFrame.nominalFps;
  prepared.width = capturedFrame.width;
  prepared.height = capturedFrame.height;
  // Publication.
  prepared.capturedFrame = std::move(result.frame);
  return prepared;
}
#endif

}  // namespace lvk::tracker
