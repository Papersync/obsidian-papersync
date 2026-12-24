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

/** The line without what ticking its task changes. Below an open divider "---" is written as "***". */
export function comparable(line: string): string {
	if (/^(?:---|\*\*\*)[ \t]*$/.test(line)) {return '---';}
	return line.replace(TASK_BOX, '$1 ').replace(TASK_DONE_DATE, '');
}

const ANY_SCAN_PHOTO = /!\[\[[^\]\n]*papersync-[^\]\n]*\.(?:jpg|png)/;

// The first line with text in it, from an index on, up or down.
function nextText(lines: string[], from: number, step: 1 | -1): string | undefined {
	let i = from;
	while (lines[i]?.trim() === '') {i += step;}
	return lines[i];
}

// Finds the scan's text in a note by its lines, not by its position: the user may have
// written above it, ticked its tasks or edited part of it since. The text is laid over
// the note at every height, and it is this scan's when more than half of its own lines
// are there. A heading or a "Source" line is not one of those: the next scan of the day
// has the same. A scan without words has only such lines, so all of them have to match.
//
// Around the photo's line, the template's lines have to be the ones that were there on
// import, and no other scan's photo may be. Lines added or removed in between, text that
// is gone or that fits in two places all make that fail, and then there is no place:
// never a guess.
function findPlace(entry: TextOnlyEntry, noteLines: string[], photo: PhotoLine): number | null {
	const scan = entry.lines.map(comparable);
	const note = noteLines.map(comparable);
	const fixed = new Set([...entry.fixed].map(comparable));
	const texts = [...scan.keys()].filter((i) => scan[i]!.trim() !== '');
	const own = texts.filter((i) => !fixed.has(scan[i]!));
	const [proof, needed] = own.length > 0 ? [own, Math.floor(own.length / 2) + 1] : [texts, texts.length];
	if (needed === 0) {return null;}

	const inLine = photo.without !== null;
	const after = inLine ? 1 : 0;
	const fits = (place: number): boolean => {
		if (inLine && noteLines[place] !== photo.without) {return false;}
		const around = [
			[nextText(scan, photo.at - 1, -1), nextText(note, place - 1, -1)],
			[nextText(scan, photo.at + after, 1), nextText(note, place + after, 1)],
		];
		if (around.some(([, there]) => there !== undefined && ANY_SCAN_PHOTO.test(there))) {return false;}
		const beside = around.filter(([imported]) => imported !== undefined);
		return beside.every(([imported, there]) => there === imported || !fixed.has(imported!))
			&& (inLine || beside.some(([imported, there]) => there === imported));
	};

	const places: number[] = [];
	for (let top = -photo.at; top + photo.at <= note.length; top++) {
		if (proof.filter((i) => note[top + i] === scan[i]).length >= needed && fits(top + photo.at)) {
			places.push(top + photo.at);
		}
	}
	return places.length === 1 ? places[0]! : null;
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
