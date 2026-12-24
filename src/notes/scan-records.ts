import { getFrontMatterInfo, parseYaml } from 'obsidian';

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
