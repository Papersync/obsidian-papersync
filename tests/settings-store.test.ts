// One vault, two computers. data.json travels with the vault; each computer keeps its
// own connection. Every test here uses the real store on both sides of one file.
import { SettingsStore } from '@/settings-store';
import type { DeviceSettings, FileResult } from '@/settings-store';
import { DEFAULT_SETTINGS } from '@/settings';
import type { PluginSettings } from '@/settings';

type Bag = Record<string, unknown>;

class Vault {
	/** The next write lands, and another program holds the file when it is read back. */
	blinkAfterWrite = false;
	blink = false;
	file: unknown = null;
	writes = 0;
	/** Obsidian swallows write errors: the write resolves and the file is as before. */
	locked = false;
	/** Half of what is written arrives: the disk is full. */
	full = false;
	kept: unknown[] = [];
	get data(): Bag { return this.file as Bag; }
}

class Computer {
	device: unknown = null;
	typing = false;
	store: SettingsStore;
	settings: PluginSettings = { ...DEFAULT_SETTINGS };
	/** What imports use: finished edits. */
	finished: PluginSettings = { ...DEFAULT_SETTINGS };
	draft: unknown = null;
	saved = true;
	connected = false;

	constructor(readonly vault: Vault) {
		this.store = this.newStore();
	}

	private newStore(): SettingsStore {
		const { vault } = this;
		return new SettingsStore({
			readFile: () => {
				if (vault.blink) { vault.blink = false; return Promise.resolve(undefined); }
				return Promise.resolve(vault.file === null ? null : structuredCloneJson(vault.file));
			},
			writeFile: (data) => {
				if (vault.locked) { return Promise.resolve(); }
				vault.file = vault.full ? undefined : structuredCloneJson(data); vault.writes++;
				vault.blink = vault.blinkAfterWrite; vault.blinkAfterWrite = false;
				return Promise.resolve();
			},
			keepUnreadableFile: () => { vault.kept.push(vault.file); return Promise.resolve(); },
			readDevice: () => structuredCloneJson(this.device),
			writeDevice: (connection: DeviceSettings | null) => { this.device = connection; },
			readDraft: () => this.draft,
			writeDraft: (template) => { this.draft = template; },
			dailyNotes: () => ({ enabled: false, folder: '', format: 'YYYY-MM-DD' }),
			isEditingTemplate: () => this.typing,
		});
	}

	async start(): Promise<this> {
		this.typing = false;
		this.store = this.newStore();
		this.settings = await this.store.load();
		this.finished = { ...this.settings, ...this.store.heldValues };
		return this;
	}

	async edit(values: Partial<PluginSettings>): Promise<Bag> {
		Object.assign(this.settings, values);
		Object.assign(this.finished, this.settings, this.store.heldValues);
		this.store.saveDevice(this.settings);
		return this.took(await this.store.saveShared(this.settings, this.finished));
	}

	private took({ changed, saved, connected }: FileResult): Bag {
		this.saved = saved;
		this.connected = connected;
		return changed;
	}

	async fileChanged(): Promise<Bag> {
		return this.took(await this.store.mergeFile(this.settings, this.finished));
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
		await a.store.saveShared(a.settings, a.finished);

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

	it('an edit that never reached the disk is not taken back, and is saved later', async () => {
		const { vault, a } = await pair();
		vault.locked = true;
		await a.edit({ templateString: 'NEW EDIT' });
		expect(a.saved).toBe(false);

		// The next look at the file still finds the old text: ours, not another computer's.
		expect(await a.fileChanged()).toEqual({});
		expect(a.settings.templateString).toBe('NEW EDIT');
		expect(a.store.templateConflict).toBe(false);

		vault.locked = false;
		await a.edit({ customFolder: 'Diary' });
		expect(a.saved).toBe(true);
		expect(vault.data).toMatchObject({ templateString: 'NEW EDIT', customFolder: 'Diary' });
	});

	it('half a file left by a failed write is written again, not kept as somebody\'s', async () => {
		const { vault, a } = await pair();
		vault.locked = true;
		const edit = a.edit({ customFolder: 'Diary' });
		vault.file = undefined; // the disk is full
		await edit;
		await a.edit({ customFileName: 'Inbox' });
		vault.locked = false;
		vault.kept = [];
		await a.edit({});
		expect(vault.kept).toEqual([]);
		expect(vault.data).toMatchObject({ customFolder: 'Diary', customFileName: 'Inbox', templateString: FILE_018.templateString });
	});

	it('while the disk is full, what our own writes left behind is not put aside every time', async () => {
		const { vault, a } = await pair();
		vault.full = true;
		for (const customFolder of ['One', 'Two', 'Three']) { await a.edit({ customFolder }); }
		expect([a.saved, vault.kept.length]).toEqual([false, 0]);
		vault.full = false;
		await a.edit({});
		expect([a.saved, vault.kept.length, vault.data.customFolder]).toEqual([true, 0, 'Three']);
	});

	it('text that is still being typed is never written, and imports use the finished value from there', async () => {
		const { vault, a, b } = await pair();
		a.settings.customFolder = 'Jo'; // typed, the field not left yet
		a.settings.templateString = '## {{ps_scan_ti';
		await b.edit({ customFolder: 'From B', attachmentsFolder: 'Photos' });

		expect(await a.fileChanged()).toEqual({ attachmentsFolder: 'Photos' });

		expect(vault.data).toMatchObject({ customFolder: 'From B', templateString: FILE_018.templateString });
		expect(a.finished).toMatchObject({ customFolder: 'From B', templateString: FILE_018.templateString });
		expect(a.settings.customFolder).toBe('Jo');
		await a.edit({ customFolder: 'Journal 2' });
		expect(vault.data.customFolder).toBe('Journal 2');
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

		it.each([['locked', undefined], ['not there yet', null]])('is asked again when the file was %s at the start, with both texts', async (_name, file) => {
			const { vault, a } = await conflict();
			const onDisk = vault.file;
			vault.file = file;
			await a.start();
			vault.file = onDisk;
			await a.fileChanged();
			expect(a.store.templateConflict).toBe(true);
			expect(a.settings.templateString).toBe('TYPED ON A');
			expect(a.finished.templateString).toBe('EDITED ON B');
		});

		it('is asked again by an edit too, also when the other text is the default one', async () => {
			const { vault, a } = await conflict();
			const onDisk = { ...vault.data, templateString: DEFAULT_SETTINGS.templateString };
			vault.file = undefined;
			await a.start();
			vault.file = onDisk;
			Object.assign(a.settings, { customFolder: 'Diary' });
			Object.assign(a.finished, { customFolder: 'Diary' });
			await a.store.saveShared(a.settings, a.finished);
			expect(a.store.templateConflict).toBe(true);
			expect(a.settings.templateString).toBe('TYPED ON A');
			expect(vault.data).toMatchObject({ customFolder: 'Diary', templateString: DEFAULT_SETTINGS.templateString });
		});

		it('text typed before the late file is there is not replaced by an older draft', async () => {
			const vault = new Vault();
			const a = new Computer(vault);
			a.draft = 'AN OLDER DRAFT';
			vault.file = undefined; // locked
			await a.start();
			a.settings.templateString = 'TYPED NOW';
			vault.file = { ...FILE_018, templateString: 'ON DISK' };
			await a.fileChanged();
			expect(a.settings.templateString).toBe('TYPED NOW');
			expect([a.store.templateConflict, a.finished.templateString]).toEqual([true, 'ON DISK']);
		});

		it('is over when the late file holds the text typed here, and after a reset whatever was read', async () => {
			const { vault, a } = await conflict();
			const onDisk = { ...vault.data, templateString: 'TYPED ON A' };
			vault.file = undefined;
			await a.start();
			vault.file = onDisk;
			await a.fileChanged();
			expect([a.store.templateConflict, a.draft]).toEqual([false, null]);

			a.draft = 'LEFT OVER';
			a.store.resolveTemplate(a.settings, 'mine');
			expect(a.draft).toBeNull();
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

		it('is over when the same text is typed here', async () => {
			const { a } = await conflict();
			await a.edit({ templateString: 'EDITED ON B' });
			expect(a.store.templateConflict).toBe(false);
			expect(a.draft).toBeNull();
		});

		it('the question stays open after Settings was closed, whatever else arrives', async () => {
			const { vault, a, b } = await conflict();
			a.typing = false;
			await b.edit({ templateString: 'EDITED ON B AGAIN' });
			expect(await a.fileChanged()).toEqual({});
			expect(a.store.templateConflict).toBe(true);
			expect(a.settings.templateString).toBe('TYPED ON A');
			expect(a.finished.templateString).toBe('EDITED ON B AGAIN');
			a.store.resolveTemplate(a.settings, 'mine');
			await a.edit({});
			expect(vault.data.templateString).toBe('TYPED ON A');
		});

		it('the question and both texts survive a restart, also with more typed since', async () => {
			const { vault, a } = await conflict();
			await a.edit({ templateString: 'TYPED ON A, MORE' });
			a.typing = false;
			await a.start();
			expect(a.store.templateConflict).toBe(true);
			expect(a.settings.templateString).toBe('TYPED ON A, MORE');
			expect(a.finished.templateString).toBe('EDITED ON B');
			expect(vault.data.templateString).toBe('EDITED ON B');

			a.store.resolveTemplate(a.settings, 'other');
			await a.edit({});
			await a.start();
			expect(a.store.templateConflict).toBe(false);
			expect(a.settings.templateString).toBe('EDITED ON B');
			expect(a.draft).toBeNull();
		});

		it('is over after a restart when the file holds the same text by then', async () => {
			const { vault, a } = await conflict();
			vault.data.templateString = 'TYPED ON A';
			await a.start();
			expect(a.store.templateConflict).toBe(false);
			expect(a.draft).toBeNull();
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

describe('the connection 0.1.8 left in the file', () => {
	const DRIVE = { backendType: 'drive', setupComplete: true, folderPath: '', folderType: '' } as const;

	it('is taken out once this computer moved on, so it cannot come back', async () => {
		const vault = new Vault();
		vault.file = { ...FILE_018 };
		const a = await new Computer(vault).start();
		a.store.confirmConnection(a.settings);
		await a.edit(DRIVE);

		expect(vault.data).not.toHaveProperty('folderPath');
		expect(vault.data).not.toHaveProperty('setupComplete');
		expect(vault.data).toMatchObject({ templateString: FILE_018.templateString, saveTo: 'custom' });
		// The vault under a new id, or on another Mac with the same path.
		expect((await new Computer(vault).start()).settings.setupComplete).toBe(false);
	});

	it('also when it was Google Drive', async () => {
		const vault = new Vault();
		vault.file = { ...FILE_018, ...DRIVE, folderPath: undefined };
		const a = await new Computer(vault).start();
		a.store.confirmConnection(a.settings);
		await a.edit(FOLDER_B);
		expect(vault.data).not.toHaveProperty('backendType');
	});

	it('is tried again when that write did not reach the disk', async () => {
		const vault = new Vault();
		vault.file = { ...FILE_018 };
		const a = await new Computer(vault).start();
		a.store.confirmConnection(a.settings);
		vault.locked = true;
		await a.edit(DRIVE);
		expect(a.saved).toBe(false);
		vault.locked = false;
		await a.edit({});
		expect(vault.data).not.toHaveProperty('folderPath');
	});

	it('is taken out once: what an older version on another computer writes later stays', async () => {
		const vault = new Vault();
		vault.file = { ...FILE_018 };
		const a = await new Computer(vault).start();
		a.store.confirmConnection(a.settings);
		await a.edit(FOLDER_B);
		expect(vault.data).not.toHaveProperty('folderPath');
		Object.assign(vault.data, FOLDER_A);
		await a.edit({ customFolder: 'Diary' });
		expect(vault.data).toMatchObject({ ...FOLDER_A, customFolder: 'Diary' });
	});

	it('stays when it is another computer\'s, or when only the progress changed', async () => {
		const vault = new Vault();
		vault.file = { ...FILE_018 };
		const a = await new Computer(vault).start();
		a.store.confirmConnection(a.settings);
		await a.edit({ lastSyncAt: 9 });
		vault.data.folderPath = '/Users/other/Papersync';
		await a.edit(DRIVE);
		expect(vault.data.folderPath).toBe('/Users/other/Papersync');
	});
});

describe('a file that syncs late', () => {
	it.each([
		['missing', null],
		['damaged', undefined],
	])('an edit made while it is %s does not keep the connection away', async (_name, file) => {
		const vault = new Vault();
		vault.file = { ...FILE_018 };
		const a = await new Computer(vault).start();
		a.store.confirmConnection(a.settings);
		vault.file = file;
		await a.start();

		await a.edit({ customFolder: 'Diary' });
		if (file === null) {
			expect(a.connected).toBe(false);
			expect(a.device).toMatchObject(FOLDER_A);
			await a.fileChanged(); // our own write, reported back
			expect(a.connected).toBe(false);
			vault.file = { ...FILE_018 };
			await a.fileChanged();
		}
		expect(a.connected).toBe(true);
		// The vault's own file, once it is there, has the last word.
		expect(a.settings).toMatchObject({ ...FOLDER_A, customFolder: file === null ? 'Journal' : 'Diary' });
	});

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

	it('a good write that could not be read back is nobody else\'s edit', async () => {
		const vault = new Vault();
		vault.file = { ...FILE_018 };
		const a = await new Computer(vault).start();
		vault.blinkAfterWrite = true;
		await a.edit({ templateString: 'STEP 1' });
		expect(a.saved).toBe(false);
		await a.edit({ templateString: 'STEP 2' });
		expect([a.saved, a.store.templateConflict]).toEqual([true, false]);
		expect(vault.data.templateString).toBe('STEP 2');
	});

	it('and once that is settled, what the other computer switches off and on again stays on', async () => {
		const vault = new Vault();
		vault.file = { ...FILE_018, downloadImages: true };
		const a = await new Computer(vault).start();
		vault.blinkAfterWrite = true;
		await a.edit({ customFolder: 'Diary' });
		await a.edit({});
		expect(a.saved).toBe(true);
		for (const downloadImages of [false, true]) {
			vault.file = { ...vault.data, downloadImages };
			await a.fileChanged();
		}
		expect(vault.data.downloadImages).toBe(true);
		expect(a.settings.downloadImages).toBe(true);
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

	it('installed again, the old connection does not come back by itself', async () => {
		const vault = new Vault();
		const a = new Computer(vault);
		a.device = { ...FOLDER_A, lastSyncTimestamp: '', lastSyncAt: 0 };
		await a.start();
		a.store.startFresh(a.settings);
		await a.edit({ customFolder: 'Diary' });
		expect((await a.start()).settings.setupComplete).toBe(false);
		expect(a.store.origin).toBe('device');
	});

	it('turning the plugin on with a settings file there changes nothing', async () => {
		const vault = new Vault();
		vault.file = { ...FILE_018 };
		const a = await new Computer(vault).start();
		a.store.startFresh(a.settings);
		expect(a.device).toBeNull();
		expect(a.store.origin).toBe('vault');
	});

	it('its own first settings did not "come with the vault"', async () => {
		const a = await new Computer(new Vault()).start();
		await a.edit({ customFolder: 'Diary' });
		expect(a.store.origin).toBe('device');
		expect((await a.start()).store.origin).toBe('device');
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

it('serializes a second save while the first write is pending', async () => {
	const vault = new Vault();
	const computer = await new Computer(vault).start();
	const { settings, store } = computer;
	const write = store['io'].writeFile;
	let release!: () => void;
	const pending = new Promise<void>((resolve) => { release = resolve; });
	let writing!: () => void;
	const started = new Promise<void>((resolve) => { writing = resolve; });
	jest.spyOn(store['io'], 'writeFile').mockImplementationOnce(async (data) => {
		writing();
		await pending;
		return write(data);
	});
	settings.customFolder = 'One';
	const first = store.saveShared(settings, settings);
	await started;
	settings.customFileName = 'Two';
	const second = store.saveShared(settings, settings);
	await new Promise((resolve) => window.setTimeout(resolve, 0));
	release();
	expect((await first).saved).toBe(true);
	expect((await second).saved).toBe(true);
	expect(vault.data).toMatchObject({ customFolder: 'One', customFileName: 'Two' });
});
