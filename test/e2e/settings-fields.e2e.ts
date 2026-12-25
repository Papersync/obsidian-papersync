import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
	MINIMAL_JPEG, browseToFolder, clickButtonWhenPresent, closeSettings, closeSettingsIfOpen, configureFolderBackend, focusSettingsUI, forgetConnection, isoStamp,
	leaveField, openPluginSettings, pressBrowse, readNotes, switchToMainWindow, syncNow, triggerSyncNow, typeInto, vaultBasePath, visibleSettingNames, waitForPlugin, writeScan,
} from './helpers';
import { FakeGoogle } from './fake-google';

// What the user types, picks and presses in the settings, and what is saved of it.

interface Plugin {
	settings: Record<string, unknown>;
	saveSettings: () => Promise<void>;
	startSync: () => Promise<void>;
	statusBarEl: HTMLElement;
	oauthManager: { restoreFromToken: (token: string) => void; refreshToken: string | null };
}
type Page = { app: { plugins: { plugins: Record<string, Plugin>; enablePlugin: (id: string) => Promise<void>; disablePlugin: (id: string) => Promise<void> } } };

const ATTACHMENTS = 'input[placeholder="Obsidian default"]';
const POLL = 'input[placeholder="30"]';
const POLL_NAME = 'Poll interval (seconds)';

describe('Settings fields and buttons', function () {
	this.timeout(90_000);
	let vault: string;
	let dir: string;

	const saved = (): Record<string, unknown> => JSON.parse(fs.readFileSync(path.join(vault, '.obsidian/plugins/papersync/data.json'), 'utf-8')) as Record<string, unknown>;
	const waitUntilSaved = (key: string, value: unknown): Promise<true | void> => browser.waitUntil(() => saved()[key] === value, { timeout: 5000, interval: 100, timeoutMsg: `${key} was never saved as ${String(value)}` });
	async function setting(key: string): Promise<unknown> {
		await switchToMainWindow();
		return browser.execute((k: string) => (window as unknown as Page).app.plugins.plugins['papersync']!.settings[k], key);
	}
	const waitForSetting = (key: string, value: unknown): Promise<true | void> => browser.waitUntil(async () => (await setting(key)) === value, { timeout: 5000, interval: 100, timeoutMsg: `${key} never became ${String(value)}` });
	const settingsText = async (): Promise<string> => {
		await focusSettingsUI();
		return browser.execute(() => document.body.innerText);
	};
	// A message shows in the window that is active.
	async function notices(): Promise<string> {
		let all = '';
		for (const handle of await browser.getWindowHandles()) {
			await browser.switchToWindow(handle);
			all += await browser.execute(() => Array.from(document.querySelectorAll('.notice')).map((n) => n.textContent).join('\n'));
		}
		return all;
	}

	// Typed as a user does it, one key after the other, and the field is left.
	async function type(field: string, name: string, value: string): Promise<void> {
		await focusSettingsUI();
		await typeInto(field, value);
		await leaveField(name);
	}
	// Nothing to wait for when nothing should happen: a save that is still under way ends in this time.
	async function isRefused(field: string, name: string, value: string, reason: string, key: string): Promise<void> {
		const before = [saved(), await setting(key)];
		await type(field, name, value);
		await browser.pause(500);
		expect(await settingsText()).toContain(reason);
		expect(await (await browser.$(field)).getValue()).toBe(value);
		expect([saved(), await setting(key)]).toEqual(before);
	}

	before(async function () {
		vault = await vaultBasePath();
		dir = path.join(vault, 'Fields-scans');
		fs.mkdirSync(dir, { recursive: true });
		await configureFolderBackend({ folderPath: dir, targetFolder: 'Fields', attachmentsFolder: '', downloadImages: true });
	});
	afterEach(async function () { await closeSettingsIfOpen(); });

	describe('Attachments folder', function () {
		const REASON = 'Obsidian reads them as wikilink syntax';

		it('is saved when the field is left, and the next photo goes there', async function () {
			await openPluginSettings();
			await type(ATTACHMENTS, 'Attachments folder', 'Typed/photos');
			await waitUntilSaved('attachmentsFolder', 'Typed/photos');
			await closeSettings();
			const id = `typed-${isoStamp()}`;
			writeScan(dir, id, { version: 1, createdAt: new Date().toISOString(), markdown: 'typed folder', confidence: 90, provider: 'claude', model: 'm', imageFileName: `${id}.jpg` });
			await syncNow();
			expect(fs.existsSync(path.join(vault, 'Typed/photos', `papersync-${id}.jpg`))).toBe(true);
		});

		it('with a character that breaks the embed is refused with the reason, and the saved one stays', async function () {
			await openPluginSettings();
			await isRefused(ATTACHMENTS, 'Attachments folder', 'Bad#photos', REASON, 'attachmentsFolder');
			// Also when Settings are closed with the cursor in the field.
			await focusSettingsUI();
			await typeInto(ATTACHMENTS, 'Worse|photos');
			await closeSettings();
			expect(await setting('attachmentsFolder')).toBe('Typed/photos');
			expect(saved().attachmentsFolder).toBe('Typed/photos');
		});

		it('that is corrected before the field is left is saved as it is then', async function () {
			await openPluginSettings();
			await typeInto(ATTACHMENTS, 'Better#');
			await browser.keys(['Backspace']);
			await leaveField('Attachments folder');
			await waitUntilSaved('attachmentsFolder', 'Better');
			expect(await settingsText()).not.toContain(REASON);
		});
	});

	describe('Full reset and Browse', function () {
		it('Full reset forgets the storage and the settings, and stays so after a reload', async function () {
			await openPluginSettings();
			await clickButtonWhenPresent('Full reset');
			await waitForSetting('backendType', 'none');
			expect(await setting('customFolder')).toBe('Papersync');
			await waitUntilSaved('attachmentsFolder', '');
			await focusSettingsUI();
			await browser.waitUntil(async () => (await visibleSettingNames()).includes('Google Drive'), { timeout: 5000, interval: 100, timeoutMsg: 'the storage choices never came back' });
			await closeSettings();
			await browser.execute(async () => {
				const { plugins } = (window as unknown as Page).app;
				await plugins.disablePlugin('papersync');
				await plugins.enablePlugin('papersync');
			});
			await waitForPlugin();
			expect([await setting('backendType'), await setting('folderPath')]).toEqual(['none', '']);
			await browser.pause(1000); // it opens Settings by itself half a second after such a start
		});

		it('Browse that is cancelled, or that the system refuses, connects nothing', async function () {
			await openPluginSettings();
			await pressBrowse({ canceled: true, filePaths: [] }, () => browser.pause(500));
			expect(await notices()).not.toContain('folder browser');
			await pressBrowse('no dialog here', async () => {
				await browser.waitUntil(async () => (await notices()).includes('Could not open the folder browser: no dialog here'), { timeout: 5000, interval: 100, timeoutMsg: 'nothing was said' });
			});
			expect(await notices()).not.toContain('Now watching');
			expect([await setting('backendType'), await setting('folderPath')]).toEqual(['none', '']);
		});

		it('Browse on the folder above the scans connects the scans', async function () {
			const above = path.join(vault, 'Above');
			const scans = path.join(above, 'Papersync');
			fs.mkdirSync(scans, { recursive: true });
			writeScan(scans, 'above-1', { version: 1, createdAt: new Date().toISOString(), markdown: 'Body ABOVE', confidence: 90, provider: 'claude', model: 'm', imageFileName: 'above-1.jpg' });
			await openPluginSettings();
			await browseToFolder(above, scans);
			await browser.waitUntil(async () => (await readNotes('')).includes('Body ABOVE'), { timeout: 15_000, interval: 300, timeoutMsg: 'the scan never came in' });
		});
	});

	describe('Settings closed at once', function () {
		let errors: string[] = [];
		// Presses in the page and closes Settings in the same moment, faster than any driver can.
		async function pressAndClose(act: 'Sync now' | 'daily' | 'custom'): Promise<void> {
			await openPluginSettings();
			await switchToMainWindow();
			errors = await browser.execute(async (what: string) => {
				const { setting } = (window as unknown as { app: { setting: { activeTab: { containerEl: HTMLElement }; close: () => void } } }).app;
				const page = setting.activeTab.containerEl;
				const said: string[] = [];
				const real = console.error;
				console.error = (...args: unknown[]) => { said.push(args.map(String).join(' ')); };
				if (what === 'Sync now') {
					Array.from(page.querySelectorAll('button')).find((b) => b.textContent === what)!.click();
				} else {
					const choice = page.querySelector<HTMLSelectElement>('.papersync-save-to select')!;
					choice.value = what;
					choice.dispatchEvent(new Event('change'));
				}
				setting.close();
				await new Promise((resolve) => window.setTimeout(resolve, 1000));
				console.error = real;
				return said;
			}, act);
		}

		it('after Sync now: the sync runs to its end', async function () {
			await configureFolderBackend({ folderPath: dir, targetFolder: 'ClosedAtOnce' });
			const before = Date.now();
			await pressAndClose('Sync now');
			expect(await setting('lastSyncAt')).toBeGreaterThan(before);
			expect(errors).toEqual([]);
		});

		it('after a pick in Save scans to: the pick is saved', async function () {
			await configureFolderBackend({ folderPath: dir, targetFolder: 'ClosedAtOnce' });
			await pressAndClose('daily');
			await waitUntilSaved('saveTo', 'daily');
			expect(errors).toEqual([]);
			await pressAndClose('custom');
			await waitUntilSaved('saveTo', 'custom');
		});
	});

	describe('a sync folder found on this computer', function () {
		const home = fs.mkdtempSync(path.join(os.tmpdir(), 'papersync-home-'));
		const scans = path.join(home, 'Sync/Papersync');
		let realHome: string | undefined;

		before(async () => { realHome = await browser.execute(() => process.env.HOME); });
		after(async () => {
			await switchToMainWindow();
			await browser.execute((h: string | undefined) => { process.env.HOME = h; }, realHome);
			fs.rmSync(home, { recursive: true, force: true });
		});
		// The rows are made when the plugin loads, from what is there then.
		beforeEach(async () => {
			fs.mkdirSync(scans, { recursive: true });
			await forgetConnection();
			await browser.execute(async (h: string) => {
				process.env.HOME = h;
				await (window as unknown as Page).app.plugins.enablePlugin('papersync');
			}, home);
			await waitForPlugin();
			await browser.pause(1000); // it can open Settings by itself half a second after the start
			await closeSettingsIfOpen();
			await openPluginSettings();
			expect(await visibleSettingNames()).toContain('Sync');
		});

		it('Select connects it, and the scans in it come in', async function () {
			writeScan(scans, 'found-1', { version: 1, createdAt: new Date().toISOString(), markdown: 'Body FOUND', confidence: 90, provider: 'claude', model: 'm', imageFileName: 'found-1.jpg' });
			await clickButtonWhenPresent('Select');
			await waitForSetting('folderPath', scans);
			await browser.waitUntil(async () => (await readNotes('')).includes('Body FOUND'), { timeout: 15_000, interval: 300, timeoutMsg: 'the scan never came in' });
		});

		it('Select connects it, and makes the Papersync folder when that is gone meanwhile', async function () {
			fs.rmSync(scans, { recursive: true });
			await clickButtonWhenPresent('Select');
			await waitForSetting('folderPath', scans);
			expect(fs.statSync(scans).isDirectory()).toBe(true);
		});

		it('Select says so, and connects nothing, when the Papersync folder can\'t be made', async function () {
			fs.rmSync(scans, { recursive: true });
			fs.chmodSync(path.dirname(scans), 0o555);
			try {
				await clickButtonWhenPresent('Select');
				await browser.waitUntil(async () => (await notices()).includes(`Could not create ${scans}. Check the folder permissions`), { timeout: 5000, interval: 100, timeoutMsg: 'nothing was said' });
				expect(await setting('backendType')).toBe('none');
			} finally {
				fs.chmodSync(path.dirname(scans), 0o755);
			}
		});

		it('Select says so, and connects nothing, when the sync app itself is gone', async function () {
			fs.rmSync(path.dirname(scans), { recursive: true });
			await clickButtonWhenPresent('Select');
			await browser.waitUntil(async () => (await notices()).includes('Sync is not available on this computer'), { timeout: 5000, interval: 100, timeoutMsg: 'nothing was said' });
			expect(await setting('backendType')).toBe('none');
			expect(fs.existsSync(path.dirname(scans))).toBe(false);
		});
	});

	describe('with Google Drive', function () {
		const fake = new FakeGoogle();
		const REASON = 'Enter a whole number of seconds';

		before(async function () {
			await fake.start();
			await switchToMainWindow();
			await browser.execute(async (endpoints: Record<string, string>, token: string) => {
				const plugin = (window as unknown as Page).app.plugins.plugins['papersync']!;
				Object.assign(plugin.settings, {
					endpointOverrides: endpoints, backendType: 'drive', setupComplete: true, folderPath: '', drivePollInterval: 300, saveTo: 'custom', customFolder: 'FieldsDrive', customFileName: 'YYYY-MM-DD',
				});
				plugin.oauthManager.restoreFromToken(token);
				await plugin.saveSettings();
				await plugin.startSync();
			}, fake.endpointOverrides, fake.issueRefreshToken());
		});
		after(async function () { await fake.stop(); });

		it('a typed poll interval is saved; one that is not allowed changes nothing', async function () {
			await openPluginSettings();
			await type(POLL, POLL_NAME, '90');
			await waitUntilSaved('drivePollInterval', 90);
			// Every one of them begins with a number that would be allowed, or is too small.
			for (const value of ['90000', '30junk', '45.5', '2']) {
				await isRefused(POLL, POLL_NAME, value, REASON, 'drivePollInterval');
			}
		});

		it('offline is said in the status bar, by Sync now and in Settings, and what waited comes in afterwards', async function () {
			const bar = (): Promise<string> => browser.execute(() => (window as unknown as Page).app.plugins.plugins['papersync']!.statusBarEl.textContent ?? '');
			const network = (offline: boolean): Promise<unknown> => browser.sendCommand('Network.emulateNetworkConditions', { offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
			const barSays = (text: string): Promise<true | void> => browser.waitUntil(async () => (await bar()) === text, { timeout: 15_000, interval: 100, timeoutMsg: `the status bar never said ${text}` });
			await switchToMainWindow();
			await browser.sendCommand('Network.enable', {});
			await network(true);
			try {
				await barSays('Papersync: offline');
				fake.seedScan('waited-1', { version: 1, createdAt: new Date().toISOString(), markdown: 'Body WAITED', confidence: 90, provider: 'p', model: 'm', imageFileName: 'waited-1.jpg', synced: false }, MINIMAL_JPEG);
				await triggerSyncNow();
				await browser.waitUntil(async () => (await notices()).includes("You're offline"), { timeout: 5000, interval: 100, timeoutMsg: 'Sync now never said that it is offline' });
				await openPluginSettings();
				expect(await browser.execute(() => document.querySelector('.papersync-storage-active .setting-item-description')?.textContent)).toBe('Offline');
				await closeSettings();
			} finally {
				await switchToMainWindow();
				await network(false);
			}
			await browser.waitUntil(async () => (await readNotes('FieldsDrive')).includes('Body WAITED'), { timeout: 20_000, interval: 300, timeoutMsg: 'the scan never came in' });
			await barSays('Papersync: synced');
		});

		it('Full reset signs out this computer only: the phone keeps its access', async function () {
			const phone = fake.issueRefreshToken();
			const token = await browser.execute(() => (window as unknown as Page).app.plugins.plugins['papersync']!.oauthManager.refreshToken);
			expect(await fake.stillWorks(token!)).toBe(true);
			fake.clearRequests();
			await openPluginSettings();
			await clickButtonWhenPresent('Full reset');
			await waitForSetting('backendType', 'none');
			expect(await browser.execute(() => (window as unknown as Page).app.plugins.plugins['papersync']!.oauthManager.refreshToken)).toBeNull();

			// Time enough for a request that should not be made. Opening Settings asks for the address.
			await browser.pause(1000);
			const asked = fake.requests.map((r) => r.path).filter((path) => path !== '/drive/v3/about');
			expect({ asked, phoneWorks: await fake.stillWorks(phone), oldTokenWorks: await fake.stillWorks(token!) }).toEqual({ asked: [], phoneWorks: true, oldTokenWorks: true });
			expect(await settingsText()).toContain('remove Papersync at myaccount.google.com/permissions');
		});
	});
});
