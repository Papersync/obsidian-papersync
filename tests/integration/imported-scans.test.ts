// The notes say which scans are in. A listed scan is never opened or downloaded again;
// one that is not listed is handled by its own file, so an edited, deleted or unread
// note costs a read and never a lost or doubled scan.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as obsidian from 'obsidian';
import { requestUrl } from 'obsidian';
import { DriveBackend } from '@/sync/drive-backend';
import { FolderBackend } from '@/sync/folder-backend';
import { SyncEngine } from '@/sync/sync-engine';
import { SyncState } from '@/sync/sync-state';
import type { SyncBackend } from '@/sync/sync-backend';
import { ErrorHandler } from '@/errors/error-handler';
import { createSyncError } from '@/errors/sync-error';
import type { OAuthManager } from '@/auth/oauth-manager';
import { STRINGS } from '@/utils/strings';
import { FakeVault } from '../fake-vault';
import { settle } from '../settle';

const config = {
	templateString: '{{ps_markdown}}\n', saveTo: 'custom' as const, customFolder: 'Notes', customFileName: 'YYYY-MM-DD',
	attachmentsFolder: 'Attachments', downloadImages: false,
};
const NOTE = 'Notes/2026-12-23.md';

let dir: string;
let vault: FakeVault;
let notices: string[];
let opened: string[];

// What this computer remembers between two starts.
let unmarked: string[];

function sync(backend: SyncBackend = new FolderBackend(dir)): { engine: SyncEngine; state: SyncState } {
	const state = new SyncState('');
	const engine = new SyncEngine(backend, vault.app, config, new ErrorHandler(), state, undefined, {
		load: () => unmarked, save: (ids) => { unmarked = ids; },
	});
	return { engine, state };
}

const scanJson = (id: string, extra: object = {}): string => JSON.stringify({
	version: 1, createdAt: '2026-12-23T14:30:00Z', markdown: `Text of ${id}`, confidence: 95, provider: 'p', model: 'm', imageFileName: `${id}.jpg`, ...extra,
});
const write = (id: string, extra: object = {}): void => fs.writeFileSync(path.join(dir, `${id}.json`), scanJson(id, extra));
const synced = (id: string): boolean => (JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), 'utf-8')) as { synced?: boolean }).synced === true;
const textOf = (id: string): number => [...vault.text.values()].join('\n').split(`Text of ${id}\n`).length - 1;

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papersync-imported-'));
	vault = new FakeVault();
	notices = [];
	opened = [];
	unmarked = [];
	jest.spyOn(obsidian, 'Notice').mockImplementation(function (m: string | DocumentFragment) {
		notices.push(typeof m === 'string' ? m : (m.textContent ?? ''));
	} as never);
	const readFile = fs.promises.readFile;
	jest.spyOn(fs.promises, 'readFile').mockImplementation(((file: string, ...rest: []) => {
		opened.push(path.basename(file));
		return readFile(file, ...rest);
	}) as never);
});
afterEach(() => {
	jest.restoreAllMocks();
	fs.rmSync(dir, { recursive: true, force: true });
});

it('300 old scans and 1 new one: only the new one is opened, and no note is', async () => {
	const old = Array.from({ length: 300 }, (_, i) => `old-${i}`);
	for (const id of old) { write(id, { synced: true }); }
	for (let day = 0; day < 10; day++) {
		vault.put(`Notes/day-${day}.md`, `---\npapersync-scans: [${old.slice(day * 30, day * 30 + 30).join(', ')}]\n---\nText\n`);
	}
	write('new');

	const { engine } = sync();
	await engine.forceSyncNow();
	await engine.forceSyncNow();

	expect([...new Set(opened)]).toEqual(['new.json']);
	expect(vault.reads).toEqual([]);
	expect(textOf('new')).toBe(1);
	expect(notices).toEqual([STRINGS.NOTICE_SYNCING(1), 'Papersync: added 1 scan to 2026-12-23', STRINGS.NOTICE_NOTHING_NEW]);
});

describe('a note that changed after the import', () => {
	beforeEach(async () => {
		write('scan');
		await sync().engine.forceSyncNow();
		expect(textOf('scan')).toBe(1);
		opened = [];
	});

	it.each([
		['renamed', () => vault.rename(NOTE, 'Notes/Renamed.md')],
		['moved', () => vault.rename(NOTE, 'Archive/2026-12-23.md')],
		['its text rewritten, the property kept', () => vault.put(NOTE, '---\npapersync-scans:\n  - scan\n---\nMine\n')],
		['the property written as one value', () => vault.put(NOTE, '---\npapersync-scans: scan\n---\nText of scan\n')],
	])('%s: the scan is in, its file stays closed', async (_name, change) => {
		change();
		await sync().engine.forceSyncNow();
		expect(opened).toEqual([]);
		expect(textOf('scan')).toBeLessThan(2);
	});

	it.each([
		['deleted', () => vault.remove(NOTE)],
		['the property removed', () => vault.put(NOTE, 'Text of scan\n')],
		['the property edited by hand', () => vault.put(NOTE, '---\npapersync-scans: [something, 7, null]\n---\nText of scan\n')],
		['properties that cannot be read', () => vault.put(NOTE, '---\npapersync-scans: [scan\n---\nText of scan\n')],
		['not read by Obsidian yet', () => { vault.cacheReady = false; }],
	])('%s: its own file still says it is done, and nothing is imported again', async (_name, change) => {
		change();
		const before = [...vault.text.values()];
		await sync().engine.forceSyncNow();
		expect(opened).toEqual(['scan.json']);
		expect([...vault.text.values()]).toEqual(before);
	});
});

it('a scan that could not be marked as imported is in its note once, whatever the cache knows', async () => {
	write('scan');
	const backend = new FolderBackend(dir);
	const markSynced = jest.spyOn(backend, 'markSynced').mockRejectedValue(Object.assign(new Error('read-only'), { code: 'EROFS' }));
	jest.useFakeTimers();
	try {
		const run = (engine: SyncEngine): Promise<void> => settle(engine.forceSyncNow({ quiet: true }));
		const { engine } = sync(backend);
		await run(engine);
		// The mark is tried again as long as this session runs...
		const tries = markSynced.mock.calls.length;
		await run(engine);
		expect(markSynced.mock.calls.length).toBeGreaterThan(tries);
		expect(textOf('scan')).toBe(1);

		// ...and once it worked, the note is enough.
		markSynced.mockRestore();
		await run(engine);
		expect(synced('scan')).toBe(true);
		engine.stop();
	} finally {
		jest.useRealTimers();
	}
	opened = [];
	await sync().engine.forceSyncNow();
	expect(opened).toEqual([]);

	// After a restart that never marked it, with the notes not read yet: still once.
	write('scan');
	vault.cacheReady = false;
	await sync().engine.forceSyncNow();
	expect(textOf('scan')).toBe(1);
});

describe('a scan that is in its note but could not be marked', () => {
	async function importUnmarked(): Promise<void> {
		write('a');
		const backend = new FolderBackend(dir);
		jest.spyOn(backend, 'markSynced').mockRejectedValue(createSyncError('folder_access', 'EROFS'));
		const { engine } = sync(backend);
		await engine.forceSyncNow({ quiet: true });
		vault.rename(NOTE, 'Archive/Meeting.md');
		write('b');
		await engine.forceSyncNow({ quiet: true });
		engine.stop();
	}

	it('is not written again when its note was renamed, and marked as soon as that works', async () => {
		await importUnmarked();
		expect([textOf('a'), textOf('b')]).toEqual([1, 1]);
		expect(synced('a')).toBe(false);

		// After a restart too, so a note thrown away later does not come back.
		await sync().engine.forceSyncNow({ quiet: true });
		expect([synced('a'), synced('b')]).toEqual([true, true]);
		expect(unmarked).toEqual([]);
		vault.remove('Archive/Meeting.md');
		await sync().engine.forceSyncNow({ quiet: true });
		expect([textOf('a'), textOf('b')]).toEqual([0, 1]);
	});

	it('is forgotten when its file is gone', async () => {
		await importUnmarked();
		expect(unmarked).toEqual(['a', 'b']);
		fs.rmSync(path.join(dir, 'b.json'));
		const backend = new FolderBackend(dir);
		jest.spyOn(backend, 'markSynced').mockRejectedValue(createSyncError('scan_missing', 'gone'));
		await sync(backend).engine.forceSyncNow({ quiet: true });
		expect(unmarked).toEqual([]);
		expect(textOf('a')).toBe(1);
	});
});

it('two computers: what the first one imported is not opened by the second', async () => {
	write('a');
	await sync().engine.forceSyncNow();
	opened = [];
	const second = sync();
	await second.engine.forceSyncNow();
	expect(opened).toEqual([]);

	// The file arrived before the note did: read, already marked, nothing doubled.
	vault.remove(NOTE);
	await second.engine.forceSyncNow();
	expect(opened).toEqual(['a.json']);
	expect(textOf('a')).toBe(0);
});

describe('Google Drive', () => {
	const mockedRequestUrl = requestUrl as jest.MockedFunction<typeof requestUrl>;
	const oauth = { getValidAccessToken: () => Promise.resolve('t') } as unknown as OAuthManager;
	let requests: string[];

	function driveHolds(files: Array<{ id: string; at?: string; body?: string }>): void {
		requests = [];
		mockedRequestUrl.mockImplementation(((params: { url: string; method?: string }) => {
			const url = decodeURIComponent(params.url);
			requests.push(`${params.method ?? 'GET'} ${url}`);
			if (url.includes("mimeType = 'application")) { return Promise.resolve({ status: 200, json: { files: [{ id: 'folder' }] } }); }
			const file = /\/files\/([^?]+)\?/.exec(url)?.[1];
			if (file) { return Promise.resolve({ status: 200, json: JSON.parse(files.find((f) => f.id === file)?.body ?? '{}') as object }); }
			const after = /createdTime > '([^']+)'/.exec(url)?.[1] ?? '';
			return Promise.resolve({ status: 200, json: { files: files.filter((f) => f.at === undefined || f.at > after).map((f) => ({ id: f.id, name: `${f.id}.json`, createdTime: f.at })) } });
		}) as never);
	}

	it('reconnecting with everything already in downloads nothing and announces nothing', async () => {
		const ids = Array.from({ length: 200 }, (_, i) => `s${String(i).padStart(3, '0')}`);
		driveHolds(ids.map((id, i) => ({ id, at: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString() })));
		vault.put('Notes/all.md', `---\npapersync-scans: [${ids.join(', ')}]\n---\n`);

		const { engine, state } = sync(new DriveBackend(oauth, 30));
		const statuses: string[] = [];
		state.subscribe((snap) => statuses.push(snap.status));
		await engine.forceSyncNow({ quiet: true });

		expect(requests.filter((r) => r.includes('/files/'))).toEqual([]);
		expect(requests).toHaveLength(2);
		expect(notices).toEqual([]);
		expect(statuses).not.toContain('syncing');
		// Behind us for good: the next listing starts after them.
		expect(state.lastSyncTimestamp).toBe('2026-01-01T03:19:00.000Z');
		await engine.forceSyncNow();
		expect(requests[2]).toContain("createdTime > '2026-01-01T03:19:00.000Z'");
		expect(notices).toEqual([STRINGS.NOTICE_NOTHING_NEW]);
	});

	it('a scan that fails still holds the listing back, with imported ones after it', async () => {
		driveHolds([
			{ id: 'bad', at: '2026-01-01T00:00:00.000Z', body: scanJson('bad') },
			{ id: 'in', at: '2026-01-02T00:00:00.000Z' },
			{ id: 'undated' },
		]);
		vault.put('Notes/all.md', '---\npapersync-scans: [in, undated]\n---\n');
		const backend = new DriveBackend(oauth, 30);
		backend.fetchScan = () => Promise.reject(Object.assign(new Error('no'), { type: 'permission_denied', retriable: false }));
		const { engine, state } = sync(backend);
		await engine.forceSyncNow({ quiet: true });
		expect(state.lastSyncTimestamp).toBe('');
	});
});

describe('files that are still in the cloud', () => {
	// An evicted file lists and stats as usual, with no blocks on disk.
	function evict(ids: string[]): void {
		const lstat = fs.promises.lstat;
		jest.spyOn(fs.promises, 'lstat').mockImplementation((async (file: string) => {
			const stat = await lstat(file);
			return ids.includes(path.basename(file, '.json')) ? Object.assign(stat, { blocks: 0 }) : stat;
		}) as never);
	}

	beforeEach(() => { jest.useFakeTimers(); });
	afterEach(() => { jest.useRealTimers(); });

	const pass = (engine: SyncEngine, quiet = false): Promise<void> => settle(engine.forceSyncNow({ quiet }));

	it('are said to wait, without trying each of them, and imported once they are down', async () => {
		const ids = ['a', 'b', 'c', 'd', 'e'];
		for (const id of ids) { write(id); }
		evict(ids);
		const backend = new FolderBackend(dir);
		const offline = jest.spyOn(backend, 'fetchScan').mockRejectedValue(Object.assign(new Error('offline'), { type: 'icloud_offloaded', retriable: true }));
		const { engine, state } = sync(backend);

		await pass(engine);
		expect(offline.mock.calls.map(([ref]) => ref.id)).toEqual(['a', 'b', 'c']);
		expect(notices).toContain(STRINGS.NOTICE_WAITING_FOR_DOWNLOAD(5));
		expect(state.pendingCount).toBe(5);
		expect(opened).toEqual([]);

		// The retries that follow by themselves do not repeat it; asking does.
		notices = [];
		await pass(engine, true);
		expect(notices).toEqual([]);
		await pass(engine);
		expect(notices).toContain(STRINGS.NOTICE_WAITING_FOR_DOWNLOAD(5));

		offline.mockRestore();
		await pass(engine, true);
		expect(ids.map(textOf)).toEqual([1, 1, 1, 1, 1]);
		expect(state.pendingCount).toBe(0);
		engine.stop();
	});

	it('one that never comes down does not keep the others out', async () => {
		const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
		for (const id of ids) { write(id); }
		evict(ids);
		const backend = new FolderBackend(dir);
		const fetchScan = backend.fetchScan.bind(backend);
		jest.spyOn(backend, 'fetchScan').mockImplementation((ref) => (['a', 'b', 'c'].includes(ref.id)
			? Promise.reject(createSyncError('icloud_offloaded', 'not down yet')) : fetchScan(ref)));
		const { engine, state } = sync(backend);
		await pass(engine, true);
		await pass(engine, true);
		expect(ids.map(textOf)).toEqual([0, 0, 0, 1, 1, 1]);
		expect(state.pendingCount).toBe(3);
		engine.stop();
	});

	it('are left alone when their scan is in', async () => {
		write('a');
		vault.put(NOTE, '---\npapersync-scans: [a]\n---\nText of a\n');
		evict(['a']);
		const { engine, state } = sync();
		await pass(engine);
		expect(notices).toEqual([STRINGS.NOTICE_NOTHING_NEW]);
		expect(state.pendingCount).toBe(0);
		expect(opened).toEqual([]);
	});
});
