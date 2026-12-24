import * as fs from 'fs';
import * as path from 'path';
import {
	browseToFolder, clickButtonWhenPresent, closeSettings, configureFolderBackend, focusSettingsUI, forgetConnection, openPluginSettings,
	switchToMainWindow, syncNow, triggerSyncNow, vaultBasePath, visibleSettingNames, waitForPlugin, waitForSyncIdle, writeScan,
} from './helpers';
import { filesContaining, readFile } from './destination-helpers';

// One vault on two computers. data.json is changed from outside Obsidian with plain
// file writes, exactly as a sync service does it; Obsidian itself reports the change.

const DATA = '.obsidian/plugins/papersync/data.json';

describe('One vault on two computers', function () {
	this.timeout(120_000);
	let vault: string;
	let dir: string;
	let dataFile: string;

	const readData = (): Record<string, unknown> => JSON.parse(fs.readFileSync(dataFile, 'utf-8')) as Record<string, unknown>;
	function otherComputerSaves(values: Record<string, unknown>): void {
		fs.writeFileSync(dataFile, JSON.stringify({ ...readData(), ...values }, null, 2));
	}

	function scan(marker: string): void {
		const id = `two-${Date.now()}-${marker}`;
		writeScan(dir, id, { version: 1, createdAt: new Date().toISOString(), markdown: `Body ${marker}`, confidence: 90, provider: 'claude', model: 'claude-sonnet-4', imageFileName: `${id}.jpg` });
	}

	async function noteFor(marker: string): Promise<string> {
		let notes: string[] = [];
		await browser.waitUntil(async () => {
			await triggerSyncNow();
			notes = await filesContaining(marker);
			return notes.length > 0;
		}, { timeout: 20_000, interval: 500, timeoutMsg: `scan ${marker} never imported` });
		return readFile(notes[0]!);
	}

	const pluginState = (): Promise<{ template: string; folder: string; engine: boolean; settingsOpen: boolean }> => browser.execute(() => {
		const plugin = (window as unknown as { app: { plugins: { plugins: Record<string, {
			engineConfig: { templateString: string }; settings: { folderPath: string }; syncEngine: unknown;
		} | undefined> } } }).app.plugins.plugins['papersync'];
		return { template: plugin?.engineConfig.templateString ?? '', folder: plugin?.settings.folderPath ?? '', engine: !!plugin?.syncEngine, settingsOpen: false };
	});

	async function enable(): Promise<void> {
		await switchToMainWindow();
		await browser.execute(async () => {
			await (window as unknown as { app: { plugins: { enablePlugin: (id: string) => Promise<void> } } }).app.plugins.enablePlugin('papersync');
		});
		await waitForPlugin();
	}

	before(async function () {
		vault = await vaultBasePath();
		dataFile = path.join(vault, DATA);
		dir = path.join(vault, 'Papersync-two-computers');
		fs.mkdirSync(dir, { recursive: true });
		await configureFolderBackend({ folderPath: dir, targetFolder: 'Two', attachmentsFolder: 'Two/attachments' });
	});

	afterEach(async function () {
		await closeSettings().catch(() => undefined);
	});

	it('an import does not rewrite the settings file', async function () {
		const before = fs.readFileSync(dataFile, 'utf-8');
		const mtime = fs.statSync(dataFile).mtimeMs;
		scan('NOWRITE');
		await noteFor('NOWRITE');
		await syncNow();
		expect(fs.readFileSync(dataFile, 'utf-8')).toBe(before);
		expect(fs.statSync(dataFile).mtimeMs).toBe(mtime);
		expect(readData()).not.toHaveProperty('folderPath');
	});

	it('uses a template edited on the other computer, and never puts the old one back', async function () {
		otherComputerSaves({ templateString: 'EDITED ELSEWHERE\n\n{{ps_markdown}}\n' });
		await browser.waitUntil(async () => (await pluginState()).template.startsWith('EDITED ELSEWHERE'), {
			timeout: 10_000, interval: 200, timeoutMsg: 'the edit from the other computer never arrived',
		});
		scan('ELSEWHERE');
		expect(await noteFor('ELSEWHERE')).toContain('EDITED ELSEWHERE\n\nBody ELSEWHERE');

		// Changing something else here keeps it.
		await openPluginSettings();
		await (await browser.$('.papersync-custom-folder input')).setValue('TwoB');
		await browser.waitUntil(() => readData().customFolder === 'TwoB', { timeout: 5000, interval: 100, timeoutMsg: 'the folder was never saved' });
		expect(String(readData().templateString)).toContain('EDITED ELSEWHERE');
	});

	it('shows an edit from the other computer in the open settings', async function () {
		await openPluginSettings();
		otherComputerSaves({ templateString: 'SEEN LIVE\n\n{{ps_markdown}}\n' });
		await focusSettingsUI();
		await browser.waitUntil(async () => (await (await browser.$('.papersync-template-editor')).getValue()).startsWith('SEEN LIVE'), {
			timeout: 10_000, interval: 200, timeoutMsg: 'the open editor never showed the new template',
		});
	});

	for (const keep of ['Use the other one', 'Keep this one']) {
		it(`asks when the template was edited on both, and "${keep}" does that`, async function () {
			await openPluginSettings();
			const editor = await browser.$('.papersync-template-editor');
			await editor.setValue('TYPED HERE {{ps_markdown}}');
			await browser.waitUntil(() => readData().templateString === 'TYPED HERE {{ps_markdown}}', { timeout: 5000, interval: 100, timeoutMsg: 'typing was never saved' });

			otherComputerSaves({ templateString: 'OTHER {{ps_markdown}}' });
			await browser.waitUntil(async () => (await browser.$('.papersync-template-conflict')).isDisplayed(), {
				timeout: 10_000, interval: 200, timeoutMsg: 'the choice never appeared',
			});
			// Neither text was replaced.
			expect(await (await browser.$('.papersync-template-editor')).getValue()).toBe('TYPED HERE {{ps_markdown}}');
			expect(readData().templateString).toBe('OTHER {{ps_markdown}}');

			await clickButtonWhenPresent(keep);
			const expected = keep === 'Keep this one' ? 'TYPED HERE {{ps_markdown}}' : 'OTHER {{ps_markdown}}';
			await browser.waitUntil(async () => (await (await browser.$('.papersync-template-editor')).getValue()) === expected, {
				timeout: 5000, interval: 100, timeoutMsg: `the editor never showed ${expected}`,
			});
			expect(await (await browser.$('.papersync-template-conflict')).isDisplayed()).toBe(false);
			await browser.waitUntil(() => readData().templateString === expected, { timeout: 5000, interval: 100, timeoutMsg: `${expected} was never saved` });
			await closeSettings();
			expect((await pluginState()).template).toBe(expected);
		});
	}

	describe('upgrading from 0.1.8', function () {
		const file018 = (folderPath: string): string => JSON.stringify({
			settingsVersion: 5, setupComplete: true, backendType: 'folder', drivePollInterval: 30, folderPath, folderType: 'custom',
			saveTo: 'custom', customFolder: 'Two018', customFileName: 'YYYY-MM-DD', attachmentsFolder: 'Two018/attachments',
			templateString: 'KEPT FROM 018\n\n{{ps_markdown}}\n', downloadImages: false, lastSyncTimestamp: '', lastSyncAt: 1_764_000_000_000,
		}, null, 2);

		it('a working setup goes on, without a question and without touching the file', async function () {
			await forgetConnection();
			const before = file018(dir);
			fs.writeFileSync(dataFile, before);
			await enable();
			await browser.waitUntil(async () => (await pluginState()).engine, { timeout: 10_000, interval: 200, timeoutMsg: 'sync never started after the upgrade' });
			scan('AFTER018');
			expect(await noteFor('AFTER018')).toContain('KEPT FROM 018\n\nBody AFTER018');
			expect(fs.readFileSync(dataFile, 'utf-8')).toBe(before);
			// Settings would have opened by now (half a second after load).
			expect(await focusSettingsUI()).toBe(false);
		});

		it('the second computer is asked where its scans are, and the first keeps its folder', async function () {
			await forgetConnection();
			const other = '/Users/someone-else/Papersync';
			fs.writeFileSync(dataFile, file018(other));
			await enable();
			await openPluginSettings();
			const names = await visibleSettingNames();
			expect(names).toContain('Connect this computer');
			expect(names.some((n) => n.includes('is missing'))).toBe(false);

			await browseToFolder(dir);
			scan('SECOND');
			expect(await noteFor('SECOND')).toContain('KEPT FROM 018\n\nBody SECOND');
			expect(readData()).toMatchObject({ folderPath: other, templateString: 'KEPT FROM 018\n\n{{ps_markdown}}\n' });
			expect((await pluginState()).folder).toBe(dir);
		});
	});

	it('starts by itself when the settings file only arrives after Obsidian did', async function () {
		await switchToMainWindow();
		await browser.execute(async () => {
			await (window as unknown as { app: { plugins: { disablePlugin: (id: string) => Promise<void> } } }).app.plugins.disablePlugin('papersync');
		});
		const arriving = JSON.stringify({ ...readData(), templateString: 'ARRIVED LATE {{ps_markdown}}' });
		fs.rmSync(dataFile);
		await enable();
		await browser.pause(1000);
		expect((await pluginState()).engine).toBe(false);
		await closeSettings().catch(() => undefined); // it opens on a fresh start

		fs.writeFileSync(dataFile, arriving);
		await browser.waitUntil(async () => (await pluginState()).engine, { timeout: 10_000, interval: 200, timeoutMsg: 'sync never started once the file arrived' });
		scan('LATEFILE');
		expect(await noteFor('LATEFILE')).toContain('ARRIVED LATE Body LATEFILE');
		expect(fs.readFileSync(dataFile, 'utf-8')).toBe(arriving);
	});

	it('stays connected after Obsidian restarts, with nothing about it in the vault', async function () {
		fs.writeFileSync(dataFile, JSON.stringify({ settingsVersion: 5, saveTo: 'custom', customFolder: 'TwoRestart', templateString: 'RESTARTED {{ps_markdown}}' }));
		await browser.reloadObsidian({ plugins: ['papersync'] });
		await browser.waitUntil(async () => browser.execute(() => {
			const ps = (window as unknown as { app?: { plugins?: { plugins?: Record<string, { syncEngine: unknown } | undefined> } } }).app?.plugins?.plugins;
			return !!ps?.['papersync']?.syncEngine;
		}), { timeout: 30_000, interval: 500, timeoutMsg: 'sync never started after the restart' });
		await waitForSyncIdle();
		scan('RESTART');
		expect(await noteFor('RESTART')).toContain('RESTARTED Body RESTART');
	});
});
