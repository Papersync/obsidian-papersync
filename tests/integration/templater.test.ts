// Templater fills in the commands of a new daily note: it reads the note 300 ms after it
// was created, waits for the commands, and writes the whole note back. Nothing of the
// plugin's may be in the note before that, and no scan may be called done.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as obsidian from 'obsidian';
import { FolderBackend } from '@/sync/folder-backend';
import { LOOK_AFTER_MS, SyncEngine } from '@/sync/sync-engine';
import { SyncState } from '@/sync/sync-state';
import { ErrorHandler } from '@/errors/error-handler';
import { STRINGS } from '@/utils/strings';
import { FakeVault } from '../fake-vault';
import { settle } from '../settle';

const NOTE = 'Daily/2026-12-23.md';
const config = {
	templateString: '{{ps_separator}}\n\n{{ps_markdown}}\n\n![[{{ps_image_file}}]]\n', saveTo: 'daily' as const, customFolder: '', customFileName: '',
	attachmentsFolder: 'Attachments', downloadImages: false,
};

let dir: string;
let vault: FakeVault;
let notices: string[];
let state: SyncState;
let engine: SyncEngine;
let answer: () => void;
let questions = 0;

const synced = (id: string): boolean => (JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), 'utf-8')) as { synced?: boolean }).synced === true;
const textOf = (id: string): number => vault.text.get(NOTE)!.split(`Text of ${id}\n`).length - 1;
const wait = (ms: number): Promise<void> => settle(new Promise((resolve) => setTimeout(resolve, ms)));
const run = (): Promise<void> => settle(engine.forceSyncNow({ quiet: true }));

function start(template: string, cfg = config): void {
	vault.put('T.md', template);
	state = new SyncState('');
	engine = new SyncEngine(new FolderBackend(dir), vault.app, cfg, new ErrorHandler(), state);
}
function scans(...ids: string[]): void {
	for (const id of ids) {
		fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({
			version: 1, createdAt: '2026-12-23T14:30:00Z', markdown: `Text of ${id}`, confidence: 95, provider: 'p', model: 'm', imageFileName: `${id}.jpg`,
		}));
	}
}

// Order as in Templater's own source: 300 ms after a note was made it reads it, only then
// says that it is working on it, runs the commands and writes the whole note back.
// `moves`: the template has tp.file.move, at its start or after its question, and the note
// keeps its first name for Templater.
function templater({ onNewNotes = true, question = false, saysSoAfter = 0, takes = 0, moves = '' } = {}): Set<string> {
	const pending = new Set<string>();
	vault.community['templater-obsidian'] = { templater: { files_with_pending_templates: pending } };
	const answered = question ? new Promise<void>((resolve) => { answer = resolve; }) : Promise.resolve();
	const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
	vault.onCreate = (file) => {
		if (!onNewNotes) {return;}
		void (async () => {
			await pause(300);
			const read = vault.text.get(file.path)!;
			const name = file.path;
			void pause(saysSoAfter).then(() => pending.add(name));
			const move = (): void => { questions++; if (moves) { vault.rename(name, moves); } };
			if (!question) { await pause(100); move(); }
			await pause(takes);
			await answered;
			if (question) { move(); }
			vault.text.set(file.path, read.replace(/<%\*.*?-%>\n/g, '').replace(/<%.*?%>/g, 'fine'));
			await pause(0);
			pending.delete(name);
		})();
	};
	return pending;
}

beforeEach(() => {
	questions = 0;
	jest.useFakeTimers();
	dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papersync-templater-'));
	vault = new FakeVault();
	vault.corePlugins['daily-notes'] = { enabled: true, instance: { options: { folder: 'Daily', template: 'T' } } };
	notices = [];
	jest.spyOn(obsidian, 'Notice').mockImplementation(function (m: string | DocumentFragment) {
		notices.push(typeof m === 'string' ? m : (m.textContent ?? ''));
	} as never);
});
afterEach(() => {
	engine.stop();
	jest.useRealTimers();
	jest.restoreAllMocks();
	fs.rmSync(dir, { recursive: true, force: true });
});

it('both scans of the day go in after the commands have run', async () => {
	templater();
	scans('a', 'b');
	start('# <% tp.x %>');
	await run();
	expect(vault.text.get(NOTE)).toContain('# fine\n\n***\n\nText of a\n\n***\n\nText of b\n');
	expect([synced('a'), synced('b')]).toEqual([true, true]);
	expect(state.snapshot.stuck).toEqual([]);
});

it('while a question of the template is open, the scans wait outside the note, and go in by themselves', async () => {
	templater({ question: true });
	scans('a', 'b');
	start('Mood: <% await tp.system.prompt("Mood") %>');
	await run();
	expect(vault.text.get(NOTE)).toBe('Mood: <% await tp.system.prompt("Mood") %>');
	expect([synced('a'), synced('b')]).toEqual([false, false]);
	expect(state.snapshot.stuck.map(({ reason }) => reason)).toEqual(['note_busy', 'note_busy']);
	expect(notices.filter((notice) => notice === STRINGS.NOTICE_NOTE_BUSY)).toHaveLength(1);

	// Sync now answers, once for both.
	notices = [];
	await settle(engine.forceSyncNow());
	expect(notices).toEqual([STRINGS.NOTICE_SYNCING(2), STRINGS.NOTICE_NOTE_BUSY]);

	// Asked again and again without another word, until the answer comes.
	await wait(100_000);
	expect(vault.text.get(NOTE)).not.toContain('Text of');
	expect(notices.filter((notice) => notice === STRINGS.NOTICE_NOTE_BUSY)).toHaveLength(1);
	answer();
	await wait(300_000);
	expect(vault.text.get(NOTE)).toContain('Mood: fine\n');
	expect([textOf('a'), textOf('b'), synced('a'), synced('b')]).toEqual([1, 1, true, true]);
	expect(state.snapshot.stuck).toEqual([]);
});

it('a script above the properties, and properties that only the commands make readable, stay the note\'s own', async () => {
	templater();
	scans('a');
	start('<%* const w = 1 -%>\n---\ntags: [daily]\nprev: "[["<% tp.date %>"]]\n---\n# Day'.replace('"[["<% tp.date %>"]]', '<% tp.date("x: y: z") %>'));
	await run();
	expect(vault.frontmatter(NOTE)).toEqual({ tags: ['daily'], prev: 'fine', 'papersync-scans': ['a'] });
	expect(textOf('a')).toBe(1);
});

it.each([
	['Templater is off', () => undefined],
	['Templater is on and did not start', () => { vault.community['templater-obsidian'] = null; }],
	['Templater does not run on new notes', () => { templater({ onNewNotes: false }); }],
])('a user whose commands are never run gets the scans all the same: %s', async (_name, setUp) => {
	setUp();
	scans('a', 'b');
	start('# <% tp.x %>');
	await run();
	expect([textOf('a'), textOf('b')]).toEqual([1, 1]);
	expect(vault.text.get(NOTE)).toContain('# <% tp.x %>');
});

it('a note Templater was asked to fill in later is left alone meanwhile', async () => {
	const pending = templater();
	scans('a');
	start('# Day');
	await run();
	pending.add(NOTE);
	scans('b');
	const before = vault.text.get(NOTE);
	await run();
	await wait(10_000);
	expect(vault.text.get(NOTE)).toBe(before);
	pending.clear();
	await wait(100_000);
	expect([textOf('a'), textOf('b')]).toEqual([1, 1]);
});

it('a scan with a photo waits with its photo saved once, and goes in whole', async () => {
	templater({ question: true });
	scans('a');
	fs.writeFileSync(path.join(dir, 'a.jpg'), 'photo');
	start('<% await tp.system.prompt("Mood") %>', { ...config, downloadImages: true });
	await run();
	await wait(100_000);
	expect(textOf('a')).toBe(0);
	answer();
	await wait(300_000);
	expect(vault.text.get(NOTE)).toContain('Text of a\n\n![[Attachments/papersync-a.jpg]]\n');
	expect([...vault.binary.keys()]).toEqual(['Attachments/papersync-a.jpg']);
});

it('a Templater that starts late because Obsidian stalled is still waited for', async () => {
	templater({ question: true, saysSoAfter: 800 });
	scans('a');
	start('<%* const w = 1 -%>\n---\nmood: <% await tp.system.prompt("Mood") %>\n---\n');
	await run();
	expect(textOf('a')).toBe(0);
	answer();
	await wait(60_000);
	expect(vault.frontmatter(NOTE)).toEqual({ mood: 'fine', 'papersync-scans': ['a'] });
});

it('a note whose time is a millisecond ahead of the clock is new all the same', async () => {
	templater({ question: true });
	const { onCreate } = vault;
	vault.onCreate = (file) => { file.stat.ctime++; onCreate(file); };
	scans('a');
	start('<% await tp.system.prompt("Mood") %>');
	await run();
	expect(textOf('a')).toBe(0);
	answer();
});

it.each([1_500, 8_000])('a template that moves its own note and then takes %d ms: the scan goes into the moved note, after that', async (takes) => {
	const moved = 'Journal/2026-12-23.md';
	templater({ takes, moves: moved });
	scans('a');
	start('<% await tp.file.move("Journal/" + tp.file.title) %># Day');
	await run();
	await wait(60_000);
	expect(vault.text.get(moved)).toContain('fine# Day\n\n***\n\nText of a\n');
	expect(vault.frontmatter(moved)).toEqual({ 'papersync-scans': ['a'] });
	expect([...vault.text.values()].join('').split('Text of a\n')).toHaveLength(2);
	expect(synced('a')).toBe(true);
	expect(notices).toContain('Papersync: added 1 scan to 2026-12-23');

	// The next one of the day joins it, as long as that note is there.
	scans('b');
	await run();
	expect([...vault.files.keys()].filter((name) => name.endsWith('2026-12-23.md'))).toEqual([moved]);
	expect(vault.text.get(moved)).toContain('Text of b\n');
	vault.remove(moved);
	templater();
	scans('c');
	await run();
	expect(vault.text.get(NOTE)).toContain('Text of c\n');
});

it('a template that asks first and moves its note then: one note and one question, however late the answer', async () => {
	const moved = 'Journal/2026-12-23.md';
	templater({ question: true, moves: moved });
	scans('a');
	start('<% await tp.file.move("Journal/" + await tp.system.prompt("Title")) %># Day');
	await run();
	await wait(8_000);
	answer();
	await wait(100_000);
	expect(questions).toBe(1);
	expect([...vault.files.keys()].filter((name) => name.endsWith('2026-12-23.md'))).toEqual([moved]);
	expect(vault.frontmatter(moved)).toEqual({ 'papersync-scans': ['a'] });
	expect(synced('a')).toBe(true);
});

it('the same for a note that starts from the template for new notes', async () => {
	const moved = 'Journal/2026-12-23.md';
	vault.corePlugins = {};
	vault.newNoteTemplate = 'T';
	templater({ question: true, moves: moved });
	scans('a');
	start('<% await tp.file.move("Journal/" + await tp.system.prompt("Title")) %># Day', { ...config, saveTo: 'custom', customFolder: 'Notes', customFileName: 'YYYY-MM-DD' } as never);
	await run();
	await wait(8_000);
	answer();
	await wait(100_000);
	expect([...vault.files.keys()].filter((name) => name.endsWith('2026-12-23.md'))).toEqual([moved]);
	expect(vault.text.get(moved)).toContain('Text of a');
	expect(questions).toBe(1);
});

it('a note that was deleted while its question was open is made anew', async () => {
	const pending = templater({ question: true });
	scans('a');
	start('<% await tp.system.prompt("Title") %># Day');
	await run();
	vault.remove(NOTE);
	pending.clear();
	vault.onCreate = () => undefined;
	await wait(40_000);
	expect(textOf('a')).toBe(1);
});

it('a note the user moved later does not take the next scans of the day', async () => {
	templater();
	scans('a');
	start('# Day');
	await run();
	await wait(LOOK_AFTER_MS);
	vault.rename(NOTE, 'Archive/Meeting.md');
	scans('b');
	await run();
	await wait(LOOK_AFTER_MS);
	expect(vault.text.get('Archive/Meeting.md')).not.toContain('Text of b');
	expect(textOf('b')).toBe(1);
});

it('a day at a time while a question is open, so quitting leaves one unfinished note at most', async () => {
	templater({ question: true });
	scans('a');
	fs.writeFileSync(path.join(dir, 'b.json'), fs.readFileSync(path.join(dir, 'a.json'), 'utf-8').replace('12-23T', '12-22T').replace('Text of a', 'Text of b'));
	start('<% await tp.system.prompt("Mood") %>');
	await run();
	expect([...vault.files.keys()].filter((name) => name.startsWith('Daily/'))).toEqual([NOTE]);
	expect(state.snapshot.stuck).toHaveLength(2);

	answer();
	await wait(100_000);
	expect(textOf('a')).toBe(1);
	expect(vault.text.get('Daily/2026-12-22.md')).toContain('fine\n\n***\n\nText of b\n');
});

it.each([
	['that is slow to say what it is doing', () => { templater({ saysSoAfter: 4_000, takes: 6_000 }); }],
	['that does not say what it is doing', () => { templater({ takes: 6_000 }); vault.community['templater-obsidian'] = {}; }],
])('a scan that a Templater %s wrote over is back by itself, once', async (_name, setUp) => {
	setUp();
	scans('a');
	start('# <% tp.x %>');
	await run();
	await wait(1_000);
	scans('b');
	await run();
	expect(textOf('b')).toBe(1);
	notices = [];
	await wait(6_000);
	expect(textOf('b')).toBe(0); // written over
	await wait(30_000);
	expect([textOf('a'), textOf('b')]).toEqual([1, 1]);
	expect(vault.text.get(NOTE)).toContain('# fine\n');
	expect(vault.frontmatter(NOTE)).toEqual({ 'papersync-scans': ['a', 'b'] });
	expect([notices, state.snapshot.stuck]).toEqual([[], []]);
	await run();
	await wait(60_000);
	expect([textOf('a'), textOf('b')]).toEqual([1, 1]);
});

it('a clock that was set back does not make a note new for hours', async () => {
	templater();
	vault.put(NOTE, 'Mine');
	vault.files.get(NOTE)!.stat = { ctime: Date.now() + 9_000_000, mtime: 0, size: 0 };
	scans('a');
	start('');
	await run();
	expect(textOf('a')).toBe(1);
});
