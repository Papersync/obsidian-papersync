// A scan written into a note is looked for once more, some seconds later or at the next
// start. Whatever another plugin, a quit or the user does in between: never lost, never
// there twice, and never put back against the user's will.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as obsidian from 'obsidian';
import { FolderBackend } from '@/sync/folder-backend';
import { RETRY_SCHEDULE_MS, SyncEngine } from '@/sync/sync-engine';
import { SyncState } from '@/sync/sync-state';
import { LOOK_AFTER_MS, WrittenScans } from '@/sync/written-scans';
import type { WrittenScan } from '@/sync/written-scans';
import type { SyncBackend } from '@/sync/sync-backend';
import { ErrorHandler } from '@/errors/error-handler';
import { createSyncError } from '@/errors/sync-error';
import { STRINGS } from '@/utils/strings';
import { FakeVault } from '../fake-vault';
import { settle } from '../settle';

const NOTE = 'Notes/2026-12-23.md';
const config = {
	templateString: '{{ps_separator}}\n\n{{ps_markdown}}\n\n![[{{ps_image_file}}]]\n', saveTo: 'custom' as const, customFolder: 'Notes', customFileName: 'YYYY-MM-DD',
	attachmentsFolder: 'Attachments', downloadImages: false,
};

let dir: string;
let vault: FakeVault;
let notices: string[];
let storage: string | null;
let engine: SyncEngine;
let state: SyncState;

const file = (id: string): string => path.join(dir, `${id}.json`);
const synced = (id: string): boolean => (JSON.parse(fs.readFileSync(file(id), 'utf-8')) as { synced?: boolean }).synced === true;
const textOf = (id: string): number => [...vault.text.values()].join('\n').split(`Text of ${id}\n`).length - 1;
const wait = (ms: number): Promise<void> => settle(new Promise((resolve) => setTimeout(resolve, ms)));
const run = (quiet = true): Promise<void> => settle(engine.forceSyncNow({ quiet }));
const remembered = (): WrittenScan[] => (storage === null ? [] : (JSON.parse(storage) as { scans: WrittenScan[] }).scans);

function write(...ids: string[]): void {
	for (const id of ids) {
		fs.writeFileSync(file(id), JSON.stringify({
			version: 1, createdAt: '2026-12-23T14:30:00Z', markdown: `Text of ${id}`, confidence: 95, provider: 'p', model: 'm', imageFileName: `${id}.jpg`,
		}));
	}
}

// Obsidian starts, with what this computer remembers.
function start(backend: SyncBackend = new FolderBackend(dir), cfg = config): SyncBackend {
	engine?.stop();
	const written = new WrittenScans({ load: () => (storage === null ? null : JSON.parse(storage) as unknown), save: (saved) => { storage = saved && JSON.stringify(saved); } });
	written.open('here');
	state = new SyncState('');
	engine = new SyncEngine(backend, vault.app, cfg, new ErrorHandler(), state, undefined, written);
	return backend;
}
// Another plugin puts its older copy back.
const overwrite = (text = 'Mine\n'): void => { vault.text.set(NOTE, text); };

beforeEach(() => {
	jest.useFakeTimers();
	dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papersync-look-'));
	vault = new FakeVault({ [NOTE]: 'Mine\n' });
	notices = [];
	storage = null;
	jest.spyOn(obsidian, 'Notice').mockImplementation(function (m: string | DocumentFragment) {
		notices.push(typeof m === 'string' ? m : (m.textContent ?? ''));
	} as never);
	start();
});
afterEach(() => {
	engine.stop();
	jest.useRealTimers();
	jest.restoreAllMocks();
	fs.rmSync(dir, { recursive: true, force: true });
});

it('a scan that stayed is done, marked for other computers at once, and remembered nowhere but in the note', async () => {
	write('a');
	await run();
	expect(synced('a')).toBe(true);
	expect(remembered()).toEqual([{ id: 'a', path: NOTE, wrote: true, marked: true, again: false }]);
	const before = vault.text.get(NOTE);
	await wait(LOOK_AFTER_MS);
	expect(storage).toBeNull();
	expect(vault.text.get(NOTE)).toBe(before);
	expect(jest.getTimerCount()).toBe(0);
});

it('one that was written over comes back once, without another message', async () => {
	write('a');
	await run();
	overwrite();
	notices = [];
	await wait(LOOK_AFTER_MS);
	expect(textOf('a')).toBe(1);
	expect(vault.frontmatter(NOTE)).toEqual({ 'papersync-scans': ['a'] });
	await wait(LOOK_AFTER_MS);
	expect(storage).toBeNull();
	expect(notices).toEqual([]);
	expect(textOf('a')).toBe(1);
});

it('each has its own time: one written while another is about to be looked at is not looked at too early', async () => {
	write('a');
	await run();
	await wait(6_000);
	write('b');
	await run();
	await wait(3_000);
	expect(remembered().map(({ id }) => id)).toEqual(['b']);
	overwrite(vault.text.get(NOTE)!.replace(/\n\*\*\*\n\nText of b\n/, '').replace('  - b\n', ''));
	expect(textOf('b')).toBe(0);
	await wait(LOOK_AFTER_MS);
	expect([textOf('a'), textOf('b')]).toEqual([1, 1]);
	// The clock was set back by a day.
	jest.setSystemTime(Date.now() - 86_400_000);
	await wait(LOOK_AFTER_MS + 1_000);
	expect(storage).toBeNull();
});

it('one that is taken out again is left out, listed with the reason, also after a restart, and Retry adds it', async () => {
	write('a');
	await run();
	overwrite();
	await wait(LOOK_AFTER_MS);
	overwrite();
	notices = [];
	await wait(LOOK_AFTER_MS);
	expect(textOf('a')).toBe(0);
	expect(notices).toEqual([STRINGS.NOTICE_REMOVED_FROM_NOTE]);
	const listed = [{ fileName: 'a.json', reason: 'removed_from_note' }];
	expect(state.snapshot.stuck).toEqual(listed);
	expect(jest.getTimerCount()).toBe(0);
	notices = [];
	await run(false);
	expect(notices).toEqual([STRINGS.NOTICE_NOTHING_NEW_SKIPPED(1)]);

	start();
	engine.start();
	expect(state.snapshot.stuck).toEqual(listed);
	await wait(60_000);
	expect(textOf('a')).toBe(0);

	notices = [];
	await settle(engine.retryStuck());
	expect(textOf('a')).toBe(1);
	expect(notices).toEqual(['Papersync: added 1 scan to 2026-12-23']);
	await wait(LOOK_AFTER_MS);
	expect(state.snapshot.stuck).toEqual([]);
	expect(storage).toBeNull();
});

describe('Obsidian quits in between', () => {
	it('and the scan was written over before: it is back after the next start', async () => {
		write('a');
		await run();
		engine.stop();
		overwrite();
		start();
		engine.start();
		await wait(LOOK_AFTER_MS + 1000);
		expect(textOf('a')).toBe(1);
		await wait(LOOK_AFTER_MS + 1000);
		expect(storage).toBeNull();
	});

	it('and it is still there: nothing is written', async () => {
		write('a');
		await run();
		engine.stop();
		const before = vault.text.get(NOTE);
		start();
		engine.start();
		await wait(30_000);
		expect(vault.text.get(NOTE)).toBe(before);
		expect(storage).toBeNull();
	});

	it.each([
		['before anything was written', 'Mine\n'],
		['after the text and before the name', 'Mine\n\n***\n\nText of a\n'],
		['after the text of an otherwise empty note', '\n\nText of a\n'],
	])('%s: in the note once, with its name', async (_name, text) => {
		write('a');
		overwrite(text);
		storage = JSON.stringify({ source: 'here', scans: [{ id: 'a', path: NOTE, wrote: false, marked: false, again: false }] });
		start();
		engine.start();
		await wait(30_000);
		expect(textOf('a')).toBe(1);
		expect(vault.frontmatter(NOTE)).toEqual({ 'papersync-scans': ['a'] });
		expect(synced('a')).toBe(true);
		expect(storage).toBeNull();
	});

	it('before a new note was made: the note is made', async () => {
		write('a');
		vault.remove(NOTE);
		storage = JSON.stringify({ source: 'here', scans: [{ id: 'a', path: NOTE, wrote: false, marked: false, again: false }] });
		start();
		await wait(0);
		engine.start();
		await wait(30_000);
		expect(textOf('a')).toBe(1);
	});
});

describe('what the user does in between', () => {
	it('deleting the note is an answer: nothing is written again', async () => {
		write('a');
		const backend = start();
		jest.spyOn(backend, 'markSynced').mockRejectedValueOnce(createSyncError('network_timeout', 'busy'));
		await run();
		vault.remove(NOTE);
		await wait(30_000);
		expect(textOf('a')).toBe(0);
		expect(vault.files.has(NOTE)).toBe(false);
		expect(synced('a')).toBe(true);
		expect(storage).toBeNull();
	});

	it('renaming the note, or moving the scan with its name to another one, is fine', async () => {
		write('a');
		await run();
		vault.rename(NOTE, 'Archive/Meeting.md');
		vault.put(NOTE, 'A new note here\n');
		await wait(30_000);
		expect(textOf('a')).toBe(1);
		expect(storage).toBeNull();
	});

	it('what Obsidian remembers of the note does not count, only the note', async () => {
		write('a');
		await run();
		overwrite();
		const cached = vault.app.metadataCache;
		jest.spyOn(vault, 'frontmatter').mockImplementation(() => ({ 'papersync-scans': ['a'] }));
		expect(cached).toBeDefined();
		await wait(LOOK_AFTER_MS);
		expect(textOf('a')).toBe(1);
	});

	it('deleting the scan file ends it', async () => {
		write('a');
		await run();
		overwrite();
		fs.rmSync(file('a'));
		await wait(30_000);
		expect(textOf('a')).toBe(0);
		expect(storage).toBeNull();
	});

	it('connecting another folder ends it', async () => {
		write('a');
		await run();
		const written = new WrittenScans({ load: () => JSON.parse(storage!) as unknown, save: (saved) => { storage = saved && JSON.stringify(saved); } });
		written.open('elsewhere');
		expect(written.nextIn).toBeNull();
		expect(storage).toBeNull();
		written.put({ id: 'x', path: 'X.md', wrote: true, marked: true, again: false });
		written.open('elsewhere'); // sync started again
		expect(written.has('x')).toBe(true);
		written.open('back here');
		expect(written.has('x')).toBe(false);
		written.change('x', { again: true });
		expect(storage).toBeNull();
	});
});

it('a note whose properties cannot be read has the scan once, and gets its name when they can', async () => {
	const broken = '---\ntitle: a: b\n---\nMine\n';
	overwrite(broken);
	write('a');
	await run();
	expect(textOf('a')).toBe(1);
	await wait(60_000);
	await run();
	expect(textOf('a')).toBe(1);
	expect(storage).toBeNull();

	vault.remove(NOTE);
	overwrite(broken);
	vault.put(NOTE, broken);
	write('b');
	await run();
	vault.text.set(NOTE, vault.text.get(NOTE)!.replace('a: b', 'ab'));
	await wait(LOOK_AFTER_MS);
	expect(textOf('b')).toBe(1);
	expect(vault.frontmatter(NOTE)).toEqual({ title: 'ab', 'papersync-scans': ['b'] });
});

it('a plugin that only takes the name out does not double the text', async () => {
	write('a');
	await run();
	overwrite('Mine\n\n***\n\nText of a\n');
	await wait(LOOK_AFTER_MS);
	expect(textOf('a')).toBe(1);
	expect(vault.frontmatter(NOTE)).toEqual({ 'papersync-scans': ['a'] });
	expect(storage).toBeNull();
});

it('without a place to remember it, the look is still made while Obsidian runs', async () => {
	write('a');
	const written = new WrittenScans();
	written.open('here');
	const backend = new FolderBackend(dir);
	engine = new SyncEngine(backend, vault.app, config, new ErrorHandler(), state, undefined, written);
	await run();
	overwrite();
	Object.assign(backend, { findScans: undefined });
	await wait(LOOK_AFTER_MS);
	expect(written.nextIn).toBeNull(); // a source that can't look a file up ends it
});

it('the photo comes along when it is written again', async () => {
	write('a');
	fs.writeFileSync(path.join(dir, 'a.jpg'), 'photo');
	start(new FolderBackend(dir), { ...config, downloadImages: true });
	await run();
	overwrite();
	await wait(LOOK_AFTER_MS);
	expect(vault.text.get(NOTE)).toContain('Text of a\n\n![[Attachments/papersync-a.jpg]]\n');
	expect(vault.binary.size).toBe(1);
});

describe('the mark in the scan file', () => {
	it('is made up for by the look when it failed, and the note is not touched', async () => {
		write('a');
		const backend = start();
		const mark = jest.spyOn(backend, 'markSynced').mockRejectedValueOnce(createSyncError('network_timeout', 'no'));
		await run();
		await run();
		expect(synced('a')).toBe(false);
		expect(textOf('a')).toBe(1);
		expect(notices.filter((notice) => notice !== STRINGS.NOTICE_SYNCING(1))).toEqual(['Papersync: added 1 scan to 2026-12-23']);
		mark.mockRejectedValueOnce(createSyncError('network_timeout', 'still no'));
		await wait(LOOK_AFTER_MS);
		expect(remembered()).toHaveLength(1);
		await wait(RETRY_SCHEDULE_MS[0] + 1000);
		expect(synced('a')).toBe(true);
		expect(mark).toHaveBeenCalledTimes(3);
		expect(storage).toBeNull();
	});

	it('that never works in a read-only folder is said once, and the note is enough', async () => {
		write('a', 'b');
		const backend = start();
		jest.spyOn(backend, 'markSynced').mockRejectedValue(createSyncError('folder_access', 'EROFS'));
		await run();
		await wait(30_000);
		expect(notices.filter((notice) => notice === STRINGS.NOTICE_FOLDER_ACCESS)).toHaveLength(1);
		expect(storage).toBeNull();
		vault.rename(NOTE, 'Archive/Meeting.md');
		write('c');
		await run();
		expect(['a', 'b', 'c'].map(textOf)).toEqual([1, 1, 1]);
	});

	it('is not missed when the file went away first', async () => {
		write('a');
		const backend = start();
		jest.spyOn(backend, 'markSynced').mockRejectedValue(createSyncError('scan_missing', 'gone'));
		await run();
		await wait(LOOK_AFTER_MS);
		expect(notices).not.toContain(STRINGS.NOTICE_FOLDER_ACCESS);
		expect(storage).toBeNull();
	});
});

describe('when the look cannot be finished', () => {
	it('a note another plugin is working on is left until that is done', async () => {
		const pending = new Set<string>();
		vault.community['templater-obsidian'] = { templater: { files_with_pending_templates: pending } };
		start();
		write('a');
		await run();
		pending.add(NOTE);
		await wait(LOOK_AFTER_MS + RETRY_SCHEDULE_MS[0]);
		expect(remembered()).toHaveLength(1);
		overwrite();
		pending.clear();
		await wait(RETRY_SCHEDULE_MS[1] + 1000);
		expect(textOf('a')).toBe(1);
	});

	it('it is made later and later, and ends when it could', async () => {
		write('a');
		const backend = start();
		await run();
		overwrite();
		const find = jest.spyOn(backend, 'findScans' as never).mockRejectedValue(createSyncError('folder_missing', 'unplugged') as never);
		await wait(LOOK_AFTER_MS + RETRY_SCHEDULE_MS[0] + RETRY_SCHEDULE_MS[1] + 3_000);
		expect(find).toHaveBeenCalledTimes(3);
		find.mockRestore();
		await wait(RETRY_SCHEDULE_MS[2] + 1000);
		expect(textOf('a')).toBe(1);
		await wait(LOOK_AFTER_MS);
		expect(jest.getTimerCount()).toBe(0);
	});

	it.each([
		['the scan file is damaged by now', 'schema_mismatch', ['schema_mismatch']],
		['the scan file went away at that moment', 'scan_missing', []],
	] as const)('%s', async (_name, type, reasons) => {
		write('a');
		const backend = start();
		await run();
		overwrite();
		jest.spyOn(backend, 'fetchScan').mockRejectedValue(createSyncError(type, 'no'));
		await wait(60_000);
		expect(state.snapshot.stuck.map(({ reason }) => reason)).toEqual(reasons);
		expect(jest.getTimerCount()).toBe(0);
	});

	it('Drive is not asked while offline, and a stopped engine asks nothing', async () => {
		write('a', 'b');
		const backend = Object.assign(start(), { needsNetwork: true });
		Object.defineProperty(window.navigator, 'onLine', { value: true, configurable: true });
		await run();
		overwrite();
		const find = jest.spyOn(backend, 'findScans' as never);
		Object.defineProperty(window.navigator, 'onLine', { value: false, configurable: true });
		await wait(LOOK_AFTER_MS);
		expect(find).not.toHaveBeenCalled();
		Object.defineProperty(window.navigator, 'onLine', { value: true, configurable: true });
		find.mockImplementation((() => { engine.stop(); return Promise.resolve([]); }) as never);
		await wait(RETRY_SCHEDULE_MS[0] + 1000);
		expect(find).toHaveBeenCalledTimes(1);
		expect(remembered().map(({ id }) => id)).toEqual(['b']);
	});

	it('an import that is running goes first', async () => {
		write('a');
		const backend = start();
		await run();
		overwrite();
		write('b');
		let release!: () => void;
		const fetchScan = backend.fetchScan.bind(backend);
		jest.spyOn(backend, 'fetchScan').mockImplementationOnce(async (ref) => {
			await new Promise<void>((resolve) => { release = resolve; });
			return fetchScan(ref);
		});
		const pass = engine.forceSyncNow({ quiet: true });
		await wait(LOOK_AFTER_MS + 1000);
		expect(textOf('a')).toBe(0);
		release();
		await settle(pass);
		await wait(LOOK_AFTER_MS);
		expect([textOf('a'), textOf('b')]).toEqual([1, 1]);
	});
});

it('a scan whose note could not be written is not remembered as written', async () => {
	write('a');
	const { app } = vault;
	jest.spyOn(vault, 'app', 'get').mockReturnValue(Object.assign(app, { vault: { ...app.vault, process: () => Promise.reject(new Error('disk full')) } }) as never);
	start();
	await run();
	expect(storage).toBeNull();
	expect(state.snapshot.stuck).toEqual([{ fileName: 'a.json', reason: 'vault_write_failed' }]);
});
