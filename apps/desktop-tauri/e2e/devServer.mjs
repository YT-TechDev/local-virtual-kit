import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import path from "node:path";

const COMMAND = "pnpm --filter @lvk/desktop-tauri dev:web";
const START_TIMEOUT_MS = 60_000;

/**
 * Runs the documented browser command for the whole suite. The address is read
 * from the output of this very process: the port is strict, so a server that
 * was already there makes the start fail instead of being tested or stopped.
 */
export default async function setup(project) {
  const server = spawn(COMMAND, {
    cwd: path.resolve(import.meta.dirname, "../../.."),
    env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
    shell: true,
    stdio: ["ignore", "pipe", "pipe"],
    // Its own process group on POSIX, so that stop() ends exactly this tree.
    detached: process.platform !== "win32",
  });

  // "close" follows the end of every process that holds the output pipes, so
  // the port is free again for the next run.
  const closed = once(server, "close");
  let ended = false;
  const stop = () => {
    if (ended) return;
    ended = true;
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/pid", String(server.pid), "/t", "/f"]);
    } else {
      process.kill(-server.pid, "SIGTERM");
    }
  };
  process.once("exit", stop);

  let output = "";
  const url = await new Promise((resolve, reject) => {
    const fail = (reason) => {
      clearTimeout(timer);
      reject(new Error(`"${COMMAND}" ${reason}\n${output}`));
    };
    const timer = setTimeout(
      () => fail(`was not ready after ${START_TIMEOUT_MS} ms`),
      START_TIMEOUT_MS,
    );
    const read = (chunk) => {
      output += chunk;
      const address = /http:\/\/127\.0\.0\.1:\d+\//.exec(output);
      if (!address) return;
      clearTimeout(timer);
      resolve(address[0]);
    };
    server.stdout.setEncoding("utf8").on("data", read);
    server.stderr.setEncoding("utf8").on("data", read);
    server.once("error", (error) => fail(`did not start: ${error.message}`));
    server.once("exit", (code) => {
      ended = true;
      fail(`exited with code ${code}`);
    });
  }).catch((error) => {
    stop();
    throw error;
  });

  project.provide("studioUrl", url);
  return async () => {
    stop();
    await closed;
  };
}
