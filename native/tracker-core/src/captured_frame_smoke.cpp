// v0.16.0 Phase E / E1: pure immutable captured-frame qualification smoke.
//
// Deterministic and standard-library only: synthetic in-memory buffers, no
// OpenCV, no camera, no helper process, no clock reads (captureReadDone values
// are injected), and no MotionFrame output. It drives the production
// captured_frame.cpp (createCapturedFrame, CaptureSequence,
// steadyClockNanoseconds) and the production normalizeBgr24Rows it reuses.
// Expected bytes come from the index formula below, not from a second
// normalization routine.
//
// Built with LVK_CAPTURED_FRAME_TEST_SEAM so the test-only lifetime counters
// are available; lvk-tracker-core never defines it.

#include "captured_frame.h"
#include "helper_frame_packet.h"

#include <chrono>
#include <cstddef>
#include <cstdint>
#include <iostream>
#include <limits>
#include <memory>
#include <string>
#include <type_traits>
#include <utility>
#include <vector>

namespace {

using lvk::tracker::Bgr24SourceRows;
using lvk::tracker::CapturedFrame;
using lvk::tracker::CapturedFrameResult;
using lvk::tracker::CapturedFrameStatus;
using lvk::tracker::CaptureIdentity;
using lvk::tracker::CaptureSequence;
using lvk::tracker::createCapturedFrame;
using lvk::tracker::FrameRef;
namespace seam = lvk::tracker::captured_frame_test_seam;

// --- compile-time ownership contract ----------------------------------------

static_assert(std::is_same_v<FrameRef, std::shared_ptr<const CapturedFrame>>,
              "FrameRef must be shared read-only ownership");
static_assert(!std::is_copy_constructible_v<CapturedFrame>,
              "CapturedFrame must be non-copyable");
static_assert(!std::is_copy_assignable_v<CapturedFrame>,
              "CapturedFrame must be non-copy-assignable");
static_assert(!std::is_move_constructible_v<CapturedFrame>,
              "CapturedFrame must be non-movable");
static_assert(!std::is_move_assignable_v<CapturedFrame>,
              "CapturedFrame must be non-move-assignable");
static_assert(!std::is_default_constructible_v<CapturedFrame>,
              "CapturedFrame must have no default construction");
static_assert(
    !std::is_constructible_v<CapturedFrame, const CaptureIdentity&,
                             std::uint32_t, std::uint32_t,
                             std::vector<std::uint8_t>&&>,
    "CapturedFrame construction must be private (createCapturedFrame only)");
static_assert(
    std::is_same_v<decltype(std::declval<CapturedFrame&>().pixels()),
                   const std::uint8_t*>,
    "pixels() must be read-only even on a non-const object");
static_assert(
    std::is_same_v<decltype(std::declval<const CapturedFrame&>().pixels()),
                   const std::uint8_t*>,
    "pixels() must be read-only");
static_assert(!std::is_copy_constructible_v<CaptureSequence> &&
                  !std::is_move_constructible_v<CaptureSequence> &&
                  !std::is_copy_assignable_v<CaptureSequence> &&
                  !std::is_move_assignable_v<CaptureSequence>,
              "CaptureSequence must not be duplicable");
static_assert(std::is_same_v<decltype(std::declval<const CapturedFrame&>()
                                          .captureReadDoneNs()),
                             std::int64_t>,
              "captureReadDoneNs must stay in the signed 64-bit ns domain");
static_assert(
    std::is_same_v<decltype(std::declval<const CapturedFrame&>().captureSeq()),
                   std::uint64_t>,
    "captureSeq must be uint64");

// --- reporting ---------------------------------------------------------------

int gChecks = 0;
int gFailures = 0;

void expect(bool condition, const std::string& what) {
  ++gChecks;
  if (!condition) {
    ++gFailures;
    std::cerr << "[captured-frame-smoke] FAILED: " << what << "\n";
  }
}

// --- synthetic fixtures ------------------------------------------------------

constexpr std::uint8_t kPaddingByte = 0xA5;

std::uint8_t patternByte(std::uint32_t x, std::uint32_t y, std::uint32_t c,
                         std::uint32_t seed) {
  return static_cast<std::uint8_t>((x * 7u + y * 13u + c * 31u + seed * 101u +
                                    ((x * y) >> 3)) &
                                   0xFFu);
}

// A heap-owned, possibly row-padded BGR24 source buffer. Padding bytes carry
// a sentinel so a normalization that copied them would be caught.
struct SourceImage {
  std::uint32_t width = 0;
  std::uint32_t height = 0;
  std::size_t stride = 0;
  std::vector<std::uint8_t> bytes;
};

SourceImage makeSource(std::uint32_t width, std::uint32_t height,
                       std::size_t stride, std::uint32_t seed) {
  SourceImage image;
  image.width = width;
  image.height = height;
  image.stride = stride;
  image.bytes.assign(stride * height, kPaddingByte);
  for (std::uint32_t y = 0; y < height; ++y) {
    for (std::uint32_t x = 0; x < width; ++x) {
      for (std::uint32_t c = 0; c < 3; ++c) {
        image.bytes[y * stride + x * 3u + c] = patternByte(x, y, c, seed);
      }
    }
  }
  return image;
}

Bgr24SourceRows rowsOf(const SourceImage& image) {
  Bgr24SourceRows rows;
  rows.data = image.bytes.data();
  rows.width = image.width;
  rows.height = image.height;
  rows.rowStrideBytes = image.stride;
  return rows;
}

CaptureIdentity identityOf(std::uint64_t seq, std::int64_t readDoneNs,
                           long long legacyMs) {
  CaptureIdentity identity;
  identity.captureSeq = seq;
  identity.captureReadDoneNs = readDoneNs;
  identity.legacyTimestampMs = legacyMs;
  return identity;
}

// Compares the frame's packed bytes with the index-formula expectation.
bool matchesPattern(const CapturedFrame& frame, std::uint32_t seed) {
  if (frame.payloadBytes() !=
      static_cast<std::size_t>(frame.width()) * frame.height() * 3u) {
    return false;
  }
  const std::uint8_t* pixels = frame.pixels();
  for (std::uint32_t y = 0; y < frame.height(); ++y) {
    for (std::uint32_t x = 0; x < frame.width(); ++x) {
      for (std::uint32_t c = 0; c < 3; ++c) {
        const std::size_t index =
            (static_cast<std::size_t>(y) * frame.width() + x) * 3u + c;
        if (pixels[index] != patternByte(x, y, c, seed)) {
          return false;
        }
      }
    }
  }
  return true;
}

std::uint64_t liveFrames() { return seam::lifetimeCounts().live; }

// --- tests -------------------------------------------------------------------

void testMetadataAndContiguous() {
  const SourceImage source = makeSource(7, 5, 7 * 3, 1);
  const CapturedFrameResult result =
      createCapturedFrame(identityOf(42, -123456789, 3333), rowsOf(source));
  expect(result.status == CapturedFrameStatus::Ok, "contiguous: status Ok");
  expect(result.frame != nullptr, "contiguous: frame published");
  if (!result.frame) {
    return;
  }
  const CapturedFrame& frame = *result.frame;
  expect(frame.captureSeq() == 42, "metadata: captureSeq preserved");
  expect(frame.captureReadDoneNs() == -123456789,
         "metadata: signed captureReadDoneNs preserved exactly");
  expect(frame.legacyTimestampMs() == 3333,
         "metadata: legacy timestamp preserved unchanged");
  expect(frame.width() == 7 && frame.height() == 5,
         "metadata: dimensions preserved");
  expect(frame.payloadBytes() == 7u * 5u * 3u,
         "contiguous: payload is exactly width*height*3");
  expect(matchesPattern(frame, 1), "contiguous: bytes equal the source");
  expect(frame.pixels() != source.bytes.data(),
         "contiguous: normalized storage is a fresh buffer, not the source");
}

void testStridedAndPaddingExcluded() {
  struct Case {
    std::uint32_t width;
    std::uint32_t height;
    std::size_t padding;
  };
  const Case cases[] = {
      {1, 1, 1}, {2, 2, 2}, {4, 3, 5}, {33, 17, 13}, {64, 48, 64}, {640, 4, 7},
  };
  std::uint32_t seed = 0;
  for (const Case& c : cases) {
    const SourceImage source =
        makeSource(c.width, c.height, c.width * 3u + c.padding, seed % 4u);
    const CapturedFrameResult result =
        createCapturedFrame(identityOf(1, 0, 0), rowsOf(source));
    const std::string label = "strided " + std::to_string(c.width) + "x" +
                              std::to_string(c.height) + "+" +
                              std::to_string(c.padding);
    expect(result.status == CapturedFrameStatus::Ok, label + ": status Ok");
    if (result.frame) {
      expect(result.frame->payloadBytes() ==
                 static_cast<std::size_t>(c.width) * c.height * 3u,
             label + ": packed length excludes padding");
      // Every byte is compared with the index formula, so any copied
      // padding sentinel or misplaced row fails here.
      expect(matchesPattern(*result.frame, seed % 4u),
             label + ": rows copied in order without padding");
    }
    ++seed;
  }
}

void testSourceIndependence() {
  auto source = std::make_unique<SourceImage>(makeSource(9, 4, 9 * 3 + 3, 2));
  const CapturedFrameResult result =
      createCapturedFrame(identityOf(5, 10, 20), rowsOf(*source));
  expect(result.frame != nullptr, "independence: frame published");
  if (!result.frame) {
    return;
  }
  // Mutating every source byte after preparation must not change the frame.
  for (std::uint8_t& byte : source->bytes) {
    byte = static_cast<std::uint8_t>(byte ^ 0xFFu);
  }
  expect(matchesPattern(*result.frame, 2),
         "independence: source mutation after preparation is invisible");
  // Releasing the source storage must not invalidate the frame.
  source.reset();
  expect(matchesPattern(*result.frame, 2),
         "independence: source release does not invalidate the frame");
}

void testNoAliasingBetweenFrames() {
  const SourceImage sourceA = makeSource(16, 8, 16 * 3, 0);
  const SourceImage sourceB = makeSource(16, 8, 16 * 3, 3);
  const CapturedFrameResult a =
      createCapturedFrame(identityOf(1, 0, 0), rowsOf(sourceA));
  const CapturedFrameResult b =
      createCapturedFrame(identityOf(2, 0, 0), rowsOf(sourceB));
  expect(a.frame && b.frame, "aliasing: both frames published");
  if (!a.frame || !b.frame) {
    return;
  }
  expect(a.frame.get() != b.frame.get(), "aliasing: distinct frame objects");
  expect(a.frame->pixels() != b.frame->pixels(),
         "aliasing: distinct normalized storage");
  expect(matchesPattern(*a.frame, 0),
         "aliasing: preparing a later frame never alters an earlier one");
  expect(matchesPattern(*b.frame, 3), "aliasing: later frame correct");
}

void testRejections() {
  const std::uint64_t constructedBefore = seam::lifetimeCounts().constructed;
  const SourceImage valid = makeSource(4, 3, 12, 0);

  struct Rejection {
    const char* label;
    CaptureIdentity identity;
    Bgr24SourceRows rows;
    CapturedFrameStatus expected;
  };
  Bgr24SourceRows nullData = rowsOf(valid);
  nullData.data = nullptr;
  Bgr24SourceRows zeroWidth = rowsOf(valid);
  zeroWidth.width = 0;
  Bgr24SourceRows zeroHeight = rowsOf(valid);
  zeroHeight.height = 0;
  Bgr24SourceRows wideOverBound = rowsOf(valid);
  wideOverBound.width = lvk::tracker::kFramePacketMaxWidth + 1;
  wideOverBound.rowStrideBytes = static_cast<std::size_t>(wideOverBound.width) * 3u;
  Bgr24SourceRows tallOverBound = rowsOf(valid);
  tallOverBound.height = lvk::tracker::kFramePacketMaxHeight + 1;
  Bgr24SourceRows strideTooSmall = rowsOf(valid);
  strideTooSmall.rowStrideBytes = 11;

  const Rejection rejections[] = {
      {"missing identity (captureSeq 0)", identityOf(0, 0, 0), rowsOf(valid),
       CapturedFrameStatus::MissingIdentity},
      {"null source data", identityOf(1, 0, 0), nullData,
       CapturedFrameStatus::InvalidImage},
      {"zero width", identityOf(1, 0, 0), zeroWidth,
       CapturedFrameStatus::InvalidDimensions},
      {"zero height", identityOf(1, 0, 0), zeroHeight,
       CapturedFrameStatus::InvalidDimensions},
      {"width above LVKF bound", identityOf(1, 0, 0), wideOverBound,
       CapturedFrameStatus::InvalidDimensions},
      {"height above LVKF bound", identityOf(1, 0, 0), tallOverBound,
       CapturedFrameStatus::InvalidDimensions},
      {"stride below width*3", identityOf(1, 0, 0), strideTooSmall,
       CapturedFrameStatus::StrideTooSmall},
  };
  for (const Rejection& rejection : rejections) {
    const CapturedFrameResult result =
        createCapturedFrame(rejection.identity, rejection.rows);
    expect(result.status == rejection.expected,
           std::string("reject: ") + rejection.label + ": exact status");
    expect(result.frame == nullptr,
           std::string("reject: ") + rejection.label + ": no frame");
  }

  // Stride narrowing: a size_t stride above UINT32_MAX must be rejected
  // before it is narrowed for the normalizer (never truncated). Only
  // representable where size_t is wider than 32 bits. The data pointer is
  // never dereferenced on this path.
  if constexpr (sizeof(std::size_t) > sizeof(std::uint32_t)) {
    Bgr24SourceRows hugeStride = rowsOf(valid);
    hugeStride.rowStrideBytes =
        static_cast<std::size_t>(std::numeric_limits<std::uint32_t>::max()) +
        1u + 12u;
    const CapturedFrameResult result =
        createCapturedFrame(identityOf(1, 0, 0), hugeStride);
    expect(result.status == CapturedFrameStatus::StrideNotRepresentable,
           "reject: stride above UINT32_MAX is not narrowed");
    expect(result.frame == nullptr, "reject: unrepresentable stride, no frame");
    // A stride that would truncate to exactly width*3 if narrowed.
    hugeStride.rowStrideBytes =
        (static_cast<std::size_t>(1) << 32) + 12u;
    const CapturedFrameResult truncating =
        createCapturedFrame(identityOf(1, 0, 0), hugeStride);
    expect(truncating.status == CapturedFrameStatus::StrideNotRepresentable,
           "reject: stride congruent to width*3 mod 2^32 is not truncated");
  }

  expect(seam::lifetimeCounts().constructed == constructedBefore,
         "reject: no CapturedFrame constructed on any rejection");
}

void testPayloadLimit() {
  // BGR24 can never equal 32 MiB exactly (2^25 is not a multiple of 3); the
  // largest in-bound payload is 4096 x 2730 x 3 = 33,546,240 bytes.
  static_assert(4096ull * 2730ull * 3ull <=
                    lvk::tracker::kFramePacketMaxPayloadBytes,
                "largest accepted fixture must fit");
  static_assert(4096ull * 2731ull * 3ull >
                    lvk::tracker::kFramePacketMaxPayloadBytes,
                "smallest rejected fixture must exceed");
  {
    const SourceImage atLimit = makeSource(4096, 2730, 4096 * 3, 1);
    const CapturedFrameResult result =
        createCapturedFrame(identityOf(1, 0, 0), rowsOf(atLimit));
    expect(result.status == CapturedFrameStatus::Ok,
           "payload limit: largest in-bound frame accepted");
    expect(result.frame && result.frame->payloadBytes() == 33546240u,
           "payload limit: exact accepted length");
    expect(result.frame && matchesPattern(*result.frame, 1),
           "payload limit: accepted bytes exact");
  }
  {
    // Rejected before any pixel access or allocation: the data pointer
    // covers only one row, which would be overrun if the limit were not
    // checked first.
    const SourceImage oneRow = makeSource(4096, 1, 4096 * 3, 0);
    Bgr24SourceRows overLimit = rowsOf(oneRow);
    overLimit.height = 2731;
    const std::uint64_t constructedBefore = seam::lifetimeCounts().constructed;
    const CapturedFrameResult result =
        createCapturedFrame(identityOf(1, 0, 0), overLimit);
    expect(result.status == CapturedFrameStatus::PayloadTooLarge,
           "payload limit: one row over the limit rejected");
    expect(result.frame == nullptr, "payload limit: no frame over the limit");
    expect(seam::lifetimeCounts().constructed == constructedBefore,
           "payload limit: nothing constructed over the limit");
  }
  {
    // Maximum LVKF dimensions are in-bounds individually but far above the
    // payload limit; must be rejected without overflow.
    const SourceImage oneRow = makeSource(7680, 1, 7680 * 3, 0);
    Bgr24SourceRows maxDims = rowsOf(oneRow);
    maxDims.height = lvk::tracker::kFramePacketMaxHeight;
    const CapturedFrameResult result =
        createCapturedFrame(identityOf(1, 0, 0), maxDims);
    expect(result.status == CapturedFrameStatus::PayloadTooLarge,
           "payload limit: 7680x4320 rejected without overflow");
  }
}

void testCaptureSequence() {
  CaptureSequence sequence;
  std::uint64_t seq = 0;
  bool ok = true;
  for (std::uint64_t expected = 1; expected <= 1000; ++expected) {
    ok = ok && sequence.next(seq) && seq == expected;
  }
  expect(ok, "sequence: issues 1..1000 in order, starting at 1");

  CaptureSequence nearEnd;
  nearEnd.testOnlyResumeAfter(std::numeric_limits<std::uint64_t>::max() - 2);
  expect(nearEnd.next(seq) &&
             seq == std::numeric_limits<std::uint64_t>::max() - 1,
         "sequence: UINT64_MAX-1 issued");
  expect(nearEnd.next(seq) && seq == std::numeric_limits<std::uint64_t>::max(),
         "sequence: UINT64_MAX issued once");
  std::uint64_t untouched = 77;
  expect(!nearEnd.next(untouched), "sequence: exhausted, never wraps to 0");
  expect(untouched == 77, "sequence: exhausted request leaves output untouched");
  expect(!nearEnd.next(untouched), "sequence: stays exhausted");
}

void testSteadyClockConversion() {
  using std::chrono::steady_clock;
  const steady_clock::time_point fixed(
      std::chrono::duration_cast<steady_clock::duration>(
          std::chrono::nanoseconds(123456789)));
  expect(lvk::tracker::steadyClockNanoseconds(fixed) == 123456789,
         "clock: steady-clock time point converts to exact nanoseconds");
  const steady_clock::time_point later =
      fixed + std::chrono::duration_cast<steady_clock::duration>(
                  std::chrono::milliseconds(5));
  expect(lvk::tracker::steadyClockNanoseconds(later) -
                 lvk::tracker::steadyClockNanoseconds(fixed) ==
             5000000,
         "clock: differences are exact nanoseconds");
}

void testLifetime() {
  const std::uint64_t liveBefore = liveFrames();
  const SourceImage source = makeSource(8, 8, 24, 0);
  {
    const CapturedFrameResult result =
        createCapturedFrame(identityOf(9, 0, 0), rowsOf(source));
    expect(liveFrames() == liveBefore + 1, "lifetime: one live after publish");
    FrameRef second = result.frame;
    expect(liveFrames() == liveBefore + 1,
           "lifetime: sharing a FrameRef creates no second frame");
    expect(result.frame.use_count() == 2, "lifetime: shared ownership");
    second.reset();
    expect(liveFrames() == liveBefore + 1,
           "lifetime: frame alive while any FrameRef remains");
  }
  expect(liveFrames() == liveBefore,
         "lifetime: last FrameRef release destroys the frame");

  // Extended bounded run: at most one live frame per iteration.
  seam::resetPeakLive();
  const std::uint64_t constructedBefore = seam::lifetimeCounts().constructed;
  int published = 0;
  for (int i = 0; i < 2000; ++i) {
    FrameRef current;
    if (i % 5 != 4) {
      const SourceImage frameSource = makeSource(
          static_cast<std::uint32_t>(1 + i % 13),
          static_cast<std::uint32_t>(1 + i % 7),
          static_cast<std::size_t>(1 + i % 13) * 3u + static_cast<std::size_t>(i % 3),
          static_cast<std::uint32_t>(i % 4));
      current = createCapturedFrame(
                    identityOf(static_cast<std::uint64_t>(i) + 1, i, i),
                    rowsOf(frameSource))
                    .frame;
      published += current ? 1 : 0;
    } else {
      Bgr24SourceRows invalid;
      current = createCapturedFrame(identityOf(1, 0, 0), invalid).frame;
    }
  }
  const seam::LifetimeCounts counts = seam::lifetimeCounts();
  expect(published == 1600, "bounded run: every valid frame published");
  expect(counts.constructed - constructedBefore == 1600,
         "bounded run: one construction per valid frame");
  expect(counts.peakLive <= liveBefore + 1,
         "bounded run: at most one live frame at any time");
  expect(counts.live == liveBefore, "bounded run: zero frames left live");
}

}  // namespace

int main() {
  testMetadataAndContiguous();
  testStridedAndPaddingExcluded();
  testSourceIndependence();
  testNoAliasingBetweenFrames();
  testRejections();
  testPayloadLimit();
  testCaptureSequence();
  testSteadyClockConversion();
  testLifetime();

  const seam::LifetimeCounts counts = seam::lifetimeCounts();
  expect(counts.live == 0, "exit: zero live CapturedFrame objects");
  expect(counts.constructed == counts.destroyed,
         "exit: every constructed frame destroyed");

  if (gFailures != 0) {
    std::cerr << "[captured-frame-smoke] " << gFailures << " of " << gChecks
              << " check(s) failed.\n";
    return 1;
  }
  std::cout << "captured-frame smoke OK (" << gChecks << " checks)\n";
  return 0;
}
