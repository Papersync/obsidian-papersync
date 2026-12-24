import * as fs from 'fs';
import * as path from 'path';
import { clickButtonWhenPresent, closeFirstRunSettings, closeSettings, configureFolderBackend, focusSettingsUI, openPluginSettings, switchToMainWindow, syncNow, vaultBasePath, writeScan } from './helpers';

// After an import, the notice names the note the scan went into and opens it.

async function noticeWith(text: string): Promise<string> {
	let seen: string[] = [];
	await switchToMainWindow();
	await browser.waitUntil(async () => {
		seen = await browser.execute(() => Array.from(document.querySelectorAll('.notice')).map((n) => n.textContent ?? ''));
		return seen.some((t) => t.includes(text));
	}, { timeout: 10_000, interval: 100, timeoutMsg: `no notice with "${text}"` }).catch((err: Error) => {
		throw new Error(`${err.message}; on screen: ${JSON.stringify(seen)}`);
	});
	return seen.find((t) => t.includes(text))!;
}

async function clickNoticeLink(text: string): Promise<void> {
	await browser.execute((t: string) => {
		const notice = Array.from(document.querySelectorAll('.notice')).find((n) => (n.textContent ?? '').includes(t));
		(notice?.querySelector('a') as HTMLElement | null)?.click();
	}, text);
}

async function activeNote(): Promise<string> {
	return browser.execute(() => (window as unknown as { app: { workspace: { getActiveFile: () => { path: string } | null } } })
		.app.workspace.getActiveFile()?.path ?? '');
}

describe('Where a scan went', function () {
	let dir: string;

	function scan(id: string, createdAt: string): void {
		writeScan(dir, id, { version: 1, createdAt, markdown: `Body ${id}`, confidence: 90, provider: 'claude', model: 'claude-sonnet-4', imageFileName: `${id}.jpg` });
	}

	before(async function () {
		dir = path.join(await vaultBasePath(), 'Papersync-added-scans');
		fs.mkdirSync(dir, { recursive: true });
		await configureFolderBackend({ folderPath: dir, targetFolder: 'Added', attachmentsFolder: 'Added/attachments' });
		await closeFirstRunSettings();
	});

	it('names the note of the day the page was photographed, and opens it on click', async function () {
		scan('added-1', '2026-02-03T10:00:00.000Z');
		await syncNow();
		expect(await noticeWith('added 1 scan')).toBe('Papersync: added 1 scan to 2026-02-03');
		await clickNoticeLink('added 1 scan');
		await browser.waitUntil(async () => (await activeNote()) === 'Added/2026-02-03.md', { timeout: 5000, interval: 100, timeoutMsg: 'the click never opened the note' });
	});

	it('brings the note to the front when the message was in the Settings window', async function () {
		await browser.execute(() => {
			const w = window as unknown as { papersyncFocused: number; focus: () => void };
			const focus = w.focus.bind(window);
			w.papersyncFocused = 0;
			w.focus = () => { w.papersyncFocused++; focus(); };
		});
		await openPluginSettings();
		await (await browser.$('.papersync-custom-folder .setting-item-name')).click(); // the active window
		scan('added-front', '2026-02-02T10:00:00.000Z');
		await clickButtonWhenPresent('Sync now');
		const inSettings = async (): Promise<boolean> => {
			await focusSettingsUI();
			return browser.execute(() => Array.from(document.querySelectorAll('.notice')).some((n) => (n.textContent ?? '').includes('2026-02-02')));
		};
		await browser.waitUntil(inSettings, { timeout: 10_000, interval: 200, timeoutMsg: 'the message was not in the Settings window' });
		await switchToMainWindow();
		await browser.execute(() => { (window as unknown as { papersyncFocused: number }).papersyncFocused = 0; });
		await focusSettingsUI();
		await clickNoticeLink('2026-02-02');
		await switchToMainWindow();
		await browser.waitUntil(async () => (await activeNote()) === 'Added/2026-02-02.md', { timeout: 5000, interval: 100, timeoutMsg: 'the click never opened the note' });
		await browser.waitUntil(async () => browser.execute(() => (window as unknown as { papersyncFocused: number }).papersyncFocused > 0), {
			timeout: 5000, interval: 100, timeoutMsg: 'the main window was left behind Settings',
		});
		await closeSettings();
	});

	it('counts scans over several notes and opens the last one', async function () {
		// The watcher may split them over two passes; pause it so one pass imports all.
		await browser.execute(() => {
			const ps = (window as unknown as { app: { plugins: { plugins: Record<string, { syncEngine: { backend: { stop: () => void } } }> } } }).app.plugins.plugins;
			ps['papersync']!.syncEngine.backend.stop();
		});
		scan('added-2', '2026-02-04T10:00:00.000Z');
		scan('added-3', '2026-02-05T10:00:00.000Z');
		scan('added-4', '2026-02-05T11:00:00.000Z');
		await syncNow();
		expect(await noticeWith('added 3 scans')).toBe('Papersync: added 3 scans to 2 notes. Open the last one');
		await clickNoticeLink('added 3 scans');
		await browser.waitUntil(async () => (await activeNote()) === 'Added/2026-02-05.md', { timeout: 5000, interval: 100, timeoutMsg: 'the click never opened the last note' });
	});
});
