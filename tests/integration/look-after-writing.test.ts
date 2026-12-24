// A scan written into a note is looked for once more, some seconds later. Whatever another
// plugin or the user does meanwhile, it is not lost, not there twice, and not put back
// against the user's will. Nothing about it is stored: after a restart the note is the record.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as obsidian from 'obsidian';
import { FolderBackend } from '@/sync/folder-backend';
import { LOOK_AFTER_MS, SyncEngine } from '@/sync/sync-engine';
import { RETRY_SCHEDULE_MS } from '@/sync/retry-schedule';
import { SyncState } from '@/sync/sync-state';
import type { ScanListing, SyncBackend } from '@/sync/sync-backend';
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
let engine: SyncEngine;
let state: SyncState;

const file = (id: string): string => path.join(dir, `${id}.json`);
const synced = (id: string): boolean => (JSON.parse(fs.readFileSync(file(id), 'utf-8')) as { synced?: boolean }).synced === true;
const textOf = (id: string): number => [...vault.text.values()].join('\n').split(`Text of ${id}\n`).length - 1;
const wait = (ms: number): Promise<void> => settle(new Promise((resolve) => setTimeout(resolve, ms)));
const run = (quiet = true): Promise<void> => settle(engine.forceSyncNow({ quiet }));

function write(...ids: string[]): void {
	for (const id of ids) {
		fs.writeFileSync(file(id), JSON.stringify({
			version: 1, createdAt: '2026-12-23T14:30:00Z', markdown: `Text of ${id}`, confidence: 95, provider: 'p', model: 'm', imageFileName: `${id}.jpg`,
		}));
	}
}
function start(backend: SyncBackend = new FolderBackend(dir), cfg = config): SyncBackend {
	engine?.stop();
	state = new SyncState('');
	engine = new SyncEngine(backend, vault.app, cfg, new ErrorHandler(), state);
	return backend;
}
// Another plugin puts its older copy back.
const overwrite = (text = 'Mine\n', note = NOTE): void => { vault.text.set(note, text); };

beforeEach(() => {
	jest.useFakeTimers();
	jest.setSystemTime(new Date('2026-12-24T08:00:00Z'));
	dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papersync-look-'));
	vault = new FakeVault({ [NOTE]: 'Mine\n' });
	notices = [];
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

it('a scan that stayed is done, and marked for other computers at once', async () => {
	write('a');
	await run();
	expect(synced('a')).toBe(true);
	const before = vault.text.get(NOTE);
	await wait(LOOK_AFTER_MS);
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
	expect(notices).toEqual([]);
	expect(textOf('a')).toBe(1);
	expect(jest.getTimerCount()).toBe(0);
});

it('one that is gone again is left out: one message with the note, nothing in Settings, never again', async () => {
	write('a');
	await run();
	overwrite();
	await wait(LOOK_AFTER_MS);
	overwrite();
	notices = [];
	await wait(LOOK_AFTER_MS);
	expect(notices).toEqual([STRINGS.NOTICE_GONE_FROM_NOTE('2026-12-23')]);
	expect(state.snapshot.stuck).toEqual([]);
	expect(jest.getTimerCount()).toBe(0);
	notices = [];
	await run(false);
	expect(notices).toEqual([STRINGS.NOTICE_NOTHING_NEW]);
	expect(textOf('a')).toBe(0);
});

it('each has its own time: one written while another is about to be looked at is not looked at too early', async () => {
	write('a');
	await run();
	await wait(6_000);
	write('b');
	await run();
	await wait(3_000);
	overwrite(vault.text.get(NOTE)!.replace(/\n\*\*\*\n\nText of b\n/, '').replace('  - b\n', ''));
	await wait(LOOK_AFTER_MS);
	expect([textOf('a'), textOf('b')]).toEqual([1, 1]);
});

it('a clock that is set back does not put it off', async () => {
	write('a');
	await run();
	jest.setSystemTime(Date.now() - 86_400_000);
	overwrite();
	await wait(LOOK_AFTER_MS);
	expect(textOf('a')).toBe(1);
});

describe('it is made on every way out of a pass', () => {
	it('also when another look into the folder was asked for meanwhile and found nothing', async () => {
		write('a');
		const backend = start();
		const fetchScan = backend.fetchScan.bind(backend);
		jest.spyOn(backend, 'fetchScan').mockImplementation(async (ref) => {
			await engine.forceSyncNow({ quiet: true });
			return fetchScan(ref);
		});
		await run();
		overwrite();
		await wait(LOOK_AFTER_MS + 1_000);
		expect(textOf('a')).toBe(1);
	});

	it('also when the next look into the folder failed', async () => {
		write('a');
		const backend = start();
		const fetchScan = backend.fetchScan.bind(backend);
		jest.spyOn(backend, 'fetchScan').mockImplementation(async (ref) => {
			await engine.forceSyncNow({ quiet: true });
			jest.spyOn(backend, 'discoverUnsynced').mockRejectedValueOnce(createSyncError('folder_access', 'EIO', true));
			return fetchScan(ref);
		});
		await run();
		overwrite();
		await wait(LOOK_AFTER_MS + 1_000);
		expect(textOf('a')).toBe(1);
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

it('a similar list that was in the note before does not hide that the new one is gone', async () => {
	const older = 'Mine\n- [ ] Milk\n- [ ] Bread\n- [ ] Call Sara\n';
	overwrite(older);
	fs.writeFileSync(file('a'), JSON.stringify({
		version: 1, createdAt: '2026-12-23T14:30:00Z', markdown: '- [ ] Milk\n- [ ] Bread\n- [ ] Pay rent', confidence: 95, provider: 'p', model: 'm', imageFileName: 'a.jpg',
	}));
	await run();
	overwrite(older);
	await wait(LOOK_AFTER_MS);
	expect(vault.text.get(NOTE)).toContain('Pay rent');
});

describe('Obsidian quits in between', () => {
	it.each([
		['after the text and before the name', '\n\n***\n\nText of a\n'],
		['the same, with a photo', '\n\n***\n\nText of a\n\n![[Attachments/papersync-a.jpg]]\n'],
	])('%s: in the note once, with its name', async (_name, text) => {
		write('a');
		if (text.includes('![[')) { fs.writeFileSync(path.join(dir, 'a.jpg'), 'photo'); }
		start(undefined, { ...config, downloadImages: text.includes('![[') });
		overwrite(`Mine${text}`);
		await run();
		await wait(70_000);
		expect(textOf('a')).toBe(1);
		expect(vault.frontmatter(NOTE)).toMatchObject({ 'papersync-scans': ['a'] });
		expect(synced('a')).toBe(true);
	});

	it('after the text of a note of its own', async () => {
		write('a');
		overwrite('\n\nText of a\n');
		await run();
		expect(textOf('a')).toBe(1);
		expect(vault.frontmatter(NOTE)).toEqual({ 'papersync-scans': ['a'] });
	});

	it('after the text alone, and its photo is there now: the text is not written again', async () => {
		write('a');
		fs.writeFileSync(path.join(dir, 'a.jpg'), 'photo');
		start(undefined, { ...config, downloadImages: true });
		overwrite('Mine\n\n***\n\nText of a\n');
		await run();
		expect(textOf('a')).toBe(1);
		expect(vault.frontmatter(NOTE)).toEqual({ 'papersync-scans': ['a'] });
	});

	it('after the name and before the mark: nothing is written again', async () => {
		write('a');
		overwrite('---\npapersync-scans: [a]\n---\nMine\n\n***\n\nText of a\n');
		const before = vault.text.get(NOTE);
		await run();
		expect(vault.text.get(NOTE)).toBe(before);
	});
});

describe('the same words again are another scan', () => {
	const words = (id: string, createdAt: string): void => fs.writeFileSync(file(id), JSON.stringify({
		version: 1, createdAt, markdown: 'Text of milk', confidence: 95, provider: 'p', model: 'm', imageFileName: `${id}.jpg`,
	}));

	it('in one import', async () => {
		words('a', '2026-12-23T14:30:00Z');
		words('b', '2026-12-23T14:31:00Z');
		await run();
		expect(textOf('milk')).toBe(2);
	});

	it('in one import that makes the note', async () => {
		vault.remove(NOTE);
		words('a', '2026-12-23T14:30:00Z');
		words('b', '2026-12-23T14:31:00Z');
		await run();
		expect(textOf('milk')).toBe(2);
	});

	it('photographed after the note was last written, or further up in it', async () => {
		vault.files.get(NOTE)!.stat.mtime = Date.parse('2026-12-23T12:00:00Z');
		overwrite('***\n\nText of milk\n');
		words('b', '2026-12-23T14:31:00Z');
		await run();
		expect(textOf('milk')).toBe(2);

		start();
		overwrite('***\n\nText of milk\n\nAnd more\n');
		words('c', '2026-12-23T14:32:00Z');
		await run();
		expect(textOf('milk')).toBe(2);
	});
});

describe('what the user does in between', () => {
	it('deleting the note is an answer: nothing is written again', async () => {
		write('a');
		await run();
		vault.remove(NOTE);
		await wait(30_000);
		expect(vault.files.has(NOTE)).toBe(false);
		expect(jest.getTimerCount()).toBe(0);
	});

	it('renaming the note is followed: a scan written over there comes back there', async () => {
		write('a');
		await run();
		vault.rename(NOTE, 'Archive/Meeting.md');
		overwrite('Mine\n', 'Archive/Meeting.md');
		vault.put(NOTE, 'A new note here\n');
		await wait(LOOK_AFTER_MS);
		expect(textOf('a')).toBe(1);
	});

	it('moving the scan with its name to another note is fine', async () => {
		write('a');
		await run();
		vault.put('Other.md', vault.text.get(NOTE)!);
		overwrite();
		await wait(30_000);
		expect(textOf('a')).toBe(1);
		expect(notices).not.toContain(STRINGS.NOTICE_GONE_FROM_NOTE('2026-12-23'));
	});

	it('what Obsidian remembers of the note does not count, only the note', async () => {
		write('a');
		await run();
		overwrite();
		jest.spyOn(vault, 'frontmatter').mockImplementation(() => ({ 'papersync-scans': ['a'] }));
		await wait(LOOK_AFTER_MS);
		expect(textOf('a')).toBe(1);
	});

	it.each([
		['deleting the scan file', (): void => fs.rmSync(file('a'))],
		['stopping sync', (): void => engine.stop()],
	])('%s ends it', async (_name, act) => {
		write('a');
		await run();
		overwrite();
		act();
		await wait(30_000);
		expect(textOf('a')).toBe(0);
		expect(jest.getTimerCount()).toBe(0);
	});
});

describe('a note whose properties cannot be read', () => {
	const tasks = (): void => fs.writeFileSync(file('a'), JSON.stringify({
		version: 1, createdAt: '2026-12-23T14:30:00Z', markdown: '- [ ] Text of a\n- [ ] Two', confidence: 95, provider: 'p', model: 'm', imageFileName: 'a.jpg',
	}));

	it('has the scan once, also with a task ticked before the look, and no wrong message', async () => {
		overwrite('---\ntitle: a: b\n---\nMine\n');
		tasks();
		await run();
		vault.text.set(NOTE, vault.text.get(NOTE)!.replace('[ ] Two', '[x] Two'));
		await wait(60_000);
		await run();
		expect(textOf('a')).toBe(1);
		expect(notices).not.toContain(STRINGS.NOTICE_GONE_FROM_NOTE('2026-12-23'));
	});

	it('gets a scan back that was written over there, and nothing more is claimed', async () => {
		const broken = '---\ntitle: a: b\n---\nMine\n';
		overwrite(broken);
		tasks();
		await run();
		overwrite(broken);
		await wait(LOOK_AFTER_MS);
		expect(textOf('a')).toBe(1);
		overwrite(broken);
		notices = [];
		await wait(LOOK_AFTER_MS);
		expect(notices).toEqual([]);
		expect(jest.getTimerCount()).toBe(0);
	});

	it('gets the name when they can be read by then', async () => {
		overwrite('---\ntitle: a: b\n---\nMine\n');
		write('a');
		await run();
		vault.text.set(NOTE, vault.text.get(NOTE)!.replace('a: b', 'ab'));
		await wait(LOOK_AFTER_MS);
		expect(textOf('a')).toBe(1);
		expect(vault.frontmatter(NOTE)).toEqual({ title: 'ab', 'papersync-scans': ['a'] });
	});
});

describe('one with a photo comes back with it', () => {
	const PHOTO = 'Attachments/papersync-a.jpg';
	const source = (): string => path.join(dir, 'a.jpg');
	beforeEach(async () => {
		write('a');
		fs.writeFileSync(source(), 'photo');
		start(new FolderBackend(dir), { ...config, downloadImages: true });
		await run();
		overwrite();
	});

	it.each([['is still there', () => undefined], ['is gone from the folder', () => fs.rmSync(source())]])('when the photo %s: the one in the vault is used', async (_name, change) => {
		change();
		await wait(LOOK_AFTER_MS);
		expect(vault.text.get(NOTE)).toContain(`Text of a\n\n![[${PHOTO}]]\n`);
		expect([...vault.binary.keys()]).toEqual([PHOTO]);
	});

	it('when the user deleted it from the vault: it is saved again first', async () => {
		vault.remove(PHOTO);
		vault.binary.clear();
		await wait(LOOK_AFTER_MS);
		expect(vault.text.get(NOTE)).toContain(`![[${PHOTO}]]`);
		expect(vault.binary.size).toBe(1);
	});

	it('not without it when it is nowhere, until it is back', async () => {
		vault.remove(PHOTO);
		vault.binary.clear();
		fs.rmSync(source());
		const before = vault.snapshot();
		await wait(120_000);
		expect(vault.snapshot()).toBe(before);
		fs.writeFileSync(source(), 'photo');
		await wait(300_000);
		expect(vault.text.get(NOTE)).toContain(`![[${PHOTO}]]`);
	});
});

describe('the mark in the scan file', () => {
	it('is tried again by itself when it failed, and the note is not touched, whatever the user did to it', async () => {
		write('a');
		const backend = start();
		const mark = jest.spyOn(backend, 'markSynced').mockRejectedValue(createSyncError('network_timeout', 'no'));
		await run();
		await wait(LOOK_AFTER_MS);
		overwrite(); // taken out after it was seen in the note
		await wait(300_000);
		expect(mark.mock.calls.length).toBeGreaterThan(2);
		expect(textOf('a')).toBe(0);
		mark.mockRestore();
		await wait(RETRY_SCHEDULE_MS[3] + 1000);
		expect(synced('a')).toBe(true);
		expect(textOf('a')).toBe(0);
		expect(jest.getTimerCount()).toBe(0);
	});

	it('is made up for at the next poll', async () => {
		write('a');
		const backend = Object.assign(new FolderBackend(dir), { polls: true });
		let polled!: (refs: ScanListing) => void;
		jest.spyOn(backend, 'setOnPollResult').mockImplementation(({ succeeded }) => { polled = succeeded; });
		start(backend);
		jest.spyOn(backend, 'markSynced').mockRejectedValueOnce(createSyncError('network_timeout', 'no'));
		await run();
		expect(synced('a')).toBe(false);
		polled([]);
		await wait(1000);
		expect(synced('a')).toBe(true);
	});

	it('that never works in a read-only folder is said once, and the note is enough', async () => {
		write('a', 'b');
		const backend = start();
		jest.spyOn(backend, 'markSynced').mockRejectedValue(createSyncError('folder_access', 'EROFS'));
		await run();
		await wait(30_000);
		expect(notices.filter((notice) => notice === STRINGS.NOTICE_FOLDER_ACCESS)).toHaveLength(1);
		vault.rename(NOTE, 'Archive/Meeting.md');
		write('c');
		await run();
		start(backend);
		await run();
		expect(['a', 'b', 'c'].map(textOf)).toEqual([1, 1, 1]);
	});

	it('is not missed when the file went away first', async () => {
		write('a');
		const backend = start();
		jest.spyOn(backend, 'markSynced').mockRejectedValue(createSyncError('scan_missing', 'gone'));
		await run();
		expect(notices).not.toContain(STRINGS.NOTICE_FOLDER_ACCESS);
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
		const fetchScan = jest.spyOn(backend, 'fetchScan').mockRejectedValue(createSyncError('network_timeout', 'offline'));
		await wait(LOOK_AFTER_MS + RETRY_SCHEDULE_MS[0] + RETRY_SCHEDULE_MS[1] + 3_000);
		expect(fetchScan).toHaveBeenCalledTimes(3);
		fetchScan.mockRestore();
		await wait(RETRY_SCHEDULE_MS[2] + 1000);
		expect(textOf('a')).toBe(1);
		await wait(LOOK_AFTER_MS);
		expect(jest.getTimerCount()).toBe(0);
	});

	it('a scan file that is damaged by now ends it', async () => {
		write('a');
		const backend = start();
		await run();
		overwrite();
		jest.spyOn(backend, 'fetchScan').mockRejectedValue(createSyncError('schema_mismatch', 'no'));
		await wait(60_000);
		expect(jest.getTimerCount()).toBe(0);
	});

	it('stopping in the middle of it writes nothing', async () => {
		write('a');
		const backend = start();
		await run();
		overwrite();
		const fetchScan = backend.fetchScan.bind(backend);
		jest.spyOn(backend, 'fetchScan').mockImplementation((ref) => { engine.stop(); return fetchScan(ref); });
		await wait(60_000);
		expect(vault.text.get(NOTE)).toBe('Mine\n');
	});

	it('a stopped engine looks no further', async () => {
		write('a', 'b');
		const backend = start();
		await run();
		overwrite();
		const fetchScan = jest.spyOn(backend, 'fetchScan').mockImplementation(() => { engine.stop(); return Promise.reject(createSyncError('network_timeout', 'no')); });
		await wait(60_000);
		expect(fetchScan).toHaveBeenCalledTimes(1);
	});
});

it('a scan whose note could not be written is tried again as if for the first time', async () => {
	write('a');
	const { app } = vault;
	const spy = jest.spyOn(vault, 'app', 'get').mockReturnValue(Object.assign(app, { vault: { ...app.vault, process: () => Promise.reject(new Error('disk full')) } }) as never);
	start();
	await run();
	expect(state.snapshot.stuck).toEqual([{ fileName: 'a.json', reason: 'vault_write_failed' }]);
	spy.mockRestore();
	start();
	await run();
	expect(textOf('a')).toBe(1);
});
