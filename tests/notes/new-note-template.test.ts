// Obsidian 1.16's "Default template for new notes": a note that a scan has to make, and
// that is not a daily note, starts from it, as every other new note does.
import * as obsidian from 'obsidian';
import { NoteCreator } from '@/notes/note-creator';
import type { NoteCreatorConfig } from '@/notes/note-creator';
import type { ScanFile } from '@/validation/scan-file-schema';
import { STRINGS } from '@/utils/strings';
import { FakeVault } from '../fake-vault';

const config: NoteCreatorConfig = {
	templateString: '---\ntags: [scan]\n---\n{{ps_separator}}\n\n{{ps_markdown}}\n', saveTo: 'custom', customFolder: 'Notes', customFileName: 'YYYY-MM-DD',
	attachmentsFolder: 'Files', downloadImages: false,
};
const NOTE = 'Notes/2026-12-23.md';
const scan = (createdAt = '2026-12-23T14:30:00.000Z', markdown = 'Call the plumber'): ScanFile =>
	({ version: '1', createdAt, markdown, confidence: 90, provider: 'p', model: 'm', imageFileName: 'x.jpg' }) as ScanFile;

let notices: string[];
beforeEach(() => {
	notices = [];
	jest.spyOn(obsidian, 'Notice').mockImplementation(function (message: string) { notices.push(message); } as never);
});
afterEach(() => jest.restoreAllMocks());

function start(template: string | null, notes: Record<string, string> = {}, changes: Partial<NoteCreatorConfig> = {}): { vault: FakeVault; add: (id: string, file?: ScanFile, photo?: ArrayBuffer) => Promise<unknown> } {
	const vault = new FakeVault(notes);
	vault.newNoteTemplate = template;
	const creator = new NoteCreator(vault.app, vault.app.vault, { ...config, ...changes });
	return { vault, add: (id, file = scan(), photo) => creator.createOrAppend(file, photo ?? null, id) };
}
const body = (vault: FakeVault, path = NOTE): string => {
	const text = vault.text.get(path)!;
	return text.slice(obsidian.getFrontMatterInfo(text).contentStart);
};
const notesIn = (vault: FakeVault): string[] => [...vault.files.keys()].filter((path) => path.startsWith('Notes/'));

it('is what the note starts with: its properties are joined, the scan goes below, a second one too', async () => {
	const { vault, add } = start('Templates/New', { 'Templates/New.md': '---\nmood: fine\ntags: [new]\n---\n# Page\n' });
	await add('scan-1');
	await add('scan-2', scan(undefined, 'Second'));
	expect(body(vault)).toBe('# Page\n\n***\n\nCall the plumber\n\n***\n\nSecond\n');
	expect(vault.frontmatter(NOTE)).toEqual({ mood: 'fine', tags: ['new', 'scan'], 'papersync-scans': ['scan-1', 'scan-2'] });
	expect(notices).toEqual([]);
});

it('Obsidian fills it in, so a date is the day the note is made', async () => {
	const { vault, add } = start('T.md', { 'T.md': 'Made {{date}}' });
	await add('scan-1');
	expect(body(vault).split('\n')[0]).toBe(`Made ${new Date().toISOString().slice(0, 10)}`);
});

it('the photo is saved before the note is made', async () => {
	const { vault, add } = start('T', { 'T.md': 'x' }, { downloadImages: true, templateString: '![[{{ps_image_file}}]]' });
	let photos = 0;
	vault.beforeNewNote = () => { photos = vault.binary.size; };
	await add('scan-1', scan(), new Uint8Array([1]).buffer);
	expect(photos).toBe(1);
	expect(body(vault)).toBe('x\n\n![[Files/papersync-scan-1.jpg]]\n\nCall the plumber\n'.replace('\n\nCall the plumber', ''));
});

it.each([
	['core Daily notes without a template', { 'daily-notes': { enabled: true, instance: { options: { folder: 'Notes', format: 'YYYY-MM-DD' } } } }, '***'],
	['core Daily notes with one', { 'daily-notes': { enabled: true, instance: { options: { folder: 'Notes', format: 'YYYY-MM-DD', template: 'D' } } } }, 'Daily'],
])('a daily note never gets it (%s)', async (_name, plugins, first) => {
	for (const saveTo of ['daily', 'custom'] as const) {
		const { vault, add } = start('T', { 'T.md': 'New note', 'D.md': 'Daily' }, { saveTo });
		Object.assign(vault.corePlugins, plugins);
		await add('scan-1');
		expect(vault.text.get(NOTE)).not.toContain('New note');
		expect(vault.text.get(NOTE)!.includes('Daily')).toBe(first === 'Daily');
	}
});

it.each([['an older Obsidian', null], ['no template chosen', ''], ['only spaces', '  ']])('nothing changes with %s', async (_name, template) => {
	const { vault, add } = start(template, { 'T.md': 'New note' });
	await add('scan-1');
	expect(body(vault).trim()).toBe('Call the plumber');
	expect(notices).toEqual([]);
});

it('nothing changes before Obsidian 1.16, where the setting can come from another computer', async () => {
	jest.mocked(obsidian.requireApiVersion).mockReturnValueOnce(false);
	const { vault, add } = start('T', { 'T.md': 'New note' });
	await add('scan-1');
	expect(obsidian.requireApiVersion).toHaveBeenLastCalledWith('1.16.0');
	expect(vault.text.get(NOTE)).not.toContain('New note');
	expect(notices).toEqual([]);
});

it('a template that is gone stops no scan, and is said once, not for every note', async () => {
	const { vault, add } = start('Gone');
	await add('scan-1');
	await add('scan-2', scan('2026-12-22T09:00:00.000Z'));
	expect(notices).toEqual([STRINGS.NOTICE_NEW_NOTE_TEMPLATE('Gone')]);
	vault.put('Gone.md', 'Back');
	await add('scan-3', scan('2026-12-21T09:00:00.000Z'));
	expect(body(vault, 'Notes/2026-12-21.md')).toContain('Back');
	expect(notesIn(vault)).toHaveLength(3);
});

it('nor does Obsidian refusing to make the note', async () => {
	const { vault, add } = start('T', { 'T.md': 'x' });
	vault.beforeNewNote = () => { throw new Error('no'); };
	await add('scan-1');
	expect(body(vault).trim()).toBe('Call the plumber');
	expect(notices).toEqual([STRINGS.NOTICE_NEW_NOTE_TEMPLATE('T')]);
});

// Obsidian would make "inbox 1" next to it.
it.each([['Obsidian lists', (vault: FakeVault) => { vault.put('Notes/Inbox.md', 'Mine'); }], ['only the disk has', (vault: FakeVault) => { vault.onDisk.add('Notes/inbox.md'); }]])('makes no second note for a name that %s in another case', async (_name, prepare) => {
	const { vault, add } = start('T', { 'T.md': 'New note' }, { customFileName: 'inbox' });
	prepare(vault);
	const made = jest.fn();
	vault.beforeNewNote = made;
	const before = notesIn(vault);
	await add('scan-1');
	expect(made).not.toHaveBeenCalled();
	expect(notesIn(vault)).toEqual([...before, 'Notes/inbox.md']);
	expect(vault.text.get('Notes/inbox.md')).toContain('Call the plumber');
	expect(notices).toEqual([]);
});

it('a note that someone else makes at that moment gets the scan, and no second one stays', async () => {
	const { vault, add } = start('T', { 'T.md': 'New note' });
	vault.beforeNewNote = () => { vault.put(NOTE, 'Mine'); };
	await add('scan-1');
	expect(notesIn(vault)).toEqual([NOTE]);
	expect(body(vault)).toBe('Mine\n\n***\n\nCall the plumber\n');
});

it('and one that is gone again right after is made as before', async () => {
	const { vault } = start('T', { 'T.md': 'New note' });
	const { app } = vault;
	vault.beforeNewNote = () => { vault.put(NOTE, 'Mine'); };
	Object.assign(app.fileManager, { trashFile: (file: obsidian.TFile) => { vault.remove(file.path); vault.remove(NOTE); return Promise.resolve(); } });
	await new NoteCreator(app, app.vault, config).createOrAppend(scan(), null, 'scan-1');
	expect(notesIn(vault)).toEqual([NOTE]);
	expect(body(vault).trim()).toBe('Call the plumber');
});

it('waits for Templater, and makes no second note while a question is open in the first', async () => {
	jest.useFakeTimers();
	const { vault, add } = start('T', { 'T.md': '<% ask %>' });
	const pending = new Set<string>();
	vault.community['templater-obsidian'] = { templater: { files_with_pending_templates: pending } };
	vault.onCreate = (file) => { pending.add(file.path); };
	const failed = async (id: string, day: string): Promise<unknown> => {
		const result = add(id, scan(`2026-12-${day}T09:00:00.000Z`)).catch((err: unknown) => err);
		await jest.advanceTimersByTimeAsync(10_000);
		return result;
	};
	expect(await failed('scan-1', '23')).toMatchObject({ type: 'note_busy' });
	expect(await failed('scan-2', '22')).toMatchObject({ type: 'note_busy' });
	expect(notesIn(vault)).toEqual([NOTE]);
	expect(vault.text.get(NOTE)).toBe('<% ask %>');

	vault.put(NOTE, 'Answered');
	pending.clear();
	await failed('scan-1', '23');
	expect(body(vault)).toBe('Answered\n\n***\n\nCall the plumber\n');
	jest.useRealTimers();
});
