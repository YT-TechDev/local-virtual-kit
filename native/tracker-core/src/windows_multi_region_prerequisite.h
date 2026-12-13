#pragma once

// v0.16.0 Phase E / E6-QW-A, revised by E6-QW-B1 (AL-0): the Windows runtime
// admission predicate for multi-region containment.
//
// The predicate is a pure function of two compile-time capabilities and one
// observation of the documented user-mode ntdll.dll!RtlGetVersion interface,
// resolved from the already loaded system module (never loaded by path, never
// a manifest-dependent API such as GetVersionEx, and never an environment,
// file, registry, or remote override). It does not branch on marketing names.
//
// Admission (owner policy, E6-QW-B): an x64 build on a Windows 11 25H2 or
// later client,
//
//   wProductType == VER_NT_WORKSTATION, version exactly 10.0, build >= 26200.
//
// Windows Server and domain controllers are rejected at every build. A
// missing API, a failed status, a non-NT platform, an unknown product type, a
// zero build, any other major.minor (older or newer, until it is reviewed), a
// build without the JOB_LIST SDK capability, or a non-x64 build is rejected.
//
// Runtime admission is not product support. A later client build is admitted
// by this predicate, but formally qualified product support is only the
// configuration with recorded evidence: initially Windows 11 25H2 (build
// 26200) x64 Home / Pro (docs/TRACKING_SPEC.md section 20).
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
  ArchitectureUnsupported,    // this binary is not an x64 Windows build
  SdkCapabilityMissing,       // no PROC_THREAD_ATTRIBUTE_JOB_LIST in this SDK
  ApiUnavailable,             // RtlGetVersion not resolved
  QueryFailed,                // not queried, or a non-success status
  NotNtPlatform,              // dwPlatformId != VER_PLATFORM_WIN32_NT
  UnknownProductType,         // not workstation, server, or domain controller
  ServerProduct,              // VER_NT_SERVER, at any build
  DomainControllerProduct,    // VER_NT_DOMAIN_CONTROLLER, at any build
  ZeroBuild,                  // dwBuildNumber == 0
  UnsupportedVersion,         // major.minor is not exactly 10.0
  BelowClientMinimum,         // a 10.0 workstation below build 26200
};

const char* windowsPrerequisiteVerdictLabel(
    WindowsPrerequisiteVerdict verdict) noexcept;

// The documented constants (winnt.h), restated so the pure predicate builds
// and is testable on every host.
inline constexpr std::uint32_t kWindowsPlatformWin32Nt = 2;   // VER_PLATFORM_WIN32_NT
inline constexpr std::uint8_t kWindowsProductWorkstation = 1; // VER_NT_WORKSTATION
inline constexpr std::uint8_t kWindowsProductDomainController = 2;
inline constexpr std::uint8_t kWindowsProductServer = 3;      // VER_NT_SERVER

// The admitted client line: exactly 10.0, from Windows 11 25H2 (26200).
inline constexpr std::uint32_t kWindowsClientMajor = 10;
inline constexpr std::uint32_t kWindowsClientMinor = 0;
inline constexpr std::uint32_t kWindowsClientMinimumBuild = 26200;

// Compile-time facts about this binary (no runtime input).
struct WindowsBuildCapabilities {
  bool x64 = false;         // an x64 (not ARM64EC) Windows build
  bool sdkJobList = false;  // the SDK defines PROC_THREAD_ATTRIBUTE_JOB_LIST
};
WindowsBuildCapabilities windowsBuildCapabilities() noexcept;

// Pure predicate. Production passes windowsBuildCapabilities().
WindowsPrerequisiteVerdict evaluateWindowsMultiRegionPrerequisite(
    const WindowsVersionObservation& observation,
    const WindowsBuildCapabilities& capabilities) noexcept;

// One observation of ntdll.dll!RtlGetVersion (zero-initialized
// RTL_OSVERSIONINFOEXW with its size set). Non-Windows builds return an
// observation with apiResolved == false.
WindowsVersionObservation observeWindowsVersion() noexcept;

// The production prerequisite: evaluate(observe(), build capabilities) == Met.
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
