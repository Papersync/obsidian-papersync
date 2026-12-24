import { dirname } from 'node:path';
import type { moment as ObsidianMoment } from 'obsidian';

// Obsidian re-exports its bundled moment; load the copy the obsidian package depends on.
const obsidianDir = dirname(require.resolve('obsidian/package.json'));
export const moment = require(require.resolve('moment', { paths: [obsidianDir] })) as typeof ObsidianMoment;

// Faithful-enough stand-in for Obsidian's normalizePath: collapse slashes, trim ends.
export function normalizePath(path: string): string {
	return path.replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/^\/+|\/+$/g, '') || '/';
}

export class Notice {
	constructor(public message: string, public timeout?: number) {}
}

// In-memory stand-in for Obsidian's SecretStorage (1.11.4+). Map-backed, synchronous,
// no deleteSecret (clear via setSecret(id, "")). Set `unavailable = true` to force
// every call to throw, simulating a backend Obsidian reports as absent. Set
// `silentNoop = true` to make setSecret a silent no-op (no throw, no store) — a
// backend that quietly drops the value, which the read-back in writeSecret catches.
// Both exercise the guarded degrade paths. Neither models a missing OS secret store:
// there real Obsidian accepts the write and stores it unencrypted.
export class SecretStorage {
	private store = new Map<string, string>();
	unavailable = false;
	silentNoop = false;
	// Lowercase alphanumeric with single dashes between segments — mirrors the real
	// setSecret id validation (it throws on an invalid id).
	private static readonly VALID_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

	setSecret(id: string, secret: string): void {
		if (this.unavailable) { throw new Error('secret storage unavailable'); }
		if (!SecretStorage.VALID_ID.test(id)) { throw new Error(`Invalid secret id: ${id}`); }
		if (this.silentNoop) { return; }
		this.store.set(id, secret);
	}

	getSecret(id: string): string | null {
		if (this.unavailable) { throw new Error('secret storage unavailable'); }
		const value = this.store.get(id);
		return value === undefined ? null : value;
	}

	listSecrets(): string[] {
		if (this.unavailable) { throw new Error('secret storage unavailable'); }
		return Array.from(this.store.keys());
	}
}

export const Keymap = { isModEvent: (event?: MouseEvent) => event?.metaKey === true };

// Obsidian keeps these per vault on the device (localStorage).
export function deviceStorage(values: Record<string, unknown> = {}): {
	loadLocalStorage: (key: string) => unknown;
	saveLocalStorage: (key: string, value: unknown) => void;
	device: Record<string, unknown>;
	workspace: { onLayoutReady: (callback: () => void) => void };
} {
	return {
		device: values,
		workspace: { onLayoutReady: (callback) => callback() },
		loadLocalStorage: (key) => (values[key] === undefined ? null : JSON.parse(JSON.stringify(values[key]))),
		saveLocalStorage: (key, value) => {
			if (value) { values[key] = JSON.parse(JSON.stringify(value)); } else { delete values[key]; }
		},
	};
}

export class Plugin {
	app: unknown;
	constructor(app?: object, public manifest?: unknown) {
		this.app = { ...deviceStorage(), ...app };
	}
	loadData(): Promise<unknown> { return Promise.resolve(null); }
	saveData(): Promise<void> { return Promise.resolve(); }
}
export class PluginSettingTab {}

// Minimal Modal stand-in: enough for a subclass to be defined and constructed.
// The DOM-building in onOpen() is exercised by the E2E suite against real
// Obsidian, not here.
export class Modal {
	app: unknown;
	contentEl = { empty: jest.fn(), createEl: jest.fn(), createDiv: jest.fn() };
	titleEl = { setText: jest.fn() };
	constructor(app: unknown) { this.app = app; }
	open(): void { /* no-op */ }
	close(): void { /* no-op */ }
}
export class Setting {
	setName() { return this; }
	setDesc() { return this; }
	addText() { return this; }
	addButton() { return this; }
	addDropdown() { return this; }
	addToggle() { return this; }
	addTextArea() { return this; }
}

export const Platform = {
	isMacOS: false,
	isWin: false,
	isLinux: false,
	isMobile: false,
	isDesktop: true,
};

export const requireApiVersion = jest.fn(() => true);

// Tests say what is answered. As in Obsidian, an answer of 400 and up is an error, unless the
// request says `throw: false`.
export const requestUrl = new Proxy(jest.fn((_request: string | { throw?: boolean }) =>
	Promise.resolve({ json: {}, arrayBuffer: new ArrayBuffer(0), status: 200 })
), {
	apply: (answer, self, args: [string | { throw?: boolean }]) => {
		const answered = Reflect.apply(answer, self, args) as Promise<{ status?: number } | undefined> | undefined;
		const [request] = args;
		if (typeof answered?.then !== 'function' || (typeof request === 'object' && request.throw === false)) {return answered;}
		return answered.then((response) => {
			const status = response?.status ?? 200;
			if (status >= 400) {throw Object.assign(new Error(`Request failed, status ${status}`), { status });}
			return response;
		});
	},
});

export class Component {
	load() { /* no-op */ }
	unload() { /* no-op */ }
}

export const MarkdownRenderer = {
	render: jest.fn(() => Promise.resolve()),
};

export class TFile {
	path = '';
	basename = '';
	stat = { ctime: 0, mtime: 0, size: 0 };
}

export class TFolder {
	path = '';
}

export class Vault {
	getAbstractFileByPath() { return null; }
	create() { return Promise.resolve(); }
	createBinary() { return Promise.resolve(); }
	createFolder() { return Promise.resolve(); }
	process(_file: unknown, fn: (data: string) => string) { return Promise.resolve(fn('')); }
	adapter = {
		read: () => Promise.resolve(''),
		write: () => Promise.resolve(),
	};
}

// Obsidian's frontmatter helpers: a file opening with a `---` line up to the next
// `---` line, parsed as YAML (Obsidian's parseYaml is js-yaml as well).
export function getFrontMatterInfo(content: string): { exists: boolean; frontmatter: string; contentStart: number } {
	const match = /^---\r?\n(|[\s\S]*?\r?\n)---[ \t]*(?:\r?\n|$)/.exec(content);
	return { exists: match !== null, frontmatter: match?.[1] ?? '', contentStart: match?.[0].length ?? 0 };
}

export function parseYaml(yaml: string): unknown {
	return (require('js-yaml') as { load(text: string): unknown }).load(yaml);
}
