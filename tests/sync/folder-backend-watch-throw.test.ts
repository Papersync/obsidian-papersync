// Covers the String(err) branch of FolderBackend.start()'s catch, where fs.watch
// throws a NON-Error value. `import * as fs` yields a non-configurable namespace,
// so jest.spyOn(fs, 'watch') can't redefine it — we mock the module instead,
// keeping fs.promises real (FolderBackend uses it elsewhere) via requireActual.

jest.mock('fs', () => {
	const actual = jest.requireActual('fs');
	return {
		...actual,
		watch: jest.fn(() => {
			throw 'watcher-blew-up'; // not an Error instance → forces String(err)
		}),
	};
});

import * as fs from 'fs';
import { EventEmitter } from 'events';
import { ask } from '@/utils/fs';
import { FolderBackend } from '@/sync/folder-backend';

describe('FolderBackend.start — fs.watch throws a non-Error', () => {
	it('logs and recovers without throwing (String(err) branch)', () => {
		const backend = new FolderBackend('/whatever');
		expect(() => backend.start()).not.toThrow();
		backend.stop();
	});
});

describe('a watch that misses events', () => {
	let backend: FolderBackend;
	let change: (type: string, file: string | null) => void;
	let files: string[];
	const discovered = jest.fn();

	beforeEach(() => {
		jest.useFakeTimers();
		files = ['first.json'];
		discovered.mockClear();
		(fs.watch as jest.Mock).mockImplementation((_dir, _options, listener) => {
			change = listener;
			return Object.assign(new EventEmitter(), { close: jest.fn() });
		});
		jest.spyOn(ask, 'stat').mockResolvedValue({ isDirectory: () => true } as fs.Stats);
		jest.spyOn(ask, 'readdir').mockImplementation(async () => [...files]);
		jest.spyOn(ask, 'lstat').mockResolvedValue({ isFile: () => true, isSymbolicLink: () => false, size: 1, blocks: 0 } as fs.Stats);
		backend = new FolderBackend('/scans');
		backend.setOnScanDiscovered(discovered);
	});
	afterEach(() => {
		backend.stop();
		jest.restoreAllMocks();
		jest.useRealTimers();
	});

	it('lists at startup and finds later scans even when every watch is refused', async () => {
		(fs.watch as jest.Mock).mockImplementation(() => { throw new Error('ENOSPC'); });
		backend.start();
		await jest.advanceTimersByTimeAsync(600);
		expect(discovered).toHaveBeenCalledTimes(1);
		files.push('late.json');
		await jest.advanceTimersByTimeAsync(60_000);
		expect(discovered.mock.lastCall[0]).toHaveLength(2);
	});

	it('reports each disappearance even when every watch is refused and the folder returns empty', async () => {
		(fs.watch as jest.Mock).mockImplementation(() => { throw new Error('ENOSPC'); });
		const report = jest.fn();
		backend.setOnUnavailable(report);
		files = [];
		backend.start();
		await jest.advanceTimersByTimeAsync(600);
		const missing = Object.assign(new Error('missing'), { code: 'ENOENT' });
		jest.spyOn(ask, 'stat').mockRejectedValueOnce(missing);
		await jest.advanceTimersByTimeAsync(65_000);
		expect(report).toHaveBeenCalledTimes(1);
		expect(discovered).toHaveBeenCalledWith([]);
		jest.spyOn(ask, 'stat').mockRejectedValueOnce(missing);
		await jest.advanceTimersByTimeAsync(5_000);
		expect(report).toHaveBeenCalledTimes(2);
	});

	it('checks names once a minute without opening unchanged files', async () => {
		backend.start();
		await jest.advanceTimersByTimeAsync(61_000);
		expect(ask.readdir).toHaveBeenCalledTimes(2);
		expect(ask.lstat).toHaveBeenCalledTimes(1);
		files = ['replacement.json'];
		await jest.advanceTimersByTimeAsync(60_000);
		expect(discovered.mock.lastCall[0][0].id).toBe('replacement');
	});

	it('looks again for a change with no file name', async () => {
		backend.start();
		await jest.advanceTimersByTimeAsync(600);
		files.push('late.json');
		change('change', null);
		await jest.advanceTimersByTimeAsync(600);
		expect(discovered.mock.lastCall[0]).toHaveLength(2);
	});

	it('reports a denied periodic listing and recovers even with the same names', async () => {
		const report = jest.fn();
		backend.setOnUnavailable(report);
		backend.start();
		await jest.advanceTimersByTimeAsync(600);
		jest.spyOn(ask, 'readdir').mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'EACCES' }));
		await jest.advanceTimersByTimeAsync(60_000);
		expect(report).toHaveBeenCalledWith(expect.objectContaining({ type: 'folder_access' }));
		await jest.advanceTimersByTimeAsync(60_000);
		expect(discovered).toHaveBeenCalledTimes(2);
	});

	it('keeps checking after a denied listing with no error listener', async () => {
		jest.spyOn(ask, 'readdir').mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'EACCES' }));
		backend.start();
		await jest.advanceTimersByTimeAsync(61_000);
		expect(discovered).toHaveBeenCalledTimes(1);
	});

	it('does not start a discovery when a delayed listing arrives after stop', async () => {
		backend.start();
		await jest.advanceTimersByTimeAsync(600);
		let answer!: (names: string[]) => void;
		jest.spyOn(ask, 'readdir').mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
		await jest.advanceTimersByTimeAsync(60_000);
		backend.stop();
		answer(['late.json']);
		await jest.advanceTimersByTimeAsync(600);
		expect(ask.readdir).toHaveBeenCalledTimes(2);
		expect(discovered).toHaveBeenCalledTimes(1);
	});
});
