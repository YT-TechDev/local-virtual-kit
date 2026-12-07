#include "helper_process_cleanup_registry.h"

#include "containment_integrity.h"

#include <algorithm>
#include <chrono>
#include <exception>
#include <new>
#include <type_traits>
#include <utility>

#ifndef _WIN32
#include "helper_pid_claim_state.h"
#endif

// Test-only E0a lifetime witness hooks (POSIX qualification targets only).
#if defined(LVK_HELPER_LIFECYCLE_TEST_SEAM) && !defined(_WIN32)
#define LVK_PID_CLAIM_WITNESS(call) ::lvk::tracker::pid_claim_state::witness::call
#else
#define LVK_PID_CLAIM_WITNESS(call) static_cast<void>(0)
#endif

namespace lvk::tracker {

namespace {
constexpr int kWorkerSliceMs = 25;

bool validLane(CleanupLane lane) noexcept {
  return lane == CleanupLane::Face || lane == CleanupLane::UpperBody;
}

// Reserve rejects unknown identities. Stored entries and live tokens only
// ever carry a checked identity; fail closed on an internal contract error.
std::size_t laneIndex(CleanupLane lane) noexcept {
  if (!validLane(lane)) {
    std::terminate();
  }
  return static_cast<std::size_t>(lane);
}
}  // namespace

void PendingCleanup::confirmCompromiseWitness() noexcept {
  if (compromiseWitness_ != nullptr) {
    compromiseWitness_->confirmRelease();
  }
}

RegistryReservation::RegistryReservation(HelperProcessCleanupRegistry& registry,
                                         CleanupLane lane, CleanupKind kind,
                                         std::uint32_t generation) noexcept
    : registry_(&registry), lane_(lane), kind_(kind), generation_(generation) {}

RegistryReservation::RegistryReservation(RegistryReservation&& other) noexcept
    : registry_(std::exchange(other.registry_, nullptr)),
      lane_(other.lane_), kind_(other.kind_), generation_(other.generation_) {}

RegistryReservation& RegistryReservation::operator=(RegistryReservation&& other) noexcept {
  if (this != &other) {
    release();
    registry_ = std::exchange(other.registry_, nullptr);
    lane_ = other.lane_;
    kind_ = other.kind_;
    generation_ = other.generation_;
  }
  return *this;
}

void RegistryReservation::release() noexcept {
  if (registry_) {
    registry_->release(*this);
  }
}

void RegistryReservation::commit(std::unique_ptr<PendingCleanup> cleanup) noexcept {
  if (!registry_ || !cleanup || cleanup->kind() != kind_) {
    std::terminate();
  }
  registry_->commit(*this, std::move(cleanup));
}

HelperProcessCleanupRegistry::HelperProcessCleanupRegistry() noexcept {
#ifndef _WIN32
  // E0a (R7, OD-16): complete construction of the process-wide pid-claim
  // state before this registry completes construction, so the state is
  // destroyed after it. The final drain and residual PidCleanup destruction
  // in ~HelperProcessCleanupRegistry() then always reach a live mutex and
  // set. Windows entries use no such state.
  [[maybe_unused]] auto& pidClaimState = pid_claim_state::state();
  LVK_PID_CLAIM_WITNESS(noteRegistryInitializedState(pidClaimState));
#endif
  LVK_PID_CLAIM_WITNESS(noteRegistryConstructed());
}

HelperProcessCleanupRegistry& HelperProcessCleanupRegistry::instance() {
  static HelperProcessCleanupRegistry registry;
  return registry;
}

std::size_t HelperProcessCleanupRegistry::pumpLocked(std::optional<CleanupLane> lane) {
  for (auto it = pending_.begin(); it != pending_.end();) {
    if (lane && it->lane != *lane) {
      ++it;
      continue;
    }
    const auto index = laneIndex(it->lane);
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    ++pollAttempts_[index];
    if (holdPoll_[index]) {
      ++it;
      continue;
    }
#endif
    if (!it->cleanup->poll()) {
      ++it;
      continue;
    }
    // E6-D: this exact entry's release is confirmed; publish it to the
    // compromised child's witness (if any) before the entry is erased.
    it->cleanup->confirmCompromiseWitness();
    auto& account = lanes_[index];
    auto& count = it->kind == CleanupKind::Writer ? account.pendingWriters
                                                 : account.pendingChildren;
    if (count == 0) {
      std::terminate();
    }
    --count;
    it = pending_.erase(it);
  }
  return pending_.size();
}

void HelperProcessCleanupRegistry::workerMain() {
  std::unique_lock<std::mutex> lock(mutex_);
  while (!stopping_ && !pending_.empty()) {
    pumpLocked();
    if (pending_.empty()) {
      break;
    }
    cv_.wait_for(lock, std::chrono::milliseconds(kWorkerSliceMs));
  }
  workerActive_ = false;
}

// Entry insertion is complete before worker startup is attempted. If startup
// fails, public pump and the final teardown drain still own/resolve the entry.
void HelperProcessCleanupRegistry::startWorkerLocked() noexcept {
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  if (!autoWorker_) {
    return;
  }
#endif
  if (workerActive_) {
    return;
  }
  if (worker_.joinable()) {
    // The previous worker cleared workerActive_ under this mutex and never
    // re-locks it after that point.
    worker_.join();
  }
  stopping_ = false;
  try {
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    if (std::exchange(forceNextWorkerStartFailure_, false)) {
      throw std::bad_alloc();
    }
#endif
    worker_ = std::thread([this]() { workerMain(); });
    workerActive_ = true;
  } catch (...) {
    workerActive_ = false;
  }
}

bool HelperProcessCleanupRegistry::growPendingCapacityLocked() {
  const auto limit = pending_.max_size();
  auto needed = pending_.size();
  for (const auto& account : lanes_) {
    for (auto count : {account.writerReservations, account.childReservations}) {
      if (count > limit - needed) {
        return false;
      }
      needed += count;
    }
  }
  if (needed == limit) {
    return false;
  }
  pending_.reserve(needed + 1);
  return true;
}

RegistryReservation HelperProcessCleanupRegistry::tryReserveWriter(
    CleanupLane lane, std::uint32_t generation) {
  return reserve(lane, CleanupKind::Writer, generation);
}

RegistryReservation HelperProcessCleanupRegistry::reserveChildFallback(
    CleanupLane lane, std::uint32_t generation) {
  return reserve(lane, CleanupKind::ChildProcess, generation);
}

RegistryReservation HelperProcessCleanupRegistry::reserve(
    CleanupLane lane, CleanupKind kind, std::uint32_t generation) {
  if (!validLane(lane)) {
    return {};
  }
  std::lock_guard<std::mutex> lock(mutex_);
  const auto index = laneIndex(lane);
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  // Preserve the default one-shot injection before polling or any mutation.
  if (std::exchange(forceNextReserveFailure_, false)) {
    return {};
  }
#endif
  auto& account = lanes_[index];
  if (kind == CleanupKind::Writer) {
    pumpLocked(lane);
    if (account.writerReservations || account.pendingWriters || account.pendingChildren) {
      return {};
    }
  }
  try {
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
    if (std::exchange(failReserve_[index], false)) {
      throw std::bad_alloc();
    }
#endif
    if (!growPendingCapacityLocked()) {
      return {};
    }
  } catch (...) {
    return {};  // Allocation failed before granting a token or taking ownership.
  }
  auto& count = kind == CleanupKind::Writer ? account.writerReservations
                                           : account.childReservations;
  ++count;
  return RegistryReservation(*this, lane, kind, generation);
}

void HelperProcessCleanupRegistry::consumeLocked(RegistryReservation& token) noexcept {
  auto& account = lanes_[laneIndex(token.lane_)];
  auto& count = token.kind_ == CleanupKind::Writer ? account.writerReservations
                                                   : account.childReservations;
  if (token.registry_ != this || count == 0) {
    std::terminate();
  }
  --count;
  token.registry_ = nullptr;
}

void HelperProcessCleanupRegistry::release(RegistryReservation& token) noexcept {
  std::lock_guard<std::mutex> lock(mutex_);
  consumeLocked(token);
}

void HelperProcessCleanupRegistry::commit(
    RegistryReservation& token, std::unique_ptr<PendingCleanup> cleanup) noexcept {
  static_assert(std::is_nothrow_move_constructible_v<RegistryEntry>);
  static_assert(std::is_nothrow_move_assignable_v<RegistryEntry>);
  std::lock_guard<std::mutex> lock(mutex_);
  if (pending_.size() >= pending_.capacity()) {
    std::terminate();
  }
  consumeLocked(token);
  // Pre-grown storage and nothrow move make insertion allocation-free. The
  // token supplies all metadata; callers cannot choose a different lane.
  pending_.push_back({token.lane_, token.kind_, token.generation_, std::move(cleanup)});
  auto& account = lanes_[laneIndex(token.lane_)];
  auto& count = token.kind_ == CleanupKind::Writer ? account.pendingWriters
                                                   : account.pendingChildren;
  ++count;
  startWorkerLocked();
}

std::size_t HelperProcessCleanupRegistry::pump() {
  std::lock_guard<std::mutex> lock(mutex_);
  return pumpLocked();
}

std::size_t HelperProcessCleanupRegistry::pendingCount() {
  std::lock_guard<std::mutex> lock(mutex_);
  return pending_.size();
}

#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
HelperProcessCleanupRegistry::Snapshot HelperProcessCleanupRegistry::snapshotForTest() {
  std::lock_guard<std::mutex> lock(mutex_);
  Snapshot snapshot{lanes_, pollAttempts_, pending_.size(), pending_.capacity(),
                    true, workerActive_};
  std::array<std::size_t, kCleanupLaneCount> writers{}, children{};
  for (const auto& entry : pending_) {
    if (!validLane(entry.lane) || !entry.cleanup ||
        entry.cleanup->kind() != entry.kind) {
      snapshot.valid = false;
      return snapshot;
    }
    auto& counts = entry.kind == CleanupKind::Writer ? writers : children;
    ++counts[laneIndex(entry.lane)];
  }
  auto free = snapshot.capacity - snapshot.pending;
  for (std::size_t i = 0; i < lanes_.size(); ++i) {
    const auto& account = lanes_[i];
    if (writers[i] != account.pendingWriters || children[i] != account.pendingChildren ||
        writers[i] > 1 || account.writerReservations > 1 - writers[i] ||
        account.writerReservations > free) {
      snapshot.valid = false;
      break;
    }
    free -= account.writerReservations;
    if (account.childReservations > free) {
      snapshot.valid = false;
      break;
    }
    free -= account.childReservations;
  }
  return snapshot;
}

std::size_t HelperProcessCleanupRegistry::pendingCountForTest(
    CleanupLane lane, CleanupKind kind, std::uint32_t generation) {
  std::lock_guard<std::mutex> lock(mutex_);
  return static_cast<std::size_t>(std::count_if(pending_.begin(), pending_.end(),
      [&](const RegistryEntry& e) {
        return e.lane == lane && e.kind == kind && e.generation == generation;
      }));
}

void HelperProcessCleanupRegistry::holdCleanupForTest(CleanupLane lane, bool hold) {
  std::lock_guard<std::mutex> lock(mutex_);
  holdPoll_[laneIndex(lane)] = hold;
}

void HelperProcessCleanupRegistry::disableAutoWorkerForTest() {
  std::lock_guard<std::mutex> lock(mutex_);
  autoWorker_ = false;
}
void HelperProcessCleanupRegistry::setForceNextReserveFailureForTest() {
  std::lock_guard<std::mutex> lock(mutex_);
  forceNextReserveFailure_ = true;
}
void HelperProcessCleanupRegistry::setForceNextReserveFailureForTest(CleanupLane lane) {
  std::lock_guard<std::mutex> lock(mutex_);
  failReserve_[laneIndex(lane)] = true;
}
void HelperProcessCleanupRegistry::setForceNextWorkerStartFailureForTest() {
  std::lock_guard<std::mutex> lock(mutex_);
  forceNextWorkerStartFailure_ = true;
}
std::size_t HelperProcessCleanupRegistry::childFallbackReservationCountForTest() {
  std::lock_guard<std::mutex> lock(mutex_);
  return lanes_[laneIndex(CleanupLane::Face)].childReservations +
         lanes_[laneIndex(CleanupLane::UpperBody)].childReservations;
}
#endif

#if defined(LVK_HELPER_LIFECYCLE_TEST_SEAM) && !defined(_WIN32)
HelperProcessCleanupRegistry::DestructionWitness::~DestructionWitness() {
  pid_claim_state::witness::noteRegistryDestroyed();
}
#endif

HelperProcessCleanupRegistry::~HelperProcessCleanupRegistry() {
  LVK_PID_CLAIM_WITNESS(noteRegistryTeardownStarted());
  {
    std::lock_guard<std::mutex> lock(mutex_);
    stopping_ = true;
  }
  cv_.notify_all();
  const bool joinWorker = worker_.joinable();
  if (joinWorker) {
    worker_.join();
  }
  LVK_PID_CLAIM_WITNESS(noteRegistryWorkerJoined(joinWorker));
  // Final non-blocking drain. Residual owners run their last-resort
  // destructors when the vector is destroyed, after this lock is released.
  std::lock_guard<std::mutex> lock(mutex_);
  pumpLocked();
  LVK_PID_CLAIM_WITNESS(noteRegistryFinalDrainCompleted());
}

}  // namespace lvk::tracker
