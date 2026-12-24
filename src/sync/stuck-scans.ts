import type { ScanListing, ScanReference } from '@/sync/sync-backend';
import type { SyncError, SyncErrorType } from '@/errors/sync-error';

// Failures that come from the scan file itself: reading it again reads the same
// bytes, so only a changed file, a newer plugin or the user is worth another try.
const FOR_GOOD = new Set<SyncErrorType>(['schema_mismatch', 'scan_newer_version', 'scan_too_large', 'obsidian_version']);

// 'removed_from_note' comes from the look after writing (written-scans.ts), not from a try.
export type StuckReason = 'removed_from_note' | Extract<
	SyncErrorType,
	'schema_mismatch' | 'scan_newer_version' | 'scan_too_large' | 'folder_access' | 'vault_write_failed' | 'drive_error' | 'permission_denied' | 'note_busy'
>;
// Not in here: what clears by itself (network, a file still in the cloud) and what is
// wrong with the connection rather than with one scan.
const REASONS: ReadonlySet<StuckReason | SyncErrorType> = new Set<StuckReason>([
	'schema_mismatch', 'scan_newer_version', 'scan_too_large', 'folder_access', 'vault_write_failed', 'drive_error', 'permission_denied', 'note_busy',
]);

/** The reason when it is in the scan's own file, so that waiting does not help; else null. */
export function reasonInFile(error: SyncError): StuckReason | null {
	return FOR_GOOD.has(error.type) && REASONS.has(error.type) ? error.type as StuckReason : null;
}

export interface StuckScan {
	fileName: string;
	reason: StuckReason;
}

interface Entry {
	type: SyncErrorType;
	revision?: string;
	createdTime?: string;
	forGood: boolean;
	/** The user knows. */
	told: boolean;
}

/**
 * The scans that were tried and did not import, for as long as this session runs.
 * Nothing is stored: a folder lists them again after a restart, and on Google Drive the
 * saved cursor never passes one, so they are found and tried again then. That is what
 * makes "update the plugin to import it" true.
 */
export class StuckScans {
	private readonly entries = new Map<string, Entry>();

	/** For Settings: which files, and why. */
	get list(): StuckScan[] {
		return [...this.entries]
			.filter(([, { type }]) => REASONS.has(type))
			.map(([id, { type }]) => ({ fileName: `${id}.json`, reason: type as StuckReason }));
	}

	/** Upload time of the oldest one: progress is not saved past it. */
	get earliest(): string | null {
		return this.oldest(() => true);
	}

	/** The oldest one that is still to be tried again: no listing may begin after it. */
	get earliestPending(): string | null {
		return this.oldest(({ forGood }) => !forGood);
	}

	private oldest(which: (entry: Entry) => boolean): string | null {
		return [...this.entries.values()].filter(which).flatMap(({ createdTime }) => createdTime ?? []).sort()[0] ?? null;
	}

	has(scanId: string): boolean {
		return this.entries.has(scanId);
	}

	add(ref: ScanReference, error: SyncError): void {
		this.entries.set(ref.id, {
			type: error.type,
			revision: ref.revision,
			createdTime: ref.createdTime,
			forGood: !error.retriable && FOR_GOOD.has(error.type),
			told: true,
		});
	}

	delete(scanId: string): void {
		this.entries.delete(scanId);
	}

	/** Its file has not changed since it failed for a reason in the file itself. */
	failedForGood(ref: ScanReference): boolean {
		const entry = this.entries.get(ref.id);
		return entry !== undefined && entry.forGood && entry.revision === ref.revision;
	}

	/** The user was told about exactly this failure already. */
	isKnown(ref: ScanReference, error: SyncError): boolean {
		const entry = this.entries.get(ref.id);
		return entry !== undefined && entry.told && entry.type === error.type && entry.revision === ref.revision;
	}

	/** Drops what the listing would have shown if it still existed. */
	prune(listing: ScanListing): void {
		const listed = new Set(listing.map((ref) => ref.id));
		const { from = '' } = listing;
		for (const [id, { createdTime }] of this.entries) {
			if (!listed.has(id) && (createdTime === undefined || createdTime > from)) {
				this.entries.delete(id);
			}
		}
	}

	/** The user asked: everything is worth a try. */
	retryAll(): void {
		for (const entry of this.entries.values()) {
			entry.forGood = false;
			entry.told = false;
		}
	}
}
