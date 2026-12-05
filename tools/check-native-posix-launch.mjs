#!/usr/bin/env node
// v0.16.0 Phase E / E0b (Phase C R5/R6; OD-11 bounded part, OD-13): POSIX
// launch hardening and Linux child-contract qualification.
//
// Usage:
//   node tools/check-native-posix-launch.mjs --static [--root <tree>] [--expect-detected <MBxx>]
//   node tools/check-native-posix-launch.mjs <posix-launch-smoke> <synthetic-helper> [--sanitized] [--tracker <lvk-tracker-core>] [--cases a,b]
//   node tools/check-native-posix-launch.mjs <posix-launch-smoke> <synthetic-helper> --expect-detected <MBxx>
//   node tools/check-native-posix-launch.mjs --apply-mutation <MBxx> <isolated-tree-root>
//   node tools/check-native-posix-launch.mjs --g-l1 <libc-source-root> <prctl-disassembly.txt>
//   node tools/check-native-posix-launch.mjs --compare-baseline <baseline-tracker> <candidate-tracker> <synthetic-helper>
//
// --static runs the structural checks (S01-S16) on this checkout or on
// --root. Each runtime case of lvk-helper-posix-launch-smoke runs in its own
// fresh process and process group under a finite watchdog; a case passes
// only with exit 0, its "result=ok" line, no failed assertion, no sanitizer
// report, and no live process left in its group. --tracker adds the T-F03-6
// CLI exclusion run. --expect-detected inverts the check for a mutated tree:
// the mutation's intended assertion must fail (a watchdog expiry is
// inconclusive, never a detection). --apply-mutation edits an isolated copy
// (never this checkout) with exact single-occurrence replacements. --g-l1
// resolves the x86_64 prctl definition in the libc source tree (explicit
// wrapper or syscalls.list template) and checks it with the disassembly.
//
// Output holds fixed tokens and counts only: no pid, descriptor number,
// path, errno, or raw helper output. Runtime cases other than
// containment-policy are POSIX-only and are reported as skipped elsewhere.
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
const PREFIX = "[posix-launch-check]";
const SURVIVOR_SETTLE_MS = 3000;
const OUTPUT_LIMIT = 1 << 20;

const ASAN_OPTIONS = [
  "halt_on_error=1",
  "abort_on_error=0",
  "detect_leaks=1",
  "detect_stack_use_after_return=1",
  "check_initialization_order=1",
  "strict_init_order=1",
  "detect_odr_violation=2",
  "allocator_may_return_null=0",
].join(":");
const UBSAN_OPTIONS = ["halt_on_error=1", "print_stacktrace=1"].join(":");

// [case, covers, watchdog ms, platforms]
const CASES = [
  ["containment-policy", "A11 A16", 60000, "all"],
  ["plan", "T-F03-3 A01", 30000, "posix"],
  ["concurrent-fd-inheritance", "T-F03-1 A02 A10", 240000, "posix"],
  ["concurrent-exit-isolation", "T-F03-2", 120000, "posix"],
  ["allocator-contention", "T-F03-3", 300000, "posix"],
  ["concurrent-failure-isolation", "T-F03-5 A09 A13", 180000, "posix"],
  ["launch-serialization", "A07 A08", 60000, "posix"],
  ["descriptor-failure", "A03", 60000, "posix"],
  ["low-descriptors", "A03 A04 A05", 60000, "posix"],
  ["termination-outcomes", "T-R2-03-7", 120000, "posix"],
  ["containment-setup-failure", "T-R2-03-1 A12", 60000, "linux"],
  ["containment-parent-mismatch", "T-R2-03-2 A12", 60000, "linux"],
  ["containment-thread-lifetime", "T-R2-03-3 A11", 60000, "linux"],
  ["containment-credentials", "T-R2-03-4", 60000, "linux"],
  ["containment-parent-exit", "T-R2-03-5", 90000, "linux"],
];

const SRC = "native/tracker-core/src";
const FILES = {
  session: `${SRC}/helper_process_session.cpp`,
  header: `${SRC}/helper_process_session.h`,
  registry: `${SRC}/helper_process_cleanup_registry.cpp`,
  main: `${SRC}/main.cpp`,
  synthetic: `${SRC}/synthetic_helper_main.cpp`,
  helpers: "native/tracker-core/helpers",
};

// ---------------------------------------------------------------------------
// Mutations (isolated copies only). Each targets one E0b property and names
// the assertion intended to detect it.
// ---------------------------------------------------------------------------
const SESSION = FILES.session;
const MUTATIONS = {
  // Pre-fork argument preparation: the argv terminator is dropped.
  MB01: {
    property: "pre-fork argument preparation",
    runtime: ["plan"],
    edits: [
      {
        file: SESSION,
        find: "      argvOut.push_back(const_cast<char*>(argument.c_str()));\n    }\n    argvOut.push_back(nullptr);\n",
        replace:
          "      argvOut.push_back(const_cast<char*>(argument.c_str()));\n    }\n",
      },
    ],
  },
  // Async-signal-safe child path: an allocation in the child.
  MB02: {
    property: "no allocation in the child path",
    static: "S04",
    edits: [
      {
        file: SESSION,
        find: "  // 4. Exec. On success",
        replace:
          "  char* scratch = new char[1];\n  delete[] scratch;\n  // 4. Exec. On success",
      },
    ],
  },
  // Close-on-exec descriptor ownership: pipe2 without O_CLOEXEC.
  MB03: {
    property: "close-on-exec descriptor ownership",
    runtime: ["concurrent-fd-inheritance"],
    edits: [
      {
        file: SESSION,
        find: "  if (pipe2(fds, O_CLOEXEC) != 0) {\n",
        replace: "  if (pipe2(fds, 0) != 0) {\n",
      },
    ],
  },
  // Launch serialization scope: the mutex is held across the exec wait.
  MB04: {
    property: "launch mutex released before the exec-status wait",
    runtime: ["launch-serialization"],
    edits: [
      {
        file: SESSION,
        find: "    closeFdOnce(framePipe[0]);\n  }\n  critical.release();\n",
        replace: "    closeFdOnce(framePipe[0]);\n  }\n",
      },
      {
        file: SESSION,
        find: "      execErrPipe[0], &childErrno, sizeof(childErrno), config.launchTimeoutMs);\n  closeFdOnce(execErrPipe[0]);\n",
        replace:
          "      execErrPipe[0], &childErrno, sizeof(childErrno), config.launchTimeoutMs);\n  closeFdOnce(execErrPipe[0]);\n  critical.release();\n",
      },
    ],
  },
  // Launch serialization scope: the mutex is never taken.
  MB05: {
    property: "launch serialization",
    runtime: ["concurrent-fd-inheritance"],
    edits: [
      {
        file: SESSION,
        find: "  PosixLaunchCriticalSection critical;\n  if (!critical.acquire()) {\n",
        replace: "  PosixLaunchCriticalSection critical;\n  if (false) {\n",
      },
    ],
  },
  // Checked required child setup: a failed prctl is ignored.
  MB06: {
    property: "checked PR_SET_PDEATHSIG",
    runtime: ["containment-setup-failure"],
    edits: [
      {
        file: SESSION,
        find: "    if (armed != 0) {\n      reportChildLaunchFailure(plan.execStatusFd, armError);\n",
        replace:
          "    if (false) {\n      reportChildLaunchFailure(plan.execStatusFd, armError);\n",
      },
    ],
  },
  // Parent identity validation: the getppid() recheck is skipped.
  MB07: {
    property: "parent identity recheck",
    runtime: ["containment-parent-mismatch"],
    edits: [
      {
        file: SESSION,
        find: "    if (parent != plan.parentPid) {\n",
        replace: "    if (false) {\n",
      },
    ],
  },
  // Containment policy gating: a containment request is silently dropped.
  MB08: {
    property: "containment request honored (never downgraded)",
    runtime: ["containment-thread-lifetime"],
    edits: [
      {
        file: SESSION,
        find: "  plan.parentDeathSignal = parentDeathSignal;\n",
        replace: "  plan.parentDeathSignal = false;\n",
      },
    ],
  },
  // Containment policy gating: the default policy arms containment.
  MB09: {
    property: "default policy never contained",
    runtime: ["containment-policy"],
    edits: [
      {
        file: SESSION,
        find: "  plan.parentDeathSignal = parentDeathSignal;\n",
        replace: "  plan.parentDeathSignal = true;\n",
      },
    ],
  },
  // Failure ownership preservation: an unresolved failed child is dropped.
  MB10: {
    property: "post-fork failure ownership transfer",
    runtime: ["containment-setup-failure"],
    edits: [
      {
        file: SESSION,
        find: "    transferPidToRegistry(\n        fallback, deadChild, terminationConfirmedDelivered(outcome));\n    return LaunchResult::FailedOwnershipTransferred;\n",
        replace: "    return LaunchResult::FailedChildReleased;\n",
      },
    ],
  },
  // Credential rejection: the pre-fork executable check is skipped.
  MB11: {
    property: "pre-fork credential rejection",
    runtime: ["containment-credentials"],
    edits: [
      {
        file: SESSION,
        find: "  if (parentDeathSignal &&\n      !executableEligibleForParentDeathSignal(config.executablePath.c_str())) {\n",
        replace: "  if (false) {\n",
      },
    ],
  },
  // Low-descriptor alias handling: pipe ends are no longer relocated.
  MB12: {
    property: "low-descriptor relocation",
    runtime: ["low-descriptors"],
    edits: [
      {
        file: SESSION,
        find: "    if (fd < kMinLaunchPipeFd && !relocateAboveChildDescriptors(fd)) {\n",
        replace: "    if (false && !relocateAboveChildDescriptors(fd)) {\n",
      },
    ],
  },
};

function fail(message, details = []) {
  console.error(`${PREFIX} FAILED: ${message}`);
  for (const line of details) {
    console.error(`${PREFIX}   ${line}`);
  }
  process.exit(1);
}

function applyMutation(id, rootArgument) {
  const mutation = MUTATIONS[id];
  if (!mutation) {
    fail(`unknown mutation ${id}`);
  }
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
      contents.set(file, readFileSync(file, "utf8"));
    }
    const text = contents.get(file);
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    const find = edit.find.replaceAll("\n", eol);
    const occurrences = text.split(find).length - 1;
    if (occurrences !== 1) {
      fail(
        `mutation ${id}: anchor in ${edit.file} occurs ${occurrences} times, expected 1`,
      );
    }
    contents.set(file, text.replace(find, edit.replace.replaceAll("\n", eol)));
  }
  for (const [file, text] of contents) {
    writeFileSync(file, text);
  }
  console.log(
    `${PREFIX} applied mutation ${id} (${mutation.edits.length} edit(s); ${mutation.property}) to the isolated tree`,
  );
}

// ---------------------------------------------------------------------------
// Structural checks.
// ---------------------------------------------------------------------------

// Removes // and /* */ comments, keeping string and character literals (and
// line structure) intact.
function stripCppComments(text) {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    const next = text[i + 1];
    if (c === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
      continue;
    }
    if (c === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
        if (text[i] === "\n") out += "\n";
        i += 1;
      }
      i += 2;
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
      i += 1;
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}

// Returns the brace-delimited body following `start` (exclusive of the
// braces), skipping braces in string and character literals.
function bodyAfter(text, start) {
  const open = text.indexOf("{", start);
  if (start < 0 || open < 0) return null;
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

function count(text, needle) {
  return text.split(needle).length - 1;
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
  const session = stripCppComments(sessionRaw);
  const header = stripCppComments(read(FILES.header));
  const registry = read(FILES.registry);
  const main = stripCppComments(read(FILES.main));
  const synthetic = stripCppComments(read(FILES.synthetic));
  const results = [];
  const check = (id, label, ok, detail = "") =>
    results.push({ id, label, ok: Boolean(ok), detail });

  // Function bodies.
  const createPipe = bodyAfter(
    session,
    session.indexOf("bool createLaunchPipe(int (&fds)[2]"),
  );
  const relocate = bodyAfter(
    session,
    session.indexOf("bool relocateAboveChildDescriptors(int& fd)"),
  );
  const prepareArgv = bodyAfter(
    session,
    session.indexOf("bool preparePosixLaunchArgv("),
  );
  const eligible = bodyAfter(
    session,
    session.indexOf(
      "bool executableEligibleForParentDeathSignal(const char* path)",
    ),
  );
  const firstLaunch = session.indexOf("LaunchResult platformLaunch(");
  const secondLaunch = session.indexOf(
    "LaunchResult platformLaunch(",
    firstLaunch + 1,
  );
  const windowsLaunch = bodyAfter(session, firstLaunch) ?? "";
  const posixLaunch = bodyAfter(session, secondLaunch) ?? "";
  const regionBegin = sessionRaw.indexOf("// LVK-E0B-CHILD-PATH-BEGIN");
  const regionEnd = sessionRaw.indexOf("// LVK-E0B-CHILD-PATH-END");
  const region =
    regionBegin >= 0 && regionEnd > regionBegin
      ? stripCppComments(sessionRaw.slice(regionBegin, regionEnd))
      : "";
  const childSignature =
    "[[noreturn]] void runPosixLaunchChild(const PosixLaunchPlan& plan) noexcept";
  const child = bodyAfter(region, region.indexOf(childSignature)) ?? "";

  // S01 (A02): atomic close-on-exec creation on Linux, no silent fallback;
  // checked fallback elsewhere.
  {
    const linuxStart = createPipe?.indexOf("#if defined(__linux__)") ?? -1;
    const elseAt = createPipe?.indexOf("#else", linuxStart) ?? -1;
    const endAt = createPipe?.indexOf("#endif", elseAt) ?? -1;
    const linuxBranch =
      linuxStart >= 0 && elseAt > linuxStart
        ? createPipe.slice(linuxStart, elseAt)
        : "";
    const otherBranch =
      elseAt >= 0 && endAt > elseAt ? createPipe.slice(elseAt, endAt) : "";
    const barePipeCalls = (session.match(/(?<![\w.])pipe\s*\(/g) ?? []).length;
    check(
      "S01",
      "atomic-cloexec",
      linuxBranch.includes("pipe2(fds, O_CLOEXEC) != 0") &&
        !/(?<![\w.])pipe\s*\(/.test(linuxBranch) &&
        count(session, "pipe2(") === 1 &&
        otherBranch.includes("setCloexecChecked(fds[0])") &&
        otherBranch.includes("setCloexecChecked(fds[1])") &&
        barePipeCalls === 1 &&
        /^#if !defined\(__linux__\)\s*\nbool setCloexecChecked\(int fd\)/m.test(
          session,
        ),
      `bare-pipe-calls=${barePipeCalls}`,
    );
  }

  // S02 (A04/A05): every pipe end is relocated above the child's fixed
  // descriptors with F_DUPFD_CLOEXEC.
  check(
    "S02",
    "low-descriptor-relocation",
    /constexpr int kMinLaunchPipeFd = kFrameTransportChildFd \+ 1;/.test(
      session,
    ) &&
      /constexpr int kFrameTransportChildFd = 3;/.test(session) &&
      (createPipe ?? "").includes(
        "if (fd < kMinLaunchPipeFd && !relocateAboveChildDescriptors(fd)) {",
      ) &&
      (relocate ?? "").includes(
        "fcntl(fd, F_DUPFD_CLOEXEC, kMinLaunchPipeFd)",
      ) &&
      session.includes(
        '#if defined(__linux__) && !defined(F_DUPFD_CLOEXEC)\n#error "E0b requires F_DUPFD_CLOEXEC',
      ),
  );

  // S03 (T-F03-3): the child path is one bounded region whose functions are
  // all noexcept, and the child receives only const PosixLaunchPlan&.
  {
    const headers = [
      ...region.matchAll(
        /^(?:\[\[noreturn\]\]\s+)?(?:bool|void|int)\s+(\w+)\(([^)]*)\)\s*(noexcept)?\s*\{/gm,
      ),
    ];
    const allNoexcept =
      headers.length > 0 && headers.every((match) => match[3] === "noexcept");
    check(
      "S03",
      "child-path-signature",
      count(sessionRaw, "// LVK-E0B-CHILD-PATH-BEGIN") === 1 &&
        count(sessionRaw, "// LVK-E0B-CHILD-PATH-END") === 1 &&
        region.includes(childSignature) &&
        count(session, "runPosixLaunchChild(") === 2 &&
        posixLaunch.includes("runPosixLaunchChild(plan);") &&
        allNoexcept &&
        headers.map((match) => match[1]).join(",") ===
          "reportChildLaunchFailure,dup2Checked,runPosixLaunchChild",
      `functions=${headers.length}`,
    );
  }

  // S04 (A06): the child path calls only allow-listed async-signal-safe
  // functions (plus Linux prctl, gate G-L1) and allocates nothing.
  {
    const allowed = new Set([
      "write",
      "_exit",
      "dup2",
      "fcntl",
      "prctl",
      "getppid",
      "execv",
      "poll",
      "reportChildLaunchFailure",
      "dup2Checked",
      "runPosixLaunchChild",
      "if",
      "while",
      "defined",
      "sizeof",
    ]);
    const called = [...region.matchAll(/\b([A-Za-z_][\w:]*)\s*\(/g)].map(
      (match) => match[1],
    );
    const disallowed = [
      ...new Set(called.filter((name) => !allowed.has(name))),
    ];
    const forbidden = [
      /\bnew\b/,
      /\bdelete\b/,
      /\bmalloc\b|\bcalloc\b|\brealloc\b|\bfree\b/,
      /std::/,
      /\bthrow\b|\btry\b|\bcatch\b/,
      /\block\b|\bmutex\b|\block_guard\b|\bunique_lock\b/,
      /\bcerr\b|\bcout\b|\bprintf\b|\bfprintf\b|\bsyslog\b/,
      /\bstring\b|\bvector\b/,
      /(?<![_\w])exit\s*\(/,
    ].filter((pattern) => pattern.test(region));
    check(
      "S04",
      "child-path-calls",
      region.length > 0 && disallowed.length === 0 && forbidden.length === 0,
      `disallowed-calls=${disallowed.length} forbidden-tokens=${forbidden.length}`,
    );
  }

  // S05 (C-R2 §5.1): checked prctl -> getppid recheck -> dup2 -> execv, with
  // prctl reachable only under the plan's containment flag.
  {
    const guardAt = child.indexOf("if (plan.parentDeathSignal) {");
    const guarded = guardAt >= 0 ? (bodyAfter(child, guardAt) ?? "") : "";
    check(
      "S05",
      "child-order",
      ordered(child, [
        "#if defined(__linux__)",
        "if (plan.parentDeathSignal) {",
        "prctl(PR_SET_PDEATHSIG, static_cast<unsigned long>(SIGKILL)",
        "if (armed != 0) {",
        "reportChildLaunchFailure(plan.execStatusFd, armError);",
        "pid_t parent = getppid();",
        "if (parent != plan.parentPid) {",
        "reportChildLaunchFailure(plan.execStatusFd, ESRCH);",
        "#endif",
        "dup2Checked(plan.stdinFd, STDIN_FILENO)",
        "dup2Checked(plan.stdoutFd, STDOUT_FILENO)",
        "dup2Checked(plan.stderrFd, STDERR_FILENO)",
        "dup2Checked(plan.frameFd, kFrameTransportChildFd)",
        "execv(plan.argv[0], plan.argv);",
        "reportChildLaunchFailure(plan.execStatusFd, errno);",
      ]) &&
        count(region, "prctl(") === 1 &&
        count(region, "getppid(") === 1 &&
        guarded.includes("prctl(PR_SET_PDEATHSIG") &&
        guarded.includes("getppid()") &&
        count(session, "prctl(") === 1,
    );
  }

  // S06 (A07/A08): the launch critical section covers pipe creation, fork,
  // and the parent's closing of child-side ends only; it is released before
  // the exec-status wait and any failure cleanup, and no registry or claim
  // operation runs inside it.
  {
    const acquireAt = posixLaunch.indexOf("critical.acquire()");
    const releaseAt = posixLaunch.indexOf("critical.release();");
    const inside =
      acquireAt >= 0 && releaseAt > acquireAt
        ? posixLaunch.slice(acquireAt, releaseAt)
        : "";
    const insideForbidden = [
      "registry",
      "reserveChildFallback",
      "prepareClaim",
      "transferPidToRegistry",
      "killAndReapBounded",
      "readExactBounded",
      "waitpid",
      "failAfterChild",
      "executableEligibleForParentDeathSignal",
      "preparePosixLaunchArgv",
    ].filter((name) => inside.includes(name));
    check(
      "S06",
      "launch-critical-section",
      count(posixLaunch, "critical.acquire()") === 1 &&
        count(posixLaunch, "critical.release();") === 1 &&
        ordered(posixLaunch, [
          "reserveChildFallback(",
          "prepareClaim()",
          "preparePosixLaunchArgv(",
          "executableEligibleForParentDeathSignal(",
          "PosixLaunchCriticalSection critical;",
          "critical.acquire()",
          "createLaunchPipe(stdinPipe, LaunchPipe::Stdin)",
          "createLaunchPipe(execErrPipe, LaunchPipe::ExecStatus)",
          "createLaunchPipe(framePipe, LaunchPipe::Frame)",
          "plan.parentPid = getpid();",
          "fork()",
          "closeFdOnce(stdinPipe[0]);",
          "closeFdOnce(execErrPipe[1]);",
          "closeFdOnce(framePipe[0]);",
          "critical.release();",
          "readExactBounded(",
          "const auto failAfterChild",
        ]) &&
        insideForbidden.length === 0,
      `forbidden-inside=${insideForbidden.length}`,
    );
  }

  // S07: exactly one process-wide POSIX launch mutex and critical section;
  // the Windows launch takes no launch mutex.
  check(
    "S07",
    "single-posix-launch-mutex",
    count(session, "std::mutex g_posixLaunchMutex;") === 1 &&
      count(session, "g_posixLaunchMutex") === 2 &&
      session.includes(
        "std::unique_lock<std::mutex> lock_{g_posixLaunchMutex, std::defer_lock};",
      ) &&
      count(session, "PosixLaunchCriticalSection critical;") === 1 &&
      session.indexOf("std::mutex g_posixLaunchMutex;") >
        session.indexOf("#include <sys/wait.h>") &&
      windowsLaunch.length > 0 &&
      !/PosixLaunchCriticalSection|g_posixLaunchMutex|std::mutex|lock_guard|unique_lock|scoped_lock/.test(
        windowsLaunch,
      ),
  );

  // S08 (T-F03-3): the complete argv is prepared before the critical section
  // and fork; the plan only points into it.
  check(
    "S08",
    "pre-fork-launch-plan",
    ordered(prepareArgv ?? "", [
      "argvOut.reserve(arguments.size() + 2);",
      "argvOut.push_back(const_cast<char*>(executablePath.c_str()));",
      "argvOut.push_back(const_cast<char*>(argument.c_str()));",
      "argvOut.push_back(nullptr);",
    ]) &&
      /bool preparePosixLaunchArgv\(\s*const std::string& executablePath,\s*const std::vector<std::string>& arguments,\s*std::vector<char\*>& argvOut\) noexcept/.test(
        session,
      ) &&
      ordered(posixLaunch, [
        "preparePosixLaunchArgv(config.executablePath, arguments, argv)",
        "critical.acquire()",
        "plan.argv = argv.data();",
        "fork()",
      ]) &&
      /struct PosixLaunchPlan \{\s*char\* const\* argv = nullptr;/.test(
        session,
      ),
  );

  // S09 (C-R2 §5.2): credential-changing executables are rejected before
  // fork, outside the critical section; an unknown result is ineligible.
  check(
    "S09",
    "pre-fork-credential-rejection",
    ordered(eligible ?? "", [
      "if (stat(path, &info) != 0) {",
      "return false;",
      "if ((info.st_mode & (S_ISUID | S_ISGID)) != 0) {",
      "return false;",
      'getxattr(path, "security.capability", nullptr, 0);',
      "if (capabilityBytes >= 0) {",
      "return false;",
      "return errno == ENODATA || errno == ENOTSUP;",
    ]) &&
      ordered(posixLaunch, [
        "const bool parentDeathSignal = launchRequestsParentDeathSignal(config);",
        "if (parentDeathSignal &&\n      !executableEligibleForParentDeathSignal(config.executablePath.c_str())) {",
        "return LaunchResult::FailedBeforeChild;",
        "#else",
        "if (parentDeathSignal) {",
        "return LaunchResult::FailedBeforeChild;",
        "critical.acquire()",
      ]),
  );

  // S10 (A16): closed policy, default None; start() rejects unsupported and
  // unavailable values before any launch.
  {
    const enumBody =
      bodyAfter(header, header.indexOf("enum class HelperLaunchContainment")) ??
      "";
    const startAt = session.indexOf("bool HelperProcessSession::start()");
    const start = startAt >= 0 ? (bodyAfter(session, startAt) ?? "") : "";
    const available =
      bodyAfter(
        session,
        session.indexOf("bool isAvailableHelperLaunchContainment("),
      ) ?? "";
    check(
      "S10",
      "closed-containment-policy",
      enumBody.replace(/\s+/g, "") === "None,LinuxParentDeathSignal," &&
        header.includes(
          "HelperLaunchContainment launchContainment = HelperLaunchContainment::None;",
        ) &&
        ordered(start, [
          "isSupportedHelperLaunchContainment(config_.launchContainment)",
          "HelperDiagnosticCategory::MalformedMessage",
          "isAvailableHelperLaunchContainment(config_.launchContainment)",
          "HelperDiagnosticCategory::LaunchFailure",
          "platformLaunch(",
        ]) &&
        ordered(available, [
          "case HelperLaunchContainment::None:",
          "return true;",
          "case HelperLaunchContainment::LinuxParentDeathSignal:",
          "#if defined(__linux__)",
          "return true;",
          "#else",
          "return false;",
          "#endif",
        ]),
    );
  }

  // S11 (A17): containment stays dormant. Only the session implementation,
  // the qualification smoke, and this checker refer to it; nothing reads an
  // environment variable or CLI flag for it.
  {
    const allowedRefs = new Set([
      FILES.session,
      FILES.header,
      `${SRC}/helper_posix_launch_smoke.cpp`,
    ]);
    const roots = [
      "native/tracker-core/src",
      "native/tracker-core/helpers",
      "apps",
      "packages",
    ];
    const offenders = [];
    for (const dir of roots) {
      for (const file of listFiles(join(root, dir), (f) =>
        /\.(c|cc|cpp|h|hpp|py|ts|tsx|js|mjs|cjs)$/.test(f),
      )) {
        const rel = relative(root, file).replaceAll("\\", "/");
        if (allowedRefs.has(rel)) continue;
        const text = readFileSync(file, "utf8");
        if (
          /LinuxParentDeathSignal|HelperLaunchContainment|launchContainment/.test(
            text,
          )
        ) {
          offenders.push(rel);
        }
      }
    }
    check(
      "S11",
      "containment-dormant",
      offenders.length === 0 &&
        !/getenv\s*\(/.test(session) &&
        !/containment|pdeathsig|PDEATHSIG/i.test(main),
      `offending-files=${offenders.length}`,
    );
  }

  // S12 (T-R2-03-6): LVK helper sources spawn no process and change no
  // credential. ctypes is used only by the native FNV loader (noted).
  {
    const helperFiles = listFiles(join(root, FILES.helpers), (f) =>
      /\.py$/.test(f),
    ).filter((f) => !/[\\/]test_[^\\/]*\.py$/.test(f));
    const python = [
      /^\s*(import|from)\s+subprocess\b/m,
      /\bsubprocess\./,
      /^\s*(import|from)\s+multiprocessing\b/m,
      /^\s*(import|from)\s+pty\b/m,
      /ProcessPoolExecutor/,
      /\bos\.(fork|forkpty|system|popen|spawn\w*|exec\w*|posix_spawn\w*|set(e|re|res)?[ug]id|setgroups|initgroups)\b/,
      /^\s*from\s+os\s+import\s+[^\n]*\b(fork|forkpty|system|popen|spawn\w*|exec\w*|posix_spawn\w*|set(e|re|res)?[ug]id|setgroups)\b/m,
      /\bpty\.spawn\b/,
    ];
    let pythonHits = 0;
    let ctypesFiles = 0;
    for (const file of helperFiles) {
      const text = readFileSync(file, "utf8");
      pythonHits += python.filter((pattern) => pattern.test(text)).length;
      if (/\bctypes\b/.test(text)) ctypesFiles += 1;
    }
    const nativeSpawn =
      /(?<![\w.])(fork|vfork|execv|execve|execvp|execl|execlp|execle|system|popen|posix_spawn|posix_spawnp|setuid|setgid|seteuid|setegid|setreuid|setregid|setresuid|setresgid|setgroups)\s*\(|CreateProcess/;
    check(
      "S12",
      "helper-no-spawn-no-credential-change",
      helperFiles.length > 0 &&
        pythonHits === 0 &&
        !nativeSpawn.test(synthetic),
      `python-files=${helperFiles.length} python-hits=${pythonHits} ctypes-files=${ctypesFiles} synthetic-native-hits=${nativeSpawn.test(synthetic) ? 1 : 0}`,
    );
  }

  // S13 (A14): the E0a mutation anchors and lifetime structure are intact.
  check(
    "S13",
    "e0a-anchors",
    count(
      registry,
      "  [[maybe_unused]] auto& pidClaimState = pid_claim_state::state();\n  LVK_PID_CLAIM_WITNESS(noteRegistryInitializedState(pidClaimState));\n",
    ) === 1 &&
      count(
        registry,
        "  static HelperProcessCleanupRegistry registry;\n  return registry;\n",
      ) === 1 &&
      count(
        sessionRaw,
        "using pid_claim_state::ownedPidMutex;\nusing pid_claim_state::ownedPidSet;\n",
      ) === 1,
  );

  // S14 (T-F03-6): --helper-runtime-smoke is rejected with every
  // helper-session backend at parse time, and its mode returns before any
  // camera, backend, or session is created.
  {
    const mainBody = bodyAfter(main, main.indexOf("int main(int argc")) ?? "";
    const backends = [
      ...new Set(
        [...main.matchAll(/trackingBackendName == "([a-z-]+)"/g)].map(
          (match) => match[1],
        ),
      ),
    ].sort();
    check(
      "S14",
      "runtime-smoke-exclusion",
      main.includes(
        'options.trackingBackendName == "synthetic-helper";\n  const bool syntheticFrameHelperBackend =\n      options.trackingBackendName == "synthetic-frame-helper";\n  const bool helperBackendRequiringExecutable =\n      syntheticHelperBackend || syntheticFrameHelperBackend;',
      ) &&
        ordered(main, [
          "if (helperBackendRequiringExecutable &&\n      !options.helperRuntimeSmokePath.empty()) {",
          '"--helper-runtime-smoke cannot be combined with "',
          "return false;",
          "if (mediaPipeHelperRouteBackend && !options.helperRuntimeSmokePath.empty()) {",
          '"--helper-runtime-smoke cannot be combined with "',
          "return false;",
        ]) &&
        ordered(mainBody, [
          "if (!options.helperRuntimeSmokePath.empty()) {",
          "return lvk::tracker::runHelperRuntimeSmoke(",
          "createCameraSource(options.camera)",
          "std::unique_ptr<lvk::tracker::TrackingBackend> trackingBackend;",
        ]) &&
        backends.join(",") ===
          "mediapipe-face-landmarker,synthetic-frame-helper,synthetic-helper",
      `helper-session-backends=${backends.length}`,
    );
  }

  // S15: unconfirmed termination outcomes stay distinct (T-R2-03-7): only a
  // delivered kill is recorded as delivered, and a durable entry retries an
  // undelivered kill.
  check(
    "S15",
    "termination-outcome-semantics",
    session.includes(
      "inline bool terminationConfirmedDelivered(ChildCleanupOutcome outcome) {\n  return outcome == ChildCleanupOutcome::StillRunning;\n}",
    ) &&
      ordered(posixLaunch, [
        "const auto failAfterChild",
        "killAndReapBounded(deadChild, kDefaultChildCleanupDeadlineMs);",
        "if (childOwnershipReleased(outcome)) {",
        "return LaunchResult::FailedChildReleased;",
        "transferPidToRegistry(\n        fallback, deadChild, terminationConfirmedDelivered(outcome));",
        "return LaunchResult::FailedOwnershipTransferred;",
      ]) &&
      ordered(session, [
        "if (!killDelivered_) {",
        "if (kill(pid_, SIGKILL) == 0) {",
        "killDelivered_ = true;",
        "return reapAndReleaseLocked();",
      ]),
  );

  // S16: every existing timeout is unchanged.
  check(
    "S16",
    "timeouts-unchanged",
    [
      "int readyTimeoutMs = 2000;",
      "int resultTimeoutMs = 2000;",
      "int stopTimeoutMs = 1000;",
      "int frameTimeoutMs = 2000;",
      "int frameCancelTimeoutMs = 2000;",
      "int launchTimeoutMs = 2000;",
    ].every((needle) => count(header, needle) === 1) &&
      count(session, "constexpr int kDefaultChildCleanupDeadlineMs = 2000;") ===
        1,
  );

  return results;
}

function printStatic(results) {
  for (const result of results) {
    console.log(
      `${PREFIX} ${result.id} ${result.label} ${result.ok ? "ok" : "FAILED"}${result.detail ? ` ${result.detail}` : ""}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Runtime cases.
// ---------------------------------------------------------------------------

function liveGroupMembers(pgid) {
  if (!existsSync("/proc/self/stat")) {
    return null;
  }
  let live = 0;
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    let stat;
    try {
      stat = readFileSync(`/proc/${entry}/stat`, "utf8");
    } catch {
      continue;
    }
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (Number(fields[2]) === pgid && fields[0] !== "Z") live += 1;
  }
  return live;
}

function groupExists(pgid) {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function killGroup(pgid) {
  try {
    process.kill(-pgid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

async function settleSurvivors(pgid) {
  if (process.platform === "win32") return 0;
  const deadline = Date.now() + SURVIVOR_SETTLE_MS;
  while (true) {
    const live = liveGroupMembers(pgid);
    const remaining = live === null ? (groupExists(pgid) ? 1 : 0) : live;
    if (remaining === 0 || Date.now() >= deadline) return remaining;
    await new Promise((done) => setTimeout(done, 20));
  }
}

function runCase(smoke, helper, name, watchdogMs, env) {
  return new Promise((done) => {
    let stdout = "";
    let stderr = "";
    let exited = false;
    let timedOut = false;
    const started = Date.now();
    const append = (current, chunk) =>
      current.length >= OUTPUT_LIMIT
        ? current
        : current + chunk.toString("utf8");
    const posix = process.platform !== "win32";
    const child = spawn(smoke, [helper, "--case", name], {
      env,
      detached: posix,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      timedOut = true;
      if (posix) {
        const live = liveGroupMembers(child.pid);
        if (!exited || (live === null ? groupExists(child.pid) : live > 0)) {
          killGroup(child.pid);
        }
      } else {
        child.kill();
      }
      child.stdout.destroy();
      child.stderr.destroy();
    }, watchdogMs);
    child.stdout.on("data", (chunk) => {
      stdout = append(stdout, chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr = append(stderr, chunk);
    });
    child.on("exit", () => {
      exited = true;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      done({ error, stdout, stderr, timedOut, survivors: 0, ms: 0 });
    });
    child.on("close", async (code, signal) => {
      clearTimeout(timer);
      const ms = Date.now() - started;
      const survivors = posix ? await settleSurvivors(child.pid) : 0;
      if (survivors > 0) killGroup(child.pid);
      done({ code, signal, stdout, stderr, timedOut, survivors, ms });
    });
  });
}

function classifySanitizer(text) {
  const findings = new Set();
  for (const match of text.matchAll(/ERROR: AddressSanitizer: ([A-Za-z-]+)/g)) {
    findings.add(`asan:${match[1]}`);
  }
  if (/AddressSanitizer:DEADLYSIGNAL/.test(text))
    findings.add("asan:deadly-signal");
  if (/ERROR: LeakSanitizer: detected memory leaks/.test(text)) {
    findings.add("lsan:detected-memory-leaks");
  }
  if (
    /LeakSanitizer has encountered a fatal error|LeakSanitizer does not work under ptrace/.test(
      text,
    )
  ) {
    findings.add("lsan:host-unsupported");
  }
  if (/runtime error:/.test(text)) findings.add("ubsan:runtime-error");
  if (/UndefinedBehaviorSanitizer:DEADLYSIGNAL/.test(text))
    findings.add("ubsan:deadly-signal");
  return [...findings];
}

// Only fixed-token lines are echoed: "[posix-launch] ..." summaries (counts
// and labels only) and the smoke's fixed assertion labels.
function analyze(name, result) {
  const reports = result.stdout
    .split(/\r?\n/)
    .filter((line) => /^\[posix-launch\] [a-z0-9=.,\- ]+$/i.test(line));
  const assertions = result.stderr
    .split(/\r?\n/)
    .filter((line) => line.startsWith("[helper-posix-launch-smoke] FAILED: "))
    .map((line) => line.slice("[helper-posix-launch-smoke] ".length));
  const resultLine = reports.find((line) =>
    line.startsWith(`[posix-launch] case=${name} result=`),
  );
  return {
    reports: reports.filter((line) => line !== resultLine),
    skips: reports.filter((line) => line.startsWith("[posix-launch] skip=")),
    assertions,
    result: resultLine
      ? resultLine.slice(`[posix-launch] case=${name} result=`.length)
      : "missing",
    sanitizer: classifySanitizer(result.stderr),
  };
}

function outcomeDetails(result, analysis) {
  return [
    `exit=${result.code ?? "none"} signal=${result.signal ?? "none"} timed-out=${result.timedOut} live-survivors=${result.survivors}`,
    `result=${analysis.result} sanitizer=${analysis.sanitizer.join(",") || "none"}`,
    ...analysis.reports,
    ...analysis.assertions,
  ];
}

function caseApplies(platforms) {
  if (platforms === "all") return true;
  if (platforms === "posix") return process.platform !== "win32";
  return process.platform === "linux";
}

function requireInstrumentedSmoke(smoke) {
  const probe = spawnSync(smoke, [], {
    env: { ...process.env, ASAN_OPTIONS: "help=1" },
    encoding: "utf8",
    timeout: 30000,
  });
  if (!(probe.stderr ?? "").includes("Available flags for AddressSanitizer")) {
    fail(
      "--sanitized requires a smoke built with an active AddressSanitizer runtime",
    );
  }
  console.log(
    `${PREFIX} sanitizer runtime control: AddressSanitizer runtime active in the smoke`,
  );
}

async function runPositive(smoke, helper, env, selected) {
  let passed = 0;
  let skippedCases = 0;
  let capabilitySkips = 0;
  for (const [name, covers, watchdogMs, platforms] of CASES) {
    if (selected && !selected.includes(name)) continue;
    if (!caseApplies(platforms)) {
      skippedCases += 1;
      console.log(`${PREFIX} ${name} (${covers}) skipped: ${platforms}-only`);
      continue;
    }
    const result = await runCase(smoke, helper, name, watchdogMs, env);
    if (result.error) fail(`${name}: the smoke could not be launched`);
    const analysis = analyze(name, result);
    const ok =
      !result.timedOut &&
      result.code === 0 &&
      result.signal === null &&
      result.survivors === 0 &&
      analysis.result === "ok" &&
      analysis.assertions.length === 0 &&
      analysis.sanitizer.length === 0;
    if (!ok) fail(`${name} (${covers})`, outcomeDetails(result, analysis));
    passed += 1;
    capabilitySkips += analysis.skips.length;
    console.log(`${PREFIX} ${name} (${covers}) ok elapsed-ms=${result.ms}`);
    for (const line of analysis.reports) console.log(`${PREFIX}   ${line}`);
  }
  return { passed, skippedCases, capabilitySkips };
}

async function runDetection(smoke, helper, env, id) {
  const mutation = MUTATIONS[id];
  if (!mutation) fail(`unknown mutation ${id}`);
  if (!mutation.runtime)
    fail(`mutation ${id} is detected structurally; use --static --root`);
  for (const name of mutation.runtime) {
    const entry = CASES.find(([caseName]) => caseName === name);
    const result = await runCase(smoke, helper, name, entry[2], env);
    if (result.error) fail(`${id} ${name}: the smoke could not be launched`);
    const analysis = analyze(name, result);
    if (result.timedOut) {
      fail(
        `${id} ${name}: inconclusive (watchdog)`,
        outcomeDetails(result, analysis),
      );
    }
    const detected =
      analysis.result === "failed" &&
      result.code === 1 &&
      analysis.assertions.length > 0;
    if (!detected) {
      fail(
        `${id} ${name}: not detected by its intended assertions`,
        outcomeDetails(result, analysis),
      );
    }
    if (result.survivors !== 0) {
      fail(
        `${id} ${name}: a live process survived in the case's process group`,
      );
    }
    console.log(
      `${PREFIX} ${id} ${name} detected assertions=${analysis.assertions.length} (${mutation.property})`,
    );
    for (const line of analysis.assertions.slice(0, 6))
      console.log(`${PREFIX}   ${line}`);
  }
  console.log(
    `${PREFIX} OK mutation=${id} detected cases=${mutation.runtime.length}`,
  );
}

// T-F03-6: every helper-session backend combined with --helper-runtime-smoke
// is rejected at parse time with the fixed diagnostic and no stdout; the
// helper is never launched.
function runCliExclusion(tracker, helper) {
  const missingHelper = `${helper}.lvk-e0b-never-launched`;
  const combos = [
    [
      "synthetic-helper",
      [
        "--tracking-backend",
        "synthetic-helper",
        "--helper-executable",
        missingHelper,
      ],
    ],
    [
      "synthetic-frame-helper",
      [
        "--tracking-backend",
        "synthetic-frame-helper",
        "--camera-source",
        "opencv",
        "--helper-executable",
        missingHelper,
      ],
    ],
    [
      "mediapipe-face-landmarker",
      [
        "--tracking-backend",
        "mediapipe-face-landmarker",
        "--camera-source",
        "opencv",
        "--mediapipe-python",
        missingHelper,
        "--mediapipe-helper-script",
        missingHelper,
        "--mediapipe-model-asset",
        missingHelper,
      ],
    ],
  ];
  for (const [backend, args] of combos) {
    const run = spawnSync(
      tracker,
      [...args, "--helper-runtime-smoke", missingHelper, "--frames", "1"],
      { encoding: "utf8", timeout: 30000, windowsHide: true },
    );
    const diagnostic = `--helper-runtime-smoke cannot be combined with --tracking-backend ${backend}; choose one mode.`;
    const ok =
      run.status !== 0 &&
      run.status !== null &&
      run.stdout === "" &&
      (run.stderr ?? "").includes(diagnostic) &&
      !(run.stderr ?? "").includes("[helper]");
    if (!ok) {
      fail(
        `t-f03-6 ${backend}: not rejected at parse time with the fixed diagnostic`,
        [
          `exit=${run.status ?? "none"} stdout-bytes=${(run.stdout ?? "").length}`,
        ],
      );
    }
    console.log(
      `${PREFIX} t-f03-6 ${backend} rejected-at-parse=yes stdout-bytes=0`,
    );
  }
}

// ---------------------------------------------------------------------------
// G-L1: libc prctl source and disassembly (collected by Native CI).
// ---------------------------------------------------------------------------

// The x86_64-linux-gnu sysdeps directories in search order (first match
// wins): an explicit prctl.c/prctl.S wrapper there, else a syscalls.list
// entry generated from sysdeps/unix/syscall-template.S.
const X86_64_LINUX_SYSDIRS = [
  "sysdeps/unix/sysv/linux/x86_64/64",
  "sysdeps/unix/sysv/linux/x86_64",
  "sysdeps/unix/sysv/linux/x86",
  "sysdeps/unix/sysv/linux/wordsize-64",
  "sysdeps/unix/sysv/linux",
  "sysdeps/unix/sysv",
  "sysdeps/unix",
];

function resolvePrctlDefinition(root) {
  for (const dir of X86_64_LINUX_SYSDIRS) {
    for (const name of ["prctl.c", "prctl.S"]) {
      if (existsSync(join(root, dir, name))) {
        return { kind: "wrapper", file: `${dir}/${name}` };
      }
    }
    const list = join(root, dir, "syscalls.list");
    if (existsSync(list)) {
      const line = readFileSync(list, "utf8")
        .split(/\r?\n/)
        .find((entry) => /^prctl\s/.test(entry));
      if (line) {
        return {
          kind: "syscall-template",
          file: `${dir}/syscalls.list`,
          fields: line.trim().split(/\s+/),
        };
      }
    }
  }
  return null;
}

function runGl1(sourceRoot, disassemblyPath) {
  if (!existsSync(sourceRoot) || !existsSync(disassemblyPath)) {
    fail("g-l1: the libc source root or the disassembly file is missing");
  }
  const definition = resolvePrctlDefinition(sourceRoot);
  if (!definition) {
    fail("g-l1: no prctl definition found on the x86_64 sysdeps path");
  }
  console.log(
    `${PREFIX} g-l1 definition=${definition.kind} file=${definition.file}`,
  );
  const sourceChecks = {};
  if (definition.kind === "syscall-template") {
    console.log(
      `${PREFIX} g-l1 syscalls.list entry: ${definition.fields.join(" ")}`,
    );
    const [name, , syscall, , strong = "", weak = ""] = definition.fields;
    const template = stripCppComments(
      readFileSync(join(sourceRoot, "sysdeps/unix/syscall-template.S"), "utf8"),
    );
    const sysdep = readFileSync(
      join(sourceRoot, "sysdeps/unix/sysv/linux/x86_64/sysdep.h"),
      "utf8",
    );
    sourceChecks["entry-names-prctl"] =
      name === "prctl" &&
      syscall === "prctl" &&
      [strong, ...weak.split(",")].includes("prctl");
    sourceChecks["template-pseudo-ret-only"] =
      /T_PSEUDO \(SYSCALL_SYMBOL, SYSCALL_NAME, SYSCALL_NARGS/.test(template) &&
      /^\s*ret\s*$/m.test(template) &&
      /T_PSEUDO_END \(SYSCALL_SYMBOL\)/.test(template) &&
      !/\bcall\b|malloc|\block\b/i.test(template);
    sourceChecks["x86_64-error-handler-tls-errno"] =
      /define SYSCALL_ERROR_HANDLER/.test(sysdep) && /GOTTPOFF/.test(sysdep);
  } else {
    const source = stripCppComments(
      readFileSync(join(sourceRoot, definition.file), "utf8"),
    );
    const body =
      bodyAfter(source, source.indexOf("__prctl (int option, ...)")) ?? "";
    sourceChecks["single-inline-syscall"] =
      count(body, "INLINE_SYSCALL_CALL (prctl,") === 1 &&
      count(source, "INLINE_SYSCALL_CALL") === 1;
    sourceChecks["no-allocation"] =
      !/\b(malloc|calloc|realloc|free|alloca|__libc_malloc)\b/.test(source);
    sourceChecks["no-lock"] = !/lock|mutex|__libc_once|atomic/i.test(source);
    sourceChecks["no-call-to-other-function"] = [
      ...body.matchAll(/\b([A-Za-z_]\w*)\s*\(/g),
    ]
      .map((match) => match[1])
      .every((fn) =>
        ["va_start", "va_arg", "va_end", "INLINE_SYSCALL_CALL"].includes(fn),
      );
  }
  const instructions = readFileSync(disassemblyPath, "utf8")
    .split(/\r?\n/)
    .map((line) =>
      line.match(
        /^\s*[0-9a-f]+:\s+(?:[0-9a-f]{2}\s)*\s*([a-z][a-z0-9.]*)(?:\s+(.*))?$/,
      ),
    )
    .filter(Boolean)
    .map((match) => ({ op: match[1], args: match[2] ?? "" }));
  const text = (i) => `${i.op} ${i.args}`;
  const disassemblyChecks = {
    "instructions-present": instructions.length > 0,
    "syscall-number-prctl-157": instructions.some(
      (i) => i.op === "mov" && /^\$0x9d,%eax/.test(i.args),
    ),
    "exactly-one-syscall":
      instructions.filter((i) => i.op === "syscall").length === 1,
    "no-call": !instructions.some((i) => /\bcall/.test(text(i))),
    "no-lock-prefix": !instructions.some((i) => /\block\b/.test(text(i))),
    "no-indirect-jump": !instructions.some(
      (i) => /\bjmp\b/.test(text(i)) && /\*/.test(i.args),
    ),
    "errno-store-via-tls-only": instructions
      .filter((i) => /%fs:/.test(i.args))
      .every((i) => /^mov/.test(i.op) && /%fs:\(%r[a-z0-9]+\)$/.test(i.args)),
  };
  let ok = true;
  for (const [label, passed] of Object.entries({
    ...sourceChecks,
    ...disassemblyChecks,
  })) {
    console.log(`${PREFIX} g-l1 ${label} ${passed ? "ok" : "FAILED"}`);
    ok &&= passed;
  }
  console.log(`${PREFIX} g-l1 instructions=${instructions.length}`);
  if (!ok) {
    fail("g-l1: the libc prctl wrapper is not a single direct system call");
  }
  console.log(`${PREFIX} OK g-l1 source and disassembly checks`);
}

// ---------------------------------------------------------------------------
// Baseline/candidate Face compatibility (MotionFrame v1). Runs the same
// arguments through both trackers and compares exit codes, MotionFrame
// stdout, and stderr diagnostics. Raw equality is reported first; only if it
// fails are timing fields normalized (timestampMs values, and numbers on
// stderr lines that carry a millisecond unit), and that is reported
// explicitly. Raw output is never printed.
// ---------------------------------------------------------------------------
function compareBaseline(baseline, candidate, helper) {
  const missing = `${helper}.lvk-e0b-missing`;
  const helperArgs = (extra) => [
    "--tracking-backend",
    "synthetic-helper",
    "--helper-executable",
    helper,
    ...extra,
  ];
  const cases = [
    ["default-face-pipeline", ["--frames", "5"]],
    ["synthetic-helper-face", helperArgs(["--frames", "5"])],
    [
      "synthetic-helper-extra-arg",
      helperArgs([
        "--helper-arg",
        "--session-result-delay-ms",
        "--helper-arg",
        "1",
        "--frames",
        "3",
      ]),
    ],
    [
      "synthetic-helper-ready-mismatch",
      helperArgs([
        "--helper-arg",
        "--session-ready-source-mediapipe",
        "--frames",
        "3",
      ]),
    ],
    [
      "synthetic-helper-launch-failure",
      [
        "--tracking-backend",
        "synthetic-helper",
        "--helper-executable",
        missing,
        "--frames",
        "3",
      ],
    ],
    [
      "helper-runtime-smoke",
      ["--helper-runtime-smoke", helper, "--frames", "3"],
    ],
  ];
  const runTracker = (tracker, argv) =>
    spawnSync(tracker, argv, {
      encoding: "utf8",
      timeout: 60000,
      windowsHide: true,
    });
  const scrub = (text) =>
    (text ?? "")
      .replaceAll(missing, "<missing-helper>")
      .replaceAll(helper, "<helper>")
      .split(/\r?\n/)
      .filter((line) => line !== "");
  const normalizeStdout = (lines) =>
    lines.map((line) => line.replace(/"timestampMs":\d+/g, '"timestampMs":N'));
  const normalizeStderr = (lines) =>
    lines.map((line) =>
      /\d+(\.\d+)?\s*ms\b|Ms=\d/.test(line)
        ? line.replace(/\d+(\.\d+)?/g, "N")
        : line,
    );
  const same = (a, b) =>
    a.length === b.length && a.every((line, index) => line === b[index]);
  let allEqual = true;
  for (const [label, argv] of cases) {
    const base = runTracker(baseline, argv);
    const cand = runTracker(candidate, argv);
    if (base.error || cand.error) {
      fail(`compat ${label}: a tracker could not be run`);
    }
    const baseOut = scrub(base.stdout);
    const candOut = scrub(cand.stdout);
    const baseErr = scrub(base.stderr);
    const candErr = scrub(cand.stderr);
    const stdoutRaw = same(baseOut, candOut);
    const stderrRaw = same(baseErr, candErr);
    const stdoutNorm =
      stdoutRaw || same(normalizeStdout(baseOut), normalizeStdout(candOut));
    const stderrNorm =
      stderrRaw || same(normalizeStderr(baseErr), normalizeStderr(candErr));
    const exitEqual =
      base.status === cand.status && base.signal === cand.signal;
    const ok = exitEqual && stdoutNorm && stderrNorm;
    allEqual &&= ok;
    const frames = candOut.filter((line) =>
      line.startsWith('{"schemaVersion":1,'),
    ).length;
    console.log(
      `${PREFIX} compat ${label} exit-equal=${exitEqual ? "yes" : "no"} exit=${cand.status ?? cand.signal} motionframe-v1-lines=${frames} stdout=${stdoutRaw ? "raw-equal" : stdoutNorm ? "equal-after-timestampMs-normalization" : "DIFFERENT"} stderr=${stderrRaw ? "raw-equal" : stderrNorm ? "equal-after-ms-normalization" : "DIFFERENT"} stderr-lines=${candErr.length}`,
    );
  }
  if (!allEqual) fail("baseline/candidate Face compatibility differs");
  console.log(`${PREFIX} OK compat cases=${cases.length}`);
}

// ---------------------------------------------------------------------------
// Entry.
// ---------------------------------------------------------------------------
const args = process.argv.slice(2);
if (args[0] === "--apply-mutation") {
  applyMutation(args[1], args[2]);
  process.exit(0);
}
if (args[0] === "--g-l1") {
  runGl1(args[1], args[2]);
  process.exit(0);
}
if (args[0] === "--compare-baseline") {
  const [baseline, candidate, helper] = args.slice(1).map((p) => resolve(p));
  if (![baseline, candidate, helper].every((p) => p && existsSync(p))) {
    fail(
      "usage: --compare-baseline <baseline-tracker> <candidate-tracker> <synthetic-helper>",
    );
  }
  compareBaseline(baseline, candidate, helper);
  process.exit(0);
}
if (args[0] === "--static") {
  const rootIndex = args.indexOf("--root");
  const root = rootIndex >= 0 ? resolve(args[rootIndex + 1]) : repoRoot;
  const detectIndex = args.indexOf("--expect-detected");
  const results = runStatic(root);
  printStatic(results);
  const failed = results
    .filter((result) => !result.ok)
    .map((result) => result.id);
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
    "usage: <posix-launch-smoke> <synthetic-helper> [--sanitized] [--tracker <lvk-tracker-core>] [--cases a,b] [--expect-detected <MBxx>]",
  );
}
const smoke = resolve(smokeArgument);
const helper = resolve(helperArgument);
if (!existsSync(smoke) || !existsSync(helper)) {
  fail("the smoke or the synthetic helper does not exist");
}
const sanitized = flags.includes("--sanitized");
const detectIndex = flags.indexOf("--expect-detected");
const trackerIndex = flags.indexOf("--tracker");
const casesIndex = flags.indexOf("--cases");
const selected = casesIndex >= 0 ? flags[casesIndex + 1].split(",") : null;
const env = { ...process.env };
if (sanitized) {
  requireInstrumentedSmoke(smoke);
  env.ASAN_OPTIONS = ASAN_OPTIONS;
  env.UBSAN_OPTIONS = UBSAN_OPTIONS;
  console.log(`${PREFIX} ASAN_OPTIONS=${ASAN_OPTIONS}`);
  console.log(`${PREFIX} UBSAN_OPTIONS=${UBSAN_OPTIONS}`);
} else {
  delete env.ASAN_OPTIONS;
  delete env.UBSAN_OPTIONS;
}
if (detectIndex >= 0) {
  await runDetection(smoke, helper, env, flags[detectIndex + 1]);
} else {
  const summary = await runPositive(smoke, helper, env, selected);
  if (trackerIndex >= 0) {
    const tracker = resolve(flags[trackerIndex + 1]);
    if (!existsSync(tracker)) fail("the tracker does not exist");
    runCliExclusion(tracker, helper);
  }
  console.log(
    `${PREFIX} OK cases-passed=${summary.passed} cases-skipped=${summary.skippedCases} capability-skips=${summary.capabilitySkips} sanitized=${sanitized ? "yes" : "no"} platform=${process.platform}`,
  );
}
