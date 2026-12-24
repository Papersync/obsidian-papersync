import { getFrontMatterInfo, parseYaml } from 'obsidian';
import { renderTemplate } from '@/notes/template-engine';
import type { TemplateContext } from '@/notes/template-engine';

const PLACEHOLDER = /\{\{\w+\}\}/g;
const HELD = /papersync-value-(\d+)-/g;
const PHOTO = '{{ps_image_file}}';

/** A note template taken apart: its properties, and what goes into the note's text. */
export interface SplitTemplate {
	body: string;
	/** The properties filled in for a scan. Without a photo, those that name it are left out. */
	properties(context: TemplateContext): Record<string, unknown>;
}

// Whether a template opens with properties is decided by the template alone, before any
// scan is filled in: a closed block that reads as properties and does not hold the scan's
// text. The values are filled in afterwards, one by one, so whatever a scan says, it can
// neither add a property nor end the block. Anything else ("---" as a divider) is text.
export function splitTemplate(template: string): SplitTemplate {
	const asText: SplitTemplate = { body: template, properties: () => ({}) };
	const info = getFrontMatterInfo(template);
	if (!info.exists || info.frontmatter.includes('{{ps_markdown}}')) {return asText;}

	const placeholders: string[] = [];
	const held = info.frontmatter.replace(PLACEHOLDER, (placeholder) => `papersync-value-${placeholders.push(placeholder) - 1}-`);
	let block: unknown;
	try {
		block = parseYaml(held);
	} catch {
		return asText;
	}
	if (typeof block !== 'object' || block === null || Array.isArray(block)) {return asText;}
	const entries = Object.entries(block as Record<string, unknown>);
	if (entries.some(([name]) => name.search(HELD) !== -1)) {return asText;}

	const fill = (value: unknown, context: TemplateContext): unknown => {
		if (Array.isArray(value)) {return value.map((item) => fill(item, context));}
		if (typeof value !== 'string') {return value;}
		const filled = value.replace(HELD, (_match, index: string) => renderTemplate(placeholders[Number(index)]!, context));
		return value.replace(HELD, (_match, index: string) => placeholders[Number(index)]!) === '{{ps_confidence}}' ? Number(filled) : filled;
	};
	const namesPhoto = (value: unknown): boolean =>
		[...JSON.stringify(value).matchAll(HELD)].some(([, index]) => placeholders[Number(index)] === PHOTO);
	return {
		body: template.slice(info.contentStart).replace(/^(?:[ \t]*\r?\n)+/, ''),
		properties: (context) => Object.fromEntries(entries
			.filter(([, value]) => context.ps_image_file !== '' || !namesPhoto(value))
			.map(([name, value]) => [name, fill(value, context)])),
	};
}
