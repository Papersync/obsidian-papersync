import { DEFAULT_SETTINGS, migrateSettings } from '@/settings';
import type { PluginSettings } from '@/settings';
import { sanitizeSettings } from '@/settings-validation';
import type { DailyNotesConfig } from '@/utils/daily-notes';
import { errorMessage } from '@/utils/error-message';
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
	/** The template typed on this computer while the user has not chosen between two. */
	readDraft(): unknown;
	writeDraft(template: string | null): void;
	dailyNotes(): DailyNotesConfig;
	/** The user has typed in the template editor since Settings opened. */
	isEditingTemplate(): boolean;
}

/** What a look at data.json did. */
export interface FileResult {
	/** Values another computer changed, already applied. */
	changed: Partial<SharedSettings>;
	/** This computer's connection had to wait for a readable file and is in the settings now. */
	connected: boolean;
	/** False: what was changed here did not reach the disk. It stays unsaved and is tried again. */
	saved: boolean;
}

// Where the connection came from: this computer's own record, a data.json written by
// 0.1.8 or older (maybe on another computer), a data.json that says it was disconnected,
// or nowhere yet.
export type ConnectionOrigin = 'device' | 'vault' | 'disconnected' | 'none';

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
	private lastWritten = '';
	// What cannot be read may be our own half of a write: not worth keeping.
	private writeFailed = false;
	private savedDevice = JSON.stringify(pick(DEFAULT_SETTINGS, DEVICE_KEYS));
	// The template on disk while it conflicts with the one being typed here.
	private otherTemplate: string | null = null;
	// The connection waits for a readable data.json: importing without it would use the
	// default template.
	private waitingForFile = true;
	// After a full reset: the next write replaces every shared value, whatever is on disk.
	private startOver = false;
	// The connection an older version left in data.json, once this computer gave it up.
	private abandoned: Pick<PluginSettings, 'backendType' | 'folderPath'> | null = null;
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
			if (file) {
				this.connect(settings, data);
				this.reopenQuestion(settings);
			}
			if (file && changed) {
				await this.io.writeFile({ ...data, ...this.baseline });
			}
			return settings;
		});
	}

	// The user enabled the plugin and there is no data.json: a fresh install, on a
	// computer that is not waiting for a vault. A connection left behind by an earlier
	// install must not come back by itself.
	startFresh(settings: PluginSettings): void {
		if (this.file !== 'missing') {return;}
		this.waitingForFile = false;
		this.confirmConnection(settings);
	}

	// Full reset while the connection still waits for the settings file: neither the
	// connection nor the old settings may come back with it.
	forget(settings: PluginSettings): void {
		if (!this.waitingForFile) {return;}
		this.waitingForFile = false;
		this.startOver = true;
		this.confirmConnection(settings);
	}

	// Writes this computer's connection when it changed. Synchronous, so it is never
	// half done.
	saveDevice(settings: PluginSettings): void {
		const device = pick(settings, DEVICE_KEYS);
		const json = JSON.stringify(device);
		if (json === this.savedDevice) {return;}
		const before = JSON.parse(this.savedDevice) as DeviceSettings;
		if (this.origin === 'device' && before.setupComplete
			&& (before.backendType !== device.backendType || before.folderPath !== device.folderPath)) {
			this.abandoned = { backendType: before.backendType, folderPath: before.folderPath };
		}
		this.confirmConnection(settings);
		this.waitingForFile = false;
	}

	// The connection found in data.json works on this computer: make it its own.
	confirmConnection(settings: PluginSettings): void {
		const device = pick(settings, DEVICE_KEYS);
		this.io.writeDevice(device);
		this.savedDevice = JSON.stringify(device);
		this.origin = 'device';
	}

	// The connection found in data.json was made on another computer.
	dropConnection(settings: PluginSettings): void {
		Object.assign(settings, pick(DEFAULT_SETTINGS, DEVICE_KEYS));
		this.savedDevice = JSON.stringify(pick(settings, DEVICE_KEYS));
		this.origin = 'none';
	}

	// `settings` is what the fields in Settings show, half-typed text included.
	// `finished` holds finished edits only: it is what imports use, and nothing else is
	// ever written. Both are updated in place with what changed on disk meanwhile.
	//
	// Writes the shared values changed on this computer into data.json and leaves
	// everything else in it as it is, including the connection an older version on
	// another computer still reads from there. Obsidian only reports a change that is
	// newer than our own last write, so this is the last chance to see one.
	async saveShared(settings: PluginSettings, finished: PluginSettings): Promise<FileResult> {
		return this.enqueue(async () => {
			this.keepDraft(settings);
			if (!this.isUnsaved(finished) && this.abandoned === null) {
				return { changed: {}, connected: false, saved: true };
			}
			let data = await this.readFileWithDraft(settings);
			let connected = false;
			if (data === null) {
				if (this.file === 'unreadable' && !this.writeFailed) {
					try {
						await this.io.keepUnreadableFile();
					} catch (err) {
						// Locked rather than damaged: nothing is written over it.
						logger.warn(`Could not put the settings file aside: ${errorMessage(err)}`);
						return { changed: {}, connected: false, saved: false };
					}
				} else if (this.file === 'missing' && !this.hasSeenFile && this.readDevice() === null) {
					// The first settings of this vault are made here, so nothing "came with
					// the vault" later on.
					this.confirmConnection(settings);
				}
				// A file that broke or was deleted while Obsidian runs is written in full.
				data = this.hasSeenFile ? { ...this.baseline } : { settingsVersion: DEFAULT_SETTINGS.settingsVersion };
				if (this.file === 'unreadable') {connected = this.connectIfWaiting(settings, data);}
			} else {
				connected = this.connectToFile(settings, data, this.clean(data).data);
			}
			return { ...await this.mergeAndWrite(settings, finished, this.clean(data).data), connected };
		});
	}

	// Picks up what another computer (or a sync service) changed in data.json.
	async mergeFile(settings: PluginSettings, finished: PluginSettings): Promise<FileResult> {
		return this.enqueue(async () => {
			const file = await this.readFileWithDraft(settings);
			// Half-written or gone: keep what we have, another change will follow.
			if (file === null) {return { changed: {}, connected: false, saved: !this.isUnsaved(finished) };}
			const { data } = this.clean(file);
			const connected = this.connectToFile(settings, file, data);
			return { ...await this.mergeAndWrite(settings, finished, data), connected };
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
		this.closeQuestion();
	}

	// Two templates and no choice yet: both are kept, one on disk and one on this
	// computer, whether Settings is open or not and across restarts.
	private openQuestion(settings: PluginSettings, other: string): void {
		this.otherTemplate = other;
		this.io.writeDraft(settings.templateString);
	}

	// The text typed here goes on changing while the question is open. Once both are the
	// same there is nothing left to choose.
	private keepDraft(settings: PluginSettings): void {
		if (this.otherTemplate === null) {return;}
		if (this.baseline.templateString === settings.templateString) {
			this.closeQuestion();
		} else {
			this.io.writeDraft(settings.templateString);
		}
	}

	private closeQuestion(): void {
		this.otherTemplate = null;
		this.io.writeDraft(null);
	}

	private reopenQuestion(settings: PluginSettings): void {
		const draft = this.io.readDraft();
		if (typeof draft !== 'string') {return;}
		if (draft === settings.templateString) {
			this.closeQuestion();
			return;
		}
		this.otherTemplate = settings.templateString;
		settings.templateString = draft;
	}

	private enqueue<T>(step: () => Promise<T>): Promise<T> {
		const run = this.queue.then(step);
		this.queue = run.catch(() => undefined);
		return run;
	}

	// The first time the file can be read after the start, a text that was kept for an open
	// question goes back into the editor, and the question with it.
	private async readFileWithDraft(settings: PluginSettings): Promise<Bag | null> {
		const isFirst = !this.hasSeenFile;
		const file = await this.readFile();
		const draft = this.io.readDraft();
		if (isFirst && file && typeof draft === 'string' && settings.templateString === this.baseline.templateString) {
			const { templateString } = sanitizeSettings(this.clean(file).data);
			if (draft === templateString) {
				this.closeQuestion();
			} else {
				settings.templateString = draft;
				this.otherTemplate = templateString;
			}
		}
		return file;
	}

	private async readFile(): Promise<Bag | null> {
		const data = await this.io.readFile();
		this.file = isBag(data) ? 'ok' : data === null ? 'missing' : 'unreadable';
		this.hasSeenFile ||= this.file === 'ok';
		return isBag(data) ? data : null;
	}

	/** This computer has a connection, or may have one, and no settings file to go with it. */
	get isWaitingForFile(): boolean {
		return this.waitingForFile && (this.file === 'unreadable' || this.readDevice() !== null);
	}

	// Our own first write can be read back here; that is not the file the connection
	// waits for.
	private connectToFile(settings: PluginSettings, file: Bag, data: Bag): boolean {
		return JSON.stringify(file) !== this.lastWritten && this.connectIfWaiting(settings, data);
	}

	private connectIfWaiting(settings: PluginSettings, data: Bag): boolean {
		if (!this.waitingForFile || settings.setupComplete) {return false;}
		this.connect(settings, data);
		return settings.setupComplete;
	}

	// This computer's own connection, else the one an older version left in data.json.
	private connect(settings: PluginSettings, data: Bag): void {
		this.waitingForFile = false;
		const own = this.readDevice();
		Object.assign(settings, own ?? pick(sanitizeSettings(data), DEVICE_KEYS));
		this.origin = own ? 'device' : settings.setupComplete ? 'vault' : data.setupComplete === false ? 'disconnected' : 'none';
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

	private isUnsaved(finished: PluginSettings): boolean {
		return this.startOver || this.changedHere(finished).length > 0;
	}

	private changedHere(finished: PluginSettings): Array<keyof SharedSettings> {
		return SHARED_KEYS.filter((key) => finished[key] !== this.baseline[key]);
	}

	private async mergeAndWrite(settings: PluginSettings, finished: PluginSettings, data: Bag): Promise<Pick<FileResult, 'changed' | 'saved'>> {
		// Our own last write, although it could not be read back then: nobody else's edit.
		if (this.writeFailed && JSON.stringify(data) === this.lastWritten) {
			this.baseline = pick(sanitizeSettings(data), SHARED_KEYS);
			this.writeFailed = false;
		}
		const changed = this.startOver ? {} : this.pickUp(settings, finished, data);
		const mine = pick(finished, this.startOver ? SHARED_KEYS : this.changedHere(finished));
		const next: Bag = { ...data, ...mine };
		const { abandoned } = this;
		// This computer moved on from the connection the file still lists. Left there, it
		// would come back by itself wherever this computer's own record is missing.
		if (abandoned && next.backendType === abandoned.backendType && (next.folderPath ?? '') === abandoned.folderPath) {
			for (const key of DEVICE_KEYS) {delete next[key];}
		}
		if (JSON.stringify(next) === JSON.stringify(data)) {
			this.abandoned = null;
			this.startOver = false;
			return { changed, saved: true };
		}
		this.lastWritten = JSON.stringify(next);
		await this.io.writeFile(next);
		// Obsidian does not say when a write failed (a locked file, a full disk). Only
		// what is read back counts as saved.
		const saved = JSON.stringify(await this.readFile()) === this.lastWritten;
		this.writeFailed = !saved;
		if (saved) {
			Object.assign(this.baseline, mine);
			this.abandoned = null;
			this.startOver = false;
		}
		return { changed, saved };
	}

	private pickUp(settings: PluginSettings, finished: PluginSettings, data: Bag): Partial<SharedSettings> {
		const onDisk = sanitizeSettings(data);
		const changed: Bag = {};
		const set = (target: PluginSettings, key: keyof SharedSettings, value: unknown): void => {
			(target as unknown as Bag)[key] = value;
		};
		for (const key of SHARED_KEYS) {
			const value = onDisk[key];
			const before = this.baseline[key];
			if (data[key] !== value) {
				// Not in the file, or not usable (a computer that never changed it, a bad
				// merge): ours stays, and is written back if it is more than the default.
				this.baseline[key] = DEFAULT_SETTINGS[key];
				continue;
			}
			if (value === before) {continue;}
			this.baseline[key] = value;
			const editedHere = settings[key] !== before;
			if (key === 'templateString' && value !== settings[key]
				&& (this.otherTemplate !== null || editedHere || this.io.isEditingTemplate())) {
				// Both computers edited it. Neither is thrown away: the user picks one.
				this.openQuestion(settings, onDisk.templateString);
				set(finished, key, value);
				logger.info('The template changed on disk while it was edited here');
				continue;
			}
			// Changed here and there: the edit made on this computer wins, and is saved
			// once it is finished. Until then imports use the finished one from there.
			if (finished[key] === before) {set(finished, key, value);}
			if (editedHere || value === settings[key]) {continue;}
			set(settings, key, value);
			changed[key] = value;
		}
		this.keepDraft(settings);
		return changed;
	}
}
