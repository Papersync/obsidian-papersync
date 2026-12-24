// The user's own text comes first. A note can open with a "---" line that is a divider and
// not the start of properties; Obsidian writes properties over whatever stands there.
import { NoteCreator } from '@/notes/note-creator';
import type { NoteCreatorConfig } from '@/notes/note-creator';
import type { ScanFile } from '@/validation/scan-file-schema';
import { STRINGS } from '@/utils/strings';
import * as obsidian from 'obsidian';
import { FakeVault } from '../fake-vault';

const NOTE = 'Notes/Inbox.md';
const DEFAULT = '{{ps_separator}}\n\n## {{ps_scan_time}}\n\n{{ps_markdown}}\n';
const scan = (markdown: string): ScanFile =>
	({ version: '1', createdAt: '2026-12-23T14:30:00.000Z', markdown, confidence: 90, provider: 'p', model: 'm', imageFileName: 'x.jpg' }) as ScanFile;

let notices: string[];
beforeEach(() => {
	notices = [];
	jest.spyOn(obsidian, 'Notice').mockImplementation(function (message: string) { notices.push(message); } as never);
});
afterEach(() => jest.restoreAllMocks());

async function add(note: string, markdown: string, templateString = DEFAULT, downloadImages = false): Promise<FakeVault> {
	const vault = new FakeVault({ [NOTE]: note });
	const config: NoteCreatorConfig = { templateString, saveTo: 'custom', customFolder: 'Notes', customFileName: 'Inbox', attachmentsFolder: 'Files', downloadImages };
	expect((await new NoteCreator(vault.app, vault.app.vault, config).createOrAppend(scan(markdown), null, 's')).added).toBe(true);
	return vault;
}

describe('a first line "---" that nothing closes', () => {
	it.each([
		['text', '---\nMy own notes\n', '{{ps_separator}}\n\n{{ps_markdown}}'],
		['a heading', '---\n# Head\n', '{{ps_markdown}}'],
		['text, with the default template', '---\nMy own notes\n', DEFAULT],
		['Windows line ends', '---\r\nMy own notes\r\n', '{{ps_markdown}}'],
		['a template with a divider', '---\nMy own notes\n', '---\n{{ps_markdown}}\n---'],
	])('is not closed by a line drawn on the page, below %s', async (_name, note, template) => {
		const vault = await add(note, 'Buy milk\n\n---\n\nCall Tom', template);
		const text = vault.text.get(NOTE)!;
		expect(text).toContain(note.trimEnd());
		expect(text).toContain('Buy milk\n\n***\n\nCall Tom');
		expect(vault.frontmatter(NOTE)).toEqual({ 'papersync-scans': ['s'] });
	});

	it('leaves a line drawn on the page alone in any other note', async () => {
		for (const note of ['Mine\n', '---\ntitle: T\n---\nMine\n']) {
			expect((await add(note, 'Buy milk\n\n---\n\nCall Tom')).text.get(NOTE)).toContain('Buy milk\n\n---\n\nCall Tom');
		}
	});
});

it('a late photo finds its place next to a drawn line that was written as "***"', async () => {
	const template = '![[{{ps_image_file}}]]\n\n{{ps_markdown}}';
	const vault = await add('---\nMine\n', 'Buy milk\n\n---', template, true);
	const creator = new NoteCreator(vault.app, vault.app.vault, { templateString: template, saveTo: 'custom', customFolder: 'Notes', customFileName: 'Inbox', attachmentsFolder: 'Files', downloadImages: true });
	expect((await creator.addPhoto(vault.files.get(NOTE)!, scan('Buy milk\n\n---'), new ArrayBuffer(4), 's')).outcome).toBe('added');
	expect(vault.text.get(NOTE)).toContain('---\nMine\n\n![[Files/papersync-s.jpg]]\n\nBuy milk\n\n***\n');
});

describe('a byte order mark at the start of the file', () => {
	it('does not turn the properties into text', async () => {
		const vault = await add('\uFEFF---\ntitle: T\ntags: [a]\n---\nMine\n', 'Buy milk');
		expect(vault.frontmatter(NOTE)).toEqual({ title: 'T', tags: ['a'], 'papersync-scans': ['s'] });
		expect(vault.text.get(NOTE)!.match(/^---$/gm)).toHaveLength(2);
	});

	it('is no reason to write into a note that has the scan', async () => {
		const note = '\uFEFF---\npapersync-scans: [s]\n---\nMine\n';
		const vault = new FakeVault({ [NOTE]: note });
		vault.cacheReady = false;
		const creator = new NoteCreator(vault.app, vault.app.vault, { templateString: DEFAULT, saveTo: 'custom', customFolder: 'Notes', customFileName: 'Inbox', attachmentsFolder: '', downloadImages: false });
		expect((await creator.createOrAppend(scan('Buy milk'), null, 's')).added).toBe(false);
		expect(vault.text.get(NOTE)).toBe(note);
	});
});

describe('something else than properties between two "---" lines', () => {
	it.each([
		['a heading', '---\n# Inbox of the kitchen\n---\nMine'],
		['a sentence', '---\nWelcome to my inbox, read from the top\n---\nMine'],
		['a sentence with room around it', '---\n\nWelcome\n\n---\nMine'],
		['a list', '---\n- one\n- two\n---\nMine'],
		['broken properties', '---\ntitle: a: b\n---\nMine'],
	])('%s stays exactly as it is, and the scan goes in below', async (_name, note) => {
		const vault = await add(note, 'Buy milk');
		expect(vault.text.get(NOTE)!.startsWith(`${note}\n\n***\n`)).toBe(true);
		expect(vault.text.get(NOTE)).toContain('Buy milk\n');
		expect(vault.text.get(NOTE)).not.toContain('papersync-scans');
	});

	it('the user is told when a photo that is still to come cannot be remembered there', async () => {
		await add('---\n- one\n- two\n---\nMine', 'Buy milk', DEFAULT, true);
		expect(notices).toEqual([STRINGS.NOTICE_PHOTO_NOT_EXPECTED(NOTE)]);
	});

	it('an empty block takes the properties', async () => {
		expect((await add('---\n---\nMine', 'Buy milk')).text.get(NOTE)).toMatch(/^---\npapersync-scans:\n {2}- s\n---\nMine/);
	});
});
