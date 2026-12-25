// Scan text is untrusted: anyone who can write into the synced folder, or the author of a
// page someone scans, controls it. Other plugins act on text they find in notes, and
// Obsidian loads what a note embeds. So a scan may only format text. What could do more is
// broken with a zero-width space, which leaves the visible text as it was.
//
// Markdown shows "&lt;" and "\<" as "<". The rules below therefore look at the text as it
// is shown, and the space goes in at the matching place of the source.

const ZERO_WIDTH_SPACE = '\u200B';

const LINE_BREAKS = /[\r\n\u2028\u2029]+/g;
const MARKDOWN_PUNCTUATION = /([!"#$%&'()*+,\-./:;<=>?@[\\\]^_{|}~`])/g;

// A backslash before punctuation, or an entity. A few entities also work without their
// semicolon.
const SPELLED = /\\([!-/:-@[-`{-~])|&#x([\da-f]+);?|&#(\d+);?|&([a-z]+);|&(lt|gt|amp|quot|nbsp)(?![a-z\d]*;)/gi;
const NAMED = new Map(Object.entries({
	Tab: '\t', NewLine: '\n', nbsp: '\u00A0', NonBreakingSpace: '\u00A0',
	excl: '!', quot: '"', QUOT: '"', num: '#', dollar: '$', percnt: '%', amp: '&', AMP: '&', apos: "'",
	lpar: '(', rpar: ')', ast: '*', midast: '*', plus: '+', comma: ',', period: '.', sol: '/', colon: ':', semi: ';',
	lt: '<', LT: '<', equals: '=', bne: '=', gt: '>', GT: '>', quest: '?', commat: '@',
	lsqb: '[', lbrack: '[', bsol: '\\', rsqb: ']', rbrack: ']', Hat: '^', lowbar: '_', UnderBar: '_', grave: '`', DiacriticalGrave: '`',
	lcub: '{', lbrace: '{', vert: '|', verbar: '|', VerticalLine: '|', rcub: '}', rbrace: '}',
}));

// Code block languages that are only coloured. Any other name may belong to a plugin, or to
// Obsidian itself, that does something with the block.
const PLAIN_LANGUAGES = new Set([
	'text', 'txt', 'plain', 'plaintext', 'md', 'markdown', 'bash', 'sh', 'shell', 'zsh', 'powershell', 'c', 'cpp', 'c++', 'csharp', 'cs', 'css', 'dart',
	'diff', 'go', 'html', 'ini', 'java', 'javascript', 'js', 'json', 'jsx', 'kotlin', 'latex', 'tex', 'lua', 'makefile', 'matlab', 'pascal', 'perl', 'php',
	'python', 'py', 'r', 'ruby', 'rb', 'rust', 'scala', 'scss', 'sql', 'swift', 'toml', 'ts', 'tsx', 'typescript', 'xml', 'yaml', 'yml',
]);
const FENCE = /([`~])\1{2,}/g;
// What follows it on its line: the spaces, and as much of the name as a plain one can have.
const FENCE_NAME = /([^\S\r\n\u2028\u2029]*)([^\r\n\u2028\u2029]{0,20})/y;

// The lines of a table, and the one tag that stays in them: a line break. Markdown has no
// other way to write one there. At the start of a line it would open a block of HTML.
const TABLE_LINE = /(?<![^\r\n\u2028\u2029]) *\|[^\r\n\u2028\u2029]*/g;
const LINE_BREAK = /<br ?\/?>/gi;
const CELL_BREAK = /(?<!<)<br ?\/?>(?![%=!])/iy;

// What can stand before the first text of a line: spaces, quotes, list markers, boxes and
// footnote names.
const LINE_LEAD = /^(?:[^\S\r\n\u2028\u2029]|>|[-*+](?=\s)|\d{1,9}[.)](?=\s)|\[[^\]\r\n]*\]:?)*(?==)/gm;

// A "<" that stays: before a web or mail address in angle brackets,
const AUTOLINK = /<(?:(?:https?:\/\/|mailto:)[^\s<>`]*|[\w.+-]+@[\w.-]+)>/y;
// and before the file a link points to. That one reads as a tag only up to a space.
const LINK_TARGET = /(?<=\](?:\(|:)[ \t]*)<[a-z][a-z\d-]*(?:( )|[^\sa-z\d>-](?!>))/iy;

// A web address, where a zero-width space would lead somewhere else.
const ADDRESS = /(?:https?:\/\/|www\.)[^\s<>`]*/gi;

// CommonMark's limit for a link label; a longer image text is not parsed.
const MAX_IMAGE_TEXT = 999;
const WIKILINK = /\[\[([^[\]\r\n]*)\]\]/y;
// What Obsidian shows as a picture, a player or a PDF. Any other file (a note, a Base, a
// canvas) would open in the note, with everything that file does.
const MEDIA = /\.(?:png|jpe?g|gif|bmp|svg|webp|avif|mp3|wav|m4a|3gp|flac|og[gav]|opus|mp4|webm|mov|mkv|pdf)$/i;

// Longest title and summary a note gets, the limits the app writes them with.
export const MAX_TITLE_CHARS = 80;
export const MAX_SUMMARY_CHARS = 200;

/** At most `limit` characters (code points), ending in an ellipsis when cut. */
export function clampLength(value: string, limit: number): string {
	const chars = Array.from(value);
	return chars.length <= limit ? value : `${chars.slice(0, limit - 1).join('').trimEnd()}…`;
}

/** One line of plain text: line breaks become spaces. */
export function flattenLine(value: string): string {
	return value.replace(LINE_BREAKS, ' ');
}

/**
 * A plain-text value (title, summary): one line, every Markdown punctuation mark
 * escaped so headings, wikilinks, table pipes and HTML stay literal.
 */
export function escapePlainText(value: string): string {
	return keepInert(flattenLine(value)).replace(MARKDOWN_PUNCTUATION, '\\$1');
}

// Punctuation a model or provider name normally holds ('-', '.', '/', ':', '@',
// '_') stays as written: none of it starts code, an embed or a tag on its own.
const METADATA_PUNCTUATION = /([!"#$%&'()*+,;<=>?[\\\]^`{|}~])/g;

/**
 * A metadata value (provider, model): one line of plain text. Every mark that
 * could start code, an image or embed, HTML or an import receipt is escaped.
 */
export function escapeMetadataValue(value: string): string {
	return keepInert(flattenLine(value)).replace(METADATA_PUNCTUATION, '\\$1');
}

// Where the `]` of each `[` is. Backslash escapes are skipped, nested pairs counted.
function bracketPairs(text: string): Map<number, number> {
	const pairs = new Map<number, number>();
	const open: number[] = [];
	for (const { 0: mark, index } of text.matchAll(/\\[^]|[[\]]/g)) {
		if (mark === '[') {
			open.push(index);
		} else if (mark === ']' && open.length > 0) {
			pairs.set(open.pop()!, index);
		}
	}
	return pairs;
}

// The rest of an inline image after its `(`: the destination (in `<...>`, or
// with no space, parenthesis or angle bracket), an optional one-line title, `)`.
// Whitespace may hold one line break, never a blank line. Anything else does not
// parse, and is then read as a reference image, as Markdown would.
const INLINE_IMAGE_TAIL = /[ \t]*(?:\n[ \t]*)?(?![ \t\n])(<[^<>\n]*>|[^\s()<>]*)(?:(?:[ \t]+(?:\n[ \t]*)?|\n[ \t]*)(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?[ \t]*(?:\n[ \t]*)?\)/y;

// The destination of the inline image whose `(` is just before `start`, or null.
function inlineDestination(text: string, start: number): string | null {
	INLINE_IMAGE_TAIL.lastIndex = start;
	const match = INLINE_IMAGE_TAIL.exec(text);
	return match ? String(match[1]).replace(/^<(.*)>$/, '$1') : null;
}

// The path of a target that is a vault file, else null. Markdown decodes backslash escapes
// and HTML entities in a destination, and Obsidian percent-decoding, so each is undone (or,
// for entities, refused) before the check. A scheme needs ':', a network path
// starts with '//' or '\\'; vault paths never hold ':' or '\\'.
function vaultPath(destination: string): string | null {
	const unescaped = destination.replace(/\\([!-/:-@[-`{-~])/g, '$1');
	if (/&[#a-z0-9]+;/i.test(unescaped)) {
		return null;
	}
	let decoded: string;
	try {
		decoded = decodeURIComponent(unescaped);
	} catch {
		return null;
	}
	return /[:\\]/.test(decoded) || decoded.startsWith('//') ? null : decoded;
}

// Whether an embed names a media file. What follows "#" or "|" is a place in it or a size;
// in a table the "|" is written "\\|".
function isMedia(target: string): boolean {
	return MEDIA.test(target.replace(/\\?[#|][^]*$/, '').trim());
}

// Whether the image whose `[` is at `open` stays an image: an inline image or a wikilink
// embed (`![[file]]`) of a media file in the vault. Reference and shortcut images
// are not kept (their definition can point anywhere), nor is anything unparsed.
function keepsImage(text: string, open: number, close: number | undefined): boolean {
	if (close === undefined || close - open - 1 > MAX_IMAGE_TEXT) {
		return false;
	}
	if (text[close + 1] !== '(') {
		WIKILINK.lastIndex = open;
		const target = WIKILINK.exec(text)?.[1];
		return target !== undefined && WIKILINK.lastIndex === close + 1 && isMedia(target);
	}
	const path = vaultPath(inlineDestination(text, close + 2) ?? '');
	return path !== null && isMedia(path);
}

// A text as Markdown shows it, and where each of its characters starts in the scan.
interface ShownText { shown: string; starts: Uint32Array }
const TIMES_SHOWN = 3;

function shownText({ shown: source, starts: from }: ShownText): ShownText {
	const starts = new Uint32Array(source.length + 1);
	const parts: string[] = [];
	let length = 0;
	const add = (part: string, start: number, step: 0 | 1): void => {
		parts.push(part);
		for (let i = 0; i < part.length; i++) {starts[length++] = from[start + i * step]!;}
	};
	let done = 0;
	for (const match of source.matchAll(SPELLED)) {
		const [spelling, escaped, hex, decimal, name, bare] = match;
		const code = hex === undefined ? Number(decimal) : parseInt(hex, 16);
		const char = escaped ?? NAMED.get(name ?? bare?.toLowerCase() ?? '') ?? (code <= 0xFFFF ? String.fromCharCode(code) : undefined);
		if (char === undefined) {continue;}
		add(source.slice(done, match.index), done, 1);
		add(char, match.index, 0);
		done = match.index + spelling.length;
	}
	add(source.slice(done), done, 1);
	starts[length] = from[source.length]!;
	return { shown: parts.join(''), starts };
}

// A scan, and what is to change in it, by position.
interface Scan {
	readonly source: string;
	readonly pairs: ReadonlyMap<number, number>;
	/** The "<" of every line break in a table, and the "$" in every web address. */
	readonly cellBreaks: ReadonlySet<number>;
	readonly inAddress: ReadonlySet<number>;
	/** A zero-width space goes in before these. */
	readonly breaks: Set<number>;
	/** These characters are written in another way. */
	readonly instead: Map<number, string>;
}

// Every place of `inner` within the matches of `outer`.
function placesIn(text: string, outer: RegExp, inner: RegExp): Set<number> {
	const places = new Set<number>();
	for (const { 0: part, index } of text.matchAll(outer)) {
		for (const match of part.matchAll(inner)) {places.add(index + match.index);}
	}
	return places;
}

// Notes where the scan needs a change, as it is shown in one layer.
function markBreaks({ source, pairs, cellBreaks, inAddress, breaks, instead }: Scan, { shown, starts }: ShownText): void {
	const breakAt = (index: number): void => { breaks.add(starts[index]!); };

	// "<%" and "%>", also when the next value in the template would complete the first.
	for (const { index } of shown.matchAll(/<(?=%|$)|%(?=>)/g)) {breakAt(index + 1);}
	for (const { index } of shown.matchAll(/<(?=[a-z/!?])/gi)) {
		const at = starts[index]!;
		AUTOLINK.lastIndex = LINK_TARGET.lastIndex = at;
		CELL_BREAK.lastIndex = index;
		if (AUTOLINK.test(source) || (cellBreaks.has(at) && CELL_BREAK.test(shown))) {continue;}
		const target = LINK_TARGET.exec(source);
		if (!target) {
			breakAt(index + 1);
		} else if (target[1]) {
			instead.set(at + target[0].length - 1, '%20');
		}
	}
	// A query is code that begins with "=" or "$=". A line can also begin with "==", which is
	// marked text or the line under a title.
	for (const { index } of shown.matchAll(/\$(?==)/g)) {
		const at = starts[index]!;
		if (inAddress.has(at)) {instead.set(at, '%24');} else {breakAt(index + 1);}
	}
	for (const { index, 0: lead } of shown.matchAll(/`[^\S\r\n]*(?==)/g)) {breakAt(index + lead.length);}
	for (const { index, 0: lead } of [...shown.matchAll(/`\s*(?==)/g), ...shown.matchAll(LINE_LEAD)]) {
		if (!source.startsWith('==', starts[index + lead.length])) {breakAt(index + lead.length);}
	}
	for (const { index, 0: fence } of shown.matchAll(FENCE)) {
		FENCE_NAME.lastIndex = index + fence.length;
		const [, space, name] = FENCE_NAME.exec(shown) as unknown as [string, string, string];
		if (name !== '' && !PLAIN_LANGUAGES.has(name.trimEnd().toLowerCase())) {breakAt(index + fence.length + space.length);}
	}
	// A spelled-out "![" is text here, and must stay text where it is shown once more.
	for (const { index } of shown.matchAll(/!(?=\[)/g)) {
		const at = starts[index]!;
		if (!source.startsWith('![', at) || !keepsImage(source, at + 1, pairs.get(at + 1))) {breakAt(index + 1);}
	}
	// The comment the plugin once wrote as an import receipt (`%% papersync:<id> %%`, see
	// note-creator.ts). Scan text must never be able to author one.
	for (const { index } of shown.matchAll(/%%(?=[ \t]*papersync:)/gi)) {breakAt(index + 2);}
}

const FENCE_LINE = /^((?:[ \t>]|(?:[-+*]|\d{1,9}[.)])(?=[ \t]))*)(`{3,}|~{3,})([^\r\n]*)$/;

// Only an unfinished fence starting at column zero is a candidate. Give up when a
// fence outside that block may belong to a container we aren't tracking.
function breakUnclosedFence(text: string): string {
	let open: { fence: string; at: number } | null = null;
	for (const { 0: line, index } of text.matchAll(/[^\r\n]+/g)) {
		const match = FENCE_LINE.exec(line);
		if (!match) {continue;}
		const [, prefix, fence, suffix] = match as unknown as [string, string, string, string];
		if (open) {
			if (/^ {0,3}$/.test(prefix) && fence.startsWith(open.fence) && /^[ \t]*$/.test(suffix)) {open = null;}
		} else {
			if (prefix !== '') {return text;}
			// A backtick fence cannot have a backtick in its info string.
			if (fence[0] === '~' || !suffix.includes('`')) {open = { fence, at: index + 1 };}
		}
	}
	return open ? text.slice(0, open.at) + ZERO_WIDTH_SPACE + text.slice(open.at) : text;
}

/**
 * Scan text that can format, and nothing else. Headings, lists, tables, code, links, math
 * and media files of the vault stay. Not kept: tags that Templater reads, code blocks with a
 * language that is not plain, queries in code, HTML, and every other embed.
 */
export function keepInert(text: string, { scanBody = false }: { scanBody?: boolean } = {}): string {
	const clean = text.replace(/\0/g, '');
	const source = scanBody ? breakUnclosedFence(clean) : clean;
	const breaks = new Set<number>();
	const instead = new Map<number, string>();
	const scan: Scan = {
		source, breaks, instead, pairs: bracketPairs(source),
		cellBreaks: placesIn(source, TABLE_LINE, LINE_BREAK), inAddress: placesIn(source, ADDRESS, /\$/g),
	};
	// A plugin can show a piece of a note as Markdown once more, so what is spelled twice
	// ("&amp;lt;") counts too.
	let layer: ShownText = { shown: source, starts: Uint32Array.from({ length: source.length + 1 }, (_, i) => i) };
	for (let times = 0; times < TIMES_SHOWN; times++) {
		const next = shownText(layer);
		if (times > 0 && next.shown.length === layer.shown.length) {break;}
		layer = next;
		markBreaks(scan, layer);
	}

	let out = '';
	let copied = 0;
	for (const at of [...new Set([...breaks, ...instead.keys()])].sort((a, b) => a - b)) {
		const other = instead.get(at);
		out += source.slice(copied, at) + (breaks.has(at) ? ZERO_WIDTH_SPACE : '') + (other ?? '');
		copied = other === undefined ? at : at + 1;
	}
	return out + source.slice(copied);
}
