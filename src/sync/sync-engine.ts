import { App, Notice } from 'obsidian';
import type { SyncBackend, ScanReference } from '@/sync/sync-backend';
import { NoteCreator } from '@/notes/note-creator';
import type { NoteCreatorConfig } from '@/notes/note-creator';
import type { SyncError, SyncErrorType } from '@/errors/sync-error';
import { StuckScans } from '@/sync/stuck-scans';
import type { ScanFile } from '@/validation/scan-file-schema';
import { ErrorHandler, isSyncError, stateMessageFor } from '@/errors/error-handler';
import { SyncState } from '@/sync/sync-state';
import { isOnline } from '@/utils/platform';
import { logger } from '@/utils/logger';
import { STRINGS } from '@/utils/strings';
import { showScansAdded } from '@/ui/added-notice';

import { importedScans } from '@/notes/scan-records';
import { LatePhotos } from '@/sync/late-photos';
import { CompanionGrace, COMPANION_GRACE_MS } from '@/sync/companion-grace';
import type { GraceOverrideSupplier } from '@/sync/companion-grace';

const BATCH_SIZE = 10;
// When a scan failed with a retriable error (most often "not downloaded yet" on
// an on-demand sync folder) and nothing else will rediscover it, the engine runs
// a quiet sync again on this schedule, staying at the last step until it clears.
export const RETRY_SCHEDULE_MS = [30_000, 60_000, 120_000, 300_000, 600_000] as const;
// Failures that clear once the file or the network comes through: they count as
// "waiting for download".
const NETWORK_WAIT_ERRORS = new Set<SyncErrorType>(['icloud_offloaded', 'network_timeout']);
// A background Drive poll that fails with a network or server error this many
// times in a row shows the error; a lost sign-in or permission shows at once.
export const POLL_FAILURES_SHOWN = 3;

export class SyncEngine {
	private backend: SyncBackend;
	private noteCreator: NoteCreator;
	private latePhotos: LatePhotos;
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
	// Scans this session imported or found already synced. Drive re-lists them on
	// every poll while an older scan holds the cursor back (companion grace), so
	// they must not count toward the "syncing N" notice. In memory only: it never
	// skips a fetch, the JSON's synced flag still decides what imports.
	private syncedThisSession = new Set<string>();
	// Scans written into a note whose "synced" mark could not be written back yet. Their
	// note lists them, so without this the mark would never be tried again.
	private unmarked = new Set<string>();
	// How many scans were waiting for download when that was last said.
	private saidWaiting = 0;
	// A background retry: it must not announce "nothing new" or "offline"
	// the user never asked about.
	private companionGrace: CompanionGrace;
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
	// False between stop() and the next start(): nothing may import meanwhile.
	private active = true;

	constructor(
		backend: SyncBackend,
		private readonly app: App,
		noteConfig: NoteCreatorConfig,
		errorHandler: ErrorHandler,
		state: SyncState,
		// Test-only (settings.companionGraceOverrideMs, E2E-injected, never persisted
		// across a load): a shorter companion grace so specs need not wait it out.
		graceOverride?: GraceOverrideSupplier
	) {
		this.companionGrace = new CompanionGrace(() => this.forceSyncNow({ quiet: true }), graceOverride);
		this.backend = backend;
		this.noteCreator = new NoteCreator(app, app.vault, noteConfig);
		this.latePhotos = new LatePhotos(app, backend, this.noteCreator, () => this.active);
		this.errorHandler = errorHandler;
		this.state = state;
		this.sessionCursor = state.lastSyncTimestamp;

		backend.setOnScanDiscovered?.((refs) => {
			this.sourceUnavailable = false;
			this.pollFailures = 0;
			return this.processBatch(refs).then(() => { void this.latePhotos.run(false); });
		});
		backend.setOnPollResult?.({
			failed: (err) => this.handlePollFailure(err),
			succeeded: () => this.handleEmptyPoll(),
		});
		backend.setImportedScans?.(() => {
			const imported = importedScans(app);
			// In its note, but its file still has to be told so.
			for (const id of this.unmarked) {imported.delete(id);}
			return imported;
		});
		backend.setOnSourceEmpty?.((empty) => this.state.setEmptySource(empty));
		backend.setOnUnavailable?.((error) => {
			this.sourceUnavailable = true;
			logger.error(`Sync source unavailable: ${error.message}`);
			this.state.recordError(stateMessageFor(error));
		});
	}

	start(): void {
		this.active = true;
		this.companionGrace.resume();
		if (!this.backend.needsNetwork) {
			this.backend.start();
			return;
		}
		window.addEventListener('online', this.handleOnline);
		window.addEventListener('offline', this.handleOffline);

		if (!isOnline()) {
			this.companionGrace.pause();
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
		this.latePhotos.stop();
		this.companionGrace.pause();
		window.removeEventListener('online', this.handleOnline);
		window.removeEventListener('offline', this.handleOffline);
		this.backend.stop();
	}

	async forceSyncNow({ quiet = false }: { quiet?: boolean } = {}): Promise<void> {
		if (!this.active) {
			logger.info('Sync engine stopped; not syncing');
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
			this.companionGrace.retain(refs.map((ref) => ref.id));
			this.sourceUnavailable = false;
			this.pollFailures = 0;
			// Before the answer to Sync now: with a photo added, "nothing new" is wrong.
			const answer = !await this.latePhotos.run(!quiet) && !quiet;
			if (refs.length > 0) {
				await this.processBatch(refs, answer);
			} else {
				this.retryLater.clear();
				this.pendingNetwork.clear();
				this.nothingListed();
				this.state.recordSyncCompleted(0);
				if (answer) {
					new Notice(this.nothingNewNotice());
				}
			}
		} catch (err) {
			// Stop companion polling on a real discovery/access failure; the backend
			// retains its normal reconnect/poll recovery.
			this.companionGrace.retain([]);
			// Classify to surface the real reason (the Drive API body, a token issue,
			// etc.) instead of a generic "error", both to the user and for debugging.
			// The log always keeps the raw detail; stateMessageFor() decides what the
			// user sees.
			const syncError = this.errorHandler.classify(err);
			logger.error(`Force sync failed: ${syncError.message}`);
			this.state.recordError(stateMessageFor(syncError));
		}
	}

	private async processBatch(refs: ScanReference[], manual = false): Promise<void> {
		// A discovery that finished after stop() (Change Storage, unload) must not
		// import from the source that was just abandoned.
		if (!this.active) {return;}
		if (!this.state.tryStartSync()) {
			this.rerunRequested = true;
			return;
		}

		try {
			// A full discovery lists every unsynced scan, so a retry entry it no longer
			// lists was synced or removed in the meantime.
			const todo = refs.filter((ref) => !ref.imported);
			const listed = new Set(todo.map((ref) => ref.id));
			for (const id of this.retryLater) {
				if (!listed.has(id)) {this.retryLater.delete(id);}
			}
			for (const id of this.pendingNetwork) {
				if (!listed.has(id)) {this.pendingNetwork.delete(id);}
			}
			this.stuck.prune(listed, this.sessionCursor);
			// Read once per batch so a settings edit cannot change attachment
			// handling halfway through a scan.
			const downloadImages = this.noteCreator.config.downloadImages;
			// Missing companions stay eligible for text-only recovery after grace.
			const unsyncedRefs = todo.sort((a, b) => {
				// Order by createdTime so the persisted cursor can advance as a
				// contiguous high-water mark (see earliestFailureTime below). Refs
				// without a createdTime (folder backend) keep a stable id order and
				// never touch the cursor.
				const at = a.createdTime ?? '';
				const bt = b.createdTime ?? '';
				if (at !== bt) {
					return at < bt ? -1 : 1;
				}
				return a.id.localeCompare(b.id);
			});
			let remaining = unsyncedRefs.length;
			// Announce only scans that will do work: not a re-check of a scan already
			// waiting for its photo, nor a re-list of one this session already synced.
			const workCount = unsyncedRefs.filter(
				(ref) => !this.companionGrace.has(ref.id) && !this.syncedThisSession.has(ref.id) && !this.unmarked.has(ref.id)
					&& !this.stuck.failedForGood(ref)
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
			let earliestFailureTime: string | null = null;
			// Scans a note already lists are behind us without having been opened.
			const processedTimes = refs.filter((ref) => ref.imported).flatMap((ref) => ref.createdTime ?? []);
			// Files still in the cloud wait up to half a minute each. When one does not
			// come, the others will not either: they are not tried one by one.
			let cloudUnreachable = false;

			batches: for (let i = 0; i < unsyncedRefs.length; i += BATCH_SIZE) {
				const chunk = unsyncedRefs.slice(i, i + BATCH_SIZE);

				for (const ref of chunk) {
					if (!this.active) {
						logger.info('Sync engine stopped mid-batch; leaving the rest for later');
						break batches;
					}
					if (this.stuck.failedForGood(ref)) {
						// Already announced; it no longer holds the cursor back.
						if (ref.createdTime) {processedTimes.push(ref.createdTime);}
						remaining--;
						continue;
					}
					if (cloudUnreachable && ref.offloaded) {
						this.pendingNetwork.add(ref.id);
						this.retryLater.add(ref.id);
						remaining--;
						continue;
					}
					// Set once the note holds this scan. A retry after that point (the
					// "synced" write-back failed) retries only the write-back: appending
					// again would duplicate the scan in the note.
					let written: ScanFile | null = null;
					let failure: SyncError | null = null;
					const result = await this.errorHandler.handleWithRetry(ref.id, async () => {
						try {
							if (written) {
								await this.backend.markSynced(ref, written);
								this.pendingNetwork.delete(ref.id);
								return 'synced';
							}
							const scanFile = await this.backend.fetchScan(ref);

							if (scanFile.synced) {
								this.pendingNetwork.delete(ref.id);
								this.companionGrace.complete(ref.id);
								logger.info(`Scan ${ref.id} already synced, skipping`);
								return 'skipped';
							}
							announce();

							const imageData = downloadImages ? await this.backend.fetchImage(ref) : null;
							if (
								downloadImages &&
								imageData === null &&
								this.companionGrace.defer(ref.id, {
									windowMs: this.backend.companionGraceMs ?? COMPANION_GRACE_MS,
									uploadedAt: ref.createdTime,
								})
							) {
								this.pendingNetwork.delete(ref.id);
								return 'waiting-image';
							}
							const note = await this.noteCreator.createOrAppend(scanFile, imageData, ref.id);
							if (note.added) {
								addedTo.push(note.path);
								if (downloadImages && imageData === null) {this.latePhotos.importedWithoutPhoto(ref.id);}
							}
							written = scanFile;
							await this.backend.markSynced(ref, scanFile);
							this.pendingNetwork.delete(ref.id);
							this.companionGrace.complete(ref.id);
							return 'synced';
						} catch (err) {
							// Real access/write failures use normal recovery, not a one-second
							// expired-companion poll loop.
							this.companionGrace.complete(ref.id);
							// A scan deleted between discovery and fetch is not a failure —
							// the source of truth removed it. Skip without retries or notices.
							if (isSyncError(err) && err.type === 'scan_missing') {
								logger.info(`Scan ${ref.id} was removed from the source — skipping`);
								this.pendingNetwork.delete(ref.id);
								return 'skipped';
							}
							if (!this.pendingNetwork.has(ref.id)) {announce();}
							throw err;
						}
					}, (error) => {
						failure = error;
						if (error.retriable) {
							this.retryLater.add(ref.id);
						}
					}, (error) => !manual && (this.stuck.isKnown(ref, error) || this.unmarked.has(ref.id)
						|| (this.pendingNetwork.has(ref.id) && NETWORK_WAIT_ERRORS.has(error.type))));

					// The error handler already surfaced the failure's notice.
					if (result === null) {failed++;}
					const gaveUp = failure as SyncError | null;
					if (gaveUp?.type === 'icloud_offloaded') {cloudUnreachable = true;}
					if (result === null && written) {
						this.unmarked.add(ref.id);
					} else {
						this.unmarked.delete(ref.id);
					}
					// A scan that is in its note is not stuck, whatever happened to its file.
					if (gaveUp && !written) {
						this.stuck.add(ref, gaveUp);
					} else {
						this.stuck.delete(ref.id);
					}
					if (this.stuck.failedForGood(ref)) {
						this.pendingNetwork.delete(ref.id);
						if (ref.createdTime) {processedTimes.push(ref.createdTime);}
					} else if (result === null || result === 'waiting-image') {
						if (result === null && gaveUp && NETWORK_WAIT_ERRORS.has(gaveUp.type)) {
							this.pendingNetwork.add(ref.id);
						} else {
							this.pendingNetwork.delete(ref.id);
						}
						// Refs are processed in ascending createdTime order, so the first failure
						// we see is the earliest — record it once as the cursor ceiling.
						if (ref.createdTime && earliestFailureTime === null) {
							earliestFailureTime = ref.createdTime;
						}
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
					// The source went away while this item was in flight: the rest cannot
					// be fetched, and a progress update would overwrite the error the
					// backend just reported. What finished still counts (cursor below).
					if (this.sourceUnavailable) {
						break batches;
					}
					remaining--;
					this.state.setStatus('syncing', remaining);
				}

				if (i + BATCH_SIZE < unsyncedRefs.length) {
					await new Promise((resolve) => window.setTimeout(resolve, 0));
				}
			}

			this.saveProgress(processedTimes, earliestFailureTime);
			this.state.setStuck(this.stuck.list);

			if (addedTo.length > 0) {
				showScansAdded(this.app, addedTo);
			}

			if (this.sourceUnavailable) {
				logger.info('Batch finished after the sync source went away; keeping its error');
			} else if (this.pendingNetwork.size > 0) {
				this.state.recordSyncCompleted(this.pendingNetwork.size + this.companionGrace.pendingCount);
				// Retries run by themselves for as long as it takes: only news is said.
				if (manual || this.pendingNetwork.size > this.saidWaiting) {
					new Notice(STRINGS.NOTICE_WAITING_FOR_DOWNLOAD(this.pendingNetwork.size));
				}
			} else {
				this.state.recordSyncCompleted(this.companionGrace.pendingCount);
				// A manual Sync now that imported nothing still answers the user: scans
				// waiting for their photo, files skipped for good in an earlier pass, or
				// nothing new. A failure in this pass already showed its own notice.
				if (manual && addedTo.length === 0 && failed === 0) {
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
		if (this.companionGrace.pendingCount > 0) {
			return STRINGS.NOTICE_WAITING_FOR_DOWNLOAD(this.companionGrace.pendingCount);
		}
		return this.stuck.size > 0
			? STRINGS.NOTICE_NOTHING_NEW_SKIPPED(this.stuck.size)
			: this.nothingNewNotice();
	}

	private nothingNewNotice(): string {
		const { emptySource } = this.state;
		return emptySource ? STRINGS.NOTICE_SOURCE_EMPTY(emptySource) : STRINGS.NOTICE_NOTHING_NEW;
	}

	// The next listing begins after the newest scan that is dealt with, but never past
	// one that is still to be retried (`ceiling`). What is saved stays behind every stuck
	// scan too: after a restart, or an update of the plugin, it is listed and tried again.
	private saveProgress(dealtWith: string[], ceiling: string | null): void {
		const newest = (times: string[]): string => times.reduce((a, b) => (a > b ? a : b), '');
		const done = ceiling === null ? dealtWith : dealtWith.filter((time) => time < ceiling);
		const reached = newest(done);
		if (reached !== '') {
			this.sessionCursor = reached;
			this.backend.updateLastSyncTimestamp?.(reached);
		}
		const { earliest } = this.stuck;
		this.state.advanceTimestamp(earliest === null ? this.sessionCursor : newest(done.filter((time) => time < earliest)));
	}

	// A complete listing without a scan in it.
	private nothingListed(): void {
		this.stuck.prune(new Set(), this.sessionCursor);
		this.saveProgress([], null);
		this.state.setStuck(this.stuck.list);
	}

	// Retry in Settings: try every scan that did not import, also those a Drive listing
	// is past.
	async retryStuck(): Promise<void> {
		this.stuck.retryAll();
		this.sessionCursor = this.state.lastSyncTimestamp;
		this.backend.updateLastSyncTimestamp?.(this.sessionCursor);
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
			this.state.recordError(stateMessageFor(error));
		}
	}

	// A background poll listed nothing to sync: the listing is complete, so nothing
	// is waiting any more, and an error from earlier polls is over.
	private handleEmptyPoll(): void {
		this.pollFailures = 0;
		this.retryLater.clear();
		this.nothingListed();
		if (this.state.status === 'error' || this.pendingNetwork.size > 0) {
			this.pendingNetwork.clear();
			this.state.recordSyncCompleted(this.companionGrace.pendingCount);
		}
		void this.latePhotos.run(false);
	}

	private afterBatch(): void {
		if (!this.active) {return;}
		if (this.rerunRequested) {
			this.rerunRequested = false;
			logger.info('Running the discovery that arrived during the last batch');
			void this.forceSyncNow({ quiet: true });
			return;
		}
		this.scheduleRetry();
	}

	private scheduleRetry(): void {
		if (this.retryLater.size === 0 || this.backend.polls) {
			this.clearRetryTimer();
			this.retryStep = 0;
			return;
		}
		if (this.retryTimer !== null) {return;}
		const delay = RETRY_SCHEDULE_MS[Math.min(this.retryStep, RETRY_SCHEDULE_MS.length - 1)]!;
		this.retryStep++;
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
		this.companionGrace.resume();
		logger.info('Network restored — resuming sync');
		this.state.setStatus('idle');
		this.backend.stop();
		this.backend.start();
		// forceSyncNow not needed — backend.start() triggers the first poll
	};

	private handleOffline = (): void => {
		this.companionGrace.pause();
		logger.info('Network lost — pausing sync');
		this.state.setStatus('offline');
		this.backend.stop();
	};
}
