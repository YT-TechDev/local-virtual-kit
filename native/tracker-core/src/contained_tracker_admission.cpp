// v0.16.0 Phase E / E6-QW-B4 (AL-0): contained tracker admission and the
// multi-region startup gate. See contained_tracker_admission.h for the
// contract and the trust boundary. No environment variable, file, registry
// value, or remote input is read here.

#include "contained_tracker_admission.h"

#include <cstring>

#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>

#include <atomic>
#endif

namespace lvk::tracker {

const char* containedAdmissionVerdictLabel(
    ContainedAdmissionVerdict verdict) noexcept {
  switch (verdict) {
    case ContainedAdmissionVerdict::Admitted: return "admitted";
    case ContainedAdmissionVerdict::NotExamined: return "not-examined";
    case ContainedAdmissionVerdict::PlatformUnsupported:
      return "platform-unsupported";
    case ContainedAdmissionVerdict::LocatorMissing: return "locator-missing";
    case ContainedAdmissionVerdict::LocatorAmbiguous:
      return "locator-ambiguous";
    case ContainedAdmissionVerdict::LocatorMisplaced:
      return "locator-misplaced";
    case ContainedAdmissionVerdict::LocatorMalformed:
      return "locator-malformed";
    case ContainedAdmissionVerdict::HandleInvalid: return "handle-invalid";
    case ContainedAdmissionVerdict::QueryUnavailable:
      return "query-unavailable";
    case ContainedAdmissionVerdict::ObjectTypeMismatch:
      return "object-type-mismatch";
    case ContainedAdmissionVerdict::AccessMismatch: return "access-mismatch";
    case ContainedAdmissionVerdict::Unsignaled: return "unsignaled";
    case ContainedAdmissionVerdict::WaitFailed: return "wait-failed";
    case ContainedAdmissionVerdict::CloseFailed: return "close-failed";
    case ContainedAdmissionVerdict::MembershipQueryFailed:
      return "membership-query-failed";
    case ContainedAdmissionVerdict::NotInJob: return "not-in-job";
  }
  return "invalid";
}

namespace {

// Finds the single locator element. Every element after argv[0] that starts
// with the prefix counts, so a locator can never hide in an option value.
ContainedAdmissionVerdict locateCapability(
    const std::vector<char*>& arguments, std::size_t& index) noexcept {
  const std::size_t prefixLength =
      sizeof(kContainedAdmissionLocatorPrefix) - 1;
  std::size_t found = 0;
  for (std::size_t i = 1; i < arguments.size(); ++i) {
    const char* argument = arguments[i];
    if (argument != nullptr &&
        std::strncmp(argument, kContainedAdmissionLocatorPrefix,
                     prefixLength) == 0) {
      ++found;
      index = i;
    }
  }
  if (found == 0) {
    return ContainedAdmissionVerdict::LocatorMissing;
  }
  if (found > 1) {
    return ContainedAdmissionVerdict::LocatorAmbiguous;
  }
  if (index != 1) {
    return ContainedAdmissionVerdict::LocatorMisplaced;
  }
  return ContainedAdmissionVerdict::Admitted;
}

// "0x" then 1-8 lowercase hex digits, no leading zero digit, nonzero, and a
// multiple of four (a real handle value).
bool parseLocatorValue(const char* text, std::uint32_t& value) noexcept {
  if (text[0] != '0' || text[1] != 'x') {
    return false;
  }
  const char* digits = text + 2;
  const std::size_t length = std::strlen(digits);
  if (length == 0 || length > 8 || digits[0] == '0') {
    return false;
  }
  std::uint32_t parsed = 0;
  for (std::size_t i = 0; i < length; ++i) {
    const char c = digits[i];
    std::uint32_t nibble = 0;
    if (c >= '0' && c <= '9') {
      nibble = static_cast<std::uint32_t>(c - '0');
    } else if (c >= 'a' && c <= 'f') {
      nibble = static_cast<std::uint32_t>(c - 'a' + 10);
    } else {
      return false;
    }
    parsed = (parsed << 4) | nibble;
  }
  if (parsed == 0 || (parsed & 3u) != 0) {
    return false;
  }
  value = parsed;
  return true;
}

#ifdef _WIN32

// The documented NtQueryObject information classes and public structures
// (winternl.h), restated so that no winternl.h / ntdll.lib dependency is
// added. The function is resolved from the already loaded ntdll.dll.
constexpr int kObjectBasicInformation = 0;
constexpr int kObjectTypeInformation = 2;

struct PublicObjectBasicInformation {
  ULONG attributes;
  ACCESS_MASK grantedAccess;
  ULONG handleCount;
  ULONG pointerCount;
  ULONG reserved[10];
};

struct CountedUnicodeString {
  USHORT length;  // bytes, without a terminator
  USHORT maximumLength;
  PWSTR buffer;
};

struct PublicObjectTypeInformation {
  CountedUnicodeString typeName;
  ULONG reserved[22];
};

using NtQueryObjectFn = LONG(NTAPI*)(HANDLE, int, PVOID, ULONG, PULONG);

NtQueryObjectFn resolveNtQueryObject() noexcept {
  const HMODULE ntdll = GetModuleHandleW(L"ntdll.dll");
  if (ntdll == nullptr) {
    return nullptr;
  }
  return reinterpret_cast<NtQueryObjectFn>(
      reinterpret_cast<void*>(GetProcAddress(ntdll, "NtQueryObject")));
}

#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
std::atomic<contained_admission_test_seam::MembershipQueryFn>
    g_membershipQuery{nullptr};
std::atomic<contained_admission_test_seam::AfterAdmissionHook>
    g_afterAdmissionHook{nullptr};
#endif

bool queryOwnJobMembership(bool& inJob) noexcept {
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  if (const auto query = g_membershipQuery.load()) {
    return query(inJob);
  }
#endif
  BOOL member = FALSE;
  if (IsProcessInJob(GetCurrentProcess(), nullptr, &member) == FALSE) {
    return false;
  }
  inJob = member != FALSE;
  return true;
}

// Checks the capability handle without blocking and closes it when it is an
// event. Any other object is left open: the locator may name an unrelated
// handle of this process (for example a standard stream), which must survive
// so that the fixed diagnostic can still be written.
ContainedAdmissionVerdict checkAndCloseCapability(HANDLE handle) noexcept {
  DWORD flags = 0;
  if (GetHandleInformation(handle, &flags) == FALSE) {
    return ContainedAdmissionVerdict::HandleInvalid;
  }
  const NtQueryObjectFn query = resolveNtQueryObject();
  if (query == nullptr) {
    return ContainedAdmissionVerdict::QueryUnavailable;
  }
  alignas(8) unsigned char typeBuffer[1024] = {};
  ULONG returned = 0;
  if (query(handle, kObjectTypeInformation, typeBuffer, sizeof(typeBuffer),
            &returned) < 0) {
    return ContainedAdmissionVerdict::QueryUnavailable;
  }
  const auto* type =
      reinterpret_cast<const PublicObjectTypeInformation*>(typeBuffer);
  static constexpr wchar_t kEventType[] = L"Event";
  const bool isEvent =
      type->typeName.buffer != nullptr &&
      type->typeName.length == (sizeof(kEventType) - sizeof(wchar_t)) &&
      std::memcmp(type->typeName.buffer, kEventType,
                  sizeof(kEventType) - sizeof(wchar_t)) == 0;
  if (!isEvent) {
    return ContainedAdmissionVerdict::ObjectTypeMismatch;
  }
  // From here the handle is the event slot: it is closed on every path.
  ContainedAdmissionVerdict verdict = ContainedAdmissionVerdict::Admitted;
  PublicObjectBasicInformation basic{};
  if (query(handle, kObjectBasicInformation, &basic, sizeof(basic),
            &returned) < 0) {
    verdict = ContainedAdmissionVerdict::QueryUnavailable;
  } else if (basic.grantedAccess != SYNCHRONIZE) {
    verdict = ContainedAdmissionVerdict::AccessMismatch;
  } else {
    const DWORD wait = WaitForSingleObject(handle, 0);
    if (wait == WAIT_TIMEOUT) {
      verdict = ContainedAdmissionVerdict::Unsignaled;
    } else if (wait != WAIT_OBJECT_0) {
      verdict = ContainedAdmissionVerdict::WaitFailed;
    }
  }
  if (CloseHandle(handle) == FALSE &&
      verdict == ContainedAdmissionVerdict::Admitted) {
    verdict = ContainedAdmissionVerdict::CloseFailed;
  }
  return verdict;
}

#endif  // _WIN32

}  // namespace

ContainedAdmissionVerdict consumeContainedTrackerAdmission(
    std::vector<char*>& arguments) noexcept {
  std::size_t index = 0;
  const ContainedAdmissionVerdict located = locateCapability(arguments, index);
  if (located == ContainedAdmissionVerdict::LocatorMissing ||
      located == ContainedAdmissionVerdict::LocatorAmbiguous) {
    return located;
  }
  // One locator element: it is removed whatever follows, so it never reaches
  // option parsing or a helper.
  const char* text =
      arguments[index] + (sizeof(kContainedAdmissionLocatorPrefix) - 1);
  arguments.erase(arguments.begin() + static_cast<std::ptrdiff_t>(index));
  if (located != ContainedAdmissionVerdict::Admitted) {
    return located;
  }
  std::uint32_t value = 0;
  if (!parseLocatorValue(text, value)) {
    return ContainedAdmissionVerdict::LocatorMalformed;
  }
#ifdef _WIN32
  const HANDLE handle =
      reinterpret_cast<HANDLE>(static_cast<std::uintptr_t>(value));
  const ContainedAdmissionVerdict capability = checkAndCloseCapability(handle);
  if (capability != ContainedAdmissionVerdict::Admitted) {
    return capability;
  }
  bool inJob = false;
  if (!queryOwnJobMembership(inJob)) {
    return ContainedAdmissionVerdict::MembershipQueryFailed;
  }
  if (!inJob) {
    return ContainedAdmissionVerdict::NotInJob;
  }
  return ContainedAdmissionVerdict::Admitted;
#else
  // POSIX has no admission mechanism yet; Linux stays unqualified at AL-0.
  static_cast<void>(value);
  return ContainedAdmissionVerdict::PlatformUnsupported;
#endif
}

MultiRegionStartupGate establishAdmittedMultiRegionDecision(
    const ContainmentQualification& qualification,
    std::vector<char*>& arguments) {
  MultiRegionStartupGate gate;
  // 1. Eligibility first: an eligible platform (qualified or experimental) and
  //    its prerequisite are mandatory and decided by E0d before any admission
  //    evidence is examined.
  if (!qualification.platformEligible() ||
      !qualification.platformPrerequisiteMet) {
    const ContainmentDecision rejected = establishContainmentDecision(
        ContainmentStartupRequest::MultiRegion, qualification);
    static_cast<void>(rejected);
    return gate;
  }
  // 2. The private admission capability, before the inner Job exists.
  gate.admission = consumeContainedTrackerAdmission(arguments);
  if (gate.admission != ContainedAdmissionVerdict::Admitted) {
    return gate;
  }
#if defined(LVK_HELPER_LIFECYCLE_TEST_SEAM) && defined(_WIN32)
  if (const auto hook = g_afterAdmissionHook.load()) {
    hook();
  }
#endif
  // 3. E0d: the same evidence; prepares the inner Job.
  const ContainmentDecision decision = establishContainmentDecision(
      ContainmentStartupRequest::MultiRegion, qualification);
  if (decision.kind() == ContainmentDecisionKind::Contained) {
    gate.decision.emplace(decision);
  }
  return gate;
}

#if defined(LVK_HELPER_LIFECYCLE_TEST_SEAM) && defined(_WIN32)
namespace contained_admission_test_seam {
void setMembershipQuery(MembershipQueryFn query) noexcept {
  g_membershipQuery.store(query);
}
void setAfterAdmissionHook(AfterAdmissionHook hook) noexcept {
  g_afterAdmissionHook.store(hook);
}
}  // namespace contained_admission_test_seam
#endif

}  // namespace lvk::tracker
