import * as fs from 'fs';
import * as path from 'path';
import type { App, Vault } from 'obsidian';
import { configureFolderBackend, closeFirstRunSettings, vaultBasePath, writeScan, syncNow, isoStamp, switchToMainWindow } from './helpers';
import { filesContaining, readFile, setDailyNotes, setDestination, today, writeVaultFile } from './destination-helpers';

interface AttachmentLookup {
	folder: string;
	sourcePath: string | undefined;
	result: string;
}

type ImageSettingsWindow = Window & {
	app: App & {
		vault: Vault & {
			getConfig(key: 'attachmentFolderPath'): string;
			setConfig(key: 'attachmentFolderPath', value: string): void;
			saveConfig(): Promise<void>;
			readConfigJson(file: 'app'): Promise<{ attachmentFolderPath?: string } | null>;
		};
	};
	attachmentLookups: AttachmentLookup[];
};

async function vaultFilesNamed(fragment: string): Promise<string[]> {
	await switchToMainWindow();
	return browser.execute((f: string) => (window as unknown as ImageSettingsWindow)
		.app.vault.getFiles().map((file) => file.path).filter((p) => p.includes(f)), fragment);
}

async function setObsidianAttachmentFolder(value: string): Promise<void> {
	await switchToMainWindow();
	await browser.execute(async (v: string) => {
		const { vault } = (window as unknown as ImageSettingsWindow).app;
		if (!/^[./]/.test(v) && !vault.getAbstractFileByPath(v)) { await vault.createFolder(v); }
		vault.setConfig('attachmentFolderPath', v);
		// Setting the value updates memory immediately. In Obsidian 1.13.4 a
		// config reload can replace it with the old value before the debounced
		// save. Persist the fixture before publishing a scan to the watcher.
		await vault.saveConfig();
		const stored = (await vault.readConfigJson('app'))?.attachmentFolderPath;
		const active = vault.getConfig('attachmentFolderPath');
		if (stored !== v || active !== v) {
			throw new Error(`Attachment folder setup failed: requested=${v}, stored=${stored}, active=${active}`);
		}
	}, value);
}

async function recordAttachmentLookups(): Promise<void> {
	await switchToMainWindow();
	await browser.execute(() => {
		const page = window as unknown as ImageSettingsWindow;
		const { fileManager, vault } = page.app;
		const lookups: AttachmentLookup[] = [];
		page.attachmentLookups = lookups;
		const resolve = fileManager.getAvailablePathForAttachment.bind(fileManager);
		fileManager.getAvailablePathForAttachment = async (filename, sourcePath) => {
			const folder = vault.getConfig('attachmentFolderPath');
			const result = await resolve(filename, sourcePath);
			lookups.push({ folder, sourcePath, result });
			return result;
		};
	});
}

describe('Scan image settings', function () {
	const SCANS = 'Papersync-image-settings-scans';
	let dir: string;

	before(async function () {
		dir = path.join(await vaultBasePath(), SCANS);
		fs.mkdirSync(dir, { recursive: true });
	});

	after(async function () {
		await setObsidianAttachmentFolder('/');
		try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
	});

	function newScan(label: string): { id: string; marker: string } {
		const stamp = isoStamp();
		const id = `${label}-${stamp}`;
		const marker = `${label.toUpperCase()}_${stamp}`;
		writeScan(dir, id, {
			version: 1,
			createdAt: new Date().toISOString(),
			markdown: `# ${marker}\n\nImage settings test.`,
			confidence: 90,
			provider: 'gemini',
			model: 'gemini-2.5-flash',
			imageFileName: `${id}.jpg`,
		});
		return { id, marker };
	}

	it('with Save scan images off, imports the text with no attachment and no embed', async function () {
		await configureFolderBackend({ folderPath: dir, targetFolder: 'NoImages', attachmentsFolder: 'NoImages/attachments', downloadImages: false });
		await closeFirstRunSettings(); // the first-run Settings window of the clean vault
		const { id, marker } = newScan('noimg');
		await syncNow();

		const hits = await filesContaining(marker);
		expect(hits).toHaveLength(1);
		const body = await readFile(hits[0]!);
		expect(body).toContain(`# ${marker}`);
		expect(body).not.toContain('![[');
		expect(await vaultFilesNamed(`papersync-${id}`)).toEqual([]);
		// The photo stays where it was, and the scan still counts as imported.
		expect(fs.existsSync(path.join(dir, `${id}.jpg`))).toBe(true);
		expect(JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), 'utf-8')).synced).toBe(true);
	});

	it('with the Attachments folder empty, saves the image in Obsidian\'s own attachment folder', async function () {
		await setObsidianAttachmentFolder('ObsidianAssets');
		await configureFolderBackend({ folderPath: dir, targetFolder: 'DefaultAttach', attachmentsFolder: '', downloadImages: true });
		await recordAttachmentLookups();
		const { id, marker } = newScan('defattach');
		await syncNow();

		const expected = `ObsidianAssets/papersync-${id}.jpg`;
		const actual = await vaultFilesNamed(`papersync-${id}`);
		if (actual.length !== 1 || actual[0] !== expected) {
			const lookups = await browser.execute(() => (window as unknown as ImageSettingsWindow).attachmentLookups);
			throw new Error(
				`Attachment placement on Obsidian ${browser.getObsidianVersion()}: expected ${expected}, found ${JSON.stringify(actual)}. `
				+ `Obsidian lookups: ${JSON.stringify(lookups)}`,
			);
		}
		const hits = await filesContaining(marker);
		expect(hits).toHaveLength(1);
		expect(await readFile(hits[0]!)).toContain(`![[${expected}]]`);
	});

	for (const [setting, sub] of [['./', ''], ['./assets', 'assets/']] as const) {
		for (const template of [true, false]) {
			it(`with attachments kept beside the note (${setting}), the first photo of a day goes there ${template ? 'with' : 'without'} a daily template`, async function () {
				const folder = `Beside${sub ? 'Sub' : ''}${template ? 'Tpl' : ''}`;
				await setObsidianAttachmentFolder(setting);
				await setDailyNotes(true, folder, 'YYYY-MM-DD');
				if (template) { await writeVaultFile(`Templates/${folder}.md`, '# {{title}}\n'); }
				await browser.execute((t: string) => {
					(window as unknown as { app: { internalPlugins: { getPluginById: (id: string) => { instance: { options: Record<string, unknown> } } } } }).app
						.internalPlugins.getPluginById('daily-notes').instance.options.template = t;
				}, template ? `Templates/${folder}` : '');
				await configureFolderBackend({ folderPath: dir, attachmentsFolder: '', downloadImages: true });
				await setDestination({ saveTo: 'daily' });
				for (const n of ['first', 'second']) {
					const { id, marker } = newScan(`${folder.toLowerCase()}-${n}`);
					await syncNow();
					expect(await vaultFilesNamed(`papersync-${id}`)).toEqual([`${folder}/${sub}papersync-${id}.jpg`]);
					expect(await filesContaining(marker)).toEqual([`${folder}/${today()}.md`]);
					expect(await readFile(`${folder}/${today()}.md`)).toContain(`![[${folder}/${sub}papersync-${id}.jpg]]`);
				}
			});
		}
	}
});
