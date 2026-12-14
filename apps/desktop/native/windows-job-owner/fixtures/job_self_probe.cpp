// v0.16.0 Phase E / E6-QW-B6 (AL-0, qualification only): a Node-API probe
// that lets a laboratory owner role read its OWN immediate Job, so the Host
// Job compatibility checker can record the runtime's actual Job transition
// (for example libuv's self-assignment on the first ordinary child_process
// spawn) instead of assuming it.
//
//   self()            {known, inJob, limitsOk, flags, uiOk, ui, listComplete,
//                      listCount, selfInList}: QueryInformationJobObject(NULL)
//                      reads of the calling process's immediate Job only
//   inImmediate(pid)  0 = not in the immediate Job's complete process list,
//                      1 = in it, 2 = unknown (list unreadable or incomplete)
//
// Read-only: it never opens, configures, assigns, or terminates any Job and
// never touches another process. Process ids stay inside the caller. Built
// with the adapter, never shipped, never loaded by the application.

#ifndef _WIN32
#error "lvk_job_self_probe is Windows-only"
#endif

#include <windows.h>

#include <cstdint>
#include <vector>

#include "../src/node_api_abi.h"

namespace {

constexpr size_t kAutoLength = static_cast<size_t>(-1);  // NAPI_AUTO_LENGTH

template <typename T>
using ProbeFunction = T;

struct ProbeNapi {
#define LVK_PROBE_FIELD(name, type) ProbeFunction<type> name = nullptr;
  LVK_NAPI_FUNCTIONS(LVK_PROBE_FIELD)
#undef LVK_PROBE_FIELD
};

const ProbeNapi& api() {
  static const ProbeNapi table = [] {
    ProbeNapi t;
    const HMODULE host = GetModuleHandleW(nullptr);
    if (host != nullptr) {
#define LVK_PROBE_RESOLVE(name, type) \
  t.name = reinterpret_cast<type>(GetProcAddress(host, #name));
      LVK_NAPI_FUNCTIONS(LVK_PROBE_RESOLVE)
#undef LVK_PROBE_RESOLVE
    }
    return t;
  }();
  return table;
}

void setU32(napi_env env, napi_value object, const char* key, uint32_t v) {
  napi_value value = nullptr;
  api().napi_create_uint32(env, v, &value);
  api().napi_set_named_property(env, object, key, value);
}

void setBool(napi_env env, napi_value object, const char* key, bool v) {
  napi_value value = nullptr;
  api().napi_get_boolean(env, v, &value);
  api().napi_set_named_property(env, object, key, value);
}

// The complete process id list of the immediate Job; false when the read
// fails or is incomplete.
bool immediateList(std::vector<ULONG_PTR>& out) {
  constexpr size_t kCapacity = 4096;
  std::vector<unsigned char> buffer(sizeof(JOBOBJECT_BASIC_PROCESS_ID_LIST) +
                                    kCapacity * sizeof(ULONG_PTR));
  auto* list =
      reinterpret_cast<JOBOBJECT_BASIC_PROCESS_ID_LIST*>(buffer.data());
  if (QueryInformationJobObject(nullptr, JobObjectBasicProcessIdList, list,
                                static_cast<DWORD>(buffer.size()),
                                nullptr) == FALSE ||
      list->NumberOfProcessIdsInList != list->NumberOfAssignedProcesses) {
    return false;
  }
  out.assign(list->ProcessIdList,
             list->ProcessIdList + list->NumberOfProcessIdsInList);
  return true;
}

napi_value jsSelf(napi_env env, napi_callback_info) {
  napi_value out = nullptr;
  api().napi_create_object(env, &out);
  BOOL inJob = FALSE;
  const bool known =
      IsProcessInJob(GetCurrentProcess(), nullptr, &inJob) != FALSE;
  setBool(env, out, "known", known);
  setBool(env, out, "inJob", known && inJob != FALSE);
  if (!known || inJob == FALSE) {
    return out;
  }
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
  DWORD length = 0;
  const bool limitsOk =
      QueryInformationJobObject(nullptr, JobObjectExtendedLimitInformation,
                                &limits, sizeof(limits), &length) != FALSE &&
      length == sizeof(limits);
  setBool(env, out, "limitsOk", limitsOk);
  setU32(env, out, "flags",
         limitsOk ? limits.BasicLimitInformation.LimitFlags : 0);
  JOBOBJECT_BASIC_UI_RESTRICTIONS ui{};
  length = 0;
  const bool uiOk =
      QueryInformationJobObject(nullptr, JobObjectBasicUIRestrictions, &ui,
                                sizeof(ui), &length) != FALSE &&
      length == sizeof(ui);
  setBool(env, out, "uiOk", uiOk);
  setU32(env, out, "ui", uiOk ? ui.UIRestrictionsClass : 0);
  std::vector<ULONG_PTR> ids;
  const bool complete = immediateList(ids);
  bool selfIn = false;
  for (const ULONG_PTR id : ids) {
    selfIn = selfIn || id == GetCurrentProcessId();
  }
  setBool(env, out, "listComplete", complete);
  setU32(env, out, "listCount", static_cast<uint32_t>(ids.size()));
  setBool(env, out, "selfInList", selfIn);
  return out;
}

napi_value jsInImmediate(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1] = {nullptr};
  api().napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  uint32_t pid = 0;
  uint32_t verdict = 2;
  std::vector<ULONG_PTR> ids;
  if (argc == 1 &&
      api().napi_get_value_uint32(env, argv[0], &pid) == napi_ok &&
      immediateList(ids)) {
    verdict = 0;
    for (const ULONG_PTR id : ids) {
      verdict = id == pid ? 1 : verdict;
    }
  }
  napi_value out = nullptr;
  api().napi_create_uint32(env, verdict, &out);
  return out;
}

}  // namespace

extern "C" __declspec(dllexport) int32_t LVK_NAPI_CDECL
node_api_module_get_api_version_v1() {
  return LVK_NODE_API_MODULE_VERSION;
}

extern "C" __declspec(dllexport) napi_value LVK_NAPI_CDECL
napi_register_module_v1(napi_env env, napi_value exports) {
  const ProbeNapi& t = api();
  if (t.napi_create_function == nullptr || t.napi_set_named_property ==
                                               nullptr ||
      t.napi_create_object == nullptr || t.napi_create_uint32 == nullptr ||
      t.napi_get_boolean == nullptr || t.napi_get_cb_info == nullptr ||
      t.napi_get_value_uint32 == nullptr) {
    return nullptr;
  }
  napi_value fn = nullptr;
  t.napi_create_function(env, "self", kAutoLength, jsSelf, nullptr,
                         &fn);
  t.napi_set_named_property(env, exports, "self", fn);
  t.napi_create_function(env, "inImmediate", kAutoLength,
                         jsInImmediate, nullptr, &fn);
  t.napi_set_named_property(env, exports, "inImmediate", fn);
  return exports;
}
