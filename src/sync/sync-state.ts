import { logger } from '@/utils/logger';
import type { EmptySource } from '@/sync/sync-backend';
import type { StuckScan } from '@/sync/stuck-scans';

export type SyncStatus = 'idle' | 'syncing' | 'synced' | 'error' | 'offline';

export interface SyncStateSnapshot {
	status: SyncStatus;
	pendingCount: number;
	lastSyncTimestamp: string;
	isSyncing: boolean;
	lastError: string | null;
	lastSyncCompletedAt: number;
	emptySource: EmptySource | null;
	stuck: StuckScan[];
	/** Scans whose photo is late, by id. */
	latePhotos: string[];
	/** All that wait for their photo, late or not. They count as pending too. */
	waitingForPhoto: number;
	/** Nothing is imported while the template is empty. */
	templateEmpty: boolean;
}

type SyncStateListener = (snapshot: SyncStateSnapshot) => void;

export class SyncState {
	private _status: SyncStatus = 'idle';
	private _pendingCount = 0;
	private _lastSyncTimestamp: string;
	private _isSyncing = false;
	private _lastError: string | null = null;
	private _errorAlreadyShown = false;
	private _lastSyncCompletedAt = 0;
	private _emptySource: EmptySource | null = null;
	private _stuck: StuckScan[] = [];
	private _latePhotos: string[] = [];
	private _waitingForPhoto = 0;
	private _templateEmpty = false;
	private listeners: SyncStateListener[] = [];

	constructor(lastSyncTimestamp: string) {
		this._lastSyncTimestamp = lastSyncTimestamp;
	}

	get status(): SyncStatus { return this._status; }
	get pendingCount(): number { return this._pendingCount; }
	get lastSyncTimestamp(): string { return this._lastSyncTimestamp; }
	get isSyncing(): boolean { return this._isSyncing; }

	get errorAlreadyShown(): boolean { return this._errorAlreadyShown; }
	get lastError(): string | null { return this._lastError; }
	get lastSyncCompletedAt(): number { return this._lastSyncCompletedAt; }

	get emptySource(): EmptySource | null { return this._emptySource; }

	get snapshot(): SyncStateSnapshot {
		return {
			status: this._status,
			pendingCount: this._pendingCount,
			lastSyncTimestamp: this._lastSyncTimestamp,
			isSyncing: this._isSyncing,
			lastError: this._lastError,
			lastSyncCompletedAt: this._lastSyncCompletedAt,
			emptySource: this._emptySource,
			stuck: this._stuck,
			latePhotos: this._latePhotos,
			waitingForPhoto: this._waitingForPhoto,
			templateEmpty: this._templateEmpty,
		};
	}

	subscribe(listener: SyncStateListener): () => void {
		this.listeners.push(listener);
		return () => {
			this.listeners = this.listeners.filter((l) => l !== listener);
		};
	}

	private notify(): void {
		const snap = this.snapshot;
		for (const listener of this.listeners) {
			listener(snap);
		}
	}

	setStatus(status: SyncStatus, pendingCount?: number): void {
		const changed = status !== this._status || (pendingCount !== undefined && pendingCount !== this._pendingCount);
		this._status = status;
		if (pendingCount !== undefined) {this._pendingCount = pendingCount;}
		// A recovery clears any stale error detail so the UI stops showing it.
		if (status !== 'error') {
			this._lastError = null;
			this._errorAlreadyShown = false;
		}
		if (changed) {
			logger.info(`Sync state: ${status}${pendingCount !== undefined ? ` (${pendingCount} pending)` : ''}`);
			this.notify();
		}
	}

	// The scans that did not import: failed, or without their photo. Listeners hear about
	// a change only.
	setOpen(stuck: StuckScan[], latePhotos: string[], waitingForPhoto: number): void {
		if (JSON.stringify([stuck, latePhotos, waitingForPhoto]) === JSON.stringify([this._stuck, this._latePhotos, this._waitingForPhoto])) {return;}
		this._stuck = stuck;
		this._latePhotos = latePhotos;
		this._waitingForPhoto = waitingForPhoto;
		this.notify();
	}

	setTemplateEmpty(empty: boolean): void {
		this._templateEmpty = empty;
		logger.info(empty ? 'Paused: the template is empty' : 'The template has text again');
		this.notify();
	}

	// Every discovery reports this, so listeners hear about a change only.
	setEmptySource(empty: EmptySource | null): void {
		if (empty === this._emptySource) {return;}
		this._emptySource = empty;
		logger.info(`Sync source: ${empty ?? 'has scans'}`);
		// While an error is showing, the pass that learned this is about to clear it;
		// repainting now would put the old error back on screen for a moment.
		if (this._status !== 'error') {this.notify();}
	}

	// Marks the end of a completed sync cycle with wall-clock time, always
	// notifying — setStatus alone skips notify when nothing changed, so a
	// force-sync that found nothing new (already 'synced', 0 pending) would
	// never reach listeners and the UI's "Last sync" time would stay frozen.
	recordSyncCompleted(pendingCount: number): void {
		this._status = 'synced';
		this._pendingCount = pendingCount;
		this._lastError = null;
		this._errorAlreadyShown = false;
		this._lastSyncCompletedAt = Date.now();
		logger.info(`Sync state: synced (${pendingCount} pending)`);
		this.notify();
	}

	// Records a sync failure with its real message and moves to the error state,
	// always notifying so the surfaced detail refreshes even on a repeat error.
	recordError(message: string, alreadyShown = false): void {
		this._errorAlreadyShown = alreadyShown;
		this._lastError = message;
		this._status = 'error';
		logger.warn(`Sync error: ${message}`);
		this.notify();
	}

	tryStartSync(): boolean {
		if (this._isSyncing) {return false;}
		this._isSyncing = true;
		return true;
	}

	setSyncing(syncing: boolean): void {
		this._isSyncing = syncing;
	}

	// Only a late listing that revealed unfinished work behind the previous
	// checkpoint can move it back. A restart must still see that work.
	advanceTimestamp(timestamp: string, before: string | null = null): void {
		if (timestamp > this._lastSyncTimestamp || (before !== null && this._lastSyncTimestamp >= before)) {
			this._lastSyncTimestamp = timestamp;
			logger.info(`Sync cursor set to ${timestamp}`);
			this.notify();
		}
	}
}
