#pragma once

#include <chrono>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <vector>

namespace lvk::tracker {

// v0.16.0 Phase E / E1: immutable captured frame (Phase C ADR-C1, original
// section 7.1, R1 section 7.5). Native Core-private; nothing here is
// serialized into MotionFrame, LVKF, logs, or any public output.
//
// The capture loop is the only producer. After each successful capture read
// it validates the image, normalizes it ONCE with the existing
// normalizeBgr24Rows (helper_frame_packet.h) into fresh, tightly packed BGR24
// storage, and publishes it as one immutable CapturedFrame shared through
// FrameRef. The source image is released before publication, so no camera or
// cv::Mat buffer is reachable from a CapturedFrame.
//
// This header is pure: it never includes OpenCV and never names cv::Mat. The
// OpenCV adapter that feeds it lives at the capture-owned preparation
// boundary (CapturedFramePreparer in frame_preprocessor.h).

class CapturedFrame;

// Shared read-only ownership of one immutable captured frame. Consumers only
// ever see `const CapturedFrame`.
using FrameRef = std::shared_ptr<const CapturedFrame>;

// Private identity and timing of ONE successful capture read.
//  - captureSeq: process-wide capture identity, 1-based (0 is never issued).
//    Issued by CaptureSequence; never derived from a helper requestId or a
//    lane/session generation, and never reset by helper recovery.
//  - captureReadDoneNs: Native Core std::chrono::steady_clock nanoseconds,
//    read immediately after CameraSource::nextFrame() returned true. This is
//    the read-completion time, NOT a sensor exposure timestamp. Signed 64-bit,
//    the same domain as the E3 region model.
//  - legacyTimestampMs: the unchanged nominal camera timestamp
//    (CameraFrame::timestampMs). It keeps its existing uses only: the LVKF
//    header, the helper echo, and MotionFrame timestampMs.
struct CaptureIdentity {
  std::uint64_t captureSeq = 0;
  std::int64_t captureReadDoneNs = 0;
  long long legacyTimestampMs = 0;
};

// Process-wide capture sequence, owned by the capture-owned preparation
// boundary. Issues 1, 2, 3, ... -- one value per successful capture read,
// including reads whose image is subsequently rejected. It never wraps: once
// UINT64_MAX has been issued, every later request fails closed (returns false)
// and the caller produces no CapturedFrame. Non-copyable and non-movable, so
// an identity can never be issued twice from a duplicated counter.
class CaptureSequence final {
 public:
  CaptureSequence() noexcept = default;
  CaptureSequence(const CaptureSequence&) = delete;
  CaptureSequence& operator=(const CaptureSequence&) = delete;
  CaptureSequence(CaptureSequence&&) = delete;
  CaptureSequence& operator=(CaptureSequence&&) = delete;

  // Issues the next capture sequence into `captureSeq` and returns true, or
  // returns false (leaving `captureSeq` untouched) once exhausted.
  bool next(std::uint64_t& captureSeq) noexcept;

#ifdef LVK_CAPTURED_FRAME_TEST_SEAM
  // Test-target-only: resumes the sequence as if `lastIssued` had just been
  // issued, so exhaustion is reachable without 2^64 reads. Compiled out of
  // lvk-tracker-core.
  void testOnlyResumeAfter(std::uint64_t lastIssued) noexcept {
    lastIssued_ = lastIssued;
  }
#endif

 private:
  std::uint64_t lastIssued_ = 0;
};

// Native Core steady-clock nanoseconds of `timePoint` (the capture-read
// completion domain). Typed on steady_clock so a wall-clock time cannot be
// passed by mistake.
std::int64_t steadyClockNanoseconds(
    std::chrono::steady_clock::time_point timePoint) noexcept;

// Borrowed, read-only view of caller-owned BGR24 source rows. Only read
// during createCapturedFrame(); never retained. rowStrideBytes keeps the
// caller's wide representation (cv::Mat::step is size_t) and is narrowed to
// the normalizer's std::uint32_t only after it has been validated.
struct Bgr24SourceRows {
  const std::uint8_t* data = nullptr;
  std::uint32_t width = 0;
  std::uint32_t height = 0;
  std::size_t rowStrideBytes = 0;
};

enum class CapturedFrameStatus {
  Ok,
  // No valid capture identity (captureSeq 0, or the sequence is exhausted).
  MissingIdentity,
  // Empty, non-CPU, non-2D, or non-CV_8UC3 source image, or null source data.
  InvalidImage,
  // The image rows/cols do not match the frame metadata.
  DimensionMismatch,
  // Outside the LVKF v1 width/height bounds.
  InvalidDimensions,
  // Source row stride smaller than width * 3.
  StrideTooSmall,
  // Source row stride not representable as the normalizer's std::uint32_t.
  StrideNotRepresentable,
  // width * height * 3 above kFramePacketMaxPayloadBytes (32 MiB).
  PayloadTooLarge,
};

struct CapturedFrameResult {
  CapturedFrameStatus status = CapturedFrameStatus::InvalidImage;
  // Non-null only when status == Ok.
  FrameRef frame;
};

// The only way to construct a CapturedFrame. Validates identity, dimensions
// (LVKF v1 bounds), stride, and the 32 MiB payload limit with overflow-safe
// 64-bit arithmetic BEFORE any narrowing, allocation, or pixel access; then
// normalizes once with normalizeBgr24Rows into fresh storage that is moved
// (not copied) into the new immutable frame. Never retains `source`. On any
// rejection it returns a null frame and allocates nothing.
//
// Allocation failure is not caught: std::bad_alloc propagates exactly as it
// did from the pre-E1 in-backend normalization.
CapturedFrameResult createCapturedFrame(
    const CaptureIdentity& identity, const Bgr24SourceRows& source);

// One immutable, normalized BGR24 frame. Non-copyable and non-movable; held
// only through FrameRef. Metadata and pixels are const after construction,
// and the type offers no writable pixel accessor. Holds no cv::Mat, no camera
// or driver buffer reference, no helper output, and no history.
class CapturedFrame final {
 public:
  ~CapturedFrame();

  CapturedFrame(const CapturedFrame&) = delete;
  CapturedFrame& operator=(const CapturedFrame&) = delete;
  CapturedFrame(CapturedFrame&&) = delete;
  CapturedFrame& operator=(CapturedFrame&&) = delete;

  std::uint64_t captureSeq() const noexcept { return identity_.captureSeq; }
  std::int64_t captureReadDoneNs() const noexcept {
    return identity_.captureReadDoneNs;
  }
  long long legacyTimestampMs() const noexcept {
    return identity_.legacyTimestampMs;
  }
  std::uint32_t width() const noexcept { return width_; }
  std::uint32_t height() const noexcept { return height_; }

  // Read-only, tightly packed BGR24 pixels: exactly width * height * 3 bytes,
  // row stride width * 3. Valid only while a FrameRef to this frame is held;
  // a borrowed pointer (or a FramePixelView built from it) must never outlive
  // that FrameRef or be stored in persistent state.
  const std::uint8_t* pixels() const noexcept { return payload_.data(); }
  std::size_t payloadBytes() const noexcept { return payload_.size(); }

 private:
  friend CapturedFrameResult createCapturedFrame(
      const CaptureIdentity& identity, const Bgr24SourceRows& source);

  CapturedFrame(
      const CaptureIdentity& identity,
      std::uint32_t width,
      std::uint32_t height,
      std::vector<std::uint8_t>&& payload) noexcept;

  const CaptureIdentity identity_;
  const std::uint32_t width_;
  const std::uint32_t height_;
  const std::vector<std::uint8_t> payload_;
};

#ifdef LVK_CAPTURED_FRAME_TEST_SEAM
// Test-target-only lifetime observability for E1 qualification. Compiled only
// into smoke targets that define LVK_CAPTURED_FRAME_TEST_SEAM (never
// lvk-tracker-core): no production telemetry, logging, or persistent counter.
// Single-threaded by contract -- E1 constructs and releases frames only on the
// capture thread.
namespace captured_frame_test_seam {

struct LifetimeCounts {
  std::uint64_t constructed = 0;
  std::uint64_t destroyed = 0;
  std::uint64_t live = 0;
  std::uint64_t peakLive = 0;
};

LifetimeCounts lifetimeCounts() noexcept;
// Resets peakLive to the current live count.
void resetPeakLive() noexcept;

}  // namespace captured_frame_test_seam
#endif

}  // namespace lvk::tracker
