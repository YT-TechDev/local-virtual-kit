import { describe, expect, it, vi } from "vitest";
import type { InvokeFn } from "../settings/tauriAdapter";
import {
  createOpenPreview,
  createPreviewOpening,
  PREVIEW_URLS,
  type PreviewDestination,
} from "./localPreview";
import { OBS_MOTION_ENDPOINT } from "./obsOutput";

const rustSources = import.meta.glob("../../src-tauri/src/local_preview/*.rs", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

/** Requests that settle only when the test says so. */
function controlledOpening(destination: PreviewDestination = "setup") {
  const requests: {
    destination: PreviewDestination;
    resolve: () => void;
    reject: (error: unknown) => void;
  }[] = [];
  const opening = createPreviewOpening(
    destination,
    (asked) =>
      new Promise((resolve, reject) =>
        requests.push({ destination: asked, resolve, reject }),
      ),
  );
  return { opening, requests };
}

describe("pages of the Web Preview", () => {
  it("are exactly the ones that the backend opens", () => {
    const rust = rustSources["../../src-tauri/src/local_preview/mod.rs"];
    const names = [...rust.matchAll(/"(\w+)" => Some\(Self::(\w+)\)/g)];
    const urls = new Map(
      [...rust.matchAll(/Self::(\w+) => "([^"]+)"/g)].map(
        ([, variant, url]) => [variant, url] as const,
      ),
    );
    expect(urls.size).toBe(names.length);
    expect(
      Object.fromEntries(
        names.map(([, name, variant]) => [name, urls.get(variant)]),
      ),
    ).toEqual(PREVIEW_URLS);
  });

  it("are the two fixed ones, and not the motion endpoint", () => {
    expect(PREVIEW_URLS).toEqual({
      setup: "http://localhost:5173/?source=native",
      obs: "http://localhost:5173/?mode=obs&source=native",
    });
    expect(Object.values(PREVIEW_URLS)).not.toContain(OBS_MOTION_ENDPOINT);
  });
});

describe("opening a page", () => {
  it("sends its name and no address", async () => {
    const invoke = vi.fn<InvokeFn>(async () => null);
    const openPreview = createOpenPreview(invoke);
    await openPreview("setup");
    await openPreview("obs");
    expect(invoke.mock.calls).toEqual([
      ["local_preview_open", { destination: "setup" }],
      ["local_preview_open", { destination: "obs" }],
    ]);
  });

  it("asks only when told to, and reports only what is known", async () => {
    const { opening, requests } = controlledOpening("obs");
    const results: unknown[] = [];
    opening.subscribe(() => results.push(opening.getResult()));
    expect(opening.getResult()).toBeNull();
    expect(requests).toEqual([]);

    const done = opening.open();
    expect(requests.map(({ destination }) => destination)).toEqual(["obs"]);
    expect(opening.getResult()).toBe("pending");
    requests[0].resolve();
    await done;
    expect(results).toEqual(["pending", "requested"]);
  });

  it("reports a failure without its reason, and can be tried again", async () => {
    const { opening, requests } = controlledOpening();
    const failed = opening.open();
    requests[0].reject(new Error("no browser in /home/someone"));
    await failed;
    expect(opening.getResult()).toBe("failed");

    const retried = opening.open();
    // The earlier failure is not shown as the state of this request.
    expect(opening.getResult()).toBe("pending");
    requests[1].resolve();
    await retried;
    expect(opening.getResult()).toBe("requested");

    const throwing = createPreviewOpening("setup", () => {
      throw new Error("no IPC");
    });
    await throwing.open();
    expect(throwing.getResult()).toBe("failed");
  });

  it("does not open a page twice for repeated clicks", async () => {
    const { opening, requests } = controlledOpening();
    const first = opening.open();
    await opening.open();
    await opening.open();
    expect(requests).toHaveLength(1);
    expect(opening.getResult()).toBe("pending");
    requests[0].resolve();
    await first;
    void opening.open();
    expect(requests).toHaveLength(2);
  });
});
