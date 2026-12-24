import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
	closeFirstRunSettings, closeSettings, closeSettingsIfOpen, configureFolderBackend, focusSettingsUI, forgetConnection, leaveField, openPluginSettings,
	switchToMainWindow, syncNow, typeInto, vaultBasePath, waitForPlugin, waitForSyncIdle, writeScan,
} from './helpers';
import { filesContaining, readFile } from './destination-helpers';

// While the Papersync template is empty nothing is imported, and the user is told.

const EDITOR = '.papersync-template-editor';
const ROW = '.papersync-template-empty';
const DATA = '.obsidian/plugins/papersync/data.json';
const MESSAGE = 'Syncing is paused because the Papersync template is empty. Click here to open the settings.';
const PAUSED = 'Papersync: paused, the template is empty';
const DEFAULT = '{{ps_separator}}\n\n## {{ps_scan_time}}\n\n{{ps_markdown}}\n\n> [!abstract]- Source\n> ![[{{ps_image_file}}]]\n';

interface ObsidianWindow {
	app: {
		vault: { getAllLoadedFiles: () => Array<{ path: string; stat?: { mtime: number; size: number } }> };
		plugins: { enablePlugin: (id: string) => Promise<void>; plugins: Record<string, { syncEngine: unknown } | undefined> };
	};
}

describe('An empty template', function () {
	this.timeout(120_000);
	let dir: string;
	let dataFile: string;

	before(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papersync-empty-template-'));
		dataFile = path.join(await vaultBasePath(), DATA);
		await closeFirstRunSettings();
		await configureFolderBackend({ folderPath: dir, targetFolder: 'Empty', attachmentsFolder: 'Empty/photos' });
	});
	afterEach(async () => { await closeSettingsIfOpen(); });
	after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

	const scan = (id: string): void => writeScan(dir, id, {
		version: 1, createdAt: '2026-04-05T12:00:00Z', markdown: `- [ ] First of ${id}\n- [ ] Last of ${id}`, confidence: 90, provider: 'test', model: 'test', imageFileName: `${id}.jpg`,
	});
	const source = (id: string): string => fs.readFileSync(path.join(dir, `${id}.json`), 'utf-8');
	// Everything Obsidian knows in the vault, with sizes and times.
	const vaultNow = async (): Promise<string> => {
		await switchToMainWindow();
		return browser.execute(() => JSON.stringify((window as unknown as ObsidianWindow).app.vault.getAllLoadedFiles().map((f) => [f.path, f.stat?.mtime, f.stat?.size]).sort()));
	};
	const statusBar = async (): Promise<string> => {
		await switchToMainWindow();
		return browser.execute(() => Array.from(document.querySelectorAll('.status-bar-item')).map((n) => n.textContent ?? '').find((t) => t.startsWith('Papersync')) ?? '');
	};
	const waitForStatus = (wanted: string): Promise<true | void> => browser.waitUntil(async () => (await statusBar()) === wanted, { timeout: 15_000, interval: 200, timeoutMsg: `the status bar never said "${wanted}"` });

	// In every window: a message shows in the one that is active.
	async function messages(): Promise<string[]> {
		const seen: string[] = [];
		for (const handle of await browser.getWindowHandles()) {
			await browser.switchToWindow(handle);
			seen.push(...await browser.execute(() => Array.from(document.querySelectorAll('.notice:not(.mod-leaving)')).map((n) => n.textContent ?? '')));
		}
		return seen.filter((text) => text === MESSAGE);
	}
	const waitForMessages = (count: number): Promise<true | void> => browser.waitUntil(async () => (await messages()).length === count, { timeout: 10_000, interval: 100, timeoutMsg: `never ${count} messages` });
	async function dismiss(): Promise<void> {
		for (const handle of await browser.getWindowHandles()) {
			await browser.switchToWindow(handle);
			await browser.execute(() => { document.querySelectorAll('.notice').forEach((n) => n.remove()); });
		}
	}

	async function rowIsShown(shown: boolean): Promise<void> {
		await focusSettingsUI();
		await browser.waitUntil(async () => (await (await browser.$(ROW)).isDisplayed()) === shown, { timeout: 5_000, interval: 100, timeoutMsg: `the row about the empty template: never ${shown ? 'shown' : 'hidden'}` });
	}
	// Selected and deleted, with the cursor still in the field.
	async function clearEditor(): Promise<void> {
		await focusSettingsUI();
		await typeInto(EDITOR, 'x');
		await browser.keys(['Backspace']);
		await browser.waitUntil(async () => (await (await browser.$(EDITOR)).getValue()) === '', { timeout: 5_000, interval: 100, timeoutMsg: 'the editor was never empty' });
	}
	const editorShows = async (template: string): Promise<void> => {
		await focusSettingsUI();
		await browser.waitUntil(async () => (await (await browser.$(EDITOR)).getValue()) === template, { timeout: 5_000, interval: 100, timeoutMsg: 'the editor never showed the template' });
	};
	async function pressDefault(): Promise<void> {
		await focusSettingsUI();
		await (await browser.$('button=Use the default template')).click();
	}
	async function noteWith(marker: string): Promise<string> {
		let notes: string[] = [];
		await browser.waitUntil(async () => (notes = await filesContaining(marker)).length > 0, { timeout: 15_000, interval: 200, timeoutMsg: `${marker} never came in` });
		return readFile(notes[0]!);
	}

	it('pauses syncing once the field is left, through a restart, until the default is back with one press', async () => {
		await openPluginSettings();
		await clearEditor();
		await browser.pause(700);
		await rowIsShown(false);
		expect(await statusBar()).not.toBe(PAUSED);
		await focusSettingsUI();
		await leaveField('.papersync-custom-folder');
		await waitForMessages(1);
		await rowIsShown(true);
		expect(await (await browser.$('.papersync-storage-active .setting-item-description')).getText()).toMatch(/^Paused, the template is empty/);
		await closeSettings();
		await waitForStatus(PAUSED);

		const before = await vaultNow();
		scan('empty-1');
		const file = source('empty-1');
		await browser.pause(2_500);
		await dismiss();
		await syncNow();
		await syncNow();
		await waitForMessages(1);
		expect(await vaultNow()).toBe(before);
		expect(source('empty-1')).toBe(file);

		await browser.reloadObsidian({ plugins: ['papersync'] });
		await waitForPlugin();
		await waitForMessages(1);
		await waitForStatus(PAUSED);
		await browser.pause(1_500);
		expect(await filesContaining('First of empty-1')).toEqual([]);
		expect(source('empty-1')).toBe(file);

		// The message leads to the row, which is on screen.
		await switchToMainWindow();
		await (await browser.$('.notice')).click();
		await rowIsShown(true);
		await browser.waitUntil(async () => (await browser.$(ROW)).isDisplayed({ withinViewport: true }), { timeout: 5_000, interval: 100, timeoutMsg: 'the row was never on screen' });
		await pressDefault();
		await editorShows(DEFAULT);
		await rowIsShown(false);
		await closeSettings();
		const note = await noteWith('First of empty-1');
		expect(note).toMatch(/^---\npapersync-scans:\n {2}- empty-1\n---\n+## /);
		expect(note.endsWith('- [ ] First of empty-1\n- [ ] Last of empty-1\n\n> [!abstract]- Source\n> ![[Empty/photos/papersync-empty-1.jpg]]\n')).toBe(true);
		await waitForStatus('Papersync: synced');
		expect(await messages()).toEqual([]);
	});

	it('is said once when the field is left by pressing Sync now, and what is typed next stays', async () => {
		await openPluginSettings();
		await dismiss();
		await focusSettingsUI();
		await clearEditor();
		await (await browser.$('button=Sync now')).click();
		await rowIsShown(true);
		await browser.pause(500);
		expect(await messages()).toEqual([MESSAGE]);

		// Typed, and right after it the button that would replace it.
		await focusSettingsUI();
		await typeInto(EDITOR, 'TYPED {{ps_markdown}}');
		await pressDefault();
		await rowIsShown(false);
		await editorShows('TYPED {{ps_markdown}}');
	});

	it('is still there after the update from 0.1.8, and is filled on another computer', async () => {
		await forgetConnection();
		fs.writeFileSync(dataFile, JSON.stringify({
			settingsVersion: 5, setupComplete: true, backendType: 'folder', drivePollInterval: 30, folderPath: dir, folderType: 'custom',
			saveTo: 'custom', customFolder: 'Empty018', customFileName: 'YYYY-MM-DD', attachmentsFolder: 'Empty018/photos',
			templateString: '', downloadImages: true, lastSyncTimestamp: '', lastSyncAt: 0,
		}));
		scan('empty-2');
		await browser.execute(async () => { await (window as unknown as ObsidianWindow).app.plugins.enablePlugin('papersync'); });
		await waitForPlugin();
		await waitForStatus(PAUSED);
		await waitForMessages(1);
		await syncNow();
		expect(await filesContaining('First of empty-2')).toEqual([]);

		fs.writeFileSync(dataFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(dataFile, 'utf-8')) as object, templateString: 'FROM THE OTHER\n\n{{ps_markdown}}\n' }, null, 2));
		expect(await noteWith('First of empty-2')).toContain('FROM THE OTHER\n\n- [ ] First of empty-2');
		await waitForSyncIdle();
		expect(await statusBar()).toBe('Papersync: synced');
	});
});
