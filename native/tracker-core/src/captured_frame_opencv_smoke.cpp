// v0.16.0 Phase E / E1: OpenCV-enabled captured-frame ownership smoke.
//
// Drives the REAL production capture-owned preparation boundary
// (CapturedFramePreparer in frame_preprocessor.cpp, createCapturedFrame in
// captured_frame.cpp) and the REAL frame-helper backend path
// (SyntheticFrameHelperTrackingBackend / MediaPipeFaceLandmarkerHelperTracking
// Backend -> FrameHelperTrackingBackend -> HelperProcessSession::
// trackWithFrame) against lvk-synthetic-helper, using synthetic in-memory
// cv::Mat images only. It never opens a camera and never loads MediaPipe,
// Python, or a model. Synthetic images are not real-camera evidence.
//
// Each tracked iteration mirrors main.cpp's frame-helper loop: a synthetic
// "capture" allocates one source cv::Mat (as OpenCvCameraSource::nextFrame
// does), prepare() publishes the immutable frame, track() runs the
// synchronous exchange, and the PreprocessedFrame goes out of scope before the
// next capture.
//
// Ownership evidence comes from two test-only observers:
//  - a counting cv::MatAllocator installed as OpenCV's default allocator, so
//    every source Mat allocation made by the synthetic capture is counted
//    until its last alias is released (any surviving alias keeps it live);
//  - the LVK_CAPTURED_FRAME_TEST_SEAM lifetime counters of CapturedFrame.
// Neither exists in lvk-tracker-core.
//
// Usage: lvk-captured-frame-opencv-smoke <lvk-synthetic-helper>

#include "frame_preprocessor.h"
#include "helper_message.h"
#include "helper_process_session.h"
#include "motion_frame_writer.h"
#include "tracking_backend.h"

#include <opencv2/core.hpp>

#include <algorithm>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <iostream>
#include <limits>
#include <sstream>
#include <string>
#include <utility>
#include <vector>

namespace {

using lvk::tracker::CameraFrame;
using lvk::tracker::CapturedFrame;
using lvk::tracker::CapturedFramePreparer;
using lvk::tracker::CapturedFrameStatus;
using lvk::tracker::FrameRef;
using lvk::tracker::HelperSessionConfig;
using lvk::tracker::MediaPipeFaceLandmarkerHelperTrackingBackend;
using lvk::tracker::PreprocessedFrame;
using lvk::tracker::SyntheticFrameHelperTrackingBackend;
using lvk::tracker::TrackingSample;
using lvk::tracker::TrackingStatus;
namespace seam = lvk::tracker::captured_frame_test_seam;

int gChecks = 0;
int gFailures = 0;

// Reports through std::clog: some checks run while std::cerr is captured.
void expect(bool condition, const std::string& what) {
  ++gChecks;
  if (!condition) {
    ++gFailures;
    std::clog << "[captured-frame-opencv-smoke] FAILED: " << what << "\n";
  }
}

// --- counting allocator ------------------------------------------------------

// Same allocation policy as OpenCV's standard CPU allocator, plus a live
// count. A Mat allocation stays live until its last alias (header copy, ROI,
// or shallow copy) is released, so live == 0 proves no alias survives.
class CountingMatAllocator final : public cv::MatAllocator {
 public:
  cv::UMatData* allocate(int dims, const int* sizes, int type, void* data0,
                         size_t* step, cv::AccessFlag /*flags*/,
                         cv::UMatUsageFlags /*usageFlags*/) const override {
    size_t total = CV_ELEM_SIZE(type);
    for (int i = dims - 1; i >= 0; --i) {
      if (step != nullptr) {
        if (data0 != nullptr && step[i] != 0) {
          total = step[i];
        } else {
          step[i] = total;
        }
      }
      total *= static_cast<size_t>(sizes[i]);
    }
    uchar* data =
        data0 != nullptr ? static_cast<uchar*>(data0)
                         : static_cast<uchar*>(cv::fastMalloc(total));
    cv::UMatData* u = new cv::UMatData(this);
    u->data = u->origdata = data;
    u->size = total;
    if (data0 != nullptr) {
      u->flags |= cv::UMatData::USER_ALLOCATED;
    }
    ++live_;
    if (live_ > peak_) {
      peak_ = live_;
    }
    return u;
  }

  bool allocate(cv::UMatData* u, cv::AccessFlag /*accessFlags*/,
                cv::UMatUsageFlags /*usageFlags*/) const override {
    return u != nullptr;
  }

  void deallocate(cv::UMatData* u) const override {
    if (u == nullptr) {
      return;
    }
    if (!(u->flags & cv::UMatData::USER_ALLOCATED)) {
      cv::fastFree(u->origdata);
      u->origdata = nullptr;
    }
    delete u;
    --live_;
  }

  long long live() const { return live_; }
  long long peak() const { return peak_; }
  void resetPeak() { peak_ = live_; }

 private:
  mutable long long live_ = 0;
  mutable long long peak_ = 0;
};

CountingMatAllocator& countingAllocator() {
  static CountingMatAllocator allocator;
  return allocator;
}

long long liveSourceAllocations() { return countingAllocator().live(); }
std::uint64_t liveFrames() { return seam::lifetimeCounts().live; }
std::uint64_t constructedFrames() { return seam::lifetimeCounts().constructed; }

// --- synthetic capture -------------------------------------------------------

std::uint8_t patternByte(int x, int y, int c, int seed) {
  return static_cast<std::uint8_t>((x * 7 + y * 13 + c * 31 + seed * 101 +
                                    ((x * y) >> 3)) &
                                   0xFF);
}

void fillPattern(cv::Mat& image, int seed) {
  if (static_cast<long long>(image.rows) * image.cols > 1000000) {
    // Only oversized rejection fixtures; their bytes are never compared.
    image.setTo(cv::Scalar(seed, seed, seed));
    return;
  }
  for (int y = 0; y < image.rows; ++y) {
    for (int x = 0; x < image.cols; ++x) {
      cv::Vec3b& px = image.at<cv::Vec3b>(y, x);
      for (int c = 0; c < 3; ++c) {
        px[c] = patternByte(x, y, c, seed);
      }
    }
  }
}

bool frameMatchesPattern(const CapturedFrame& frame, int seed) {
  const int width = static_cast<int>(frame.width());
  const int height = static_cast<int>(frame.height());
  if (frame.payloadBytes() != static_cast<std::size_t>(width) * height * 3u) {
    return false;
  }
  const std::uint8_t* pixels = frame.pixels();
  for (int y = 0; y < height; ++y) {
    for (int x = 0; x < width; ++x) {
      for (int c = 0; c < 3; ++c) {
        if (pixels[(static_cast<std::size_t>(y) * width + x) * 3u + c] !=
            patternByte(x, y, c, seed)) {
          return false;
        }
      }
    }
  }
  return true;
}

enum class SourceKind {
  Valid,
  Empty,
  Gray,
  Bgra,
  Depth16,
  MetadataMismatch,
};

// Mirrors OpenCvCameraSource::nextFrame(): a local source Mat is allocated
// (through the counting allocator), copied into the CameraFrame, and the
// local is destroyed on return, leaving exactly one capture-owned alias.
CameraFrame captureSynthetic(SourceKind kind, int sequenceNumber,
                             long long timestampMs, int width, int height,
                             int seed) {
  cv::Mat frameMat;
  int metadataWidth = width;
  switch (kind) {
    case SourceKind::Valid:
      frameMat.create(height, width, CV_8UC3);
      fillPattern(frameMat, seed);
      break;
    case SourceKind::Empty:
      break;
    case SourceKind::Gray:
      frameMat.create(height, width, CV_8UC1);
      frameMat.setTo(cv::Scalar(7));
      break;
    case SourceKind::Bgra:
      frameMat.create(height, width, CV_8UC4);
      frameMat.setTo(cv::Scalar(1, 2, 3, 4));
      break;
    case SourceKind::Depth16:
      frameMat.create(height, width, CV_16UC3);
      frameMat.setTo(cv::Scalar(1, 2, 3));
      break;
    case SourceKind::MetadataMismatch:
      frameMat.create(height, width, CV_8UC3);
      fillPattern(frameMat, seed);
      metadataWidth = width + 1;
      break;
  }
  CameraFrame frame{sequenceNumber, timestampMs, metadataWidth, height, 30.0,
                    frameMat};
  return frame;
}

std::chrono::steady_clock::time_point readDoneAt(std::int64_t ns) {
  return std::chrono::steady_clock::time_point(
      std::chrono::duration_cast<std::chrono::steady_clock::duration>(
          std::chrono::nanoseconds(ns)));
}

bool metadataPreserved(const CameraFrame& frame, int sequenceNumber,
                       long long timestampMs, int width, int height) {
  return frame.sequenceNumber == sequenceNumber &&
         frame.timestampMs == timestampMs && frame.width == width &&
         frame.height == height && frame.nominalFps == 30.0;
}

std::string motionFrameBytes(const TrackingSample& sample) {
  std::ostringstream out;
  lvk::tracker::writeMotionFrameJson(out, sample);
  return out.str();
}

// Captures a std::ostream's buffer for the object's lifetime.
class StreamCapture {
 public:
  explicit StreamCapture(std::ostream& stream)
      : stream_(stream), original_(stream.rdbuf(buffer_.rdbuf())) {}
  ~StreamCapture() { stream_.rdbuf(original_); }
  StreamCapture(const StreamCapture&) = delete;
  StreamCapture& operator=(const StreamCapture&) = delete;
  std::string text() const { return buffer_.str(); }

 private:
  std::ostream& stream_;
  std::ostringstream buffer_;
  std::streambuf* original_;
};

// --- 1. preparation contract -------------------------------------------------

void testValidContiguous() {
  CapturedFramePreparer preparer;
  CameraFrame captured =
      captureSynthetic(SourceKind::Valid, 11, 2200, 8, 6, 1);
  expect(liveSourceAllocations() == 1,
         "contiguous: one capture-owned source allocation before prepare");
  const PreprocessedFrame prepared = preparer.prepare(captured, readDoneAt(777));
  expect(liveSourceAllocations() == 0,
         "contiguous: source allocation released at publication");
  expect(captured.image.empty(), "contiguous: CameraFrame.image released");
  expect(prepared.image.empty(), "contiguous: PreprocessedFrame.image empty");
  expect(prepared.cameraFrame.image.empty(),
         "contiguous: PreprocessedFrame.cameraFrame.image empty");
  expect(metadataPreserved(captured, 11, 2200, 8, 6),
         "contiguous: capture metadata kept after release");
  expect(metadataPreserved(prepared.cameraFrame, 11, 2200, 8, 6) &&
             prepared.width == 8 && prepared.height == 6,
         "contiguous: prepared metadata equals capture metadata");
  expect(preparer.testOnlyLastStatus() == CapturedFrameStatus::Ok,
         "contiguous: status Ok");
  expect(prepared.capturedFrame != nullptr, "contiguous: FrameRef published");
  if (prepared.capturedFrame) {
    const CapturedFrame& frame = *prepared.capturedFrame;
    expect(frame.captureSeq() == 1, "contiguous: first captureSeq is 1");
    expect(frame.captureReadDoneNs() == 777,
           "contiguous: captureReadDoneNs is the supplied steady time");
    expect(frame.legacyTimestampMs() == 2200,
           "contiguous: legacy timestamp unchanged");
    expect(frame.width() == 8 && frame.height() == 6,
           "contiguous: dimensions");
    expect(frameMatchesPattern(frame, 1), "contiguous: normalized bytes");
    expect(prepared.capturedFrame.use_count() == 1,
           "contiguous: preparer retains no FrameRef");
  }
}

void testStridedRoiAndPadding() {
  CapturedFramePreparer preparer;
  // ROI: a non-contiguous view into a larger parent the test owns.
  cv::Mat parent(20, 30, CV_8UC3);
  fillPattern(parent, 2);
  const cv::Rect roiRect(3, 4, 17, 9);
  CameraFrame captured{0, 100, roiRect.width, roiRect.height, 30.0,
                       parent(roiRect)};
  expect(!captured.image.isContinuous(), "roi: source is row-strided");
  expect(parent.u->refcount == 2, "roi: parent shared by the ROI alias");
  const PreprocessedFrame prepared = preparer.prepare(captured, readDoneAt(1));
  expect(parent.u->refcount == 1, "roi: ROI alias released at publication");
  expect(prepared.capturedFrame != nullptr, "roi: FrameRef published");
  if (prepared.capturedFrame) {
    const CapturedFrame& frame = *prepared.capturedFrame;
    bool roiMatches =
        frame.payloadBytes() ==
        static_cast<std::size_t>(roiRect.width) * roiRect.height * 3u;
    for (int y = 0; roiMatches && y < roiRect.height; ++y) {
      for (int x = 0; roiMatches && x < roiRect.width; ++x) {
        for (int c = 0; c < 3; ++c) {
          roiMatches =
              roiMatches &&
              frame.pixels()[(static_cast<std::size_t>(y) * roiRect.width + x) *
                                 3u +
                             c] ==
                  patternByte(x + roiRect.x, y + roiRect.y, c, 2);
        }
      }
    }
    expect(roiMatches, "roi: strided rows packed in order, padding excluded");
    parent.setTo(cv::Scalar(0, 0, 0));
    bool unchanged = true;
    for (int c = 0; c < 3; ++c) {
      unchanged = unchanged && frame.pixels()[c] == patternByte(3, 4, c, 2);
    }
    expect(unchanged, "roi: later source mutation is invisible to the frame");
  }

  // Explicit row padding over caller-owned bytes (no Mat allocation).
  const int width = 5;
  const int height = 4;
  const std::size_t step = static_cast<std::size_t>(width) * 3u + 9u;
  std::vector<std::uint8_t> buffer(step * height, 0xA5);
  for (int y = 0; y < height; ++y) {
    for (int x = 0; x < width; ++x) {
      for (int c = 0; c < 3; ++c) {
        buffer[y * step + static_cast<std::size_t>(x) * 3u + c] =
            patternByte(x, y, c, 3);
      }
    }
  }
  CameraFrame padded{0, 101, width, height, 30.0,
                     cv::Mat(height, width, CV_8UC3, buffer.data(), step)};
  const PreprocessedFrame paddedPrepared =
      preparer.prepare(padded, readDoneAt(2));
  expect(paddedPrepared.capturedFrame != nullptr, "padded: FrameRef published");
  if (paddedPrepared.capturedFrame) {
    expect(frameMatchesPattern(*paddedPrepared.capturedFrame, 3),
           "padded: padding bytes excluded");
    std::fill(buffer.begin(), buffer.end(), std::uint8_t{0});
    buffer.clear();
    buffer.shrink_to_fit();
    expect(frameMatchesPattern(*paddedPrepared.capturedFrame, 3),
           "padded: source mutation and release are invisible");
  }
}

void testRejections() {
  struct Case {
    const char* label;
    SourceKind kind;
    int width;
    int height;
    CapturedFrameStatus expected;
  };
  const Case cases[] = {
      {"empty image", SourceKind::Empty, 4, 3, CapturedFrameStatus::InvalidImage},
      {"grayscale CV_8UC1", SourceKind::Gray, 4, 3,
       CapturedFrameStatus::InvalidImage},
      {"BGRA CV_8UC4", SourceKind::Bgra, 4, 3, CapturedFrameStatus::InvalidImage},
      {"CV_16UC3", SourceKind::Depth16, 4, 3, CapturedFrameStatus::InvalidImage},
      {"rows/cols differ from metadata", SourceKind::MetadataMismatch, 4, 3,
       CapturedFrameStatus::DimensionMismatch},
      {"width above LVKF bound", SourceKind::Valid, 7681, 1,
       CapturedFrameStatus::InvalidDimensions},
      {"payload above 32 MiB", SourceKind::Valid, 4096, 2731,
       CapturedFrameStatus::PayloadTooLarge},
  };
  CapturedFramePreparer preparer;
  const std::uint64_t constructedBefore = constructedFrames();
  for (const Case& c : cases) {
    CameraFrame captured =
        captureSynthetic(c.kind, 5, 600, c.width, c.height, 0);
    const int metadataWidth = captured.width;
    const PreprocessedFrame prepared = preparer.prepare(captured, readDoneAt(3));
    const std::string label = std::string("reject ") + c.label;
    expect(prepared.capturedFrame == nullptr, label + ": no FrameRef");
    expect(preparer.testOnlyLastStatus() == c.expected, label + ": status");
    expect(liveSourceAllocations() == 0 && captured.image.empty(),
           label + ": source released anyway");
    expect(prepared.image.empty() && prepared.cameraFrame.image.empty(),
           label + ": prepared frame holds no Mat");
    expect(metadataPreserved(prepared.cameraFrame, 5, 600, metadataWidth,
                             c.height),
           label + ": metadata preserved for Lost output");
  }
  // A 3-D CV_8UC3 Mat is never a 2-D image.
  {
    const int sizes[] = {2, 3, 4};
    CameraFrame captured{0, 601, 3, 2, 30.0, cv::Mat(3, sizes, CV_8UC3)};
    const PreprocessedFrame prepared = preparer.prepare(captured, readDoneAt(4));
    expect(prepared.capturedFrame == nullptr &&
               preparer.testOnlyLastStatus() == CapturedFrameStatus::InvalidImage,
           "reject 3-D Mat: no FrameRef");
  }
  // Metadata with a non-positive dimension.
  {
    CameraFrame captured = captureSynthetic(SourceKind::Valid, 0, 602, 4, 3, 0);
    captured.width = 0;
    const PreprocessedFrame prepared = preparer.prepare(captured, readDoneAt(5));
    expect(prepared.capturedFrame == nullptr &&
               preparer.testOnlyLastStatus() ==
                   CapturedFrameStatus::DimensionMismatch,
           "reject zero metadata width: no FrameRef");
  }
  expect(constructedFrames() == constructedBefore,
         "reject: no CapturedFrame constructed for any rejected image");
}

void testIdentityProgressionAndNoReuse() {
  CapturedFramePreparer preparer;
  CameraFrame a = captureSynthetic(SourceKind::Valid, 0, 10, 4, 3, 0);
  const PreprocessedFrame preparedA = preparer.prepare(a, readDoneAt(100));
  CameraFrame b = captureSynthetic(SourceKind::Empty, 1, 20, 4, 3, 0);
  const PreprocessedFrame preparedB = preparer.prepare(b, readDoneAt(200));
  CameraFrame c = captureSynthetic(SourceKind::Bgra, 2, 30, 4, 3, 0);
  const PreprocessedFrame preparedC = preparer.prepare(c, readDoneAt(300));
  CameraFrame d = captureSynthetic(SourceKind::Valid, 3, 40, 4, 3, 1);
  const PreprocessedFrame preparedD = preparer.prepare(d, readDoneAt(400));

  expect(preparedA.capturedFrame && preparedA.capturedFrame->captureSeq() == 1,
         "identity: first valid read is captureSeq 1");
  expect(preparedB.capturedFrame == nullptr && preparedC.capturedFrame == nullptr,
         "no reuse: rejected reads after a success carry no FrameRef");
  expect(preparedD.capturedFrame && preparedD.capturedFrame->captureSeq() == 4,
         "identity: rejected reads still consume captureSeq 2 and 3");
  expect(preparedD.capturedFrame &&
             preparedD.capturedFrame->captureReadDoneNs() == 400 &&
             preparedD.capturedFrame->legacyTimestampMs() == 40,
         "identity: per-read time and legacy timestamp");
  expect(preparedA.capturedFrame && frameMatchesPattern(*preparedA.capturedFrame, 0),
         "no reuse: earlier frame untouched by later reads");

  // Exhaustion: the read after UINT64_MAX produces no frame, never seq 0.
  CapturedFramePreparer nearEnd;
  nearEnd.testOnlyResumeCaptureSequenceAfter(
      std::numeric_limits<std::uint64_t>::max() - 1);
  CameraFrame last = captureSynthetic(SourceKind::Valid, 0, 50, 4, 3, 0);
  const PreprocessedFrame preparedLast = nearEnd.prepare(last, readDoneAt(500));
  expect(preparedLast.capturedFrame &&
             preparedLast.capturedFrame->captureSeq() ==
                 std::numeric_limits<std::uint64_t>::max(),
         "identity: UINT64_MAX issued");
  CameraFrame beyond = captureSynthetic(SourceKind::Valid, 1, 51, 4, 3, 0);
  const PreprocessedFrame preparedBeyond =
      nearEnd.prepare(beyond, readDoneAt(501));
  expect(preparedBeyond.capturedFrame == nullptr &&
             nearEnd.testOnlyLastStatus() == CapturedFrameStatus::MissingIdentity,
         "identity: exhausted sequence fails closed, never wraps");
  expect(beyond.image.empty() && liveSourceAllocations() == 0,
         "identity: exhausted read still releases its source");
}

// --- 2. backend integration --------------------------------------------------

HelperSessionConfig syntheticFrameConfig(const std::string& helperPath,
                                         std::vector<std::string> extraArgs) {
  HelperSessionConfig config;
  config.executablePath = helperPath;
  config.extraArgs = std::move(extraArgs);
  config.enableFrameTransport = true;
  return config;
}

struct Step {
  SourceKind kind;
  int width;
  int height;
};

Step stepFor(int index) {
  static const int widths[] = {4, 7, 16, 33, 64, 3};
  static const int heights[] = {3, 5, 9, 17, 48, 1};
  const int shape = index % 6;
  return Step{SourceKind::Valid, widths[shape], heights[shape]};
}

// Runs `validCount` valid frames (and, when interleave is set, rejected
// images between them) through the production preparer and backend,
// asserting the E1 ownership bounds at every boundary. Returns the
// MotionFrame bytes of the valid frames in order.
std::vector<std::string> runTrackedSequence(const std::string& helperPath,
                                            int validCount, bool interleave,
                                            const std::string& label) {
  std::vector<std::string> validMotionFrames;
  SyntheticFrameHelperTrackingBackend backend(
      syntheticFrameConfig(helperPath, {}));
  expect(backend.start(), label + ": backend started");
  CapturedFramePreparer preparer;

  countingAllocator().resetPeak();
  seam::resetPeakLive();
  const std::uint64_t constructedBefore = constructedFrames();
  bool boundsHeld = true;
  bool aliasesReleased = true;
  bool retainedNothing = true;
  bool lostOnInvalid = true;
  int iteration = 0;
  int valid = 0;
  long long timestampMs = 0;
  while (valid < validCount) {
    // Top of the iteration: the previous frame is already gone.
    boundsHeld = boundsHeld && liveFrames() == 0 && liveSourceAllocations() == 0;

    Step step = stepFor(valid);
    if (interleave && iteration % 3 == 2) {
      static const SourceKind invalidKinds[] = {
          SourceKind::Empty, SourceKind::Gray, SourceKind::Bgra,
          SourceKind::Depth16, SourceKind::MetadataMismatch};
      step.kind = invalidKinds[(iteration / 3) % 5];
    }
    const bool isValid = step.kind == SourceKind::Valid;
    // Valid frames carry the same timestamps in every run, so their
    // MotionFrames are comparable byte-for-byte across runs.
    timestampMs = isValid ? 1000 + 33LL * valid : 500000 + iteration;
    CameraFrame captured = captureSynthetic(step.kind, iteration, timestampMs,
                                            step.width, step.height, valid % 4);
    const PreprocessedFrame prepared = preparer.prepare(
        captured, readDoneAt(1000000 + static_cast<std::int64_t>(iteration)));
    // Publication boundary: no capture-owned source alias survives.
    aliasesReleased = aliasesReleased && liveSourceAllocations() == 0 &&
                      captured.image.empty() && prepared.image.empty() &&
                      prepared.cameraFrame.image.empty();
    boundsHeld = boundsHeld && liveFrames() == (isValid ? 1u : 0u) &&
                 (prepared.capturedFrame != nullptr) == isValid;

    const std::uint64_t constructedBeforeTrack = constructedFrames();
    const std::uint64_t destroyedBeforeTrack = seam::lifetimeCounts().destroyed;
    const TrackingSample sample = backend.track(prepared);
    // The frame was alive before and after the call and was never destroyed
    // or re-created during it, so every borrowed pixel access happened while
    // the caller's FrameRef was live; and the backend kept no reference.
    retainedNothing =
        retainedNothing && constructedFrames() == constructedBeforeTrack &&
        seam::lifetimeCounts().destroyed == destroyedBeforeTrack &&
        (!isValid || prepared.capturedFrame.use_count() == 1);

    if (isValid) {
      validMotionFrames.push_back(motionFrameBytes(sample));
      ++valid;
    } else {
      lostOnInvalid = lostOnInvalid && sample.status == TrackingStatus::Lost &&
                      sample.timestampMs == timestampMs;
    }
    ++iteration;
  }
  // Simulated capture failure: main.cpp stops the backend and returns; no
  // frame outlives the loop body.
  backend.stop();

  const seam::LifetimeCounts counts = seam::lifetimeCounts();
  expect(boundsHeld, label + ": <= 1 live frame per iteration, 0 between");
  expect(aliasesReleased, label + ": source aliases released at publication");
  expect(retainedNothing, label + ": backend retains no FrameRef after track()");
  expect(lostOnInvalid, label + ": rejected images give Lost with legacy ts");
  expect(counts.peakLive <= 1, label + ": peak live CapturedFrame <= 1");
  expect(countingAllocator().peak() <= 1,
         label + ": peak capture-owned source allocations <= 1");
  expect(counts.constructed - constructedBefore ==
             static_cast<std::uint64_t>(validCount),
         label + ": exactly one CapturedFrame per valid read");
  expect(liveFrames() == 0 && liveSourceAllocations() == 0,
         label + ": nothing live after the run");
  return validMotionFrames;
}

void testBackendIntegration(const std::string& helperPath) {
  constexpr int kValidFrames = 240;
  const std::vector<std::string> reference =
      runTrackedSequence(helperPath, kValidFrames, false, "reference run");
  const std::vector<std::string> interleaved =
      runTrackedSequence(helperPath, kValidFrames, true, "interleaved run");
  expect(reference.size() == static_cast<std::size_t>(kValidFrames) &&
             interleaved.size() == reference.size(),
         "integration: every valid frame tracked");
  bool allTracking = true;
  for (const std::string& line : reference) {
    allTracking = allTracking &&
                  line.find("\"status\":\"tracking\"") != std::string::npos;
  }
  expect(allTracking, "integration: valid frames reach the helper (tracking)");
  // The synthetic helper cycles its result pattern per request, so any
  // request dispatched for a rejected image would shift every later valid
  // frame's MotionFrame relative to the reference run.
  bool identical = reference.size() == interleaved.size();
  for (std::size_t i = 0; identical && i < reference.size(); ++i) {
    identical = reference[i] == interleaved[i];
  }
  expect(identical,
         "integration: rejected images dispatch no helper request "
         "(valid MotionFrames byte-identical to the reference run)");
}

void testBackendFailurePath(const std::string& helperPath) {
  // A helper that acknowledges every frame with a wrong checksum: the first
  // exchange fails the session closed (frame-ack-mismatch); later frames are
  // Lost without dispatch. Frames are still released every iteration.
  SyntheticFrameHelperTrackingBackend backend(
      syntheticFrameConfig(helperPath, {"--session-frame-bad-ack"}));
  expect(backend.start(), "failure path: backend started");
  CapturedFramePreparer preparer;
  std::string diagnostics;
  bool allLost = true;
  bool bounded = true;
  {
    StreamCapture capture(std::cerr);
    for (int i = 0; i < 12; ++i) {
      CameraFrame captured =
          captureSynthetic(i % 4 == 3 ? SourceKind::Empty : SourceKind::Valid,
                           i, 1000 + i, 6, 4, i % 4);
      const PreprocessedFrame prepared = preparer.prepare(captured, readDoneAt(i));
      bounded = bounded && liveSourceAllocations() == 0 && liveFrames() <= 1;
      const TrackingSample sample = backend.track(prepared);
      allLost = allLost && sample.status == TrackingStatus::Lost &&
                sample.timestampMs == 1000 + i;
    }
    backend.stop();
    diagnostics = capture.text();
  }
  expect(allLost, "failure path: every frame Lost with its legacy timestamp");
  expect(bounded, "failure path: ownership bounds hold on a failed session");
  expect(diagnostics.find("[helper-session] session failed "
                          "(category=frame-ack-mismatch)\n") !=
             std::string::npos,
         "failure path: one #587 terminal line");
  expect(liveFrames() == 0 && liveSourceAllocations() == 0,
         "failure path: nothing live after stop");
}

void testRecoveryInterplay(const std::string& helperPath) {
  // MediaPipe wrapper (SingleAttempt #589 policy) over the synthetic helper
  // speaking the MediaPipe ready source, with every result delayed past the
  // result timeout. Proves: recovery is still evaluated at the next track()
  // entry even when that call has no prepared frame; that call dispatches
  // nothing; and captureSeq continues across the session generation change.
  HelperSessionConfig config = syntheticFrameConfig(
      helperPath,
      {"--session-ready-source-mediapipe", "--session-result-delay-ms", "600"});
  config.expectedReadySource = lvk::tracker::kMediaPipeFaceLandmarkerReadySource;
  config.resultTimeoutMs = 100;
  config.stopTimeoutMs = 100;
  MediaPipeFaceLandmarkerHelperTrackingBackend backend(std::move(config));
  expect(backend.start(), "recovery: gen1 started");
  CapturedFramePreparer preparer;

  std::string timeoutText;
  std::string recoveryText;
  std::string gen2Text;
  std::uint64_t firstSeq = 0;
  std::uint64_t thirdSeq = 0;
  {
    StreamCapture capture(std::cerr);
    CameraFrame first = captureSynthetic(SourceKind::Valid, 0, 3000, 4, 3, 0);
    const PreprocessedFrame preparedFirst = preparer.prepare(first, readDoneAt(1));
    firstSeq = preparedFirst.capturedFrame ? preparedFirst.capturedFrame->captureSeq() : 0;
    expect(backend.track(preparedFirst).status == TrackingStatus::Lost,
           "recovery: timed-out frame is Lost");
    timeoutText = capture.text();
  }
  {
    StreamCapture capture(std::cerr);
    CameraFrame second = captureSynthetic(SourceKind::Empty, 1, 3033, 4, 3, 0);
    const PreprocessedFrame preparedSecond =
        preparer.prepare(second, readDoneAt(2));
    expect(preparedSecond.capturedFrame == nullptr,
           "recovery: second read has no prepared frame");
    const TrackingSample sample = backend.track(preparedSecond);
    expect(sample.status == TrackingStatus::Lost && sample.timestampMs == 3033,
           "recovery: missing-frame call is Lost");
    recoveryText = capture.text();
  }
  expect(backend.testOnlyRemainingRecoveryBudget() == 0,
         "recovery: the single attempt was spent on the missing-frame call");
  {
    StreamCapture capture(std::cerr);
    CameraFrame third = captureSynthetic(SourceKind::Valid, 2, 3066, 4, 3, 0);
    const PreprocessedFrame preparedThird = preparer.prepare(third, readDoneAt(3));
    thirdSeq = preparedThird.capturedFrame ? preparedThird.capturedFrame->captureSeq() : 0;
    expect(backend.track(preparedThird).status == TrackingStatus::Lost,
           "recovery: gen2 exchange is dispatched and times out");
    gen2Text = capture.text();
    backend.stop();
  }
  expect(timeoutText.rfind(
             "[helper-session] session failed (category=result-timeout)\n",
             0) == 0,
         "recovery: gen1 #587 line first");
  expect(timeoutText.find("generation=1") != std::string::npos,
         "recovery: gen1 timing line");
  expect(recoveryText.find("[helper-session] recovery gen1-cleanup") == 0 &&
             recoveryText.find("[helper-session] recovery succeeded\n") !=
                 std::string::npos,
         "recovery: evaluated on the missing-frame call");
  expect(recoveryText.find("session failed") == std::string::npos,
         "recovery: the missing-frame call dispatched nothing on gen2");
  expect(gen2Text.find(
             "[helper-session] session failed (category=result-timeout)\n") ==
                 0 &&
             gen2Text.find("generation=2") != std::string::npos,
         "recovery: gen2 received the next prepared frame");
  expect(firstSeq == 1 && thirdSeq == 3,
         "recovery: captureSeq continues across the generation change");
  expect(liveFrames() == 0 && liveSourceAllocations() == 0,
         "recovery: nothing live after stop");
}

}  // namespace

int main(int argc, char** argv) {
  if (argc != 2) {
    std::cerr << "usage: lvk-captured-frame-opencv-smoke <lvk-synthetic-helper>\n";
    return 2;
  }
  const std::string helperPath = argv[1];
  cv::Mat::setDefaultAllocator(&countingAllocator());

  testValidContiguous();
  testStridedRoiAndPadding();
  testRejections();
  testIdentityProgressionAndNoReuse();
  testBackendIntegration(helperPath);
  testBackendFailurePath(helperPath);
  testRecoveryInterplay(helperPath);

  const seam::LifetimeCounts counts = seam::lifetimeCounts();
  expect(counts.live == 0, "exit: zero live CapturedFrame objects");
  expect(counts.constructed == counts.destroyed,
         "exit: every constructed CapturedFrame destroyed");
  expect(liveSourceAllocations() == 0, "exit: zero live source allocations");

  if (gFailures != 0) {
    std::clog << "[captured-frame-opencv-smoke] " << gFailures << " of "
              << gChecks << " check(s) failed.\n";
    return 1;
  }
  std::cout << "captured-frame OpenCV smoke OK (" << gChecks << " checks)\n";
  return 0;
}
