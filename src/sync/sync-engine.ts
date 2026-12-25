import { App, Notice } from 'obsidian';
import type { TFile } from 'obsidian';
import type { ScanListing, SyncBackend, ScanReference } from '@/sync/sync-backend';
import { NoteCreator } from '@/notes/note-creator';
import type { NoteCreatorConfig } from '@/notes/note-creator';
import type { SyncError, SyncErrorType } from '@/errors/sync-error';
import { StuckScans, isForGood } from '@/sync/stuck-scans';
import { createSyncError } from '@/errors/sync-error';
import { ErrorHandler, isSyncError, stateMessageFor } from '@/errors/error-handler';
import { SyncState } from '@/sync/sync-state';
import { isOnline } from '@/utils/platform';
import { errorMessage } from '@/utils/error-message';
import { logger } from '@/utils/logger';
import { STRINGS } from '@/utils/strings';
import { showScansAdded } from '@/ui/added-notice';

import { isEmptyTemplate } from '@/notes/template-engine';
import { importedScans } from '@/notes/scan-records';
import { retryPause } from '@/sync/retry-schedule';
import { checkScanName } from '@/sync/scan-name';
import { PhotoWait } from '@/sync/photo-wait';
import type { GraceOverrideSupplier } from '@/sync/photo-wait';

const BATCH_SIZE = 10;
const CONNECTION_ERRORS = new Set<SyncErrorType>(['network_timeout', 'rate_limit', 'token_expired', 'token_revoked']);
function connectionFailed(error: SyncError): boolean {
	return CONNECTION_ERRORS.has(error.type) || (error.type === 'drive_error' && error.retriable);
}
// Failures that clear once the file or the network comes through: they count as
// "waiting for download".
const NETWORK_WAIT_ERRORS = new Set<SyncErrorType>(['icloud_offloaded', 'network_timeout']);
// A background Drive poll that fails with a network or server error this many
// times in a row shows the error; a lost sign-in or permission shows at once.
export const POLL_FAILURES_SHOWN = 3;
// A file that is still in the cloud is waited for up to half a minute. After this many
// in a row that did not come, the rest of them wait for the next pass, which begins with
// the ones not tried yet: a few that never come cannot keep the others from being tried.
const MISSED_DOWNLOADS_PER_PASS = 3;

// Which scans the user was told about because their photo is late, in Obsidian's storage
// for this vault on this computer: a restart does not say it again.
const TOLD_KEY = 'papersync-photo-told';

// How long after writing a scan its note is looked at once more. Longer than a plugin needs
// to start on a new note; one that is at work then is waited for.
export const LOOK_AFTER_MS = 10_000;

// While the template is empty and scans wait for it, the user hears about it once a day.
// Looked at every hour: a timer for a whole day would not count the hours asleep.
const REMIND_AFTER_MS = 24 * 60 * 60_000;
const REMIND_CHECK_MS = 60 * 60_000;

// A scan written into a note a moment ago. Another plugin that was filling that note in can
// put its older copy back, so the note is looked at once more. Only for as long as Obsidian
// runs: from then on the note's own list is the record.
interface Look {
	note: TFile;
	ref: ScanReference;
	/** On the clock that runs since the start, which nobody can set back. */
	due: number;
	putOff: number;
	/** Whether it went in with a photo, and where that was saved when this import saved it. */
	withPhoto: boolean;
	photo?: string;
	/** It was gone and has been written once more. */
	again: boolean;
}

function earlier(a: string | null, b: string | null | undefined): string | null {
	return !b ? a : a === null || b < a ? b : a;
}

export class SyncEngine {
	private backend: SyncBackend;
	private noteCreator: NoteCreator;
	private errorHandler: ErrorHandler;
	readonly state: SyncState;
	// Scans whose last failure was a download or network wait, shown as
	// "waiting for download (N)". Pruned against every listing.
	private pendingNetwork = new Set<string>();
	// Scans that failed. One that failed for good is not fetched again and does not
	// hold the listing back, so newer scans keep importing past it.
	private stuck = new StuckScans();
	// Where the next Drive listing begins. The saved progress (state.lastSyncTimestamp)
	// stays behind it while a scan is stuck.
	private sessionCursor: string;
	// Background Drive polls that failed in a row.
	private pollFailures = 0;
	// Downloads and listings share the same outage until a pass succeeds.
	private readonly connectionNotices = new Set<'retry' | 'reconnect'>();
	// Scans this session imported or found already synced. Drive re-lists them on
	// every poll while an older scan holds the cursor back (it waits for its photo), so
	// they must not count toward the "syncing N" notice. In memory only: it never
	// skips a fetch, the JSON's synced flag still decides what imports.
	private syncedThisSession = new Set<string>();
	// Those whose own file says that they are imported (elsewhere, or into a note that is
	// gone), with its revision: not opened again until it changes.
	private readonly seenSynced = new Map<string, string>();
	// When a file that did not come down was last tried, as a running number. The one
	// tried longest ago goes first, so the passes go round all of them.
	private missedDownloads = new Map<string, number>();
	private downloadTries = 0;
	private lookTimer: number | null = null;
	private readonly looks = new Map<string, Look>();
	// Written into a note by this engine: never again, whatever becomes of the note.
	private readonly written = new Set<string>();
	// In a note, but the scan's own file could not be told so yet.
	private readonly unmarked = new Map<string, ScanReference>();
	// A folder that can't be written to is said once, not for every scan.
	private saidUnmarkable = false;
	// How many scans were waiting for download when that was last said.
	private saidWaiting = 0;
	private readonly photoWait: PhotoWait;
	// The user chose to have these without their photo.
	private readonly withoutPhoto = new Set<string>();
	// Set when the backend reports its source gone, cleared by the next pass that
	// can only run with the source present (a discovery that succeeded). A batch
	// already in flight when the source went away must not finish by recording
	// 'synced' over that error.
	private sourceUnavailable = false;
	// A discovery (or Sync now) that arrived while a batch held the sync lock. It
	// may carry scans the running batch never saw, so one more pass runs after it.
	private rerunRequested = false;
	// Scans whose last failure was retriable and still waiting for a retry.
	private retryLater = new Set<string>();
	private retryTimer: number | null = null;
	private retryStep = 0;
	// Runs while the template is empty.
	private reminder: number | null = null;
	private remindedAt = 0;
	// False between stop() and the next start(): nothing may import meanwhile.
	private active = true;

	constructor(
		backend: SyncBackend,
		private readonly app: App,
		noteConfig: NoteCreatorConfig,
		errorHandler: ErrorHandler,
		state: SyncState,
		// Test-only (settings.companionGraceOverrideMs, E2E-injected, never persisted
		// across a load): a photo is late sooner, so specs need not wait it out.
		graceOverride?: GraceOverrideSupplier,
		// Says that the template is empty (true), or that this is over.
		private readonly onTemplateEmpty?: (empty: boolean) => void
	) {
		// Quiet: it must not announce "nothing new" or "offline" the user never asked about.
		this.photoWait = new PhotoWait(() => this.forceSyncNow({ quiet: true }), graceOverride);
		this.backend = backend;
		this.noteCreator = new NoteCreator(app, app.vault, noteConfig);
		this.errorHandler = errorHandler;
		this.state = state;
		this.sessionCursor = state.lastSyncTimestamp;

		backend.setOnScanDiscovered?.((refs) => {
			this.sourceUnavailable = false;
			this.pollFailures = 0;
			return this.processBatch(refs);
		});
		backend.setOnPollResult?.({
			failed: (err) => this.handlePollFailure(err),
			succeeded: (listing) => this.handleEmptyPoll(listing),
		});
		backend.setImportedScans?.(() => importedScans(app));
		backend.setOnSourceEmpty?.((empty) => this.state.setEmptySource(empty));
		backend.setOnUnavailable?.((error) => {
			this.sourceUnavailable = true;
			logger.error(`Sync source unavailable: ${error.message}`);
			this.state.recordError(stateMessageFor(error));
		});
	}

	start(): void {
		this.active = true;
		this.checkTemplate();
		this.photoWait.resume();
		if (!this.backend.needsNetwork) {
			this.backend.start();
			return;
		}
		window.addEventListener('online', this.handleOnline);
		window.addEventListener('offline', this.handleOffline);

		if (!isOnline()) {
			this.photoWait.pause();
			logger.info('Starting offline — will sync when connected');
			this.state.setStatus('offline');
			return;
		}

		this.backend.start();
	}

	stop(): void {
		this.active = false;
		this.rerunRequested = false;
		this.clearRetryTimer();
		this.clearLookTimer();
		this.clearReminder();
		this.looks.clear();
		this.unmarked.clear();
		this.photoWait.pause();
		window.removeEventListener('online', this.handleOnline);
		window.removeEventListener('offline', this.handleOffline);
		this.backend.stop();
	}

	// Read as it is now, not as it was when a batch began.
	private get isPaused(): boolean {
		return isEmptyTemplate(this.noteCreator.config.templateString);
	}

	/** Called after every finished edit of the settings, here or on another computer. */
	checkTemplate(): void {
		if (!this.active || this.isPaused === (this.reminder !== null)) {return;}
		if (this.isPaused) {
			this.reminder = window.setInterval(() => void this.remind(), REMIND_CHECK_MS);
			this.state.setTemplateEmpty(true);
			this.sayTemplateEmpty();
			return;
		}
		this.clearReminder();
		this.state.setTemplateEmpty(false);
		// Whatever waited goes in now.
		void this.forceSyncNow({ quiet: true });
	}

	private sayTemplateEmpty(): void {
		this.remindedAt = Date.now();
		this.onTemplateEmpty?.(true);
	}

	private async remind(): Promise<void> {
		if (Date.now() - this.remindedAt < REMIND_AFTER_MS) {return;}
		try {
			const listing = await this.backend.discoverUnsynced();
			if (this.reminder !== null && listing.some((ref) => !ref.imported && !this.isDone(ref))) {this.sayTemplateEmpty();}
		} catch (err) {
			logger.warn(`Could not look for waiting scans: ${errorMessage(err)}`);
		}
	}

	private clearReminder(): void {
		if (this.reminder !== null) {
			window.clearInterval(this.reminder);
			this.reminder = null;
			this.onTemplateEmpty?.(false);
		}
	}

	// The source answered while the template is empty. Its scans are neither opened nor
	// counted as dealt with, so they are all listed again later.
	private leaveWaiting(): void {
		if (this.state.status === 'error') {this.state.setStatus('idle');}
	}

	private isDone(ref: ScanReference): boolean {
		return this.written.has(ref.id) || (ref.revision !== undefined && this.seenSynced.get(ref.id) === ref.revision);
	}

	async forceSyncNow({ quiet = false }: { quiet?: boolean } = {}): Promise<void> {
		if (!this.active) {
			logger.info('Sync engine stopped; not syncing');
			return;
		}
		if (this.isPaused) {
			if (!quiet) {this.sayTemplateEmpty();}
			return;
		}
		if (this.backend.needsNetwork && !isOnline()) {
			if (!quiet) {
				new Notice(STRINGS.NOTICE_OFFLINE);
			}
			return;
		}

		if (this.state.isSyncing) {
			logger.info('Sync already in progress; one more pass runs after it');
			this.rerunRequested = true;
			return;
		}

		try {
			const refs = await this.backend.discoverUnsynced();
			this.sourceUnavailable = false;
			this.pollFailures = 0;
			if (refs.length > 0 || this.isPaused) {
				await this.processBatch(refs, !quiet);
			} else {
				await this.nothingListed(refs);
				this.state.recordSyncCompleted(0);
				if (!quiet) {
					new Notice(this.nothingImportedNotice());
				}
			}
		} catch (err) {
			// Nobody asked, and the next poll comes soon: one failure is not news yet.
			if (quiet && this.backend.polls) {
				this.handlePollFailure(err);
				return;
			}
			// Classify to surface the real reason (the Drive API body, a token issue,
			// etc.) instead of a generic "error", both to the user and for debugging.
			// The log always keeps the raw detail; stateMessageFor() decides what the
			// user sees.
			const syncError = this.errorHandler.classify(err);
			logger.error(`Force sync failed: ${syncError.message}`);
			this.reportListingError(syncError, !quiet);
		} finally {
			this.scheduleNext();
		}
	}

	private async processBatch(refs: ScanListing, manual = false): Promise<void> {
		// A discovery that finished after stop() (Change Storage, unload) must not
		// import from the source that was just abandoned.
		if (!this.active) {return;}
		if (this.isPaused) {
			this.leaveWaiting();
			return;
		}
		if (!this.state.tryStartSync()) {
			this.rerunRequested = true;
			return;
		}

		try {
			await this.markAgain();
			const open = refs.filter((ref) => !ref.imported);
			this.forgetUnlisted(refs, open);
			// Read once per batch so a settings edit cannot change attachment
			// handling halfway through a scan.
			const downloadImages = this.noteCreator.config.downloadImages;
			const photoMissing = (ref: ScanReference): boolean => downloadImages && ref.imagePath === '' && !this.withoutPhoto.has(ref.id);
			// Known to wait, and nothing about them changed: not opened again.
			const waiting = open.filter((ref) => photoMissing(ref) && this.photoWait.isUnchanged(ref));
			const unsyncedRefs = open.filter((ref) => !this.isDone(ref) && !waiting.includes(ref)).sort((a, b) => {
				// Order by createdTime so the persisted cursor can advance as a
				// contiguous high-water mark (see earliestFailureTime below). Refs
				// without a createdTime (folder backend) keep a stable id order, after the
				// ones not known to be hard to get, and never touch the cursor.
				const at = a.createdTime ?? '';
				const bt = b.createdTime ?? '';
				if (at !== bt) {
					return at < bt ? -1 : 1;
				}
				return (this.missedDownloads.get(a.id) ?? 0) - (this.missedDownloads.get(b.id) ?? 0) || a.id.localeCompare(b.id);
			});
			let remaining = unsyncedRefs.length;
			// Announce only scans that will do work: not one without its photo, a re-check of
			// one that waited for it, nor a re-list of one this session already synced.
			const workCount = unsyncedRefs.filter(
				(ref) => !photoMissing(ref) && !this.photoWait.has(ref.id) && !this.syncedThisSession.has(ref.id)
					&& (manual || !(this.stuck.has(ref.id) || this.pendingNetwork.has(ref.id)))
			).length;

			if (remaining > 0) {this.state.setStatus('syncing', remaining);}
			// Said once a scan turns out to need work: on a second computer everything
			// listed may have been imported by the first one already.
			let announced = workCount === 0;
			const announce = (): void => {
				if (announced) {return;}
				announced = true;
				new Notice(STRINGS.NOTICE_SYNCING(workCount));
			};

			let connectionFailures = 0;
			let hadConnectionFailure = false;
			// One busy note can hold up several scans.
			let saidBusy = !manual && this.stuck.list.some(({ reason }) => reason === 'note_busy');
			const isKnown = (ref: ScanReference, error: SyncError): boolean => {
				// How many scans wait for their download is said once, at the end.
				if (error.type === 'icloud_offloaded') {return true;}
				if (connectionFailed(error)) {
					this.reportConnection(error, manual && !hadConnectionFailure);
					hadConnectionFailure = true;
					return true;
				}
				if (error.type === 'note_busy') {
					const said = saidBusy;
					saidBusy = true;
					return said;
				}
				return !manual && this.stuck.isKnown(ref, error);
			};

			// The note each imported scan went into, in import order.
			const addedTo: string[] = [];
			// Scans that failed in this pass (each already announced by name or reason).
			let failed = 0;
			// The persisted cursor must never advance up to OR past the earliest FAILED
			// scan's createdTime: Drive discovery re-queries `createdTime > cursor`, and a
			// failed ref lives only in in-memory pendingNetwork (lost on reload). Advancing
			// to its timestamp would drop it forever. Collect the createdTimes of processed
			// refs and the earliest failure, then advance to a contiguous high-water mark
			// (the max success time strictly before any failure) after the loop
			// (saveProgress).
			let earliestFailureTime = waiting.reduce<string | null>((time, ref) => earlier(time, ref.createdTime), null);
			// Scans a note already lists are behind us without having been opened.
			const processedTimes = refs.filter((ref) => ref.imported || this.isDone(ref)).flatMap((ref) => ref.createdTime ?? []);
			let missedInARow = 0;

			batches: for (let i = 0; i < unsyncedRefs.length; i += BATCH_SIZE) {
				const chunk = unsyncedRefs.slice(i, i + BATCH_SIZE);

				for (const ref of chunk) {
					if (!this.active || this.isPaused || this.sourceUnavailable) {
						logger.info('Sync stopped or paused mid-batch; leaving the rest for later');
						earliestFailureTime = earlier(earliestFailureTime, ref.createdTime);
						break batches;
					}
					if (this.stuck.failedForGood(ref)) {
						// Already announced; it no longer holds the cursor back.
						if (ref.createdTime) {processedTimes.push(ref.createdTime);}
						remaining--;
						continue;
					}
					if (missedInARow >= MISSED_DOWNLOADS_PER_PASS && ref.offloaded) {
						this.pendingNetwork.add(ref.id);
						this.retryLater.add(ref.id);
						remaining--;
						continue;
					}
					let failure: SyncError | null = null;
					const result = await this.errorHandler.handleWithRetry(ref.id, async () => {
						// The connection can disappear during a retry delay.
						if (this.sourceUnavailable) {return 'paused';}
						try {
							const scanFile = await this.backend.fetchScan(ref);

							if (scanFile.synced) {
								if (ref.revision !== undefined) {this.seenSynced.set(ref.id, ref.revision);}
								this.pendingNetwork.delete(ref.id);
								this.photoWait.complete(ref.id);
								logger.info(`Scan ${ref.id} already synced, skipping`);
								return 'skipped';
							}
							checkScanName(ref.id);

							const image = downloadImages ? await this.fetchPhoto(ref) : null;
							if (!photoMissing(ref)) {announce();}
							// Emptied while this scan came down.
							if (this.isPaused) {return 'paused';}
							if (
								downloadImages && image === null && !this.withoutPhoto.has(ref.id) &&
								// Not even a note is made for it. One that names no photo may have none.
								this.photoWait.wait(ref, scanFile.imageFileName !== '', this.backend.photoWindowMs)
							) {
								this.pendingNetwork.delete(ref.id);
								return 'waiting-image';
							}
							// Decided: a try that fails does not start to wait again.
							if (downloadImages && image === null) {this.withoutPhoto.add(ref.id);}
							const { note, added, photo } = await this.noteCreator.createOrAppend(scanFile, image, ref.id);
							this.written.add(ref.id);
							// Also when the note held it already: what was seen there may be old.
							this.looks.set(ref.id, { note, ref, due: performance.now() + LOOK_AFTER_MS, putOff: 0, withPhoto: image !== null, photo, again: false });
							if (added) {addedTo.push(note.path);}
							await this.mark(ref);
							this.pendingNetwork.delete(ref.id);
							this.photoWait.complete(ref.id);
							return 'synced';
						} catch (err) {
							// Real access/write failures use normal recovery.
							this.photoWait.complete(ref.id);
							// A scan deleted between discovery and fetch is not a failure —
							// the source of truth removed it. Skip without retries or notices.
							if (isSyncError(err) && err.type === 'scan_missing') {
								logger.info(`Scan ${ref.id} was removed from the source — skipping`);
								this.pendingNetwork.delete(ref.id);
								return 'skipped';
							}
							// An offline event already stopped polling. Do not start a retry.
							if (this.state.status === 'offline') {return 'paused';}
							const error = this.errorHandler.classify(err);
							if (!connectionFailed(error)) {announce();}
							throw error;
						}
					}, (error) => {
						failure = error;
						if (error.retriable) {
							this.retryLater.add(ref.id);
						}
					}, (error) => isKnown(ref, error));

					// The error handler already surfaced the failure's notice.
					if (result === null) {failed++;}
					const gaveUp = failure as SyncError | null;
					if (gaveUp?.type === 'icloud_offloaded') {
						missedInARow++;
						this.missedDownloads.set(ref.id, ++this.downloadTries);
					} else {
						if (ref.offloaded) {missedInARow = 0;}
						this.missedDownloads.delete(ref.id);
					}
					if (gaveUp) {
						this.stuck.add(ref, gaveUp);
					} else {
						this.stuck.delete(ref.id);
					}
					if (this.stuck.failedForGood(ref)) {
						this.pendingNetwork.delete(ref.id);
						if (ref.createdTime) {processedTimes.push(ref.createdTime);}
					} else if (result === null || result === 'waiting-image' || result === 'paused') {
						if (result === null && gaveUp && NETWORK_WAIT_ERRORS.has(gaveUp.type)) {
							this.pendingNetwork.add(ref.id);
						} else {
							this.pendingNetwork.delete(ref.id);
						}
						// The cursor ceiling.
						earliestFailureTime = earlier(earliestFailureTime, ref.createdTime);
					}

					if (result !== null) {
						this.retryLater.delete(ref.id);
					}
					if (result === 'synced' || result === 'skipped') {
						this.syncedThisSession.add(ref.id);
						if (ref.createdTime) {
							processedTimes.push(ref.createdTime);
						}
					}
					// A bad file or unwritable note must never block later scans.
					connectionFailures = gaveUp && connectionFailed(gaveUp) ? connectionFailures + 1 : 0;
					if (gaveUp && (gaveUp.type === 'token_revoked' || connectionFailures >= POLL_FAILURES_SHOWN)) {
						this.state.recordError(stateMessageFor(gaveUp), true);
						this.sourceUnavailable = true;
					}
					// The source went away while this item was in flight: the rest cannot
					// be fetched, and a progress update would overwrite the error the
					// backend just reported. What finished still counts (cursor below).
					if (this.sourceUnavailable) {
						earliestFailureTime = earlier(earliestFailureTime, unsyncedRefs[unsyncedRefs.indexOf(ref) + 1]?.createdTime);
						break batches;
					}
					remaining--;
					this.state.setStatus('syncing', remaining);
				}

				if (i + BATCH_SIZE < unsyncedRefs.length) {
					// A later scan may already be in a note, or share the next upload time.
					// Never save through a scan we have not tried yet.
					const next = unsyncedRefs[i + BATCH_SIZE]!;
					if (next.createdTime) {this.saveProgress(processedTimes, earlier(earliestFailureTime, next.createdTime));}
					await new Promise((resolve) => window.setTimeout(resolve, 0));
				}
			}

			this.saveProgress(processedTimes, earliestFailureTime);
			const late = this.photoWait.endWindows();
			this.state.setOpen(this.stuck.list, late, this.photoWait.count);
			const saidLate = this.sayLate(late);

			if (addedTo.length > 0) {
				showScansAdded(this.app, addedTo);
			}

			if (!hadConnectionFailure && !this.sourceUnavailable) {this.connectionNotices.clear();}
			if (this.sourceUnavailable) {
				logger.info('Batch finished after the sync source went away; keeping its error');
			} else if (this.pendingNetwork.size > 0) {
				this.state.recordSyncCompleted(this.pendingNetwork.size + this.photoWait.count);
				// Retries run by themselves for as long as it takes: only news is said.
				if (!hadConnectionFailure && (manual || this.pendingNetwork.size > this.saidWaiting)) {
					new Notice(STRINGS.NOTICE_WAITING_FOR_DOWNLOAD(this.pendingNetwork.size));
				}
			} else {
				this.state.recordSyncCompleted(this.photoWait.count);
				// A manual Sync now that imported nothing still answers the user: scans
				// waiting for their photo, files skipped for good in an earlier pass, or
				// nothing new. A failure in this pass already showed its own notice.
				if (manual && addedTo.length === 0 && failed === 0 && !saidLate && !this.isPaused) {
					new Notice(this.nothingImportedNotice());
				}
			}
			this.saidWaiting = this.pendingNetwork.size;
			this.errorHandler.resetRetries();
		} finally {
			// Release the lock no matter what so a future throw can't deadlock all syncs.
			this.state.setSyncing(false);
			this.afterBatch();
		}
	}

	private nothingImportedNotice(): string {
		if (this.photoWait.count > 0) {return STRINGS.NOTICE_WAITING_FOR_PHOTO(this.photoWait.count);}
		return this.stuck.list.length > 0
			? STRINGS.NOTICE_NOTHING_NEW_SKIPPED(this.stuck.list.length)
			: this.nothingNewNotice();
	}

	// Once for each scan. True when it said something.
	private sayLate(late: string[]): boolean {
		if (late.length === 0) {return false;}
		const stored: unknown = this.app.loadLocalStorage(TOLD_KEY);
		const told = Array.isArray(stored) ? stored as unknown[] : [];
		const news = late.filter((id) => !told.includes(id));
		if (news.length === 0) {return false;}
		this.app.saveLocalStorage(TOLD_KEY, [...told.filter((id) => this.photoWait.has(String(id))), ...news]);
		new Notice(STRINGS.NOTICE_PHOTO_LATE(news.length));
		return true;
	}

	// An empty file is a photo that is still to come.
	private async fetchPhoto(ref: ScanReference): Promise<ArrayBuffer | null> {
		const image = await this.backend.fetchImage(ref);
		return image === null || image.byteLength === 0 ? null : image;
	}

	private nothingNewNotice(): string {
		const { emptySource } = this.state;
		return emptySource ? STRINGS.NOTICE_SOURCE_EMPTY(emptySource) : STRINGS.NOTICE_NOTHING_NEW;
	}

	// The next listing begins after the newest scan that is dealt with, but never past
	// one that is still to be retried (`ceiling`). What is saved stays behind every stuck
	// scan too: after a restart, or an update of the plugin, it is listed and tried again.
	private saveProgress(dealtWith: string[], ceiling: string | null): void {
		const progress = (current: string, before: string | null): string => {
			const done = before === null ? dealtWith : dealtWith.filter((time) => time < before);
			const reached = done.reduce((a, b) => (a > b ? a : b), '');
			// A late upload may be the oldest item in this listing. Rewind
			// just past it without replaying the entire history on every poll.
			if (!reached && before !== null && current >= before) {
				return new Date(Date.parse(before) - 1).toISOString();
			}
			return reached;
		};
		const reached = progress(this.sessionCursor, earlier(ceiling, this.stuck.earliestPending));
		if (reached !== '') {
			this.sessionCursor = reached;
			this.backend.updateLastSyncTimestamp?.(reached);
		}
		const { earliest } = this.stuck;
		const limit = earlier(ceiling, earliest);
		const saved = earliest === null ? this.sessionCursor : progress(this.state.lastSyncTimestamp, limit);
		this.state.advanceTimestamp(saved, limit);
	}

	// A complete listing without a scan in it.
	private async nothingListed(listing: ScanListing): Promise<void> {
		this.connectionNotices.clear();
		this.forgetUnlisted(listing, []);
		this.saveProgress([], null);
		this.state.setOpen(this.stuck.list, [], 0);
		await this.markAgain();
	}

	// A complete listing shows every scan that is still to be imported, so whatever was
	// waiting and is not in it was imported elsewhere or removed.
	private forgetUnlisted(listing: ScanListing, open: ScanReference[]): void {
		const listed = new Set(open.map((ref) => ref.id));
		this.photoWait.retain(listed);
		for (const waiting of [this.retryLater, this.pendingNetwork, this.missedDownloads]) {
			for (const id of waiting.keys()) {
				if (!listed.has(id)) {waiting.delete(id);}
			}
		}
		if (!this.stuck.isEmpty) {
			const imported = importedScans(this.app);
			this.stuck.prune(listing, (id) => imported.has(id));
		}
	}

	// Says in the scan's own file that it is imported, for every other computer.
	private async mark(ref: ScanReference): Promise<void> {
		this.unmarked.delete(ref.id);
		try {
			await this.backend.markSynced(ref);
		} catch (err) {
			const error = this.errorHandler.classify(err);
			logger.warn(`Scan ${ref.id} is imported but not marked: ${error.message}`);
			if (error.retriable) {
				this.unmarked.set(ref.id, ref);
			} else if (error.type !== 'scan_missing' && !this.saidUnmarkable) {
				// The note is what says that the scan is in.
				this.saidUnmarkable = true;
				this.errorHandler.surface(error);
			}
		}
	}

	private async markAgain(): Promise<void> {
		for (const ref of [...this.unmarked.values()]) {await this.mark(ref);}
	}

	private async lookAgain(): Promise<void> {
		// It may have to write. Asked for again by the pass that runs once there is a template.
		if (this.isPaused) {return;}
		// A batch is running: the next look is asked for when it ends.
		if (!this.state.tryStartSync()) {return;}
		try {
			// Stopping sync empties it.
			for (const [scanId, look] of this.looks) {
				if (look.due > performance.now()) {continue;}
				const pause = await this.lookAt(scanId, look).catch((err: unknown) => {
					const error = this.errorHandler.classify(err);
					logger.warn(`Could not look after scan ${scanId}: ${error.message}`);
					return isForGood(error) || error.type === 'scan_missing' ? null : retryPause(look.putOff++);
				});
				if (pause === null) {this.looks.delete(scanId);}
				look.due = performance.now() + (pause ?? 0);
			}
		} finally {
			this.state.setSyncing(false);
			this.afterBatch();
		}
	}

	/** Null when there is nothing more to look for, else how long to wait for the next look. */
	private async lookAt(scanId: string, look: Look): Promise<number | null> {
		const { note } = look;
		// The user deleted the note: that is an answer too.
		if (this.app.vault.getAbstractFileByPath(note.path) !== note) {return null;}
		if (this.noteCreator.isBusy(note)) {return retryPause(look.putOff++);}
		const listed = await this.noteCreator.lists(note, scanId);
		// What Obsidian remembers of this note itself can be older than the note.
		if (listed || importedScans(this.app, note).has(scanId)) {return null;}
		if (look.again) {
			if (listed === false) {new Notice(STRINGS.NOTICE_GONE_FROM_NOTE(note.basename), 0);}
			return null;
		}
		logger.warn(`Scan ${scanId} is no longer in ${note.path}, writing it again`);
		const scanFile = await this.backend.fetchScan(look.ref);
		// The photo is in the vault already, whatever became of it at the source.
		const saved = look.photo !== undefined && this.app.vault.getAbstractFileByPath(look.photo) !== null ? look.photo : null;
		const photo = look.withPhoto ? saved ?? await this.fetchPhoto(look.ref) : null;
		if (look.withPhoto && photo === null) {throw createSyncError('folder_access', `The photo of ${scanId} is gone`, true);}
		if (!this.active) {return null;}
		if (this.isPaused) {return LOOK_AFTER_MS;}
		const result = await this.noteCreator.createOrAppend(scanFile, photo, scanId, true);
		if (!result.added) {return null;}
		Object.assign(look, { note: result.note, photo: result.photo, putOff: 0, again: true });
		return LOOK_AFTER_MS;
	}

	private scheduleLook(): void {
		if (this.lookTimer !== null || this.looks.size === 0) {return;}
		const due = Math.min(...[...this.looks.values()].map((look) => look.due));
		this.lookTimer = window.setTimeout(() => {
			this.lookTimer = null;
			void this.lookAgain();
		}, Math.max(0, due - performance.now()));
	}

	private clearLookTimer(): void {
		if (this.lookTimer !== null) {
			window.clearTimeout(this.lookTimer);
			this.lookTimer = null;
		}
	}

	// Retry in Settings: try every scan that did not import, also those a Drive listing
	// is past.
	async retryStuck(): Promise<void> {
		this.stuck.retryAll();
		this.sessionCursor = this.state.lastSyncTimestamp;
		this.backend.updateLastSyncTimestamp?.(this.sessionCursor);
		await this.forceSyncNow();
	}

	/** Add without photo in Settings: the text of every scan whose photo is late, as it is. */
	async addWithoutPhoto(): Promise<void> {
		for (const id of this.photoWait.overdue) {this.withoutPhoto.add(id);}
		await this.forceSyncNow();
	}

	// A background poll failed (the backend reports only while running, so never
	// after stop()). A lost sign-in, a refused permission or another
	// error that will not clear by itself shows at once; a network or server error
	// shows once it has failed POLL_FAILURES_SHOWN times in a row.
	private handlePollFailure(err: unknown): void {
		const error = this.errorHandler.classify(err);
		this.pollFailures++;
		if (!error.retriable || this.pollFailures >= POLL_FAILURES_SHOWN) {
			this.reportListingError(error, false);
		}
	}

	// After a failed download the next poll may fail even before listing
	// the scans, for example when Google has revoked the sign-in.
	private reportListingError(error: SyncError, manual: boolean): void {
		if (!connectionFailed(error)) {
			this.state.recordError(stateMessageFor(error));
			return;
		}
		this.reportConnection(error, manual);
		this.state.recordError(stateMessageFor(error), true);
	}

	private reportConnection(error: SyncError, manual: boolean): void {
		const kind = error.type === 'token_revoked' ? 'reconnect' : 'retry';
		if (!manual && this.connectionNotices.has(kind)) {return;}
		// Drive refreshes an expired access token without a new sign-in.
		if (error.type === 'token_expired') {error.guidance = STRINGS.NOTICE_DRIVE_ERROR;}
		this.errorHandler.surface(error);
		this.connectionNotices.add(kind);
	}

	// A background poll listed nothing to sync: the listing is complete, so nothing
	// is waiting any more, and an error from earlier polls is over.
	private handleEmptyPoll(listing: ScanListing): void {
		this.pollFailures = 0;
		if (this.isPaused) {
			this.leaveWaiting();
			return;
		}
		const waited = this.pendingNetwork.size + this.photoWait.count > 0;
		void this.nothingListed(listing).then(() => this.scheduleNext());
		if (this.state.status === 'error' || waited) {
			this.state.recordSyncCompleted(0);
		}
	}

	private afterBatch(): void {
		if (!this.active) {return;}
		if (this.rerunRequested) {
			this.rerunRequested = false;
			logger.info('Running the discovery that arrived during the last batch');
			void this.forceSyncNow({ quiet: true });
			return;
		}
		this.scheduleNext();
	}

	private scheduleNext(): void {
		if (!this.active) {return;}
		this.scheduleRetry();
		this.scheduleLook();
	}

	private scheduleRetry(): void {
		if ((this.retryLater.size === 0 && this.unmarked.size === 0) || this.backend.polls) {
			this.clearRetryTimer();
			this.retryStep = 0;
			return;
		}
		if (this.retryTimer !== null) {return;}
		const delay = retryPause(this.retryStep++);
		logger.info(`Retrying ${this.retryLater.size} failed scan(s) in ${delay / 1000}s`);
		this.retryTimer = window.setTimeout(() => {
			this.retryTimer = null;
			void this.forceSyncNow({ quiet: true });
		}, delay);
	}

	private clearRetryTimer(): void {
		if (this.retryTimer !== null) {
			window.clearTimeout(this.retryTimer);
			this.retryTimer = null;
		}
	}

	private handleOnline = (): void => {
		this.photoWait.resume();
		logger.info('Network restored — resuming sync');
		this.state.setStatus('idle');
		this.backend.stop();
		this.backend.start();
		// forceSyncNow not needed — backend.start() triggers the first poll
	};

	private handleOffline = (): void => {
		this.photoWait.pause();
		logger.info('Network lost — pausing sync');
		this.sourceUnavailable = true;
		this.state.setStatus('offline');
		this.backend.stop();
	};
}
