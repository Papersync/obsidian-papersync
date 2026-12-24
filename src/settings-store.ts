import { DEFAULT_SETTINGS, migrateSettings } from '@/settings';
import type { PluginSettings } from '@/settings';
import { sanitizeSettings } from '@/settings-validation';
import type { DailyNotesConfig } from '@/utils/daily-notes';
import { logger } from '@/utils/logger';

// Two homes for the settings.
//
// data.json sits in the vault, so a synced vault carries it to every computer. It
// holds what the user chose for their notes: the template, where scans go, photos.
//
// The connection belongs to one computer: a folder path from one Mac means nothing
// on the next, and the sign-in token never travelled at all. It is kept in Obsidian's
// per-vault storage on this device, together with how far this device has synced.
//
// Until 0.1.8 everything was in data.json, and every import rewrote the whole file
// from memory. A computer that kept running put its old template back over the one
// just edited on another.
const DEVICE_KEYS = ['setupComplete', 'backendType', 'folderPath', 'folderType', 'lastSyncTimestamp', 'lastSyncAt'] as const;
const SHARED_KEYS = [
	'settingsVersion',
	'saveTo',
	'customFolder',
	'customFileName',
	'attachmentsFolder',
	'templateString',
	'downloadImages',
	'drivePollInterval',
] as const;

export type DeviceSettings = Pick<PluginSettings, (typeof DEVICE_KEYS)[number]>;
export type SharedSettings = Pick<PluginSettings, (typeof SHARED_KEYS)[number]>;
type Bag = Record<string, unknown>;

export interface SettingsIO {
	/** data.json: null when there is none, anything but an object when it cannot be read. */
	readFile(): Promise<unknown>;
	writeFile(data: Bag): Promise<void>;
	/** Puts an unreadable data.json aside before it is replaced. */
	keepUnreadableFile(): Promise<void>;
	readDevice(): unknown;
	writeDevice(connection: DeviceSettings | null): void;
	dailyNotes(): DailyNotesConfig;
	/** The user has typed in the template editor since Settings opened. */
	isEditingTemplate(): boolean;
}

// Where the connection came from: this computer's own record, a data.json written by
// 0.1.8 or older (maybe on another computer), or nowhere yet.
export type ConnectionOrigin = 'device' | 'vault' | 'none';

function isBag(value: unknown): value is Bag {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pick<K extends keyof PluginSettings>(settings: PluginSettings, keys: readonly K[]): Pick<PluginSettings, K> {
	return Object.fromEntries(keys.map((key) => [key, settings[key]])) as Pick<PluginSettings, K>;
}

export class SettingsStore {
	origin: ConnectionOrigin = 'none';
	// 'missing' and 'unreadable' can both mean that the vault is still syncing.
	file: 'ok' | 'missing' | 'unreadable' = 'missing';
	// data.json was readable at some point, or was written from here.
	hasSeenFile = false;
	// The shared values as last seen on disk. A value that differs from it was changed
	// on this computer; only those are ever written.
	private baseline: Bag = { ...pick(DEFAULT_SETTINGS, SHARED_KEYS) };
	private savedDevice = JSON.stringify(pick(DEFAULT_SETTINGS, DEVICE_KEYS));
	// The template on disk while it conflicts with the one being typed here.
	private otherTemplate: string | null = null;
	// Reading, merging and writing back is one step; steps never overlap.
	private queue: Promise<unknown> = Promise.resolve();

	constructor(private readonly io: SettingsIO) {}

	async load(): Promise<PluginSettings> {
		return this.enqueue(async () => {
			const file = await this.readFile();
			const { data, changed } = this.clean(file ?? {});
			const settings = file ? sanitizeSettings(data) : { ...DEFAULT_SETTINGS };
			this.baseline = { ...pick(settings, SHARED_KEYS) };
			this.otherTemplate = null;
			// Without a readable data.json nothing is known about what the user chose, so
			// the connection waits too: importing now would use the default template.
			if (file) {this.connect(settings, data);}
			if (file && changed) {
				await this.io.writeFile({ ...data, ...this.baseline });
			}
			return settings;
		});
	}

	// Writes this computer's connection when it changed. Synchronous, so it is never
	// half done.
	saveDevice(settings: PluginSettings): void {
		const device = pick(settings, DEVICE_KEYS);
		const json = JSON.stringify(device);
		if (json === this.savedDevice) {return;}
		this.io.writeDevice(device);
		this.savedDevice = json;
		this.origin = 'device';
	}

	// The connection found in data.json works on this computer: make it its own.
	confirmConnection(settings: PluginSettings): void {
		this.io.writeDevice(pick(settings, DEVICE_KEYS));
		this.origin = 'device';
	}

	// The connection found in data.json was made on another computer.
	dropConnection(settings: PluginSettings): void {
		Object.assign(settings, pick(DEFAULT_SETTINGS, DEVICE_KEYS));
		this.savedDevice = JSON.stringify(pick(settings, DEVICE_KEYS));
		this.origin = 'none';
	}

	// Writes the shared values changed on this computer into data.json and leaves
	// everything else in it as it is, including the connection an older version on
	// another computer still reads from there. Returns what changed on disk meanwhile,
	// already applied to `settings`: Obsidian only reports a change that is newer than
	// our own last write, so this is the last chance to see it.
	async saveShared(settings: PluginSettings): Promise<Partial<SharedSettings>> {
		return this.enqueue(async () => {
			if (this.changedHere(settings).length === 0) {return {};}
			const hadFile = this.hasSeenFile;
			let data = await this.readFile();
			if (data === null) {
				if (this.file === 'unreadable') {
					await this.io.keepUnreadableFile();
				} else if (!hadFile && !settings.setupComplete) {
					// No data.json at all: a fresh install. A connection left behind by an
					// earlier one must not come back by itself.
					this.io.writeDevice(null);
				}
				// A file deleted while Obsidian runs is written again in full.
				data = hadFile ? { ...this.baseline } : { settingsVersion: DEFAULT_SETTINGS.settingsVersion };
			}
			return this.mergeAndWrite(settings, this.clean(data).data);
		});
	}

	// Picks up what another computer (or a sync service) changed in data.json. `late`:
	// this is the first time there is a readable file at all, so the vault was still
	// syncing at startup, and the connection that waited for it is in `settings` now.
	// Whatever the user typed meanwhile is kept, like any other edit.
	async mergeFile(settings: PluginSettings): Promise<{ changed: Partial<SharedSettings>; late: boolean }> {
		return this.enqueue(async () => {
			const late = !this.hasSeenFile;
			const file = await this.readFile();
			// Half-written or gone: keep what we have, another change will follow.
			if (file === null) {return { changed: {}, late: false };}
			const { data } = this.clean(file);
			if (late && !settings.setupComplete) {this.connect(settings, data);}
			return { changed: await this.mergeAndWrite(settings, data), late };
		});
	}

	get templateConflict(): boolean {
		return this.otherTemplate !== null;
	}

	// What imports use meanwhile: the template that is saved, not the one in question.
	get heldValues(): Partial<SharedSettings> {
		return this.otherTemplate === null ? {} : { templateString: this.otherTemplate };
	}

	resolveTemplate(settings: PluginSettings, keep: 'mine' | 'other'): void {
		if (keep === 'other' && this.otherTemplate !== null) {
			settings.templateString = this.otherTemplate;
		}
		this.otherTemplate = null;
	}

	private enqueue<T>(step: () => Promise<T>): Promise<T> {
		const run = this.queue.then(step);
		this.queue = run.catch(() => undefined);
		return run;
	}

	private async readFile(): Promise<Bag | null> {
		const data = await this.io.readFile();
		this.file = isBag(data) ? 'ok' : data === null ? 'missing' : 'unreadable';
		this.hasSeenFile ||= this.file === 'ok';
		return isBag(data) ? data : null;
	}

	// This computer's own connection, else the one an older version left in data.json.
	private connect(settings: PluginSettings, data: Bag): void {
		const own = this.readDevice();
		Object.assign(settings, own ?? pick(sanitizeSettings(data), DEVICE_KEYS));
		this.origin = own ? 'device' : settings.setupComplete ? 'vault' : 'none';
		this.savedDevice = JSON.stringify(pick(settings, DEVICE_KEYS));
	}

	private readDevice(): DeviceSettings | null {
		const record = this.io.readDevice();
		return isBag(record) && typeof record.setupComplete === 'boolean'
			? pick(sanitizeSettings(record), DEVICE_KEYS)
			: null;
	}

	// A copy of data.json brought up to date, without what never belongs in it: the
	// test seams, and the sign-in token a pre-release build kept there.
	private clean(file: Bag): { data: Bag; changed: boolean } {
		const data = { ...file };
		delete data.endpointOverrides;
		delete data.companionGraceOverrideMs;
		const hadToken = 'oauthRefreshToken' in data;
		delete data.oauthRefreshToken;
		const versionBefore = data.settingsVersion;
		migrateSettings(data, this.io.dailyNotes());
		return { data, changed: hadToken || versionBefore !== data.settingsVersion };
	}

	private changedHere(settings: PluginSettings): Array<keyof SharedSettings> {
		return SHARED_KEYS.filter((key) =>
			settings[key] !== this.baseline[key] && !(key === 'templateString' && this.templateConflict));
	}

	private async mergeAndWrite(settings: PluginSettings, data: Bag): Promise<Partial<SharedSettings>> {
		const picked = this.pickUp(settings, data);
		const changed = this.changedHere(settings);
		if (changed.length > 0) {
			const mine = pick(settings, changed);
			await this.io.writeFile({ ...data, ...mine });
			this.file = 'ok';
			this.hasSeenFile = true;
			Object.assign(this.baseline, mine);
		}
		return picked;
	}

	private pickUp(settings: PluginSettings, data: Bag): Partial<SharedSettings> {
		const onDisk = sanitizeSettings(data);
		const mine = new Set(this.changedHere(settings));
		const picked: Bag = {};
		for (const key of SHARED_KEYS) {
			const value = onDisk[key];
			if (data[key] !== value) {
				// Not in the file, or not usable (a computer that never changed it, a bad
				// merge): ours stays, and is written back if it is more than the default.
				this.baseline[key] = DEFAULT_SETTINGS[key];
				continue;
			}
			if (value === this.baseline[key]) {continue;}
			this.baseline[key] = value;
			if (key === 'templateString' && value !== settings[key] && this.io.isEditingTemplate()) {
				// Both computers edited it. Neither is thrown away: the user picks one.
				this.otherTemplate = onDisk.templateString;
				logger.info('The template changed on disk while it was edited here');
				continue;
			}
			// Changed here and there: the edit made on this computer is saved.
			if (mine.has(key) || value === settings[key]) {continue;}
			(settings as unknown as Bag)[key] = value;
			picked[key] = value;
		}
		if (this.baseline.templateString === settings.templateString) {
			this.otherTemplate = null;
		}
		return picked;
	}
}
