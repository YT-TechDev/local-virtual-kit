#!/usr/bin/env node
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import net from "node:net";
import {
  parseNativeMotionFrameJson,
  parsePublicMotionFrameText,
} from "../packages/motion-protocol/src/motion-frame-validation.js";
import {
  ConnectionState,
  HANDSHAKE_TIMEOUT_MS,
  MAX_CLIENT_PENDING_BYTES,
  MAX_CONNECTION_RECORDS,
  MAX_ENCODED_FRAME_BYTES,
  MAX_HANDSHAKE_BYTES,
  MAX_LINE_BYTES,
  MAX_OPEN_CLIENTS,
  MAX_PENDING_HANDSHAKES,
  MAX_PROJECTED_PAYLOAD_BYTES,
  MAX_REJECTION_RESPONSE_BYTES,
  REJECT_LINGER_MS,
  REJECTION_RESPONSES,
  createLineFramer,
  createMotionBridge,
} from "./motion-ws-bridge.mjs";

const HOST = "127.0.0.1";
const PORT = 45731;
const PATH = "/motion";
const TIMEOUT_MS = 5000;
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

const validNativeMotionFrame = {
  schemaVersion: 1,
  timestampMs: Date.now(),
  source: "native",
  tracking: {
    status: "tracking",
    confidence: 1,
  },
  face: {
    position: { x: 0, y: 0, z: 0 },
    rotation: { pitch: 0, yaw: 0, roll: 0 },
  },
  eyes: {
    leftOpen: 1,
    rightOpen: 1,
    gaze: { x: 0, y: 0 },
  },
  mouth: {
    open: 0,
    smile: 0,
  },
};

const fail = (message) => {
  throw new Error(
    `MotionFrame WebSocket bridge smoke check failed: ${message}`,
  );
};

const createWebSocketAccept = (key) => {
  return crypto.createHash("sha1").update(`${key}${WS_GUID}`).digest("base64");
};

const decodeTextFrame = (buffer) => {
  if (buffer.length < 2) {
    return null;
  }

  const firstByte = buffer[0];
  const secondByte = buffer[1];
  const fin = (firstByte & 0x80) === 0x80;
  const opcode = firstByte & 0x0f;
  const masked = (secondByte & 0x80) === 0x80;
  let payloadLength = secondByte & 0x7f;
  let offset = 2;

  if (!fin) {
    fail("received fragmented WebSocket frame");
  }

  if (opcode !== 0x1) {
    fail(`received non-text WebSocket frame opcode ${opcode}`);
  }

  if (masked) {
    fail("received masked server WebSocket frame");
  }

  if (payloadLength === 126) {
    if (buffer.length < offset + 2) {
      return null;
    }

    payloadLength = buffer.readUInt16BE(offset);
    offset += 2;
  } else if (payloadLength === 127) {
    if (buffer.length < offset + 8) {
      return null;
    }

    const longPayloadLength = buffer.readBigUInt64BE(offset);
    if (longPayloadLength > BigInt(Number.MAX_SAFE_INTEGER)) {
      fail("received WebSocket frame payload that is too large");
    }

    payloadLength = Number(longPayloadLength);
    offset += 8;
  }

  const frameLength = offset + payloadLength;
  if (buffer.length < frameLength) {
    return null;
  }

  return {
    text: buffer.subarray(offset, frameLength).toString("utf8"),
    remaining: buffer.subarray(frameLength),
  };
};

const runSmokeCheck = async () => {
  const child = spawn(process.execPath, ["tools/motion-ws-bridge.mjs"], {
    stdio: ["pipe", "ignore", "pipe"],
  });
  let activeSocket = null;
  let stderr = "";
  let settled = false;
  let retryTimer = null;
  let shutdownTimer = null;
  let handshakeComplete = false;
  let connected = false;
  let received = Buffer.alloc(0);
  const webSocketKey = crypto.randomBytes(16).toString("base64");

  const clearRetryTimer = () => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const destroyActiveSocket = () => {
    if (activeSocket !== null) {
      activeSocket.destroy();
      activeSocket = null;
    }
  };

  const waitForChildExit = async () => {
    if (child.exitCode !== null || child.signalCode !== null) {
      return;
    }

    await new Promise((resolve) => {
      const finish = () => {
        if (shutdownTimer !== null) {
          clearTimeout(shutdownTimer);
          shutdownTimer = null;
        }
        resolve();
      };

      child.once("exit", finish);

      if (child.exitCode !== null || child.signalCode !== null) {
        finish();
        return;
      }

      shutdownTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      }, 500);
      shutdownTimer.unref();
    });
  };

  const cleanup = async () => {
    clearRetryTimer();
    destroyActiveSocket();

    if (!child.stdin.destroyed) {
      child.stdin.end();
    }

    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGINT");
    }

    await waitForChildExit();
  };

  try {
    await new Promise((resolve, reject) => {
      const finish = (error) => {
        if (settled) {
          return;
        }

        settled = true;
        clearTimeout(timer);
        clearRetryTimer();
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      };

      const timer = setTimeout(() => {
        finish(
          new Error(
            `MotionFrame WebSocket bridge smoke check failed: timed out after ${TIMEOUT_MS}ms`,
          ),
        );
      }, TIMEOUT_MS);

      const connect = () => {
        if (settled) {
          return;
        }

        connected = false;
        destroyActiveSocket();

        const socket = new net.Socket();
        activeSocket = socket;

        socket.on("error", (error) => {
          if (!connected && error.code === "ECONNREFUSED") {
            socket.destroy();
            if (activeSocket === socket) {
              activeSocket = null;
            }
            retryTimer = setTimeout(connect, 50);
            retryTimer.unref();
            return;
          }

          finish(
            new Error(
              `MotionFrame WebSocket bridge smoke check failed: socket error: ${error.message}`,
            ),
          );
        });

        socket.on("data", (chunk) => {
          try {
            received = Buffer.concat([received, chunk]);

            if (!handshakeComplete) {
              const headerEnd = received.indexOf("\r\n\r\n");
              if (headerEnd === -1) {
                return;
              }

              const headers = received.subarray(0, headerEnd).toString("utf8");
              if (!headers.startsWith("HTTP/1.1 101 ")) {
                fail(
                  `invalid WebSocket handshake status: ${headers.split("\r\n")[0]}`,
                );
              }

              const acceptHeader = headers
                .split("\r\n")
                .find((line) =>
                  line.toLowerCase().startsWith("sec-websocket-accept:"),
                );
              const expectedAccept = createWebSocketAccept(webSocketKey);
              const actualAccept = acceptHeader
                ?.slice(acceptHeader.indexOf(":") + 1)
                .trim();

              if (actualAccept !== expectedAccept) {
                fail(
                  "invalid Sec-WebSocket-Accept header in handshake response",
                );
              }

              handshakeComplete = true;
              received = received.subarray(headerEnd + 4);
              child.stdin.write(`${JSON.stringify(validNativeMotionFrame)}\n`);
            }

            const decoded = decodeTextFrame(received);
            if (decoded === null) {
              return;
            }

            const frame = parseNativeMotionFrameJson(decoded.text);
            if (frame === null) {
              fail(`received invalid native MotionFrame JSON: ${decoded.text}`);
            }

            finish();
          } catch (error) {
            finish(error);
          }
        });

        socket.on("connect", () => {
          connected = true;
          socket.write(
            `GET ${PATH} HTTP/1.1\r\n` +
              `Host: ${HOST}:${PORT}\r\n` +
              "Upgrade: websocket\r\n" +
              "Connection: Upgrade\r\n" +
              `Sec-WebSocket-Key: ${webSocketKey}\r\n` +
              "Sec-WebSocket-Version: 13\r\n" +
              "\r\n",
          );
        });

        socket.connect(PORT, HOST);
      };

      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
        if (chunk.includes("EADDRINUSE")) {
          finish(
            new Error(
              `MotionFrame WebSocket bridge smoke check failed: port ${PORT} is already in use`,
            ),
          );
        }
      });

      child.on("error", (error) => {
        finish(
          new Error(
            `MotionFrame WebSocket bridge smoke check failed: could not start bridge: ${error.message}`,
          ),
        );
      });

      child.on("exit", (code, signal) => {
        if (!settled) {
          finish(
            new Error(
              `MotionFrame WebSocket bridge smoke check failed: bridge exited before check completed (code ${code}, signal ${signal})${stderr ? `; stderr: ${stderr.trim()}` : ""}`,
            ),
          );
        }
      });

      connect();
    });
  } finally {
    await cleanup();
  }
};

try {
  await runSmokeCheck();
  console.log("MotionFrame WebSocket bridge smoke check passed.");
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

// ===========================================================================
// P2 bounded standalone transport suite.
//
// "deterministic" tests drive the actual bridge implementation
// (`createMotionBridge`, `createLineFramer`) with in-memory sockets whose
// close latency is controlled by the test. "real-socket" tests drive the same
// implementation through real loopback TCP/WebSocket connections on an
// ephemeral port. "real-process" tests run `tools/motion-ws-bridge.mjs` as a
// child process on the production endpoint. Synthetic MotionFrames only.
// ===========================================================================

const SECRET_MARKER = "lvkPrivateMarker7f3a";
const results = [];

const assert = (condition, message) => {
  if (!condition) {
    throw new Error(message);
  }
};

const assertEqual = (actual, expected, message) => {
  if (actual !== expected) {
    throw new Error(
      `${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
};

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const waitUntil = async (predicate, timeoutMs, label) => {
  const deadline = Date.now() + timeoutMs;

  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${label}`);
    }

    await delay(5);
  }
};

const runTest = async (kind, group, name, fn, timeoutMs = 20000) => {
  let timer = null;

  try {
    await Promise.race([
      fn(),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
      }),
    ]);
    results.push({ kind, group, name, status: "pass" });
  } catch (error) {
    results.push({ kind, group, name, status: "fail", error: error.message });
  } finally {
    clearTimeout(timer);
  }
};

const notRun = (kind, group, name, reason) => {
  results.push({ kind, group, name, status: "not-run", error: reason });
};

// ---- synthetic fixtures ---------------------------------------------------

const v1Frame = (timestampMs, source = "native") => ({
  schemaVersion: 1,
  timestampMs,
  source,
  tracking: { status: "tracking", confidence: 1 },
  face: {
    position: { x: 0, y: 0, z: 0 },
    rotation: { pitch: 0, yaw: 0, roll: 0 },
  },
  eyes: { leftOpen: 1, rightOpen: 1, gaze: { x: 0, y: 0 } },
  mouth: { open: 0, smile: 0 },
});

const unit = (x, y, z) => {
  const norm = Math.hypot(x, y, z);
  return { x: x / norm, y: y / norm, z: z / norm };
};

const observedUpperBody = (observationId) => ({
  state: "observed",
  observationId,
  ageMs: 12,
  parts: {
    shoulderLine: unit(0.97, 0.05, 0.1),
    leftUpperArm: unit(0.2, -0.95, 0.1),
    leftForearm: unit(0.3, -0.9, 0.2),
    rightUpperArm: unit(-0.2, -0.95, 0.1),
    rightForearm: unit(-0.3, -0.9, 0.2),
  },
});

const v2Frame = (
  timestampMs,
  upperBody = { state: "unobserved" },
  source = "native",
) => ({
  ...v1Frame(timestampMs, source),
  schemaVersion: 2,
  upperBody,
});

// A v2 frame with long numbers, so each encoded frame is close to 1 KiB.
const largeV2Frame = (timestampMs) => {
  const frame = v2Frame(timestampMs, observedUpperBody(timestampMs));
  frame.tracking.confidence = 0.12345678901234568;
  frame.face.position = {
    x: -0.12345678901234568,
    y: 0.23456789012345678,
    z: -0.34567890123456789,
  };
  frame.face.rotation = {
    pitch: -1.2345678901234568,
    yaw: 2.3456789012345678,
    roll: -3.4567890123456789,
  };
  frame.eyes = {
    leftOpen: 0.98765432109876543,
    rightOpen: 0.87654321098765432,
    gaze: { x: -0.11111111111111112, y: 0.22222222222222224 },
  };
  frame.mouth = { open: 0.33333333333333331, smile: -0.44444444444444442 };
  return frame;
};

const frameLine = (frame) => `${JSON.stringify(frame)}\n`;

const canonicalText = (frame) => {
  const result = parsePublicMotionFrameText(JSON.stringify(frame));
  assert(result.ok, "fixture must be a valid public MotionFrame");
  return JSON.stringify(result.frame);
};

// A valid v1 line (without LF) of exactly `totalBytes` UTF-8 bytes.
const paddedV1Text = (timestampMs, totalBytes) => {
  const base = JSON.stringify({ ...v1Frame(timestampMs), pad: "" });
  const text = JSON.stringify({
    ...v1Frame(timestampMs),
    pad: "x".repeat(totalBytes - Buffer.byteLength(base)),
  });
  assertEqual(Buffer.byteLength(text), totalBytes, "padded fixture size");
  return text;
};

const upgradeRequest = (
  key = crypto.randomBytes(16).toString("base64"),
  extraHeaders = "",
  path = PATH,
) =>
  `GET ${path} HTTP/1.1\r\n` +
  `Host: ${HOST}:${PORT}\r\n` +
  "Upgrade: websocket\r\n" +
  "Connection: Upgrade\r\n" +
  `Sec-WebSocket-Key: ${key}\r\n` +
  "Sec-WebSocket-Version: 13\r\n" +
  extraHeaders +
  "\r\n";

const decodeAllFrames = (buffer) => {
  const texts = [];
  let remaining = buffer;

  for (;;) {
    const decoded = decodeTextFrame(remaining);

    if (decoded === null) {
      return { texts, remaining };
    }

    texts.push(decoded.text);
    remaining = decoded.remaining;
  }
};

// ---- in-memory socket for deterministic tests ------------------------------

// Mirrors the Node.js v24 ordering observed for real sockets: after
// `destroy()`, queued output (`writableLength`) and pending write callbacks
// are released only by the time 'close' is emitted. The test decides when
// that happens (`completeClose`).
class FakeSocket extends EventEmitter {
  constructor() {
    super();
    this.writableLength = 0;
    this.destroyed = false;
    this.destroyCalls = 0;
    this.pendingWrites = [];
    this.writtenFrames = [];
    this.writtenText = [];
    this.endPayload = null;
    this.requestSent = false;
    this.closeEmitted = false;
  }

  write(data, callback) {
    const bytes =
      typeof data === "string" ? Buffer.byteLength(data) : data.length;

    if (this.destroyed) {
      if (callback) {
        process.nextTick(callback, new Error("write after destroy"));
      }

      return false;
    }

    if (typeof data === "string") {
      this.writtenText.push(data);
    } else {
      this.writtenFrames.push(data);
    }

    this.writableLength += bytes;
    this.pendingWrites.push({ bytes, callback });
    return true;
  }

  end(data) {
    this.endPayload = data ?? null;

    if (data) {
      this.writableLength += data.length;
      this.pendingWrites.push({ bytes: data.length, callback: undefined });
    }
  }

  destroy() {
    this.destroyCalls += 1;
    this.destroyed = true;
    return this;
  }

  flush() {
    for (const pending of this.pendingWrites.splice(0)) {
      this.writableLength -= pending.bytes;
      pending.callback?.();
    }
  }

  completeClose() {
    for (const pending of this.pendingWrites.splice(0)) {
      this.writableLength -= pending.bytes;
      pending.callback?.(new Error("ERR_STREAM_DESTROYED"));
    }

    this.closeEmitted = true;
    this.emit("close", false);
  }

  sendRequest(text) {
    this.requestSent = true;
    this.emit("data", Buffer.from(text));
  }

  frameTexts() {
    return this.writtenFrames.map((frame) => decodeTextFrame(frame).text);
  }

  hasRecord() {
    return this.listenerCount("close") > 0;
  }
}

const createFakeEnv = () => {
  const logs = [];
  const bridge = createMotionBridge({ log: (message) => logs.push(message) });
  const sockets = [];

  const env = {
    bridge,
    logs,
    sockets,
    connect: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      bridge.handleConnection(socket);
      return socket;
    },
    open: () => {
      const socket = env.connect();
      socket.sendRequest(upgradeRequest());
      return socket;
    },
    push: (text) => bridge.pushInput(Buffer.from(text)),
    snapshot: () => bridge.snapshot(),
    dispose: () => {
      bridge.shutdown();

      for (const socket of sockets) {
        if (!socket.closeEmitted) {
          socket.completeClose();
        }
      }

      const finalState = bridge.snapshot();
      assertEqual(finalState.records, 0, "records after dispose");
      assertEqual(finalState.timers, 0, "timers after dispose");
      assertEqual(finalState.handshakingCharges, 0, "handshake charges");
      assertEqual(finalState.openCharges, 0, "open charges");
      assert(
        !logs.some((message) => message.includes(SECRET_MARKER)),
        "logs must not contain input content",
      );
      return finalState;
    },
  };

  return env;
};

const withFakeEnv = (fn) => async () => {
  const env = createFakeEnv();

  try {
    await fn(env);
  } finally {
    env.dispose();
  }
};

const deterministic = (group, name, fn) =>
  runTest("deterministic", group, name, withFakeEnv(fn));

// ---- real loopback helpers -------------------------------------------------

const connectClient = (
  port,
  { allowHalfOpen = false, request, read = true } = {},
) =>
  new Promise((resolve) => {
    const key = crypto.randomBytes(16).toString("base64");
    const socket = net.connect({ port, host: HOST, allowHalfOpen });
    const client = {
      socket,
      status: null,
      raw: Buffer.alloc(0),
      buffer: Buffer.alloc(0),
      frames: [],
      closed: false,
      closedAt: null,
      headAt: null,
    };
    let resolved = false;
    const finish = () => {
      if (!resolved) {
        resolved = true;
        resolve(client);
      }
    };

    client.closedPromise = new Promise((closeResolve) => {
      socket.once("close", () => {
        client.closed = true;
        client.closedAt = Date.now();
        closeResolve();
        finish();
      });
    });
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      if (client.status !== "101") {
        client.raw = Buffer.concat([client.raw, chunk]);
      }

      client.buffer = Buffer.concat([client.buffer, chunk]);

      if (client.status === null) {
        const headerEnd = client.buffer.indexOf("\r\n\r\n");

        if (headerEnd === -1) {
          return;
        }

        const head = client.buffer.subarray(0, headerEnd).toString("latin1");
        client.status = head.split(" ")[1];
        client.headAt = Date.now();
        client.buffer = client.buffer.subarray(headerEnd + 4);

        if (client.status === "101") {
          const accept = head
            .split("\r\n")
            .find((line) =>
              line.toLowerCase().startsWith("sec-websocket-accept:"),
            );
          assertEqual(
            accept?.slice(accept.indexOf(":") + 1).trim(),
            createWebSocketAccept(key),
            "Sec-WebSocket-Accept",
          );

          if (!read) {
            socket.pause();
          }
        }

        finish();
      }

      if (client.status === "101") {
        const { texts, remaining } = decodeAllFrames(client.buffer);
        client.frames.push(...texts);
        client.buffer = remaining;
      }
    });
    socket.once("connect", () => {
      if (request !== null) {
        socket.write(request ?? upgradeRequest(key));
      } else {
        finish();
      }
    });
  });

const startInProcessBridge = async () => {
  const logs = [];
  const bridge = createMotionBridge({ log: (message) => logs.push(message) });
  const serverSockets = [];
  const hooks = { onData: null };
  const clients = [];
  const server = net.createServer((socket) => {
    bridge.handleConnection(socket);
    serverSockets.push(socket);
    // Registered after the bridge's listeners, so it observes post-handling state.
    socket.on("data", (chunk) => hooks.onData?.(socket, chunk));
  });

  await new Promise((resolve) => server.listen(0, HOST, resolve));
  const { port } = server.address();

  const env = {
    bridge,
    logs,
    server,
    port,
    hooks,
    serverSockets,
    connect: async (options) => {
      const client = await connectClient(port, options);
      clients.push(client);
      return client;
    },
    push: (text) => bridge.pushInput(Buffer.from(text)),
    snapshot: () => bridge.snapshot(),
    dispose: async () => {
      server.close();

      if (!bridge.snapshot().shuttingDown) {
        await new Promise((resolve) => bridge.shutdown(resolve));
      }

      await waitUntil(
        () => bridge.snapshot().records === 0,
        3000,
        "records to drain",
      );

      for (const client of clients) {
        client.socket.destroy();
      }

      await Promise.all(clients.map((client) => client.closedPromise));
      assert(
        !logs.some((message) => message.includes(SECRET_MARKER)),
        "logs must not contain input content",
      );
    },
  };

  return env;
};

const realSocket = (group, name, fn, timeoutMs) =>
  runTest(
    "real-socket",
    group,
    name,
    async () => {
      const env = await startInProcessBridge();

      try {
        await fn(env);
      } finally {
        await env.dispose();
      }
    },
    timeoutMs,
  );

const startBridgeProcess = async (nodeArgs = []) => {
  const child = spawn(
    process.execPath,
    [...nodeArgs, "tools/motion-ws-bridge.mjs"],
    { stdio: ["pipe", "ignore", "pipe"] },
  );
  const state = { stderr: "", exit: null };
  const exited = new Promise((resolve) => {
    child.once("exit", (code, signal) => {
      state.exit = { code, signal };
      resolve(state.exit);
    });
  });

  child.on("error", () => {});
  child.stdin.on("error", () => {});
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    state.stderr += chunk;
  });

  const stop = async () => {
    if (state.exit !== null) {
      return state.exit;
    }

    child.stdin.destroy();
    child.kill("SIGINT");
    const timer = setTimeout(() => {
      if (state.exit === null) {
        child.kill("SIGKILL");
      }
    }, 1000);
    const result = await exited;
    clearTimeout(timer);
    return result;
  };

  try {
    await waitUntil(
      () =>
        state.stderr.includes("listening") ||
        state.stderr.includes("server error") ||
        state.exit !== null,
      5000,
      "bridge process start",
    );
  } catch (error) {
    await stop();
    throw error;
  }

  if (!state.stderr.includes("listening")) {
    await stop();
    throw new Error(
      `bridge process did not start; port ${PORT} may be in use by another process (it is not taken over)`,
    );
  }

  return { child, state, exited, stop };
};

const realProcess = (group, name, fn, timeoutMs) =>
  runTest("real-process", group, name, fn, timeoutMs);

// ===========================================================================
// A. Compatibility and projection
// ===========================================================================

await deterministic(
  "A",
  "valid native v1 frame is relayed as its canonical projection",
  (env) => {
    const client = env.open();
    env.push(frameLine(v1Frame(1000)));
    assertEqual(client.frameTexts().length, 1, "relayed frames");
    assertEqual(
      client.frameTexts()[0],
      canonicalText(v1Frame(1000)),
      "relayed text",
    );
    assert(
      parseNativeMotionFrameJson(client.frameTexts()[0]) !== null,
      "valid v1",
    );
  },
);

await deterministic(
  "A",
  "nested unknown v1 properties are removed from live output and cache replay",
  (env) => {
    const frame = v1Frame(1000);
    frame.privateTop = SECRET_MARKER;
    frame.tracking.debug = SECRET_MARKER;
    frame.face.position.raw = [SECRET_MARKER];
    frame.eyes.gaze.extra = { value: SECRET_MARKER };
    frame.mouth.blend = SECRET_MARKER;
    const live = env.open();
    env.push(frameLine(frame));
    const replay = env.open();
    const expected = canonicalText(v1Frame(1000));

    assertEqual(live.frameTexts()[0], expected, "live text");
    assertEqual(replay.frameTexts()[0], expected, "replayed text");
    assert(
      ![...live.frameTexts(), ...replay.frameTexts()].some((text) =>
        text.includes(SECRET_MARKER),
      ),
      "unknown properties must not be relayed",
    );
  },
);

await deterministic(
  "A",
  "valid v2 frames are relayed in a separate producer session",
  (env) => {
    const client = env.open();
    env.push(frameLine(v2Frame(1, observedUpperBody(1))));
    env.push(
      frameLine(
        v2Frame(2, { state: "no_detection", observationId: 1, ageMs: 40 }),
      ),
    );
    env.push(frameLine(v2Frame(3, { state: "failed" })));
    assertEqual(client.frameTexts().length, 3, "relayed v2 frames");
    assertEqual(
      client.frameTexts()[0],
      canonicalText(v2Frame(1, observedUpperBody(1))),
      "v2 canonical text",
    );
    assertEqual(env.snapshot().versionLock, 2, "version lock");
  },
);

await deterministic(
  "A",
  "invalid v2 frames with unknown fields are rejected",
  (env) => {
    const client = env.open();
    const nested = v2Frame(1, observedUpperBody(1));
    nested.upperBody.parts.shoulderLine.extra = SECRET_MARKER;
    const top = { ...v2Frame(2), extra: SECRET_MARKER };
    const region = v2Frame(3, { state: "unobserved", note: SECRET_MARKER });
    env.push(frameLine(nested) + frameLine(top) + frameLine(region));
    const state = env.snapshot();
    assertEqual(
      state.counters.framesRejectedInvalidFrame,
      3,
      "rejected v2 frames",
    );
    assertEqual(client.writtenFrames.length, 0, "no output");
    assertEqual(state.versionLock, null, "no lock");
  },
);

await deterministic("A", "dummy-source frames are rejected", (env) => {
  const client = env.open();
  env.push(
    frameLine(v1Frame(1, "dummy")) + frameLine(v2Frame(2, undefined, "dummy")),
  );
  const state = env.snapshot();
  assertEqual(
    state.counters.framesRejectedNonNativeSource,
    2,
    "dummy rejected",
  );
  assertEqual(client.writtenFrames.length, 0, "no output");
  assertEqual(state.versionLock, null, "no lock");
  assertEqual(state.cachedFrameBytes, 0, "no cache");
});

await deterministic(
  "A",
  "malformed JSON and unsupported versions are rejected",
  (env) => {
    const client = env.open();
    env.push(`{"schemaVersion":1,"${SECRET_MARKER}"\n`);
    env.push("[1,2,3]\n");
    env.push(frameLine({ ...v1Frame(1), schemaVersion: 3 }));
    env.push(frameLine({ ...v1Frame(2), schemaVersion: "2" }));
    env.push(frameLine({ ...v1Frame(3), schemaVersion: 0 }));
    const { counters, versionLock } = env.snapshot();
    assertEqual(counters.framesRejectedInvalidJson, 1, "invalid JSON");
    assertEqual(counters.framesRejectedInvalidFrame, 1, "non-object");
    assertEqual(counters.framesRejectedUnsupportedVersion, 3, "unsupported");
    assertEqual(client.writtenFrames.length, 0, "no output");
    assertEqual(versionLock, null, "no lock");
  },
);

await deterministic(
  "A",
  "rejected input never appears in logs, counters, or public output",
  (env) => {
    const client = env.open();
    const marked = { ...v1Frame(5, "dummy"), note: SECRET_MARKER };
    env.push(frameLine(marked));
    env.push(`${SECRET_MARKER}\n`);
    env.push(`${"y".repeat(3000)}${SECRET_MARKER}\n`);
    env.push(Buffer.from([0xff, 0xfe, 0x0a]).toString("latin1"));
    env.push(`{"partial":"${SECRET_MARKER}`);
    env.bridge.endInput();
    const serialized = JSON.stringify(env.snapshot());
    assert(
      !serialized.includes(SECRET_MARKER),
      "snapshot must not contain input",
    );
    assertEqual(client.writtenFrames.length, 0, "no output");
    assert(
      !client.writtenText.some((text) => text.includes(SECRET_MARKER)),
      "no input in output",
    );
  },
);

// ===========================================================================
// B. Producer-session state
// ===========================================================================

await deterministic("B", "v1 then v2 is rejected", (env) => {
  const client = env.open();
  env.push(
    frameLine(v1Frame(1)) + frameLine(v2Frame(2)) + frameLine(v1Frame(3)),
  );
  const state = env.snapshot();
  assertEqual(state.counters.framesRejectedVersionMismatch, 1, "mismatch");
  assertEqual(client.frameTexts().length, 2, "v1 frames only");
  assertEqual(state.versionLock, 1, "lock");
});

await deterministic("B", "v2 then v1 is rejected", (env) => {
  const client = env.open();
  env.push(
    frameLine(v2Frame(1)) + frameLine(v1Frame(2)) + frameLine(v2Frame(3)),
  );
  const state = env.snapshot();
  assertEqual(state.counters.framesRejectedVersionMismatch, 1, "mismatch");
  assertEqual(client.frameTexts().length, 2, "v2 frames only");
  assertEqual(state.versionLock, 2, "lock");
});

await deterministic(
  "B",
  "invalid first frames do not establish a version lock",
  (env) => {
    const client = env.open();
    const invalidV2 = { ...v2Frame(100), extra: 1 };
    env.push(frameLine(invalidV2));
    env.push(frameLine(v2Frame(101, undefined, "dummy")));
    env.push(frameLine({ ...v1Frame(102), schemaVersion: 2 }));
    assertEqual(
      env.snapshot().versionLock,
      null,
      "no lock after invalid frames",
    );
    env.push(frameLine(v1Frame(1)));
    assertEqual(env.snapshot().versionLock, 1, "first accepted frame locks");
    assertEqual(client.frameTexts().length, 1, "accepted v1");
  },
);

await deterministic(
  "B",
  "duplicate and decreasing timestamps are rejected",
  (env) => {
    const client = env.open();
    env.push(
      frameLine(v1Frame(10)) +
        frameLine(v1Frame(10)) +
        frameLine(v1Frame(9)) +
        frameLine(v1Frame(11)),
    );
    assertEqual(
      env.snapshot().counters.framesRejectedTimestampOrder,
      2,
      "ordering",
    );
    assertEqual(
      client
        .frameTexts()
        .map((text) => JSON.parse(text).timestampMs)
        .join(","),
      "10,11",
      "accepted timestamps",
    );
  },
);

await deterministic(
  "B",
  "rejected high-timestamp frames do not poison later ordering",
  (env) => {
    const client = env.open();
    env.push(frameLine(v1Frame(10)));
    env.push(frameLine(v2Frame(1e12)));
    env.push(frameLine(v1Frame(1e12, "dummy")));
    env.push(frameLine({ ...v1Frame(1e12), face: null }));
    env.push(`${JSON.stringify(v1Frame(1e12))}${" ".repeat(2100)}\n`);
    env.push(`${JSON.stringify(v1Frame(1e12))}￿\n`);
    env.push(frameLine(v1Frame(11)));
    const state = env.snapshot();
    assertEqual(state.latestTimestampMs, 11, "high-water mark");
    assertEqual(client.frameTexts().length, 2, "accepted frames");
  },
);

await deterministic(
  "B",
  "client reconnection does not reset the version lock",
  (env) => {
    const first = env.open();
    env.push(frameLine(v2Frame(1)));
    first.sendRequest("x");
    first.completeClose();
    const second = env.open();
    env.push(frameLine(v1Frame(2)));
    assertEqual(second.writtenFrames.length, 0, "v1 rejected after reconnect");
    env.push(frameLine(v2Frame(3)));
    assertEqual(second.frameTexts().length, 1, "v2 still accepted");
    assertEqual(env.snapshot().versionLock, 2, "lock kept");
  },
);

await deterministic(
  "B",
  "stdin EOF does not reset producer-session state",
  (env) => {
    env.push(frameLine(v2Frame(7)));
    env.push(frameLine(v1Frame(8)));
    env.bridge.endInput();
    env.push(frameLine(v2Frame(9)));
    const state = env.snapshot();
    assertEqual(state.versionLock, 2, "lock after EOF");
    assertEqual(state.latestTimestampMs, 7, "ordering after EOF");
    assertEqual(state.counters.linesAccepted, 1, "no input after EOF");
  },
);

await deterministic(
  "B",
  "separate bridge instances hold separate sessions",
  (env) => {
    env.push(frameLine(v2Frame(5)));
    const other = createMotionBridge();
    other.pushInput(Buffer.from(frameLine(v1Frame(1))));
    assertEqual(env.snapshot().versionLock, 2, "first session");
    assertEqual(other.snapshot().versionLock, 1, "second session");
    other.shutdown();
  },
);

// ===========================================================================
// C. Framing
// ===========================================================================

await deterministic("C", "byte-by-byte fragmentation", (env) => {
  const client = env.open();
  const bytes = Buffer.from(frameLine(v1Frame(1)));

  for (const byte of bytes) {
    env.bridge.pushInput(Buffer.from([byte]));
    assert(env.snapshot().carryBytes <= MAX_LINE_BYTES, "carry bound");
  }

  assertEqual(client.frameTexts().length, 1, "frame accepted");
  assertEqual(env.snapshot().carryBytes, 0, "carry released");
});

await deterministic("C", "multi-byte UTF-8 split across chunks", (env) => {
  const client = env.open();
  const frame = { ...v1Frame(1), label: "名前😀é" };
  const bytes = Buffer.from(frameLine(frame));
  const splitAt = bytes.indexOf(Buffer.from("😀")) + 2;
  env.bridge.pushInput(bytes.subarray(0, splitAt));
  env.bridge.pushInput(bytes.subarray(splitAt));
  assertEqual(client.frameTexts().length, 1, "split UTF-8 accepted");

  for (const byte of Buffer.from(
    frameLine({ ...v1Frame(2), label: "日本語" }),
  )) {
    env.bridge.pushInput(Buffer.from([byte]));
  }

  assertEqual(client.frameTexts().length, 2, "byte-wise UTF-8 accepted");
  assertEqual(env.snapshot().counters.linesInvalidUtf8, 0, "no decode errors");
});

await deterministic("C", "multiple lines in a single chunk", (env) => {
  const client = env.open();
  env.push(
    frameLine(v1Frame(1)) + frameLine(v1Frame(2)) + frameLine(v1Frame(3)),
  );
  assertEqual(client.frameTexts().length, 3, "three frames");
});

await deterministic(
  "C",
  "exactly 2048 bytes is accepted when otherwise valid",
  (env) => {
    const client = env.open();
    env.push(`${paddedV1Text(1, MAX_LINE_BYTES)}\n`);
    assertEqual(client.frameTexts().length, 1, "accepted");
    assertEqual(client.frameTexts()[0], canonicalText(v1Frame(1)), "projected");
  },
);

await deterministic(
  "C",
  "2049 bytes is rejected and the next line is accepted",
  (env) => {
    const client = env.open();
    env.push(
      `${paddedV1Text(1, MAX_LINE_BYTES + 1)}\n${frameLine(v1Frame(2))}`,
    );
    const state = env.snapshot();
    assertEqual(state.counters.lineOverflows, 1, "overflow");
    assertEqual(client.frameTexts().length, 1, "only the next line");
    assertEqual(JSON.parse(client.frameTexts()[0]).timestampMs, 2, "next line");
  },
);

await deterministic("C", "2048 bytes plus CR is rejected", (env) => {
  const client = env.open();
  env.push(`${paddedV1Text(1, MAX_LINE_BYTES)}\r\n${frameLine(v1Frame(2))}`);
  assertEqual(env.snapshot().counters.lineOverflows, 1, "overflow");
  assertEqual(client.frameTexts().length, 1, "only the next line");
});

await deterministic(
  "C",
  "valid CRLF lines within the limit are accepted",
  (env) => {
    const client = env.open();
    env.push(`${JSON.stringify(v1Frame(1))}\r\n`);
    env.push(`${paddedV1Text(2, MAX_LINE_BYTES - 1)}\r\n`);
    assertEqual(client.frameTexts().length, 2, "CRLF accepted");
    assertEqual(env.snapshot().counters.lineOverflows, 0, "no overflow");
  },
);

await deterministic(
  "C",
  "invalid UTF-8 is rejected without replacement",
  (env) => {
    const client = env.open();
    const valid = Buffer.from(JSON.stringify({ ...v1Frame(1), label: "AB" }));
    const at = valid.indexOf(Buffer.from("AB"));
    const variants = [
      Buffer.from([0xff]),
      Buffer.from([0xe6, 0x97]),
      Buffer.from([0xc0, 0xaf]),
      Buffer.from([0xed, 0xa0, 0x80]),
    ];

    for (const bad of variants) {
      env.bridge.pushInput(
        Buffer.concat([
          valid.subarray(0, at),
          bad,
          valid.subarray(at + 2),
          Buffer.from("\n"),
        ]),
      );
    }

    assertEqual(env.snapshot().counters.linesInvalidUtf8, 4, "invalid UTF-8");
    assertEqual(client.writtenFrames.length, 0, "nothing relayed");
    assertEqual(env.snapshot().versionLock, null, "no lock");
  },
);

await deterministic(
  "C",
  "1 MiB unterminated input keeps carry at most 2048 bytes",
  (env) => {
    const client = env.open();
    const piece = Buffer.alloc(64 * 1024, 0x61);

    for (let index = 0; index < 16; index += 1) {
      env.bridge.pushInput(piece);
      const state = env.snapshot();
      assert(state.carryBytes <= MAX_LINE_BYTES, "carry bound");
      assert(state.discardingInput, "discarding until LF");
    }

    assertEqual(env.snapshot().counters.lineOverflows, 1, "one overflow");
    env.push(`\n${frameLine(v1Frame(1))}`);
    assertEqual(client.frameTexts().length, 1, "resynchronized");
    assertEqual(env.snapshot().counters.lineOverflows, 1, "still one overflow");
  },
);

await deterministic(
  "C",
  "oversized-line resynchronization within one chunk",
  (env) => {
    const client = env.open();
    env.push(
      `${"z".repeat(5000)}\n${frameLine(v1Frame(1))}${"q".repeat(2049)}\n${frameLine(v1Frame(2))}`,
    );
    assertEqual(env.snapshot().counters.lineOverflows, 2, "two overflows");
    assertEqual(client.frameTexts().length, 2, "both valid lines");
  },
);

await deterministic("C", "EOF partial line is dropped", (env) => {
  const client = env.open();
  env.push(JSON.stringify(v1Frame(1)));
  env.bridge.endInput();
  const state = env.snapshot();
  assertEqual(state.counters.linesPartialAtEof, 1, "partial counted");
  assertEqual(state.carryBytes, 0, "carry released");
  assertEqual(client.writtenFrames.length, 0, "not relayed");
  assertEqual(state.versionLock, null, "no lock");
});

await deterministic(
  "C",
  "empty and whitespace-only lines are ignored",
  (env) => {
    const client = env.open();
    env.push("\n   \n\t\r\n\r\n");
    env.push(frameLine(v1Frame(1)));
    const { counters } = env.snapshot();
    assertEqual(counters.linesIgnoredBlank, 4, "blank lines");
    assertEqual(counters.framesRejectedInvalidJson, 0, "not parsed");
    assertEqual(client.frameTexts().length, 1, "next line accepted");
  },
);

await deterministic("C", "no rejected input is partially forwarded", (env) => {
  const client = env.open();
  const valid = JSON.stringify(v1Frame(1));
  env.push(`${valid}${" ".repeat(MAX_LINE_BYTES)}\n`);
  env.push(`${valid}garbage\n`);
  env.push(`${valid}${valid}\n`);
  assertEqual(client.writtenFrames.length, 0, "nothing relayed");
  assertEqual(env.snapshot().cachedFrameBytes, 0, "nothing cached");
});

await runTest(
  "deterministic",
  "C",
  "framer copies carry instead of retaining input chunks",
  async () => {
    const lines = [];
    const framer = createLineFramer({
      onLine: (line) => lines.push(Buffer.from(line).toString("utf8")),
      onDrop: () => {},
    });
    const text = JSON.stringify(v1Frame(1));
    // A large chunk: one oversized line, LF, then a 10-byte partial line.
    const head = Buffer.alloc(256 * 1024 + 11, 0x20);
    head[head.length - 11] = 0x0a;
    Buffer.from(text.slice(0, 10)).copy(head, head.length - 10);
    framer.push(head);
    assertEqual(framer.carryLength, 10, "carry holds only the partial line");
    head.fill(0x78);
    framer.push(Buffer.from(`${text.slice(10)}\n`));
    assertEqual(lines.at(-1), text, "carry is an owned copy");
    framer.end();
  },
);

// ===========================================================================
// D. Cache and replay
// ===========================================================================

await deterministic(
  "D",
  "new v1 client receives only the latest projected frame",
  (env) => {
    env.push(frameLine(v1Frame(1)) + frameLine(v1Frame(2)));
    const client = env.open();
    assertEqual(client.frameTexts().length, 1, "one replayed frame");
    assertEqual(
      client.frameTexts()[0],
      canonicalText(v1Frame(2)),
      "latest frame",
    );
    assert(
      env.snapshot().cachedFrameBytes <= MAX_ENCODED_FRAME_BYTES,
      "cache bound",
    );
  },
);

await deterministic(
  "D",
  "new v2 client receives no previous frame, then live frames",
  (env) => {
    env.push(frameLine(v2Frame(1, observedUpperBody(1))));
    const client = env.open();
    assertEqual(client.writtenFrames.length, 0, "no v2 replay");
    assertEqual(env.snapshot().cachedFrameBytes, 0, "no v2 cache");
    env.push(frameLine(v2Frame(2, observedUpperBody(2))));
    assertEqual(client.frameTexts().length, 1, "live frame");
  },
);

await deterministic("D", "reconnect receives no stale v2 replay", (env) => {
  const first = env.open();
  env.push(frameLine(v2Frame(1)));
  first.sendRequest("x");
  first.completeClose();
  const second = env.open();
  assertEqual(second.writtenFrames.length, 0, "no replay on reconnect");
});

await deterministic("D", "EOF keeps v1 replay", (env) => {
  env.push(frameLine(v1Frame(1)));
  env.bridge.endInput();
  const client = env.open();
  assertEqual(
    client.frameTexts()[0],
    canonicalText(v1Frame(1)),
    "v1 replay after EOF",
  );
});

await deterministic("D", "EOF leaves no replayable v2 data", (env) => {
  env.push(frameLine(v2Frame(1)));
  env.bridge.endInput();
  const client = env.open();
  assertEqual(client.writtenFrames.length, 0, "no v2 replay after EOF");
  assertEqual(env.snapshot().cachedFrameBytes, 0, "no cache");
});

await deterministic(
  "D",
  "invalid or rejected input does not replace a valid v1 cache entry",
  (env) => {
    env.push(frameLine(v1Frame(5)));
    env.push(frameLine(v1Frame(5)));
    env.push(frameLine(v1Frame(4)));
    env.push(frameLine(v2Frame(6)));
    env.push(frameLine(v1Frame(7, "dummy")));
    env.push(`${paddedV1Text(8, MAX_LINE_BYTES + 1)}\n`);
    env.push("{bad\n");
    env.push(JSON.stringify(v1Frame(9)));
    env.bridge.endInput();
    const client = env.open();
    assertEqual(
      client.frameTexts()[0],
      canonicalText(v1Frame(5)),
      "cache kept",
    );
  },
);

// ===========================================================================
// E. Resource ownership (deterministic)
// ===========================================================================

await runTest(
  "deterministic",
  "E",
  "rejection responses are fixed and at most 160 bytes",
  async () => {
    const sizes = Object.values(REJECTION_RESPONSES).map(
      (response) => response.length,
    );
    assert(
      sizes.every((size) => size <= MAX_REJECTION_RESPONSE_BYTES),
      `sizes ${sizes}`,
    );
    assertEqual(REJECTION_RESPONSES.serviceUnavailable.length, 136, "503 size");
    assert(
      REJECTION_RESPONSES.serviceUnavailable
        .toString("latin1")
        .startsWith("HTTP/1.1 503 Service Unavailable\r\n"),
      "503 status line",
    );
  },
);

await deterministic(
  "E",
  "eight Open clients; ninth upgrade gets the fixed 503",
  (env) => {
    const clients = Array.from({ length: MAX_OPEN_CLIENTS }, () => env.open());
    assert(
      clients.every((client) =>
        client.writtenText[0].startsWith("HTTP/1.1 101 "),
      ),
      "101",
    );
    const ninth = env.open();
    assertEqual(
      ninth.endPayload,
      REJECTION_RESPONSES.serviceUnavailable,
      "fixed 503 buffer",
    );
    assertEqual(ninth.writtenText.length, 0, "no 101");
    const state = env.snapshot();
    assertEqual(state.states.Open, 8, "open");
    assertEqual(state.states.Rejecting, 1, "rejecting");
    assertEqual(state.counters.capacityRejections, 1, "counted");
    assertEqual(state.timers, 1, "one linger timer");
  },
);

await deterministic(
  "E",
  "eight pending handshakes; additional sockets are destroyed without a record",
  (env) => {
    Array.from({ length: MAX_PENDING_HANDSHAKES }, () => env.connect());
    const extra = env.connect();
    assertEqual(extra.destroyCalls, 1, "destroyed");
    assertEqual(extra.listenerCount("error"), 1, "minimal error listener");
    assertEqual(extra.listenerCount("close"), 0, "no record");
    assertEqual(extra.listenerCount("data"), 0, "no reader");
    assertEqual(
      extra.writtenText.length + extra.writtenFrames.length,
      0,
      "no write",
    );
    assertEqual(extra.endPayload, null, "no response");
    const state = env.snapshot();
    assertEqual(state.records, 8, "records");
    assertEqual(state.handshakingCharges, 8, "handshake charges");
    assertEqual(state.timers, 8, "one timer per handshake");
    assertEqual(state.counters.connectionOverflowDestroys, 1, "counted");
  },
);

await deterministic(
  "E",
  "handshake larger than 4096 bytes is rejected; exactly 4096 is accepted",
  (env) => {
    const base = upgradeRequest("dGhlIHNhbXBsZSBub25jZQ==", "X-Pad: \r\n");
    const exact = upgradeRequest(
      "dGhlIHNhbXBsZSBub25jZQ==",
      `X-Pad: ${"p".repeat(MAX_HANDSHAKE_BYTES - base.length)}\r\n`,
    );
    assertEqual(Buffer.byteLength(exact), MAX_HANDSHAKE_BYTES, "exact size");
    const accepted = env.connect();
    accepted.sendRequest(exact);
    assert(
      accepted.writtenText[0]?.startsWith("HTTP/1.1 101 "),
      "4096 accepted",
    );
    const oversized = env.connect();
    oversized.sendRequest(`${exact.slice(0, -2)}X: y\r\n\r\n`);
    assertEqual(oversized.endPayload, REJECTION_RESPONSES.badRequest, "400");
    assertEqual(env.snapshot().states.Rejecting, 1, "rejecting");
  },
);

await deterministic(
  "E",
  "fragmented handshake and existing request checks are rejected",
  (env) => {
    const fragmented = env.connect();
    fragmented.sendRequest(upgradeRequest().slice(0, 40));
    assertEqual(
      fragmented.endPayload,
      REJECTION_RESPONSES.badRequest,
      "fragment → 400",
    );
    const wrongPath = env.connect();
    wrongPath.sendRequest(upgradeRequest(undefined, "", `/${SECRET_MARKER}`));
    assertEqual(
      wrongPath.endPayload,
      REJECTION_RESPONSES.notFound,
      "path → 404",
    );
    const noUpgrade = env.connect();
    noUpgrade.sendRequest(`GET ${PATH} HTTP/1.1\r\nHost: x\r\n\r\n`);
    assertEqual(
      noUpgrade.endPayload,
      REJECTION_RESPONSES.upgradeRequired,
      "426",
    );
    // A second data chunk during Rejecting is neither processed nor retained.
    fragmented.sendRequest(upgradeRequest());
    assertEqual(fragmented.writtenText.length, 0, "no late upgrade");
    assertEqual(env.snapshot().states.Rejecting, 3, "rejecting");
  },
);

await deterministic(
  "E",
  "total record cap: no capacity reuse before 'close', reuse after it",
  (env) => {
    const open = Array.from({ length: 8 }, () => env.open());
    Array.from({ length: 8 }, () =>
      env.connect().sendRequest(upgradeRequest(undefined, "", "/x")),
    );
    Array.from({ length: 8 }, () => env.connect());
    assertEqual(env.snapshot().records, MAX_CONNECTION_RECORDS, "full");
    const refused = env.connect();
    assertEqual(refused.hasRecord(), false, "refused at 24");
    open[0].emit("error", new Error("reset"));
    assertEqual(open[0].destroyCalls, 1, "destroy requested");
    assertEqual(
      env.snapshot().records,
      MAX_CONNECTION_RECORDS,
      "record kept until close",
    );
    const stillRefused = env.connect();
    assertEqual(stillRefused.hasRecord(), false, "still refused before close");
    open[0].completeClose();
    assertEqual(
      env.snapshot().records,
      MAX_CONNECTION_RECORDS - 1,
      "released at close",
    );
    // Handshaking cap is still full (8), so complete one handshake first.
    env.sockets
      .find(
        (socket) =>
          socket.hasRecord() && !socket.requestSent && !socket.destroyed,
      )
      .sendRequest(upgradeRequest());
    const accepted = env.connect();
    assertEqual(accepted.hasRecord(), true, "accepted after confirmed close");
  },
);

await deterministic(
  "E",
  "Closing output stays charged until 'close' (D-N03)",
  (env) => {
    const clients = Array.from({ length: MAX_OPEN_CLIENTS }, () => env.open());
    const slow = clients[0];
    slow.writableLength = MAX_CLIENT_PENDING_BYTES;
    env.push(frameLine(v1Frame(1)));
    assertEqual(slow.destroyCalls, 1, "slow client destroyed");
    let state = env.snapshot();
    assertEqual(state.states.Closing, 1, "closing");
    assertEqual(
      state.openCharges,
      MAX_OPEN_CLIENTS,
      "charge retained while output is retained",
    );
    const refused = env.open();
    assertEqual(
      refused.endPayload,
      REJECTION_RESPONSES.serviceUnavailable,
      "no Open reuse before close",
    );
    slow.completeClose();
    state = env.snapshot();
    assertEqual(state.openCharges, MAX_OPEN_CLIENTS - 1, "released at close");
    const accepted = env.open();
    assert(
      accepted.writtenText[0]?.startsWith("HTTP/1.1 101 "),
      "reuse after close",
    );
  },
);

await deterministic(
  "E",
  "late callbacks and errors on Closing records are idempotent",
  (env) => {
    const client = env.open();
    env.push(frameLine(v1Frame(1)));
    client.sendRequest("x");
    assertEqual(env.snapshot().states.Closing, 1, "closing");
    client.emit("error", new Error("late"));
    client.sendRequest("late data");
    client.completeClose();
    client.emit("close", false);
    client.emit("error", new Error("after close"));
    const state = env.snapshot();
    assertEqual(state.records, 0, "released once");
    assertEqual(state.openCharges, 0, "open charge released once");
    assertEqual(state.handshakingCharges, 0, "no negative handshake charge");
    assertEqual(state.counters.socketErrors, 0, "late errors ignored");
    assertEqual(
      state.counters.clientWriteErrors,
      0,
      "late write callbacks ignored",
    );
    assertEqual(
      state.counters.clientInputDisconnects,
      1,
      "one TB-6 disconnect",
    );
  },
);

await deterministic(
  "E",
  "pending handshake-response bytes are counted before replay",
  (env) => {
    env.push(frameLine(v1Frame(1)));
    const socket = env.connect();
    socket.writableLength = MAX_CLIENT_PENDING_BYTES - 150;
    socket.sendRequest(upgradeRequest());
    assert(socket.writtenText[0].startsWith("HTTP/1.1 101 "), "101 written");
    assertEqual(socket.writtenFrames.length, 0, "replay not enqueued");
    assertEqual(
      env.snapshot().counters.clientOverflowDisconnects,
      1,
      "overflow",
    );
  },
);

await deterministic(
  "E",
  "connection churn under saturation (10 000 cycles, injected close latency)",
  (env) => {
    let seed = 0x5eed;
    const random = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
      return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
    };
    const pick = (list) => list[Math.floor(random() * list.length)];
    let reuseBeforeClose = 0;
    let accepted = 0;

    for (let cycle = 0; cycle < 10000; cycle += 1) {
      const live = env.sockets.filter(
        (socket) => socket.hasRecord() && !socket.closeEmitted,
      );
      const roll = random();

      if (roll < 0.45) {
        const before = env.snapshot();
        const socket = env.connect();

        if (
          before.records >= MAX_CONNECTION_RECORDS ||
          before.handshakingCharges >= MAX_PENDING_HANDSHAKES
        ) {
          if (socket.hasRecord()) {
            reuseBeforeClose += 1;
          }
        } else {
          accepted += 1;
          const action = random();

          if (action < 0.5) {
            socket.sendRequest(upgradeRequest());
          } else if (action < 0.75) {
            socket.sendRequest("BAD\r\n\r\n");
          }
        }
      } else if (roll < 0.6 && live.length > 0) {
        pick(live).emit("error", new Error("reset"));
      } else if (roll < 0.7 && live.length > 0) {
        pick(live).sendRequest("x");
      } else if (roll < 0.75) {
        env.push(frameLine(v1Frame(cycle)));
      } else {
        const destroyed = env.sockets.filter(
          (socket) => socket.destroyed && !socket.closeEmitted,
        );

        if (destroyed.length > 0) {
          pick(destroyed).completeClose();
        } else if (live.length > 0) {
          pick(live).completeClose();
        }
      }

      const state = env.snapshot();
      const modelRecords = env.sockets.filter(
        (socket) => socket.hasRecord() && !socket.closeEmitted,
      ).length;
      const modelOpen = env.sockets.filter(
        (socket) =>
          socket.hasRecord() &&
          !socket.closeEmitted &&
          socket.writtenText.length > 0,
      ).length;
      const modelHandshaking = env.sockets.filter(
        (socket) =>
          socket.hasRecord() &&
          !socket.closeEmitted &&
          !socket.requestSent &&
          !socket.destroyed,
      ).length;
      assert(
        state.records <= MAX_CONNECTION_RECORDS,
        `records ${state.records}`,
      );
      assertEqual(
        state.records,
        modelRecords,
        `records released only at close (cycle ${cycle})`,
      );
      assertEqual(
        state.openCharges,
        modelOpen,
        `open charges (cycle ${cycle})`,
      );
      assertEqual(
        state.handshakingCharges,
        modelHandshaking,
        `handshake charges (cycle ${cycle})`,
      );
      assert(
        state.openCharges <= MAX_OPEN_CLIENTS &&
          state.handshakingCharges <= MAX_PENDING_HANDSHAKES,
        "sub-caps",
      );
      assert(state.timers <= state.records, "at most one timer per record");
      const pendingOpen = env.sockets
        .filter(
          (socket) =>
            socket.hasRecord() &&
            !socket.closeEmitted &&
            socket.writtenText.length > 0,
        )
        .reduce((sum, socket) => sum + socket.writableLength, 0);
      assert(
        pendingOpen <= MAX_OPEN_CLIENTS * MAX_CLIENT_PENDING_BYTES,
        "open output budget",
      );
    }

    assertEqual(reuseBeforeClose, 0, "capacity reuse before close");
    assert(
      accepted > 100,
      `accepted connections under saturation (${accepted})`,
    );
  },
);

// ===========================================================================
// F. Backpressure and shutdown (deterministic)
// ===========================================================================

await deterministic(
  "F",
  "the proposed next write is checked against 8192 bytes",
  (env) => {
    const atLimit = env.open();
    const overLimit = env.open();
    const healthy = env.open();
    const text = frameLine(v1Frame(1));
    const encodedBytes =
      canonicalText(v1Frame(1)).length +
      (canonicalText(v1Frame(1)).length < 126 ? 2 : 4);
    atLimit.flush();
    overLimit.flush();
    healthy.flush();
    atLimit.writableLength = MAX_CLIENT_PENDING_BYTES - encodedBytes;
    overLimit.writableLength = MAX_CLIENT_PENDING_BYTES - encodedBytes + 1;
    env.push(text);
    assertEqual(
      atLimit.writtenFrames.length,
      1,
      "exactly at budget is written",
    );
    assertEqual(
      atLimit.writableLength,
      MAX_CLIENT_PENDING_BYTES,
      "never above budget",
    );
    assertEqual(
      overLimit.writtenFrames.length,
      0,
      "over budget is not enqueued",
    );
    assertEqual(overLimit.destroyCalls, 1, "over budget is disconnected");
    assertEqual(healthy.frameTexts().length, 1, "healthy client served");
    assertEqual(
      env.snapshot().counters.clientOverflowDisconnects,
      1,
      "counted",
    );
  },
);

await deterministic(
  "F",
  "no additional frame queue for a disconnected slow client",
  (env) => {
    const slow = env.open();
    const healthy = env.open();
    slow.writableLength = MAX_CLIENT_PENDING_BYTES;

    for (let timestamp = 1; timestamp <= 50; timestamp += 1) {
      env.push(frameLine(v1Frame(timestamp)));
      healthy.flush();
    }

    assertEqual(
      slow.writtenFrames.length,
      0,
      "nothing queued for the slow client",
    );
    assertEqual(
      healthy.frameTexts().length,
      50,
      "healthy client receives every frame",
    );
    assertEqual(
      env.snapshot().counters.clientOverflowDisconnects,
      1,
      "one disconnect",
    );
  },
);

await deterministic(
  "F",
  "a write-callback error closes the client once",
  (env) => {
    const client = env.open();
    env.push(frameLine(v1Frame(1)));
    client.pendingWrites.at(-1).callback(new Error("EPIPE"));
    client.pendingWrites.at(-1).callback(new Error("EPIPE"));
    assertEqual(client.destroyCalls, 1, "destroyed once");
    assertEqual(env.snapshot().counters.clientWriteErrors, 1, "counted once");
  },
);

await deterministic(
  "F",
  "shutdown with Open, Handshaking, Rejecting, and Closing records",
  (env) => {
    const open = env.open();
    const handshaking = env.connect();
    const rejecting = env.connect();
    rejecting.sendRequest("BAD\r\n\r\n");
    const closing = env.open();
    closing.sendRequest("x");
    const before = env.snapshot();
    assertEqual(
      JSON.stringify(before.states),
      JSON.stringify({ Handshaking: 1, Rejecting: 1, Open: 1, Closing: 1 }),
      "states",
    );
    let completions = 0;
    env.bridge.shutdown(() => {
      completions += 1;
    });
    env.bridge.shutdown(() => {
      completions += 100;
    });
    let state = env.snapshot();
    assertEqual(state.timers, 0, "timers cancelled");
    assertEqual(state.states.Closing, 4, "all destroyed");
    assert(
      [open, handshaking, rejecting, closing].every(
        (socket) => socket.destroyed,
      ),
      "destroy requested",
    );
    assertEqual(state.records, 4, "records retained until close");
    const late = env.connect();
    assertEqual(late.hasRecord(), false, "no new records during shutdown");
    env.push(frameLine(v1Frame(1)));
    assertEqual(open.writtenFrames.length, 0, "no broadcast during shutdown");
    open.completeClose();
    handshaking.completeClose();
    rejecting.completeClose();
    assertEqual(completions, 0, "not complete before every close");
    closing.completeClose();
    closing.emit("close", false);
    state = env.snapshot();
    assertEqual(completions, 1, "complete exactly once at records = 0");
    assertEqual(state.records, 0, "records");
    assertEqual(state.shutdownComplete, true, "complete");
  },
);

await runTest(
  "deterministic",
  "F",
  "shutdown with no records completes asynchronously",
  async () => {
    const bridge = createMotionBridge();
    let completed = false;
    bridge.shutdown(() => {
      completed = true;
    });
    assertEqual(completed, false, "not synchronous");
    await waitUntil(() => completed, 1000, "shutdown completion");
  },
);

// ===========================================================================
// Real loopback TCP/WebSocket (in-process bridge, ephemeral port)
// ===========================================================================

await realSocket(
  "A",
  "real socket: v1 relay with projection, then replay to a new client",
  async (env) => {
    const live = await env.connect();
    const frame = v1Frame(1000);
    frame.face.rotation.secret = SECRET_MARKER;
    env.push(frameLine(frame));
    await waitUntil(() => live.frames.length === 1, 2000, "live frame");
    const replay = await env.connect();
    await waitUntil(() => replay.frames.length === 1, 2000, "replayed frame");
    assertEqual(live.frames[0], canonicalText(v1Frame(1000)), "live");
    assertEqual(replay.frames[0], canonicalText(v1Frame(1000)), "replay");
  },
);

await realSocket(
  "D",
  "real socket: v2 relay, no replay on reconnect, then live frames",
  async (env) => {
    const first = await env.connect();
    env.push(frameLine(v2Frame(1, observedUpperBody(1))));
    await waitUntil(() => first.frames.length === 1, 2000, "v2 frame");
    first.socket.destroy();
    await first.closedPromise;
    const second = await env.connect();
    await delay(200);
    assertEqual(second.frames.length, 0, "no stale v2 replay");
    env.push(frameLine(v2Frame(2, observedUpperBody(2))));
    await waitUntil(() => second.frames.length === 1, 2000, "live v2 frame");
    assertEqual(JSON.parse(second.frames[0]).timestampMs, 2, "live frame");
  },
);

await realSocket(
  "E",
  "real socket: eight Open clients, ninth gets exact 503, rejection linger",
  async (env) => {
    const open = [];

    for (let index = 0; index < MAX_OPEN_CLIENTS; index += 1) {
      open.push(await env.connect());
    }

    assert(
      open.every((client) => client.status === "101"),
      "eight upgrades",
    );
    const ninth = await env.connect({ allowHalfOpen: true });
    assertEqual(ninth.status, "503", "ninth status");
    await waitUntil(
      () => ninth.raw.length >= REJECTION_RESPONSES.serviceUnavailable.length,
      2000,
      "503 body",
    );
    assert(
      ninth.raw.equals(REJECTION_RESPONSES.serviceUnavailable),
      "exact fixed response",
    );
    // The half-open peer never closes; the server must destroy it at the linger.
    await waitUntil(
      () => env.snapshot().counters.rejectLingerExpirations === 1,
      3000,
      "linger expiration",
    );
    const lingerMs = Date.now() - ninth.headAt;
    assert(
      lingerMs >= REJECT_LINGER_MS - 150 && lingerMs <= REJECT_LINGER_MS + 1500,
      `linger ${lingerMs}ms`,
    );
    await waitUntil(
      () => env.snapshot().records === MAX_OPEN_CLIENTS,
      2000,
      "rejecting record released at close",
    );
    assertEqual(env.snapshot().states.Rejecting, 0, "no Rejecting record");
  },
  15000,
);

await realSocket(
  "E",
  "real socket: pending-handshake cap, overflow destroy, and handshake timeout",
  async (env) => {
    const silent = [];

    for (let index = 0; index < MAX_PENDING_HANDSHAKES; index += 1) {
      silent.push(await env.connect({ request: null }));
    }

    await waitUntil(
      () => env.snapshot().handshakingCharges === 8,
      2000,
      "eight handshakes",
    );
    const startedAt = Date.now();
    const extra = await env.connect({ request: null });
    await extra.closedPromise;
    assert(Date.now() - startedAt < 1000, "overflow socket closed promptly");
    assertEqual(
      env.snapshot().counters.connectionOverflowDestroys,
      1,
      "overflow counted",
    );
    await Promise.all(silent.map((client) => client.closedPromise));
    const elapsed = Date.now() - startedAt;
    assert(
      elapsed >= HANDSHAKE_TIMEOUT_MS - 300,
      `timeout too early (${elapsed}ms)`,
    );
    assertEqual(
      env.snapshot().counters.handshakeTimeouts,
      8,
      "handshake timeouts",
    );
    await waitUntil(
      () => env.snapshot().records === 0,
      2000,
      "records released",
    );
  },
  15000,
);

await realSocket(
  "E",
  "real socket: handshake larger than 4096 bytes gets the fixed 400",
  async (env) => {
    const request = upgradeRequest(
      undefined,
      `X-Pad: ${"p".repeat(MAX_HANDSHAKE_BYTES)}\r\n`,
    );
    // Send in one write; loopback may still split it, which is also a 400.
    const client = await env.connect({ request });
    assertEqual(client.status, "400", "status");
    await waitUntil(
      () => client.raw.length >= REJECTION_RESPONSES.badRequest.length,
      2000,
      "body",
    );
    assert(
      client.raw.equals(REJECTION_RESPONSES.badRequest),
      "exact fixed response",
    );
  },
);

await realSocket(
  "E",
  "real socket: connection churn under saturation stays within 24 records",
  async (env) => {
    const open = [];

    for (let index = 0; index < MAX_OPEN_CLIENTS; index += 1) {
      open.push(await env.connect());
    }

    let maxRecords = 0;
    const sample = () => {
      maxRecords = Math.max(maxRecords, env.snapshot().records);
    };
    const sampler = setInterval(sample, 1);

    try {
      for (let round = 0; round < 40; round += 1) {
        const batch = await Promise.all([
          env.connect({ allowHalfOpen: true }),
          env.connect({ request: null }),
          env.connect({ request: null }),
          env.connect({
            request: `GET /nope HTTP/1.1\r\n\r\n`,
            allowHalfOpen: true,
          }),
          env.connect({ request: null }),
          env.connect({ request: null }),
        ]);
        sample();

        for (const client of batch) {
          client.socket.destroy();
        }

        await Promise.all(batch.map((client) => client.closedPromise));
      }
    } finally {
      clearInterval(sampler);
    }

    assert(maxRecords <= MAX_CONNECTION_RECORDS, `max records ${maxRecords}`);
    await waitUntil(
      () => env.snapshot().records === MAX_OPEN_CLIENTS,
      3000,
      "only Open records remain",
    );
    const state = env.snapshot();
    assertEqual(state.openCharges, MAX_OPEN_CLIENTS, "open charges");
    assertEqual(state.handshakingCharges, 0, "handshake charges");
    env.push(frameLine(v1Frame(1)));
    await waitUntil(
      () => open.every((client) => client.frames.length === 1),
      2000,
      "open clients still served",
    );
  },
  30000,
);

await realSocket(
  "F",
  "real socket: non-reading client is disconnected at the budget; healthy client keeps receiving (D-N03)",
  async (env) => {
    const healthy = await env.connect();
    const slow = await env.connect({ read: false });
    const frameBytes = Buffer.byteLength(canonicalText(largeV2Frame(1)));
    assert(
      frameBytes > 900 && frameBytes <= MAX_PROJECTED_PAYLOAD_BYTES,
      `frame size ${frameBytes}`,
    );
    let timestamp = 0;
    let overflowState = null;
    let maxServerPending = 0;
    const deadline = Date.now() + 25000;

    await new Promise((resolve, reject) => {
      const pump = () => {
        for (let index = 0; index < 4; index += 1) {
          timestamp += 1;
          env.push(frameLine(largeV2Frame(timestamp)));

          for (const socket of env.serverSockets) {
            maxServerPending = Math.max(
              maxServerPending,
              socket.writableLength,
            );
          }

          const state = env.snapshot();

          if (state.counters.clientOverflowDisconnects > 0) {
            overflowState = state;
            resolve();
            return;
          }
        }

        if (Date.now() > deadline) {
          reject(
            new Error(
              `slow client never reached the budget after ${timestamp} frames`,
            ),
          );
          return;
        }

        setImmediate(pump);
      };

      pump();
    });

    assert(
      maxServerPending <= MAX_CLIENT_PENDING_BYTES,
      `server queue ${maxServerPending} B`,
    );
    assertEqual(overflowState.states.Closing, 1, "slow record is Closing");
    assertEqual(overflowState.states.Open, 1, "healthy record is Open");
    assertEqual(
      overflowState.openCharges,
      2,
      "Closing record keeps its Open charge until 'close'",
    );
    // The paused peer never reads, so only the server-side 'close' is observable.
    await waitUntil(
      () => env.snapshot().records === 1,
      3000,
      "slow record released",
    );
    const state = env.snapshot();
    assertEqual(state.openCharges, 1, "charge released after close");
    assertEqual(
      state.counters.closeWithRetainedOutput,
      0,
      "no queued output remained at 'close'",
    );
    await waitUntil(
      () => healthy.frames.length === state.counters.linesAccepted,
      10000,
      "healthy client caught up",
    );
    assert(!healthy.closed, "healthy client still connected");
    timestamp += 1;
    env.push(frameLine(largeV2Frame(timestamp)));
    await waitUntil(
      () => healthy.frames.length === state.counters.linesAccepted + 1,
      2000,
      "healthy continues",
    );
    results.push({
      kind: "real-socket",
      group: "F",
      name: `info: slow client disconnected after ${timestamp - 1} frames of ${frameBytes} B; max server queue ${maxServerPending} B`,
      status: "info",
    });
  },
  40000,
);

await realSocket(
  "F",
  "real socket: shutdown with Open, Handshaking, Rejecting, and Closing records and non-cooperative peers",
  async (env) => {
    const open = await env.connect({ allowHalfOpen: true });
    const toClose = await env.connect({ allowHalfOpen: true });
    const handshaking = await env.connect({
      request: null,
      allowHalfOpen: true,
    });
    const rejecting = await env.connect({
      request: `GET /nope HTTP/1.1\r\n\r\n`,
      allowHalfOpen: true,
    });
    await waitUntil(
      () => {
        const { states } = env.snapshot();
        return (
          states.Open === 2 &&
          states.Handshaking === 1 &&
          states.Rejecting === 1
        );
      },
      2000,
      "staged states",
    );
    let atShutdown = null;
    let completed = false;
    env.hooks.onData = () => {
      if (atShutdown === null && env.snapshot().states.Closing === 1) {
        atShutdown = env.snapshot();
        env.server.close();
        env.bridge.shutdown(() => {
          completed = true;
        });
      }
    };
    toClose.socket.write("x");
    await waitUntil(() => completed, 3000, "shutdown completion");
    assertEqual(
      JSON.stringify(atShutdown.states),
      JSON.stringify({ Handshaking: 1, Rejecting: 1, Open: 1, Closing: 1 }),
      "states at shutdown",
    );
    const state = env.snapshot();
    assertEqual(state.records, 0, "records");
    assertEqual(state.timers, 0, "timers");
    assertEqual(state.openCharges + state.handshakingCharges, 0, "charges");
    // Peers are half-open and never close; completion did not depend on them.
    assert(
      !open.closed && !handshaking.closed && !rejecting.closed,
      "peers stayed non-cooperative",
    );
  },
  10000,
);

// ===========================================================================
// Real bridge process on the production endpoint
// ===========================================================================

await realProcess(
  "B",
  "real process: a new bridge process starts a new producer session",
  async () => {
    const first = await startBridgeProcess();
    let client = null;

    try {
      client = await connectClient(PORT);
      first.child.stdin.write(frameLine(v2Frame(1)));
      await waitUntil(() => client.frames.length === 1, 3000, "v2 frame");
      first.child.stdin.write(frameLine(v1Frame(2)));
      await delay(200);
      assertEqual(client.frames.length, 1, "v1 rejected in the v2 session");
    } finally {
      client?.socket.destroy();
      await first.stop();
    }

    const second = await startBridgeProcess();

    try {
      client = await connectClient(PORT);
      second.child.stdin.write(frameLine(v1Frame(1)));
      await waitUntil(
        () => client.frames.length === 1,
        3000,
        "v1 frame in new session",
      );
      assertEqual(client.frames[0], canonicalText(v1Frame(1)), "projected v1");
    } finally {
      client?.socket.destroy();
      await second.stop();
    }
  },
);

await realProcess(
  "D",
  "real process: stdin EOF keeps serving v1 replay; v2 has no replay; no raw input logged",
  async () => {
    for (const version of [1, 2]) {
      const bridge = await startBridgeProcess();
      let client = null;

      try {
        bridge.child.stdin.write(`{"secret":"${SECRET_MARKER}"\n`);
        bridge.child.stdin.write(
          frameLine(version === 1 ? v1Frame(5) : v2Frame(5)),
        );
        bridge.child.stdin.end(JSON.stringify(v1Frame(6)));
        await waitUntil(
          () => bridge.state.stderr.includes("stdin ended"),
          3000,
          "EOF",
        );
        client = await connectClient(PORT);
        assertEqual(client.status, "101", "server alive after EOF");

        if (version === 1) {
          await waitUntil(() => client.frames.length === 1, 2000, "v1 replay");
          assertEqual(
            client.frames[0],
            canonicalText(v1Frame(5)),
            "replayed frame",
          );
        } else {
          await delay(300);
          assertEqual(client.frames.length, 0, "no v2 replay after EOF");
        }

        assert(
          !bridge.state.stderr.includes(SECRET_MARKER),
          "stderr has no input content",
        );
      } finally {
        client?.socket.destroy();
        await bridge.stop();
      }
    }
  },
);

// Preloaded into the bridge process: reports how its listener is created. What
// Nagle's algorithm costs depends on timing, so it is not measured here.
const LISTENER_PROBE = `data:text/javascript,${encodeURIComponent(`
  import net from "node:net";
  const { createServer } = net;
  net.createServer = (...args) => {
    console.error("probe: noDelay=" + args[0]?.noDelay);
    return createServer(...args);
  };
`)}`;

await realProcess(
  "F",
  "real process: the listener disables Nagle's algorithm on accepted sockets",
  async () => {
    const bridge = await startBridgeProcess(["--import", LISTENER_PROBE]);

    try {
      assertEqual(
        /^probe: (.*)$/m.exec(bridge.state.stderr)?.[1],
        "noDelay=true",
        "listener options",
      );
    } finally {
      await bridge.stop();
    }
  },
);

if (process.platform === "win32") {
  notRun(
    "real-process",
    "F",
    "real process: SIGINT exits without a cooperative peer",
    "Node child_process cannot deliver SIGINT on Windows (kill() terminates the process); covered on POSIX runs",
  );
} else {
  await realProcess(
    "F",
    "real process: SIGINT exits without a cooperative peer",
    async () => {
      const bridge = await startBridgeProcess();
      const clients = [];

      try {
        clients.push(await connectClient(PORT, { allowHalfOpen: true }));
        clients.push(
          await connectClient(PORT, { request: null, allowHalfOpen: true }),
        );
        clients.push(
          await connectClient(PORT, {
            request: "GET /x HTTP/1.1\r\n\r\n",
            allowHalfOpen: true,
          }),
        );
        bridge.child.stdin.write(frameLine(v1Frame(1)));
        await waitUntil(() => clients[0].frames.length === 1, 2000, "frame");
        const startedAt = Date.now();
        bridge.child.kill("SIGINT");
        const timer = setTimeout(() => bridge.child.kill("SIGKILL"), 5000);
        const exit = await bridge.exited;
        clearTimeout(timer);
        assertEqual(exit.code, 0, `exit code (signal ${exit.signal})`);
        assert(Date.now() - startedAt < 3000, "prompt exit");
      } finally {
        for (const client of clients) {
          client.socket.destroy();
        }

        await bridge.stop();
      }
    },
    15000,
  );
}

// ---- report ------------------------------------------------------------------

const summary = {};

for (const result of results) {
  if (result.status === "info") {
    continue;
  }

  summary[result.kind] ??= { pass: 0, fail: 0, "not-run": 0 };
  summary[result.kind][result.status] += 1;
}

for (const result of results) {
  if (result.status === "fail") {
    console.error(
      `FAIL [${result.kind}] ${result.group}: ${result.name}: ${result.error}`,
    );
  } else if (result.status === "not-run") {
    console.log(
      `NOT RUN [${result.kind}] ${result.group}: ${result.name}: ${result.error}`,
    );
  } else if (result.status === "info") {
    console.log(`INFO [${result.kind}] ${result.group}: ${result.name}`);
  }
}

for (const [kind, counts] of Object.entries(summary)) {
  console.log(
    `MotionFrame bridge P2 ${kind}: ${counts.pass} passed, ${counts.fail} failed, ${counts["not-run"]} not run.`,
  );
}

if (results.some((result) => result.status === "fail")) {
  process.exit(1);
}

console.log("MotionFrame WebSocket bridge bounded transport checks passed.");

// P2-O Host/Origin policy checks run in the same `pnpm test:motion-ws-bridge`
// path. That module reports its own results and exits non-zero on failure.
await import("./check-motion-ws-origin-policy.mjs");
