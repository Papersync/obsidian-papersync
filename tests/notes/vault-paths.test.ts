import { normalizePath, Platform, TFolder } from 'obsidian';
import { NoteCreator } from '@/notes/note-creator';
import type { NoteCreatorConfig } from '@/notes/note-creator';
import { findVaultEntry } from '@/utils/vault';
import { validateScanFile } from '@/validation/scan-file-schema';
import { FakeVault } from '../fake-vault';

const config: NoteCreatorConfig = {
	templateString: '{{ps_markdown}}\n\n![[{{ps_image_file}}]]',
	saveTo: 'custom',
	customFolder: 'Notes',
	customFileName: 'Inbox',
	attachmentsFolder: '',
	downloadImages: true,
};
const photo = new Uint8Array([1, 2, 3]).buffer;

function scan(markdown: string) {
	const result = validateScanFile({
		version: 1, createdAt: '2026-10-17T12:00:00Z', markdown,
		confidence: 90, provider: 'test', model: 'test', imageFileName: 'scan.jpg',
	});
	if ('error' in result) { throw new Error(result.error); }
	return result;
}

function strictVault(notes: Record<string, string> = {}, folders: string[] = [], insensitive = false) {
	const storage = new FakeVault(notes);
	const { app } = storage;
	const folderEntries = new Map(['/', ...folders].map((path) => [path, Object.assign(new TFolder(), { path })]));
	const { create, createBinary, getAbstractFileByPath } = app.vault;
	const allEntries = () => [...storage.files.values(), ...folderEntries.values()];
	const exists = (path: string) => allEntries().some((entry) =>
		insensitive ? entry.path.toLowerCase() === path.toLowerCase() : entry.path === path);
	app.vault.getAllLoadedFiles = allEntries;
	app.vault.adapter.exists = async (path) => exists(path);
	app.vault.getAbstractFileByPath = (path) => getAbstractFileByPath(path) ?? folderEntries.get(path) ?? null;
	app.vault.createFolder = async (raw) => {
		const path = normalizePath(raw);
		if (exists(path)) { throw new Error('Folder already exists.'); }
		const folder = Object.assign(new TFolder(), { path });
		folderEntries.set(path, folder);
		return folder;
	};
	app.vault.create = async (raw, content) => {
		const path = normalizePath(raw);
		if (exists(path)) { throw new Error('File already exists.'); }
		return create(path, content);
	};
	app.vault.createBinary = async (raw, bytes) => {
		const path = normalizePath(raw);
		if (exists(path)) { throw new Error('File already exists.'); }
		return createBinary(path, bytes);
	};
	return { app, storage };
}

it.each([
	['/Attachments', 'Attachments'],
	['Media//Scans', 'Media/Scans'],
	['Media\\Scans', 'Media/Scans'],
])('saves consecutive photos when the attachment folder is %j', async (setting, expectedFolder) => {
	const { app, storage } = strictVault();
	const creator = new NoteCreator(app, app.vault, { ...config, attachmentsFolder: setting });
	await creator.createOrAppend(scan('First page'), photo, 'first');
	await creator.createOrAppend(scan('Second page'), photo, 'second');
	const paths = ['first', 'second'].map((id) => `${expectedFolder}/papersync-${id}.jpg`);
	expect([...storage.binary.keys()]).toEqual(paths);
	for (const path of paths) {
		expect(storage.text.get('Notes/Inbox.md')).toContain(`![[${path}]]`);
	}
});

describe('vault path casing', () => {
	afterEach(() => Object.assign(Platform, { isMacOS: false, isWin: false, isLinux: false }));

	it('returns no entry when the disk sees a path Obsidian has not indexed', async () => {
		Object.assign(Platform, { isMacOS: true });
		const { app } = strictVault();
		jest.spyOn(app.vault.adapter, 'exists').mockResolvedValueOnce(true);
		expect(await findVaultEntry(app.vault, 'Unindexed.md')).toBeNull();
	});

	it.each([
		['Mac', 'isMacOS', true, 'Notes/Inbox.md'],
		['Windows', 'isWin', true, 'Notes/Inbox.md'],
		['Linux', 'isLinux', false, 'notes/inbox.md'],
		['case-sensitive Mac', 'isMacOS', false, 'notes/inbox.md'],
	] as const)('uses the actual note path on %s', async (_name, platform, insensitive, expected) => {
		Object.assign(Platform, { [platform]: true });
		const { app, storage } = strictVault({ 'Notes/Inbox.md': 'My notes' }, ['Notes'], insensitive);
		const creator = new NoteCreator(app, app.vault, { ...config, customFolder: 'notes', customFileName: 'inbox' });
		const result = await creator.createOrAppend(scan('New page'), null, 'page');
		expect(result.note.path).toBe(expected);
		expect([...storage.text.keys()]).toEqual(insensitive ? [expected] : ['Notes/Inbox.md', expected]);
		expect(storage.text.get('Notes/Inbox.md')).toContain('My notes');
		expect(storage.text.get(expected)).toContain('New page');
	});

	it('creates a new note and its photo beneath the existing folder casing on Mac', async () => {
		Object.assign(Platform, { isMacOS: true });
		const { app, storage } = strictVault({}, ['Notes'], true);
		storage.attachmentSetting = './photos';
		const creator = new NoteCreator(app, app.vault, { ...config, customFolder: 'notes/New' });
		const result = await creator.createOrAppend(scan('New page'), photo, 'page');
		expect(result.note.path).toBe('Notes/New/Inbox.md');
		expect([...storage.binary.keys()]).toEqual(['Notes/New/photos/papersync-page.jpg']);
		expect(storage.text.get(result.note.path)).toContain('![[Notes/New/photos/papersync-page.jpg]]');
	});
});

it('embeds a photo beside a note whose folder contains #', async () => {
	const { app, storage } = strictVault();
	storage.attachmentSetting = './';
	const creator = new NoteCreator(app, app.vault, { ...config, customFolder: 'C# notes' });
	const saved = await creator.createOrAppend(scan('New photo'), photo, 'page');
	expect(saved.photo).toBe('C# notes/papersync-page.jpg');
	expect([...storage.binary.keys()]).toEqual([saved.photo]);
	expect(storage.text.get('C# notes/Inbox.md')).toContain('![[papersync-page.jpg]]');

	const reused = await creator.createOrAppend(scan('A scan with a saved photo'), saved.photo!, 'another');
	expect(reused.photo).toBe(saved.photo);
	expect(storage.text.get(reused.note.path)?.match(/!\[\[papersync-page\.jpg]]/g)).toHaveLength(2);
});
