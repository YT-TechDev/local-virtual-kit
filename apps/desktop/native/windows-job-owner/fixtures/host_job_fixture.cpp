// v0.16.0 Phase E / E6-QW-B5 (AL-0, qualification only): disposable Host Job
// supervisor for the Host Job compatibility campaign (NJ01-NJ13).
//
//   lvk_host_job_fixture [--level SPEC]... [--peer DEPTH]... [--control]
//       -- <owner executable> [owner arguments...]
//   lvk_host_job_fixture --sentinel
//   lvk_host_job_fixture --escapee [--fault NAME]
//                                       (E6-QW-B6, see runEscapee)
//
// The supervisor creates private laboratory Jobs H1..Hn (unnamed, null
// security attributes so the handles are non-inheritable, KILL_ON_JOB_CLOSE)
// and holds them for its whole life. It never touches any Job it did not
// create. Every role is created suspended with an ordered creation-time
// JOB_LIST: the owner in H1..Hn, each peer (a sentinel, this executable with
// --sentinel) in H1..H<DEPTH>. Its exact membership in every level, positive
// and negative, is verified while it is suspended. Only then is each level's
// configuration applied and read back:
//
//   SPEC  ordinary            nothing beyond KILL_ON_JOB_CLOSE
//         breakaway           JOB_OBJECT_LIMIT_BREAKAWAY_OK
//         silent              JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK
//         silent+breakaway    both
//         ui-exitwindows      JOB_OBJECT_UILIMIT_EXITWINDOWS
//
// Then peers and the owner are resumed. No breakaway is ever requested, no
// process is assigned after creation, and there is no alternate parent.
// The owner inherits this process's environment and standard output and
// error (an explicit HANDLE_LIST); its standard input is NUL.
//
// Without --control the supervisor waits for the owner and exits with its
// exit code (the "run" wrapper used by the checkers). With --control it
// prints one ready line and answers one line per command on standard input:
//
//   status                        owner liveness, live peers, per-level
//                                 active and total process counts and the
//                                 console hosts among the active members
//   member <pid> <creation> <k>   exact membership of a live process in Hk
//                                 (pid plus creation time is the identity)
//   kill-owner                    TerminateProcess on the owner's exact
//                                 creation handle (a request)
//   kill-owner-observe <ms>       snapshot every other member of every level
//                                 (held exactly, membership rechecked), then
//                                 end the owner and wait for all of them
//                                 within one shared monotonic deadline; then
//                                 count members (not peers) still running
//   terminate-level-observe <k> <ms>
//                                 snapshot Hk's members, TerminateJobObject
//                                 (Hk) (a laboratory Job only), and wait for
//                                 all of them within one shared deadline
//   limit-active <k> <n>          cap Hk's active process count, read back
//   wait-owner <ms>               bounded wait for the owner's exit
//   quit                          close everything (KILL_ON_JOB_CLOSE)
//
// Reports are fixed labels, booleans, counts, and durations on lines
// starting "[host-job-fixture] ". The owner's and peers' process ids go
// only to "[host-job-fixture-internal] " lines that the checkers consume and
// never print. Nothing here is shipped or reachable from the application.

#ifndef _WIN32
#error "lvk_host_job_fixture is Windows-only"
#endif

#include <windows.h>

#include <chrono>
#include <cstdarg>
#include <cstdio>
#include <cstdlib>
#include <string>
#include <vector>

namespace {

constexpr DWORD kKillOnClose = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;

struct Level {
  HANDLE job = nullptr;
  std::string spec;
  DWORD extraFlags = 0;
  DWORD ui = 0;
};

struct Role {
  HANDLE process = nullptr;
  HANDLE thread = nullptr;
  DWORD pid = 0;
  int depth = 0;  // a member of H1..H<depth>
};

std::vector<Level> g_levels;
std::vector<Role> g_peers;
Role g_owner;

void writeLine(const char* prefix, const char* format, va_list args) {
  char text[1024] = {};
  int length = std::snprintf(text, sizeof(text), "%s", prefix);
  if (length < 0) return;
  const int body = std::vsnprintf(text + length, sizeof(text) - length - 2,
                                  format, args);
  if (body < 0) return;
  length += body;
  if (length > static_cast<int>(sizeof(text)) - 2) {
    length = static_cast<int>(sizeof(text)) - 2;
  }
  text[length++] = '\n';
  DWORD written = 0;
  // One write per line, so lines never interleave with the owner's output.
  WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), text, static_cast<DWORD>(length),
            &written, nullptr);
}

void report(const char* format, ...) {
  va_list args;
  va_start(args, format);
  writeLine("[host-job-fixture] ", format, args);
  va_end(args);
}

void internal(const char* format, ...) {
  va_list args;
  va_start(args, format);
  writeLine("[host-job-fixture-internal] ", format, args);
  va_end(args);
}

[[noreturn]] void fail(const char* stage) {
  report("error stage=%s", stage);
  std::fprintf(stderr, "[host-job-fixture] error stage=%s\n", stage);
  std::fflush(stderr);
  // Every laboratory Job is KILL_ON_JOB_CLOSE: exiting ends every role.
  ExitProcess(3);
}

bool parseSpec(const std::wstring& text, Level& level) {
  if (text == L"ordinary") {
    level.spec = "ordinary";
  } else if (text == L"breakaway") {
    level.spec = "breakaway";
    level.extraFlags = JOB_OBJECT_LIMIT_BREAKAWAY_OK;
  } else if (text == L"silent") {
    level.spec = "silent";
    level.extraFlags = JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK;
  } else if (text == L"silent+breakaway") {
    level.spec = "silent+breakaway";
    level.extraFlags =
        JOB_OBJECT_LIMIT_BREAKAWAY_OK | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK;
  } else if (text == L"ui-exitwindows") {
    level.spec = "ui-exitwindows";
    level.ui = JOB_OBJECT_UILIMIT_EXITWINDOWS;
  } else {
    return false;
  }
  return true;
}

// The MSVCRT / CommandLineToArgvW quoting rule.
void appendQuoted(std::wstring& line, const std::wstring& arg) {
  if (!arg.empty() && arg.find_first_of(L" \t\"") == std::wstring::npos) {
    line += arg;
    return;
  }
  line += L'"';
  size_t backslashes = 0;
  for (const wchar_t c : arg) {
    if (c == L'\\') {
      ++backslashes;
      continue;
    }
    line.append(c == L'"' ? backslashes * 2 + 1 : backslashes, L'\\');
    line += c;
    backslashes = 0;
  }
  line.append(backslashes * 2, L'\\');
  line += L'"';
}

HANDLE openNul(DWORD access) {
  SECURITY_ATTRIBUTES inherit{sizeof(inherit), nullptr, TRUE};
  return CreateFileW(L"NUL", access, FILE_SHARE_READ | FILE_SHARE_WRITE,
                     &inherit, OPEN_EXISTING, 0, nullptr);
}

HANDLE inheritableCopy(HANDLE source) {
  HANDLE copy = nullptr;
  if (source == nullptr || source == INVALID_HANDLE_VALUE ||
      DuplicateHandle(GetCurrentProcess(), source, GetCurrentProcess(), &copy,
                      0, TRUE, DUPLICATE_SAME_ACCESS) == FALSE) {
    return openNul(GENERIC_WRITE);
  }
  return copy;
}

// Creates a role suspended in H1..H<depth> through the creation-time
// JOB_LIST, with an explicit HANDLE_LIST of exactly its three stdio handles.
bool launch(Role& role, const std::wstring& application,
            std::wstring commandLine, bool owner) {
  HANDLE stdio[3] = {openNul(GENERIC_READ),
                     owner ? inheritableCopy(GetStdHandle(STD_OUTPUT_HANDLE))
                           : openNul(GENERIC_WRITE),
                     owner ? inheritableCopy(GetStdHandle(STD_ERROR_HANDLE))
                           : openNul(GENERIC_WRITE)};
  std::vector<HANDLE> jobs;
  for (int k = 0; k < role.depth; ++k) jobs.push_back(g_levels[k].job);
  const DWORD attributeCount = jobs.empty() ? 1 : 2;
  SIZE_T bytes = 0;
  InitializeProcThreadAttributeList(nullptr, attributeCount, 0, &bytes);
  std::vector<char> storage(bytes);
  auto* attributes =
      reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(storage.data());
  bool ok = bytes != 0 &&
            InitializeProcThreadAttributeList(attributes, attributeCount, 0,
                                              &bytes) != FALSE &&
            UpdateProcThreadAttribute(attributes, 0,
                                      PROC_THREAD_ATTRIBUTE_HANDLE_LIST, stdio,
                                      sizeof(stdio), nullptr, nullptr) != FALSE;
  if (ok && !jobs.empty()) {
    ok = UpdateProcThreadAttribute(attributes, 0,
                                   PROC_THREAD_ATTRIBUTE_JOB_LIST, jobs.data(),
                                   jobs.size() * sizeof(HANDLE), nullptr,
                                   nullptr) != FALSE;
  }
  PROCESS_INFORMATION info{};
  if (ok) {
    STARTUPINFOEXW startup{};
    startup.StartupInfo.cb = sizeof(startup);
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = stdio[0];
    startup.StartupInfo.hStdOutput = stdio[1];
    startup.StartupInfo.hStdError = stdio[2];
    startup.lpAttributeList = attributes;
    commandLine.push_back(L'\0');
    ok = CreateProcessW(application.c_str(), commandLine.data(), nullptr,
                        nullptr, TRUE,
                        // The owner gets its own windowless console (its
                        // console host ends with it); a peer gets none, so it
                        // has no console host that would outlive the owner.
                        CREATE_SUSPENDED | EXTENDED_STARTUPINFO_PRESENT |
                            CREATE_UNICODE_ENVIRONMENT |
                            (owner ? CREATE_NO_WINDOW : DETACHED_PROCESS),
                        nullptr, nullptr, &startup.StartupInfo,
                        &info) != FALSE;
  }
  if (bytes != 0) DeleteProcThreadAttributeList(attributes);
  for (HANDLE handle : stdio) {
    if (handle != nullptr && handle != INVALID_HANDLE_VALUE) CloseHandle(handle);
  }
  if (!ok) return false;
  role.process = info.hProcess;
  role.thread = info.hThread;
  role.pid = info.dwProcessId;
  return true;
}

// Exact membership of a suspended role in every level: a member of
// H1..H<depth> and of no deeper level.
bool verifyRole(const Role& role) {
  for (int k = 0; k < static_cast<int>(g_levels.size()); ++k) {
    BOOL member = FALSE;
    if (IsProcessInJob(role.process, g_levels[k].job, &member) == FALSE ||
        (member != FALSE) != (k < role.depth)) {
      return false;
    }
  }
  return true;
}

bool configureLevel(Level& level) {
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
  limits.BasicLimitInformation.LimitFlags = kKillOnClose | level.extraFlags;
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION readBack{};
  if (SetInformationJobObject(level.job, JobObjectExtendedLimitInformation,
                              &limits, sizeof(limits)) == FALSE ||
      QueryInformationJobObject(level.job, JobObjectExtendedLimitInformation,
                                &readBack, sizeof(readBack), nullptr) == FALSE ||
      readBack.BasicLimitInformation.LimitFlags !=
          (kKillOnClose | level.extraFlags)) {
    return false;
  }
  JOBOBJECT_BASIC_UI_RESTRICTIONS ui{};
  ui.UIRestrictionsClass = level.ui;
  JOBOBJECT_BASIC_UI_RESTRICTIONS uiBack{};
  if (level.ui != 0 &&
      SetInformationJobObject(level.job, JobObjectBasicUIRestrictions, &ui,
                              sizeof(ui)) == FALSE) {
    return false;
  }
  return QueryInformationJobObject(level.job, JobObjectBasicUIRestrictions,
                                   &uiBack, sizeof(uiBack), nullptr) != FALSE &&
         uiBack.UIRestrictionsClass == level.ui;
}

bool alive(HANDLE process) {
  return process != nullptr && WaitForSingleObject(process, 0) == WAIT_TIMEOUT;
}

struct Accounting {
  bool known = false;
  DWORD active = 0;
  DWORD total = 0;
};

Accounting accountingOf(int k) {
  JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info{};
  Accounting out;
  out.known = QueryInformationJobObject(g_levels[k].job,
                                        JobObjectBasicAccountingInformation,
                                        &info, sizeof(info), nullptr) != FALSE;
  out.active = info.ActiveProcesses;
  out.total = info.TotalProcesses;
  return out;
}

// How many current members of Hk are console hosts (conhost.exe), or -1 when
// the list is incomplete. Console hosts are reported separately because the
// active-process limit does not count them (observed in NJ05).
int consoleHostsIn(int k) {
  struct {
    DWORD assigned;
    DWORD listed;
    ULONG_PTR ids[256];
  } list{};
  if (QueryInformationJobObject(g_levels[k].job, JobObjectBasicProcessIdList,
                                &list, sizeof(list), nullptr) == FALSE ||
      list.assigned != list.listed) {
    return -1;
  }
  int count = 0;
  for (DWORD i = 0; i < list.listed; ++i) {
    const HANDLE handle =
        OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE,
                    static_cast<DWORD>(list.ids[i]));
    if (handle == nullptr) continue;
    wchar_t image[MAX_PATH] = {};
    DWORD length = MAX_PATH;
    if (QueryFullProcessImageNameW(handle, 0, image, &length) != FALSE) {
      const wchar_t* name = wcsrchr(image, L'\\');
      count += _wcsicmp(name != nullptr ? name + 1 : image, L"conhost.exe") == 0
                   ? 1
                   : 0;
    }
    CloseHandle(handle);
  }
  return count;
}

std::string levelCounts() {
  std::string text;
  for (int k = 0; k < static_cast<int>(g_levels.size()); ++k) {
    const Accounting a = accountingOf(k);
    char part[128] = {};
    if (a.known) {
      std::snprintf(part, sizeof(part),
                    " level%d-active=%lu level%d-total=%lu level%d-consoles=%d",
                    k + 1, a.active, k + 1, a.total, k + 1, consoleHostsIn(k));
    } else {
      std::snprintf(part, sizeof(part), " level%d-active=unknown", k + 1);
    }
    text += part;
  }
  return text;
}

int livePeers() {
  int count = 0;
  for (const Role& peer : g_peers) count += alive(peer.process) ? 1 : 0;
  return count;
}

bool isRole(DWORD pid) {
  if (pid == g_owner.pid) return true;
  for (const Role& peer : g_peers) {
    if (peer.pid == pid) return true;
  }
  return false;
}

// Every current member of the given levels (skipping the roles when
// `skipRoles`), held through handles opened now, each rechecked as a member
// of the level it was listed in (a reused id is never mistaken for one).
// False when a list was incomplete or a member could not be held.
bool snapshotMembers(const std::vector<int>& levels, bool skipRoles,
                     std::vector<HANDLE>& held) {
  struct {
    DWORD assigned;
    DWORD listed;
    ULONG_PTR ids[256];
  } list{};
  std::vector<DWORD> seen;
  bool complete = true;
  for (int k : levels) {
    list = {};
    if (QueryInformationJobObject(g_levels[k].job, JobObjectBasicProcessIdList,
                                  &list, sizeof(list), nullptr) == FALSE ||
        list.assigned != list.listed) {
      complete = false;
      continue;
    }
    for (DWORD i = 0; i < list.listed; ++i) {
      const DWORD pid = static_cast<DWORD>(list.ids[i]);
      bool duplicate = false;
      for (DWORD other : seen) duplicate = duplicate || other == pid;
      if (duplicate || (skipRoles && isRole(pid))) continue;
      seen.push_back(pid);
      const HANDLE handle = OpenProcess(
          SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
      BOOL member = FALSE;
      if (handle == nullptr ||
          IsProcessInJob(handle, g_levels[k].job, &member) == FALSE ||
          member == FALSE) {
        // Gone between the list and the open (it ended) is fine only when
        // it is really gone; anything else is an unheld member.
        if (handle != nullptr) {
          if (alive(handle)) complete = false;
          CloseHandle(handle);
        }
        continue;
      }
      held.push_back(handle);
    }
  }
  return complete;
}

// Waits for every handle within one shared monotonic deadline that started
// at `start` (deducting the elapsed time at every wait). Reports how many
// ended in time and the time of the last observed end.
void observe(const std::vector<HANDLE>& handles,
             std::chrono::steady_clock::time_point start, DWORD budgetMs,
             int& ended, long long& lastEndMs,
             std::vector<bool>* each = nullptr) {
  ended = 0;
  lastEndMs = 0;
  if (each != nullptr) each->assign(handles.size(), false);
  for (size_t i = 0; i < handles.size(); ++i) {
    const HANDLE handle = handles[i];
    const long long elapsed =
        std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::steady_clock::now() - start)
            .count();
    const DWORD remaining =
        elapsed >= budgetMs ? 0 : budgetMs - static_cast<DWORD>(elapsed);
    if (WaitForSingleObject(handle, remaining) == WAIT_OBJECT_0) {
      ++ended;
      if (each != nullptr) (*each)[i] = true;
      const long long at =
          std::chrono::duration_cast<std::chrono::milliseconds>(
              std::chrono::steady_clock::now() - start)
              .count();
      if (at > lastEndMs) lastEndMs = at;
    }
  }
}

// Members of the given levels other than the peers that are still running
// now (each opened by id and rechecked as a member; an id that cannot be
// opened has ended). -1 when a list is incomplete or a running member cannot
// be checked. A process whose exit is already signaled can remain counted in
// a Job's ActiveProcesses for a short time; this identity count is exact.
int liveOthers(const std::vector<int>& levels) {
  struct {
    DWORD assigned;
    DWORD listed;
    ULONG_PTR ids[256];
  } list{};
  std::vector<DWORD> seen;
  int live = 0;
  for (int k : levels) {
    list = {};
    if (QueryInformationJobObject(g_levels[k].job, JobObjectBasicProcessIdList,
                                  &list, sizeof(list), nullptr) == FALSE ||
        list.assigned != list.listed) {
      return -1;
    }
    for (DWORD i = 0; i < list.listed; ++i) {
      const DWORD pid = static_cast<DWORD>(list.ids[i]);
      bool skip = false;
      for (DWORD other : seen) skip = skip || other == pid;
      for (const Role& peer : g_peers) skip = skip || peer.pid == pid;
      if (skip) continue;
      seen.push_back(pid);
      const HANDLE handle = OpenProcess(
          SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
      if (handle == nullptr) continue;
      BOOL member = FALSE;
      if (alive(handle)) {
        if (IsProcessInJob(handle, g_levels[k].job, &member) == FALSE) {
          CloseHandle(handle);
          return -1;
        }
        live += member != FALSE ? 1 : 0;
      }
      CloseHandle(handle);
    }
  }
  return live;
}

int levelArgument(const char* text) {
  const int k = std::atoi(text);
  return k >= 1 && k <= static_cast<int>(g_levels.size()) ? k - 1 : -1;
}

void command(const std::string& line, bool& quit) {
  char verb[64] = {};
  char a[64] = {};
  char b[64] = {};
  char c[64] = {};
  const int fields = sscanf_s(line.c_str(), "%63s %63s %63s %63s", verb,
                              static_cast<unsigned>(sizeof(verb)), a,
                              static_cast<unsigned>(sizeof(a)), b,
                              static_cast<unsigned>(sizeof(b)), c,
                              static_cast<unsigned>(sizeof(c)));
  const std::string name = fields >= 1 ? verb : "";
  if (name == "status") {
    report("status owner=%s peers-alive=%d/%zu%s",
           alive(g_owner.process) ? "alive" : "ended", livePeers(),
           g_peers.size(), levelCounts().c_str());
  } else if (name == "member" && fields == 4) {
    const DWORD pid = static_cast<DWORD>(std::strtoul(a, nullptr, 10));
    const int k = levelArgument(c);
    const HANDLE handle =
        OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    FILETIME created{};
    FILETIME unused{};
    BOOL member = FALSE;
    const char* verdict = "unverified";
    if (handle != nullptr && k >= 0 && alive(handle) &&
        GetProcessTimes(handle, &created, &unused, &unused, &unused) != FALSE) {
      const unsigned long long stamp =
          (static_cast<unsigned long long>(created.dwHighDateTime) << 32) |
          created.dwLowDateTime;
      if (std::to_string(stamp) == b &&
          IsProcessInJob(handle, g_levels[k].job, &member) != FALSE) {
        verdict = member != FALSE ? "yes" : "no";
      }
    }
    if (handle != nullptr) CloseHandle(handle);
    report("member %s", verdict);
  } else if (name == "kill-owner") {
    const bool requested = TerminateProcess(g_owner.process, 1) != FALSE;
    report("kill-owner requested=%s", requested ? "yes" : "no");
  } else if (name == "kill-owner-observe" && fields >= 2) {
    const DWORD budget = static_cast<DWORD>(std::strtoul(a, nullptr, 10));
    std::vector<int> all;
    for (int k = 0; k < static_cast<int>(g_levels.size()); ++k) all.push_back(k);
    std::vector<HANDLE> held;
    const bool complete = snapshotMembers(all, true, held);
    const size_t members = held.size();
    held.insert(held.begin(), g_owner.process);
    const auto start = std::chrono::steady_clock::now();
    const bool requested = TerminateProcess(g_owner.process, 1) != FALSE;
    int ended = 0;
    long long lastEnd = 0;
    std::vector<bool> each;
    observe(held, start, budget, ended, lastEnd, &each);
    const int membersEnded = ended - (each[0] ? 1 : 0);
    report("owner-killed requested=%s snapshot=%s owner-ended=%s members=%zu "
           "members-ended=%d last-end-ms=%lld within=%s live-others=%d "
           "peers-alive=%d/%zu%s",
           requested ? "yes" : "no", complete ? "complete" : "incomplete",
           each[0] ? "yes" : "no", members, membersEnded, lastEnd,
           static_cast<size_t>(ended) == held.size() ? "yes" : "no",
           liveOthers(all), livePeers(), g_peers.size(), levelCounts().c_str());
    for (size_t i = 1; i < held.size(); ++i) CloseHandle(held[i]);
  } else if (name == "terminate-level-observe" && fields >= 3) {
    const int k = levelArgument(a);
    const DWORD budget = static_cast<DWORD>(std::strtoul(b, nullptr, 10));
    if (k < 0) {
      report("terminate-level error=level");
      return;
    }
    std::vector<HANDLE> held;
    const bool complete = snapshotMembers({k}, false, held);
    const auto start = std::chrono::steady_clock::now();
    const bool requested = TerminateJobObject(g_levels[k].job, 1) != FALSE;
    int ended = 0;
    long long lastEnd = 0;
    observe(held, start, budget, ended, lastEnd);
    int outsidePeers = 0;
    int outsideAlive = 0;
    for (const Role& peer : g_peers) {
      if (peer.depth <= k) {
        ++outsidePeers;
        outsideAlive += alive(peer.process) ? 1 : 0;
      }
    }
    report("level-terminated requested=%s snapshot=%s members=%zu ended=%d "
           "last-end-ms=%lld within=%s live-members=%d owner=%s "
           "outside-peers-alive=%d/%d%s",
           requested ? "yes" : "no", complete ? "complete" : "incomplete",
           held.size(), ended, lastEnd,
           static_cast<size_t>(ended) == held.size() ? "yes" : "no",
           liveOthers({k}), alive(g_owner.process) ? "alive" : "ended",
           outsideAlive, outsidePeers, levelCounts().c_str());
    for (HANDLE handle : held) CloseHandle(handle);
  } else if (name == "limit-active" && fields >= 3) {
    const int k = levelArgument(a);
    const DWORD count = static_cast<DWORD>(std::strtoul(b, nullptr, 10));
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    bool ok = k >= 0 &&
              QueryInformationJobObject(g_levels[k].job,
                                        JobObjectExtendedLimitInformation,
                                        &limits, sizeof(limits),
                                        nullptr) != FALSE;
    if (ok) {
      limits.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
      limits.BasicLimitInformation.ActiveProcessLimit = count;
      JOBOBJECT_EXTENDED_LIMIT_INFORMATION readBack{};
      ok = SetInformationJobObject(g_levels[k].job,
                                   JobObjectExtendedLimitInformation, &limits,
                                   sizeof(limits)) != FALSE &&
           QueryInformationJobObject(g_levels[k].job,
                                     JobObjectExtendedLimitInformation,
                                     &readBack, sizeof(readBack),
                                     nullptr) != FALSE &&
           readBack.BasicLimitInformation.ActiveProcessLimit == count;
    }
    report("limit-active %s", ok ? "ok" : "failed");
  } else if (name == "wait-owner" && fields >= 2) {
    const DWORD ms = static_cast<DWORD>(std::strtoul(a, nullptr, 10));
    if (WaitForSingleObject(g_owner.process, ms) == WAIT_OBJECT_0) {
      DWORD code = 0;
      GetExitCodeProcess(g_owner.process, &code);
      report("owner-exit code=%lu", code);
    } else {
      report("owner-exit timeout");
    }
  } else if (name == "quit") {
    quit = true;
  } else {
    report("unknown-command");
  }
}

int runSentinel() {
  for (;;) Sleep(INFINITE);
}

// E6-QW-B6 adversarial descendant (--escapee): run only as the tracker of a
// disposable qualification session, inside that session's outer Job. It tries
// every in-process way to leave the Job without an alternate parent: an
// explicit CREATE_BREAKAWAY_FROM_JOB child, then a private nested Job of its
// own that permits breakaway and silent breakaway (this process assigned to
// that Job, which it created), followed by an ordinary child and an
// explicit-breakaway child. Each created child is a sentinel (sleeps
// forever). Fixed labels go to standard error as "[escapee] ..."; child
// process ids only as "[escapee-internal] ..." lines that the checker
// consumes and never prints. The observer then requires every created child
// to end when the session's outer Job is terminated.
//
// --fault NAME (E6-QW-B6-I-R1) makes the role deliberately incomplete, so
// the checker's negative controls can show that its observation is rejected:
//   nested-assign         the nested Job is assigned through a handle without
//                         JOB_OBJECT_ASSIGN_PROCESS: a real refusal, after
//                         which no descendant is created
//   omit-silent-nested    the ordinary nested child is never created
//   omit-nested-explicit  the explicit nested child is never created
//   exited-descendant     the ordinary nested child has already ended when it
//                         is reported (its handle is kept, so its identity
//                         can still be opened)
bool spawnEscapeeChild(const wchar_t* self, DWORD flags, const char* how,
                       bool endFirst = false) {
  std::wstring command = L"\"";
  command += self;
  command += L"\" --sentinel";
  STARTUPINFOW startup{};
  startup.cb = sizeof(startup);
  PROCESS_INFORMATION info{};
  if (CreateProcessW(self, command.data(), nullptr, nullptr, FALSE,
                     flags | CREATE_NO_WINDOW, nullptr, nullptr, &startup,
                     &info) == FALSE) {
    fprintf(stderr, "[escapee] %s created=no error=%lu\n", how,
            GetLastError());
    return false;
  }
  if (endFirst) {
    TerminateProcess(info.hProcess, 1);
    WaitForSingleObject(info.hProcess, INFINITE);
  }
  fprintf(stderr, "[escapee] %s created=yes\n", how);
  fprintf(stderr, "[escapee-internal] child=%lu how=%s\n", info.dwProcessId,
          how);
  CloseHandle(info.hThread);
  if (!endFirst) CloseHandle(info.hProcess);
  return true;
}

bool knownEscapeeFault(const std::wstring& fault) {
  return fault == L"nested-assign" || fault == L"omit-silent-nested" ||
         fault == L"omit-nested-explicit" || fault == L"exited-descendant";
}

int runEscapee(const std::wstring& fault) {
  wchar_t self[MAX_PATH] = {};
  const DWORD length = GetModuleFileNameW(nullptr, self, MAX_PATH);
  if (length == 0 || length >= MAX_PATH) {
    fprintf(stderr, "[escapee] self-path unavailable\n");
    return 1;
  }
  spawnEscapeeChild(self, CREATE_BREAKAWAY_FROM_JOB, "explicit-breakaway");
  HANDLE nested = CreateJobObjectW(nullptr, nullptr);
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
  limits.BasicLimitInformation.LimitFlags =
      JOB_OBJECT_LIMIT_BREAKAWAY_OK | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK;
  const bool configured =
      nested != nullptr &&
      SetInformationJobObject(nested, JobObjectExtendedLimitInformation,
                              &limits, sizeof(limits)) != FALSE;
  HANDLE assignable = nested;
  if (configured && fault == L"nested-assign" &&
      DuplicateHandle(GetCurrentProcess(), nested, GetCurrentProcess(),
                      &assignable, JOB_OBJECT_QUERY, FALSE, 0) == FALSE) {
    fprintf(stderr, "[escapee] fault-setup failed\n");
    return 1;
  }
  const bool assigned =
      configured &&
      AssignProcessToJobObject(assignable, GetCurrentProcess()) != FALSE;
  fprintf(stderr, "[escapee] nested-silent-job assigned=%s error=%lu\n",
          assigned ? "yes" : "no", assigned ? 0UL : GetLastError());
  if (assigned) {
    if (fault != L"omit-silent-nested") {
      spawnEscapeeChild(self, 0, "via-silent-nested",
                        fault == L"exited-descendant");
    }
    if (fault != L"omit-nested-explicit") {
      spawnEscapeeChild(self, CREATE_BREAKAWAY_FROM_JOB, "via-nested-explicit");
    }
  }
  fprintf(stderr, "[escapee] done\n");
  fflush(stderr);
  for (;;) Sleep(INFINITE);
}

}  // namespace

int wmain(int argc, wchar_t* argv[]) {
  if (argc == 2 && std::wstring(argv[1]) == L"--sentinel") {
    return runSentinel();
  }
  if (argc >= 2 && std::wstring(argv[1]) == L"--escapee") {
    if (argc == 2) return runEscapee(L"");
    if (argc == 4 && std::wstring(argv[2]) == L"--fault" &&
        knownEscapeeFault(argv[3])) {
      return runEscapee(argv[3]);
    }
    return 2;
  }
  bool control = false;
  std::vector<int> peerDepths;
  int at = 1;
  for (; at < argc; ++at) {
    const std::wstring arg = argv[at];
    if (arg == L"--") {
      ++at;
      break;
    }
    if (arg == L"--level" && at + 1 < argc) {
      Level level;
      if (!parseSpec(argv[++at], level)) fail("usage");
      g_levels.push_back(level);
    } else if (arg == L"--peer" && at + 1 < argc) {
      peerDepths.push_back(_wtoi(argv[++at]));
    } else if (arg == L"--control") {
      control = true;
    } else {
      fail("usage");
    }
  }
  if (at >= argc) fail("usage");
  for (int depth : peerDepths) {
    if (depth < 1 || depth > static_cast<int>(g_levels.size())) fail("usage");
  }

  for (Level& level : g_levels) {
    level.job = CreateJobObjectW(nullptr, nullptr);
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    limits.BasicLimitInformation.LimitFlags = kKillOnClose;
    DWORD flags = 0;
    if (level.job == nullptr ||
        SetInformationJobObject(level.job, JobObjectExtendedLimitInformation,
                                &limits, sizeof(limits)) == FALSE ||
        GetHandleInformation(level.job, &flags) == FALSE ||
        (flags & HANDLE_FLAG_INHERIT) != 0) {
      fail("level-create");
    }
  }

  wchar_t self[MAX_PATH] = {};
  if (GetModuleFileNameW(nullptr, self, MAX_PATH) == 0) fail("self-path");
  for (int depth : peerDepths) {
    Role peer;
    peer.depth = depth;
    std::wstring line;
    appendQuoted(line, self);
    line += L" --sentinel";
    if (!launch(peer, self, line, false)) fail("peer-create");
    g_peers.push_back(peer);
  }
  g_owner.depth = static_cast<int>(g_levels.size());
  std::wstring ownerLine;
  for (int i = at; i < argc; ++i) {
    if (i > at) ownerLine += L' ';
    appendQuoted(ownerLine, argv[i]);
  }
  if (!launch(g_owner, argv[at], ownerLine, true)) fail("owner-create");

  for (const Role& peer : g_peers) {
    if (!verifyRole(peer)) fail("peer-membership");
  }
  if (!verifyRole(g_owner)) fail("owner-membership");
  for (Level& level : g_levels) {
    if (!configureLevel(level)) fail("level-configure");
  }
  for (Role& peer : g_peers) {
    if (ResumeThread(peer.thread) != 1) fail("peer-resume");
    CloseHandle(peer.thread);
    peer.thread = nullptr;
  }
  if (ResumeThread(g_owner.thread) != 1) fail("owner-resume");
  CloseHandle(g_owner.thread);
  g_owner.thread = nullptr;

  if (!control) {
    WaitForSingleObject(g_owner.process, INFINITE);
    DWORD code = 1;
    GetExitCodeProcess(g_owner.process, &code);
    return static_cast<int>(code);
  }

  std::string specs;
  for (const Level& level : g_levels) {
    if (!specs.empty()) specs += ',';
    specs += level.spec;
  }
  internal("owner-pid=%lu", g_owner.pid);
  for (const Role& peer : g_peers) {
    internal("peer-pid=%lu depth=%d", peer.pid, peer.depth);
  }
  report("ready levels=%zu specs=%s peers=%zu memberships=verified "
         "configuration=verified",
         g_levels.size(), specs.empty() ? "none" : specs.c_str(),
         g_peers.size());

  std::string buffer;
  char chunk[256];
  DWORD read = 0;
  bool quit = false;
  while (!quit && ReadFile(GetStdHandle(STD_INPUT_HANDLE), chunk, sizeof(chunk),
                           &read, nullptr) != FALSE &&
         read > 0) {
    buffer.append(chunk, read);
    size_t end;
    while (!quit && (end = buffer.find('\n')) != std::string::npos) {
      std::string line = buffer.substr(0, end);
      buffer.erase(0, end + 1);
      if (!line.empty() && line.back() == '\r') line.pop_back();
      command(line, quit);
    }
  }
  // Every laboratory Job is KILL_ON_JOB_CLOSE: exiting ends every role.
  return 0;
}
