// The plugin from its first to its last moment: when it starts to import, and what has to
// happen when Obsidian quits or the plugin is turned off or updated.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as obsidian from 'obsidian';
import manifest from '../manifest.json';
import PaperSyncPlugin from '@/main';
import { DEFAULT_SETTINGS, PaperSyncSettingTab } from '@/settings';
import type { SyncEngine } from '@/sync/sync-engine';
import { STRINGS } from '@/utils/strings';
import { FakeVault } from './fake-vault';
import { deviceStorage } from './__mocks__/obsidian';
import { diskAtRest, settle } from './settle';

type QuitTasks = { addPromise: (task: Promise<unknown>) => void };

const TYPED = '{{ps_markdown}}\n\nTyped just now\n';

let dir: string;
let vault: FakeVault;
let said: string[];
let disk: { file: object; writes: number; refuses: boolean };
let layoutIsReady: () => void;
let quit: (tasks: QuitTasks) => void;
let started: PaperSyncPlugin[];
let opened: string[];

/** Obsidian starts with the plugin on, and has not read the notes of the vault yet. */
async function start(setupComplete = true): Promise<PaperSyncPlugin> {
	const app = Object.assign(vault.app, deviceStorage(setupComplete ? { 'papersync-connection': { setupComplete, backendType: 'folder', folderPath: dir, folderType: 'custom', lastSyncTimestamp: '', lastSyncAt: 0 } } : {}), {
		setting: { open: () => opened.push('Settings'), openTabById: (id: string) => opened.push(id) },
		workspace: {
			onLayoutReady: (ready: () => void) => { layoutIsReady = ready; },
			on: (_name: 'quit', callback: typeof quit) => { quit = callback; },
		},
		secretStorage: { getSecret: () => null, setSecret: () => undefined },
	});
	const plugin = new PaperSyncPlugin(app as never, { id: 'papersync', dir: 'plugins/papersync' } as never);
	started.push(plugin);
	const nothing = (): undefined => undefined;
	Object.assign(plugin, {
		loadData: () => Promise.resolve(JSON.parse(JSON.stringify(disk.file)) as unknown),
		// Obsidian does not say when a file could not be written.
		saveData: (data: object) => { disk.writes++; if (!disk.refuses) { disk.file = data; } return Promise.resolve(); },
		addSettingTab: nothing, addStatusBarItem: () => ({ setText: nothing }), addRibbonIcon: nothing, addCommand: nothing, registerEvent: nothing, registerDomEvent: nothing,
	});
	await settle(plugin.onload());
	await diskAtRest();
	return plugin;
}
const wait = (ms: number): Promise<void> => settle(new Promise((resolve) => setTimeout(resolve, ms)));
const scanArrives = (id: string): void => fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({
	version: 1, createdAt: '2026-12-23T14:30:00Z', markdown: `Text of ${id}`, confidence: 95, provider: 'p', model: 'm', imageFileName: `${id}.jpg`,
}));
const notes = (): string => [...vault.text.values()].join('\n');

beforeEach(() => {
	jest.useFakeTimers();
	dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papersync-lifecycle-'));
	vault = new FakeVault();
	said = [];
	started = [];
	opened = [];
	disk = { file: { ...DEFAULT_SETTINGS, saveTo: 'custom', customFolder: 'Notes', downloadImages: false }, writes: 0, refuses: false };
	jest.spyOn(obsidian, 'Notice').mockImplementation(function (message: string | DocumentFragment) {
		said.push(typeof message === 'string' ? message : message.textContent ?? '');
	} as never);
	jest.spyOn(PaperSyncSettingTab.prototype, 'updateSyncState').mockImplementation(() => undefined);
});
afterEach(() => {
	started.forEach((plugin) => plugin.syncEngine?.stop()); // a red test must not leave it watching
	fs.rmSync(dir, { recursive: true, force: true });
	jest.useRealTimers();
	jest.restoreAllMocks();
});

it('nothing is imported before Obsidian knows the notes of the vault', async () => {
	scanArrives('a');
	const plugin = await start();
	await wait(5_000);
	expect([plugin.syncEngine, notes()]).toEqual([null, '']);
	layoutIsReady();
	await wait(3_000);
	expect(notes()).toContain('Text of a');
	plugin.onunload();
});

describe('text that was typed and not finished is saved', () => {
	it('when Obsidian quits, which waits for it', async () => {
		const plugin = await start();
		plugin.settings.templateString = TYPED;
		const tasks: Array<Promise<unknown>> = [];
		quit({ addPromise: (task) => tasks.push(task) });
		await Promise.all(tasks);
		expect(disk.file).toMatchObject({ templateString: TYPED });
		plugin.onunload();
	});

	it('when the plugin is turned off or updated', async () => {
		const plugin = await start();
		plugin.settings.templateString = TYPED;
		plugin.onunload();
		await wait(0);
		expect(disk.file).toMatchObject({ templateString: TYPED });
	});
});

describe('once the plugin is turned off', () => {
	it('nothing is imported any more, not even by the engine that was running', async () => {
		const plugin = await start();
		layoutIsReady();
		await wait(3_000);
		const engine = plugin.syncEngine as SyncEngine;
		plugin.onunload();
		scanArrives('late');
		await settle(engine.forceSyncNow());
		await wait(30_000);
		expect(notes()).toBe('');
		expect(jest.getTimerCount()).toBe(0);
	});

	it('settings that could not be saved are not tried again', async () => {
		const plugin = await start();
		disk.refuses = true;
		plugin.settings.templateString = TYPED;
		await settle(plugin.saveSettings());
		expect(said).toEqual([STRINGS.NOTICE_SETTINGS_UNSAVED]);
		plugin.onunload();
		await wait(0);
		const { writes } = disk;
		await wait(60_000);
		expect(disk.writes).toBe(writes);
	});
});

it('nothing is imported or saved when the plugin is turned off before Obsidian knows the notes', async () => {
	Object.assign(disk.file, { saveTo: '' }); // where scans go is decided, and saved, by the first import
	scanArrives('a');
	const plugin = await start();
	plugin.onunload();
	await diskAtRest();
	const { writes } = disk;
	layoutIsReady();
	await wait(5_000);
	expect([plugin.syncEngine, notes(), disk.writes]).toEqual([null, '', writes]);
});

it('an error is said again when sync was started again and still has it', async () => {
	const plugin = await start();
	fs.rmSync(dir, { recursive: true });
	for (const times of [1, 2]) {
		await settle(plugin.startSync());
		await wait(6_000);
		expect(said).toEqual(Array(times).fill(STRINGS.NOTICE_FOLDER_MISSING));
	}
	plugin.onunload();
});

it('the first start opens Settings half a second later, unless the plugin is off again by then', async () => {
	disk.file = { ...DEFAULT_SETTINGS };
	(await start(false)).onunload();
	await wait(1_000);
	expect(opened).toEqual([]);
	await start(false);
	await wait(1_000);
	expect(opened).toEqual(['Settings', 'papersync']);
});

it('on an Obsidian that is too old it says so, and nothing else happens', async () => {
	jest.mocked(obsidian.requireApiVersion).mockReturnValueOnce(false);
	scanArrives('a');
	layoutIsReady = () => undefined;
	const plugin = await start();
	expect(obsidian.requireApiVersion).toHaveBeenLastCalledWith(manifest.minAppVersion);
	expect(said).toEqual([STRINGS.NOTICE_OBSIDIAN_VERSION]);
	layoutIsReady();
	await wait(5_000);
	plugin.onunload();
	await diskAtRest();
	expect([plugin.syncEngine, notes(), disk.writes]).toEqual([null, '', 0]);
});
