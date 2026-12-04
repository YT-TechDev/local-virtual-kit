// Phase E2 qualification of the production registry using synthetic resources.
#include "helper_process_cleanup_registry.h"

#include <array>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdio>
#include <cstdlib>
#include <memory>
#include <mutex>
#include <new>
#include <random>
#include <thread>
#include <type_traits>
#include <utility>

// Target-local probe of ordinary operator new, used by the pending vector and
// fake entry. The check around commit excludes optional worker startup.
namespace {
thread_local bool failNextAllocation = false;
thread_local std::size_t allocations = 0;
}  // namespace

void* operator new(std::size_t size) {
  ++allocations;
  if (std::exchange(failNextAllocation, false)) {
    throw std::bad_alloc();
  }
  if (auto* memory = std::malloc(size == 0 ? 1 : size)) {
    return memory;
  }
  throw std::bad_alloc();
}
void operator delete(void* memory) noexcept { std::free(memory); }
void operator delete(void* memory, std::size_t) noexcept { std::free(memory); }

namespace {
using lvk::tracker::CleanupKind;
using lvk::tracker::CleanupLane;
using lvk::tracker::HelperProcessCleanupRegistry;
using lvk::tracker::PendingCleanup;
using lvk::tracker::RegistryReservation;

using Registry = HelperProcessCleanupRegistry;
constexpr auto face = CleanupLane::Face;
constexpr auto upper = CleanupLane::UpperBody;
constexpr auto writer = CleanupKind::Writer;
constexpr auto child = CleanupKind::ChildProcess;
static_assert(!std::is_copy_constructible_v<RegistryReservation>);
static_assert(!std::is_copy_assignable_v<RegistryReservation>);
static_assert(std::is_nothrow_move_constructible_v<RegistryReservation>);
static_assert(std::is_nothrow_move_assignable_v<RegistryReservation>);
static_assert(noexcept(std::declval<RegistryReservation&>().commit(
    std::declval<std::unique_ptr<PendingCleanup>>())));

unsigned checks = 0;

void require(bool ok, const char* behavior) {
  ++checks;
  if (!ok) {
    std::fprintf(stderr, "[cleanup-lane-smoke] FAILED: %s\n", behavior);
    std::exit(EXIT_FAILURE);
  }
}

struct Probe {
  std::atomic<bool> ready{false};
  std::atomic<unsigned> polls{0};
  const std::thread::id ownerThread = std::this_thread::get_id();
  unsigned ownerPolls = 0;  // Only read or incremented on ownerThread.
  std::atomic<unsigned> destructions{0};
};

class FakeCleanup final : public PendingCleanup {
 public:
  FakeCleanup(CleanupKind kind, Probe& probe, std::unique_ptr<int> payload = {})
      : PendingCleanup(kind), probe_(probe), payload_(std::move(payload)) {}
  ~FakeCleanup() override { ++probe_.destructions; }
  bool poll() override {
    ++probe_.polls;
    if (std::this_thread::get_id() == probe_.ownerThread) ++probe_.ownerPolls;
    return probe_.ready;
  }

 private:
  Probe& probe_;
  std::unique_ptr<int> payload_;
};

RegistryReservation reserve(Registry& registry, CleanupLane lane,
                            CleanupKind kind, std::uint32_t generation) {
  return kind == writer ? registry.tryReserveWriter(lane, generation)
                        : registry.reserveChildFallback(lane, generation);
}

void expectLane(Registry& registry, CleanupLane lane, std::size_t writers,
                std::size_t children, std::size_t pendingWriters,
                std::size_t pendingChildren) {
  const auto state = registry.snapshotForTest();
  const auto& actual = state.lanes[static_cast<std::size_t>(lane)];
  require(state.valid && actual.writerReservations == writers &&
              actual.childReservations == children &&
              actual.pendingWriters == pendingWriters &&
              actual.pendingChildren == pendingChildren,
          "per-lane writer/child reservations, pending counts and vector agree");
}

void symmetricIsolation(CleanupLane lane, CleanupLane other, CleanupKind kind) {
  Probe probe;
  Registry registry;
  registry.disableAutoWorkerForTest();
  auto first = reserve(registry, lane, kind, 1);
  require(bool(first), "initial reservation");
  first.commit(std::make_unique<FakeCleanup>(kind, probe));
  require(!first && registry.pendingCountForTest(lane, kind, 1) == 1 &&
              registry.pendingCountForTest(other, kind, 1) == 0 &&
              registry.pendingCountForTest(lane, kind, 2) == 0,
          "commit consumes token and retains lane, resource kind and generation");

  auto fallback = registry.reserveChildFallback(lane, 2);
  auto independent = registry.tryReserveWriter(other, 2);
  require(fallback && independent && probe.polls == 0 && probe.destructions == 0,
          "child reserve and other-lane writer reserve do not poll the entry");
  require(!registry.tryReserveWriter(lane, 2) && probe.polls == 1,
          "same-lane unresolved entry blocks generation-2 writer");
  require(!registry.tryReserveWriter(other, 3),
          "outstanding writer blocks a second same-lane writer");
  expectLane(registry, lane, 0, 1, kind == writer, kind == child);
  expectLane(registry, other, 1, 0, 0, 0);

  probe.ready = true;
  auto replacement = registry.tryReserveWriter(lane, 2);
  require(replacement && probe.polls == 2 && probe.destructions == 1,
          "same-lane reserve pumps resolved entry before admission");
  expectLane(registry, lane, 1, 1, 0, 0);
  require(registry.pendingCount() == 0, "resolved entries removed");
}

void generationRecoveryThroughPump() {
  Probe oldChild;
  Probe newWriter;
  Registry registry;
  registry.disableAutoWorkerForTest();
  auto first = registry.reserveChildFallback(face, 1);
  require(bool(first), "Face generation-1 child fallback");
  first.commit(std::make_unique<FakeCleanup>(child, oldChild));
  auto independent = registry.tryReserveWriter(upper, 1);
  require(independent && !registry.tryReserveWriter(face, 2),
          "Face generation-1 child blocks Face generation-2 only");
  oldChild.ready = true;
  require(registry.pump() == 0 && oldChild.destructions == 1,
          "public pump releases generation-1 child");
  auto next = registry.tryReserveWriter(face, 2);
  require(bool(next), "generation-2 writer admitted after public pump");
  next.commit(std::make_unique<FakeCleanup>(writer, newWriter));
  require(registry.pendingCountForTest(face, writer, 2) == 1 &&
              registry.pendingCountForTest(face, child, 1) == 0,
          "replacement entry retains generation-2 metadata");
}

void rollbackAndMoves() {
  Probe probe;
  Registry registry;
  registry.disableAutoWorkerForTest();
  auto occupied = registry.tryReserveWriter(upper, 3);
  auto old = registry.reserveChildFallback(face, 4);
  auto source = registry.reserveChildFallback(upper, 5);
  require(occupied && old && source, "reserve mixed-lane and mixed-kind tokens");
  RegistryReservation moved(std::move(source));
  old = std::move(moved);
  require(!source && !moved && old, "moving transfers the sole reservation");
  source.release();
  moved.release();
  expectLane(registry, face, 0, 0, 0, 0);
  expectLane(registry, upper, 1, 1, 0, 0);

  // The destination's original Face/child reservation has been released.
  // Its new token still owns precisely the source's UpperBody/child slot.
  old.commit(std::make_unique<FakeCleanup>(child, probe));
  old.release();
  expectLane(registry, upper, 1, 0, 0, 1);
  require(registry.pendingCountForTest(upper, child, 5) == 1,
          "move assignment retains source generation and kind");
  occupied.release();
  occupied.release();
  expectLane(registry, upper, 0, 0, 0, 1);

  auto invalid = static_cast<CleanupLane>(255);
  require(!registry.tryReserveWriter(invalid, 1) &&
              !registry.reserveChildFallback(invalid, 1) && probe.polls == 0,
          "invalid lane refused before accounting or polling");
  require(registry.snapshotForTest().valid, "rollback leaves coherent accounts");
}

void mixedCapacityAndCommit() {
  constexpr std::array<CleanupLane, 7> lanes{face, upper, face, upper, face, face, upper};
  constexpr std::array<CleanupKind, 7> kinds{writer, child, child, writer, child, child, child};
  std::array<Probe, 7> probes;
  Registry registry;
  registry.disableAutoWorkerForTest();
  std::array<RegistryReservation, 7> tokens;
  for (std::size_t i = 0; i < tokens.size(); ++i) {
    tokens[i] = reserve(registry, lanes[i], kinds[i], static_cast<std::uint32_t>(i));
    require(bool(tokens[i]), "both writers and multiple same-lane children coexist");
    const auto state = registry.snapshotForTest();
    require(state.valid && state.capacity >= i + 1 && state.pending == 0,
            "pre-grown vector covers every reservation across both lanes");
  }
  expectLane(registry, face, 1, 3, 0, 0);
  expectLane(registry, upper, 1, 2, 0, 0);
  const auto capacity = registry.snapshotForTest().capacity;
  for (const auto i : {5, 3, 0, 6, 1, 2, 4}) {
    auto entry = std::make_unique<FakeCleanup>(kinds[i], probes[i]);
    const auto before = allocations;
    tokens[i].commit(std::move(entry));
    const auto after = allocations;
    require(before == after, "commit inserts owned resource without allocation");
    const auto state = registry.snapshotForTest();
    require(state.valid && state.capacity == capacity && !entry && !tokens[i],
            "mixed commit order retains capacity and consumes exactly one token");
  }
  expectLane(registry, face, 0, 0, 1, 3);
  expectLane(registry, upper, 0, 0, 1, 2);
  for (auto& probe : probes) probe.ready = true;
  require(registry.pump() == 0 && registry.pump() == 0, "global pump drains both lanes");
  for (auto& probe : probes) {
    require(probe.polls == 1 && probe.destructions == 1,
            "global pump destroys each resolved writer and child once");
  }
  expectLane(registry, face, 0, 0, 0, 0);
  expectLane(registry, upper, 0, 0, 0, 0);
}

void allocationFailures() {
  Probe probe;
  Registry registry;
  registry.disableAutoWorkerForTest();
  auto owned = std::make_unique<FakeCleanup>(writer, probe);
  // Fail the actual pending vector allocation at the first reserve.
  failNextAllocation = true;
  auto failed = registry.tryReserveWriter(face, 7);
  require(!failNextAllocation && !failed && owned && probe.destructions == 0,
          "vector allocation failure preserves caller ownership");
  expectLane(registry, face, 0, 0, 0, 0);
  auto other = registry.reserveChildFallback(upper, 1);
  require(bool(other), "other lane proceeds after failed vector growth");

  for (unsigned i = 0; i < 8; ++i) {
    const auto kind = i % 2 ? child : writer;
    registry.setForceNextReserveFailureForTest(face);
    auto independent = registry.tryReserveWriter(upper, 2);
    require(independent && !reserve(registry, face, kind, 7),
            "lane-targeted allocation failure leaves other lane operational");
    expectLane(registry, face, 0, 0, 0, 0);
    expectLane(registry, upper, 1, 1, 0, 0);
    // Force caller-side entry preparation to throw after a successful reserve.
    // Adoption is after preparation. The old owner stays live across unwind.
    Probe prepared;
    auto payload = std::make_unique<int>(7);
    try {
      auto token = reserve(registry, face, kind, 7);
      require(bool(token), "one-shot failure consumed before retry");
      failNextAllocation = true;
      auto entry = std::make_unique<FakeCleanup>(kind, prepared, std::move(payload));
      token.commit(std::move(entry));
      require(false, "entry preparation should throw");
    } catch (const std::bad_alloc&) {
      require(!failNextAllocation && payload && *payload == 7 &&
                  prepared.destructions == 0,
              "failed preparation rolls back before adoption");
    }
    expectLane(registry, face, 0, 0, 0, 0);
    expectLane(registry, upper, 1, 1, 0, 0);
  }
  auto retry = registry.tryReserveWriter(face, 7);
  require(bool(retry), "retry after repeated failures");
  retry.commit(std::move(owned));
  require(!owned && registry.pendingCountForTest(face, writer, 7) == 1,
          "successful retry transfers original resource exactly once");
  probe.ready = true;
  require(registry.pump() == 0 && probe.destructions == 1, "retried entry resolves");
}

void workerAndTeardown() {
  constexpr std::array<CleanupLane, 4> lanes{face, upper, face, upper};
  constexpr std::array<CleanupKind, 4> kinds{writer, writer, child, child};
  std::array<Probe, 4> probes;
  {
    Registry registry;
    std::array<RegistryReservation, 4> tokens;
    for (std::size_t i = 0; i < tokens.size(); ++i) {
      tokens[i] = reserve(registry, lanes[i], kinds[i], 1);
      require(bool(tokens[i]), "reserve mixed teardown entries");
    }
    registry.setForceNextWorkerStartFailureForTest();
    tokens[0].commit(std::make_unique<FakeCleanup>(kinds[0], probes[0]));
    const auto failed = registry.snapshotForTest();
    require(failed.valid && !failed.workerActive && failed.pending == 1 &&
                probes[0].destructions == 0,
            "worker-start failure retains committed entry");
    for (std::size_t i = 1; i < tokens.size(); ++i) {
      tokens[i].commit(std::make_unique<FakeCleanup>(kinds[i], probes[i]));
    }
    require(registry.snapshotForTest().workerActive, "later commit starts worker");
    expectLane(registry, face, 0, 0, 1, 1);
    expectLane(registry, upper, 0, 0, 1, 1);
    // Remain unresolved: teardown joins the running worker, makes a final
    // poll and then drops the residual owners.
  }
  for (const auto& p : probes) {
    require(p.ownerPolls == 1 && p.destructions == 1,
            "final drain polls every residual entry on the teardown thread and destroys it once");
  }

  Registry registry;
  for (std::size_t i = 0; i < probes.size(); ++i) {
    auto token = reserve(registry, lanes[i], kinds[i], 1);
    require(bool(token), "reserve entries before worker drain");
    token.commit(std::make_unique<FakeCleanup>(kinds[i], probes[i]));
  }
  for (auto& probe : probes) probe.ready = true;
  // This timeout is a test watchdog for synthetic callbacks.
  const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(5);
  while (registry.snapshotForTest().workerActive &&
         std::chrono::steady_clock::now() < deadline) {
    std::this_thread::sleep_for(std::chrono::milliseconds(1));
  }
  const auto drained = registry.snapshotForTest();
  require(drained.valid && !drained.workerActive && drained.pending == 0,
          "worker pumps both lanes and exits after drain");
  for (const auto& probe : probes) require(probe.destructions == 2, "worker released second owner");
}

void concurrentAccounting() {
  constexpr std::size_t steps = 512;
  std::array<std::array<Probe, steps>, 2> probes;
  std::array<std::array<bool, steps>, 2> committed{};
  std::mutex startMutex;
  std::condition_variable startCondition;
  unsigned arrived = 0;
  std::atomic<bool> valid{true};
  Registry registry;
  registry.disableAutoWorkerForTest();
  auto exercise = [&](std::size_t thread) {
    const auto home = thread == 0 ? face : upper;
    auto anchor = registry.reserveChildFallback(home, 1);
    {
      std::unique_lock<std::mutex> lock(startMutex);
      ++arrived;
      startCondition.notify_all();
      if (!startCondition.wait_for(lock, std::chrono::seconds(5),
                                   [&] { return arrived == 2; })) {
        valid = false;
        return;
      }
    }
    if (!anchor) valid = false;
    std::mt19937 rng(static_cast<unsigned>(0xC0FFEE + thread));
    for (std::size_t i = 0; i < steps; ++i) {
      const auto lane = rng() % 2 ? face : upper;
      const auto kind = rng() % 2 ? writer : child;
      const bool commit = rng() % 4 != 0;
      auto token = reserve(registry, lane, kind, static_cast<std::uint32_t>(i + 1));
      if (!registry.snapshotForTest().valid || (kind == child && !token)) valid = false;
      if (token && commit) {
        auto& probe = probes[thread][i];
        token.commit(std::make_unique<FakeCleanup>(kind, probe));
        committed[thread][i] = true;
        probe.ready = true;
      } else {
        token.release();
      }
      if (!registry.snapshotForTest().valid) valid = false;
      if (rng() % 3 == 0) {
        registry.pump();
        if (!registry.snapshotForTest().valid) valid = false;
      }
    }
  };
  std::thread first(exercise, 0);
  std::thread second(exercise, 1);
  first.join();
  second.join();

  require(valid && registry.pump() == 0, "seeded concurrent accounting remains coherent");
  for (std::size_t t = 0; t < probes.size(); ++t) {
    for (std::size_t i = 0; i < steps; ++i) {
      require(probes[t][i].destructions == (committed[t][i] ? 1u : 0u),
              "seeded stress releases each committed owner exactly once");
    }
  }
  expectLane(registry, face, 0, 0, 0, 0);
  expectLane(registry, upper, 0, 0, 0, 0);
}
}  // namespace

int main() {
  for (const auto kind : {writer, child}) {
    symmetricIsolation(face, upper, kind);
    symmetricIsolation(upper, face, kind);
  }
  generationRecoveryThroughPump();
  rollbackAndMoves();
  mixedCapacityAndCommit();
  allocationFailures();
  workerAndTeardown();
  concurrentAccounting();
  std::printf("[cleanup-lane-smoke] PASS %u checks (2 threads x 512 seeded operations)\n", checks);
}
