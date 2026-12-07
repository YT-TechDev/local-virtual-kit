#pragma once

#include "helper_cleanup_lane.h"

#include <array>
#include <condition_variable>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <mutex>
#include <optional>
#include <thread>
#include <vector>

namespace lvk::tracker {

class CompromisedChildWitness;  // containment_integrity.h

// An OS resource whose bounded cancellation or reap was inconclusive.
// poll() is non-blocking and idempotent; true confirms release.
class PendingCleanup {
 public:
  virtual ~PendingCleanup() = default;
  virtual bool poll() = 0;
  CleanupKind kind() const noexcept { return kind_; }

  // v0.16.0 Phase E / E6-D (Phase D-R2 section 4.3): exact release evidence
  // for a child classified ContainmentCompromise. Attached by the launching
  // session before the entry can be committed; the registry confirms it only
  // after this entry's own poll() confirmed release. Transfer, a termination
  // request, and this entry's destructor never confirm it.
  void attachCompromiseWitness(CompromisedChildWitness* witness) noexcept {
    compromiseWitness_ = witness;
  }
  void confirmCompromiseWitness() noexcept;

 protected:
  explicit PendingCleanup(CleanupKind kind) noexcept : kind_(kind) {}

 private:
  const CleanupKind kind_;
  CompromisedChildWitness* compromiseWitness_ = nullptr;
};

class HelperProcessCleanupRegistry;

// A successful reserve pre-grows one durable entry. Its sole token rolls back
// on destruction, including when preparing the resource's owner fails.
class RegistryReservation {
 public:
  RegistryReservation() noexcept = default;
  RegistryReservation(const RegistryReservation&) = delete;
  RegistryReservation& operator=(const RegistryReservation&) = delete;
  RegistryReservation(RegistryReservation&& other) noexcept;
  RegistryReservation& operator=(RegistryReservation&& other) noexcept;
  ~RegistryReservation() { release(); }

  explicit operator bool() const noexcept { return registry_ != nullptr; }
  void release() noexcept;
  void commit(std::unique_ptr<PendingCleanup> cleanup) noexcept;

 private:
  friend class HelperProcessCleanupRegistry;
  RegistryReservation(HelperProcessCleanupRegistry& registry, CleanupLane lane,
                      CleanupKind kind, std::uint32_t generation) noexcept;

  HelperProcessCleanupRegistry* registry_ = nullptr;
  CleanupLane lane_ = CleanupLane::Face;
  CleanupKind kind_ = CleanupKind::Writer;
  std::uint32_t generation_ = 0;
};

class HelperProcessCleanupRegistry {
 public:
  static HelperProcessCleanupRegistry& instance();

  HelperProcessCleanupRegistry(const HelperProcessCleanupRegistry&) = delete;
  HelperProcessCleanupRegistry& operator=(
      const HelperProcessCleanupRegistry&) = delete;
  ~HelperProcessCleanupRegistry();

  // Writer admission first polls this lane. Only a writer reservation or a
  // durable entry of either kind in this lane can occupy its writer slot.
  [[nodiscard]] RegistryReservation tryReserveWriter(CleanupLane lane,
                                                     std::uint32_t generation);

  // Every live child holds its own fallback; this never polls entries and
  // has no policy cap. Both kinds share the same pre-grown vector storage.
  [[nodiscard]] RegistryReservation reserveChildFallback(
      CleanupLane lane, std::uint32_t generation);

  std::size_t pump();  // Poll all lanes and return the remaining entry count.
  std::size_t pendingCount();

  // On POSIX the constructor first completes construction of the process-wide
  // pid-claim state, so that state outlives every registry (E0a, R7).
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  HelperProcessCleanupRegistry() noexcept;  // Also allow scoped test instances.
#endif

 private:
  friend class RegistryReservation;
#ifndef LVK_HELPER_LIFECYCLE_TEST_SEAM
  HelperProcessCleanupRegistry() noexcept;
#endif

  struct RegistryEntry {
    CleanupLane lane;
    CleanupKind kind;
    std::uint32_t generation;
    std::unique_ptr<PendingCleanup> cleanup;
  };
  static constexpr std::size_t kCleanupLaneCount = 2;
  struct LaneAccount {
    std::size_t writerReservations = 0;
    std::size_t childReservations = 0;
    std::size_t pendingWriters = 0;
    std::size_t pendingChildren = 0;
  };

  RegistryReservation reserve(CleanupLane lane, CleanupKind kind,
                              std::uint32_t generation);
  void release(RegistryReservation& token) noexcept;
  void commit(RegistryReservation& token,
              std::unique_ptr<PendingCleanup> cleanup) noexcept;
  void consumeLocked(RegistryReservation& token) noexcept;
  bool growPendingCapacityLocked();
  std::size_t pumpLocked(std::optional<CleanupLane> lane = std::nullopt);
  void startWorkerLocked() noexcept;
  void workerMain();

#if defined(LVK_HELPER_LIFECYCLE_TEST_SEAM) && !defined(_WIN32)
  // Test-only E0a lifetime witness. Declared first, so it is destroyed last:
  // its destructor marks the completion of the registry's destruction,
  // including that of every remaining entry in pending_.
  struct DestructionWitness {
    DestructionWitness() = default;
    ~DestructionWitness();
  };
  DestructionWitness destructionWitness_;
#endif
  std::mutex mutex_;
  std::condition_variable cv_;
  std::vector<RegistryEntry> pending_;
  std::array<LaneAccount, kCleanupLaneCount> lanes_{};
  std::thread worker_;
  bool workerActive_ = false;
  bool stopping_ = false;
#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM
  bool autoWorker_ = true;
  bool forceNextReserveFailure_ = false;
  bool forceNextWorkerStartFailure_ = false;
  std::array<bool, kCleanupLaneCount> failReserve_{};
  std::array<bool, kCleanupLaneCount> holdPoll_{};
  std::array<std::size_t, kCleanupLaneCount> pollAttempts_{};

 public:
  struct Snapshot {
    std::array<LaneAccount, kCleanupLaneCount> lanes;
    std::array<std::size_t, kCleanupLaneCount> pollAttempts;
    std::size_t pending;
    std::size_t capacity;
    bool valid;
    bool workerActive;
  };
  Snapshot snapshotForTest();
  std::size_t pendingCountForTest(CleanupLane lane, CleanupKind kind,
                                  std::uint32_t generation);
  void holdCleanupForTest(CleanupLane lane, bool hold);
  void disableAutoWorkerForTest();
  void setForceNextReserveFailureForTest();
  void setForceNextReserveFailureForTest(CleanupLane lane);
  void setForceNextWorkerStartFailureForTest();
  std::size_t childFallbackReservationCountForTest();
#endif
};

}  // namespace lvk::tracker
