import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { FolderBackend } from '@/sync/folder-backend';

function makeTempDir(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), 'folder-backend-test-'));
}

function writeScanJson(dir: string, base: string, body: Record<string, unknown>): void {
	fs.writeFileSync(path.join(dir, `${base}.json`), JSON.stringify(body));
}

function writeBlob(dir: string, name: string): void {
	fs.writeFileSync(path.join(dir, name), 'blob');
}

const baseScan = {
	version: '1',
	createdAt: '2026-04-12T14:30:00.000Z',
	markdown: '# Sample',
	confidence: 90,
	provider: 'claude',
	model: 'claude-sonnet-4',
};

describe('FolderBackend.discoverUnsynced', () => {
	let tmp: string;
	let backend: FolderBackend;

	beforeEach(() => {
		tmp = makeTempDir();
		backend = new FolderBackend(tmp);
	});

	afterEach(() => {
		fs.rmSync(tmp, { recursive: true, force: true });
	});

	it('gives a ref a revision that changes when its JSON changes', async () => {
		writeScanJson(tmp, 'a', { ...baseScan, version: '9' });
		const [first] = await backend.discoverUnsynced();
		writeScanJson(tmp, 'a', { ...baseScan });
		fs.utimesSync(path.join(tmp, 'a.json'), new Date(2030, 0, 1), new Date(2030, 0, 1));
		const [second] = await backend.discoverUnsynced();
		expect(first!.revision).toEqual(expect.any(String));
		expect(second!.revision).not.toBe(first!.revision);
	});

	it('pairs a JSON scan with its .jpg companion', async () => {
		const base = '2026-04-12-143000';
		writeScanJson(tmp, base, { ...baseScan, imageFileName: `${base}.jpg` });
		writeBlob(tmp, `${base}.jpg`);

		const refs = await backend.discoverUnsynced();
		expect(refs).toHaveLength(1);
		expect(refs[0].id).toBe(base);
		expect(refs[0].imagePath).toBe(path.join(tmp, `${base}.jpg`));
	});

	it('pairs a JSON scan with a .png companion (legacy archive)', async () => {
		const base = '2025-09-01-101010';
		writeScanJson(tmp, base, { ...baseScan, imageFileName: `${base}.png` });
		writeBlob(tmp, `${base}.png`);

		const refs = await backend.discoverUnsynced();
		expect(refs).toHaveLength(1);
		expect(refs[0].imagePath).toBe(path.join(tmp, `${base}.png`));
	});

	it('pairs a JSON scan with a .jpeg companion', async () => {
		const base = '2026-01-01-091500';
		writeScanJson(tmp, base, { ...baseScan, imageFileName: `${base}.jpeg` });
		writeBlob(tmp, `${base}.jpeg`);

		const refs = await backend.discoverUnsynced();
		expect(refs).toHaveLength(1);
		expect(refs[0].imagePath).toBe(path.join(tmp, `${base}.jpeg`));
	});

	it('falls back to extension probing when imageFileName field is missing', async () => {
		const base = '2026-02-02-120000';
		writeScanJson(tmp, base, { ...baseScan });
		writeBlob(tmp, `${base}.png`);

		const refs = await backend.discoverUnsynced();
		expect(refs).toHaveLength(1);
		expect(refs[0].imagePath).toBe(path.join(tmp, `${base}.png`));
	});

	it('probes for a .jpg companion by extension when imageFileName is absent', async () => {
		const base = '2026-09-09-190000';
		writeScanJson(tmp, base, { ...baseScan }); // no imageFileName field
		writeBlob(tmp, `${base}.jpg`);

		const refs = await backend.discoverUnsynced();
		expect(refs).toHaveLength(1);
		expect(refs[0].imagePath).toBe(path.join(tmp, `${base}.jpg`));
	});

	it('probes for a .jpeg companion by extension when imageFileName is absent and no .jpg exists', async () => {
		const base = '2026-10-10-200000';
		writeScanJson(tmp, base, { ...baseScan }); // no imageFileName field
		writeBlob(tmp, `${base}.jpeg`);

		const refs = await backend.discoverUnsynced();
		expect(refs).toHaveLength(1);
		expect(refs[0].imagePath).toBe(path.join(tmp, `${base}.jpeg`));
	});

	it.each([
		['renamed-photo.jpeg', 'renamed-photo.jpeg'],
		['stale.jpg', 'scan.jpg'],
		['bad..jpg', 'scan.jpg'],
		[42, 'scan.jpg'],
	])('pairs metadata %j using the directory snapshot', async (imageFileName, expected) => {
		writeScanJson(tmp, 'scan', { ...baseScan, imageFileName });
		writeBlob(tmp, 'scan.jpg');
		writeBlob(tmp, 'renamed-photo.jpeg');
		writeBlob(tmp, 'bad..jpg');
		const refs = await backend.discoverUnsynced();
		expect(refs[0].imagePath).toBe(path.join(tmp, expected));
	});

	it('prefers the JSON-declared imageFileName even when other extensions exist on disk', async () => {
		const base = '2026-03-03-130000';
		writeScanJson(tmp, base, { ...baseScan, imageFileName: `${base}.png` });
		writeBlob(tmp, `${base}.png`);
		writeBlob(tmp, `${base}.jpg`); // a stray .jpg should NOT win

		const refs = await backend.discoverUnsynced();
		expect(refs[0].imagePath).toBe(path.join(tmp, `${base}.png`));
	});

	it('skips scans already marked synced', async () => {
		const base = '2026-04-04-140000';
		writeScanJson(tmp, base, { ...baseScan, imageFileName: `${base}.jpg`, synced: true });
		writeBlob(tmp, `${base}.jpg`);

		const refs = await backend.discoverUnsynced();
		expect(refs).toHaveLength(0);
	});

	it('discovers intact JSON when its companion image is missing', async () => {
		const base = '2026-05-05-150000';
		writeScanJson(tmp, base, { ...baseScan, imageFileName: `${base}.jpg` });
		// no companion image on disk

		const refs = await backend.discoverUnsynced();
		expect(refs).toHaveLength(1);
		expect(refs[0].imagePath).toBe('');
	});

	it.each([['truncated', '{ not valid json'], ['empty', ''], ['null', 'null']])('lists a damaged scan JSON (%s) beside a good one, so fetchScan can report it', async (_kind, content) => {
		const goodBase = '2026-06-06-160000';
		writeScanJson(tmp, goodBase, { ...baseScan, imageFileName: `${goodBase}.jpg` });
		writeBlob(tmp, `${goodBase}.jpg`);
		fs.writeFileSync(path.join(tmp, 'damaged.json'), content);

		const refs = await backend.discoverUnsynced();
		expect(refs.map((r) => r.id).sort()).toEqual([goodBase, 'damaged']);
		await expect(backend.fetchScan(refs.find((r) => r.id === 'damaged')!)).rejects.toMatchObject({ type: 'schema_mismatch' });
	});

	it('lists a scan whose content cannot be read right now, so it is not passed over in silence', async () => {
		writeScanJson(tmp, 'offloaded', { ...baseScan, imageFileName: 'offloaded.jpg' });
		const spy = jest.spyOn(fs.promises, 'readFile').mockRejectedValue(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }));
		try {
			expect(await backend.discoverUnsynced()).toEqual([{ id: 'offloaded', jsonPath: path.join(tmp, 'offloaded.json'), imagePath: '' }]);
			// Deleted between the listing and the read: that one is simply gone.
			spy.mockRejectedValue(Object.assign(new Error('gone'), { code: 'ENOENT' }));
			expect(await backend.discoverUnsynced()).toEqual([]);
		} finally {
			spy.mockRestore();
		}
	});

	it('ignores hidden files such as the ._ companions macOS writes on exFAT drives', async () => {
		fs.writeFileSync(path.join(tmp, '._2026-06-06-160000.json'), Buffer.from([0x00, 0x05, 0x16, 0x07]));
		expect(await backend.discoverUnsynced()).toEqual([]);
	});

	it('returns multiple refs for multiple paired scans', async () => {
		const bases = ['2026-07-07-170000', '2026-07-07-170100', '2026-07-07-170200'];
		for (const b of bases) {
			writeScanJson(tmp, b, { ...baseScan, imageFileName: `${b}.jpg` });
			writeBlob(tmp, `${b}.jpg`);
		}
		const refs = await backend.discoverUnsynced();
		expect(refs).toHaveLength(3);
		expect(refs.map((r) => r.id).sort()).toEqual([...bases].sort());
	});
});

describe('FolderBackend.fetchScan', () => {
	let tmp: string;
	let backend: FolderBackend;

	beforeEach(() => {
		tmp = makeTempDir();
		backend = new FolderBackend(tmp);
	});

	afterEach(() => {
		fs.rmSync(tmp, { recursive: true, force: true });
	});

	it('returns a validated ScanFile for a well-formed JSON', async () => {
		const base = '2026-04-12-143000';
		writeScanJson(tmp, base, { ...baseScan, imageFileName: `${base}.jpg` });
		writeBlob(tmp, `${base}.jpg`);

		const ref = {
			id: base,
			jsonPath: path.join(tmp, `${base}.json`),
			imagePath: path.join(tmp, `${base}.jpg`),
		};
		const scan = await backend.fetchScan(ref);
		expect(scan.markdown).toBe('# Sample');
		expect(scan.confidence).toBe(90);
		expect(scan.imageFileName).toBe(`${base}.jpg`);
	});

	it('throws schema_mismatch for a JSON missing required fields', async () => {
		fs.writeFileSync(path.join(tmp, 'bad.json'), JSON.stringify({ version: '1' }));
		const ref = {
			id: 'bad',
			jsonPath: path.join(tmp, 'bad.json'),
			imagePath: path.join(tmp, 'bad.jpg'),
		};
		await expect(backend.fetchScan(ref)).rejects.toMatchObject({ type: 'schema_mismatch' });
	});

	it('throws scan_newer_version for a scan from a newer app', async () => {
		fs.writeFileSync(path.join(tmp, 'newer.json'), JSON.stringify({ version: 99, markdown: 'x' }));
		const ref = { id: 'newer', jsonPath: path.join(tmp, 'newer.json'), imagePath: '' };
		await expect(backend.fetchScan(ref)).rejects.toMatchObject({ type: 'scan_newer_version', retriable: false });
	});

	it('normalizes string version to numeric v1', async () => {
		const base = '2026-04-12-143000';
		// Older writers emitted string v1; reads now normalize it.
		writeScanJson(tmp, base, { ...baseScan, version: '1', imageFileName: `${base}.jpg` });
		writeBlob(tmp, `${base}.jpg`);
		const ref = {
			id: base,
			jsonPath: path.join(tmp, `${base}.json`),
			imagePath: path.join(tmp, `${base}.jpg`),
		};
		const scan = await backend.fetchScan(ref);
		expect(scan.version).toBe(1);
	});
});

describe('FolderBackend.markSynced', () => {
	let tmp: string;
	let backend: FolderBackend;

	beforeEach(() => {
		tmp = makeTempDir();
		backend = new FolderBackend(tmp);
	});

	afterEach(() => {
		fs.rmSync(tmp, { recursive: true, force: true });
	});

	it('never empties a scan while marking it, even when the new JSON is shorter', async () => {
		const ref = { id: 'page', jsonPath: path.join(tmp, 'page.json'), imagePath: path.join(tmp, 'page.jpg') };
		const original = { ...baseScan, markdown: 'صورة 📷', imageFileName: 'page.jpg', synced: false };
		const text = JSON.stringify(original, null, 8).replace('ص', '\\u0635');
		fs.writeFileSync(ref.jsonPath, text);
		fs.writeFileSync(ref.imagePath, 'untouched');
		// Observe the file after open but before the first byte is written.
		const write = fs.promises.writeFile;
		let onOpen = '';
		const spy = jest.spyOn(fs.promises, 'writeFile').mockImplementationOnce(async (file, data, options) => {
			const handle = await fs.promises.open(file as string, (options as { flag: number }).flag);
			try {
				onOpen = fs.readFileSync(ref.jsonPath, 'utf8');
				await write(handle, data);
			} finally {
				await handle.close();
			}
		});
		try {
			await backend.markSynced(ref);
		} finally {
			spy.mockRestore();
		}
		expect(onOpen).toBe(text);
		expect(JSON.parse(fs.readFileSync(ref.jsonPath, 'utf8'))).toEqual({ ...original, synced: true });
		expect(fs.readFileSync(ref.imagePath, 'utf8')).toBe('untouched');
	});

	it('writes synced:true into the JSON file in place', async () => {
		const base = '2026-04-12-143000';
		writeScanJson(tmp, base, { ...baseScan, imageFileName: `${base}.jpg`, confidence: 0.9, title: '  Raw  ', future: { keep: true } });
		const ref = {
			id: base,
			jsonPath: path.join(tmp, `${base}.json`),
			imagePath: path.join(tmp, `${base}.jpg`),
		};

		await backend.markSynced(ref);

		const updated = JSON.parse(fs.readFileSync(ref.jsonPath, 'utf-8'));
		expect(updated.synced).toBe(true);
		expect(updated).toMatchObject({ version: '1', confidence: 0.9, title: '  Raw  ', future: { keep: true } });
		// Original fields preserved
		expect(updated.markdown).toBe('# Sample');
		expect(updated.imageFileName).toBe(`${base}.jpg`);
	});
});

describe('FolderBackend lifecycle', () => {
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

	it('start() then stop() does not throw and is idempotent', () => {
		expect(() => backend.start()).not.toThrow();
		expect(() => backend.stop()).not.toThrow();
		expect(() => backend.stop()).not.toThrow();
	});
});

describe('FolderBackend.discoverUnsynced — unreadable companion image', () => {
	let tmp: string;
	let backend: FolderBackend;

	beforeEach(() => {
		tmp = makeTempDir();
		backend = new FolderBackend(tmp);
	});

	afterEach(() => {
		fs.rmSync(tmp, { recursive: true, force: true });
	});

	it('keeps a scan whose declared companion image is a broken symlink', async () => {
		const base = '2026-08-08-180000';
		writeScanJson(tmp, base, { ...baseScan, imageFileName: `${base}.jpg` });
		// Symlink target does not exist → fs.promises.access(R_OK) throws ENOENT
		fs.symlinkSync('/does/not/exist/anywhere.jpg', path.join(tmp, `${base}.jpg`));

		const refs = await backend.discoverUnsynced();
		expect(refs).toHaveLength(1);
		expect(await backend.fetchImage(refs[0])).toBeNull();
	});
});
