// What is asked of Google Drive, answered as Drive does it: only the fields that were asked
// for, a page at a time, and the next page only for the very token that came with the last.
import { requestUrl } from 'obsidian';
import { DriveBackend } from '@/sync/drive-backend';
import type { OAuthManager } from '@/auth/oauth-manager';

const mockedRequestUrl = requestUrl as jest.MockedFunction<typeof requestUrl>;
const FOLDER = 'application/vnd.google-apps.folder';

interface File { id: string; name: string; parent: string; createdTime: string; mimeType?: string }
const at = (minute: number): string => `2026-12-23T10:${String(minute).padStart(2, '0')}:00.000Z`;

function answer(files: File[], pageSize: number): void {
	const pages = new Map<string, File[]>();
	mockedRequestUrl.mockReset().mockImplementation((request) => {
		const url = new URL((request as { url: string }).url);
		const query = url.searchParams.get('q')!;
		const [, parent] = /'([^']*)' in parents/.exec(query)!;
		const names = [...query.matchAll(/name = '([^']*)'/g)].map(([, name]) => name);
		const token = url.searchParams.get('pageToken');
		const found = token !== null ? pages.get(token) : files
			.filter((file) => file.parent === parent && (names.length === 0 || names.includes(file.name)) && (!query.includes(FOLDER) || file.mimeType === FOLDER))
			.sort((a, b) => (url.searchParams.get('orderBy') === 'createdTime' ? a.createdTime.localeCompare(b.createdTime) : 0));
		if (found === undefined) {return Promise.resolve({ status: 400, headers: {}, json: { error: { message: `Invalid page token ${token!}` } } }) as never;}
		const rest = found.slice(pageSize);
		// With characters that a URL has to escape.
		const next = `${pages.size}+/=&%`;
		if (rest.length > 0) {pages.set(next, rest);}
		const [, fields] = /files\(([^)]*)\)/.exec(url.searchParams.get('fields')!)!;
		return Promise.resolve({ status: 200, headers: {}, json: {
			files: found.slice(0, pageSize).map((file) => Object.fromEntries(fields!.split(',').map((field) => [field, file[field as keyof File]]))),
			...(rest.length > 0 && url.searchParams.get('fields')!.includes('nextPageToken') ? { nextPageToken: next } : {}),
		} }) as never;
	});
}
const backend = (): DriveBackend => new DriveBackend({ getValidAccessToken: () => Promise.resolve('token') } as unknown as OAuthManager, 30);
const folder = (id: string, parent: string, minute: number): File => ({ id, name: 'Papersync', parent, createdTime: at(minute), mimeType: FOLDER });
const scan = (id: string, parent: string, minute: number): File[] => [
	{ id: `${id}-json`, name: `${id}.json`, parent, createdTime: at(minute) }, { id: `${id}-jpg`, name: `${id}.jpg`, parent, createdTime: at(minute) },
];

it('every scan of a folder with several pages is listed, with a photo that is on another page', async () => {
	const ids = Array.from({ length: 9 }, (_, n) => `scan-${n}`);
	answer([folder('scans', 'root', 0), ...ids.flatMap((id, n) => scan(id, 'scans', n + 1))], 3);
	const refs = await backend().discoverUnsynced();
	expect(refs.map(({ id, imagePath }) => [id, imagePath])).toEqual(ids.map((id) => [id, `${id}-jpg`]));
});

it('of two Papersync folders it is always the older one, and never one inside another folder', async () => {
	answer([
		folder('nested', 'somewhere', 0), folder('newer', 'root', 5), folder('older', 'root', 1),
		...scan('in-older', 'older', 10), ...scan('in-newer', 'newer', 11), ...scan('in-nested', 'nested', 12),
	], 100);
	expect((await backend().discoverUnsynced()).map(({ id }) => id)).toEqual(['in-older']);
});
