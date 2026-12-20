// v0.16.0 Phase E / E6-QW-B4 (AL-0): qualification target for the contained
// tracker admission capability and the multi-region startup gate
// (contained_tracker_admission.h). Windows only; test seam only; never a
// production binary. Driven by tools/check-electron-contained-tracker-admission.mjs.
//
//   lvk-contained-admission-smoke --case <name> <synthetic-helper>
//       One in-process case per process (the E0d decision latch is
//       process-wide). Each case creates its own handles and calls the shared
//       admission implementation.
//
//   lvk-contained-admission-smoke [<locator>] --tracker-role
//       --qualification both|host-prerequisite|unqualified|prerequisite-unmet
//       --helper <synthetic-helper> --stop-file <path> [--pause-in-gate]
//       The connected Native Core path, launched by the actual Electron
//       adapter (apps/desktop/native/windows-job-owner) with its locator at
//       argv[1]. It runs the production gate function with the named
//       qualification evidence (the only test seam: the compiled
//       qualified-platform set stays empty), then on a Contained decision
//       creates one real contained helper session (inner Job) and one
//       worst-case inheritance probe (bInheritHandles without a handle list),
//       reports, and waits for the stop file.
//
//   lvk-contained-admission-smoke --inherit-probe <locator-value>
//       Reports whether a handle with that value is an event in this process.
//
// Output is fixed tokens only ("[admission] ..." on stdout; FAILED lines on
// stderr). No handle value or path is printed; the tracker role's
// "[admission-internal] helper-pid=" and "probe-pid=" lines are consumed by
// the checker's owner fixtures for exact-handle observation and never
// printed by the checker. A refused gate writes
// the unchanged OD-17(b) line to stderr and exits with its code, as
// lvk-tracker-core does.

#ifndef _WIN32
#error "lvk-contained-admission-smoke is Windows-only"
#endif

#ifndef NOMINMAX
#define NOMINMAX
#endif
#define WIN32_LEAN_AND_MEAN
#include <windows.h>

#include <atomic>
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <iostream>
#include <string>
#include <thread>
#include <vector>

#include "contained_tracker_admission.h"
#include "containment_setup.h"
#include "helper_process_session.h"
#include "windows_multi_region_prerequisite.h"

namespace {

using lvk::tracker::ContainedAdmissionVerdict;
using lvk::tracker::ContainmentDecisionKind;
using lvk::tracker::ContainmentQualification;
using lvk::tracker::HelperLaunchContainment;
using lvk::tracker::HelperProcessSession;
using lvk::tracker::HelperSessionConfig;
using lvk::tracker::kContainedAdmissionLocatorPrefix;
namespace admission_seam = lvk::tracker::contained_admission_test_seam;

int gFailures = 0;

void expect(bool ok, const char* what) {
  if (!ok) {
    ++gFailures;
    std::cerr << "[contained-admission-smoke] FAILED: " << what << "\n";
  }
}

void line(const std::string& text) {
  std::cout << "[admission] " << text << "\n" << std::flush;
}

const char* yesNo(bool value) { return value ? "yes" : "no"; }

std::string locatorFor(HANDLE handle) {
  char buffer[32] = {};
  std::snprintf(buffer, sizeof(buffer), "0x%llx",
                static_cast<unsigned long long>(
                    reinterpret_cast<std::uintptr_t>(handle)));
  return std::string(kContainedAdmissionLocatorPrefix) + buffer;
}

bool handleOpen(HANDLE handle) {
  DWORD flags = 0;
  return GetHandleInformation(handle, &flags) != FALSE;
}

// An event handle with exactly `access`, optionally signaled. The creating
// handle is closed, so the returned handle is the only one.
HANDLE makeEvent(bool signaled, DWORD access) {
  HANDLE full = CreateEventW(nullptr, TRUE, signaled ? TRUE : FALSE, nullptr);
  if (full == nullptr) {
    return nullptr;
  }
  HANDLE restricted = nullptr;
  const BOOL ok = DuplicateHandle(GetCurrentProcess(), full,
                                  GetCurrentProcess(), &restricted, access,
                                  FALSE, 0);
  CloseHandle(full);
  return ok ? restricted : nullptr;
}

bool alwaysInJob(bool& inJob) noexcept {
  inJob = true;
  return true;
}
bool neverInJob(bool& inJob) noexcept {
  inJob = false;
  return true;
}
bool membershipQueryFails(bool&) noexcept { return false; }

struct Arguments {
  std::vector<std::string> storage;
  std::vector<char*> pointers;
  explicit Arguments(std::vector<std::string> values)
      : storage(std::move(values)) {
    for (std::string& value : storage) {
      pointers.push_back(value.data());
    }
  }
};

// Runs one consume call over {self, extra...} and checks the verdict, that
// the locator was removed exactly when one was located, and that the other
// arguments keep their order.
void consumeCase(const char* name, std::vector<std::string> extra,
                 ContainedAdmissionVerdict expected, bool locatorRemoved) {
  std::vector<std::string> values = {"self"};
  values.insert(values.end(), extra.begin(), extra.end());
  Arguments arguments(values);
  std::vector<char*> working = arguments.pointers;
  const auto start = std::chrono::steady_clock::now();
  const ContainedAdmissionVerdict verdict =
      lvk::tracker::consumeContainedTrackerAdmission(working);
  const auto elapsedMs = std::chrono::duration_cast<std::chrono::milliseconds>(
                             std::chrono::steady_clock::now() - start)
                             .count();
  std::vector<std::string> remaining;
  for (char* value : working) {
    remaining.emplace_back(value);
  }
  std::vector<std::string> expectedRemaining;
  bool removed = false;
  for (const std::string& value : values) {
    if (!removed && locatorRemoved &&
        value.rfind(kContainedAdmissionLocatorPrefix, 0) == 0) {
      removed = true;
      continue;
    }
    expectedRemaining.push_back(value);
  }
  const bool ok = verdict == expected && remaining == expectedRemaining &&
                  elapsedMs < 1000;
  if (!ok) {
    std::cerr << "[contained-admission-smoke] FAILED: " << name
              << " verdict=" << lvk::tracker::containedAdmissionVerdictLabel(verdict)
              << " expected="
              << lvk::tracker::containedAdmissionVerdictLabel(expected) << "\n";
    ++gFailures;
  }
  line(std::string("vector ") + name + " verdict=" +
       lvk::tracker::containedAdmissionVerdictLabel(verdict) +
       " result=" + (ok ? "pass" : "fail"));
}

int caseLocatorVectors() {
  admission_seam::setMembershipQuery(alwaysInJob);
  const std::string prefix = kContainedAdmissionLocatorPrefix;
  consumeCase("missing", {"--tracker-role", "x"},
              ContainedAdmissionVerdict::LocatorMissing, false);
  consumeCase("cli-only-text", {"--lvk-contained-admission", "0x10"},
              ContainedAdmissionVerdict::LocatorMissing, false);
  consumeCase("ambiguous", {prefix + "0x10", prefix + "0x10"},
              ContainedAdmissionVerdict::LocatorAmbiguous, false);
  consumeCase("ambiguous-as-value", {prefix + "0x10", "--helper-arg",
                                     prefix + "0x14"},
              ContainedAdmissionVerdict::LocatorAmbiguous, false);
  consumeCase("misplaced", {"--x", prefix + "0x10"},
              ContainedAdmissionVerdict::LocatorMisplaced, true);
  const char* malformed[] = {"",          "0x",        "0X10",
                             "10",        "0x0",       "0x010",
                             "0x1",       "0x2",       "0x6",
                             "0xABC",     "0x123456780", "0xg0",
                             " 0x10",     "0x10 ",     "0x-4",
                             "0x+4",      "0x1c\t"};
  int index = 0;
  for (const char* text : malformed) {
    const std::string name = "malformed-" + std::to_string(index++);
    consumeCase(name.c_str(), {prefix + text, "--after"},
                ContainedAdmissionVerdict::LocatorMalformed, true);
  }
  return gFailures == 0 ? 0 : 1;
}

int caseHandleValidation() {
  admission_seam::setMembershipQuery(alwaysInJob);
  // A closed handle value: no open handle.
  {
    HANDLE gone = makeEvent(true, SYNCHRONIZE);
    const std::string locator = locatorFor(gone);
    CloseHandle(gone);
    consumeCase("closed-handle", {locator},
                ContainedAdmissionVerdict::HandleInvalid, true);
  }
  // A pipe (a foreign type) stays open.
  {
    HANDLE read = nullptr;
    HANDLE write = nullptr;
    expect(CreatePipe(&read, &write, nullptr, 0) != FALSE, "pipe");
    consumeCase("foreign-pipe", {locatorFor(read)},
                ContainedAdmissionVerdict::ObjectTypeMismatch, true);
    expect(handleOpen(read), "a foreign handle is left open");
    CloseHandle(read);
    CloseHandle(write);
  }
  // A signaled semaphore with SYNCHRONIZE only: not an event.
  {
    HANDLE semaphore = CreateSemaphoreW(nullptr, 1, 1, nullptr);
    HANDLE restricted = nullptr;
    DuplicateHandle(GetCurrentProcess(), semaphore, GetCurrentProcess(),
                    &restricted, SYNCHRONIZE, FALSE, 0);
    consumeCase("foreign-semaphore", {locatorFor(restricted)},
                ContainedAdmissionVerdict::ObjectTypeMismatch, true);
    expect(handleOpen(restricted), "a non-event handle is left open");
    CloseHandle(restricted);
    CloseHandle(semaphore);
  }
  // The process's own standard error, when it is a real handle: left usable.
  {
    HANDLE stderrHandle = GetStdHandle(STD_ERROR_HANDLE);
    if (stderrHandle != nullptr && stderrHandle != INVALID_HANDLE_VALUE &&
        (reinterpret_cast<std::uintptr_t>(stderrHandle) & 3u) == 0) {
      consumeCase("foreign-stderr", {locatorFor(stderrHandle)},
                  ContainedAdmissionVerdict::ObjectTypeMismatch, true);
      expect(handleOpen(stderrHandle), "standard error is left open");
    } else {
      line("vector foreign-stderr verdict=n/a result=pass");
    }
  }
  // Over-privileged events are refused and closed.
  for (const DWORD access : {static_cast<DWORD>(EVENT_ALL_ACCESS),
                             static_cast<DWORD>(SYNCHRONIZE |
                                                EVENT_MODIFY_STATE)}) {
    HANDLE event = makeEvent(true, access);
    consumeCase(access == EVENT_ALL_ACCESS ? "access-all" : "access-modify",
                {locatorFor(event)}, ContainedAdmissionVerdict::AccessMismatch,
                true);
    expect(!handleOpen(event), "an over-privileged event is closed");
  }
  // Unsignaled: refused without waiting, and closed.
  {
    HANDLE event = makeEvent(false, SYNCHRONIZE);
    consumeCase("unsignaled", {locatorFor(event), "--after"},
                ContainedAdmissionVerdict::Unsignaled, true);
    expect(!handleOpen(event), "an unsignaled capability is closed");
  }
  // Signaled, SYNCHRONIZE only: admitted and closed.
  {
    HANDLE event = makeEvent(true, SYNCHRONIZE);
    consumeCase("admitted", {locatorFor(event), "--after", "x"},
                ContainedAdmissionVerdict::Admitted, true);
    expect(!handleOpen(event), "an admitted capability is closed");
  }
  // The membership sanity check.
  {
    admission_seam::setMembershipQuery(neverInJob);
    HANDLE event = makeEvent(true, SYNCHRONIZE);
    consumeCase("not-in-job", {locatorFor(event)},
                ContainedAdmissionVerdict::NotInJob, true);
    expect(!handleOpen(event), "closed before the membership check");
    admission_seam::setMembershipQuery(membershipQueryFails);
    event = makeEvent(true, SYNCHRONIZE);
    consumeCase("membership-query-failed", {locatorFor(event)},
                ContainedAdmissionVerdict::MembershipQueryFailed, true);
    admission_seam::setMembershipQuery(nullptr);
    BOOL member = FALSE;
    const bool queried =
        IsProcessInJob(GetCurrentProcess(), nullptr, &member) != FALSE;
    event = makeEvent(true, SYNCHRONIZE);
    consumeCase("membership-real", {locatorFor(event)},
                !queried ? ContainedAdmissionVerdict::MembershipQueryFailed
                : member != FALSE ? ContainedAdmissionVerdict::Admitted
                                  : ContainedAdmissionVerdict::NotInJob,
                true);
    line(std::string("profile in-job=") + yesNo(queried && member != FALSE));
  }
  return gFailures == 0 ? 0 : 1;
}

// Observed by the after-admission hook, before E0d runs: a later look at the
// value could see a reused one (the inner Job handle created right after).
HANDLE gGateCapability = nullptr;
std::atomic<int> gGateHookCalls{0};
std::atomic<bool> gGateCapabilityOpenAtHook{true};

void observeGateCapability() noexcept {
  gGateHookCalls.fetch_add(1);
  gGateCapabilityOpenAtHook.store(handleOpen(gGateCapability));
}

// One gate evaluation per process (the decision latch is process-wide).
int caseGate(const std::string& name) {
  admission_seam::setMembershipQuery(alwaysInJob);
  admission_seam::setAfterAdmissionHook(observeGateCapability);
  ContainmentQualification qualification;
  bool signaled = true;
  if (name == "gate-unqualified") {
    qualification = {false, false};
  } else if (name == "gate-prerequisite-unmet") {
    qualification = {true, false};
  } else if (name == "gate-qualified-unsignaled") {
    qualification = {true, true};
    signaled = false;
  } else if (name == "gate-qualified-missing") {
    qualification = {true, true};
  } else if (name == "gate-experimental-prerequisite-unmet") {
    qualification = {false, false, true};
  } else if (name == "gate-experimental-missing" ||
             name == "gate-experimental-admitted") {
    qualification = {false, true, true};  // never qualified
  } else {
    qualification = {true, true};  // gate-admitted
  }
  HANDLE event = makeEvent(signaled, SYNCHRONIZE);
  gGateCapability = event;
  std::vector<std::string> values = {"self"};
  const bool missing = name == "gate-qualified-missing" ||
                       name == "gate-experimental-missing";
  const bool ineligible = name == "gate-unqualified" ||
                          name == "gate-prerequisite-unmet" ||
                          name == "gate-experimental-prerequisite-unmet";
  if (!missing) {
    values.push_back(locatorFor(event));
  }
  values.push_back("--after");
  Arguments arguments(values);
  std::vector<char*> working = arguments.pointers;
  const lvk::tracker::MultiRegionStartupGate gate =
      lvk::tracker::establishAdmittedMultiRegionDecision(qualification,
                                                         working);
  const auto established = lvk::tracker::establishedContainmentDecision();
  const auto holder = lvk::tracker::test_seam::inspectWindowsJobHolderForTest();
  const bool locatorKept = working.size() == values.size();
  line(name + " verdict=" +
       lvk::tracker::containedAdmissionVerdictLabel(gate.admission) +
       " decision=" + (gate.decision ? "contained" : "none") +
       " established=" +
       (!established ? "none"
        : established->kind() == ContainmentDecisionKind::Contained
            ? "contained"
            : established->kind() == ContainmentDecisionKind::Rejected
                ? "rejected"
                : "legacy") +
       " inner-ready=" + yesNo(holder.ready) +
       " locator-kept=" + yesNo(locatorKept) +
       " hook-calls=" + std::to_string(gGateHookCalls.load()) +
       " capability-open=" +
       yesNo(gGateHookCalls.load() > 0 ? gGateCapabilityOpenAtHook.load()
                                       : handleOpen(event)));
  if (ineligible) {
    expect(!gate.decision && gate.admission == ContainedAdmissionVerdict::NotExamined,
           "eligibility first: rejected before admission is examined");
    expect(established && established->kind() == ContainmentDecisionKind::Rejected,
           "E0d decided Rejected");
    expect(!holder.ready, "no inner Job");
    expect(locatorKept && handleOpen(event) && gGateHookCalls.load() == 0,
           "the capability is never touched");
  } else if (name == "gate-qualified-unsignaled" || missing) {
    expect(!gate.decision, "denied");
    expect(gate.admission == (signaled ? ContainedAdmissionVerdict::LocatorMissing
                                       : ContainedAdmissionVerdict::Unsignaled),
           "the admission verdict");
    expect(!established && gGateHookCalls.load() == 0,
           "a denial establishes no decision");
    expect(!holder.ready, "the inner Job is never prepared");
  } else {
    expect(gate.decision &&
               gate.decision->kind() == ContainmentDecisionKind::Contained &&
               gate.decision->launchContainment() ==
                   HelperLaunchContainment::WindowsJobObject,
           "Contained with the Windows Job policy");
    expect(gate.admission == ContainedAdmissionVerdict::Admitted, "admitted");
    expect(holder.ready, "the inner Job is prepared after admission");
    expect(!locatorKept && gGateHookCalls.load() == 1 &&
               !gGateCapabilityOpenAtHook.load(),
           "the locator is removed and the capability closed before E0d");
  }
  if (ineligible || missing) {
    CloseHandle(event);  // never consumed: still this case's own handle
  }
  return gFailures == 0 ? 0 : 1;
}

// ---- tracker role ------------------------------------------------------------

std::string gStopFile;

bool stopRequested() {
  return GetFileAttributesA(gStopFile.c_str()) != INVALID_FILE_ATTRIBUTES;
}

bool waitForStop(int boundMs) {
  const auto start = std::chrono::steady_clock::now();
  while (!stopRequested()) {
    if (std::chrono::steady_clock::now() - start >
        std::chrono::milliseconds(boundMs)) {
      return false;
    }
    std::this_thread::sleep_for(std::chrono::milliseconds(10));
  }
  return true;
}

void pauseInGate() noexcept {
  line("paused-in-gate");
  waitForStop(30000);
}

struct Probe {
  HANDLE process = nullptr;
  HANDLE stdinWrite = nullptr;
  HANDLE stdoutRead = nullptr;
};

// A worst-case child: every inheritable handle of this process is inherited
// (no handle list). It reports whether the capability's value names an event
// in its own handle table, then waits for its stdin to close.
bool startProbe(const std::string& selfPath, const std::string& value,
                Probe& probe, std::string& report) {
  SECURITY_ATTRIBUTES inherit{sizeof(inherit), nullptr, TRUE};
  HANDLE stdinRead = nullptr;
  HANDLE stdoutWrite = nullptr;
  if (CreatePipe(&stdinRead, &probe.stdinWrite, &inherit, 0) == FALSE ||
      CreatePipe(&probe.stdoutRead, &stdoutWrite, &inherit, 0) == FALSE) {
    return false;
  }
  SetHandleInformation(probe.stdinWrite, HANDLE_FLAG_INHERIT, 0);
  SetHandleInformation(probe.stdoutRead, HANDLE_FLAG_INHERIT, 0);
  STARTUPINFOA startup{};
  startup.cb = sizeof(startup);
  startup.dwFlags = STARTF_USESTDHANDLES;
  startup.hStdInput = stdinRead;
  startup.hStdOutput = stdoutWrite;
  startup.hStdError = GetStdHandle(STD_ERROR_HANDLE);
  std::string command = "\"" + selfPath + "\" --inherit-probe " + value;
  std::vector<char> buffer(command.begin(), command.end());
  buffer.push_back('\0');
  PROCESS_INFORMATION info{};
  const BOOL created =
      CreateProcessA(selfPath.c_str(), buffer.data(), nullptr, nullptr, TRUE,
                     0, nullptr, nullptr, &startup, &info);
  CloseHandle(stdinRead);
  CloseHandle(stdoutWrite);
  if (created == FALSE) {
    return false;
  }
  CloseHandle(info.hThread);
  probe.process = info.hProcess;
  char text[64] = {};
  DWORD read = 0;
  std::string received;
  while (received.find('\n') == std::string::npos &&
         ReadFile(probe.stdoutRead, text, sizeof(text) - 1, &read, nullptr) &&
         read > 0) {
    received.append(text, read);
  }
  report = received.substr(0, received.find('\n'));
  return true;
}

// True when `handle` is open here and names an event object.
bool isEventHandle(HANDLE handle) {
  DWORD flags = 0;
  if (GetHandleInformation(handle, &flags) == FALSE) {
    return false;
  }
  struct CountedName {
    USHORT length;
    USHORT maximumLength;
    PWSTR buffer;
  };
  using QueryFn = LONG(NTAPI*)(HANDLE, int, PVOID, ULONG, PULONG);
  const HMODULE ntdll = GetModuleHandleW(L"ntdll.dll");
  const auto query = reinterpret_cast<QueryFn>(reinterpret_cast<void*>(
      ntdll != nullptr ? GetProcAddress(ntdll, "NtQueryObject") : nullptr));
  alignas(8) unsigned char type[1024] = {};
  ULONG returned = 0;
  if (query == nullptr || query(handle, 2, type, sizeof(type), &returned) < 0) {
    return false;
  }
  const auto* name = reinterpret_cast<const CountedName*>(type);
  return name->buffer != nullptr && name->length == 10 &&
         std::memcmp(name->buffer, L"Event", 10) == 0;
}

int runInheritProbe(const char* value) {
  const unsigned long long parsed = std::strtoull(value, nullptr, 16);
  const bool present =
      parsed != 0 &&
      isEventHandle(reinterpret_cast<HANDLE>(static_cast<std::uintptr_t>(parsed)));
  std::printf("capability=%s\n", present ? "present" : "absent");
  std::fflush(stdout);
  char sink[16];
  DWORD read = 0;
  while (ReadFile(GetStdHandle(STD_INPUT_HANDLE), sink, sizeof(sink), &read,
                  nullptr) &&
         read > 0) {
  }
  return 0;
}

int runTrackerRole(int argc, char* argv[]) {
  std::string qualificationName;
  std::string helperPath;
  bool pause = false;
  std::string locatorValue;
  for (int i = 1; i < argc; ++i) {
    const std::string argument = argv[i];
    if (argument == "--qualification" && i + 1 < argc) {
      qualificationName = argv[++i];
    } else if (argument == "--helper" && i + 1 < argc) {
      helperPath = argv[++i];
    } else if (argument == "--stop-file" && i + 1 < argc) {
      gStopFile = argv[++i];
    } else if (argument == "--pause-in-gate") {
      pause = true;
    } else if (i == 1 &&
               argument.rfind(kContainedAdmissionLocatorPrefix, 0) == 0) {
      locatorValue =
          argument.substr(sizeof(kContainedAdmissionLocatorPrefix) - 1);
    }
  }
  ContainmentQualification qualification;
  if (qualificationName == "both") {
    qualification = {true, true};
  } else if (qualificationName == "host-prerequisite") {
    qualification = {true, lvk::tracker::windowsMultiRegionPrerequisiteMet()};
  } else if (qualificationName == "prerequisite-unmet") {
    qualification = {true, false};
  } else {
    qualification = {false, false};  // unqualified (the AL-0 shape)
  }
  if (pause) {
    admission_seam::setAfterAdmissionHook(pauseInGate);
  }
  std::vector<char*> arguments(argv, argv + argc);
  const lvk::tracker::MultiRegionStartupGate gate =
      lvk::tracker::establishAdmittedMultiRegionDecision(qualification,
                                                         arguments);
  line(std::string("gate verdict=") +
       lvk::tracker::containedAdmissionVerdictLabel(gate.admission) +
       " decision=" + (gate.decision ? "contained" : "none"));
  if (!gate.decision) {
    std::cerr << lvk::tracker::kContainmentStartupAbortDiagnostic << "\n";
    return lvk::tracker::kContainmentStartupAbortExitCode;
  }
  // The real contained helper launch (inner Job), authorized by the decision.
  HelperSessionConfig config;
  config.executablePath = helperPath;
  auto authorized = gate.decision->authorizeLaunch(config);
  expect(authorized.has_value(), "the decision authorizes the Face helper");
  HelperProcessSession* session =
      authorized ? new HelperProcessSession(std::move(*authorized)) : nullptr;
  const bool started = session != nullptr && session->start();
  const auto holder = lvk::tracker::test_seam::inspectWindowsJobHolderForTest();
  // Internal to the checker's owner fixtures (exact-handle observation of
  // the helper); the checker never prints it.
  std::cout << "[admission-internal] helper-pid="
            << (started ? session->testOnlyWindowsChildProcessId() : 0)
            << "\n";
  line(std::string("helper started=") + yesNo(started) +
       " verified=" + yesNo(started && session->testOnlyChildInWindowsJob()) +
       " inner-active=" + std::to_string(holder.activeProcesses));
  char self[MAX_PATH] = {};
  GetModuleFileNameA(nullptr, self, MAX_PATH);
  Probe probe;
  std::string report;
  const bool probed = startProbe(self, locatorValue.empty() ? "0" : locatorValue,
                                 probe, report);
  std::cout << "[admission-internal] probe-pid="
            << (probed ? GetProcessId(probe.process) : 0) << "\n";
  line(std::string("probe started=") + yesNo(probed) + " " + report);
  // The console this contained tree runs on (E6-QW-B4-R2): whether it has
  // a window, and how many processes share it. A private, windowless
  // console is shared by exactly the tracker, its helper, and the probe.
  const HWND consoleWindow = GetConsoleWindow();
  DWORD consoleProcesses[64] = {};
  const DWORD consoleCount = GetConsoleProcessList(consoleProcesses, 64);
  line(std::string("console window=") +
       (consoleWindow == nullptr                 ? "none"
        : IsWindowVisible(consoleWindow) != FALSE ? "visible"
                                                  : "hidden") +
       " processes=" + std::to_string(consoleCount));
  line("ready");
  const bool stopped = waitForStop(30000);
  const auto disposition =
      session != nullptr ? session->resolveChildCleanup()
                         : lvk::tracker::HelperChildCleanupDisposition{};
  delete session;
  if (probe.stdinWrite != nullptr) CloseHandle(probe.stdinWrite);
  if (probe.process != nullptr) {
    WaitForSingleObject(probe.process, 5000);
    CloseHandle(probe.process);
  }
  if (probe.stdoutRead != nullptr) CloseHandle(probe.stdoutRead);
  line(std::string("done stopped=") + yesNo(stopped) + " disposition=" +
       lvk::tracker::helperChildCleanupDispositionLabel(disposition));
  return gFailures == 0 ? 0 : 1;
}

}  // namespace

int main(int argc, char* argv[]) {
  for (int i = 1; i < argc; ++i) {
    if (std::strcmp(argv[i], "--tracker-role") == 0) {
      return runTrackerRole(argc, argv);
    }
  }
  if (argc == 3 && std::strcmp(argv[1], "--inherit-probe") == 0) {
    return runInheritProbe(argv[2]);
  }
  if (argc < 3 || std::strcmp(argv[1], "--case") != 0) {
    std::cerr << "usage: lvk-contained-admission-smoke --case <name> "
                 "<synthetic-helper> | --tracker-role ...\n";
    return 2;
  }
  const std::string name = argv[2];
  int status = 2;
  if (name == "locator-vectors") {
    status = caseLocatorVectors();
  } else if (name == "handle-validation") {
    status = caseHandleValidation();
  } else if (name.rfind("gate-", 0) == 0) {
    status = caseGate(name);
  } else {
    std::cerr << "unknown case\n";
    return 2;
  }
  line("case " + name + " result=" + (status == 0 ? "pass" : "fail"));
  return status;
}
