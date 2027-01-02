#pragma once

// v0.16.0 Phase E / E6-QW-B4 (AL-0): Native Core-private admission of a
// contained multi-region tracker launch, and the multi-region startup gate
// that composes it with the compiled qualification and E0d.
//
// The external owner (LVK Studio's launcher, apps/desktop-tauri/src-tauri/src/
// native_runtime/windows_admission.rs, TRACKING_SPEC section 20.10) owns the
// tracker's outer Job. Before it creates the tracker it makes one unnamed,
// initially unsignaled event per launch. It hands the tracker exactly one
// inherited handle to that event, restricted to SYNCHRONIZE, through the
// creation-time HANDLE_LIST. The owner signals the event only after it has
// verified exact outer membership and committed generation ownership and
// observers, and before the tracker's single resume. The locator (argv[1],
// kContainedAdmissionLocatorPrefix followed by the handle value in lowercase
// hexadecimal; Windows handle values are 32-bit significant) only says where
// to look. It is never authorization: admission
// requires the referenced handle to be a live event handle whose granted
// access is exactly SYNCHRONIZE and which is already signaled.
//
// Startup gate (establishAdmittedMultiRegionDecision), in this order:
//   1. The compiled platform eligibility (formally qualified, or enabled for
//      experimental development; never conflated) and the OS prerequisite, the
//      caller's evidence (multiRegionQualificationForHost() in production),
//      are independent mandatory conditions. If either is false, E0d decides
//      Rejected from that evidence and the admission evidence is never
//      examined. Production passes this step only on Windows, through the
//      experimental set, on a host that meets the prerequisite.
//   2. The admission capability is consumed: located, checked without
//      blocking, and closed, then the process's affirmative membership in a
//      job is verified as a sanity check. Missing, malformed, ambiguous,
//      misplaced, invalid, foreign, over-privileged, or unsignaled evidence
//      is a denial. A denial establishes no decision, so the inner Job is
//      never prepared.
//   3. E0d establishes the decision from the same evidence. This is where the
//      inner Job is prepared.
// Only a Contained decision is returned. Every other outcome returns nothing,
// and the caller writes the unchanged OD-17(b) line and exits with its code.
// The gate prints nothing itself.
//
// Trust boundary (stated, not overclaimed): the capability proves only that
// whoever launched this process handed it a signaled, SYNCHRONIZE-only event
// handle through inheritance. The owner, and the gate's own CLI and
// environment, are not authenticated. A same-privilege local process that
// launches the tracker itself can create and signal such an event and pass
// its locator, so this is no protection against a malicious launcher with the
// user's privileges. It prevents a launch from being admitted by CLI text or
// environment values alone, and from proceeding before the trusted local
// launcher (the adapter) has verified and committed its outer ownership. The
// job-membership check is a sanity check: it cannot prove that the job is
// the owner's outer Job.

#include <cstdint>
#include <optional>
#include <vector>

#include "containment_setup.h"

namespace lvk::tracker {

// argv[1] of an admitted launch: this prefix, then "0x" and 1 to 8 lowercase
// hexadecimal digits (no leading zero digit after "0x"). The external owner
// constructs it; Native Core removes it before any option parsing.
inline constexpr char kContainedAdmissionLocatorPrefix[] =
    "--lvk-contained-admission=";

enum class ContainedAdmissionVerdict : std::uint8_t {
  Admitted,
  NotExamined,            // eligibility or prerequisite denied first
  PlatformUnsupported,    // no admission mechanism on this build target
  LocatorMissing,         // no locator token
  LocatorAmbiguous,       // more than one locator token
  LocatorMisplaced,       // the single locator token is not argv[1]
  LocatorMalformed,       // not "0x" + 1-8 lowercase hex digits, zero, or
                          // not a multiple of four
  HandleInvalid,          // no open handle with that value
  QueryUnavailable,       // NtQueryObject not resolved, or a query failed
  ObjectTypeMismatch,     // the handle is not an event (left open)
  AccessMismatch,         // granted access is not exactly SYNCHRONIZE
  Unsignaled,             // the event is not signaled (never waited for)
  WaitFailed,             // the zero-timeout wait failed
  CloseFailed,            // the capability handle could not be closed
  MembershipQueryFailed,  // IsProcessInJob(self, NULL) failed
  NotInJob,               // this process is in no job
};

const char* containedAdmissionVerdictLabel(
    ContainedAdmissionVerdict verdict) noexcept;

// Consumes the admission capability. The locator element, once located, is
// removed from `arguments` whatever the verdict, so it never reaches option
// parsing or a helper. A handle that is an event is closed whatever the
// verdict; any other handle is left untouched. Never blocks, never prints.
ContainedAdmissionVerdict consumeContainedTrackerAdmission(
    std::vector<char*>& arguments) noexcept;

struct MultiRegionStartupGate {
  // Contained only; nothing for every refusal (the caller aborts OD-17(b)).
  std::optional<ContainmentDecision> decision;
  ContainedAdmissionVerdict admission = ContainedAdmissionVerdict::NotExamined;
};

// The multi-region startup gate (see above). `arguments` is argv as a vector;
// on admission its locator element has been removed.
MultiRegionStartupGate establishAdmittedMultiRegionDecision(
    const ContainmentQualification& qualification,
    std::vector<char*>& arguments);

#if defined(LVK_HELPER_LIFECYCLE_TEST_SEAM) && defined(_WIN32)
namespace contained_admission_test_seam {
// Substitutes the job-membership sanity query (IsProcessInJob(self, NULL))
// so that the qualification target can exercise a failed query and a
// process in no job from a nested environment. Returns false for a failed
// query; otherwise sets `inJob`. nullptr restores the real query.
using MembershipQueryFn = bool (*)(bool& inJob) noexcept;
void setMembershipQuery(MembershipQueryFn query) noexcept;
// Called once, after an admitted capability and before E0d establishes the
// decision (inner Job preparation), so a qualification case can pause there.
using AfterAdmissionHook = void (*)() noexcept;
void setAfterAdmissionHook(AfterAdmissionHook hook) noexcept;
}  // namespace contained_admission_test_seam
#endif

}  // namespace lvk::tracker
