// While the Papersync template is empty nothing is imported: every scan waits, and the user
// is told. The real plugin and engine, a real folder, a vault that keeps what is written.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as obsidian from 'obsidian';
import { LOOK_AFTER_MS, SyncEngine } from '@/sync/sync-engine';
import { SyncState } from '@/sync/sync-state';
import type { ScanListing, ScanReference, SyncBackend } from '@/sync/sync-backend';
import type { ScanFile } from '@/validation/scan-file-schema';
import { ErrorHandler } from '@/errors/error-handler';
import { HttpStatusError } from '@/errors/sync-error';
import { STRINGS } from '@/utils/strings';
import PaperSyncPlugin from '@/main';
import { DEFAULT_SETTINGS, PaperSyncSettingTab } from '@/settings';
import type { PluginSettings } from '@/settings';
import { FakeVault } from '../fake-vault';
import { realTick, settle } from '../settle';

const NOTE = 'Notes/2026-12-23.md';
const EMPTY = STRINGS.NOTICE_TEMPLATE_EMPTY;
const PAUSED = 'Papersync: paused, the template is empty';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

let dir: string;
let vault: FakeVault;
let said: string[];
let shown: Array<{ text: string; containerEl: HTMLElement }>;
let stops: Array<() => void>;

const json = (id: string): object => ({
	version: 1, createdAt: '2026-12-23T14:30:00Z', markdown: `Text of ${id}`, confidence: 95, provider: 'p', model: 'm', imageFileName: `${id}.jpg`,
});
function scanArrives(id: string, photo = true): void {
	fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(json(id)));
	if (photo) { fs.writeFileSync(path.join(dir, `${id}.jpg`), `photo of ${id}`); }
}
const source = (id: string): string => fs.readFileSync(path.join(dir, `${id}.json`), 'utf-8');
const noteText = (): string => vault.text.get(NOTE) ?? '';

// In steps, so that the disk gets its turn too.
async function wait(ms: number): Promise<void> {
	const step = Math.max(500, ms / 60);
	for (let left = ms; left > 0; left -= step) { await jest.advanceTimersByTimeAsync(Math.min(step, left)); await realTick(); }
}

// For what has to happen: however long the disk takes. A pass is over once the status bar
// says so; one that still runs would speak up in the next test.
async function until(check: () => boolean): Promise<void> {
	for (let turn = 0; turn < 2_000 && !check(); turn++) { await jest.advanceTimersByTimeAsync(100); await realTick(); }
	expect(check()).toBe(true);
}

// The computer sleeps, which stops timers but not the clock, and is awake for an hour again.
async function sleep(ms: number): Promise<void> {
	jest.setSystemTime(Date.now() + ms);
	await wait(HOUR);
}

beforeEach(() => {
	jest.useFakeTimers();
	jest.setSystemTime(new Date('2026-12-24T08:00:00Z'));
	dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papersync-empty-'));
	vault = new FakeVault({ 'Other.md': 'Mine' });
	[said, shown, stops] = [[], [], []];
	jest.spyOn(obsidian, 'Notice').mockImplementation(function (this: object, message: string | DocumentFragment) {
		const notice = { text: typeof message === 'string' ? message : message.textContent ?? '', containerEl: document.createElement('div') };
		said.push(notice.text);
		shown.push(notice);
		return Object.assign(this, notice, { hide: () => { shown = shown.filter((other) => other !== notice); } });
	} as never);
	Object.defineProperty(window.navigator, 'onLine', { value: true, configurable: true });
});
afterEach(() => {
	stops.forEach((stop) => stop());
	fs.rmSync(dir, { recursive: true, force: true });
	jest.useRealTimers();
	jest.restoreAllMocks();
});
jest.setTimeout(20_000);

interface Running {
	plugin: PaperSyncPlugin;
	disk: { file: Record<string, unknown> };
	bar: () => string;
	openSettings: jest.Mock;
	/** What Obsidian does with the command. */
	syncNow: () => Promise<void>;
	/** The template field is left with this in it. */
	finish: (templateString: string) => Promise<void>;
	quit: () => void;
}

/** Obsidian starts with this in data.json. */
async function obsidianStarts(settings: Partial<PluginSettings>, disk: Running['disk'] = { file: {} }): Promise<Running> {
	disk.file = { ...DEFAULT_SETTINGS, saveTo: 'custom', customFolder: 'Notes', attachmentsFolder: 'Photos', setupComplete: true, backendType: 'folder', folderPath: dir, ...disk.file, ...settings };
	const app = Object.assign(vault.app, { workspace: { onLayoutReady: (ready: () => void) => ready() }, secretStorage: { getSecret: () => null, setSecret: () => undefined } });
	const plugin = new PaperSyncPlugin(app as never, { id: 'papersync', dir: 'plugins/papersync' } as never);
	const openSettings = jest.fn().mockResolvedValue(undefined);
	let bar = '';
	Object.assign(plugin, {
		loadData: () => Promise.resolve(JSON.parse(JSON.stringify(disk.file)) as unknown),
		saveData: (data: Record<string, unknown>) => { disk.file = data; return Promise.resolve(); },
		openSettings,
		statusBarEl: { setText: (text: string) => { bar = text; } },
	});
	await plugin.loadSettings();
	await (plugin as unknown as { initAsync: () => Promise<void> }).initAsync();
	const quit = (): void => { plugin.onunload(); };
	stops.push(quit);
	await wait(3_000);
	return {
		plugin, disk, openSettings, quit,
		bar: () => bar,
		syncNow: () => settle((plugin as unknown as { forceSyncNow: () => Promise<void> }).forceSyncNow()),
		finish: async (templateString) => { plugin.settings.templateString = templateString; await settle(plugin.saveSettings()); await wait(3_000); },
	};
}

describe('while the template is empty', () => {
	it.each([
		['photos are saved', '', { downloadImages: true }],
		['photos are not saved', '', { downloadImages: false }],
		['it holds white space only', ' \n\t\n', {}],
	])('nothing changes in the vault or the folder when %s, and all of it comes in once it is filled', async (_name, templateString, settings) => {
		scanArrives('a');
		scanArrives('late', false);
		const files = [source('a'), source('late')];
		const before = vault.snapshot();
		const { plugin, syncNow, bar, finish } = await obsidianStarts({ templateString, ...settings });
		scanArrives('b');
		await wait(200_000);
		await syncNow();
		await settle(plugin.syncEngine!.retryStuck());
		await settle(plugin.syncEngine!.addWithoutPhoto());
		await wait(200_000);
		expect(vault.snapshot()).toBe(before);
		expect([source('a'), source('late')]).toEqual(files);
		expect(bar()).toBe(PAUSED);
		expect(new Set(said)).toEqual(new Set([EMPTY]));

		fs.writeFileSync(path.join(dir, 'late.jpg'), 'photo of late');
		await finish('{{ps_markdown}}\n');
		await until(() => bar() === 'Papersync: synced' && ['a', 'b', 'late'].every((id) => noteText().includes(`Text of ${id}`)));
		for (const id of ['a', 'b', 'late']) { expect(noteText().split(`Text of ${id}`)).toHaveLength(2); }
		expect(shown.map(({ text }) => text)).not.toContain(EMPTY);
	});

	it('it is said when Obsidian starts, at most once a day while a scan waits, and at the next start', async () => {
		scanArrives('a');
		const first = await obsidianStarts({ templateString: '' });
		expect(said).toEqual([EMPTY]);
		await sleep(DAY - 2 * HOUR);
		expect(said).toHaveLength(1);
		await sleep(HOUR);
		expect(said).toHaveLength(2);
		await sleep(HOUR);
		expect(said).toHaveLength(2);
		await sleep(3 * DAY);
		expect(said).toHaveLength(3);
		first.quit();
		await obsidianStarts({}, first.disk);
		expect(said).toHaveLength(4);
		expect(new Set(said)).toEqual(new Set([EMPTY]));
	});

	it('not again when no scan waits, or when that cannot be found out', async () => {
		const { plugin } = await obsidianStarts({ templateString: '' });
		await sleep(DAY);
		expect(said).toEqual([EMPTY]);
		scanArrives('a');
		jest.spyOn((plugin.syncEngine as unknown as { backend: SyncBackend }).backend, 'discoverUnsynced').mockRejectedValue(new Error('offline'));
		await sleep(DAY);
		expect(said).toEqual([EMPTY]);
	});

	it('Sync now always answers with it, in place of the message that is still there', async () => {
		const { syncNow } = await obsidianStarts({ templateString: '' });
		await syncNow();
		await syncNow();
		expect(said).toEqual([EMPTY, EMPTY, EMPTY]);
		expect(shown).toHaveLength(1);
		Object.defineProperty(window.navigator, 'onLine', { value: false, configurable: true });
		await syncNow();
		expect(said).toHaveLength(4);
	});

	it('a click on the message opens the settings', async () => {
		const { openSettings } = await obsidianStarts({ templateString: '' });
		shown[0]!.containerEl.click();
		expect(openSettings).toHaveBeenCalledTimes(1);
	});

	it('Settings says the same, and an error is still an error', async () => {
		const { plugin, bar } = await obsidianStarts({ templateString: '' });
		const syncDesc = document.createElement('div');
		const tab = Object.assign(Object.create(PaperSyncSettingTab.prototype) as object, {
			plugin, openScans: [], shownLoss: null, getLossKey: () => '', setSyncBusy: () => undefined, syncButton: document.createElement('button'), syncDesc,
		}) as unknown as PaperSyncSettingTab;
		tab.updateSyncState();
		expect(syncDesc.textContent).toBe('Paused, the template is empty');
		fs.rmSync(dir, { recursive: true });
		await wait(10_000);
		tab.updateSyncState();
		expect(syncDesc.textContent).toBe(STRINGS.NOTICE_FOLDER_MISSING);
		expect(bar()).toBe('Papersync: error');
		fs.mkdirSync(dir);
		await until(() => bar() === PAUSED);
	});

	it('any other template is the user\'s own choice', async () => {
		scanArrives('a');
		const { bar } = await obsidianStarts({ templateString: 'A page came in' });
		await until(() => noteText().includes('A page came in') && bar() === 'Papersync: synced');
		expect(said).not.toContain(EMPTY);
	});
});

describe('it becomes empty', () => {
	it('only when the edit is finished, and then it is said at once', async () => {
		const { plugin, bar, finish, syncNow } = await obsidianStarts({ templateString: 'Before {{ps_markdown}}' });
		plugin.settings.templateString = '';
		scanArrives('typing');
		await syncNow();
		expect(noteText()).toContain('Before Text of typing');
		expect(said).not.toContain(EMPTY);

		await finish('');
		expect(said.filter((text) => text === EMPTY)).toHaveLength(1);
		expect(bar()).toBe(PAUSED);
		await finish('  ');
		expect(said.filter((text) => text === EMPTY)).toHaveLength(1);
	});

	it('and is filled again on another computer: both arrive with the settings file', async () => {
		const { plugin, disk, bar } = await obsidianStarts({ templateString: 'Mine {{ps_markdown}}' });
		disk.file = { ...disk.file, templateString: '' };
		await settle(plugin.onExternalSettingsChange());
		scanArrives('a');
		await wait(3_000);
		expect([bar(), noteText(), said]).toEqual([PAUSED, '', [EMPTY]]);
		disk.file = { ...disk.file, templateString: 'Theirs {{ps_markdown}}' };
		await settle(plugin.onExternalSettingsChange());
		await until(() => noteText().includes('Theirs Text of a') && bar() === 'Papersync: synced');
	});

	it('on another computer while it is edited here: one message, and the choice decides', async () => {
		const { plugin, disk, bar } = await obsidianStarts({ templateString: 'Before {{ps_markdown}}' });
		plugin.settings.templateString = 'Typed here {{ps_markdown}}';
		disk.file = { ...disk.file, templateString: '' };
		await settle(plugin.onExternalSettingsChange());
		scanArrives('a');
		await wait(3_000);
		expect(shown.map(({ text }) => text)).toEqual([EMPTY]);
		expect([plugin.hasTemplateConflict, bar(), noteText()]).toEqual([true, PAUSED, '']);
		await settle(plugin.resolveTemplateConflict('mine'));
		await until(() => noteText().includes('Typed here Text of a') && bar() === 'Papersync: synced');
	});

	it('sync is turned off, and the message goes', async () => {
		const { plugin } = await obsidianStarts({ templateString: '' });
		plugin.detachSync();
		expect(shown).toEqual([]);
	});
});

// The engine alone, with a source that does what the test needs.
describe('it becomes empty while', () => {
	const at = (hour: number): string => `2026-12-23T${String(hour).padStart(2, '0')}:00:00.000Z`;
	const config = { templateString: '{{ps_markdown}}', saveTo: 'custom' as const, customFolder: 'Notes', customFileName: 'YYYY-MM-DD', attachmentsFolder: '', downloadImages: false };

	class Drive {
		cursor = '';
		opened: string[] = [];
		marked: string[] = [];
		onOpen: (id: string) => void = () => undefined;
		onList: () => void = () => undefined;
		polled!: { failed: (err: unknown) => void; succeeded: (listing: ScanListing) => void };
		found!: (listing: ScanListing) => Promise<void>;
		constructor(readonly files: Record<string, string>) {}
		list(): ScanListing {
			return Object.assign(Object.entries(this.files).filter(([, created]) => created > this.cursor)
				.map(([id, createdTime]): ScanReference => ({ id, jsonPath: id, imagePath: '', createdTime, revision: 'r' })), { from: this.cursor });
		}
		readonly backend: SyncBackend = {
			polls: true,
			setOnPollResult: (result) => { this.polled = result as Drive['polled']; },
			setOnScanDiscovered: (found) => { this.found = found; },
			discoverUnsynced: () => { this.onList(); return Promise.resolve(this.list()); },
			fetchScan: (ref) => { this.opened.push(ref.id); this.onOpen(ref.id); return Promise.resolve(json(ref.id) as unknown as ScanFile); },
			fetchImage: () => Promise.resolve(null),
			markSynced: (ref) => { this.marked.push(ref.id); return Promise.resolve(); },
			updateLastSyncTimestamp: (timestamp) => { this.cursor = timestamp; },
			start: () => undefined,
			stop: () => undefined,
		};
	}
	function run(drive: Drive): { engine: SyncEngine; state: SyncState; set: (templateString: string) => void } {
		const cfg = { ...config };
		const state = new SyncState('');
		const engine = new SyncEngine(drive.backend, vault.app, cfg, new ErrorHandler(), state);
		stops.push(() => engine.stop());
		engine.start();
		return { engine, state, set: (templateString) => { cfg.templateString = templateString; engine.checkTemplate(); } };
	}

	it('scans come down: the rest waits, and Drive goes on from there', async () => {
		const drive = new Drive({ a: at(8), b: at(9), c: at(10) });
		const { engine, state, set } = run(drive);
		drive.onOpen = (id) => { if (id === 'b') { set(''); } };
		await settle(engine.forceSyncNow());
		expect(drive.marked).toEqual(['a']);
		expect(noteText()).not.toMatch(/Text of [bc]/);
		expect([drive.cursor, state.lastSyncTimestamp]).toEqual([at(8), at(8)]);
		expect(drive.opened).toEqual(['a', 'b']);

		// Polls list them and leave them alone.
		for (let poll = 0; poll < 5; poll++) { await settle(drive.found(drive.list())); }
		expect(drive.opened).toEqual(['a', 'b']);
		expect([drive.cursor, state.lastSyncTimestamp]).toEqual([at(8), at(8)]);

		drive.onOpen = () => undefined;
		set('{{ps_markdown}}');
		await wait(3_000);
		expect(noteText()).toMatch(/Text of a[^]*Text of b[^]*Text of c/);
		expect(state.lastSyncTimestamp).toBe(at(10));
	});

	it.each([['none', {}], ['some', { a: at(8) }]])('Sync now asks the source, with %s there: nothing is said to be synced', async (_name, files) => {
		const drive = new Drive(files);
		const { engine, state, set } = run(drive);
		drive.onList = () => set('');
		await settle(engine.forceSyncNow());
		expect(said).toEqual([]);
		expect(drive.opened).toEqual([]);
		expect(state.lastSyncCompletedAt).toBe(0);
	});

	it('the last scan of a Sync now comes down', async () => {
		const drive = new Drive({ a: at(8) });
		const { engine, set } = run(drive);
		drive.onOpen = () => set('');
		await settle(engine.forceSyncNow());
		expect(said).toEqual([STRINGS.NOTICE_SYNCING(1)]);
	});

	it('Drive could not be reached: the error goes once it can be, with scans there or not', async () => {
		const drive = new Drive({});
		const { state, set } = run(drive);
		set('');
		for (const answer of [() => drive.polled.succeeded(drive.list()), () => drive.found(drive.list())]) {
			drive.polled.failed(new HttpStatusError(403, 'refused'));
			expect(state.status).toBe('error');
			await answer();
			expect([state.status, state.snapshot.templateEmpty]).toEqual(['idle', true]);
			await answer();
		}
	});

	it('a scan was just written: it is put back after another plugin took it out only once there is a template', async () => {
		const drive = new Drive({ a: at(8) });
		const { engine, set } = run(drive);
		await settle(engine.forceSyncNow());
		vault.put(NOTE, 'The other plugin\'s text\n');
		set('');
		await wait(LOOK_AFTER_MS * 3);
		expect(noteText()).toBe('The other plugin\'s text\n');
		drive.onOpen = () => set('');
		set('{{ps_markdown}}');
		await wait(LOOK_AFTER_MS * 3);
		expect(noteText()).toBe('The other plugin\'s text\n');
		drive.onOpen = () => undefined;
		set('{{ps_markdown}}');
		await wait(LOOK_AFTER_MS * 3);
		expect(noteText()).toContain('Text of a');
	});

	it('sync is stopped: a later edit does nothing', () => {
		const drive = new Drive({ a: at(8) });
		const { engine, state, set } = run(drive);
		engine.stop();
		set('');
		expect(state.snapshot.templateEmpty).toBe(false);
		expect(jest.getTimerCount()).toBe(0);
	});
});
