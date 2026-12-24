import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { MINIMAL_JPEG, clickButtonWhenPresent, closeFirstRunSettings, closeSettings, closeSettingsIfOpen, configureFolderBackend, focusSettingsUI, openPluginSettings, switchToMainWindow, syncNow } from './helpers';
import { fileExists, readFile, setDailyNotes, setDestination, writeVaultFile } from './destination-helpers';

// A scan is written only after its photo is saved: nothing at all in the vault before that.

interface ObsidianWindow {
	app: {
		vault: { getAllLoadedFiles: () => Array<{ path: string; stat?: { mtime: number; size: number } }>; getAbstractFileByPath: (p: string) => unknown };
		workspace: { getLeaf: (n: boolean) => { openFile: (f: unknown, o: object) => Promise<void>; view: { editor?: { lastLine: () => number; setCursor: (l: number) => void; focus: () => void } } }; activeLeaf: { view: { getMode: () => string } } };
		plugins: { plugins: Record<string, { settings: Record<string, unknown> }> };
		internalPlugins: { getPluginById: (id: string) => { instance: { options: Record<string, unknown> } } };
	};
}

// Production calls a photo late after 60 s (folders) or 5 min (Drive).
const LATE_AFTER_MS = 2_000;

describe('A scan waits for its photo', function () {
	this.timeout(120_000);
	let dir: string;
	let day = 0;

	before(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papersync-photo-first-'));
		await closeFirstRunSettings();
		await browser.execute((ms: number) => { (window as unknown as ObsidianWindow).app.plugins.plugins['papersync']!.settings.companionGraceOverrideMs = ms; }, LATE_AFTER_MS);
		// A window behind others is not painted, and then the Reading view stays empty.
		await browser.execute(() => {
			(window as unknown as { electron: { remote: { getCurrentWebContents: () => { setBackgroundThrottling: (on: boolean) => void } } } }).electron.remote.getCurrentWebContents().setBackgroundThrottling(false);
		});
		await writeVaultFile('Templates/Day.md', '# {{title}}\n\nMy own template.\n');
		await setDailyNotes(true, 'Days', 'YYYY-MM-DD');
		await browser.execute(() => { (window as unknown as ObsidianWindow).app.internalPlugins.getPluginById('daily-notes').instance.options.template = 'Templates/Day'; });
		await configureFolderBackend({ folderPath: dir, attachmentsFolder: 'Photos', downloadImages: true });
		await setDestination({ saveTo: 'daily' });
	});
	afterEach(async () => {
		await closeSettingsIfOpen();
		await browser.execute(() => { document.querySelectorAll<HTMLElement>('.notice').forEach((n) => n.click()); });
	});
	after(async () => {
		await setDailyNotes(true, '', 'YYYY-MM-DD');
		fs.rmSync(dir, { recursive: true, force: true });
	});

	// Everything Obsidian knows in the vault, with sizes and times.
	const vaultNow = (): Promise<string> => browser.execute(() =>
		JSON.stringify((window as unknown as ObsidianWindow).app.vault.getAllLoadedFiles().map((f) => [f.path, f.stat?.mtime, f.stat?.size]).sort()));
	const notices = (): Promise<string[]> => browser.execute(() => Array.from(document.querySelectorAll('.notice')).map((n) => n.textContent ?? ''));
	const statusBar = (): Promise<string> => browser.execute(() => Array.from(document.querySelectorAll('.status-bar-item')).map((n) => n.textContent ?? '').find((t) => t.startsWith('Papersync')) ?? '');
	const synced = (id: string): boolean => (JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), 'utf8')) as { synced?: boolean }).synced === true;

	// Every scan is of a day that has no note yet.
	function newScan(): { id: string; note: string; photo: string; body: string } {
		const date = `2026-03-${String(++day).padStart(2, '0')}`;
		const id = `photo-${date}`;
		const body = `- [ ] Buy paper ${date}\n- [ ] Call home ${date}`;
		fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({
			version: 1, createdAt: `${date}T12:00:00Z`, markdown: body, confidence: 95, provider: 'test', model: 'test', imageFileName: `${id}.jpg`,
		}));
		return { id, note: `Days/${date}.md`, photo: `Photos/papersync-${id}.jpg`, body };
	}
	const photoArrives = (id: string, bytes = MINIMAL_JPEG): void => fs.writeFileSync(path.join(dir, `${id}.jpg`), bytes);
	async function waitForText(note: string, wanted: string): Promise<string> {
		let text = '';
		await browser.waitUntil(async () => (text = await readFile(note)).includes(wanted), { timeout: 20_000, interval: 200, timeoutMsg: `"${wanted}" never came into ${note}: ${text}` });
		return text;
	}

	// The row in Settings, or null while it is hidden.
	async function row(): Promise<string | null> {
		await focusSettingsUI();
		return browser.execute(() => {
			const el = Array.from(document.querySelectorAll<HTMLElement>('.papersync-open-scans')).find((e) => e.offsetParent !== null && e.innerText.includes('waiting for'));
			return el ? el.innerText : null;
		});
	}
	async function waitForRow(check: (text: string | null) => boolean, what: string): Promise<string> {
		let text: string | null = null;
		await browser.waitUntil(async () => check(text = await row()), { timeout: 15_000, interval: 200, timeoutMsg: `the row never showed ${what}: ${text}` });
		return text ?? '';
	}

	it('changes nothing in the vault until the photo is there, then the scan comes by itself, whole', async () => {
		const before = await vaultNow();
		const { id, note, photo, body } = newScan();
		await browser.waitUntil(async () => (await statusBar()) === 'Papersync: 1 waiting for a photo', { timeout: 15_000, interval: 200, timeoutMsg: 'the status bar never said that a scan waits for its photo' });
		const late = async (): Promise<string[]> => (await notices()).filter((n) => n.includes('waiting for its photo'));
		await browser.waitUntil(async () => (await late()).length > 0, { timeout: 15_000, interval: 200, timeoutMsg: 'nothing was said about the late photo' });
		expect(await late()).toEqual(['Papersync: 1 scan is waiting for its photo. See the Papersync settings']);
		// An empty file is a photo that is still to come.
		photoArrives(id, Buffer.alloc(0));
		await syncNow();
		await browser.pause(1_500);
		await syncNow();
		expect(await vaultNow()).toBe(before);
		expect(synced(id)).toBe(false);
		expect((await notices()).join()).not.toMatch(/all synced|added/);

		// The watcher alone notices the photo: no Sync now.
		photoArrives(id);
		const text = await waitForText(note, 'papersync-scans');
		expect(text).toMatch(/^---\npapersync-scans:\n {2}- photo-2026-03-01\n---\n# 2026-03-01\n\nMy own template\.\n\n\*\*\*\n/);
		expect(text.endsWith(`${body}\n\n> [!abstract]- Source\n> ![[${photo}]]\n`)).toBe(true);
		expect(await fileExists(photo)).toBe(true);
		await browser.waitUntil(() => synced(id), { timeout: 5_000, interval: 100, timeoutMsg: 'the scan was never marked' });
		await browser.waitUntil(async () => (await statusBar()) === 'Papersync: synced', { timeout: 5_000, interval: 100, timeoutMsg: `the status bar never said synced: ${await statusBar()}` });
	});

	it('a photo that never comes: Settings lists the scan, and only the button adds its text', async () => {
		const { id, note, body } = newScan();
		await openPluginSettings();
		const text = await waitForRow((t) => t !== null, 'the scan');
		expect(text).toContain('1 scan is waiting for its photo');
		expect(text).toContain(`${id}.json`);
		expect(await fileExists(note)).toBe(false);

		await focusSettingsUI();
		await clickButtonWhenPresent('Add without photo');
		const added = await waitForText(note, 'papersync-scans');
		expect(added.endsWith(`${body}\n`)).toBe(true);
		expect(added).not.toContain('Source');
		await waitForRow((t) => t === null, 'nothing');
		await closeSettings();
		expect(synced(id)).toBe(true);
	});

	async function open(note: string, mode: 'source' | 'preview', cursorAtEnd = false): Promise<void> {
		await switchToMainWindow();
		await browser.execute(async (p: string, m: string, end: boolean) => {
			const { app } = window as unknown as ObsidianWindow;
			const leaf = app.workspace.getLeaf(false);
			await leaf.openFile(app.vault.getAbstractFileByPath(p), { active: true, state: { mode: m, source: false } });
			const { editor } = leaf.view;
			if (end && editor) { editor.focus(); editor.setCursor(editor.lastLine()); }
		}, note, mode, cursorAtEnd);
	}
	// The Source blocks of the open note as they are on screen.
	async function sourceBlocks(): Promise<Array<{ collapsed: boolean; height: number; above: string }>> {
		return browser.execute(() => {
			const mode = (window as unknown as ObsidianWindow).app.workspace.activeLeaf.view.getMode();
			const view = document.querySelector(`.workspace-leaf.mod-active ${mode === 'preview' ? '.markdown-reading-view' : '.markdown-source-view'}`)!;
			return Array.from(view.querySelectorAll<HTMLElement>('.callout')).filter((c) => c.querySelector('.callout-title-inner')?.textContent === 'Source').map((c) => {
				let before = (c.closest('.cm-callout') ?? c.closest('.el-div') ?? c).previousElementSibling as HTMLElement | null;
				while (before && before.innerText.trim() === '') { before = before.previousElementSibling as HTMLElement | null; }
				return {
					collapsed: c.classList.contains('is-collapsed'),
					height: c.querySelector<HTMLElement>('.callout-content')?.offsetHeight ?? 0,
					above: before?.innerText.trim().split('\n').pop() ?? '',
				};
			});
		});
	}

	for (const [name, mode, cursor] of [
		['closed', null, false],
		['open in Live Preview', 'source', false],
		['open in Live Preview with the cursor at its end', 'source', true],
		['open in Reading view', 'preview', false],
	] as const) {
		it(`the Source block is closed and right under the text, in a note that is ${name}`, async () => {
			const { id, note, body } = newScan();
			await writeVaultFile(note, 'Mine\n');
			if (mode) { await open(note, mode, cursor); }
			await browser.pause(500);
			photoArrives(id);
			await waitForText(note, '![[');
			await browser.pause(700);
			const last = body.split('\n').pop()!.replace('- [ ] ', '');
			for (const view of [mode ?? 'source', mode === 'preview' ? 'source' : 'preview'] as const) {
				if (view !== mode) { await open(note, view); }
				await browser.waitUntil(async () => (await sourceBlocks()).length === 1, { timeout: 5_000, interval: 200, timeoutMsg: `no Source block on screen in ${view}` });
				expect(await sourceBlocks()).toEqual([{ collapsed: true, height: 0, above: last }]);
			}
		});
	}
});
