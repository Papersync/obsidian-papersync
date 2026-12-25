import { TFile, getFrontMatterInfo, parseYaml } from 'obsidian';
import type { App } from 'obsidian';

const yaml = require('js-yaml') as { dump(value: unknown): string };

// A vault that keeps what is written: notes as text, their frontmatter read back from
// that text by the metadata cache and edited in it, as in Obsidian.
export class FakeVault {
	readonly files = new Map<string, TFile>();
	readonly text = new Map<string, string>();
	readonly binary = new Map<string, ArrayBuffer>();
	readonly folders: string[] = [];
	/** false: Obsidian has not read the notes yet, so the cache knows nothing. */
	cacheReady = true;
	/** Paths whose content was read, to prove what was not opened. */
	readonly reads: string[] = [];
	/** Obsidian's "Default location for new attachments". null: this version does not say. */
	attachmentSetting: string | null = '/';
	/** Obsidian 1.16's "Default template for new notes". null: an older version without it. */
	newNoteTemplate: string | null = null;
	/** Files that Obsidian does not list, or lists under another name. */
	readonly onDisk = new Set<string>();
	/** Called right before Obsidian makes a note from it. */
	beforeNewNote: () => void = () => undefined;
	/** Obsidian's storage for this vault on this computer. */
	storage: Record<string, unknown> = {};
	/** How many bytes of a photo reach the disk (all of them when not set). */
	diskFull: number | null = null;
	corePlugins: Record<string, unknown> = {};
	community: Record<string, unknown> = {};
	/** Called with every note that is created, as Obsidian tells other plugins. */
	onCreate: (file: TFile) => void = () => undefined;

	constructor(notes: Record<string, string> = {}) {
		for (const [path, content] of Object.entries(notes)) { this.put(path, content); }
	}

	put(path: string, content: string): TFile {
		const file = this.files.get(path) ?? Object.assign(new TFile(), { path, extension: path.split('.').pop(), basename: path.split('/').pop()!.replace(/\.[^.]*$/, ''), stat: { ctime: Date.now(), mtime: 0, size: 0 } });
		this.files.set(path, file);
		file.stat.mtime = Date.now();
		this.text.set(path, content);
		return file;
	}

	remove(path: string): void {
		this.files.delete(path);
		this.text.delete(path);
	}

	/** The file object stays the same one, as in Obsidian. */
	rename(from: string, to: string): void {
		const file = this.files.get(from)!;
		const content = this.text.get(from)!;
		this.remove(from);
		file.path = to;
		file.basename = to.split('/').pop()!.replace(/\.[^.]*$/, '');
		this.files.set(to, file);
		this.text.set(to, content);
	}

	/** Everything in the vault, to prove that nothing changed. */
	snapshot(): string {
		return JSON.stringify([[...this.files.keys()], [...this.text], [...this.binary].map(([path, data]) => [path, data.byteLength]), this.folders]);
	}

	frontmatter(path: string): Record<string, unknown> | undefined {
		const info = getFrontMatterInfo(this.text.get(path) ?? '');
		if (!info.exists) { return undefined; }
		try {
			return (parseYaml(info.frontmatter) ?? {}) as Record<string, unknown>;
		} catch {
			return undefined;
		}
	}

	get app(): App {
		const vault = {
			getAbstractFileByPath: (path: string) => this.files.get(path) ?? null,
			getMarkdownFiles: () => [...this.files.values()].filter((f) => f.path.endsWith('.md')),
			// Obsidian takes a byte order mark away when a note is read, not when it is processed.
			read: (file: TFile) => { this.reads.push(file.path); return Promise.resolve(this.text.get(file.path)!.replace(/^\uFEFF/, '')); },
			cachedRead: (file: TFile) => { this.reads.push(file.path); return Promise.resolve(this.text.get(file.path)!); },
			readBinary: (file: TFile) => Promise.resolve(this.binary.get(file.path)!),
			create: (path: string, content: string) => {
				if (this.files.has(path)) { return Promise.reject(new Error('File already exists.')); }
				const file = this.put(path, content);
				this.onCreate(file);
				return Promise.resolve(file);
			},
			createBinary: (path: string, data: ArrayBuffer) => {
				if (this.files.has(path)) { return Promise.reject(new Error('File already exists.')); }
				this.put(path, '');
				this.binary.set(path, data.slice(0, this.diskFull ?? data.byteLength));
				return Promise.resolve();
			},
			modifyBinary: (file: TFile, data: ArrayBuffer) => { this.binary.set(file.path, data.slice(0, this.diskFull ?? data.byteLength)); return Promise.resolve(); },
			getConfig: (key: string) => ({ attachmentFolderPath: this.attachmentSetting, newFileTemplate: this.newNoteTemplate })[key] ?? undefined,
			getRoot: () => ({ path: '/' }),
			createFolder: (path: string) => { this.folders.push(path); return Promise.resolve(); },
			adapter: {
				exists: (path: string) => Promise.resolve(this.files.has(path) || this.onDisk.has(path)),
				stat: (path: string) => Promise.resolve(this.binary.has(path) ? { size: this.binary.get(path)!.byteLength } : null),
			},
			process: (file: TFile, fn: (data: string) => string) => {
				const next = fn(this.text.get(file.path)!);
				if (next !== this.text.get(file.path)) { file.stat.mtime = Date.now(); }
				this.text.set(file.path, next);
				return Promise.resolve(next);
			},
		};
		return {
			vault,
			loadLocalStorage: (key: string) => this.storage[key] ?? null,
			saveLocalStorage: (key: string, value: unknown) => { this.storage[key] = value; },
			internalPlugins: { getPluginById: (id: string) => this.corePlugins[id] ?? null },
			// Enabled for now only: such a plugin runs, and is not in the list of enabled ones.
			plugins: { enabledPlugins: new Set(Object.keys(this.community).filter((id) => id !== 'templater-obsidian')), getPlugin: (id: string) => this.community[id] ?? null },
			metadataCache: {
				getFileCache: (file: TFile) => (this.cacheReady ? { frontmatter: this.frontmatter(file.path) } : null),
				getFirstLinkpathDest: (link: string) => [...this.files.values()].find((f) =>
					[link, `${link}.md`].some((l) => f.path === l || f.path.endsWith(`/${l}`))) ?? null,
			},
			fileManager: {
				getNewFileParent: () => vault.getRoot(),
				trashFile: (file: TFile) => { this.remove(file.path); return Promise.resolve(); },
				// As Obsidian 1.16.2 does it: dates are those of now, and a taken name gets a number.
				createNewNote: this.newNoteTemplate === null ? undefined : ({ parent, name }: { parent: { path: string }; name: string }) => {
					expect(parent.path).toBe('/');
					this.beforeNewNote();
					const text = this.text.get(this.newNoteTemplate!) ?? this.text.get(`${this.newNoteTemplate!}.md`)!;
					let path = name;
					for (let n = 1; this.files.has(path); n++) { path = name.replace(/\.md$/, ` ${n}.md`); }
					return vault.create(path, text.replace(/\{\{date\}\}/g, () => new Date().toISOString().slice(0, 10)));
				},
				// As Obsidian 1.13.4 to 1.16.2 do it: a note that does not exist counts as the vault root.
				getAvailablePathForAttachment: (name: string, notePath: string) => {
					const setting = this.attachmentSetting ?? './';
					const parent = this.files.has(notePath) ? notePath.slice(0, Math.max(0, notePath.lastIndexOf('/'))) : '';
					const folder = setting.startsWith('.') ? `${parent}/${setting.slice(2)}` : setting;
					return Promise.resolve([...folder.split('/').filter(Boolean), name].join('/'));
				},
				// As Obsidian 1.13.4 and 1.16.2 do it: whatever is no object becomes {}, and the
				// whole block is written anew. A list keeps its items and nothing else.
				processFrontMatter: (file: TFile, fn: (fm: Record<string, unknown>) => void) => {
					const content = this.text.get(file.path)!;
					const info = getFrontMatterInfo(content);
					let block = info.exists ? parseYaml(info.frontmatter) as Record<string, unknown> : {};
					if (typeof block !== 'object' || block === null) { block = {}; }
					fn(block);
					const body = content.slice(info.exists ? info.contentStart : 0);
					this.text.set(file.path, Object.keys(block).length > 0 ? `---\n${yaml.dump(block)}---\n${body}` : body);
					return Promise.resolve();
				},
			},
		} as unknown as App;
	}
}
