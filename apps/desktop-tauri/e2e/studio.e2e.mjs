import { setTimeout as delay } from "node:timers/promises";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  inject,
  test,
} from "vitest";
import { launchBrowser } from "./browser.mjs";

// What a user can do in the browser version of LVK Studio, which has no Native
// Core, no camera and no saved settings. Rules are covered by the unit tests in
// ../src; "Browser E2E tests" in ../README.md lists what this cannot show.

let browser;
let page;

// The first start of Chrome alone took 13 s on a CI runner.
const LAUNCH_TIMEOUT_MS = 60_000;

beforeAll(async () => {
  const start = performance.now();
  browser = await launchBrowser();
  const seconds = ((performance.now() - start) / 1000).toFixed(1);
  console.log(`Browser: ${browser.product}, started in ${seconds} s`);
}, LAUNCH_TIMEOUT_MS);
afterAll(() => browser?.close());

// A page that hangs cannot report what it shows, and is still closed.
const REPORT_TIMEOUT_MS = 5_000;

beforeEach(async ({ signal }) => {
  const opened = await browser.openPage(inject("studioUrl"));
  // After a timeout of this hook the next test may already have its own page.
  if (signal.aborted) await opened.close();
  else page = opened;
});
afterEach(async ({ task }) => {
  // There is none if it could not be opened, and none is left for the next test.
  const opened = page;
  page = undefined;
  if (!opened) return;
  try {
    if (task.result?.state === "fail") {
      const text = await Promise.race([
        opened.text(),
        delay(REPORT_TIMEOUT_MS, "(the page does not answer)", { ref: false }),
      ]);
      console.error(`Visible at the failure:\n${text}`);
    }
  } catch (error) {
    // Only logged: the failure of the test itself is the one to report.
    console.error(`Nothing could be read from the page: ${error.message}`);
  } finally {
    // Soft, so that a failed close is reported next to the problems.
    expect.soft(opened.problems).toEqual([]);
    await opened.close();
  }
});

const disabled = (name) =>
  page.on("button", name, function () {
    return this.disabled;
  });

test("opens with the simulation stopped and Native Core out of reach", async () => {
  await expect.poll(() => page.text("h1")).toBe("Studio");
  expect(await disabled("Start simulation")).toBe(false);
  expect(await page.count("button", "Stop simulation")).toBe(0);

  const session = await page.section("Session");
  expect(session).toContain("Stopped");
  expect(session).toMatch(/Active mode\s+None/);

  expect(await disabled(/^Native Core \(Dummy\)/)).toBe(true);
  expect(await disabled(/^Native Core \(Camera, /)).toBe(true);
  expect(await page.text()).toContain("Native Core: Not connected");
});

test("starts and stops the simulation", async () => {
  await page.click("button", "Start simulation");

  await expect.poll(() => page.section("Session")).toContain("Simulating");
  expect(await page.section("Session")).toMatch(/Active mode\s+Face\n/);
  expect(await page.section("Simulated signals")).toMatch(/Head\s+Simulating/);
  expect(await page.section("Avatar preview")).toContain("SIMULATED");
  expect(await disabled(/^Face \+ Upper Body/)).toBe(true);
  // The avatar is being drawn. How fast depends on the machine.
  await expect
    .poll(() => page.section("Session"))
    .toMatch(/Preview FPS\s+[1-9]/);

  await page.click("button", "Stop simulation");

  await expect.poll(() => page.section("Session")).toContain("Stopped");
  expect(await page.section("Session")).toMatch(/Active mode\s+None/);
  expect(await page.section("Simulated signals")).not.toContain("Simulating");
  expect(await page.section("Avatar preview")).not.toContain("SIMULATED");
  expect(await page.count("button", "Start simulation")).toBe(1);
  expect(await disabled(/^Face \+ Upper Body/)).toBe(false);
});

test("keeps the simulation running while moving between sections", async () => {
  await page.click("button", "Start simulation");

  // Settings repeats some of the names, so it comes last before the return.
  for (const [item, heading] of [
    ["Tracking", "Tracking"],
    ["Avatar", "Avatar"],
    ["OBS Output", "OBS Output"],
    ["Settings", "Application settings"],
    ["Studio", "Studio"],
  ]) {
    await page.click("button", item);
    await expect.poll(() => page.text("h1")).toBe(heading);
    const current = await page.on("button", item, function () {
      return this.getAttribute("aria-current");
    });
    expect(current).toBe("page");
    expect(await page.count("button", "Stop simulation")).toBe(1);
  }

  expect(await page.section("Session")).toContain("Simulating");
});

test("applies the chosen tracking mode to the simulation", async () => {
  await page.click("button", /^Face \+ Upper Body/);
  await page.click("button", "Start simulation");

  await expect
    .poll(() => page.section("Session"))
    .toMatch(/Active mode\s+Face \+ Upper Body/);
  expect(await page.section("Simulated signals")).toMatch(/Arms\s+Simulating/);
});

test("switches the whole interface to the chosen language", async () => {
  await page.click("button", "Settings");
  await expect.poll(() => page.count("combobox", "Language")).toBe(1);
  await page.select("Language", "日本語");

  await expect.poll(() => page.text("h1")).toBe("アプリ設定");
  await page.click("button", "スタジオ");
  await expect.poll(() => page.count("button", "シミュレーション開始")).toBe(1);
  expect(await page.section("セッション")).toContain("停止中");
});

test("explains an invalid camera size and keeps the text until it is fixed", async () => {
  const error = "Enter a whole number from 1 to 7680.";
  const width = () =>
    page.on("textbox", "Requested width", function () {
      return { value: this.value, invalid: this.ariaInvalid };
    });

  await page.click("button", "Settings");
  await page.click("button", "Camera");
  await page.fill("Requested width", "0");
  await expect.poll(() => page.section("Camera")).toContain(error);
  expect(await width()).toEqual({ value: "0", invalid: "true" });

  await page.click("button", "General");
  await page.click("button", "Camera");
  await expect.poll(width).toEqual({ value: "0", invalid: "true" });

  await page.fill("Requested width", "1280");
  await expect.poll(width).toEqual({ value: "1280", invalid: "false" });
  expect(await page.section("Camera")).not.toContain(error);
});
