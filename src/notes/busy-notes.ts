import type { App, TFile } from 'obsidian';
import { createSyncError } from '@/errors/sync-error';

// Templater reads a new note, runs the commands in it, and writes the whole note back.
// A command can wait for the web, or for as long as the user leaves a question open.
// What anyone else wrote into the note meanwhile is gone after that write, so nothing
// is written into a note Templater has in hand.

const TEMPLATER_ID = 'templater-obsidian';
// Templater looks at a new note 300 ms after it was created.
const NEW_NOTE_MS = 1_000;
const POLL_MS = 200;
const WAIT_MS = 5_000;
// Only for a Templater that no longer says what it is working on: a new note with
// commands in it is left alone this long. After that nobody is going to run them.
const UNKNOWN_WAIT_MS = 10 * 60_000;

interface CommunityPlugins {
	enabledPlugins?: Set<string>;
	getPlugin(id: string): { templater?: { files_with_pending_templates?: unknown } } | null;
}

export class BusyNotes {
	// Notes that were still busy after a full wait: the next scan for one does not wait
	// as long again.
	private readonly waitedFor = new Set<string>();

	constructor(private readonly app: App) {}

	/** Resolves once the note may be written. Throws `note_busy` when that takes too long. */
	async settled(file: TFile): Promise<void> {
		const tries = this.waitedFor.has(file.path) ? 1 : WAIT_MS / POLL_MS;
		for (let i = 1; await this.isBusy(file); i++) {
			if (i >= tries) {
				this.waitedFor.add(file.path);
				throw createSyncError('note_busy', `Templater is still working on ${file.path}`);
			}
			await new Promise((resolve) => window.setTimeout(resolve, POLL_MS));
		}
		this.waitedFor.delete(file.path);
	}

	private async isBusy(file: TFile): Promise<boolean> {
		const { plugins } = this.app as unknown as { plugins?: CommunityPlugins };
		const templater = plugins?.enabledPlugins?.has(TEMPLATER_ID) ? plugins.getPlugin(TEMPLATER_ID) : null;
		if (!templater) {return false;}
		const age = Date.now() - file.stat.ctime;
		const youngerThan = (ms: number): boolean => age >= 0 && age < ms;
		const pending = templater.templater?.files_with_pending_templates;
		if (pending instanceof Set) {
			return pending.has(file.path) || youngerThan(NEW_NOTE_MS);
		}
		return youngerThan(NEW_NOTE_MS) || (youngerThan(UNKNOWN_WAIT_MS) && (await this.app.vault.read(file)).includes('<%'));
	}
}
