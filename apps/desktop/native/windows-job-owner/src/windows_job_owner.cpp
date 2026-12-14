// v0.16.0 Phase E / E6-QW-B3 (AL-0): Electron main-process Windows external
// per-session Job owner (Node-API adapter).
//
// The adapter owns one private outer Job per tracker session and the exact
// tracker process of that session. Native Core keeps its inner Job, helper
// ownership, camera, tracking, cleanup registry, and MotionFrame output; the
// adapter never looks inside the tracker.
//
// Admission (createSession, then resume; E6-QW-B5 Host Job compatibility):
//   P1. owner profile and host policy: IsProcessInJob(self, NULL) must
//       succeed ('owner-profile-unverified' otherwise). A job-free owner goes
//       on directly. A nested owner reads its immediate Job (hJob NULL) with
//       complete, fixed-size JobObjectExtendedLimitInformation and
//       JobObjectBasicUIRestrictions queries: a failed or short read is
//       'owner-profile-unverified', a nonzero UI restriction mask is
//       'host-policy-unsupported'. BREAKAWAY_OK and SILENT_BREAKAWAY_OK are
//       admitted (E6-QW-B6): breakaway is never requested, and no claim is
//       made that the tracker stays in every Host Job. Only
//       the profile and the decision are kept: no host handle, identity,
//       member list, or raw limits. The same observation is repeated
//       immediately before creation and at the final barrier, and a changed
//       profile, an unreadable result, or a new exclusion refuses;
//   P2. one unnamed outer Job with a non-inheritable handle, limits set and
//       read back as exactly JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, no UI
//       restriction, and the owner verified not a member;
//   P3. the tracker is created with CreateProcessW, CREATE_SUSPENDED,
//       CREATE_NO_WINDOW (its own windowless console, never a visible one),
//       STARTUPINFOEX, the creation-time JOB_LIST {outer}, and a HANDLE_LIST
//       of exactly its three stdio pipe ends; executable, argv, cwd, and the
//       environment come from the plan unchanged, stdout and stderr are
//       separate pipes. The unpublished-retention slot is the session
//       itself, allocated before creation;
//   P4. ownership is proven before the tracker runs (verifyOwnership, one
//       verifier for both flavors and both profiles): the outer Job's handle,
//       flags, and owner exclusion again, the tracker live (zero-time wait),
//       IsProcessInJob(tracker, outer), and an outer process list of exactly
//       {tracker} read into fixed storage. Observation (stdout, stderr, exit)
//       starts before resume, and the caller commits generation ownership
//       between createSession and resume;
//   P5. resume runs once, under the session lock, on a prepared and
//       uncancelled session with intact observers: P1 and verifyOwnership
//       again, then (with a capability) the signal, then one ResumeThread
//       whose previous suspend count must be one. A count of two or more
//       leaves the tracker suspended ('resume-count'); a failed or zero
//       count cannot prove the tracker never ran ('resume-failed': the exact
//       tracker and the outer Job are both ended). Every refusal retires the
//       session's output, so nothing of a refused launch is published.
// Any refusal after the tracker exists terminates it through its exact
// handle, whether or not its membership was verified; the session then needs
// a confirmed end like any other. There is never a retry with weaker
// containment, no breakaway, no Host Job handle or change, and no pid-based
// termination.
//
// Private admission capability (E6-QW-B4, opt-in per plan: `admission`):
//   - before the tracker is created, one unnamed, manual-reset, initially
//     unsignaled event; the owner keeps its only full handle (non-inheritable)
//     and makes one inheritable duplicate restricted to SYNCHRONIZE;
//   - the HANDLE_LIST grows by exactly that duplicate, and the locator
//     (kAdmissionLocatorPrefix + its value) becomes argv[1]; the owner closes
//     its copy of the duplicate once the tracker exists. JavaScript never sees
//     the event, the duplicate, or the locator, and a plan whose own
//     arguments carry the prefix is refused;
//   - resume (P5) re-verifies the host policy and exact ownership, signals
//     the event, confirms it signaled, and only then resumes; a failure
//     terminates the exact tracker unresumed ('admission-signal-failed' or
//     the verifier's stage).
// Native Core consumes the capability before it prepares its inner Job
// (native/tracker-core/src/contained_tracker_admission.h). The capability is
// a launch-ordering token for a trusted local launcher, not authentication.
//
// Publication (E6-QW-B3-R1 F03, E6-QW-B5): every fallible JavaScript
// resource of a session (result object, session external, event function,
// output buffers) and the session itself are created before the tracker. If
// publishing the admitted session still fails, or the wrapper cannot take
// ownership of a published one (abandonSession), the exact tracker is
// terminated and the session is retained process-wide by linking the session
// into an intrusive list: no allocation after creation. Every later admission
// is refused ('unpublished-unresolved') until its end is confirmed. When
// CreateProcessW fails, no process was returned: the outer Job is closed only
// after a successful accounting query reports zero active processes;
// otherwise it is force-terminated (a request) and retained outer-only until
// such a query succeeds. Closing a Job, a termination request, EOF, or a
// failed query is never treated as a confirmation.
//
// A session end is released only by confirmEnd: confirmed exit of the exact
// tracker handle and a successful outer accounting query reporting zero
// active processes. The owner retains no process handle other than the
// tracker's. Until release the outer Job stays open. TerminateJobObject is
// the explicit force cleanup. Closing the last Job handle (owner death or a
// garbage-collected unreleased session) is only the kernel backstop of
// KILL_ON_JOB_CLOSE, never a confirmed completion.
//
// Output (E6-QW-B3-R1 F01): stdout and stderr are pulled. Each stream has a
// fixed ring of kOutputBufferBytes; its reader thread reads only into free
// ring space, so a paused consumer back-pressures the pipe and the tracker's
// writes, and nothing is dropped from an active stream. readOutput() hands
// bytes to JavaScript only when JavaScript asks for them. retireOutput() (a
// retired generation, or a dropped session) switches both readers to
// draining and discarding until end of file, so a retired consumer never
// blocks the tracker. Termination observation never waits on output.
//
// Notification (E6-QW-B3-R1 F02, R2): one thread-safe function per session
// carries only coalesced wake-ups (at most one queued call, no payload). It
// follows the Node-API acquisition/release contract: one reference per
// observer thread, held by the creating thread until handed over; each
// thread calls only through its own reference and releases it exactly once;
// a napi_closing result consumes the caller's reference and stops all calls;
// nothing touches the function after its finalizer. The Node-API function
// table is resolved once per process and immutable afterwards.
//
// Every blocking wait runs off the JavaScript thread: confirmEnd in a
// Node-API async work item, stdout/stderr reads and the exit wait on owned
// threads.
//
// No Job or process handle value ever reaches JavaScript; sessions are opaque
// externals. LVK_WINDOWS_JOB_OWNER_TEST_SEAM (the separate *_test_seam target
// only) adds fault injection, pause points, a thread-safe function lifetime
// ledger, and exact-handle observation for synthetic fixtures; it shares the
// production admission policy (there is no nested-owner allowance, and a plan
// carrying the obsolete allowance input is refused). The production target
// has none of it and refuses every plan that carries a test seam.

#ifndef _WIN32
#error "lvk_windows_job_owner is Windows-only"
#endif

#include <windows.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <memory>
#include <mutex>
#include <new>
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
// Per-stream bound of undelivered output held by the adapter.
constexpr size_t kOutputBufferBytes = 1u << 20;
constexpr uint32_t kMaxReadOutputBytes = 1u << 20;
constexpr size_t kMaxCommandLineChars = 32766;
constexpr DWORD kDrainPollMs = 5;
constexpr DWORD kMaxWaitMs = 60000;
constexpr DWORD kExpectedLimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
constexpr const char* kPublicationErrorCode = "ERR_LVK_JOB_OWNER_PUBLICATION";
// E6-QW-B5-R1: publication failed after a creation failure whose outer Job is
// retained alone (no process was returned). Distinct from the code above so
// that the wrapper never records it as a retained tracker.
constexpr const char* kOuterOnlyPublicationErrorCode =
    "ERR_LVK_JOB_OWNER_OUTER_ONLY_PUBLICATION";
// Native Core's locator (contained_tracker_admission.h), followed by "0x" and
// the inherited handle value in lowercase hexadecimal.
constexpr const wchar_t* kAdmissionLocatorPrefix = L"--lvk-contained-admission=";
// Any plan argument starting with this is refused: only the adapter places a
// locator.
constexpr const wchar_t* kAdmissionLocatorReserved = L"--lvk-contained-admission";

// ---- Node-API function table ------------------------------------------------

template <typename T>
using NapiFunction = T;

struct NapiTable {
#define LVK_NAPI_FIELD(name, type) NapiFunction<type> name = nullptr;
  LVK_NAPI_FUNCTIONS(LVK_NAPI_FIELD)
#undef LVK_NAPI_FIELD
};

#if LVK_WINDOWS_JOB_OWNER_TEST_SEAM
std::atomic<uint32_t> g_napiResolutions{0};
#endif

NapiTable resolveNapiTable() {
#if LVK_WINDOWS_JOB_OWNER_TEST_SEAM
  g_napiResolutions.fetch_add(1);
#endif
  NapiTable table;
  const HMODULE host = GetModuleHandleW(nullptr);
  if (host == nullptr) {
    return table;
  }
#define LVK_NAPI_RESOLVE(name, type) \
  table.name = reinterpret_cast<type>(GetProcAddress(host, #name));
  LVK_NAPI_FUNCTIONS(LVK_NAPI_RESOLVE)
#undef LVK_NAPI_RESOLVE
  return table;
}

// E6-QW-B3-R2: resolved exactly once per process, under the C++ guarantee
// that a block-scope static is initialized once even with concurrent callers
// (MSVC thread-safe statics). Immutable afterwards: a later or concurrent
// module registration (another environment or worker) reads the same table
// and can never rewrite one that observer threads are using.
const NapiTable& napiTable() {
  static const NapiTable table = resolveNapiTable();
  return table;
}

bool napiTableComplete() {
  const NapiTable& table = napiTable();
  bool complete = true;
#define LVK_NAPI_PRESENT(name, type) complete = complete && table.name != nullptr;
  LVK_NAPI_FUNCTIONS(LVK_NAPI_PRESENT)
#undef LVK_NAPI_PRESENT
  return complete;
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
  napiTable().napi_get_undefined(env, &value);
  return value;
}

napi_value nullValue(napi_env env) {
  napi_value value = nullptr;
  napiTable().napi_get_null(env, &value);
  return value;
}

napi_value boolValue(napi_env env, bool flag) {
  napi_value value = nullptr;
  napiTable().napi_get_boolean(env, flag, &value);
  return value;
}

napi_value numberValue(napi_env env, double number) {
  napi_value value = nullptr;
  napiTable().napi_create_double(env, number, &value);
  return value;
}

napi_value stringValue(napi_env env, const char* text) {
  napi_value value = nullptr;
  napiTable().napi_create_string_utf8(env, text, kAutoLength, &value);
  return value;
}

void setProperty(napi_env env, napi_value object, const char* name,
                 napi_value value) {
  napiTable().napi_set_named_property(env, object, name, value);
}

// A property publication whose failure matters: false unless both the value
// exists and the property was set.
bool publishProperty(napi_env env, napi_value object, const char* name,
                     napi_value value) {
  return value != nullptr &&
         napiTable().napi_set_named_property(env, object, name, value) == napi_ok;
}

napi_value throwTypeError(napi_env env, const char* message) {
  napiTable().napi_throw_error(env, "ERR_LVK_JOB_OWNER_ARGUMENT", message);
  return nullptr;
}

bool typeOf(napi_env env, napi_value value, napi_valuetype expected) {
  napi_valuetype actual = napi_undefined;
  return value != nullptr && napiTable().napi_typeof(env, value, &actual) == napi_ok &&
         actual == expected;
}

bool readString(napi_env env, napi_value value, std::wstring& out) {
  if (!typeOf(env, value, napi_string)) {
    return false;
  }
  size_t length = 0;
  if (napiTable().napi_get_value_string_utf16(env, value, nullptr, 0, &length) !=
      napi_ok) {
    return false;
  }
  std::u16string buffer(length + 1, u'\0');
  size_t copied = 0;
  if (napiTable().napi_get_value_string_utf16(env, value, buffer.data(),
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
  if (napiTable().napi_has_named_property(env, object, name, &present) != napi_ok ||
      !present) {
    out = nullptr;
    return true;
  }
  return napiTable().napi_get_named_property(env, object, name, &out) == napi_ok;
}

bool isNullish(napi_env env, napi_value value) {
  return value == nullptr || typeOf(env, value, napi_undefined) ||
         typeOf(env, value, napi_null);
}

bool readStringArray(napi_env env, napi_value value,
                     std::vector<std::wstring>& out) {
  bool isArray = false;
  if (value == nullptr || napiTable().napi_is_array(env, value, &isArray) != napi_ok ||
      !isArray) {
    return false;
  }
  uint32_t length = 0;
  if (napiTable().napi_get_array_length(env, value, &length) != napi_ok) {
    return false;
  }
  out.clear();
  for (uint32_t i = 0; i < length; ++i) {
    napi_value element = nullptr;
    std::wstring text;
    if (napiTable().napi_get_element(env, value, i, &element) != napi_ok ||
        !readString(env, element, text)) {
      return false;
    }
    out.push_back(std::move(text));
  }
  return true;
}

bool readUint32(napi_env env, napi_value value, uint32_t& out) {
  return typeOf(env, value, napi_number) &&
         napiTable().napi_get_value_uint32(env, value, &out) == napi_ok;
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

// ---- observation: bounded output and coalesced notification ---------------------

enum NoteBits : unsigned {
  kNoteStdout = 1u << 0,
  kNoteStderr = 1u << 1,
  kNoteTrackerExit = 1u << 2,
  kNoteObserversDone = 1u << 3,
};

#if LVK_WINDOWS_JOB_OWNER_TEST_SEAM
// Calls or releases of a session's thread-safe function made without a live
// reference (after napi_closing, after finalization, or by a thread that no
// longer holds one), process-wide. Kept in shadow state that the production
// guards do not read, so a wrong guard is still counted.
std::atomic<uint32_t> g_lifetimeViolations{0};
#endif

// A fixed ring of kOutputBufferBytes and the reader's scratch chunk, both
// allocated before the tracker exists.
struct OutputStream {
  std::unique_ptr<char[]> ring;
  std::unique_ptr<char[]> scratch;
  size_t head = 0;
  size_t size = 0;
  size_t peak = 0;
  bool eof = false;
  bool wanted = false;  // JavaScript asked and found nothing: wake on data
};

// The three observer threads of a session: stdout reader, stderr reader,
// exit waiter. Each calls the event function only through its own reference.
constexpr int kObserverCount = 3;

// Thread-safe function ownership (E6-QW-B3-R2), following the Node-API
// acquisition and release contract:
//   - it is created with one reference per observer thread
//     (initial_thread_count); the creating JavaScript thread holds them until
//     each is handed to its thread, and releases any never handed over (a
//     refused admission or a partial observer start);
//   - only a thread holding a reference calls it, and each thread releases
//     its own reference exactly once when it finishes;
//   - a thread whose call returns napi_closing has had its reference
//     consumed and never touches the function again; once any call returns
//     napi_closing no thread calls it again (they may still release);
//   - after the function's finalizer ran (the last reference released, or
//     environment teardown) nothing touches it at all.
// All calls and releases happen under Observation::mutex, which the
// finalizer also takes, so none can race the function being freed.
struct Observation {
  std::mutex mutex;
  std::condition_variable space;
  OutputStream streams[2];
  bool retired = false;  // output consumption retired: drain and discard
  unsigned pending = 0;
  bool wakeQueued = false;
  napi_threadsafe_function events = nullptr;
  int references = 0;  // references held (observers, plus any unhanded)
  int unhanded = 0;    // of those, still held by the creating thread
  bool closing = false;    // some call returned napi_closing
  bool finalized = true;   // no live function (none yet, or finalized)
  int activeObservers = 0;
  bool released = false;  // mirrors the session's confirmed release
  DWORD exitCode = 0;
#if LVK_WINDOWS_JOB_OWNER_TEST_SEAM
  bool shadowClosing = false;
  bool shadowFinalized = true;
  int phantomReferences = 0;  // 'environment-closing' probe references
#endif
};

// The only thread-safe function call. Caller holds o.mutex and the
// reference `holds`. Sets `called` when a call was made.
napi_status postWakeLocked(Observation& o, bool& holds, bool& called) {
  called = false;
  if (!holds || o.closing || o.finalized) {
    return napi_ok;
  }
#if LVK_WINDOWS_JOB_OWNER_TEST_SEAM
  if (!holds || o.shadowClosing || o.shadowFinalized) {
    g_lifetimeViolations.fetch_add(1);
  }
#endif
  called = true;
  const napi_status status = napiTable().napi_call_threadsafe_function(
      o.events, nullptr, napi_tsfn_nonblocking);
#if LVK_WINDOWS_JOB_OWNER_TEST_SEAM
  if (status == napi_closing) {
    o.shadowClosing = true;
  }
#endif
  if (status == napi_closing) {
    // The function is closing and this call consumed the caller's reference:
    // it is never touched again by this thread, not even to release it, and
    // no thread calls it again.
    holds = false;
    --o.references;
    o.closing = true;
  }
  return status;
}

// Caller holds o.mutex and the reference `holds`.
void wakeLocked(Observation& o, unsigned bits, bool& holds) {
  o.pending |= bits;
  if (o.wakeQueued) {
    return;  // the queued call delivers these bits too
  }
  bool called = false;
  // Any failure other than napi_closing keeps the bits for the next wake.
  o.wakeQueued = postWakeLocked(o, holds, called) == napi_ok && called;
}

// Releases the reference `holds` exactly once. Caller holds o.mutex. A
// finalized function is gone; its reference ends without a call.
void releaseReferenceLocked(Observation& o, bool& holds) {
  if (!holds) {
    return;
  }
  holds = false;
  --o.references;
  if (o.finalized) {
    return;
  }
#if LVK_WINDOWS_JOB_OWNER_TEST_SEAM
  if (o.shadowFinalized) {
    g_lifetimeViolations.fetch_add(1);
  }
#endif
  napiTable().napi_release_threadsafe_function(o.events, napi_tsfn_release);
}

// JavaScript thread (the creator): releases every reference not handed to
// an observer thread.
void releaseUnhanded(Observation& o) {
  std::lock_guard<std::mutex> lock(o.mutex);
  while (o.unhanded > 0) {
    --o.unhanded;
    bool holds = true;
    releaseReferenceLocked(o, holds);
  }
}

// The thread-safe function's finalizer: it runs on the JavaScript thread
// before the function is freed, after its last reference or at environment
// teardown.
void finalizeEvents(napi_env, void* data, void*) {
  auto* holder = static_cast<std::shared_ptr<Observation>*>(data);
  {
    std::lock_guard<std::mutex> lock((*holder)->mutex);
    (*holder)->finalized = true;
    (*holder)->events = nullptr;
#if LVK_WINDOWS_JOB_OWNER_TEST_SEAM
    (*holder)->shadowFinalized = true;
#endif
  }
  delete holder;
}

void retireOutput(Observation& o) {
  {
    std::lock_guard<std::mutex> lock(o.mutex);
    o.retired = true;
    for (OutputStream& stream : o.streams) {
      stream.head = 0;
      stream.size = 0;
      stream.wanted = false;
    }
  }
  o.space.notify_all();
}

// An observer thread's end: the last one reports it, then each releases its
// own reference. Caller holds o.mutex.
void finishObserverLocked(Observation& o, bool& holds) {
  if (--o.activeObservers == 0) {
    wakeLocked(o, kNoteObserversDone, holds);
  }
  releaseReferenceLocked(o, holds);
}

// Coalesced wake-up: the bits say what changed; JavaScript pulls the rest.
void deliverWake(napi_env env, napi_value callback, void* context, void*) {
  if (env == nullptr || callback == nullptr || context == nullptr) {
    return;  // environment teardown: no per-call payload to free
  }
  auto* o = static_cast<Observation*>(context);
  unsigned bits = 0;
  DWORD exitCode = 0;
  {
    std::lock_guard<std::mutex> lock(o->mutex);
    bits = o->pending;
    o->pending = 0;
    o->wakeQueued = false;
    exitCode = o->exitCode;
  }
  const auto notify = [&](const char* label, napi_value payload) {
    napi_value argv[2] = {stringValue(env, label), payload};
    napiTable().napi_call_function(env, undefinedValue(env), callback, 2,
                                   argv, nullptr);
  };
  if ((bits & kNoteTrackerExit) != 0) {
    notify("tracker-exit", numberValue(env, static_cast<double>(exitCode)));
  }
  if ((bits & kNoteStdout) != 0) {
    notify("stdout-readable", undefinedValue(env));
  }
  if ((bits & kNoteStderr) != 0) {
    notify("stderr-readable", undefinedValue(env));
  }
  if ((bits & kNoteObserversDone) != 0) {
    notify("observers-done", undefinedValue(env));
  }
}

// Reads one pipe into its ring. Never reads more than the ring can hold, so
// a paused consumer stops the reads (and, through the full pipe, the
// tracker's writes). After retirement every read is discarded until EOF.
// Owns one event reference, handed over at start.
void readerMain(std::shared_ptr<Observation> o, HANDLE pipe, int index) {
  bool holds = true;
  OutputStream& stream = o->streams[index];
  const unsigned note = index == 0 ? kNoteStdout : kNoteStderr;
  for (;;) {
    DWORD want = kReadChunkBytes;
    {
      std::unique_lock<std::mutex> lock(o->mutex);
      o->space.wait(lock, [&] {
        return o->retired || stream.size < kOutputBufferBytes;
      });
      if (!o->retired) {
        want = static_cast<DWORD>(std::min<size_t>(
            kReadChunkBytes, kOutputBufferBytes - stream.size));
      }
    }
    DWORD read = 0;
    if (ReadFile(pipe, stream.scratch.get(), want, &read, nullptr) == FALSE) {
      break;  // ERROR_BROKEN_PIPE: every write end is closed
    }
    if (read == 0) {
      continue;
    }
    std::lock_guard<std::mutex> lock(o->mutex);
    if (o->retired) {
      continue;  // drained and discarded
    }
    const size_t tail = (stream.head + stream.size) % kOutputBufferBytes;
    const size_t first = std::min<size_t>(read, kOutputBufferBytes - tail);
    std::memcpy(stream.ring.get() + tail, stream.scratch.get(), first);
    std::memcpy(stream.ring.get(), stream.scratch.get() + first, read - first);
    stream.size += read;
    stream.peak = std::max(stream.peak, stream.size);
    if (stream.wanted) {
      stream.wanted = false;
      wakeLocked(*o, note, holds);
    }
  }
  CloseHandle(pipe);
  std::lock_guard<std::mutex> lock(o->mutex);
  stream.eof = true;
  if (stream.wanted) {
    stream.wanted = false;
    wakeLocked(*o, note, holds);
  }
  finishObserverLocked(*o, holds);
}

// Observes the tracker's exit through its own duplicate of the exact handle.
// This is notification only; release requires confirmEnd. It shares no
// queue with output, so output congestion cannot delay it. Owns one event
// reference, handed over at start.
void exitWaiterMain(std::shared_ptr<Observation> o, HANDLE process) {
  bool holds = true;
  const bool exited = WaitForSingleObject(process, INFINITE) == WAIT_OBJECT_0;
  DWORD code = 0xffffffffu;
  if (exited && GetExitCodeProcess(process, &code) == FALSE) {
    code = 0xffffffffu;
  }
  CloseHandle(process);
  std::lock_guard<std::mutex> lock(o->mutex);
  if (exited) {
    o->exitCode = code;
    wakeLocked(*o, kNoteTrackerExit, holds);
  }
  finishObserverLocked(*o, holds);
}

// ---- session ------------------------------------------------------------------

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

// The owner profile observed at admission (P1); every later observation must
// match it.
enum class OwnerProfileKind { JobFree, Nested };

// Lock order: g_unpublishedMutex before Session::mutex before
// Observation::mutex, never the reverse.
struct Session {
  std::mutex mutex;
  Phase phase = Phase::Released;
  HANDLE job = nullptr;      // outer Job: unnamed, non-inheritable, owner-only
  HANDLE process = nullptr;  // exact tracker handle
  HANDLE thread = nullptr;   // tracker primary thread, until resumed
  HANDLE stdinWrite = nullptr;
  // E6-QW-B4: the owner's only full handle to the private admission event
  // (non-inheritable); null when the plan did not request admission.
  HANDLE admissionEvent = nullptr;
  bool admissionRequested = false;
  bool admissionSignaled = false;
  DWORD pid = 0;
  bool resumeAttempted = false;
  bool resumed = false;
  double previousSuspendCount = -1;
  bool confirmInFlight = false;
  bool exitCodeKnown = false;
  DWORD exitCode = 0;
  bool unpublished = false;
  OwnerProfileKind ownerProfile = OwnerProfileKind::JobFree;
  // E6-QW-B5: CreateProcessW returned no process; only the outer Job is
  // retained, and only an empty accounting query can release it.
  bool outerOnly = false;
  // E6-QW-B5: allocation-free process-wide retention. Linking a session sets
  // these two fields only (a shared_ptr copy and a pointer); the session was
  // allocated before the tracker existed.
  bool retainedLinked = false;
  std::shared_ptr<Session> retainedSelf;
  Session* nextRetained = nullptr;
  std::shared_ptr<Observation> observation;  // null for an outer-only session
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
    closeIfOpen(admissionEvent);
    closeIfOpen(job);
  }

  // Confirmed end: the Job is empty, so closing it ends nothing.
  void releaseLocked() {
    closeHandlesLocked();
    phase = Phase::Released;
    if (observation) {
      std::lock_guard<std::mutex> lock(observation->mutex);
      observation->released = true;
    }
  }
};

struct SessionRef {
  std::shared_ptr<Session> session;
};

// The session's JavaScript owner is gone (garbage collection or environment
// teardown): retire output so the readers drain to EOF and release their
// event references. Without a confirmed end, the session's last reference
// closes the outer Job: the KILL_ON_JOB_CLOSE backstop.
void finalizeSessionRef(napi_env, void* data, void*) {
  auto* ref = static_cast<SessionRef*>(data);
  if (ref->session && ref->session->observation) {
    retireOutput(*ref->session->observation);
  }
  delete ref;
}

std::shared_ptr<Session> sessionFromValue(napi_env env, napi_value value) {
  void* data = nullptr;
  if (!typeOf(env, value, napi_external) ||
      napiTable().napi_get_value_external(env, value, &data) != napi_ok ||
      data == nullptr) {
    return nullptr;
  }
  return static_cast<SessionRef*>(data)->session;
}

// ---- unpublished retention (F03, E6-QW-B5) ---------------------------------------

// Process-wide retention of sessions no JavaScript owner holds: an admitted
// session whose publication failed, a published session the wrapper could
// not take over (abandonSession), and an outer-only Job left by a failed
// CreateProcessW whose emptiness could not be confirmed. An intrusive list:
// linking never allocates.
std::mutex g_unpublishedMutex;
Session* g_retainedHead = nullptr;
size_t g_retainedCount = 0;
#if LVK_WINDOWS_JOB_OWNER_TEST_SEAM
// 'publication-failure-held' and 'create-failure-accounting-unconfirmed': the
// retained session stays unconfirmed until testSeamReleaseUnpublishedHold(),
// so refusal is observable deterministically.
std::atomic<bool> g_seamUnpublishedHold{false};
// CreateProcessW calls made by this adapter (a paired no-creation counter).
std::atomic<uint32_t> g_seamCreateAttempts{0};

// 'create-failure-unconfirmed-publication-failure' (E6-QW-B5-R1) combines
// both: an outer-only retained creation failure whose result publication
// then fails.
bool seamUnconfirmedCreateFault(const std::wstring& fault) {
  return fault == L"create-failure-accounting-unconfirmed" ||
         fault == L"create-failure-unconfirmed-publication-failure";
}

bool seamHeldFault(const std::wstring& fault) {
  return fault == L"publication-failure-held" ||
         seamUnconfirmedCreateFault(fault);
}

// A pause point for owner-loss qualification: the owner writes one fixed
// marker to its standard error and blocks forever, so a supervisor can end
// it exactly at this point. Test seam only.
void seamPause(const std::wstring& fault, const wchar_t* point) {
  if (fault.rfind(L"pause-", 0) != 0 || fault.compare(6, std::wstring::npos,
                                                      point) != 0) {
    return;
  }
  char marker[96] = {};
  const int length = sprintf_s(marker, "[seam-pause] %ls\n", point);
  DWORD written = 0;
  WriteFile(GetStdHandle(STD_ERROR_HANDLE), marker,
            static_cast<DWORD>(length > 0 ? length : 0), &written, nullptr);
  for (;;) {
    Sleep(INFINITE);
  }
}
#endif

// Links an already allocated session into retention. Allocation-free and
// idempotent. Caller holds g_unpublishedMutex.
void linkRetainedLocked(const std::shared_ptr<Session>& session) noexcept {
  if (session->retainedLinked) {
    return;
  }
  session->retainedLinked = true;
  session->retainedSelf = session;  // a reference count increment only
  session->nextRetained = g_retainedHead;
  g_retainedHead = session.get();
  ++g_retainedCount;
}

// A retained session's end, observed without waiting. A session with a
// returned process needs its exact tracker signaled; an outer-only session
// has no process and needs nothing of the kind (it is never reported as a
// tracker exit). Both need a successful accounting query with zero active
// processes. Caller holds session.mutex.
bool confirmRetainedLocked(Session& session) {
  if (session.phase == Phase::Released) {
    return true;
  }
#if LVK_WINDOWS_JOB_OWNER_TEST_SEAM
  if (seamHeldFault(session.fault) && g_seamUnpublishedHold.load()) {
    return false;
  }
#endif
  const bool processEnded =
      session.process != nullptr
          ? WaitForSingleObject(session.process, 0) == WAIT_OBJECT_0
          : session.outerOnly;
  JOBOBJECT_BASIC_ACCOUNTING_INFORMATION accounting{};
  return processEnded && session.job != nullptr &&
         QueryInformationJobObject(session.job,
                                   JobObjectBasicAccountingInformation,
                                   &accounting, sizeof(accounting),
                                   nullptr) != FALSE &&
         accounting.ActiveProcesses == 0;
}

// Non-blocking: releases every retained session whose end is confirmed and
// returns how many remain retained.
size_t sweepUnpublished() {
  std::lock_guard<std::mutex> lock(g_unpublishedMutex);
  Session** link = &g_retainedHead;
  while (*link != nullptr) {
    Session* session = *link;
    bool confirmed = false;
    {
      std::lock_guard<std::mutex> sessionLock(session->mutex);
      confirmed = confirmRetainedLocked(*session);
      if (confirmed && session->phase != Phase::Released) {
        session->releaseLocked();
      }
    }
    if (!confirmed) {
      link = &session->nextRetained;
      continue;
    }
    *link = session->nextRetained;
    session->nextRetained = nullptr;
    session->retainedLinked = false;
    --g_retainedCount;
    // Dropping the self reference may destroy the session; its own mutex is
    // no longer held here.
    std::shared_ptr<Session> drop = std::move(session->retainedSelf);
  }
  return g_retainedCount;
}

// ---- admission ------------------------------------------------------------------

struct Plan {
  std::wstring file;
  std::vector<std::wstring> args;
  std::wstring cwd;
  bool inheritEnvironment = true;
  std::vector<std::wstring> env;
  bool admission = false;  // E6-QW-B4: create the private admission capability
  std::wstring fault;      // test seam only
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
  napi_value admission = nullptr;
  napi_value seam = nullptr;
  if (!readProperty(env, value, "file", file) ||
      !readProperty(env, value, "args", args) ||
      !readProperty(env, value, "cwd", cwd) ||
      !readProperty(env, value, "env", environment) ||
      !readProperty(env, value, "admission", admission) ||
      !readProperty(env, value, "testSeam", seam)) {
    return "invalid-plan";
  }
  if (!readString(env, file, plan.file) || !isAbsoluteWindowsPath(plan.file) ||
      !readStringArray(env, args, plan.args) ||
      !readString(env, cwd, plan.cwd) || !isAbsoluteWindowsPath(plan.cwd)) {
    return "invalid-plan";
  }
  // Only the adapter places an admission locator.
  for (const std::wstring& arg : plan.args) {
    if (arg.rfind(kAdmissionLocatorReserved, 0) == 0) {
      return "invalid-plan";
    }
  }
  if (!isNullish(env, admission) &&
      (!typeOf(env, admission, napi_boolean) ||
       napiTable().napi_get_value_bool(env, admission, &plan.admission) !=
           napi_ok)) {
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
    // E6-QW-B5: the nested-owner allowance no longer exists. A plan that
    // still carries the obsolete input, with any value, is refused.
    bool obsolete = true;
    if (napiTable().napi_has_named_property(env, seam, "allowNestedOwner",
                                            &obsolete) != napi_ok ||
        obsolete) {
      return "invalid-plan";
    }
    napi_value fault = nullptr;
    if (!readProperty(env, seam, "fault", fault)) {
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
  // E6-QW-B5: no process was returned, and the outer Job is retained
  // process-wide until an accounting query confirms it empty.
  bool outerRetained = false;
  std::shared_ptr<Session> session;
};

// ---- P1: owner profile and host policy -----------------------------------------

enum class Checkpoint { Admission, BeforeCreate, FinalBarrier };

// Observes the owner's profile and, for a nested owner, the immediate Job's
// policy (hJob NULL: the caller's immediate Job). Read-only; no handle,
// identity, member list, or raw limit is retained or reported. Returns
// nullptr with `profile` set, or a fixed refusal stage. No polling, no retry.
const char* observeOwnerPolicy(const std::wstring& fault, Checkpoint checkpoint,
                               OwnerProfileKind& profile) {
  bool anyQueryFails = false;
  bool limitQueryFails = false;
  bool uiQueryFails = false;
  bool observeSilent = false;
  bool observeUi = false;
  bool flipProfile = false;
#if LVK_WINDOWS_JOB_OWNER_TEST_SEAM
  // Real failures (a handle without query access, a short buffer) and, for
  // the policy itself, synthetic observations: the seam never relaxes one.
  const bool atAdmission = checkpoint == Checkpoint::Admission;
  const bool beforeCreate = checkpoint == Checkpoint::BeforeCreate;
  const bool atFinal = checkpoint == Checkpoint::FinalBarrier;
  anyQueryFails = atAdmission && fault == L"owner-profile-query-failure";
  limitQueryFails = (atAdmission && fault == L"host-limit-query-failure") ||
                    (atFinal && fault == L"host-query-failure-at-resume");
  uiQueryFails = atAdmission && fault == L"host-ui-query-failure";
  // E6-QW-B6: a synthetic silent observation is a positive control (it must
  // be admitted); the before-create decision change is a UI restriction.
  observeSilent = atAdmission && fault == L"host-silent-observed";
  observeUi = (beforeCreate && fault == L"host-policy-change-before-create") ||
              (atFinal && fault == L"host-policy-change-at-resume");
  flipProfile = atFinal && fault == L"owner-profile-change-at-resume";
#else
  (void)fault;
  (void)checkpoint;
#endif
  BOOL inAnyJob = TRUE;
  bool queried = false;
  if (anyQueryFails) {
    OwnedHandle weak;  // no PROCESS_QUERY_LIMITED_INFORMATION: the query fails
    queried = DuplicateHandle(GetCurrentProcess(), GetCurrentProcess(),
                              GetCurrentProcess(), weak.out(), SYNCHRONIZE,
                              FALSE, 0) != FALSE &&
              IsProcessInJob(weak.get(), nullptr, &inAnyJob) != FALSE;
  } else {
    queried = IsProcessInJob(GetCurrentProcess(), nullptr, &inAnyJob) != FALSE;
  }
  if (!queried) {
    return "owner-profile-unverified";
  }
  profile = inAnyJob != FALSE ? OwnerProfileKind::Nested
                              : OwnerProfileKind::JobFree;
  if (inAnyJob != FALSE) {
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    DWORD length = 0;
    const DWORD limitBytes = static_cast<DWORD>(
        sizeof(limits) - (limitQueryFails ? 1 : 0));
    if (QueryInformationJobObject(nullptr, JobObjectExtendedLimitInformation,
                                  &limits, limitBytes, &length) == FALSE ||
        length != sizeof(limits)) {
      return "owner-profile-unverified";
    }
    JOBOBJECT_BASIC_UI_RESTRICTIONS restrictions{};
    length = 0;
    const DWORD uiBytes = static_cast<DWORD>(sizeof(restrictions) -
                                             (uiQueryFails ? 1 : 0));
    if (QueryInformationJobObject(nullptr, JobObjectBasicUIRestrictions,
                                  &restrictions, uiBytes, &length) == FALSE ||
        length != sizeof(restrictions)) {
      return "owner-profile-unverified";
    }
    DWORD flags = limits.BasicLimitInformation.LimitFlags;
    DWORD ui = restrictions.UIRestrictionsClass;
    if (observeSilent) {
      flags |= JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK;
    }
    if (observeUi) {
      ui |= JOB_OBJECT_UILIMIT_EXITWINDOWS;
    }
    // E6-QW-B6 nested-silent compatibility: the limit flags must be read
    // completely, but none of them decides. BREAKAWAY_OK and
    // SILENT_BREAKAWAY_OK (for example libuv's own Job after an ordinary
    // child_process spawn) are OS-defined permissions of the Host: the
    // tracker may then be outside some Host Jobs, and LVK makes no claim
    // about Host membership. Containment rests only on the outer Job, whose
    // limits forbid breakaway and which P4 verifies. Breakaway is never
    // requested. The flags are no evidence of who configured the Job. A UI
    // restriction stays outside the supported subset.
    (void)flags;
    if (ui != 0) {
      return "host-policy-unsupported";
    }
  }
  if (flipProfile) {
    profile = profile == OwnerProfileKind::Nested ? OwnerProfileKind::JobFree
                                                  : OwnerProfileKind::Nested;
  }
  return nullptr;
}

// A later P1 observation: it must succeed, find no exclusion, and match the
// profile observed at admission.
const char* recheckOwnerPolicy(OwnerProfileKind admitted,
                               const std::wstring& fault,
                               Checkpoint checkpoint) {
  OwnerProfileKind now = admitted;
  if (const char* refusal = observeOwnerPolicy(fault, checkpoint, now)) {
    return refusal;
  }
  return now == admitted ? nullptr : "owner-profile-unverified";
}

// ---- P2/P4/P5: exact ownership ----------------------------------------------------

// The outer Job's process id list in fixed storage (no allocation after the
// tracker exists). Large enough to tell an inexact membership from a failed
// query in every expected case; a longer list fails the query, never passes.
struct alignas(ULONG_PTR) OuterProcessIdList {
  DWORD assigned;
  DWORD listed;
  ULONG_PTR ids[8];
};
static_assert(offsetof(OuterProcessIdList, assigned) ==
                  offsetof(JOBOBJECT_BASIC_PROCESS_ID_LIST,
                           NumberOfAssignedProcesses),
              "process id list layout");
static_assert(offsetof(OuterProcessIdList, listed) ==
                  offsetof(JOBOBJECT_BASIC_PROCESS_ID_LIST,
                           NumberOfProcessIdsInList),
              "process id list layout");
static_assert(offsetof(OuterProcessIdList, ids) ==
                  offsetof(JOBOBJECT_BASIC_PROCESS_ID_LIST, ProcessIdList),
              "process id list layout");

// The one ownership verifier (both adapter flavors, both owner profiles,
// launches with and without a capability), used right after creation and
// again at the final barrier before any signal or resume:
//   - the outer Job handle is held and non-inheritable;
//   - its own limits are exactly KILL_ON_JOB_CLOSE with no UI restriction;
//   - the owner is not a member;
//   - the exact tracker is live (zero-time wait);
//   - IsProcessInJob(tracker, outer) is true;
//   - the outer list holds exactly {tracker}.
// Returns nullptr or a fixed stage. Caller holds session.mutex.
const char* verifyOwnership(Session& session, const std::wstring& fault,
                            Checkpoint checkpoint) {
  bool decoyMembership = false;
  bool weakMembership = false;
#if LVK_WINDOWS_JOB_OWNER_TEST_SEAM
  const bool atCreation = checkpoint == Checkpoint::Admission;
  const bool atFinal = checkpoint == Checkpoint::FinalBarrier;
  decoyMembership = (atCreation && fault == L"not-member") ||
                    (atFinal && fault == L"final-not-member");
  weakMembership = (atCreation && fault == L"query-failure") ||
                   (atFinal && fault == L"final-query-failure");
  if (atFinal && fault == L"final-limits-changed") {
    // A real change of LVK's own outer Job (never a Host Job): the verifier
    // must see it.
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION changed{};
    changed.BasicLimitInformation.LimitFlags =
        kExpectedLimitFlags | JOB_OBJECT_LIMIT_BREAKAWAY_OK;
    SetInformationJobObject(session.job, JobObjectExtendedLimitInformation,
                            &changed, sizeof(changed));
  }
  if (atFinal && fault == L"final-tracker-not-live") {
    // A real end of the exact tracker before the final barrier.
    TerminateProcess(session.process, 1);
    WaitForSingleObject(session.process, 2000);
  }
#else
  (void)fault;
  (void)checkpoint;
#endif
  DWORD handleFlags = 0;
  if (session.job == nullptr ||
      GetHandleInformation(session.job, &handleFlags) == FALSE ||
      (handleFlags & HANDLE_FLAG_INHERIT) != 0) {
    return "job-handle-inheritable";
  }
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
  JOBOBJECT_BASIC_UI_RESTRICTIONS restrictions{};
  DWORD length = 0;
  if (QueryInformationJobObject(session.job, JobObjectExtendedLimitInformation,
                                &limits, sizeof(limits), &length) == FALSE ||
      length != sizeof(limits) ||
      limits.BasicLimitInformation.LimitFlags != kExpectedLimitFlags) {
    return "job-limits-failed";
  }
  length = 0;
  if (QueryInformationJobObject(session.job, JobObjectBasicUIRestrictions,
                                &restrictions, sizeof(restrictions),
                                &length) == FALSE ||
      length != sizeof(restrictions) || restrictions.UIRestrictionsClass != 0) {
    return "job-limits-failed";
  }
  BOOL ownerInOuter = TRUE;
  if (IsProcessInJob(GetCurrentProcess(), session.job, &ownerInOuter) ==
          FALSE ||
      ownerInOuter != FALSE) {
    return "owner-in-outer";
  }
  if (session.process == nullptr ||
      WaitForSingleObject(session.process, 0) != WAIT_TIMEOUT) {
    return "tracker-not-live";
  }
  BOOL inOuter = FALSE;
  bool queried = false;
  if (decoyMembership) {
    OwnedHandle decoy(CreateJobObjectW(nullptr, nullptr));
    queried = decoy && IsProcessInJob(session.process, decoy.get(),
                                      &inOuter) != FALSE;
  } else if (weakMembership) {
    OwnedHandle weak;
    DuplicateHandle(GetCurrentProcess(), session.process, GetCurrentProcess(),
                    weak.out(), SYNCHRONIZE, FALSE, 0);
    queried = weak && IsProcessInJob(weak.get(), session.job, &inOuter) !=
                          FALSE;
  } else {
    queried = IsProcessInJob(session.process, session.job, &inOuter) != FALSE;
  }
  if (!queried) {
    return "membership-query-failed";
  }
  if (inOuter == FALSE) {
    return "not-member";
  }
  OuterProcessIdList list{};
  if (QueryInformationJobObject(session.job, JobObjectBasicProcessIdList,
                                &list, sizeof(list), nullptr) == FALSE) {
    return "membership-query-failed";
  }
  if (list.assigned != 1 || list.listed != 1 ||
      static_cast<DWORD>(list.ids[0]) != session.pid) {
    return "membership-inexact";
  }
  return nullptr;
}

// Terminates a created tracker through its exact handle, whether or not its
// membership was verified. The session keeps every handle and needs a
// confirmed end. `mayHaveRun`: the tracker may have executed, so the outer
// Job (its descendants) is force-terminated too. Both are requests.
void refuseCreatedTracker(Session& session, bool mayHaveRun = false) {
  TerminateProcess(session.process, 1);
  if (mayHaveRun && session.job != nullptr) {
    TerminateJobObject(session.job, 1);
  }
  session.phase = Phase::Refused;
}

// The session's observation and event function, created before the tracker
// exists, with one reference per observer thread held by this (creating)
// thread. Until handed to a session, destruction releases them.
class PreparedObservation {
 public:
  PreparedObservation() = default;
  PreparedObservation(const PreparedObservation&) = delete;
  PreparedObservation& operator=(const PreparedObservation&) = delete;
  ~PreparedObservation() {
    if (observation_) {
      releaseUnhanded(*observation_);
    }
  }

  bool create(napi_env env, napi_value onEvent, int phantomReferences) {
    try {
      auto observation = std::make_shared<Observation>();
      for (OutputStream& stream : observation->streams) {
        stream.ring.reset(new char[kOutputBufferBytes]);
        stream.scratch.reset(new char[kReadChunkBytes]);
      }
      observation_ = std::move(observation);
    } catch (const std::bad_alloc&) {
      return false;
    }
    auto* holder = new (std::nothrow) std::shared_ptr<Observation>(observation_);
    if (holder == nullptr) {
      return false;
    }
    napi_threadsafe_function events = nullptr;
    // max_queue_size 0 never blocks a caller; wake-ups are coalesced, so at
    // most one call is ever queued.
    if (napiTable().napi_create_threadsafe_function(
            env, onEvent, nullptr, stringValue(env, "lvkWindowsJobOwnerEvents"),
            0, static_cast<size_t>(kObserverCount + phantomReferences), holder,
            finalizeEvents,
            observation_.get(), deliverWake, &events) != napi_ok) {
      delete holder;
      return false;
    }
    std::lock_guard<std::mutex> lock(observation_->mutex);
    observation_->events = events;
    observation_->finalized = false;
    observation_->references = kObserverCount;
    observation_->unhanded = kObserverCount;
#if LVK_WINDOWS_JOB_OWNER_TEST_SEAM
    observation_->shadowFinalized = false;
    observation_->phantomReferences = phantomReferences;
#else
    (void)phantomReferences;
#endif
    return true;
  }

  std::shared_ptr<Observation> handOver() { return std::move(observation_); }

 private:
  std::shared_ptr<Observation> observation_;
};

// "--lvk-contained-admission=0x" + at most 8 hex digits (a 32-bit
// significant handle value).
constexpr size_t kMaxLocatorChars = 40;

// argv[0] (the executable), then the admission locator when present, then
// the plan's arguments, quoted with the libuv/MSVCRT rule.
std::wstring buildCommandLine(const Plan& plan, const std::wstring& locator) {
  std::wstring commandLine;
  appendQuotedArgument(commandLine, plan.file);
  std::vector<std::wstring> leading;
  if (!locator.empty()) {
    leading.push_back(locator);
#if LVK_WINDOWS_JOB_OWNER_TEST_SEAM
    if (plan.fault == L"admission-locator-duplicated") {
      leading.push_back(locator);
    }
#endif
  }
  for (const std::wstring& arg : leading) {
    commandLine += L' ';
    appendQuotedArgument(commandLine, arg);
  }
  for (const std::wstring& arg : plan.args) {
    commandLine += L' ';
    appendQuotedArgument(commandLine, arg);
  }
  return commandLine;
}

std::wstring locatorFor(HANDLE handle) {
  wchar_t buffer[24] = {};
  swprintf_s(buffer, L"0x%llx",
             static_cast<unsigned long long>(
                 reinterpret_cast<uintptr_t>(handle)));
  return std::wstring(kAdmissionLocatorPrefix) + buffer;
}

// Creates the per-launch admission event (unnamed, manual reset, initially
// unsignaled; the owner's handle non-inheritable) and its inheritable
// SYNCHRONIZE-only duplicate for the tracker, and builds the locator.
// Returns nullptr or a fixed refusal stage; nothing exists on refusal.
const char* prepareAdmission(const Plan& plan, HANDLE stdinChildEnd,
                             OwnedHandle& event, OwnedHandle& childEnd,
                             std::wstring& locator) {
  (void)stdinChildEnd;
  bool simulatedFailure = false;
  DWORD childAccess = SYNCHRONIZE;
#if LVK_WINDOWS_JOB_OWNER_TEST_SEAM
  simulatedFailure = plan.fault == L"admission-setup-failure";
  if (plan.fault == L"admission-full-access") {
    childAccess = EVENT_ALL_ACCESS;  // a deliberately over-privileged grant
  }
#else
  (void)plan;
#endif
  if (simulatedFailure) {
    return "admission-setup-failed";
  }
  event.reset(CreateEventW(nullptr, TRUE, FALSE, nullptr));
  DWORD flags = 0;
  if (!event || GetHandleInformation(event.get(), &flags) == FALSE ||
      (flags & HANDLE_FLAG_INHERIT) != 0 ||
      WaitForSingleObject(event.get(), 0) != WAIT_TIMEOUT) {
    return "admission-setup-failed";
  }
  if (DuplicateHandle(GetCurrentProcess(), event.get(), GetCurrentProcess(),
                      childEnd.out(), childAccess, TRUE, 0) == FALSE ||
      GetHandleInformation(childEnd.get(), &flags) == FALSE ||
      (flags & HANDLE_FLAG_INHERIT) == 0 ||
      reinterpret_cast<uintptr_t>(childEnd.get()) > 0xffffffffu) {
    return "admission-setup-failed";
  }
  locator = locatorFor(childEnd.get());
#if LVK_WINDOWS_JOB_OWNER_TEST_SEAM
  if (plan.fault == L"admission-locator-omitted") {
    locator.clear();
  } else if (plan.fault == L"admission-locator-malformed") {
    locator = std::wstring(kAdmissionLocatorPrefix) + L"0xZZ";
  } else if (plan.fault == L"admission-locator-foreign") {
    locator = locatorFor(stdinChildEnd);  // an inherited pipe, not the event
  }
#endif
  return nullptr;
}

// The outer Job left by a failed CreateProcessW: no process was returned, so
// there is nothing to wait for individually. It is empty only when a
// successful accounting query says so.
bool confirmOuterEmpty(HANDLE job, const std::wstring& fault) {
  HANDLE queried = job;
  OwnedHandle weak;
#if LVK_WINDOWS_JOB_OWNER_TEST_SEAM
  if (seamUnconfirmedCreateFault(fault)) {
    // no JOB_OBJECT_QUERY: the query fails
    DuplicateHandle(GetCurrentProcess(), job, GetCurrentProcess(), weak.out(),
                    JOB_OBJECT_TERMINATE, FALSE, 0);
    queried = weak.get();
  }
#else
  (void)fault;
#endif
  JOBOBJECT_BASIC_ACCOUNTING_INFORMATION accounting{};
  return queried != nullptr &&
         QueryInformationJobObject(queried, JobObjectBasicAccountingInformation,
                                   &accounting, sizeof(accounting),
                                   nullptr) != FALSE &&
         accounting.ActiveProcesses == 0;
}

Admission admit(napi_env env, const Plan& plan, napi_value onEvent) {
  Admission result;
  // P1: a successful profile query permits evaluation; a nested owner must
  // also pass the immediate-Job policy checks.
  OwnerProfileKind profile = OwnerProfileKind::JobFree;
  if (const char* refusal =
          observeOwnerPolicy(plan.fault, Checkpoint::Admission, profile)) {
    result.stage = refusal;
    return result;
  }

  std::vector<wchar_t> environment;
  if (!plan.inheritEnvironment &&
      !buildEnvironmentBlock(plan.env, environment)) {
    result.stage = "invalid-plan";
    return result;
  }
  // The command line without the locator: its bound is checked before
  // anything is created (the locator adds at most kMaxLocatorChars).
  if (buildCommandLine(plan, L"").size() + kMaxLocatorChars >
      kMaxCommandLineChars) {
    result.stage = "invalid-plan";
    return result;
  }

  // Observation exists before the tracker: output rings, scratch chunks, and
  // the event function. A failure here creates nothing.
  int phantomReferences = 0;
#if LVK_WINDOWS_JOB_OWNER_TEST_SEAM
  phantomReferences = plan.fault == L"environment-closing" ? 2 : 0;
#endif
  PreparedObservation prepared;
  if (!prepared.create(env, onEvent, phantomReferences)) {
    result.stage = "observer-failed";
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
  JOBOBJECT_BASIC_UI_RESTRICTIONS uiReadBack{};
  if (SetInformationJobObject(job.get(), JobObjectExtendedLimitInformation,
                              &limits, sizeof(limits)) == FALSE ||
      QueryInformationJobObject(job.get(), JobObjectExtendedLimitInformation,
                                &readBack, sizeof(readBack),
                                nullptr) == FALSE ||
      readBack.BasicLimitInformation.LimitFlags != kExpectedLimitFlags ||
      QueryInformationJobObject(job.get(), JobObjectBasicUIRestrictions,
                                &uiReadBack, sizeof(uiReadBack),
                                nullptr) == FALSE ||
      uiReadBack.UIRestrictionsClass != 0) {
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

  // E6-QW-B4: the private admission capability, before the tracker exists.
  OwnedHandle admissionEvent;
  OwnedHandle admissionChildEnd;
  std::wstring locator;
  if (plan.admission) {
    if (const char* failure = prepareAdmission(plan, stdinRead.get(),
                                               admissionEvent,
                                               admissionChildEnd, locator)) {
      result.stage = failure;
      return result;
    }
  }
  const std::wstring commandLine = buildCommandLine(plan, locator);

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
  // The explicit allowlist: the three stdio child ends, plus the admission
  // capability's SYNCHRONIZE-only duplicate when the plan requested one.
  HANDLE inherited[4] = {stdinRead.get(), stdoutWrite.get(),
                         stderrWrite.get(), admissionChildEnd.get()};
  const size_t inheritedCount = admissionChildEnd ? 4 : 3;
  HANDLE jobs[1] = {job.get()};
  const bool attributed =
      UpdateProcThreadAttribute(attributes, 0,
                                PROC_THREAD_ATTRIBUTE_HANDLE_LIST, inherited,
                                inheritedCount * sizeof(HANDLE), nullptr,
                                nullptr) != FALSE &&
      UpdateProcThreadAttribute(attributes, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST,
                                jobs, sizeof(jobs), nullptr, nullptr) != FALSE;
  if (!attributed) {
    DeleteProcThreadAttributeList(attributes);
    result.stage = "attribute-failed";
    return result;
  }

  // Everything the session needs after creation that can fail is allocated
  // here, before the tracker exists. The session is also its own
  // unpublished-retention slot (linkRetainedLocked never allocates).
  std::shared_ptr<Session> session;
  try {
    session = std::make_shared<Session>();
#if LVK_WINDOWS_JOB_OWNER_TEST_SEAM
    session->fault = plan.fault;
#endif
  } catch (const std::bad_alloc&) {
    DeleteProcThreadAttributeList(attributes);
    result.stage = "observer-failed";
    return result;
  }

  // P1 again, immediately before creation: a changed profile, an unreadable
  // result, or a new exclusion refuses with nothing created.
  if (const char* refusal = recheckOwnerPolicy(profile, plan.fault,
                                               Checkpoint::BeforeCreate)) {
    DeleteProcThreadAttributeList(attributes);
    result.stage = refusal;
    return result;
  }
#if LVK_WINDOWS_JOB_OWNER_TEST_SEAM
  seamPause(plan.fault, L"before-create");
  g_seamCreateAttempts.fetch_add(1);
#endif

  STARTUPINFOEXW startup{};
  startup.StartupInfo.cb = sizeof(startup);
  startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
  startup.StartupInfo.hStdInput = stdinRead.get();
  startup.StartupInfo.hStdOutput = stdoutWrite.get();
  startup.StartupInfo.hStdError = stderrWrite.get();
  startup.lpAttributeList = attributes;
  std::vector<wchar_t> commandBuffer(commandLine.begin(), commandLine.end());
  commandBuffer.push_back(L'\0');
  PROCESS_INFORMATION info{};
  const BOOL created = CreateProcessW(
      plan.file.c_str(), commandBuffer.data(), nullptr, nullptr, TRUE,
      // CREATE_NO_WINDOW (E6-QW-B4-R2): the console tracker gets its own
      // windowless console whatever the owner is. A GUI-subsystem owner
      // (Electron) has no console to share, and without this flag the
      // system would allocate a visible one for the tracker, handed to the
      // default terminal application. stdio stays on the explicit pipes;
      // the helpers share the tracker's windowless console.
      CREATE_SUSPENDED | EXTENDED_STARTUPINFO_PRESENT |
          CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW,
      plan.inheritEnvironment ? nullptr : environment.data(),
      plan.cwd.c_str(), &startup.StartupInfo, &info);
  DeleteProcThreadAttributeList(attributes);
  // The child ends belong to the child now (or to nobody on failure).
  stdinRead.reset();
  stdoutWrite.reset();
  stderrWrite.reset();
  admissionChildEnd.reset();
  if (created == FALSE) {
    // No process was returned: nothing to terminate or wait for
    // individually. The outer Job is retired only when an accounting query
    // confirms it empty; otherwise it is force-terminated (a request) and
    // retained outer-only, process-wide, until a query succeeds with zero
    // active processes. A generic creation error is never diagnosed further.
    result.stage = "create-process-failed";
    if (!confirmOuterEmpty(job.get(), plan.fault)) {
      TerminateJobObject(job.get(), 1);
      session->job = job.release();
      session->outerOnly = true;
      session->phase = Phase::Refused;
      session->unpublished = true;
#if LVK_WINDOWS_JOB_OWNER_TEST_SEAM
      if (seamHeldFault(plan.fault)) {
        g_seamUnpublishedHold.store(true);
      }
#endif
      std::lock_guard<std::mutex> retention(g_unpublishedMutex);
      linkRetainedLocked(session);
      result.outerRetained = true;
    }
    return result;
  }
#if LVK_WINDOWS_JOB_OWNER_TEST_SEAM
  seamPause(plan.fault, L"after-create");
#endif

  // Ownership of the returned process and thread is taken at once; nothing
  // below allocates.
  session->job = job.release();
  session->process = info.hProcess;
  session->thread = info.hThread;
  session->pid = info.dwProcessId;
  session->stdinWrite = stdinWrite.release();
  session->admissionEvent = admissionEvent.release();
  session->admissionRequested = plan.admission;
  session->ownerProfile = profile;
  session->observation = prepared.handOver();
  result.childCreated = true;
  result.session = session;
  Observation& observation = *session->observation;
  // References not handed to a started observer go back on every path.
  struct UnhandedGuard {
    Observation& o;
    ~UnhandedGuard() { releaseUnhanded(o); }
  } unhandedGuard{observation};

  std::lock_guard<std::mutex> lock(session->mutex);
  // P4: the exact tracker is terminated on any failure, whether or not its
  // membership was established; the session keeps it and the outer Job.
  if (const char* failure =
          verifyOwnership(*session, plan.fault, Checkpoint::Admission)) {
    refuseCreatedTracker(*session);
    result.stage = failure;
    return result;
  }
#if LVK_WINDOWS_JOB_OWNER_TEST_SEAM
  seamPause(plan.fault, L"after-proof");
#endif

  // Observation runs before the tracker does.
  OwnedHandle exitWatch;
  if (DuplicateHandle(GetCurrentProcess(), session->process,
                      GetCurrentProcess(), exitWatch.out(),
                      SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE,
                      0) == FALSE) {
    refuseCreatedTracker(*session);
    result.stage = "observer-failed";
    return result;
  }
  HANDLE observerHandles[3] = {stdoutRead.release(), stderrRead.release(),
                               exitWatch.release()};
  bool started = true;
  for (int role = 0; role < 3; ++role) {
    HANDLE handle = observerHandles[role];
    bool startThis = started;
#if LVK_WINDOWS_JOB_OWNER_TEST_SEAM
    if (plan.fault == L"observer-partial" && role == 1) {
      startThis = false;  // a deterministic partial observer start
    }
#endif
    if (startThis) {
      {
        // The thread takes over one of the creator's references.
        std::lock_guard<std::mutex> observationLock(observation.mutex);
        ++observation.activeObservers;
        --observation.unhanded;
      }
      try {
        if (role == 2) {
          std::thread(exitWaiterMain, session->observation, handle).detach();
        } else {
          std::thread(readerMain, session->observation, handle, role).detach();
        }
        continue;  // the thread owns the handle
      } catch (...) {
        std::lock_guard<std::mutex> observationLock(observation.mutex);
        --observation.activeObservers;
        ++observation.unhanded;  // not handed over after all
      }
    }
    started = false;
    CloseHandle(handle);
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

// No JavaScript owner holds the session any more (its publication failed, or
// the wrapper could not take it over): end the exact tracker and, if it may
// have run, the outer Job; retire its output; and retain the session (process
// and Job) process-wide until a confirmed end. Allocation-free: the session
// links itself. A released session needs nothing.
void retainUnpublished(const std::shared_ptr<Session>& session) noexcept {
  {
    std::lock_guard<std::mutex> lock(session->mutex);
    if (session->phase == Phase::Released) {
      return;
    }
    if (session->process != nullptr) {
      refuseCreatedTracker(*session, /*mayHaveRun=*/session->resumeAttempted);
    }
    session->unpublished = true;
#if LVK_WINDOWS_JOB_OWNER_TEST_SEAM
    if (seamHeldFault(session->fault)) {
      g_seamUnpublishedHold.store(true);
    }
#endif
  }
  if (session->observation) {
    retireOutput(*session->observation);  // readers drain, then release
  }
  std::lock_guard<std::mutex> lock(g_unpublishedMutex);
  linkRetainedLocked(session);
}

napi_value jsCreateSession(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2] = {nullptr, nullptr};
  if (napiTable().napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) !=
          napi_ok ||
      argc < 2 || !typeOf(env, argv[1], napi_function)) {
    return throwTypeError(env, "createSession(plan, onEvent) expected");
  }
  // Publication resources first: nothing exists yet if these fail.
  napi_value out = nullptr;
  if (napiTable().napi_create_object(env, &out) != napi_ok) {
    return throwTypeError(env, "createSession could not allocate its result");
  }
  auto* ref = new (std::nothrow) SessionRef{};
  napi_value sessionValue = nullptr;
  if (ref == nullptr ||
      napiTable().napi_create_external(env, ref, finalizeSessionRef, nullptr,
                                &sessionValue) != napi_ok) {
    delete ref;
    return throwTypeError(env, "createSession could not allocate its session");
  }

  Plan plan;
  Admission result;
  if (const char* invalid = parsePlan(env, argv[0], plan)) {
    result.stage = invalid;
  } else if (sweepUnpublished() > 0) {
    // An earlier unpublished session is not confirmed ended yet.
    result.stage = "unpublished-unresolved";
  } else {
    result = admit(env, plan, argv[1]);
  }
  ref->session = result.session;

#if LVK_WINDOWS_JOB_OWNER_TEST_SEAM
  if (result.session) {
    seamPause(plan.fault, L"during-publication");
  }
#endif
  bool published =
      publishProperty(env, out, "prepared", boolValue(env, result.prepared)) &&
      publishProperty(env, out, "stage", stringValue(env, result.stage)) &&
      publishProperty(env, out, "childCreated",
                      boolValue(env, result.childCreated)) &&
      publishProperty(env, out, "outerRetained",
                      boolValue(env, result.outerRetained)) &&
      publishProperty(env, out, "pid",
                      numberValue(env, result.session
                                           ? static_cast<double>(
                                                 result.session->pid)
                                           : 0.0)) &&
      publishProperty(env, out, "session",
                      result.session ? sessionValue : nullValue(env));
#if LVK_WINDOWS_JOB_OWNER_TEST_SEAM
  if ((plan.fault == L"publication-failure" ||
       plan.fault == L"publication-failure-held") &&
      result.session) {
    published = false;
  }
  if (plan.fault == L"create-failure-unconfirmed-publication-failure" &&
      result.outerRetained) {
    published = false;
  }
#endif
  if (published) {
    return out;
  }
  if (result.session) {
    ref->session.reset();
    retainUnpublished(result.session);
    napiTable().napi_throw_error(env, kPublicationErrorCode,
                          "contained session could not be published; its "
                          "tracker is terminated and retained until confirmed");
    return nullptr;
  }
  if (result.outerRetained) {
    // E6-QW-B5-R1: the outer Job is already retained process-wide (linked at
    // the creation failure) and stays so until an accounting query confirms
    // it empty. No process was returned, so this is never reported as a
    // retained tracker.
    napiTable().napi_throw_error(env, kOuterOnlyPublicationErrorCode,
                          "contained creation failed and its outer Job is "
                          "retained until confirmed empty; the result could "
                          "not be published");
    return nullptr;
  }
  return throwTypeError(env, "createSession could not publish its result");
}

// Signals the admission event and confirms it signaled. The caller has just
// re-verified the host policy and exact ownership (P5) and holds
// session.mutex. Returns nullptr or a fixed refusal stage.
const char* signalAdmission(Session& session) {
#if LVK_WINDOWS_JOB_OWNER_TEST_SEAM
  if (session.fault == L"admission-unsignaled") {
    return nullptr;  // resume without signaling: Native Core must deny
  }
  if (session.fault == L"admission-signal-failure") {
    // A real SetEvent failure: a duplicate without EVENT_MODIFY_STATE.
    OwnedHandle weak;
    DuplicateHandle(GetCurrentProcess(), session.admissionEvent,
                    GetCurrentProcess(), weak.out(), SYNCHRONIZE, FALSE, 0);
    if (!weak || SetEvent(weak.get()) == FALSE) {
      return "admission-signal-failed";
    }
  }
#endif
  if (SetEvent(session.admissionEvent) == FALSE ||
      WaitForSingleObject(session.admissionEvent, 0) != WAIT_OBJECT_0) {
    return "admission-signal-failed";
  }
  session.admissionSignaled = true;
  return nullptr;
}

// Resumes a prepared tracker exactly once; the previous suspend count must be
// one. Otherwise the tracker is terminated through its exact handle.
napi_value jsResume(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1] = {nullptr};
  napiTable().napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  const std::shared_ptr<Session> session = sessionFromValue(env, argv[0]);
  if (!session) {
    return throwTypeError(env, "resume(session) expected");
  }
  napi_value out = nullptr;
  napiTable().napi_create_object(env, &out);
  std::lock_guard<std::mutex> lock(session->mutex);
  // Prepared, uncancelled (a termination request on a prepared session
  // cancels it), and never attempted before.
  if (session->phase != Phase::Prepared || session->resumeAttempted) {
    setProperty(env, out, "resumed", boolValue(env, false));
    setProperty(env, out, "stage", stringValue(env, "not-prepared"));
    setProperty(env, out, "previousSuspendCount", numberValue(env, -1));
    return out;
  }
  session->resumeAttempted = true;
  std::wstring fault;
#if LVK_WINDOWS_JOB_OWNER_TEST_SEAM
  fault = session->fault;
#endif
  // P5, the final barrier: the caller has committed generation ownership and
  // observers (between createSession and resume). Observation must still be
  // intact, the host policy unchanged, and exact ownership verified again;
  // only then is the capability signaled, and only then is the tracker
  // resumed. Any refusal ends the exact tracker unresumed and retires its
  // output, so nothing of it is published.
  const char* refusal = nullptr;
  {
    std::lock_guard<std::mutex> observationLock(session->observation->mutex);
    if (session->observation->retired ||
        session->observation->activeObservers != kObserverCount) {
      refusal = "observer-failed";
    }
  }
  if (refusal == nullptr) {
    refusal = recheckOwnerPolicy(session->ownerProfile, fault,
                                 Checkpoint::FinalBarrier);
  }
  if (refusal == nullptr) {
    refusal = verifyOwnership(*session, fault, Checkpoint::FinalBarrier);
  }
#if LVK_WINDOWS_JOB_OWNER_TEST_SEAM
  if (refusal == nullptr) {
    seamPause(fault, L"before-signal");
  }
#endif
  // E6-QW-B4: the admission capability, signaled only after the barrier.
  if (refusal == nullptr && session->admissionEvent != nullptr) {
    refusal = signalAdmission(*session);
  }
  if (refusal != nullptr) {
    refuseCreatedTracker(*session);
    retireOutput(*session->observation);
    setProperty(env, out, "resumed", boolValue(env, false));
    setProperty(env, out, "stage", stringValue(env, refusal));
    setProperty(env, out, "previousSuspendCount", numberValue(env, -1));
    return out;
  }
#if LVK_WINDOWS_JOB_OWNER_TEST_SEAM
  if (session->admissionEvent != nullptr) {
    seamPause(fault, L"after-signal");
  }
  if (session->fault == L"resume-count") {
    SuspendThread(session->thread);  // a real second suspension
  }
  // 'resume-failure': a real failed call, on a duplicate without
  // THREAD_SUSPEND_RESUME access. The adapter must treat the tracker as
  // possibly run, so the whole outer Job is force-ended.
  HANDLE resumeHandle = session->thread;
  HANDLE weakThread = nullptr;
  if (session->fault == L"resume-failure" &&
      DuplicateHandle(GetCurrentProcess(), session->thread,
                      GetCurrentProcess(), &weakThread, SYNCHRONIZE, FALSE,
                      0) != FALSE) {
    resumeHandle = weakThread;
  }
  const DWORD previous = ResumeThread(resumeHandle);
  closeIfOpen(weakThread);
#else
  const DWORD previous = ResumeThread(session->thread);
#endif
#if LVK_WINDOWS_JOB_OWNER_TEST_SEAM
  seamPause(fault, L"after-resume");
#endif
  session->previousSuspendCount =
      previous == static_cast<DWORD>(-1) ? -1 : static_cast<double>(previous);
  if (previous != 1) {
    // Two or more: the tracker is still suspended and never ran. Zero or a
    // failure: it cannot be shown never to have run, so its descendants are
    // force-ended with it. Either way the end still needs confirmation.
    const bool stillSuspended =
        previous != static_cast<DWORD>(-1) && previous >= 2;
    refuseCreatedTracker(*session, /*mayHaveRun=*/!stillSuspended);
    retireOutput(*session->observation);
    setProperty(env, out, "resumed", boolValue(env, false));
    setProperty(env, out, "stage",
                stringValue(env, stillSuspended ? "resume-count"
                                                : "resume-failed"));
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
  napiTable().napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  const std::shared_ptr<Session> session = sessionFromValue(env, argv[0]);
  uint32_t code = 1;
  if (!session || (argc >= 2 && !readUint32(env, argv[1], code))) {
    return throwTypeError(env, "terminateTracker(session, exitCode) expected");
  }
  std::lock_guard<std::mutex> lock(session->mutex);
  if (session->phase == Phase::Released || session->process == nullptr) {
    return boolValue(env, false);
  }
  if (session->phase == Phase::Prepared) {
    session->phase = Phase::Refused;  // cancelled: never resumed afterwards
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
  napiTable().napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  const std::shared_ptr<Session> session = sessionFromValue(env, argv[0]);
  uint32_t code = 1;
  if (!session || (argc >= 2 && !readUint32(env, argv[1], code))) {
    return throwTypeError(env, "terminateJob(session, exitCode) expected");
  }
  std::lock_guard<std::mutex> lock(session->mutex);
  if (session->phase == Phase::Released || session->job == nullptr) {
    return boolValue(env, false);
  }
  if (session->phase == Phase::Prepared) {
    session->phase = Phase::Refused;  // cancelled: never resumed afterwards
  }
  return boolValue(env, TerminateJobObject(session->job, code) != FALSE);
}

// E6-QW-B5: abort and retain. The wrapper could not take ownership of a
// session this adapter returned (a failed handoff): the exact tracker is
// ended (and, if it may have run, its outer Job), its output retired, and the
// session retained process-wide until its end is confirmed, exactly like an
// unpublished one. Allocation-free. Returns true once retained (or already
// released).
napi_value jsAbandonSession(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1] = {nullptr};
  napiTable().napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  const std::shared_ptr<Session> session = sessionFromValue(env, argv[0]);
  if (!session) {
    return throwTypeError(env, "abandonSession(session) expected");
  }
  retainUnpublished(session);
  return boolValue(env, true);
}

// ---- output -------------------------------------------------------------------

// Pulls up to maxBytes of one stream (0 stdout, 1 stderr): a Buffer, null at
// the end of the stream (or after retirement), or false when nothing is
// buffered yet; a 'stdout-readable'/'stderr-readable' wake-up follows.
napi_value jsReadOutput(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3] = {nullptr, nullptr, nullptr};
  napiTable().napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  const std::shared_ptr<Session> session = sessionFromValue(env, argv[0]);
  uint32_t index = 0;
  uint32_t maxBytes = 0;
  if (!session || argc < 3 || !readUint32(env, argv[1], index) || index > 1 ||
      !readUint32(env, argv[2], maxBytes) || maxBytes == 0 ||
      maxBytes > kMaxReadOutputBytes) {
    return throwTypeError(env, "readOutput(session, stream, maxBytes) expected");
  }
  Observation& o = *session->observation;
  std::vector<char> bytes;
  bool ended = false;
  {
    std::lock_guard<std::mutex> lock(o.mutex);
    OutputStream& stream = o.streams[index];
    if (o.retired) {
      ended = true;
    } else if (stream.size > 0) {
      const size_t count = std::min<size_t>(maxBytes, stream.size);
      try {
        bytes.resize(count);
      } catch (const std::bad_alloc&) {
        return throwTypeError(env, "readOutput could not allocate");
      }
      const size_t first =
          std::min<size_t>(count, kOutputBufferBytes - stream.head);
      std::memcpy(bytes.data(), stream.ring.get() + stream.head, first);
      std::memcpy(bytes.data() + first, stream.ring.get(), count - first);
      stream.head = (stream.head + count) % kOutputBufferBytes;
      stream.size -= count;
    } else if (stream.eof) {
      ended = true;
    } else {
      stream.wanted = true;
    }
  }
  if (ended) {
    return nullValue(env);
  }
  if (bytes.empty()) {
    return boolValue(env, false);
  }
  o.space.notify_all();
  napi_value buffer = nullptr;
  void* copy = nullptr;
  if (napiTable().napi_create_buffer_copy(env, bytes.size(), bytes.data(), &copy,
                                   &buffer) != napi_ok) {
    return throwTypeError(env, "readOutput could not publish output");
  }
  return buffer;
}

// Retires output consumption: buffered output is discarded and the readers
// keep draining the pipes until EOF, so the tracker is never blocked by a
// retired consumer. Irreversible.
napi_value jsRetireOutput(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1] = {nullptr};
  napiTable().napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  const std::shared_ptr<Session> session = sessionFromValue(env, argv[0]);
  if (!session) {
    return throwTypeError(env, "retireOutput(session) expected");
  }
  retireOutput(*session->observation);
  return undefinedValue(env);
}

napi_value jsSweepUnpublished(napi_env env, napi_callback_info) {
  return numberValue(env, static_cast<double>(sweepUnpublished()));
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
    session.releaseLocked();
    work->released = true;
  }
}

void completeConfirm(napi_env env, napi_status, void* data) {
  std::unique_ptr<ConfirmWork> work(static_cast<ConfirmWork*>(data));
  napi_value out = nullptr;
  napiTable().napi_create_object(env, &out);
  setProperty(env, out, "busy", boolValue(env, work->busy));
  setProperty(env, out, "trackerExited", boolValue(env, work->trackerExited));
  setProperty(env, out, "drained", boolValue(env, work->drained));
  setProperty(env, out, "released", boolValue(env, work->released));
  setProperty(env, out, "outerActive", numberValue(env, work->active));
  setProperty(env, out, "exitCode",
              work->exitCodeKnown
                  ? numberValue(env, static_cast<double>(work->exitCode))
                  : nullValue(env));
  napiTable().napi_resolve_deferred(env, work->deferred, out);
  napiTable().napi_delete_async_work(env, work->work);
}

napi_value jsConfirmEnd(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3] = {nullptr, nullptr, nullptr};
  napiTable().napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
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
  if (napiTable().napi_create_promise(env, &work->deferred, &promise) != napi_ok ||
      napiTable().napi_create_async_work(env, nullptr,
                                  stringValue(env, "lvkWindowsJobOwnerConfirm"),
                                  executeConfirm, completeConfirm, work.get(),
                                  &work->work) != napi_ok ||
      napiTable().napi_queue_async_work(env, work->work) != napi_ok) {
    return throwTypeError(env, "confirmEnd could not be scheduled");
  }
  work.release();
  return promise;
}

// ---- inspection -----------------------------------------------------------------

#if LVK_WINDOWS_JOB_OWNER_TEST_SEAM
// How many handles (system-wide) refer to the admission event, from the
// documented NtQueryObject(ObjectBasicInformation). One means only the owner
// holds it: the tracker consumed and closed its duplicate, and no helper or
// other child inherited it. -1 when the query is unavailable.
double admissionHandleCount(HANDLE event) {
  struct BasicInformation {
    ULONG attributes;
    ACCESS_MASK grantedAccess;
    ULONG handleCount;
    ULONG pointerCount;
    ULONG reserved[10];
  };
  using QueryFn = LONG(NTAPI*)(HANDLE, int, PVOID, ULONG, PULONG);
  const HMODULE ntdll = GetModuleHandleW(L"ntdll.dll");
  const auto query = reinterpret_cast<QueryFn>(reinterpret_cast<void*>(
      ntdll != nullptr ? GetProcAddress(ntdll, "NtQueryObject") : nullptr));
  BasicInformation basic{};
  ULONG returned = 0;
  if (query == nullptr ||
      query(event, 0, &basic, sizeof(basic), &returned) < 0) {
    return -1;
  }
  return static_cast<double>(basic.handleCount);
}

// The outer Job's members as sorted, lowercase image file names joined by
// ',', from the job's own process list: an exact membership fact for
// controlled fixtures, without any process id. "?" names a member whose
// image could not be queried; empty when the list is unavailable.
std::string outerMemberImages(HANDLE job) {
  struct ProcessIdList {
    DWORD assigned;
    DWORD listed;
    ULONG_PTR ids[64];
  };
  ProcessIdList list{};
  if (QueryInformationJobObject(job, JobObjectBasicProcessIdList, &list,
                                sizeof(list), nullptr) == FALSE ||
      list.listed != list.assigned) {
    return std::string();
  }
  std::vector<std::string> names;
  for (DWORD i = 0; i < list.listed; ++i) {
    std::string name = "?";
    const HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION,
                                       FALSE, static_cast<DWORD>(list.ids[i]));
    if (process != nullptr) {
      wchar_t path[MAX_PATH] = {};
      DWORD length = MAX_PATH;
      if (QueryFullProcessImageNameW(process, 0, path, &length) != FALSE) {
        const wchar_t* base = path;
        for (const wchar_t* p = path; *p != L'\0'; ++p) {
          if (*p == L'\\' || *p == L'/') base = p + 1;
        }
        name.clear();
        for (const wchar_t* p = base; *p != L'\0'; ++p) {
          const wchar_t c = *p;
          name.push_back(c < 0x80 ? static_cast<char>(c >= L'A' && c <= L'Z'
                                                          ? c - L'A' + L'a'
                                                          : c)
                                  : '?');
        }
      }
      CloseHandle(process);
    }
    names.push_back(name);
  }
  std::sort(names.begin(), names.end());
  std::string joined;
  for (const std::string& name : names) {
    if (!joined.empty()) joined.push_back(',');
    joined += name;
  }
  return joined;
}
#endif

// Fixed facts about a session for diagnostics and tests. Never a handle value.
napi_value jsInspect(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1] = {nullptr};
  napiTable().napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  const std::shared_ptr<Session> session = sessionFromValue(env, argv[0]);
  if (!session) {
    return throwTypeError(env, "inspect(session) expected");
  }
  napi_value out = nullptr;
  napiTable().napi_create_object(env, &out);
  std::lock_guard<std::mutex> lock(session->mutex);
  setProperty(env, out, "phase", stringValue(env, phaseLabel(session->phase)));
  setProperty(env, out, "resumeAttempted",
              boolValue(env, session->resumeAttempted));
  setProperty(env, out, "resumed", boolValue(env, session->resumed));
  setProperty(env, out, "previousSuspendCount",
              numberValue(env, session->previousSuspendCount));
  {
    Observation& o = *session->observation;
    std::lock_guard<std::mutex> observationLock(o.mutex);
    setProperty(env, out, "eventReferences", numberValue(env, o.references));
    setProperty(env, out, "eventsFinalized", boolValue(env, o.finalized));
    setProperty(env, out, "activeObservers",
                numberValue(env, o.activeObservers));
    setProperty(env, out, "outputRetired", boolValue(env, o.retired));
    setProperty(env, out, "outputCapacity",
                numberValue(env, static_cast<double>(kOutputBufferBytes)));
    setProperty(env, out, "stdoutBuffered",
                numberValue(env, static_cast<double>(o.streams[0].size)));
    setProperty(env, out, "stderrBuffered",
                numberValue(env, static_cast<double>(o.streams[1].size)));
    setProperty(env, out, "stdoutPeak",
                numberValue(env, static_cast<double>(o.streams[0].peak)));
    setProperty(env, out, "stderrPeak",
                numberValue(env, static_cast<double>(o.streams[1].peak)));
  }
  // 'none' (not requested), 'unsignaled', or 'signaled': the event's own
  // state while the owner holds it, afterwards the recorded one. Never a
  // handle.
  const bool signaledNow =
      session->admissionEvent != nullptr
          ? WaitForSingleObject(session->admissionEvent, 0) == WAIT_OBJECT_0
          : session->admissionSignaled;
  setProperty(env, out, "admission",
              stringValue(env, !session->admissionRequested ? "none"
                               : signaledNow                ? "signaled"
                                                            : "unsignaled"));
#if LVK_WINDOWS_JOB_OWNER_TEST_SEAM
  if (session->admissionEvent != nullptr) {
    setProperty(env, out, "admissionHandleCount",
                numberValue(env, admissionHandleCount(session->admissionEvent)));
  }
#endif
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
#if LVK_WINDOWS_JOB_OWNER_TEST_SEAM
  setProperty(env, out, "outerMembers",
              stringValue(env, outerMemberImages(session->job).c_str()));
#endif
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
// ---- test seam: exact-handle observation and lifetime probes ----------------------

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
  napiTable().napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  const std::shared_ptr<Session> session = sessionFromValue(env, argv[0]);
  if (!session) {
    return throwTypeError(env, "testSeamClearFault(session) expected");
  }
  std::lock_guard<std::mutex> lock(session->mutex);
  session->fault.clear();
  return undefinedValue(env);
}

// Calls to the event function made after its reference ended, process-wide.
napi_value jsTestSeamLifetimeViolations(napi_env env, napi_callback_info) {
  return numberValue(env, static_cast<double>(g_lifetimeViolations.load()));
}

// Reproduces what an environment's teardown does to a session's event
// function. A session created with the 'environment-closing' fault has two
// extra references: the first is aborted (the function starts closing while
// the observers still hold references, and is then freed by its finalizer);
// the probe calls through the second, so its first call returns napi_closing
// (consuming it) and its second call is never made. The observers must then
// end without calling or releasing the function.
napi_value jsTestSeamSimulateEnvironmentClosing(napi_env env,
                                                napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1] = {nullptr};
  napiTable().napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  const std::shared_ptr<Session> session = sessionFromValue(env, argv[0]);
  if (!session) {
    return throwTypeError(env, "testSeamSimulateEnvironmentClosing(session)");
  }
  Observation& o = *session->observation;
  const char* first = "not-run";
  const char* second = "not-run";
  {
    std::lock_guard<std::mutex> lock(o.mutex);
    if (!o.finalized && o.phantomReferences == 2) {
      o.phantomReferences = 0;
      // Phantom one starts the closing, as an environment cleanup hook does,
      // while the observers (and phantom two) still hold references.
      napiTable().napi_release_threadsafe_function(o.events, napi_tsfn_abort);
      // The probe holds phantom two and calls only through it.
      bool holds = true;
      ++o.references;
      bool called = false;
      const napi_status status = postWakeLocked(o, holds, called);
      first = !called ? "skipped"
                      : status == napi_closing ? "closing" : "other";
      const napi_status again = postWakeLocked(o, holds, called);
      second = !called ? "skipped"
                       : again == napi_closing ? "closing" : "other";
      if (holds) {
        // Not consumed (unexpected): release it like any holder.
        releaseReferenceLocked(o, holds);
      }
    }
  }
  napi_value out = nullptr;
  napiTable().napi_create_object(env, &out);
  setProperty(env, out, "first", stringValue(env, first));
  setProperty(env, out, "second", stringValue(env, second));
  return out;
}

// Aggregate facts about retained unpublished sessions (never a handle):
// how many, whether every exact tracker has exited, whether every outer Job
// is still held.
// E6-QW-B5: `outerOnly` counts retained outer Jobs without a returned
// process; `allTrackersExited` covers only the entries that have a tracker.
napi_value jsTestSeamUnpublishedFacts(napi_env env, napi_callback_info) {
  size_t retained = 0;
  size_t outerOnly = 0;
  bool allExited = true;
  bool allJobsHeld = true;
  {
    std::lock_guard<std::mutex> lock(g_unpublishedMutex);
    for (Session* session = g_retainedHead; session != nullptr;
         session = session->nextRetained) {
      std::lock_guard<std::mutex> sessionLock(session->mutex);
      ++retained;
      if (session->outerOnly) {
        ++outerOnly;
      } else {
        allExited = allExited && session->process != nullptr &&
                    WaitForSingleObject(session->process, 0) == WAIT_OBJECT_0;
      }
      allJobsHeld = allJobsHeld && session->job != nullptr;
    }
  }
  napi_value out = nullptr;
  napiTable().napi_create_object(env, &out);
  setProperty(env, out, "retained",
              numberValue(env, static_cast<double>(retained)));
  setProperty(env, out, "outerOnly",
              numberValue(env, static_cast<double>(outerOnly)));
  setProperty(env, out, "allTrackersExited", boolValue(env, allExited));
  setProperty(env, out, "allJobsHeld", boolValue(env, allJobsHeld));
  return out;
}

// CreateProcessW calls made by this adapter so far (process-wide).
napi_value jsTestSeamCreateAttempts(napi_env env, napi_callback_info) {
  return numberValue(env, static_cast<double>(g_seamCreateAttempts.load()));
}

// This owner's P1 observation as labels only: `profile` ('job-free',
// 'nested', or 'unknown') and `decision` ('admissible' or the refusal stage).
napi_value jsTestSeamOwnerPolicy(napi_env env, napi_callback_info) {
  OwnerProfileKind profile = OwnerProfileKind::JobFree;
  const char* refusal =
      observeOwnerPolicy(std::wstring(), Checkpoint::Admission, profile);
  BOOL inAnyJob = FALSE;
  const bool known =
      IsProcessInJob(GetCurrentProcess(), nullptr, &inAnyJob) != FALSE;
  napi_value out = nullptr;
  napiTable().napi_create_object(env, &out);
  setProperty(env, out, "profile",
              stringValue(env, !known           ? "unknown"
                               : inAnyJob != FALSE ? "nested"
                                                   : "job-free"));
  setProperty(env, out, "decision",
              stringValue(env, refusal != nullptr ? refusal : "admissible"));
  return out;
}

// Compares the outer Job's complete process id set with the given exact,
// live processes (testSeamOpenExact externals). Booleans and counts only:
// `outerCount`, `given`, `allLive`, `setEqual` (the outer list was complete
// and equals exactly the given identities).
napi_value jsTestSeamOuterSetMatches(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2] = {nullptr, nullptr};
  napiTable().napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  const std::shared_ptr<Session> session = sessionFromValue(env, argv[0]);
  bool isArray = false;
  uint32_t given = 0;
  if (!session || argc < 2 ||
      napiTable().napi_is_array(env, argv[1], &isArray) != napi_ok ||
      !isArray ||
      napiTable().napi_get_array_length(env, argv[1], &given) != napi_ok ||
      given > 64) {
    return throwTypeError(env, "testSeamOuterSetMatches(session, exact[])");
  }
  DWORD givenIds[64] = {};
  bool allLive = true;
  for (uint32_t i = 0; i < given; ++i) {
    napi_value element = nullptr;
    void* data = nullptr;
    if (napiTable().napi_get_element(env, argv[1], i, &element) != napi_ok ||
        !typeOf(env, element, napi_external) ||
        napiTable().napi_get_value_external(env, element, &data) != napi_ok ||
        data == nullptr) {
      return throwTypeError(env, "testSeamOuterSetMatches(session, exact[])");
    }
    const HANDLE handle = static_cast<ExactProcess*>(data)->handle;
    givenIds[i] = GetProcessId(handle);
    allLive = allLive && givenIds[i] != 0 &&
              WaitForSingleObject(handle, 0) == WAIT_TIMEOUT;
  }
  struct {
    DWORD assigned;
    DWORD listed;
    ULONG_PTR ids[64];
  } list{};
  bool complete = false;
  {
    std::lock_guard<std::mutex> lock(session->mutex);
    complete = session->job != nullptr &&
               QueryInformationJobObject(session->job,
                                         JobObjectBasicProcessIdList, &list,
                                         sizeof(list), nullptr) != FALSE &&
               list.assigned == list.listed;
  }
  bool setEqual = complete && list.listed == given;
  for (uint32_t i = 0; setEqual && i < given; ++i) {
    bool found = false;
    for (DWORD j = 0; j < list.listed && !found; ++j) {
      found = static_cast<DWORD>(list.ids[j]) == givenIds[i];
    }
    for (uint32_t k = 0; k < i && found; ++k) {
      found = givenIds[k] != givenIds[i];  // distinct identities only
    }
    setEqual = found;
  }
  napi_value out = nullptr;
  napiTable().napi_create_object(env, &out);
  setProperty(env, out, "outerCount",
              numberValue(env, complete ? static_cast<double>(list.listed) : -1));
  setProperty(env, out, "given", numberValue(env, given));
  setProperty(env, out, "allLive", boolValue(env, allLive));
  setProperty(env, out, "setEqual", boolValue(env, setEqual && allLive));
  return out;
}

// How many times the Node-API table was resolved in this process (one).
napi_value jsTestSeamNapiResolutions(napi_env env, napi_callback_info) {
  return numberValue(env, static_cast<double>(g_napiResolutions.load()));
}

napi_value jsTestSeamReleaseUnpublishedHold(napi_env env, napi_callback_info) {
  g_seamUnpublishedHold.store(false);
  return undefinedValue(env);
}

// Opens a process by pid and reports its creation time; pid plus creation
// time is the exact identity the test compares across processes.
napi_value jsTestSeamOpenExact(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1] = {nullptr};
  napiTable().napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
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
  napiTable().napi_create_object(env, &out);
  setProperty(env, out, "creationTime",
              stringValue(env, std::to_string(created).c_str()));
  napi_value handleValue = nullptr;
  napiTable().napi_create_external(env, exact.release(), finalizeExactProcess, nullptr,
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
  napiTable().napi_resolve_deferred(env, work->deferred, boolValue(env, work->exited));
  napiTable().napi_delete_async_work(env, work->work);
}

napi_value jsTestSeamWaitExact(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2] = {nullptr, nullptr};
  napiTable().napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  void* data = nullptr;
  uint32_t ms = 0;
  if (argc < 2 || !typeOf(env, argv[0], napi_external) ||
      napiTable().napi_get_value_external(env, argv[0], &data) != napi_ok ||
      data == nullptr || !readUint32(env, argv[1], ms) || ms > kMaxWaitMs) {
    return throwTypeError(env, "testSeamWaitExact(process, ms) expected");
  }
  auto work = std::make_unique<WaitExactWork>();
  work->ms = ms;
  DuplicateHandle(GetCurrentProcess(), static_cast<ExactProcess*>(data)->handle,
                  GetCurrentProcess(), &work->handle, SYNCHRONIZE, FALSE, 0);
  napi_value promise = nullptr;
  if (napiTable().napi_create_promise(env, &work->deferred, &promise) != napi_ok ||
      napiTable().napi_create_async_work(env, nullptr,
                                  stringValue(env, "lvkTestSeamWaitExact"),
                                  executeWaitExact, completeWaitExact,
                                  work.get(), &work->work) != napi_ok ||
      napiTable().napi_queue_async_work(env, work->work) != napi_ok) {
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
  napiTable().napi_create_function(env, name, kAutoLength, callback, nullptr, &fn);
  setProperty(env, exports, name, fn);
}

}  // namespace

extern "C" __declspec(dllexport) int32_t LVK_NAPI_CDECL
node_api_module_get_api_version_v1() {
  return LVK_NODE_API_MODULE_VERSION;
}

extern "C" __declspec(dllexport) napi_value LVK_NAPI_CDECL
napi_register_module_v1(napi_env env, napi_value exports) {
  if (!napiTableComplete()) {
    // Without the host's Node-API nothing can be exported; the loader sees
    // an empty module and reports the adapter unavailable.
    return nullptr;
  }
  setProperty(env, exports, "flavor",
              stringValue(env, LVK_WINDOWS_JOB_OWNER_TEST_SEAM ? "test-seam"
                                                               : "production"));
  setProperty(env, exports, "outputBufferCapacity",
              numberValue(env, static_cast<double>(kOutputBufferBytes)));
  exportFunction(env, exports, "ownerProfile", jsOwnerProfile);
  exportFunction(env, exports, "createSession", jsCreateSession);
  exportFunction(env, exports, "resume", jsResume);
  exportFunction(env, exports, "terminateTracker", jsTerminateTracker);
  exportFunction(env, exports, "terminateJob", jsTerminateJob);
  exportFunction(env, exports, "confirmEnd", jsConfirmEnd);
  exportFunction(env, exports, "readOutput", jsReadOutput);
  exportFunction(env, exports, "retireOutput", jsRetireOutput);
  exportFunction(env, exports, "sweepUnpublished", jsSweepUnpublished);
  exportFunction(env, exports, "abandonSession", jsAbandonSession);
  exportFunction(env, exports, "inspect", jsInspect);
#if LVK_WINDOWS_JOB_OWNER_TEST_SEAM
  exportFunction(env, exports, "testSeamClearFault", jsTestSeamClearFault);
  exportFunction(env, exports, "testSeamLifetimeViolations",
                 jsTestSeamLifetimeViolations);
  exportFunction(env, exports, "testSeamSimulateEnvironmentClosing",
                 jsTestSeamSimulateEnvironmentClosing);
  exportFunction(env, exports, "testSeamNapiResolutions",
                 jsTestSeamNapiResolutions);
  exportFunction(env, exports, "testSeamUnpublishedFacts",
                 jsTestSeamUnpublishedFacts);
  exportFunction(env, exports, "testSeamReleaseUnpublishedHold",
                 jsTestSeamReleaseUnpublishedHold);
  exportFunction(env, exports, "testSeamOpenExact", jsTestSeamOpenExact);
  exportFunction(env, exports, "testSeamWaitExact", jsTestSeamWaitExact);
  exportFunction(env, exports, "testSeamCreateAttempts",
                 jsTestSeamCreateAttempts);
  exportFunction(env, exports, "testSeamOwnerPolicy", jsTestSeamOwnerPolicy);
  exportFunction(env, exports, "testSeamOuterSetMatches",
                 jsTestSeamOuterSetMatches);
#endif
  return exports;
}
