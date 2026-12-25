import * as fs from 'fs';
import * as path from 'path';
import { closeFirstRunSettings, configureFolderBackend, switchToMainWindow, vaultBasePath } from './helpers';
import { readFile, scanAndWait, setDailyNotes, setDestination, today, writeVaultFile } from './destination-helpers';

// Obsidian 1.16 has a "Default template for new notes". A note that a scan makes starts from
// it, as Obsidian's own new notes do, unless it is a daily note. Older versions have no such
// setting, and there nothing changes.

const TEMPLATE = '---\nmood: fine\ntags:\n  - new\n---\n# Page\n\n{{date}}, {{date:dddd}}, {{title}}\n';

type App = {
	fileManager: { createNewNote?: (options: object) => Promise<{ path: string }> };
	vault: { setConfig: (key: string, value: unknown) => void; getRoot: () => unknown; getMarkdownFiles: () => { path: string }[] };
};

async function setTemplate(template: string): Promise<void> {
	await switchToMainWindow();
	await browser.execute((value: string) => { (window as unknown as { app: App }).app.vault.setConfig('newFileTemplate', value); }, template);
}
const notesIn = (folder: string): Promise<string[]> => browser.execute((prefix: string) =>
	(window as unknown as { app: App }).app.vault.getMarkdownFiles().map((file) => file.path).filter((file) => file.startsWith(prefix)), `${folder}/`);
const bodyOf = (text: string): string => text.replace(/^---\n[\s\S]*?\n---\n/, '');

describe('The default template for new notes', function () {
	this.timeout(120_000);
	let dir: string;
	let hasTemplates = false;

	/** One scan into a new note in `folder`. */
	async function scanInto(folder: string): Promise<string> {
		await setDestination({ saveTo: 'custom', customFolder: folder, customFileName: 'YYYY-MM-DD' });
		const marker = `NEW_${folder.replace(/\W/g, '')}_${Date.now()}`;
		expect(await scanAndWait(dir, marker)).toEqual([`${folder}/${today()}.md`]);
		expect(await notesIn(folder)).toEqual([`${folder}/${today()}.md`]);
		const text = await readFile(`${folder}/${today()}.md`);
		expect(text.split(`Body ${marker}`)).toHaveLength(2);
		expect(text).toContain('papersync-scans:');
		return text;
	}

	before(async function () {
		dir = path.join(await vaultBasePath(), 'Papersync-new-note');
		fs.mkdirSync(dir, { recursive: true });
		await configureFolderBackend({ folderPath: dir, attachmentsFolder: 'NewAttachments', downloadImages: false });
		await closeFirstRunSettings();
		await writeVaultFile('Templates/New.md', TEMPLATE);
		hasTemplates = await browser.execute(() => typeof (window as unknown as { app: App }).app.fileManager.createNewNote === 'function');
	});

	after(async function () {
		await setTemplate('');
		await setDailyNotes(false, '', 'YYYY-MM-DD');
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it('is what a note made by a scan starts with, exactly as Obsidian fills it in', async function () {
		await setTemplate('Templates/New.md');
		const text = await scanInto('New/Deep');
		if (!hasTemplates) {
			expect(text).not.toContain('# Page');
			return;
		}
		const theirs = await browser.execute(async () => {
			const { fileManager, vault } = (window as unknown as { app: App }).app;
			return (await fileManager.createNewNote!({ parent: vault.getRoot(), name: 'Theirs' })).path;
		});
		const start = bodyOf(await readFile(theirs)).trimEnd();
		expect(start).toContain(today());
		expect(bodyOf(text).startsWith(`${start}\n\n***\n`)).toBe(true);
		expect(text).toMatch(/^---\nmood: fine\ntags:\n {2}- new\npapersync-scans:\n/);
	});

	it('is not used for a daily note, also when that has no template of its own', async function () {
		await setDailyNotes(true, 'NewDaily', 'YYYY-MM-DD');
		expect(await scanInto('NewDaily')).not.toContain('# Page');
		await setDailyNotes(false, '', 'YYYY-MM-DD');
	});

	it('uses the existing spelling on case-insensitive Mac volumes', async function () {
		await setTemplate('Templates/New.md');
		await writeVaultFile('NewCase/Inbox.md', 'Mine\n');
		const insensitive = process.platform === 'darwin' && fs.existsSync(path.join(await vaultBasePath(), 'newcase/inbox.md'));
		await setDestination({ saveTo: 'custom', customFolder: 'NewCase', customFileName: 'inbox' });
		const marker = `NEW_CASE_${Date.now()}`;
		expect(await scanAndWait(dir, marker)).toEqual([insensitive ? 'NewCase/Inbox.md' : 'NewCase/inbox.md']);
		expect((await notesIn('NewCase')).sort()).toEqual(insensitive ? ['NewCase/Inbox.md'] : ['NewCase/Inbox.md', 'NewCase/inbox.md']);
		const original = await readFile('NewCase/Inbox.md');
		if (insensitive) {
			expect(original).toContain('Mine\n');
			expect(original).toContain(marker);
			await setDestination({ customFolder: 'newcase/nested' });
			expect(await scanAndWait(dir, `NEW_FOLDER_CASE_${Date.now()}`)).toEqual(['NewCase/nested/inbox.md']);
		} else {
			expect(original).toBe('Mine\n');
		}
	});

	it('stops no scan when it is gone, and changes nothing when there is none', async function () {
		const said = async (): Promise<string> => browser.execute(() => [...document.querySelectorAll('.notice')].map((notice) => notice.textContent).join('\n'));
		await setTemplate('Templates/Gone.md');
		expect(bodyOf(await scanInto('NewGone')).trimStart()).toMatch(/^(?:#|\*|Body|>)/);
		expect((await said()).includes('Templates/Gone.md')).toBe(hasTemplates);
		await setTemplate('');
		expect(bodyOf(await scanInto('NewNone'))).not.toContain('# Page');
	});
});
