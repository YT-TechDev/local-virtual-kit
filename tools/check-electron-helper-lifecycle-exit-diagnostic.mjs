#!/usr/bin/env node
// Electron native helper lifecycle exit diagnostic smoke checker.
//
// Protects the source-level diagnostics used when the native tracker or Motion
// bridge exits unexpectedly during the pipeline lifecycle.
// Dependency-free: Node built-ins only.
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const nativePipelinePath = join(
  repoRoot,
  "apps",
  "desktop",
  "src",
  "main",
  "nativePipeline.ts",
);

const fail = (message) => {
  console.error(
    `Electron helper lifecycle exit diagnostic smoke check failed: ${message}`,
  );
  process.exit(1);
};

const source = readFileSync(nativePipelinePath, "utf8");

const requireMatch = (text, pattern, message) => {
  if (!pattern.test(text)) {
    fail(message);
  }
};

// --- Native tracker unexpected-exit diagnostic ---

const exitBlockPattern = /trackerExitMessage\s*=\s*`[^`]+`/u;
const exitBlockMatch = exitBlockPattern.exec(source);
if (!exitBlockMatch) {
  fail("trackerExitMessage assignment not found in source");
}

const trackerExitMessage = exitBlockMatch[0];

requireMatch(
  trackerExitMessage,
  /stopped\s+unexpectedly|exited\s+unexpectedly/iu,
  "trackerExitMessage must describe the unexpected exit",
);
requireMatch(
  trackerExitMessage,
  /code\s*\$\{/u,
  "trackerExitMessage must include the exit code",
);
requireMatch(
  trackerExitMessage,
  /signal\s*\$\{/u,
  "trackerExitMessage must include the signal",
);
requireMatch(
  trackerExitMessage,
  /stderr|rebuild/iu,
  "trackerExitMessage must include actionable guidance (stderr or rebuild)",
);

// --- In-process bridge server-error diagnostic ---

if (
  !/startMotionBridgeServer[\s\S]{0,400}?motionBridgeStatus:\s*['"]error['"]/u.test(
    source,
  )
) {
  fail(
    "in-process bridge server error callback must set motionBridgeStatus to 'error' in nativePipeline.ts",
  );
}

requireMatch(
  source,
  /Motion bridge server error/u,
  "in-process bridge server error diagnostic must use 'Motion bridge server error' wording",
);

requireMatch(
  source,
  /startMotionBridgeServer[\s\S]{0,600}?!this\.isStopping/u,
  "in-process bridge server error callback must guard with !this.isStopping",
);

// --- terminateBridgeAfterTrackerExit stops the in-process bridge ---

// It stops the run's own bridge session (P3b-F01), and stopBridgeSession()
// calls stopMotionBridgeServer() for the session it owns.
requireMatch(
  source,
  /private\s+terminateBridgeAfterTrackerExit\s*\(\s*\):\s*void\s*\{[\s\S]{0,600}?this\.stopBridgeSession\s*\(\s*generation\s*\)/u,
  "terminateBridgeAfterTrackerExit must call stopBridgeSession(generation) to stop the in-process bridge",
);

requireMatch(
  source,
  /private\s+stopBridgeSession\s*\([\s\S]{0,300}?stopMotionBridgeServer\s*\(\s*\)/u,
  "stopBridgeSession() must call stopMotionBridgeServer() to stop the in-process bridge",
);

console.log(
  "Electron helper lifecycle exit diagnostic smoke OK: tracker " +
    "unexpected-exit diagnostic includes failure description, exit code, " +
    "signal, and actionable guidance. In-process bridge server-error callback " +
    "guards with !isStopping and sets motionBridgeStatus='error'. " +
    "terminateBridgeAfterTrackerExit stops the in-process bridge.",
);
