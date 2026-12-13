#!/usr/bin/env node
// v0.16.0 Phase E / E0c-W (Phase C-R2 §3.1-§3.5, OD-8): Windows Job Object
// containment qualification.
//
// Usage:
//   node tools/check-native-windows-job.mjs --static [--root <tree>] [--expect-detected <MWxx>]
//   node tools/check-native-windows-job.mjs <windows-job-smoke> <synthetic-helper> [--cases a,b] [--iterations N]
//   node tools/check-native-windows-job.mjs <windows-job-smoke> <synthetic-helper> --expect-detected <MWxx|MOxx>
//   node tools/check-native-windows-job.mjs --apply-mutation <MWxx> <isolated-tree-root>
//   node tools/check-native-windows-job.mjs --list-mutations
//   node tools/check-native-windows-job.mjs --report-self-test
//
// --static runs the structural checks (WS01-WS09) on this checkout or on
// --root. Each runtime case of lvk-helper-windows-job-smoke runs in its own
// fresh process under a finite watchdog; a case passes only with exit 0, its
// "result=ok" line, and no failed assertion. After the run, the number of
// live synthetic-helper processes must not exceed the number before it
// (supplementary evidence; an unavailable count fails the run).
// --expect-detected inverts the check for a mutated tree: every listed case
// must fail through the mutation's intended assertion (a watchdog expiry, a
// crash, or another assertion alone is never a detection). --apply-mutation
// edits an isolated copy (never this checkout) with exact single-occurrence
// replacements.
//
// Output holds fixed tokens and counts only: no pid, HANDLE value, path,
// error code, or raw helper output. Runtime cases are Windows-only and are
// reported as skipped elsewhere; the static checks run everywhere.
import { spawn, spawnSync } from "node:child_process";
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
const PREFIX = "[windows-job-check]";
const OUTPUT_LIMIT = 1 << 20;
const SURVIVOR_SETTLE_MS = 3000;
const SMOKE_PREFIX = "[helper-windows-job-smoke] ";
const REPORT_PREFIX = "[windows-job] ";

// [case, covers, watchdog ms]
const CASES = [
  ["default-policy", "W01", 60000],
  ["job-holder", "W02", 60000],
  ["setup-concurrent", "W02 W03", 60000],
  ["setup-create-failure", "W03", 60000],
  ["setup-limit-failure", "W03", 60000],
  ["setup-unavailable", "W03 W14", 60000],
  ["attribute-list", "W04", 90000],
  ["assignment", "W05", 60000],
  ["verification-failure", "W06 T-R2-01-4(component)", 90000],
  ["durable-fallback", "W07", 90000],
  ["concurrent-isolation", "W08 T-F03-4", 120000],
  ["concurrent-failure-isolation", "W09 T-F03-5(windows)", 120000],
  ["parent-termination", "W10 T-R2-01-2/6(component)", 120000],
  ["startup-interruption", "W11 T-R2-01-1(component)", 120000],
  ["createprocess-campaign", "W11 T-R2-01-8", 600000],
  ["host-job", "W12", 120000],
  ["observation-verdict", "F01 verdict/deadline", 60000],
];

const SRC = "native/tracker-core/src";
const FILES = {
  session: `${SRC}/helper_process_session.cpp`,
  header: `${SRC}/helper_process_session.h`,
  smoke: `${SRC}/helper_windows_job_smoke.cpp`,
  posixSmoke: `${SRC}/helper_posix_launch_smoke.cpp`,
  selection: `${SRC}/containment_setup.cpp`,
  selectionHeader: `${SRC}/containment_setup.h`,
  selectionSmoke: `${SRC}/helper_containment_setup_smoke.cpp`,
  main: `${SRC}/main.cpp`,
  cmake: "native/tracker-core/CMakeLists.txt",
  workflow: ".github/workflows/native-ci.yml",
};

// ---------------------------------------------------------------------------
// Negative controls. Each names the assertion intended to detect it
// (`intended`, matched against the smoke's FAILED lines, in the listed
// runtime cases) or the structural check (`static`). MW ids are
// implementation-defined; every distinct E0c-W safety requirement has one.
// ---------------------------------------------------------------------------
const SESSION = FILES.session;
const MUTATIONS = {
  MW01: {
    property: "KILL_ON_JOB_CLOSE is configured on the holder",
    intended: /w10: a contained blocking helper exits within 2000 ms/,
    runtime: ["parent-termination"],
    edits: [
      {
        file: SESSION,
        find: "  limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;\n",
        replace: "  limits.BasicLimitInformation.LimitFlags = 0;\n",
      },
    ],
  },
  MW02: {
    property: "contained launches carry JOB_LIST",
    intended: /w05: contained start succeeded/,
    runtime: ["assignment"],
    edits: [
      {
        file: SESSION,
        find: "    BOOL jobListSet = UpdateProcThreadAttribute(\n        attributeList, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST, jobList,\n        sizeof(jobList), nullptr, nullptr);\n",
        replace: "    (void)jobList;\n    BOOL jobListSet = TRUE;\n",
      },
    ],
  },
  MW03: {
    property: "the Job HANDLE is not inheritable",
    intended: /w02: the Job HANDLE is not inheritable/,
    runtime: ["job-holder"],
    edits: [
      {
        file: SESSION,
        find: "    g_winJobCreateCalls.fetch_add(1);\n    job = CreateJobObjectW(nullptr, nullptr);\n",
        replace:
          "    g_winJobCreateCalls.fetch_add(1);\n    SECURITY_ATTRIBUTES inheritJob{sizeof(SECURITY_ATTRIBUTES), nullptr, TRUE};\n    job = CreateJobObjectW(&inheritJob, nullptr);\n",
      },
    ],
  },
  MW04: {
    property: "the Job HANDLE is never passed to a helper (HANDLE_LIST)",
    intended: /w04: the Job HANDLE is never in HANDLE_LIST/,
    runtime: ["attribute-list"],
    edits: [
      {
        file: SESSION,
        find: "  if (enableFrameTransport) {\n    inheritedHandles.push_back(frameRead);\n  }\n  BOOL handleListSet",
        replace:
          "  if (enableFrameTransport) {\n    inheritedHandles.push_back(frameRead);\n  }\n  if (contained) {\n    inheritedHandles.push_back(containmentJob);\n  }\n  BOOL handleListSet",
      },
    ],
  },
  MW05: {
    property: "post-create membership verification is enforced",
    intended: /w06: a verification failure fails the launch closed/,
    runtime: ["verification-failure"],
    edits: [
      {
        file: SESSION,
        find: "    if (!queried || inJob != TRUE) {\n      // Ambiguous containment",
        replace: "    if (false) {\n      // Ambiguous containment",
      },
    ],
  },
  MW06: {
    property: "no downgrade to an uncontained launch",
    intended:
      /w03: an unprepared containment request fails closed before any child/,
    runtime: ["setup-unavailable"],
    edits: [
      {
        file: SESSION,
        find: "  const bool contained =\n      config.launchContainment == HelperLaunchContainment::WindowsJobObject;\n",
        replace:
          "  const bool contained =\n      config.launchContainment == HelperLaunchContainment::WindowsJobObject &&\n      windowsJobHandleIfReady() != nullptr;\n",
      },
      {
        file: SESSION,
        find: "      return windowsJobContainmentStatus() == WindowsJobContainmentStatus::Ready;\n",
        replace: "      return true;\n",
      },
    ],
  },
  MW07: {
    property: "an unresolved child is transferred, never released early",
    intended: /w07: the unconfirmed child is transferred, not released/,
    runtime: ["durable-fallback"],
    edits: [
      {
        file: SESSION,
        find: "      if (transferChildProcessToRegistry(\n              handles, terminationConfirmedDelivered(outcome))) {\n        // The registry entry now owns both handles",
        replace:
          "      if (false) {\n        // The registry entry now owns both handles",
      },
      {
        file: SESSION,
        find: "      handles.launched = true;\n      return LaunchResult::FailedOwnershipUnconfirmed;\n",
        replace:
          "      closeHandleOnce(handles.process);\n      closeHandleOnce(handles.thread);\n      handles.childFallback = {};\n#ifdef LVK_HELPER_LIFECYCLE_TEST_SEAM\n      g_winVerificationFailuresReleased.fetch_add(1);\n#endif\n      return LaunchResult::FailedChildReleased;\n",
      },
    ],
  },
  MW08: {
    property: "HANDLE_LIST isolates concurrent launches",
    intended: /w08: the pose helper observed stdin EOF and exited/,
    runtime: ["concurrent-isolation"],
    edits: [
      {
        file: SESSION,
        find: "  if (!SetHandleInformation(stdinWrite, HANDLE_FLAG_INHERIT, 0) ||\n      !SetHandleInformation(stdoutRead, HANDLE_FLAG_INHERIT, 0) ||",
        replace:
          "  if (!SetHandleInformation(stdoutRead, HANDLE_FLAG_INHERIT, 0) ||",
      },
      {
        file: SESSION,
        find: "  BOOL handleListSet = UpdateProcThreadAttribute(\n      attributeList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,\n      inheritedHandles.data(),\n      inheritedHandles.size() * sizeof(HANDLE), nullptr, nullptr);\n",
        replace: "  BOOL handleListSet = TRUE;\n",
      },
    ],
  },
  MW09: {
    property: "the Job HANDLE is never duplicated",
    static: "WS03",
    edits: [
      {
        file: SESSION,
        find: "  g_windowsJobHolder.job = job;\n",
        replace:
          "  HANDLE duplicate = nullptr;\n  DuplicateHandle(GetCurrentProcess(), job, GetCurrentProcess(), &duplicate, 0, TRUE, DUPLICATE_SAME_ACCESS);\n  g_windowsJobHolder.job = job;\n",
      },
    ],
  },
  // E0c-W-R2 deadline controls: each reintroduces one original defect class
  // in the qualification smoke itself and must be detected by the
  // deterministic DV assertions of observation-verdict.
  MD01: {
    property: "a wait signal completed after the deadline is not qualified",
    intended: /dv03: /,
    runtime: ["observation-verdict"],
    edits: [
      {
        file: FILES.smoke,
        find: "    if (result == WAIT_OBJECT_0) {\n      return completesByDeadline(completed, deadline);\n    }\n",
        replace:
          "    if (result == WAIT_OBJECT_0) {\n      (void)completed;\n      return true;\n    }\n",
      },
    ],
  },
  MD02: {
    property: "an observation completed after the deadline is not qualified",
    intended: /dv07: /,
    runtime: ["observation-verdict"],
    edits: [
      {
        file: FILES.smoke,
        find: "    if (!completesByDeadline(completed, deadline)) {\n      result.lateObservation = true;\n",
        replace: "    if (false) {\n      result.lateObservation = true;\n",
      },
    ],
  },
  MD03: {
    property: "every failed containment verdict fails the campaign directly",
    intended: /dv10: /,
    runtime: ["observation-verdict"],
    edits: [
      {
        file: FILES.smoke,
        find: "  return verdicts.completed == requested && verdicts.containmentFailures == 0 &&\n         verdicts.containmentSuccesses == verdicts.completed;\n",
        replace: "  return verdicts.completed == requested;\n",
      },
    ],
  },
  // E0c-W-R3 report-parser control: restores the earlier numeric-prefix
  // reader (first match, no duplicate or whole-token check) in an isolated
  // copy of this checker. Detected when that copy's own --report-self-test
  // fails on the numeric-token vectors (`selfTest`).
  MR01: {
    property: "report numeric tokens are validated whole, once, and in range",
    selfTest: true,
    edits: [
      {
        file: "tools/check-native-windows-job.mjs",
        find: '    const hits = tokens.filter((token) => token.startsWith(prefix));\n    if (hits.length === 0) return { error: "missing-field" };\n    if (hits.length > 1) return { error: "duplicate-field" };\n    const text = hits[0].slice(prefix.length);\n    if (!DECIMAL_TOKEN.test(text)) return { error: "malformed-field" };\n    const value = Number(text);\n    if (!Number.isSafeInteger(value)) return { error: "out-of-range-field" };\n    values[key] = value;\n',
        replace:
          '    const match = line.match(new RegExp(` ${key}=(\\\\d+)`));\n    if (!match) return { error: "missing-field" };\n    values[key] = Number(match[1]);\n',
      },
    ],
  },
};

// ---------------------------------------------------------------------------
// Observation controls (E0c-W-R1, F01). No source edit: the smoke's
// test-only --observation-fault makes the real observation path fail, and
// the listed case must fail through its intended assertion while its report
// shows that fixture cleanup itself succeeded (`report`), so cleanup can
// never conceal the failed observation.
// ---------------------------------------------------------------------------
const OBSERVATION_CONTROLS = {
  MO01: {
    property:
      "a failed membership query in the campaign is never an empty job, even with successful cleanup",
    intended:
      /t-r2-01-8: every post-termination membership observation succeeded/,
    runtime: ["createprocess-campaign"],
    args: ["--iterations", "3", "--observation-fault", "query-failure"],
    report: /^\[windows-job\] t-r2-01-8 .* cleanup-failures=0 /,
  },
  MO02: {
    property:
      "a failed membership query at the zero-expected-helper pause point never passes",
    intended:
      /w11: the pause-point membership observation succeeded \(after-job-setup-before-face-launch\)/,
    runtime: ["startup-interruption"],
    args: ["--observation-fault", "query-failure"],
    report:
      /^\[windows-job\] w11 pause-point=after-job-setup-before-face-launch .*observation=failed .*cleanup=ok$/,
  },
  MO03: {
    property:
      "an unresolved member identity is never containment, even with successful cleanup",
    intended: /w11: every harness-job member was identified at the pause point/,
    runtime: ["startup-interruption"],
    args: ["--observation-fault", "unresolved-member"],
    report:
      /^\[windows-job\] w11 pause-point=.* observation=failed contained=no cleanup=ok$/,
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

// Strips // and /* */ comments while keeping string and character literals,
// so brace matching and searches see code only.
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

function runStatic(root) {
  const read = (file) => {
    const full = join(root, file);
    if (!existsSync(full)) fail(`static: ${file} is missing`);
    return readFileSync(full, "utf8").replaceAll("\r\n", "\n");
  };
  const sessionRaw = read(FILES.session);
  const session = stripComments(sessionRaw);
  const header = stripComments(read(FILES.header));
  const cmake = read(FILES.cmake);
  // An isolated mutation tree holds native/tracker-core only: there the CI
  // wiring check (WS09) is reported as not applicable, never as passed.
  const workflowPresent = existsSync(join(root, FILES.workflow));
  const workflow = workflowPresent ? read(FILES.workflow) : "";
  const main = stripComments(read(FILES.main));
  const results = [];
  const check = (id, name, ok, detail = "") =>
    results.push({ id, name, ok: Boolean(ok), detail });

  const windowsStart = sessionRaw.indexOf(
    "#ifdef _WIN32\n\n#ifndef _WIN32_WINNT",
  );
  const windowsEnd = sessionRaw.indexOf("#else  // POSIX");
  const windows =
    windowsStart >= 0 && windowsEnd > windowsStart
      ? stripComments(sessionRaw.slice(windowsStart, windowsEnd))
      : "";
  const prepare =
    bodyAfter(
      windows,
      windows.indexOf(
        "WindowsJobContainmentStatus prepareWindowsJobContainment() noexcept {",
      ),
    ) ?? "";
  const launch =
    bodyAfter(windows, windows.indexOf("LaunchResult platformLaunch(")) ?? "";
  const verifyAt = launch.indexOf(
    "IsProcessInJob(processInfo.hProcess, containmentJob, &inJob)",
  );
  const failureBlock =
    verifyAt >= 0
      ? (bodyAfter(
          launch,
          launch.indexOf("if (!queried || inJob != TRUE)", verifyAt),
        ) ?? "")
      : "";

  // WS01 (W13/A16): closed policy, default None, availability gates.
  {
    const enumBody =
      bodyAfter(header, header.indexOf("enum class HelperLaunchContainment")) ??
      "";
    const supported =
      bodyAfter(
        session,
        session.indexOf("bool isSupportedHelperLaunchContainment("),
      ) ?? "";
    const available =
      bodyAfter(
        session,
        session.indexOf("bool isAvailableHelperLaunchContainment("),
      ) ?? "";
    const start =
      bodyAfter(
        session,
        session.indexOf("bool HelperProcessSession::start()"),
      ) ?? "";
    check(
      "WS01",
      "closed-containment-policy",
      enumBody.replace(/\s+/g, "") ===
        "None,LinuxParentDeathSignal,WindowsJobObject," &&
        header.includes(
          "HelperLaunchContainment launchContainment = HelperLaunchContainment::None;",
        ) &&
        supported.includes("HelperLaunchContainment::WindowsJobObject") &&
        ordered(available, [
          "case HelperLaunchContainment::WindowsJobObject:",
          "#if defined(_WIN32)",
          "return windowsJobContainmentStatus() == WindowsJobContainmentStatus::Ready;",
          "#else",
          "return false;",
          "#endif",
        ]) &&
        ordered(start, [
          "isSupportedHelperLaunchContainment(config_.launchContainment)",
          "HelperDiagnosticCategory::MalformedMessage",
          "isAvailableHelperLaunchContainment(config_.launchContainment)",
          "HelperDiagnosticCategory::LaunchFailure",
          "platformLaunch(",
        ]) &&
        !/prepareWindowsJobContainment\s*\(/.test(start),
    );
  }

  // WS02 (W02/W03): holder preparation contract.
  check(
    "WS02",
    "job-holder-preparation",
    ordered(prepare, [
      "std::lock_guard<std::mutex> lock(g_windowsJobHolder.mutex);",
      "if (g_windowsJobHolder.status != WindowsJobContainmentStatus::NotPrepared) {",
      "return g_windowsJobHolder.status;",
      "g_windowsJobHolder.status = WindowsJobContainmentStatus::Unavailable;",
      "#if defined(PROC_THREAD_ATTRIBUTE_JOB_LIST)",
      "CreateJobObjectW(nullptr, nullptr)",
      "if (job == nullptr) {",
      "return g_windowsJobHolder.status;",
      "limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;",
      "SetInformationJobObject(\n      job, JobObjectExtendedLimitInformation, &limits, sizeof(limits));",
      "if (!limited) {",
      "CloseHandle(job);",
      "return g_windowsJobHolder.status;",
      "g_windowsJobHolder.job = job;",
      "g_windowsJobHolder.status = WindowsJobContainmentStatus::Ready;",
    ]) &&
      !/BREAKAWAY|UIRestrictions|UILIMIT/.test(prepare) &&
      (prepare.match(/CreateJobObjectW\(nullptr, nullptr\)/g) ?? []).length ===
        2,
  );

  // WS03 (W02): the published Job HANDLE is never closed, duplicated, made
  // inheritable, or listed for inheritance.
  {
    const jobUses = session.match(/g_windowsJobHolder\.job\b[^;]*;/g) ?? [];
    // The frame writer legitimately duplicates its own pipe HANDLE; no
    // DuplicateHandle call may name the Job HANDLE or the holder.
    const duplicateCalls = session.match(/DuplicateHandle\s*\([^;]*;/g) ?? [];
    check(
      "WS03",
      "job-handle-ownership",
      windows.length > 0 &&
        duplicateCalls.every(
          (call) =>
            !/\bjob\b|containmentJob|g_windowsJobHolder|jobList/.test(call),
        ) &&
        !/CloseHandle\s*\(\s*(g_windowsJobHolder\.job|containmentJob|jobList)/.test(
          session,
        ) &&
        !/SetHandleInformation\s*\(\s*(job|containmentJob|g_windowsJobHolder)/.test(
          session,
        ) &&
        !/inheritedHandles\.push_back\s*\(\s*containmentJob/.test(session) &&
        !/CreateJobObjectW\s*\(\s*&/.test(session) &&
        jobUses.length >= 1 &&
        jobUses.every(
          (use) =>
            use === "g_windowsJobHolder.job = job;" ||
            /^g_windowsJobHolder\.job\s*:/.test(use) ||
            use.startsWith("g_windowsJobHolder.job\n"),
        ),
      `job-uses=${jobUses.length} duplicate-calls=${duplicateCalls.length}`,
    );
  }

  // WS04 (W04/W05): one attribute list with HANDLE_LIST and, only when
  // contained, JOB_LIST; CreateProcess, then verification.
  check(
    "WS04",
    "attribute-list-and-verification",
    ordered(launch, [
      "const bool contained =\n      config.launchContainment == HelperLaunchContainment::WindowsJobObject;",
      "containmentJob = windowsJobHandleIfReady();",
      "if (containmentJob == nullptr) {",
      "return LaunchResult::FailedBeforeChild;",
      "registry.reserveChildFallback(",
      "const DWORD attributeCount = contained ? 2 : 1;",
      "InitializeProcThreadAttributeList(nullptr, attributeCount, 0, &attributeListSize);",
      "InitializeProcThreadAttributeList(\n      attributeList, attributeCount, 0, &attributeListSize);",
      "std::vector<HANDLE> inheritedHandles = {stdinRead, stdoutWrite, stderrWrite};",
      "PROC_THREAD_ATTRIBUTE_HANDLE_LIST",
      "HANDLE jobList[1] = {containmentJob};",
      "if (contained) {",
      "PROC_THREAD_ATTRIBUTE_JOB_LIST, jobList,",
      "if (!jobListSet) {",
      "DeleteProcThreadAttributeList(attributeList);",
      "closeAllPipes();",
      "return LaunchResult::FailedBeforeChild;",
      "CreateProcessA(",
      "EXTENDED_STARTUPINFO_PRESENT, environmentBlock",
      "DeleteProcThreadAttributeList(attributeList);",
      "if (!launched) {",
      "return LaunchResult::FailedBeforeChild;",
      "if (contained) {",
      "IsProcessInJob(processInfo.hProcess, containmentJob, &inJob)",
      "if (!queried || inJob != TRUE) {",
      "handles.childStdinWrite = stdinWrite;",
      "return LaunchResult::Launched;",
    ]) && (launch.match(/CreateProcessA\s*\(/g) ?? []).length === 1,
  );

  // WS05 (W04): no suspended assignment, breakaway, retry, or downgrade.
  check(
    "WS05",
    "no-fallback-or-downgrade",
    windows.length > 0 &&
      !/CREATE_SUSPENDED|AssignProcessToJobObject|CREATE_BREAKAWAY_FROM_JOB|ResumeThread/.test(
        windows,
      ) &&
      !/launchContainment\s*=(?!=)/.test(windows) &&
      !/contained\s*=\s*false/.test(launch),
  );

  // WS06 (W06/W07): verification failure keeps ownership until a confirmed
  // exit, otherwise commits the prepared entry; the child is never dropped.
  check(
    "WS06",
    "verification-failure-ownership",
    ordered(failureBlock, [
      "handles.process = processInfo.hProcess;",
      "handles.thread = processInfo.hThread;",
      "handles.childFallback = std::move(fallback);",
      "platformForceTerminate(handles, kDefaultChildCleanupDeadlineMs);",
      "if (childOwnershipReleased(outcome)) {",
      "platformReleaseChildProcess(handles);",
      "return LaunchResult::FailedChildReleased;",
      "if (transferChildProcessToRegistry(\n              handles, terminationConfirmedDelivered(outcome))) {",
      "return LaunchResult::FailedOwnershipTransferred;",
      "handles.launched = true;",
      "return LaunchResult::FailedOwnershipUnconfirmed;",
    ]) &&
      !/closeHandleOnce\s*\(\s*(handles\.process|handles\.thread)\s*\)/.test(
        failureBlock,
      ) &&
      !/CloseHandle\s*\(\s*processInfo/.test(failureBlock),
  );

  // WS07 (W14, AL-0): only the session, its header, and the qualification
  // smokes refer to the Windows policy or the holder. No production route,
  // CLI flag, environment variable, or activation constant.
  {
    const allowed = new Set([
      FILES.session,
      FILES.header,
      FILES.smoke,
      FILES.posixSmoke,
      // E0d: the dormant containment-mode selection component and its
      // qualification smoke (exact files; lvk-tracker-core compiles neither).
      FILES.selection,
      FILES.selectionHeader,
      FILES.selectionSmoke,
      // E5: the dormant Pose lane worker and its qualification smoke (exact
      // files; compiled only into lvk-pose-lane-worker-smoke).
      `${SRC}/pose_lane_worker.h`,
      `${SRC}/pose_lane_worker.cpp`,
      `${SRC}/pose_lane_worker_smoke.cpp`,
      // E6-D: the dormant coordinator (owner of the compiled, empty
      // kMultiRegionQualifiedPlatforms), its qualification smokes, and
      // main.cpp's activation gate. AL-0 reachability is proven by
      // tools/check-multi-region-activation.mjs; main.cpp is constrained
      // below to the gate shape only.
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
          /WindowsJobObject|prepareWindowsJobContainment|windowsJobContainmentStatus|WindowsJobContainmentStatus|kMultiRegionQualifiedPlatforms|containment_setup|ContainmentDecision|ContainmentStartupRequest|establishContainmentDecision/.test(
            text,
          )
        ) {
          offenders.push(rel);
        }
      }
    }
    // E0d: the production tracker target compiles no selection source.
    const trackerSources = (() => {
      const at = cmake.indexOf("add_executable(lvk-tracker-core");
      const end = at >= 0 ? cmake.indexOf(")", at) : -1;
      return at >= 0 && end > at ? cmake.slice(at, end) : "";
    })();
    // E6-D: main.cpp names no Windows policy or holder and establishes a
    // decision exactly once, from the compiled set only.
    const mainCode = main.replace(/\/\/[^\n]*/g, "");
    const mainGateOnly =
      !/JobObject|prepareWindowsJobContainment|WindowsJobContainmentStatus|kMultiRegionQualifiedPlatforms|ContainmentQualification\s*[{(a-zA-Z]/.test(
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
      "WS07",
      "containment-dormant",
      offenders.length === 0 &&
        trackerSources.length > 0 &&
        (!trackerSources.includes("containment_setup") ||
          trackerSources.includes("src/multi_region_coordinator.cpp")) &&
        !/getenv\s*\(/.test(session) &&
        mainGateOnly &&
        !/kMultiRegionQualifiedPlatforms/.test(sessionRaw),
      `offending-files=${offenders.length} main-gate-only=${mainGateOnly ? "yes" : "no"}`,
    );
  }

  // WS08: seams are compiled into qualification targets only; the smoke is
  // Windows-only.
  {
    const trackerTarget =
      cmake.slice(
        cmake.indexOf("add_executable(lvk-tracker-core"),
        cmake.indexOf("add_executable(lvk-synthetic-helper"),
      ) ?? "";
    const smokeBlock = (() => {
      const at = cmake.indexOf("add_executable(lvk-helper-windows-job-smoke");
      const ifAt = cmake.lastIndexOf("if(WIN32)", at);
      const endAt = cmake.indexOf("endif()\nendif()", at);
      return at >= 0 && ifAt >= 0 && endAt > at ? cmake.slice(ifAt, endAt) : "";
    })();
    check(
      "WS08",
      "test-seam-scope",
      !trackerTarget.includes("LVK_HELPER_LIFECYCLE_TEST_SEAM") &&
        smokeBlock.includes(
          "target_compile_definitions(lvk-helper-windows-job-smoke PRIVATE LVK_HELPER_LIFECYCLE_TEST_SEAM=1)",
        ) &&
        smokeBlock.includes("src/helper_windows_job_smoke.cpp"),
    );
  }

  // WS09: CI keeps every existing job and runs this qualification on
  // Windows (all cases and the mutation campaign).
  if (!workflowPresent) {
    results.push({
      id: "WS09",
      name: "ci-wiring",
      ok: true,
      detail: "not-applicable",
    });
    return results;
  }
  check(
    "WS09",
    "ci-wiring",
    [
      "native:",
      "windows-cleanup:",
      "linux-pid-claim-lifetime:",
      "linux-posix-launch:",
      "windows-job-containment:",
    ].every((job) => workflow.includes(`\n  ${job}\n`)) &&
      workflow.includes("node tools/check-native-windows-job.mjs --static") &&
      /check-native-windows-job\.mjs "\$bin\/lvk-helper-windows-job-smoke\.exe" "\$bin\/lvk-synthetic-helper\.exe"/.test(
        workflow,
      ) &&
      workflow.includes("--expect-detected $mutation"),
  );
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
// Runtime cases.
// ---------------------------------------------------------------------------
function runCase(smoke, helper, name, watchdogMs, extraArgs) {
  return new Promise((done) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const started = Date.now();
    const append = (current, chunk) =>
      current.length >= OUTPUT_LIMIT
        ? current
        : current + chunk.toString("utf8");
    const child = spawn(smoke, [helper, "--case", name, ...extraArgs], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      timedOut = true;
      // Killing the smoke closes its Job HANDLEs: every contained fixture
      // and every harness job below it ends with it (KILL_ON_JOB_CLOSE).
      child.kill("SIGKILL");
    }, watchdogMs);
    child.stdout.on("data", (chunk) => {
      stdout = append(stdout, chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr = append(stderr, chunk);
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      done({
        error,
        stdout,
        stderr,
        code: null,
        timedOut,
        ms: Date.now() - started,
      });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      done({
        stdout,
        stderr,
        code,
        signal,
        timedOut,
        ms: Date.now() - started,
      });
    });
  });
}

function analyze(name, result) {
  const reports = result.stdout
    .split(/\r?\n/)
    .filter((line) => line.startsWith(REPORT_PREFIX))
    .filter((line) => /^[\x20-\x7e]+$/.test(line));
  const assertions = result.stderr
    .split(/\r?\n/)
    .filter((line) => line.startsWith(`${SMOKE_PREFIX}FAILED: `))
    .map((line) => line.slice(SMOKE_PREFIX.length));
  const resultLine = reports.find((line) =>
    line.startsWith(`${REPORT_PREFIX}case=${name} result=`),
  );
  return {
    reports: reports.filter((line) => line !== resultLine),
    assertions,
    result: resultLine ? resultLine.split("result=")[1] : null,
  };
}

// Live synthetic-helper processes (count only), or null when unavailable.
function liveHelperCount(helper) {
  const image = helper.split(/[\\/]/).pop();
  const result = spawnSync(
    "tasklist",
    ["/FI", `IMAGENAME eq ${image}`, "/FO", "CSV", "/NH"],
    { encoding: "utf8", windowsHide: true },
  );
  if (result.status !== 0 || typeof result.stdout !== "string") return null;
  return result.stdout
    .split(/\r?\n/)
    .filter((line) => line.toLowerCase().startsWith(`"${image.toLowerCase()}"`))
    .length;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function runPositive(smoke, helper, selected, iterations) {
  const before = liveHelperCount(helper);
  let passed = 0;
  const failures = [];
  for (const [name, covers, watchdog] of CASES) {
    if (selected && !selected.includes(name)) continue;
    const extra =
      name === "createprocess-campaign" && iterations
        ? ["--iterations", String(iterations)]
        : [];
    const result = await runCase(smoke, helper, name, watchdog, extra);
    if (result.error) fail(`${name}: the smoke could not be launched`);
    const analysis = analyze(name, result);
    const consistency =
      name === "createprocess-campaign"
        ? campaignConsistency(analysis.reports, iterations ?? 1000)
        : null;
    if (consistency) console.log(`${PREFIX}   campaign-report=${consistency}`);
    const ok =
      !result.timedOut &&
      result.code === 0 &&
      analysis.result === "ok" &&
      analysis.assertions.length === 0 &&
      (consistency === null || consistency === "consistent");
    for (const line of analysis.reports) console.log(`${PREFIX}   ${line}`);
    console.log(
      `${PREFIX} ${ok ? "PASS" : "FAIL"} ${name} (${covers}) exit=${result.code} ms=${result.ms}${result.timedOut ? " watchdog" : ""}`,
    );
    if (ok) {
      passed += 1;
    } else {
      failures.push(name);
      for (const line of analysis.assertions.slice(0, 12))
        console.log(`${PREFIX}   ${line}`);
    }
  }
  await sleep(SURVIVOR_SETTLE_MS);
  const after = liveHelperCount(helper);
  // Supplementary, mandatory evidence: an image-name process count can
  // never replace the owned identity and Job-membership evidence of each
  // case, and nothing is ever terminated by image name. An unavailable
  // count is not a pass.
  const survivorCheck =
    before === null || after === null
      ? "UNAVAILABLE"
      : after <= before
        ? "ok"
        : "FAILED";
  console.log(`${PREFIX} survivor-check=${survivorCheck}`);
  if (failures.length > 0) fail(`cases failed: ${failures.join(",")}`);
  if (survivorCheck === "FAILED")
    fail("a synthetic-helper process survived the run");
  if (survivorCheck === "UNAVAILABLE")
    fail("the post-run survivor observation was unavailable");
  return passed;
}

// E0c-W-R3: strict numeric report tokens. Every required key must occur as
// exactly one space-separated `key=value` token whose complete value is a
// nonnegative decimal integer without sign, prefix, fraction, exponent, or
// leading zero, within Number.MAX_SAFE_INTEGER. Anything else is rejected
// before conversion; nothing is read from a numeric prefix.
const DECIMAL_TOKEN = /^(?:0|[1-9][0-9]*)$/;

function reportNumericFields(line, keys) {
  const tokens = line.split(" ");
  const values = {};
  for (const key of keys) {
    const prefix = `${key}=`;
    const hits = tokens.filter((token) => token.startsWith(prefix));
    if (hits.length === 0) return { error: "missing-field" };
    if (hits.length > 1) return { error: "duplicate-field" };
    const text = hits[0].slice(prefix.length);
    if (!DECIMAL_TOKEN.test(text)) return { error: "malformed-field" };
    const value = Number(text);
    if (!Number.isSafeInteger(value)) return { error: "out-of-range-field" };
    values[key] = value;
  }
  return { values };
}

// F02: the campaign report must use the marker vocabulary, account for
// every iteration exactly once, and show every observation as successful.
function campaignConsistency(reports, requested) {
  const line = reports.find((r) => r.startsWith(`${REPORT_PREFIX}t-r2-01-8 `));
  if (!line) return "missing";
  if (/kills-inside|kills-elsewhere/.test(line)) return "legacy-wording";
  const keys = [
    "requested",
    "completed",
    "kills-with-pre-call-marker-same-attempt",
    "kills-with-pre-call-marker-changed-attempt",
    "kills-with-post-call-marker",
    "kills-with-other-marker",
    "observed",
    "failed-observations",
    "failed-queries",
    "parent-unconfirmed",
    "containment-successes",
    "containment-failures",
    "survivors",
    "unexpected-live",
    "unresolved",
    "cleanup-failures",
  ];
  const parsed = reportNumericFields(line, keys);
  if (parsed.error) return parsed.error;
  const v = parsed.values;
  const markers =
    v["kills-with-pre-call-marker-same-attempt"] +
    v["kills-with-pre-call-marker-changed-attempt"] +
    v["kills-with-post-call-marker"] +
    v["kills-with-other-marker"];
  if (v.requested !== requested || v.completed !== requested)
    return "incomplete";
  if (markers !== v.completed) return "marker-accounting";
  if (v.observed !== v.completed) return "unobserved-iterations";
  // Direct verdict accounting: one containment verdict per iteration.
  if (v["containment-successes"] + v["containment-failures"] !== v.completed)
    return "verdict-accounting";
  if (v["containment-failures"] !== 0) return "containment-failures";
  const zero = [
    "failed-observations",
    "failed-queries",
    "parent-unconfirmed",
    "survivors",
    "unexpected-live",
    "unresolved",
    "cleanup-failures",
  ];
  if (zero.some((k) => v[k] !== 0)) return "nonzero-failure-count";
  return "consistent";
}

async function runDetection(smoke, helper, id) {
  const mutation = MUTATIONS[id] ?? OBSERVATION_CONTROLS[id];
  if (!mutation) fail(`unknown mutation ${id}`);
  if (mutation.selfTest)
    fail(
      `mutation ${id} is detected by the isolated copy's own --report-self-test`,
    );
  if (!mutation.runtime)
    fail(`mutation ${id} is detected structurally; use --static --root`);
  for (const name of mutation.runtime) {
    const entry = CASES.find(([caseName]) => caseName === name);
    const result = await runCase(
      smoke,
      helper,
      name,
      entry[2],
      mutation.args ?? [],
    );
    if (result.error) fail(`${id} ${name}: the smoke could not be launched`);
    const analysis = analyze(name, result);
    if (result.timedOut) fail(`${id} ${name}: inconclusive (watchdog)`);
    const intendedHits = analysis.assertions.filter((line) =>
      mutation.intended.test(line),
    );
    const detected =
      analysis.result === "failed" &&
      result.code === 1 &&
      intendedHits.length > 0;
    if (!detected) {
      fail(
        `${id} ${name}: not detected by its intended assertion ${mutation.intended}`,
        [
          `exit=${result.code} result=${analysis.result}`,
          ...analysis.assertions.slice(0, 8),
        ],
      );
    }
    if (
      mutation.report &&
      !analysis.reports.some((line) => mutation.report.test(line))
    ) {
      fail(
        `${id} ${name}: the report does not show the required outcome ${mutation.report}`,
        analysis.reports.slice(0, 8),
      );
    }
    console.log(
      `${PREFIX} ${id} ${name} detected intended=${intendedHits.length} assertions=${analysis.assertions.length} (${mutation.property})`,
    );
    for (const line of analysis.assertions.slice(0, 4))
      console.log(`${PREFIX}   ${line}`);
  }
  console.log(
    `${PREFIX} OK mutation=${id} detected cases=${mutation.runtime.length}`,
  );
}

// ---------------------------------------------------------------------------
// Entry.
// ---------------------------------------------------------------------------
const args = process.argv.slice(2);
if (args[0] === "--list-mutations") {
  for (const [id, mutation] of Object.entries({
    ...MUTATIONS,
    ...OBSERVATION_CONTROLS,
  })) {
    console.log(
      `${id} ${mutation.static ? `static=${mutation.static}` : mutation.selfTest ? "self-test=--report-self-test" : `runtime=${mutation.runtime.join(",")}`} (${mutation.property})`,
    );
  }
  process.exit(0);
}
// E0c-W-R3 numeric-token regression vectors on the valid report `good`
// (requested=4). Legitimate zero and positive tokens are accepted; every
// malformed, signed, out-of-range, or duplicated token is rejected.
function NUMERIC_TOKEN_VECTORS(good) {
  const cf = (value) =>
    good.replace("containment-failures=0", `containment-failures=${value}`);
  const big = "9007199254740992"; // Number.MAX_SAFE_INTEGER + 1
  return [
    [cf("0x1"), 4, "malformed-field"],
    [cf("0.5"), 4, "malformed-field"],
    [cf("0abc"), 4, "malformed-field"],
    [cf("0e1"), 4, "malformed-field"],
    [cf("-1"), 4, "malformed-field"],
    [cf("-0"), 4, "malformed-field"],
    [cf("+0"), 4, "malformed-field"],
    [cf("00"), 4, "malformed-field"],
    [cf(""), 4, "malformed-field"],
    [cf(big), 4, "out-of-range-field"],
    [cf("1".repeat(400)), 4, "out-of-range-field"],
    [`${good} containment-failures=0`, 4, "duplicate-field"],
    [`${good} containment-failures=1`, 4, "duplicate-field"],
    [
      good.replace(
        "containment-failures=0",
        "containment-failures=1 containment-failures=0",
      ),
      4,
      "duplicate-field",
    ],
    [good.replace("observed=4", "observed=4x"), 4, "malformed-field"],
    [good.replace("completed=4", "completed=4.0"), 4, "malformed-field"],
    [good.replace("survivors=0", "survivors=0x0"), 4, "malformed-field"],
    [good.replace("requested=4", "requested=+4"), 4, "malformed-field"],
    [good.replace("requested=4", `requested=${big}`), 4, "out-of-range-field"],
    [`${good} survivors=1`, 4, "duplicate-field"],
    // Legitimate tokens stay accepted: zero, and positive integers up to
    // the safe limit where reconciliation allows them.
    [
      good
        .replace("targeting-timeouts=0", "targeting-timeouts=7")
        .replace(
          "job-association-count-increased=1",
          "job-association-count-increased=9007199254740991",
        ),
      4,
      "consistent",
    ],
    // Required fields at Number.MAX_SAFE_INTEGER, still reconciled.
    [
      good
        .replace("requested=4", "requested=9007199254740991")
        .replace("completed=4", "completed=9007199254740991")
        .replace("same-attempt=1", "same-attempt=9007199254740988")
        .replace("observed=4", "observed=9007199254740991")
        .replace(
          "containment-successes=4",
          "containment-successes=9007199254740991",
        ),
      Number.MAX_SAFE_INTEGER,
      "consistent",
    ],
  ];
}

if (args[0] === "--report-self-test") {
  // F02: the campaign-report classification on fixed synthetic lines.
  const good = `${REPORT_PREFIX}t-r2-01-8 requested=4 completed=4 seed=1 kills-with-pre-call-marker-same-attempt=1 kills-with-pre-call-marker-changed-attempt=1 kills-with-post-call-marker=1 kills-with-other-marker=1 targeting-timeouts=0 job-association-count-increased=1 observed=4 failed-observations=0 failed-queries=0 parent-unconfirmed=0 containment-successes=4 containment-failures=0 survivors=0 unexpected-live=0 unresolved=0 cleanup-failures=0 (empirical, not a proof)`;
  const vectors = [
    [good, 4, "consistent"],
    [good, 5, "incomplete"],
    [good.replace("same-attempt=1", "same-attempt=2"), 4, "marker-accounting"],
    [good.replace("observed=4", "observed=3"), 4, "unobserved-iterations"],
    [
      good.replace("failed-queries=0", "failed-queries=1"),
      4,
      "nonzero-failure-count",
    ],
    [good.replace("unresolved=0", "unresolved=1"), 4, "nonzero-failure-count"],
    [good.replace(" observed=4", ""), 4, "missing-field"],
    [`${good} kills-inside-createprocess=1`, 4, "legacy-wording"],
    [`${REPORT_PREFIX}case=x result=ok`, 4, "missing"],
    // DV12: direct containment-verdict accounting.
    [
      good
        .replace("containment-successes=4", "containment-successes=3")
        .replace("containment-failures=0", "containment-failures=1"),
      4,
      "containment-failures",
    ],
    [good.replace(" containment-failures=0", ""), 4, "missing-field"],
    [
      good.replace("containment-failures=0", "containment-failures=x"),
      4,
      "malformed-field",
    ],
    [
      good.replace("containment-successes=4", "containment-successes=3"),
      4,
      "verdict-accounting",
    ],
    // E0c-W-R3: strict numeric tokens (R3: these vectors were all
    // misread as valid numbers by the earlier prefix match).
    ...NUMERIC_TOKEN_VECTORS(good),
  ];
  let failures = 0;
  for (const [line, requested, expected] of vectors) {
    const actual = campaignConsistency([line], requested);
    if (actual !== expected) failures += 1;
    console.log(
      `${PREFIX} report-self-test expected=${expected} actual=${actual} ${actual === expected ? "ok" : "FAILED"}`,
    );
  }
  if (failures > 0) fail(`report self-test failed: ${failures}`);
  console.log(`${PREFIX} OK report-self-test vectors=${vectors.length}`);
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
    "usage: <windows-job-smoke> <synthetic-helper> [--cases a,b] [--iterations N] [--expect-detected <MWxx>]",
  );
}
if (process.platform !== "win32") {
  console.log(
    `${PREFIX} skipped: the runtime cases are Windows-only (platform=${process.platform})`,
  );
  process.exit(0);
}
const smoke = resolve(smokeArgument);
const helper = resolve(helperArgument);
if (!existsSync(smoke) || !existsSync(helper)) {
  fail("the smoke or the synthetic helper does not exist");
}
const detectIndex = flags.indexOf("--expect-detected");
const casesIndex = flags.indexOf("--cases");
const iterationsIndex = flags.indexOf("--iterations");
const selected = casesIndex >= 0 ? flags[casesIndex + 1].split(",") : null;
const iterations =
  iterationsIndex >= 0 ? Number.parseInt(flags[iterationsIndex + 1], 10) : null;
if (selected) {
  for (const name of selected) {
    if (!CASES.some(([caseName]) => caseName === name))
      fail(`unknown case ${name}`);
  }
}
if (detectIndex >= 0) {
  await runDetection(smoke, helper, flags[detectIndex + 1]);
} else {
  const passed = await runPositive(smoke, helper, selected, iterations);
  console.log(
    `${PREFIX} OK cases-passed=${passed} platform=${process.platform}`,
  );
}
