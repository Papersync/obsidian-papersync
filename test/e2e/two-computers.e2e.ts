import * as fs from 'fs';
import * as path from 'path';
import {
	browseToFolder, closeSettings, configureFolderBackend, focusSettingsUI, forgetConnection, leaveField, openPluginSettings,
	switchToMainWindow, syncNow, triggerSyncNow, typeInto, vaultBasePath, visibleSettingNames, waitForPlugin, waitForSyncIdle, writeScan,
} from './helpers';
import { filesContaining, readFile, reloadPapersync } from './destination-helpers';

// One vault on two computers. data.json is changed from outside Obsidian with plain
// file writes, exactly as a sync service does it; Obsidian itself reports the change.

const EDITOR = '.papersync-template-editor';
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

	const saved = (template: string): Promise<true | void> => browser.waitUntil(() => readData().templateString === template, {
		timeout: 5000, interval: 100, timeoutMsg: `"${template}" was never saved`,
	});

	async function editorShows(template: string): Promise<void> {
		await focusSettingsUI();
		await browser.waitUntil(async () => (await (await browser.$(EDITOR)).getValue()) === template, {
			timeout: 10_000, interval: 200, timeoutMsg: `the editor never showed ${template}`,
		});
	}

	async function choiceIsShown(): Promise<void> {
		await focusSettingsUI();
		await browser.waitUntil(async () => (await browser.$('.papersync-template-conflict')).isDisplayed(), {
			timeout: 10_000, interval: 200, timeoutMsg: 'the choice never appeared',
		});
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
		await typeInto('.papersync-custom-folder input', 'TwoB');
		await leaveField('.papersync-custom-folder');
		await browser.waitUntil(() => readData().customFolder === 'TwoB', { timeout: 5000, interval: 100, timeoutMsg: 'the folder was never saved' });
		expect(String(readData().templateString)).toContain('EDITED ELSEWHERE');
	});

	it('what is typed reaches the vault when the field is left or Settings close, never before', async function () {
		await openPluginSettings();
		const before = fs.readFileSync(dataFile, 'utf-8');
		await typeInto(EDITOR, 'HALF {{ps_mark');
		await browser.pause(1500);
		expect(fs.readFileSync(dataFile, 'utf-8')).toBe(before);
		await switchToMainWindow();
		expect((await pluginState()).template).toBe(JSON.parse(before).templateString);

		await focusSettingsUI();
		await typeInto(EDITOR, 'WHOLE {{ps_markdown}}');
		await leaveField('.papersync-custom-folder');
		await saved('WHOLE {{ps_markdown}}');

		await typeInto(EDITOR, 'WHEN CLOSED {{ps_markdown}}');
		await closeSettings();
		await saved('WHEN CLOSED {{ps_markdown}}');
	});

	it('shows an edit from the other computer in the open settings, also in the field that has the cursor', async function () {
		await openPluginSettings();
		await (await browser.$(EDITOR)).click();
		otherComputerSaves({ templateString: 'SEEN LIVE\n\n{{ps_markdown}}\n' });
		await editorShows('SEEN LIVE\n\n{{ps_markdown}}\n');
		// Typing goes on in the new text, and does not bring the old one back.
		expect(await browser.execute((e) => document.activeElement?.matches(e), EDITOR)).toBe(true);
		await leaveField('.papersync-custom-folder');
		await browser.pause(500);
		expect(readData().templateString).toBe('SEEN LIVE\n\n{{ps_markdown}}\n');
	});

	for (const keep of ['Use the other one', 'Keep this one']) {
		it(`asks when the template was edited on both, and "${keep}" does that`, async function () {
			otherComputerSaves({ templateString: 'BEFORE {{ps_markdown}}' });
			await browser.waitUntil(async () => (await pluginState()).template.startsWith('BEFORE'), { timeout: 10_000, interval: 200, timeoutMsg: 'the start never arrived' });
			await openPluginSettings();
			await typeInto(EDITOR, 'TYPED HERE {{ps_markdown}}');

			otherComputerSaves({ templateString: 'OTHER {{ps_markdown}}' });
			await choiceIsShown();
			// Neither text was replaced.
			await editorShows('TYPED HERE {{ps_markdown}}');
			expect(readData().templateString).toBe('OTHER {{ps_markdown}}');

			// Still asked after closing Settings, and after Papersync was off for a while.
			await closeSettings();
			await reloadPapersync();
			await openPluginSettings();
			await choiceIsShown();
			await editorShows('TYPED HERE {{ps_markdown}}');
			expect(readData().templateString).toBe('OTHER {{ps_markdown}}');

			// A real press, with the cursor still in the editor.
			await typeInto(EDITOR, 'TYPED ON {{ps_markdown}}');
			await (await browser.$(`button=${keep}`)).click();
			const expected = keep === 'Keep this one' ? 'TYPED ON {{ps_markdown}}' : 'OTHER {{ps_markdown}}';
			await editorShows(expected);
			await browser.waitUntil(async () => !await (await browser.$('.papersync-template-conflict')).isDisplayed(), { timeout: 5000, interval: 100, timeoutMsg: 'the choice stayed' });
			await saved(expected);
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

	describe('a settings file that is damaged or cannot be written', function () {
		const disable = async (): Promise<void> => {
			await switchToMainWindow();
			await browser.execute(async () => { await (window as unknown as { app: { plugins: { disablePlugin: (id: string) => Promise<void> } } }).app.plugins.disablePlugin('papersync'); });
		};
		const isSaid = (text: string): Promise<true | void> => browser.waitUntil(async () => {
			await switchToMainWindow();
			return browser.execute((t: string) => Array.from(document.querySelectorAll('.notice')).some((n) => (n.textContent ?? '').includes(t)), text);
		}, { timeout: 15_000, interval: 200, timeoutMsg: `"${text}" was never said` });
		async function choose(customFolder: string): Promise<void> {
			await switchToMainWindow();
			await browser.execute(async (folder: string) => {
				const plugin = (window as unknown as { app: { plugins: { plugins: Record<string, { settings: object; saveSettings: () => Promise<void> }> } } }).app.plugins.plugins['papersync']!;
				Object.assign(plugin.settings, { saveTo: 'custom', customFolder: folder });
				await plugin.saveSettings();
			}, customFolder);
		}

		it('half a file: it is said, nothing is imported, and it goes on when the file is whole', async function () {
			await disable();
			const good = fs.readFileSync(dataFile, 'utf-8');
			const half = good.slice(0, 40);
			fs.writeFileSync(dataFile, half);
			scan('HALFFILE');
			await enable();
			await isSaid("can't read its settings file");
			await browser.pause(1500); // longer than an import takes
			expect(await filesContaining('Body HALFFILE')).toEqual([]);
			expect(fs.readFileSync(dataFile, 'utf-8')).toBe(half);

			fs.writeFileSync(dataFile, good);
			await browser.waitUntil(async () => (await filesContaining('Body HALFFILE')).length === 1, { timeout: 20_000, interval: 300, timeoutMsg: 'the scan never came in' });
			expect(fs.readFileSync(dataFile, 'utf-8')).toBe(good);
		});

		it('an edit over a damaged file keeps the damaged one beside it', async function () {
			await disable();
			const damaged = '{"templateString": "HALF';
			fs.writeFileSync(dataFile, damaged);
			await enable();
			await isSaid("can't read its settings file");
			await choose('AfterDamage');
			const folder = path.dirname(dataFile);
			const kept = fs.readdirSync(folder).filter((name) => name.startsWith('data.unreadable-'));
			expect(kept.map((name) => fs.readFileSync(path.join(folder, name), 'utf-8'))).toEqual([damaged]);
			expect(readData().customFolder).toBe('AfterDamage');
		});

		it('a file that cannot be written: it is said, and saved once it can be', async function () {
			fs.chmodSync(dataFile, 0o444);
			try {
				await choose('WhileLocked');
				await isSaid("couldn't save your settings");
				expect(readData().customFolder).toBe('AfterDamage');
			} finally {
				fs.chmodSync(dataFile, 0o644);
			}
			await browser.waitUntil(() => readData().customFolder === 'WhileLocked', { timeout: 20_000, interval: 300, timeoutMsg: 'it was never saved' });
		});
	});

	describe('an edit that arrives while a field is half typed', function () {
		it('does not swallow the press of the button that ends the typing', async function () {
			await configureFolderBackend({ folderPath: dir, targetFolder: 'TwoPress', attachmentsFolder: 'TwoPress/attachments', downloadImages: true });
			await openPluginSettings();
			await typeInto('.papersync-custom-folder input', 'Typing');
			otherComputerSaves({ downloadImages: false });
			await switchToMainWindow();
			const plugin = (): Promise<{ downloadImages: boolean; backendType: string; customFolder: string }> => browser.execute(() => {
				const { downloadImages, backendType, customFolder } = (window as unknown as { app: { plugins: { plugins: Record<string, { settings: { downloadImages: boolean; backendType: string; customFolder: string } }> } } }).app.plugins.plugins['papersync']!.settings;
				return { downloadImages, backendType, customFolder };
			});
			await browser.waitUntil(async () => !(await plugin()).downloadImages, { timeout: 10_000, interval: 200, timeoutMsg: 'the edit from the other computer never arrived' });

			// Leaving the field repaints the rows; the button must not be replaced between press and release.
			await focusSettingsUI();
			const at = await browser.execute(() => {
				const button = Array.from(document.querySelectorAll('button')).find((b) => b.textContent === 'Change storage')!;
				button.scrollIntoView({ block: 'center' });
				const { x, y, width, height } = button.getBoundingClientRect();
				return { x: Math.round(x + width / 2), y: Math.round(y + height / 2) };
			});
			await browser.action('pointer').move(at).down().pause(150).up().perform();
			await switchToMainWindow();
			await browser.waitUntil(async () => (await plugin()).backendType === 'none', { timeout: 5_000, interval: 100, timeoutMsg: 'the press did nothing' });
			expect((await plugin()).customFolder).toBe('Typing');
		});
	});
});
