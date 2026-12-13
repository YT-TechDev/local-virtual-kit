// v0.16.0 Phase E / E6-QW-B2-R1 (AL-0): external per-session Job Object
// ownership qualification smoke (test-only; R-D2-1 is not resolved here).
//
//   lvk-helper-windows-external-job-smoke <synthetic-helper> --case <name>
//       [--iterations N]
//
// Cases:
//   external-owner           nested owner profile (owner inside a harness job)
//   external-owner-job-free  owner launched in no job; reports result=not-run
//                            when this process itself is in a job (no
//                            breakaway is ever requested)
//
// Topology of one session:
//
//   driver (this process)
//     H  harness job (KILL_ON_JOB_CLOSE, kept open; cleanup safety only;
//        absent in the job-free profile)
//       owner   (--parent-role external-owner; never a member of O)
//         O  outer job: one per session, unnamed, non-inheritable handle held
//            only by the owner, exactly JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
//           tracker (this executable; CREATE_SUSPENDED + JOB_LIST {O} + exact
//                    HANDLE_LIST; membership in O verified before
//                    ResumeThread, otherwise terminated unresumed)
//             I  the unchanged Native Core inner job (HelperProcessSession)
//               helper (lvk-synthetic-helper; member of I, O and H)
//
// The candidate owner mechanism exists only here, as test code. Production
// code (helper_process_session.cpp and every production target) is
// unchanged. The E0c-W smoke harness is reused verbatim by inclusion (its
// main() is renamed and unused) so that the host-job, exact-handle, and
// deadline-observation machinery is shared, not copied.
//
// The outer-only helper fixture is a legacy (HelperLaunchContainment::None)
// synthetic helper started by a test-only tracker role after the inner
// holder is prepared: it inherits O (and H) at creation but is never placed
// in I. Its absence from I is affirmed by a successful inner accounting
// query reporting zero active processes while the helper is alive.
//
// Output is fixed tokens and counts only ("[windows-job] b2r1 ..." lines on
// stdout, "[helper-windows-job-smoke] FAILED: ..." lines on stderr). No pid,
// HANDLE value, path, or raw helper output is printed; exit codes are the
// fixed test constants below. Internal "[parent] ..." pipe lines between
// the driver, owner, and tracker carry pids and are never printed.

#ifndef _WIN32
#error "lvk-helper-windows-external-job-smoke is Windows-only"
#endif

#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#define WIN32_LEAN_AND_MEAN
#include <windows.h>

#include <atomic>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <iostream>
#include <mutex>
#include <random>
#include <string>
#include <thread>
#include <vector>

#include "helper_cleanup_lane.h"
#include "helper_message.h"
#include "helper_process_cleanup_registry.h"
#include "helper_process_session.h"

// Reuse the E0c-W harness (anonymous-namespace helpers, parent roles).
#define main lvk_windows_job_smoke_main
#include "helper_windows_job_smoke.cpp"
#undef main

namespace {

// Fixed test exit codes (attribution of a termination to its requester).
constexpr UINT kRefusedExitCode = 0xB2;  // owner: unadmitted tracker
constexpr UINT kDrainExitCode = 0xB3;    // owner: TerminateJobObject(O)
constexpr DWORD kOwnerWaitMs = 5000;
constexpr int kSurvivorCheckMs = 300;
constexpr DWORD kSurvivalWindowMs = 500;

std::string hexCode(unsigned long value) {
  char text[16];
  std::snprintf(text, sizeof(text), "0x%lx", value);
  return text;
}

DWORD exitCodeOf(HANDLE process) {
  DWORD code = 0xffffffffu;
  if (process != nullptr) {
    GetExitCodeProcess(process, &code);
  }
  return code;
}

// ===========================================================================
// Owner (test-only external owner; one outer job per session).
// ===========================================================================
struct OwnerConfig {
  std::string kind = "session";
  bool killOnClose = true;
  std::string verifyFault = "none";   // none | not-member | query-failure
  std::string resolveFault = "none";  // none | termination-unconfirmed |
                                      // drain-unconfirmed |
                                      // helper-termination-unconfirmed
};

std::string trackerArguments(const std::string& kind) {
  if (kind == "session") return "tracker-session";
  if (kind == "outer-only") return "tracker-outer-only";
  if (kind == "blocking") return "tracker-blocking";
  if (kind == "checkpoint-setup") return "pause-after-setup";
  if (kind == "checkpoint-ready-wait") return "pause-in-ready-wait";
  if (kind == "checkpoint-pose-ready-wait") return "pause-in-pose-ready-wait";
  // checkpoint-after-ready (the reused E0c-W role)
  return "hold-blocking --lane face --containment job";
}

bool isCheckpoint(const std::string& kind) {
  return kind.rfind("checkpoint-", 0) == 0;
}

struct OwnerState {
  HANDLE outer = nullptr;
  OwnedParent tracker;
  HANDLE helper = nullptr;  // exact handle, opened while the tracker held it
  bool resolved = true;     // the last session's end is fully confirmed
  std::string reason = "none";
};

std::string readStdinCommand() {
  const HANDLE input = GetStdHandle(STD_INPUT_HANDLE);
  std::string command;
  for (int i = 0; i < 64; ++i) {
    char c = 0;
    DWORD read = 0;
    if (!ReadFile(input, &c, 1, &read, nullptr) || read == 0) {
      return command.empty() ? "eof" : command;
    }
    if (c == '\n') {
      break;
    }
    if (c != '\r') {
      command.push_back(c);
    }
  }
  return command;
}

// The tracker is created suspended with JOB_LIST {outer} and an exact
// HANDLE_LIST (its stdin read end and merged output write end). The outer
// handle is never inheritable and never listed.
bool launchTrackerSuspended(HANDLE outer, const std::string& arguments,
                            OwnedParent& tracker) {
  SECURITY_ATTRIBUTES inherit{sizeof(SECURITY_ATTRIBUTES), nullptr, TRUE};
  HANDLE outRead = nullptr;
  HANDLE outWrite = nullptr;
  HANDLE inRead = nullptr;
  HANDLE inWrite = nullptr;
  if (!CreatePipe(&outRead, &outWrite, &inherit, 0)) {
    return false;
  }
  if (!CreatePipe(&inRead, &inWrite, &inherit, 0)) {
    CloseHandle(outRead);
    CloseHandle(outWrite);
    return false;
  }
  SetHandleInformation(outRead, HANDLE_FLAG_INHERIT, 0);
  SetHandleInformation(inWrite, HANDLE_FLAG_INHERIT, 0);
  SIZE_T size = 0;
  InitializeProcThreadAttributeList(nullptr, 2, 0, &size);
  std::vector<char> storage(size);
  auto* attributes =
      reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(storage.data());
  HANDLE inherited[2] = {inRead, outWrite};
  HANDLE jobs[1] = {outer};
  const bool initialized =
      InitializeProcThreadAttributeList(attributes, 2, 0, &size) != FALSE;
  bool ok = initialized &&
            UpdateProcThreadAttribute(attributes, 0,
                                      PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                                      inherited, sizeof(inherited), nullptr,
                                      nullptr) != FALSE &&
            UpdateProcThreadAttribute(attributes, 0,
                                      PROC_THREAD_ATTRIBUTE_JOB_LIST, jobs,
                                      sizeof(jobs), nullptr, nullptr) != FALSE;
  PROCESS_INFORMATION info{};
  if (ok) {
    STARTUPINFOEXA startup{};
    startup.StartupInfo.cb = sizeof(startup);
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = inRead;
    startup.StartupInfo.hStdOutput = outWrite;
    startup.StartupInfo.hStdError = outWrite;
    startup.lpAttributeList = attributes;
    std::string commandLine = "\"" + gSelfPath + "\" \"" + gHelperPath +
                              "\" --parent-role " + arguments;
    std::vector<char> buffer(commandLine.begin(), commandLine.end());
    buffer.push_back('\0');
    ok = CreateProcessA(nullptr, buffer.data(), nullptr, nullptr, TRUE,
                        CREATE_SUSPENDED | EXTENDED_STARTUPINFO_PRESENT,
                        nullptr, nullptr, &startup.StartupInfo, &info) != FALSE;
  }
  if (initialized) {
    DeleteProcThreadAttributeList(attributes);
  }
  CloseHandle(inRead);
  CloseHandle(outWrite);
  if (!ok) {
    CloseHandle(outRead);
    CloseHandle(inWrite);
    return false;
  }
  tracker.process = info.hProcess;
  tracker.thread = info.hThread;
  tracker.output = outRead;
  tracker.input = inWrite;
  return true;
}

struct Accounting {
  bool ok = false;
  long long active = -1;
  long long total = -1;
};

Accounting accountingOf(HANDLE job) {
  Accounting a;
  JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info{};
  if (job != nullptr &&
      QueryInformationJobObject(job, JobObjectBasicAccountingInformation,
                                &info, sizeof(info), nullptr)) {
    a.ok = true;
    a.active = static_cast<long long>(info.ActiveProcesses);
    a.total = static_cast<long long>(info.TotalProcesses);
  }
  return a;
}

// True only when the outer job's pid list was queried and is exactly
// {tracker, helper}.
bool outerListExactly(HANDLE job, DWORD trackerPid, DWORD helperPid) {
  std::vector<ULONG_PTR> storage(2 + 64, 0);
  auto* list =
      reinterpret_cast<JOBOBJECT_BASIC_PROCESS_ID_LIST*>(storage.data());
  if (!QueryInformationJobObject(
          job, JobObjectBasicProcessIdList, list,
          static_cast<DWORD>(storage.size() * sizeof(ULONG_PTR)), nullptr)) {
    return false;
  }
  if (list->NumberOfProcessIdsInList != 2 ||
      list->NumberOfAssignedProcesses != 2) {
    return false;
  }
  bool tracker = false;
  bool helper = false;
  for (DWORD i = 0; i < list->NumberOfProcessIdsInList; ++i) {
    const DWORD pid = static_cast<DWORD>(list->ProcessIdList[i]);
    tracker = tracker || pid == trackerPid;
    helper = helper || pid == helperPid;
  }
  return tracker && helper;
}

// Exact termination confirmation: a bounded wait on the exact handle. The
// test-only termination-unconfirmed fault waits on a duplicate without
// SYNCHRONIZE, so the wait fails and confirmation is never established.
bool confirmExit(const std::string& fault, HANDLE process, DWORD ms) {
  if (process == nullptr) {
    return false;
  }
  if (fault == "termination-unconfirmed") {
    HANDLE weak = nullptr;
    if (!DuplicateHandle(GetCurrentProcess(), process, GetCurrentProcess(),
                         &weak, PROCESS_QUERY_LIMITED_INFORMATION, FALSE, 0)) {
      return false;
    }
    const DWORD result = WaitForSingleObject(weak, ms);
    CloseHandle(weak);
    return result == WAIT_OBJECT_0;
  }
  return WaitForSingleObject(process, ms) == WAIT_OBJECT_0;
}

// Job drain confirmation: a successful accounting query of the outer job
// reporting zero active processes within the bound. A failed query is never
// retried into a pass. The test-only drain-unconfirmed fault queries a
// duplicate without JOB_OBJECT_QUERY, so the query fails.
bool confirmDrain(const std::string& fault, HANDLE outer, int ms,
                  long long& lastActive) {
  HANDLE job = outer;
  HANDLE weak = nullptr;
  if (fault == "drain-unconfirmed") {
    DuplicateHandle(GetCurrentProcess(), outer, GetCurrentProcess(), &weak,
                    JOB_OBJECT_TERMINATE, FALSE, 0);
    job = weak;
  }
  bool drained = false;
  const auto start = std::chrono::steady_clock::now();
  for (;;) {
    const Accounting a = accountingOf(job);
    lastActive = a.active;
    if (!a.ok) {
      break;
    }
    if (a.active == 0) {
      drained = true;
      break;
    }
    if (elapsedMs(start) > ms) {
      break;
    }
    Sleep(2);
  }
  if (weak != nullptr) {
    CloseHandle(weak);
  }
  return drained;
}

void releaseSession(OwnerState& state) {
  if (state.helper != nullptr) {
    CloseHandle(state.helper);
    state.helper = nullptr;
  }
  closeParent(state.tracker);
  state.tracker = OwnedParent{};
  if (state.outer != nullptr) {
    CloseHandle(state.outer);  // KILL_ON_JOB_CLOSE ends anything left
    state.outer = nullptr;
  }
}

void settle(OwnerState& state, bool terminated, bool drained) {
  state.resolved = terminated && drained;
  state.reason = !terminated ? "termination-unconfirmed"
                 : !drained  ? "drain-unconfirmed"
                             : "none";
  if (state.resolved && state.outer != nullptr) {
    CloseHandle(state.outer);
    state.outer = nullptr;
  }
}

// Creates the session's outer job and its suspended tracker, verifies
// membership, and admits (resumes) or refuses (terminates unresumed).
bool ownerAdmit(const OwnerConfig& config, OwnerState& state) {
  state.resolved = false;
  state.reason = "session-live";
  state.outer = CreateJobObjectW(nullptr, nullptr);
  expect(state.outer != nullptr, "owner: the outer job is created");
  if (state.outer == nullptr) {
    parentLine("owner-admission result=create-failed");
    state.reason = "create-failed";
    return false;
  }
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
  limits.BasicLimitInformation.LimitFlags =
      config.killOnClose ? JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE : 0;
  const bool limited =
      SetInformationJobObject(state.outer, JobObjectExtendedLimitInformation,
                              &limits, sizeof(limits)) != FALSE;
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION readBack{};
  const bool limitsRead =
      QueryInformationJobObject(state.outer, JobObjectExtendedLimitInformation,
                                &readBack, sizeof(readBack), nullptr) != FALSE;
  const DWORD flags =
      limitsRead ? readBack.BasicLimitInformation.LimitFlags : 0xffffffffu;
  const DWORD expectedFlags =
      config.killOnClose ? JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE : 0u;
  DWORD handleFlags = 0xffffffffu;
  const bool handleInfo =
      GetHandleInformation(state.outer, &handleFlags) != FALSE;
  BOOL ownerInOuter = TRUE;
  const bool ownerQueried =
      IsProcessInJob(GetCurrentProcess(), state.outer, &ownerInOuter) != FALSE;
  BOOL ownerInAnyJob = TRUE;
  const bool anyQueried =
      IsProcessInJob(GetCurrentProcess(), nullptr, &ownerInAnyJob) != FALSE;
  if (!limited || !limitsRead || flags != expectedFlags) {
    // An outer job whose limits cannot be established is never used.
    parentLine("owner-admission result=limits-failed");
    CloseHandle(state.outer);
    state.outer = nullptr;
    state.resolved = true;
    state.reason = "none";
    return false;
  }

  const bool created =
      launchTrackerSuspended(state.outer, trackerArguments(config.kind),
                             state.tracker);
  expect(created, "owner: the tracker is created suspended in the outer job");
  if (!created) {
    parentLine("owner-admission result=create-failed");
    CloseHandle(state.outer);
    state.outer = nullptr;
    state.resolved = true;  // no child exists
    state.reason = "none";
    return false;
  }
  const DWORD trackerPid = GetProcessId(state.tracker.process);

  // Exact membership verification before the tracker ever runs.
  BOOL inOuter = FALSE;
  bool queried = false;
  if (config.verifyFault == "not-member") {
    HANDLE decoy = CreateJobObjectW(nullptr, nullptr);
    queried = decoy != nullptr &&
              IsProcessInJob(state.tracker.process, decoy, &inOuter) != FALSE;
    if (decoy != nullptr) {
      CloseHandle(decoy);
    }
  } else if (config.verifyFault == "query-failure") {
    HANDLE weak = nullptr;  // SYNCHRONIZE only: the query must fail
    DuplicateHandle(GetCurrentProcess(), state.tracker.process,
                    GetCurrentProcess(), &weak, SYNCHRONIZE, FALSE, 0);
    queried = weak != nullptr &&
              IsProcessInJob(weak, state.outer, &inOuter) != FALSE;
    if (weak != nullptr) {
      CloseHandle(weak);
    }
  } else {
    queried =
        IsProcessInJob(state.tracker.process, state.outer, &inOuter) != FALSE;
  }
  DWORD earlyOutput = 0;
  PeekNamedPipe(state.tracker.output, nullptr, 0, nullptr, &earlyOutput,
                nullptr);
  const bool admitted = queried && inOuter != FALSE;
  const std::string profile = !anyQueried ? "unknown"
                              : ownerInAnyJob != FALSE ? "nested"
                                                       : "job-free";

  if (!admitted) {
    // Fail closed: never resumed; terminated through the exact handle; the
    // end counts as resolved only with confirmed exit and confirmed drain.
    TerminateProcess(state.tracker.process, kRefusedExitCode);
    const bool terminated =
        confirmExit(config.resolveFault, state.tracker.process, kOwnerWaitMs);
    long long active = -1;
    const bool drained =
        terminated && confirmDrain(config.resolveFault, state.outer,
                                   static_cast<int>(kOwnerWaitMs), active);
    DWORD lateOutput = 0;
    PeekNamedPipe(state.tracker.output, nullptr, 0, nullptr, &lateOutput,
                  nullptr);
    const Accounting a = accountingOf(state.outer);
    settle(state, terminated, drained);
    parentLine("owner-admission result=refused stage=" +
               std::string(queried ? "not-member" : "query-failure") +
               " tracker-pid=" + std::to_string(trackerPid) +
               " resumed=no termination=" +
               (terminated ? "confirmed" : "unconfirmed") +
               " drain=" + (drained ? "confirmed" : "unconfirmed") +
               " tracker-output=" +
               (lateOutput == 0 && earlyOutput == 0 ? "none" : "present") +
               " outer-active=" + std::to_string(a.active) +
               " outer-total=" + std::to_string(a.total) +
               " restart-eligible=" + yesNo(state.resolved) +
               " owner-profile=" + profile);
    return false;
  }

  parentLine(
      "owner-admission result=admitted tracker-pid=" +
      std::to_string(trackerPid) + " outer-flags=" + hexCode(flags) +
      " kill-on-close=" +
      yesNo((flags & JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE) != 0) +
      " flags-exact=" + yesNo(flags == expectedFlags) + " breakaway=" +
      yesNo((flags & (JOB_OBJECT_LIMIT_BREAKAWAY_OK |
                      JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK)) != 0) +
      " outer-inheritable=" +
      (handleInfo ? yesNo((handleFlags & HANDLE_FLAG_INHERIT) != 0)
                  : "unknown") +
      " owner-in-outer=" +
      (ownerQueried ? yesNo(ownerInOuter != FALSE) : "unknown") +
      " owner-profile=" + profile +
      " output-before-resume=" + std::to_string(earlyOutput));
  const DWORD previousSuspend = ResumeThread(state.tracker.thread);

  std::string line;
  if (isCheckpoint(config.kind)) {
    const bool paused = awaitParentLine(state.tracker, "paused", line);
    expect(paused, "owner: the tracker reaches its checkpoint");
    parentLine("owner-paused point=" + fieldValue(line, "point") +
               " resume-prev-count=" + std::to_string(previousSuspend));
    return paused;
  }
  const bool ready = awaitParentLine(state.tracker, "ready-helper", line);
  expect(ready, "owner: the tracker reports its helper");
  if (!ready) {
    return true;
  }
  const DWORD helperPid = static_cast<DWORD>(
      std::strtoul(fieldValue(line, "pid").c_str(), nullptr, 10));
  // The tracker still holds the helper's handle: the pid is not reusable.
  state.helper = helperPid == 0
      ? nullptr
      : OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE,
                    helperPid);
  BOOL in = FALSE;
  const bool helperInOuter = state.helper != nullptr &&
                             IsProcessInJob(state.helper, state.outer, &in) &&
                             in != FALSE;
  const bool listExact = outerListExactly(state.outer, trackerPid, helperPid);
  const Accounting a = accountingOf(state.outer);
  parentLine("owner-helper helper-pid=" + std::to_string(helperPid) +
             " inner-verified=" + fieldValue(line, "verified") +
             " inner-ready=" + fieldValue(line, "inner-ready") +
             " inner-active=" + fieldValue(line, "inner-active") +
             " inner-flags=" + fieldValue(line, "inner-flags") +
             " inner-inheritable=" + fieldValue(line, "inner-inheritable") +
             " exchanged=" + fieldValue(line, "exchanged") +
             " outer-member=" + yesNo(helperInOuter) +
             " outer-list-exact=" + yesNo(listExact) +
             " outer-active=" + std::to_string(a.active) +
             " outer-total=" + std::to_string(a.total) +
             " resume-prev-count=" + std::to_string(previousSuspend));
  return true;
}

// "stop": graceful tracker stop, then exact exit and drain confirmation.
void ownerStop(const OwnerConfig& config, OwnerState& state) {
  DWORD written = 0;
  WriteFile(state.tracker.input, "stop\n", 5, &written, nullptr);
  std::string done;
  const bool reportedDone =
      awaitParentLine(state.tracker, "tracker-done", done);
  const bool trackerExited =
      confirmExit(config.resolveFault, state.tracker.process, kOwnerWaitMs);
  const bool helperExited =
      confirmExit(config.resolveFault, state.helper, kOwnerWaitMs);
  long long active = -1;
  const bool drained =
      confirmDrain(config.resolveFault, state.outer,
                   static_cast<int>(kOwnerWaitMs), active);
  settle(state, trackerExited && helperExited, drained);
  parentLine(std::string("owner-ended tracker-done=") + yesNo(reportedDone) +
             " disposition=" + fieldValue(done, "disposition") +
             " tracker-exited=" + yesNo(trackerExited) + " tracker-exit-code=" +
             hexCode(exitCodeOf(state.tracker.process)) +
             " helper-exited=" + yesNo(helperExited) +
             " drain=" + (drained ? "confirmed" : "unconfirmed") +
             " outer-active=" + std::to_string(active) +
             " outer-closed=" + yesNo(state.outer == nullptr) +
             " resolved=" + yesNo(state.resolved) + " reason=" + state.reason);
}

// "reap": after the tracker was terminated externally; nothing is killed.
// A drained end is resolved only when the retained helper handle (if any)
// also confirms its exact termination. An undrained end stays
// drain-unconfirmed (a live survivor is never waited out here).
void ownerReap(const OwnerConfig& config, OwnerState& state) {
  const bool trackerExited =
      confirmExit(config.resolveFault, state.tracker.process, kOwnerWaitMs);
  long long active = -1;
  const bool drained = confirmDrain(config.resolveFault, state.outer,
                                    kSurvivorCheckMs, active);
  const bool helperAlive = state.helper != nullptr &&
                           WaitForSingleObject(state.helper, 0) == WAIT_TIMEOUT;
  // Test-only fault: only the retained helper's confirmation fails.
  const std::string helperFault =
      config.resolveFault == "helper-termination-unconfirmed"
          ? "termination-unconfirmed"
          : config.resolveFault;
  std::string helperConfirmation = "none";
  bool helperExited = true;
  if (state.helper != nullptr) {
    if (drained) {
      helperExited = confirmExit(helperFault, state.helper, kOwnerWaitMs);
      helperConfirmation = helperExited ? "confirmed" : "unconfirmed";
    } else {
      helperConfirmation = "not-checked";
    }
  }
  settle(state, trackerExited && helperExited, drained);
  parentLine(std::string("owner-reap tracker-exited=") + yesNo(trackerExited) +
             " drain=" + (drained ? "confirmed" : "unconfirmed") +
             " outer-active=" + std::to_string(active) +
             " helper-alive=" + yesNo(helperAlive) +
             " helper-termination=" + helperConfirmation +
             " resolved=" + yesNo(state.resolved) + " reason=" + state.reason);
}

// "drain": terminate every remaining member through the outer job, then
// confirm by exact handles and by drain.
void ownerDrain(const OwnerConfig& config, OwnerState& state) {
  const bool terminated =
      state.outer != nullptr &&
      TerminateJobObject(state.outer, kDrainExitCode) != FALSE;
  const bool helperExited =
      state.helper == nullptr ||
      confirmExit(config.resolveFault, state.helper, kOwnerWaitMs);
  const bool trackerExited =
      confirmExit(config.resolveFault, state.tracker.process, kOwnerWaitMs);
  long long active = -1;
  const bool drained =
      terminated && confirmDrain(config.resolveFault, state.outer,
                                 static_cast<int>(kOwnerWaitMs), active);
  settle(state, helperExited && trackerExited, drained);
  parentLine(std::string("owner-drain terminated=") + yesNo(terminated) +
             " helper-exited=" + yesNo(helperExited) + " helper-exit-code=" +
             hexCode(exitCodeOf(state.helper)) +
             " drain=" + (drained ? "confirmed" : "unconfirmed") +
             " outer-active=" + std::to_string(active) +
             " resolved=" + yesNo(state.resolved) + " reason=" + state.reason);
}

int runExternalOwner(int argc, char** argv) {
  OwnerConfig config;
  config.kind = argumentAfter(argc, argv, "--tracker");
  config.killOnClose = argumentAfter(argc, argv, "--kill-on-close") != "no";
  config.verifyFault = argumentAfter(argc, argv, "--verify-fault");
  config.resolveFault = argumentAfter(argc, argv, "--resolve-fault");
  OwnerState state;
  (void)ownerAdmit(config, state);
  for (;;) {
    const std::string command = readStdinCommand();
    if (command == "stop") {
      ownerStop(config, state);
    } else if (command == "reap") {
      ownerReap(config, state);
    } else if (command == "drain") {
      ownerDrain(config, state);
    } else if (command == "restart") {
      // A new session (new outer job) only after the previous end was
      // confirmed: exact termination and drain.
      if (!state.resolved) {
        parentLine("owner-restart result=refused reason=" + state.reason);
        continue;
      }
      releaseSession(state);
      parentLine("owner-restart result=attempted");
      config = OwnerConfig{};  // a plain contained session, no faults
      (void)ownerAdmit(config, state);
    } else {
      break;  // close / eof
    }
  }
  releaseSession(state);
  return gFailures.load() == 0 ? 0 : 1;
}

// ===========================================================================
// Tracker roles (besides the reused E0c-W roles).
// ===========================================================================

// Graceful tracker: one contained (inner job) helper, stopped on "stop".
int runTrackerSession() {
  expect(prepareReady(), "tracker: the inner holder is prepared");
  auto* session =
      new HelperProcessSession(helperConfig(CleanupLane::Face, true, true));
  const bool started = session->start();
  expect(started, "tracker: the contained helper starts");
  const bool exchanged = started && exchangeOnce(*session, true, 1);
  const auto probe = test_seam::inspectWindowsJobHolderForTest();
  parentLine("ready-helper pid=" +
             std::to_string(session->testOnlyWindowsChildProcessId()) +
             " verified=" +
             yesNo(started && session->testOnlyChildInWindowsJob()) +
             " inner-ready=" + yesNo(probe.ready) +
             " inner-active=" + std::to_string(probe.activeProcesses) +
             " inner-flags=" + hexCode(probe.limitFlags) +
             " inner-inheritable=" + yesNo(probe.inheritable) +
             " exchanged=" + yesNo(exchanged));
  readStdinLine();
  const HelperChildCleanupDisposition disposition =
      session->resolveChildCleanup();
  delete session;
  parentLine(std::string("tracker-done disposition=") +
             lvk::tracker::helperChildCleanupDispositionLabel(disposition));
  return gFailures.load() == 0 ? 0 : 1;
}

// Blocking tracker: one contained (inner job) blocking helper; never stops.
int runTrackerBlocking() {
  expect(prepareReady(), "tracker: the inner holder is prepared");
  static HelperProcessSession* session = new HelperProcessSession(helperConfig(
      CleanupLane::Face, false, true, {"--session-native-block"}));
  const bool started = session->start();
  expect(started, "tracker: the contained blocking helper starts");
  const auto probe = test_seam::inspectWindowsJobHolderForTest();
  parentLine("ready-helper pid=" +
             std::to_string(session->testOnlyWindowsChildProcessId()) +
             " verified=" +
             yesNo(started && session->testOnlyChildInWindowsJob()) +
             " inner-ready=" + yesNo(probe.ready) +
             " inner-active=" + std::to_string(probe.activeProcesses) +
             " inner-flags=" + hexCode(probe.limitFlags) +
             " inner-inheritable=" + yesNo(probe.inheritable) +
             " exchanged=n/a");
  blockUntilKilled();
}

// Outer-only fixture: the inner holder is prepared, but the blocking helper
// is a legacy (None) launch, so it is a member of O (inherited at creation)
// and never of I.
int runTrackerOuterOnly() {
  expect(prepareReady(), "tracker: the inner holder is prepared");
  static HelperProcessSession* session = new HelperProcessSession(helperConfig(
      CleanupLane::Face, false, false, {"--session-native-block"}));
  const bool started = session->start();
  expect(started, "tracker: the outer-only helper starts");
  const bool alive = started && !session->testOnlyWaitChildExit(0);
  const auto probe = test_seam::inspectWindowsJobHolderForTest();
  parentLine("ready-helper pid=" +
             std::to_string(session->testOnlyWindowsChildProcessId()) +
             " verified=" +
             yesNo(started && session->testOnlyChildInWindowsJob()) +
             " inner-ready=" + yesNo(probe.ready) +
             " inner-active=" +
             std::to_string(alive ? probe.activeProcesses : -1) +
             " inner-flags=" + hexCode(probe.limitFlags) +
             " inner-inheritable=" + yesNo(probe.inheritable) +
             " exchanged=n/a");
  blockUntilKilled();
}

// ===========================================================================
// Driver.
// ===========================================================================
int gRepeat = 1;
bool gJobFreeProfile = false;

const char* expectedProfile() { return gJobFreeProfile ? "job-free" : "nested"; }

// Opens an exact handle for a pid that its owner still holds (so the pid
// cannot have been reused); with a harness job, membership re-confirms it.
HANDLE openExact(const std::string& pidText, HANDLE hostJob) {
  const unsigned long pid = std::strtoul(pidText.c_str(), nullptr, 10);
  if (pid == 0) {
    return nullptr;
  }
  HANDLE process = OpenProcess(
      SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE,
      FALSE, pid);
  BOOL inHost = FALSE;
  if (process != nullptr && hostJob != nullptr &&
      (!IsProcessInJob(process, hostJob, &inHost) || inHost == FALSE)) {
    CloseHandle(process);
    return nullptr;
  }
  return process;
}

void sendCommand(OwnedParent& owner, const char* command) {
  const std::string text = std::string(command) + "\n";
  DWORD written = 0;
  WriteFile(owner.input, text.data(), static_cast<DWORD>(text.size()),
            &written, nullptr);
}

std::string ownerArgs(const std::string& tracker, bool killOnClose,
                      const std::string& verifyFault = "none",
                      const std::string& resolveFault = "none") {
  return "external-owner --tracker " + tracker + " --kill-on-close " +
         (killOnClose ? "yes" : "no") + " --verify-fault " + verifyFault +
         " --resolve-fault " + resolveFault;
}

struct SessionView {
  HANDLE tracker = nullptr;
  HANDLE helper = nullptr;
  std::string admission;
  std::string helperLine;
};

void closeView(SessionView& v) {
  if (v.tracker != nullptr) CloseHandle(v.tracker);
  if (v.helper != nullptr) CloseHandle(v.helper);
  v.tracker = v.helper = nullptr;
}

struct HelperExpectation {
  bool outerOnly = false;
  bool killOnClose = true;
};

// Reads one admitted session from the owner and checks admission and nested
// membership. Returns true when both exact handles are held.
bool readAdmitted(OwnedParent& owner, HANDLE hostJob, const std::string& tag,
                  const HelperExpectation& e, SessionView& v) {
  const bool admitted = awaitParentLine(owner, "owner-admission", v.admission) &&
                        fieldValue(v.admission, "result") == "admitted";
  expect(admitted, tag + ": the tracker is admitted");
  if (!admitted) {
    return false;
  }
  const std::string& a = v.admission;
  expect(fieldValue(a, "kill-on-close") == yesNo(e.killOnClose) &&
             fieldValue(a, "flags-exact") == "yes",
         tag + ": the outer limits read back exactly");
  expect(fieldValue(a, "breakaway") == "no", tag + ": no breakaway is allowed");
  expect(fieldValue(a, "outer-inheritable") == "no",
         tag + ": the outer handle is not inheritable");
  expect(fieldValue(a, "owner-in-outer") == "no",
         tag + ": the owner is outside the outer job");
  expect(fieldValue(a, "owner-profile") == expectedProfile(),
         tag + ": the owner profile is the expected one");
  expect(fieldValue(a, "output-before-resume") == "0",
         tag + ": the tracker produced nothing before resume");
  v.tracker = openExact(fieldValue(a, "tracker-pid"), hostJob);
  expect(v.tracker != nullptr,
         tag + ": the driver holds the exact tracker handle");
  const bool ready = awaitParentLine(owner, "owner-helper", v.helperLine);
  expect(ready, tag + ": the owner reports the helper");
  if (!ready) {
    return false;
  }
  const std::string& h = v.helperLine;
  expect(fieldValue(h, "resume-prev-count") == "1",
         tag + ": the tracker was suspended exactly until admission");
  expect(fieldValue(h, "outer-member") == "yes",
         tag + ": the helper is a member of the outer job");
  expect(fieldValue(h, "outer-list-exact") == "yes" &&
             fieldValue(h, "outer-active") == "2" &&
             fieldValue(h, "outer-total") == "2",
         tag + ": the outer job holds exactly this tracker and helper");
  expect(fieldValue(h, "inner-ready") == "yes" &&
             fieldValue(h, "inner-flags") == "0x2000" &&
             fieldValue(h, "inner-inheritable") == "no",
         tag + ": the inner job is unchanged (exactly KILL_ON_JOB_CLOSE)");
  if (e.outerOnly) {
    expect(fieldValue(h, "inner-verified") == "no" &&
               fieldValue(h, "inner-active") == "0",
           tag + ": the outer-only helper is affirmatively absent from the "
                 "inner job (successful query, zero members)");
  } else {
    expect(fieldValue(h, "inner-verified") == "yes" &&
               fieldValue(h, "inner-active") == "1",
           tag + ": the helper is verified in the inner job (its only "
                 "member)");
  }
  v.helper = openExact(fieldValue(h, "helper-pid"), hostJob);
  expect(v.helper != nullptr,
         tag + ": the driver holds the exact helper handle");
  return v.tracker != nullptr && v.helper != nullptr;
}

std::string hostState(HANDLE hostJob) {
  if (hostJob == nullptr) {
    return "n/a";
  }
  return countJobMembers(hostJob).empty() ? "yes" : "no";
}

// Graceful stop through the owner; every end confirmed by exact handles.
bool stopAndConfirm(OwnedParent& owner, SessionView& v, const std::string& tag,
                    HANDLE hostJob, bool expectOwnerExit = true) {
  expect(fieldValue(v.helperLine, "inner-active") == "1" &&
             fieldValue(v.helperLine, "exchanged") == "yes",
         tag + ": the inner job holds only the exchanging helper");
  sendCommand(owner, "stop");
  std::string line;
  const bool reported = awaitParentLine(owner, "owner-ended", line);
  const bool ok = reported && fieldValue(line, "tracker-done") == "yes" &&
                  fieldValue(line, "tracker-exited") == "yes" &&
                  fieldValue(line, "tracker-exit-code") == "0x0" &&
                  fieldValue(line, "helper-exited") == "yes" &&
                  fieldValue(line, "drain") == "confirmed" &&
                  fieldValue(line, "outer-active") == "0" &&
                  fieldValue(line, "outer-closed") == "yes" &&
                  fieldValue(line, "resolved") == "yes";
  expect(ok, tag + ": normal teardown completes and is confirmed");
  const bool trackerGone = WaitForSingleObject(v.tracker, 0) == WAIT_OBJECT_0;
  const bool helperGone = WaitForSingleObject(v.helper, 0) == WAIT_OBJECT_0;
  expect(trackerGone && helperGone,
         tag + ": exact handles confirm tracker and helper termination");
  if (expectOwnerExit) {
    sendCommand(owner, "close");
    expect(WaitForSingleObject(owner.process, kParentExitTimeoutMs) ==
                   WAIT_OBJECT_0 &&
               exitCodeOf(owner.process) == 0,
           tag + ": the owner exits 0");
    const std::string host = hostState(hostJob);
    expect(host != "no", tag + ": nothing remains in the harness job");
    report("b2r1 " + tag + " teardown=normal disposition=" +
           fieldValue(line, "disposition") + " tracker-exit=" +
           hexCode(exitCodeOf(v.tracker)) + " helper-exit=" +
           hexCode(exitCodeOf(v.helper)) + " drain=" +
           fieldValue(line, "drain") + " host-empty=" + host);
  }
  return ok && trackerGone && helperGone;
}

HANDLE newHostJob() { return gJobFreeProfile ? nullptr : createHostJob({}); }

void finishHost(HANDLE hostJob, const std::string& tag, SessionView* views,
                int count) {
  if (hostJob != nullptr) {
    expect(cleanupHostJob(hostJob), tag + ": cleanup confirmed");
  }
  for (int i = 0; i < count; ++i) {
    for (HANDLE h : {views[i].tracker, views[i].helper}) {
      if (h == nullptr) continue;
      if (hostJob == nullptr && WaitForSingleObject(h, 0) == WAIT_TIMEOUT) {
        TerminateProcess(h, 1);  // exact handle; job-free profile only
      }
      expect(WaitForSingleObject(h, kCleanupConfirmMs) == WAIT_OBJECT_0,
             tag + ": exact handle confirms cleanup");
    }
    closeView(views[i]);
  }
  if (hostJob != nullptr) {
    CloseHandle(hostJob);
  }
}

// --- B2 (preserved) --------------------------------------------------------
void scenarioNormal(int iteration) {
  const std::string tag = "s1-normal#" + std::to_string(iteration);
  HANDLE hostJob = newHostJob();
  OwnedParent owner;
  SessionView v;
  const bool launched =
      launchParent(hostJob, ownerArgs("session", true), nullptr, owner);
  expect(launched, tag + ": the owner starts");
  if (launched && readAdmitted(owner, hostJob, tag, {}, v)) {
    stopAndConfirm(owner, v, tag, hostJob);
  }
  finishHost(hostJob, tag, &v, 1);
  closeParent(owner);
}

void scenarioRefused(const char* fault) {
  const std::string tag = std::string("s2-refuse-") + fault;
  HANDLE hostJob = createHostJob({});
  OwnedParent owner;
  const bool launched = launchParent(
      hostJob, ownerArgs("blocking", true, fault), nullptr, owner);
  expect(launched, tag + ": the owner starts");
  std::string line;
  const bool reported =
      launched && awaitParentLine(owner, "owner-admission", line);
  expect(reported && fieldValue(line, "result") == "refused" &&
             fieldValue(line, "stage") == fault,
         tag + ": admission is refused at the verification stage");
  expect(fieldValue(line, "resumed") == "no" &&
             fieldValue(line, "termination") == "confirmed" &&
             fieldValue(line, "drain") == "confirmed" &&
             fieldValue(line, "tracker-output") == "none" &&
             fieldValue(line, "outer-active") == "0",
         tag + ": the tracker never ran and is confirmed gone");
  SessionView v;
  v.tracker =
      reported ? openExact(fieldValue(line, "tracker-pid"), hostJob) : nullptr;
  expect(v.tracker != nullptr &&
             WaitForSingleObject(v.tracker, 0) == WAIT_OBJECT_0 &&
             exitCodeOf(v.tracker) == kRefusedExitCode,
         tag + ": the driver's exact handle confirms the refusal termination");
  const JobCount during = countJobMembers(hostJob);
  expect(during.ok && during.unresolved == 0 && during.liveHelpers == 0 &&
             during.others == 1,
         tag + ": only the owner is alive; no helper was ever launched");
  sendCommand(owner, "close");
  expect(WaitForSingleObject(owner.process, kParentExitTimeoutMs) ==
                 WAIT_OBJECT_0 &&
             exitCodeOf(owner.process) == 0,
         tag + ": the owner exits 0");
  report("b2r1 " + tag + " admission=" + fieldValue(line, "result") +
         " stage=" + fieldValue(line, "stage") +
         " resumed=" + fieldValue(line, "resumed") +
         " tracker-exit=" + hexCode(exitCodeOf(v.tracker)) +
         " tracker-output=" + fieldValue(line, "tracker-output") +
         " outer-total=" + fieldValue(line, "outer-total") +
         " live-helpers=" + std::to_string(during.liveHelpers));
  finishHost(hostJob, tag, &v, 1);
  closeParent(owner);
}

// Abnormal owner termination (S3), then an independent session in the same
// harness job, observed empty without cleanup in between (S4); with
// killOnClose=false this is the S5 negative control.
void scenarioOwnerKill(int iteration, bool killOnClose) {
  const std::string tag =
      std::string(killOnClose ? "s3-owner-kill#"
                              : "s5-control-no-kill-on-close#") +
      std::to_string(iteration);
  HANDLE hostJob = newHostJob();
  OwnedParent owner;
  SessionView views[2];
  SessionView& v = views[0];
  const bool launched = launchParent(
      hostJob, ownerArgs("blocking", killOnClose), nullptr, owner);
  expect(launched, tag + ": the owner starts");
  HelperExpectation e;
  e.killOnClose = killOnClose;
  if (launched && readAdmitted(owner, hostJob, tag, e, v)) {
    expect(WaitForSingleObject(v.helper, 100) == WAIT_TIMEOUT &&
               WaitForSingleObject(v.tracker, 0) == WAIT_TIMEOUT,
           tag + ": tracker and blocking helper are alive before the kill");
    const auto requestedAt = Clock::now();
    const auto deadline = containmentDeadlineFromNow();
    const bool ownerGone = terminateParentBy(owner, deadline);
    expect(ownerGone, tag + ": owner termination confirmed within deadline");
    const bool trackerExited =
        ownerGone && waitUntilDeadline(v.tracker, deadline);
    const bool helperExited = ownerGone && waitUntilDeadline(v.helper, deadline);
    const long long ms = elapsedMs(requestedAt);
    if (killOnClose) {
      bool hostContained = true;
      std::string hostEmpty = "n/a";
      if (hostJob != nullptr) {
        const DeadlineObservation after =
            observeUntilDeadline(hostJob, deadline);
        hostContained = containmentObserved(ownerGone, after);
        hostEmpty = yesNo(after.contained);
      }
      const bool contained =
          ownerGone && trackerExited && helperExited && hostContained;
      expect(contained, tag + ": tracker and helper terminate within 2000 ms "
                              "of the owner termination request");
      report("b2r1 " + tag + " owner-confirmed=" + yesNo(ownerGone) +
             " tracker-exited=" + yesNo(trackerExited) + " helper-exited=" +
             yesNo(helperExited) + " host-empty=" + hostEmpty +
             " ms=" + std::to_string(ms));
      if (contained) {
        const std::string next = "s4-subsequent#" + std::to_string(iteration);
        const long long totalBefore =
            hostJob != nullptr ? jobTotalProcesses(hostJob) : -1;
        OwnedParent owner4;
        const bool launched4 =
            launchParent(hostJob, ownerArgs("session", true), nullptr, owner4);
        expect(launched4, next + ": the owner starts");
        if (launched4 && readAdmitted(owner4, hostJob, next, {}, views[1])) {
          if (hostJob != nullptr) {
            expect(jobActiveProcesses(hostJob) == 3,
                   next + ": the harness job holds only the new session");
          }
          stopAndConfirm(owner4, views[1], next, hostJob);
        }
        if (hostJob != nullptr) {
          expect(jobTotalProcesses(hostJob) == totalBefore + 3,
                 next + ": exactly three new processes were associated");
        }
        closeParent(owner4);
      }
    } else {
      const bool waitedOut = Clock::now() >= deadline;
      expect(ownerGone && !trackerExited && !helperExited && waitedOut &&
                 WaitForSingleObject(v.tracker, 0) == WAIT_TIMEOUT &&
                 WaitForSingleObject(v.helper, 0) == WAIT_TIMEOUT,
             tag + ": without KILL_ON_JOB_CLOSE tracker and helper survive "
                   "the owner beyond 2000 ms");
      report("b2r1 " + tag + " owner-confirmed=" + yesNo(ownerGone) +
             " tracker-survived=" + yesNo(!trackerExited) +
             " helper-survived=" + yesNo(!helperExited));
    }
  }
  finishHost(hostJob, tag, views, 2);
  closeParent(owner);
}

// --- R1-1/2/4: outer-only helper, tracker kill, gated restart --------------
void scenarioOuterOnly() {
  const std::string tag = "r1-outer-only";
  HANDLE hostJob = newHostJob();
  OwnedParent owner;
  SessionView views[2];
  SessionView& v = views[0];
  const bool launched =
      launchParent(hostJob, ownerArgs("outer-only", true), nullptr, owner);
  expect(launched, tag + ": the owner starts");
  HelperExpectation e;
  e.outerOnly = true;
  if (launched && readAdmitted(owner, hostJob, tag, e, v)) {
    // Tracker terminated while the owner stays alive (exact handle).
    TerminateProcess(v.tracker, 9);
    const bool trackerGone =
        WaitForSingleObject(v.tracker, kCleanupConfirmMs) == WAIT_OBJECT_0;
    expect(trackerGone, tag + ": the tracker's termination is confirmed");
    const bool survived =
        trackerGone && WaitForSingleObject(v.helper, kSurvivalWindowMs) ==
                           WAIT_TIMEOUT;
    expect(survived, tag + ": the outer-only helper survives the tracker");
    // The owner observes the survivor and refuses restart.
    const long long totalBefore =
        hostJob != nullptr ? jobTotalProcesses(hostJob) : -1;
    sendCommand(owner, "reap");
    std::string reap;
    expect(awaitParentLine(owner, "owner-reap", reap) &&
               fieldValue(reap, "tracker-exited") == "yes" &&
               fieldValue(reap, "drain") == "unconfirmed" &&
               fieldValue(reap, "outer-active") == "1" &&
               fieldValue(reap, "helper-alive") == "yes" &&
               fieldValue(reap, "resolved") == "no" &&
               fieldValue(reap, "reason") == "drain-unconfirmed",
           tag + ": the owner sees exactly one outer survivor");
    sendCommand(owner, "restart");
    std::string refused;
    expect(awaitParentLine(owner, "owner-restart", refused) &&
               fieldValue(refused, "result") == "refused" &&
               fieldValue(refused, "reason") == "drain-unconfirmed",
           tag + ": restart is refused while the outer job is not drained");
    if (hostJob != nullptr) {
      expect(jobTotalProcesses(hostJob) == totalBefore,
             tag + ": a refused restart creates no process");
    }
    // Termination and confirmation through the outer job.
    const auto deadline = containmentDeadlineFromNow();
    sendCommand(owner, "drain");
    std::string drain;
    const bool drained = awaitParentLine(owner, "owner-drain", drain) &&
                         fieldValue(drain, "terminated") == "yes" &&
                         fieldValue(drain, "helper-exited") == "yes" &&
                         fieldValue(drain, "drain") == "confirmed" &&
                         fieldValue(drain, "resolved") == "yes";
    expect(drained, tag + ": the owner drains the outer job and confirms it");
    const bool helperExited = waitUntilDeadline(v.helper, deadline);
    expect(helperExited && exitCodeOf(v.helper) == kDrainExitCode,
           tag + ": the driver's exact handle confirms the helper ended by "
                 "the outer job's termination within 2000 ms");
    report("b2r1 " + tag + " inner-member=no inner-active=" +
           fieldValue(v.helperLine, "inner-active") + " outer-member=" +
           fieldValue(v.helperLine, "outer-member") +
           " survived-tracker=" + yesNo(survived) + " restart-before-drain=" +
           fieldValue(refused, "result") + " drained=" + yesNo(drained) +
           " helper-exit=" + hexCode(exitCodeOf(v.helper)));
    // Restart is admitted once the end is confirmed.
    sendCommand(owner, "restart");
    std::string attempted;
    expect(awaitParentLine(owner, "owner-restart", attempted) &&
               fieldValue(attempted, "result") == "attempted",
           tag + ": restart is attempted after the confirmed drain");
    const std::string next = tag + "-restart";
    if (readAdmitted(owner, hostJob, next, {}, views[1])) {
      stopAndConfirm(owner, views[1], next, hostJob);
    }
  }
  finishHost(hostJob, tag, views, 2);
  closeParent(owner);
}

// Contrast: a contained (inner) helper ends with its tracker; the owner
// confirms the drain without terminating anything.
void scenarioTrackerKillInner() {
  const std::string tag = "r2-tracker-kill-inner";
  HANDLE hostJob = createHostJob({});
  OwnedParent owner;
  SessionView v;
  const bool launched =
      launchParent(hostJob, ownerArgs("blocking", true), nullptr, owner);
  expect(launched, tag + ": the owner starts");
  if (launched && readAdmitted(owner, hostJob, tag, {}, v)) {
    const auto deadline = containmentDeadlineFromNow();
    TerminateProcess(v.tracker, 9);
    const bool trackerGone = waitUntilDeadline(v.tracker, deadline);
    const bool helperGone = waitUntilDeadline(v.helper, deadline);
    expect(trackerGone && helperGone,
           tag + ": the inner helper ends with its tracker within 2000 ms");
    sendCommand(owner, "reap");
    std::string reap;
    expect(awaitParentLine(owner, "owner-reap", reap) &&
               fieldValue(reap, "tracker-exited") == "yes" &&
               fieldValue(reap, "drain") == "confirmed" &&
               fieldValue(reap, "outer-active") == "0" &&
               fieldValue(reap, "helper-termination") == "confirmed" &&
               fieldValue(reap, "resolved") == "yes",
           tag + ": the owner confirms exit and drain");
    sendCommand(owner, "close");
    expect(WaitForSingleObject(owner.process, kParentExitTimeoutMs) ==
                   WAIT_OBJECT_0 &&
               exitCodeOf(owner.process) == 0,
           tag + ": the owner exits 0");
    report("b2r1 " + tag + " tracker-exited=" + yesNo(trackerGone) +
           " helper-exited=" + yesNo(helperGone) +
           " drain=" + fieldValue(reap, "drain") +
           " host-empty=" + hostState(hostJob));
  }
  finishHost(hostJob, tag, &v, 1);
  closeParent(owner);
}

// R2 (F01): tracker exit and drain are confirmed, but the retained helper
// handle's exact termination confirmation fails. The end stays unresolved
// and restart is refused.
void scenarioReapHelperUnconfirmed() {
  const std::string tag = "r4-reap-helper-termination-unconfirmed";
  HANDLE hostJob = createHostJob({});
  OwnedParent owner;
  SessionView v;
  const bool launched = launchParent(
      hostJob,
      ownerArgs("blocking", true, "none", "helper-termination-unconfirmed"),
      nullptr, owner);
  expect(launched, tag + ": the owner starts");
  if (launched && readAdmitted(owner, hostJob, tag, {}, v)) {
    const auto deadline = containmentDeadlineFromNow();
    TerminateProcess(v.tracker, 9);
    const bool trackerGone = waitUntilDeadline(v.tracker, deadline);
    const bool helperGone = waitUntilDeadline(v.helper, deadline);
    expect(trackerGone && helperGone,
           tag + ": the driver's exact handles see tracker and helper gone");
    sendCommand(owner, "reap");
    std::string reap;
    expect(awaitParentLine(owner, "owner-reap", reap) &&
               fieldValue(reap, "tracker-exited") == "yes" &&
               fieldValue(reap, "drain") == "confirmed" &&
               fieldValue(reap, "outer-active") == "0" &&
               fieldValue(reap, "helper-termination") == "unconfirmed" &&
               fieldValue(reap, "resolved") == "no" &&
               fieldValue(reap, "reason") == "termination-unconfirmed",
           tag + ": a drained end without confirmed helper termination is "
                 "not resolved");
    const long long totalBefore = jobTotalProcesses(hostJob);
    sendCommand(owner, "restart");
    std::string refused;
    expect(awaitParentLine(owner, "owner-restart", refused) &&
               fieldValue(refused, "result") == "refused" &&
               fieldValue(refused, "reason") == "termination-unconfirmed",
           tag + ": restart is refused");
    expect(jobTotalProcesses(hostJob) == totalBefore,
           tag + ": a refused restart creates no process");
    report("b2r1 " + tag + " drain=" + fieldValue(reap, "drain") +
           " helper-termination=" + fieldValue(reap, "helper-termination") +
           " end-resolved=" + fieldValue(reap, "resolved") +
           " restart=" + fieldValue(refused, "result") +
           " reason=" + fieldValue(refused, "reason"));
  }
  sendCommand(owner, "close");
  expect(WaitForSingleObject(owner.process, kParentExitTimeoutMs) ==
             WAIT_OBJECT_0,
         tag + ": the owner exits");
  finishHost(hostJob, tag, &v, 1);
  closeParent(owner);
}

// --- R1-3: owner termination at startup / READY-wait checkpoints -----------
void scenarioCheckpoint(const char* kind, const char* label,
                        int expectedHelpers) {
  const std::string tag = std::string("r3-checkpoint-") + label;
  HANDLE hostJob = createHostJob({});
  OwnedParent owner;
  SessionView v;
  const bool launched =
      launchParent(hostJob, ownerArgs(kind, true), nullptr, owner);
  expect(launched, tag + ": the owner starts");
  std::string admission;
  const bool admitted = launched &&
                        awaitParentLine(owner, "owner-admission", admission) &&
                        fieldValue(admission, "result") == "admitted" &&
                        fieldValue(admission, "flags-exact") == "yes" &&
                        fieldValue(admission, "owner-in-outer") == "no";
  expect(admitted, tag + ": the tracker is admitted");
  v.tracker =
      admitted ? openExact(fieldValue(admission, "tracker-pid"), hostJob)
               : nullptr;
  std::string paused;
  const bool atPoint = v.tracker != nullptr &&
                       awaitParentLine(owner, "owner-paused", paused) &&
                       fieldValue(paused, "resume-prev-count") == "1";
  expect(atPoint, tag + ": the tracker reaches its checkpoint");
  // Wait for the expected helpers in the harness job (resolved snapshots
  // only; owner and tracker are the two members of another image).
  JobObservation members;
  bool observed = false;
  const auto start = std::chrono::steady_clock::now();
  while (atPoint) {
    closeMembers(members);
    members = openJobMembers(hostJob);
    if (!members.resolved()) {
      break;
    }
    if (static_cast<int>(members.helpers.size()) >= expectedHelpers) {
      observed = true;
      break;
    }
    if (elapsedMs(start) > kParentLineTimeoutMs) {
      break;
    }
    Sleep(5);
  }
  expect(observed && members.resolved() && members.others == 2 &&
             static_cast<int>(members.helpers.size()) == expectedHelpers,
         tag + ": the expected helpers exist at the checkpoint");
  bool contained = false;
  if (observed) {
    const auto deadline = containmentDeadlineFromNow();
    const bool ownerGone = terminateParentBy(owner, deadline);
    bool allExited = ownerGone && waitUntilDeadline(v.tracker, deadline);
    for (HANDLE helper : members.helpers) {
      if (!waitUntilDeadline(helper, deadline)) {
        allExited = false;
      }
    }
    const DeadlineObservation after = observeUntilDeadline(hostJob, deadline);
    contained = allExited && containmentObserved(ownerGone, after);
    expect(contained, tag + ": tracker and every helper terminate within "
                            "2000 ms of the owner termination request");
  }
  report("b2r1 " + tag + " point=" + fieldValue(paused, "point") +
         " helpers=" + std::to_string(members.helpers.size()) +
         " contained=" + yesNo(contained));
  closeMembers(members);
  finishHost(hostJob, tag, &v, 1);
  closeParent(owner);
}

// --- R1-4: admission / restart refused without confirmation ----------------
void scenarioUnconfirmedEnd(const char* fault) {
  const std::string tag = std::string("r4-restart-refused-") + fault;
  HANDLE hostJob = createHostJob({});
  OwnedParent owner;
  SessionView v;
  const bool launched = launchParent(
      hostJob, ownerArgs("session", true, "none", fault), nullptr, owner);
  expect(launched, tag + ": the owner starts");
  if (launched && readAdmitted(owner, hostJob, tag, {}, v)) {
    sendCommand(owner, "stop");
    std::string ended;
    const bool reported = awaitParentLine(owner, "owner-ended", ended);
    expect(reported && fieldValue(ended, "tracker-done") == "yes" &&
               fieldValue(ended, "resolved") == "no" &&
               fieldValue(ended, "reason") == fault &&
               fieldValue(ended, "outer-closed") == "no",
           tag + ": the unconfirmed end is not resolved and the outer job "
                 "stays owned");
    // The processes really ended (the gap is confirmation, not survival).
    expect(WaitForSingleObject(v.tracker, kCleanupConfirmMs) == WAIT_OBJECT_0 &&
               WaitForSingleObject(v.helper, kCleanupConfirmMs) ==
                   WAIT_OBJECT_0,
           tag + ": the driver's exact handles see tracker and helper gone");
    const long long totalBefore = jobTotalProcesses(hostJob);
    sendCommand(owner, "restart");
    std::string refused;
    expect(awaitParentLine(owner, "owner-restart", refused) &&
               fieldValue(refused, "result") == "refused" &&
               fieldValue(refused, "reason") == fault,
           tag + ": restart is refused");
    expect(jobTotalProcesses(hostJob) == totalBefore,
           tag + ": a refused restart creates no process");
    report("b2r1 " + tag + " end-resolved=" + fieldValue(ended, "resolved") +
           " restart=" + fieldValue(refused, "result") +
           " reason=" + fieldValue(refused, "reason"));
  }
  sendCommand(owner, "close");
  expect(WaitForSingleObject(owner.process, kParentExitTimeoutMs) ==
             WAIT_OBJECT_0,
         tag + ": the owner exits");
  finishHost(hostJob, tag, &v, 1);
  closeParent(owner);
}

// Membership refusal: restart is refused when the refused tracker's
// termination is unconfirmed, and admitted when it is confirmed.
void scenarioRefusedThenRestart(const char* resolveFault) {
  const bool confirmed = std::string(resolveFault) == "none";
  const std::string tag = std::string("r4-membership-refused-") +
                          (confirmed ? "restart-admitted"
                                     : "termination-unconfirmed");
  HANDLE hostJob = createHostJob({});
  OwnedParent owner;
  SessionView views[2];
  const bool launched = launchParent(
      hostJob, ownerArgs("blocking", true, "not-member", resolveFault), nullptr,
      owner);
  expect(launched, tag + ": the owner starts");
  std::string line;
  const bool reported =
      launched && awaitParentLine(owner, "owner-admission", line);
  expect(reported && fieldValue(line, "result") == "refused" &&
             fieldValue(line, "resumed") == "no" &&
             fieldValue(line, "termination") ==
                 (confirmed ? "confirmed" : "unconfirmed") &&
             fieldValue(line, "restart-eligible") == yesNo(confirmed),
         tag + ": admission is refused with the expected confirmation state");
  views[0].tracker =
      reported ? openExact(fieldValue(line, "tracker-pid"), hostJob) : nullptr;
  expect(views[0].tracker != nullptr &&
             WaitForSingleObject(views[0].tracker, kCleanupConfirmMs) ==
                 WAIT_OBJECT_0 &&
             exitCodeOf(views[0].tracker) == kRefusedExitCode,
         tag + ": the driver's exact handle sees the unresumed tracker gone");
  const long long totalBefore = jobTotalProcesses(hostJob);
  sendCommand(owner, "restart");
  std::string restart;
  const bool restarted = awaitParentLine(owner, "owner-restart", restart);
  if (confirmed) {
    expect(restarted && fieldValue(restart, "result") == "attempted",
           tag + ": restart is attempted after a confirmed refusal");
    const std::string next = tag + "-session";
    if (readAdmitted(owner, hostJob, next, {}, views[1])) {
      stopAndConfirm(owner, views[1], next, hostJob);
    } else {
      sendCommand(owner, "close");
    }
  } else {
    expect(restarted && fieldValue(restart, "result") == "refused" &&
               fieldValue(restart, "reason") == "termination-unconfirmed",
           tag + ": restart is refused");
    expect(jobTotalProcesses(hostJob) == totalBefore,
           tag + ": a refused restart creates no process");
    sendCommand(owner, "close");
  }
  report("b2r1 " + tag + " admission=" + fieldValue(line, "result") +
         " termination=" + fieldValue(line, "termination") +
         " restart=" + fieldValue(restart, "result"));
  expect(WaitForSingleObject(owner.process, kParentExitTimeoutMs) ==
             WAIT_OBJECT_0,
         tag + ": the owner exits");
  finishHost(hostJob, tag, views, 2);
  closeParent(owner);
}

// --- Environment / profile ---------------------------------------------------
bool reportEnvironment() {
  BOOL inAnyJob = FALSE;
  const bool queried =
      IsProcessInJob(GetCurrentProcess(), nullptr, &inAnyJob) != FALSE;
  std::string breakaway = "n/a";
  if (queried && inAnyJob != FALSE) {
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    breakaway =
        QueryInformationJobObject(nullptr, JobObjectExtendedLimitInformation,
                                  &limits, sizeof(limits), nullptr)
            ? yesNo((limits.BasicLimitInformation.LimitFlags &
                     (JOB_OBJECT_LIMIT_BREAKAWAY_OK |
                      JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK)) != 0)
            : "unknown";
  }
  report(std::string("b2r1 environment driver-in-job=") +
         (queried ? yesNo(inAnyJob != FALSE) : "unknown") +
         " ambient-breakaway-allowed=" + breakaway +
         " owner-profile=" + expectedProfile());
  return queried && inAnyJob == FALSE;
}

void caseExternalOwner() {
  reportEnvironment();
  for (int i = 1; i <= gRepeat; ++i) {
    scenarioNormal(i);
  }
  scenarioRefused("not-member");
  scenarioRefused("query-failure");
  for (int i = 1; i <= gRepeat; ++i) {
    scenarioOwnerKill(i, true);
  }
  scenarioOwnerKill(1, false);
  scenarioOuterOnly();
  scenarioTrackerKillInner();
  scenarioCheckpoint("checkpoint-setup", "after-setup-before-launch", 0);
  scenarioCheckpoint("checkpoint-ready-wait", "face-ready-wait", 1);
  scenarioCheckpoint("checkpoint-after-ready", "after-face-ready", 1);
  scenarioCheckpoint("checkpoint-pose-ready-wait", "upper-body-ready-wait", 2);
  scenarioUnconfirmedEnd("termination-unconfirmed");
  scenarioUnconfirmedEnd("drain-unconfirmed");
  scenarioRefusedThenRestart("termination-unconfirmed");
  scenarioRefusedThenRestart("none");
  scenarioReapHelperUnconfirmed();
}

// Returns false when the job-free profile cannot be established here.
bool caseExternalOwnerJobFree() {
  gJobFreeProfile = true;
  if (!reportEnvironment()) {
    report("b2r1 profile=job-free result=not-run reason=driver-in-job "
           "(no breakaway is requested)");
    return false;
  }
  for (int i = 1; i <= gRepeat; ++i) {
    scenarioNormal(i);
    scenarioOwnerKill(i, true);
  }
  scenarioOuterOnly();
  return true;
}

std::string selfPath() {
  char self[MAX_PATH * 2] = {};
  const DWORD n =
      GetModuleFileNameA(nullptr, self, static_cast<DWORD>(sizeof(self)));
  return n == 0 || n >= sizeof(self) ? std::string() : std::string(self);
}

}  // namespace

int main(int argc, char** argv) {
  if (argc >= 4 && std::string(argv[2]) == "--parent-role") {
    gHelperPath = argv[1];
    gSelfPath = selfPath();
    const std::string role = argv[3];
    if (role == "external-owner") return runExternalOwner(argc, argv);
    if (role == "tracker-session") return runTrackerSession();
    if (role == "tracker-outer-only") return runTrackerOuterOnly();
    if (role == "tracker-blocking") return runTrackerBlocking();
    return runParentRole(argc, argv);  // reused E0c-W roles
  }
  if (argc < 4 || argc % 2 != 0 || std::string(argv[2]) != "--case") {
    std::cerr << "[helper-windows-job-smoke] usage: "
                 "lvk-helper-windows-external-job-smoke <synthetic-helper> "
                 "--case external-owner|external-owner-job-free "
                 "[--iterations N]\n";
    return 2;
  }
  gHelperPath = argv[1];
  gSelfPath = selfPath();
  if (gSelfPath.empty()) {
    std::cerr << "[helper-windows-job-smoke] cannot resolve its own path\n";
    return 2;
  }
  for (int i = 4; i + 1 < argc; i += 2) {
    if (std::string(argv[i]) != "--iterations") {
      std::cerr << "[helper-windows-job-smoke] unknown option\n";
      return 2;
    }
    gRepeat = std::atoi(argv[i + 1]);
    if (gRepeat < 1 || gRepeat > 100) {
      std::cerr << "[helper-windows-job-smoke] invalid iteration count\n";
      return 2;
    }
  }
  const std::string name = argv[3];
  registry().disableAutoWorkerForTest();
  bool ran = true;
  if (name == "external-owner") {
    caseExternalOwner();
  } else if (name == "external-owner-job-free") {
    ran = caseExternalOwnerJobFree();
  } else {
    std::cout << "[windows-job] case=" << name << " result=unsupported\n";
    return 2;
  }
  expect(pumpUntilEmpty(5000) == 0, "teardown: the cleanup registry is empty");
  const bool ok = gFailures.load() == 0;
  report("case=" + name + " result=" +
         (!ran ? "not-run" : ok ? "ok" : "failed"));
  return ok ? 0 : 1;
}
