import type { ScanReference } from '@/sync/sync-backend';

/**
 * The phone app uploads the scan JSON first and the photo second (with retries), so a JSON
 * can appear before its photo. Nothing is written until the photo is there. After this
 * window the user is told about it, and a scan that names no photo is imported as text.
 */
// Local folders (incl. iCloud): measured from when the plugin first sees the JSON.
export const PHOTO_WINDOW_MS = 60_000;
// Google Drive: measured from the JSON's Drive createdTime, so a multi-MB photo on
// mobile data, or an app backgrounded mid-upload, still arrives in time.
export const DRIVE_PHOTO_WINDOW_MS = 5 * 60_000;

/**
 * A test-only override supplier (settings.companionGraceOverrideMs, written at
 * runtime by E2E, stripped on load, no UI). Honored only as a SHORTER window, so
 * a tampered value can never hold a scan back longer than production would.
 */
export type GraceOverrideSupplier = () => unknown;

const MIN_OVERRIDE_MS = 1000;

function overrideMs(supplier: GraceOverrideSupplier | undefined, windowMs: number): number | null {
	const value = supplier?.();
	if (typeof value !== 'number' || !Number.isFinite(value) || value < MIN_OVERRIDE_MS || value >= windowMs) {
		return null;
	}
	return value;
}

// Scans that are opened one after the other become late one after the other. Those that
// are due this soon after the first one are said together with it, not one by one.
const TOGETHER_MS = 5_000;

// After the window the next tries come further and further apart, and stay at the last step.
const OVERDUE_MS = [1_000, 2_000, 5_000, 30_000, 60_000, 300_000, 600_000] as const;

// The end of a window that was over in an earlier look.
const OVER = 0;

interface Waiting {
	until: number;
	/** The scan file names a photo, so it waits for as long as it takes. */
	named: boolean;
	revision?: string;
}

/** The scans whose photo has not arrived. In memory only: a restart lists them again. */
export class PhotoWait {
	private readonly waiting = new Map<string, Waiting>();
	private timer: number | null = null;
	private paused = false;
	private overdueTries = 0;

	constructor(
		private readonly retry: () => Promise<void>,
		private readonly override?: GraceOverrideSupplier
	) {}

	get count(): number {
		return this.waiting.size;
	}

	/** Those the user should know about: their window is over. */
	get overdue(): string[] {
		return [...this.waiting].filter(([, { until }]) => until <= Date.now()).map(([id]) => id);
	}

	/** `overdue`. The first window that ends takes those with it that end within the next seconds. */
	endWindows(): string[] {
		const now = Date.now();
		if ([...this.waiting.values()].some(({ until }) => until !== OVER && until <= now)) {
			for (const scan of this.waiting.values()) {
				// One that names no photo keeps its whole window: after it the text is imported.
				if (scan.named && scan.until <= now + TOGETHER_MS) {scan.until = OVER;}
			}
		}
		return this.overdue;
	}

	has(id: string): boolean {
		return this.waiting.has(id);
	}

	/** Nothing about it changed since it was opened: still no photo listed. */
	isUnchanged(ref: ScanReference): boolean {
		const known = this.waiting.get(ref.id);
		return known !== undefined && known.named && ref.imagePath === '' && ref.revision !== undefined && ref.revision === known.revision;
	}

	/** False when a scan that names no photo has waited long enough. */
	wait(ref: ScanReference, named: boolean, windowMs = PHOTO_WINDOW_MS): boolean {
		const now = Date.now();
		const until = this.waiting.get(ref.id)?.until ?? this.windowEnd(now, windowMs, ref.createdTime);
		if (!named && now >= until) {
			return false;
		}
		this.waiting.set(ref.id, { until, named, revision: ref.revision });
		this.schedule();
		return true;
	}

	private windowEnd(now: number, windowMs: number, uploadedAt: string | undefined): number {
		const forced = overrideMs(this.override, windowMs);
		if (forced !== null) {
			return now + forced;
		}
		const uploaded = uploadedAt === undefined ? NaN : Date.parse(uploadedAt);
		if (Number.isNaN(uploaded)) {
			return now + windowMs;
		}
		// A source clock ahead of ours must not stretch the window past one full
		// window from now; a long-past upload still gets the folder floor, so this
		// never waits less than the first-sight window.
		const anchored = Math.min(uploaded, now) + windowMs;
		return Math.max(anchored, now + Math.min(PHOTO_WINDOW_MS, windowMs));
	}

	/** Drops every scan that is no longer listed. */
	retain(listed: ReadonlySet<string>): void {
		for (const id of this.waiting.keys()) {
			if (!listed.has(id)) {
				this.complete(id);
			}
		}
	}

	complete(id: string): void {
		this.waiting.delete(id);
		this.schedule();
	}

	pause(): void {
		this.paused = true;
		this.schedule();
	}

	resume(): void {
		this.paused = false;
		this.schedule();
	}

	// The next window that ends, or the next try for one that is over: whichever comes first.
	// One that waits for good must not keep another from being shown or imported in time.
	private schedule(): void {
		if (this.timer !== null) {
			window.clearTimeout(this.timer);
			this.timer = null;
		}
		if (this.paused || this.waiting.size === 0) {
			this.overdueTries = 0;
			return;
		}
		const now = Date.now();
		const left = [...this.waiting.values()].map(({ until }) => until - now);
		const waits = left.filter((ms) => ms > 0).map((ms) => Math.max(OVERDUE_MS[0], ms));
		if (waits.length < left.length) {
			waits.push(OVERDUE_MS[Math.min(this.overdueTries, OVERDUE_MS.length - 1)]!);
		}
		this.timer = window.setTimeout(() => {
			this.timer = null;
			this.overdueTries++;
			// A busy or offline engine may decline a pass: then the next one comes later.
			void this.retry().finally(() => this.schedule());
		}, Math.min(...waits));
	}
}
