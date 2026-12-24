import * as fs from 'fs';
import * as path from 'path';
import { closeFirstRunSettings, configureFolderBackend, switchToMainWindow, vaultBasePath } from './helpers';
import { readFile, scanAndWait, setDailyNotes, setDestination, today, writeVaultFile } from './destination-helpers';

// A scan is the first thing written on a day: the note the plugin creates must hold
// what Obsidian's own "Open today's daily note" would have put there, plus the scan.

const TEMPLATE = '---\nmood: fine\ntags:\n  - daily\n---\n# {{title}}\n\n{{date:dddd, D MMMM YYYY}} ({{date}})\n\n- [ ] Water\n- [ ] Plan the day\n';

async function setTemplate(template: string): Promise<void> {
	await switchToMainWindow();
	await browser.execute((t: string) => {
		const daily = (window as unknown as { app: { internalPlugins: { getPluginById: (id: string) => { instance: { options: Record<string, unknown> } } } } })
			.app.internalPlugins.getPluginById('daily-notes');
		daily.instance.options.template = t;
	}, template);
}

async function deleteNote(notePath: string): Promise<void> {
	await browser.execute(async (p: string) => {
		const { vault } = (window as unknown as { app: { vault: { getAbstractFileByPath: (p: string) => unknown; delete: (f: unknown) => Promise<void> } } }).app;
		await vault.delete(vault.getAbstractFileByPath(p));
	}, notePath);
}

async function obsidianMakesToday(notePath: string): Promise<string> {
	await browser.executeObsidianCommand('daily-notes');
	let text = '';
	await browser.waitUntil(async () => (text = await readFile(notePath)) !== '', { timeout: 10_000, interval: 200, timeoutMsg: 'Obsidian never made its own daily note' });
	return text;
}

const bodyOf = (text: string): string => text.replace(/^---\n[\s\S]*?\n---\n/, '');

describe('The daily note template', function () {
	this.timeout(120_000);
	let dir: string;

	before(async function () {
		dir = path.join(await vaultBasePath(), 'Papersync-daily-template');
		fs.mkdirSync(dir, { recursive: true });
		await configureFolderBackend({ folderPath: dir, attachmentsFolder: 'TplAttachments', downloadImages: false });
		await closeFirstRunSettings();
		await setDestination({ saveTo: 'daily' });
		await writeVaultFile('Templates/Daily.md', TEMPLATE);
		await setDailyNotes(true, 'TplDaily', 'YYYY-MM-DD');
		// Obsidian's Daily notes does not create a missing folder.
		await browser.execute(async () => {
			await (window as unknown as { app: { vault: { createFolder: (p: string) => Promise<unknown> } } }).app.vault.createFolder('TplDaily');
		});
	});

	it('is what a note made by a scan starts with, exactly as Obsidian makes it', async function () {
		await setTemplate('Templates/Daily');
		const notePath = `TplDaily/${today()}.md`;
		const theirs = await obsidianMakesToday(notePath);
		await deleteNote(notePath);

		const marker = `TEMPLATE_${Date.now()}`;
		expect(await scanAndWait(dir, marker)).toEqual([notePath]);
		const ours = await readFile(notePath);

		expect(bodyOf(theirs)).toContain(`# ${today()}`);
		expect(bodyOf(ours).startsWith(`${bodyOf(theirs).trimEnd()}\n\n***\n`)).toBe(true);
		expect(ours).toContain(`Body ${marker}`);
		// The template's own properties survive next to the plugin's.
		expect(ours).toMatch(/^---\nmood: fine\ntags:\n {2}- daily\npapersync-scans:\n/);
	});

	it('is not added to a note that is already there', async function () {
		const notePath = `TplDaily/${today()}.md`;
		const marker = `SECOND_${Date.now()}`;
		expect(await scanAndWait(dir, marker)).toEqual([notePath]);
		expect((await readFile(notePath)).match(/- \[ \] Water/g)).toHaveLength(1);
	});

	it('a missing template never stops an import, and the user is told', async function () {
		await setTemplate('Templates/Nowhere');
		await setDailyNotes(true, 'TplMissing', 'YYYY-MM-DD');
		const marker = `MISSING_${Date.now()}`;
		expect(await scanAndWait(dir, marker)).toEqual([`TplMissing/${today()}.md`]);
		await browser.waitUntil(async () => browser.execute(() => Array.from(document.querySelectorAll('.notice'))
			.some((n) => (n.textContent ?? '').includes('couldn\'t read your daily note template "Templates/Nowhere"'))), {
			timeout: 5000, interval: 100, timeoutMsg: 'the missing template was never mentioned',
		});
	});
});
