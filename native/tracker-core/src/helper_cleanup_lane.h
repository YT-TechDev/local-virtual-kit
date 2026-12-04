#pragma once

#include <cstdint>

namespace lvk::tracker {

// Closed Native Core identities. Only qualification fixtures select UpperBody.
enum class CleanupLane : std::uint8_t { Face = 0, UpperBody = 1 };
enum class CleanupKind : std::uint8_t { Writer, ChildProcess };

}  // namespace lvk::tracker
