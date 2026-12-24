import { Keymap, Notice, TFile } from 'obsidian';
import type { App } from 'obsidian';
import { STRINGS } from '@/utils/strings';

// Long enough to read a note name and reach for it.
const ADDED_NOTICE_MS = 10_000;

function noteName(path: string): string {
	return path.slice(path.lastIndexOf('/') + 1).replace(/\.md$/, '');
}

async function openNote(app: App, path: string, event: MouseEvent): Promise<void> {
	const file = app.vault.getAbstractFileByPath(path);
	if (!(file instanceof TFile)) {
		// Moved or deleted since. Opening it as a link would create an empty note.
		new Notice(STRINGS.NOTICE_NOTE_GONE(noteName(path)));
		return;
	}
	const leaf = app.workspace.getLeaf(Keymap.isModEvent(event));
	await leaf.openFile(file);
	// The message may have been shown in the Settings window, with the note behind it.
	leaf.getContainer().win.focus();
}

function show(app: App, text: string, linkText: string, path: string): void {
	new Notice(createFragment((content) => {
		content.append(text);
		const link = createEl('a', { text: linkText, href: '#' });
		link.addEventListener('click', (event) => {
			event.preventDefault();
			void openNote(app, path, event);
		});
		content.append(link);
	}), ADDED_NOTICE_MS);
}

/**
 * Says where imported scans went, with a link to the note. A scan goes to the note
 * of the day its page was photographed, which is often not today's, so "1 new note"
 * left the user looking for it. `notes` holds one note path per scan, oldest first.
 */
export function showScansAdded(app: App, notes: string[]): void {
	const last = notes[notes.length - 1]!;
	const noteCount = new Set(notes).size;
	if (noteCount === 1) {
		show(app, STRINGS.NOTICE_ADDED_TO_NOTE(notes.length), noteName(last), last);
	} else {
		show(app, STRINGS.NOTICE_ADDED_TO_NOTES(notes.length, noteCount), STRINGS.NOTICE_OPEN_LAST_NOTE, last);
	}
}
