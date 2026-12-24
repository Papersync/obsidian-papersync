import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
	closeFirstRunSettings,
	configureFolderBackend,
	triggerSyncNow,
	waitForNotes,
	readNotes,
	MINIMAL_JPEG,
	isoStamp,
	switchToMainWindow,
	waitForPlugin,
} from './helpers';

// Production waits 60 s (folders) / 5 min from createdTime (Drive) for a missing
// photo. The E2E-only settings seam shortens it so this spec need not wait it out;
// long enough that waitPending() and the late-photo write land inside the window.
const GRACE_OVERRIDE_MS = 10_000;

async function setGraceOverride(ms: number | null): Promise<void> {
	await browser.execute((value: number | null) => {
		const ps = (window as unknown as {
			app: { plugins: { plugins: Record<string, { settings: Record<string, unknown> }> } };
		}).app.plugins.plugins;
		const plugin = ps['papersync'] || ps['obsidian-papersync'];
		if (!plugin) { throw new Error('PaperSync plugin not loaded'); }
		if (value === null) {
			delete plugin.settings.companionGraceOverrideMs;
		} else {
			plugin.settings.companionGraceOverrideMs = value;
		}
	}, ms);
}

describe('Missing saved scan photo', function () {
	this.timeout(60_000);
	let dir: string;
	let target: string;
	before(async () => {
		await waitForPlugin();
		await closeFirstRunSettings(); // notices show in the active window
	});
	beforeEach(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papersync-missing-photo-e2e-'));
		target = `MissingPhoto-${isoStamp()}`;
		await waitForPlugin();
		await setGraceOverride(GRACE_OVERRIDE_MS);
		await configureFolderBackend({
			folderPath: dir,
			targetFolder: target,
			attachmentsFolder: `${target}/attachments`,
			downloadImages: true,
		});
	});
	afterEach(async () => {
		await switchToMainWindow();
		await browser.execute(() => {
			const plugins = (
				window as unknown as {
					app: {
						plugins: { plugins: Record<string, { syncEngine: { stop: () => void } | null }> };
					};
				}
			).app.plugins.plugins;
			plugins['papersync']?.syncEngine?.stop();
		});
		await setGraceOverride(null);
		fs.rmSync(dir, { recursive: true, force: true });
	});
	function write(id: string, createdAt: string): void {
		fs.writeFileSync(
			path.join(dir, `${id}.json`),
			JSON.stringify({
				version: 1,
				createdAt,
				markdown: `# ${id} text kept`,
				confidence: 95,
				provider: 'test',
				model: 'test',
				imageFileName: `${id}.jpg`,
			})
		);
	}
	async function waitPending(): Promise<void> {
		await browser.waitUntil(() => browser.execute(() => {
			const plugin = (window as unknown as {app: {plugins: {plugins: Record<string, {syncState: {isSyncing: boolean; pendingCount: number}}>}}}).app.plugins.plugins['papersync'];
			return !!plugin && !plugin.syncState.isSyncing && plugin.syncState.pendingCount === 1;
		}), {timeout: 5000, interval: 100, timeoutMsg: 'new JSON did not enter companion grace'});
	}

	async function waitSynced(id: string): Promise<void> {
		await browser.waitUntil(() => JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), 'utf8')).synced === true,
			{timeout: 5000, interval: 100, timeoutMsg: 'import did not mark its source JSON synced'});
	}

	for (const action of ['delete', 'move']) {
		it(`imports text once when the saved photo is ${action}d`, async () => {
			const id = `${action}-${isoStamp()}`;
			// Existing saved scan, with its companion removed outside Obsidian.
			fs.writeFileSync(path.join(dir, `${id}.jpg`), MINIMAL_JPEG);
			if (action === 'delete') {
				fs.unlinkSync(path.join(dir, `${id}.jpg`));
			} else {
				fs.renameSync(path.join(dir, `${id}.jpg`), path.join(dir, 'moved.jpg'));
			}
			write(id, '2026-01-01T12:00:00Z');
			await triggerSyncNow();
			let text = await waitForNotes(target, `# ${id} text kept`, 30_000);
			await waitSynced(id);
			expect(text).not.toContain('![[');
			await triggerSyncNow();
			text = await readNotes(target);
			expect(text.split(`# ${id} text kept`)).toHaveLength(2);
			expect(JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), 'utf8')).synced).toBe(true);
		});
	}
	it('keeps JSON-first uploads pending and imports their photo at recheck', async () => {
		const id = `late-${isoStamp()}`;
		write(id, new Date().toISOString());
		await triggerSyncNow();
		await waitPending();
		// The first pass must not mark a JSON-first upload synced.
		expect(JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), 'utf8')).synced).not.toBe(true);
		fs.writeFileSync(path.join(dir, `${id}.jpg`), MINIMAL_JPEG);
		await triggerSyncNow();
		const text = await waitForNotes(target, `# ${id} text kept`, 30_000);
		expect(text).toContain('![[');
	});
	it('automatically imports permanently absent photos after the bounded grace', async () => {
		const id = `grace-${isoStamp()}`;
		write(id, new Date().toISOString());
		await triggerSyncNow();
		await waitPending();
		expect(JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), 'utf8')).synced).not.toBe(true);
		const text = await waitForNotes(target, `# ${id} text kept`, 30_000);
		await waitSynced(id);
		expect(text).not.toContain('![[');
		expect(JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), 'utf8')).synced).toBe(true);
	});
	it('adds a photo that arrives after the text was imported, to the same text, even once a task is ticked', async () => {
		const id = `afterwards-${isoStamp()}`;
		fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({
			version: 1, createdAt: new Date().toISOString(), markdown: `- [ ] Buy paper ${id}\n- [ ] Call home ${id}`,
			confidence: 95, provider: 'test', model: 'test', imageFileName: `${id}.jpg`,
		}));
		await waitForNotes(target, `Buy paper ${id}`, 30_000);
		await waitSynced(id);
		const note = await browser.execute((folder: string) => (window as unknown as { app: { vault: { getMarkdownFiles: () => Array<{ path: string }> } } })
			.app.vault.getMarkdownFiles().find((f) => f.path.startsWith(folder))!.path, target);
		// The user ticks a task and writes below the scan, through Obsidian.
		await browser.execute(async (p: string) => {
			const { vault } = (window as unknown as { app: { vault: { getAbstractFileByPath: (p: string) => unknown; process: (f: unknown, fn: (s: string) => string) => Promise<string> } } }).app;
			await vault.process(vault.getAbstractFileByPath(p), (s) => `${s.replace('[ ] Buy', '[x] Buy')}\nMy own words\n`);
		}, note);
		await browser.waitUntil(async () => browser.execute((p: string, wanted: string) => {
			const { app } = window as unknown as { app: { vault: { getAbstractFileByPath: (p: string) => unknown }; metadataCache: { getFileCache: (f: unknown) => { frontmatter?: Record<string, unknown> } | null } } };
			const listed = app.metadataCache.getFileCache(app.vault.getAbstractFileByPath(p))?.frontmatter?.['papersync-missing-photos'];
			return Array.isArray(listed) && listed.includes(wanted);
		}, note, id), { timeout: 5000, interval: 100, timeoutMsg: 'the note never listed the missing photo' });

		// The watcher alone notices the photo: no Sync now.
		fs.writeFileSync(path.join(dir, `${id}.jpg`), MINIMAL_JPEG);
		const text = await waitForNotes(target, `![[${target}/attachments/papersync-${id}.jpg]]`, 15_000);

		expect(text).toContain(`- [x] Buy paper ${id}`);
		expect(text).toContain('My own words');
		expect(text.indexOf('![[')).toBeGreaterThan(text.indexOf(`Call home ${id}`));
		expect(text.indexOf('![[')).toBeLessThan(text.indexOf('My own words'));
		expect(text.split(`Buy paper ${id}`)).toHaveLength(2);
		await browser.waitUntil(async () => !(await readNotes(target)).includes('papersync-missing-photos'), { timeout: 5000, interval: 100, timeoutMsg: 'the note still lists the photo as missing' });
		expect(await readNotes(target)).toContain('papersync-scans');
	});
	it('leaves the note alone when the text was replaced, keeps the photo, and says so', async () => {
		const id = `replaced-${isoStamp()}`;
		write(id, new Date().toISOString());
		await waitForNotes(target, `# ${id} text kept`, 30_000);
		await waitSynced(id);
		await browser.execute(async (folder: string, old: string) => {
			const { vault } = (window as unknown as { app: { vault: { getMarkdownFiles: () => Array<{ path: string }>; process: (f: unknown, fn: (s: string) => string) => Promise<string> } } }).app;
			await vault.process(vault.getMarkdownFiles().find((f) => f.path.startsWith(folder)), (s) => s.replace(old, 'Rewritten by hand'));
		}, target, `# ${id} text kept`);
		fs.writeFileSync(path.join(dir, `${id}.jpg`), MINIMAL_JPEG);
		await browser.waitUntil(async () => browser.execute((name: string) => Array.from(document.querySelectorAll('.notice'))
			.some((n) => (n.textContent ?? '').includes(`saved as papersync-${name}.jpg`)), id), { timeout: 15_000, interval: 200, timeoutMsg: 'nothing was said about the photo' });
		expect(await readNotes(target)).not.toContain('![[');
	});
});
