"""Composes the private Pose result envelope line (E4a, Phase D-R1 §5.3).

v0.16.0 Phase E unit E4a. Dependency-free (standard library only). This
module owns only the exact private ``poseResult`` envelope, Option A
(object-form directions; a missing part is an absent property):

    {"type":"poseResult","schemaVersion":1,"requestId":<I>,
     "frameTimestampMs":<I>,"outcome":"observed"|"partialObserved"|"noDetection",
     ["parts":{<partName>:{"x":<N>,"y":<N>,"z":<N>},...},]
     "frameAck":{"sequence":<I>,"payloadBytes":<I>,"checksum":<I>}
     [,"diag":{"inferenceMs":<N>}]}

(One line, compact ASCII, LF-terminated.) No arrays, null, booleans,
numeric strings, raw landmarks, sentinel vectors, or unknown keys are ever
produced. Every input is revalidated here, including the serialized text:
the composer returns one complete validated line or ``None``; it never
returns a partially constructed line.

The parser acceptance cap (``kHelperMaxLineBytes`` = 2048 content bytes) is
unchanged; this composer refuses any content above 2047 bytes (Phase C-R1
T-F06-6).
"""

from __future__ import annotations

import json
import math
import re
from dataclasses import dataclass
from enum import Enum

POSE_RESULT_TYPE = "poseResult"
POSE_RESULT_SCHEMA_VERSION = 1

# Canonical part order (Phase D §7.3); also the serialization order.
POSE_PART_NAMES = (
    "shoulderLine",
    "leftUpperArm",
    "leftForearm",
    "rightUpperArm",
    "rightForearm",
)
_FOREARM_UPPER_ARM = {
    "leftForearm": "leftUpperArm",
    "rightForearm": "rightUpperArm",
}

_INT64_MIN = -(1 << 63)
_INT64_MAX = (1 << 63) - 1
_UINT32_MAX = (1 << 32) - 1
# Mirrors kFramePacketMaxPayloadBytes in helper_frame_packet.h.
_FRAME_PACKET_MAX_PAYLOAD_BYTES = 32 * 1024 * 1024

# Composer emission limit: content bytes excluding the LF. The parser cap
# (kHelperMaxLineBytes = 2048) is one byte larger and is not changed.
MAX_EMITTED_CONTENT_BYTES = 2047

# V-DIR (Phase D §7.4): components finite in [-1, 1]; |norm - 1| <= 1e-3.
_DIRECTION_NORM_TOLERANCE = 1e-3

_INFERENCE_MS_MAX = 999999999.999

_DIRECTION_TOKEN = re.compile(r"-?[01]\.[0-9]{6}")
_INFERENCE_MS_TOKEN = re.compile(r"[0-9]{1,9}\.[0-9]{3}")

_TOP_LEVEL_REQUIRED_KEYS = frozenset(
    {"type", "schemaVersion", "requestId", "frameTimestampMs", "outcome", "frameAck"}
)
_TOP_LEVEL_OPTIONAL_KEYS = frozenset({"parts", "diag"})


class PoseResultOutcome(Enum):
    OBSERVED = "observed"
    PARTIAL_OBSERVED = "partialObserved"
    NO_DETECTION = "noDetection"


@dataclass(frozen=True)
class PoseDirection:
    """One unit direction in Camera Frame C."""

    x: float
    y: float
    z: float


@dataclass(frozen=True)
class PoseFrameAck:
    sequence: int
    payload_bytes: int
    checksum: int


def pose_outcome_for_part_count(part_count: int) -> PoseResultOutcome | None:
    """observed = 5 parts, partialObserved = 1-4, noDetection = 0."""
    if type(part_count) is not int:
        return None
    if part_count == len(POSE_PART_NAMES):
        return PoseResultOutcome.OBSERVED
    if 1 <= part_count < len(POSE_PART_NAMES):
        return PoseResultOutcome.PARTIAL_OBSERVED
    if part_count == 0:
        return PoseResultOutcome.NO_DETECTION
    return None


def satisfies_v_dir(x: object, y: object, z: object) -> bool:
    """V-DIR over exact floats: finite, each in [-1, 1], |norm - 1| <= 1e-3."""
    for value in (x, y, z):
        if type(value) is not float:
            return False
        if not math.isfinite(value):
            return False
        if not (-1.0 <= value <= 1.0):
            return False
    norm = math.sqrt(x * x + y * y + z * z)
    return abs(norm - 1.0) <= _DIRECTION_NORM_TOLERANCE


def _is_int_in(value: object, low: int, high: int) -> bool:
    return type(value) is int and low <= value <= high


def _format_direction(direction: PoseDirection) -> tuple[str, str, str] | None:
    """Formats with six fixed decimals and revalidates the serialized values."""
    if type(direction) is not PoseDirection:
        return None
    if not satisfies_v_dir(direction.x, direction.y, direction.z):
        return None
    tokens = []
    for value in (direction.x, direction.y, direction.z):
        token = "%.6f" % value
        if _DIRECTION_TOKEN.fullmatch(token) is None:
            return None
        tokens.append(token)
    parsed = tuple(float(token) for token in tokens)
    if not satisfies_v_dir(*parsed):
        return None
    return tokens[0], tokens[1], tokens[2]


def _format_inference_ms(inference_ms: float) -> str | None:
    if type(inference_ms) is not float or not math.isfinite(inference_ms):
        return None
    clamped = min(max(inference_ms, 0.0), _INFERENCE_MS_MAX)
    token = "%.3f" % clamped
    if _INFERENCE_MS_TOKEN.fullmatch(token) is None:
        return None
    return token


def _validated_parts(
    parts: object,
) -> list[tuple[str, tuple[str, str, str]]] | None:
    if type(parts) is not tuple:
        return None
    formatted: list[tuple[str, tuple[str, str, str]]] = []
    previous_index = -1
    names: set[str] = set()
    for entry in parts:
        if type(entry) is not tuple or len(entry) != 2:
            return None
        name, direction = entry
        if type(name) is not str or name not in POSE_PART_NAMES:
            return None
        index = POSE_PART_NAMES.index(name)
        if index <= previous_index:
            return None  # duplicate or non-canonical order
        previous_index = index
        tokens = _format_direction(direction)
        if tokens is None:
            return None
        if name == "shoulderLine" and not float(tokens[0]) > 0.0:
            return None  # V-HEMI on the serialized value (strict)
        names.add(name)
        formatted.append((name, tokens))
    for forearm, upper_arm in _FOREARM_UPPER_ARM.items():
        if forearm in names and upper_arm not in names:
            return None  # V-DEP
    return formatted


def _finalize_line(content: object) -> str | None:
    """Applies the emission grammar and the 2047-byte content limit."""
    if type(content) is not str:
        return None
    if "\r" in content or "\n" in content:
        return None
    try:
        encoded = content.encode("ascii")
    except UnicodeEncodeError:
        return None
    if len(encoded) > MAX_EMITTED_CONTENT_BYTES:
        return None
    return content + "\n"


class _DuplicateKeyError(ValueError):
    pass


def _strict_pairs(pairs: list) -> dict:
    result: dict = {}
    for key, value in pairs:
        if key in result:
            raise _DuplicateKeyError("duplicate key")
        result[key] = value
    return result


def _reject_constant(token: str) -> None:
    raise ValueError("non-finite constant")


def _verify_serialized(
    content: str,
    *,
    request_id: int,
    frame_timestamp_ms: int,
    outcome: PoseResultOutcome,
    formatted_parts: list[tuple[str, tuple[str, str, str]]],
    frame_ack: PoseFrameAck,
    inference_token: str | None,
) -> bool:
    """Re-parses the composed text strictly and checks it field by field."""
    try:
        document = json.loads(
            content, object_pairs_hook=_strict_pairs, parse_constant=_reject_constant
        )
    except (ValueError, RecursionError):
        return False
    if type(document) is not dict:
        return False
    keys = frozenset(document.keys())
    if not _TOP_LEVEL_REQUIRED_KEYS <= keys:
        return False
    if not keys <= _TOP_LEVEL_REQUIRED_KEYS | _TOP_LEVEL_OPTIONAL_KEYS:
        return False
    if document["type"] != POSE_RESULT_TYPE:
        return False
    if type(document["schemaVersion"]) is not int or document["schemaVersion"] != 1:
        return False
    if type(document["requestId"]) is not int or document["requestId"] != request_id:
        return False
    if (
        type(document["frameTimestampMs"]) is not int
        or document["frameTimestampMs"] != frame_timestamp_ms
    ):
        return False
    if document["outcome"] != outcome.value:
        return False

    if formatted_parts:
        parts = document.get("parts")
        if type(parts) is not dict:
            return False
        if list(parts.keys()) != [name for name, _ in formatted_parts]:
            return False
        for name, tokens in formatted_parts:
            part = parts[name]
            if type(part) is not dict or list(part.keys()) != ["x", "y", "z"]:
                return False
            for axis, token in zip(("x", "y", "z"), tokens):
                if type(part[axis]) is not float or part[axis] != float(token):
                    return False
    elif "parts" in document:
        return False

    ack = document["frameAck"]
    if type(ack) is not dict or list(ack.keys()) != ["sequence", "payloadBytes", "checksum"]:
        return False
    if (ack["sequence"], ack["payloadBytes"], ack["checksum"]) != (
        frame_ack.sequence,
        frame_ack.payload_bytes,
        frame_ack.checksum,
    ):
        return False
    if any(type(ack[key]) is not int for key in ack):
        return False

    if inference_token is None:
        return "diag" not in document
    diag = document.get("diag")
    if type(diag) is not dict or list(diag.keys()) != ["inferenceMs"]:
        return False
    if type(diag["inferenceMs"]) is not float or diag["inferenceMs"] != float(inference_token):
        return False
    return True


def compose_pose_result_line(
    *,
    request_id: int,
    frame_timestamp_ms: int,
    outcome: PoseResultOutcome,
    parts: tuple,
    frame_ack: PoseFrameAck,
    inference_ms: float | None,
) -> str | None:
    """Returns one complete, validated ``poseResult`` line, or ``None``.

    ``parts`` is an exact tuple of ``(name, PoseDirection)`` pairs in
    canonical order. ``inference_ms`` is diagnostic only; ``None`` omits
    ``diag``. Exact built-in types are required everywhere (no bool or
    numeric coercion).
    """
    if not _is_int_in(request_id, 1, _INT64_MAX):
        return None
    if not _is_int_in(frame_timestamp_ms, _INT64_MIN, _INT64_MAX):
        return None
    if type(outcome) is not PoseResultOutcome:
        return None
    if type(frame_ack) is not PoseFrameAck:
        return None
    if not _is_int_in(frame_ack.sequence, 1, _INT64_MAX):
        return None
    if frame_ack.sequence != request_id:
        return None
    if not _is_int_in(frame_ack.payload_bytes, 1, _FRAME_PACKET_MAX_PAYLOAD_BYTES):
        return None
    if not _is_int_in(frame_ack.checksum, 0, _UINT32_MAX):
        return None

    formatted_parts = _validated_parts(parts)
    if formatted_parts is None:
        return None
    if pose_outcome_for_part_count(len(formatted_parts)) is not outcome:
        return None

    inference_token: str | None = None
    if inference_ms is not None:
        inference_token = _format_inference_ms(inference_ms)
        if inference_token is None:
            return None

    pieces = [
        '{"type":"poseResult","schemaVersion":1',
        ',"requestId":%d' % request_id,
        ',"frameTimestampMs":%d' % frame_timestamp_ms,
        ',"outcome":"%s"' % outcome.value,
    ]
    if formatted_parts:
        part_texts = [
            '"%s":{"x":%s,"y":%s,"z":%s}' % (name, tokens[0], tokens[1], tokens[2])
            for name, tokens in formatted_parts
        ]
        pieces.append(',"parts":{' + ",".join(part_texts) + "}")
    pieces.append(
        ',"frameAck":{"sequence":%d,"payloadBytes":%d,"checksum":%d}'
        % (frame_ack.sequence, frame_ack.payload_bytes, frame_ack.checksum)
    )
    if inference_token is not None:
        pieces.append(',"diag":{"inferenceMs":%s}' % inference_token)
    pieces.append("}")
    content = "".join(pieces)

    if not _verify_serialized(
        content,
        request_id=request_id,
        frame_timestamp_ms=frame_timestamp_ms,
        outcome=outcome,
        formatted_parts=formatted_parts,
        frame_ack=frame_ack,
        inference_token=inference_token,
    ):
        return None
    return _finalize_line(content)
