import * as fs from 'fs';
import * as path from 'path';
import { fileExists } from './destination-helpers';
import { configureFolderBackend, vaultBasePath, writeScan, syncNow, readNotes, isoStamp, waitForNotes, triggerSyncNow } from './helpers';

describe('Attachment path normalization', function () {
	const SCANS = 'PaperSync-attach-scans';
	let dir: string;

	before(async function () {
		dir = path.join(await vaultBasePath(), SCANS);
		fs.mkdirSync(dir, { recursive: true });
	});

	after(function () {
		try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
	});

	for (const [setting, folder] of [
		['AttachSlash/', 'AttachSlash'],
		['/AttachLeading', 'AttachLeading'],
		['Media//DoubleSlash', 'Media/DoubleSlash'],
		['Media\\Backslash', 'Media/Backslash'],
	] as const) {
		it(`saves and embeds two photos with the attachment folder ${JSON.stringify(setting)}`, async function () {
			await configureFolderBackend({ folderPath: dir, targetFolder: 'AttachTest', attachmentsFolder: setting });
			const stamp = isoStamp();
			const ids = [`first-${stamp}`, `second-${stamp}`];
			for (const id of ids) {
				writeScan(dir, id, {
					version: 1,
					createdAt: new Date().toISOString(),
					markdown: `Page ${id}`,
					confidence: 92,
					provider: 'test',
					model: 'test',
					imageFileName: `${id}.jpg`,
				});
				await syncNow();
			}

			const notes = await readNotes('AttachTest');
			for (const id of ids) {
				const image = `${folder}/papersync-${id}.jpg`;
				expect(await fileExists(image)).toBe(true);
				expect(notes).toContain(`![[${image}]]`);
			}
		});
	}

	it('resolves a photo embed when its folder contains a number sign', async function () {
		const folder = 'C# scans';
		const id = `hash-${isoStamp()}`;
		await configureFolderBackend({ folderPath: dir, targetFolder: folder, attachmentsFolder: folder });
		writeScan(dir, id, {
			version: 1,
			createdAt: new Date().toISOString(),
			markdown: `Scan ${id}`,
			confidence: 92,
			provider: 'test',
			model: 'test',
			imageFileName: `${id}.jpg`,
		});
		await triggerSyncNow();
		const note = await waitForNotes(folder, id, 30_000);
		expect(note).toContain(`![[papersync-${id}.jpg]]`);
		const resolved = await browser.execute((name: string, parent: string) => {
			const app = (window as unknown as { app: {
				vault: { getMarkdownFiles: () => Array<{ path: string }> };
				metadataCache: { getFirstLinkpathDest: (link: string, source: string) => { path: string } | null };
			} }).app;
			const source = app.vault.getMarkdownFiles().find((file) => file.path.startsWith(`${parent}/`));
			return source && app.metadataCache.getFirstLinkpathDest(name, source.path)?.path;
		}, `papersync-${id}.jpg`, folder);
		expect(resolved).toBe(`${folder}/papersync-${id}.jpg`);
	});

});
