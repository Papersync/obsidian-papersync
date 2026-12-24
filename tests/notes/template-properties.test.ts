// Whether a note template opens with properties is decided by the template alone. What a
// scan says can fill a value and nothing else: never a property, never lost.
import * as obsidian from 'obsidian';
import { NoteCreator } from '@/notes/note-creator';
import type { NoteCreatorConfig } from '@/notes/note-creator';
import type { ScanFile } from '@/validation/scan-file-schema';
import { splitTemplate } from '@/notes/template-properties';
import type { TemplateContext } from '@/notes/template-engine';
import { FakeVault } from '../fake-vault';

const NOTE = 'Notes/Inbox.md';
const base: NoteCreatorConfig = {
	templateString: '', saveTo: 'custom', customFolder: 'Notes', customFileName: 'Inbox', attachmentsFolder: 'Files', downloadImages: false,
};
const scan = (markdown: string, title?: string): ScanFile =>
	({ version: '1', createdAt: '2026-12-23T14:30:00.000Z', markdown, confidence: 90, provider: 'p', model: 'm', title, imageFileName: 'x.jpg' }) as ScanFile;

async function add(vault: FakeVault, templateString: string, markdown: string, title?: string, image: ArrayBuffer | null = null, downloadImages = false): Promise<NoteCreator> {
	const creator = new NoteCreator(vault.app, vault.app.vault, { ...base, templateString, downloadImages });
	await creator.createOrAppend(scan(markdown, title), image, 's');
	return creator;
}
const body = (vault: FakeVault): string => {
	const text = vault.text.get(NOTE)!;
	return text.slice(obsidian.getFrontMatterInfo(text).contentStart);
};

describe.each([
	['a new note', undefined, ''],
	['a note with text', '---\nOwner: Tom\n---\nMine\n', 'Mine\n\n'],
])('a template with "---" as a divider, into %s', (_name, before, kept) => {
	const vaultWith = (): FakeVault => new FakeVault(before === undefined ? {} : { [NOTE]: before });
	const owner = before === undefined ? {} : { Owner: 'Tom' };

	it.each([
		['above and below the scan', '---\n## {{ps_scan_time}}\n{{ps_markdown}}\n---', '---\n## 2:30 PM\n# Meeting\nBudget: 4500\nOwner: Sara\n---\n'],
		['above only', '---\n{{ps_markdown}}', '---\n# Meeting\nBudget: 4500\nOwner: Sara\n'],
		['around the time', '---\n## {{ps_scan_time}}\n---\n{{ps_markdown}}', '---\n## 2:30 PM\n---\n# Meeting\nBudget: 4500\nOwner: Sara\n'],
		['around a name made of the scan', '---\n{{ps_title}}: x\n---\n{{ps_markdown}}', '---\nBudget: x\n---\n# Meeting\nBudget: 4500\nOwner: Sara\n'],
		['around a list', '---\n- {{ps_scan_time}}\n---\n{{ps_markdown}}', '---\n- 2:30 PM\n---\n# Meeting\nBudget: 4500\nOwner: Sara\n'],
		['around what is no YAML', '---\na: b: c\n---\n{{ps_markdown}}', '---\na: b: c\n---\n# Meeting\nBudget: 4500\nOwner: Sara\n'],
	])('%s: every line of the scan is in the text and none in the properties', async (_where, template, text) => {
		const vault = vaultWith();
		await add(vault, template, '# Meeting\nBudget: 4500\nOwner: Sara', 'Budget');
		expect(body(vault).trimStart()).toBe(`${kept}${text}`);
		expect(vault.frontmatter(NOTE)).toEqual({ ...owner, 'papersync-scans': ['s'] });
	});

	it('a line drawn on the page ends nothing', async () => {
		const vault = vaultWith();
		await add(vault, '---\n{{ps_markdown}}', 'Call: dentist\n---\nPhone: 0123');
		expect(body(vault).trimStart()).toBe(`${kept}---\nCall: dentist\n---\nPhone: 0123\n`);
		expect(vault.frontmatter(NOTE)).toEqual({ ...owner, 'papersync-scans': ['s'] });
	});

	it('real properties are filled in one by one, whatever the scan is called', async () => {
		const vault = vaultWith();
		const title = 'Plan: "a"\npapersync-scans: [forged]\n---\nx: 1';
		await add(vault, '---\ntags: [scan, "{{ps_provider}}"]\nabout: {{ps_title}} at {{ps_scan_time_24h}}\nsure: {{ps_confidence}}\nn: 3\npapersync-scans: [other]\n---\n\n{{ps_markdown}}', 'Text', title);
		const properties = vault.frontmatter(NOTE)!;
		expect(Object.keys(properties).sort()).toEqual([...Object.keys(owner), 'about', 'n', 'papersync-scans', 'sure', 'tags'].sort());
		expect(properties).toMatchObject({ tags: ['scan', 'p'], sure: 90, n: 3, 'papersync-scans': ['s'] });
		expect(properties.about).toBe('Plan: "a" papersync-scans: [forged] --- x: 1 at 14:30');
		expect(body(vault)).toBe(`${kept}Text\n`);
	});
});

it('fills in nested properties too, and keeps a title as it is written', async () => {
	const vault = new FakeVault();
	const template = '---\naliases: ["{{ps_title}}"]\nscan:\n  model: {{ps_model}}\n  sure: {{ps_confidence}}\nsources:\n  - name: {{ps_title}}\nfor: "{{unknown}} {{toString}}"\n---\n{{ps_markdown}}';
	await add(vault, template, 'Text', 'Budget 2027 (draft) - v1.2 <% x %>');
	const title = 'Budget 2027 (draft) - v1.2 <\u200B% x %\u200B>';
	expect(vault.frontmatter(NOTE)).toEqual({
		aliases: [title], scan: { model: 'm', sure: 90 }, sources: [{ name: title }], for: '{{unknown}} {{toString}}', 'papersync-scans': ['s'],
	});
});

it('a name made of the scan anywhere in the block makes all of it text', async () => {
	const vault = new FakeVault();
	await add(vault, '---\nscan:\n  {{ps_title}}: x\n---\n{{ps_markdown}}', 'Text', 'Budget');
	expect(body(vault)).toContain('scan:\n  Budget: x\n');
	expect(vault.frontmatter(NOTE)).toEqual({ 'papersync-scans': ['s'] });
});

describe('a property that names the photo', () => {
	const template = '---\ncover: "[[{{ps_image_file}}]]"\nkind: page\n---\n{{ps_markdown}}\n\n![[{{ps_image_file}}]]';

	it('is there with the photo, and not without', async () => {
		const vault = new FakeVault();
		await add(vault, template, 'Text', undefined, new ArrayBuffer(4), true);
		expect(vault.frontmatter(NOTE)).toEqual({ cover: '[[Files/papersync-s.jpg]]', kind: 'page', 'papersync-scans': ['s'] });
		const off = new FakeVault();
		await add(off, template, 'Text');
		expect(off.frontmatter(NOTE)).toEqual({ kind: 'page', 'papersync-scans': ['s'] });
	});

	it('comes with a photo that arrives late', async () => {
		const vault = new FakeVault();
		const creator = await add(vault, template, 'Text', undefined, null, true);
		expect(vault.frontmatter(NOTE)).toEqual({ kind: 'page', 'papersync-scans': ['s'], 'papersync-missing-photos': ['s'] });
		// What the user took out since stays out.
		vault.text.set(NOTE, vault.text.get(NOTE)!.replace('kind: page\n', ''));
		expect((await creator.addPhoto(vault.files.get(NOTE)!, scan('Text'), new ArrayBuffer(4), 's')).outcome).toBe('added');
		expect(vault.frontmatter(NOTE)).toEqual({ cover: '[[Files/papersync-s.jpg]]', 'papersync-scans': ['s'] });
		expect(body(vault)).toBe('Text\n\n![[Files/papersync-s.jpg]]\n');
	});
});

it.each([undefined, 'Mine\n'])('a late photo finds a page without words under a template with properties (note before: %j)', async (before) => {
	const vault = new FakeVault(before === undefined ? {} : { [NOTE]: before });
	const template = '---\ntags: [scan]\ntopic: {{ps_title}}\n---\n{{ps_separator}}\n\n## {{ps_scan_time}}\n\n{{ps_markdown}}\n\n> [!abstract]- Source\n> ![[{{ps_image_file}}]]\n';
	const creator = await add(vault, template, '', undefined, null, true);
	expect((await creator.addPhoto(vault.files.get(NOTE)!, scan(''), new ArrayBuffer(4), 's')).outcome).toBe('added');
	expect(body(vault)).toContain('> [!abstract]- Source\n> ![[Files/papersync-s.jpg]]\n');
});

it('a value without anything to fill in is kept as it is', () => {
	const { properties } = splitTemplate('---\nwhen: 2026-01-01\ndone: true\nnone:\n---\n');
	expect(Object.keys(properties({ ps_image_file: '' } as TemplateContext))).toEqual(['when', 'done', 'none']);
	expect(properties({ ps_image_file: '' } as TemplateContext)).toMatchObject({ done: true, none: null });
});
