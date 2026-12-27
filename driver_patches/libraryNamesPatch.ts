import type { Project } from "ts-morph";

// ---------------------------------------------------------------------------
// Library-name leak closure (rebrowser-bot-detector `libraryNames`, added
// 2026-12-27): Playwright touches fixed names in the page — it looks up
// window.__pwClock on script execution, creates __playwright__binding__ /
// __playwright__binding__controller__ globals for exposed functions, and
// dispatches __playwright_mark_target__-style events. A page can plant
// getters/listeners on those exact names and detect automation without any
// fingerprinting. Rename every fixed library name to a neutral one, in both
// the server code that references it and the injected code that defines it,
// so the two sides always agree. Names are neutral, not randomized per
// process: several are baked into generated injected sources at build time,
// and a fixed neutral name carries no library identity.
// ---------------------------------------------------------------------------
const RENAMES: Array<[string, string]> = [
	["__playwright__binding__controller__", "__bindingController__"],
	["__playwright__binding__", "__bindingChannel__"],
	["__playwright_snapshotter_global_listeners_check__", "__snapshotGlobalListenersCheck__"],
	["__playwright_global_listeners_check__", "__globalListenersCheck__"],
	["__playwright_mark_target__", "__markTarget__"],
	["__playwright_unmark_target__", "__unmarkTarget__"],
	["__playwright_reset_targets__", "__resetTargets__"],
	["__pwClock", "__clockState"],
	["__pwWebAuthnBinding", "__webAuthnBinding"],
	["__pwWebAuthnInstalled", "__webAuthnInstalled"],
	["__pwWebSocketBinding", "__webSocketBinding"],
	["__pwWebSocketDispatch", "__webSocketDispatch"],
	["__pwTrustedSynthetic", "__trustedSynthetic"],
	["__pw_devtools__", "__devtoolsChannel__"],
	["__pw_recorder", "__recorder"],
	["__pw_refreshOverlay", "__refreshOverlay"],
	["__pw_resume", "__resume"],
	["__pw_bidiInsertText", "__bidiInsertText"],
	["__pw_fn_", "__fn_"],
	["__playwright_utility_world_", "__utility_world_"],
];

const FILES = [
	"packages/playwright-core/src/server/page.ts",
	"packages/playwright-core/src/server/clock.ts",
	"packages/playwright-core/src/server/credentials.ts",
	"packages/playwright-core/src/server/chromium/crDevTools.ts",
	"packages/playwright-core/src/server/chromium/crPage.ts",
	"packages/playwright-core/src/server/recorder.ts",
	"packages/playwright-core/src/server/trace/recorder/snapshotterInjected.ts",
	"packages/playwright-core/src/server/trace/recorder/snapshotter.ts",
	"packages/playwright-core/src/client/clientHelper.ts",
	"packages/injected/src/utilityScript.ts",
	"packages/injected/src/injectedScript.ts",
	"packages/injected/src/recorder/pollingRecorder.ts",
	"packages/injected/src/consoleApi.ts",
	"packages/injected/src/bidiInsertText.ts",
	"packages/injected/src/webAuthn.ts",
	"packages/injected/src/webSocketMock.ts",
	"packages/playwright-core/src/server/dispatchers/webSocketRouteDispatcher.ts",
	"packages/isomorphic/utilityScriptSerializers.ts",
];

export function patchLibraryNames(project: Project) {
	let renamed = 0;
	for (const file of FILES) {
		const sourceFile =
			project.getSourceFile(sf => sf.getFilePath().replace(/\\/g, "/").endsWith(file)) ??
			project.addSourceFileAtPath(file);
		let text = sourceFile.getFullText();
		for (const [from, to] of RENAMES) {
			if (text.includes(from)) {
				renamed += text.split(from).length - 1;
				text = text.split(from).join(to);
			}
		}
		// Snapshotter attribute/Symbol names (__playwright_shadow_root_ etc.)
		// only exist while tracing, but they are the same fixed-name leak.
		if (file.endsWith("snapshotterInjected.ts") || file.endsWith("snapshotter.ts"))
			text = text.split("__playwright_").join("__snapshot_");
		sourceFile.replaceWithText(text);
	}
	if (renamed === 0)
		throw new Error("libraryNames patch renamed nothing — upstream names changed, update RENAMES");
}
