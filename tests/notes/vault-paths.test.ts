import { normalizePath, TFolder } from 'obsidian';
import { NoteCreator } from '@/notes/note-creator';
import type { NoteCreatorConfig } from '@/notes/note-creator';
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

function strictVault(notes: Record<string, string> = {}, folders: string[] = []) {
	const storage = new FakeVault(notes);
	const { app } = storage;
	const folderEntries = new Map(['/', ...folders].map((path) => [path, Object.assign(new TFolder(), { path })]));
	const { createBinary, getAbstractFileByPath } = app.vault;
	app.vault.getAbstractFileByPath = (path) => getAbstractFileByPath(path) ?? folderEntries.get(path) ?? null;
	app.vault.createFolder = async (raw) => {
		const path = normalizePath(raw);
		if (app.vault.getAbstractFileByPath(path)) { throw new Error('Folder already exists.'); }
		const folder = Object.assign(new TFolder(), { path });
		folderEntries.set(path, folder);
		return folder;
	};
	app.vault.createBinary = (path, bytes) => createBinary(normalizePath(path), bytes);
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
