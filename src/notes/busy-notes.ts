import type { App, TFile } from 'obsidian';
import { createSyncError } from '@/errors/sync-error';

// Templater reads a new note, runs the commands in it, and writes the whole note back.
// A command can wait for the web, or for as long as the user leaves a question open.
// Writing into the note meanwhile would be for nothing, so the import waits a little.
// This is a courtesy, not a guarantee: timers can be late and other plugins do the same
// unseen. What makes sure that a scan arrived is the look afterwards (SyncEngine).

const TEMPLATER_ID = 'templater-obsidian';
// Templater looks at a new note 300 ms after it was created.
const NEW_NOTE_MS = 1_000;
const POLL_MS = 200;
const WAIT_MS = 5_000;

interface CommunityPlugins {
	/** The plugin when it is running, else null. */
	getPlugin(id: string): { templater?: { files_with_pending_templates?: unknown } } | null;
}

function busyError(path: string): Error {
	return createSyncError('note_busy', `Templater is still working on ${path}`);
}

export class BusyNotes {
	// Notes that were still busy after a full wait: the next scan for one does not wait
	// as long again.
	private readonly waitedFor = new Set<TFile>();
	// What a note was called when it was made. A template can move or rename its own note,
	// and Templater goes on calling it by that name until it is done.
	private readonly madeAs = new WeakMap<TFile, string>();
	// Notes that were moved that way, by the path they were made under.
	private readonly moved = new Map<string, TFile>();

	constructor(private readonly app: App) {}

	/** The note made under this path, when its own template moved it away. */
	movedFrom(path: string): TFile | null {
		const file = this.moved.get(path);
		return file && this.app.vault.getAbstractFileByPath(file.path) === file ? file : null;
	}

	made(file: TFile): void {
		this.madeAs.set(file, file.path);
	}

	/** Resolves once the note may be written. Throws `note_busy` when that takes too long. */
	async settled(file: TFile): Promise<void> {
		const tries = this.waitedFor.has(file) ? 1 : WAIT_MS / POLL_MS;
		// A note that was busy has to be free twice in a row: when Obsidian stalls, this timer
		// can run before the one Templater starts with.
		let free = 1;
		for (let i = 1; ; i++) {
			free = this.isBusy(file) ? 0 : free + 1;
			const madeAs = this.madeAs.get(file);
			if (madeAs !== undefined && madeAs !== file.path) {this.moved.set(madeAs, file);}
			if (free > 1) {break;}
			if (i >= tries) {
				this.waitedFor.add(file);
				throw busyError(file.path);
			}
			await new Promise((resolve) => window.setTimeout(resolve, POLL_MS));
		}
		this.waitedFor.delete(file);
	}

	/**
	 * Throws while a question is open in a note this plugin waited for. Another new note
	 * from the same template would open another one, a day at a time, and leave every one
	 * of those notes unfinished if the user quits instead of answering.
	 */
	refuseMoreQuestions(noteText: string): void {
		const { pending } = this;
		if (pending === null || !noteText.includes('<%')) {return;}
		const open = [...this.waitedFor].find((file) => this.isPending(file, pending));
		if (open) {throw busyError(open.path);}
	}

	isBusy(file: TFile): boolean {
		const { pending } = this;
		if (pending === null) {return false;}
		// The time on a new file can be a moment ahead of the clock. Hours ahead means that the
		// clock was set back.
		return this.isPending(file, pending) || Math.abs(Date.now() - file.stat.ctime) < NEW_NOTE_MS;
	}

	private isPending(file: TFile, pending: Set<unknown>): boolean {
		return pending.has(file.path) || pending.has(this.madeAs.get(file));
	}

	// The notes Templater is working on, null when it is off or does not say.
	private get pending(): Set<unknown> | null {
		const { plugins } = this.app as unknown as { plugins?: CommunityPlugins };
		const paths = plugins?.getPlugin(TEMPLATER_ID)?.templater?.files_with_pending_templates;
		return paths instanceof Set ? paths : null;
	}
}
