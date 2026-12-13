// v0.16.0 Phase E / E6-QW-A, revised by E6-QW-B1 (AL-0): Windows runtime
// admission qualification smoke.
//
//   lvk-windows-prerequisite-smoke                 all cases (P01-P08)
//   lvk-windows-prerequisite-smoke --observe-only  one actual observation line
//
// Calls the same implementation the production route uses
// (windows_multi_region_prerequisite.cpp): the pure predicate, the real
// ntdll.dll!RtlGetVersion observation, and, through the target-local test
// seam, the same observation code with a substituted query result.
//
// Evidence classes (reported per case):
//   synthetic-vector        deterministic predicate inputs (P01-P05); never a
//                           substitute for an actual OS observation
//   actual-os-observation   this process's real RtlGetVersion observation
//                           (P05, P06)
//   actual-compat-probe     a child copy of this executable started with an
//                           application-compatibility layer (P07); recorded
//                           as observed, never claimed as immunity
//   actual-manifest-probe   this executable's embedded manifest and the
//                           manifest-dependent legacy GetVersionExW result,
//                           contrasted with RtlGetVersion (P08)
//
// Output: "[windows-prerequisite] ..." lines on stdout. The result lines of
// P05-P08 carry the observed values as key=value tokens; the AG-Q producer
// transports them verbatim and tools/check-multi-region-activation.mjs
// validates them (never this process's own pass/fail alone). Failures go to
// stderr as "[windows-prerequisite-smoke] FAILED: <label>". No path, pid,
// HANDLE, or environment value is printed. Exit 0 (pass) or 1.

#include "windows_multi_region_prerequisite.h"

#ifndef _WIN32
#error "lvk-windows-prerequisite-smoke is Windows-only"
#endif

#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>

#include <cstdint>
#include <cstring>
#include <iostream>
#include <string>
#include <vector>

namespace {

using namespace lvk::tracker;
namespace seam = lvk::tracker::windows_prerequisite_test_seam;

constexpr const char* kPrefix = "[windows-prerequisite] ";
constexpr const char* kFailPrefix = "[windows-prerequisite-smoke] FAILED: ";
constexpr const char* kObserveOnlyArg = "--observe-only";
// The documented compatibility layer applied to the P07 child. Recorded by
// name only; nothing is persisted (no registry or file is written).
constexpr const char* kCompatLayer = "WIN7RTM";

int gFailures = 0;
int gChecks = 0;

void expect(bool condition, const std::string& label) {
  ++gChecks;
  if (!condition) {
    ++gFailures;
    std::cerr << kFailPrefix << label << "\n";
  }
}

std::string versionText(const WindowsVersionObservation& o) {
  return std::to_string(o.major) + "." + std::to_string(o.minor) + "." +
         std::to_string(o.build);
}

const char* productLabel(std::uint8_t productType) {
  switch (productType) {
    case kWindowsProductWorkstation: return "workstation";
    case kWindowsProductServer: return "server";
    case kWindowsProductDomainController: return "domain-controller";
    default: return "unknown";
  }
}

std::string observationLine(const char* source,
                            const WindowsVersionObservation& o) {
  const WindowsPrerequisiteVerdict verdict =
      evaluateWindowsMultiRegionPrerequisite(o, windowsBuildCapabilities());
  return std::string(kPrefix) + "observation source=" + source +
         " api=" + (o.apiResolved ? "yes" : "no") +
         " queried=" + (o.queried ? "yes" : "no") +
         " status=" + std::to_string(o.status) +
         " platform=" + std::to_string(o.platformId) +
         " product=" + std::to_string(o.productType) + " product-label=" +
         productLabel(o.productType) + " version=" + versionText(o) +
         " verdict=" + windowsPrerequisiteVerdictLabel(verdict);
}

// ---------------------------------------------------------------------------
// Fake queries (the same observation code; only the query result differs).

struct FakeVersion {
  std::uint32_t platform;
  std::uint8_t product;
  std::uint32_t major;
  std::uint32_t minor;
  std::uint32_t build;
  std::int32_t status;
};
FakeVersion gFake{};
bool gFakeSawZeroedExtendedInfo = false;

std::int32_t fakeQuery(void* raw) noexcept {
  auto* info = static_cast<RTL_OSVERSIONINFOEXW*>(raw);
  // The observation code must pass a zero-initialized EX structure whose
  // size field is set: every byte other than the size is zero.
  RTL_OSVERSIONINFOEXW expected;
  std::memset(&expected, 0, sizeof(expected));
  expected.dwOSVersionInfoSize = sizeof(expected);
  gFakeSawZeroedExtendedInfo =
      std::memcmp(info, &expected, sizeof(expected)) == 0;
  info->dwPlatformId = gFake.platform;
  info->wProductType = gFake.product;
  info->dwMajorVersion = gFake.major;
  info->dwMinorVersion = gFake.minor;
  info->dwBuildNumber = gFake.build;
  return gFake.status;
}

constexpr WindowsBuildCapabilities kCapable{true, true};

WindowsPrerequisiteVerdict verdictOfFake(
    const FakeVersion& fake,
    const WindowsBuildCapabilities& capabilities = kCapable) {
  gFake = fake;
  const WindowsVersionObservation o = seam::observeWith(&fakeQuery);
  return evaluateWindowsMultiRegionPrerequisite(o, capabilities);
}

void report(const char* id, const char* evidence, const std::string& details,
            int failuresBefore) {
  std::cout << kPrefix << "case=" << id << " evidence=" << evidence
            << (gFailures == failuresBefore ? " ok" : " FAILED") << " "
            << details << "\n";
}

// P01: the observation passes a zero-initialized RTL_OSVERSIONINFOEXW with
// its size set, and reports the fields it returned.
void caseStructure() {
  const int before = gFailures;
  gFake = {kWindowsPlatformWin32Nt, kWindowsProductWorkstation, 10, 0, 26200,
           0};
  const WindowsVersionObservation o = seam::observeWith(&fakeQuery);
  expect(gFakeSawZeroedExtendedInfo,
         "P01: the query receives a zeroed RTL_OSVERSIONINFOEXW with its size "
         "set");
  expect(seam::expectedInfoSize() == sizeof(RTL_OSVERSIONINFOEXW),
         "P01: the size field is the extended structure's size");
  expect(o.apiResolved && o.queried && o.status == 0 && o.major == 10 &&
             o.minor == 0 && o.build == 26200 &&
             o.productType == kWindowsProductWorkstation &&
             o.platformId == kWindowsPlatformWin32Nt,
         "P01: the observation reports the queried fields");
  report("P01-structure", "synthetic-vector",
         "size=" + std::to_string(seam::expectedInfoSize()), before);
}

// P02: missing API and failed query (fault cases through the real code).
void caseFaults() {
  const int before = gFailures;
  const WindowsVersionObservation missing = seam::observeWith(nullptr);
  expect(!missing.apiResolved && !missing.queried,
         "P02: an unresolved API is never queried");
  expect(evaluateWindowsMultiRegionPrerequisite(missing, kCapable) ==
             WindowsPrerequisiteVerdict::ApiUnavailable,
         "P02: API lookup failure is rejected");
  // A failed status rejects even when the structure carries a valid version.
  const std::int32_t kStatusUnsuccessful =
      static_cast<std::int32_t>(0xC0000001u);
  expect(verdictOfFake({kWindowsPlatformWin32Nt, kWindowsProductWorkstation,
                        10, 0, 26200, kStatusUnsuccessful}) ==
             WindowsPrerequisiteVerdict::QueryFailed,
         "P02: a failed RtlGetVersion status is rejected");
  gFake = {kWindowsPlatformWin32Nt, kWindowsProductWorkstation, 10, 0, 26200,
           kStatusUnsuccessful};
  const WindowsVersionObservation failed = seam::observeWith(&fakeQuery);
  expect(failed.queried && failed.status != 0 && failed.major == 0 &&
             failed.build == 0,
         "P02: a failed query reports no version fields");
  WindowsVersionObservation notQueried;
  notQueried.apiResolved = true;
  expect(evaluateWindowsMultiRegionPrerequisite(notQueried, kCapable) ==
             WindowsPrerequisiteVerdict::QueryFailed,
         "P02: an observation without a query is rejected");
  report("P02-faults", "synthetic-vector", "missing-api=rejected status=rejected",
         before);
}

// P03: admission boundaries. Only a 10.0 workstation at or above build 26200
// is met; a server or domain controller is rejected at every build.
void caseBoundaries() {
  const int before = gFailures;
  struct Vector {
    std::uint8_t product;
    std::uint32_t major, minor, build;
    WindowsPrerequisiteVerdict expected;
    const char* label;
  };
  using V = WindowsPrerequisiteVerdict;
  const std::uint8_t ws = kWindowsProductWorkstation;
  const std::uint8_t sv = kWindowsProductServer;
  const std::uint8_t dc = kWindowsProductDomainController;
  const Vector vectors[] = {
      {ws, 10, 0, 26199, V::BelowClientMinimum, "workstation 10.0.26199"},
      {ws, 10, 0, 26200, V::Met, "workstation minimum 10.0.26200"},
      {ws, 10, 0, 26201, V::Met, "workstation 10.0.26201"},
      {ws, 10, 0, 26300, V::Met, "workstation 10.0.26300 (later build)"},
      {ws, 10, 0, 26100, V::BelowClientMinimum,
       "workstation 10.0.26100 (Windows 11 24H2)"},
      {ws, 10, 0, 22631, V::BelowClientMinimum, "workstation 10.0.22631"},
      {ws, 10, 0, 19045, V::BelowClientMinimum, "workstation 10.0.19045"},
      {ws, 10, 0, 10240, V::BelowClientMinimum, "workstation 10.0.10240"},
      {ws, 10, 0, 1, V::BelowClientMinimum, "workstation 10.0.1"},
      {ws, 10, 0, 0, V::ZeroBuild, "workstation zero build"},
      {ws, 10, 1, 26200, V::UnsupportedVersion, "workstation 10.1.26200"},
      {ws, 10, 1, 1, V::UnsupportedVersion, "workstation 10.1.1"},
      {ws, 11, 0, 26200, V::UnsupportedVersion, "workstation 11.0.26200"},
      {ws, 11, 0, 1, V::UnsupportedVersion, "workstation 11.0.1"},
      {ws, 9, 99, 99999, V::UnsupportedVersion, "workstation 9.99.99999"},
      {ws, 6, 3, 99999, V::UnsupportedVersion,
       "workstation 6.3.99999 (build never outranks major)"},
      {ws, 6, 1, 7600, V::UnsupportedVersion, "workstation 6.1.7600"},
      {ws, 0, 0, 26200, V::UnsupportedVersion, "workstation 0.0.26200"},
      {sv, 10, 0, 14393, V::ServerProduct, "server 10.0.14393"},
      {sv, 10, 0, 26100, V::ServerProduct, "server 10.0.26100"},
      {sv, 10, 0, 26199, V::ServerProduct, "server 10.0.26199"},
      {sv, 10, 0, 26200, V::ServerProduct, "server 10.0.26200 (at the floor)"},
      {sv, 10, 0, 26201, V::ServerProduct,
       "server 10.0.26201 (above the floor)"},
      {sv, 11, 0, 30000, V::ServerProduct, "server 11.0.30000"},
      {sv, 10, 0, 0, V::ServerProduct, "server zero build"},
      {dc, 10, 0, 26199, V::DomainControllerProduct,
       "domain controller 10.0.26199"},
      {dc, 10, 0, 26200, V::DomainControllerProduct,
       "domain controller 10.0.26200 (at the floor)"},
      {dc, 10, 0, 26201, V::DomainControllerProduct,
       "domain controller 10.0.26201 (above the floor)"},
      {dc, 6, 3, 9600, V::DomainControllerProduct,
       "domain controller 6.3.9600"},
  };
  int count = 0;
  for (const Vector& v : vectors) {
    const V got = verdictOfFake(
        {kWindowsPlatformWin32Nt, v.product, v.major, v.minor, v.build, 0});
    expect(got == v.expected, std::string("P03: ") + v.label + " -> " +
                                  windowsPrerequisiteVerdictLabel(v.expected) +
                                  " (got " +
                                  windowsPrerequisiteVerdictLabel(got) + ")");
    ++count;
  }
  report("P03-boundaries", "synthetic-vector",
         "vectors=" + std::to_string(count), before);
}

// P04: unknown product type, non-NT platform, and missing build capabilities.
void caseRejections() {
  const int before = gFailures;
  using V = WindowsPrerequisiteVerdict;
  for (const std::uint8_t product : {std::uint8_t{0}, std::uint8_t{4},
                                     std::uint8_t{255}}) {
    expect(verdictOfFake({kWindowsPlatformWin32Nt, product, 10, 0, 26200, 0}) ==
               V::UnknownProductType,
           "P04: unknown product type " + std::to_string(product) +
               " is rejected");
  }
  for (const std::uint32_t platform : {0u, 1u, 3u}) {
    expect(verdictOfFake({platform, kWindowsProductWorkstation, 10, 0, 26200,
                          0}) == V::NotNtPlatform,
           "P04: platform " + std::to_string(platform) + " is rejected");
  }
  const FakeVersion admitted{kWindowsPlatformWin32Nt,
                             kWindowsProductWorkstation, 10, 0, 26200, 0};
  expect(verdictOfFake(admitted) == V::Met,
         "P04: the control observation is admitted");
  expect(verdictOfFake(admitted, {true, false}) == V::SdkCapabilityMissing,
         "P04: a build without the JOB_LIST SDK capability is rejected");
  expect(verdictOfFake(admitted, {false, true}) == V::ArchitectureUnsupported,
         "P04: a non-x64 build is rejected");
  const WindowsBuildCapabilities build = windowsBuildCapabilities();
  expect(build.sdkJobList,
         "P04: this build's SDK defines PROC_THREAD_ATTRIBUTE_JOB_LIST");
  expect(build.x64, "P04: this is an x64 build");
  report("P04-rejections", "synthetic-vector",
         std::string("sdk-job-list=") + (build.sdkJobList ? "yes" : "no") +
             " x64-build=" + (build.x64 ? "yes" : "no"),
         before);
}

// P05: the production entry point is the predicate of one real observation
// and the compile-time build capabilities (no other input). The AL-0 route
// denial on this host is asserted by the coordinator smoke's activation case
// and the production-binary activation checker.
void caseProductionEntry() {
  const int before = gFailures;
  const WindowsPrerequisiteVerdict verdict =
      evaluateWindowsMultiRegionPrerequisite(observeWindowsVersion(),
                                             windowsBuildCapabilities());
  const bool met = windowsMultiRegionPrerequisiteMet();
  expect(met == (verdict == WindowsPrerequisiteVerdict::Met),
         "P05: the production prerequisite equals the predicate of one "
         "observation");
  report("P05-production-entry", "actual-os-observation",
         std::string("prerequisite=") + (met ? "met" : "not-met") +
             " verdict=" + windowsPrerequisiteVerdictLabel(verdict),
         before);
}

// The machine architecture of the host itself (an x64 process under
// emulation still reports the native machine). Recorded as evidence only;
// the predicate does not consult it.
const char* nativeMachineLabel() {
  USHORT process = 0;
  USHORT native = 0;
  if (!IsWow64Process2(GetCurrentProcess(), &process, &native)) {
    return "unknown";
  }
  switch (native) {
    case IMAGE_FILE_MACHINE_AMD64: return "x64";
    case IMAGE_FILE_MACHINE_ARM64: return "arm64";
    case IMAGE_FILE_MACHINE_I386: return "x86";
    default: return "unknown";
  }
}

// The Windows edition (PRODUCT_* value, for example 48 Pro, 101 Home).
// Recorded as evidence only; the predicate does not consult it.
std::uint32_t editionCode(const WindowsVersionObservation& o) {
  DWORD edition = 0;
  return GetProductInfo(o.major, o.minor, 0, 0, &edition)
             ? static_cast<std::uint32_t>(edition)
             : 0u;
}

// P06: the actual observation of this host.
void caseActualObservation() {
  const int before = gFailures;
  const WindowsVersionObservation o = observeWindowsVersion();
  expect(o.apiResolved && o.queried && o.status == 0,
         "P06: RtlGetVersion resolves from the loaded ntdll and succeeds");
  expect(o.platformId == kWindowsPlatformWin32Nt && o.build != 0,
         "P06: the observation is an NT platform with a nonzero build");
  std::cout << observationLine("direct", o) << "\n";
  report("P06-actual-observation", "actual-os-observation",
         std::string("source=direct api=") + (o.apiResolved ? "yes" : "no") +
             " queried=" + (o.queried ? "yes" : "no") +
             " status=" + std::to_string(o.status) +
             " platform=" + std::to_string(o.platformId) +
             " product=" + std::to_string(o.productType) +
             " major=" + std::to_string(o.major) +
             " minor=" + std::to_string(o.minor) +
             " build=" + std::to_string(o.build) + " edition=" +
             std::to_string(editionCode(o)) + " arch=" +
             (windowsBuildCapabilities().x64 ? "x64" : "other") +
             " native-arch=" + nativeMachineLabel() + " verdict=" +
             windowsPrerequisiteVerdictLabel(
                 evaluateWindowsMultiRegionPrerequisite(
                     o, windowsBuildCapabilities())),
         before);
}

// ---------------------------------------------------------------------------
// P07: compatibility-layer child probe.

bool runChild(const std::string& self, const char* compatLayer,
              std::string& output, DWORD& exitCode) {
  SECURITY_ATTRIBUTES inherit{sizeof(SECURITY_ATTRIBUTES), nullptr, TRUE};
  HANDLE readEnd = nullptr;
  HANDLE writeEnd = nullptr;
  if (!CreatePipe(&readEnd, &writeEnd, &inherit, 0)) return false;
  SetHandleInformation(readEnd, HANDLE_FLAG_INHERIT, 0);
  // The child's environment is this process's environment plus the layer
  // variable (the documented per-process mechanism; nothing is persisted).
  std::vector<wchar_t> environment;
  {
    LPWCH block = GetEnvironmentStringsW();
    if (block == nullptr) {
      CloseHandle(readEnd);
      CloseHandle(writeEnd);
      return false;
    }
    for (LPWCH p = block; *p != L'\0'; p += wcslen(p) + 1) {
      const std::wstring entry(p);
      if (_wcsnicmp(entry.c_str(), L"__COMPAT_LAYER=", 15) == 0) continue;
      environment.insert(environment.end(), entry.begin(), entry.end());
      environment.push_back(L'\0');
    }
    FreeEnvironmentStringsW(block);
    if (compatLayer != nullptr) {
      std::wstring entry = L"__COMPAT_LAYER=";
      for (const char* c = compatLayer; *c != '\0'; ++c) {
        entry.push_back(static_cast<wchar_t>(*c));
      }
      environment.insert(environment.end(), entry.begin(), entry.end());
      environment.push_back(L'\0');
    }
    environment.push_back(L'\0');
  }
  STARTUPINFOA startup{};
  startup.cb = sizeof(startup);
  startup.dwFlags = STARTF_USESTDHANDLES;
  startup.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
  startup.hStdOutput = writeEnd;
  startup.hStdError = writeEnd;
  std::string commandLine = "\"" + self + "\" " + kObserveOnlyArg;
  std::vector<char> buffer(commandLine.begin(), commandLine.end());
  buffer.push_back('\0');
  PROCESS_INFORMATION info{};
  const BOOL created = CreateProcessA(
      nullptr, buffer.data(), nullptr, nullptr, TRUE,
      CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW, environment.data(),
      nullptr, &startup, &info);
  CloseHandle(writeEnd);
  if (!created) {
    CloseHandle(readEnd);
    return false;
  }
  char chunk[512];
  DWORD read = 0;
  while (ReadFile(readEnd, chunk, sizeof(chunk), &read, nullptr) && read > 0) {
    output.append(chunk, read);
  }
  CloseHandle(readEnd);
  const bool exited = WaitForSingleObject(info.hProcess, 30000) == WAIT_OBJECT_0;
  exitCode = 1;
  GetExitCodeProcess(info.hProcess, &exitCode);
  CloseHandle(info.hThread);
  CloseHandle(info.hProcess);
  return exited;
}

std::string fieldOf(const std::string& line, const std::string& key) {
  const std::string token = " " + key + "=";
  const std::size_t at = line.find(token);
  if (at == std::string::npos) return {};
  const std::size_t begin = at + token.size();
  const std::size_t end = line.find_first_of(" \r\n", begin);
  return line.substr(begin, end == std::string::npos ? std::string::npos
                                                     : end - begin);
}

void caseCompatProbe(const std::string& self) {
  const int before = gFailures;
  std::string plain;
  std::string layered;
  DWORD plainExit = 1;
  DWORD layeredExit = 1;
  const bool plainOk = runChild(self, nullptr, plain, plainExit);
  const bool layeredOk = runChild(self, kCompatLayer, layered, layeredExit);
  expect(plainOk && plainExit == 0,
         "P07: the plain child observation completes");
  expect(layeredOk && layeredExit == 0,
         "P07: the compatibility-layer child observation completes");
  const WindowsVersionObservation direct = observeWindowsVersion();
  expect(fieldOf(plain, "version") == versionText(direct),
         "P07: a plain child observes this process's version");
  // The layered observation is recorded as observed, next to the plain
  // child's. A layer that changes the observation makes the host look older,
  // so it must never be admitted; immunity is never asserted, and a layer
  // that did not take effect is recorded as such.
  const std::string layeredVersion = fieldOf(layered, "version");
  const std::string layeredVerdict = fieldOf(layered, "verdict");
  expect(!layeredVersion.empty() && !layeredVerdict.empty(),
         "P07: the layered child reports an observation and a verdict");
  const bool changed = layeredVersion != versionText(direct);
  if (changed) {
    expect(layeredVerdict != "met",
           "P07: a layer-lowered observation is rejected (fail closed)");
  }
  std::string line = layered.substr(0, layered.find('\n'));
  if (!line.empty() && line.back() == '\r') line.pop_back();
  const std::string source = std::string("source=compat-") + kCompatLayer;
  std::size_t at = line.find("source=child");
  if (at != std::string::npos) line.replace(at, 12, source);
  std::cout << line << "\n";
  report("P07-compat-probe", "actual-compat-probe",
         std::string("layer=") + kCompatLayer + " plain-version=" +
             fieldOf(plain, "version") + " plain-product=" +
             fieldOf(plain, "product") + " plain-verdict=" +
             fieldOf(plain, "verdict") + " layered-version=" + layeredVersion +
             " layered-product=" + fieldOf(layered, "product") +
             " layered-verdict=" + layeredVerdict +
             " observation-changed=" + (changed ? "yes" : "no"),
         before);
}

// ---------------------------------------------------------------------------
// P08: manifest probe.

int embeddedSupportedOsEntries(bool& hasManifest) {
  hasManifest = false;
  HRSRC resource = FindResourceW(nullptr, MAKEINTRESOURCEW(1),
                                 MAKEINTRESOURCEW(24) /* RT_MANIFEST */);
  if (resource == nullptr) return 0;
  HGLOBAL loaded = LoadResource(nullptr, resource);
  const DWORD size = SizeofResource(nullptr, resource);
  const char* bytes =
      loaded != nullptr ? static_cast<const char*>(LockResource(loaded)) : nullptr;
  if (bytes == nullptr || size == 0) return 0;
  hasManifest = true;
  const std::string text(bytes, size);
  int count = 0;
  for (std::size_t at = text.find("supportedOS"); at != std::string::npos;
       at = text.find("supportedOS", at + 1)) {
    ++count;
  }
  return count;
}

void caseManifestProbe() {
  const int before = gFailures;
  bool hasManifest = false;
  const int supportedOs = embeddedSupportedOsEntries(hasManifest);
  OSVERSIONINFOEXW legacy{};
  legacy.dwOSVersionInfoSize = sizeof(legacy);
#pragma warning(push)
#pragma warning(disable : 4996)
  const BOOL legacyOk =
      GetVersionExW(reinterpret_cast<OSVERSIONINFOW*>(&legacy));
#pragma warning(pop)
  const WindowsVersionObservation direct = observeWindowsVersion();
  expect(legacyOk != FALSE, "P08: the legacy GetVersionExW call succeeds");
  const std::string legacyVersion = std::to_string(legacy.dwMajorVersion) +
                                    "." + std::to_string(legacy.dwMinorVersion) +
                                    "." + std::to_string(legacy.dwBuildNumber);
  // Recorded, not asserted: whether the legacy API is manifest-capped on this
  // host and build. The predicate never consults it.
  std::cout << kPrefix << "manifest embedded=" << (hasManifest ? "yes" : "no")
            << " supportedos-entries=" << supportedOs
            << " legacy-getversionex=" << legacyVersion
            << " rtlgetversion=" << versionText(direct) << "\n";
  report("P08-manifest-probe", "actual-manifest-probe",
         std::string("embedded=") + (hasManifest ? "yes" : "no") +
             " supportedos-entries=" + std::to_string(supportedOs) +
             " legacy-version=" + legacyVersion +
             " rtl-version=" + versionText(direct) + " legacy-differs=" +
             (legacyVersion != versionText(direct) ? "yes" : "no") +
             " verdict=" +
             windowsPrerequisiteVerdictLabel(
                 evaluateWindowsMultiRegionPrerequisite(
                     direct, windowsBuildCapabilities())),
         before);
}

std::string selfPath() {
  char buffer[MAX_PATH * 4];
  const DWORD length =
      GetModuleFileNameA(nullptr, buffer, static_cast<DWORD>(sizeof(buffer)));
  if (length == 0 || length >= sizeof(buffer)) return std::string();
  return std::string(buffer, length);
}

}  // namespace

int main(int argc, char** argv) {
  if (argc == 2 && std::string(argv[1]) == kObserveOnlyArg) {
    std::cout << observationLine("child", observeWindowsVersion()) << "\n";
    return 0;
  }
  if (argc != 1) {
    std::cerr << "usage: lvk-windows-prerequisite-smoke [--observe-only]\n";
    return 2;
  }
  const std::string self = selfPath();
  expect(!self.empty(), "fixture: the smoke resolves its own path");
  caseStructure();
  caseFaults();
  caseBoundaries();
  caseRejections();
  caseProductionEntry();
  caseActualObservation();
  caseCompatProbe(self);
  caseManifestProbe();
  if (gFailures != 0) {
    std::cerr << kFailPrefix << gFailures << " of " << gChecks
              << " check(s) failed\n";
    return 1;
  }
  std::cout << kPrefix << "OK cases=8 checks=" << gChecks << "\n";
  return 0;
}
