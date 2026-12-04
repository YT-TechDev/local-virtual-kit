#include "captured_frame.h"

#include "helper_frame_packet.h"

#include <limits>
#include <utility>

namespace lvk::tracker {

#ifdef LVK_CAPTURED_FRAME_TEST_SEAM
namespace {

// Test seam state (single-threaded by contract; see captured_frame.h).
captured_frame_test_seam::LifetimeCounts gLifetimeCounts;

}  // namespace

namespace captured_frame_test_seam {

LifetimeCounts lifetimeCounts() noexcept { return gLifetimeCounts; }

void resetPeakLive() noexcept { gLifetimeCounts.peakLive = gLifetimeCounts.live; }

}  // namespace captured_frame_test_seam
#endif

bool CaptureSequence::next(std::uint64_t& captureSeq) noexcept {
  if (lastIssued_ == std::numeric_limits<std::uint64_t>::max()) {
    return false;
  }
  ++lastIssued_;
  captureSeq = lastIssued_;
  return true;
}

std::int64_t steadyClockNanoseconds(
    std::chrono::steady_clock::time_point timePoint) noexcept {
  return static_cast<std::int64_t>(
      std::chrono::duration_cast<std::chrono::nanoseconds>(
          timePoint.time_since_epoch())
          .count());
}

CapturedFrame::CapturedFrame(
    const CaptureIdentity& identity,
    std::uint32_t width,
    std::uint32_t height,
    std::vector<std::uint8_t>&& payload) noexcept
    : identity_(identity),
      width_(width),
      height_(height),
      payload_(std::move(payload)) {
#ifdef LVK_CAPTURED_FRAME_TEST_SEAM
  ++gLifetimeCounts.constructed;
  ++gLifetimeCounts.live;
  if (gLifetimeCounts.live > gLifetimeCounts.peakLive) {
    gLifetimeCounts.peakLive = gLifetimeCounts.live;
  }
#endif
}

CapturedFrame::~CapturedFrame() {
#ifdef LVK_CAPTURED_FRAME_TEST_SEAM
  ++gLifetimeCounts.destroyed;
  --gLifetimeCounts.live;
#endif
}

CapturedFrameResult createCapturedFrame(
    const CaptureIdentity& identity, const Bgr24SourceRows& source) {
  CapturedFrameResult result;

  if (identity.captureSeq == 0) {
    result.status = CapturedFrameStatus::MissingIdentity;
    return result;
  }
  if (source.data == nullptr) {
    result.status = CapturedFrameStatus::InvalidImage;
    return result;
  }
  if (source.width < kFramePacketMinWidth ||
      source.width > kFramePacketMaxWidth ||
      source.height < kFramePacketMinHeight ||
      source.height > kFramePacketMaxHeight) {
    result.status = CapturedFrameStatus::InvalidDimensions;
    return result;
  }

  // 64-bit arithmetic: width <= 7680 and height <= 4320, so neither product
  // can wrap, and every check runs before narrowing or allocation.
  const std::uint64_t packedRowBytes =
      static_cast<std::uint64_t>(source.width) * 3ull;
  const std::uint64_t packedPayloadBytes =
      packedRowBytes * static_cast<std::uint64_t>(source.height);
  if (static_cast<std::uint64_t>(source.rowStrideBytes) < packedRowBytes) {
    result.status = CapturedFrameStatus::StrideTooSmall;
    return result;
  }
  if (static_cast<std::uint64_t>(source.rowStrideBytes) >
      static_cast<std::uint64_t>(std::numeric_limits<std::uint32_t>::max())) {
    result.status = CapturedFrameStatus::StrideNotRepresentable;
    return result;
  }
  if (packedPayloadBytes > kFramePacketMaxPayloadBytes) {
    result.status = CapturedFrameStatus::PayloadTooLarge;
    return result;
  }

  // The single normalization of this frame: the existing row-copy
  // implementation, into fresh storage owned only by this call until it is
  // moved into the immutable frame below.
  std::vector<std::uint8_t> payload;
  const FrameNormalizeStatus normalizeStatus = normalizeBgr24Rows(
      source.data, source.width, source.height,
      static_cast<std::uint32_t>(source.rowStrideBytes), payload);
  if (normalizeStatus != FrameNormalizeStatus::Ok ||
      static_cast<std::uint64_t>(payload.size()) != packedPayloadBytes) {
    // Unreachable after the checks above; kept fail-closed rather than
    // trusting the caller.
    result.status = CapturedFrameStatus::InvalidDimensions;
    return result;
  }

  result.frame = FrameRef(
      new CapturedFrame(identity, source.width, source.height,
                        std::move(payload)));
  result.status = CapturedFrameStatus::Ok;
  return result;
}

}  // namespace lvk::tracker
