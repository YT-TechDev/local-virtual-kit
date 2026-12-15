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
#   lvk_host_job_fixture             E6-QW-B5 qualification only: a
#                                    disposable supervisor that creates
#                                    private laboratory Host Jobs and places a
#                                    test owner and peers in them at creation;
#                                    never shipped, never part of the adapter
#                                    (E6-QW-B6: also the --escapee
#                                    adversarial descendant role)
#   lvk_job_self_probe               E6-QW-B6 qualification only: read-only
#                                    probe of the caller's own immediate Job
#
# No Node.js headers, import library, download, or third-party dependency:
# the Node-API C ABI subset is declared in src/node_api_abi.h and resolved
# from the host executable at load time.
#
# ABI verification (E6-QW-B3-R1, optional, never part of the shipped build):
# configure with -DLVK_NODE_API_HEADERS_DIR=<official headers>/include/node
# (an official Node.js or Electron headers tarball, checked against its
# SHASUMS256.txt) and build lvk_node_api_abi_check; src/node_api_abi_check.cpp
# static_asserts every declaration against the official headers.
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

add_executable(lvk_host_job_fixture fixtures/host_job_fixture.cpp)
set_target_properties(lvk_host_job_fixture PROPERTIES
  MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")
target_compile_definitions(lvk_host_job_fixture PRIVATE
  UNICODE _UNICODE WIN32_LEAN_AND_MEAN NOMINMAX _WIN32_WINNT=0x0A00)
if(MSVC)
  target_compile_options(lvk_host_job_fixture PRIVATE
    /W4 /WX /permissive- /utf-8 /EHsc)
endif()

# E6-QW-B6 qualification only: a read-only Node-API probe of the calling
# process's own immediate Job, loaded by the Host Job compatibility checker's
# laboratory owner role; never shipped, never loaded by the application.
add_library(lvk_job_self_probe SHARED fixtures/job_self_probe.cpp)
set_target_properties(lvk_job_self_probe PROPERTIES
  PREFIX ""
  SUFFIX ".node"
  MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")
target_compile_definitions(lvk_job_self_probe PRIVATE
  UNICODE _UNICODE WIN32_LEAN_AND_MEAN NOMINMAX _WIN32_WINNT=0x0A00)
if(MSVC)
  target_compile_options(lvk_job_self_probe PRIVATE
    /W4 /WX /permissive- /utf-8 /EHsc)
endif()

set(LVK_NODE_API_HEADERS_DIR "" CACHE PATH
  "Official Node-API headers (include/node) to verify src/node_api_abi.h against; empty skips the check")
if(LVK_NODE_API_HEADERS_DIR)
  if(NOT EXISTS "${LVK_NODE_API_HEADERS_DIR}/node_api.h")
    message(FATAL_ERROR "LVK_NODE_API_HEADERS_DIR has no node_api.h")
  endif()
  add_library(lvk_node_api_abi_check OBJECT src/node_api_abi_check.cpp)
  target_include_directories(lvk_node_api_abi_check PRIVATE
    "${LVK_NODE_API_HEADERS_DIR}")
  if(MSVC)
    target_compile_options(lvk_node_api_abi_check PRIVATE
      /W4 /WX /permissive- /utf-8 /EHsc)
  endif()
endif()
