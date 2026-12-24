import { App, Notice, TFile } from 'obsidian';
import type { ScanListing, SyncBackend, ScanReference } from '@/sync/sync-backend';
import { NoteCreator } from '@/notes/note-creator';
import type { NoteCreatorConfig } from '@/notes/note-creator';
import type { SyncError, SyncErrorType } from '@/errors/sync-error';
import { StuckScans, reasonInFile } from '@/sync/stuck-scans';
import type { StuckReason, StuckScan } from '@/sync/stuck-scans';
import { WrittenScans } from '@/sync/written-scans';
import type { WrittenScan } from '@/sync/written-scans';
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
// A file that is still in the cloud is waited for up to half a minute. After this many
// in a row that did not come, the rest of them wait for the next pass, which begins with
// the ones not tried yet: a few that never come cannot keep the others from being tried.
const MISSED_DOWNLOADS_PER_PASS = 3;

function earlier(a: string | null, b: string | null | undefined): string | null {
	return !b ? a : a === null || b < a ? b : a;
}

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
	// When a file that did not come down was last tried, as a running number. The one
	// tried longest ago goes first, so the passes go round all of them.
	private missedDownloads = new Map<string, number>();
	private downloadTries = 0;
	private lookTimer: number | null = null;
	// How often a look had to be put off: the next one waits longer.
	private lookStep = 0;
	// A folder that can't be written to is said once, not for every scan.
	private saidUnmarkable = false;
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
		graceOverride?: GraceOverrideSupplier,
		private readonly written: WrittenScans = new WrittenScans()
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
		this.state.setStuck(this.stuckScans);
		this.scheduleLook();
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
		this.clearLookTimer();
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
			this.companionGrace.retain(refs.filter((ref) => !ref.imported).map((ref) => ref.id));
			this.sourceUnavailable = false;
			this.pollFailures = 0;
			// Before the answer to Sync now: with a photo added, "nothing new" is wrong.
			const answer = !await this.latePhotos.run(!quiet) && !quiet;
			if (refs.length > 0) {
				await this.processBatch(refs, answer);
			} else {
				this.nothingListed(refs);
				this.state.recordSyncCompleted(0);
				if (answer) {
					new Notice(this.nothingImportedNotice());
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

	private async processBatch(refs: ScanListing, manual = false): Promise<void> {
		// A discovery that finished after stop() (Change Storage, unload) must not
		// import from the source that was just abandoned.
		if (!this.active) {return;}
		if (!this.state.tryStartSync()) {
			this.rerunRequested = true;
			return;
		}

		try {
			// In a note already, wherever it was written: nothing is waiting for it any more.
			for (const { id } of refs.filter((ref) => ref.imported)) {
				this.companionGrace.complete(id);
				this.stuck.delete(id);
			}
			const open = refs.filter((ref) => !ref.imported);
			this.forgetUnlisted(refs, open);
			// Read once per batch so a settings edit cannot change attachment
			// handling halfway through a scan.
			const downloadImages = this.noteCreator.config.downloadImages;
			// Missing companions stay eligible for text-only recovery after grace.
			const unsyncedRefs = open.filter((ref) => !this.written.has(ref.id)).sort((a, b) => {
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
			// Announce only scans that will do work: not a re-check of a scan already
			// waiting for its photo, nor a re-list of one this session already synced.
			const workCount = unsyncedRefs.filter(
				(ref) => !this.companionGrace.has(ref.id) && !this.syncedThisSession.has(ref.id) 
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

			// One busy note can hold up several scans.
			let saidBusy = !manual && this.stuck.list.some(({ reason }) => reason === 'note_busy');
			const isKnown = (ref: ScanReference, error: SyncError): boolean => {
				// How many scans wait for their download is said once, at the end.
				if (error.type === 'icloud_offloaded') {return true;}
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
			let earliestFailureTime: string | null = null;
			// Scans a note already lists are behind us without having been opened.
			// So are those that are looked after by name from here on.
			const processedTimes = refs.filter((ref) => ref.imported || this.written.has(ref.id)).flatMap((ref) => ref.createdTime ?? []);
			let missedInARow = 0;

			batches: for (let i = 0; i < unsyncedRefs.length; i += BATCH_SIZE) {
				const chunk = unsyncedRefs.slice(i, i + BATCH_SIZE);

				for (const ref of chunk) {
					if (!this.active) {
						logger.info('Sync engine stopped mid-batch; leaving the rest for later');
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
						try {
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
							const note = await this.noteCreator.createOrAppend(scanFile, imageData, ref.id, {
								beforeWrite: (path) => this.written.put({ id: ref.id, path, wrote: false, marked: false, again: false }),
							});
							// Also when the note held it already: what was seen there may be old.
							this.written.put({ id: ref.id, path: note.path, wrote: true, marked: false, again: false });
							if (note.added) {
								addedTo.push(note.path);
								if (downloadImages && imageData === null) {this.latePhotos.importedWithoutPhoto(ref.id);}
							}
							await this.mark(ref);
							this.pendingNetwork.delete(ref.id);
							this.companionGrace.complete(ref.id);
							return 'synced';
						} catch (err) {
							// Nothing was written: the next pass does it as if for the first time.
							if (!(this.written.get(ref.id)?.wrote ?? true)) {this.written.drop(ref.id);}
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
							announce();
							throw err;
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
					} else if (result === null || result === 'waiting-image') {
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
					await new Promise((resolve) => window.setTimeout(resolve, 0));
				}
			}

			this.saveProgress(processedTimes, earliestFailureTime);
			this.state.setStuck(this.stuckScans);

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
		return this.stuckScans.length > 0
			? STRINGS.NOTICE_NOTHING_NEW_SKIPPED(this.stuckScans.length)
			: this.nothingNewNotice();
	}

	/** For Settings: what did not import, and what did not stay in its note. */
	private get stuckScans(): StuckScan[] {
		return [...this.stuck.list, ...this.written.stopped];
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
		const limit = earlier(ceiling, this.stuck.earliestPending);
		const done = limit === null ? dealtWith : dealtWith.filter((time) => time < limit);
		const reached = newest(done);
		if (reached !== '') {
			this.sessionCursor = reached;
			this.backend.updateLastSyncTimestamp?.(reached);
		}
		const { earliest } = this.stuck;
		this.state.advanceTimestamp(earliest === null ? this.sessionCursor : newest(done.filter((time) => time < earliest)));
	}

	// A complete listing without a scan in it.
	private nothingListed(listing: ScanListing): void {
		this.forgetUnlisted(listing, []);
		this.saveProgress([], null);
		this.state.setStuck(this.stuckScans);
	}

	// A complete listing shows every scan that is still to be imported, so whatever was
	// waiting and is not in it was imported elsewhere or removed.
	private forgetUnlisted(listing: ScanListing, open: ScanReference[]): void {
		const listed = new Set(open.map((ref) => ref.id));
		for (const waiting of [this.retryLater, this.pendingNetwork, this.missedDownloads]) {
			for (const id of waiting.keys()) {
				if (!listed.has(id)) {waiting.delete(id);}
			}
		}
		this.stuck.prune(listing);
	}

	// Says in the scan's own file that it is imported, for every other computer. When that
	// fails the look at the note, a little later, does it.
	private async mark(ref: ScanReference): Promise<boolean> {
		try {
			await this.backend.markSynced(ref);
			this.written.change(ref.id, { marked: true });
			return true;
		} catch (err) {
			const error = this.errorHandler.classify(err);
			logger.warn(`Scan ${ref.id} is imported but not marked yet: ${error.message}`);
			// The file is gone: there is nothing to mark. A file that can't be written to
			// stays as it is, and the note is what says that its scan is in.
			if (error.retriable) {return false;}
			if (error.type !== 'scan_missing' && !this.saidUnmarkable) {
				this.saidUnmarkable = true;
				this.errorHandler.surface(error);
			}
			return true;
		}
	}

	// Looks once more at the scans written a moment ago, or before Obsidian was closed. One
	// that is in a note is done, and only the note remembers it from then on. Returns the
	// notes something was written into again.
	private async lookAtWritten(): Promise<string[]> {
		const written: string[] = [];
		const { due } = this.written;
		// A batch is running: it asks for the next look when it ends.
		if (!this.state.tryStartSync()) {return written;}
		let putOff = false;
		try {
			for (const scan of due) {
				if (!this.active) {break;}
				try {
					putOff = !await this.lookAt(scan, written) || putOff;
				} catch (err) {
					const error = this.errorHandler.classify(err);
					logger.warn(`Could not look after scan ${scan.id}: ${error.message}`);
					const reason = reasonInFile(error);
					if (error.type === 'scan_missing') {
						this.written.drop(scan.id);
					} else if (reason !== null) {
						this.stopWriting(scan, reason);
					} else {
						putOff = true;
					}
				}
			}
		} finally {
			this.lookStep = putOff ? this.lookStep + 1 : 0;
			this.state.setStuck(this.stuckScans);
			this.state.setSyncing(false);
			this.afterBatch();
		}
		return written;
	}

	/** False when it has to be looked at again without anything having been done. */
	private async lookAt(scan: WrittenScan, written: string[]): Promise<boolean> {
		const { vault } = this.app;
		const file = vault.getAbstractFileByPath(scan.path);
		const note = file instanceof TFile ? file : null;
		if (note && this.noteCreator.isBusy(note)) {return false;}

		// In that note, or in another one since it was renamed or split up. What Obsidian
		// remembers of that note itself can be older than the note.
		const inNote = (note !== null && await this.noteCreator.lists(note, scan.id))
			|| importedScans(this.app, note).has(scan.id);
		// The user deleted the note: that is an answer too.
		const deleted = note === null && scan.wrote;
		if (scan.marked && (inNote || deleted)) {
			this.written.drop(scan.id);
			return true;
		}

		if (this.backend.needsNetwork && !isOnline()) {return false;}
		const [ref] = await this.backend.findScans?.([scan.id]) ?? [];
		if (!ref) {
			// Its file is gone, or it was in a place that is no longer connected.
			this.written.drop(scan.id);
			return true;
		}
		if (!inNote && !deleted) {
			if (scan.again) {
				this.stopWriting(scan, 'removed_from_note');
				return true;
			}
			const path = await this.writeAgain(scan, ref);
			if (path !== null) {
				written.push(path);
				return true;
			}
		}
		if (!scan.marked && !await this.mark(ref)) {return false;}
		this.written.drop(scan.id);
		return true;
	}

	// The note it was written into, or null when that held its text after all.
	private async writeAgain(scan: WrittenScan, ref: ScanReference): Promise<string | null> {
		logger.warn(`Scan ${scan.id} is no longer in ${scan.path}, writing it again`);
		const scanFile = await this.backend.fetchScan(ref);
		const imageData = this.noteCreator.config.downloadImages ? await this.backend.fetchImage(ref) : null;
		const note = await this.noteCreator.createOrAppend(scanFile, imageData, scan.id, { again: true });
		this.written.put({ ...scan, path: note.path, wrote: true, again: scan.wrote });
		return note.added ? note.path : null;
	}

	private stopWriting(scan: WrittenScan, reason: StuckReason): void {
		this.written.change(scan.id, { stopped: reason });
		if (reason === 'removed_from_note') {new Notice(STRINGS.NOTICE_REMOVED_FROM_NOTE, 0);}
	}

	private scheduleLook(): void {
		const { nextIn } = this.written;
		if (!this.active || this.lookTimer !== null || nextIn === null) {return;}
		const pause = this.lookStep === 0 ? 0 : RETRY_SCHEDULE_MS[Math.min(this.lookStep, RETRY_SCHEDULE_MS.length) - 1]!;
		this.lookTimer = window.setTimeout(() => {
			this.lookTimer = null;
			void this.lookAtWritten();
		}, Math.max(nextIn, pause));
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
		this.written.retryStopped();
		this.sessionCursor = this.state.lastSyncTimestamp;
		this.backend.updateLastSyncTimestamp?.(this.sessionCursor);
		const added = await this.lookAtWritten();
		if (added.length > 0) {showScansAdded(this.app, added);}
		await this.forceSyncNow({ quiet: added.length > 0 });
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
	private handleEmptyPoll(listing: ScanListing): void {
		this.pollFailures = 0;
		const waited = this.pendingNetwork.size > 0;
		this.nothingListed(listing);
		if (this.state.status === 'error' || waited) {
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
		this.scheduleLook();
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
