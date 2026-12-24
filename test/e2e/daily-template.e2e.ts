import * as fs from 'fs';
import * as path from 'path';
import { closeFirstRunSettings, configureFolderBackend, getSyncSnapshot, switchToMainWindow, syncNow, vaultBasePath, writeScan } from './helpers';
import { fileExists, filesContaining, readFile, scanAndWait, setDailyNotes, setDestination, today, writeVaultFile } from './destination-helpers';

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

	it('waits outside the note while Templater has a question open, then goes in', async function () {
		// Stands in for Templater, which reads a new note after 300 ms, runs its commands
		// and writes the whole note back. Its own source is the model for this.
		await browser.execute(() => {
			type File = { path: string };
			const w = window as unknown as { answerTemplater: () => void; app: {
				vault: { on: (e: string, cb: (f: File) => void) => unknown; read: (f: File) => Promise<string>; modify: (f: File, t: string) => Promise<void> };
				plugins: { plugins: Record<string, unknown>; enabledPlugins: Set<string> };
			} };
			const pending = new Set<string>();
			const answer = new Promise<void>((resolve) => { w.answerTemplater = resolve; });
			w.app.plugins.plugins['templater-obsidian'] = { templater: { files_with_pending_templates: pending } };
			w.app.plugins.enabledPlugins.add('templater-obsidian');
			w.app.vault.on('create', (file) => {
				if (!file.path.endsWith('.md')) { return; }
				window.setTimeout(() => {
					void w.app.vault.read(file).then(async (text) => {
						pending.add(file.path);
						await answer;
						await w.app.vault.modify(file, text.replace(/<%\*.*?-%>\n/, '').replace(/<%.*?%>/g, 'sunny'));
						pending.delete(file.path);
					});
				}, 300);
			});
		});
		await writeVaultFile('Templates/Asks.md', '<%* const day = tp.file.title -%>\n---\nmood: <% tp.system.prompt("Mood") %>\n---\n# {{title}}\n');
		await setTemplate('Templates/Asks');
		await setDailyNotes(true, 'TplAsks', 'YYYY-MM-DD');
		const notePath = `TplAsks/${today()}.md`;
		const marker = `ASKS_${Date.now()}`;
		for (const n of [1, 2]) {
			writeScan(dir, `asks-${Date.now()}-${n}`, {
				version: 1, createdAt: new Date().toISOString(), markdown: `Body ${marker}_${n}`, confidence: 90, provider: 'claude', model: 'claude-sonnet-4', imageFileName: 'x.jpg',
			}, false);
		}
		await syncNow();
		expect(await fileExists(notePath)).toBe(true);
		expect(await filesContaining(marker)).toEqual([]);
		expect((await getSyncSnapshot() as unknown as { stuck: Array<{ reason: string }> }).stuck.map(({ reason }) => reason)).toEqual(['note_busy', 'note_busy']);

		await browser.execute(() => { (window as unknown as { answerTemplater: () => void }).answerTemplater(); });
		await browser.pause(500);
		await syncNow();
		const text = await readFile(notePath);
		expect(text).toMatch(/^---\nmood: sunny\npapersync-scans:\n/);
		expect(text).toContain(`# ${today()}\n\n***\n`);
		for (const n of [1, 2]) { expect(text.split(`Body ${marker}_${n}`)).toHaveLength(2); }

		await browser.execute(() => {
			const { plugins } = (window as unknown as { app: { plugins: { plugins: Record<string, unknown>; enabledPlugins: Set<string> } } }).app;
			delete plugins.plugins['templater-obsidian'];
			plugins.enabledPlugins.delete('templater-obsidian');
		});
	});

	it('comes back by itself when another plugin writes its older copy over it, and only once', async function () {
		await setTemplate('');
		await setDailyNotes(true, 'TplOver', 'YYYY-MM-DD');
		const notePath = `TplOver/${today()}.md`;
		const marker = `OVER_${Date.now()}`;
		expect(await scanAndWait(dir, marker)).toEqual([notePath]);
		await browser.execute(async (p: string) => {
			const { vault } = (window as unknown as { app: { vault: { getAbstractFileByPath: (p: string) => unknown; modify: (f: unknown, t: string) => Promise<void> } } }).app;
			await vault.modify(vault.getAbstractFileByPath(p), 'The older copy\n');
		}, notePath);
		expect(await filesContaining(marker)).toEqual([]);
		await browser.waitUntil(async () => (await filesContaining(marker)).length > 0, { timeout: 25_000, interval: 500, timeoutMsg: 'the scan never came back' });
		await browser.pause(12_000);
		const text = await readFile(notePath);
		expect(text).toContain('The older copy\n\n***\n');
		expect(text.split(`Body ${marker}`)).toHaveLength(2);
		expect(await browser.execute(() => (window as unknown as { app: { loadLocalStorage: (k: string) => unknown } }).app.loadLocalStorage('papersync-written'))).toBeNull();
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
