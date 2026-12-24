import { getFrontMatterInfo } from 'obsidian';
import { noteProperties } from '@/notes/scan-records';
import type { TemplateContext } from '@/notes/template-engine';
import { flattenLine, neutralizeTemplater } from '@/notes/untrusted-text';

const PLACEHOLDER = /\{\{(\w+)\}\}/g;
const HELD = /papersync-value-(\w+)-/g;
const HELD_IN_A_NAME = /"(?:[^"\\]|\\.)*papersync-value-(?:[^"\\]|\\.)*":/;

/** A note template taken apart: its properties, and what goes into the note's text. */
export interface SplitTemplate {
	body: string;
	/** The properties filled in for a scan, without those that name its photo. */
	properties(context: TemplateContext): Record<string, unknown>;
	/** Those that name its photo, which can arrive later. */
	photoProperties(context: TemplateContext): Record<string, unknown>;
}

// A property is data, not Markdown: nothing in it is escaped.
function fill(text: string, context: TemplateContext): unknown {
	const values = new Map(Object.entries(context) as Array<[string, string | number]>);
	if (text === 'papersync-value-ps_confidence-') {return context.ps_confidence;}
	return text.replace(HELD, (_match, name: string) => neutralizeTemplater(flattenLine(String(values.get(name) ?? `{{${name}}}`))));
}

// Whether a template opens with properties is decided by the template alone, before any
// scan is filled in: a closed block that reads as properties and does not hold the scan's
// text. The values are filled in afterwards, one by one, so whatever a scan says, it can
// neither add a property nor end the block. Anything else ("---" as a divider) is text.
export function splitTemplate(template: string): SplitTemplate {
	const info = getFrontMatterInfo(template);
	const block = info.exists && !info.frontmatter.includes('{{ps_markdown}}')
		? noteProperties(template.replace(PLACEHOLDER, 'papersync-value-$1-'))
		: null;
	const json = JSON.stringify(block);
	if (block === null || HELD_IN_A_NAME.test(json)) {
		return { body: template, properties: () => ({}), photoProperties: () => ({}) };
	}
	const filled = (context: TemplateContext, ofPhoto: boolean): Record<string, unknown> => {
		const chosen = Object.entries(block).filter(([, value]) => JSON.stringify(value).includes('papersync-value-ps_image_file-') === ofPhoto);
		return JSON.parse(JSON.stringify(Object.fromEntries(chosen)), (_name, value: unknown) =>
			(typeof value === 'string' ? fill(value, context) : value)) as Record<string, unknown>;
	};
	return {
		body: template.slice(info.contentStart).replace(/^(?:[ \t]*\r?\n)+/, ''),
		properties: (context) => filled(context, false),
		photoProperties: (context) => filled(context, true),
	};
}
