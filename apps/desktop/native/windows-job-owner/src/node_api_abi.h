// v0.16.0 Phase E / E6-QW-B3 (AL-0): the minimal Node-API C ABI subset used
// by the Electron Windows external Job owner adapter.
//
// Node-API is an ABI-stable C interface (https://nodejs.org/api/n-api.html).
// The adapter declares only the functions and types it calls, with the
// documented signatures, and resolves every function at load time from the
// host executable (node.exe or electron.exe export them). This keeps the
// build on the existing local MSVC/CMake toolchain without downloading Node
// headers or an import library and without adding a dependency.

#pragma once

#include <cstddef>
#include <cstdint>

extern "C" {

typedef struct napi_env__* napi_env;
typedef struct napi_value__* napi_value;
typedef struct napi_ref__* napi_ref;
typedef struct napi_callback_info__* napi_callback_info;
typedef struct napi_deferred__* napi_deferred;
typedef struct napi_async_work__* napi_async_work;
typedef struct napi_threadsafe_function__* napi_threadsafe_function;

typedef enum {
  napi_ok = 0,
  napi_closing = 16,
} napi_status_known;
typedef int napi_status;

typedef enum {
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

typedef enum {
  napi_tsfn_nonblocking,
  napi_tsfn_blocking,
} napi_threadsafe_function_call_mode;

typedef enum {
  napi_tsfn_release,
  napi_tsfn_abort,
} napi_threadsafe_function_release_mode;

typedef napi_value (*napi_callback)(napi_env env, napi_callback_info info);
typedef void (*napi_finalize)(napi_env env, void* finalize_data,
                              void* finalize_hint);
typedef void (*napi_async_execute_callback)(napi_env env, void* data);
typedef void (*napi_async_complete_callback)(napi_env env, napi_status status,
                                             void* data);
typedef void (*napi_threadsafe_function_call_js)(napi_env env,
                                                 napi_value js_callback,
                                                 void* context, void* data);

}  // extern "C"

// The resolved function table. Each entry has the exact documented
// Node-API signature of the function named in LVK_NAPI_FUNCTIONS.
#define LVK_NAPI_FUNCTIONS(X)                                                  \
  X(napi_create_function,                                                      \
    napi_status (*)(napi_env, const char*, size_t, napi_callback, void*,       \
                    napi_value*))                                              \
  X(napi_set_named_property,                                                   \
    napi_status (*)(napi_env, napi_value, const char*, napi_value))            \
  X(napi_get_named_property,                                                   \
    napi_status (*)(napi_env, napi_value, const char*, napi_value*))           \
  X(napi_has_named_property,                                                   \
    napi_status (*)(napi_env, napi_value, const char*, bool*))                 \
  X(napi_get_cb_info, napi_status (*)(napi_env, napi_callback_info, size_t*,   \
                                      napi_value*, napi_value*, void**))       \
  X(napi_create_object, napi_status (*)(napi_env, napi_value*))                \
  X(napi_create_string_utf8,                                                   \
    napi_status (*)(napi_env, const char*, size_t, napi_value*))               \
  X(napi_get_value_string_utf16,                                               \
    napi_status (*)(napi_env, napi_value, char16_t*, size_t, size_t*))         \
  X(napi_create_uint32, napi_status (*)(napi_env, uint32_t, napi_value*))      \
  X(napi_create_double, napi_status (*)(napi_env, double, napi_value*))        \
  X(napi_get_value_uint32, napi_status (*)(napi_env, napi_value, uint32_t*))   \
  X(napi_get_boolean, napi_status (*)(napi_env, bool, napi_value*))            \
  X(napi_get_value_bool, napi_status (*)(napi_env, napi_value, bool*))         \
  X(napi_get_undefined, napi_status (*)(napi_env, napi_value*))                \
  X(napi_get_null, napi_status (*)(napi_env, napi_value*))                     \
  X(napi_typeof, napi_status (*)(napi_env, napi_value, napi_valuetype*))       \
  X(napi_is_array, napi_status (*)(napi_env, napi_value, bool*))               \
  X(napi_get_array_length, napi_status (*)(napi_env, napi_value, uint32_t*))   \
  X(napi_get_element,                                                          \
    napi_status (*)(napi_env, napi_value, uint32_t, napi_value*))              \
  X(napi_create_external, napi_status (*)(napi_env, void*, napi_finalize,      \
                                          void*, napi_value*))                 \
  X(napi_get_value_external, napi_status (*)(napi_env, napi_value, void**))    \
  X(napi_throw_error, napi_status (*)(napi_env, const char*, const char*))     \
  X(napi_create_promise,                                                       \
    napi_status (*)(napi_env, napi_deferred*, napi_value*))                    \
  X(napi_resolve_deferred,                                                     \
    napi_status (*)(napi_env, napi_deferred, napi_value))                      \
  X(napi_create_async_work,                                                    \
    napi_status (*)(napi_env, napi_value, napi_value,                          \
                    napi_async_execute_callback, napi_async_complete_callback, \
                    void*, napi_async_work*))                                  \
  X(napi_queue_async_work, napi_status (*)(napi_env, napi_async_work))         \
  X(napi_delete_async_work, napi_status (*)(napi_env, napi_async_work))        \
  X(napi_create_threadsafe_function,                                           \
    napi_status (*)(napi_env, napi_value, napi_value, napi_value, size_t,      \
                    size_t, void*, napi_finalize, void*,                       \
                    napi_threadsafe_function_call_js,                          \
                    napi_threadsafe_function*))                                \
  X(napi_call_threadsafe_function,                                             \
    napi_status (*)(napi_threadsafe_function, void*,                           \
                    napi_threadsafe_function_call_mode))                       \
  X(napi_acquire_threadsafe_function,                                          \
    napi_status (*)(napi_threadsafe_function))                                 \
  X(napi_release_threadsafe_function,                                          \
    napi_status (*)(napi_threadsafe_function,                                  \
                    napi_threadsafe_function_release_mode))                    \
  X(napi_create_buffer_copy, napi_status (*)(napi_env, size_t, const void*,    \
                                             void**, napi_value*))             \
  X(napi_call_function, napi_status (*)(napi_env, napi_value, napi_value,      \
                                        size_t, const napi_value*,             \
                                        napi_value*))                          \
  X(napi_create_reference,                                                     \
    napi_status (*)(napi_env, napi_value, uint32_t, napi_ref*))                \
  X(napi_delete_reference, napi_status (*)(napi_env, napi_ref))
