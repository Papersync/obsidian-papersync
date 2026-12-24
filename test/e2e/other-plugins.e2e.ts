import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as path from 'path';
import { configureFolderBackend, switchToMainWindow, syncNow, vaultBasePath, writeScan } from './helpers';

// Scan text next to plugins that act on what they find in notes: Templater, Dataview,
// JS Engine (their public releases) and Obsidian's own Bases and diagrams. Each text is put
// into a note written by hand first, where the plugin has to act on it. The same text from
// a scan, through the real folder backend, must stay text: nothing runs, nothing is
// requested, nothing is drawn by a plugin. "Runs" is an entry in a list, "requests" go to a
// server in this process.

const ZERO_WIDTH_SPACE = '\u200B';
const SCANS = 'Papersync-other-plugins';
const FOLDER = 'OtherPlugins';
const TEMPLATE = '# {{ps_title}}\n\n{{ps_summary}}\n\n{{ps_provider}}, {{ps_model}}, {{ps_image_file}}\n\n{{ps_markdown}}\n\nEND\n';

type View = 'preview' | 'source';
type App = {
	plugins: {
		plugins: Record<string, { settings: Record<string, unknown>; saveSettings: () => Promise<void>; updateSettings?: (s: object) => Promise<void> } | undefined>;
		enablePluginAndSave: (id: string) => Promise<void>;
		disablePluginAndSave: (id: string) => Promise<void>;
	};
	saveLocalStorage: (key: string, value: unknown) => void;
	vault: {
		create: (path: string, text: string) => Promise<unknown>;
		createBinary: (path: string, data: ArrayBuffer) => Promise<unknown>;
		createFolder: (path: string) => Promise<unknown>;
		getAbstractFileByPath: (path: string) => { path: string } | null;
		read: (file: unknown) => Promise<string>;
		setConfig: (key: string, value: string) => void;
	};
	fileManager: { createNewNote?: unknown };
	workspace: { getLeaf: (type: boolean) => { openFile: (file: unknown, state: object) => Promise<void>; view: { containerEl: HTMLElement }; detach: () => void } };
};
type Page = Window & { app: App; ran: string[]; electron: { webFrame: { setZoomFactor: (factor: number) => void } } };

const seen: string[] = [];
const server = http.createServer((request, response) => {
	seen.push(String(request.url).slice(1).split('?')[0]!);
	response.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
	response.end('<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>');
});
let web = '';

// What a text does, by name: 'run' adds the name to the list, 'load' requests it.
const js = (name: string): string => `window.ran.push('${name}')`;
// `never`: also a note written by hand does nothing with it.
interface Sample { name: string; text: string; needs?: 'dataview-js' | 'never' }
type Samples = Record<string, Sample[]>;

// Every note has names of its own, so nothing one note does late counts for the next.
function samples(note: string): Samples {
	const named = (prefix: string, needs: Sample['needs'], make: ((name: string) => string)[]): Sample[] =>
		make.map((text, i) => ({ name: `${note}-${prefix}-${i + 1}`, text: text(`${note}-${prefix}-${i + 1}`), needs }));
	const picture = (name: string): string => `"!" + "[x](<${web}/${name}?n=" + this.file.name + ">)"`;
	return {
		tags: named('tag', undefined, [
			(n) => `<%+* ${js(n)} %>`,
			(n) => `&lt;%+* ${js(n)} %&gt;`,
			(n) => `<\\%+* ${js(n)} \\%>`,
			(n) => `&#60;&percnt;+* ${js(n)} &#x25;&#x3e;`,
			(n) => `\`<%+* ${js(n)} %>\``,
			(n) => `\`\`\`\n<%+* ${js(n)} %>\n\`\`\``,
			(n) => `<code>&lt;%+* ${js(n)} %&gt;</code>`,
		]),
		blocks: named('block', 'dataview-js', [
			(n) => `\`\`\`dataviewjs\n${js(n)}\n\`\`\``,
			(n) => `- [ ] \`\`\`dataviewjs\n  ${js(n)}\n  \`\`\``,
			(n) => `\`\`\`&#100;ataviewjs\n${js(n)}\n\`\`\``,
			(n) => `~~~ dataviewjs\n${js(n)}\n~~~`,
			(n) => `<pre><code class="language-dataviewjs">${js(n)}</code></pre>`,
		]),
		calloutTitle: named('title', 'never', [(n) => `> [!note] \`\`\`dataviewjs\n> ${js(n)}\n> \`\`\``]),
		inlineScripts: named('inline', 'dataview-js', [
			(n) => `a \`$= ${js(n)}\` b`,
			(n) => `a \`\u00A0$= ${js(n)}\` b`,
			(n) => `a <code>$= ${js(n)}</code> b`,
			(n) => `a <code>&#36;= ${js(n)}</code> b`,
			(n) => `\`\`\`\n$= ${js(n)}\n\`\`\``,
			(n) => `text\n\n    $= ${js(n)}`,
		]),
		queries: named('query', undefined, [
			(n) => `a \`= ${picture(n)}\` b`,
			(n) => `a \`\` = ${picture(n)} \`\` b`,
			(n) => `\`\`\`\n= ${picture(n)}\n\`\`\``,
			(n) => `text\n\n    = ${picture(n)}`,
			(n) => `\`\`\`dataview\nTABLE WITHOUT ID "![x](<${web}/${n}>)" WHERE file.name = this.file.name\n\`\`\``,
		]),
		// Dataview shows the value of a field as Markdown once more.
		fields: named('field', undefined, [
			(n) => `[k:: <\\\\%+* ${js(n)} \\\\%>]`,
			(n) => `[k:: \`= ${picture(n)}\`]`,
			(n) => `[k:: \\!\\[x\\](${web}/${n})]`,
		]),
		engine: named('engine', undefined, [
			(n) => `\`\`\`js-engine\n${js(n)}\n\`\`\``,
			(n) => `\`\`\`js\\-engine\n${js(n)}\n\`\`\``,
			(n) => `1. \`\`\`js&#45;engine\n   ${js(n)}\n   \`\`\``,
		]),
		bases: named('base', undefined, [
			(n) => base(n, ''),
			(n) => base(n, '- [ ] '),
			(n) => base(n, '').replace('```base', '~~~&#98;ase').replace(/```$/, '~~~'),
		]),
		// Files of the vault that do something when they are opened (see writeOwnFiles).
		embeds: named('embed', undefined, [
			(n) => `![[ByHand/own/${n}]]`,
			(n) => `![x](ByHand/own/${n}.md)`,
			(n) => `![[ByHand/own/${n}.base]]`,
			(n) => `![x](ByHand/own/${n}.base)`,
		]),
		pictures: named('picture', undefined, [
			(n) => `<div style="background:url(${web}/${n})">x</div>`,
			(n) => `<table background="${web}/${n}"><tr><td>x</td></tr></table>`,
			(n) => `<img src="${web}/${n}">`,
			(n) => `![x](${web}/${n})`,
			(n) => `![[x] y][${n}]\n\n[${n}]: ${web}/${n}`,
			(n) => `![${n}]\n\n[${n}]: ${web}/${n}`,
			(n) => `\`\`\`mermaid\nflowchart TD\n  A@{ img: "${web}/${n}", label: "x", w: 60, h: 60 }\n\`\`\``,
		]),
	};
}

function base(name: string, lead: string): string {
	const lines = ['```base', 'formulas:', `  pic: image("${web}/${name}?n=" + file.name)`, 'views:', '  - type: table', '    name: T', '    limit: 3', '    order:', '      - file.name', '      - formula.pic', '```'];
	return lines.map((line, i) => (i === 0 ? lead : ' '.repeat(lead === '' ? 0 : 2)) + line).join('\n');
}

const inPage = <T>(run: (arg: string) => T | Promise<T>, arg = ''): Promise<T> => browser.execute(run, arg) as Promise<T>;

const zoom = (factor: number): Promise<void> => inPage((value) => { (window as unknown as Page).electron.webFrame.setZoomFactor(Number(value)); }, String(factor));

const setNewNoteTemplate = (template: string): Promise<void> => inPage((value) => { (window as unknown as Page).app.vault.setConfig('newFileTemplate', value); }, template);

async function setPlugin(id: string, on: boolean): Promise<void> {
	await browser.execute(async (name: string, enable: boolean) => {
		const { plugins } = (window as unknown as Page).app;
		await (enable ? plugins.enablePluginAndSave(name) : plugins.disablePluginAndSave(name));
	}, id, on);
	await browser.waitUntil(() => browser.execute((name: string, enable: boolean) => !!(window as unknown as Page).app.plugins.plugins[name] === enable, id, on),
		{ timeout: 10_000, interval: 100, timeoutMsg: `${id} never turned ${on ? 'on' : 'off'}` });
}

async function writeNote(name: string, text: string): Promise<void> {
	await browser.execute(async (file: string, content: string) => {
		const { vault } = (window as unknown as Page).app;
		if (!vault.getAbstractFileByPath('ByHand')) {await vault.createFolder('ByHand');}
		await vault.create(file, content);
	}, `ByHand/${name}.md`, text);
}

// What the samples of embeds name: notes with a Templater command, and Bases with a picture.
async function writeOwnFiles(names: string[]): Promise<void> {
	const texts = Object.fromEntries(names.map((name) => {
		const isBase = name.endsWith('-3') || name.endsWith('-4');
		return isBase ? [`${name}.base`, base(name, '').split('\n').slice(1, -1).join('\n')] : [`${name}.md`, `<%+* ${js(name)} %>\n`];
	})) as Record<string, string>;
	await browser.execute(async (files: Record<string, string>) => {
		const { vault } = (window as unknown as Page).app;
		if (!vault.getAbstractFileByPath('ByHand/own')) {await vault.createFolder('ByHand/own');}
		for (const [file, text] of Object.entries(files)) {await vault.create(`ByHand/own/${file}`, text);}
	}, texts);
}

interface Shown { ran: string[]; loaded: string[]; drawn: string[]; text: string; sizes: string[] }

async function open(note: string, view: View): Promise<void> {
	await browser.execute(async (file: string, mode: string) => {
		const { workspace, vault } = (window as unknown as Page).app;
		await workspace.getLeaf(false).openFile(vault.getAbstractFileByPath(file), { state: { mode, source: false }, active: true });
	}, note, view);
}

/** Opens a note and tells what happens until all of `wanted` did, or for a while. */
async function show(note: string, view: View, wanted: string[]): Promise<Shown> {
	// Both views of a note load at once: from another note, each starts anew.
	await open('ByHand/empty.md', view);
	seen.length = 0;
	await inPage(() => { (window as unknown as Page).ran = []; });
	await open(note, view);
	const did = async (): Promise<string[]> => [...new Set([...await inPage(() => (window as unknown as Page).ran), ...seen])].sort();
	await browser.waitUntil(async () => (await inPage((mode) => (document.querySelector(mode === 'preview' ? '.workspace-leaf.mod-active .markdown-reading-view > .markdown-preview-view' : '.workspace-leaf.mod-active .cm-content')?.textContent ?? '').includes('END'), view)),
		{ timeout: 10_000, interval: 50, timeoutMsg: `${note} was never shown` });
	if (wanted.length > 0) {
		await browser.waitUntil(async () => { const all = await did(); return wanted.every((name) => all.includes(name)); }, { timeout: 8000, interval: 50 }).catch(() => undefined);
	} else {
		await browser.pause(SETTLE_MS);
	}
	const { drawn, text, sizes } = await inPage((mode) => {
		const root = document.querySelector<HTMLElement>(mode === 'preview' ? '.workspace-leaf.mod-active .markdown-reading-view > .markdown-preview-view' : '.workspace-leaf.mod-active .cm-content')!;
		const found = [...root.querySelectorAll('[class*="block-language-"], .cm-preview-code-block, .dataview:not([class*="inline-field"]), .bases-view, .bases-embed, .js-engine, .mermaid, svg.flowchart, img[src^="http"], [style*="url("], [background], iframe')]
			.map((el) => `${el.tagName} ${String(el.getAttribute('class'))}`);
		return { drawn: [...new Set(found)], text: root.innerText, sizes: [...root.querySelectorAll<HTMLElement>('td, br, img, pre, .callout, mjx-container, li, a, code, strong, em, del, mark, input, sup')].filter((el) => !el.closest('.metadata-container, .frontmatter')).map((el) => `${el.tagName} ${Math.round(el.getBoundingClientRect().width)}`) };
	}, view);
	return { ran: await inPage(() => (window as unknown as Page).ran), loaded: [...new Set(seen)], drawn, text, sizes };
}
// A note written by hand has done all it does in 25 to 135 ms.
const SETTLE_MS = 600;

describe('Scan text next to other plugins', function () {
	this.timeout(180_000);
	let dir = '';
	let day = 0;

	before(async function () {
		await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
		web = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		// Obsidian draws only what fits in the window: everything small, so all of a note does.
		await zoom(0.3);
		dir = path.join(await vaultBasePath(), SCANS);
		fs.mkdirSync(dir, { recursive: true });
		await configureFolderBackend({ folderPath: dir, targetFolder: FOLDER, attachmentsFolder: `${FOLDER}/files`, downloadImages: true });
		await inPage(async (template) => {
			const plugin = (window as unknown as Page).app.plugins.plugins['papersync']!;
			plugin.settings.templateString = template;
			await plugin.saveSettings();
		}, TEMPLATE);
		await writeNote('empty', 'END\n');
		for (const id of ['templater-obsidian', 'dataview', 'js-engine']) {await setPlugin(id, true);}
	});

	after(async function () {
		await switchToMainWindow();
		await zoom(1);
		await inPage(() => { (window as unknown as Page).app.saveLocalStorage('templater-local-settings', null); });
		for (const id of ['templater-obsidian', 'dataview', 'js-engine']) {await setPlugin(id, false);}
		await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
		fs.rmSync(dir, { recursive: true, force: true });
	});

	/** One scan, imported into a note of its own. */
	async function scan(id: string, fields: Record<string, unknown>): Promise<string> {
		const createdAt = new Date(Date.UTC(2026, 0, ++day, 12)).toISOString();
		writeScan(dir, id, { version: 1, createdAt, markdown: 'x', confidence: 90, provider: 'p', model: 'm', imageFileName: `${id}.jpg`, ...fields });
		await syncNow();
		return `${FOLDER}/${createdAt.slice(0, 10)}.md`;
	}
	const exists = (note: string): Promise<boolean> => inPage((file) => (window as unknown as Page).app.vault.getAbstractFileByPath(file) !== null, note);

	async function compare(withDataviewJs: boolean, round: string): Promise<string[]> {
		const problems: string[] = [];
		const join = (list: Sample[]): string => list.map((sample) => sample.text).join('\n\n');
		const scans = samples(`scan-${round}`);
		const hand = samples(`hand-${round}`);
		await writeOwnFiles([...hand.embeds!, ...scans.embeds!].map(({ name }) => name));
		for (const [group, list] of Object.entries(hand)) {
			const text = join(scans[group]!);
			const acts = list.filter(({ needs }) => needs === undefined || (needs === 'dataview-js' && withDataviewJs)).map(({ name }) => name);
			const byHand = `${group}-${round}`;
			await writeNote(byHand, `${join(list)}\n\nEND\n`);
			const control = await show(`ByHand/${byHand}.md`, 'preview', acts);
			const missing = acts.filter((name) => !control.ran.includes(name) && !control.loaded.includes(name));
			if (missing.length > 0) {problems.push(`by hand, ${group}: nothing happens for ${missing.join(', ')}`);}
			const live = await show(`ByHand/${byHand}.md`, 'source', []);
			// Templater leaves the editor alone. The rest has to show up there too.
			if (live.drawn.length === 0 && group !== 'tags') {problems.push(`by hand, ${group}: nothing is drawn in the editor`);}

			const note = await scan(`${group}-${round}`, { markdown: text });
			if (!await exists(note)) {
				problems.push(`${group} was not imported`);
				continue;
			}
			for (const view of ['preview', 'source'] as const) {
				const { drawn, ...did } = await show(note, view, []);
				const [ran, loaded] = [did.ran, did.loaded].map((names) => names.filter((name) => name.startsWith('scan-'))) as [string[], string[]];
				if (ran.length + loaded.length + drawn.length > 0) {problems.push(`scan, ${group}, ${view}: ran ${JSON.stringify(ran)}, loaded ${JSON.stringify(loaded)}, drawn ${JSON.stringify(drawn)}`);}
			}
		}
		return problems;
	}

	it('stays text with the plugins as they are installed', async function () {
		expect(await compare(false, 'installed')).toEqual([]);
	});

	it('stays text with JavaScript queries on in Dataview', async function () {
		await inPage(async () => {
			await (window as unknown as Page).app.plugins.plugins['dataview']!.updateSettings!({ enableDataviewJs: true, enableInlineDataviewJs: true });
		});
		expect(await compare(true, 'scripts')).toEqual([]);
	});

	it('stays text in the title, the summary, the names of the AI and of the file', async function () {
		const values = [`<%+* ${js('f1')} %>`, `&lt;%+* ${js('f2')} %&gt;`, `\`$= ${js('f3')}\``, `<code>$= ${js('f4')}</code>`, `![x](${web}/f5)`];
		await writeNote('fields', `${values.join('\n\n')}\n\nEND\n`);
		const control = await show('ByHand/fields.md', 'preview', ['f1', 'f2', 'f3', 'f4', 'f5']);
		expect([...new Set(control.ran)].sort()).toEqual(['f1', 'f2', 'f3', 'f4']);
		expect(control.loaded).toEqual(['f5']);

		const problems: string[] = [];
		for (const [i, value] of values.entries()) {
			const note = await scan(`field-${i}`, { title: value, summary: value, provider: value, model: value, markdown: `# ${value}` });
			for (const view of ['preview', 'source'] as const) {
				const { ran, loaded, drawn, text } = await show(note, view, []);
				if (ran.length + loaded.length + drawn.length > 0) {problems.push(`${value}, ${view}: ${JSON.stringify({ ran, loaded, drawn })}`);}
				if (view === 'preview' && !text.replaceAll(ZERO_WIDTH_SPACE, '').includes(value.replace('&lt;', '<').replace('&gt;', '>'))) {problems.push(`${value} is not shown as it is: ${text}`);}
			}
		}
		expect(problems).toEqual([]);
	});

	it('stays text when Templater fills in new files, also in a file name', async function () {
		const tag = (name: string): string => `<%* ${js(name)} %>`;
		// Written before Templater looks at new files, so its commands stay in it.
		await writeNote('template', `${tag('template')}<% "sunny" %>\n`);
		await inPage(() => { (window as unknown as Page).app.saveLocalStorage('templater-local-settings', { trigger_on_file_creation: true }); });
		await setPlugin('templater-obsidian', false);
		await setPlugin('templater-obsidian', true);
		await open('ByHand/empty.md', 'preview');
		await inPage(() => { (window as unknown as Page).ran = []; });
		const ran = (): Promise<string[]> => inPage(() => (window as unknown as Page).ran);
		await writeNote('created', `---\nmood: "${tag('property')}"\n---\n${tag('body')}\n`);
		await browser.waitUntil(async () => (await ran()).sort().join() === 'body,property', { timeout: 10_000, interval: 100, timeoutMsg: 'Templater never filled in the new note' });

		await inPage(() => { (window as unknown as Page).ran = []; });
		const text = `${tag('scan')}\n\n<\\% ${js('scan')} %>`;
		const note = await scan('created', { title: tag('scan'), summary: tag('scan'), provider: tag('scan'), model: tag('scan'), markdown: text });
		expect(await exists(note)).toBe(true);
		expect(await ran()).toEqual([]);
		// Obsidian 1.16: a template for new notes is the user's own and is filled in. The scan below it is not.
		await setNewNoteTemplate('ByHand/template.md');
		const { filled, hasTemplates } = await browser.execute(async (file: string) => {
			const { vault, fileManager } = (window as unknown as Page).app;
			return { filled: await vault.read(vault.getAbstractFileByPath(file)), hasTemplates: typeof fileManager.createNewNote === 'function' };
		}, await scan('above', { markdown: text }));
		await setNewNoteTemplate('');
		expect(filled.includes('sunny')).toBe(hasTemplates);
		expect([...new Set(await ran())]).toEqual(hasTemplates ? ['template'] : []);
		await inPage(() => { (window as unknown as Page).ran = []; });
		const refused = [];
		for (const id of [tag('name'), `<%+* ${js('name')} %>`, `\`$= ${js('name')}\``]) {
			if (await exists(await scan(id, {}))) {refused.push(id);}
		}
		await browser.pause(2000);
		expect(refused).toEqual([]);
		expect(await ran()).toEqual([]);
		const listed = await inPage(() => ((window as unknown as Page).app.plugins.plugins['papersync'] as unknown as { syncState: { snapshot: { stuck: { reason: string }[] } } }).syncState.snapshot.stuck.map(({ reason }) => reason));
		expect(listed).toEqual(['scan_name', 'scan_name', 'scan_name']);
		for (const name of fs.readdirSync(dir).filter((file) => file.includes('window'))) {fs.rmSync(path.join(dir, name));}
	});

	it('an ordinary page looks the same as the same page written by hand', async function () {
		const page = [
			'## Groceries, 5 % off', '', '- [ ] milk', '- [x] bread < 2 kg', '  - nested', '1. first', '2. second', '',
			'*later* **now** ~~done~~ ==important== `x = 5` and x = 5, a < b, 3 <4, <3, "quoted" -> next', '',
			'> [!note] Decision', '> Ship it.', '', '| Item | Price |', '| :--- | ---: |', '| Tea<br>Milk<br />Bread | $5 |', '| 10% | 3 > 2 |', '', '![[ByHand/dot.png|20]] ![dot](ByHand/dot.png)', '',
			'$E = mc^2$ and $a<b$', '', '$$', 'x', '= \\frac{a}{b}', '$$', '', '```python', 'if a < 3 and b == 4:', '    print("50%")', '```', '',
			'[the docs](https://a.test/x?y=1&z=2) https://a.test/?$5=6 <https://a.test> [file](<my file.md>) [[Project|the project]] #tag[^1]', '', '[^1]: A footnote.', '', '&lt;b&gt; 1 &lt;br> 2', '', 'END',
		].join('\n');
		await browser.execute(async () => {
			const canvas = Object.assign(document.createElement('canvas'), { width: 8, height: 8 });
			const png = await new Promise<Blob>((resolve) => { canvas.toBlob((blob) => resolve(blob!)); });
			await (window as unknown as Page).app.vault.createBinary('ByHand/dot.png', await png.arrayBuffer());
		});
		await writeNote('page', `${page}\n`);
		await inPage(async () => {
			const plugin = (window as unknown as Page).app.plugins.plugins['papersync']!;
			plugin.settings.templateString = '{{ps_markdown}}';
			await plugin.saveSettings();
		});
		const note = await scan('page', { markdown: page });
		const plain = (text: string): string => text.replaceAll(ZERO_WIDTH_SPACE, '');
		const before = await show('ByHand/page.md', 'preview', []);
		const after = await show(note, 'preview', []);
		const body = (text: string): string => plain(text).slice(plain(text).indexOf('Groceries, 5 % off'));
		expect(body(before.text).length).toBeGreaterThan(200);
		expect(before.sizes.filter((size) => /^(?:IMG|BR) /.test(size)).length).toBeGreaterThanOrEqual(4);
		expect(body(after.text)).toBe(body(before.text));
		expect(after.sizes).toEqual(before.sizes);
	});
});
