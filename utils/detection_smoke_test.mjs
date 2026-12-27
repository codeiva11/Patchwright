import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import fs from "node:fs";

let chromium;
if (fs.existsSync(new URL("../playwright/packages/patchwright-core/index.mjs", import.meta.url))) {
  ({ chromium } = await import("../playwright/packages/patchwright-core/index.mjs"));
} else if (fs.existsSync(new URL("../playwright/packages/playwright-core/index.mjs", import.meta.url))) {
  ({ chromium } = await import("../playwright/packages/playwright-core/index.mjs"));
} else {
  try {
    ({ chromium } = await import("patchwright"));
  } catch {
    ({ chromium } = await import("patchwright"));
  }
}

const pageHtml = `<!doctype html>
<button id="click">click</button>
<input id="field">
<iframe src="/frame"></iframe>
<script>
  window.clicks = 0;
  document.querySelector('#click').addEventListener('click', () => ++window.clicks);
</script>`;

const frameHtml = "<!doctype html><p>frame</p>";

function evaluateInMainWorld(target, pageFunction, argument) {
  // The fourth argument is kept explicit for clarity; the default is already
  // the main world (Playwright-compatible).
  return target.evaluate(pageFunction, argument, undefined, false);
}

function detectLeaks() {
  const knownPlaywrightGlobals = [
    "__pwInitScripts",
    "__playwright__binding__",
    "__playwright__binding__controller__",
  ];
  const globals = Object.getOwnPropertyNames(globalThis).filter(
    (name) =>
      knownPlaywrightGlobals.includes(name) ||
      /^__(?:pw|playwright)/i.test(name),
  );

  return { webdriver: navigator.webdriver, globals };
}

async function detectIdentity() {
  const highEntropy = navigator.userAgentData
    ? await navigator.userAgentData.getHighEntropyValues(["brands", "fullVersionList"])
    : null;
  return {
    userAgent: navigator.userAgent,
    brands: highEntropy?.brands ?? [],
    fullVersionList: highEntropy?.fullVersionList ?? [],
  };
}

async function detectBindingWrapper() {
  const fn = globalThis.userBinding;
  return {
    keys: Object.keys(fn),
    own: Object.getOwnPropertyNames(fn),
    source: Function.prototype.toString.call(fn),
  };
}

async function detectRuntimeSerialization() {
  let stackReads = 0;
  const error = new Error("patchwright-runtime-smoke");
  Object.defineProperty(error, "stack", {
    get() {
      stackReads++;
      return "";
    },
  });

  console.log(error);
  await new Promise((resolve) => setTimeout(resolve, 50));
  return stackReads;
}

async function assertUndetected(target, label) {
  const { webdriver, globals } = await evaluateInMainWorld(target, detectLeaks);
  assert.equal(webdriver, false, `${label}: navigator.webdriver is not false`);
  assert.deepEqual(
    globals,
    [],
    `${label}: Playwright globals leaked: ${globals.join(", ")}`,
  );

  const identity = await evaluateInMainWorld(target, detectIdentity);
  assert(!identity.userAgent.includes("HeadlessChrome"), `${label}: HeadlessChrome in UA`);
  assert(identity.brands.length > 0, `${label}: Client Hints brands are empty`);
  assert(identity.fullVersionList.length > 0, `${label}: Client Hints full version list is empty`);

  const stackReads = await evaluateInMainWorld(
    target,
    detectRuntimeSerialization,
  );
  assert.equal(
    stackReads,
    0,
    `${label}: Runtime/Console serialization read Error.stack ${stackReads} time(s)`,
  );
}

async function startTestServer() {
  const server = http.createServer((request, response) => {
    response.setHeader("content-type", "text/html");
    response.end(request.url === "/frame" ? frameHtml : pageHtml);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  const address = server.address();
  assert(address && typeof address === "object");
  return { server, origin: `http://127.0.0.1:${address.port}` };
}

async function main() {
  const { server, origin } = await startTestServer();
  const userDataDir = await mkdtemp(
    path.join(os.tmpdir(), "patchwright-detection-"),
  );
  let context;

  try {
    context = await chromium.launchPersistentContext(userDataDir, {
      channel: "chrome",
      headless: false,
      viewport: null,
    });

    const page = context.pages()[0] ?? (await context.newPage());
    await page.goto(origin);
    await assertUndetected(page, "initial page");

    // libraryNames trap (rebrowser-bot-detector, 2026-12-27): plant getters
    // and listeners on Playwright's fixed page names, then trigger the same
    // actions the detector asks for (fill + evaluate). Any lookup, creation
    // or event under those names is a leak.
    await evaluateInMainWorld(page, () => {
      globalThis.__libraryNameHits = [];
      const lookedUp = ["__pwClock", "__playwright__binding__", "__playwright__binding__controller__"];
      for (const name of lookedUp) {
        if (name in window) {
          globalThis.__libraryNameHits.push(name + ":present");
          continue;
        }
        Object.defineProperty(window, name, {
          configurable: true,
          get() { globalThis.__libraryNameHits.push(name + ":get"); },
          set() { globalThis.__libraryNameHits.push(name + ":set"); },
        });
      }
      for (const name of ["__playwright_mark_target__", "__playwright_unmark_target__", "__playwright_reset_targets__", "__playwright_global_listeners_check__"])
        window.addEventListener(name, () => globalThis.__libraryNameHits.push(name + ":event"), true);
    });
    await page.fill("#field", "probe");
    await page.evaluate(() => document.getElementById("field"));
    assert.deepEqual(
      await evaluateInMainWorld(page, () => globalThis.__libraryNameHits),
      [],
      "libraryNames leak: fixed Playwright names were touched in the page",
    );

    await page.locator("#click").click();
    assert.equal(await evaluateInMainWorld(page, () => globalThis.clicks), 1);
    await context.addInitScript(() => {
      globalThis.userInitScript = true;
    });
    await context.exposeFunction("userBinding", () => 42);
    await page.reload();
    assert.equal(
      await evaluateInMainWorld(page, () => globalThis.userInitScript),
      true,
    );
    assert.equal(
      await evaluateInMainWorld(page, () => globalThis.userBinding()),
      42,
    );
    const binding = await evaluateInMainWorld(page, detectBindingWrapper);
    assert.deepEqual(binding.keys, [], "exposeFunction exposes enumerable state");
    assert(
      binding.source.includes("[native code]") && !binding.source.includes("callbacks"),
      "exposeFunction wrapper source is not native",
    );

    let consoleSeen = false;
    let pageErrorSeen = false;
    page.on("console", (message) => {
      if (message.text() === "pw-console-probe") consoleSeen = true;
    });
    page.on("pageerror", () => {
      pageErrorSeen = true;
    });
    await page.evaluate(() => {
      console.log("pw-console-probe");
      setTimeout(() => { throw new Error("pw-pageerror-probe"); }, 0);
    });
    await page.waitForTimeout(250);
    assert(consoleSeen, "console event did not arrive after listener");
    assert(pageErrorSeen, "pageerror event did not arrive after listener");
    await assertUndetected(page, "automated page");

    const frame = page
      .frames()
      .find((candidate) => candidate !== page.mainFrame());
    assert(frame, "iframe was not created");
    await assertUndetected(frame, "iframe");

    const popupPromise = page.waitForEvent("popup");
    await evaluateInMainWorld(page, (url) => open(url), `${origin}/popup`);
    const popup = await popupPromise;
    await popup.waitForLoadState();
    await assertUndetected(popup, "popup");
  } finally {
    await context?.close();
    server.close();
    await rm(userDataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  }
}

await main();
console.log("Patchwright detection smoke test passed");
