// #673: qualification of the Pose runtime diagnostics line, aggregates, and
// non-blocking stderr sink. The sink runs against a real pipe installed as
// this process's stderr, so every result is printed to stdout.
#include "pose_runtime_diagnostics.h"

#include <chrono>
#include <cstdint>
#include <cstdlib>
#include <iostream>
#include <limits>
#include <string>
#include <thread>
#include <vector>

#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#else
#include <cerrno>
#include <fcntl.h>
#include <unistd.h>
#endif

namespace {

using namespace lvk::tracker;
using Clock = std::chrono::steady_clock;

constexpr const char* kPrefix = "[pose-runtime-diagnostics-smoke] ";
long long gChecks = 0;
long long gFailures = 0;

void expect(bool condition, const std::string& label) {
  ++gChecks;
  if (!condition) {
    ++gFailures;
    std::cout << kPrefix << "FAILED: " << label << "\n";
  }
}

std::string format(const PoseRuntimeDiagnostics& report) {
  char line[kPoseDiagnosticsMaxLineBytes];
  const std::size_t length =
      formatPoseRuntimeDiagnostics(report, line, sizeof(line));
  return std::string(line, length);
}

// ---------------------------------------------------------------------------
// Grammar.

// The same text is the Rust receiver's parser fixture
// (pose_diagnostics.rs); the two must change together.
constexpr const char* kUnmeasuredLine =
    "[pose-diag] v=1 lane=not-started reason=none frames=0 offered=0 "
    "superseded=0 skipped-lane=0 skipped-contention=0 missed-ticks=0 "
    "dispatched=0 completed=0 observed=0 partial=0 no-detection=0 on-time=0 "
    "late=0 expired-dispatch=0 expired-publish=0 expired-output=0 "
    "snapshot-contention=0 frame-interval=-/-/- capture-submit=-/-/- "
    "capture-dispatch=-/-/- exchange=-/-/- result-wait=-/-/- inference=-/-/- "
    "capture-result=-/-/- observation-interval=-/-/- observation-age=-/-/- "
    "end\n";
constexpr const char* kMeasuredLine =
    "[pose-diag] v=1 lane=failed reason=result-timeout frames=1 offered=2 "
    "superseded=3 skipped-lane=4 skipped-contention=5 missed-ticks=6 "
    "dispatched=7 completed=8 observed=9 partial=10 no-detection=11 "
    "on-time=12 late=13 expired-dispatch=14 expired-publish=15 "
    "expired-output=16 snapshot-contention=17 frame-interval=33/35/36 "
    "capture-submit=0/0/0 capture-dispatch=40/40/40 exchange=50/50/50 "
    "result-wait=49/49/49 inference=-/-/- capture-result=90/90/90 "
    "observation-interval=200/200/200 observation-age=-/150/250 end\n";

void testGrammar() {
  expect(format(PoseRuntimeDiagnostics{}) == kUnmeasuredLine,
         "grammar: an unmeasured duration is unavailable, never 0");

  PoseRuntimeDiagnostics report;
  report.lane = PoseDiagnosticsLane::Failed;
  report.failureReason = PoseFailureReason::ResultTimeout;
  std::uint64_t next = 1;
  for (std::uint64_t* count :
       {&report.outputFrames, &report.offered, &report.superseded,
        &report.skippedLaneUnavailable, &report.skippedContention,
        &report.missedTicks, &report.dispatched, &report.completed,
        &report.observed, &report.partial, &report.noDetection, &report.onTime,
        &report.late, &report.expiredBeforeDispatch,
        &report.expiredAtPublication, &report.expiredAtOutput,
        &report.snapshotContention}) {
    *count = next++;
  }
  report.frameInterval.recordUs(36000);
  report.frameInterval.recordUs(33000);
  report.captureToSubmit.recordUs(0);  // a measured zero stays 0
  report.captureToDispatch.recordUs(40000);
  report.exchange.recordUs(50000);
  report.resultWait.recordMs(49.0);
  report.captureToResult.recordUs(90000);
  report.observationInterval.recordUs(200000);
  report.observationAge.recordUs(250000);
  report.observationAge.recordUs(50000);
  report.observationAgeCurrent = false;  // no record at the newest output
  // The frame interval's mean, 34.5 ms, rounds half up.
  expect(format(report) == kMeasuredLine, "grammar: every field, in order");
  report.observationAgeCurrent = true;
  expect(format(report).find(" observation-age=50/150/250 end\n") !=
             std::string::npos,
         "grammar: the current observation age");

  const PoseFailureReason reasons[] = {
      PoseFailureReason::None,          PoseFailureReason::LaunchFailure,
      PoseFailureReason::ReadyTimeout,  PoseFailureReason::ResultTimeout,
      PoseFailureReason::FrameWriteTimeout,
      PoseFailureReason::FrameAckMismatch,
      PoseFailureReason::MalformedMessage, PoseFailureReason::ChildExit,
      PoseFailureReason::StderrLimit,   PoseFailureReason::Unknown};
  const char* labels[] = {
      "none",          "launch-failure",      "ready-timeout",
      "result-timeout", "frame-write-timeout", "frame-ack-mismatch",
      "malformed-message", "child-exit",      "stderr-limit",
      "unknown"};
  for (std::size_t i = 0; i < std::size(reasons); ++i) {
    expect(std::string(poseFailureReasonLabel(reasons[i])) == labels[i],
           std::string("grammar: reason ") + labels[i]);
  }
  expect(std::string(poseFailureReasonLabel(
             static_cast<PoseFailureReason>(200))) == "unknown",
         "grammar: an unlisted reason is unknown");
}

// #676: the separate recovery line. The [pose-diag] literals above are the
// whole v=1 grammar and hold none of it.
void testRecoveryLine() {
  const auto text = [](const PoseRecoveryDiagnostics& report) {
    char line[kPoseDiagnosticsMaxLineBytes];
    return std::string(
        line, formatPoseRecoveryDiagnostics(report, line, sizeof(line)));
  };
  expect(text(PoseRecoveryDiagnostics{}) ==
             "[pose-recovery] v=1 state=idle attempt=0 limit=3 failure=none "
             "timeouts=0 launched=0 recovered=0 resets=0 end\n",
         "recovery: the initial line");
  PoseRecoveryDiagnostics report;
  report.state = PoseRecoveryState::Recovered;
  report.attempt = 2;
  report.failure = PoseFailureReason::ResultTimeout;
  report.timeouts = 6;
  report.launched = 5;
  report.recovered = 4;
  report.resets = 1;
  const std::string line = text(report);
  expect(line == "[pose-recovery] v=1 state=recovered attempt=2 limit=3 "
                 "failure=result-timeout timeouts=6 launched=5 recovered=4 "
                 "resets=1 end\n",
         "recovery: every field, in order");
  expect(line.rfind("[pose-diag]", 0) != 0,
         "recovery: never mistaken for a Pose report");

  const PoseRecoveryState states[] = {
      PoseRecoveryState::Idle,      PoseRecoveryState::Backoff,
      PoseRecoveryState::Starting,  PoseRecoveryState::Recovered,
      PoseRecoveryState::Exhausted, PoseRecoveryState::Unrecoverable};
  const char* labels[] = {"idle",      "backoff",   "starting",
                          "recovered", "exhausted", "unrecoverable"};
  for (std::size_t i = 0; i < std::size(states); ++i) {
    expect(std::string(poseRecoveryStateLabel(states[i])) == labels[i],
           std::string("recovery: state ") + labels[i]);
  }

  constexpr std::uint64_t kMax = std::numeric_limits<std::uint64_t>::max();
  report.state = PoseRecoveryState::Unrecoverable;
  report.failure = PoseFailureReason::FrameWriteTimeout;
  report.attempt = report.timeouts = report.launched = kMax;
  report.recovered = report.resets = kMax;
  const std::string widest = text(report);
  expect(!widest.empty() && widest.size() <= 256 &&
             widest.find("timeouts=999999999 ") != std::string::npos,
         "recovery: the largest line is short and its counts saturate");
  std::vector<char> tooShort(widest.size() - 1);
  expect(formatPoseRecoveryDiagnostics(report, tooShort.data(),
                                       tooShort.size()) == 0,
         "recovery: a line that does not fit is not produced");
}

void testBounds() {
  constexpr std::uint64_t kMax = std::numeric_limits<std::uint64_t>::max();
  PoseDurationAggregate saturated;
  saturated.recordUs(kMax);
  expect(saturated.lastUs == kPoseDiagnosticsCap &&
             saturated.maxUs == kPoseDiagnosticsCap,
         "bounds: a duration saturates");
  saturated.samples = kPoseDiagnosticsCap;
  saturated.totalUs = kPoseDiagnosticsCap * kPoseDiagnosticsCap;
  saturated.recordUs(5);
  expect(saturated.samples == kPoseDiagnosticsCap && saturated.lastUs == 5 &&
             saturated.totalUs / saturated.samples == kPoseDiagnosticsCap,
         "bounds: samples saturate without wrapping the mean");

  PoseRuntimeDiagnostics report;
  report.lane = PoseDiagnosticsLane::NotStarted;
  report.failureReason = PoseFailureReason::FrameWriteTimeout;
  for (std::uint64_t* count :
       {&report.outputFrames, &report.offered, &report.superseded,
        &report.skippedLaneUnavailable, &report.skippedContention,
        &report.missedTicks, &report.dispatched, &report.completed,
        &report.observed, &report.partial, &report.noDetection, &report.onTime,
        &report.late, &report.expiredBeforeDispatch,
        &report.expiredAtPublication, &report.expiredAtOutput,
        &report.snapshotContention}) {
    *count = kMax;
  }
  for (PoseDurationAggregate* duration :
       {&report.frameInterval, &report.captureToSubmit,
        &report.captureToDispatch, &report.exchange, &report.resultWait,
        &report.inference, &report.captureToResult,
        &report.observationInterval, &report.observationAge}) {
    *duration = saturated;
    duration->recordUs(kMax);
  }
  report.observationAgeCurrent = true;
  const std::string line = format(report);
  expect(!line.empty() && line.size() <= kPoseDiagnosticsMaxLineBytes,
         "bounds: the largest line fits");
  std::size_t run = 0;
  std::size_t longest = 0;
  for (const char c : line) {
    run = c >= '0' && c <= '9' ? run + 1 : 0;
    longest = run > longest ? run : longest;
  }
  expect(longest == 9, "bounds: no number has more than nine digits");

  std::vector<char> tooShort(line.size() - 1);
  expect(formatPoseRuntimeDiagnostics(report, tooShort.data(),
                                      tooShort.size()) == 0,
         "bounds: a line that does not fit is not produced");
}

void testDurations() {
  PoseDurationAggregate value;
  value.recordBetweenNs(10, 9);
  value.recordMs(-1.0);
  value.recordMs(std::numeric_limits<double>::quiet_NaN());
  expect(value.samples == 0, "durations: an invalid value is not a sample");
  value.recordBetweenNs(5, 5);
  expect(value.samples == 1 && value.lastUs == 0 && value.maxUs == 0,
         "durations: a measured zero is a sample");
  value.recordBetweenNs(std::numeric_limits<std::int64_t>::min(),
                        std::numeric_limits<std::int64_t>::max());
  value.recordMs(1e300);
  expect(value.samples == 3 && value.maxUs == kPoseDiagnosticsCap,
         "durations: extreme values saturate");
  value.recordMs(12.5);
  expect(value.lastUs == 12500, "durations: milliseconds");
}

// ---------------------------------------------------------------------------
// Sink.

#ifdef _WIN32
using PipeEnd = HANDLE;

// The process's stderr is the write end of a pipe of the default size, as
// LVK Studio creates it.
PipeEnd installStderrPipe() {
  HANDLE readEnd = nullptr;
  HANDLE writeEnd = nullptr;
  if (!CreatePipe(&readEnd, &writeEnd, nullptr, 0) ||
      !SetStdHandle(STD_ERROR_HANDLE, writeEnd)) {
    std::cout << kPrefix << "FAILED: fixture: pipe\n";
    std::exit(1);
  }
  return readEnd;
}

void closeStderr() { CloseHandle(GetStdHandle(STD_ERROR_HANDLE)); }

std::string readSome(PipeEnd end, std::size_t limit) {
  std::string data(limit, '\0');
  DWORD got = 0;
  if (!ReadFile(end, &data[0], static_cast<DWORD>(limit), &got, nullptr)) {
    got = 0;
  }
  data.resize(got);
  return data;
}

std::size_t takeUnread(PipeEnd end) {
  DWORD available = 0;
  return PeekNamedPipe(end, nullptr, 0, nullptr, &available, nullptr)
             ? available
             : 0;
}

// One ordinary blocking write, as std::cerr performs it.
std::size_t plainWrite(const std::string& data) {
  DWORD written = 0;
  WriteFile(GetStdHandle(STD_ERROR_HANDLE), data.data(),
            static_cast<DWORD>(data.size()), &written, nullptr);
  return written;
}
#else
using PipeEnd = int;

PipeEnd installStderrPipe() {
  int ends[2];
  if (pipe(ends) != 0 || dup2(ends[1], STDERR_FILENO) < 0) {
    std::cout << kPrefix << "FAILED: fixture: pipe\n";
    std::exit(1);
  }
  close(ends[1]);
  return ends[0];
}

void closeStderr() { close(STDERR_FILENO); }

std::string readSome(PipeEnd end, std::size_t limit) {
  std::string data(limit, '\0');
  ssize_t got = 0;
  do {
    got = read(end, &data[0], limit);
  } while (got < 0 && errno == EINTR);
  data.resize(got > 0 ? static_cast<std::size_t>(got) : 0);
  return data;
}

std::size_t takeUnread(PipeEnd end) {
  const int flags = fcntl(end, F_GETFL, 0);
  fcntl(end, F_SETFL, flags | O_NONBLOCK);
  std::size_t total = 0;
  for (;;) {
    const std::string data = readSome(end, 4096);
    if (data.empty()) break;
    total += data.size();
  }
  fcntl(end, F_SETFL, flags);
  return total;
}

std::size_t plainWrite(const std::string& data) {
  const ssize_t written = write(STDERR_FILENO, data.data(), data.size());
  return written > 0 ? static_cast<std::size_t>(written) : 0;
}
#endif

void testSink() {
  const std::string line = kUnmeasuredLine;
  StderrPoseDiagnosticsSink sink;

  PipeEnd reader = installStderrPipe();
  expect(sink.tryWriteLine(line.data(), line.size()),
         "sink: an empty pipe accepts one line");
  expect(readSome(reader, 4096) == line, "sink: exactly the line arrives");
  expect(!sink.tryWriteLine(line.data(), 0) &&
             !sink.tryWriteLine(line.data(), kPoseDiagnosticsMaxLineBytes + 1),
         "sink: an unbounded or empty line is refused");

  // Nobody reads: every attempt returns at once and the backlog is the
  // pipe's own bounded buffer.
  std::size_t accepted = 0;
  Clock::duration slowest{};
  bool lastAccepted = true;
  for (int i = 0; i < 2000; ++i) {
    const auto began = Clock::now();
    lastAccepted = sink.tryWriteLine(line.data(), line.size());
    const auto took = Clock::now() - began;
    slowest = took > slowest ? took : slowest;
    accepted += lastAccepted ? 1 : 0;
  }
  expect(accepted < 2000 && !lastAccepted,
         "sink: an unread pipe drops reports instead of waiting");
  expect(slowest < std::chrono::seconds(2), "sink: no attempt waited");

  // The blocking mode is intact: a plain write larger than the pipe waits
  // for the reader and completes in full, behind the unread reports ('#'
  // occurs in no report).
  constexpr std::size_t kLarge = 300000;
  std::size_t plain = 0;
  std::thread writer([&] { plain = plainWrite(std::string(kLarge, '#')); });
  std::size_t received = 0;
  while (received < kLarge) {
    const std::string data = readSome(reader, 4096);
    if (data.empty()) break;
    for (const char c : data) {
      received += c == '#' ? 1 : 0;
    }
  }
  writer.join();
  expect(plain == kLarge, "sink: ordinary stderr output still blocks and "
                          "completes after a refused report");

  // Drained again: reporting resumes, and after a cut-short line the next
  // one starts on its own line.
  expect(sink.tryWriteLine(line.data(), line.size()),
         "sink: reporting resumes once the pipe was read");
  std::string resumed = readSome(reader, 4096);
  if (!resumed.empty() && resumed.front() == '\n') {
    resumed.erase(0, 1);
  }
  expect(resumed == line, "sink: a complete line follows a dropped one");
  expect(takeUnread(reader) == 0, "sink: nothing else was written");

  // A receiver waiting in a read (LVK Studio's ordinary state).
  std::string waited;
  std::thread waiting([&] { waited = readSome(reader, 4096); });
  std::this_thread::sleep_for(std::chrono::milliseconds(100));
  expect(sink.tryWriteLine(line.data(), line.size()),
         "sink: a waiting reader receives the line");
  waiting.join();
  expect(waited == line, "sink: the waiting reader got exactly the line");

  closeStderr();
  expect(!sink.tryWriteLine(line.data(), line.size()),
         "sink: a closed stderr is refused");
}

}  // namespace

int main() {
  testGrammar();
  testRecoveryLine();
  testBounds();
  testDurations();
  testSink();
  if (gFailures != 0) {
    std::cout << kPrefix << gFailures << " of " << gChecks
              << " checks failed\n";
    return 1;
  }
  std::cout << kPrefix << "ok checks=" << gChecks << "\n";
  return 0;
}
