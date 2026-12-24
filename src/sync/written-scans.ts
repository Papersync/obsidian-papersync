import type { StuckReason, StuckScan } from '@/sync/stuck-scans';

/** A scan this computer has just written into a note and not looked at since. */
export interface WrittenScan {
	id: string;
	/** The note, as it was called then. */
	path: string;
	/** The note was written. False only if Obsidian went away in the middle of it. */
	wrote: boolean;
	/** The scan's own file says that it is imported. */
	marked: boolean;
	/** It was gone at the last look and has been written once more. */
	again: boolean;
	/** Gone a second time, or it can't be written again: it is left to the user. */
	stopped?: StuckReason;
}

/** How long after writing a scan its note is looked at once more. Longer than a plugin
 * needs to start on a new note; one that is at work then is waited for. */
export const LOOK_AFTER_MS = 10_000;

interface Saved {
	source: string;
	scans: WrittenScan[];
}

export interface WrittenStore {
	load(): unknown;
	save(saved: Saved | null): void;
}

const NOWHERE: WrittenStore = { load: () => null, save: (saved) => saved };

/**
 * What a note says a moment after it was written is not certain: another plugin that
 * was filling the note in can put its older copy back. So every scan is looked for once
 * more, some seconds later or at the next start, and this holds the ones still to be
 * looked at. It is kept on this computer and saved before the note is touched, so quitting
 * at any moment neither loses a scan nor doubles it. A scan that was seen in its note is
 * dropped from here: from then on the note is the only record.
 */
export class WrittenScans {
	private scans = new Map<string, WrittenScan>();
	private source = '';
	// When each was written, or found again at the start.
	private readonly since = new Map<string, number>();

	constructor(private readonly store: WrittenStore = NOWHERE) {}

	/** Records of another folder or account mean nothing here. */
	open(source: string): void {
		const saved = this.store.load() as Partial<Saved> | null;
		if (this.source === '' && saved?.source === source && Array.isArray(saved.scans)) {
			for (const scan of saved.scans) {this.put(scan);}
		} else if (this.source !== source) {
			this.scans.clear();
		}
		this.source = source;
		this.save();
	}

	get(scanId: string): WrittenScan | undefined {
		return this.scans.get(scanId);
	}

	has(scanId: string): boolean {
		return this.scans.has(scanId);
	}

	/** The ones whose time has come. */
	get due(): WrittenScan[] {
		return this.waiting.filter(({ id }) => this.timeLeft(id) <= 0);
	}

	/** How long until the first of them is to be looked at; null when there is none. */
	get nextIn(): number | null {
		const left = this.waiting.map(({ id }) => this.timeLeft(id));
		return left.length === 0 ? null : Math.max(0, Math.min(...left));
	}

	private get waiting(): WrittenScan[] {
		return [...this.scans.values()].filter(({ stopped }) => stopped === undefined);
	}

	// A clock that was set back must not put it off for hours.
	private timeLeft(scanId: string): number {
		const passed = Date.now() - this.since.get(scanId)!;
		return passed < 0 ? 0 : LOOK_AFTER_MS - passed;
	}

	/** For Settings: the ones left to the user. */
	get stopped(): StuckScan[] {
		return [...this.scans.values()].flatMap(({ id, stopped }) => stopped === undefined ? [] : { fileName: `${id}.json`, reason: stopped });
	}

	/** Written just now: its time starts. */
	put(scan: WrittenScan): void {
		this.since.set(scan.id, Date.now());
		this.scans.set(scan.id, scan);
		this.save();
	}

	change(scanId: string, change: Partial<WrittenScan>): void {
		const scan = this.scans.get(scanId);
		if (!scan) {return;}
		this.scans.set(scanId, { ...scan, ...change });
		this.save();
	}

	drop(scanId: string): void {
		if (this.scans.delete(scanId)) {this.save();}
	}

	/** The user asked: worth another try. */
	retryStopped(): void {
		for (const { id, stopped } of this.scans.values()) {
			if (stopped === undefined) {continue;}
			this.change(id, { stopped: undefined, again: false });
			this.since.set(id, 0);
		}
	}

	private save(): void {
		this.store.save(this.scans.size === 0 ? null : { source: this.source, scans: [...this.scans.values()] });
	}
}
