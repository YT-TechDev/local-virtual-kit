# v0.16.0 Phase E / E6-QW-B3 (AL-0): Electron main-process Windows external
# per-session Job owner (Node-API adapter).
#
#   cmake -S apps/desktop/native/windows-job-owner -B apps/desktop/native/windows-job-owner/build
#   cmake --build apps/desktop/native/windows-job-owner/build --config Release
#
# Targets:
#   lvk_windows_job_owner            production adapter (no test seam)
#   lvk_windows_job_owner_test_seam  the same source with
#                                    LVK_WINDOWS_JOB_OWNER_TEST_SEAM=1 for
#                                    synthetic-fixture qualification only
#
# No Node.js headers, import library, download, or third-party dependency:
# the Node-API C ABI subset is declared in src/node_api_abi.h and resolved
# from the host executable at load time.
cmake_minimum_required(VERSION 3.20)
project(lvk_windows_job_owner LANGUAGES CXX)

if(NOT WIN32)
  message(FATAL_ERROR "lvk_windows_job_owner is Windows-only")
endif()

if(NOT CMAKE_SIZEOF_VOID_P EQUAL 8)
  message(FATAL_ERROR "lvk_windows_job_owner requires an x64 build")
endif()

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

function(lvk_add_windows_job_owner target)
  add_library(${target} SHARED src/windows_job_owner.cpp)
  set_target_properties(${target} PROPERTIES
    PREFIX ""
    SUFFIX ".node"
    MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")
  target_compile_definitions(${target} PRIVATE
    UNICODE _UNICODE WIN32_LEAN_AND_MEAN NOMINMAX _WIN32_WINNT=0x0A00)
  if(MSVC)
    target_compile_options(${target} PRIVATE /W4 /WX /permissive- /utf-8 /EHsc)
  endif()
endfunction()

lvk_add_windows_job_owner(lvk_windows_job_owner)
lvk_add_windows_job_owner(lvk_windows_job_owner_test_seam)
target_compile_definitions(lvk_windows_job_owner_test_seam PRIVATE
  LVK_WINDOWS_JOB_OWNER_TEST_SEAM=1)
