// Nothing is written until the photo is saved. Real folder, real engine, a vault that keeps
// what is written. A second engine on the same vault stands for a restart or another computer.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as obsidian from 'obsidian';
import { FolderBackend } from '@/sync/folder-backend';
import { LOOK_AFTER_MS, SyncEngine } from '@/sync/sync-engine';
import { SyncState } from '@/sync/sync-state';
import type { ScanListing, ScanReference, SyncBackend } from '@/sync/sync-backend';
import type { ScanFile } from '@/validation/scan-file-schema';
import { ErrorHandler } from '@/errors/error-handler';
import { createSyncError } from '@/errors/sync-error';
import { STRINGS } from '@/utils/strings';
import PaperSyncPlugin from '@/main';
import { PaperSyncSettingTab } from '@/settings';
import { FakeVault } from '../fake-vault';
import { diskAtRest, realTick, settle } from '../settle';

const NOTE = 'Daily/2026-12-23.md';
const PHOTO = 'Attachments/papersync-scan.jpg';
const ADDED = 'Papersync: added 1 scan to 2026-12-23';
const config = {
	templateString: '{{ps_separator}}\n\n## {{ps_scan_time}}\n\n{{ps_markdown}}\n\n> [!abstract]- Source\n> ![[{{ps_image_file}}]]\n',
	saveTo: 'daily' as const, customFolder: '', customFileName: '', attachmentsFolder: 'Attachments', downloadImages: true,
};
const WHOLE = `- [ ] Text of scan\n\n> [!abstract]- Source\n> ![[${PHOTO}]]\n`;

let dir: string;
let vault: FakeVault;
let notices: string[];
let engines: SyncEngine[];

interface Computer { engine: SyncEngine; state: SyncState; sync: (quiet?: boolean) => Promise<void> }
function computer(backend: SyncBackend = new FolderBackend(dir), cfg = config): Computer {
	const state = new SyncState('');
	const engine = new SyncEngine(backend, vault.app, cfg, new ErrorHandler(), state);
	engines.push(engine);
	return { engine, state, sync: (quiet = true) => settle(engine.forceSyncNow({ quiet })) };
}
const json = (id: string, extra: object = {}): object => ({
	version: 1, createdAt: '2026-12-23T14:30:00Z', markdown: `- [ ] Text of ${id}`, confidence: 95, provider: 'p', model: 'm', imageFileName: `${id}.jpg`, ...extra,
});
const writeText = (id = 'scan', extra: object = {}): void => fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(json(id, extra)));
const photoArrives = (id = 'scan', bytes = `photo of ${id}`): void => fs.writeFileSync(path.join(dir, `${id}.jpg`), bytes);
const source = (id = 'scan'): string => fs.readFileSync(path.join(dir, `${id}.json`), 'utf-8');
const synced = (id = 'scan'): boolean => (JSON.parse(source(id)) as { synced?: boolean }).synced === true;
// Long waits in bigger steps: the disk still gets its turn after each.
async function wait(ms: number): Promise<void> {
	const step = ms > 60_000 ? 5_000 : 1_000;
	for (let left = ms; left > 0; left -= step) { await jest.advanceTimersByTimeAsync(Math.min(step, left)); await diskAtRest(); }
}

beforeEach(() => {
	jest.useFakeTimers();
	jest.setSystemTime(new Date('2026-12-24T08:00:00Z'));
	dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papersync-photo-'));
	vault = new FakeVault({ 'T.md': '# Day\n', 'Other.md': 'Mine' });
	vault.corePlugins['daily-notes'] = { enabled: true, instance: { options: { folder: 'Daily', format: 'YYYY-MM-DD', template: 'T' } } };
	notices = [];
	engines = [];
	jest.spyOn(obsidian, 'Notice').mockImplementation(function (m: string | DocumentFragment) {
		notices.push(typeof m === 'string' ? m : (m.textContent ?? ''));
	} as never);
	Object.defineProperty(window.navigator, 'onLine', { value: true, configurable: true });
});
afterEach(() => {
	for (const { stop } of engines.map((engine) => ({ stop: () => engine.stop() }))) { stop(); }
	fs.rmSync(dir, { recursive: true, force: true });
	jest.useRealTimers();
	jest.restoreAllMocks();
});


describe('while the photo is not there', () => {
	it('nothing at all changes in the vault, however long it takes and through a restart; then the scan comes whole, by itself', async () => {
		writeText();
		const [before, file] = [vault.snapshot(), source()];
		const first = computer();
		await first.sync();
		await wait(200_000);
		first.engine.stop();
		const second = computer();
		await second.sync();
		await wait(200_000);
		await second.sync(false);
		expect(vault.snapshot()).toBe(before);
		expect(source()).toBe(file);
		expect(second.state.pendingCount).toBe(1);
		expect(notices.join()).not.toMatch(/synced|syncing|added/);

		notices = [];
		photoArrives();
		await wait(600_000);
		expect(vault.text.get(NOTE)).toMatch(/^---\npapersync-scans:\n {2}- scan\n---\n# Day\n\n\*\*\*\n\n## /);
		expect(vault.text.get(NOTE)!.endsWith(WHOLE)).toBe(true);
		expect(Buffer.from(vault.binary.get(PHOTO)!).toString()).toBe('photo of scan');
		expect(synced()).toBe(true);
		expect(notices).toEqual([ADDED]);
		expect([second.state.pendingCount, second.state.snapshot.latePhotos]).toEqual([0, []]);
	});

	it.each([
		['is empty', () => photoArrives('scan', '')],
		['has not been downloaded from the cloud', () => fs.writeFileSync(path.join(dir, '.scan.jpg.icloud'), 'x')],
	])('nor when it %s', async (_name, act) => {
		writeText();
		act();
		const before = vault.snapshot();
		const { sync, state } = computer();
		await sync();
		await wait(100_000);
		expect(vault.snapshot()).toBe(before);
		expect(state.pendingCount).toBe(1);
		expect(synced()).toBe(false);
		photoArrives();
		await wait(400_000);
		expect(vault.text.get(NOTE)).toContain(WHOLE);
	});

	it('the scans before and after it go in, and Sync now says that one is waiting', async () => {
		for (const id of ['a', 'scan', 'z']) { writeText(id); }
		photoArrives('a');
		photoArrives('z');
		const { sync, state } = computer();
		await sync();
		expect(vault.frontmatter(NOTE)).toEqual({ 'papersync-scans': ['a', 'z'] });
		expect(notices).toEqual([STRINGS.NOTICE_SYNCING(2), 'Papersync: added 2 scans to 2026-12-23']);
		notices = [];
		await sync(false);
		expect(notices).toEqual([STRINGS.NOTICE_WAITING_FOR_PHOTO(1)]);
		expect(state.pendingCount).toBe(1);
	});

	it('a scan taken out of the folder is not waited for any more', async () => {
		writeText();
		const { sync, state } = computer();
		await sync();
		await wait(120_000);
		expect(state.snapshot.latePhotos).toEqual(['scan']);
		fs.rmSync(path.join(dir, 'scan.json'));
		await wait(600_000);
		expect([state.pendingCount, state.snapshot.latePhotos]).toEqual([0, []]);
		expect(jest.getTimerCount()).toBe(0);
	});
});

describe('the photo is saved first', () => {
	it('when it cannot be saved nothing is written, and the scan is tried again', async () => {
		writeText();
		photoArrives();
		vault.diskFull = 3;
		const backend = new FolderBackend(dir);
		const downloads = jest.spyOn(backend, 'fetchImage');
		const { sync } = computer(backend);
		await sync();
		expect(downloads).toHaveBeenCalledTimes(1);
		expect(vault.files.has(NOTE)).toBe(false);
		expect(vault.folders).not.toContain('Daily');
		expect(synced()).toBe(false);
		vault.diskFull = null;
		// The rest of it goes into the same file.
		await wait(60_000);
		expect(vault.text.get(NOTE)).toContain(WHOLE);
		expect([...vault.binary.keys()]).toEqual([PHOTO]);
		expect(vault.binary.get(PHOTO)!.byteLength).toBe('photo of scan'.length);
	});

	it('when the note cannot be written, the next try uses the same photo', async () => {
		writeText();
		photoArrives();
		const app = vault.app;
		const create = jest.spyOn(app.vault, 'create').mockRejectedValue(new Error('EACCES'));
		const engine = new SyncEngine(new FolderBackend(dir), app, config, new ErrorHandler(), new SyncState(''));
		engines.push(engine);
		await settle(engine.forceSyncNow({ quiet: true }));
		expect([[...vault.binary.keys()], vault.files.has(NOTE), synced()]).toEqual([[PHOTO], false, false]);
		create.mockRestore();
		await wait(60_000);
		expect(vault.text.get(NOTE)).toContain(WHOLE);
		expect([...vault.binary.keys()]).toEqual([PHOTO]);
	});

	it('and text and photo go into the note in one step', async () => {
		vault.put(NOTE, 'Mine\n');
		writeText();
		photoArrives();
		const app = vault.app;
		const written: string[] = [];
		const { process } = app.vault;
		app.vault.process = (async (file: obsidian.TFile, fn: (data: string) => string) => { const next = await process(file, fn); written.push(next); return next; });
		const engine = new SyncEngine(new FolderBackend(dir), app, config, new ErrorHandler(), new SyncState(''));
		engines.push(engine);
		await settle(engine.forceSyncNow({ quiet: true }));
		expect(written).toHaveLength(1);
		expect(written[0]).toContain(WHOLE);
	});
});

describe('attachments kept beside the note', () => {
	const beside = { ...config, attachmentsFolder: '' };
	const pictures = (): string[] => [...vault.binary.keys()];

	it.each([
		['./assets', 'T', 'Daily/assets/'], ['./assets', '', 'Daily/assets/'], ['./', 'T', 'Daily/'], ['.', '', 'Daily/'], ['Files', 'T', 'Files/'], ['/', '', ''],
	])('with "%s" and the template "%s" the first photo of a day goes where the next one goes', async (setting, template, folder) => {
		vault.attachmentSetting = setting;
		(vault.corePlugins['daily-notes'] as { instance: { options: { template: string } } }).instance.options.template = template;
		const { sync } = computer(undefined, beside);
		for (const id of ['one', 'two']) { writeText(id); photoArrives(id); await sync(); }
		expect(pictures()).toEqual([`${folder}papersync-one.jpg`, `${folder}papersync-two.jpg`]);
	});

	it('a note in the vault root', async () => {
		vault.attachmentSetting = './';
		(vault.corePlugins['daily-notes'] as { instance: { options: { folder: string } } }).instance.options.folder = '';
		writeText();
		photoArrives();
		await computer(undefined, beside).sync();
		expect(pictures()).toEqual(['papersync-scan.jpg']);
	});

	it('Obsidian is asked as before when its setting cannot be read', async () => {
		vault.attachmentSetting = null;
		writeText();
		photoArrives();
		await computer(undefined, beside).sync();
		expect(pictures()).toEqual(['papersync-scan.jpg']);
	});

	it.each([['stays', ''], ['is moved by its template', 'Journal/2026-12-23.md']])('a note that is busy first and %s: one photo, however often it is tried', async (_name, moved) => {
		vault.attachmentSetting = './assets';
		vault.put('T.md', '# <% question %>\n');
		const pending = new Set<string>();
		vault.community['templater-obsidian'] = { templater: { files_with_pending_templates: pending } };
		vault.onCreate = (file) => { if (file.path === NOTE) { pending.add(NOTE); } };
		writeText();
		photoArrives();
		await computer(undefined, beside).sync();
		expect(pictures()).toEqual(['Daily/assets/papersync-scan.jpg']);
		if (moved) { vault.rename(NOTE, moved); }
		vault.text.set(moved || NOTE, '# Fine\n');
		pending.clear();
		await wait(100_000);
		expect(vault.text.get(moved || NOTE)).toContain('Text of scan\n\n> [!abstract]- Source\n> ![[Daily/assets/papersync-scan.jpg]]\n');
		expect(pictures()).toEqual(['Daily/assets/papersync-scan.jpg']);
	});

	it('Obsidian quits after the text and before its name: the scan is in the note once', async () => {
		vault.attachmentSetting = './assets';
		writeText();
		photoArrives();
		const app = vault.app;
		jest.spyOn(app.fileManager, 'processFrontMatter').mockRejectedValue(new Error('quit'));
		const engine = new SyncEngine(new FolderBackend(dir), app, beside, new ErrorHandler(), new SyncState(''));
		await settle(engine.forceSyncNow({ quiet: true }));
		engine.stop();
		fs.writeFileSync(path.join(dir, 'scan.json'), JSON.stringify(json('scan')));
		await computer(undefined, beside).sync();
		expect(vault.text.get(NOTE)!.split('Text of scan')).toHaveLength(2);
		expect(vault.frontmatter(NOTE)).toEqual({ 'papersync-scans': ['scan'] });
	});
});

describe('Add without photo', () => {
	it('is offered once the photo is late, for exactly those, and adds their text without a Source block', async () => {
		writeText();
		writeText('other');
		const { engine, sync, state } = computer();
		await sync();
		expect(state.snapshot.latePhotos).toEqual([]);
		await settle(engine.addWithoutPhoto());
		expect(vault.files.has(NOTE)).toBe(false);
		notices = [];
		await wait(60_000);
		expect(state.snapshot.latePhotos).toEqual(['other', 'scan']);
		expect(notices).toEqual([STRINGS.NOTICE_PHOTO_LATE(2)]);
		writeText('fresh');
		await sync();

		notices = [];
		await settle(engine.addWithoutPhoto());
		const note = vault.text.get(NOTE)!;
		expect(vault.frontmatter(NOTE)).toEqual({ 'papersync-scans': ['other', 'scan'] });
		expect(note.endsWith('- [ ] Text of scan\n')).toBe(true);
		expect(note).not.toContain('Source');
		expect([synced('scan'), synced('other'), synced('fresh')]).toEqual([true, true, false]);
		expect(notices).toEqual(['Papersync: added 2 scans to 2026-12-23']);
		expect(state.snapshot.latePhotos).toEqual([]);

		// Its look afterwards, and a photo that comes after all, change nothing.
		photoArrives();
		await wait(LOOK_AFTER_MS);
		await sync();
		expect(vault.text.get(NOTE)).toBe(note);
		expect(vault.binary.size).toBe(0);
	});

	it('one that is written over by another plugin comes back as it was, without a photo', async () => {
		writeText();
		const { engine, sync } = computer();
		await sync();
		await wait(60_000);
		await settle(engine.addWithoutPhoto());
		vault.text.set(NOTE, 'Mine\n');
		await wait(LOOK_AFTER_MS);
		expect(vault.text.get(NOTE)).toContain('Text of scan');
		expect(vault.text.get(NOTE)).not.toContain('Source');
	});

	it('a photo that came in the meantime is taken along', async () => {
		writeText();
		const backend = new FolderBackend(dir);
		const looks = jest.spyOn(backend, 'discoverUnsynced');
		const { engine, state, sync } = computer(backend);
		await sync();
		await wait(60_000);
		// The look into the folder that the end of the minute started has not seen the photo.
		await Promise.all(looks.mock.results.map(({ value }) => value as Promise<unknown>));
		do { await realTick(); } while (state.isSyncing);
		photoArrives();
		await settle(engine.addWithoutPhoto());
		expect(vault.text.get(NOTE)).toContain(WHOLE);
	});
});

it('photos that become late within seconds of each other are said together, one much later by itself', async () => {
	const { sync, state } = computer();
	for (const [id, after] of [['a', 0], ['b', 300], ['c', 4_000], ['d', 20_000]] as const) {
		await jest.advanceTimersByTimeAsync(after);
		writeText(id);
		await sync();
	}
	// 24.3 s have passed since the first one was seen.
	await wait(35_000);
	expect([notices, state.snapshot.latePhotos]).toEqual([[], []]);
	await wait(3_000);
	expect([notices, state.snapshot.latePhotos]).toEqual([[STRINGS.NOTICE_PHOTO_LATE(3)], ['a', 'b', 'c']]);
	await wait(60_000);
	expect([notices, state.snapshot.latePhotos]).toEqual([[STRINGS.NOTICE_PHOTO_LATE(3), STRINGS.NOTICE_PHOTO_LATE(1)], ['a', 'b', 'c', 'd']]);
});

it('the message about a late photo is said once for each scan, not again after a restart', async () => {
	writeText();
	const first = computer();
	await first.sync();
	await wait(300_000);
	first.engine.stop();
	writeText('other');
	const second = computer();
	await second.sync(false);
	notices = notices.filter((notice) => notice !== STRINGS.NOTICE_WAITING_FOR_PHOTO(2));
	await wait(300_000);
	expect(notices).toEqual([STRINGS.NOTICE_PHOTO_LATE(1), STRINGS.NOTICE_PHOTO_LATE(1)]);
	expect(vault.storage['papersync-photo-told']).toEqual(['scan', 'other']);
});

it('with photos off the text goes in at once', async () => {
	writeText();
	const { sync } = computer(undefined, { ...config, downloadImages: false });
	await sync();
	expect(vault.text.get(NOTE)!.endsWith('- [ ] Text of scan\n')).toBe(true);
	expect(vault.binary.size).toBe(0);
});

it.each([['no photo comes', '', false], ['nor one it can use', '../x.jpg', false], ['a photo with its own name comes in time', '', true]])('a scan file that names no photo waits a minute, then goes in (%s)', async (_name, name, comes) => {
	writeText('scan', { imageFileName: name });
	const before = vault.snapshot();
	const { sync } = computer();
	await sync();
	await wait(30_000);
	expect(vault.snapshot()).toBe(before);
	if (comes) { photoArrives(); }
	await wait(40_000);
	expect(vault.text.get(NOTE)).toContain('Text of scan');
	expect(vault.text.get(NOTE)!.includes('![[')).toBe(comes);
});

it('a scan that names no photo and cannot be written says so, and is listed until it can', async () => {
	writeText('scan', { imageFileName: '' });
	const app = vault.app;
	const create = jest.spyOn(app.vault, 'create').mockRejectedValue(new Error('EACCES'));
	const state = new SyncState('');
	const engine = new SyncEngine(new FolderBackend(dir), app, config, new ErrorHandler(), state);
	engines.push(engine);
	await settle(engine.forceSyncNow({ quiet: true }));
	await wait(90_000);
	expect(notices).toEqual(['Failed to write note to vault. EACCES']);
	expect(state.snapshot.stuck).toEqual([{ fileName: 'scan.json', reason: 'vault_write_failed' }]);
	create.mockRestore();
	await wait(200_000);
	expect(vault.text.get(NOTE)).toContain('Text of scan');
	expect(state.snapshot.stuck).toEqual([]);
});

describe('what the status bar and Settings say', () => {
	// The words for a state, as the plugin itself paints them.
	function said(state: SyncState): [string, string] {
		let bar = '';
		const plugin = Object.assign(new PaperSyncPlugin({} as never, {} as never), { statusBarEl: { setText: (text: string) => { bar = text; } }, store: { saveDevice: () => undefined } });
		(plugin as unknown as { onSyncStateChanged: (snapshot: unknown) => void }).onSyncStateChanged(state.snapshot);
		const syncDesc = document.createElement('div');
		const tab = Object.assign(Object.create(PaperSyncSettingTab.prototype) as object, {
			plugin: { syncState: state, settings: { lastSyncAt: 0 }, syncEngine: {} }, openScans: [], shownLoss: null, getLossKey: () => '', setSyncBusy: () => undefined, syncButton: document.createElement('button'), syncDesc,
		});
		(tab as unknown as { updateSyncState: () => void }).updateSyncState();
		return [bar, syncDesc.textContent ?? ''];
	}

	it('never "download" for a scan that waits for its photo', async () => {
		writeText();
		const { sync, state } = computer();
		await sync();
		expect(said(state)).toEqual(['Papersync: 1 waiting for a photo', '1 scan is waiting for its photo']);
		await wait(120_000);
		// Its own row says it now.
		expect(said(state)).toEqual(['Papersync: 1 waiting for a photo', '']);
		writeText('fresh');
		await sync();
		expect(said(state)).toEqual(['Papersync: 2 waiting for photos', '']);
	});

	it('and only the downloads are counted as such when there are both', async () => {
		writeText();
		writeText('cloud');
		fs.writeFileSync(path.join(dir, '.cloud.jpg.icloud'), 'x');
		const { sync, state } = computer();
		await sync();
		expect(state.pendingCount).toBe(2);
		expect(said(state)).toEqual(['Papersync: 1 waiting for download', '1 scan waiting for download']);
		photoArrives();
		photoArrives('cloud');
		await wait(200_000);
		expect(said(state)).toEqual(['Papersync: synced', 'Synced']);
	});
});

it('two computers on one vault: neither writes before the photo, and then it is in once', async () => {
	writeText();
	const before = vault.snapshot();
	const [a, b] = [computer(), computer()];
	await a.sync();
	await b.sync();
	await wait(120_000);
	expect(vault.snapshot()).toBe(before);
	photoArrives();
	await a.sync();
	await b.sync();
	await wait(600_000);
	expect(vault.text.get(NOTE)!.split('Text of scan')).toHaveLength(2);
	expect([...vault.binary.keys()]).toEqual([PHOTO]);
	expect(b.state.pendingCount).toBe(0);
});

it('a photo that is there but refused is a scan that could not be imported, and nothing is written', async () => {
	writeText();
	fs.mkdirSync(path.join(dir, 'scan.jpg'));
	const before = vault.snapshot();
	const { sync, state } = computer();
	await sync();
	expect(vault.snapshot()).toBe(before);
	expect(state.snapshot.stuck).toEqual([{ fileName: 'scan.json', reason: 'folder_access' }]);
});

describe('Google Drive', () => {
	const at = (hour: number): string => `2026-12-23T${String(hour).padStart(2, '0')}:00:00.000Z`;
	// As far as the engine sees it: lists what is newer than its cursor.
	class Drive {
		cursor = '';
		opened: string[] = [];
		photos = new Set<string>();
		done = new Set<string>();
		revision = 'r1';
		constructor(readonly files: Record<string, string>) {}
		connect(cursor = ''): SyncBackend {
			this.cursor = cursor;
			let imported = (): ReadonlySet<string> => new Set();
			return {
				polls: true,
				photoWindowMs: 300_000,
				setImportedScans: (read) => { imported = read; },
				discoverUnsynced: () => Promise.resolve(Object.assign(Object.entries(this.files).filter(([, created]) => created > this.cursor).map(([id, createdTime]): ScanReference => ({
					id, jsonPath: id, imagePath: this.photos.has(id) ? `${id}.jpg` : '', createdTime, revision: this.revision, imported: imported().has(id),
				})), { from: this.cursor }) as ScanListing),
				fetchScan: (ref) => { this.opened.push(ref.id); return Promise.resolve({ ...json(ref.id), synced: this.done.has(ref.id) } as unknown as ScanFile); },
				fetchImage: (ref) => Promise.resolve(this.photos.has(ref.id) ? new ArrayBuffer(8) : null),
				markSynced: (ref) => { this.done.add(ref.id); return Promise.resolve(); },
				updateLastSyncTimestamp: (timestamp) => { this.cursor = timestamp; },
				start: () => undefined,
				stop: () => undefined,
			};
		}
	}

	it('does not pass a waiting scan, does not open it at every poll, and finds it after a restart', async () => {
		const drive = new Drive({ first: at(8), scan: at(9), later: at(10) });
		drive.photos = new Set(['first', 'later']);
		const { engine, state, sync } = computer(drive.connect());
		await sync();
		expect(vault.frontmatter(NOTE)).toEqual({ 'papersync-scans': ['first', 'later'] });
		expect([drive.cursor, state.lastSyncTimestamp]).toEqual([at(8), at(8)]);
		const before = vault.snapshot();
		for (let poll = 0; poll < 20; poll++) { await sync(); await wait(30_000); }
		expect(drive.opened).toEqual(['first', 'scan', 'later']);
		expect(vault.snapshot()).toBe(before);
		expect(drive.cursor).toBe(at(8));
		expect(state.snapshot.latePhotos).toEqual(['scan']);
		engine.stop();

		const again = computer(drive.connect(state.lastSyncTimestamp));
		await again.sync();
		expect(vault.snapshot()).toBe(before);
		drive.photos.add('scan');
		await again.sync();
		expect(vault.text.get(NOTE)).toContain(WHOLE);
		expect(drive.cursor).toBe(at(10));
	});

	it('does not open scans again that another vault imported, however long one waits, until their file changes', async () => {
		const drive = new Drive({ scan: at(8), theirs: at(9) });
		drive.photos = new Set(['theirs']);
		drive.done.add('theirs');
		const { state, sync } = computer(drive.connect());
		const statuses = new Set<string>();
		await sync();
		state.subscribe((snapshot) => { statuses.add(snapshot.status); });
		for (let poll = 0; poll < 10; poll++) { await sync(); await wait(30_000); }
		expect(drive.opened).toEqual(['scan', 'theirs']);
		expect([...statuses]).toEqual(['synced']);
		// Its mark was taken off there, to have it imported again.
		drive.done.delete('theirs');
		drive.revision = 'r2';
		await sync();
		expect(vault.text.get(NOTE)).toContain('Text of theirs');
	});

	it('of two scans with exactly the same upload time, the one that waits for its photo is found after a restart', async () => {
		const drive = new Drive({ scan: at(9), ready: at(9) });
		drive.photos.add('ready');
		const { engine, state, sync } = computer(drive.connect());
		await sync();
		expect(vault.frontmatter(NOTE)).toEqual({ 'papersync-scans': ['ready'] });
		engine.stop();
		drive.photos.add('scan');
		await computer(drive.connect(state.lastSyncTimestamp)).sync();
		expect(vault.text.get(NOTE)).toContain(WHOLE);
	});

	it('one failed look for a late photo is not an error yet, the third in a row is, and a lost sign-in at once', async () => {
		const drive = new Drive({ scan: at(9) });
		const backend = drive.connect();
		const { engine, state, sync } = computer(backend);
		await sync();
		await jest.advanceTimersByTimeAsync(3_600_000);
		const listed = jest.spyOn(backend, 'discoverUnsynced');
		const offline = createSyncError('network_timeout', 'net::ERR_NETWORK_CHANGED');
		listed.mockRejectedValueOnce(offline);
		await jest.advanceTimersByTimeAsync(610_000);
		expect([listed.mock.calls.length, state.status]).toEqual([1, 'synced']);
		await jest.advanceTimersByTimeAsync(600_000); // works again
		listed.mockRejectedValue(offline);
		await jest.advanceTimersByTimeAsync(1_200_000);
		expect(state.status).toBe('synced');
		await jest.advanceTimersByTimeAsync(600_000);
		expect(state.status).toBe('error');
		listed.mockRestore();
		await sync();
		expect(state.status).toBe('synced');
		jest.spyOn(backend, 'discoverUnsynced').mockRejectedValueOnce(createSyncError('permission_denied', 'no'));
		await sync();
		expect(state.status).toBe('error');
		// Asked by the user: the answer is not held back.
		await sync();
		jest.spyOn(backend, 'discoverUnsynced').mockRejectedValueOnce(offline);
		await settle(engine.addWithoutPhoto());
		expect(state.status).toBe('error');
	});

	it('says nothing is waiting any more once the scan was removed there', async () => {
		const drive = new Drive({ scan: at(9) });
		const backend = drive.connect();
		let polled!: (listing: ScanListing) => void;
		backend.setOnPollResult = ({ succeeded }) => { polled = succeeded; };
		const { state, sync } = computer(backend);
		await sync();
		expect(state.pendingCount).toBe(1);
		delete drive.files.scan;
		polled(await backend.discoverUnsynced());
		expect(state.pendingCount).toBe(0);
	});
});
