// Static regression test for Patchwright's default-on behaviour:
// 1. System-browser auto-find order Chrome -> Brave -> Chromium -> Vivaldi ->
//    Opera, with PATH + Windows App Paths registry lookup and an opt-out.
// 2. Fingerprint alignment on by default (real-machine profile, notifications
//    permission alignment), PATCHWRIGHT_FINGERPRINT=0 opts out.
// 3. Egress geo alignment on by default for proxied contexts, cached probe,
//    locale not overridden by default, explicit opt-outs preserved.
// These assert on the patch sources that generate the driver/client code, so
// they run without a built browser.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = rel => fs.readFileSync(path.join(root, rel), "utf8");

const browserType = read("driver_patches/browserTypePatch.ts");
const order = ["google-chrome-stable", "brave-browser", "chromium-browser", "vivaldi-stable", "'/usr/bin/opera'"];
const positions = order.map(token => browserType.indexOf(token));
assert.ok(positions.every(pos => pos >= 0), `missing candidate token: ${order[positions.findIndex(pos => pos < 0)]}`);
assert.deepEqual([...positions].sort((a, b) => a - b), positions, "linux candidate order must be Chrome -> Brave -> Chromium -> Vivaldi -> Opera");
for (const token of ["PATCHWRIGHT_SYSTEM_BROWSER === '0'", "App Paths", "process.env.PATH", "Vivaldi", "Opera"])
  assert.ok(browserType.includes(token), `browserTypePatch missing ${token}`);

const autoInstall = read("driver_patches/autoInstallPatch.ts");
assert.ok(
  autoInstall.includes("no system browser found (Google Chrome, Brave, Chromium, Vivaldi or Opera)"),
  "autoInstall throw text must match browserTypePatch exactly",
);

const fingerprint = read("driver_patches/fingerprintPatch.ts");
assert.ok(fingerprint.includes("PATCHWRIGHT_FINGERPRINT !== '0'"), "fingerprint alignment must be default-on with =0 opt-out");
assert.ok(fingerprint.includes("alignNotifications: true"), "default fingerprint cfg must align notifications permission");

const geo = read("patchwright-nodejs/client_patches/geoAlignPatch.ts");
assert.equal((geo.match(/PATCHWRIGHT_GEO_ALIGN !== '0' && !!\(/g) || []).length, 3, "geo alignment must default on for proxied contexts at all three entry points");
assert.ok(geo.includes("patchwrightGeoCache"), "geo probe result must be cached per process");
assert.ok(geo.includes("PATCHWRIGHT_GEO_LOCALE === '1'"), "locale override must stay opt-in (worker consistency)");

const libraryNames = read("driver_patches/libraryNamesPatch.ts");
for (const name of ["__pwClock", "__playwright__binding__", "__playwright__binding__controller__", "__playwright_mark_target__", "__playwright_reset_targets__", "__playwright_global_listeners_check__"])
  assert.ok(libraryNames.includes(name), `libraryNamesPatch must rename ${name}`);
assert.ok(read("patchwright_driver_patch.ts").includes("patchLibraryNames(project)"), "libraryNames patch must run in the pipeline");
assert.ok(!read("driver_patches/clockPatch.ts").includes("__pwClock"), "clockPatch must use the renamed clock global");
assert.ok(read("utils/detection_smoke_test.mjs").includes("__libraryNameHits"), "detection smoke test must trap library names");

console.log("defaults_static_test: all assertions passed");
