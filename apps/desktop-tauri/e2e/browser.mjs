import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { vi } from "vitest";

// A small driver for an installed Chrome or Edge over the DevTools Protocol.
// It only has what the Studio tests use; see "Browser E2E tests" in ../README.md.

const WAIT = { timeout: 10_000, interval: 50 };

const FLAGS = [
  "--headless",
  // A pipe instead of a port: nothing listens, and the browser ends by itself
  // when this process does.
  "--remote-debugging-pipe",
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-background-networking",
  "--disable-component-update",
  "--disable-sync",
  // Only the dev server on loopback is reachable, for the browser as well.
  "--no-proxy-server",
  "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
  // The same language, renderer and layout on every machine.
  "--accept-lang=en-US",
  "--use-angle=swiftshader",
  "--enable-unsafe-swiftshader",
  "--window-size=1440,900",
];

const CANDIDATES = {
  linux: [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/microsoft-edge",
  ],
  win32: [
    "Google\\Chrome\\Application\\chrome.exe",
    "Microsoft\\Edge\\Application\\msedge.exe",
  ].flatMap((file) =>
    [
      process.env.ProgramFiles,
      process.env["ProgramFiles(x86)"],
      process.env.LOCALAPPDATA,
    ]
      .filter(Boolean)
      .map((folder) => path.join(folder, file)),
  ),
};

function findBrowser() {
  const configured = process.env.LVK_E2E_BROWSER;
  const found = configured
    ? [configured].find(existsSync)
    : CANDIDATES[process.platform]?.find(existsSync);
  if (found) return found;
  throw new Error(
    configured
      ? `LVK_E2E_BROWSER does not exist: ${configured}`
      : "No Chrome or Edge found. Install one, or set LVK_E2E_BROWSER to the path of its executable.",
  );
}

/** Starts a headless browser with a new, temporary profile. */
export async function launchBrowser() {
  const executable = findBrowser();
  const profile = await mkdtemp(path.join(tmpdir(), "lvk-e2e-"));
  const child = spawn(executable, [...FLAGS, `--user-data-dir=${profile}`], {
    stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"],
  });
  const [, , stderr, input, output] = child.stdio;

  const pending = new Map();
  const listeners = new Map();
  let lastId = 0;
  let log = "";
  let closed = null;

  const exited = new Promise((resolve) => {
    const end = (reason) => {
      closed ??= new Error(`${executable} ${reason}\n${log}`);
      pending.forEach(({ reject }) => reject(closed));
      pending.clear();
      resolve();
    };
    child.once("error", (error) => end(`did not start: ${error.message}`));
    child.once("close", (code) => end(`exited with code ${code}`));
  });
  stderr.setEncoding("utf8").on("data", (chunk) => {
    log = (log + chunk).slice(-4_000);
  });
  // Reported through "close" above.
  input.on("error", () => undefined);

  let buffered = "";
  output.setEncoding("utf8").on("data", (chunk) => {
    const messages = (buffered + chunk).split("\0");
    buffered = messages.pop();
    for (const message of messages.map((text) => JSON.parse(text))) {
      const request = pending.get(message.id);
      if (!request) {
        listeners.get(message.sessionId)?.(message.method, message.params);
        continue;
      }
      pending.delete(message.id);
      if (message.error) {
        request.reject(
          new Error(`${request.method}: ${message.error.message}`),
        );
      } else {
        request.resolve(message.result);
      }
    }
  });

  const send = (method, params = {}, sessionId = undefined) =>
    new Promise((resolve, reject) => {
      if (closed) return reject(closed);
      const id = ++lastId;
      pending.set(id, { method, resolve, reject });
      input.write(JSON.stringify({ id, method, params, sessionId }) + "\0");
    });

  const close = async () => {
    await send("Browser.close").catch(() => undefined);
    await exited;
    await rm(profile, { recursive: true, force: true, maxRetries: 10 });
  };

  try {
    const { product } = await send("Browser.getVersion");
    return {
      product,
      close,
      openPage: async (url) => {
        const context = await send("Target.createBrowserContext");
        const dispose = () => send("Target.disposeBrowserContext", context);
        try {
          return await openPage({ send, listeners, context, dispose }, url);
        } catch (error) {
          await dispose().catch((reason) =>
            console.error(
              `The browser context is still open: ${reason.message}`,
            ),
          );
          throw error;
        }
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

/** Opens a page in a browser context of its own: nothing is shared. */
async function openPage({ send, listeners, context, dispose }, url) {
  const { targetId } = await send("Target.createTarget", {
    url: "about:blank",
    ...context,
  });
  const { sessionId } = await send("Target.attachToTarget", {
    targetId,
    flatten: true,
  });
  const call = (method, params) => send(method, params, sessionId);

  // Anything that must not happen on any page, whatever the test is about.
  const problems = [];
  const { host } = new URL(url);
  const checkRequest = (address) => {
    const target = new URL(address);
    if (target.host !== host && !["data:", "blob:"].includes(target.protocol)) {
      problems.push(`request to another host: ${address}`);
    }
  };
  listeners.set(sessionId, (method, params) => {
    if (method === "Network.requestWillBeSent") {
      checkRequest(params.request.url);
    } else if (method === "Network.webSocketCreated") {
      checkRequest(params.url);
    } else if (method === "Runtime.exceptionThrown") {
      const { exception, text } = params.exceptionDetails;
      problems.push(`uncaught: ${exception?.description ?? text}`);
    } else if (
      method === "Runtime.consoleAPICalled" &&
      params.type === "error"
    ) {
      const text = params.args.map((arg) => arg.value ?? arg.description);
      problems.push(`console.error: ${text.join(" ")}`);
    }
  });
  try {
    await Promise.all(
      ["Accessibility", "DOM", "Network", "Page", "Runtime"].map((domain) =>
        call(`${domain}.enable`),
      ),
    );
    await call("Page.navigate", { url });
  } catch (error) {
    // No page.close() follows; the caller disposes of the context.
    listeners.delete(sessionId);
    throw error;
  }

  const evaluate = async (params) => {
    const { result, exceptionDetails } = await call("Runtime.callFunctionOn", {
      returnByValue: true,
      ...params,
      functionDeclaration: String(params.functionDeclaration),
    });
    if (exceptionDetails) {
      throw new Error(exceptionDetails.exception.description.split("\n")[0]);
    }
    return result.value;
  };

  /** Accessible elements by role and name, as assistive technology sees them. */
  const findAll = async (role, name) => {
    const { root } = await call("DOM.getDocument", { depth: 0 });
    const { nodes } = await call("Accessibility.queryAXTree", {
      backendNodeId: root.backendNodeId,
      role,
    });
    return nodes.filter(
      ({ ignored, name: found }) =>
        !ignored &&
        (name instanceof RegExp
          ? name.test(found?.value)
          : found?.value === name),
    );
  };

  /** Runs a function on the only matching element, with it as `this`. */
  const on = async (role, name, functionDeclaration, ...args) => {
    const nodes = await findAll(role, name);
    if (nodes.length !== 1) {
      throw new Error(`expected 1 ${role} "${name}", found ${nodes.length}`);
    }
    const { object } = await call("DOM.resolveNode", {
      backendNodeId: nodes[0].backendDOMNodeId,
    });
    return evaluate({
      objectId: object.objectId,
      functionDeclaration,
      arguments: args.map((value) => ({ value })),
    });
  };

  /** Clicks with real mouse input once the element can receive it. */
  const click = async (role, name) => {
    const point = await vi.waitFor(
      () =>
        on(role, name, function () {
          if (this.matches(":disabled")) throw new Error("it is disabled");
          this.scrollIntoView({ block: "center" });
          const box = this.getBoundingClientRect();
          const x = box.x + box.width / 2;
          const y = box.y + box.height / 2;
          const top = document.elementFromPoint(x, y);
          if (!this.contains(top)) {
            throw new Error(`it is covered by ${top?.outerHTML.slice(0, 120)}`);
          }
          return { x, y };
        }).catch((error) => {
          throw new Error(`cannot click ${role} "${name}": ${error.message}`);
        }),
      WAIT,
    );
    for (const type of ["mousePressed", "mouseReleased"]) {
      await call("Input.dispatchMouseEvent", {
        type,
        ...point,
        button: "left",
        clickCount: 1,
      });
    }
  };

  return {
    problems,
    on,
    click,
    count: async (role, name) => (await findAll(role, name)).length,

    /** Replaces the text of a field with real keyboard input. */
    async fill(name, text) {
      await click("textbox", name);
      await on("textbox", name, function () {
        this.select();
      });
      await call("Input.insertText", { text });
    },

    /**
     * Chooses an option by its visible text. The native popup is drawn outside
     * of the page, so the value is set and announced as the browser would.
     */
    select: (name, option) =>
      on(
        "combobox",
        name,
        function (text) {
          const wanted = [...this.options].find((o) => o.text === text);
          if (!wanted) throw new Error(`no option "${text}"`);
          this.value = wanted.value;
          this.dispatchEvent(new Event("change", { bubbles: true }));
        },
        option,
      ),

    /** The visible text of the section with this heading. */
    section: (heading) =>
      on("heading", heading, function () {
        return this.closest("section").innerText;
      }),

    /** The visible text of the page, or of the first match of a selector. */
    async text(selector = "body") {
      const { result } = await call("Runtime.evaluate", {
        expression: `document.querySelector(${JSON.stringify(selector)})?.innerText`,
      });
      return result.value;
    },

    async close() {
      listeners.delete(sessionId);
      await dispose();
    },
  };
}
