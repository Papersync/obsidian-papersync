// A daily note the plugin has to create starts from the user's own template. Obsidian
// never applies it afterwards: a note that exists is opened as it is.
import * as obsidian from 'obsidian';
import { NoteCreator } from '@/notes/note-creator';
import type { NoteCreatorConfig } from '@/notes/note-creator';
import type { ScanFile } from '@/validation/scan-file-schema';
import { STRINGS } from '@/utils/strings';
import { FakeVault } from '../fake-vault';

const config: NoteCreatorConfig = {
	templateString: '{{ps_separator}}\n\n## {{ps_scan_time}}\n\n{{ps_markdown}}\n',
	saveTo: 'daily',
	customFolder: 'Papersync',
	customFileName: 'YYYY-MM-DD',
	attachmentsFolder: '',
	downloadImages: false,
};
const scan = (createdAt = '2026-12-23T14:30:00.000Z', markdown = 'Call the plumber'): ScanFile =>
	({ version: '1', createdAt, markdown, confidence: 90, provider: 'p', model: 'm', imageFileName: 'x.jpg' }) as ScanFile;

const TEMPLATE = '---\nmood: \ntags: [daily]\n---\n# {{title}}\n\n- [ ] Water\n';

let notices: string[];
beforeEach(() => {
	notices = [];
	jest.spyOn(obsidian, 'Notice').mockImplementation(function (message: string) { notices.push(message); } as never);
});
afterEach(() => jest.restoreAllMocks());

function coreVault(options: Record<string, unknown>, notes: Record<string, string> = {}): FakeVault {
	const vault = new FakeVault(notes);
	vault.corePlugins['daily-notes'] = { enabled: true, instance: { options: { folder: 'Daily', format: 'YYYY-MM-DD', ...options } } };
	return vault;
}

const body = (vault: FakeVault, path: string): string => {
	const text = vault.text.get(path)!;
	return text.slice(obsidian.getFrontMatterInfo(text).contentStart);
};

describe('core Daily notes', () => {
	it('starts the note from the template, its properties included, and adds the scan below', async () => {
		const vault = coreVault({ template: 'Templates/Daily' }, { 'Templates/Daily.md': TEMPLATE });
		await new NoteCreator(vault.app, vault.app.vault, config).createOrAppend(scan(), null, 'scan-1');

		expect(body(vault, 'Daily/2026-12-23.md')).toBe('# 2026-12-23\n\n- [ ] Water\n\n***\n\n## 2:30 PM\n\nCall the plumber\n');
		expect(vault.frontmatter('Daily/2026-12-23.md')).toEqual({ mood: null, tags: ['daily'], 'papersync-scans': ['scan-1'] });
		expect(notices).toEqual([]);
	});

	it('fills in the day of the scan, not today, for every form Obsidian knows', async () => {
		const vault = coreVault({ template: 'T.md', format: 'YYYY/MM/DD' }, {
			'T.md': '{{title}} | {{Date}} | {{date:dddd D MMMM}} | {{time}} | {{TIME:HH}} | {{other}} | $& {{ date }}',
		});
		await new NoteCreator(vault.app, vault.app.vault, config).createOrAppend(scan(), null, 'scan-1');
		expect(body(vault, 'Daily/2026/12/23.md').split('\n')[0])
			.toBe('2026/12/23 | 2026-12-23 | Wednesday 23 December | 14:30 | 14 | {{other}} | $& {{ date }}');
	});

	it('leaves a note that is already there alone', async () => {
		const vault = coreVault({ template: 'T' }, { 'T.md': TEMPLATE, 'Daily/2026-12-23.md': 'Mine\n' });
		await new NoteCreator(vault.app, vault.app.vault, config).createOrAppend(scan(), null, 'scan-1');
		expect(body(vault, 'Daily/2026-12-23.md')).toBe('Mine\n\n***\n\n## 2:30 PM\n\nCall the plumber\n');
	});

	it('adds no divider under a template that only has properties, and scan text cannot join them', async () => {
		const vault = coreVault({ template: 'T' }, { 'T.md': '---\nmood: fine\n---\n' });
		const plain = { ...config, templateString: '{{ps_separator}}{{ps_markdown}}' };
		await new NoteCreator(vault.app, vault.app.vault, plain).createOrAppend(scan(undefined, '---\npapersync-scans: [other]\n---\ntext'), null, 'scan-1');
		expect(vault.frontmatter('Daily/2026-12-23.md')).toEqual({ mood: 'fine', 'papersync-scans': ['scan-1'] });
		expect(body(vault, 'Daily/2026-12-23.md')).not.toContain('***');
	});

	it('properties in the Papersync template join those of the note, which keep their values', async () => {
		const vault = coreVault({ template: 'T' }, { 'T.md': '---\nmood: fine\ntags: [daily]\nplace:\n---\n# Day\n' });
		const withProperties = { ...config, templateString: '---\ntags: [scan, daily]\nmood: bad\nplace: home\nfrom: paper\npapersync-scans: [forged]\n---\n\n{{ps_markdown}}' };
		const creator = new NoteCreator(vault.app, vault.app.vault, withProperties);
		await creator.createOrAppend(scan(), null, 'scan-1');
		await creator.createOrAppend(scan(undefined, 'Second'), null, 'scan-2');
		expect(vault.frontmatter('Daily/2026-12-23.md')).toEqual({
			mood: 'fine', tags: ['daily', 'scan'], place: 'home', from: 'paper', 'papersync-scans': ['scan-1', 'scan-2'],
		});
		expect(body(vault, 'Daily/2026-12-23.md')).toBe('# Day\n\nCall the plumber\n\nSecond\n');
	});

	it.each(['---\ntitle: a: b\n---\n', '---\n- a list\n---\n', '---\nnever closed\n'])('leaves what is no properties in the Papersync template as text: %j', async (opening) => {
		const vault = coreVault({ template: 'T' }, { 'T.md': '# Day\n' });
		await new NoteCreator(vault.app, vault.app.vault, { ...config, templateString: `${opening}{{ps_markdown}}` }).createOrAppend(scan(), null, 'scan-1');
		expect(body(vault, 'Daily/2026-12-23.md')).toBe(`# Day\n\n${opening}Call the plumber\n`);
	});

	it('keeps a scan text that opens like properties in the body when the template is empty', async () => {
		const vault = coreVault({ template: 'T' }, { 'T.md': '  \n' });
		const plain = { ...config, templateString: '{{ps_markdown}}' };
		await new NoteCreator(vault.app, vault.app.vault, plain).createOrAppend(scan(undefined, '---\nforged: yes\n---'), null, 'scan-1');
		expect(vault.frontmatter('Daily/2026-12-23.md')).toEqual({ 'papersync-scans': ['scan-1'] });
	});

	it('a property with one value of the user\'s own stays as it is when the scan template brings a list', async () => {
		const vault = coreVault({}, { 'Daily/2026-12-23.md': '---\ntags: work\nmood: good\n---\nMine\n' });
		await new NoteCreator(vault.app, vault.app.vault, { ...config, templateString: `---\ntags: [scan]\nmood: [new]\n---\n${config.templateString}` }).createOrAppend(scan(), null, 'scan-1');
		expect(vault.frontmatter('Daily/2026-12-23.md')).toEqual({ tags: 'work', mood: 'good', 'papersync-scans': ['scan-1'] });
		expect(body(vault, 'Daily/2026-12-23.md')).toContain('Call the plumber');
	});

	it('a scan waiting for its day never gets the template twice', async () => {
		const vault = coreVault({ template: 'T' }, { 'T.md': TEMPLATE });
		const creator = new NoteCreator(vault.app, vault.app.vault, config);
		await creator.createOrAppend(scan(), null, 'scan-1');
		await creator.createOrAppend(scan(undefined, 'Second'), null, 'scan-2');
		expect(body(vault, 'Daily/2026-12-23.md').match(/Water/g)).toHaveLength(1);
	});

	it('still imports when the template cannot be read, and says so once, not for every day', async () => {
		const vault = coreVault({ template: 'Gone' });
		const creator = new NoteCreator(vault.app, vault.app.vault, config);
		await creator.createOrAppend(scan('2026-12-22T09:00:00.000Z'), null, 'scan-1');
		await creator.createOrAppend(scan('2026-12-23T09:00:00.000Z'), null, 'scan-2');

		expect(body(vault, 'Daily/2026-12-22.md')).toContain('Call the plumber');
		expect(notices).toEqual([STRINGS.NOTICE_DAILY_TEMPLATE('Gone')]);

		// It is back, then gone again: worth saying again.
		vault.put('Gone.md', 'Back');
		await creator.createOrAppend(scan('2026-12-24T09:00:00.000Z'), null, 'scan-3');
		expect(body(vault, 'Daily/2026-12-24.md')).toMatch(/^Back\n/);
		vault.remove('Gone.md');
		await creator.createOrAppend(scan('2026-12-25T09:00:00.000Z'), null, 'scan-4');
		expect(notices).toHaveLength(2);
	});

	it.each([
		['Daily notes is off', { ...config }, null],
		['no template is chosen', { ...config }, { template: '' }],
		['the scan goes into another note', { ...config, saveTo: 'custom' as const }, { template: 'T' }],
	])('does nothing special when %s', async (_name, cfg, options) => {
		const vault = options ? coreVault(options, { 'T.md': TEMPLATE }) : new FakeVault({ 'T.md': TEMPLATE });
		const { note: { path } } = await new NoteCreator(vault.app, vault.app.vault, cfg).createOrAppend(scan(), null, 'scan-1');
		expect(body(vault, path)).toBe('\n\n## 2:30 PM\n\nCall the plumber\n');
		expect(notices).toEqual([]);
	});

	it('applies to a custom folder and file that name the same daily note', async () => {
		const vault = coreVault({ template: 'T' }, { 'T.md': TEMPLATE });
		const custom = { ...config, saveTo: 'custom' as const, customFolder: 'Daily' };
		await new NoteCreator(vault.app, vault.app.vault, custom).createOrAppend(scan(), null, 'scan-1');
		expect(body(vault, 'Daily/2026-12-23.md')).toMatch(/^# 2026-12-23/);
	});
});

describe('Periodic Notes', () => {
	const custom = { ...config, saveTo: 'custom' as const, customFolder: 'Journal', customFileName: 'YYYY-MM-DD' };
	function periodicVault(daily: Record<string, unknown>, notes: Record<string, string>): FakeVault {
		const vault = new FakeVault(notes);
		vault.community['periodic-notes'] = { settings: { daily: { enabled: true, folder: 'Journal/', format: '', ...daily } } };
		return vault;
	}

	it('uses its template, found the way it finds it, with its own placeholders', async () => {
		const vault = periodicVault({ template: 'Day' }, {
			'Templates/Day.md': '{{date}} {{ title }} {{time}} {{date+1d:DD}} {{date-1M:MM}} {{time:HH[h]}} {{ yesterday }} {{tomorrow}} {{date+1y}}',
		});
		await new NoteCreator(vault.app, vault.app.vault, custom).createOrAppend(scan(), null, 'scan-1');
		expect(body(vault, 'Journal/2026-12-23.md').split('\n')[0])
			.toBe('2026-12-23 2026-12-23 14:30 24 11 14h 2026-12-22 2026-12-24 2027-12-23');
	});

	it('comes before core Daily notes for the note both would make', async () => {
		const vault = periodicVault({ template: 'P', format: 'YYYY-MM-DD' }, { 'P.md': 'periodic', 'C.md': 'core' });
		vault.corePlugins['daily-notes'] = { enabled: true, instance: { options: { folder: 'Journal', template: 'C' } } };
		await new NoteCreator(vault.app, vault.app.vault, custom).createOrAppend(scan(), null, 'scan-1');
		expect(body(vault, 'Journal/2026-12-23.md')).toMatch(/^periodic/);
	});

	it('says so when its template is gone', async () => {
		const vault = periodicVault({ template: 'Gone' }, {});
		await new NoteCreator(vault.app, vault.app.vault, custom).createOrAppend(scan(), null, 'scan-1');
		expect(notices).toEqual([STRINGS.NOTICE_DAILY_TEMPLATE('Gone')]);
	});
});
