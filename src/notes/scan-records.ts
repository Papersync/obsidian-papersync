import { getFrontMatterInfo, parseYaml } from 'obsidian';
import type { App, TFile } from 'obsidian';

// What the plugin knows about a scan in a note is written in that note, in its
// properties, and nowhere else. So it travels with the vault to every computer, moves
// when the note is renamed, and is gone when the user deletes it.

// The scans written into this note, by scan id (its file name without extension).
export const SCANS_PROPERTY = 'papersync-scans';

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
export function listsScan(content: string, scanId: string): boolean {
	return listedIds(noteProperties(content)?.[SCANS_PROPERTY]).includes(scanId);
}

/** Lists a scan inside processFrontMatter, never twice. */
export function addScan(frontmatter: Record<string, unknown>, scanId: string): void {
	const current = [frontmatter[SCANS_PROPERTY]].flat().filter((id) => id != null);
	if (!current.map(String).includes(scanId)) {
		frontmatter[SCANS_PROPERTY] = [...current, scanId];
	}
}

/** Adds what a scan's template brings: the note's own values stay, lists are joined. */
export function addMissingProperties(frontmatter: Record<string, unknown>, properties: Record<string, unknown>): void {
	for (const [name, value] of Object.entries(properties)) {
		const current = frontmatter[name];
		if (name === SCANS_PROPERTY) {continue;}
		if (current == null) {
			frontmatter[name] = value;
		} else if (Array.isArray(current) && Array.isArray(value)) {
			frontmatter[name] = [...new Set<unknown>([...current as unknown[], ...value as unknown[]])];
		}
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
