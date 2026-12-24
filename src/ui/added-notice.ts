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

function show(app: App, text: string, linkText: string, path: string, duration = ADDED_NOTICE_MS): void {
	new Notice(createFragment((content) => {
		content.append(text);
		const link = createEl('a', { text: linkText, href: '#' });
		link.addEventListener('click', (event) => {
			event.preventDefault();
			void openNote(app, path, event);
		});
		content.append(link);
	}), duration);
}

function showAdded(
	app: App,
	notes: string[],
	toNote: (count: number) => string,
	toNotes: (count: number, notes: number) => string
): void {
	const last = notes[notes.length - 1]!;
	const noteCount = new Set(notes).size;
	if (noteCount === 1) {
		show(app, toNote(notes.length), noteName(last), last);
	} else {
		show(app, toNotes(notes.length, noteCount), STRINGS.NOTICE_OPEN_LAST_NOTE, last);
	}
}

/**
 * Says where imported scans went, with a link to the note. A scan goes to the note
 * of the day its page was photographed, which is often not today's, so "1 new note"
 * left the user looking for it. `notes` holds one note path per scan, oldest first.
 */
export function showScansAdded(app: App, notes: string[]): void {
	showAdded(app, notes, STRINGS.NOTICE_ADDED_TO_NOTE, STRINGS.NOTICE_ADDED_TO_NOTES);
}

/** The same for photos that were added to scans already in their notes. */
export function showPhotosAdded(app: App, notes: string[]): void {
	showAdded(app, notes, STRINGS.NOTICE_PHOTO_ADDED_TO_NOTE, STRINGS.NOTICE_PHOTOS_ADDED_TO_NOTES);
}

/** A photo whose place in the note is no longer certain. Stays until it is clicked. */
export function showPhotoNotPlaced(app: App, path: string, imageName: string): void {
	show(app, STRINGS.NOTICE_PHOTO_NOT_PLACED(imageName), noteName(path), path, 0);
}
