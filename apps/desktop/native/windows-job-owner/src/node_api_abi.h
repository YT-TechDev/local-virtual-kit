// v0.16.0 Phase E / E6-QW-B3 (AL-0): the minimal Node-API C ABI subset used
// by the Electron Windows external Job owner adapter.
//
// Node-API is an ABI-stable C interface (https://nodejs.org/api/n-api.html).
// The adapter declares only the functions and types it calls, with the
// documented signatures, and resolves every function at load time from the
// host executable (node.exe or electron.exe export them). This keeps the
// build on the existing local MSVC/CMake toolchain without downloading Node
// headers or an import library and without adding a dependency.
//
// E6-QW-B3-R1: every declaration here is verified against the official
// headers by src/node_api_abi_check.cpp (exact function types after mapping
// the opaque types, enum values and sizes, calling convention, and
// NAPI_VERSION 8 availability). See the CMake option
// LVK_NODE_API_HEADERS_DIR and docs/TRACKING_SPEC.md section 20.9.
//
// The check places the declarations in its own namespace through
// LVK_NODE_API_ABI_NAMESPACE_BEGIN/END; this header declares no functions.

#pragma once

#include <cstddef>
#include <cstdint>

// Node-API functions are __cdecl (NAPI_CDECL). x64 has one calling
// convention; the keyword documents and, on other targets, enforces it.
#define LVK_NAPI_CDECL __cdecl

// The module API version the adapter reports and is checked against.
#define LVK_NODE_API_MODULE_VERSION 8

#ifndef LVK_NODE_API_ABI_NAMESPACE_BEGIN
#define LVK_NODE_API_ABI_NAMESPACE_BEGIN
#define LVK_NODE_API_ABI_NAMESPACE_END
#endif

LVK_NODE_API_ABI_NAMESPACE_BEGIN
extern "C" {

typedef struct napi_env__* napi_env;
typedef struct napi_value__* napi_value;
typedef struct napi_ref__* napi_ref;
typedef struct napi_callback_info__* napi_callback_info;
typedef struct napi_deferred__* napi_deferred;
typedef struct napi_async_work__* napi_async_work;
typedef struct napi_threadsafe_function__* napi_threadsafe_function;

// Only the status values the adapter distinguishes are named; the type has
// the official enum's size and underlying type.
typedef enum : int {
  napi_ok = 0,
  napi_closing = 16,
} napi_status;

typedef enum : int {
  napi_undefined,
  napi_null,
  napi_boolean,
  napi_number,
  napi_string,
  napi_symbol,
  napi_object,
  napi_function,
  napi_external,
  napi_bigint,
} napi_valuetype;

typedef enum : int {
  napi_tsfn_nonblocking,
  napi_tsfn_blocking,
} napi_threadsafe_function_call_mode;

typedef enum : int {
  napi_tsfn_release,
  napi_tsfn_abort,
} napi_threadsafe_function_release_mode;

typedef napi_value(LVK_NAPI_CDECL* napi_callback)(napi_env env,
                                                  napi_callback_info info);
typedef void(LVK_NAPI_CDECL* napi_finalize)(napi_env env, void* finalize_data,
                                            void* finalize_hint);
typedef void(LVK_NAPI_CDECL* napi_async_execute_callback)(napi_env env,
                                                          void* data);
typedef void(LVK_NAPI_CDECL* napi_async_complete_callback)(napi_env env,
                                                           napi_status status,
                                                           void* data);
typedef void(LVK_NAPI_CDECL* napi_threadsafe_function_call_js)(
    napi_env env, napi_value js_callback, void* context, void* data);

// The two module entry points the adapter exports.
typedef napi_value(LVK_NAPI_CDECL* lvk_napi_register_module)(napi_env env,
                                                              napi_value exports);
typedef int32_t(LVK_NAPI_CDECL* lvk_napi_module_api_version)();

}  // extern "C"
LVK_NODE_API_ABI_NAMESPACE_END

// The resolved function table. Each entry has the exact documented
// Node-API signature of the function named in LVK_NAPI_FUNCTIONS.
#define LVK_NAPI_FUNCTIONS(X)                                                  \
  X(napi_create_function,                                                      \
    napi_status(LVK_NAPI_CDECL*)(napi_env, const char*, size_t, napi_callback, \
                                 void*, napi_value*))                          \
  X(napi_set_named_property,                                                   \
    napi_status(LVK_NAPI_CDECL*)(napi_env, napi_value, const char*,            \
                                 napi_value))                                  \
  X(napi_get_named_property,                                                   \
    napi_status(LVK_NAPI_CDECL*)(napi_env, napi_value, const char*,            \
                                 napi_value*))                                 \
  X(napi_has_named_property,                                                   \
    napi_status(LVK_NAPI_CDECL*)(napi_env, napi_value, const char*, bool*))    \
  X(napi_get_cb_info,                                                          \
    napi_status(LVK_NAPI_CDECL*)(napi_env, napi_callback_info, size_t*,        \
                                 napi_value*, napi_value*, void**))            \
  X(napi_create_object, napi_status(LVK_NAPI_CDECL*)(napi_env, napi_value*))   \
  X(napi_create_string_utf8,                                                   \
    napi_status(LVK_NAPI_CDECL*)(napi_env, const char*, size_t, napi_value*))  \
  X(napi_get_value_string_utf16,                                               \
    napi_status(LVK_NAPI_CDECL*)(napi_env, napi_value, char16_t*, size_t,      \
                                 size_t*))                                     \
  X(napi_create_uint32,                                                        \
    napi_status(LVK_NAPI_CDECL*)(napi_env, uint32_t, napi_value*))             \
  X(napi_create_double,                                                        \
    napi_status(LVK_NAPI_CDECL*)(napi_env, double, napi_value*))               \
  X(napi_get_value_uint32,                                                     \
    napi_status(LVK_NAPI_CDECL*)(napi_env, napi_value, uint32_t*))             \
  X(napi_get_boolean,                                                          \
    napi_status(LVK_NAPI_CDECL*)(napi_env, bool, napi_value*))                 \
  X(napi_get_value_bool,                                                       \
    napi_status(LVK_NAPI_CDECL*)(napi_env, napi_value, bool*))                 \
  X(napi_get_undefined, napi_status(LVK_NAPI_CDECL*)(napi_env, napi_value*))   \
  X(napi_get_null, napi_status(LVK_NAPI_CDECL*)(napi_env, napi_value*))        \
  X(napi_typeof,                                                               \
    napi_status(LVK_NAPI_CDECL*)(napi_env, napi_value, napi_valuetype*))       \
  X(napi_is_array, napi_status(LVK_NAPI_CDECL*)(napi_env, napi_value, bool*))  \
  X(napi_get_array_length,                                                     \
    napi_status(LVK_NAPI_CDECL*)(napi_env, napi_value, uint32_t*))             \
  X(napi_get_element,                                                          \
    napi_status(LVK_NAPI_CDECL*)(napi_env, napi_value, uint32_t, napi_value*)) \
  X(napi_create_external,                                                      \
    napi_status(LVK_NAPI_CDECL*)(napi_env, void*, napi_finalize, void*,        \
                                 napi_value*))                                 \
  X(napi_get_value_external,                                                   \
    napi_status(LVK_NAPI_CDECL*)(napi_env, napi_value, void**))                \
  X(napi_throw_error,                                                          \
    napi_status(LVK_NAPI_CDECL*)(napi_env, const char*, const char*))          \
  X(napi_create_promise,                                                       \
    napi_status(LVK_NAPI_CDECL*)(napi_env, napi_deferred*, napi_value*))       \
  X(napi_resolve_deferred,                                                     \
    napi_status(LVK_NAPI_CDECL*)(napi_env, napi_deferred, napi_value))         \
  X(napi_create_async_work,                                                    \
    napi_status(LVK_NAPI_CDECL*)(napi_env, napi_value, napi_value,             \
                                 napi_async_execute_callback,                  \
                                 napi_async_complete_callback, void*,          \
                                 napi_async_work*))                            \
  X(napi_queue_async_work,                                                     \
    napi_status(LVK_NAPI_CDECL*)(napi_env, napi_async_work))                   \
  X(napi_delete_async_work,                                                    \
    napi_status(LVK_NAPI_CDECL*)(napi_env, napi_async_work))                   \
  X(napi_create_threadsafe_function,                                           \
    napi_status(LVK_NAPI_CDECL*)(                                              \
        napi_env, napi_value, napi_value, napi_value, size_t, size_t, void*,   \
        napi_finalize, void*, napi_threadsafe_function_call_js,                \
        napi_threadsafe_function*))                                            \
  X(napi_call_threadsafe_function,                                             \
    napi_status(LVK_NAPI_CDECL*)(napi_threadsafe_function, void*,              \
                                 napi_threadsafe_function_call_mode))          \
  X(napi_release_threadsafe_function,                                          \
    napi_status(LVK_NAPI_CDECL*)(napi_threadsafe_function,                     \
                                 napi_threadsafe_function_release_mode))       \
  X(napi_create_buffer_copy,                                                   \
    napi_status(LVK_NAPI_CDECL*)(napi_env, size_t, const void*, void**,        \
                                 napi_value*))                                 \
  X(napi_call_function,                                                        \
    napi_status(LVK_NAPI_CDECL*)(napi_env, napi_value, napi_value, size_t,     \
                                 const napi_value*, napi_value*))
