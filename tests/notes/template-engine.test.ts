import { renderTemplate, TemplateContext } from '@/notes/template-engine';

const defaultContext: TemplateContext = {
	ps_scan_date: '2026-04-12T14:30:00.000Z',
	ps_scan_date_short: '2026-04-12',
	ps_scan_time: '2:30 PM',
	ps_scan_time_24h: '14:30',
	ps_confidence: 87,
	ps_provider: 'claude',
	ps_model: 'claude-sonnet-4',
	ps_title: 'Meeting Notes',
	ps_summary: 'Roadmap and action items',
	ps_image_file: 'attachments/papersync/scan-001.jpg',
	ps_markdown: '# Meeting Notes\n\n- Discussed roadmap\n- Action items assigned',
	ps_separator: '',
};

describe('renderTemplate', () => {
	it('replaces all known ps_ variables', () => {
		const template = '{{ps_scan_date}} {{ps_scan_date_short}} {{ps_confidence}} {{ps_provider}} {{ps_model}}';
		const result = renderTemplate(template, defaultContext);
		expect(result).toBe(
			'2026-04-12T14:30:00.000Z 2026-04-12 87 claude claude-sonnet-4'
		);
	});

	it('renders the default template with scan time and collapsible image', () => {
		const template = `{{ps_separator}}

## {{ps_scan_time}}

{{ps_markdown}}

> [!abstract]- Original scan
> ![[{{ps_image_file}}]]
`;
		const result = renderTemplate(template, defaultContext);
		expect(result).toContain('## 2:30 PM');
		expect(result).toContain('# Meeting Notes');
		expect(result).toContain('> ![[attachments/papersync/scan-001.jpg]]');
	});

	it('leaves un-prefixed names for Obsidian Templates to fill', () => {
		const template =
			'{{time}} | {{time_24h}} | {{date}} | {{date_short}} | {{confidence}} | {{provider}} | {{model}} | {{image_file}} | {{markdown}} | {{separator}}';
		expect(renderTemplate(template, defaultContext)).toBe(template);
	});

	it('leaves inherited object keys literal', () => {
		expect(renderTemplate('{{toString}} {{constructor}}', defaultContext)).toBe('{{toString}} {{constructor}}');
	});

	it('preserves unknown variables as-is', () => {
		const template = '{{ps_scan_date}} {{unknown_var}} {{ps_confidence}}';
		const result = renderTemplate(template, defaultContext);
		expect(result).toBe('2026-04-12T14:30:00.000Z {{unknown_var}} 87');
	});

	it('handles template with no variables', () => {
		const template = 'Just plain text with no variables';
		const result = renderTemplate(template, defaultContext);
		expect(result).toBe('Just plain text with no variables');
	});

	it('handles empty template', () => {
		const result = renderTemplate('', defaultContext);
		expect(result).toBe('');
	});

	it('handles multiple occurrences of the same variable', () => {
		const template = '{{ps_scan_date_short}} notes from {{ps_scan_date_short}}';
		const result = renderTemplate(template, defaultContext);
		expect(result).toBe('2026-04-12 notes from 2026-04-12');
	});

	it('renders confidence as a number, not a string', () => {
		const template = 'confidence: {{ps_confidence}}';
		const result = renderTemplate(template, defaultContext);
		expect(result).toBe('confidence: 87');
	});
});

 it('renders new tokens as single-line literal Markdown without recursive substitution', () => {
	const value = '[[Page#Heading|Alias]]\n# Title **bold** <tag> \r\n{{ps_model}}';
	const escaped = String.raw`\[\[Page\#Heading\|Alias\]\] \# Title \*\*bold\*\* \<@@tag\>  \{\{ps\_model\}\}`.replace('@@', '\u200B');
	expect(renderTemplate('{{ps_title}} | {{ps_summary}}', {
		...defaultContext, ps_title: value, ps_summary: value,
	})).toBe(`${escaped} | ${escaped}`);
	expect(renderTemplate('{{ps_markdown}}', { ...defaultContext, ps_markdown: value })).toBe(value.replace('<tag', '<\u200Btag'));
	expect(renderTemplate('{{ps_provider}}|{{ps_model}}', {
		...defaultContext, ps_provider: 'a\nb', ps_model: 'm <%* x %>',
	})).toBe('a b|m \\<\u200B\\%\\* x \\%\u200B\\>');
 });

it('neutralizes executable syntax in the scan markdown', () => {
	expect(renderTemplate('{{ps_markdown}}', { ...defaultContext, ps_markdown: '<%* app.vault %>' }))
		.toBe('<\u200B%* app.vault %\u200B>');
});

it('renders provider and model as plain text, never code, an image, an embed or HTML', () => {
	const hostile = '`$= dv.span(1)` ![p](https://evil.test/p.png) ![[Secret.md]] <img src=x> %% papersync:v %%';
	const rendered = renderTemplate('{{ps_provider}} {{ps_model}}', { ...defaultContext, ps_provider: hostile, ps_model: hostile });
	expect(rendered).not.toMatch(/(?<!\\)[`!<%]/);
	expect(renderTemplate('{{ps_model}}', { ...defaultContext, ps_model: 'google/gemini-2.5-pro' })).toBe('google/gemini-2.5-pro');
});


it.each(['{{ps_markdown}}', '> {{ps_markdown}}', '> [!note]+ {{ps_markdown}}', '- Scan:\n  {{ps_markdown}}'])(
	'neutralizes an unfinished scan fence in the template %j',
	(template) => {
		const rendered = renderTemplate(`${template}\n\nAfter the scan`, { ...defaultContext, ps_markdown: '~~~\nCode' });
		expect(rendered).toBe(`${template.replace('{{ps_markdown}}', '~\u200B~~\nCode')}\n\nAfter the scan`);
	}
);

it.each([
	['~~~', '~\u200B~~'],
	['```', '`\u200B``'],
	['~~~\ncode\n~~~\n```', '~~~\ncode\n~~~\n`\u200B``'],
	['```\ncode\n~~~\nother code\n~~~', '`\u200B``\ncode\n~~~\nother code\n~~~'],
	['````python\ncode\n```', '`\u200B```python\ncode\n```'],
	['```\ncode\n````python', '`\u200B``\ncode\n````python'],
	['~~~\r\ncode', '~\u200B~~\r\ncode'],
])('breaks only the unfinished opening fence in %j', (ps_markdown, expected) => {
	expect(renderTemplate('{{ps_markdown}}', { ...defaultContext, ps_markdown })).toBe(expected);
});

it.each([
	'```python\nprint(1)\n   ````\t\nNext',
	'~~~\ncode\n~~~~',
	'* * *\n  ~~~\n  code\n~~~',
	'- ```\n  item\n  ```\n\n~~~',
	'> ~~~\n> item\n> ~~~\n\n~~~',
	'> - ~~~\n>   item\n>   ~~~',
	'1. ~~~\n   code\n   ~~~',
])('preserves the scan when fences are closed or belong to an earlier container (%j)', (ps_markdown) => {
	expect(renderTemplate('{{ps_markdown}}', { ...defaultContext, ps_markdown })).toBe(ps_markdown);
});

it('leaves an invalid backtick opener to the ordinary sanitizer', () => {
	const ps_markdown = '```aa`bb\nInvalid opener';
	expect(renderTemplate('{{ps_markdown}}', { ...defaultContext, ps_markdown })).toBe('```\u200Baa`bb\nInvalid opener');
});

it('neutralizes Templater and Dataview syntax below an unfinished fence', () => {
	const ps_markdown = '~~~\n<%* 1 %>\n= 1';
	expect(renderTemplate('{{ps_markdown}}', { ...defaultContext, ps_markdown }))
		.toBe('~\u200B~~\n<\u200B%* 1 %\u200B>\n\u200B= 1');
});

it('escapes title fences as plain text', () => {
	expect(renderTemplate('{{ps_title}}', { ...defaultContext, ps_title: '~~~' })).toBe('\\~\\~\\~');
});
