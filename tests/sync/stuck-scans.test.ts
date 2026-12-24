// Scans that did not import: listed with a reason, retried when the user asks, and on
// Google Drive found again after a restart, so that updating the plugin helps.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as obsidian from 'obsidian';
import { FolderBackend } from '@/sync/folder-backend';
import { SyncEngine } from '@/sync/sync-engine';
import { SyncState } from '@/sync/sync-state';
import type { ScanListing, ScanReference, SyncBackend } from '@/sync/sync-backend';
import type { ScanFile } from '@/validation/scan-file-schema';
import { ErrorHandler } from '@/errors/error-handler';
import { createSyncError } from '@/errors/sync-error';
import type { SyncError } from '@/errors/sync-error';
import { STRINGS } from '@/utils/strings';
import { FakeVault } from '../fake-vault';
import { settle } from '../settle';

const config = {
	templateString: '{{ps_markdown}}\n', saveTo: 'custom' as const, customFolder: 'Notes', customFileName: 'YYYY-MM-DD',
	attachmentsFolder: 'Attachments', downloadImages: false,
};
const at = (hour: number): string => `2026-12-23T${String(hour).padStart(2, '0')}:00:00.000Z`;

let vault: FakeVault;
let notices: string[];
beforeEach(() => {
	jest.useFakeTimers();
	vault = new FakeVault();
	notices = [];
	jest.spyOn(obsidian, 'Notice').mockImplementation(function (m: string | DocumentFragment) {
		notices.push(typeof m === 'string' ? m : (m.textContent ?? ''));
	} as never);
	Object.defineProperty(window.navigator, 'onLine', { value: true, configurable: true });
});
afterEach(() => {
	jest.useRealTimers();
	jest.restoreAllMocks();
});

function start(backend: SyncBackend, saved = ''): { engine: SyncEngine; state: SyncState; run: (quiet?: boolean) => Promise<void>; retry: () => Promise<void> } {
	const state = new SyncState(saved);
	const engine = new SyncEngine(backend, vault.app, config, new ErrorHandler(), state);
	return { engine, state, run: (quiet = true) => settle(engine.forceSyncNow({ quiet })), retry: () => settle(engine.retryStuck()) };
}

// Google Drive as far as the engine sees it: lists what is newer than its cursor.
class Drive {
	files = new Map<string, { at: string; error?: SyncError; synced?: boolean }>();
	downloads: string[] = [];

	connect(cursor = ''): SyncBackend {
		let from = cursor;
		let imported = (): ReadonlySet<string> => new Set();
		return {
			polls: true,
			setImportedScans: (read) => { imported = read; },
			discoverUnsynced: () => Promise.resolve(Object.assign([...this.files].filter(([, f]) => f.at > from)
				.map(([id, f]): ScanReference => ({ id, jsonPath: id, imagePath: '', createdTime: f.at, revision: 'r1', imported: imported().has(id) })), { from }) as ScanListing),
			fetchScan: (ref) => {
				this.downloads.push(ref.id);
				const file = this.files.get(ref.id)!;
				return file.error ? Promise.reject(file.error) : Promise.resolve({
					version: '1', createdAt: file.at, markdown: `Text of ${ref.id}`, confidence: 90, provider: 'p', model: 'm', imageFileName: '', synced: file.synced === true,
				} as unknown as ScanFile);
			},
			fetchImage: () => Promise.resolve(null),
			markSynced: (ref) => { this.files.get(ref.id)!.synced = true; return Promise.resolve(); },
			updateLastSyncTimestamp: (timestamp) => { from = timestamp; },
			start: () => undefined,
			stop: () => undefined,
		};
	}
}

const newer = (): SyncError => createSyncError('scan_newer_version', 'Unsupported scan version 9');
const textOf = (id: string): number => [...vault.text.values()].join('\n').split(`Text of ${id}\n`).length - 1;

describe('Google Drive', () => {
	it('imports a scan from a newer app after the plugin is updated, and opens nothing else again', async () => {
		const drive = new Drive();
		drive.files.set('old', { at: at(8) }).set('future', { at: at(9), error: newer() }).set('later', { at: at(10) });
		const before = start(drive.connect());
		await before.run();
		await before.run();

		expect(textOf('later')).toBe(1);
		expect(drive.downloads).toEqual(['old', 'future', 'later']);
		expect(before.state.snapshot.stuck).toEqual([{ fileName: 'future.json', reason: 'scan_newer_version' }]);
		expect(before.state.lastSyncTimestamp).toBe(at(8));

		// Restarted with a version that can read it.
		drive.downloads = [];
		drive.files.get('future')!.error = undefined;
		const after = start(drive.connect(before.state.lastSyncTimestamp), before.state.lastSyncTimestamp);
		await after.run();

		expect(textOf('future')).toBe(1);
		expect(drive.downloads).toEqual(['future']);
		expect(after.state.snapshot.stuck).toEqual([]);
		expect(after.state.lastSyncTimestamp).toBe(at(10));
	});

	it('Retry tries it again in the same session, although newer scans are in', async () => {
		const drive = new Drive();
		drive.files.set('bad', { at: at(9), error: createSyncError('schema_mismatch', 'cut off') }).set('later', { at: at(10) });
		const { state, run, retry } = start(drive.connect());
		await run();
		notices = [];

		await retry();
		expect(notices).toEqual([STRINGS.NOTICE_SYNCING(1), STRINGS.NOTICE_SCAN_UNREADABLE_NAMED('bad.json')]);
		expect(state.snapshot.stuck).toHaveLength(1);

		drive.files.get('bad')!.error = undefined;
		await retry();
		expect(textOf('bad')).toBe(1);
		expect(textOf('later')).toBe(1);
		expect(state.snapshot.stuck).toEqual([]);
		expect(state.lastSyncTimestamp).toBe(at(10));
	});

	it('forgets one that was deleted, and its progress catches up', async () => {
		const drive = new Drive();
		drive.files.set('bad', { at: at(9), error: newer() }).set('later', { at: at(10) });
		const { state, run, retry } = start(drive.connect());
		await run();
		expect(state.lastSyncTimestamp).toBe('');
		drive.files.delete('bad');

		await run();
		expect(state.snapshot.stuck).toHaveLength(1); // that listing began after it
		await retry();
		expect(state.snapshot.stuck).toEqual([]);
		expect(state.lastSyncTimestamp).toBe(at(10));
	});

	it('Sync now does not say that all is synced', async () => {
		const drive = new Drive();
		drive.files.set('bad', { at: at(9), error: newer() });
		const { run } = start(drive.connect());
		await run();
		notices = [];
		await run(false);
		expect(notices).toEqual([STRINGS.NOTICE_NOTHING_NEW_SKIPPED(1)]);
	});

	it('Retry while a listing that began after it is on its way does not lose it', async () => {
		const drive = new Drive();
		drive.files.set('bad', { at: at(9), error: newer() }).set('later', { at: at(10) });
		const backend = drive.connect();
		let discovered!: (refs: ScanListing) => Promise<void>;
		backend.setOnScanDiscovered = (callback) => { discovered = callback; };
		const { engine, state, run } = start(backend);
		await run();
		drive.files.set('new', { at: at(11) });
		const poll = await backend.discoverUnsynced();
		expect(poll.map((ref) => ref.id)).toEqual(['new']);

		drive.files.get('bad')!.error = undefined;
		const retry = engine.retryStuck();
		await settle(Promise.all([retry, discovered(poll)]));
		await settle(new Promise((resolve) => setTimeout(resolve, 1000)));

		expect(['bad', 'later', 'new'].map(textOf)).toEqual([1, 1, 1]);
		expect(state.snapshot.stuck).toEqual([]);
		expect(state.lastSyncTimestamp).toBe(at(11));
	});

	it('one that another computer imported is no longer listed, and no longer in the way', async () => {
		const drive = new Drive();
		drive.files.set('bad', { at: at(9), error: newer() }).set('later', { at: at(10) });
		const { state, run, retry } = start(drive.connect());
		await run();
		expect(state.snapshot.stuck).toHaveLength(1);
		vault.put('Notes/theirs.md', '---\npapersync-scans: [bad]\n---\nText of bad\n');
		notices = [];
		await run(false); // the listing began after it
		expect(notices).toEqual([STRINGS.NOTICE_NOTHING_NEW]);
		expect(state.snapshot.stuck).toEqual([]);
		await retry();
		expect(state.snapshot.stuck).toEqual([]);
		expect(state.lastSyncTimestamp).toBe(at(10));
		expect(textOf('bad')).toBe(1);
	});

	it('a scan waiting for its photo here that another computer imported is not asked about any more', async () => {
		const drive = new Drive();
		drive.files.set('first', { at: at(8), error: createSyncError('network_timeout', 'timeout') }).set('page', { at: at(9) });
		const backend = drive.connect();
		const listed = jest.spyOn(backend, 'discoverUnsynced');
		const state = new SyncState('');
		const engine = new SyncEngine(backend, vault.app, { ...config, downloadImages: true }, new ErrorHandler(), state);
		await settle(engine.forceSyncNow({ quiet: true }));
		expect(state.pendingCount).toBe(2);
		vault.put('Notes/theirs.md', '---\npapersync-scans: [first, page]\n---\n');
		await settle(engine.forceSyncNow({ quiet: true }));
		expect(state.pendingCount).toBe(0);
		listed.mockClear();
		await settle(new Promise((resolve) => setTimeout(resolve, 600_000)));
		expect(listed).not.toHaveBeenCalled();
		engine.stop();
	});

	it('stopping in the middle does not count the scans that were not tried', async () => {
		const drive = new Drive();
		drive.files.set('u1', { at: at(7) }).set('u2', { at: at(8) }).set('in', { at: at(10) });
		vault.put('Notes/before.md', '---\npapersync-scans: [in]\n---\n');
		const backend = drive.connect();
		const { engine, state, run } = start(backend);
		const fetchScan = backend.fetchScan.bind(backend);
		backend.fetchScan = (ref) => { engine.stop(); return fetchScan(ref); };
		await run();
		expect([textOf('u1'), textOf('u2')]).toEqual([1, 0]);
		expect(state.lastSyncTimestamp).toBe(at(7));
	});

	it.each([[['u1'], at(7)], [['u1', 'u2'], at(10)]])('nor does storage that goes away in the middle (%j)', async (ids, reached) => {
		const drive = new Drive();
		ids.forEach((id, i) => drive.files.set(id, { at: at(7 + i) }));
		drive.files.set('in', { at: at(10) });
		if (ids.length === 1) { drive.files.set('u2', { at: at(8) }); }
		vault.put('Notes/before.md', '---\npapersync-scans: [in]\n---\n');
		const backend = drive.connect();
		let gone!: (error: SyncError) => void;
		backend.setOnUnavailable = (callback) => { gone = callback; };
		const { state, run } = start(backend);
		const fetchScan = backend.fetchScan.bind(backend);
		backend.fetchScan = (ref) => {
			if (ref.id === ids.at(-1)) { gone(createSyncError('folder_missing', 'unplugged')); }
			return fetchScan(ref);
		};
		await run();
		expect(ids.map(textOf)).toEqual(ids.map(() => 1));
		expect(state.lastSyncTimestamp).toBe(reached);
	});

	it('one that fails while Sync now is still downloading a late photo is not forgotten', async () => {
		const drive = new Drive();
		drive.files.set('old', { at: at(8) });
		vault.put('Notes/2026-12-23.md', '---\npapersync-scans: [old]\npapersync-missing-photos: [old]\n---\nText of old\n');
		const backend = drive.connect(at(8));
		let discovered!: (refs: ScanListing) => Promise<void>;
		backend.setOnScanDiscovered = (callback) => { discovered = callback; };
		backend.findScans = () => Promise.resolve([{ id: 'old', jsonPath: 'old', imagePath: 'photo' }]);
		let photo!: () => void;
		backend.fetchImage = () => new Promise((resolve) => { photo = () => resolve(new ArrayBuffer(4)); });
		const state = new SyncState(at(8));
		const engine = new SyncEngine(backend, vault.app, { ...config, templateString: '{{ps_markdown}}\n![[{{ps_image_file}}]]\n', downloadImages: true }, new ErrorHandler(), state);
		const syncNow = engine.forceSyncNow();
		await settle(new Promise((resolve) => setTimeout(resolve, 100)));

		drive.files.set('new', { at: at(10), error: newer() });
		await settle(discovered(await backend.discoverUnsynced()));
		photo();
		await settle(syncNow);
		expect(state.snapshot.stuck).toEqual([{ fileName: 'new.json', reason: 'scan_newer_version' }]);
		expect(state.lastSyncTimestamp).toBe(at(8));
		engine.stop();
	});

	it('stays behind the oldest of several', async () => {
		const drive = new Drive();
		drive.files.set('a', { at: at(7) }).set('b', { at: at(8), error: newer() }).set('c', { at: at(9) }).set('d', { at: at(10), error: newer() }).set('e', { at: at(11) });
		const { state, run, retry } = start(drive.connect());
		await run();
		expect(state.lastSyncTimestamp).toBe(at(7));
		drive.files.get('b')!.error = undefined;
		await retry();
		expect(state.lastSyncTimestamp).toBe(at(9));
		expect(state.snapshot.stuck).toEqual([{ fileName: 'd.json', reason: 'scan_newer_version' }]);
	});

	it.each([
		['a lost sign-in', createSyncError('token_revoked', 'gone')],
		['no network', createSyncError('network_timeout', 'timeout')],
		['a rate limit', createSyncError('rate_limit', 'slow down')],
	])('%s is not a stuck scan', async (_name, error) => {
		const drive = new Drive();
		drive.files.set('a', { at: at(9), error });
		const { state, run } = start(drive.connect());
		await run();
		expect(state.snapshot.stuck).toEqual([]);
		expect(state.lastSyncTimestamp).toBe('');
	});
});

describe('a synced folder', () => {
	let dir: string;
	const file = (id: string): string => path.join(dir, `${id}.json`);
	const good = JSON.stringify({ version: 1, createdAt: at(9), markdown: 'Text of a', confidence: 90, provider: 'p', model: 'm', imageFileName: 'a.jpg' });
	beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papersync-stuck-')); });
	afterEach(() => { fs.chmodSync(dir, 0o755); fs.rmSync(dir, { recursive: true, force: true }); });

	it('lists a damaged file until it is written again or deleted', async () => {
		const { engine, state, run } = start(new FolderBackend(dir));
		fs.writeFileSync(file('a'), good.slice(0, 40));
		fs.writeFileSync(file('b'), '{}');
		await run();
		expect(state.snapshot.stuck).toEqual([{ fileName: 'a.json', reason: 'schema_mismatch' }, { fileName: 'b.json', reason: 'schema_mismatch' }]);

		fs.writeFileSync(file('a'), good);
		await run();
		expect(textOf('a')).toBe(1);
		expect(state.snapshot.stuck).toEqual([{ fileName: 'b.json', reason: 'schema_mismatch' }]);

		fs.rmSync(file('b'));
		await run();
		expect(state.snapshot.stuck).toEqual([]);
		engine.stop();
	});

	it('says once that a file cannot be opened, not at every look, and again when asked', async () => {
		const backend = new FolderBackend(dir);
		fs.writeFileSync(file('a'), good);
		const locked = jest.spyOn(backend, 'fetchScan').mockRejectedValue(createSyncError('folder_access', 'EACCES'));
		const { engine, state, run } = start(backend);
		const said = (): number => notices.filter((n) => n === STRINGS.NOTICE_FOLDER_ACCESS).length;
		await run();
		await run();
		expect(said()).toBe(1);
		expect(state.snapshot.stuck).toEqual([{ fileName: 'a.json', reason: 'folder_access' }]);
		await run(false);
		expect(said()).toBe(2);

		// A different problem with the same file is news.
		locked.mockRejectedValue(createSyncError('scan_too_large', '30 MB'));
		await run();
		expect(notices).toContain(STRINGS.NOTICE_SCAN_TOO_LARGE);
		engine.stop();
	});

	it('a failed look into the folder does not end the retries of a scan', async () => {
		const backend = new FolderBackend(dir);
		fs.writeFileSync(file('a'), good);
		jest.spyOn(backend, 'fetchScan').mockRejectedValueOnce(createSyncError('folder_access', 'EBUSY', true)).mockRejectedValueOnce(createSyncError('folder_access', 'EBUSY', true)).mockRejectedValueOnce(createSyncError('folder_access', 'EBUSY', true));
		const { engine, run } = start(backend);
		await run();
		jest.spyOn(backend, 'discoverUnsynced').mockRejectedValueOnce(createSyncError('folder_access', 'EIO', true));
		await settle(new Promise((resolve) => setTimeout(resolve, 200_000)));
		expect(textOf('a')).toBe(1);
		engine.stop();
	});

	it('Retry reads a file again that did not change', async () => {
		const backend = new FolderBackend(dir);
		fs.writeFileSync(file('a'), good);
		const broken = jest.spyOn(backend, 'fetchScan').mockRejectedValue(createSyncError('schema_mismatch', 'cut off'));
		const { engine, state, run, retry } = start(backend);
		await run();
		broken.mockRestore();
		await run();
		expect(state.snapshot.stuck).toHaveLength(1);
		await retry();
		expect(textOf('a')).toBe(1);
		expect(state.snapshot.stuck).toEqual([]);
		engine.stop();
	});

	it('a file still in the cloud that turns out damaged is listed then', async () => {
		const backend = new FolderBackend(dir);
		fs.writeFileSync(path.join(dir, '.a.json.icloud'), '');
		const fetchScan = jest.spyOn(backend, 'fetchScan').mockRejectedValue(createSyncError('icloud_offloaded', 'not down yet'));
		const { engine, state, run } = start(backend);
		await run();
		await run();
		expect(notices.filter((n) => n === STRINGS.NOTICE_SYNCING(1))).toHaveLength(1);
		expect(state.snapshot.stuck).toEqual([]);
		fetchScan.mockRejectedValue(createSyncError('schema_mismatch', 'cut off'));
		await run();
		await run();
		expect(state.snapshot.stuck).toEqual([{ fileName: 'a.json', reason: 'schema_mismatch' }]);
		expect(fetchScan.mock.calls.length).toBeLessThan(8);
		engine.stop();
	});

	it('does not call a scan stuck that is in its note but could not be marked', async () => {
		const backend = new FolderBackend(dir);
		fs.writeFileSync(file('a'), good);
		jest.spyOn(backend, 'markSynced').mockRejectedValue(createSyncError('folder_access', 'EROFS'));
		const { engine, state, run } = start(backend);
		await run();
		expect(textOf('a')).toBe(1);
		expect(state.snapshot.stuck).toEqual([]);
		// Trying the mark again on every look is not news.
		notices = [];
		await run();
		expect(notices).toEqual([]);
		engine.stop();
	});
});
