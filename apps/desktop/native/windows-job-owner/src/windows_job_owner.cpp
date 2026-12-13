// v0.16.0 Phase E / E6-QW-B3 (AL-0): Electron main-process Windows external
// per-session Job owner (Node-API adapter).
//
// The adapter owns one private outer Job per tracker session and the exact
// tracker process of that session. Native Core keeps its inner Job, helper
// ownership, camera, tracking, cleanup registry, and MotionFrame output; the
// adapter never looks inside the tracker.
//
// Admission (createSession, then resume):
//   1. the owner must be verified job-free (IsProcessInJob(self, NULL)
//      succeeds and reports no job); a nested owner is refused;
//   2. one unnamed outer Job with a non-inheritable handle, limits set and
//      read back as exactly JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, and the owner
//      verified not a member;
//   3. the tracker is created with CreateProcessW, CREATE_SUSPENDED,
//      STARTUPINFOEX, the creation-time JOB_LIST {outer}, and a HANDLE_LIST of
//      exactly its three stdio pipe ends; executable, argv, cwd, and the
//      environment come from the plan unchanged, stdout and stderr are
//      separate pipes;
//   4. exact membership is verified before the tracker runs: IsProcessInJob
//      (tracker, outer) and an outer process list of exactly {tracker};
//   5. observation (stdout, stderr, exit) starts before resume, and the caller
//      commits generation ownership between createSession and resume;
//   6. resume happens exactly once and requires a previous suspend count of
//      one.
// Any refusal after the tracker exists terminates it unresumed through its
// exact handle; the session then needs a confirmed end like any other. There
// is never a retry with weaker containment, no breakaway, and no pid-based
// termination.
//
// A session end is released only by confirmEnd: confirmed exit of the exact
// tracker handle and a successful outer accounting query reporting zero
// active processes. The owner retains no process handle other than the
// tracker's. Until release the outer Job stays open. TerminateJobObject is
// the explicit force cleanup. Closing the last Job handle (owner death or a
// garbage-collected unreleased session) is only the kernel backstop of
// KILL_ON_JOB_CLOSE, never a confirmed completion.
//
// Every blocking wait runs off the JavaScript thread: confirmEnd in a
// Node-API async work item, stdout/stderr reads and the exit wait on owned
// threads that deliver through one thread-safe function per session.
//
// No Job or process handle value ever reaches JavaScript; sessions are opaque
// externals. LVK_WINDOWS_JOB_OWNER_TEST_SEAM (the separate *_test_seam target
// only) adds a nested-owner allowance, fault injection, and exact-handle
// observation for synthetic fixtures; the production target has none of it.

#ifndef _WIN32
#error "lvk_windows_job_owner is Windows-only"
#endif

#include <windows.h>

#include <algorithm>
#include <chrono>
#include <cstdint>
#include <cstring>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#include "node_api_abi.h"

#ifndef LVK_WINDOWS_JOB_OWNER_TEST_SEAM
#define LVK_WINDOWS_JOB_OWNER_TEST_SEAM 0
#endif

namespace {

constexpr size_t kAutoLength = SIZE_MAX;
constexpr DWORD kPipeBufferBytes = 65536;
constexpr DWORD kReadChunkBytes = 65536;
constexpr size_t kEventQueueMax = 32;
constexpr size_t kMaxCommandLineChars = 32766;
constexpr DWORD kDrainPollMs = 5;
constexpr DWORD kMaxWaitMs = 60000;
constexpr DWORD kExpectedLimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;

// ---- Node-API function table ------------------------------------------------

template <typename T>
using NapiFunction = T;

struct NapiTable {
#define LVK_NAPI_FIELD(name, type) NapiFunction<type> name = nullptr;
  LVK_NAPI_FUNCTIONS(LVK_NAPI_FIELD)
#undef LVK_NAPI_FIELD
};

NapiTable napi;

bool resolveNapi() {
  const HMODULE host = GetModuleHandleW(nullptr);
  if (host == nullptr) {
    return false;
  }
  bool resolved = true;
#define LVK_NAPI_RESOLVE(name, type)                                \
  napi.name = reinterpret_cast<type>(GetProcAddress(host, #name)); \
  resolved = resolved && napi.name != nullptr;
  LVK_NAPI_FUNCTIONS(LVK_NAPI_RESOLVE)
#undef LVK_NAPI_RESOLVE
  return resolved;
}

// ---- small helpers ------------------------------------------------------------

class OwnedHandle {
 public:
  OwnedHandle() = default;
  explicit OwnedHandle(HANDLE handle) : handle_(handle) {}
  OwnedHandle(const OwnedHandle&) = delete;
  OwnedHandle& operator=(const OwnedHandle&) = delete;
  ~OwnedHandle() { reset(); }

  HANDLE get() const { return handle_; }
  HANDLE* out() {
    reset();
    return &handle_;
  }
  HANDLE release() {
    HANDLE handle = handle_;
    handle_ = nullptr;
    return handle;
  }
  void reset(HANDLE handle = nullptr) {
    if (handle_ != nullptr && handle_ != INVALID_HANDLE_VALUE) {
      CloseHandle(handle_);
    }
    handle_ = handle;
  }
  explicit operator bool() const {
    return handle_ != nullptr && handle_ != INVALID_HANDLE_VALUE;
  }

 private:
  HANDLE handle_ = nullptr;
};

void closeIfOpen(HANDLE& handle) {
  if (handle != nullptr && handle != INVALID_HANDLE_VALUE) {
    CloseHandle(handle);
  }
  handle = nullptr;
}

napi_value undefinedValue(napi_env env) {
  napi_value value = nullptr;
  napi.napi_get_undefined(env, &value);
  return value;
}

napi_value nullValue(napi_env env) {
  napi_value value = nullptr;
  napi.napi_get_null(env, &value);
  return value;
}

napi_value boolValue(napi_env env, bool flag) {
  napi_value value = nullptr;
  napi.napi_get_boolean(env, flag, &value);
  return value;
}

napi_value numberValue(napi_env env, double number) {
  napi_value value = nullptr;
  napi.napi_create_double(env, number, &value);
  return value;
}

napi_value stringValue(napi_env env, const char* text) {
  napi_value value = nullptr;
  napi.napi_create_string_utf8(env, text, kAutoLength, &value);
  return value;
}

void setProperty(napi_env env, napi_value object, const char* name,
                 napi_value value) {
  napi.napi_set_named_property(env, object, name, value);
}

napi_value throwTypeError(napi_env env, const char* message) {
  napi.napi_throw_error(env, "ERR_LVK_JOB_OWNER_ARGUMENT", message);
  return nullptr;
}

bool typeOf(napi_env env, napi_value value, napi_valuetype expected) {
  napi_valuetype actual = napi_undefined;
  return value != nullptr && napi.napi_typeof(env, value, &actual) == napi_ok &&
         actual == expected;
}

bool readString(napi_env env, napi_value value, std::wstring& out) {
  if (!typeOf(env, value, napi_string)) {
    return false;
  }
  size_t length = 0;
  if (napi.napi_get_value_string_utf16(env, value, nullptr, 0, &length) !=
      napi_ok) {
    return false;
  }
  std::u16string buffer(length + 1, u'\0');
  size_t copied = 0;
  if (napi.napi_get_value_string_utf16(env, value, buffer.data(),
                                       buffer.size(), &copied) != napi_ok ||
      copied != length) {
    return false;
  }
  out.assign(buffer.begin(), buffer.begin() + static_cast<ptrdiff_t>(length));
  return out.find(L'\0') == std::wstring::npos;
}

bool readProperty(napi_env env, napi_value object, const char* name,
                  napi_value& out) {
  bool present = false;
  if (napi.napi_has_named_property(env, object, name, &present) != napi_ok ||
      !present) {
    out = nullptr;
    return true;
  }
  return napi.napi_get_named_property(env, object, name, &out) == napi_ok;
}

bool isNullish(napi_env env, napi_value value) {
  return value == nullptr || typeOf(env, value, napi_undefined) ||
         typeOf(env, value, napi_null);
}

bool readStringArray(napi_env env, napi_value value,
                     std::vector<std::wstring>& out) {
  bool isArray = false;
  if (value == nullptr || napi.napi_is_array(env, value, &isArray) != napi_ok ||
      !isArray) {
    return false;
  }
  uint32_t length = 0;
  if (napi.napi_get_array_length(env, value, &length) != napi_ok) {
    return false;
  }
  out.clear();
  for (uint32_t i = 0; i < length; ++i) {
    napi_value element = nullptr;
    std::wstring text;
    if (napi.napi_get_element(env, value, i, &element) != napi_ok ||
        !readString(env, element, text)) {
      return false;
    }
    out.push_back(std::move(text));
  }
  return true;
}

bool readUint32(napi_env env, napi_value value, uint32_t& out) {
  return typeOf(env, value, napi_number) &&
         napi.napi_get_value_uint32(env, value, &out) == napi_ok;
}

// "X:\..." or "\\..." only; the manager always passes absolute paths and
// the adapter never searches PATH.
bool isAbsoluteWindowsPath(const std::wstring& path) {
  if (path.size() >= 3 && ((path[0] >= L'A' && path[0] <= L'Z') ||
                           (path[0] >= L'a' && path[0] <= L'z')) &&
      path[1] == L':' && (path[2] == L'\\' || path[2] == L'/')) {
    return true;
  }
  return path.size() >= 3 && (path[0] == L'\\' || path[0] == L'/') &&
         (path[1] == L'\\' || path[1] == L'/');
}

// The MSVCRT / CommandLineToArgvW quoting rule, as libuv applies it to every
// argv element of a Node.js spawn (windowsVerbatimArguments: false).
void appendQuotedArgument(std::wstring& commandLine, const std::wstring& arg) {
  if (arg.empty()) {
    commandLine += L"\"\"";
    return;
  }
  if (arg.find_first_of(L" \t\"") == std::wstring::npos) {
    commandLine += arg;
    return;
  }
  if (arg.find_first_of(L"\"\\") == std::wstring::npos) {
    commandLine += L'"';
    commandLine += arg;
    commandLine += L'"';
    return;
  }
  commandLine += L'"';
  size_t backslashes = 0;
  for (const wchar_t c : arg) {
    if (c == L'\\') {
      ++backslashes;
      continue;
    }
    if (c == L'"') {
      commandLine.append(backslashes * 2 + 1, L'\\');
    } else {
      commandLine.append(backslashes, L'\\');
    }
    commandLine += c;
    backslashes = 0;
  }
  commandLine.append(backslashes * 2, L'\\');
  commandLine += L'"';
}

// A sorted (ordinal, case-insensitive) Unicode environment block. Keys must
// be non-empty, unique, and free of '='.
bool buildEnvironmentBlock(std::vector<std::wstring> entries,
                           std::vector<wchar_t>& block) {
  for (const std::wstring& entry : entries) {
    const size_t separator = entry.find(L'=');
    if (separator == 0 || separator == std::wstring::npos) {
      return false;
    }
  }
  const auto keyOf = [](const std::wstring& entry) {
    return entry.substr(0, entry.find(L'='));
  };
  const auto compareKeys = [&](const std::wstring& a, const std::wstring& b) {
    const std::wstring ka = keyOf(a);
    const std::wstring kb = keyOf(b);
    return CompareStringOrdinal(ka.c_str(), static_cast<int>(ka.size()),
                                kb.c_str(), static_cast<int>(kb.size()), TRUE);
  };
  std::sort(entries.begin(), entries.end(),
            [&](const std::wstring& a, const std::wstring& b) {
              return compareKeys(a, b) == CSTR_LESS_THAN;
            });
  for (size_t i = 1; i < entries.size(); ++i) {
    if (compareKeys(entries[i - 1], entries[i]) == CSTR_EQUAL) {
      return false;
    }
  }
  block.clear();
  for (const std::wstring& entry : entries) {
    block.insert(block.end(), entry.begin(), entry.end());
    block.push_back(L'\0');
  }
  if (entries.empty()) {
    block.push_back(L'\0');
  }
  block.push_back(L'\0');
  return true;
}

// ---- session ------------------------------------------------------------------

enum class EventKind { Stdout, StdoutEnd, Stderr, StderrEnd, TrackerExit };

struct Event {
  EventKind kind = EventKind::StdoutEnd;
  std::vector<char> bytes;
  DWORD code = 0;
};

enum class Phase { Prepared, Running, Refused, Released };

const char* phaseLabel(Phase phase) {
  switch (phase) {
    case Phase::Prepared:
      return "prepared";
    case Phase::Running:
      return "running";
    case Phase::Refused:
      return "refused";
    case Phase::Released:
      return "released";
  }
  return "unknown";
}

struct Session {
  std::mutex mutex;
  Phase phase = Phase::Released;
  HANDLE job = nullptr;      // outer Job: unnamed, non-inheritable, owner-only
  HANDLE process = nullptr;  // exact tracker handle
  HANDLE thread = nullptr;   // tracker primary thread, until resumed
  HANDLE stdinWrite = nullptr;
  DWORD pid = 0;
  bool resumeAttempted = false;
  bool resumed = false;
  double previousSuspendCount = -1;
  bool confirmInFlight = false;
  bool exitCodeKnown = false;
  DWORD exitCode = 0;
  napi_threadsafe_function events = nullptr;
  bool ownerEventReference = false;
#if LVK_WINDOWS_JOB_OWNER_TEST_SEAM
  std::wstring fault;
#endif

  // Last reference gone: closing the outer Job here is the kernel backstop
  // (KILL_ON_JOB_CLOSE), never a confirmed end.
  ~Session() { closeHandlesLocked(); }

  void closeHandlesLocked() {
    closeIfOpen(thread);
    closeIfOpen(process);
    closeIfOpen(stdinWrite);
    closeIfOpen(job);
  }
};

struct SessionRef {
  std::shared_ptr<Session> session;
};

void releaseOwnerEventReference(Session& session) {
  napi_threadsafe_function events = nullptr;
  {
    std::lock_guard<std::mutex> lock(session.mutex);
    if (!session.ownerEventReference) {
      return;
    }
    session.ownerEventReference = false;
    events = session.events;
  }
  napi.napi_release_threadsafe_function(events, napi_tsfn_release);
}

void finalizeSessionRef(napi_env, void* data, void*) {
  auto* ref = static_cast<SessionRef*>(data);
  if (ref->session) {
    releaseOwnerEventReference(*ref->session);
  }
  delete ref;
}

std::shared_ptr<Session> sessionFromValue(napi_env env, napi_value value) {
  void* data = nullptr;
  if (!typeOf(env, value, napi_external) ||
      napi.napi_get_value_external(env, value, &data) != napi_ok ||
      data == nullptr) {
    return nullptr;
  }
  return static_cast<SessionRef*>(data)->session;
}

// ---- observation threads ---------------------------------------------------------

void deliverEvent(napi_env env, napi_value callback, void*, void* data) {
  std::unique_ptr<Event> event(static_cast<Event*>(data));
  if (env == nullptr || callback == nullptr) {
    return;
  }
  const char* label = "stdout-end";
  napi_value payload = undefinedValue(env);
  switch (event->kind) {
    case EventKind::Stdout:
    case EventKind::Stderr: {
      label = event->kind == EventKind::Stdout ? "stdout" : "stderr";
      void* copy = nullptr;
      napi.napi_create_buffer_copy(env, event->bytes.size(),
                                   event->bytes.data(), &copy, &payload);
      break;
    }
    case EventKind::StdoutEnd:
      label = "stdout-end";
      break;
    case EventKind::StderrEnd:
      label = "stderr-end";
      break;
    case EventKind::TrackerExit:
      label = "tracker-exit";
      payload = numberValue(env, static_cast<double>(event->code));
      break;
  }
  napi_value argv[2] = {stringValue(env, label), payload};
  napi.napi_call_function(env, undefinedValue(env), callback, 2, argv,
                          nullptr);
}

bool postEvent(napi_threadsafe_function events, std::unique_ptr<Event> event) {
  if (napi.napi_call_threadsafe_function(events, event.get(),
                                         napi_tsfn_blocking) != napi_ok) {
    return false;
  }
  event.release();
  return true;
}

void readerMain(HANDLE pipe, napi_threadsafe_function events, EventKind data,
                EventKind end) {
  std::vector<char> buffer(kReadChunkBytes);
  bool delivering = true;
  for (;;) {
    DWORD read = 0;
    if (ReadFile(pipe, buffer.data(), kReadChunkBytes, &read, nullptr) ==
        FALSE) {
      break;  // ERROR_BROKEN_PIPE: every write end is closed
    }
    if (read == 0 || !delivering) {
      continue;  // zero-length write, or the environment is closing
    }
    auto event = std::make_unique<Event>();
    event->kind = data;
    event->bytes.assign(buffer.data(), buffer.data() + read);
    delivering = postEvent(events, std::move(event));
  }
  CloseHandle(pipe);
  if (delivering) {
    auto event = std::make_unique<Event>();
    event->kind = end;
    postEvent(events, std::move(event));
  }
  napi.napi_release_threadsafe_function(events, napi_tsfn_release);
}

// Observes the tracker's exit through its own duplicate of the exact handle.
// This is notification only; release requires confirmEnd.
void exitWaiterMain(HANDLE process, napi_threadsafe_function events) {
  if (WaitForSingleObject(process, INFINITE) == WAIT_OBJECT_0) {
    auto event = std::make_unique<Event>();
    event->kind = EventKind::TrackerExit;
    if (GetExitCodeProcess(process, &event->code) == FALSE) {
      event->code = 0xffffffffu;
    }
    postEvent(events, std::move(event));
  }
  CloseHandle(process);
  napi.napi_release_threadsafe_function(events, napi_tsfn_release);
}

// ---- admission ------------------------------------------------------------------

struct Plan {
  std::wstring file;
  std::vector<std::wstring> args;
  std::wstring cwd;
  bool inheritEnvironment = true;
  std::vector<std::wstring> env;
  bool allowNestedOwner = false;  // test seam only
  std::wstring fault;             // test seam only
};

// Returns nullptr when the plan is well formed, otherwise a fixed reason.
const char* parsePlan(napi_env env, napi_value value, Plan& plan) {
  if (!typeOf(env, value, napi_object)) {
    return "invalid-plan";
  }
  napi_value file = nullptr;
  napi_value args = nullptr;
  napi_value cwd = nullptr;
  napi_value environment = nullptr;
  napi_value seam = nullptr;
  if (!readProperty(env, value, "file", file) ||
      !readProperty(env, value, "args", args) ||
      !readProperty(env, value, "cwd", cwd) ||
      !readProperty(env, value, "env", environment) ||
      !readProperty(env, value, "testSeam", seam)) {
    return "invalid-plan";
  }
  if (!readString(env, file, plan.file) || !isAbsoluteWindowsPath(plan.file) ||
      !readStringArray(env, args, plan.args) ||
      !readString(env, cwd, plan.cwd) || !isAbsoluteWindowsPath(plan.cwd)) {
    return "invalid-plan";
  }
  if (!isNullish(env, environment)) {
    plan.inheritEnvironment = false;
    if (!readStringArray(env, environment, plan.env)) {
      return "invalid-plan";
    }
  }
  if (!isNullish(env, seam)) {
#if LVK_WINDOWS_JOB_OWNER_TEST_SEAM
    if (!typeOf(env, seam, napi_object)) {
      return "invalid-plan";
    }
    napi_value allow = nullptr;
    napi_value fault = nullptr;
    if (!readProperty(env, seam, "allowNestedOwner", allow) ||
        !readProperty(env, seam, "fault", fault)) {
      return "invalid-plan";
    }
    if (!isNullish(env, allow) &&
        napi.napi_get_value_bool(env, allow, &plan.allowNestedOwner) !=
            napi_ok) {
      return "invalid-plan";
    }
    if (!isNullish(env, fault) && !readString(env, fault, plan.fault)) {
      return "invalid-plan";
    }
#else
    return "seam-unavailable";  // the production adapter has no test seam
#endif
  }
  return nullptr;
}

struct Admission {
  const char* stage = "prepared";
  bool prepared = false;
  bool childCreated = false;
  std::shared_ptr<Session> session;
};

// Exact membership: the tracker is in the outer Job and the outer Job holds
// exactly that one process.
const char* verifyMembership(Session& session, const Plan& plan) {
  BOOL inOuter = FALSE;
  bool queried = false;
  (void)plan;
#if LVK_WINDOWS_JOB_OWNER_TEST_SEAM
  if (plan.fault == L"not-member") {
    OwnedHandle decoy(CreateJobObjectW(nullptr, nullptr));
    queried = decoy && IsProcessInJob(session.process, decoy.get(),
                                      &inOuter) != FALSE;
  } else if (plan.fault == L"query-failure") {
    OwnedHandle weak;
    DuplicateHandle(GetCurrentProcess(), session.process, GetCurrentProcess(),
                    weak.out(), SYNCHRONIZE, FALSE, 0);
    queried = weak && IsProcessInJob(weak.get(), session.job, &inOuter) !=
                          FALSE;
  } else
#endif
  {
    queried = IsProcessInJob(session.process, session.job, &inOuter) != FALSE;
  }
  if (!queried) {
    return "membership-query-failed";
  }
  if (inOuter == FALSE) {
    return "not-member";
  }
  std::vector<ULONG_PTR> storage(2 + 8, 0);
  auto* list =
      reinterpret_cast<JOBOBJECT_BASIC_PROCESS_ID_LIST*>(storage.data());
  if (QueryInformationJobObject(
          session.job, JobObjectBasicProcessIdList, list,
          static_cast<DWORD>(storage.size() * sizeof(ULONG_PTR)),
          nullptr) == FALSE) {
    return "membership-query-failed";
  }
  if (list->NumberOfAssignedProcesses != 1 ||
      list->NumberOfProcessIdsInList != 1 ||
      static_cast<DWORD>(list->ProcessIdList[0]) != session.pid) {
    return "membership-inexact";
  }
  return nullptr;
}

// Terminates a created, unresumed tracker through its exact handle. The
// session keeps every handle and needs confirmEnd.
void refuseCreatedTracker(Session& session) {
  TerminateProcess(session.process, 1);
  session.phase = Phase::Refused;
}

Admission admit(napi_env env, const Plan& plan, napi_value onEvent) {
  Admission result;
  BOOL ownerInAnyJob = TRUE;
  if (IsProcessInJob(GetCurrentProcess(), nullptr, &ownerInAnyJob) == FALSE) {
    result.stage = "owner-profile-unverified";
    return result;
  }
  if (ownerInAnyJob != FALSE && !plan.allowNestedOwner) {
    result.stage = "owner-in-job";
    return result;
  }

  std::vector<wchar_t> environment;
  if (!plan.inheritEnvironment &&
      !buildEnvironmentBlock(plan.env, environment)) {
    result.stage = "invalid-plan";
    return result;
  }
  std::wstring commandLine;
  appendQuotedArgument(commandLine, plan.file);
  for (const std::wstring& arg : plan.args) {
    commandLine += L' ';
    appendQuotedArgument(commandLine, arg);
  }
  if (commandLine.size() > kMaxCommandLineChars) {
    result.stage = "invalid-plan";
    return result;
  }

  // The outer Job.
  OwnedHandle job(CreateJobObjectW(nullptr, nullptr));
  if (!job) {
    result.stage = "job-create-failed";
    return result;
  }
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
  limits.BasicLimitInformation.LimitFlags = kExpectedLimitFlags;
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION readBack{};
  if (SetInformationJobObject(job.get(), JobObjectExtendedLimitInformation,
                              &limits, sizeof(limits)) == FALSE ||
      QueryInformationJobObject(job.get(), JobObjectExtendedLimitInformation,
                                &readBack, sizeof(readBack),
                                nullptr) == FALSE ||
      readBack.BasicLimitInformation.LimitFlags != kExpectedLimitFlags) {
    result.stage = "job-limits-failed";
    return result;
  }
  DWORD handleFlags = 0;
  if (GetHandleInformation(job.get(), &handleFlags) == FALSE ||
      (handleFlags & HANDLE_FLAG_INHERIT) != 0) {
    result.stage = "job-handle-inheritable";
    return result;
  }
  BOOL ownerInOuter = TRUE;
  if (IsProcessInJob(GetCurrentProcess(), job.get(), &ownerInOuter) == FALSE ||
      ownerInOuter != FALSE) {
    result.stage = "owner-in-outer";
    return result;
  }

  // Separate stdio pipes. Both ends are created non-inheritable; only the
  // three child ends are made inheritable, and only for the HANDLE_LIST.
  OwnedHandle stdinRead;
  OwnedHandle stdinWrite;
  OwnedHandle stdoutRead;
  OwnedHandle stdoutWrite;
  OwnedHandle stderrRead;
  OwnedHandle stderrWrite;
  if (CreatePipe(stdinRead.out(), stdinWrite.out(), nullptr, 0) == FALSE ||
      CreatePipe(stdoutRead.out(), stdoutWrite.out(), nullptr,
                 kPipeBufferBytes) == FALSE ||
      CreatePipe(stderrRead.out(), stderrWrite.out(), nullptr,
                 kPipeBufferBytes) == FALSE ||
      SetHandleInformation(stdinRead.get(), HANDLE_FLAG_INHERIT,
                           HANDLE_FLAG_INHERIT) == FALSE ||
      SetHandleInformation(stdoutWrite.get(), HANDLE_FLAG_INHERIT,
                           HANDLE_FLAG_INHERIT) == FALSE ||
      SetHandleInformation(stderrWrite.get(), HANDLE_FLAG_INHERIT,
                           HANDLE_FLAG_INHERIT) == FALSE) {
    result.stage = "pipe-failed";
    return result;
  }

  SIZE_T attributeBytes = 0;
  InitializeProcThreadAttributeList(nullptr, 2, 0, &attributeBytes);
  std::vector<char> attributeStorage(attributeBytes);
  auto* attributes =
      reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(attributeStorage.data());
  if (attributeBytes == 0 ||
      InitializeProcThreadAttributeList(attributes, 2, 0, &attributeBytes) ==
          FALSE) {
    result.stage = "attribute-failed";
    return result;
  }
  HANDLE inherited[3] = {stdinRead.get(), stdoutWrite.get(),
                         stderrWrite.get()};
  HANDLE jobs[1] = {job.get()};
  const bool attributed =
      UpdateProcThreadAttribute(attributes, 0,
                                PROC_THREAD_ATTRIBUTE_HANDLE_LIST, inherited,
                                sizeof(inherited), nullptr, nullptr) != FALSE &&
      UpdateProcThreadAttribute(attributes, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST,
                                jobs, sizeof(jobs), nullptr, nullptr) != FALSE;
  if (!attributed) {
    DeleteProcThreadAttributeList(attributes);
    result.stage = "attribute-failed";
    return result;
  }

  STARTUPINFOEXW startup{};
  startup.StartupInfo.cb = sizeof(startup);
  startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
  startup.StartupInfo.wShowWindow = SW_SHOWDEFAULT;
  startup.StartupInfo.hStdInput = stdinRead.get();
  startup.StartupInfo.hStdOutput = stdoutWrite.get();
  startup.StartupInfo.hStdError = stderrWrite.get();
  startup.lpAttributeList = attributes;
  std::vector<wchar_t> commandBuffer(commandLine.begin(), commandLine.end());
  commandBuffer.push_back(L'\0');
  PROCESS_INFORMATION info{};
  const BOOL created = CreateProcessW(
      plan.file.c_str(), commandBuffer.data(), nullptr, nullptr, TRUE,
      CREATE_SUSPENDED | EXTENDED_STARTUPINFO_PRESENT |
          CREATE_UNICODE_ENVIRONMENT,
      plan.inheritEnvironment ? nullptr : environment.data(),
      plan.cwd.c_str(), &startup.StartupInfo, &info);
  DeleteProcThreadAttributeList(attributes);
  // The child ends belong to the child now (or to nobody on failure).
  stdinRead.reset();
  stdoutWrite.reset();
  stderrWrite.reset();
  if (created == FALSE) {
    result.stage = "create-process-failed";
    return result;
  }

  auto session = std::make_shared<Session>();
  session->job = job.release();
  session->process = info.hProcess;
  session->thread = info.hThread;
  session->pid = info.dwProcessId;
  session->stdinWrite = stdinWrite.release();
#if LVK_WINDOWS_JOB_OWNER_TEST_SEAM
  session->fault = plan.fault;
#endif
  result.childCreated = true;
  result.session = session;

  std::lock_guard<std::mutex> lock(session->mutex);
  if (const char* failure = verifyMembership(*session, plan)) {
    refuseCreatedTracker(*session);
    result.stage = failure;
    return result;
  }

  // Observation exists before the tracker runs.
  napi_value resourceName = stringValue(env, "lvkWindowsJobOwnerEvents");
  napi_threadsafe_function events = nullptr;
  if (napi.napi_create_threadsafe_function(
          env, onEvent, nullptr, resourceName, kEventQueueMax, 1, nullptr,
          nullptr, nullptr, deliverEvent, &events) != napi_ok) {
    refuseCreatedTracker(*session);
    result.stage = "observer-failed";
    return result;
  }
  session->events = events;
  session->ownerEventReference = true;

  OwnedHandle exitWatch;
  if (DuplicateHandle(GetCurrentProcess(), session->process,
                      GetCurrentProcess(), exitWatch.out(),
                      SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE,
                      0) == FALSE) {
    refuseCreatedTracker(*session);
    result.stage = "observer-failed";
    return result;
  }
  struct Observer {
    HANDLE handle;
    int role;  // 0 stdout, 1 stderr, 2 exit
  };
  Observer observers[3] = {{stdoutRead.release(), 0},
                           {stderrRead.release(), 1},
                           {exitWatch.release(), 2}};
  bool started = true;
  for (Observer& observer : observers) {
    if (!started ||
        napi.napi_acquire_threadsafe_function(events) != napi_ok) {
      started = false;
      CloseHandle(observer.handle);
      continue;
    }
    try {
      if (observer.role == 2) {
        std::thread(exitWaiterMain, observer.handle, events).detach();
      } else {
        std::thread(readerMain, observer.handle, events,
                    observer.role == 0 ? EventKind::Stdout : EventKind::Stderr,
                    observer.role == 0 ? EventKind::StdoutEnd
                                       : EventKind::StderrEnd)
            .detach();
      }
    } catch (...) {
      started = false;
      napi.napi_release_threadsafe_function(events, napi_tsfn_release);
      CloseHandle(observer.handle);
    }
  }
  if (!started) {
    refuseCreatedTracker(*session);
    result.stage = "observer-failed";
    return result;
  }

  session->phase = Phase::Prepared;
  result.prepared = true;
  result.stage = "prepared";
  return result;
}

napi_value jsCreateSession(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2] = {nullptr, nullptr};
  if (napi.napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) !=
          napi_ok ||
      argc < 2 || !typeOf(env, argv[1], napi_function)) {
    return throwTypeError(env, "createSession(plan, onEvent) expected");
  }
  napi_value out = nullptr;
  napi.napi_create_object(env, &out);
  Plan plan;
  Admission result;
  if (const char* invalid = parsePlan(env, argv[0], plan)) {
    result.stage = invalid;
  } else {
    result = admit(env, plan, argv[1]);
  }
  napi_value sessionValue = nullValue(env);
  if (result.session) {
    auto* ref = new SessionRef{result.session};
    if (napi.napi_create_external(env, ref, finalizeSessionRef, nullptr,
                                  &sessionValue) != napi_ok) {
      // Unreachable in practice; the Session destructor is the backstop.
      delete ref;
      sessionValue = nullValue(env);
    }
  }
  setProperty(env, out, "prepared", boolValue(env, result.prepared));
  setProperty(env, out, "stage", stringValue(env, result.stage));
  setProperty(env, out, "childCreated", boolValue(env, result.childCreated));
  setProperty(env, out, "pid",
              numberValue(env, result.session
                                   ? static_cast<double>(result.session->pid)
                                   : 0.0));
  setProperty(env, out, "session", sessionValue);
  return out;
}

// Resumes a prepared tracker exactly once; the previous suspend count must be
// one. Otherwise the tracker is terminated through its exact handle.
napi_value jsResume(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1] = {nullptr};
  napi.napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  const std::shared_ptr<Session> session = sessionFromValue(env, argv[0]);
  if (!session) {
    return throwTypeError(env, "resume(session) expected");
  }
  napi_value out = nullptr;
  napi.napi_create_object(env, &out);
  std::lock_guard<std::mutex> lock(session->mutex);
  if (session->phase != Phase::Prepared || session->resumeAttempted) {
    setProperty(env, out, "resumed", boolValue(env, false));
    setProperty(env, out, "stage", stringValue(env, "not-prepared"));
    setProperty(env, out, "previousSuspendCount", numberValue(env, -1));
    return out;
  }
  session->resumeAttempted = true;
#if LVK_WINDOWS_JOB_OWNER_TEST_SEAM
  if (session->fault == L"resume-count") {
    SuspendThread(session->thread);  // a real second suspension
  }
#endif
  const DWORD previous = ResumeThread(session->thread);
  session->previousSuspendCount =
      previous == static_cast<DWORD>(-1) ? -1 : static_cast<double>(previous);
  if (previous != 1) {
    refuseCreatedTracker(*session);
    setProperty(env, out, "resumed", boolValue(env, false));
    setProperty(env, out, "stage", stringValue(env, "resume-count"));
  } else {
    session->resumed = true;
    session->phase = Phase::Running;
    closeIfOpen(session->thread);
    setProperty(env, out, "resumed", boolValue(env, true));
    setProperty(env, out, "stage", stringValue(env, "running"));
  }
  setProperty(env, out, "previousSuspendCount",
              numberValue(env, session->previousSuspendCount));
  return out;
}

// Requests the exact tracker's termination (the Windows meaning of a Node.js
// SIGTERM). Never waits. True when requested or already exited.
napi_value jsTerminateTracker(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2] = {nullptr, nullptr};
  napi.napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  const std::shared_ptr<Session> session = sessionFromValue(env, argv[0]);
  uint32_t code = 1;
  if (!session || (argc >= 2 && !readUint32(env, argv[1], code))) {
    return throwTypeError(env, "terminateTracker(session, exitCode) expected");
  }
  std::lock_guard<std::mutex> lock(session->mutex);
  if (session->phase == Phase::Released || session->process == nullptr) {
    return boolValue(env, false);
  }
  const bool requested =
      TerminateProcess(session->process, code) != FALSE ||
      WaitForSingleObject(session->process, 0) == WAIT_OBJECT_0;
  return boolValue(env, requested);
}

// Explicit force cleanup: terminates every outer Job member. The Job stays
// open until a confirmed end. Never waits.
napi_value jsTerminateJob(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2] = {nullptr, nullptr};
  napi.napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  const std::shared_ptr<Session> session = sessionFromValue(env, argv[0]);
  uint32_t code = 1;
  if (!session || (argc >= 2 && !readUint32(env, argv[1], code))) {
    return throwTypeError(env, "terminateJob(session, exitCode) expected");
  }
  std::lock_guard<std::mutex> lock(session->mutex);
  if (session->phase == Phase::Released || session->job == nullptr) {
    return boolValue(env, false);
  }
  return boolValue(env, TerminateJobObject(session->job, code) != FALSE);
}

// ---- confirmed end -------------------------------------------------------------

bool confirmExactExit(HANDLE process, DWORD ms, const std::wstring& fault) {
  if (process == nullptr) {
    return false;
  }
#if LVK_WINDOWS_JOB_OWNER_TEST_SEAM
  if (fault == L"termination-unconfirmed") {
    OwnedHandle weak;  // no SYNCHRONIZE: the wait fails
    if (DuplicateHandle(GetCurrentProcess(), process, GetCurrentProcess(),
                        weak.out(), PROCESS_QUERY_LIMITED_INFORMATION, FALSE,
                        0) == FALSE) {
      return false;
    }
    return WaitForSingleObject(weak.get(), ms) == WAIT_OBJECT_0;
  }
#else
  (void)fault;
#endif
  return WaitForSingleObject(process, ms) == WAIT_OBJECT_0;
}

// A successful outer accounting query reporting zero active processes within
// the bound. A failed query is never retried into a pass.
bool confirmDrain(HANDLE job, DWORD ms, const std::wstring& fault,
                  double& lastActive) {
  OwnedHandle weak;
  HANDLE queried = job;
#if LVK_WINDOWS_JOB_OWNER_TEST_SEAM
  if (fault == L"drain-unconfirmed") {
    // no JOB_OBJECT_QUERY: the query fails
    DuplicateHandle(GetCurrentProcess(), job, GetCurrentProcess(), weak.out(),
                    JOB_OBJECT_TERMINATE, FALSE, 0);
    queried = weak.get();
  }
#else
  (void)fault;
#endif
  const auto start = std::chrono::steady_clock::now();
  for (;;) {
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION accounting{};
    if (queried == nullptr ||
        QueryInformationJobObject(queried, JobObjectBasicAccountingInformation,
                                  &accounting, sizeof(accounting),
                                  nullptr) == FALSE) {
      lastActive = -1;
      return false;
    }
    lastActive = static_cast<double>(accounting.ActiveProcesses);
    if (accounting.ActiveProcesses == 0) {
      return true;
    }
    const auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(
                             std::chrono::steady_clock::now() - start)
                             .count();
    if (elapsed >= static_cast<long long>(ms)) {
      return false;
    }
    Sleep(kDrainPollMs);
  }
}

struct ConfirmWork {
  std::shared_ptr<Session> session;
  DWORD trackerWaitMs = 0;
  DWORD drainWaitMs = 0;
  napi_deferred deferred = nullptr;
  napi_async_work work = nullptr;
  bool busy = false;
  bool alreadyReleased = false;
  bool trackerExited = false;
  bool drained = false;
  bool released = false;
  double active = -1;
  bool exitCodeKnown = false;
  DWORD exitCode = 0;
};

void executeConfirm(napi_env, void* data) {
  auto* work = static_cast<ConfirmWork*>(data);
  Session& session = *work->session;
  HANDLE process = nullptr;
  HANDLE job = nullptr;
  std::wstring fault;
  {
    std::lock_guard<std::mutex> lock(session.mutex);
    if (session.phase == Phase::Released) {
      work->alreadyReleased = true;
      work->released = true;
      work->trackerExited = true;
      work->drained = true;
      work->active = 0;
      work->exitCodeKnown = session.exitCodeKnown;
      work->exitCode = session.exitCode;
      return;
    }
    if (session.confirmInFlight) {
      work->busy = true;
      return;
    }
    session.confirmInFlight = true;
    process = session.process;
    job = session.job;
#if LVK_WINDOWS_JOB_OWNER_TEST_SEAM
    fault = session.fault;
#endif
  }
  // Only confirmEnd closes these handles, and one runs at a time.
  work->trackerExited = confirmExactExit(process, work->trackerWaitMs, fault);
  work->drained = work->trackerExited &&
                  confirmDrain(job, work->drainWaitMs, fault, work->active);
  std::lock_guard<std::mutex> lock(session.mutex);
  session.confirmInFlight = false;
  if (work->trackerExited) {
    DWORD code = 0;
    if (GetExitCodeProcess(process, &code) != FALSE) {
      session.exitCodeKnown = true;
      session.exitCode = code;
    }
  }
  work->exitCodeKnown = session.exitCodeKnown;
  work->exitCode = session.exitCode;
  if (work->trackerExited && work->drained) {
    // Confirmed end: the Job is empty, so closing it ends nothing.
    session.closeHandlesLocked();
    session.phase = Phase::Released;
    work->released = true;
  }
}

void completeConfirm(napi_env env, napi_status, void* data) {
  std::unique_ptr<ConfirmWork> work(static_cast<ConfirmWork*>(data));
  if (work->released && !work->alreadyReleased) {
    releaseOwnerEventReference(*work->session);
  }
  napi_value out = nullptr;
  napi.napi_create_object(env, &out);
  setProperty(env, out, "busy", boolValue(env, work->busy));
  setProperty(env, out, "trackerExited", boolValue(env, work->trackerExited));
  setProperty(env, out, "drained", boolValue(env, work->drained));
  setProperty(env, out, "released", boolValue(env, work->released));
  setProperty(env, out, "outerActive", numberValue(env, work->active));
  setProperty(env, out, "exitCode",
              work->exitCodeKnown
                  ? numberValue(env, static_cast<double>(work->exitCode))
                  : nullValue(env));
  napi.napi_resolve_deferred(env, work->deferred, out);
  napi.napi_delete_async_work(env, work->work);
}

napi_value jsConfirmEnd(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3] = {nullptr, nullptr, nullptr};
  napi.napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  const std::shared_ptr<Session> session = sessionFromValue(env, argv[0]);
  uint32_t trackerWaitMs = 0;
  uint32_t drainWaitMs = 0;
  if (!session || argc < 3 || !readUint32(env, argv[1], trackerWaitMs) ||
      !readUint32(env, argv[2], drainWaitMs) || trackerWaitMs > kMaxWaitMs ||
      drainWaitMs > kMaxWaitMs) {
    return throwTypeError(
        env, "confirmEnd(session, trackerWaitMs, drainWaitMs) expected");
  }
  auto work = std::make_unique<ConfirmWork>();
  work->session = session;
  work->trackerWaitMs = trackerWaitMs;
  work->drainWaitMs = drainWaitMs;
  napi_value promise = nullptr;
  if (napi.napi_create_promise(env, &work->deferred, &promise) != napi_ok ||
      napi.napi_create_async_work(env, nullptr,
                                  stringValue(env, "lvkWindowsJobOwnerConfirm"),
                                  executeConfirm, completeConfirm, work.get(),
                                  &work->work) != napi_ok ||
      napi.napi_queue_async_work(env, work->work) != napi_ok) {
    return throwTypeError(env, "confirmEnd could not be scheduled");
  }
  work.release();
  return promise;
}

// ---- inspection -----------------------------------------------------------------

// Fixed facts about a session for diagnostics and tests. Never a handle value.
napi_value jsInspect(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1] = {nullptr};
  napi.napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  const std::shared_ptr<Session> session = sessionFromValue(env, argv[0]);
  if (!session) {
    return throwTypeError(env, "inspect(session) expected");
  }
  napi_value out = nullptr;
  napi.napi_create_object(env, &out);
  std::lock_guard<std::mutex> lock(session->mutex);
  setProperty(env, out, "phase", stringValue(env, phaseLabel(session->phase)));
  setProperty(env, out, "resumeAttempted",
              boolValue(env, session->resumeAttempted));
  setProperty(env, out, "resumed", boolValue(env, session->resumed));
  setProperty(env, out, "previousSuspendCount",
              numberValue(env, session->previousSuspendCount));
  setProperty(env, out, "jobHeld", boolValue(env, session->job != nullptr));
  if (session->job == nullptr) {
    return out;
  }
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
  if (QueryInformationJobObject(session->job,
                                JobObjectExtendedLimitInformation, &limits,
                                sizeof(limits), nullptr) != FALSE) {
    const DWORD flags = limits.BasicLimitInformation.LimitFlags;
    setProperty(env, out, "limitFlags",
                numberValue(env, static_cast<double>(flags)));
    setProperty(env, out, "limitFlagsExact",
                boolValue(env, flags == kExpectedLimitFlags));
    setProperty(env, out, "breakawayAllowed",
                boolValue(env, (flags & (JOB_OBJECT_LIMIT_BREAKAWAY_OK |
                                         JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK)) !=
                                   0));
  }
  DWORD handleFlags = 0;
  if (GetHandleInformation(session->job, &handleFlags) != FALSE) {
    setProperty(env, out, "jobHandleInheritable",
                boolValue(env, (handleFlags & HANDLE_FLAG_INHERIT) != 0));
  }
  BOOL member = FALSE;
  if (IsProcessInJob(GetCurrentProcess(), session->job, &member) != FALSE) {
    setProperty(env, out, "ownerInOuter", boolValue(env, member != FALSE));
  }
  if (session->process != nullptr &&
      IsProcessInJob(session->process, session->job, &member) != FALSE) {
    setProperty(env, out, "trackerInOuter", boolValue(env, member != FALSE));
  }
  JOBOBJECT_BASIC_ACCOUNTING_INFORMATION accounting{};
  if (QueryInformationJobObject(session->job,
                                JobObjectBasicAccountingInformation,
                                &accounting, sizeof(accounting),
                                nullptr) != FALSE) {
    setProperty(env, out, "outerActive",
                numberValue(env, accounting.ActiveProcesses));
    setProperty(env, out, "outerTotal",
                numberValue(env, accounting.TotalProcesses));
  }
  return out;
}

napi_value jsOwnerProfile(napi_env env, napi_callback_info) {
  BOOL inAnyJob = TRUE;
  if (IsProcessInJob(GetCurrentProcess(), nullptr, &inAnyJob) == FALSE) {
    return stringValue(env, "unknown");
  }
  return stringValue(env, inAnyJob != FALSE ? "nested" : "job-free");
}

#if LVK_WINDOWS_JOB_OWNER_TEST_SEAM
// ---- test seam: exact-handle observation of fixture processes --------------------

struct ExactProcess {
  HANDLE handle = nullptr;
  ~ExactProcess() { closeIfOpen(handle); }
};

void finalizeExactProcess(napi_env, void* data, void*) {
  delete static_cast<ExactProcess*>(data);
}

napi_value jsTestSeamClearFault(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1] = {nullptr};
  napi.napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  const std::shared_ptr<Session> session = sessionFromValue(env, argv[0]);
  if (!session) {
    return throwTypeError(env, "testSeamClearFault(session) expected");
  }
  std::lock_guard<std::mutex> lock(session->mutex);
  session->fault.clear();
  return undefinedValue(env);
}

// Opens a process by pid and reports its creation time; pid plus creation
// time is the exact identity the test compares across processes.
napi_value jsTestSeamOpenExact(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1] = {nullptr};
  napi.napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  uint32_t pid = 0;
  if (argc < 1 || !readUint32(env, argv[0], pid) || pid == 0) {
    return throwTypeError(env, "testSeamOpenExact(pid) expected");
  }
  auto exact = std::make_unique<ExactProcess>();
  exact->handle = OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION,
                              FALSE, pid);
  FILETIME creation{};
  FILETIME unused{};
  if (exact->handle == nullptr ||
      GetProcessTimes(exact->handle, &creation, &unused, &unused, &unused) ==
          FALSE) {
    return nullValue(env);
  }
  const unsigned long long created =
      (static_cast<unsigned long long>(creation.dwHighDateTime) << 32) |
      creation.dwLowDateTime;
  napi_value out = nullptr;
  napi.napi_create_object(env, &out);
  setProperty(env, out, "creationTime",
              stringValue(env, std::to_string(created).c_str()));
  napi_value handleValue = nullptr;
  napi.napi_create_external(env, exact.release(), finalizeExactProcess, nullptr,
                            &handleValue);
  setProperty(env, out, "process", handleValue);
  return out;
}

struct WaitExactWork {
  HANDLE handle = nullptr;
  DWORD ms = 0;
  bool exited = false;
  napi_deferred deferred = nullptr;
  napi_async_work work = nullptr;
};

void executeWaitExact(napi_env, void* data) {
  auto* work = static_cast<WaitExactWork*>(data);
  work->exited = work->handle != nullptr &&
                 WaitForSingleObject(work->handle, work->ms) == WAIT_OBJECT_0;
}

void completeWaitExact(napi_env env, napi_status, void* data) {
  std::unique_ptr<WaitExactWork> work(static_cast<WaitExactWork*>(data));
  closeIfOpen(work->handle);
  napi.napi_resolve_deferred(env, work->deferred, boolValue(env, work->exited));
  napi.napi_delete_async_work(env, work->work);
}

napi_value jsTestSeamWaitExact(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2] = {nullptr, nullptr};
  napi.napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  void* data = nullptr;
  uint32_t ms = 0;
  if (argc < 2 || !typeOf(env, argv[0], napi_external) ||
      napi.napi_get_value_external(env, argv[0], &data) != napi_ok ||
      data == nullptr || !readUint32(env, argv[1], ms) || ms > kMaxWaitMs) {
    return throwTypeError(env, "testSeamWaitExact(process, ms) expected");
  }
  auto work = std::make_unique<WaitExactWork>();
  work->ms = ms;
  DuplicateHandle(GetCurrentProcess(), static_cast<ExactProcess*>(data)->handle,
                  GetCurrentProcess(), &work->handle, SYNCHRONIZE, FALSE, 0);
  napi_value promise = nullptr;
  if (napi.napi_create_promise(env, &work->deferred, &promise) != napi_ok ||
      napi.napi_create_async_work(env, nullptr,
                                  stringValue(env, "lvkTestSeamWaitExact"),
                                  executeWaitExact, completeWaitExact,
                                  work.get(), &work->work) != napi_ok ||
      napi.napi_queue_async_work(env, work->work) != napi_ok) {
    closeIfOpen(work->handle);
    return throwTypeError(env, "testSeamWaitExact could not be scheduled");
  }
  work.release();
  return promise;
}
#endif

void exportFunction(napi_env env, napi_value exports, const char* name,
                    napi_callback callback) {
  napi_value fn = nullptr;
  napi.napi_create_function(env, name, kAutoLength, callback, nullptr, &fn);
  setProperty(env, exports, name, fn);
}

}  // namespace

extern "C" __declspec(dllexport) int32_t node_api_module_get_api_version_v1() {
  return 8;
}

extern "C" __declspec(dllexport) napi_value napi_register_module_v1(
    napi_env env, napi_value exports) {
  if (!resolveNapi()) {
    // Without the host's Node-API nothing can be exported; the loader sees
    // an empty module and reports the adapter unavailable.
    return nullptr;
  }
  setProperty(env, exports, "flavor",
              stringValue(env, LVK_WINDOWS_JOB_OWNER_TEST_SEAM ? "test-seam"
                                                               : "production"));
  exportFunction(env, exports, "ownerProfile", jsOwnerProfile);
  exportFunction(env, exports, "createSession", jsCreateSession);
  exportFunction(env, exports, "resume", jsResume);
  exportFunction(env, exports, "terminateTracker", jsTerminateTracker);
  exportFunction(env, exports, "terminateJob", jsTerminateJob);
  exportFunction(env, exports, "confirmEnd", jsConfirmEnd);
  exportFunction(env, exports, "inspect", jsInspect);
#if LVK_WINDOWS_JOB_OWNER_TEST_SEAM
  exportFunction(env, exports, "testSeamClearFault", jsTestSeamClearFault);
  exportFunction(env, exports, "testSeamOpenExact", jsTestSeamOpenExact);
  exportFunction(env, exports, "testSeamWaitExact", jsTestSeamWaitExact);
#endif
  return exports;
}
