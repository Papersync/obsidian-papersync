import * as fs from 'fs';
import * as path from 'path';
import { clickButtonWhenPresent, closeSettings, configureFolderBackend, focusSettingsUI, openPluginSettings, switchToMainWindow, syncNow, vaultBasePath, waitForNotes } from './helpers';

// Scans that did not import are listed in Settings with the reason and a Retry.

describe('Stuck scans in Settings', function () {
	this.timeout(120_000);
	let dir: string;
	const good = (marker: string): string => JSON.stringify({
		version: 1, createdAt: new Date().toISOString(), markdown: `Body ${marker}`, confidence: 90, provider: 'claude', model: 'claude-sonnet-4', imageFileName: 'x.jpg',
	});

	// What the row shows, or null while it is hidden.
	async function row(): Promise<string | null> {
		await focusSettingsUI();
		return browser.execute(() => {
			const el = document.querySelector('.papersync-stuck-scans') as HTMLElement | null;
			return el && el.offsetParent !== null ? el.innerText : null;
		});
	}
	async function waitForRow(check: (text: string | null) => boolean, what: string): Promise<string | null> {
		let text: string | null = null;
		await browser.waitUntil(async () => check(text = await row()), { timeout: 10_000, interval: 200, timeoutMsg: `the row never showed ${what}` });
		return text;
	}

	before(async function () {
		dir = path.join(await vaultBasePath(), 'Papersync-stuck');
		fs.mkdirSync(dir, { recursive: true });
		await configureFolderBackend({ folderPath: dir, targetFolder: 'Stuck', downloadImages: false });
	});

	afterEach(async function () {
		await closeSettings();
	});

	it('is not there while everything imports', async function () {
		await openPluginSettings();
		expect(await row()).toBeNull();
	});

	it('names the files and why, live, and goes away when they are gone', async function () {
		await openPluginSettings();
		fs.writeFileSync(path.join(dir, 'cut.json'), good('CUT').slice(0, 50));
		fs.writeFileSync(path.join(dir, 'future.json'), JSON.stringify({ ...JSON.parse(good('FUTURE')) as object, version: 9 }));
		const text = await waitForRow((t) => t?.includes('2 scans could not be imported') ?? false, 'both files');
		expect(text).toContain('cut.json: the file is damaged');
		expect(text).toContain('future.json: made by a newer Papersync app, update this plugin to import it');
		await switchToMainWindow();
		expect(await browser.execute(() => Array.from(document.querySelectorAll('.status-bar-item')).map((item) => item.textContent)))
			.toContain('Papersync: 2 scans not imported');

		fs.rmSync(path.join(dir, 'cut.json'));
		fs.rmSync(path.join(dir, 'future.json'));
		await syncNow();
		await waitForRow((t) => t === null, 'nothing');
	});

	it('Retry imports it once the problem is solved', async function () {
		const file = path.join(dir, 'locked.json');
		fs.writeFileSync(file, good('LOCKED'));
		fs.chmodSync(file, 0o000);
		await syncNow();
		await openPluginSettings();
		expect(await waitForRow((t) => t !== null, 'the locked file')).toContain("locked.json: the file can't be opened");

		// Changing the permission is not something the folder watch reports.
		fs.chmodSync(file, 0o644);
		await clickButtonWhenPresent('Retry');
		await waitForNotes('Stuck', 'Body LOCKED', 15_000);
		await waitForRow((t) => t === null, 'nothing after Retry');
	});
});
