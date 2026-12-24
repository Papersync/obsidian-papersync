import * as fs from 'fs';
import * as path from 'path';
import { closeFirstRunSettings, configureFolderBackend, syncNow, switchToMainWindow, vaultBasePath, writeScan } from './helpers';
import { filesContaining, writeVaultFile } from './destination-helpers';

// The note is the record: a scan listed in a note's papersync-scans is never opened
// again. Counted at the source, in the file system calls the plugin makes.

const OLD = 300;

async function countReads(): Promise<void> {
	await switchToMainWindow();
	await browser.execute(() => {
		const w = window as unknown as { __psReads?: string[]; require: (m: string) => { promises: { readFile: (...a: unknown[]) => Promise<unknown> } } };
		const { promises } = w.require('fs');
		const real = promises.readFile;
		w.__psReads = [];
		promises.readFile = (...args) => { w.__psReads!.push(String(args[0])); return real.apply(promises, args); };
	});
}

async function openedIn(dir: string): Promise<string[]> {
	const reads = await browser.execute(() => (window as unknown as { __psReads: string[] }).__psReads.splice(0));
	return [...new Set(reads.filter((r) => r.startsWith(dir)).map((r) => path.basename(r)))];
}

describe('Scans the notes already list', function () {
	this.timeout(120_000);
	let dir: string;
	const old = Array.from({ length: OLD }, (_, i) => `old-${String(i).padStart(3, '0')}`);
	const scan = (id: string, extra: object = {}): void => writeScan(dir, id, {
		version: 1, createdAt: '2026-02-03T10:00:00.000Z', markdown: `Text of ${id}`, confidence: 90, provider: 'claude', model: 'claude-sonnet-4', imageFileName: `${id}.jpg`, ...extra,
	}, false);

	before(async function () {
		dir = path.join(await vaultBasePath(), 'Papersync-imported');
		fs.mkdirSync(dir, { recursive: true });
		await writeVaultFile('Imported/2026-02-01.md', `---\npapersync-scans:\n${old.map((id) => `  - ${id}`).join('\n')}\n---\nOld pages\n`);
		await browser.waitUntil(async () => browser.execute((count: number) => {
			const { app } = window as unknown as { app: { vault: { getAbstractFileByPath: (p: string) => unknown }; metadataCache: { getFileCache: (f: unknown) => { frontmatter?: Record<string, unknown[]> } | null } } };
			return app.metadataCache.getFileCache(app.vault.getAbstractFileByPath('Imported/2026-02-01.md'))?.frontmatter?.['papersync-scans']?.length === count;
		}, OLD), { timeout: 10_000, interval: 100, timeoutMsg: 'Obsidian never read the note' });
		for (const id of old) { scan(id, { synced: true }); }
		await countReads();
		await configureFolderBackend({ folderPath: dir, targetFolder: 'Imported', downloadImages: false });
		await closeFirstRunSettings();
	});

	it('300 old scans and 1 new one: one file is opened', async function () {
		await syncNow();
		expect(await openedIn(dir)).toEqual([]);
		scan('fresh');
		await browser.waitUntil(async () => (await filesContaining('Text of fresh')).length === 1, { timeout: 15_000, interval: 200, timeoutMsg: 'the new scan never imported' });
		await syncNow();
		expect(await openedIn(dir)).toEqual(['fresh.json']);
	});

	it('after the note is renamed they are still known; after it is deleted their own files answer', async function () {
		await browser.execute(async () => {
			const { vault } = (window as unknown as { app: { vault: { getAbstractFileByPath: (p: string) => unknown; rename: (f: unknown, to: string) => Promise<void> } } }).app;
			await vault.rename(vault.getAbstractFileByPath('Imported/2026-02-01.md'), 'Old pages.md');
		});
		await syncNow();
		expect(await openedIn(dir)).toEqual([]);

		await browser.execute(async () => {
			const { vault } = (window as unknown as { app: { vault: { getAbstractFileByPath: (p: string) => unknown; delete: (f: unknown) => Promise<void> } } }).app;
			await vault.delete(vault.getAbstractFileByPath('Old pages.md'));
		});
		await syncNow();
		expect(await openedIn(dir)).toHaveLength(OLD);
		expect(await filesContaining('Text of old-')).toEqual([]);
	});
});
