import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { FolderBackend } from '@/sync/folder-backend';

function makeTempDir(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), 'folder-backend-watch-'));
}

describe('FolderBackend.fetchImage', () => {
	let tmp: string;
	let backend: FolderBackend;

	beforeEach(() => {
		tmp = makeTempDir();
		backend = new FolderBackend(tmp);
	});

	afterEach(() => {
		fs.rmSync(tmp, { recursive: true, force: true });
	});

	it('returns the file contents as an ArrayBuffer', async () => {
		const imagePath = path.join(tmp, 'scan.jpg');
		fs.writeFileSync(imagePath, Buffer.from([0xff, 0xd8, 0xff, 0xd9])); // the start and the end of a JPEG

		const buf = await backend.fetchImage({ id: 'scan', jsonPath: '', imagePath });
		expect(buf.byteLength).toBe(4);
		expect(new Uint8Array(buf)[0]).toBe(0xff);
	});

	it('a photo that is still being written is not there yet', async () => {
		const imagePath = path.join(tmp, 'scan.jpg');
		const ref = { id: 'scan', jsonPath: '', imagePath };
		fs.writeFileSync(imagePath, 'first half');
		const reading = backend.fetchImage(ref);
		await new Promise((r) => setTimeout(r, 150));
		fs.appendFileSync(imagePath, ' and the rest');
		await expect(reading).resolves.toBeNull();
		await expect(backend.fetchImage(ref)).resolves.toHaveProperty('byteLength', 23);
	});

	describe('a copy that pauses half way', () => {
		const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(5000, 7), Buffer.from([0xff, 0xd9])]);
		const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(5000, 7), Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82])]);
		const ago = async (bytes: Buffer, ms: number): Promise<number | null> => {
			const imagePath = path.join(tmp, 'scan.jpg');
			fs.writeFileSync(imagePath, bytes);
			const time = new Date(Date.now() - ms);
			fs.utimesSync(imagePath, time, time);
			return (await backend.fetchImage({ id: 'scan', jsonPath: '', imagePath }))?.byteLength ?? null;
		};

		it.each([['JPEG', jpeg], ['PNG', png]])('is not the whole %s yet, until its end is there', async (_name, whole) => {
			expect(await ago(whole.subarray(0, 3000), 5_000)).toBeNull();
			expect(await ago(Buffer.concat([whole.subarray(0, 3000), Buffer.alloc(whole.length - 3000)]), 5_000)).toBeNull();
			expect(await ago(whole, 5_000)).toBe(whole.length);
			expect(await ago(Buffer.concat([whole, Buffer.alloc(100)]), 5_000)).toBe(whole.length + 100);
		});

		it('an older file is taken as it is, also one whose time is wrong, and so is a picture of another kind', async () => {
			expect(await ago(jpeg.subarray(0, 3000), 10 * 60_000)).toBe(3000);
			expect(await ago(jpeg.subarray(0, 3000), -86_400_000)).toBe(3000);
			expect(await ago(Buffer.alloc(3000, 7), 5_000)).toBe(3000);
		});
	});

	it('a photo that comes down from the cloud only while it is asked for is used', async () => {
		const imagePath = path.join(tmp, 'scan.jpg');
		fs.writeFileSync(imagePath, 'photo');
		const spy = jest.spyOn(fs.promises, 'lstat').mockRejectedValueOnce(Object.assign(new Error('gone'), { code: 'ENOENT' }));
		await expect(backend.fetchImage({ id: 'scan', jsonPath: '', imagePath })).resolves.toHaveProperty('byteLength', 5);
		spy.mockRestore();
	});

	it.each([
		['grows', (file: string) => fs.appendFileSync(file, ' more')],
		['grows and keeps its time', (file: string) => { fs.appendFileSync(file, ' more'); fs.utimesSync(file, 1000, 1000); }],
		['is taken away', (file: string) => fs.rmSync(file)],
	])('nor is one that %s while it is read', async (_name, change) => {
		const imagePath = path.join(tmp, 'scan.jpg');
		fs.writeFileSync(imagePath, 'first half');
		fs.utimesSync(imagePath, 1000, 1000);
		const readFile = fs.promises.readFile;
		const spy = jest.spyOn(fs.promises, 'readFile').mockImplementation((async (...args: Parameters<typeof readFile>) => {
			const read = await readFile(...args);
			change(imagePath);
			return read;
		}) as never);
		await expect(backend.fetchImage({ id: 'scan', jsonPath: '', imagePath })).resolves.toBeNull();
		spy.mockRestore();
	});
});

describe('FolderBackend.start watcher', () => {
	let tmp: string;
	let backend: FolderBackend;

	beforeEach(() => {
		tmp = makeTempDir();
		backend = new FolderBackend(tmp);
	});

	afterEach(() => {
		backend.stop();
		fs.rmSync(tmp, { recursive: true, force: true });
	});

	it('looks again when a photo lands, and tells that there was nothing new', async () => {
		const succeeded = jest.fn();
		backend.setOnPollResult({ succeeded });
		backend.start();
		await new Promise((r) => setTimeout(r, 700));
		expect(succeeded).toHaveBeenCalledTimes(1);
		fs.writeFileSync(path.join(tmp, 'late.jpg'), 'photo');
		await new Promise((r) => setTimeout(r, 900));
		expect(succeeded).toHaveBeenCalledTimes(2);
	}, 15000);

	it('fires the discovery callback when a new JSON file lands', async () => {
		const seen: string[] = [];
		backend.setOnScanDiscovered((refs) => {
			for (const r of refs) {seen.push(r.id);}
		});
		backend.start();

		// Allow initial debounce + immediate scan
		await new Promise((r) => setTimeout(r, 700));

		// Drop a paired scan into the watched folder
		const base = '2026-04-12-143000';
		fs.writeFileSync(
			path.join(tmp, `${base}.json`),
			JSON.stringify({
				version: '1',
				createdAt: '2026-04-12T14:30:00.000Z',
				markdown: '# Hi',
				confidence: 90,
				provider: 'claude',
				model: 'claude-sonnet-4',
				imageFileName: `${base}.jpg`,
			})
		);
		fs.writeFileSync(path.join(tmp, `${base}.jpg`), 'image-bytes');

		// Wait past the debounce
		await new Promise((r) => setTimeout(r, 900));

		expect(seen).toContain(base);
	}, 15000);
});

describe('FolderBackend.start watcher error event (#6)', () => {
	let tmp: string;
	let backend: FolderBackend;

	beforeEach(() => {
		tmp = makeTempDir();
		backend = new FolderBackend(tmp);
	});

	afterEach(() => {
		backend.stop();
		fs.rmSync(tmp, { recursive: true, force: true });
	});

	it('absorbs a watcher error event and drops the watcher instead of throwing uncaught', () => {
		backend.start();
		const watcher = (backend as unknown as { watcher: fs.FSWatcher | null }).watcher;
		expect(watcher).not.toBeNull();

		// Without our 'error' listener, emitting 'error' on an EventEmitter throws
		// uncaught. Our handler must log and stop, absorbing it.
		expect(() => watcher!.emit('error', new Error('watched folder vanished'))).not.toThrow();

		// The handler dropped the dead watcher (and now waits for the folder to come
		// back; see folder-backend-rearm.test.ts).
		expect((backend as unknown as { watcher: fs.FSWatcher | null }).watcher).toBeNull();
	});
});

describe('FolderBackend.start error path', () => {
	it('logs and recovers if the folder does not exist', () => {
		const backend = new FolderBackend('/non/existent/folder/papersync');
		expect(() => backend.start()).not.toThrow();
		backend.stop();
	});

	it('catches discoverUnsynced rejection inside the debounced timer (folder deleted between start and fire)', async () => {
		const tmp = makeTempDir();
		const backend = new FolderBackend(tmp);
		try {
			backend.start();
			// Pull the rug — delete the folder before the debounce fires (~500ms).
			fs.rmSync(tmp, { recursive: true, force: true });
			// Wait past the debounce so discoverUnsynced runs and rejects internally.
			await new Promise((r) => setTimeout(r, 700));
			// No throw escaping into the test runner means the internal catch did its job.
		} finally {
			backend.stop();
		}
	}, 15000);

	it('stringifies a non-Error rejection from discovery inside the debounced timer (String(err) branch)', async () => {
		jest.useFakeTimers();
		const tmp = makeTempDir();
		const backend = new FolderBackend(tmp);
		const spy = jest
			.spyOn(backend as unknown as { discoverUnsynced: () => Promise<unknown> }, 'discoverUnsynced')
			.mockRejectedValue('discovery-blew-up'); // non-Error → String(err) branch
		try {
			backend.start(); // schedules the 500ms debounced discovery
			await jest.advanceTimersByTimeAsync(600); // fire it deterministically
		} finally {
			spy.mockRestore();
			backend.stop();
			jest.useRealTimers();
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});
});

describe('FolderBackend.start — discovery with no callback registered', () => {
	const scanBody = {
		version: '1',
		createdAt: '2026-04-12T14:30:00.000Z',
		markdown: '# Hi',
		confidence: 90,
		provider: 'claude',
		model: 'claude-sonnet-4',
	};

	it('does not throw when discovery finds refs but onScanDiscovered is unset (nullish optional chain)', async () => {
		const tmp = makeTempDir();
		const base = '2026-11-11-210000';
		fs.writeFileSync(
			path.join(tmp, `${base}.json`),
			JSON.stringify({ ...scanBody, imageFileName: `${base}.jpg` })
		);
		fs.writeFileSync(path.join(tmp, `${base}.jpg`), 'image-bytes');

		const backend = new FolderBackend(tmp);
		try {
			// No setOnScanDiscovered — the debounced discovery finds 1 ref and must
			// short-circuit `this.onScanDiscovered?.(refs)` without throwing.
			backend.start();
			await new Promise((r) => setTimeout(r, 900));
		} finally {
			backend.stop();
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	}, 15000);
});

describe('FolderBackend stop during a discovery pass', () => {
	it('does not hand over scans from a pass that finished after stop()', async () => {
		jest.useFakeTimers();
		const tmp = makeTempDir();
		fs.writeFileSync(path.join(tmp, 'a.json'), JSON.stringify({ markdown: 'x' }));
		const backend = new FolderBackend(tmp, 60_000);
		const onDiscovered = jest.fn().mockResolvedValue(undefined);
		backend.setOnScanDiscovered(onDiscovered);
		let finish!: () => void;
		const real = backend.discoverUnsynced.bind(backend);
		jest.spyOn(backend, 'discoverUnsynced').mockImplementation(() => new Promise((resolve) => { finish = () => resolve(real()); }));
		try {
			backend.start();
			await jest.advanceTimersByTimeAsync(600); // the debounced pass starts
			backend.stop();
			finish();
			await jest.advanceTimersByTimeAsync(0);
			await Promise.resolve();
			expect(onDiscovered).not.toHaveBeenCalled();
		} finally {
			backend.stop();
			jest.useRealTimers();
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it('logs a failed import instead of leaving its promise unhandled', async () => {
		jest.useFakeTimers();
		const tmp = makeTempDir();
		fs.writeFileSync(path.join(tmp, 'a.json'), JSON.stringify({ markdown: 'x' }));
		const backend = new FolderBackend(tmp, 60_000);
		const onDiscovered = jest.fn().mockRejectedValue(new Error('import blew up'));
		backend.setOnScanDiscovered(onDiscovered);
		try {
			backend.start();
			await jest.advanceTimersByTimeAsync(600);
			// Discovery reads the folder with real fs calls, which fake timers do not
			// wait for: on a slow CI runner the read was still pending after the
			// advance (PR 24, 2026-11-11). Let real I/O finish, bounded so a broken
			// discovery still fails here rather than hanging.
			for (let i = 0; i < 200 && onDiscovered.mock.calls.length === 0; i++) {
				await fs.promises.stat(tmp);
				await jest.advanceTimersByTimeAsync(0);
			}
			expect(onDiscovered).toHaveBeenCalledTimes(1);
		} finally {
			backend.stop();
			jest.useRealTimers();
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});
});
