import * as fs from 'fs';
import * as path from 'path';
import { browseToFolder, closeSettings, focusSettingsUI, openPluginSettings, vaultBasePath, visibleSettingNames, waitForPlugin, writeScan } from './helpers';
import { fileExists, filesContaining, getDestination, setDailyNotes, today, waitForDestinationUI } from './destination-helpers';

// Connecting storage imports every waiting scan at once, so where they go is on
// screen, filled in and editable, before anything is connected.

function waitingScan(dir: string, id: string, marker: string): void {
	writeScan(dir, id, {
		version: 1,
		createdAt: new Date().toISOString(),
		markdown: `Body ${marker}`,
		confidence: 90,
		provider: 'claude',
		model: 'claude-sonnet-4',
		imageFileName: `${id}.jpg`,
	});
}

// Right after the settings window opened, Electron 28 can drop the first keys the
// driver sends: no input event reaches the page. Type until the field holds the text.
async function typeInto(selector: string, value: string): Promise<void> {
	await browser.waitUntil(async () => {
		const input = await browser.$(selector);
		await input.setValue(value);
		return (await input.getValue()) === value;
	}, { timeout: 5000, interval: 200, timeoutMsg: `"${value}" never arrived in ${selector}` });
}

describe('First connection', function () {
	this.timeout(120_000);
	let dir: string;

	before(async function () {
		await waitForPlugin();
		dir = path.join(await vaultBasePath(), 'Papersync-first-connect');
		fs.mkdirSync(dir, { recursive: true });
		await setDailyNotes(true, 'FirstDaily', 'YYYY-MM-DD');
	});

	afterEach(async function () {
		await closeSettings().catch(() => undefined);
	});

	it('shows where scans will go, filled in, above the storage choices', async function () {
		await openPluginSettings();
		const ui = await waitForDestinationUI((u) => u.present && u.value === 'daily', 'Daily note before connecting');
		expect(ui.preview).toBe(`Today: FirstDaily/${today()}.md`);

		const names = await visibleSettingNames();
		const order = ['Save scans to', 'Connect your scans', 'Google Drive', 'Select your Papersync folder'].map((n) => names.indexOf(n));
		expect(order).toEqual([...order].sort((a, b) => a - b));
		expect(order).not.toContain(-1);
		const intro = await browser.execute(() => document.querySelector('.papersync-connect-intro .setting-item-description')?.textContent);
		expect(intro).toContain('imported as soon as you connect');

		// Shown, not saved: nothing is chosen until the user edits it or connects.
		await closeSettings();
		expect((await getDestination()).saveTo).toBe('');
	});

	it('imports the waiting scans where the user said, not where it would have guessed', async function () {
		const stamp = Date.now();
		waitingScan(dir, `first-${stamp}-1`, `FIRST_${stamp}_A`);
		waitingScan(dir, `first-${stamp}-2`, `FIRST_${stamp}_B`);

		await openPluginSettings();
		await (await browser.$('.papersync-save-to select.dropdown:not(.is-measuring)')).selectByAttribute('value', 'custom');
		await waitForDestinationUI((u) => u.folderVisible && u.fileVisible, 'the custom fields before connecting');
		await typeInto('.papersync-custom-folder input', 'Chosen');
		await typeInto('.papersync-custom-file input', 'Inbox');
		expect((await waitForDestinationUI((u) => u.preview.includes('Inbox'), 'the chosen note')).preview).toBe('Every scan: Chosen/Inbox.md');
		await browseToFolder(dir);

		for (const marker of [`FIRST_${stamp}_A`, `FIRST_${stamp}_B`]) {
			await browser.waitUntil(async () => (await filesContaining(marker)).length > 0, { timeout: 20_000, interval: 300, timeoutMsg: `${marker} never imported` });
			expect(await filesContaining(marker)).toEqual(['Chosen/Inbox.md']);
		}
		expect(await fileExists(`FirstDaily/${today()}.md`)).toBe(false);
		await focusSettingsUI();
	});
});
