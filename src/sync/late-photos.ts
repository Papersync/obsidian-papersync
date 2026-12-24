import type { App, TFile } from 'obsidian';
import type { ScanReference, SyncBackend } from '@/sync/sync-backend';
import type { NoteCreator } from '@/notes/note-creator';
import { notesMissingPhotos } from '@/notes/scan-records';
import { showPhotoNotPlaced, showPhotosAdded } from '@/ui/added-notice';
import { isSyncError } from '@/errors/error-handler';
import { retryPause } from '@/sync/retry-schedule';
import { errorMessage } from '@/utils/error-message';
import { logger } from '@/utils/logger';

// A backend that is asked over the network (Drive) is not asked at every poll: often
// while a photo of this session is still on its way, else once an hour.
const CHECK_SOON_MS = 5 * 60_000;
const CHECK_LATER_MS = 60 * 60_000;
// The computer that imported the text adds the photo at once. Any other one that sees
// it leaves it this long first, so two running computers do not both edit the note.
export const OTHER_COMPUTER_WAIT_MS = 2 * 60_000;

/**
 * Adds photos that arrive after their scan's text was imported. Which scans still
 * wait for one is read from the notes themselves (papersync-missing-photos), so it
 * works on any computer with the vault, after a restart, and in a renamed note.
 */
export class LatePhotos {
	// Scans whose text this session imported without a photo.
	private readonly importedHere = new Set<string>();
	private readonly firstSeen = new Map<string, number>();
	private nextCheck = 0;
	private running = false;
	private again = false;
	private timer: number | null = null;
	private failures = 0;

	constructor(
		private readonly app: App,
		private readonly backend: SyncBackend,
		private readonly notes: NoteCreator,
		private readonly isActive: () => boolean
	) {}

	importedWithoutPhoto(scanId: string): void {
		this.importedHere.add(scanId);
		this.nextCheck = Math.min(this.nextCheck, Date.now() + CHECK_SOON_MS);
	}

	stop(): void {
		if (this.timer !== null) {
			window.clearTimeout(this.timer);
			this.timer = null;
		}
	}

	/** Looks for photos to add. True when it told the user about any. Never throws. */
	async run(manual: boolean): Promise<boolean> {
		if (this.running) {
			this.again = true;
			return false;
		}
		this.running = true;
		let told = false;
		try {
			do {
				this.again = false;
				told = await this.pass(manual) || told;
			} while (this.again && this.isActive());
		} catch (err) {
			// The next pass tries again; the scans themselves are safe in their notes.
			logger.warn(`Looking for late photos failed: ${errorMessage(err)}`);
		} finally {
			this.running = false;
		}
		return told;
	}

	private async pass(manual: boolean): Promise<boolean> {
		if (!this.backend.findScans || !this.notes.config.downloadImages) {return false;}
		if (this.backend.polls && !manual && Date.now() < this.nextCheck) {return false;}
		const waiting = notesMissingPhotos(this.app);
		if (waiting.size === 0) {return false;}

		const refs = await this.backend.findScans([...waiting.keys()]);
		this.nextCheck = Date.now() + (this.importedHere.size > 0 ? CHECK_SOON_MS : CHECK_LATER_MS);

		const addedTo: string[] = [];
		let told = false;
		let failed = false;
		for (const ref of refs) {
			if (!this.isActive()) {break;}
			if (ref.imagePath === '' || !this.isDue(ref.id, manual)) {continue;}
			try {
				told = await this.add(ref, waiting.get(ref.id)!, addedTo) || told;
			} catch (err) {
				logger.warn(`Could not add the photo of scan ${ref.id}: ${errorMessage(err)}`);
				failed ||= isSyncError(err) && err.retriable;
			}
		}
		// A folder does not list them again by itself.
		if (failed && !this.backend.polls) {
			this.runIn(retryPause(this.failures++));
		} else {
			this.failures = 0;
		}
		if (addedTo.length > 0) {
			showPhotosAdded(this.app, addedTo);
		}
		return told || addedTo.length > 0;
	}

	private isDue(scanId: string, manual: boolean): boolean {
		if (manual || this.importedHere.has(scanId)) {return true;}
		const seen = this.firstSeen.get(scanId) ?? Date.now();
		this.firstSeen.set(scanId, seen);
		const left = seen + OTHER_COMPUTER_WAIT_MS - Date.now();
		if (left <= 0) {return true;}
		this.runIn(left);
		return false;
	}

	private runIn(ms: number): void {
		this.timer ??= window.setTimeout(() => {
			this.timer = null;
			this.nextCheck = 0;
			void this.run(false);
		}, ms);
	}

	private async add(ref: ScanReference, files: TFile[], addedTo: string[]): Promise<boolean> {
		const scanFile = await this.backend.fetchScan(ref);
		const image = await this.backend.fetchImage(ref);
		// Gone again, or a file that has only just been created: not there yet.
		if (image === null || image.byteLength === 0) {return false;}
		let told = false;
		for (const file of files) {
			const { outcome, imageName } = await this.notes.addPhoto(file, scanFile, image, ref.id);
			if (outcome === 'added') {
				addedTo.push(file.path);
			} else if (outcome === 'unclear') {
				showPhotoNotPlaced(this.app, file.path, imageName);
				told = true;
			}
		}
		this.importedHere.delete(ref.id);
		this.firstSeen.delete(ref.id);
		return told;
	}
}
