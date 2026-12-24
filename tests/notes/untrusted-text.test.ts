import { clampLength, escapeMetadataValue, escapePlainText, flattenLine, keepInert } from '@/notes/untrusted-text';
import { QUICK_MS, QUICK_TIMEOUT_MS } from '../quick';

const Z = '\u200B';

describe('untrusted scan text', () => {
	it('flattens line breaks', () => {
		expect(flattenLine('a\r\nb c')).toBe('a b c');
	});

	it('escapes plain text so no Markdown or Templater tag survives', () => {
		expect(escapePlainText('# x <%* y %>\n[[z]]')).toBe(`\\# x \\<${Z}\\%\\* y \\%${Z}\\> \\[\\[z\\]\\]`);
	});

	it('breaks Templater tags', () => {
		expect(keepInert('<%= tp.date.now() %> and <%* code -%>')).toBe(
			`<${Z}%= tp.date.now() %${Z}> and <${Z}%* code -%${Z}>`
		);
	});

	it.each([
		['```dataviewjs\ndv.span(1)\n```', `\`\`\`${Z}dataviewjs\ndv.span(1)\n\`\`\``],
		['~~~~ DataView\nLIST\n~~~~', `~~~~ ${Z}DataView\nLIST\n~~~~`],
		['> ```js-engine {x}\n> run\n> ```', `> \`\`\`${Z}js-engine {x}\n> run\n> \`\`\``],
		['```tasks\nfilter by function true\n```', `\`\`\`${Z}tasks\nfilter by function true\n\`\`\``],
	])('renames an executable code block language (%j)', (input, expected) => {
		expect(keepInert(input)).toBe(expected);
	});

	it('keeps code blocks without a language or with a plain one', () => {
		const md = '```python\nprint(1)\n```\n~~~ C++ \nx\n~~~\n````markdown\n```\nplain\n```\n````';
		expect(keepInert(md)).toBe(md);
	});

	it('breaks inline queries', () => {
		expect(keepInert('Total: `$= dv.pages().length` and `= this.file.name` and `` $=x ``')).toBe(
			`Total: \`$${Z}= dv.pages().length\` and \`${Z}= this.file.name\` and \`\` $${Z}=x \`\``
		);
	});

	it('turns remote and reference images into links but keeps vault images', () => {
		expect(keepInert('![pixel](https://evil.test/p.png) ![a](<http://x>) ![b](//cdn/x) ![c][ref] ![ok](img/a.png) ![[local.png]]')).toBe(
			`!${Z}[pixel](https://evil.test/p.png) !${Z}[a](<http://x>) !${Z}[b](//cdn/x) !${Z}[c][ref] ![ok](img/a.png) ![[local.png]]`
		);
	});

	it('shows HTML as text', () => {
		expect(keepInert('<img src="https://x"> <IFRAME src=x></iframe> <b>bold</b> a < b')).toBe(
			`<${Z}img src="https://x"> <${Z}IFRAME src=x><${Z}/iframe> <${Z}b>bold<${Z}/b> a < b`
		);
	});

	it('leaves ordinary Markdown untouched', () => {
		const md = '# Title\n\n- [ ] task\n> [!note] callout\n[[Link|alias]] **bold** 5% off, 3 < 4 > 2\n![[scan.jpg]]';
		expect(keepInert(md)).toBe(md);
	});

	it('clamps long text by code points with an ellipsis', () => {
		expect(clampLength('short', 80)).toBe('short');
		expect(clampLength('abcdef', 4)).toBe('abc\u2026');
		expect(clampLength('ab cdef', 4)).toBe('ab\u2026');
		expect(clampLength('😀😀😀😀😀', 3)).toBe('😀😀\u2026');
	});
});

describe('untrusted scan text: container fences, receipts and every image form', () => {
	it.each([
		['- ```dataviewjs\n  dv.span(1)\n  ```', `- \`\`\`${Z}dataviewjs\n  dv.span(1)\n  \`\`\``],
		['* ~~~dataview\n  LIST\n  ~~~', `* ~~~${Z}dataview\n  LIST\n  ~~~`],
		['+\t```js-engine', `+\t\`\`\`${Z}js-engine`],
		['1. ```dataviewjs', `1. \`\`\`${Z}dataviewjs`],
		['12) ```tasks', `12) \`\`\`${Z}tasks`],
		['> - ```dataviewjs', `> - \`\`\`${Z}dataviewjs`],
		['- > 1. ```dataviewjs', `- > 1. \`\`\`${Z}dataviewjs`],
		['>>- ```button', `>>- \`\`\`${Z}button`],
		['    ```dataviewjs', `    \`\`\`${Z}dataviewjs`],
		['- [ ] item\n  ```dataviewjs', `- [ ] item\n  \`\`\`${Z}dataviewjs`],
	])('renames an executable fence inside list and quote containers (%j)', (input, expected) => {
		expect(keepInert(input)).toBe(expected);
	});

	it('keeps ordinary fences inside list and quote containers', () => {
		const md = '- ```python\n  print(1)\n  ```\n> 1. ```js\n> x\n> ```';
		expect(keepInert(md)).toBe(md);
	});

	it.each([
		['%% papersync:victim %%', `%%${Z} papersync:victim %%`],
		['%%papersync:victim%%', `%%${Z}papersync:victim%%`],
		['> %%  PaperSync:victim %%', `> %%${Z}  PaperSync:victim %%`],
	])('breaks a forged legacy import receipt (%j)', (input, expected) => {
		expect(keepInert(input)).toBe(expected);
	});

	it('keeps other Obsidian comments', () => {
		expect(keepInert('%% note to self %%')).toBe('%% note to self %%');
	});

	it.each([
		['![tracking]\n\n[tracking]: https://evil.test/p.png', `!${Z}[tracking]\n\n[tracking]: https://evil.test/p.png`],
		['![c][]', `!${Z}[c][]`],
		['![a [b] c](https://evil.test/p.png)', `!${Z}[a [b] c](https://evil.test/p.png)`],
		['![x](https&#58;//evil.test/p.png)', `!${Z}[x](https&#58;//evil.test/p.png)`],
		['![x](https&colon;//evil.test/p.png)', `!${Z}[x](https&colon;//evil.test/p.png)`],
		['![x](https\\://evil.test/p.png)', `!${Z}[x](https\\://evil.test/p.png)`],
		['![x](https%3A//evil.test/p.png)', `!${Z}[x](https%3A//evil.test/p.png)`],
		['![x](%2F%2Fevil.test/p.png)', `!${Z}[x](%2F%2Fevil.test/p.png)`],
		['![x]( <\\\\evil\\share\\p.png> )', `!${Z}[x]( <\\\\evil\\share\\p.png> )`],
		['![x](\n//evil.test/p.png)', `!${Z}[x](\n//evil.test/p.png)`],
		['![[local.png]](https://evil.test/p.png)', `!${Z}[[local.png]](https://evil.test/p.png)`],
		['![unclosed', `!${Z}[unclosed`],
		['![x](bad%ZZ)', `!${Z}[x](bad%ZZ)`],
	])('turns every remote, reference or unprovable image into text (%j)', (input, expected) => {
		expect(keepInert(input)).toBe(expected);
	});

	it('keeps vault images and embeds, escaped brackets included', () => {
		const md = '![ok](img/a.png) ![ok](<img.png> "t") ![a \\] b](img/b.png) ![[local.png]] ![[x.png|300]] ![](a%20b.png)';
		expect(keepInert(md)).toBe(md);
	});
});

describe('untrusted scan text: images Markdown would read as references', () => {
	it.each([
		'![x](local.png',
		'![x](\n\nlocal.png)',
		'![x](local.png "title\n")',
		'![x](a(1).png)',
		'![x](<local.png)',
	])('treats an inline image that does not parse as a reference image (%j)', (input) => {
		expect(keepInert(input)).toBe(`!${Z}${input.slice(1)}`);
	});

	it('keeps a vault image with a title on the next line', () => {
		const md = "![x](local.png\n'title')";
		expect(keepInert(md)).toBe(md);
	});
});

describe('untrusted metadata values', () => {
	it('keeps ordinary model and provider names as written', () => {
		for (const name of ['claude-sonnet-4', 'google/gemini-2.5-pro', 'meta-llama/llama-4:free', 'gpt_4o@2026', 'custom']) {
			expect(escapeMetadataValue(name)).toBe(name);
		}
	});

	it('escapes inline JS, images, embeds, HTML, Templater tags and receipts', () => {
		expect(escapeMetadataValue('`$= dv.span(1)` ![x](https://e/p.png) ![[a.png]] <img src=x> <%* y %>\n%% papersync:v %%')).toBe(
			String.raw`\`\$${Z}\= dv.span\(1\)\` \!${Z}\[x\]\(https://e/p.png\) \!\[\[a.png\]\] \<${Z}img src\=x\> \<${Z}\%\* y \%${Z}\> \%\%${Z} papersync:v \%\%`
		);
	});
});

describe('untrusted scan text: only plain languages', () => {
	it.each([
		['- [ ] ```dataviewjs', `- [ ] \`\`\`${Z}dataviewjs`],
		['> [!note] ```tasks', `> [!note] \`\`\`${Z}tasks`],
		['[^1]: ```js-engine', `[^1]: \`\`\`${Z}js-engine`],
		['```&#100;ataview', `\`\`\`${Z}&#100;ataview`],
		['```js\\-engine', `\`\`\`${Z}js\\-engine`],
		['&grave;``base', `&grave;\`\`${Z}base`],
		['```base', `\`\`\`${Z}base`],
		['~~~ mermaid', `~~~ ${Z}mermaid`],
		['```\u00A0base', `\`\`\`\u00A0${Z}base`],
		['```{js}', `\`\`\`${Z}{js}`],
		['```js title="x"', `\`\`\`${Z}js title="x"`],
		['```a-language-with-a-very-long-name', `\`\`\`${Z}a-language-with-a-very-long-name`],
	])('makes every other name inert, wherever the block starts (%j)', (input, expected) => {
		expect(keepInert(input)).toBe(expected);
	});
});

describe('untrusted scan text: other spellings of the same characters', () => {
	it.each([
		['&lt;% x %&gt;', `&lt;${Z}% x %${Z}&gt;`],
		['\\<\\% x \\%\\>', `\\<${Z}\\% x \\%${Z}\\>`],
		['&#60;% x %&#62;', `&#60;${Z}% x %${Z}&#62;`],
		['&#x3C&#0000037 x &percnt;>', `&#x3C${Z}&#0000037 x &percnt;${Z}>`],
		['&LT% x &#X25&GT', `&LT${Z}% x &#X25${Z}&GT`],
		['`&#36;= x`', `\`&#36;${Z}= x\``],
		['\\$\\= x', `\\$${Z}\\= x`],
		['&dollar;&equals; x', `&dollar;${Z}&equals; x`],
		['&lt;code>', `&lt;${Z}code>`],
		['\\![a](b.png)', `\\!${Z}[a](b.png)`],
		['&amp;lt;% x', `&amp;lt;${Z}% x`],
		['\\&#x3c;% x', `\\&#x3c;${Z}% x`],
		['<\\\\% x', `<${Z}\\\\% x`],
		['&amp;amp;grave;$= x', `&amp;amp;grave;$${Z}= x`],
	])('breaks %j', (input, expected) => {
		expect(keepInert(input)).toBe(expected);
	});

	it('leaves entities that spell something else', () => {
		const md = 'a &amp; b &copy; &#128512; &#x1F600; &hellip; &ltimes; &unknown; AT&T &constructor;';
		expect(keepInert(md)).toBe(md);
	});

	it('takes zero characters out', () => {
		expect(keepInert('a\0b<\0%')).toBe(`ab<${Z}%`);
	});

	it('breaks what the text after it in the template could complete', () => {
		expect(keepInert('a <')).toBe(`a <${Z}`);
	});
});

describe('untrusted scan text: queries', () => {
	it.each([
		['`= x`', `\`${Z}= x\``],
		['`` \n = x``', `\`\` \n ${Z}= x\`\``],
		['```\n= x\n```', `\`\`\`\n${Z}= x\n\`\`\``],
		['> - [ ]     = x', `> - [ ]     ${Z}= x`],
		['1. = x', `1. ${Z}= x`],
		['`==`', `\`${Z}==\``],
		['=\\= x', `${Z}=\\= x`],
		['&#61;= x', `${Z}&#61;= x`],
		['[^a]: = x', `[^a]: ${Z}= x`],
		['a\n    $= x', `a\n    $${Z}= x`],
	])('breaks %j', (input, expected) => {
		expect(keepInert(input)).toBe(expected);
	});

	it('keeps other equals signs', () => {
		const md = 'x = 5, y=6, `a = b`, ==marked== text\n==marked==\nTitle `x`\n===\n- ==marked==\n\nUS$ = $5';
		expect(keepInert(md)).toBe(md);
	});
});

describe('untrusted scan text: angle brackets', () => {
	it.each(['<b>', '</b>', '<!-- x -->', '<?x ?>', '<!DOCTYPE x>', '<x-y a="b">', '<T,', '<b\n>'])('breaks what opens or closes a tag (%j)', (input) => {
		expect(keepInert(input)).toBe(`<${Z}${input.slice(1)}`);
	});

	it('keeps web and mail addresses, and signs', () => {
		const md = '<https://a.test/x?y=1> <http://a.test> <mailto:a@b.test> <me.too+x@mail.test> a < b, 3<4, <3, <-, <= 5 >= 4';
		expect(keepInert(md)).toBe(md);
	});

	it('keeps links to files in angle brackets', () => {
		expect(keepInert('[a](<my file.pdf>) ![b](<my img.png>) [c](<docs/a b.md>) [d](<a-b.pdf>)\n\n[r]: <my file.pdf>')).toBe(
			'[a](<my%20file.pdf>) ![b](<my%20img.png>) [c](<docs/a b.md>) [d](<a-b.pdf>)\n\n[r]: <my%20file.pdf>'
		);
		expect(keepInert('](<b>) (<b x>)')).toBe(`](<${Z}b>) (<${Z}b x>)`);
	});

	it('keeps an embed only when it is a whole wikilink', () => {
		expect(keepInert('![[a] b][ref] ![[a][ref] ![[a.png]] ![[a b.png|page]]')).toBe(`!${Z}[[a] b][ref] !${Z}[[a][ref] ![[a.png]] ![[a b.png|page]]`);
	});
});

describe('untrusted scan text: a line break in a table cell', () => {
	it.each([
		'| a<br>b | c<br/>d<br />e |\n| --- | --- |\n| <BR> | f<br> |',
		'text\r  | a<br>b |',
		'text\r\n| a<br><br>b',
		'text\u2028| a<br>b |',
		'text\u2029| a<br>b |',
	])('stays (%j)', (md) => {
		expect(keepInert(md)).toBe(md);
	});

	// Anywhere else it could open a block of HTML, or stand between two halves of a tag.
	it.each([
		['<br>\n[x](<img/src=a>)', `<${Z}br>\n[x](<img/src=a>)`],
		['| a |\n|---|\n\n<br>\n[x](<img/src=a>)', `| a |\n|---|\n\n<${Z}br>\n[x](<img/src=a>)`],
		['> <br>\n> [x](<img/src=a>)', `> <${Z}br>\n> [x](<img/src=a>)`],
		['> | a<br>', `> | a<${Z}br>`],
		['- | a<br>', `- | a<${Z}br>`],
		['a | b<br>', `a | b<${Z}br>`],
		['\t| a<br>', `\t| a<${Z}br>`],
		['| a\u0085<br>\r<br>', `| a\u0085<br>\r<${Z}br>`],
		['| <<br>x', `| <<${Z}br>x`],
		['| &lt;<br>x', `| &lt;<${Z}br>x`],
		['| <br>% x', `| <${Z}br>% x`],
		['| <br>&percnt; x', `| <${Z}br>&percnt; x`],
		['| `<br>= x`', `| \`<${Z}br>= x\``],
		['| <br>![x]', `| <${Z}br>!${Z}[x]`],
		['| &lt;br> \\<br>', `| &lt;${Z}br> \\<${Z}br>`],
		['| <br  > <br a> <br\t/> <b> </br>', `| <${Z}br  > <${Z}br a> <${Z}br\t/> <${Z}b> <${Z}/br>`],
	])('is text elsewhere (%j)', (md, expected) => {
		expect(keepInert(md)).toBe(expected);
	});
});

describe('untrusted scan text: embeds', () => {
	it.each([
		'![[a.png]]', '![[Photos/papersync-1.JPG]]', '![[a.png|300]]', '| ![[a.png\\|300]] |', '![[a.pdf#page=2]]', '![[a b.webp ]]', '![[v1.2.mp4]]', '![[a.svg]]', '![[a.ogg]]',
		'![x](a.png)', '![x](my%20a.jpeg "t")', '![x](<a.mov>)', '![x](a%2Epng)', '![x](a.pdf#page=2)',
	])('a picture, a sound, a video or a PDF stays (%j)', (md) => {
		expect(keepInert(md)).toBe(md);
	});

	it.each([
		'![[Dash]]', '![[Dash.md]]', '![[People.base]]', '![[Board.canvas]]', '![[Dash#a.png]]', '![[Dash|a.png]]', '| ![[Dash\\|a.png]] |', '![[Dash.md#x|a.png]]', '![[a.png.md]]', '![[png]]', '![[]]', '![[#a.png]]',
		'![x](Dash)', '![x](Dash.md)', '![x](People.base)', '![x](Dash%2Emd)', '![x](Dash.md#a.png)', '![x](Dash.md%23a.png)', '![x](Dash%7Ca.png)', '![x]()', '![x](a.html)',
	])('any other file is only named (%j)', (md) => {
		expect(keepInert(md)).toBe(md.replace('![', `!${Z}[`));
	});
});

describe('untrusted scan text: web addresses', () => {
	it.each([
		['[d](https://a.test/?q=1&x=$=1)', '[d](https://a.test/?q=1&x=%24=1)'],
		['see http://a.test/$=$= and www.a.test/?$=1', 'see http://a.test/%24=%24= and www.a.test/?%24=1'],
		['<https://a.test/?$=1>', '<https://a.test/?%24=1>'],
		['https://a.test/?a=$5 $= x', `https://a.test/?a=$5 $${Z}= x`],
		['`https://a.test`$= x`', `\`https://a.test\`$${Z}= x\``],
		['https://a.test/&dollar;=1', `https://a.test/&dollar;${Z}=1`],
		['https://a.test/~~~$=1', `https://a.test/~~~${Z}%24=1`],
	])('lead to the same place (%j)', (md, expected) => {
		expect(keepInert(md)).toBe(expected);
	});
});

describe('a page as people write them', () => {
	const pages = [
		`# Groceries\n\n- [ ] milk, 5 % off\n- [x] bread\n- [>] flour\n  - [ ] < 2 kg\n\n1. first\n2. second\n\n*later* **now** ~~done~~ ==important==`,
		`Meeting 14:30\n===\n\nAgenda\n---\n\n> [!note] Decision\n> Ship it. a < b, x = 5, 3 <4, <3\n>\n> > nested\n\n| Item | Price |\n| :--- | ---: |\n| Tea | $5 |\n| 10% | 3 > 2 |\n\n[[Project|the project]] #tag ^block\n\n---\n`,
		'## Physics\n\nEnergy $E = mc^2$ and $a<b$\n\n$$\n\\frac{a}{b} = \\sqrt{x}\n$$\n\n```python\nif a < 3 and b == 4:\n    print("50%")\n```\n\nUse `x = 5` or `git status`.\n\n    indented = code',
		'See [the docs](https://a.test/x?y=1&z=2), <https://a.test>, me@b.test.[^1]\n\n![[drawing.png|300]] ![plan](files/plan.png)\n\n[^1]: A footnote.\n\n%% a comment %%\n\nTom & Jerry &amp; co. "quoted" -> next, <- back, <-> both, :) \\* literal',
	];

	it.each(pages)('reads the same (%#)', (page) => {
		// "<b" in a formula is the one place on these pages with a zero-width space.
		expect(keepInert(page).replaceAll(Z, '')).toBe(page);
		expect(keepInert(page).split(Z)).toHaveLength(page.includes('a<b') ? 2 : 1);
	});
});

describe('a very long scan', () => {
	const LENGTH = 2 ** 18;
	it.each(['`', '~', '``` ', '![', '![[', '![[|', '![](', '![]( ', '![](a "', '<', '<a', '](<a', '&lt', '\\', '\n', '> ', '- ', '[', '[a]', '%% ', '$', '=', '` ', '1. ', '|<br>', '| <br>\n', 'https://$=', '![[a.png]]'])(
		'is ready in a moment (%j)', (part) => {
			const text = part.repeat(LENGTH / part.length);
			const started = performance.now();
			keepInert(text);
			keepInert(`![](${' '.repeat(LENGTH)}x`);
			expect(performance.now() - started).toBeLessThan(QUICK_MS);
		}, QUICK_TIMEOUT_MS);
});
