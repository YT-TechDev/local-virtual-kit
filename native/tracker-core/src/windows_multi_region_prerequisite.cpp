#include "windows_multi_region_prerequisite.h"

#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>

#include <cstring>
#endif

namespace lvk::tracker {

const char* windowsPrerequisiteVerdictLabel(
    WindowsPrerequisiteVerdict verdict) noexcept {
  switch (verdict) {
    case WindowsPrerequisiteVerdict::Met: return "met";
    case WindowsPrerequisiteVerdict::ArchitectureUnsupported:
      return "architecture-unsupported";
    case WindowsPrerequisiteVerdict::SdkCapabilityMissing:
      return "sdk-capability-missing";
    case WindowsPrerequisiteVerdict::ApiUnavailable: return "api-unavailable";
    case WindowsPrerequisiteVerdict::QueryFailed: return "query-failed";
    case WindowsPrerequisiteVerdict::NotNtPlatform: return "not-nt-platform";
    case WindowsPrerequisiteVerdict::UnknownProductType:
      return "unknown-product-type";
    case WindowsPrerequisiteVerdict::ServerProduct: return "server-product";
    case WindowsPrerequisiteVerdict::DomainControllerProduct:
      return "domain-controller-product";
    case WindowsPrerequisiteVerdict::ZeroBuild: return "zero-build";
    case WindowsPrerequisiteVerdict::UnsupportedVersion:
      return "unsupported-version";
    case WindowsPrerequisiteVerdict::BelowClientMinimum:
      return "below-client-minimum";
  }
  return "invalid";
}

WindowsPrerequisiteVerdict evaluateWindowsMultiRegionPrerequisite(
    const WindowsVersionObservation& observation,
    const WindowsBuildCapabilities& capabilities) noexcept {
  if (!capabilities.x64) {
    return WindowsPrerequisiteVerdict::ArchitectureUnsupported;
  }
  if (!capabilities.sdkJobList) {
    return WindowsPrerequisiteVerdict::SdkCapabilityMissing;
  }
  if (!observation.apiResolved) {
    return WindowsPrerequisiteVerdict::ApiUnavailable;
  }
  if (!observation.queried || observation.status != 0) {
    return WindowsPrerequisiteVerdict::QueryFailed;
  }
  if (observation.platformId != kWindowsPlatformWin32Nt) {
    return WindowsPrerequisiteVerdict::NotNtPlatform;
  }
  if (observation.productType == kWindowsProductServer) {
    return WindowsPrerequisiteVerdict::ServerProduct;
  }
  if (observation.productType == kWindowsProductDomainController) {
    return WindowsPrerequisiteVerdict::DomainControllerProduct;
  }
  if (observation.productType != kWindowsProductWorkstation) {
    return WindowsPrerequisiteVerdict::UnknownProductType;
  }
  if (observation.build == 0) {
    return WindowsPrerequisiteVerdict::ZeroBuild;
  }
  if (observation.major != kWindowsClientMajor ||
      observation.minor != kWindowsClientMinor) {
    return WindowsPrerequisiteVerdict::UnsupportedVersion;
  }
  if (observation.build < kWindowsClientMinimumBuild) {
    return WindowsPrerequisiteVerdict::BelowClientMinimum;
  }
  return WindowsPrerequisiteVerdict::Met;
}

WindowsBuildCapabilities windowsBuildCapabilities() noexcept {
  WindowsBuildCapabilities capabilities;
#if defined(_WIN32) && defined(_M_X64) && !defined(_M_ARM64EC)
  capabilities.x64 = true;
#endif
#if defined(_WIN32) && defined(PROC_THREAD_ATTRIBUTE_JOB_LIST)
  capabilities.sdkJobList = true;
#endif
  return capabilities;
}

#ifdef _WIN32
namespace {

// The documented user-mode prototype (wdm.h / ntddk.h):
//   NTSTATUS RtlGetVersion(PRTL_OSVERSIONINFOW lpVersionInformation);
// called with the extended structure, as documented.
using RtlGetVersionFn = LONG(WINAPI*)(PRTL_OSVERSIONINFOW);

template <typename Query>
WindowsVersionObservation observeUsing(bool resolved, Query query) noexcept {
  WindowsVersionObservation observation;
  observation.apiResolved = resolved;
  if (!resolved) {
    return observation;
  }
  RTL_OSVERSIONINFOEXW info;
  std::memset(&info, 0, sizeof(info));
  info.dwOSVersionInfoSize = sizeof(info);
  observation.queried = true;
  observation.status = static_cast<std::int32_t>(query(&info));
  if (observation.status != 0) {
    return observation;  // fields stay zero; the status alone is reported
  }
  observation.platformId = info.dwPlatformId;
  observation.productType = info.wProductType;
  observation.major = info.dwMajorVersion;
  observation.minor = info.dwMinorVersion;
  observation.build = info.dwBuildNumber;
  return observation;
}

RtlGetVersionFn resolveRtlGetVersion() noexcept {
  // ntdll.dll is mapped into every Win32 process; it is only looked up among
  // the loaded modules, never loaded (by name or path) here.
  const HMODULE ntdll = GetModuleHandleW(L"ntdll.dll");
  if (ntdll == nullptr) {
    return nullptr;
  }
  const FARPROC address = GetProcAddress(ntdll, "RtlGetVersion");
  if (address == nullptr) {
    return nullptr;
  }
  return reinterpret_cast<RtlGetVersionFn>(
      reinterpret_cast<void*>(address));
}

}  // namespace
#endif

WindowsVersionObservation observeWindowsVersion() noexcept {
#ifdef _WIN32
  const RtlGetVersionFn rtlGetVersion = resolveRtlGetVersion();
  return observeUsing(rtlGetVersion != nullptr,
                      [rtlGetVersion](RTL_OSVERSIONINFOEXW* info) noexcept {
                        return rtlGetVersion(
                            reinterpret_cast<PRTL_OSVERSIONINFOW>(info));
                      });
#else
  return WindowsVersionObservation{};
#endif
}

bool windowsMultiRegionPrerequisiteMet() noexcept {
#ifdef _WIN32
  return evaluateWindowsMultiRegionPrerequisite(
             observeWindowsVersion(), windowsBuildCapabilities()) ==
         WindowsPrerequisiteVerdict::Met;
#else
  return false;
#endif
}

#if defined(LVK_HELPER_LIFECYCLE_TEST_SEAM) && defined(_WIN32)
namespace windows_prerequisite_test_seam {

WindowsVersionObservation observeWith(QueryFn query) noexcept {
  return observeUsing(query != nullptr,
                      [query](RTL_OSVERSIONINFOEXW* info) noexcept {
                        return query(info);
                      });
}

std::uint32_t expectedInfoSize() noexcept {
  return static_cast<std::uint32_t>(sizeof(RTL_OSVERSIONINFOEXW));
}

}  // namespace windows_prerequisite_test_seam
#endif

}  // namespace lvk::tracker
