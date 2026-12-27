import { type Project, SyntaxKind } from "ts-morph";
import { assertDefined, replaceRequired } from "./utils.ts";

// ------------------------
// server/browserType.ts
// ------------------------
export function patchBrowserType(project: Project) {
	// Add source file to the project
	const browserTypeSourceFile = project.addSourceFileAtPath("packages/playwright-core/src/server/browserType.ts");

	// -- Neutral temporary profile / artifacts naming --
	// Temporary profiles named "playwright_...dev_profile-" and "playwright-artifacts-" can
	// leak the automation stack (e.g. when a download reveals its origin path). Use neutral,
	// Playwright-free prefixes instead.
	{
		let sourceText = browserTypeSourceFile.getFullText();
		sourceText = replaceRequired(
			sourceText,
			"'playwright-artifacts-'",
			"'pw-artifacts-'",
			"browserType.ts artifacts prefix",
		);
		sourceText = replaceRequired(
			sourceText,
			"`playwright_${this._name}dev_profile-`",
			"`pw_${this._name}_profile-`",
			"browserType.ts temp profile prefix",
		);
		browserTypeSourceFile.replaceWithText(sourceText);
	}

	// -- executablePath() API: never point at the bundled Chrome-for-Testing registry --
	const browserTypeClass = browserTypeSourceFile.getClassOrThrow("BrowserType");
	const executablePathMethod = browserTypeClass.getMethodOrThrow("executablePath");
	executablePathMethod.setBodyText(`
		// Patchwright: resolve an official system browser instead of the bundled
		// Chrome-for-Testing registry binary. Opt out with PATCHWRIGHT_SYSTEM_BROWSER=0.
		if (process.env.PATCHWRIGHT_SYSTEM_BROWSER === '0')
			return '';
		for (const candidate of patchwrightSystemBrowserCandidates()) {
			if (fs.existsSync(candidate))
				return candidate;
		}
		return '';
	`);

	// -- resolveExecutablePath: managed binary / official system browser auto-load; NEVER bundled Chrome-for-Testing --
	const resolveExecutablePathMethod = browserTypeClass.getMethodOrThrow("resolveExecutablePath");
	resolveExecutablePathMethod.setBodyText(`
		const { executablePath } = options;
		if (executablePath) {
			if (!(await existsAsync(executablePath)))
				throw new Error(\`Failed to launch \${this._name} because executable doesn't exist at \${executablePath}\`);
			return executablePath;
		}
		// Patchwright: auto-load a managed (patched) browser binary first.
		// PATCHWRIGHT_BINARY / PATCHWRIGHT_EXECUTABLE_PATH point at a patched build or a
		// system browser; the conventional ~/.patchwright location is checked automatically.
		for (const candidate of [process.env.PATCHWRIGHT_BINARY, process.env.PATCHWRIGHT_EXECUTABLE_PATH, patchwrightDefaultBinaryPath()]) {
			if (candidate && await existsAsync(candidate))
				return candidate;
		}
		if (this._name === 'chromium') {
			// Official channel options (chrome, msedge, brave, ...) resolve through the
			// registry, which locates the system-installed browser (no download involved).
			if (options.channel && options.channel !== 'chromium')
				return undefined;
			// Patchwright: auto-find a pre-installed system browser so no bundled
			// browser download is needed. Order: Google Chrome -> Brave -> Chromium
			// -> Vivaldi -> Opera, across Windows / Linux / macOS (well-known install
			// paths, PATH lookup, and the Windows App Paths registry). The scanned
			// paths match whatever architecture (x64 / x86 / arm64) is installed.
			// Opt out with PATCHWRIGHT_SYSTEM_BROWSER=0 to use the bundled registry
			// browser instead; only when no system browser exists does the bundled
			// download path (auto-install) apply.
			if (process.env.PATCHWRIGHT_SYSTEM_BROWSER === '0')
				return undefined;
			for (const candidate of patchwrightSystemBrowserCandidates()) {
				if (await existsAsync(candidate))
					return candidate;
			}
			throw new Error('Patchwright: no system browser found (Google Chrome, Brave, Chromium, Vivaldi or Opera). Install one of these browsers, point PATCHWRIGHT_BINARY at a browser executable, or set PATCHWRIGHT_SYSTEM_BROWSER=0 to use the bundled browser.');
		}
		return undefined;
	`);

	// -- prepareUserDataDir call site: seed Brave shields prefs into fresh temp profiles --
	const prepareToLaunchMethod = browserTypeClass.getMethodOrThrow("_prepareToLaunch");
	const resolveCallStatement = assertDefined(
		prepareToLaunchMethod
			.getDescendantsOfKind(SyntaxKind.VariableStatement)
			.find(statement => statement.getText().includes("await this.resolveExecutablePath(options)")),
		"resolveExecutablePath call in _prepareToLaunch",
	);
	const resolveCallBlock = resolveCallStatement.getParentIfKindOrThrow(SyntaxKind.Block);
	resolveCallBlock.insertStatements(
		resolveCallBlock.getStatements().indexOf(resolveCallStatement) + 1,
		`
			// Patchwright: keep the resolved path on the launch options so
			// BrowserOptions and every stealth check see the same executable.
			if (customExecutablePath)
				(options as any).customExecutablePath = customExecutablePath;
			// Patchwright: Microsoft Edge is not supported. Edge sessions are rejected
			// by anti-bot managed-challenge scoring and are never branded or spoofed.
			const requestedChannelPw = String((options as any).channel || '');
			if (requestedChannelPw.startsWith('msedge'))
				throw new Error(\`Patchwright: channel "\${requestedChannelPw}" is not supported. Microsoft Edge is rejected by anti-bot scoring; use Google Chrome, Brave, Vivaldi, Opera or chromium-system instead.\`);
		`,
	);
	const prepareUserDataDirStatement = assertDefined(
		prepareToLaunchMethod
			.getDescendantsOfKind(SyntaxKind.ExpressionStatement)
			.find(statement => statement.getText().includes("this.prepareUserDataDir(options, userDataDir)")),
		"prepareUserDataDir call in _prepareToLaunch",
	);
	const prepareBlock = prepareUserDataDirStatement.getParentIfKindOrThrow(SyntaxKind.Block);
	prepareBlock.insertStatements(
		prepareBlock.getStatements().indexOf(prepareUserDataDirStatement) + 1,
		`
			// Patchwright: Brave seeds shields fingerprinting farbling on every fresh temp
			// profile, which breaks canvas/audio exactness and randomizes
			// hardwareConcurrency/deviceMemory (detected as noise/masking by fingerprint
			// checkers like pixelscan's C14). Seed the profile's Preferences with
			// fingerprinting + HTTPS-upgrade shields disabled (Brave shields v2
			// content-settings format) before the browser process starts. Opt out with
			// PATCHWRIGHT_BRAVE_FARBLING=0.
			if (process.env.PATCHWRIGHT_BRAVE_FARBLING !== '0') {
				try {
					const braveEngine = (options.channel || '').startsWith('brave') || /brave/i.test(options.executablePath || options.customExecutablePath || '');
					if (braveEngine) {
						const fsPw = require('fs');
						const pathPw = require('path');
						const lastModified = String(Date.now() * 1000 + 11644473600000000);
						const defaultDir = pathPw.join(userDataDir, 'Default');
						fsPw.mkdirSync(defaultDir, { recursive: true });
						const prefsPath = pathPw.join(defaultDir, 'Preferences');
						let prefsPw = {};
						try { prefsPw = JSON.parse(fsPw.readFileSync(prefsPath, 'utf8')); } catch { }
						prefsPw.profile = prefsPw.profile || {};
						prefsPw.profile.content_settings = prefsPw.profile.content_settings || {};
						prefsPw.profile.content_settings.exceptions = prefsPw.profile.content_settings.exceptions || {};
						const exceptionsPw = prefsPw.profile.content_settings.exceptions;
						const globalPattern = 'https://*,*';
						const pwEntry = (setting: number) => ({ setting, last_modified: lastModified });
						exceptionsPw.fingerprintingV2 = { [globalPattern]: pwEntry(1) }; // 1 = disabled
						exceptionsPw.httpsUpgrades = { [globalPattern]: pwEntry(1) }; // disabled
						fsPw.writeFileSync(prefsPath, JSON.stringify(prefsPw));
					}
				} catch { }
			}
		`,
	);

	// -- module-level helpers --
	browserTypeSourceFile.addStatements(`
		// Patchwright: conventional location for a managed (patched) browser binary.
		function patchwrightDefaultBinaryPath(): string {
			const binaryName = process.platform === 'win32' ? 'patchwright-chromium.exe' : 'patchwright-chromium';
			return path.join(os.homedir(), '.patchwright', binaryName);
		}

		// Patchwright: system browser candidates in priority order
		// (Chrome -> Brave -> Chromium -> Vivaldi -> Opera) for Windows, Linux and
		// macOS: well-known install paths first, then a PATH lookup (which/where
		// equivalent), then the Windows App Paths registry. Microsoft Edge is
		// excluded and explicitly rejected: Cloudflare's managed-challenge scoring
		// rejects Edge sessions (headless or not), making WAF tests unpassable.
		// channel: 'msedge*' throws a clear error; an Edge binary passed via
		// executablePath keeps its fully native identity (no spoofing).
		// The paths are arch-agnostic: whatever binary is installed on the machine
		// (x64, x86 or arm64) is the one that gets launched.
		function patchwrightSystemBrowserCandidates(): string[] {
			const candidates: string[] = [];
			const home = os.homedir();
			if (process.platform === 'win32') {
				const pf = process.env['ProgramFiles'] || 'C:\\Program Files';
				const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
				const lad = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
				candidates.push(
					path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
					path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
					path.join(lad, 'Google', 'Chrome', 'Application', 'chrome.exe'),
					path.join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
					path.join(pf86, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
					path.join(lad, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
					path.join(pf, 'Chromium', 'Application', 'chrome.exe'),
					path.join(lad, 'Chromium', 'Application', 'chrome.exe'),
					path.join(pf, 'Vivaldi', 'Application', 'vivaldi.exe'),
					path.join(lad, 'Vivaldi', 'Application', 'vivaldi.exe'),
					path.join(lad, 'Programs', 'Opera', 'opera.exe'),
					path.join(pf, 'Opera', 'opera.exe'),
				);
				// Windows App Paths registry: catches non-default install locations.
				try {
					const { execFileSync } = require('child_process');
					for (const exe of ['chrome.exe', 'brave.exe', 'vivaldi.exe', 'opera.exe']) {
						for (const hive of ['HKLM', 'HKCU']) {
							try {
								const out = execFileSync('reg', ['query', hive + '\\\\SOFTWARE\\\\Microsoft\\\\Windows\\\\CurrentVersion\\\\App Paths\\\\' + exe, '/ve'], { encoding: 'utf8', timeout: 3000, windowsHide: true });
								const match = out.match(/REG_SZ\\s+(.+\\.exe)/i);
								if (match)
									candidates.push(match[1].trim().replace(/^"|"$/g, ''));
							} catch { }
						}
					}
				} catch { }
			} else if (process.platform === 'darwin') {
				candidates.push(
					'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
					path.join(home, 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
					'/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
					path.join(home, 'Applications/Brave Browser.app/Contents/MacOS/Brave Browser'),
					'/Applications/Chromium.app/Contents/MacOS/Chromium',
					path.join(home, 'Applications/Chromium.app/Contents/MacOS/Chromium'),
					'/Applications/Vivaldi.app/Contents/MacOS/Vivaldi',
					path.join(home, 'Applications/Vivaldi.app/Contents/MacOS/Vivaldi'),
					'/Applications/Opera.app/Contents/MacOS/Opera',
					path.join(home, 'Applications/Opera.app/Contents/MacOS/Opera'),
				);
			} else {
				candidates.push(
					'/usr/bin/google-chrome-stable', '/usr/bin/google-chrome', '/opt/google/chrome/chrome',
					'/usr/bin/brave-browser', '/usr/bin/brave', '/opt/brave.com/brave/brave-browser', '/opt/brave.com/brave/brave', '/snap/bin/brave',
					'/usr/bin/chromium-browser', '/usr/bin/chromium', '/usr/bin/chrome', '/snap/bin/chromium',
					'/usr/bin/vivaldi-stable', '/usr/bin/vivaldi', '/opt/vivaldi/vivaldi',
					'/usr/bin/opera', '/opt/opera/opera', '/snap/bin/opera',
				);
			}
			// PATH lookup (which/where equivalent) for non-standard installs.
			const pathNames = process.platform === 'win32'
				? ['chrome.exe', 'brave.exe', 'chromium.exe', 'vivaldi.exe', 'opera.exe']
				: ['google-chrome-stable', 'google-chrome', 'brave-browser', 'brave', 'chromium-browser', 'chromium', 'vivaldi-stable', 'vivaldi', 'opera'];
			for (const dir of (process.env.PATH || '').split(path.delimiter)) {
				if (!dir)
					continue;
				for (const name of pathNames)
					candidates.push(path.join(dir, name));
			}
			return [...new Set(candidates)];
		}

		// Patchwright: verify a downloaded macOS app bundle before copying it.
		// Never copy an unsigned or Gatekeeper-rejected browser into /Applications.
		async function patchwrightVerifyMacApp(appPath: string): Promise<boolean> {
			const codesign = await patchwrightRunCommand('codesign', ['--verify', '--deep', '--strict', appPath], 30000);
			if (!codesign.ok)
				return false;
			const gatekeeper = await patchwrightRunCommand('spctl', ['--assess', '--type', 'execute', '--verbose', appPath], 30000);
			return gatekeeper.ok;
		}
	`);

	// Propagate the auto-resolved executable into BrowserOptions. This textual
	// edit runs last because replaceWithText invalidates earlier class nodes.
	let finalText = browserTypeSourceFile.getFullText();
	finalText = replaceRequired(
		finalText,
		"customExecutablePath: options.executablePath,",
		"customExecutablePath: options.executablePath || (options as any).customExecutablePath,",
		"browserType.ts customExecutablePath propagation",
	);
	browserTypeSourceFile.replaceWithText(finalText);
}
