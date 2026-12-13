// v0.16.0 Phase E / E6-QW-B3-R1: compile-time verification of
// src/node_api_abi.h against the official Node-API headers.
//
// Built only when CMake is configured with LVK_NODE_API_HEADERS_DIR pointing
// at an official `include/node` directory (Node.js or Electron headers
// tarball; see docs/TRACKING_SPEC.md section 20.9). It is an object library
// that never links or ships; its static_asserts fail the build on any
// difference in
//   - a declared function's exact type (return, parameters, constness, and
//     the __cdecl calling convention), after mapping the adapter's opaque
//     handle types and enums to the official ones;
//   - the size, underlying type, or value of every enum constant it uses;
//   - the two exported entry points' types and symbol version;
//   - API version availability: NAPI_VERSION is pinned to the adapter's
//     module API version, so a function the headers declare only for a later
//     (or experimental) version does not compile.

#if !defined(_M_X64)
#error "the adapter ABI is verified for x64 only"
#endif

#include <cstddef>
#include <cstdint>
#include <type_traits>

#define LVK_NODE_API_ABI_NAMESPACE_BEGIN namespace lvk_abi {
#define LVK_NODE_API_ABI_NAMESPACE_END }
#include "node_api_abi.h"

#if defined(NAPI_EXPERIMENTAL)
#error "the adapter must not depend on experimental Node-API"
#endif
#define NAPI_VERSION LVK_NODE_API_MODULE_VERSION
#include <js_native_api.h>
#include <node_api.h>

namespace lvk_abi {
#define LVK_DECLARE_FN_TYPE(name, type) using LvkFn_##name = type;
LVK_NAPI_FUNCTIONS(LVK_DECLARE_FN_TYPE)
#undef LVK_DECLARE_FN_TYPE
}  // namespace lvk_abi

namespace {

template <typename T>
struct ToOfficial {
  using type = T;
};
template <typename T>
struct ToOfficial<T*> {
  using type = typename ToOfficial<T>::type*;
};
template <typename T>
struct ToOfficial<const T> {
  using type = const typename ToOfficial<T>::type;
};
template <typename R, typename... A>
struct ToOfficial<R __cdecl(A...)> {
  using type =
      typename ToOfficial<R>::type __cdecl(typename ToOfficial<A>::type...);
};

#define LVK_MAP(from, to)   \
  template <>               \
  struct ToOfficial<from> { \
    using type = to;        \
  };
LVK_MAP(lvk_abi::napi_env__, ::napi_env__)
LVK_MAP(lvk_abi::napi_value__, ::napi_value__)
LVK_MAP(lvk_abi::napi_ref__, ::napi_ref__)
LVK_MAP(lvk_abi::napi_callback_info__, ::napi_callback_info__)
LVK_MAP(lvk_abi::napi_deferred__, ::napi_deferred__)
LVK_MAP(lvk_abi::napi_async_work__, ::napi_async_work__)
LVK_MAP(lvk_abi::napi_threadsafe_function__, ::napi_threadsafe_function__)
LVK_MAP(lvk_abi::napi_status, ::napi_status)
LVK_MAP(lvk_abi::napi_valuetype, ::napi_valuetype)
LVK_MAP(lvk_abi::napi_threadsafe_function_call_mode,
        ::napi_threadsafe_function_call_mode)
LVK_MAP(lvk_abi::napi_threadsafe_function_release_mode,
        ::napi_threadsafe_function_release_mode)
#undef LVK_MAP

// Compares pointed-to function types: a pointer's own type cannot carry the
// calling convention check through partial specialization ordering.
template <typename LvkPointer, typename OfficialPointer>
constexpr bool kSameFunction = std::is_same<
    typename ToOfficial<std::remove_pointer_t<LvkPointer>>::type,
    std::remove_pointer_t<OfficialPointer>>::value;

// Every function of the resolved table against the official declaration of
// the same name. A function missing at NAPI_VERSION 8 fails to compile here.
#define LVK_CHECK_FUNCTION(name, type)                                     \
  static_assert(kSameFunction<lvk_abi::LvkFn_##name, decltype(&::name)>, \
                #name " differs from the official Node-API declaration");
LVK_NAPI_FUNCTIONS(LVK_CHECK_FUNCTION)
#undef LVK_CHECK_FUNCTION

// Callback types the adapter implements.
static_assert(kSameFunction<lvk_abi::napi_callback, ::napi_callback>,
              "napi_callback");
static_assert(kSameFunction<lvk_abi::napi_finalize, ::napi_finalize>,
              "napi_finalize");
static_assert(kSameFunction<lvk_abi::napi_async_execute_callback,
                            ::napi_async_execute_callback>,
              "napi_async_execute_callback");
static_assert(kSameFunction<lvk_abi::napi_async_complete_callback,
                            ::napi_async_complete_callback>,
              "napi_async_complete_callback");
static_assert(kSameFunction<lvk_abi::napi_threadsafe_function_call_js,
                            ::napi_threadsafe_function_call_js>,
              "napi_threadsafe_function_call_js");

// The exported entry points: napi_register_module_v1 and
// node_api_module_get_api_version_v1.
static_assert(kSameFunction<lvk_abi::lvk_napi_register_module,
                            ::napi_addon_register_func>,
              "napi_register_module_v1 type");
static_assert(kSameFunction<lvk_abi::lvk_napi_module_api_version,
                            ::node_api_addon_get_api_version_func>,
              "node_api_module_get_api_version_v1 type");
static_assert(NAPI_MODULE_VERSION == 1,
              "the entry points are the *_v1 symbols the adapter exports");
static_assert(NAPI_VERSION == 8, "module API version 8");

// Enums: size, underlying type, and every constant the adapter uses.
template <typename Lvk, typename Official>
constexpr bool kSameEnumLayout =
    sizeof(Lvk) == sizeof(Official) &&
    std::is_same<std::underlying_type_t<Lvk>,
                 std::underlying_type_t<Official>>::value;
static_assert(kSameEnumLayout<lvk_abi::napi_status, ::napi_status>,
              "napi_status layout");
static_assert(kSameEnumLayout<lvk_abi::napi_valuetype, ::napi_valuetype>,
              "napi_valuetype layout");
static_assert(kSameEnumLayout<lvk_abi::napi_threadsafe_function_call_mode,
                              ::napi_threadsafe_function_call_mode>,
              "napi_threadsafe_function_call_mode layout");
static_assert(kSameEnumLayout<lvk_abi::napi_threadsafe_function_release_mode,
                              ::napi_threadsafe_function_release_mode>,
              "napi_threadsafe_function_release_mode layout");

#define LVK_SAME_VALUE(name)                             \
  static_assert(static_cast<long long>(lvk_abi::name) == \
                    static_cast<long long>(::name),      \
                #name " value");
LVK_SAME_VALUE(napi_ok)
LVK_SAME_VALUE(napi_closing)
LVK_SAME_VALUE(napi_undefined)
LVK_SAME_VALUE(napi_null)
LVK_SAME_VALUE(napi_boolean)
LVK_SAME_VALUE(napi_number)
LVK_SAME_VALUE(napi_string)
LVK_SAME_VALUE(napi_symbol)
LVK_SAME_VALUE(napi_object)
LVK_SAME_VALUE(napi_function)
LVK_SAME_VALUE(napi_external)
LVK_SAME_VALUE(napi_bigint)
LVK_SAME_VALUE(napi_tsfn_nonblocking)
LVK_SAME_VALUE(napi_tsfn_blocking)
LVK_SAME_VALUE(napi_tsfn_release)
LVK_SAME_VALUE(napi_tsfn_abort)
#undef LVK_SAME_VALUE

}  // namespace
