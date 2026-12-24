// Templater fills in the commands of a new daily note: it reads the note 300 ms after it
// was created, waits for the commands, and writes the whole note back. Nothing of the
// plugin's may be in the note before that, and no scan may be called done.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as obsidian from 'obsidian';
import { FolderBackend } from '@/sync/folder-backend';
import { SyncEngine } from '@/sync/sync-engine';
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

// Order and timing as in Templater's own source.
function templater({ onNewNotes = true, question = false } = {}): Set<string> {
	const pending = new Set<string>();
	vault.community['templater-obsidian'] = { templater: { files_with_pending_templates: pending } };
	const answered = question ? new Promise<void>((resolve) => { answer = resolve; }) : Promise.resolve();
	vault.onCreate = (file) => {
		if (!onNewNotes) {return;}
		setTimeout(() => {
			pending.add(file.path);
			const read = vault.text.get(file.path)!;
			void answered.then(() => {
				vault.text.set(file.path, read.replace(/<%\*.*?-%>\n/g, '').replace(/<%.*?%>/g, 'fine'));
				pending.delete(file.path);
			});
		}, 300);
	};
	return pending;
}

beforeEach(() => {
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
	['Templater does not run on new notes', () => { templater({ onNewNotes: false }); }],
])('a user whose commands are never run gets the scans all the same: %s', async (_name, setUp) => {
	setUp();
	scans('a', 'b');
	start('# <% tp.x %>');
	await run();
	expect([textOf('a'), textOf('b')]).toEqual([1, 1]);
	expect(vault.text.get(NOTE)).toContain('# <% tp.x %>');
});

it('a note Templater was asked to fill in later is left alone meanwhile, by a late photo too', async () => {
	const pending = templater();
	scans('a');
	start('# Day', { ...config, downloadImages: true });
	await run();
	await wait(70_000);
	expect(vault.frontmatter(NOTE)).toMatchObject({ 'papersync-missing-photos': ['a'] });
	pending.add(NOTE);
	fs.writeFileSync(path.join(dir, 'a.jpg'), 'photo');
	scans('b');
	const before = vault.text.get(NOTE);
	await run();
	await wait(10_000);
	expect(vault.text.get(NOTE)).toBe(before);
	expect(vault.binary.size).toBe(0);
	pending.clear();
	await wait(100_000);
	expect(vault.text.get(NOTE)).toContain('Text of a\n\n![[Attachments/papersync-a.jpg]]\n');
	expect(textOf('b')).toBe(1);
});

it('a Templater that does not say what it is doing: until the commands are gone, ten minutes at most', async () => {
	templater({ onNewNotes: false });
	vault.community['templater-obsidian'] = {};
	scans('a');
	start('# <% tp.x %>');
	await run();
	jest.setSystemTime(Date.now() + 300_000);
	await run();
	expect(textOf('a')).toBe(0);
	jest.setSystemTime(Date.now() + 300_000);
	await run();
	expect(textOf('a')).toBe(1);

	vault.remove(NOTE);
	vault.put('T.md', '# Day');
	scans('b');
	await run();
	expect(textOf('b')).toBe(1);

	// A clock that was set back does not make a note new for hours.
	vault.files.get(NOTE)!.stat = { ctime: Date.now() + 9_000_000, mtime: 0, size: 0 };
	vault.text.set(NOTE, `${vault.text.get(NOTE)!}<% tp.x %>`);
	scans('c');
	await run();
	expect(textOf('c')).toBe(1);
});
