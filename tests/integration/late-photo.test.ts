// A photo that arrives after its text was imported: real folder, real engine, a vault
// that keeps what is written. Two engines on one vault stand for two computers.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as obsidian from 'obsidian';
import { FolderBackend } from '@/sync/folder-backend';
import { SyncEngine } from '@/sync/sync-engine';
import { SyncState } from '@/sync/sync-state';
import type { SyncBackend } from '@/sync/sync-backend';
import { ErrorHandler } from '@/errors/error-handler';
import { OTHER_COMPUTER_WAIT_MS } from '@/sync/late-photos';
import { STRINGS } from '@/utils/strings';
import { FakeVault } from '../fake-vault';
import { realTick } from '../settle';

const NOTE = 'Notes/2026-12-23.md';
const config = {
	templateString: '{{ps_separator}}\n\n## {{ps_scan_time}}\n\n{{ps_markdown}}\n\n> [!abstract]- Source\n> ![[{{ps_image_file}}]]\n',
	saveTo: 'custom' as const, customFolder: 'Notes', customFileName: 'YYYY-MM-DD',
	attachmentsFolder: 'Attachments',
	downloadImages: true,
};

let dir: string;
let vault: FakeVault;
let notices: string[];
let engines: SyncEngine[];

function computer(backend: SyncBackend = new FolderBackend(dir), cfg = config): SyncEngine {
	const engine = new SyncEngine(backend, vault.app, cfg, new ErrorHandler(), new SyncState(''));
	engines.push(engine);
	return engine;
}

function writeScan(id = 'scan', markdown = '- [ ] Call the plumber\n- [ ] Book train tickets'): void {
	fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({
		version: 1, createdAt: '2026-12-23T14:30:00Z', markdown, confidence: 95, provider: 'p', model: 'm', imageFileName: `${id}.jpg`,
	}));
}
const photoArrives = (id = 'scan'): void => fs.writeFileSync(path.join(dir, `${id}.jpg`), `photo of ${id}`);

// Imports the text once the wait for its photo is over.
async function importText(engine: SyncEngine): Promise<void> {
	await engine.forceSyncNow({ quiet: true });
	jest.setSystemTime(Date.now() + 61_000);
	await engine.forceSyncNow({ quiet: true });
}

beforeEach(() => {
	jest.useFakeTimers();
	dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papersync-late-'));
	vault = new FakeVault({ 'Other.md': 'No properties here' });
	notices = [];
	engines = [];
	jest.spyOn(obsidian, 'Notice').mockImplementation(function (m: string | DocumentFragment) {
		notices.push(typeof m === 'string' ? m : (m.textContent ?? ''));
	} as never);
});
afterEach(() => {
	for (const engine of engines) { engine.stop(); }
	fs.rmSync(dir, { recursive: true, force: true });
	jest.useRealTimers();
	jest.restoreAllMocks();
});

it('the note itself remembers that the photo is missing', async () => {
	writeScan();
	await importText(computer());
	expect(vault.frontmatter(NOTE)).toEqual({ 'papersync-scans': ['scan'], 'papersync-missing-photos': ['scan'] });
	expect(vault.text.get(NOTE)).not.toContain('![[');
});

it('adds the photo to the same text when it arrives, once, and says where', async () => {
	const engine = computer();
	writeScan();
	await importText(engine);
	photoArrives();
	notices = [];

	await engine.forceSyncNow({ quiet: true });
	await engine.forceSyncNow({ quiet: true });

	const note = vault.text.get(NOTE)!;
	expect(note).toContain('> [!abstract]- Source\n> ![[Attachments/papersync-scan.jpg]]\n');
	expect(note.match(/Call the plumber/g)).toHaveLength(1);
	expect(note.match(/!\[\[/g)).toHaveLength(1);
	expect(vault.frontmatter(NOTE)).toEqual({ 'papersync-scans': ['scan'] });
	expect(Buffer.from(vault.binary.get('Attachments/papersync-scan.jpg')!).toString()).toBe('photo of scan');
	expect(notices).toEqual(['Papersync: added a photo that arrived late to 2026-12-23']);
});

it('Sync now does not say "nothing new" when it added a photo', async () => {
	const engine = computer();
	writeScan();
	await importText(engine);
	photoArrives();
	notices = [];
	await engine.forceSyncNow();
	expect(notices).toEqual(['Papersync: added a photo that arrived late to 2026-12-23']);
	await engine.forceSyncNow();
	expect(notices[1]).toBe(STRINGS.NOTICE_NOTHING_NEW);
});

it('after a restart, in a note that was renamed and moved, with a task ticked', async () => {
	writeScan();
	await importText(computer());
	vault.rename(NOTE, 'Archive/Plumbing.md');
	vault.text.set('Archive/Plumbing.md', vault.text.get('Archive/Plumbing.md')!.replace('[ ] Call', '[x] Call'));
	photoArrives();

	await computer().forceSyncNow();

	expect(vault.text.get('Archive/Plumbing.md')).toContain('- [x] Call the plumber');
	expect(vault.text.get('Archive/Plumbing.md')).toContain('> ![[Attachments/papersync-scan.jpg]]');
	expect(notices).toContain('Papersync: added a photo that arrived late to Plumbing');
	expect(vault.files.has(NOTE)).toBe(false);
});

it('leaves a changed or moved text alone, keeps the photo, and says so once', async () => {
	const engine = computer();
	writeScan();
	await importText(engine);
	const edited = '---\npapersync-scans: [scan]\npapersync-missing-photos: [scan, other]\n---\nI rewrote all of this\n';
	vault.text.set(NOTE, edited);
	photoArrives();
	notices = [];

	await engine.forceSyncNow();
	await engine.forceSyncNow({ quiet: true });

	expect(vault.text.get(NOTE)).toMatch(/---\nI rewrote all of this\n$/);
	expect(vault.frontmatter(NOTE)).toEqual({ 'papersync-scans': ['scan'], 'papersync-missing-photos': ['other'] });
	expect(vault.binary.has('Attachments/papersync-scan.jpg')).toBe(true);
	expect(notices).toEqual([`${STRINGS.NOTICE_PHOTO_NOT_PLACED('papersync-scan.jpg')}2026-12-23`]);
});

it.each([
	['the note was deleted', () => vault.remove(NOTE)],
	['the user took the property out', () => vault.text.set(NOTE, vault.text.get(NOTE)!.replace(/papersync-missing-photos:\n {2}- scan\n/, ''))],
	['the properties are broken', () => vault.text.set(NOTE, `---\na: [\n---\n${vault.text.get(NOTE)!}`)],
	['Obsidian has not read the notes yet', () => { vault.cacheReady = false; }],
])('does nothing when %s', async (_name, change) => {
	const engine = computer();
	writeScan();
	await importText(engine);
	change();
	const before = vault.text.get(NOTE);
	photoArrives();
	notices = [];
	await engine.forceSyncNow({ quiet: true });
	expect(vault.text.get(NOTE)).toBe(before);
	expect(vault.binary.size).toBe(0);
	expect(notices).toEqual([]);
});

it('does not add it twice when the cache is behind the note', async () => {
	const engine = computer();
	writeScan();
	await importText(engine);
	const stale = vault.frontmatter(NOTE);
	photoArrives();
	await engine.forceSyncNow({ quiet: true });
	const done = vault.text.get(NOTE);
	jest.spyOn(vault, 'frontmatter').mockReturnValue(stale);
	notices = [];
	await engine.forceSyncNow();
	expect(vault.text.get(NOTE)).toBe(done);
	expect(notices).toEqual([STRINGS.NOTICE_NOTHING_NEW]);
});

it('finishes a run that was cut short after the photo was placed', async () => {
	const engine = computer();
	writeScan();
	await importText(engine);
	vault.text.set(NOTE, vault.text.get(NOTE)!.replace('- Source\n', '- Source\n> ![[Attachments/papersync-scan.jpg]]\n'));
	photoArrives();
	await engine.forceSyncNow({ quiet: true });
	expect(vault.text.get(NOTE)!.match(/!\[\[/g)).toHaveLength(1);
	expect(vault.frontmatter(NOTE)).toEqual({ 'papersync-scans': ['scan'] });
});

it('a template without a photo: the file is saved, and nothing is said about the note', async () => {
	const engine = computer(undefined, { ...config, templateString: '## {{ps_scan_time}}\n\n{{ps_markdown}}\n' });
	writeScan();
	await importText(engine);
	const text = vault.text.get(NOTE)!.split('---\n')[2];
	photoArrives();
	notices = [];
	await engine.forceSyncNow({ quiet: true });
	expect(notices).toEqual([]);
	expect(vault.binary.has('Attachments/papersync-scan.jpg')).toBe(true);
	expect(vault.text.get(NOTE)).toContain(text);
	expect(vault.frontmatter(NOTE)).toEqual({ 'papersync-scans': ['scan'] });
});

it('says so when a note cannot remember that its photo is missing', async () => {
	vault.put(NOTE, '---\ntitle: Daily: 23\n---\nMorning\n');
	const engine = computer();
	writeScan();
	await importText(engine);
	expect(notices).toContain(STRINGS.NOTICE_PHOTO_NOT_EXPECTED(NOTE));
	await engine.forceSyncNow({ quiet: true });
	expect(vault.text.get(NOTE)!.match(/Call the plumber/g)).toHaveLength(1);
});

it('a photo that cannot be read at the first try is tried again by itself in a folder, for as long as that helps', async () => {
	const backend = new FolderBackend(dir);
	computer(backend);
	const [engine] = engines;
	writeScan();
	await importText(engine!);
	photoArrives();
	const busy = Object.assign(new Error('EBUSY'), { type: 'folder_access', retriable: true });
	const fetchImage = jest.spyOn(backend, 'fetchImage').mockRejectedValueOnce(busy).mockRejectedValueOnce(busy);
	await engine!.forceSyncNow({ quiet: true });
	for (let i = 0; i < 100; i++) { await jest.advanceTimersByTimeAsync(1_000); await realTick(); }
	expect(fetchImage).toHaveBeenCalledTimes(3);
	expect(vault.text.get(NOTE)).toContain('![[Attachments/papersync-scan.jpg]]');
	expect(jest.getTimerCount()).toBe(0);
});

it('several that cannot be read at the same time wait no longer than one', async () => {
	const backend = new FolderBackend(dir);
	const engine = computer(backend);
	const ids = ['a', 'b', 'c', 'd', 'e'];
	ids.forEach((id) => writeScan(id, `Text of ${id}`));
	await importText(engine);
	ids.forEach(photoArrives);
	const at: number[] = [];
	jest.spyOn(backend, 'fetchImage').mockImplementation((ref) => {
		if (ref.id === 'a') { at.push(Date.now()); }
		return Promise.reject(Object.assign(new Error('EBUSY'), { type: 'folder_access', retriable: true }));
	});
	await engine.forceSyncNow({ quiet: true });
	for (let i = 0; i < 230; i++) { await jest.advanceTimersByTimeAsync(1_000); await realTick(); }
	const pauses = at.slice(1).map((time, i) => Math.round((time - at[i]!) / 10_000) * 10);
	expect(pauses).toEqual([30, 60, 120]);
});

it('and not when trying again cannot help', async () => {
	const backend = new FolderBackend(dir);
	const engine = computer(backend);
	writeScan();
	await importText(engine);
	await jest.advanceTimersByTimeAsync(20_000);
	photoArrives();
	jest.spyOn(backend, 'fetchImage').mockRejectedValue(Object.assign(new Error('EACCES'), { type: 'folder_access', retriable: false }));
	await engine.forceSyncNow({ quiet: true });
	expect(jest.getTimerCount()).toBe(0);
});

it('two photos in two notes are one message, and an empty file is not a photo yet', async () => {
	const engine = computer();
	writeScan('a', 'Page a');
	fs.writeFileSync(path.join(dir, 'b.json'), JSON.stringify({
		version: 1, createdAt: '2026-12-24T09:00:00Z', markdown: 'Page b', confidence: 95, provider: 'p', model: 'm', imageFileName: 'b.jpg',
	}));
	writeScan('c', 'Page c');
	await importText(engine);
	photoArrives('a');
	photoArrives('b');
	fs.writeFileSync(path.join(dir, 'c.jpg'), '');
	notices = [];
	await engine.forceSyncNow({ quiet: true });
	expect(notices).toEqual(['Papersync: added 2 photos that arrived late to 2 notes. Open the last one']);
	expect(vault.frontmatter(NOTE)).toMatchObject({ 'papersync-missing-photos': ['c'] });
	photoArrives('c');
	await engine.forceSyncNow({ quiet: true });
	expect(vault.text.get(NOTE)).toContain('papersync-c.jpg');
});

it('is off while photos are not saved, and the text is not marked as missing one', async () => {
	const engine = computer(undefined, { ...config, downloadImages: false });
	writeScan();
	await engine.forceSyncNow({ quiet: true });
	expect(vault.frontmatter(NOTE)).toEqual({ 'papersync-scans': ['scan'] });
	vault.text.set(NOTE, vault.text.get(NOTE)!.replace('papersync-scans:', 'papersync-missing-photos: [scan]\npapersync-scans:'));
	photoArrives();
	await engine.forceSyncNow();
	expect(vault.binary.size).toBe(0);
});

it('a problem with one photo is not a failed sync', async () => {
	const engine = computer();
	writeScan();
	await importText(engine);
	fs.mkdirSync(path.join(dir, 'scan.jpg'));
	notices = [];
	await engine.forceSyncNow();
	expect(notices).toEqual([STRINGS.NOTICE_NOTHING_NEW]);
	expect(vault.frontmatter(NOTE)).toMatchObject({ 'papersync-missing-photos': ['scan'] });

	const failing = new FolderBackend(dir);
	failing.findScans = () => Promise.reject(new Error('offline'));
	await computer(failing).forceSyncNow();
	expect(notices[1]).toBe(STRINGS.NOTICE_NOTHING_NEW);
});

describe('two computers', () => {
	it('the one that did not import the text lets the other go first', async () => {
		const a = computer();
		const b = computer();
		writeScan();
		await importText(a);
		photoArrives();

		await b.forceSyncNow({ quiet: true });
		await b.forceSyncNow({ quiet: true });
		expect(vault.text.get(NOTE)).not.toContain('![[');
		await a.forceSyncNow({ quiet: true });
		const done = vault.text.get(NOTE)!;
		expect(done).toContain('![[');

		await jest.advanceTimersByTimeAsync(OTHER_COMPUTER_WAIT_MS);
		expect(vault.text.get(NOTE)).toBe(done);
	});

	it('and adds it by itself when the other one is off', async () => {
		writeScan();
		await importText(computer());
		photoArrives();
		const b = computer();
		await b.forceSyncNow({ quiet: true });
		await jest.advanceTimersByTimeAsync(OTHER_COMPUTER_WAIT_MS);
		for (let i = 0; i < 50 && !vault.text.get(NOTE)!.includes('![['); i++) { await realTick(); }
		expect(vault.text.get(NOTE)).toContain('![[');
	});

	it('stopping between two photos leaves the second for later', async () => {
		writeScan('a', 'Page a');
		writeScan('b', 'Page b');
		await importText(computer());
		photoArrives('a');
		photoArrives('b');
		const backend = new FolderBackend(dir);
		const engine = computer(backend);
		const fetchImage = backend.fetchImage.bind(backend);
		backend.fetchImage = (ref) => { engine.stop(); return fetchImage(ref); };
		await engine.forceSyncNow();
		expect(vault.frontmatter(NOTE)).toMatchObject({ 'papersync-missing-photos': ['b'] });
	});

	it('a scan file that was deleted is left as it is in the note', async () => {
		writeScan();
		await importText(computer());
		photoArrives();
		fs.rmSync(path.join(dir, 'scan.json'));
		await computer().forceSyncNow();
		expect(vault.frontmatter(NOTE)).toMatchObject({ 'papersync-missing-photos': ['scan'] });
	});

	it('a stopped engine does not add it later', async () => {
		writeScan();
		await importText(computer());
		photoArrives();
		const b = computer();
		await b.forceSyncNow({ quiet: true });
		b.stop();
		await jest.advanceTimersByTimeAsync(OTHER_COMPUTER_WAIT_MS);
		expect(vault.text.get(NOTE)).not.toContain('![[');
	});
});

describe('Google Drive is not asked at every poll', () => {
	function drive(): { backend: SyncBackend; findScans: jest.Mock; photo: { there: boolean } } {
		const photo = { there: false };
		const folder = new FolderBackend(dir);
		const findScans = jest.fn(async (ids: string[]) => (await folder.findScans(ids)).map((ref) => (photo.there ? ref : { ...ref, imagePath: '' })));
		const backend: SyncBackend = {
			polls: true,
			discoverUnsynced: () => folder.discoverUnsynced(),
			fetchScan: (ref) => folder.fetchScan(ref),
			fetchImage: (ref) => folder.fetchImage(ref),
			markSynced: (ref) => folder.markSynced(ref),
			findScans,
			start: () => undefined,
			stop: () => undefined,
		};
		return { backend, findScans, photo };
	}

	it('often after importing the text, but Sync now always asks', async () => {
		const { backend, findScans } = drive();
		const engine = computer(backend);
		writeScan();
		await importText(engine);
		findScans.mockClear();
		for (let poll = 0; poll < 10; poll++) {
			await engine.forceSyncNow({ quiet: true });
			jest.setSystemTime(Date.now() + 30_000);
		}
		expect(findScans).toHaveBeenCalledTimes(1);
		await engine.forceSyncNow();
		expect(findScans).toHaveBeenCalledTimes(2);
	});

	it('once an hour for a photo missing since an earlier session, and never when none is', async () => {
		writeScan();
		await importText(computer());
		const { backend, findScans } = drive();
		const engine = computer(backend);
		for (let minute = 0; minute < 59; minute++) {
			await engine.forceSyncNow({ quiet: true });
			jest.setSystemTime(Date.now() + 60_000);
		}
		expect(findScans).toHaveBeenCalledTimes(1);

		vault.remove(NOTE);
		await engine.forceSyncNow();
		expect(findScans).toHaveBeenCalledTimes(1);
	});
});

it('a photo noticed while another is being added is not forgotten', async () => {
	const engine = computer();
	writeScan('a', 'Page a');
	writeScan('b', 'Page b');
	await importText(engine);
	photoArrives('a');
	const first = engine.forceSyncNow({ quiet: true });
	photoArrives('b');
	const second = engine.forceSyncNow({ quiet: true });
	await Promise.all([first, second]);
	expect(vault.text.get(NOTE)).toContain('papersync-a.jpg');
	expect(vault.text.get(NOTE)).toContain('papersync-b.jpg');
});
