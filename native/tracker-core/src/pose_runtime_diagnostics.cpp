#include "pose_runtime_diagnostics.h"

#include <cstring>

#include "pose_recovery_policy.h"

#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#else
#include <limits.h>
#include <poll.h>
#include <sys/stat.h>
#include <unistd.h>
#endif

namespace lvk::tracker {
namespace {

// Bounded appends into a caller buffer; overflow is sticky.
class LineBuilder {
 public:
  LineBuilder(char* out, std::size_t capacity) noexcept
      : out_(out), capacity_(capacity) {}

  void text(const char* value) noexcept {
    const std::size_t length = std::strlen(value);
    if (overflow_ || length > capacity_ - size_) {
      overflow_ = true;
      return;
    }
    std::memcpy(out_ + size_, value, length);
    size_ += length;
  }

  // At most nine digits, no leading zero.
  void number(std::uint64_t value) noexcept {
    char digits[10];
    std::size_t at = sizeof(digits) - 1;
    digits[at] = '\0';
    std::uint64_t rest =
        value > kPoseDiagnosticsCap ? kPoseDiagnosticsCap : value;
    do {
      digits[--at] = static_cast<char>('0' + rest % 10u);
      rest /= 10u;
    } while (rest != 0u);
    text(digits + at);
  }

  void count(const char* key, std::uint64_t value) noexcept {
    text(key);
    number(value);
  }

  // last/mean/max in whole milliseconds; "-" where nothing was measured.
  void duration(const char* key, const PoseDurationAggregate& value,
                bool lastAvailable = true) noexcept {
    text(key);
    if (value.samples == 0) {
      text("-/-/-");
      return;
    }
    if (lastAvailable) {
      milliseconds(value.lastUs);
    } else {
      text("-");
    }
    text("/");
    milliseconds(value.totalUs / value.samples);
    text("/");
    milliseconds(value.maxUs);
  }

  std::size_t size() const noexcept { return overflow_ ? 0 : size_; }

 private:
  void milliseconds(std::uint64_t us) noexcept { number((us + 500u) / 1000u); }

  char* const out_;
  const std::size_t capacity_;
  std::size_t size_ = 0;
  bool overflow_ = false;
};

}  // namespace

const char* poseFailureReasonLabel(PoseFailureReason reason) noexcept {
  switch (reason) {
    case PoseFailureReason::None: return "none";
    case PoseFailureReason::LaunchFailure: return "launch-failure";
    case PoseFailureReason::ReadyTimeout: return "ready-timeout";
    case PoseFailureReason::ResultTimeout: return "result-timeout";
    case PoseFailureReason::FrameWriteTimeout: return "frame-write-timeout";
    case PoseFailureReason::FrameAckMismatch: return "frame-ack-mismatch";
    case PoseFailureReason::MalformedMessage: return "malformed-message";
    case PoseFailureReason::ChildExit: return "child-exit";
    case PoseFailureReason::StderrLimit: return "stderr-limit";
    case PoseFailureReason::Unknown: return "unknown";
  }
  return "unknown";
}

const char* poseDiagnosticsLaneLabel(PoseDiagnosticsLane lane) noexcept {
  switch (lane) {
    case PoseDiagnosticsLane::NotStarted: return "not-started";
    case PoseDiagnosticsLane::Starting: return "starting";
    case PoseDiagnosticsLane::Available: return "available";
    case PoseDiagnosticsLane::Failed: return "failed";
    case PoseDiagnosticsLane::Stopping: return "stopping";
    case PoseDiagnosticsLane::Stopped: return "stopped";
  }
  return "stopped";
}

std::size_t formatPoseRuntimeDiagnostics(const PoseRuntimeDiagnostics& report,
                                         char* out,
                                         std::size_t capacity) noexcept {
  LineBuilder line(out, capacity);
  line.text("[pose-diag] v=1 lane=");
  line.text(poseDiagnosticsLaneLabel(report.lane));
  line.text(" reason=");
  line.text(poseFailureReasonLabel(report.failureReason));
  line.count(" frames=", report.outputFrames);
  line.count(" offered=", report.offered);
  line.count(" superseded=", report.superseded);
  line.count(" skipped-lane=", report.skippedLaneUnavailable);
  line.count(" skipped-contention=", report.skippedContention);
  line.count(" missed-ticks=", report.missedTicks);
  line.count(" dispatched=", report.dispatched);
  line.count(" completed=", report.completed);
  line.count(" observed=", report.observed);
  line.count(" partial=", report.partial);
  line.count(" no-detection=", report.noDetection);
  line.count(" on-time=", report.onTime);
  line.count(" late=", report.late);
  line.count(" expired-dispatch=", report.expiredBeforeDispatch);
  line.count(" expired-publish=", report.expiredAtPublication);
  line.count(" expired-output=", report.expiredAtOutput);
  line.count(" snapshot-contention=", report.snapshotContention);
  line.duration(" frame-interval=", report.frameInterval);
  line.duration(" capture-submit=", report.captureToSubmit);
  line.duration(" capture-dispatch=", report.captureToDispatch);
  line.duration(" exchange=", report.exchange);
  line.duration(" result-wait=", report.resultWait);
  line.duration(" inference=", report.inference);
  line.duration(" capture-result=", report.captureToResult);
  line.duration(" observation-interval=", report.observationInterval);
  line.duration(" observation-age=", report.observationAge,
                report.observationAgeCurrent);
  // Terminator: a line cut short anywhere is not a valid report.
  line.text(" end\n");
  return line.size();
}

const char* poseRecoveryStateLabel(PoseRecoveryState state) noexcept {
  switch (state) {
    case PoseRecoveryState::Idle: return "idle";
    case PoseRecoveryState::Backoff: return "backoff";
    case PoseRecoveryState::Starting: return "starting";
    case PoseRecoveryState::Recovered: return "recovered";
    case PoseRecoveryState::Exhausted: return "exhausted";
    case PoseRecoveryState::Unrecoverable: return "unrecoverable";
  }
  return "unrecoverable";
}

std::size_t formatPoseRecoveryDiagnostics(const PoseRecoveryDiagnostics& report,
                                          char* out,
                                          std::size_t capacity) noexcept {
  LineBuilder line(out, capacity);
  line.text("[pose-recovery] v=1 state=");
  line.text(poseRecoveryStateLabel(report.state));
  line.count(" attempt=", report.attempt);
  line.count(" limit=", PoseRecoveryBudget::kMaxAttempts);
  line.text(" failure=");
  line.text(poseFailureReasonLabel(report.failure));
  line.count(" timeouts=", report.timeouts);
  line.count(" launched=", report.launched);
  line.count(" recovered=", report.recovered);
  line.count(" resets=", report.resets);
  line.text(" end\n");
  return line.size();
}

bool StderrPoseDiagnosticsSink::tryWriteLine(const char* line,
                                             std::size_t length) noexcept {
  // One write of the line, with a leading newline after a cut-short one.
  char buffer[1 + kPoseDiagnosticsMaxLineBytes];
  std::size_t size = 0;
  if (length == 0 || length > kPoseDiagnosticsMaxLineBytes) {
    return false;
  }
  if (resynchronize_) {
    buffer[size++] = '\n';
  }
  std::memcpy(buffer + size, line, length);
  size += length;

#ifdef _WIN32
  const HANDLE handle = GetStdHandle(STD_ERROR_HANDLE);
  if (handle == nullptr || handle == INVALID_HANDLE_VALUE ||
      GetFileType(handle) != FILE_TYPE_PIPE) {
    return false;
  }
  // In PIPE_NOWAIT mode a write returns immediately with what fitted. The
  // system may refuse the mode while earlier output is still unread; the
  // report is then dropped, which is the intended bound.
  DWORD nowait = PIPE_READMODE_BYTE | PIPE_NOWAIT;
  if (!SetNamedPipeHandleState(handle, &nowait, nullptr, nullptr)) {
    return false;
  }
  DWORD written = 0;
  const BOOL ok = WriteFile(handle, buffer, static_cast<DWORD>(size), &written,
                            nullptr);
  DWORD wait = PIPE_READMODE_BYTE | PIPE_WAIT;
  SetNamedPipeHandleState(handle, &wait, nullptr, nullptr);
  const std::size_t accepted = ok ? static_cast<std::size_t>(written) : 0;
#else
  // Above PIPE_BUF a ready pipe could still block the write (POSIX).
  struct stat info {};
  if (size > PIPE_BUF || fstat(STDERR_FILENO, &info) != 0 ||
      !S_ISFIFO(info.st_mode)) {
    return false;
  }
  // The descriptor's flags stay untouched (stdout may share its open file
  // description). A pipe is writable only when PIPE_BUF bytes fit, and this
  // thread is its only writer in the process.
  pollfd ready{};
  ready.fd = STDERR_FILENO;
  ready.events = POLLOUT;
  if (poll(&ready, 1, 0) != 1 || ready.revents != POLLOUT) {
    return false;
  }
  const ssize_t written = write(STDERR_FILENO, buffer, size);
  const std::size_t accepted =
      written > 0 ? static_cast<std::size_t>(written) : 0;
#endif
  if (accepted == 0) {
    return false;  // nothing reached the pipe; an earlier fragment stays
  }
  resynchronize_ = accepted != size;
  return !resynchronize_;
}

}  // namespace lvk::tracker
