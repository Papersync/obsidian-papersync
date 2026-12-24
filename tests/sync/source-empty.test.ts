// A connected place that holds no scans at all is usually the wrong Google account
// or the wrong folder. Sync now used to answer "all synced, nothing new" about it.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as obsidian from 'obsidian';
import { requestUrl } from 'obsidian';
import { DriveBackend } from '@/sync/drive-backend';
import { FolderBackend } from '@/sync/folder-backend';
import { SyncEngine } from '@/sync/sync-engine';
import { SyncState } from '@/sync/sync-state';
import type { SyncBackend } from '@/sync/sync-backend';
import { ErrorHandler } from '@/errors/error-handler';
import { STRINGS } from '@/utils/strings';
import type { OAuthManager } from '@/auth/oauth-manager';

const mockedRequestUrl = requestUrl as jest.MockedFunction<typeof requestUrl>;
const oauth = { getValidAccessToken: jest.fn().mockResolvedValue('token') } as unknown as OAuthManager;

function engineFor(backend: SyncBackend): { engine: SyncEngine; state: SyncState } {
	const state = new SyncState('');
	const app = { vault: { getMarkdownFiles: () => [] } } as unknown as obsidian.App;
	return { engine: new SyncEngine(backend, app, { templateString: '{{ps_markdown}}', downloadImages: true } as never, new ErrorHandler(), state), state };
}

let notices: string[];
beforeEach(() => {
	notices = [];
	mockedRequestUrl.mockReset();
	jest.spyOn(obsidian, 'Notice').mockImplementation(function (message: string) { notices.push(message); } as never);
	Object.defineProperty(window.navigator, 'onLine', { value: true, configurable: true });
});
afterEach(() => jest.restoreAllMocks());

describe('Google Drive', () => {
	const folderFound = { status: 200, json: { files: [{ id: 'folder' }] } } as never;
	const nothing = { status: 200, json: { files: [] } } as never;

	it('says the account has no Papersync folder instead of "all synced"', async () => {
		mockedRequestUrl.mockResolvedValue(nothing);
		const { engine, state } = engineFor(new DriveBackend(oauth, 30));

		await engine.forceSyncNow();

		expect(state.emptySource).toBe('drive_no_folder');
		expect(notices).toEqual([STRINGS.NOTICE_SOURCE_EMPTY('drive_no_folder')]);
		expect(notices[0]).toContain('no Papersync folder in this account yet');
	});

	it('says the folder holds no scans when it was never synced from', async () => {
		mockedRequestUrl.mockResolvedValueOnce(folderFound).mockResolvedValue(nothing);
		const { engine, state } = engineFor(new DriveBackend(oauth, 30));

		await engine.forceSyncNow();

		expect(state.emptySource).toBe('drive_no_scans');
		expect(notices).toEqual([STRINGS.NOTICE_SOURCE_EMPTY('drive_no_scans')]);
	});

	it('still says "nothing new" when scans came from this account before', async () => {
		mockedRequestUrl.mockResolvedValueOnce(folderFound).mockResolvedValue(nothing);
		const { engine, state } = engineFor(new DriveBackend(oauth, 30, '2026-12-01T10:00:00.000Z'));

		await engine.forceSyncNow();

		expect(state.emptySource).toBeNull();
		expect(notices).toEqual([STRINGS.NOTICE_NOTHING_NEW]);
	});

	it('stays quiet on background checks, but Settings can tell', async () => {
		mockedRequestUrl.mockResolvedValue(nothing);
		const { engine, state } = engineFor(new DriveBackend(oauth, 30));
		const seen = jest.fn();
		state.subscribe(seen);

		await engine.forceSyncNow({ quiet: true });

		expect(notices).toEqual([]);
		expect(seen).toHaveBeenCalledWith(expect.objectContaining({ emptySource: 'drive_no_folder' }));
	});
});

describe('Google account address', () => {
	it('is asked for once and kept', async () => {
		mockedRequestUrl.mockResolvedValue({ status: 200, json: { user: { emailAddress: 'sam@example.com' } } } as never);
		const backend = new DriveBackend(oauth, 30);

		await expect(backend.accountEmail()).resolves.toBe('sam@example.com');
		await expect(backend.accountEmail()).resolves.toBe('sam@example.com');

		expect(mockedRequestUrl).toHaveBeenCalledTimes(1);
		expect(mockedRequestUrl).toHaveBeenCalledWith(expect.objectContaining({
			url: 'https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)',
		}));
	});

	it.each([
		['the lookup fails', () => Promise.reject(new Error('offline'))],
		['Google names nobody', () => Promise.resolve({ status: 200, json: { user: {} } })],
		['the answer is empty', () => Promise.resolve({ status: 200, json: null })],
	])('is unknown when %s, and nothing throws', async (_name, answer) => {
		mockedRequestUrl.mockImplementation(answer as never);
		await expect(new DriveBackend(oauth, 30).accountEmail()).resolves.toBeNull();
	});
});

describe('a synced folder', () => {
	let dir: string;
	beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papersync-empty-')); });
	afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

	it('says it holds no scans, until the first one is there', async () => {
		fs.writeFileSync(path.join(dir, 'holiday.jpg'), 'x');
		const { engine, state } = engineFor(new FolderBackend(dir));

		await engine.forceSyncNow();
		expect(notices).toEqual([STRINGS.NOTICE_SOURCE_EMPTY('folder_no_scans')]);

		// A folder whose scans are all in already is simply up to date.
		fs.writeFileSync(path.join(dir, 'old.json'), JSON.stringify({ synced: true }));
		await engine.forceSyncNow();
		expect(state.emptySource).toBeNull();
		expect(notices[1]).toBe(STRINGS.NOTICE_NOTHING_NEW);
	});
});
