#!/usr/bin/env node
// v0.16.0 Phase E / E0d (Phase C-R2 §3.1, §3.4, §8.1 R-CONT-1; adopted
// OD-17(b); Phase D-R2 §3.2): containment-mode selection qualification.
//
// Usage:
//   node tools/check-native-containment-setup.mjs --static [--root <tree>] [--expect-detected <MCxx>]
//   node tools/check-native-containment-setup.mjs <containment-setup-smoke> <synthetic-helper> [--only <id,...>]
//   node tools/check-native-containment-setup.mjs <containment-setup-smoke> <synthetic-helper> --expect-detected <MCxx>
//   node tools/check-native-containment-setup.mjs --apply-mutation <MCxx> <isolated-tree-root>
//   node tools/check-native-containment-setup.mjs --list-mutations
//   node tools/check-native-containment-setup.mjs --oracle-self-test
//
// --static runs the structural checks (CS01-CS07) on this checkout or on
// --root. The runtime run executes every applicable row and case of
// lvk-helper-containment-setup-smoke in its own fresh process under a finite
// watchdog (the decision is process-wide and final). Each "select" row is
// compared with this checker's own expectation table (the oracle), computed
// from the row inputs and the actual host platform; rows that name another
// platform are simulated, and are reported as such. A row or case passes
// only with the expected exit status, its expected output, and no failed
// assertion. --expect-detected inverts the check for a mutated tree: every
// listed row or case must fail through the control's intended assertion (a
// watchdog expiry, a crash, or another assertion alone is never a
// detection). --apply-mutation edits an isolated copy (never this checkout)
// with exact single-occurrence replacements.
//
// Output holds fixed tokens and counts only: no pid, HANDLE value, path,
// error code, or raw helper output. Runtime rows run on Windows and Linux
// only; elsewhere they are reported as not run.
import { spawn } from "node:child_process";
import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const PREFIX = "[containment-setup-check]";
const OUTPUT_LIMIT = 1 << 20;
const WATCHDOG_MS = 60000;
const SMOKE_PREFIX = "[helper-containment-setup-smoke] ";
const REPORT_PREFIX = "[containment-setup] ";
const ABORT_DIAGNOSTIC =
  "[multi-region] containment unavailable; startup aborted";

const SRC = "native/tracker-core/src";
const FILES = {
  header: `${SRC}/containment_setup.h`,
  source: `${SRC}/containment_setup.cpp`,
  smoke: `${SRC}/helper_containment_setup_smoke.cpp`,
  main: `${SRC}/main.cpp`,
  backend: `${SRC}/tracking_backend.cpp`,
  cmake: "native/tracker-core/CMakeLists.txt",
  workflow: ".github/workflows/native-ci.yml",
};
const HOST =
  process.platform === "win32"
    ? "windows"
    : process.platform === "linux"
      ? "linux"
      : process.platform === "darwin"
        ? "macos"
        : "unsupported";

// ---------------------------------------------------------------------------
// Rows. A "select" row establishes one decision; a "boundary" row runs the
// owned startup boundary. platform "host" uses the production establish
// path for the build target; any other platform is simulated.
// [id, case, platform, request, qualified, prerequisite, setupFault, covers]
// ---------------------------------------------------------------------------
const ROWS = [
  ["R01", "select", "host", "face-only", 0, 0, "none", "C01"],
  ["R02", "select", "host", "face-only", 1, 1, "none", "C01"],
  ["R03", "select", "macos", "face-only", 1, 1, "none", "C01 (simulated)"],
  [
    "R04",
    "select",
    "host",
    "multi-region",
    1,
    1,
    "none",
    "C02 (windows) / C04 (linux)",
  ],
  [
    "R05",
    "select",
    "host",
    "multi-region",
    0,
    1,
    "none",
    "C05 unqualified host",
  ],
  [
    "R06",
    "select",
    "host",
    "multi-region",
    0,
    0,
    "none",
    "C05 unqualified host",
  ],
  [
    "R07",
    "select",
    "host",
    "multi-region",
    1,
    0,
    "none",
    "C06 prerequisite (host)",
  ],
  [
    "R08",
    "select",
    "host",
    "multi-region",
    1,
    1,
    "create",
    "C03 (windows only)",
  ],
  [
    "R09",
    "select",
    "host",
    "multi-region",
    1,
    1,
    "limit",
    "C03 (windows only)",
  ],
  [
    "R10",
    "select",
    "windows",
    "multi-region",
    0,
    1,
    "none",
    "C05 (simulated windows)",
  ],
  [
    "R11",
    "select",
    "windows",
    "multi-region",
    1,
    0,
    "none",
    "C06 (simulated windows < 10)",
  ],
  [
    "R12",
    "select",
    "windows",
    "multi-region",
    1,
    1,
    "none",
    "C02 / C05 cross-platform (simulated)",
  ],
  [
    "R13",
    "select",
    "linux",
    "multi-region",
    0,
    1,
    "none",
    "C05 (simulated linux)",
  ],
  [
    "R14",
    "select",
    "linux",
    "multi-region",
    1,
    0,
    "none",
    "C06 (simulated unqualified libc)",
  ],
  [
    "R15",
    "select",
    "linux",
    "multi-region",
    1,
    1,
    "none",
    "C04 / C05 cross-platform (simulated)",
  ],
  [
    "R16",
    "select",
    "macos",
    "multi-region",
    1,
    1,
    "none",
    "C05 (simulated macos)",
  ],
  [
    "R17",
    "select",
    "unsupported",
    "multi-region",
    1,
    1,
    "none",
    "C05 (simulated unsupported)",
  ],
  [
    "R18",
    "select",
    "macos",
    "multi-region",
    0,
    0,
    "none",
    "C05 (simulated macos)",
  ],
  ["B01", "boundary", "host", "multi-region", 0, 1, "none", "C08 unqualified"],
  [
    "B02",
    "boundary",
    "macos",
    "multi-region",
    1,
    1,
    "none",
    "C08 unsupported (simulated)",
  ],
  ["B03", "boundary", "host", "multi-region", 1, 0, "none", "C08 prerequisite"],
  [
    "B04",
    "boundary",
    "host",
    "multi-region",
    1,
    1,
    "create",
    "C08 T-R2-01-3 job setup failure (windows only)",
  ],
  ["B05", "boundary", "host", "face-only", 0, 0, "none", "C08 legacy control"],
  [
    "B06",
    "boundary",
    "host",
    "multi-region",
    1,
    1,
    "none",
    "C08 accepted control",
  ],
].map(
  ([
    id,
    kase,
    platform,
    request,
    qualified,
    prerequisite,
    setupFault,
    covers,
  ]) => ({
    id,
    kase,
    platform,
    request,
    qualified: Boolean(qualified),
    prerequisite: Boolean(prerequisite),
    setupFault,
    covers,
  }),
);

// Fixed cases: [id, case, covers, report pattern, repeat]
const CASES = [
  [
    "I01",
    "immutable-accepted",
    "C07",
    /^c07-accepted first=contained .* unchanged=4 selections=1/,
    1,
  ],
  [
    "I02",
    "immutable-rejected",
    "C07",
    /^c07-rejected first=rejected policy=absent .* unchanged=5 selections=1/,
    1,
  ],
  [
    "I03",
    "immutable-legacy",
    "C07",
    /^c07-legacy first=legacy policy=none .* unchanged=5 selections=1/,
    1,
  ],
  [
    "I04",
    "immutable-concurrent",
    "C07",
    /^c07-concurrent threads=16 consistent=16 decided=\S+ selections=1 preparations=[01]$/,
    8,
  ],
  [
    "P01",
    "propagation",
    "C09",
    /^c09 policy=\S+ initial-face-contained=yes replacement-face-contained=yes upper-body-contained=yes$/,
    1,
  ],
  [
    "F01",
    "launch-failure",
    "C10",
    /^c10 policy=\S+ variants=3 failed-closed=3 decision-unchanged=yes$/,
    1,
  ],
  [
    "D01",
    "default-preserved",
    "C11",
    /^c11 default-started=yes exchanged=yes contained=no decision=none/,
    1,
  ],
  [
    "A01",
    "legacy-authorization",
    "E0d-F01 L01-L08",
    /^legacy-authorization decision=legacy probes=11 authorized=4 refused=7 launches=1 preparations=0 face-started=yes$/,
    1,
  ],
].map(([id, kase, covers, report, repeat]) => ({
  id,
  kase,
  covers,
  report,
  repeat,
}));

function applicable(row) {
  // Job setup faults exist only in the Windows holder.
  return row.setupFault === "none" || HOST === "windows";
}

// The oracle: the decision Phase C-R2 §3.4/§8.1, OD-17(b), and the Phase
// D-R2 §3.2 fail-closed rule require for a row on this host. Capability is
// never simulated: a Windows decision needs the real holder (Windows host),
// and a Linux decision needs a Linux build.
function expected(row) {
  const platform = row.platform === "host" ? HOST : row.platform;
  const reject = (reason, preparations, assertion) => ({
    kind: "rejected",
    policy: "absent",
    reason,
    preparations,
    assertion,
  });
  if (row.request === "face-only") {
    return {
      kind: "legacy",
      policy: "none",
      reason: "none",
      preparations: 0,
      assertion: "c01: a face-only request stays legacy",
    };
  }
  if (platform !== "windows" && platform !== "linux") {
    return reject(
      "platform-unsupported",
      0,
      "c05: an unsupported platform is rejected",
    );
  }
  if (!row.qualified) {
    return reject(
      "platform-not-qualified",
      0,
      "c05: an unqualified platform is rejected",
    );
  }
  if (!row.prerequisite) {
    return reject(
      "prerequisite-not-met",
      0,
      "c06: a failed platform prerequisite is rejected",
    );
  }
  if (platform === "windows") {
    if (HOST !== "windows" || row.setupFault !== "none") {
      return reject(
        "containment-unavailable",
        1,
        "c03: unavailable containment is rejected",
      );
    }
    return {
      kind: "contained",
      policy: "windows-job-object",
      reason: "none",
      preparations: 1,
      assertion:
        "c02: a qualified Windows request selects the Job Object policy",
    };
  }
  if (HOST !== "linux") {
    return reject(
      "containment-unavailable",
      0,
      "c03: unavailable containment is rejected",
    );
  }
  return {
    kind: "contained",
    policy: "linux-parent-death-signal",
    reason: "none",
    preparations: 0,
    assertion: "c04: a qualified Linux request selects the parent-death policy",
  };
}

// ---------------------------------------------------------------------------
// Negative controls. Each names the assertion intended to detect it (matched
// against smoke assertions and checker findings for the listed rows/cases)
// or the structural check (`static`).
// ---------------------------------------------------------------------------
const SOURCE = FILES.source;
const MUTATIONS = {
  MC01: {
    property: "an unqualified platform is never accepted",
    intended: /c05: an unqualified platform is rejected/,
    runtime: ["R05", "R10", "R13"],
    edits: [
      {
        file: SOURCE,
        find: "  if (!qualification.platformEligible()) {\n    return ContainmentDecisionFactory::rejected(\n        ContainmentRejectionReason::PlatformNotQualified);\n  }\n",
        replace: "",
      },
    ],
  },
  MC02: {
    property:
      "a rejected multi-region request is never downgraded to legacy None",
    intended:
      /no-downgrade: a multi-region request never yields a legacy decision/,
    runtime: ["R05", "R16"],
    edits: [
      {
        file: SOURCE,
        find: "    return ContainmentDecision(ContainmentDecisionKind::Rejected,\n                               HelperLaunchContainment::None, reason);\n",
        replace:
          "    (void)reason;\n    return ContainmentDecision(ContainmentDecisionKind::LegacyFaceOnly,\n                               HelperLaunchContainment::None,\n                               ContainmentRejectionReason::None);\n",
      },
    ],
  },
  MC03: {
    property: "an established decision is never replaced",
    intended: /c07: a later conflicting request does not replace the decision/,
    runtime: ["I01", "I02", "I03"],
    edits: [
      {
        file: SOURCE,
        find: "    return *latch.decision;  // decided once; never re-selected\n",
        replace: "    latch.decision.reset();\n",
      },
    ],
  },
  MC04: {
    property:
      "no contained decision without a successful Job holder preparation",
    intended: /c03: unavailable containment is rejected/,
    runtime: ["R08", "R09", "R12"],
    edits: [
      {
        file: SOURCE,
        find: "    if (status != WindowsJobContainmentStatus::Ready) {\n",
        replace:
          "    if (status == WindowsJobContainmentStatus::NotPrepared) {\n",
      },
    ],
  },
  MC05: {
    property: "no production route invokes the selector (main.cpp)",
    static: "CS05",
    edits: [
      {
        file: FILES.main,
        find: '#include "tracking_backend.h"\n',
        replace:
          '#include "tracking_backend.h"\n#include "containment_setup.h"\n',
      },
      {
        file: FILES.main,
        find: "int main(int argc, char *argv[]) {\n",
        replace:
          "int main(int argc, char *argv[]) {\n  (void)lvk::tracker::establishContainmentDecision(\n      lvk::tracker::ContainmentStartupRequest::MultiRegion, {});\n",
      },
    ],
  },
  // E6-D: the production target compiles the selector only together with
  // its sole production consumer, the coordinator.
  MC06: {
    property:
      "the production tracker target compiles the selector only with the coordinator",
    static: "CS05",
    edits: [
      {
        file: FILES.cmake,
        find: "  # decision, which the empty compiled qualified-platform set never yields.\n  src/multi_region_coordinator.cpp\n",
        replace:
          "  # decision, which the empty compiled qualified-platform set never yields.\n",
      },
    ],
  },
  // E0d-F01: restores the original defect (LegacyFaceOnly authorized every
  // configuration, including UpperBody / Pose, with policy None).
  MC07: {
    property: "a legacy decision authorizes only Face / FaceV1 configurations",
    intended: /^l0[2-6]: legacy authorization refuses /,
    runtime: ["A01"],
    edits: [
      {
        file: SOURCE,
        find: "  if (kind_ == ContainmentDecisionKind::LegacyFaceOnly &&\n      (config.transportLane != CleanupLane::Face ||\n       config.resultKind != HelperResultKind::FaceV1)) {\n    return std::nullopt;\n  }\n",
        replace: "",
      },
    ],
  },
};

function fail(message, details = []) {
  console.error(`${PREFIX} FAILED: ${message}`);
  for (const line of details) console.error(`${PREFIX}   ${line}`);
  process.exit(1);
}

function applyMutation(id, rootArgument) {
  const mutation = MUTATIONS[id];
  if (!mutation) fail(`unknown mutation ${id}`);
  if (!rootArgument || !existsSync(rootArgument)) {
    fail("the isolated tree root does not exist");
  }
  const root = realpathSync(resolve(rootArgument));
  const checkout = realpathSync(repoRoot);
  const fromCheckout = relative(checkout, root);
  if (
    fromCheckout === "" ||
    (!fromCheckout.startsWith("..") && !isAbsolute(fromCheckout))
  ) {
    fail("refusing to mutate this checkout; pass an isolated copy outside it");
  }
  const contents = new Map();
  for (const edit of mutation.edits) {
    const file = join(root, edit.file);
    if (!contents.has(file)) {
      if (!existsSync(file)) {
        fail(`mutation ${id}: ${edit.file} is missing from the isolated tree`);
      }
      contents.set(file, readFileSync(file, "utf8").replaceAll("\r\n", "\n"));
    }
    const text = contents.get(file);
    const occurrences = text.split(edit.find).length - 1;
    if (occurrences !== 1) {
      fail(
        `mutation ${id}: anchor in ${edit.file} occurs ${occurrences} times, expected 1`,
      );
    }
    contents.set(
      file,
      text.replace(edit.find, () => edit.replace),
    );
  }
  for (const [file, text] of contents) writeFileSync(file, text);
  console.log(
    `${PREFIX} applied mutation ${id} (${mutation.edits.length} edit(s); ${mutation.property}) to the isolated tree`,
  );
}

// ---------------------------------------------------------------------------
// Structural checks.
// ---------------------------------------------------------------------------

// Strips // and /* */ comments while keeping string and character literals.
function stripComments(text) {
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    const n = text[i + 1];
    if (c === "/" && n === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
      out += "\n";
      continue;
    }
    if (c === "/" && n === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
        if (text[i] === "\n") out += "\n";
        i += 1;
      }
      i += 1;
      continue;
    }
    if (c === '"' || c === "'") {
      out += c;
      i += 1;
      while (i < text.length && text[i] !== c) {
        if (text[i] === "\\") {
          out += text[i];
          i += 1;
        }
        out += text[i];
        i += 1;
      }
      out += c;
      continue;
    }
    out += c;
  }
  return out;
}

function bodyAfter(text, start) {
  if (start < 0) return null;
  const open = text.indexOf("{", start);
  if (open < 0) return null;
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    const c = text[i];
    if (c === '"' || c === "'") {
      i += 1;
      while (i < text.length && text[i] !== c) {
        if (text[i] === "\\") i += 1;
        i += 1;
      }
      continue;
    }
    if (c === "{") depth += 1;
    if (c === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(open + 1, i);
    }
  }
  return null;
}

function ordered(text, needles) {
  let from = 0;
  for (const needle of needles) {
    const at = text.indexOf(needle, from);
    if (at < 0) return false;
    from = at + needle.length;
  }
  return true;
}

function count(text, needle) {
  return text.split(needle).length - 1;
}

function listFiles(dir, predicate, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry.startsWith(".") || entry === "dist")
      continue;
    const full = join(dir, entry);
    const info = statSync(full);
    if (info.isDirectory()) {
      if (/^build/.test(entry) || entry === "__pycache__") continue;
      listFiles(full, predicate, out);
    } else if (predicate(full)) {
      out.push(full);
    }
  }
  return out;
}

// The text of one add_executable(...) block (no nested parentheses there).
function executableBlock(cmake, target) {
  const at = cmake.indexOf(`add_executable(${target}\n`);
  const end = at >= 0 ? cmake.indexOf(")", at) : -1;
  return at >= 0 && end > at ? cmake.slice(at, end) : "";
}

// The text between `#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM` and its matching
// `#endif` (first occurrence after `from`), or "".
function seamRegion(raw, from) {
  const start = raw.indexOf(
    "#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM\nnamespace test_seam {",
    from,
  );
  if (start < 0) return { start: -1, text: "" };
  const end = raw.indexOf("}  // namespace test_seam\n#endif", start);
  return end > start
    ? { start, text: raw.slice(start, end) }
    : { start: -1, text: "" };
}

function runStatic(root) {
  const read = (file) => {
    const full = join(root, file);
    if (!existsSync(full)) fail(`static: ${file} is missing`);
    return readFileSync(full, "utf8").replaceAll("\r\n", "\n");
  };
  const headerRaw = read(FILES.header);
  const sourceRaw = read(FILES.source);
  const header = stripComments(headerRaw);
  const source = stripComments(sourceRaw);
  const cmake = read(FILES.cmake);
  const main = stripComments(read(FILES.main));
  const backend = stripComments(read(FILES.backend));
  // An isolated mutation tree holds native/tracker-core only: there the CI
  // wiring check (CS07) is reported as not applicable, never as passed.
  const workflowPresent = existsSync(join(root, FILES.workflow));
  const workflow = workflowPresent ? read(FILES.workflow) : "";
  const results = [];
  const check = (id, name, ok, detail = "") =>
    results.push({ id, name, ok: Boolean(ok), detail });

  const classAt = header.indexOf("class ContainmentDecision {");
  const classBody = bodyAfter(header, classAt) ?? "";
  const privateAt = classBody.indexOf("private:");
  const publicPart = privateAt >= 0 ? classBody.slice(0, privateAt) : classBody;
  const privatePart = privateAt >= 0 ? classBody.slice(privateAt) : "";
  const factory =
    bodyAfter(source, source.indexOf("class ContainmentDecisionFactory {")) ??
    "";
  const select =
    bodyAfter(
      source,
      source.indexOf("ContainmentDecision selectContainment("),
    ) ?? "";
  const establish =
    bodyAfter(
      source,
      source.indexOf("ContainmentDecision establishForPlatform("),
    ) ?? "";
  const authorize =
    bodyAfter(
      source,
      source.indexOf("ContainmentDecision::authorizeLaunch("),
    ) ?? "";
  const launchPolicy =
    bodyAfter(
      source,
      source.indexOf("ContainmentDecision::launchContainment()"),
    ) ?? "";
  const abort =
    bodyAfter(source, source.indexOf("ContainmentDecision::startupAbort()")) ??
    "";

  // CS01: closed decision type. Only the factory constructs decisions;
  // Contained only with a real policy; Rejected exposes no policy and
  // authorizes no launch.
  {
    const kinds =
      bodyAfter(header, header.indexOf("enum class ContainmentDecisionKind")) ??
      "";
    const constructions = count(
      source,
      "ContainmentDecision(ContainmentDecisionKind::",
    );
    check(
      "CS01",
      "closed-decision-type",
      kinds.replace(/\s+/g, "") === "LegacyFaceOnly,Contained,Rejected," &&
        privatePart.includes("friend class ContainmentDecisionFactory;") &&
        privatePart.includes(
          "ContainmentDecision(ContainmentDecisionKind kind,",
        ) &&
        !/ContainmentDecision\s*\(/.test(
          publicPart.replace(/operator[!=]=\(const ContainmentDecision&/g, ""),
        ) &&
        publicPart.includes(
          "std::optional<HelperLaunchContainment> launchContainment() const noexcept;",
        ) &&
        publicPart.includes(
          "std::optional<HelperSessionConfig> authorizeLaunch(",
        ) &&
        constructions === 4 &&
        count(factory, "ContainmentDecision(ContainmentDecisionKind::") === 4 &&
        count(factory, "ContainmentDecisionKind::Contained") === 2 &&
        count(factory, "ContainmentDecisionKind::LegacyFaceOnly") === 1 &&
        factory.includes(
          "ContainmentDecision(ContainmentDecisionKind::Rejected,\n                               HelperLaunchContainment::None, reason);",
        ) &&
        factory.includes(
          "ContainmentDecisionKind::Contained,\n                               HelperLaunchContainment::WindowsJobObject,",
        ) &&
        factory.includes(
          "ContainmentDecisionKind::Contained,\n                               HelperLaunchContainment::LinuxParentDeathSignal,",
        ) &&
        ordered(launchPolicy, [
          "if (kind_ == ContainmentDecisionKind::Rejected) {",
          "return std::nullopt;",
          "return policy_;",
        ]) &&
        ordered(authorize, [
          "if (kind_ == ContainmentDecisionKind::Rejected) {",
          "return std::nullopt;",
          // E0d-F01: legacy authorizes only Face / FaceV1.
          "if (kind_ == ContainmentDecisionKind::LegacyFaceOnly &&\n      (config.transportLane != CleanupLane::Face ||\n       config.resultKind != HelperResultKind::FaceV1)) {",
          "return std::nullopt;",
          "config.launchContainment = policy_;",
          "return config;",
        ]),
      `constructions=${constructions}`,
    );
  }

  // CS02: selection order (Phase C-R2 §8.1 + Phase D-R2 §3.2). Face-only is
  // legacy before anything else; every refusal precedes the one preparation;
  // Contained only after a Ready holder or in a Linux build; no path from a
  // multi-region request to legacy or None.
  check(
    "CS02",
    "selection-order",
    ordered(select, [
      "if (request == ContainmentStartupRequest::FaceOnly) {",
      "return ContainmentDecisionFactory::legacyFaceOnly();",
      "if (platform != ContainmentPlatform::Windows &&\n      platform != ContainmentPlatform::Linux) {",
      "ContainmentRejectionReason::PlatformUnsupported",
      "if (!qualification.platformEligible()) {",
      "ContainmentRejectionReason::PlatformNotQualified",
      "if (!qualification.platformPrerequisiteMet) {",
      "ContainmentRejectionReason::PrerequisiteNotMet",
      "if (platform == ContainmentPlatform::Windows) {",
      "const WindowsJobContainmentStatus status = prepareWindowsJobContainment();",
      "if (status != WindowsJobContainmentStatus::Ready) {",
      "ContainmentRejectionReason::ContainmentUnavailable",
      "return ContainmentDecisionFactory::containedWindowsJobObject();",
      "#if defined(__linux__)",
      "return ContainmentDecisionFactory::containedLinuxParentDeathSignal();",
      "#else",
      "ContainmentRejectionReason::ContainmentUnavailable",
      "#endif",
    ]) &&
      count(select, "legacyFaceOnly(") === 1 &&
      count(source, "prepareWindowsJobContainment(") === 1 &&
      !select.includes("HelperLaunchContainment::") &&
      !/__linux__[\s\S]*__linux__/.test(select),
  );

  // CS03: one immutable process-wide decision (R-CONT-1). The latch is
  // written once, under its mutex, after the established-decision return;
  // nothing resets or replaces it, and no setter exists.
  {
    const latchWrites =
      source.match(
        /\.decision\s*(=(?!=)|\.emplace\s*\(|\.reset\s*\(|\.swap\s*\()/g,
      ) ?? [];
    check(
      "CS03",
      "immutable-decision",
      ordered(establish, [
        "std::lock_guard<std::mutex> lock(latch.mutex);",
        "if (latch.decision.has_value()) {",
        "return *latch.decision;",
        "selectContainment(request, platform, qualification);",
        "latch.decision.emplace(decision);",
        "return decision;",
      ]) &&
        latchWrites.length === 1 &&
        !/void\s+\w*(set|reset|override|force)\w*\s*\(/i.test(header),
      `latch-writes=${latchWrites.length}`,
    );
  }

  // CS04: the OD-17(b) outcome: one fixed generic line and exit 1, exposed
  // only for Rejected; the component itself prints and reads nothing.
  check(
    "CS04",
    "startup-abort-outcome",
    headerRaw.includes(
      'inline constexpr char kContainmentStartupAbortDiagnostic[] =\n    "[multi-region] containment unavailable; startup aborted";',
    ) &&
      header.includes(
        "inline constexpr int kContainmentStartupAbortExitCode = 1;",
      ) &&
      ordered(abort, [
        "if (kind_ != ContainmentDecisionKind::Rejected) {",
        "return std::nullopt;",
        "return ContainmentStartupAbort{kContainmentStartupAbortDiagnostic,\n                                 kContainmentStartupAbortExitCode};",
      ]) &&
      !/std::(cout|cerr|clog)|printf\s*\(|fputs\s*\(|fwrite\s*\(|getenv\s*\(|argv|fopen\s*\(|ifstream/.test(
        source + header,
      ),
  );

  // CS05 (C12, AL-0): only the component and its qualification smoke refer
  // to the selector; the production tracker target compiles no selection
  // source; main.cpp and tracking_backend.cpp are untouched by it; no
  // qualified-platform set exists yet (E6-D).
  {
    const allowed = new Set([
      FILES.header,
      FILES.source,
      FILES.smoke,
      // E5: the dormant Pose lane worker consumes the decision
      // (authorizeLaunch only) and its qualification smoke establishes one;
      // both compile only into lvk-pose-lane-worker-smoke.
      `${SRC}/pose_lane_worker.h`,
      `${SRC}/pose_lane_worker.cpp`,
      `${SRC}/pose_lane_worker_smoke.cpp`,
      // E6-D: the dormant coordinator (the selector's only production
      // consumer, owner of the compiled, empty qualified-platform set), its
      // qualification smokes, and main.cpp's activation gate. AL-0
      // reachability is proven by tools/check-multi-region-activation.mjs;
      // main.cpp is constrained below to the gate shape only.
      `${SRC}/multi_region_coordinator.h`,
      `${SRC}/multi_region_coordinator.cpp`,
      `${SRC}/multi_region_coordinator_smoke.cpp`,
      `${SRC}/tracking_backend_result_timeout_recovery_smoke.cpp`,
      // E6-QW-B4: the multi-region startup gate (compiled into
      // lvk-tracker-core; reached only for a qualified host, never at AL-0)
      // and its Windows-only qualification target.
      `${SRC}/contained_tracker_admission.h`,
      `${SRC}/contained_tracker_admission.cpp`,
      `${SRC}/contained_admission_smoke.cpp`,
      FILES.main,
    ]);
    const offenders = [];
    for (const dir of [
      "native/tracker-core/src",
      "native/tracker-core/helpers",
      "apps",
      "packages",
    ]) {
      for (const file of listFiles(join(root, dir), (f) =>
        /\.(c|cc|cpp|h|hpp|py|ts|tsx|js|mjs|cjs)$/.test(f),
      )) {
        const rel = relative(root, file).replaceAll("\\", "/");
        if (allowed.has(rel)) continue;
        const text = readFileSync(file, "utf8");
        if (
          /containment_setup|ContainmentDecision|ContainmentStartupRequest|ContainmentQualification|establishContainmentDecision|kContainmentStartupAbort|kMultiRegionQualifiedPlatforms/.test(
            text,
          )
        ) {
          offenders.push(rel);
        }
      }
    }
    const tracker = executableBlock(cmake, "lvk-tracker-core");
    const selectorTargets = [
      ...cmake.matchAll(/add_executable\(\s*([A-Za-z0-9_-]+)([^)]*)\)/g),
    ]
      .filter((m) => m[2].includes("src/containment_setup.cpp"))
      .map((m) => m[1])
      .sort();
    // E6-D: main.cpp establishes a decision exactly once, from the compiled
    // set only, never builds qualification evidence, and names no policy.
    const mainCode = main.replace(/\/\/[^\n]*/g, "");
    const mainGateOnly =
      !/ContainmentQualification\s*[{(a-zA-Z]|kMultiRegionQualifiedPlatforms|HelperLaunchContainment|test_seam/.test(
        mainCode,
      ) &&
      // E6-QW-B4: main.cpp establishes through the admitted startup gate
      // only (contained_tracker_admission.h; pinned by
      // tools/check-multi-region-activation.mjs MA-S03/MA-S12).
      (mainCode.match(/establishContainmentDecision\s*\(/g) ?? []).length ===
        0 &&
      (mainCode.match(/establishAdmittedMultiRegionDecision\s*\(/g) ?? [])
        .length === 1 &&
      /establishAdmittedMultiRegionDecision\(\s*lvk::tracker::multiRegionQualificationForHost\(\),\s*arguments\)/.test(
        mainCode,
      );
    check(
      "CS05",
      "selection-dormant",
      offenders.length === 0 &&
        tracker.length > 0 &&
        // E6-D: the production target compiles the selector only together
        // with its sole production consumer, the coordinator.
        (!tracker.includes("containment_setup") ||
          tracker.includes("src/multi_region_coordinator.cpp")) &&
        JSON.stringify(selectorTargets) ===
          JSON.stringify(
            [
              "lvk-contained-admission-smoke",
              "lvk-helper-containment-setup-smoke",
              "lvk-multi-region-coordinator-smoke",
              "lvk-pose-lane-worker-smoke",
              "lvk-tracker-core",
              "lvk-tracking-backend-result-timeout-recovery-smoke",
            ].sort(),
          ) &&
        mainGateOnly &&
        !/ContainmentDecision|containment_setup|establishContainment/.test(
          backend,
        ) &&
        !/kMultiRegionQualifiedPlatforms/.test(sourceRaw + headerRaw),
      `offending-files=${offenders.length} selector-targets=${selectorTargets.length}`,
    );
  }

  // CS06: the simulated-platform path and the counters exist only under the
  // test seam, which only the qualification target defines; the target is
  // in the Linux immediate-binding list (it compiles the child path).
  {
    const headerSeam = seamRegion(headerRaw, 0);
    const sourceSeam = seamRegion(
      sourceRaw,
      sourceRaw.indexOf("establishedContainmentDecision() {"),
    );
    const outside = (raw, region) =>
      region.start < 0
        ? raw
        : raw.slice(0, region.start) +
          raw.slice(region.start + region.text.length);
    const smokeBlock = executableBlock(
      cmake,
      "lvk-helper-containment-setup-smoke",
    );
    const zNowList = (() => {
      const code = cmake.replace(/#.*$/gm, "");
      const at = code.indexOf("foreach(lvk_child_path_target IN ITEMS");
      const end = at >= 0 ? code.indexOf(")", at) : -1;
      return at >= 0 && end > at ? code.slice(at, end) : "";
    })();
    check(
      "CS06",
      "test-seam-scope",
      headerSeam.text.includes("establishContainmentDecisionForPlatform(") &&
        headerSeam.text.includes("containmentSetupCountersForTest();") &&
        sourceSeam.text.includes("establishContainmentDecisionForPlatform(") &&
        !/establishContainmentDecisionForPlatform|containmentSetupCountersForTest/.test(
          stripComments(outside(headerRaw, headerSeam)) +
            stripComments(outside(sourceRaw, sourceSeam)),
        ) &&
        smokeBlock.includes("src/containment_setup.cpp") &&
        cmake.includes(
          "target_compile_definitions(lvk-helper-containment-setup-smoke PRIVATE LVK_HELPER_LIFECYCLE_TEST_SEAM=1)",
        ) &&
        !executableBlock(cmake, "lvk-tracker-core").includes("TEST_SEAM") &&
        !/target_compile_definitions\(lvk-tracker-core[^)]*TEST_SEAM/.test(
          cmake,
        ) &&
        /\blvk-helper-containment-setup-smoke\b/.test(zNowList),
    );
  }

  // CS07: CI keeps every existing job and runs this qualification on Windows
  // and Linux (rows, cases, and negative controls).
  if (!workflowPresent) {
    results.push({
      id: "CS07",
      name: "ci-wiring",
      ok: true,
      detail: "not-applicable",
    });
    return results;
  }
  {
    const jobAt = workflow.indexOf("\n  containment-selection:\n");
    const job = jobAt >= 0 ? workflow.slice(jobAt) : "";
    check(
      "CS07",
      "ci-wiring",
      [
        "native:",
        "windows-cleanup:",
        "linux-pid-claim-lifetime:",
        "linux-posix-launch:",
        "windows-job-containment:",
        "containment-selection:",
      ].every((name) => workflow.includes(`\n  ${name}\n`)) &&
        /os:\s*\[\s*ubuntu-latest,\s*windows-latest\s*\]/.test(job) &&
        job.includes(
          "node tools/check-native-containment-setup.mjs --static",
        ) &&
        job.includes(
          "node tools/check-native-containment-setup.mjs --oracle-self-test",
        ) &&
        /check-native-containment-setup\.mjs "\$smoke" "\$helper"/.test(job) &&
        job.includes("--expect-detected $mutation") &&
        job.includes("MC01 MC02 MC03 MC04 MC05 MC06 MC07"),
    );
  }
  return results;
}

function printStatic(results) {
  for (const result of results) {
    console.log(
      `${PREFIX} ${result.id} ${result.name} ${result.ok ? (result.detail === "not-applicable" ? "n/a" : "ok") : "FAILED"}${result.detail ? ` ${result.detail}` : ""}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Runtime.
// ---------------------------------------------------------------------------
function runSmoke(smoke, helper, args) {
  return new Promise((done) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const append = (current, chunk) =>
      current.length >= OUTPUT_LIMIT
        ? current
        : current + chunk.toString("utf8");
    const child = spawn(smoke, [helper, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, WATCHDOG_MS);
    child.stdout.on("data", (chunk) => {
      stdout = append(stdout, chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr = append(stderr, chunk);
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      done({ error, stdout, stderr, code: null, timedOut });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      done({ stdout, stderr, code, signal, timedOut });
    });
  });
}

function lines(text) {
  return text
    .replaceAll("\r\n", "\n")
    .split("\n")
    .filter((line) => line !== "");
}

function rowArgs(row) {
  const args = [
    "--case",
    row.kase,
    "--platform",
    row.platform,
    "--request",
    row.request,
    "--qualified",
    row.qualified ? "1" : "0",
    "--prerequisite",
    row.prerequisite ? "1" : "0",
  ];
  if (row.setupFault !== "none") args.push("--setup-fault", row.setupFault);
  return args;
}

function field(line, key) {
  const match = line.match(new RegExp(`(?:^| )${key}=(\\S+)`));
  return match ? match[1] : null;
}

// Evaluates one row or case. Returns { findings, normal, summary }: findings
// are failed assertions (smoke FAILED lines and checker comparisons); normal
// is false for a watchdog expiry, a launch error, or an abnormal exit.
async function evaluate(smoke, helper, item) {
  const findings = [];
  const isRow = Boolean(item.platform);
  const args = isRow ? rowArgs(item) : ["--case", item.kase];
  const result = await runSmoke(smoke, helper, args);
  if (result.error)
    return { findings: ["the smoke could not be launched"], normal: false };
  if (result.timedOut)
    return { findings: ["inconclusive (watchdog)"], normal: false };
  const out = lines(result.stdout);
  const err = lines(result.stderr);
  const assertions = err
    .filter((line) => line.startsWith(`${SMOKE_PREFIX}FAILED: `))
    .map((line) => line.slice(`${SMOKE_PREFIX}FAILED: `.length));
  findings.push(...assertions);
  const normal = [0, 1, 3].includes(result.code);
  if (!normal) findings.push(`abnormal exit ${result.code}`);
  const reports = out
    .filter((line) => line.startsWith(REPORT_PREFIX))
    .map((line) => line.slice(REPORT_PREFIX.length));
  if (
    out.some((line) => !line.startsWith(REPORT_PREFIX) || /[{}]/.test(line))
  ) {
    findings.push(
      "stdout holds a line other than a fixed report (no MotionFrame expected)",
    );
  }

  if (isRow && item.kase === "select") {
    const want = expected(item);
    const line = reports.find((r) => r.startsWith("select ")) ?? "";
    const got = {
      kind: field(line, "kind"),
      policy: field(line, "policy"),
      reason: field(line, "reason"),
      preparations: Number(field(line, "preparation-calls")),
    };
    if (result.code !== 0 || !reports.includes("case=select result=ok")) {
      // Deliberately unlabelled: only the comparison below can be an
      // intended detection.
      findings.push(
        `${item.id}: the select case did not complete cleanly (exit=${result.code})`,
      );
    }
    if (
      got.kind !== want.kind ||
      got.policy !== want.policy ||
      got.reason !== want.reason ||
      got.preparations !== want.preparations
    ) {
      findings.push(
        `${want.assertion}: expected kind=${want.kind} policy=${want.policy} reason=${want.reason} preparation-calls=${want.preparations}, got kind=${got.kind} policy=${got.policy} reason=${got.reason} preparation-calls=${got.preparations}`,
      );
    }
    if (field(line, "launches") !== "0")
      findings.push(`${item.id}: selection launched a helper`);
    const simulated = item.platform !== "host";
    if (field(line, "simulated") !== (simulated ? "yes" : "no")) {
      findings.push(`${item.id}: simulated/actual platform mislabelled`);
    }
    if (HOST === "windows") {
      const holder = field(line, "holder");
      const wantHolder =
        want.preparations === 0
          ? "not-prepared"
          : want.kind === "contained"
            ? "ready"
            : "unavailable";
      if (holder !== wantHolder)
        findings.push(`${item.id}: holder=${holder}, expected ${wantHolder}`);
    }
    return {
      findings,
      normal,
      summary: `kind=${got.kind} policy=${got.policy} reason=${got.reason} preparations=${got.preparations}`,
    };
  }

  if (isRow && item.kase === "boundary") {
    const want = expected(item);
    if (want.kind === "rejected") {
      const ok =
        result.code === 1 &&
        out.length === 0 &&
        err.length === 1 &&
        err[0] === ABORT_DIAGNOSTIC;
      if (!ok) {
        findings.push(
          `c08: a rejected startup prints exactly the fixed line and exits 1 (exit=${result.code} stdout-lines=${out.length} stderr-lines=${err.length})`,
        );
      }
      return {
        findings,
        normal,
        summary: `exit=${result.code} diagnostic-lines=${err.filter((l) => l === ABORT_DIAGNOSTIC).length} stdout-lines=${out.length}`,
      };
    }
    const line = reports.find((r) => r.startsWith("boundary ")) ?? "";
    const wantContained = want.kind === "contained" ? "yes" : "no";
    if (
      result.code !== 0 ||
      err.length !== 0 ||
      field(line, "kind") !== want.kind ||
      field(line, "events") !== "decided,face-launch,camera-start,stopped" ||
      field(line, "face-contained") !== wantContained
    ) {
      findings.push(
        `c08: an accepted startup decides, launches, then starts the camera (exit=${result.code} line=${line || "none"})`,
      );
    }
    return { findings, normal, summary: `exit=${result.code} ${line}` };
  }

  // Fixed case.
  const resultLine = reports.find((r) =>
    r.startsWith(`case=${item.kase} result=`),
  );
  if (result.code !== 0 || resultLine !== `case=${item.kase} result=ok`) {
    findings.push(
      `${item.id}: the case did not complete cleanly (exit=${result.code})`,
    );
  }
  const report = reports.find((r) => item.report.test(r));
  if (!report)
    findings.push(`${item.id}: the report does not match ${item.report}`);
  return { findings, normal, summary: report ?? "" };
}

function allItems() {
  return [...ROWS, ...CASES];
}

function findItem(id) {
  return allItems().find((item) => item.id === id);
}

async function runPositive(smoke, helper, only) {
  let passed = 0;
  let notRun = 0;
  for (const item of allItems()) {
    if (only && !only.includes(item.id)) continue;
    if (item.platform && !applicable(item)) {
      console.log(
        `${PREFIX} ${item.id} ${item.kase} not-run (${item.covers}; host=${HOST})`,
      );
      notRun += 1;
      continue;
    }
    const repeat = item.repeat ?? 1;
    for (let i = 0; i < repeat; i += 1) {
      const { findings, summary } = await evaluate(smoke, helper, item);
      if (findings.length > 0) {
        fail(`${item.id} ${item.kase} (${item.covers})`, findings.slice(0, 12));
      }
      console.log(
        `${PREFIX} ${item.id} ${item.kase} ok ${item.platform ? `${item.platform === "host" ? "actual" : "simulated"}=${item.platform === "host" ? HOST : item.platform} ` : ""}(${item.covers}) ${summary}`,
      );
      passed += 1;
    }
  }
  return { passed, notRun };
}

async function runDetection(smoke, helper, id) {
  const mutation = MUTATIONS[id];
  if (!mutation) fail(`unknown mutation ${id}`);
  if (!mutation.runtime)
    fail(`mutation ${id} is detected structurally; use --static --root`);
  let detectedIn = 0;
  let applicableCount = 0;
  for (const itemId of mutation.runtime) {
    const item = findItem(itemId);
    if (item.platform && !applicable(item)) {
      console.log(`${PREFIX} ${id} ${itemId} not-run (host=${HOST})`);
      continue;
    }
    applicableCount += 1;
    const { findings, normal } = await evaluate(smoke, helper, item);
    if (!normal)
      fail(`${id} ${itemId}: inconclusive (${findings[0] ?? "abnormal"})`);
    const hits = findings.filter((line) => mutation.intended.test(line));
    if (hits.length > 0) {
      detectedIn += 1;
      console.log(
        `${PREFIX} ${id} ${itemId} detected intended=${hits.length} findings=${findings.length} (${mutation.property})`,
      );
      console.log(`${PREFIX}   ${hits[0]}`);
    } else {
      console.log(
        `${PREFIX} ${id} ${itemId} not-detected findings=${findings.length}`,
      );
    }
  }
  if (applicableCount === 0 || detectedIn === 0) {
    fail(`${id}: not detected by its intended assertion ${mutation.intended}`);
  }
  console.log(
    `${PREFIX} OK mutation=${id} detected items=${detectedIn}/${applicableCount}`,
  );
}

// The oracle against fixed vectors, independent of any build: a regression
// in expected() would silently weaken every row.
function oracleSelfTest() {
  const row = (platform, request, q, p, setupFault = "none") => ({
    platform,
    request,
    qualified: q,
    prerequisite: p,
    setupFault,
  });
  const vectors = [
    [row("host", "face-only", false, false), "legacy/none"],
    [row("macos", "face-only", true, true), "legacy/none"],
    [row("macos", "multi-region", true, true), "rejected/platform-unsupported"],
    [
      row("unsupported", "multi-region", true, true),
      "rejected/platform-unsupported",
    ],
    [
      row("windows", "multi-region", false, true),
      "rejected/platform-not-qualified",
    ],
    [
      row("linux", "multi-region", false, true),
      "rejected/platform-not-qualified",
    ],
    [
      row("windows", "multi-region", true, false),
      "rejected/prerequisite-not-met",
    ],
    [
      row("linux", "multi-region", true, false),
      "rejected/prerequisite-not-met",
    ],
    [
      row("windows", "multi-region", true, true),
      HOST === "windows"
        ? "contained/windows-job-object"
        : "rejected/containment-unavailable",
    ],
    [
      row("linux", "multi-region", true, true),
      HOST === "linux"
        ? "contained/linux-parent-death-signal"
        : "rejected/containment-unavailable",
    ],
    [
      row("windows", "multi-region", true, true, "create"),
      "rejected/containment-unavailable",
    ],
  ];
  let failures = 0;
  for (const [input, want] of vectors) {
    const got = expected(input);
    const actual = `${got.kind}/${got.kind === "rejected" ? got.reason : got.policy}`;
    const ok = actual === want;
    if (!ok) failures += 1;
    console.log(
      `${PREFIX} oracle ${input.platform} ${input.request} q=${input.qualified ? 1 : 0} p=${input.prerequisite ? 1 : 0} fault=${input.setupFault} -> ${actual} ${ok ? "ok" : `FAILED (expected ${want})`}`,
    );
  }
  // No multi-region vector may ever map to legacy (no downgrade).
  for (const platform of ["host", "windows", "linux", "macos", "unsupported"]) {
    for (const q of [false, true]) {
      for (const p of [false, true]) {
        if (expected(row(platform, "multi-region", q, p)).kind === "legacy")
          failures += 1;
      }
    }
  }
  if (failures > 0) fail(`oracle self-test failed: ${failures}`);
  console.log(
    `${PREFIX} OK oracle-self-test vectors=${vectors.length} host=${HOST}`,
  );
}

// ---------------------------------------------------------------------------
// Entry.
// ---------------------------------------------------------------------------
const args = process.argv.slice(2);
if (args[0] === "--list-mutations") {
  for (const [id, mutation] of Object.entries(MUTATIONS)) {
    console.log(
      `${id} ${mutation.static ? `static=${mutation.static}` : `runtime=${mutation.runtime.join(",")}`} (${mutation.property})`,
    );
  }
  process.exit(0);
}
if (args[0] === "--oracle-self-test") {
  oracleSelfTest();
  process.exit(0);
}
if (args[0] === "--apply-mutation") {
  applyMutation(args[1], args[2]);
  process.exit(0);
}
if (args[0] === "--static") {
  const rootIndex = args.indexOf("--root");
  const root = rootIndex >= 0 ? resolve(args[rootIndex + 1]) : repoRoot;
  const detectIndex = args.indexOf("--expect-detected");
  const results = runStatic(root);
  printStatic(results);
  const failed = results.filter((r) => !r.ok).map((r) => r.id);
  if (detectIndex >= 0) {
    const id = args[detectIndex + 1];
    const mutation = MUTATIONS[id];
    if (!mutation) fail(`unknown mutation ${id}`);
    console.log(
      `${PREFIX} mutation=${id} static-failures=${failed.join(",") || "none"}`,
    );
    if (mutation.static) {
      if (!failed.includes(mutation.static)) {
        fail(
          `${id}: not detected by its intended structural check ${mutation.static}`,
        );
      }
      console.log(
        `${PREFIX} OK mutation=${id} detected-by=${mutation.static} (${mutation.property})`,
      );
    }
    process.exit(0);
  }
  if (failed.length > 0) fail(`static checks failed: ${failed.join(",")}`);
  console.log(`${PREFIX} OK static checks=${results.length}`);
  process.exit(0);
}

const [smokeArgument, helperArgument, ...flags] = args;
if (!smokeArgument || !helperArgument) {
  fail(
    "usage: <containment-setup-smoke> <synthetic-helper> [--only ids] [--expect-detected <MCxx>]",
  );
}
if (HOST !== "windows" && HOST !== "linux") {
  console.log(
    `${PREFIX} NOT RUN: runtime rows run on Windows and Linux only (platform=${process.platform})`,
  );
  process.exit(0);
}
const smoke = resolve(smokeArgument);
const helper = resolve(helperArgument);
if (!existsSync(smoke) || !existsSync(helper)) {
  fail("the smoke or the synthetic helper does not exist");
}
const detectIndex = flags.indexOf("--expect-detected");
const onlyIndex = flags.indexOf("--only");
const only = onlyIndex >= 0 ? flags[onlyIndex + 1].split(",") : null;
if (only) {
  for (const id of only) if (!findItem(id)) fail(`unknown row or case ${id}`);
}
if (detectIndex >= 0) {
  await runDetection(smoke, helper, flags[detectIndex + 1]);
} else {
  const { passed, notRun } = await runPositive(smoke, helper, only);
  console.log(`${PREFIX} OK passed=${passed} not-run=${notRun} host=${HOST}`);
}
