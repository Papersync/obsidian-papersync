// A scan file cut off while it was written or synced: Sync now must say so by
// name, once, and never answer "all synced" while the scan is not in a note.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as obsidian from 'obsidian';
import type { App } from 'obsidian';
import { FolderBackend } from '@/sync/folder-backend';
import { SyncEngine } from '@/sync/sync-engine';
import { SyncState } from '@/sync/sync-state';
import { ErrorHandler } from '@/errors/error-handler';
import { STRINGS } from '@/utils/strings';

const config = {
	templateString: '{{ps_markdown}}',
	saveTo: 'custom' as const, customFolder: 'Notes', customFileName: 'YYYY-MM-DD',
	attachmentsFolder: 'Attachments',
	downloadImages: false,
};
const whole = JSON.stringify({
	version: 1, createdAt: '2026-01-01T12:00:00Z', markdown: '# Kept', confidence: 95,
	provider: 'test', model: 'test', imageFileName: 'cut.jpg',
});

it('names a damaged scan file once, then imports it when it is written again', async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papersync-damaged-'));
	const notices: string[] = [];
	const spy = jest.spyOn(obsidian, 'Notice').mockImplementation(((message: string) => {
		notices.push(message);
	}) as never);
	const create = jest.fn().mockResolvedValue({ path: 'Notes/2026-01-01.md' });
	const engine = new SyncEngine(
		new FolderBackend(dir),
		{
			vault: { getMarkdownFiles: () => [], getAbstractFileByPath: () => null, create, createFolder: () => Promise.resolve() },
			metadataCache: { getFileCache: () => null },
			fileManager: { processFrontMatter: () => Promise.resolve() },
		} as unknown as App,
		config,
		new ErrorHandler(),
		new SyncState('')
	);
	try {
		fs.writeFileSync(path.join(dir, 'cut.json'), whole.slice(0, 40));
		await engine.forceSyncNow();
		const named = STRINGS.NOTICE_SCAN_UNREADABLE_NAMED('cut.json');
		expect(notices).toContain(named);
		expect(notices).not.toContain(STRINGS.NOTICE_NOTHING_NEW);

		await engine.forceSyncNow();
		expect(notices.filter((n) => n === named)).toHaveLength(1);
		// Asked again, the answer still counts the file instead of "all synced".
		expect(notices.at(-1)).toBe(STRINGS.NOTICE_NOTHING_NEW_SKIPPED(1));
		expect(create).not.toHaveBeenCalled();

		fs.writeFileSync(path.join(dir, 'cut.json'), whole);
		await engine.forceSyncNow();
		expect(create).toHaveBeenCalledTimes(1);
	} finally {
		engine.stop();
		spy.mockRestore();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
