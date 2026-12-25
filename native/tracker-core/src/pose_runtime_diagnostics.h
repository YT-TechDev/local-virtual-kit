#pragma once

// Pose runtime diagnostics (#673): the bounded, privacy-safe aggregate report
// of the experimental Face + Pose route, and its private stderr line.
//
// Diagnostic only. Nothing here changes scheduling, expiry, deadlines,
// failure handling, or a MotionFrame. The report holds closed labels,
// saturated counts, and durations: never a frame, landmark, model name, path,
// pid, handle, or helper output. Field meanings, owners, and the grammar are
// in docs/POSE_RUNTIME_DIAGNOSTICS.md.

#include <cstddef>
#include <cstdint>

namespace lvk::tracker {

// Every count and every duration in microseconds saturates here, so no
// number in the line has more than nine digits.
inline constexpr std::uint64_t kPoseDiagnosticsCap = 999999999u;

// Why the Pose lane ended with an ordinary failure. Unknown is used whenever
// the existing evidence does not identify one cause; a cause is never
// guessed. A legitimate no-detection result is not a failure.
enum class PoseFailureReason : std::uint8_t {
  None,
  LaunchFailure,
  ReadyTimeout,
  ResultTimeout,
  FrameWriteTimeout,
  FrameAckMismatch,
  MalformedMessage,
  ChildExit,
  StderrLimit,  // the helper's bounded, discarded stderr budget was exhausted
  Unknown,
};

const char* poseFailureReasonLabel(PoseFailureReason reason) noexcept;

// The lane as reported. Failed is sticky: a failed lane stays Failed while and
// after its session is cleaned up.
enum class PoseDiagnosticsLane : std::uint8_t {
  NotStarted,  // no Pose worker, or its thread never ran
  Starting,
  Available,
  Failed,
  Stopping,
  Stopped,
};

const char* poseDiagnosticsLaneLabel(PoseDiagnosticsLane lane) noexcept;

// A fixed-size running aggregate of one duration. No sample is retained.
// samples == 0 means "never measured" and is reported as unavailable, never
// as zero; a recorded 0 is a measured zero.
struct PoseDurationAggregate {
  std::uint64_t samples = 0;
  std::uint64_t lastUs = 0;
  std::uint64_t maxUs = 0;
  std::uint64_t totalUs = 0;  // <= cap * cap, which fits 64 bits

  void recordUs(std::uint64_t valueUs) noexcept {
    const std::uint64_t us =
        valueUs > kPoseDiagnosticsCap ? kPoseDiagnosticsCap : valueUs;
    lastUs = us;
    if (us > maxUs) {
      maxUs = us;
    }
    // At the sample cap the mean stops moving; last and max stay live.
    if (samples < kPoseDiagnosticsCap) {
      ++samples;
      totalUs += us;
    }
  }

  // Steady-clock nanoseconds. A negative difference is not a measurement and
  // records nothing.
  void recordBetweenNs(std::int64_t startNs, std::int64_t endNs) noexcept {
    if (endNs < startNs) {
      return;
    }
    recordUs((static_cast<std::uint64_t>(endNs) -
              static_cast<std::uint64_t>(startNs)) /
             1000u);
  }

  // Milliseconds from an external report. NaN and negative values are not
  // measurements and record nothing.
  void recordMs(double valueMs) noexcept {
    if (!(valueMs >= 0.0)) {
      return;
    }
    const double us = valueMs * 1000.0;
    recordUs(us >= static_cast<double>(kPoseDiagnosticsCap)
                 ? kPoseDiagnosticsCap
                 : static_cast<std::uint64_t>(us));
  }
};

// One report: a value copy assembled on the capture thread.
struct PoseRuntimeDiagnostics {
  PoseDiagnosticsLane lane = PoseDiagnosticsLane::NotStarted;
  PoseFailureReason failureReason = PoseFailureReason::None;

  // Capture thread.
  std::uint64_t outputFrames = 0;
  std::uint64_t offered = 0;
  std::uint64_t superseded = 0;
  std::uint64_t skippedLaneUnavailable = 0;
  std::uint64_t skippedContention = 0;
  std::uint64_t missedTicks = 0;
  // Pose worker thread (from its published copy).
  std::uint64_t dispatched = 0;
  std::uint64_t completed = 0;
  std::uint64_t observed = 0;
  std::uint64_t partial = 0;
  std::uint64_t noDetection = 0;
  std::uint64_t onTime = 0;
  std::uint64_t late = 0;
  std::uint64_t expiredBeforeDispatch = 0;
  std::uint64_t expiredAtPublication = 0;
  // Capture thread.
  std::uint64_t expiredAtOutput = 0;
  std::uint64_t snapshotContention = 0;

  PoseDurationAggregate frameInterval;     // capture thread
  PoseDurationAggregate captureToSubmit;   // capture thread
  PoseDurationAggregate captureToDispatch; // Pose worker thread
  PoseDurationAggregate exchange;          // Pose worker thread
  PoseDurationAggregate resultWait;        // Pose worker thread
  PoseDurationAggregate inference;         // Pose worker thread
  PoseDurationAggregate captureToResult;   // Pose worker thread
  PoseDurationAggregate observationInterval;  // Pose worker thread
  PoseDurationAggregate observationAge;    // capture thread
  // False while the newest output had no Pose record or could not read it: the
  // age's last value is then unavailable, while its mean and maximum stay.
  bool observationAgeCurrent = false;
};

// A formatted line, with its newline, always fits (static bound in the .cpp).
inline constexpr std::size_t kPoseDiagnosticsMaxLineBytes = 1024;

// Writes the complete line into `out` (no terminator) and returns its length,
// or 0 if it does not fit `capacity`.
std::size_t formatPoseRuntimeDiagnostics(const PoseRuntimeDiagnostics& report,
                                         char* out,
                                         std::size_t capacity) noexcept;

// Receives one complete line. An implementation must return without waiting
// for the reader; false means the line was dropped.
class PoseDiagnosticsSink {
 public:
  virtual ~PoseDiagnosticsSink() = default;
  virtual bool tryWriteLine(const char* line, std::size_t length) noexcept = 0;
};

// The process's stderr, only when it is a pipe, and only when the write cannot
// wait for the reader. Used on the thread that writes every other stderr line
// of the route (the coordinator thread); it restores the pipe's blocking mode
// before returning, so other stderr output is unaffected.
class StderrPoseDiagnosticsSink final : public PoseDiagnosticsSink {
 public:
  bool tryWriteLine(const char* line, std::size_t length) noexcept override;

 private:
  // The previous line was cut short: the next one starts on a new line, so
  // the receiver discards only the fragment.
  bool resynchronize_ = false;
};

}  // namespace lvk::tracker
