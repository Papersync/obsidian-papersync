// One vault, two computers. data.json travels with the vault; each computer keeps its
// own connection. Every test here uses the real store on both sides of one file.
import { SettingsStore } from '@/settings-store';
import type { DeviceSettings } from '@/settings-store';
import { DEFAULT_SETTINGS } from '@/settings';
import type { PluginSettings } from '@/settings';

type Bag = Record<string, unknown>;

class Vault {
	file: unknown = null;
	writes = 0;
	full = false;
	kept: unknown[] = [];
	get data(): Bag { return this.file as Bag; }
}

class Computer {
	device: unknown = null;
	typing = false;
	store: SettingsStore;
	settings: PluginSettings = { ...DEFAULT_SETTINGS };

	constructor(readonly vault: Vault) {
		this.store = this.newStore();
	}

	private newStore(): SettingsStore {
		const { vault } = this;
		return new SettingsStore({
			readFile: () => Promise.resolve(vault.file === null ? null : structuredCloneJson(vault.file)),
			writeFile: (data) => {
				if (vault.full) { return Promise.reject(new Error('disk full')); }
				vault.file = structuredCloneJson(data); vault.writes++;
				return Promise.resolve();
			},
			keepUnreadableFile: () => { vault.kept.push(vault.file); return Promise.resolve(); },
			readDevice: () => structuredCloneJson(this.device),
			writeDevice: (connection: DeviceSettings | null) => { this.device = connection; },
			dailyNotes: () => ({ enabled: false, folder: '', format: 'YYYY-MM-DD' }),
			isEditingTemplate: () => this.typing,
		});
	}

	async start(): Promise<this> {
		this.store = this.newStore();
		this.settings = await this.store.load();
		return this;
	}

	async edit(values: Partial<PluginSettings>): Promise<Bag> {
		Object.assign(this.settings, values);
		this.store.saveDevice(this.settings);
		return await this.store.saveShared(this.settings) as Bag;
	}

	async fileChanged(): Promise<Bag> {
		return (await this.store.mergeFile(this.settings)).changed as Bag;
	}
}

function structuredCloneJson(value: unknown): unknown {
	return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

const FOLDER_A = { backendType: 'folder', setupComplete: true, folderPath: '/Users/a/Papersync', folderType: 'icloud' } as const;
const FOLDER_B = { ...FOLDER_A, folderPath: '/Users/b/Papersync' } as const;

// What 0.1.8 left in data.json: everything, connection included.
const FILE_018 = {
	...DEFAULT_SETTINGS,
	...FOLDER_A,
	saveTo: 'custom',
	customFolder: 'Journal',
	templateString: 'MY TEMPLATE {{ps_markdown}}',
	lastSyncTimestamp: '2026-12-01T10:00:00.000Z',
	lastSyncAt: 1_764_000_000_000,
};

describe('upgrading from 0.1.8', () => {
	it('keeps the connection, the progress and every choice, and does not touch the file', async () => {
		const vault = new Vault();
		vault.file = { ...FILE_018 };
		const a = await new Computer(vault).start();

		expect(a.settings).toEqual(FILE_018);
		expect(a.store.origin).toBe('vault');
		a.store.confirmConnection(a.settings);

		expect(a.device).toMatchObject({ ...FOLDER_A, lastSyncTimestamp: '2026-12-01T10:00:00.000Z' });
		expect(vault.writes).toBe(0);
		expect((await a.start()).store.origin).toBe('device');
		expect(a.settings).toEqual(FILE_018);
	});

	it('leaves the connection in the file as it is for a computer still on 0.1.8', async () => {
		const vault = new Vault();
		vault.file = { ...FILE_018 };
		const a = await new Computer(vault).start();

		await a.edit({ ...FOLDER_B, lastSyncAt: 5, templateString: 'NEW' });

		expect(a.device).toMatchObject(FOLDER_B);
		expect(vault.data).toEqual({ ...FILE_018, templateString: 'NEW' });
	});

	it('its own record wins over whatever 0.1.8 writes later on another computer', async () => {
		const vault = new Vault();
		vault.file = { ...FILE_018 };
		const a = await new Computer(vault).start();
		await a.edit(FOLDER_B);
		vault.file = { ...FILE_018, folderPath: '/somewhere/else' };

		await a.fileChanged();
		expect(a.settings.folderPath).toBe(FOLDER_B.folderPath);
		expect((await a.start()).settings.folderPath).toBe(FOLDER_B.folderPath);
	});

	it('forgets a connection that was made on another computer without writing anything', async () => {
		const vault = new Vault();
		vault.file = { ...FILE_018, backendType: 'drive', folderPath: '' };
		const b = await new Computer(vault).start();

		b.store.dropConnection(b.settings);
		b.store.saveDevice(b.settings);

		expect(b.settings).toMatchObject({ backendType: 'none', setupComplete: false, lastSyncTimestamp: '', saveTo: 'custom' });
		expect(b.store.origin).toBe('none');
		expect(b.device).toBeNull();
		expect(vault.writes).toBe(0);
	});

	it('brings an older file up to date once, connection included', async () => {
		const vault = new Vault();
		vault.file = { settingsVersion: 4, ...FOLDER_A, targetFolder: 'Notes', templateString: 'T', oauthRefreshToken: 'x', endpointOverrides: {} };
		const a = await new Computer(vault).start();

		expect(vault.writes).toBe(1);
		expect(vault.data).toMatchObject({ settingsVersion: 5, folderPath: FOLDER_A.folderPath, customFolder: 'Notes', templateString: 'T' });
		expect(vault.data).not.toHaveProperty('oauthRefreshToken');
		expect(vault.data).not.toHaveProperty('endpointOverrides');
		await a.start();
		expect(vault.writes).toBe(1);
	});
});

describe('two computers running at the same time', () => {
	async function pair(): Promise<{ vault: Vault; a: Computer; b: Computer }> {
		const vault = new Vault();
		vault.file = { ...FILE_018 };
		const a = await new Computer(vault).start();
		const b = await new Computer(vault).start();
		return { vault, a, b };
	}

	it('an import writes this computer\'s progress and never the shared file', async () => {
		const { vault, a } = await pair();
		a.settings.lastSyncAt = 99;
		a.settings.lastSyncTimestamp = '2026-12-24T10:00:00.000Z';
		a.store.saveDevice(a.settings);
		await a.store.saveShared(a.settings);

		expect(vault.writes).toBe(0);
		expect(a.device).toMatchObject({ lastSyncAt: 99, lastSyncTimestamp: '2026-12-24T10:00:00.000Z' });
	});

	it('picks up a template edited on the other computer', async () => {
		const { a, b } = await pair();
		await b.edit({ templateString: 'EDITED ON B' });

		expect(await a.fileChanged()).toEqual({ templateString: 'EDITED ON B' });
		expect(a.settings.templateString).toBe('EDITED ON B');
		expect(await a.fileChanged()).toEqual({});
	});

	it('changing one thing here keeps what the other computer changed, even unannounced', async () => {
		const { vault, a, b } = await pair();
		await b.edit({ templateString: 'EDITED ON B', attachmentsFolder: 'Photos' });

		const picked = await a.edit({ customFolder: 'Diary' });

		expect(picked).toEqual({ templateString: 'EDITED ON B', attachmentsFolder: 'Photos' });
		expect(vault.data).toMatchObject({ templateString: 'EDITED ON B', attachmentsFolder: 'Photos', customFolder: 'Diary' });
		expect(a.settings.templateString).toBe('EDITED ON B');
	});

	it('the same small setting changed on both: the edit being made is saved', async () => {
		const { vault, a, b } = await pair();
		await b.edit({ customFolder: 'From B' });
		expect(await a.edit({ customFolder: 'From A' })).toEqual({});
		expect(vault.data.customFolder).toBe('From A');
		await b.fileChanged();
		expect(b.settings.customFolder).toBe('From A');
	});

	it('both made the same change: nothing to report, nothing to write', async () => {
		const { vault, a, b } = await pair();
		await b.edit({ customFolder: 'Same' });
		a.settings.customFolder = 'Same';
		expect(await a.fileChanged()).toEqual({});
		expect(vault.writes).toBe(1);
	});

	it('edits saved in quick succession all arrive', async () => {
		const { vault, a } = await pair();
		await Promise.all([a.edit({ customFolder: 'J' }), a.edit({ customFolder: 'Jo' }), a.edit({ customFileName: 'Inbox' })]);
		expect(vault.data).toMatchObject({ customFolder: 'Jo', customFileName: 'Inbox' });
	});

	it('a failed write does not block the next one', async () => {
		const { vault, a } = await pair();
		vault.full = true;
		await expect(a.edit({ customFolder: 'X' })).rejects.toThrow('disk full');
		vault.full = false;
		await a.edit({ customFileName: 'Y' });
		expect(vault.data).toMatchObject({ customFolder: 'X', customFileName: 'Y' });
	});

	describe('the template edited on both', () => {
		async function conflict(): Promise<{ vault: Vault; a: Computer; b: Computer }> {
			const p = await pair();
			p.a.typing = true;
			await p.a.edit({ templateString: 'TYPED ON A' });
			await p.b.start();
			await p.b.edit({ templateString: 'EDITED ON B' });
			await p.a.fileChanged();
			return p;
		}

		it('replaces neither, and imports use the saved one until the user picks', async () => {
			const { vault, a } = await conflict();
			expect(a.store.templateConflict).toBe(true);
			expect(a.settings.templateString).toBe('TYPED ON A');
			expect(a.store.heldValues).toEqual({ templateString: 'EDITED ON B' });

			// Typing on, or changing something else, still does not overwrite it.
			await a.edit({ templateString: 'TYPED ON A, MORE', customFolder: 'Diary' });
			expect(vault.data).toMatchObject({ templateString: 'EDITED ON B', customFolder: 'Diary' });
		});

		it('keeps the one typed here when asked to', async () => {
			const { vault, a } = await conflict();
			a.store.resolveTemplate(a.settings, 'mine');
			await a.edit({});
			expect(vault.data.templateString).toBe('TYPED ON A');
			expect(a.store.templateConflict).toBe(false);
			expect(a.store.heldValues).toEqual({});
		});

		it('takes the other one when asked to, and once is enough', async () => {
			const { vault, a } = await conflict();
			a.store.resolveTemplate(a.settings, 'other');
			a.store.resolveTemplate(a.settings, 'other');
			expect(a.settings.templateString).toBe('EDITED ON B');
			await a.edit({});
			expect(vault.data.templateString).toBe('EDITED ON B');
		});

		it('is over when both end up with the same text', async () => {
			const { a, b } = await conflict();
			await b.edit({ templateString: 'TYPED ON A' });
			await a.fileChanged();
			expect(a.store.templateConflict).toBe(false);
		});

		it('an unsaved keystroke is protected too', async () => {
			const { a, b } = await pair();
			a.typing = true;
			a.settings.templateString = 'NOT SAVED YET';
			await b.edit({ templateString: 'EDITED ON B' });
			await a.fileChanged();
			expect(a.settings.templateString).toBe('NOT SAVED YET');
			expect(a.store.templateConflict).toBe(true);
		});
	});
});

describe('a file that syncs late', () => {
	it('a new computer connecting before the file arrives does not replace the template', async () => {
		const vault = new Vault();
		const b = await new Computer(vault).start();
		expect(b.store.file).toBe('missing');

		// The vault's file lands between the start and the first save here.
		vault.file = { settingsVersion: 5, saveTo: 'daily', templateString: 'FROM A' };
		await b.edit({ ...FOLDER_B, saveTo: 'custom' });

		expect(vault.data).toMatchObject({ templateString: 'FROM A', saveTo: 'custom' });
		expect(b.settings.templateString).toBe('FROM A');
		expect(vault.data).not.toHaveProperty('folderPath');
	});

	it('a file from a computer that never changed the template does not reset it here', async () => {
		const vault = new Vault();
		vault.file = { ...FILE_018 };
		const a = await new Computer(vault).start();
		// The new computer's own small file won over ours in the sync service.
		vault.file = { settingsVersion: 5, saveTo: 'custom' };

		await a.fileChanged();

		expect(a.settings.templateString).toBe(FILE_018.templateString);
		expect(vault.data).toMatchObject({ templateString: FILE_018.templateString, customFolder: 'Journal', saveTo: 'custom' });
	});

	it('ignores a half-written or deleted file while running, and writes everything back with the next edit', async () => {
		const vault = new Vault();
		vault.file = { ...FILE_018 };
		const a = await new Computer(vault).start();
		for (const broken of [undefined, null, [1]]) {
			vault.file = broken;
			expect(await a.fileChanged()).toEqual({});
			expect(a.settings.templateString).toBe(FILE_018.templateString);
		}
		vault.file = null;
		await a.edit({ customFolder: 'Diary' });
		expect(vault.data).toMatchObject({ settingsVersion: 5, templateString: FILE_018.templateString, customFolder: 'Diary' });
	});

	it('waits with the connection while there is no readable file, and has it back afterwards', async () => {
		const vault = new Vault();
		vault.file = { ...FILE_018 };
		const a = await new Computer(vault).start();
		a.store.confirmConnection(a.settings);
		vault.file = undefined;

		await a.start();
		expect(a.store.file).toBe('unreadable');
		expect(a.store.hasSeenFile).toBe(false);
		expect(a.settings).toEqual(DEFAULT_SETTINGS);
		expect(a.device).toMatchObject(FOLDER_A);

		vault.file = { ...FILE_018 };
		await a.start();
		expect(a.settings).toEqual(FILE_018);
	});

	it('puts an unreadable file aside before replacing it', async () => {
		const vault = new Vault();
		vault.file = undefined;
		const a = await new Computer(vault).start();
		await a.edit({ customFolder: 'Diary' });
		expect(vault.kept).toEqual([undefined]);
		expect(vault.data).toEqual({ settingsVersion: 5, customFolder: 'Diary' });
	});

	it('a value that makes no sense is not taken over', async () => {
		const vault = new Vault();
		vault.file = { ...FILE_018 };
		const a = await new Computer(vault).start();
		vault.file = { ...FILE_018, templateString: 42, saveTo: 'weekly' };
		await a.fileChanged();
		expect(a.settings).toMatchObject({ templateString: FILE_018.templateString, saveTo: 'custom' });
		expect(vault.data).toMatchObject({ templateString: FILE_018.templateString, saveTo: 'custom' });
	});
});

describe('a fresh install', () => {
	it('writes only what was chosen, and no connection', async () => {
		const vault = new Vault();
		const a = await new Computer(vault).start();
		await a.edit({ ...FOLDER_A, saveTo: 'daily' });
		expect(vault.data).toEqual({ settingsVersion: 5, saveTo: 'daily' });
		expect((await a.start()).settings).toEqual({ ...DEFAULT_SETTINGS, ...FOLDER_A, saveTo: 'daily' });
	});

	it('after an uninstall, the old connection does not come back by itself', async () => {
		const vault = new Vault();
		const a = await new Computer(vault).start();
		a.device = { ...FOLDER_A, lastSyncTimestamp: '', lastSyncAt: 0 };

		await a.edit({ customFolder: 'Diary' });

		expect(a.device).toBeNull();
		expect((await a.start()).settings.setupComplete).toBe(false);
	});

	it.each([['nothing', null], ['a list', [1]], ['a record without a state', { folderPath: '/x' }]])(
		'treats %s in the device storage as not connected', async (_name, device) => {
			const vault = new Vault();
			vault.file = { settingsVersion: 5, saveTo: 'custom' };
			const b = new Computer(vault);
			b.device = device;
			await b.start();
			expect(b.store.origin).toBe('none');
			expect(b.settings.setupComplete).toBe(false);
		});
});
