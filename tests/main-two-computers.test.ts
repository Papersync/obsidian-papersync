// The plugin on a computer that shares its vault with another one: what it does at
// startup, and when the settings file changes underneath it.
import * as obsidian from 'obsidian';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as folders from '@/utils/fs';
import PaperSyncPlugin from '@/main';
import { DEFAULT_SETTINGS, PaperSyncSettingTab } from '@/settings';
import { OAUTH_TOKEN_SECRET_ID } from '@/config';
import { STRINGS } from '@/utils/strings';
import { SecretStorage, deviceStorage } from './__mocks__/obsidian';

const CONNECTION = 'papersync-connection';
const SHARED = { settingsVersion: 5, saveTo: 'custom', customFolder: 'Journal', customFileName: 'YYYY-MM-DD', templateString: 'FROM THE VAULT' };

type Internals = {
	initAsync(): Promise<void>;
	openSettings: jest.Mock;
	onSyncStateChanged(snapshot: unknown): void;
};

function boot(file: unknown, device: Record<string, unknown> = {}, token = ''): {
	plugin: PaperSyncPlugin & Internals;
	device: Record<string, unknown>;
	disk: { file: unknown; writes: number };
	startSync: jest.Mock;
	copy: jest.Mock;
} {
	const disk = { file, writes: 0 };
	const secrets = new SecretStorage();
	if (token) { secrets.setSecret(OAUTH_TOKEN_SECRET_ID, token); }
	const copy = jest.fn().mockResolvedValue(undefined);
	const app = {
		...deviceStorage(device),
		secretStorage: secrets,
		internalPlugins: { getPluginById: () => null },
		vault: { adapter: { copy } },
	};
	const plugin = new PaperSyncPlugin(app as never, { id: 'papersync', dir: 'plugins/papersync' } as never) as PaperSyncPlugin & Internals;
	Object.assign(plugin, {
		loadData: () => Promise.resolve(disk.file),
		saveData: (data: unknown) => { disk.file = data; disk.writes++; return Promise.resolve(); },
		openSettings: jest.fn(),
	});
	const startSync = jest.fn().mockResolvedValue(undefined);
	plugin.startSync = startSync;
	return { plugin, device, disk, startSync, copy };
}

async function start(plugin: PaperSyncPlugin & Internals): Promise<void> {
	await plugin.loadSettings();
	await plugin.initAsync();
	jest.advanceTimersByTime(600);
}

let dir: string;
let notices: string[];
beforeEach(() => {
	jest.useFakeTimers();
	dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papersync-two-'));
	notices = [];
	jest.spyOn(obsidian, 'Notice').mockImplementation(function (message: string) { notices.push(message); } as never);
});
afterEach(() => {
	fs.rmSync(dir, { recursive: true, force: true });
	jest.useRealTimers();
	jest.restoreAllMocks();
});

const { settingsVersion, saveTo, customFolder, customFileName, attachmentsFolder, templateString, downloadImages, drivePollInterval } = DEFAULT_SETTINGS;
const SHARED_DEFAULTS = { settingsVersion, saveTo, customFolder, customFileName, attachmentsFolder, templateString, downloadImages, drivePollInterval };
const from018 = (connection: object): object => ({ ...DEFAULT_SETTINGS, ...SHARED, setupComplete: true, ...connection });

describe('starting after an upgrade from 0.1.8', () => {
	it('a working folder keeps syncing, nothing is asked and the file is not rewritten', async () => {
		const { plugin, device, disk, startSync } = boot(from018({ backendType: 'folder', folderPath: dir }));
		await start(plugin);

		expect(startSync).toHaveBeenCalledTimes(1);
		expect(plugin.openSettings).not.toHaveBeenCalled();
		expect(plugin.isNewComputer).toBe(false);
		expect(device[CONNECTION]).toMatchObject({ backendType: 'folder', folderPath: dir });
		expect(disk.writes).toBe(0);
		expect(notices).toEqual([]);
	});

	it.each(['\\\\server\\share', '//server/share', '\\/server/share'])('a network folder is not even looked at (%j)', async (folderPath) => {
		const looked = jest.spyOn(folders, 'isExistingDirectory');
		const { plugin, device, startSync } = boot(from018({ backendType: 'folder', folderPath }));
		await start(plugin);

		expect(looked).not.toHaveBeenCalled();
		expect(startSync).not.toHaveBeenCalled();
		expect(plugin.isNewComputer).toBe(true);
		expect(plugin.settings).toMatchObject({ backendType: 'none', folderPath: '', setupComplete: false });
		expect(device[CONNECTION]).toBeUndefined();
	});

	it('a network folder that was picked on this computer stays', async () => {
		const own = { setupComplete: true, backendType: 'folder', folderPath: '//server/share', lastSyncTimestamp: '' };
		const { plugin, startSync } = boot({ ...SHARED }, { [CONNECTION]: own });
		await start(plugin);
		expect(startSync).toHaveBeenCalledTimes(1);
		expect(plugin.settings.folderPath).toBe('//server/share');
	});

	it('a working Google Drive keeps syncing, and lists everything once for what 0.1.8 skipped', async () => {
		const { plugin, device, startSync } = boot(from018({ backendType: 'drive', lastSyncTimestamp: '2026-12-01T10:00:00.000Z' }), {}, 'token');
		await start(plugin);

		expect(startSync).toHaveBeenCalledTimes(1);
		expect(plugin.openSettings).not.toHaveBeenCalled();
		expect(device[CONNECTION]).toMatchObject({ backendType: 'drive', lastSyncTimestamp: '' });
	});

	it('a Drive sign-in this computer lost is a lost sign-in, not another computer\'s', async () => {
		const { plugin, startSync } = boot(from018({ backendType: 'drive' }), {}, '');
		(plugin.app as unknown as { secretStorage: SecretStorage }).secretStorage.setSecret(OAUTH_TOKEN_SECRET_ID, '');
		await start(plugin);
		expect(plugin.isNewComputer).toBe(false);
		expect(plugin.settings).toMatchObject({ backendType: 'drive', setupComplete: true });
		expect(startSync).toHaveBeenCalledTimes(1);
	});

	it('storage that was disconnected with 0.1.8 does not make this computer a new one', async () => {
		const { plugin } = boot({ ...DEFAULT_SETTINGS, ...SHARED, setupComplete: false, backendType: 'none' });
		await start(plugin);
		expect(plugin.isNewComputer).toBe(false);
		expect(plugin.openSettings).toHaveBeenCalledTimes(1);
	});

	it('a folder on an unplugged drive is still watched, and becomes this computer\'s once it syncs', async () => {
		const { plugin, device, startSync } = boot(from018({ backendType: 'folder', folderPath: path.join(dir, 'unplugged') }));
		await start(plugin);
		expect(startSync).toHaveBeenCalledTimes(1);
		expect(plugin.isNewComputer).toBe(true);
		expect(device[CONNECTION]).toBeUndefined();

		plugin.onSyncStateChanged({ status: 'synced', lastSyncCompletedAt: 7, lastSyncTimestamp: '', lastError: null });
		expect(device[CONNECTION]).toMatchObject({ folderPath: path.join(dir, 'unplugged'), lastSyncAt: 7 });
		expect(plugin.isNewComputer).toBe(false);
	});
});

describe('the second computer', () => {
	it('is not signed in to the Drive of the first: asks to connect, without an error, and only once', async () => {
		const device = {};
		const file = from018({ backendType: 'drive' });
		const first = boot(file, device);
		await start(first.plugin);
		expect(first.startSync).not.toHaveBeenCalled();
		expect(first.plugin.isNewComputer).toBe(true);
		expect(first.plugin.openSettings).toHaveBeenCalledTimes(1);
		expect(first.plugin.syncState.status).toBe('idle');
		expect(first.plugin.settings.templateString).toBe('FROM THE VAULT');
		expect(first.disk.writes).toBe(0);

		const again = boot(file, device);
		await start(again.plugin);
		expect(again.plugin.openSettings).not.toHaveBeenCalled();
	});

	it('a vault set up with this version carries no connection at all', async () => {
		const { plugin } = boot({ ...SHARED });
		await start(plugin);
		expect(plugin.isNewComputer).toBe(true);
		expect(plugin.settings).toMatchObject({ ...SHARED, setupComplete: false });
	});

	it('the only computer is not called new after it chose where scans go', async () => {
		const { plugin, disk } = boot(null);
		await start(plugin);
		Object.assign(plugin.settings, { saveTo: 'custom', customFolder: 'Diary' });
		await plugin.saveSettings();
		expect(plugin.isNewComputer).toBe(false);
		const { plugin: again } = boot(disk.file, { [CONNECTION]: plugin.app.loadLocalStorage(CONNECTION) as unknown });
		await start(again);
		expect(again.isNewComputer).toBe(false);
	});

	it('enabling it by hand without a settings file forgets an earlier install', async () => {
		const { plugin, device } = boot(null, { [CONNECTION]: { setupComplete: true, backendType: 'folder', folderPath: dir } });
		await start(plugin);
		plugin.onUserEnable();
		expect(device[CONNECTION]).toMatchObject({ setupComplete: false, backendType: 'none' });
	});

	it('is not called new after storage was changed on purpose', async () => {
		const { plugin } = boot({ ...SHARED }, { [CONNECTION]: { setupComplete: false, backendType: 'none' } });
		await start(plugin);
		expect(plugin.isNewComputer).toBe(false);
		expect(plugin.openSettings).toHaveBeenCalledTimes(1);
	});
});

describe('settings edited on another computer while Obsidian runs', () => {
	it('the next import uses them', async () => {
		const { plugin, disk } = boot(from018({ backendType: 'folder', folderPath: dir }));
		await start(plugin);
		disk.file = { ...(disk.file as object), templateString: 'EDITED ELSEWHERE' };

		await plugin.onExternalSettingsChange();

		expect(plugin.engineConfig.templateString).toBe('EDITED ELSEWHERE');
		expect(disk.writes).toBe(0);
	});

	it('does not commit what is still being typed here', async () => {
		const { plugin, disk } = boot(from018({ backendType: 'folder', folderPath: dir }));
		await start(plugin);
		plugin.settings.customFolder = 'Jour';
		disk.file = { ...(disk.file as object), attachmentsFolder: 'Photos' };

		await plugin.onExternalSettingsChange();

		expect(plugin.engineConfig.attachmentsFolder).toBe('Photos');
		expect(plugin.engineConfig.customFolder).toBe('Journal');
	});

	it('asks which template to keep when both were edited, and says it once', async () => {
		const { plugin, disk } = boot(from018({ backendType: 'folder', folderPath: dir }));
		await start(plugin);
		const tab = { isEditingTemplate: true, showTemplateConflict: jest.fn(), updateTemplateState: jest.fn(), update: jest.fn() };
		Object.assign(plugin, { settingsTab: tab });
		plugin.settings.templateString = 'TYPED HERE';
		await plugin.saveSettings();
		disk.file = { ...(disk.file as object), templateString: 'EDITED ELSEWHERE' };

		await plugin.onExternalSettingsChange();
		await plugin.onExternalSettingsChange();
		plugin.commitSettings();

		expect(notices).toEqual([STRINGS.NOTICE_TEMPLATE_CONFLICT]);
		expect(tab.showTemplateConflict).toHaveBeenCalledTimes(1);
		expect(plugin.hasTemplateConflict).toBe(true);
		expect(plugin.engineConfig.templateString).toBe('EDITED ELSEWHERE');

		await plugin.resolveTemplateConflict('mine');
		expect(plugin.engineConfig.templateString).toBe('TYPED HERE');
		expect(disk.file).toMatchObject({ templateString: 'TYPED HERE' });
		expect(plugin.hasTemplateConflict).toBe(false);
	});

	it('Reset settings settles an open question about the template', async () => {
		const { plugin, disk } = boot(from018({ backendType: 'folder', folderPath: dir }));
		await start(plugin);
		Object.assign(plugin, { settingsTab: { isEditingTemplate: true, showTemplateConflict: jest.fn(), updateTemplateState: jest.fn(), update: jest.fn() } });
		plugin.settings.templateString = 'TYPED HERE';
		disk.file = { ...(disk.file as object), templateString: 'EDITED ELSEWHERE' };
		await plugin.onExternalSettingsChange();
		expect(plugin.hasTemplateConflict).toBe(true);

		await plugin.replaceSettings({ ...DEFAULT_SETTINGS });

		expect(plugin.hasTemplateConflict).toBe(false);
		expect(disk.file).toMatchObject({ templateString: DEFAULT_SETTINGS.templateString });
	});

	it('Reset on the other computer: scans go where Settings says, at once', async () => {
		const { plugin, disk } = boot(from018({ backendType: 'folder', folderPath: dir }));
		(plugin.app as unknown as { plugins: unknown }).plugins = {
			enabledPlugins: new Set(['periodic-notes']),
			getPlugin: () => ({ settings: { daily: { enabled: true, folder: 'PN', format: 'YYYY-MM-DD' } } }),
		};
		await start(plugin);
		plugin.syncEngine = { stop: jest.fn(), checkTemplate: jest.fn() } as never;
		disk.file = { ...(disk.file as object), saveTo: '', customFolder: 'Papersync' };
		await plugin.onExternalSettingsChange();
		expect(plugin.engineConfig).toMatchObject({ saveTo: 'custom', customFolder: 'PN' });
		expect(plugin.scanDestination()).toMatchObject({ saveTo: 'custom', customFolder: 'PN' });
	});

	it('says once that settings cannot be saved, keeps using them, and saves them when it can', async () => {
		const { plugin, disk } = boot(from018({ backendType: 'folder', folderPath: dir }));
		await start(plugin);
		const { saveData } = plugin;
		plugin.saveData = () => Promise.resolve(); // Obsidian swallows the error
		plugin.settings.templateString = 'NEW EDIT';
		await plugin.saveSettings();
		await jest.advanceTimersByTimeAsync(25_000);
		expect(notices).toEqual([STRINGS.NOTICE_SETTINGS_UNSAVED]);
		expect(plugin.engineConfig.templateString).toBe('NEW EDIT');

		plugin.saveData = saveData;
		await jest.advanceTimersByTimeAsync(10_000);
		expect(disk.file).toMatchObject({ templateString: 'NEW EDIT' });
		await jest.advanceTimersByTimeAsync(60_000);
		expect(notices).toHaveLength(1);
	});

	it('first setup does not guess where scans go when another computer just said it', async () => {
		const { plugin, disk } = boot({ settingsVersion: 5 });
		await start(plugin);
		disk.file = { ...SHARED };
		await plugin.resolveScanDestination();
		expect(plugin.settings).toMatchObject({ saveTo: 'custom', customFolder: 'Journal' });
		expect(disk.writes).toBe(0);
	});
});

describe('a settings file that is not there yet', () => {
	it('picks it up when the vault has synced, and resumes this computer\'s connection', async () => {
		const { plugin, disk, startSync } = boot(null, { [CONNECTION]: { setupComplete: true, backendType: 'folder', folderPath: dir } });
		await start(plugin);
		expect(startSync).not.toHaveBeenCalled();

		disk.file = { ...SHARED };
		await plugin.onExternalSettingsChange();

		expect(plugin.settings).toMatchObject({ ...SHARED, folderPath: dir });
		expect(plugin.engineConfig.templateString).toBe('FROM THE VAULT');
		expect(startSync).toHaveBeenCalledTimes(1);
		await plugin.onExternalSettingsChange();
		expect(startSync).toHaveBeenCalledTimes(1);
	});

	it('a vault without a connection for this computer only stops waiting', async () => {
		const { plugin, disk, startSync } = boot(null);
		await start(plugin);
		disk.file = { ...SHARED };
		await plugin.onExternalSettingsChange();
		expect(startSync).not.toHaveBeenCalled();
		expect(plugin.isNewComputer).toBe(true);
	});

	it('once this computer wrote the file itself, a change to it is an ordinary edit', async () => {
		const { plugin, disk, startSync } = boot(null);
		await start(plugin);
		plugin.settings.customFolder = 'Mine';
		await plugin.saveSettings();
		disk.file = { ...(disk.file as object), templateString: 'EDITED ELSEWHERE' };
		await plugin.onExternalSettingsChange();
		expect(plugin.settings).toMatchObject({ customFolder: 'Mine', templateString: 'EDITED ELSEWHERE' });
		expect(startSync).not.toHaveBeenCalled();
	});

	it('what is typed while the very first file is still being written is kept', async () => {
		const { plugin, disk, startSync } = boot(null, { [CONNECTION]: { setupComplete: true, backendType: 'folder', folderPath: dir } });
		await start(plugin);
		// Obsidian can report our own write as a change while it is still going on.
		const saveData = plugin.saveData.bind(plugin);
		plugin.saveData = async (data: unknown) => {
			await saveData(data);
			plugin.saveData = saveData;
			plugin.settings.customFolder = 'Chosen';
			void plugin.onExternalSettingsChange();
			await Promise.resolve();
		};
		plugin.settings.saveTo = 'custom';
		plugin.settings.customFolder = 'Cho';
		await plugin.saveSettings();
		await plugin.saveSettings();

		expect(plugin.settings).toMatchObject({ saveTo: 'custom', customFolder: 'Chosen' });
		expect(disk.file).toMatchObject({ customFolder: 'Chosen' });
		expect(startSync).not.toHaveBeenCalled();
	});

	it('an edit made before the late file arrives survives it', async () => {
		const { plugin, disk } = boot(null);
		await start(plugin);
		plugin.settings.customFolder = 'Typed';
		disk.file = { ...SHARED };
		await plugin.onExternalSettingsChange();
		expect(plugin.settings).toMatchObject({ customFolder: 'Typed', templateString: 'FROM THE VAULT' });
		expect(disk.file).toEqual(SHARED);
		await plugin.saveSettings();
		expect(disk.file).toMatchObject({ customFolder: 'Typed', templateString: 'FROM THE VAULT' });
	});

	it('says that an unreadable file is in the way, imports nothing, and keeps a copy before replacing it', async () => {
		const { plugin, startSync, copy, disk } = boot(undefined, { [CONNECTION]: { setupComplete: true, backendType: 'folder', folderPath: dir } });
		await start(plugin);
		expect(notices).toEqual([STRINGS.NOTICE_SETTINGS_UNREADABLE]);
		expect(plugin.openSettings).not.toHaveBeenCalled();
		await plugin.onExternalSettingsChange();
		expect(startSync).not.toHaveBeenCalled();
		expect(notices).toHaveLength(1);

		plugin.settings.customFolder = 'Diary';
		await plugin.saveSettings();
		expect(copy).toHaveBeenCalledWith('plugins/papersync/data.json', expect.stringMatching(/^plugins\/papersync\/data\.unreadable-\d+\.json$/));
		expect(notices[1]).toContain('The old one is kept as');
		expect(disk.file).toMatchObject({ customFolder: 'Diary' });
	});

	const lockedAtStart = (): Record<string, unknown> => ({ [CONNECTION]: { setupComplete: true, backendType: 'folder', folderPath: '/somewhere' } });

	it('looks for a locked file by itself until it can be read', async () => {
		const { plugin, disk, startSync } = boot(undefined, lockedAtStart());
		const update = jest.fn();
		plugin.settingsTab = { update, updateTemplateState: jest.fn() } as never;
		await start(plugin);
		await jest.advanceTimersByTimeAsync(60_000);
		expect(startSync).not.toHaveBeenCalled();
		disk.file = { ...SHARED };
		await jest.advanceTimersByTimeAsync(10_000);
		expect(startSync).toHaveBeenCalledTimes(1);
		expect(plugin.settings).toMatchObject({ setupComplete: true, templateString: 'FROM THE VAULT' });
		expect(update).toHaveBeenCalled(); // Settings shows it
		await jest.advanceTimersByTimeAsync(10_000);
		expect(jest.getTimerCount()).toBe(0);
	});

	it('does so for an hour at most, and not once unloaded', async () => {
		for (const unload of [true, false]) {
			const { plugin } = boot(undefined, lockedAtStart());
			await start(plugin);
			if (unload) { plugin.onunload(); } else { await jest.advanceTimersByTimeAsync(3_700_000); }
			expect(jest.getTimerCount()).toBe(0);
		}
	});

	it('an edit that finds the file readable again brings the connection back too', async () => {
		const { plugin, disk, startSync } = boot(undefined, lockedAtStart());
		await start(plugin);
		disk.file = { ...SHARED };
		plugin.settings.customFolder = 'Diary';
		await plugin.saveSettings();
		expect(startSync).toHaveBeenCalledTimes(1);
		expect(disk.file).toMatchObject({ customFolder: 'Diary', templateString: 'FROM THE VAULT' });
	});

	it('the vault\'s own file, older than the one written here meanwhile, brings it back', async () => {
		const { plugin, disk, startSync } = boot(null, lockedAtStart());
		await start(plugin);
		plugin.settings.customFolder = 'Diary';
		await plugin.saveSettings();
		await jest.advanceTimersByTimeAsync(20_000);
		expect(startSync).not.toHaveBeenCalled(); // that was our own
		disk.file = { ...SHARED }; // Obsidian says nothing about it
		await jest.advanceTimersByTimeAsync(10_000);
		expect(startSync).toHaveBeenCalledTimes(1);
	});

	it('Settings shows the connection when an edit replaced a damaged file', async () => {
		const { plugin, startSync } = boot(undefined, lockedAtStart());
		const update = jest.fn();
		plugin.settingsTab = { update, updateTemplateState: jest.fn() } as never;
		await start(plugin);
		plugin.settings.customFolder = 'Diary';
		await plugin.saveSettings();
		expect(startSync).toHaveBeenCalledTimes(1);
		expect(update).toHaveBeenCalledTimes(1);
	});

	it.each([['damaged', undefined], ['not there yet', null]])('Full reset settles it for good when the file is %s', async (_name, file) => {
		const { plugin, disk, startSync, device } = boot(file, lockedAtStart());
		await start(plugin);
		await plugin.replaceSettings({ ...DEFAULT_SETTINGS }, true);
		expect(device[CONNECTION]).toMatchObject({ setupComplete: false, folderPath: '' });
		// Every value, so that another computer takes them over and does not put its own back.
		expect(disk.file).toEqual(SHARED_DEFAULTS);
		await jest.advanceTimersByTimeAsync(20_000);
		plugin.settings.customFolder = 'Diary';
		await plugin.saveSettings();
		expect(startSync).not.toHaveBeenCalled();
		expect(plugin.settings.setupComplete).toBe(false);
		expect(jest.getTimerCount()).toBe(0);
	});

	it('Full reset while the file is locked holds once it is not, without a question', async () => {
		const { plugin, disk, startSync, copy } = boot(undefined, lockedAtStart());
		await start(plugin);
		copy.mockRejectedValue(new Error('EBUSY'));
		await plugin.replaceSettings({ ...DEFAULT_SETTINGS }, true);
		await plugin.onExternalSettingsChange();
		await jest.advanceTimersByTimeAsync(3_000);
		disk.file = { ...SHARED, attachmentsFolder: 'Files' };
		await jest.advanceTimersByTimeAsync(10_000);
		expect(disk.file).toEqual(SHARED_DEFAULTS);
		expect(plugin.hasTemplateConflict).toBe(false);
		expect(startSync).not.toHaveBeenCalled();
		// From then on another computer's edit is one.
		disk.file = { ...SHARED_DEFAULTS, templateString: 'NEW THERE' };
		await plugin.onExternalSettingsChange();
		expect(plugin.settings.templateString).toBe('NEW THERE');
	});

	it('Reset settings repairs a damaged file and keeps the account', async () => {
		const { plugin, disk, startSync, copy } = boot(undefined, lockedAtStart());
		await start(plugin);
		const tab = new PaperSyncSettingTab({} as never, Object.assign(plugin, { registerDomEvent: jest.fn() })) as unknown as { refresh: () => void; resetSettings: () => Promise<void> };
		tab.refresh = jest.fn();
		await tab.resetSettings();
		expect(copy).toHaveBeenCalledTimes(1);
		expect(disk.file).toMatchObject({ saveTo: 'custom' });
		expect(plugin.settings).toMatchObject({ setupComplete: true, folderPath: '/somewhere' });
		expect(startSync).toHaveBeenCalledTimes(1);
	});

	it('Full reset also clears the settings of a file that can be read again at that moment', async () => {
		const { plugin, disk, startSync } = boot(undefined, lockedAtStart());
		await start(plugin);
		disk.file = { ...SHARED };
		await plugin.replaceSettings({ ...DEFAULT_SETTINGS }, true);
		expect(disk.file).toMatchObject({ templateString: DEFAULT_SETTINGS.templateString, saveTo: '' });
		expect(plugin.hasTemplateConflict).toBe(false);
		expect(startSync).not.toHaveBeenCalled();
	});

	it.each([['scans come from a folder', { backendType: 'folder', folderPath: '/somewhere' }], ['scans come from Google Drive', { backendType: 'drive' }]])('Full reset ends a stored Google sign-in when %s', async (_name, connection) => {
		const request = jest.spyOn(obsidian, 'requestUrl').mockClear().mockResolvedValue({ status: 200 } as never);
		const { plugin } = boot({ ...SHARED }, { [CONNECTION]: { setupComplete: true, lastSyncTimestamp: '', folderPath: '', ...connection } }, 'token');
		await start(plugin);
		const tab = new PaperSyncSettingTab({} as never, Object.assign(plugin, { registerDomEvent: jest.fn() })) as unknown as { refresh: () => void; fullReset: () => Promise<void> };
		tab.refresh = jest.fn();
		await tab.fullReset();
		expect(plugin.app.secretStorage.getSecret(OAUTH_TOKEN_SECRET_ID)).toBe('');
		expect(plugin.oauthManager?.isAuthenticated).toBe(false);
		// Not even a word to Google: it would sign out every other device too.
		expect(request).not.toHaveBeenCalled();
	});

	it('and changes nothing about the way of an ordinary Full reset', async () => {
		const { plugin, disk } = boot({ ...SHARED }, lockedAtStart());
		await start(plugin);
		await plugin.replaceSettings({ ...DEFAULT_SETTINGS }, true);
		expect(disk.file).toMatchObject({ templateString: DEFAULT_SETTINGS.templateString });
	});

	it('Reset settings with nothing connected is no sync error', async () => {
		const { plugin, startSync } = boot({ ...SHARED });
		await start(plugin);
		const tab = new PaperSyncSettingTab({} as never, Object.assign(plugin, { registerDomEvent: jest.fn() })) as unknown as { refresh: () => void; resetSettings: () => Promise<void> };
		tab.refresh = jest.fn();
		await tab.resetSettings();
		expect(startSync).not.toHaveBeenCalled();
		expect(plugin.settings.templateString).toBe(DEFAULT_SETTINGS.templateString);
	});

	it('an edit while the file is locked for reading too is kept, said, and saved later', async () => {
		const { plugin, disk, copy } = boot({ ...SHARED });
		await start(plugin);
		disk.file = undefined;
		copy.mockRejectedValue(new Error('EBUSY'));
		plugin.settings.customFolder = 'Diary';
		await plugin.saveSettings();
		await jest.advanceTimersByTimeAsync(30_000);
		expect(notices).toEqual([STRINGS.NOTICE_SETTINGS_UNSAVED]);
		expect(disk.writes).toBe(0);
		// A look at the file in between does not call it saved.
		await plugin.onExternalSettingsChange();
		await jest.advanceTimersByTimeAsync(10_000);
		expect(notices).toHaveLength(1);
		disk.file = { ...SHARED };
		await jest.advanceTimersByTimeAsync(10_000);
		expect(disk.file).toMatchObject({ customFolder: 'Diary' });
		await jest.advanceTimersByTimeAsync(10_000);
		expect(jest.getTimerCount()).toBe(0);
	});

	it('does nothing with a file that arrives after the plugin was unloaded', async () => {
		const { plugin, disk, startSync } = boot(null, { [CONNECTION]: { setupComplete: true, backendType: 'folder', folderPath: dir } });
		await start(plugin);
		plugin.onunload();
		disk.file = { ...SHARED };
		await plugin.onExternalSettingsChange();
		expect(startSync).not.toHaveBeenCalled();
	});
});

it('a guess does not replace the destination another computer chose since startup', async () => {
	const { plugin, disk } = boot(SHARED_DEFAULTS);
	Object.assign(plugin.app, { internalPlugins: { getPluginById: () => ({ enabled: true }) } });
	await plugin.loadSettings();
	disk.file = SHARED;
	await plugin.resolveScanDestination();
	expect(plugin.settings).toMatchObject({ saveTo: SHARED.saveTo, customFolder: SHARED.customFolder });
	expect(disk.writes).toBe(0);
});

it.each(['here', 'elsewhere'])('a new Drive interval set %s takes effect at once', async (where) => {
	const { plugin, disk } = boot({ ...SHARED, drivePollInterval: 3600 });
	await plugin.loadSettings();
	Object.assign(plugin.settings, { backendType: 'drive', setupComplete: true });
	const asked = jest.fn().mockRejectedValue(new Error('offline'));
	plugin.oauthManager = { isAuthenticated: true, getValidAccessToken: asked } as never;
	await PaperSyncPlugin.prototype.startSync.call(plugin);
	try {
		await jest.advanceTimersByTimeAsync(60_000);
		expect(asked).toHaveBeenCalledTimes(1);
		if (where === 'here') {
			plugin.settings.drivePollInterval = 10;
			await plugin.saveSettings();
		} else {
			disk.file = { ...SHARED, drivePollInterval: 10 };
			await plugin.onExternalSettingsChange();
		}
		await jest.advanceTimersByTimeAsync(60_000);
		expect(asked).toHaveBeenCalledTimes(7);
	} finally {
		plugin.stopSync();
	}
});
