// Shared Host/Origin policy vectors for the MotionFrame bridges
// (Phase D-R1 OP-1..OP-6, owner decision OD-D7).
//
// Pure synthetic data. Used by the standalone P2-O checker
// (`check-motion-ws-origin-policy.mjs`) and the Electron P3-O checker
// (`check-electron-motion-bridge-origin-policy.mjs`), so both bridges are
// qualified against the same requests. The expected contract is written out
// here as literals and is never imported from a bridge implementation.
// Importing this module has no side effects.
import crypto from "node:crypto";

export const POLICY_PATH = "/motion";
export const SECRET_MARKER = "lvkPolicyMarker5c1e";

// Adopted allowlists (OP-2, OP-3). Exact strings.
export const POLICY_HOSTS = Object.freeze([
  "127.0.0.1:45731",
  "localhost:45731",
]);
export const POLICY_ORIGINS = Object.freeze([
  "http://localhost:5173",
  "http://127.0.0.1:5173",
]);

const buildRejectionResponse = (status, body) =>
  Buffer.from(
    `HTTP/1.1 ${status}\r\n` +
      "Connection: close\r\n" +
      "Content-Type: text/plain; charset=utf-8\r\n" +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      "\r\n" +
      body,
    "latin1",
  );

// Adopted fixed rejection responses (CR-5): exact bytes, each <= 160 B.
export const EXPECTED_REJECTION_RESPONSES = Object.freeze({
  400: buildRejectionResponse("400 Bad Request", "Bad Request\n"),
  403: buildRejectionResponse("403 Forbidden", "Forbidden\n"),
  404: buildRejectionResponse("404 Not Found", "Not Found\n"),
  426: buildRejectionResponse("426 Upgrade Required", "Upgrade Required\n"),
  503: buildRejectionResponse(
    "503 Service Unavailable",
    "Service Unavailable\n",
  ),
});

// ---- request construction ---------------------------------------------------

export const ALLOWED_HOST_LINE = `Host: ${POLICY_HOSTS[0]}`;
export const UPGRADE_LINES = (key) => [
  "Upgrade: websocket",
  "Connection: Upgrade",
  `Sec-WebSocket-Key: ${key}`,
  "Sec-WebSocket-Version: 13",
];

/**
 * Builds a raw handshake. `policyLines` are emitted verbatim (in order)
 * before the standard upgrade lines; nothing is normalized.
 */
export const buildRequest = (
  policyLines,
  {
    path = POLICY_PATH,
    upgrade = true,
    key = crypto.randomBytes(16).toString("base64"),
  } = {},
) =>
  `GET ${path} HTTP/1.1\r\n` +
  [...policyLines, ...(upgrade ? UPGRADE_LINES(key) : [])]
    .map((line) => `${line}\r\n`)
    .join("") +
  "\r\n";

export const hostLine = (value) => `Host: ${value}`;
export const originLine = (value) => `Origin: ${value}`;
// ===========================================================================
// Case tables (synthetic)
// ===========================================================================

export const ALLOWED_COMBINATIONS = POLICY_HOSTS.flatMap((host) => [
  ...POLICY_ORIGINS.map((origin) => ({
    name: `Host ${host} + Origin ${origin}`,
    lines: [hostLine(host), originLine(origin)],
  })),
  { name: `Host ${host} + Origin absent`, lines: [hostLine(host)] },
]);

export const ALLOWED_SYNTAX_VARIANTS = [
  {
    name: "upper-case header names",
    lines: ["HOST: localhost:45731", "ORIGIN: http://localhost:5173"],
  },
  {
    name: "mixed-case header names",
    lines: ["hOsT: 127.0.0.1:45731", "oRiGiN: http://127.0.0.1:5173"],
  },
  {
    name: "Origin before Host",
    lines: ["Origin: http://localhost:5173", "Host: 127.0.0.1:45731"],
  },
  {
    name: "no optional whitespace",
    lines: ["Host:127.0.0.1:45731", "Origin:http://localhost:5173"],
  },
  {
    name: "leading and trailing SP",
    lines: ["Host:   localhost:45731   ", "Origin:   http://localhost:5173  "],
  },
  {
    name: "leading and trailing HTAB",
    lines: ["Host:\t127.0.0.1:45731\t", "Origin:\t\thttp://127.0.0.1:5173\t"],
  },
  {
    name: "mixed SP/HTAB optional whitespace",
    lines: [
      "Host: \t localhost:45731 \t",
      "Origin:\t http://localhost:5173 \t",
    ],
  },
];

// Values for the Host header that must be rejected with 400.
export const REJECTED_HOST_VALUES = [
  ["empty", ""],
  ["whitespace only", "  \t "],
  ["external host", "example.com"],
  ["external host with port", "example.com:45731"],
  ["DNS-rebinding name", "rebind.attacker.example:45731"],
  ["DNS-rebinding loopback alias", "127.0.0.1.nip.io:45731"],
  ["wrong port 127.0.0.1", "127.0.0.1:45732"],
  ["wrong port localhost", "localhost:80"],
  ["Vite port", "localhost:5173"],
  ["missing port 127.0.0.1", "127.0.0.1"],
  ["missing port localhost", "localhost"],
  ["empty port", "127.0.0.1:"],
  ["port prefix lookalike", "127.0.0.1:457311"],
  ["port truncation lookalike", "127.0.0.1:4573"],
  ["leading-zero port", "localhost:045731"],
  ["prefix lookalike", "x127.0.0.1:45731"],
  ["suffix lookalike", "localhost:45731.attacker.example"],
  ["subdomain of localhost", "evil.localhost:45731"],
  ["trailing dot", "localhost.:45731"],
  ["trailing slash", "localhost:45731/"],
  ["userinfo", "user@127.0.0.1:45731"],
  ["short loopback form", "127.1:45731"],
  ["hex loopback form", "0x7f.0.0.1:45731"],
  ["other loopback address", "127.0.0.2:45731"],
  ["upper-case value", "LOCALHOST:45731"],
  ["capitalized value", "Localhost:45731"],
  ["IPv6 loopback", "[::1]:45731"],
  ["IPv6 mapped loopback", "[::ffff:127.0.0.1]:45731"],
  ["comma-separated allowed values", "127.0.0.1:45731, localhost:45731"],
  ["comma-separated with external", "127.0.0.1:45731,example.com"],
  ["interior space", "127.0.0.1 :45731"],
  ["NBSP suffix", "127.0.0.1:45731 "],
  ["NBSP prefix", " localhost:45731"],
  ["ideographic space suffix", "localhost:45731　"],
  ["BOM prefix", "﻿127.0.0.1:45731"],
  ["line separator suffix", "127.0.0.1:45731 "],
  ["NUL suffix", "127.0.0.1:45731\u0000"],
  ["VT suffix", "127.0.0.1:45731\u000b"],
  ["FF prefix", "\u000clocalhost:45731"],
  ["DEL suffix", "localhost:45731\u007f"],
  ["marker value", `${SECRET_MARKER}.example:45731`],
];

// Values for a present Origin header that must be rejected with 403.
export const REJECTED_ORIGIN_VALUES = [
  ["empty", ""],
  ["whitespace only", " \t "],
  ["literal null", "null"],
  ["external origin", "http://attacker.example"],
  ["external https origin", "https://attacker.example"],
  ["https localhost", "https://localhost:5173"],
  ["https 127.0.0.1", "https://127.0.0.1:5173"],
  ["vite preview port localhost", "http://localhost:4173"],
  ["vite preview port 127.0.0.1", "http://127.0.0.1:4173"],
  ["wrong port", "http://localhost:5174"],
  ["bridge port", "http://127.0.0.1:45731"],
  ["no port", "http://localhost"],
  ["no port 127.0.0.1", "http://127.0.0.1"],
  ["port prefix lookalike", "http://localhost:51730"],
  ["port truncation lookalike", "http://localhost:517"],
  ["leading-zero port", "http://localhost:05173"],
  ["trailing slash", "http://localhost:5173/"],
  ["path", "http://localhost:5173/motion"],
  ["query", "http://localhost:5173?mode=obs"],
  ["path and query", "http://localhost:5173/?mode=obs&source=native"],
  ["fragment", "http://localhost:5173#x"],
  ["subdomain", "http://sub.localhost:5173"],
  ["deceptive suffix", "http://localhost.attacker.example:5173"],
  ["deceptive port suffix", "http://localhost:5173.attacker.example"],
  ["trailing dot", "http://localhost.:5173"],
  ["embedded allowed origin", "http://attacker.example/http://localhost:5173"],
  ["userinfo", "http://user@localhost:5173"],
  ["userinfo with password", "http://user:pw@127.0.0.1:5173"],
  [
    "comma-separated with external",
    "http://localhost:5173, http://attacker.example",
  ],
  [
    "comma-separated allowed values",
    "http://localhost:5173,http://127.0.0.1:5173",
  ],
  [
    "space-separated allowed values",
    "http://localhost:5173 http://127.0.0.1:5173",
  ],
  ["upper-case value", "HTTP://LOCALHOST:5173"],
  ["upper-case host", "http://LOCALHOST:5173"],
  ["upper-case scheme", "Http://localhost:5173"],
  ["IPv6 loopback", "http://[::1]:5173"],
  ["other loopback address", "http://127.0.0.2:5173"],
  ["websocket scheme", "ws://localhost:5173"],
  ["file origin", "file://"],
  ["extension origin", "chrome-extension://abcdefghijklmnop"],
  ["scheme-relative", "//localhost:5173"],
  ["no scheme", "localhost:5173"],
  ["NBSP suffix", "http://localhost:5173 "],
  ["NBSP prefix", " http://localhost:5173"],
  ["ideographic space suffix", "http://127.0.0.1:5173　"],
  ["BOM prefix", "﻿http://localhost:5173"],
  ["line separator suffix", "http://localhost:5173 "],
  ["paragraph separator suffix", "http://localhost:5173 "],
  ["NUL suffix", "http://localhost:5173\u0000"],
  ["VT prefix", "\u000bhttp://localhost:5173"],
  ["FF suffix", "http://localhost:5173\u000c"],
  ["DEL suffix", "http://localhost:5173\u007f"],
  ["marker value", `http://${SECRET_MARKER}.example`],
];

// Duplicate and ambiguous policy headers: always 400, never authorized.
export const DUPLICATE_CASES = [
  {
    name: "duplicate identical Host",
    lines: [ALLOWED_HOST_LINE, ALLOWED_HOST_LINE],
  },
  {
    name: "duplicate conflicting Host (allowed first)",
    lines: [ALLOWED_HOST_LINE, "Host: attacker.example:45731"],
  },
  {
    name: "duplicate conflicting Host (allowed last)",
    lines: ["Host: attacker.example:45731", ALLOWED_HOST_LINE],
  },
  {
    name: "duplicate Host with mixed-case names",
    lines: ["Host: 127.0.0.1:45731", "hOST: localhost:45731"],
  },
  {
    name: "duplicate Host with an allowed Origin",
    lines: [
      "Host: attacker.example",
      "Host: localhost:45731",
      "Origin: http://localhost:5173",
    ],
  },
  {
    name: "duplicate Host where the second is empty",
    lines: [ALLOWED_HOST_LINE, "Host:"],
  },
  {
    name: "duplicate identical Origin",
    lines: [
      ALLOWED_HOST_LINE,
      "Origin: http://localhost:5173",
      "Origin: http://localhost:5173",
    ],
  },
  {
    name: "duplicate conflicting Origin (allowed last)",
    lines: [
      ALLOWED_HOST_LINE,
      "Origin: http://attacker.example",
      "Origin: http://localhost:5173",
    ],
  },
  {
    name: "duplicate conflicting Origin (allowed first)",
    lines: [
      ALLOWED_HOST_LINE,
      "Origin: http://localhost:5173",
      "Origin: http://attacker.example",
    ],
  },
  {
    name: "duplicate Origin where the second is empty",
    lines: [ALLOWED_HOST_LINE, "Origin: http://localhost:5173", "Origin:"],
  },
  {
    name: "duplicate Origin with mixed-case names",
    lines: [
      ALLOWED_HOST_LINE,
      "Origin: http://localhost:5173",
      "ORIGIN: http://127.0.0.1:5173",
    ],
  },
  {
    name: "duplicate Origin with an allowed Host",
    lines: [
      "Host: localhost:45731",
      "origin: http://127.0.0.1:5173",
      "Origin: http://127.0.0.1:5173",
    ],
  },
  {
    name: "duplicate Origin without Host",
    lines: ["Origin: http://localhost:5173", "Origin: http://localhost:5173"],
  },
  {
    name: "duplicate Host and duplicate Origin",
    lines: [
      ALLOWED_HOST_LINE,
      ALLOWED_HOST_LINE,
      "Origin: http://localhost:5173",
      "Origin: http://localhost:5173",
    ],
  },
];

// Malformed header syntax: rejected as unparseable (400); never skipped.
export const MALFORMED_CASES = [
  {
    name: "SP before colon on Host",
    lines: ["Host : 127.0.0.1:45731"],
  },
  {
    name: "HTAB before colon on Origin (disallowed value)",
    lines: [ALLOWED_HOST_LINE, "Origin\t: http://attacker.example"],
  },
  {
    name: "SP before colon on Origin (allowed value)",
    lines: [ALLOWED_HOST_LINE, "Origin : http://localhost:5173"],
  },
  {
    name: "leading SP on Host name",
    lines: [" Host: 127.0.0.1:45731"],
  },
  {
    name: "Origin line without colon",
    lines: [ALLOWED_HOST_LINE, "Origin http://attacker.example"],
  },
  {
    name: "unrelated line without colon",
    lines: [ALLOWED_HOST_LINE, "garbage-line"],
  },
  {
    name: "obs-fold continuation after allowed Origin (SP)",
    lines: [
      ALLOWED_HOST_LINE,
      "Origin: http://localhost:5173",
      " .attacker.example",
    ],
  },
  {
    name: "obs-fold continuation after allowed Origin (HTAB)",
    lines: [
      ALLOWED_HOST_LINE,
      "Origin: http://localhost:5173",
      "\t, http://attacker.example",
    ],
  },
  {
    name: "obs-fold continuation after allowed Host",
    lines: ["Host: 127.0.0.1:45731", " attacker.example"],
  },
  {
    name: "obs-fold line carrying a second Origin",
    lines: [ALLOWED_HOST_LINE, "X-Note: a", " Origin: http://attacker.example"],
  },
  {
    name: "bare LF smuggling an Origin line",
    lines: [ALLOWED_HOST_LINE, "X-Note: a\nOrigin: http://attacker.example"],
  },
  {
    name: "bare LF smuggling a Host line",
    lines: ["X-Note: a\nHost: attacker.example", ALLOWED_HOST_LINE],
  },
  {
    name: "bare CR inside Origin value",
    lines: [ALLOWED_HOST_LINE, "Origin: http://localhost:5173\rX: y"],
  },
  {
    name: "empty header name",
    lines: [ALLOWED_HOST_LINE, ": http://attacker.example"],
  },
  {
    name: "non-ASCII lookalike Origin name",
    lines: [ALLOWED_HOST_LINE, "Orİgin: http://attacker.example"],
  },
  {
    name: "NUL in header name",
    lines: [ALLOWED_HOST_LINE, "Origin\u0000: http://attacker.example"],
  },
  {
    name: "separator character in header name",
    lines: [ALLOWED_HOST_LINE, "Origin/x: http://attacker.example"],
  },
];

// ===========================================================================
// Flat request/outcome contract, for running the same vectors against more
// than one bridge implementation (cross-bridge parity).
// ===========================================================================

const withMethod = (request, method) => request.replace(/^GET /, `${method} `);

const FOREIGN_ORIGIN_LINE = "Origin: http://attacker.example";
const FOREIGN_HOST_LINE = "Host: attacker.example:45731";

const handshakeOfSize = (totalBytes) => {
  const lines = [ALLOWED_HOST_LINE, `Origin: ${POLICY_ORIGINS[0]}`];
  const base = buildRequest([...lines, "X-Pad: "], {
    key: "AAAAAAAAAAAAAAAAAAAAAA==",
  });
  const request = buildRequest(
    [...lines, `X-Pad: ${"p".repeat(totalBytes - Buffer.byteLength(base))}`],
    { key: "AAAAAAAAAAAAAAAAAAAAAA==" },
  );

  if (Buffer.byteLength(request) !== totalBytes) {
    throw new Error("padded handshake size");
  }

  return request;
};

const invalidUtf8OriginRequest = () => {
  const bytes = Buffer.from(
    buildRequest([ALLOWED_HOST_LINE, "Origin: @@"]),
    "latin1",
  );
  const index = bytes.indexOf("@@");
  return Buffer.concat([
    bytes.subarray(0, index),
    Buffer.from(POLICY_ORIGINS[0], "latin1"),
    Buffer.from([0xa0]),
    bytes.subarray(index + 2),
  ]);
};

// Full cross product of the allowed syntax dimensions: both Host values x
// both Origin values or no Origin x header-name case x SP/HTAB optional
// whitespace x header order.
const NAME_CASES = [
  ["lower", (name) => name.toLowerCase()],
  ["upper", (name) => name.toUpperCase()],
  ["mixed", (name) => (name === "Host" ? "hOsT" : "oRiGiN")],
];
const OPTIONAL_WHITESPACE = [
  ["none", "", ""],
  ["SP", "  ", " "],
  ["HTAB", "	", "		"],
  ["SP/HTAB", " 	", "	 "],
];

export const ALLOWED_CROSS_PRODUCT = POLICY_HOSTS.flatMap((host) =>
  [...POLICY_ORIGINS, null].flatMap((origin) =>
    NAME_CASES.flatMap(([caseName, applyCase]) =>
      OPTIONAL_WHITESPACE.flatMap(([wsName, before, after]) =>
        [false, true].map((originFirst) => {
          const hostField = `${applyCase("Host")}:${before}${host}${after}`;
          const originField =
            origin === null
              ? null
              : `${applyCase("Origin")}:${before}${origin}${after}`;
          const fields =
            originField === null
              ? [hostField]
              : originFirst
                ? [originField, hostField]
                : [hostField, originField];
          return {
            name: `cross: Host ${host}, Origin ${origin ?? "absent"}, ${caseName} names, ${wsName} OWS, ${originFirst ? "Origin first" : "Host first"}`,
            lines: fields,
          };
        }),
      ),
    ),
  ),
).filter(
  // Without Origin, header order is a single case.
  ({ name }) =>
    !(name.includes("Origin absent") && name.endsWith("Origin first")),
);

/**
 * Every request is built fresh (random WebSocket keys). `expected` is the
 * adopted outcome: "101" for an upgrade, otherwise the fixed rejection
 * status (first matching precedence rule wins). Capacity-dependent cases
 * (503) need connection state and are not part of this stateless list.
 */
export const buildPolicyVectors = () => [
  // A. Allowed (OP-2, OP-3, OP-4; OP-1 name case, SP/HTAB trimming, order).
  ...[
    ...ALLOWED_COMBINATIONS,
    ...ALLOWED_SYNTAX_VARIANTS,
    ...ALLOWED_CROSS_PRODUCT,
  ].map(({ name, lines }) => ({
    group: "allowed",
    name,
    request: buildRequest(lines),
    expected: "101",
  })),
  {
    group: "allowed",
    name: "exactly 4096 B first chunk",
    request: handshakeOfSize(4096),
    expected: "101",
  },
  // B. Host (OP-2) -> 400.
  ...[[], [`Origin: ${POLICY_ORIGINS[0]}`], [FOREIGN_ORIGIN_LINE]].map(
    (originLines) => ({
      group: "host",
      name: `missing Host with ${originLines[0] ?? "no Origin"}`,
      request: buildRequest(originLines),
      expected: "400",
    }),
  ),
  ...REJECTED_HOST_VALUES.flatMap(([label, value]) =>
    [[], ...POLICY_ORIGINS.map((origin) => [originLine(origin)])].map(
      (originLines) => ({
        group: "host",
        name: `Host ${label} with ${originLines[0] ?? "no Origin"}`,
        request: buildRequest([hostLine(value), ...originLines]),
        expected: "400",
      }),
    ),
  ),
  // C. Origin present but not allowlisted (OP-3) -> 403.
  ...REJECTED_ORIGIN_VALUES.flatMap(([label, value]) =>
    POLICY_HOSTS.map((host) => ({
      group: "origin",
      name: `Origin ${label} with Host ${host}`,
      request: buildRequest([hostLine(host), originLine(value)]),
      expected: "403",
    })),
  ),
  {
    group: "origin",
    name: "allowed Origin followed by an invalid UTF-8 byte",
    request: invalidUtf8OriginRequest(),
    expected: "403",
  },
  // D. Duplicate (OP-1) and malformed header lines -> 400.
  ...DUPLICATE_CASES.map(({ name, lines }) => ({
    group: "duplicate",
    name,
    request: buildRequest(lines),
    expected: "400",
  })),
  ...MALFORMED_CASES.map(({ name, lines }) => ({
    group: "malformed",
    name,
    request: buildRequest(lines),
    expected: "400",
  })),
  {
    group: "malformed",
    name: "missing header terminator",
    request: buildRequest([ALLOWED_HOST_LINE]).slice(0, -2),
    expected: "400",
  },
  {
    group: "malformed",
    name: "4097 B first chunk with allowed Host and Origin",
    request: handshakeOfSize(4097),
    expected: "400",
  },
  // E. Precedence across overlapping invalid conditions.
  {
    group: "precedence",
    name: "duplicate Host + wrong path -> 400",
    request: buildRequest([ALLOWED_HOST_LINE, ALLOWED_HOST_LINE], {
      path: "/other",
    }),
    expected: "400",
  },
  {
    group: "precedence",
    name: "duplicate Origin + no upgrade -> 400",
    request: buildRequest(
      [ALLOWED_HOST_LINE, FOREIGN_ORIGIN_LINE, FOREIGN_ORIGIN_LINE],
      { upgrade: false },
    ),
    expected: "400",
  },
  {
    group: "precedence",
    name: "malformed line + wrong method and path -> 400",
    request: withMethod(
      buildRequest([ALLOWED_HOST_LINE, "Origin : x"], { path: "/other" }),
      "POST",
    ),
    expected: "400",
  },
  {
    group: "precedence",
    name: "obs-fold + no upgrade -> 400",
    request: buildRequest([ALLOWED_HOST_LINE, " folded"], { upgrade: false }),
    expected: "400",
  },
  {
    group: "precedence",
    name: "wrong path + invalid Host and Origin -> 404",
    request: buildRequest([FOREIGN_HOST_LINE, FOREIGN_ORIGIN_LINE], {
      path: "/other",
    }),
    expected: "404",
  },
  {
    group: "precedence",
    name: "wrong method + invalid Origin -> 404",
    request: withMethod(
      buildRequest([ALLOWED_HOST_LINE, FOREIGN_ORIGIN_LINE]),
      "POST",
    ),
    expected: "404",
  },
  {
    group: "precedence",
    name: "wrong path + missing Host -> 404",
    request: buildRequest([], { path: "/other" }),
    expected: "404",
  },
  {
    group: "precedence",
    name: "no upgrade + invalid Host and Origin -> 426",
    request: buildRequest([FOREIGN_HOST_LINE, FOREIGN_ORIGIN_LINE], {
      upgrade: false,
    }),
    expected: "426",
  },
  {
    group: "precedence",
    name: "no upgrade + missing Host -> 426",
    request: buildRequest([], { upgrade: false }),
    expected: "426",
  },
  {
    group: "precedence",
    name: "invalid Host + invalid Origin -> 400",
    request: buildRequest([FOREIGN_HOST_LINE, FOREIGN_ORIGIN_LINE]),
    expected: "400",
  },
  {
    group: "precedence",
    name: "empty Host + empty Origin -> 400",
    request: buildRequest(["Host:", "Origin:"]),
    expected: "400",
  },
  {
    group: "precedence",
    name: "missing Host + literal null Origin -> 400",
    request: buildRequest(["Origin: null"]),
    expected: "400",
  },
];
