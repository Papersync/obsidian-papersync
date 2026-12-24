// A scan is written into its note once, and then marked in its own file. Nothing about it is
// stored: after a restart the note is the record.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as obsidian from 'obsidian';
import { FolderBackend } from '@/sync/folder-backend';
import { SyncEngine } from '@/sync/sync-engine';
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
	await wait(10_000);
	expect(vault.text.get(NOTE)).toBe(before);
	expect(jest.getTimerCount()).toBe(0);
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

describe('the mark in the scan file', () => {
	it('is tried again by itself when it failed, and the note is not touched, whatever the user did to it', async () => {
		write('a');
		const backend = start();
		const mark = jest.spyOn(backend, 'markSynced').mockRejectedValue(createSyncError('network_timeout', 'no'));
		await run();
		await wait(10_000);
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
