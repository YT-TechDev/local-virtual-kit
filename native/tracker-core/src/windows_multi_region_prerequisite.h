#pragma once

// v0.16.0 Phase E / E6-QW-A (AL-0): the Windows runtime prerequisite predicate
// for multi-region containment (Phase C-R2 platform gates: Windows 10 /
// Windows Server 2016 or newer, the first releases with
// PROC_THREAD_ATTRIBUTE_JOB_LIST and nested Job Objects).
//
// The predicate is a pure function of one observation of the documented
// user-mode ntdll.dll!RtlGetVersion interface, resolved from the already
// loaded system module (never loaded by path, never a manifest-dependent API
// such as GetVersionEx, and never an environment, file, registry, or remote
// override). It does not branch on marketing names.
//
//   workstation (VER_NT_WORKSTATION)                minimum (10, 0, 10240)
//   server / domain controller (VER_NT_SERVER,
//                               VER_NT_DOMAIN_CONTROLLER) minimum (10, 0, 14393)
//
// Tuples are compared lexicographically. A missing API, a failed status, a
// non-NT platform, an unknown product type, a zero build, a build without the
// JOB_LIST SDK capability, or a version below the minimum is rejected.
//
// The prerequisite is evaluated only for a host that belongs to the compiled
// qualified-platform set (multiRegionQualificationForHost()); at AL-0 that set
// is empty, so production never evaluates it and the route stays denied.
// A met prerequisite is not containment evidence: Job Object preparation and
// the exact per-child IsProcessInJob verification are still required.

#include <cstdint>

namespace lvk::tracker {

struct WindowsVersionObservation {
  bool apiResolved = false;      // RtlGetVersion found in the loaded ntdll
  bool queried = false;          // the call was made
  std::int32_t status = -1;      // NTSTATUS returned (0 = STATUS_SUCCESS)
  std::uint32_t platformId = 0;  // dwPlatformId
  std::uint8_t productType = 0;  // wProductType
  std::uint32_t major = 0;
  std::uint32_t minor = 0;
  std::uint32_t build = 0;
};

enum class WindowsPrerequisiteVerdict : std::uint8_t {
  Met,
  NotWindowsBuild,         // compiled for a non-Windows target
  SdkCapabilityMissing,    // no PROC_THREAD_ATTRIBUTE_JOB_LIST in this SDK
  ApiUnavailable,          // RtlGetVersion not resolved
  QueryFailed,             // not queried, or a non-success status
  NotNtPlatform,           // dwPlatformId != VER_PLATFORM_WIN32_NT
  UnknownProductType,      // not workstation, server, or domain controller
  ZeroBuild,               // dwBuildNumber == 0
  BelowWorkstationMinimum, // workstation below (10, 0, 10240)
  BelowServerMinimum,      // server / DC below (10, 0, 14393)
};

const char* windowsPrerequisiteVerdictLabel(
    WindowsPrerequisiteVerdict verdict) noexcept;

// The documented constants (winnt.h), restated so the pure predicate builds
// and is testable on every host.
inline constexpr std::uint32_t kWindowsPlatformWin32Nt = 2;   // VER_PLATFORM_WIN32_NT
inline constexpr std::uint8_t kWindowsProductWorkstation = 1; // VER_NT_WORKSTATION
inline constexpr std::uint8_t kWindowsProductDomainController = 2;
inline constexpr std::uint8_t kWindowsProductServer = 3;      // VER_NT_SERVER

struct WindowsVersionTuple {
  std::uint32_t major;
  std::uint32_t minor;
  std::uint32_t build;
};
inline constexpr WindowsVersionTuple kWindowsWorkstationMinimum{10, 0, 10240};
inline constexpr WindowsVersionTuple kWindowsServerMinimum{10, 0, 14393};

// Lexicographic (major, minor, build) comparison.
constexpr bool windowsVersionAtLeast(const WindowsVersionTuple& value,
                                     const WindowsVersionTuple& minimum) {
  return value.major != minimum.major   ? value.major > minimum.major
         : value.minor != minimum.minor ? value.minor > minimum.minor
                                        : value.build >= minimum.build;
}

// Pure predicate. `sdkJobListCapability` is the compile-time SDK capability
// (windowsSdkHasJobListCapability() in production).
WindowsPrerequisiteVerdict evaluateWindowsMultiRegionPrerequisite(
    const WindowsVersionObservation& observation,
    bool sdkJobListCapability) noexcept;

// True only for a Windows build whose SDK defines
// PROC_THREAD_ATTRIBUTE_JOB_LIST (the attribute the containment launch uses).
bool windowsSdkHasJobListCapability() noexcept;

// One observation of ntdll.dll!RtlGetVersion (zero-initialized
// RTL_OSVERSIONINFOEXW with its size set). Non-Windows builds return an
// observation with apiResolved == false.
WindowsVersionObservation observeWindowsVersion() noexcept;

// The production prerequisite: evaluate(observe(), SDK capability) == Met.
// Called only for a host in the compiled qualified-platform set.
bool windowsMultiRegionPrerequisiteMet() noexcept;

#if defined(LVK_HELPER_LIFECYCLE_TEST_SEAM) && defined(_WIN32)
namespace windows_prerequisite_test_seam {
// Runs the same observation code as observeWindowsVersion() with a
// substituted resolution result, so the qualification smoke can exercise a
// missing API and a failed or arbitrary query through the real code path.
// `query` receives a zero-initialized RTL_OSVERSIONINFOEXW (as void*) whose
// size field is already set, and returns the NTSTATUS. nullptr models an
// unresolved API. Compiled into qualification targets only.
using QueryFn = std::int32_t (*)(void* info) noexcept;
WindowsVersionObservation observeWith(QueryFn query) noexcept;
// The size the observation code stores into dwOSVersionInfoSize, for the
// smoke's check that the structure is the extended (EX) form.
std::uint32_t expectedInfoSize() noexcept;
}  // namespace windows_prerequisite_test_seam
#endif

}  // namespace lvk::tracker
