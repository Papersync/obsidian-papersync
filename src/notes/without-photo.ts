import { renderTemplate } from '@/notes/template-engine';
import type { TemplateContext } from '@/notes/template-engine';

// Stands in for the photo's path while a template is rendered. Scan text never holds it:
// keepInert takes the zero characters out.
const PHOTO = '\u0000papersync-photo\u0000';

// With no photo, the line that embeds it would be a broken `![[]]`. That whole line
// goes (with any callout, list or task marker, and a size or alias in it); an embed
// inside other text goes on its own.
const EMBED_LINE = /^[ \t]*(?:>[ \t]*)*(?:(?:[-*+]|\d+[.)])[ \t]*(?:\[.\][ \t]*)?)?!\[\[(?:\|[^\]\n]*)?\]\][ \t]*\r?$/;
const INLINE_EMBED = /(?<![ \t])[ \t]*!\[\[(?:\|[^\]\n]*)?\]\]/g;
const QUOTED = /^[ \t]*>/;
const CALLOUT_TITLE = /^[ \t]*>[ \t]*\[!/;

function withoutPhoto(line: string): string | null {
	const empty = line.split(PHOTO).join('');
	return EMBED_LINE.test(empty) ? null : empty.replace(INLINE_EMBED, '');
}

/**
 * The lines of a scan that has no photo. A callout that was there for the photo alone goes
 * as a whole: without content, Obsidian shows it as a bare bar that can't be folded. Not
 * when its title was filled in for this scan: that would lose what it says.
 */
export function renderWithoutPhoto(template: string, context: TemplateContext): string[] {
	const lines = renderTemplate(template, { ...context, ps_image_file: PHOTO }).split('\n');
	const written = new Set(template.split('\n'));
	const kept: string[] = [];
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		if (CALLOUT_TITLE.test(line) && written.has(line)) {
			let end = i + 1;
			while (QUOTED.test(lines[end] ?? '')) {end++;}
			const inside = lines.slice(i + 1, end).filter((quoted) => !/^[ \t>]*$/.test(quoted));
			if (inside.length > 0 && inside.every((quoted) => quoted.includes(PHOTO) && withoutPhoto(quoted) === null)) {
				i = end - 1;
				continue;
			}
		}
		const without = line.includes(PHOTO) ? withoutPhoto(line) : line;
		if (without !== null) {kept.push(without);}
	}
	while (kept.length > 0 && kept[kept.length - 1]!.trim() === '') {kept.pop();}
	return kept;
}
