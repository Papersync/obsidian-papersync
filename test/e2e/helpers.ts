import * as fs from 'fs';
import * as path from 'path';

// Shared helpers for the folder-backend E2E specs. Kept out of the *.e2e.ts glob
// so wdio does not treat it as a spec. Each dedicated spec owns one concern and
// reuses these so the setup stays DRY.

export const MINIMAL_JPEG = Buffer.from([
	0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0x01,
	0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xFF, 0xD9,
]);

// ---------------------------------------------------------------------------
// Settings-window handling.
//
// Obsidian 1.13 moved Settings out of the main-window modal into a dedicated
// window (a separate webContents, so a separate WebDriver window handle whose
// document is about:blank and has NO `window.app`). Every DOM assertion against
// the settings UI must therefore run in whichever window actually hosts it,
// while everything that touches `window.app` (plugin state, commands) must run
// in the main window. With Obsidian's "Open settings in a new window" turned
// off, Settings stay in a main-window modal instead; these helpers handle both.
// ---------------------------------------------------------------------------

// The main window is the one that loaded Obsidian itself; the settings window
// is about:blank. URL is the discriminator that needs no title parsing.
export async function switchToMainWindow(): Promise<void> {
	try {
		if ((await browser.getUrl()).startsWith('app://obsidian.md')) { return; }
	} catch { /* current window just closed; fall through to the scan */ }
	for (const handle of await browser.getWindowHandles()) {
		try {
			await browser.switchToWindow(handle);
			if ((await browser.getUrl()).startsWith('app://obsidian.md')) { return; }
		} catch { /* window closed between listing and switching */ }
	}
	throw new Error('main Obsidian window not found');
}

async function findSettingsWindow(): Promise<string | null> {
	for (const handle of await browser.getWindowHandles()) {
		try {
			await browser.switchToWindow(handle);
			if ((await browser.getTitle()).startsWith('Settings')) { return handle; }
		} catch { /* window closed between listing and switching */ }
	}
	return null;
}

// Leave the driver focused on whichever window hosts the settings UI: the
// dedicated settings window, or the main window when Settings open as a modal.
// Returns
// whether a settings UI is actually open.
export async function focusSettingsUI(): Promise<boolean> {
	if (await findSettingsWindow()) { return true; }
	await switchToMainWindow();
	return browser.execute(() => !!document.querySelector('.mod-settings'));
}

// Every spec opens Settings through this helper. Do not call the command from a
// plain synchronous browser.execute: with WebdriverIO 10 on macOS, the plugin's
// `await setting.open()` continuation then never runs on the first open of the
// settings window, so openTabById is skipped and Settings stay on the General tab.
// executeObsidianCommand runs inside an async script, where it does run.
export async function openPluginSettings(): Promise<void> {
	await switchToMainWindow();
	await browser.executeObsidianCommand('papersync:open-settings');
	await browser.waitUntil(() => focusSettingsUI(), {
		timeout: 5000,
		interval: 200,
		timeoutMsg: 'settings UI never appeared',
	});
	// Another app that comes to the front takes the focus from the window: that counts as
	// leaving the field, and a field left later says nothing. Here the page keeps the focus,
	// whatever else happens on this computer.
	await browser.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
	// Let the plugin tab finish painting: the template row is always rendered, and
	// its preview is filled asynchronously, last.
	try {
		await browser.waitUntil(
			() => browser.execute(() => {
				const preview = document.querySelector('.papersync-template-preview');
				return !!document.querySelector('.papersync-template-editor') && !!preview && preview.childElementCount > 0;
			}),
			{ timeout: 10_000, interval: 100, timeoutMsg: 'the Papersync settings tab never finished painting' }
		);
	} catch (err) {
		// Say what WAS on screen, so a red names the state instead of only the wait.
		const seen = await browser.execute(() => ({
			title: document.title,
			tab: document.querySelector('.vertical-tab-nav-item.is-active')?.textContent ?? null,
			rows: document.querySelectorAll('.papersync-template-row').length,
			editors: document.querySelectorAll('.papersync-template-editor').length,
			previews: Array.from(document.querySelectorAll('.papersync-template-preview')).map((p) => p.childElementCount),
			settingNames: Array.from(document.querySelectorAll('.setting-item-name')).map((n) => n.textContent ?? '').slice(0, 12),
		})).catch((e: unknown) => ({ unreadable: String(e) }));
		throw new Error(`${(err as Error).message}; on screen: ${JSON.stringify(seen)}`);
	}
}

// Right after the settings window opened, Electron 28 can drop the first keys the
// driver sends: no input event reaches the page. Type until the field holds the text.
export async function typeInto(selector: string, value: string): Promise<void> {
	await browser.waitUntil(async () => {
		// Selected and typed over, as a user does it. WebDriver's own "clear" would leave
		// the field in between, which counts as a finished edit.
		await browser.execute((s: string) => {
			const field = document.querySelector<HTMLInputElement>(s);
			field?.focus();
			field?.select();
		}, selector);
		const input = await browser.$(selector);
		await input.addValue(value);
		return (await input.getValue()) === value;
	}, { timeout: 5000, interval: 200, timeoutMsg: `"${value}" never arrived in ${selector}` });
}

// Leave a settings field the way a user does, by clicking elsewhere (its row's
// label). A WebDriver Tab key does not move focus on the Electron 28 row, so it
// cannot stand in for leaving the field.
// `name` is a setting's visible name, or a CSS selector for its row (starting with '.').
export async function leaveField(name: string): Promise<void> {
	const row = name.startsWith('.') ? browser.$(name) : browser.$(`.setting-item*=${name}`);
	await (await row.$('.setting-item-name')).click();
	await browser.waitUntil(async () => browser.execute(() => document.activeElement?.matches('input, textarea') !== true), {
		timeout: 3000, interval: 100, timeoutMsg: `focus never left the ${name} field`,
	});
}

// Close Settings if a failed test left them open, so one red stays one red
// instead of failing every later test that opens Settings (2026-11-10, master
// e2e: one paint timeout became six failures in drive-oauth-sync).
export async function closeSettingsIfOpen(): Promise<void> {
	if (await focusSettingsUI()) {
		await closeSettings();
	}
	await switchToMainWindow();
}

// Names of the settings rows the user can see in the current window (call after
// focusSettingsUI()). Hidden rows stay in the DOM (Obsidian renders every
// definition and toggles visibility), so they are filtered out here.
export async function visibleSettingNames(): Promise<string[]> {
	return browser.execute(() => Array.from(document.querySelectorAll('.setting-item'))
		.filter((el) => (el as HTMLElement).offsetParent !== null)
		.map((el) => el.querySelector('.setting-item-name')?.textContent?.trim() ?? '')
		.filter((name) => name !== ''));
}

export async function closeSettings(): Promise<void> {
	// Close through the app API from the MAIN window, never by pressing Escape
	// while focused on the settings window: if the driver's current window is
	// the one being closed, wdio sees its handle vanish and tears the whole
	// session down ("All window handles were removed").
	//
	// The close runs inside the script, not on a timer. Deferring it (so the
	// script's reply goes out before the window starts tearing down) made the
	// teardown overlap the next command, the handle-list poll below, and on the
	// Electron 28 floor chromedriver then crashed outright (ECONNREFUSED from
	// then on), every time, in template.e2e's first afterEach (2026-11-10).
	// Known residual: once, on Obsidian 1.15.0 (macOS), this executeScript did not
	// return until the session was deleted 15 min 40 s later (settings.e2e
	// afterEach, 2026-11-09); not reproduced in the runs since.
	const settingsHandle = await findSettingsWindow();
	await switchToMainWindow();
	await browser.execute(() => {
		const setting = (window as unknown as { app?: { setting?: { close?: () => void } } }).app?.setting;
		setting?.close?.();
	});
	if (settingsHandle) {
		// 1.13+: wait for the dedicated window to actually go away, polling the
		// handle list only — no switching to a window that is mid-teardown.
		await browser.waitUntil(
			async () => !(await browser.getWindowHandles()).includes(settingsHandle),
			{ timeout: 5000, interval: 200, timeoutMsg: 'settings window never closed' }
		);
	} else {
		// Modal: wait for it to leave the DOM instead of guessing a duration.
		await browser.waitUntil(
			async () => browser.execute(() => !document.querySelector('.mod-settings')),
			{ timeout: 5000, interval: 100, timeoutMsg: 'settings modal never closed' }
		);
	}
	await switchToMainWindow();
}

// A clean vault opens Settings on its own half a second after load. A notice shows
// in the window that is active, so a spec that reads notices waits for that window
// and closes it first; closing too early leaves it to open mid-test.
export async function closeFirstRunSettings(): Promise<void> {
	await browser.waitUntil(() => focusSettingsUI(), { timeout: 10_000, interval: 100, timeoutMsg: 'the first-run Settings never opened' });
	await closeSettings();
}

// Find a button by exact label in the CURRENT window and click it, waiting for
// it to exist first: on 1.13+ a freshly opened settings window paints its tab
// content asynchronously, so a one-shot querySelector right after open races
// the render and fails deterministically under load.
export async function clickButtonWhenPresent(label: string, timeoutMs = 5000): Promise<void> {
	await browser.waitUntil(
		() => browser.execute((l: string) => {
			const btn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent === l);
			if (btn) { btn.click(); return true; }
			return false;
		}, label),
		{ timeout: timeoutMs, interval: 200, timeoutMsg: `"${label}" button never appeared in the settings UI` }
	);
}

// The plugin is keyed in app.plugins by its manifest id. Resolve id-agnostically
// so a future rename does not silently break every spec's setup.
// (Like every helper below that touches window.app, this pins itself to the
// main window first — the 1.13+ settings window is an app-less about:blank.)
export async function waitForPlugin(): Promise<void> {
	await switchToMainWindow();
	await browser.waitUntil(
		async () => browser.execute(() => {
			const ps = (window as unknown as { app?: { plugins?: { plugins?: Record<string, unknown> } } }).app?.plugins?.plugins;
			return !!(ps && (ps['papersync'] || ps['obsidian-papersync']));
		}),
		{ timeout: 20000, interval: 500, timeoutMsg: 'PaperSync plugin never loaded' }
	);
}

export async function vaultBasePath(): Promise<string> {
	await switchToMainWindow();
	const p = await browser.execute(() => {
		const app = (window as unknown as { app: { vault: { adapter: { getBasePath: () => string } } } }).app;
		return app.vault.adapter.getBasePath();
	});
	if (!p) { throw new Error('Could not determine vault path'); }
	return p;
}

// Turn Papersync off and drop what it keeps on this computer, as on a computer that
// never ran it (or only ran a version that kept everything in data.json).
export async function forgetConnection(): Promise<void> {
	await switchToMainWindow();
	await browser.execute(async () => {
		const app = (window as unknown as { app: {
			plugins: { disablePlugin: (id: string) => Promise<void> };
			saveLocalStorage: (key: string, value: unknown) => void;
		} }).app;
		await app.plugins.disablePlugin('papersync');
		app.saveLocalStorage('papersync-connection', null);
		for (const key of ['papersync-welcomed', 'papersync-template-draft']) {app.saveLocalStorage(key, null);}
	});
}

export interface FolderBackendConfig {
	folderPath: string;
	// The Custom folder (Save scans to = Custom folder and file, File name
	// YYYY-MM-DD), so every scan lands in <targetFolder>/<YYYY-MM-DD>.md.
	targetFolder?: string;
	attachmentsFolder?: string;
	downloadImages?: boolean;
}

export async function configureFolderBackend(cfg: FolderBackendConfig): Promise<void> {
	await waitForPlugin();
	await browser.execute(async (c: FolderBackendConfig) => {
		const ps = (window as unknown as { app: { plugins: { plugins: Record<string, {
			settings: Record<string, unknown>;
			saveSettings: () => Promise<void>;
			startSync: () => Promise<void>;
		}> } } }).app.plugins.plugins;
		const plugin = ps['papersync'] || ps['obsidian-papersync'];
		if (!plugin) { throw new Error('PaperSync plugin not loaded'); }
		plugin.settings.backendType = 'folder';
		plugin.settings.folderPath = c.folderPath;
		plugin.settings.folderType = 'custom';
		plugin.settings.saveTo = 'custom';
		plugin.settings.customFolder = c.targetFolder ?? 'EdgeTest';
		plugin.settings.customFileName = 'YYYY-MM-DD';
		plugin.settings.attachmentsFolder = c.attachmentsFolder ?? 'EdgeTest/attachments';
		plugin.settings.downloadImages = c.downloadImages ?? true;
		plugin.settings.setupComplete = true;
		plugin.settings.lastSyncTimestamp = '';
		await plugin.saveSettings();
		await plugin.startSync();
	}, cfg);
	await waitForSyncIdle();
}

export function writeScan(dir: string, id: string, scan: Record<string, unknown>, image = true): void {
	fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(scan, null, 2));
	if (image) { fs.writeFileSync(path.join(dir, `${id}.jpg`), MINIMAL_JPEG); }
}

// Fire the plugin's sync-now command with NO settle pauses — callers own their own
// readiness waits (e.g. waitUntil on a fake server's recorded requests). Resolved by
// suffix so it works regardless of the plugin's manifest-id prefix (papersync vs
// obsidian-papersync).
export async function triggerSyncNow(): Promise<void> {
	await switchToMainWindow();
	await browser.execute(() => {
		const app = (window as unknown as { app: { commands: {
			commands: Record<string, unknown>;
			executeCommandById: (id: string) => void;
		} } }).app;
		const id = Object.keys(app.commands.commands).find((k) => k.endsWith(':sync-now'));
		if (id) { app.commands.executeCommandById(id); }
	});
}

// Runs one Sync now and returns once the engine is idle: the pass itself, any
// background pass (the watcher's) it overlapped, and the extra pass the engine
// queues for a discovery that arrived during a batch. Waits on the engine's own
// state instead of fixed pauses, so a slow machine is waited out and a fast one
// is not. A pass that fails (a missing folder) also ends here; read the result
// from the vault or getSyncSnapshot().
export async function syncNow(timeoutMs = 60_000): Promise<void> {
	await switchToMainWindow();
	await browser.execute(async () => {
		const ps = (window as unknown as { app: { plugins: { plugins: Record<string, {
			syncEngine: { forceSyncNow: () => Promise<void> } | null;
		}> } } }).app.plugins.plugins;
		const plugin = ps['papersync'] || ps['obsidian-papersync'];
		await plugin?.syncEngine?.forceSyncNow();
	});
	await waitForSyncIdle(timeoutMs);
}

// True when no batch is running and none is queued. Checked twice in a row, 250 ms
// apart: the queued pass reads the folder before it takes the sync lock, so a
// single idle reading can fall in that gap.
export async function waitForSyncIdle(timeoutMs = 60_000): Promise<void> {
	const idleNow = (): Promise<boolean> => browser.execute(() => {
		const ps = (window as unknown as { app: { plugins: { plugins: Record<string, {
			syncState: { isSyncing: boolean };
			syncEngine: { rerunRequested?: boolean } | null;
		}> } } }).app.plugins.plugins;
		const plugin = ps['papersync'] || ps['obsidian-papersync'];
		return !!plugin && !plugin.syncState.isSyncing && !plugin.syncEngine?.rerunRequested;
	});
	await switchToMainWindow();
	await browser.waitUntil(async () => {
		if (!(await idleNow())) { return false; }
		await browser.pause(250);
		return idleNow();
	}, { timeout: timeoutMs, interval: 200, timeoutMsg: `sync never went idle within ${timeoutMs}ms` });
}

export interface SyncSnapshot {
	status: string;
	pendingCount: number;
	isSyncing: boolean;
	lastError: string | null;
	lastSyncCompletedAt: number;
}

// The live sync state (startSync replaces the object, so read it fresh each time).
export async function getSyncSnapshot(): Promise<SyncSnapshot> {
	await switchToMainWindow();
	return browser.execute(() => {
		const ps = (window as unknown as { app: { plugins: { plugins: Record<string, {
			syncState: { snapshot: SyncSnapshot };
		}> } } }).app.plugins.plugins;
		const plugin = ps['papersync'] || ps['obsidian-papersync'];
		if (!plugin) { throw new Error('PaperSync plugin not loaded'); }
		return plugin.syncState.snapshot;
	});
}

// Waits for a sync pass that completed after `since` (a lastSyncCompletedAt
// reading taken before the scans were written). The positive signal a negative
// assertion ("this scan was NOT imported") must wait for: without it, absence
// only proves the sync had not run yet.
export async function waitForSyncCompletedAfter(since: number, timeoutMs = 60_000): Promise<SyncSnapshot> {
	let snap: SyncSnapshot | null = null;
	await browser.waitUntil(async () => {
		snap = await getSyncSnapshot();
		return snap.lastSyncCompletedAt > since && !snap.isSyncing;
	}, { timeout: timeoutMs, interval: 250, timeoutMsg: `no sync completed within ${timeoutMs}ms` });
	return snap!;
}

// Concatenated bodies of every markdown note whose path contains `needle`.
export async function readNotes(needle: string): Promise<string> {
	await switchToMainWindow();
	return browser.execute(async (n: string) => {
		const app = (window as unknown as { app: { vault: {
			getMarkdownFiles: () => Array<{ path: string }>;
			adapter: { read: (p: string) => Promise<string> };
		} } }).app;
		const files = app.vault.getMarkdownFiles().filter((f) => f.path.includes(n));
		const bodies = await Promise.all(files.map((f) => app.vault.adapter.read(f.path)));
		return bodies.join('\n---FILE-BOUNDARY---\n');
	}, needle);
}

// Reading straight after syncNow() assumes the sync finished inside its fixed
// pause. That holds for a local file, and does not when the content has to be
// downloaded first: an evicted scan routinely takes longer than the pause, so the
// read came back empty and only the mocha retry passed — reading what the failed
// attempt had already pulled down. Poll for the marker rather than guessing a
// duration, so the wait scales with the network instead of hiding in a retry.
export async function waitForNotes(
	needle: string,
	marker: string,
	timeoutMs = 60_000,
): Promise<string> {
	let bodies = '';
	await browser.waitUntil(
		async () => {
			bodies = await readNotes(needle);
			return bodies.includes(marker);
		},
		{
			timeout: timeoutMs,
			interval: 500,
			timeoutMsg: `No note under "${needle}" contained "${marker}" within ${timeoutMs}ms`,
		},
	);
	return bodies;
}

export function isoStamp(): string {
	const n = new Date();
	const pad = (x: number, w = 2): string => String(x).padStart(w, '0');
	return `${n.toISOString().split('T')[0]}-${pad(n.getHours())}${pad(n.getMinutes())}${pad(n.getSeconds())}${pad(n.getMilliseconds(), 3)}`;
}

// Click Browse in the open Settings and pick `dir`. The system folder dialog cannot
// be driven, so only the dialog is replaced; the rest is the plugin's own path.
// `connected`: the folder the plugin should end up with, when that is another one.
export async function browseToFolder(dir: string, connected = dir): Promise<void> {
	await pressBrowse({ canceled: false, filePaths: [dir] }, async () => {
		await switchToMainWindow();
		await browser.waitUntil(async () => browser.execute((picked: string) => {
			const ps = (window as unknown as { app: { plugins: { plugins: Record<string, { syncEngine: unknown; settings: { folderPath: string } }> } } }).app.plugins.plugins;
			return !!ps['papersync']?.syncEngine && ps['papersync'].settings.folderPath === picked;
		}, connected), { timeout: 10_000, interval: 100, timeoutMsg: `Browse never connected ${connected}` });
	});
}

// Presses Browse; the system's folder dialog answers with `answer`, or fails with that message.
export async function pressBrowse(answer: { canceled: boolean; filePaths: string[] } | string, done: () => Promise<void>): Promise<void> {
	await switchToMainWindow();
	await browser.execute((said: typeof answer) => {
		const w = window as unknown as { require: (mod: string) => unknown; __psRealRequire?: (mod: string) => unknown };
		const real = w.__psRealRequire ?? w.require;
		w.__psRealRequire = real;
		w.require = (mod: string) => mod === 'electron'
			? { remote: { dialog: { showOpenDialog: () => typeof said === 'string' ? Promise.reject(new Error(said)) : Promise.resolve(said) } } }
			: real(mod);
	}, answer);
	try {
		await focusSettingsUI();
		await clickButtonWhenPresent('Browse');
		await done();
	} finally {
		await switchToMainWindow();
		await browser.execute(() => {
			const w = window as unknown as { require: unknown; __psRealRequire?: unknown };
			if (w.__psRealRequire) { w.require = w.__psRealRequire; delete w.__psRealRequire; }
		});
	}
}
