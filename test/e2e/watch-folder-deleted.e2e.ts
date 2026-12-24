import * as fs from 'fs';
import * as path from 'path';
import { configureFolderBackend, getSyncSnapshot, readNotes, switchToMainWindow, vaultBasePath, waitForNotes, writeScan } from './helpers';

// The watched folder is deleted while Obsidian runs, and is there again later. The user sees
// that it is gone, and scans go on coming in by themselves once it is back.
describe('A watched folder that is deleted', function () {
	this.timeout(90_000);
	let dir: string;

	before(async function () {
		dir = path.join(await vaultBasePath(), 'PaperSync-watch-scans');
		fs.mkdirSync(dir, { recursive: true });
		await configureFolderBackend({ folderPath: dir, targetFolder: 'WatchTest', attachmentsFolder: 'WatchTest/attachments' });
	});
	after(function () { fs.rmSync(dir, { recursive: true, force: true }); });

	const scan = (id: string): void => writeScan(dir, id, {
		version: 1, createdAt: new Date().toISOString(), markdown: `Body ${id}`, confidence: 90, provider: 'gemini', model: 'gemini-2.5-flash', imageFileName: `${id}.jpg`,
	});
	async function barSays(text: string): Promise<void> {
		await switchToMainWindow();
		await browser.waitUntil(() => browser.execute((wanted: string) => Array.from(document.querySelectorAll('.status-bar-item')).some((item) => item.textContent === wanted), text), {
			timeout: 15_000, interval: 200, timeoutMsg: `the status bar never said ${text}`,
		});
	}

	it('is said to be gone, and is watched again once it is back, all without Sync now', async function () {
		scan('watch-before');
		await waitForNotes('WatchTest', 'Body watch-before', 20_000);
		await barSays('Papersync: synced');

		fs.rmSync(dir, { recursive: true });
		await barSays('Papersync: error');
		expect((await getSyncSnapshot()).lastError).toContain('Your Papersync folder is missing');

		fs.mkdirSync(dir);
		await barSays('Papersync: synced');
		scan('watch-after');
		await waitForNotes('WatchTest', 'Body watch-after', 20_000);
		expect((await readNotes('WatchTest')).split('Body watch-before')).toHaveLength(2);
	});
});
