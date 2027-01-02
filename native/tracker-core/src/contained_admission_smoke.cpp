// v0.16.0 Phase E / E6-QW-B4 (AL-0): qualification target for the contained
// tracker admission capability and the multi-region startup gate
// (contained_tracker_admission.h). Windows only; test seam only; never a
// production binary. The cases are driven by
// tools/check-native-contained-admission.mjs, the tracker role by LVK Studio's
// windows_admission_tests.rs (apps/desktop-tauri/src-tauri).
//
//   lvk-contained-admission-smoke --case <name> <synthetic-helper>
//       One in-process case per process (the E0d decision latch is
//       process-wide). Each case creates its own handles and calls the shared
//       admission implementation.
//
//   lvk-contained-admission-smoke [<locator>] --tracker-role
//       --qualification both|host-prerequisite|unqualified|prerequisite-unmet
//       --helper <synthetic-helper> --stop-file <path> [--pause-in-gate]
//       The connected Native Core path, launched by the actual LVK Studio
//       launcher (native_runtime/windows_admission.rs) with its locator at
//       argv[1]. It runs the production gate function with the named
//       qualification evidence (the only test seam: the compiled
//       qualified-platform set stays empty), then on a Contained decision
//       creates one real contained helper session (inner Job) and one
//       worst-case inheritance probe (bInheritHandles without a handle list),
//       reports, and waits for the stop file.
//
//   lvk-contained-admission-smoke --inherit-probe <locator-value>
//       Reports what the handle with that value is in this process. Its parent
//       decides whether that is the capability (see "the worst-case probe").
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
#include <deque>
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

std::string valueOf(HANDLE handle) {
  char buffer[32] = {};
  std::snprintf(buffer, sizeof(buffer), "0x%llx",
                static_cast<unsigned long long>(
                    reinterpret_cast<std::uintptr_t>(handle)));
  return buffer;
}

std::string locatorFor(HANDLE handle) {
  return kContainedAdmissionLocatorPrefix + valueOf(handle);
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

// ---- the worst-case probe -----------------------------------------------------
//
// A child that inherits every inheritable handle of this process (no handle
// list). An inherited handle keeps its value, so an unclosed capability is in
// the slot that its locator names. (The owners count the handles to the object
// at "ready", which also finds one with another value.) But the value does not
// identify it: a closed value is reused, also by the events that the probe's
// own startup creates. So the probe only reports what its slot holds, and this
// process compares that object with the original one, of which it keeps a
// witness.

// Closes its handle on every path.
class ScopedHandle {
 public:
  explicit ScopedHandle(HANDLE handle = nullptr) : handle_(handle) {}
  ~ScopedHandle() { reset(); }
  ScopedHandle(const ScopedHandle&) = delete;
  ScopedHandle& operator=(const ScopedHandle&) = delete;
  HANDLE get() const { return handle_; }
  void reset(HANDLE handle = nullptr) {
    if (handle_ != nullptr) {
      CloseHandle(handle_);
    }
    handle_ = handle;
  }

 private:
  HANDLE handle_;
};

// The inverse of valueOf().
HANDLE handleOf(const std::string& value) {
  return reinterpret_cast<HANDLE>(static_cast<std::uintptr_t>(
      std::strtoull(value.c_str(), nullptr, 16)));
}

// NtQueryObject, as in contained_tracker_admission.cpp.
constexpr int kObjectBasicInformation = 0;
constexpr int kObjectTypeInformation = 2;

LONG queryObject(HANDLE handle, int information, void* data, ULONG size) {
  using QueryFn = LONG(NTAPI*)(HANDLE, int, PVOID, ULONG, PULONG);
  const HMODULE ntdll = GetModuleHandleW(L"ntdll.dll");
  const auto query = reinterpret_cast<QueryFn>(reinterpret_cast<void*>(
      ntdll != nullptr ? GetProcAddress(ntdll, "NtQueryObject") : nullptr));
  ULONG returned = 0;
  return query != nullptr ? query(handle, information, data, size, &returned)
                          : -1;
}

// What `handle` is in this process: "closed", "event", "other", or
// "unreadable" when that cannot be told.
const char* slotOf(HANDLE handle) {
  struct CountedName {
    USHORT length;
    USHORT maximumLength;
    PWSTR buffer;
  };
  alignas(8) unsigned char type[1024] = {};
  const LONG status =
      queryObject(handle, kObjectTypeInformation, type, sizeof(type));
  if (status == static_cast<LONG>(STATUS_INVALID_HANDLE)) {
    return "closed";
  }
  const auto* name = reinterpret_cast<const CountedName*>(type);
  if (status < 0 || name->buffer == nullptr) {
    return "unreadable";
  }
  return name->length == 10 && std::memcmp(name->buffer, L"Event", 10) == 0
             ? "event"
             : "other";
}

// The number of handles to this object in all processes, or 0.
ULONG handlesToObject(HANDLE handle) {
  struct {
    ULONG attributes;
    ACCESS_MASK grantedAccess;
    ULONG handleCount;
    ULONG pointerCount;
    ULONG reserved[10];
  } basic{};
  return queryObject(handle, kObjectBasicInformation, &basic, sizeof(basic)) < 0
             ? 0
             : basic.handleCount;
}

// A reference to the capability object for comparisons only. It is not
// inheritable, grants no more than the capability does, and never reaches the
// gate, which still has to close the original handle itself.
HANDLE witnessOf(HANDLE capability) {
  HANDLE witness = nullptr;
  return DuplicateHandle(GetCurrentProcess(), capability, GetCurrentProcess(),
                         &witness, 0, FALSE, DUPLICATE_SAME_ACCESS) != FALSE
             ? witness
             : nullptr;
}

// "Absent" is a finding, too: whatever cannot be observed is "unverified".
enum class Sighting { Present, Absent, Unverified };

const char* sightingLabel(Sighting sighting) {
  switch (sighting) {
    case Sighting::Present: return "present";
    case Sighting::Absent: return "absent";
    case Sighting::Unverified: break;
  }
  return "unverified";
}

// Whether both handles of this process refer to the same kernel object.
// CompareObjectHandles (Windows 10, Windows Server 2016) needs no access right.
Sighting compareWithWitness(HANDLE handle, HANDLE witness) {
  using CompareFn = BOOL(WINAPI*)(HANDLE, HANDLE);
  const HMODULE kernelBase = GetModuleHandleW(L"kernelbase.dll");
  const auto compare = reinterpret_cast<CompareFn>(reinterpret_cast<void*>(
      kernelBase != nullptr ? GetProcAddress(kernelBase, "CompareObjectHandles")
                            : nullptr));
  if (compare == nullptr) {
    return Sighting::Unverified;
  }
  SetLastError(ERROR_SUCCESS);
  if (compare(handle, witness) != FALSE) {
    return Sighting::Present;
  }
  return GetLastError() == ERROR_NOT_SAME_OBJECT ? Sighting::Absent
                                                 : Sighting::Unverified;
}

struct Probe {
  ScopedHandle process;
  ScopedHandle stdinWrite;
  ScopedHandle stdoutRead;
  std::string slot;  // as reported by the probe

  ~Probe() { stop(); }

  // True when it was running and has ended by itself.
  bool stop() {
    stdinWrite.reset();
    DWORD exitCode = 1;
    const bool ended =
        process.get() != nullptr &&
        WaitForSingleObject(process.get(), 5000) == WAIT_OBJECT_0 &&
        GetExitCodeProcess(process.get(), &exitCode) != FALSE && exitCode == 0;
    if (process.get() != nullptr && !ended) {
      TerminateProcess(process.get(), 1);
      WaitForSingleObject(process.get(), 5000);
    }
    process.reset();
    stdoutRead.reset();
    return ended;
  }
};

// Whether the slot `value` of `process`, which reported `slot` for it, holds
// the object of `witness`.
Sighting findCapability(HANDLE process, const std::string& slot, HANDLE value,
                        HANDLE witness) {
  if (witness == nullptr) {
    return Sighting::Unverified;
  }
  if (slot == "closed" || slot == "other") {
    return Sighting::Absent;  // the capability is an event
  }
  if (slot != "event") {
    return Sighting::Unverified;
  }
  HANDLE copy = nullptr;
  if (DuplicateHandle(process, value, GetCurrentProcess(), &copy, 0, FALSE,
                      DUPLICATE_SAME_ACCESS) == FALSE) {
    // Found closed in a process that still runs: an event of its own, because
    // nothing closes an inherited capability there.
    return GetLastError() == ERROR_INVALID_HANDLE &&
                   WaitForSingleObject(process, 0) == WAIT_TIMEOUT
               ? Sighting::Absent
               : Sighting::Unverified;
  }
  const ScopedHandle object(copy);
  return compareWithWitness(object.get(), witness);
}

// Starts a probe for the slot `value` ("0x...") and waits for its report. It
// runs until its stdin is closed.
bool startProbe(const std::string& value, Probe& probe) {
  char self[MAX_PATH] = {};
  GetModuleFileNameA(nullptr, self, MAX_PATH);
  SECURITY_ATTRIBUTES inherit{sizeof(inherit), nullptr, TRUE};
  HANDLE read = nullptr;
  HANDLE write = nullptr;
  if (CreatePipe(&read, &write, &inherit, 0) == FALSE) {
    return false;
  }
  ScopedHandle stdinRead(read);
  probe.stdinWrite.reset(write);
  if (CreatePipe(&read, &write, &inherit, 0) == FALSE) {
    return false;
  }
  probe.stdoutRead.reset(read);
  ScopedHandle stdoutWrite(write);
  SetHandleInformation(probe.stdinWrite.get(), HANDLE_FLAG_INHERIT, 0);
  SetHandleInformation(probe.stdoutRead.get(), HANDLE_FLAG_INHERIT, 0);
  STARTUPINFOA startup{};
  startup.cb = sizeof(startup);
  startup.dwFlags = STARTF_USESTDHANDLES;
  startup.hStdInput = stdinRead.get();
  startup.hStdOutput = stdoutWrite.get();
  startup.hStdError = GetStdHandle(STD_ERROR_HANDLE);
  std::string command =
      "\"" + std::string(self) + "\" --inherit-probe " + value;
  std::vector<char> buffer(command.begin(), command.end());
  buffer.push_back('\0');
  PROCESS_INFORMATION info{};
  if (CreateProcessA(self, buffer.data(), nullptr, nullptr, TRUE, 0, nullptr,
                     nullptr, &startup, &info) == FALSE) {
    return false;
  }
  CloseHandle(info.hThread);
  probe.process.reset(info.hProcess);
  stdinRead.reset();
  stdoutWrite.reset();
  char text[64] = {};
  DWORD count = 0;
  std::string received;
  while (received.find('\n') == std::string::npos &&
         ReadFile(probe.stdoutRead.get(), text, sizeof(text), &count,
                  nullptr) &&
         count > 0) {
    received.append(text, count);
  }
  const std::string prefix = "slot=";
  if (received.rfind(prefix, 0) == 0) {
    probe.slot = received.substr(
        prefix.size(), received.find_first_of("\r\n") - prefix.size());
  }
  return true;
}

int runInheritProbe(const char* value) {
  const HANDLE handle = handleOf(value);
  std::printf("slot=%s\n", handle != nullptr ? slotOf(handle) : "unreadable");
  std::fflush(stdout);
  char sink[16];
  DWORD read = 0;
  while (ReadFile(GetStdHandle(STD_INPUT_HANDLE), sink, sizeof(sink), &read,
                  nullptr) &&
         read > 0) {
  }
  return 0;
}

void makeInheritable(HANDLE handle) {
  expect(SetHandleInformation(handle, HANDLE_FLAG_INHERIT,
                              HANDLE_FLAG_INHERIT) != FALSE,
         "a handle is made inheritable");
}

// Creates unrelated events, and keeps them all, until one gets the handle
// value `closed`. Null: another thread of this process has taken that value.
HANDLE reuseValue(HANDLE closed, std::deque<ScopedHandle>& events) {
  while (events.size() < 4096) {
    events.emplace_back(CreateEventW(nullptr, TRUE, TRUE, nullptr));
    if (events.back().get() == closed) {
      return closed;
    }
  }
  return nullptr;
}

// The verdict about real probes, with the production check consuming the
// capability.
int caseCapabilityProbe() {
  admission_seam::setMembershipQuery(alwaysInJob);
  std::string slot;
  const auto look = [&slot](HANDLE value, HANDLE witness) {
    Probe probe;
    expect(startProbe(valueOf(value), probe), "a probe starts");
    slot = probe.slot;
    const Sighting sighting =
        findCapability(probe.process.get(), slot, value, witness);
    expect(probe.stop(), "a probe ends by itself");
    return sighting;
  };

  // The value of the consumed capability, reused by an unrelated event.
  constexpr int kReuses = 25;
  int reuses = 0;
  int mistaken = 0;
  for (int round = 0; reuses < kReuses && round < 4 * kReuses; ++round) {
    const HANDLE capability = makeEvent(true, SYNCHRONIZE);
    const ScopedHandle witness(witnessOf(capability));
    makeInheritable(capability);
    // Positive control: this probe does inherit the capability.
    expect(look(capability, witness.get()) == Sighting::Present,
           "an inherited capability is found");
    Arguments arguments({"self", locatorFor(capability)});
    expect(lvk::tracker::consumeContainedTrackerAdmission(arguments.pointers) ==
               ContainedAdmissionVerdict::Admitted,
           "the capability is admitted");
    expect(handlesToObject(witness.get()) == 1,
           "the capability is closed everywhere");
    std::deque<ScopedHandle> events;
    const HANDLE unrelated = reuseValue(capability, events);
    if (unrelated == nullptr) {
      continue;
    }
    ++reuses;
    makeInheritable(unrelated);
    mistaken += look(unrelated, witness.get()) == Sighting::Absent ? 0 : 1;
    expect(slot == "event", "the probe inherits the unrelated event");
  }
  expect(reuses == kReuses, "the value of a closed capability is reused");

  // The values that a probe's own startup uses. It inherits no event.
  const ScopedHandle original(makeEvent(true, SYNCHRONIZE));
  int ownEvents = 0;
  for (std::uintptr_t value = 4; value <= 0x100; value += 4) {
    const Sighting sighting =
        look(reinterpret_cast<HANDLE>(value), original.get());
    mistaken += sighting == Sighting::Absent ? 0 : 1;
    ownEvents += slot == "event" ? 1 : 0;
  }
  expect(mistaken == 0, "no other object is mistaken for the capability");
  line("probe reuses=" + std::to_string(reuses) +
       " own-events=" + std::to_string(ownEvents) +
       " mistaken=" + std::to_string(mistaken));

  // An object of another type.
  {
    HANDLE read = nullptr;
    HANDLE write = nullptr;
    expect(CreatePipe(&read, &write, nullptr, 0) != FALSE, "pipe");
    const ScopedHandle ends[] = {ScopedHandle(read), ScopedHandle(write)};
    makeInheritable(read);
    expect(look(read, original.get()) == Sighting::Absent && slot == "other",
           "a pipe is not the capability");
  }

  // The witness itself never reaches a probe.
  {
    const ScopedHandle witness(witnessOf(original.get()));
    expect(look(witness.get(), witness.get()) == Sighting::Absent,
           "the witness is not inherited");
  }

  // A failed observation never counts as absence.
  {
    const HANDLE value = original.get();
    makeInheritable(value);
    Probe probe;
    expect(startProbe(valueOf(value), probe), "a probe starts");
    const HANDLE process = probe.process.get();
    const auto find = [&](HANDLE in, const char* reported, HANDLE witness) {
      return findCapability(in, reported, value, witness);
    };
    expect(find(process, "event", value) == Sighting::Present, "found");
    expect(find(process, "event", nullptr) == Sighting::Unverified,
           "without a witness");
    expect(find(process, "unreadable", value) == Sighting::Unverified,
           "an unreadable slot");
    expect(find(process, "", value) == Sighting::Unverified, "no report");
    expect(compareWithWitness(nullptr, value) == Sighting::Unverified,
           "a comparison that fails");
    HANDLE copy = nullptr;
    expect(DuplicateHandle(GetCurrentProcess(), process, GetCurrentProcess(),
                           &copy, SYNCHRONIZE, FALSE, 0) != FALSE,
           "a process handle without PROCESS_DUP_HANDLE");
    const ScopedHandle weak(copy);
    expect(find(weak.get(), "event", value) == Sighting::Unverified,
           "a slot that cannot be opened");
    expect(DuplicateHandle(GetCurrentProcess(), process, GetCurrentProcess(),
                           &copy, 0, FALSE, DUPLICATE_SAME_ACCESS) != FALSE,
           "a second process handle");
    const ScopedHandle ended(copy);
    expect(probe.stop(), "a probe ends by itself");
    expect(find(ended.get(), "event", value) == Sighting::Unverified,
           "a probe that has ended");
    expect(handlesToObject(value) == 1, "no handle is left");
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
  const HANDLE capability = handleOf(locatorValue);
  ScopedHandle witness(witnessOf(capability));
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
  Probe probe;
  const bool probed = startProbe(locatorValue, probe);
  std::cout << "[admission-internal] probe-pid="
            << (probed ? GetProcessId(probe.process.get()) : 0) << "\n";
  line(std::string("probe started=") + yesNo(probed) + " capability=" +
       sightingLabel(findCapability(probe.process.get(), probe.slot, capability,
                                    witness.get())));
  // From "ready" on, the owner's handle must be the only one to the object.
  witness.reset();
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
  probe.stop();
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
  } else if (name == "capability-probe") {
    status = caseCapabilityProbe();
  } else if (name.rfind("gate-", 0) == 0) {
    status = caseGate(name);
  } else {
    std::cerr << "unknown case\n";
    return 2;
  }
  line("case " + name + " result=" + (status == 0 ? "pass" : "fail"));
  return status;
}
