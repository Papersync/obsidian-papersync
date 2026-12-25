import { Notice, Plugin, requireApiVersion } from 'obsidian';
import { DEFAULT_SETTINGS, PaperSyncSettingTab } from '@/settings';
import type { PluginSettings, RuledSetting } from '@/settings';
import { SettingsStore } from '@/settings-store';
import type { FileResult } from '@/settings-store';
import { setDebugLogging, logger } from '@/utils/logger';
import { errorMessage } from '@/utils/error-message';
import { isExistingDirectory } from '@/utils/fs';
import { STRINGS } from '@/utils/strings';
import { OAuthManager, isAuthSuperseded } from '@/auth/oauth-manager';
import { readSecret, writeSecret } from '@/auth/secret-store';
import { DriveBackend } from '@/sync/drive-backend';
import { FolderBackend } from '@/sync/folder-backend';
import type { SyncBackend } from '@/sync/sync-backend';
import { SyncEngine } from '@/sync/sync-engine';
import type { NoteCreatorConfig } from '@/notes/note-creator';
import { isEmptyTemplate } from '@/notes/template-engine';
import { SyncState } from '@/sync/sync-state';
import type { SyncStateSnapshot } from '@/sync/sync-state';
import { ErrorHandler } from '@/errors/error-handler';

import { GOOGLE_CLIENT_ID, OAUTH_TOKEN_SECRET_ID } from '@/config';
import { getDailyNotesConfig } from '@/utils/daily-notes';
import { readPeriodicDailySettings } from '@/utils/periodic-notes';
import { firstSetupDestination } from '@/notes/scan-destination';
import type { ScanDestination } from '@/notes/scan-destination';
import { createFakeScanOnDrive } from '@/utils/dev-tools';

// Set by esbuild `define` (esbuild.config.mjs): true only for `npm run dev`.
declare const __DEV_MODE__: boolean;

// Keys in Obsidian's storage for this vault on this computer.
const CONNECTION_KEY = 'papersync-connection';
const DRAFT_KEY = 'papersync-template-draft';
const WELCOMED_KEY = 'papersync-welcomed';
const OLD_TOKEN_KEY = 'papersync-old-token';

// \\server\share or //server/share
const NETWORK_PATH = /^[\\/]{2}/;

const SAVE_RETRY_MS = 10_000;
const FILE_CHECKS = 360;

// "Synced" only when nothing is left out.
function doneText({ stuck, waitingForPhoto, pendingCount }: SyncStateSnapshot): string {
	if (stuck.length > 0) {return STRINGS.STATUS_STUCK(stuck.length);}
	const downloads = pendingCount - waitingForPhoto;
	if (downloads > 0) {return STRINGS.STATUS_WAITING(downloads);}
	return waitingForPhoto > 0 ? STRINGS.STATUS_WAITING_FOR_PHOTO(waitingForPhoto) : STRINGS.STATUS_SYNCED;
}

function statusText(snap: SyncStateSnapshot): string {
	if (snap.status === 'error') {return STRINGS.STATUS_ERROR;}
	if (snap.templateEmpty) {return STRINGS.STATUS_TEMPLATE_EMPTY;}
	switch (snap.status) {
		case 'syncing':
			return STRINGS.STATUS_PENDING(snap.pendingCount);
		case 'offline':
			return STRINGS.STATUS_OFFLINE;
		default:
			return doneText(snap);
	}
}

// A read-through view of the committed settings, so the engine always sees the
// latest commit without being handed a new object.
function committedView(read: () => PluginSettings): NoteCreatorConfig {
	return {
		get templateString() { return read().templateString; },
		get saveTo() { return read().saveTo; },
		get customFolder() { return read().customFolder; },
		get customFileName() { return read().customFileName; },
		get attachmentsFolder() { return read().attachmentsFolder; },
		get downloadImages() { return read().downloadImages; },
	};
}

export default class PaperSyncPlugin extends Plugin {
	settings: PluginSettings = DEFAULT_SETTINGS;
	private readonly store = new SettingsStore({
		readFile: () => this.loadData(),
		writeFile: (data) => this.saveData(data),
		keepUnreadableFile: () => this.keepUnreadableFile(),
		readDevice: () => this.app.loadLocalStorage(CONNECTION_KEY) as unknown,
		readDraft: () => this.app.loadLocalStorage(DRAFT_KEY) as unknown,
		writeDraft: (template) => this.app.saveLocalStorage(DRAFT_KEY, template),
		writeDevice: (connection) => this.app.saveLocalStorage(CONNECTION_KEY, connection),
		dailyNotes: () => getDailyNotesConfig(this.app),
		isEditingTemplate: () => this.settingsTab?.isEditingTemplate ?? false,
	});
	private conflictAnnounced = false;
	// The last thing said about the template: a newer one takes its place.
	private templateNotice: Notice | null = null;
	private saveRetry: number | null = null;
	private fileCheck: number | null = null;
	private saveFailed = false;
	oauthManager: OAuthManager | null = null;
	syncEngine: SyncEngine | null = null;
	// What the sync engine reads. Settings edits land in `settings` on every
	// keystroke; the engine sees them only once committed (see commitSettings).
	private committed: PluginSettings = { ...DEFAULT_SETTINGS };
	readonly engineConfig: NoteCreatorConfig = committedView(() => this.committed);
	private driveBackend: DriveBackend | null = null;
	syncState: SyncState = new SyncState('');
	errorHandler: ErrorHandler = new ErrorHandler();
	private statusBarEl: HTMLElement | null = null;
	private settingsTab: PaperSyncSettingTab | null = null;
	private unsubscribeSyncState: (() => void) | null = null;
	private lastStatus: SyncStateSnapshot['status'] | null = null;
	private firstRunTimeout: number | null = null;
	// Set by onunload: a startSync still awaiting must not start an engine (with
	// its watcher, timers and window listeners) for a plugin that is gone.
	private unloaded = false;

	async onload(): Promise<void> {
		if (!this.checkMinObsidianVersion()) {return;}

		await this.loadSettings();
		// Console logging is a development-phase aid, gated to dev builds (no user toggle).
		setDebugLogging(__DEV_MODE__);

		this.settingsTab = new PaperSyncSettingTab(this.app, this);
		this.addSettingTab(this.settingsTab);

		this.statusBarEl = this.addStatusBarItem();

		this.addRibbonIcon('refresh-cw', STRINGS.RIBBON_TOOLTIP, () => {
			void this.forceSyncNow();
		});

		// Command IDs are namespaced by Obsidian as `<plugin-id>:<id>`, so no papersync- prefix here.
		this.addCommand({
			id: 'sync-now',
			name: STRINGS.CMD_SYNC_NOW,
			callback: () => void this.forceSyncNow(),
		});

		this.addCommand({
			id: 'open-settings',
			name: STRINGS.CMD_OPEN_SETTINGS,
			callback: () => { void this.openSettings(); },
		});

		// Build-time constant (esbuild `define`): false in production, so the
		// minifier drops this block and, with it, src/utils/dev-tools.ts.
		/* istanbul ignore if: not in what ships */
		if (__DEV_MODE__) {
			this.addCommand({
				id: 'dev-fake-scan',
				name: 'Add fake scan to Google Drive (development)',
				callback: () => {
					if (!this.oauthManager?.isAuthenticated) {
						new Notice('Connect Google Drive first');
						return;
					}
					void createFakeScanOnDrive(this.oauthManager).then(() => {
						new Notice('Fake scan uploaded, will sync on next poll');
					}).catch((err: unknown) => {
						new Notice(`Failed: ${errorMessage(err)}`);
					});
				},
			});
		}

		// Quitting does not leave the field being typed in, and does not unload plugins.
		this.registerEvent(this.app.workspace.on('quit', (tasks) => tasks.addPromise(this.saveSettings().catch(console.error))));

		void this.initAsync();
		logger.info('Plugin loaded');
	}

	// The user turned the plugin on, as opposed to Obsidian starting with it.
	onUserEnable(): void {
		this.store.startFresh(this.settings);
	}

	onunload(): void {
		this.saveSettings().catch(console.error);
		this.unloaded = true;
		if (this.saveRetry !== null) {
			window.clearTimeout(this.saveRetry);
			this.saveRetry = null;
		}
		if (this.fileCheck !== null) {
			window.clearTimeout(this.fileCheck);
			this.fileCheck = null;
		}
		if (this.firstRunTimeout !== null) {
			window.clearTimeout(this.firstRunTimeout);
			this.firstRunTimeout = null;
		}
		this.stopSync();
		this.unsubscribeSyncState?.();
		this.oauthManager?.cleanup();
		logger.info('Plugin unloaded');
	}

	private checkMinObsidianVersion(): boolean {
		const MIN_VERSION = '1.13.4';
		// Next to the manifest's minAppVersion. requireApiVersion is exported by the
		// obsidian module; it is not a window global, so a window lookup never ran it.
		if (!requireApiVersion(MIN_VERSION)) {
			new Notice(STRINGS.NOTICE_OBSIDIAN_VERSION, 0);
			logger.error(`Obsidian version too old — requires ${MIN_VERSION}+`);
			return false;
		}
		return true;
	}

	async loadSettings(): Promise<void> {
		this.settings = await this.store.load();
		this.commitSettings();
	}

	// Hand the current settings to the sync engine. Called for finished edits only
	// (a field left or Enter pressed, a toggle, Settings closing, sync starting),
	// never per keystroke: a sync that lands mid-typing would otherwise file a
	// note with a half-typed template or into a half-typed folder, then mark the
	// scan synced for good.
	commitSettings(): void {
		const savedPhotos = this.committed.downloadImages;
		Object.assign(this.committed, this.settings, this.store.heldValues);
		this.driveBackend?.reschedule();
		this.checkTemplate();
		// Nothing waits for its photo any more: the text goes in now, not at the next look.
		if (savedPhotos && !this.committed.downloadImages) {void this.syncEngine?.forceSyncNow({ quiet: true });}
	}

	/** What is being typed cannot be used: back to the last finished value. */
	undoEdit(key: RuledSetting): void {
		Object.assign(this.settings, { [key]: this.committed[key] });
	}

	/** Of the template imports use: a field that was just cleared is not finished yet. */
	get isTemplateEmpty(): boolean {
		return isEmptyTemplate(this.committed.templateString);
	}

	private checkTemplate(): void {
		this.syncEngine?.checkTemplate();
		this.settingsTab?.updateTemplateState();
	}

	private readonly onTemplateEmpty = (empty: boolean): void => {
		this.templateNotice?.hide();
		this.templateNotice = null;
		if (!empty) {return;}
		this.templateNotice = new Notice(STRINGS.NOTICE_TEMPLATE_EMPTY, 10_000);
		this.templateNotice.containerEl.addEventListener('click', () => {
			void this.openSettings().then(() => this.settingsTab?.scrollToEmptyTemplate());
		});
	};

	// A finished edit: used from the next scan on, and shared with the vault. Another
	// computer uses what arrives there at once, so half-typed text must never be saved.
	async saveSettings(): Promise<void> {
		this.commitSettings();
		this.store.saveDevice(this.settings);
		this.afterFile(await this.store.saveShared(this.settings, this.committed));
	}

	// Obsidian calls this when data.json changed on disk: another computer's edit
	// arrived with the vault. It repaints the settings tab itself afterwards.
	async onExternalSettingsChange(): Promise<void> {
		this.afterFile(await this.store.mergeFile(this.settings, this.committed));
	}

	private afterFile({ changed, connected, saved }: FileResult): void {
		if (this.unloaded) {return;}
		this.announceConflict();
		this.checkTemplate();
		if (saved) {
			this.saveFailed = false;
		} else {
			this.retrySave();
		}
		if (Object.keys(changed).length > 0) {
			logger.info(`Settings changed on another computer: ${Object.keys(changed).join(', ')}`);
			// Reset on another computer leaves the destination open. The one Settings shows
			// is the one to use, at once: sync may be running.
			if (this.settings.saveTo === '' && this.syncEngine) {
				Object.assign(this.settings, this.scanDestination());
				this.saveSettings().catch(console.error);
			}
			this.driveBackend?.reschedule();
			this.settingsTab?.update();
		}
		// The settings file only became readable now: start as if it had been there from
		// the beginning.
		if (connected && !this.syncEngine) {
			logger.info('The settings file arrived');
			this.restoreConnection();
			this.settingsTab?.update();
		}
	}

	private announceConflict(): void {
		if (this.store.templateConflict && !this.conflictAnnounced) {
			// Not for good: it would cover the choice itself. The row in Settings stays.
			this.templateNotice?.hide();
			this.templateNotice = new Notice(STRINGS.NOTICE_TEMPLATE_CONFLICT, 10_000);
			this.settingsTab?.showTemplateConflict();
		}
		this.conflictAnnounced = this.store.templateConflict;
	}

	// The edit is in use and still unsaved: say it once, and go on trying.
	private retrySave(): void {
		if (this.saveRetry !== null) {return;}
		if (!this.saveFailed) {
			new Notice(STRINGS.NOTICE_SETTINGS_UNSAVED, 10_000);
		}
		this.saveFailed = true;
		this.saveRetry = window.setTimeout(() => {
			this.saveRetry = null;
			this.store.saveShared(this.settings, this.committed).then((result) => this.afterFile(result)).catch(console.error);
		}, SAVE_RETRY_MS);
	}

	private async keepUnreadableFile(): Promise<void> {
		const { adapter } = this.app.vault;
		const from = `${this.manifest.dir ?? ''}/data.json`;
		const to = `${this.manifest.dir ?? ''}/data.unreadable-${Date.now()}.json`;
		await adapter.copy(from, to);
		new Notice(STRINGS.NOTICE_SETTINGS_KEPT(to), 0);
	}

	get hasTemplateConflict(): boolean {
		return this.store.templateConflict;
	}

	// Reset: the new settings replace everything, an open question about the template
	// included.
	async replaceSettings(settings: PluginSettings, forgetConnection = false): Promise<void> {
		this.store.resolveTemplate(this.settings, 'mine');
		Object.assign(this.settings, settings);
		if (forgetConnection) {this.store.forget(settings);}
		await this.saveSettings();
	}

	async resolveTemplateConflict(keep: 'mine' | 'other'): Promise<void> {
		this.store.resolveTemplate(this.settings, keep);
		await this.saveSettings();
	}

	// This computer's connection is held back until the settings file can be read.
	get isWaitingForSettings(): boolean {
		return this.store.isWaitingForFile;
	}

	// The vault was set up on another computer, but this one was never connected.
	get isNewComputer(): boolean {
		return (this.store.origin === 'vault' || this.store.origin === 'none') && this.settings.saveTo !== '';
	}

	private async initAsync(): Promise<void> {
		// The endpoints supplier is resolved at call time: OAuthManager is built at
		// plugin load, before the E2E seam (settings.endpointOverrides) can be written.
		this.oauthManager = new OAuthManager(this, GOOGLE_CLIENT_ID, () => this.settings.endpointOverrides);
		this.oauthManager.setOnTokenChange((token) => {
			// The refresh token lives in Obsidian's secret storage, never data.json. An empty
			// string (disconnect, or refused by Google) clears it — the public SecretStorage API has no
			// deleteSecret.
			const ok = this.storeToken(token);
			// A non-empty token that secret storage rejected means Drive works this session
			// but won't survive a restart. Tell the user to reconnect — never fall back to
			// data.json. A failed CLEAR (empty token) is log-only: the in-memory copy is
			// already gone, and the next start clears the stored one.
			if (!ok && token) {
				new Notice(STRINGS.NOTICE_SECRET_STORAGE_UNAVAILABLE, 0);
			}
		});

		if (this.hasOldToken) {this.storeToken('');}
		if (this.store.file === 'unreadable') {
			new Notice(STRINGS.NOTICE_SETTINGS_UNREADABLE, 0);
		}
		this.restoreConnection();
		this.awaitSettingsFile(FILE_CHECKS);
	}

	// A refused write leaves the token before it in the storage, and Google still accepts that
	// one: it is never used again, and cleared at the next start.
	private storeToken(token: string): boolean {
		const ok = writeSecret(this.app, OAUTH_TOKEN_SECRET_ID, token);
		this.app.saveLocalStorage(OLD_TOKEN_KEY, ok ? null : true);
		return ok;
	}

	private get hasOldToken(): boolean {
		return this.app.loadLocalStorage(OLD_TOKEN_KEY) === true;
	}

	// Obsidian reports a file that changed, not one that was locked and no longer is, nor
	// one that arrives with an older date. So while the connection waits for the settings
	// file, it is looked for, for an hour at most. Any later save or change finds it too.
	private awaitSettingsFile(checks: number): void {
		if (this.unloaded || checks === 0 || !this.store.isWaitingForFile) {return;}
		this.fileCheck = window.setTimeout(() => {
			this.fileCheck = null;
			this.onExternalSettingsChange()
				.catch(console.error)
				.finally(() => this.awaitSettingsFile(checks - 1));
		}, SAVE_RETRY_MS);
	}

	// Resumes this computer's connection, or opens Settings to make one.
	private restoreConnection(): void {
		let signedInBefore = false;
		if (this.settings.backendType === 'drive') {
			const token = this.hasOldToken ? null : readSecret(this.app, OAUTH_TOKEN_SECRET_ID);
			signedInBefore = token !== null;
			if (token) {
				this.oauthManager?.restoreFromToken(token);
			}
		}
		if (this.store.origin === 'vault') {
			this.checkInheritedConnection(signedInBefore);
		}

		if (!this.settings.setupComplete) {
			this.syncState.setStatus('idle');
			if (this.shouldOpenSettings()) {
				logger.info('First run detected, opening settings');
				this.firstRunTimeout = window.setTimeout(() => {
					this.firstRunTimeout = null;
					void this.openSettings();
				}, 500);
			}
			return;
		}

		if (this.settings.backendType === 'none' || (this.settings.backendType === 'drive' && !this.oauthManager?.isAuthenticated)) {
			this.syncState.setStatus('error');
		}

		// Obsidian knows the vault's notes and their properties from here on. Earlier, a
		// note that exists looks missing, and every scan looks new.
		this.app.workspace.onLayoutReady(() => {
			if (!this.unloaded) {void this.startSync();}
		});
	}

	// data.json still holds a connection from 0.1.8 or older. It is this computer's when
	// it works here, and then nothing is asked. A Drive sign-in this computer never had
	// was made on another one (a lost one leaves an empty entry behind). A folder that is
	// not there may be on a drive that is unplugged, so it stays and is watched, but is
	// not saved as ours yet.
	private checkInheritedConnection(signedInBefore: boolean): void {
		const { backendType, folderPath } = this.settings;
		if (backendType === 'folder' && NETWORK_PATH.test(folderPath)) {
			// Not opened before it is picked on this computer.
			logger.info('The network folder in the vault was chosen on another computer');
			this.store.dropConnection(this.settings);
		} else if (backendType === 'drive' && !signedInBefore) {
			logger.info('The Google Drive connection in the vault was made on another computer');
			this.store.dropConnection(this.settings);
		} else if (backendType !== 'folder' || isExistingDirectory(folderPath)) {
			// Older versions moved the saved Drive progress past a scan they could not
			// read, for good. Listing everything once finds those again. It is only a
			// listing: scans that a note has are not downloaded.
			this.settings.lastSyncTimestamp = '';
			this.store.confirmConnection(this.settings);
		}
	}

	// A fresh install always. A computer that only shares the vault once: not everyone
	// wants scans imported on both.
	private shouldOpenSettings(): boolean {
		if (this.store.file === 'unreadable') {return false;}
		if (!this.isNewComputer) {return true;}
		if (this.app.loadLocalStorage(WELCOMED_KEY)) {return false;}
		this.app.saveLocalStorage(WELCOMED_KEY, true);
		return true;
	}

	// Where scans go: the saved choice, or, until there is one, the best guess.
	// Periodic Notes' daily folder and format when it is on (copied once, never
	// followed); else the daily note when core Daily notes is on; else the Papersync
	// defaults. Settings shows the guess before any storage is connected, so the
	// user sees it, and can change it, before the first import.
	scanDestination(): ScanDestination {
		const { saveTo, customFolder, customFileName } = this.settings;
		return saveTo
			? { saveTo, customFolder, customFileName }
			: firstSetupDestination(getDailyNotesConfig(this.app), readPeriodicDailySettings(this.app));
	}

	// Saves the guess once sync starts (first setup, and after Reset settings).
	async resolveScanDestination(): Promise<void> {
		if (this.settings.saveTo) {return;}
		// A guess must not replace a choice that another computer made and that only
		// just arrived.
		await this.onExternalSettingsChange();
		if (this.settings.saveTo) {return;}

		const dest = this.scanDestination();
		Object.assign(this.settings, dest);
		await this.saveSettings();
		logger.info(`Scan destination resolved to ${dest.saveTo} ("${dest.customFolder}" / "${dest.customFileName}")`);
	}

	// Stops the engine and forgets it, so Sync now (ribbon, command) cannot run a
	// stopped engine against a source that was just disconnected.
	stopSync(): void {
		this.syncEngine?.stop();
		this.syncEngine = null;
		this.driveBackend = null;
	}

	// Signs in to Google and switches sync to Drive. Settings change only once the
	// sign-in succeeded, so a cancelled or failed one (rethrown for the caller to
	// show) leaves the previous storage exactly as it was, still syncing. Resolves
	// 'superseded' when Connect was pressed again: the newer sign-in owns the
	// outcome.
	async connectGoogle(): Promise<'connected' | 'superseded'> {
		try {
			await this.oauthManager?.startAuthFlow();
		} catch (err) {
			if (isAuthSuperseded(err)) {return 'superseded';}
			throw err;
		}
		this.detachSync();
		this.settings.backendType = 'drive';
		this.settings.setupComplete = true;
		// The cursor belongs to whatever was synced before (another account, or one
		// signed out long ago): start over. Already imported scans are marked synced
		// on Drive and in their notes, so nothing imports twice.
		this.settings.lastSyncTimestamp = '';
		await this.saveSettings();
		await this.startSync();
		return 'connected';
	}

	// The connected Google account's address, for Settings (null: not known).
	async googleAccountEmail(): Promise<string | null> {
		return await this.driveBackend?.accountEmail() ?? null;
	}

	async disconnectGoogle(): Promise<void> {
		this.detachSync();
		this.oauthManager?.disconnect();
		this.settings.backendType = 'none';
		this.settings.setupComplete = false;
		// The next account starts from its oldest scan (see connectGoogle).
		this.settings.lastSyncTimestamp = '';
		await this.saveSettings();
	}

	// Stops sync and stops listening to its state, so a batch the old engine was
	// still finishing cannot write its cursor back into the settings.
	detachSync(): void {
		this.stopSync();
		this.unsubscribeSyncState?.();
		this.unsubscribeSyncState = null;
	}

	async startSync(): Promise<void> {
		this.detachSync();

		await this.resolveScanDestination();
		if (this.unloaded) {
			logger.info('Plugin unloaded while sync was starting; not starting it');
			return;
		}
		// Another start may have finished meanwhile: only one engine ever runs.
		this.detachSync();

		logger.info(`startSync — backendType: ${this.settings.backendType}, setupComplete: ${String(this.settings.setupComplete)}, oauthAuthenticated: ${String(this.oauthManager?.isAuthenticated)}`);

		// Create shared sync state
		this.syncState = new SyncState(this.settings.lastSyncTimestamp);

		// Subscribe to state changes — single listener drives status bar + settings tab + persistence
		this.unsubscribeSyncState = this.syncState.subscribe((snap) => {
			this.onSyncStateChanged(snap);
		});

		// The engine reads committed settings through engineConfig on every scan, so
		// a finished edit in Settings applies to the next scan without restarting
		// sync (a copy taken here used to hold the old values until restart).
		this.driveBackend = null;
		this.commitSettings();

		if (this.settings.backendType === 'drive' && this.oauthManager?.isAuthenticated) {
			// Same call-time supplier as OAuthManager gets in initAsync, so the token and
			// Drive legs of a sync can never resolve against two different snapshots of
			// the endpoint seam.
			const backend = new DriveBackend(this.oauthManager, () => this.committed.drivePollInterval, this.settings.lastSyncTimestamp, () => this.settings.endpointOverrides);
			this.driveBackend = backend;
			this.startEngine(this.newEngine(backend));
			logger.info('Drive sync started');
		} else if (this.settings.backendType === 'folder' && this.settings.folderPath) {
			const backend = new FolderBackend(this.settings.folderPath);
			this.startEngine(this.newEngine(backend));
			logger.info('Folder sync started');
		} else {
			logger.info('No backend configured or authenticated — sync not started');
			// startSync replaced this.syncState above, so any error status set before this
			// call was lost. Set it on the LIVE instance so the UI reflects the misconfig
			// instead of silently showing "synced".
			this.syncState.setStatus('error');
		}
	}

	// Call-time read so a late E2E write still applies to a running engine.
	private readonly graceOverride = (): unknown => this.settings.companionGraceOverrideMs;

	private newEngine(backend: SyncBackend): SyncEngine {
		return new SyncEngine(backend, this.app, this.engineConfig, this.errorHandler, this.syncState, this.graceOverride, this.onTemplateEmpty);
	}

	// A fresh engine runs on a fresh state that has not notified anyone yet. Left
	// alone, the status bar keeps whatever the previous engine last said (typically
	// "Papersync: error" after a missing folder is picked again) and the
	// transition gate swallows this engine's first error Notice. Re-open the gate
	// before starting, then paint the new state's current snapshot.
	private startEngine(engine: SyncEngine): void {
		this.syncEngine = engine;
		this.lastStatus = null;
		engine.start();
		this.onSyncStateChanged(this.syncState.snapshot);
	}

	private onSyncStateChanged(snap: SyncStateSnapshot): void {
		this.statusBarEl?.setText(statusText(snap));

		const enteringError = snap.status === 'error' && this.lastStatus !== 'error';
		this.lastStatus = snap.status;

		// Surface a single Notice with the real reason when sync first enters the error
		// state, so a background failure is never silent. Gated on the transition.
		if (enteringError && !this.syncState.errorAlreadyShown) {
			new Notice(snap.lastError ?? STRINGS.NOTICE_SYNC_ERROR, 10000);
		}
		// Record the wall-clock time a sync cycle last completed (distinct from the
		// sync cursor, which is the newest scan's timestamp). Driven by the state's
		// completion stamp rather than a status transition: a "Sync now" that found
		// nothing new keeps status at 'synced', but the stamp still advances.
		const justSynced = snap.lastSyncCompletedAt > this.settings.lastSyncAt;
		if (justSynced) {
			this.settings.lastSyncAt = snap.lastSyncCompletedAt;
		}

		// Update settings tab after lastSyncAt so the connection row shows the fresh time.
		this.settingsTab?.updateSyncState();

		// Persist sync cursor + last-sync time.
		let needsSave = justSynced;
		if (snap.lastSyncTimestamp !== this.settings.lastSyncTimestamp) {
			this.settings.lastSyncTimestamp = snap.lastSyncTimestamp;
			needsSave = true;
		}
		// This computer's own progress. data.json is not touched: writing it after every
		// import used to undo edits made on another computer.
		if (needsSave) {
			this.store.saveDevice(this.settings);
		}
	}

	private async forceSyncNow(): Promise<void> {
		if (this.syncEngine) {
			await this.syncEngine.forceSyncNow();
		} else {
			new Notice('Papersync is not configured. Open settings to set up sync');
		}
	}

	private async openSettings(): Promise<void> {
		if ('setting' in this.app) {
			// On Obsidian 1.13+ the settings UI lives in its own window and open()
			// resolves only once that window exists; calling openTabById in the same
			// tick races the window creation and can leave Settings open with NO tab
			// selected (empty pane). Await both — on older versions they return void
			// and the awaits are no-ops.
			const setting = this.app.setting as { open(): void | Promise<void>; openTabById(id: string): void | Promise<void> } | undefined;
			await setting?.open();
			await setting?.openTabById(this.manifest.id);
		}
	}
}
