import { getFrontMatterInfo, parseYaml } from 'obsidian';
import type { App, TFile } from 'obsidian';

// What the plugin knows about a scan in a note is written in that note, in its
// properties, and nowhere else. So it travels with the vault to every computer, moves
// when the note is renamed, and is gone when the user deletes it.

// The scans written into this note, by scan id (its file name without extension).
export const SCANS_PROPERTY = 'papersync-scans';
// Those among them whose photo had not arrived: only their text is in the note.
export const MISSING_PHOTOS_PROPERTY = 'papersync-missing-photos';

type RecordProperty = typeof SCANS_PROPERTY | typeof MISSING_PHOTOS_PROPERTY;

// The ids a property lists: a list, a lone scalar, or nothing.
export function listedIds(value: unknown): string[] {
	return [value].flat().filter((id) => id != null).map(String);
}

/**
 * A note's properties: {} when it has none, null when what stands between the "---" lines
 * at its top is something else (text between two dividers, a list, broken YAML). Obsidian
 * would put new properties in the place of that, so it must not be asked to write any.
 */
export function noteProperties(content: string): Record<string, unknown> | null {
	const info = getFrontMatterInfo(content);
	if (!info.exists || info.frontmatter.trim() === '') {return {};}
	try {
		const block: unknown = parseYaml(info.frontmatter);
		return typeof block === 'object' && block !== null && !Array.isArray(block) ? block as Record<string, unknown> : null;
	} catch {
		return null;
	}
}

// Whether the note text's own frontmatter lists the id. Unreadable YAML lists nothing.
export function frontmatterLists(content: string, property: RecordProperty, scanId: string): boolean {
	return listedIds(noteProperties(content)?.[property]).includes(scanId);
}

/** Adds an id to a property inside processFrontMatter, never twice. */
export function addToProperty(frontmatter: Record<string, unknown>, property: RecordProperty, scanId: string): void {
	const current = [frontmatter[property]].flat().filter((id) => id != null);
	if (!current.map(String).includes(scanId)) {
		frontmatter[property] = [...current, scanId];
	}
}

/** Adds what a scan's template brings: the note's own values stay, lists are joined. */
export function addMissingProperties(frontmatter: Record<string, unknown>, properties: Record<string, unknown>): void {
	for (const [name, value] of Object.entries(properties)) {
		const current = frontmatter[name];
		if (name === SCANS_PROPERTY || name === MISSING_PHOTOS_PROPERTY) {continue;}
		if (current == null) {
			frontmatter[name] = value;
		} else if (Array.isArray(current) && Array.isArray(value)) {
			frontmatter[name] = [...new Set<unknown>([...current as unknown[], ...value as unknown[]])];
		}
	}
}

/** Takes an id out of a property, and the property out of the note with its last id. */
export function removeFromProperty(frontmatter: Record<string, unknown>, property: RecordProperty, scanId: string): void {
	const rest = listedIds(frontmatter[property]).filter((id) => id !== scanId);
	if (rest.length > 0) {
		frontmatter[property] = rest;
	} else {
		delete frontmatter[property];
	}
}

// Every scan that some note in the vault lists. Read from Obsidian's metadata cache,
// so no note is opened for it. It only ever answers "this one is in": a scan that is
// not listed (its note was deleted, the property was edited, an old version imported
// it, or Obsidian has not read that note yet) is unknown, and its own file decides.
export function importedScans(app: App, except: TFile | null = null): Set<string> {
	const scans = new Set<string>();
	for (const file of app.vault.getMarkdownFiles()) {
		if (file === except) {continue;}
		const value: unknown = app.metadataCache.getFileCache(file)?.frontmatter?.[SCANS_PROPERTY];
		for (const id of listedIds(value)) {scans.add(id);}
	}
	return scans;
}

// The notes that miss a photo, by scan id. Read from Obsidian's metadata cache: no
// note is opened. A note the cache does not know yet is simply found later.
export function notesMissingPhotos(app: App): Map<string, TFile[]> {
	const notes = new Map<string, TFile[]>();
	for (const file of app.vault.getMarkdownFiles()) {
		const value: unknown = app.metadataCache.getFileCache(file)?.frontmatter?.[MISSING_PHOTOS_PROPERTY];
		for (const id of listedIds(value)) {
			notes.set(id, [...(notes.get(id) ?? []), file]);
		}
	}
	return notes;
}
