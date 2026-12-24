import { renderTemplate } from '@/notes/template-engine';
import type { TemplateContext } from '@/notes/template-engine';

// Stands in for the photo's path while a template is rendered. A scan text that
// contained it would only be naming its own photo.
const PHOTO = '\u0000papersync-photo\u0000';

// With no photo, the line that embeds it would be a broken `![[]]`. That whole line
// goes (with any callout, list or task marker, and a size or alias in it); an embed
// inside other text goes on its own.
const EMBED_LINE = /^[ \t]*(?:>[ \t]*)*(?:(?:[-*+]|\d+[.)])[ \t]*(?:\[.\][ \t]*)?)?!\[\[(?:\|[^\]\n]*)?\]\][ \t]*\r?$/;
const INLINE_EMBED = /[ \t]*!\[\[(?:\|[^\]\n]*)?\]\]/g;

interface PhotoLine {
	/** Index in `lines` of the line to replace, or of the line it goes in front of. */
	at: number;
	/** What stands there without the photo; null when the line was left out. */
	without: string | null;
	/** The line as the template has it, with PHOTO for the path. */
	with: string;
}

/** A scan rendered without its photo, and where the photo belongs in it. */
export interface TextOnlyEntry {
	lines: string[];
	photoLines: PhotoLine[];
	/** Lines the template makes for any scan: they say nothing about which scan it is. */
	fixed: Set<string>;
}

function renderLines(template: string, context: TemplateContext): string[] {
	return renderTemplate(template, { ...context, ps_image_file: PHOTO }).split('\n');
}

function withoutPhoto(line: string): string | null {
	const empty = line.split(PHOTO).join('');
	return EMBED_LINE.test(empty) ? null : empty.replace(INLINE_EMBED, '');
}

export function renderWithoutPhoto(template: string, context: TemplateContext): TextOnlyEntry {
	const wordless = renderLines(template, { ...context, ps_markdown: '', ps_title: '', ps_summary: '' });
	const entry: TextOnlyEntry = { lines: [], photoLines: [], fixed: new Set(wordless.map((line) => withoutPhoto(line) ?? '')) };
	for (const line of renderLines(template, context)) {
		const without = withoutPhoto(line);
		if (line.includes(PHOTO)) {
			entry.photoLines.push({ at: entry.lines.length, without, with: line });
		}
		if (without !== null) {
			entry.lines.push(without);
		}
	}
	// A note never keeps blank lines at the end of a scan. A photo that stood below
	// some brings them along.
	while (entry.lines.length > 0 && entry.lines[entry.lines.length - 1]!.trim() === '') {
		entry.lines.pop();
	}
	for (const photo of entry.photoLines) {
		const cut = photo.at - entry.lines.length;
		if (cut > 0) {
			photo.at = entry.lines.length;
			photo.with = '\n'.repeat(cut) + photo.with;
		}
	}
	return entry;
}

// Ticking a task is what people do with a scanned list, so a task counts as the same
// line whatever its box holds, with or without the date the Tasks plugin adds.
const TASK_BOX = /^((?:[ \t]*>)*[ \t]*(?:[-*+]|\d+[.)])[ \t]+\[).(?=\])/;
const TASK_DONE_DATE = / ✅ \d{4}-\d{2}-\d{2}$/;

function comparable(line: string): string {
	return line.replace(TASK_BOX, '$1 ').replace(TASK_DONE_DATE, '');
}

// Past the end of the note there is no line, and that equals nothing.
function sameLine(inNote: string | undefined, imported: string): boolean {
	return inNote !== undefined && comparable(inNote) === comparable(imported);
}

// Line numbers of the lines that appear exactly once.
function uniqueLines(lines: string[]): Map<string, number> {
	const seen = new Map<string, number>();
	const repeated = new Set<string>();
	lines.forEach((line, index) => {
		if (seen.has(line)) {repeated.add(line);}
		seen.set(line, index);
	});
	for (const line of repeated) {seen.delete(line);}
	return seen;
}

// Finds the scan's text in a note by its lines, not by its position: the user may have
// written above it, ticked its tasks or edited part of it since. An anchor is a line of
// the scan's own words that exists once in the scan and once in the note. A heading or
// a "Source" line is not one: the next scan of the day has the same.
//
// From the nearest anchor the photo's line is counted off, and the line next to it has
// to be the one that was there on import. Lines added or removed in between, a second
// copy of the text, or text that is gone all make that fail, and then there is no
// place: never a guess.
function findPlace(entry: TextOnlyEntry, note: string[], photo: PhotoLine): number | null {
	const { lines } = entry;
	const inEntry = uniqueLines(lines.map(comparable));
	const inNote = uniqueLines(note.map(comparable));
	const anchors = lines
		.map((line, index) => ({ line: comparable(line), index }))
		.filter(({ line }) => line.trim() !== '' && !entry.fixed.has(line) && inEntry.has(line) && inNote.has(line));
	const above = anchors.filter(({ index }) => index < photo.at).pop();
	const below = anchors.find(({ index }) => index >= photo.at);

	for (const anchor of [above, below]) {
		if (!anchor) {continue;}
		const place = inNote.get(anchor.line)! + photo.at - anchor.index;
		const fits = photo.without !== null
			? note[place] === photo.without
			: anchor === above
				? sameLine(note[place - 1], lines[photo.at - 1]!)
				: sameLine(note[place], lines[photo.at]!);
		if (fits) {return place;}
	}
	return null;
}

/**
 * The note with the photo put where the template has it, or null when the scan's text
 * cannot be found for certain.
 */
export function placePhoto(note: string, entry: TextOnlyEntry, imagePath: string): string | null {
	const lines = note.split('\n');
	const places: Array<{ place: number; photo: PhotoLine }> = [];
	for (const photo of entry.photoLines) {
		const place = findPlace(entry, lines, photo);
		if (place === null) {return null;}
		places.push({ place, photo });
	}
	// From the bottom up, so earlier line numbers stay right.
	for (const { place, photo } of places.reverse()) {
		lines.splice(place, photo.without === null ? 0 : 1, photo.with.split(PHOTO).join(imagePath));
	}
	return lines.join('\n');
}
