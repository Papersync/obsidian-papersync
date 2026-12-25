import { DRIVE_PHOTO_WINDOW_MS, PHOTO_WINDOW_MS, PhotoWait } from '@/sync/photo-wait';
import type { ScanReference } from '@/sync/sync-backend';

const T0 = new Date('2026-10-17T12:00:00Z').getTime();
const ref = (id: string, extra: Partial<ScanReference> = {}): ScanReference => ({ id, jsonPath: `${id}.json`, imagePath: '', ...extra });

beforeEach(() => {
	jest.useFakeTimers();
	jest.setSystemTime(T0);
});
afterEach(() => jest.useRealTimers());

describe('a scan that names its photo', () => {
	it('waits for as long as it takes, and is late once its window is over', () => {
		const photos = new PhotoWait(jest.fn());
		expect(photos.wait(ref('a'), true)).toBe(true);
		expect([photos.count, photos.has('a'), photos.overdue]).toEqual([1, true, []]);
		jest.setSystemTime(T0 + PHOTO_WINDOW_MS);
		expect(photos.overdue).toEqual(['a']);
		jest.setSystemTime(T0 + 30 * 86_400_000);
		expect(photos.wait(ref('a'), true)).toBe(true);
		expect(photos.overdue).toEqual(['a']);
		photos.complete('a');
		expect([photos.count, jest.getTimerCount()]).toEqual([0, 0]);
	});

	it('one that is late already does not pull others in before their time, and they are late together', () => {
		const photos = new PhotoWait(jest.fn());
		const lateAt = (ms: number): string[] => { jest.setSystemTime(T0 + ms); return photos.endWindows(); };
		photos.wait(ref('old'), true);
		expect(lateAt(PHOTO_WINDOW_MS)).toEqual(['old']);
		photos.wait(ref('b'), true);
		jest.setSystemTime(T0 + PHOTO_WINDOW_MS + 4_000);
		photos.wait(ref('c'), true);
		expect(lateAt(2 * PHOTO_WINDOW_MS - 1_000)).toEqual(['old']);
		expect(lateAt(2 * PHOTO_WINDOW_MS)).toEqual(['old', 'b', 'c']);
		photos.pause();
	});

	it('one that names no photo keeps its whole window when another becomes late just before', () => {
		const photos = new PhotoWait(jest.fn());
		photos.wait(ref('a'), true);
		jest.setSystemTime(T0 + 1_000);
		photos.wait(ref('b'), true);
		photos.wait(ref('unnamed'), false);
		jest.setSystemTime(T0 + PHOTO_WINDOW_MS - 1);
		expect(photos.endWindows()).toEqual([]);
		jest.setSystemTime(T0 + PHOTO_WINDOW_MS);
		expect(photos.endWindows()).toEqual(['a', 'b']);
		expect(photos.wait(ref('unnamed'), false)).toBe(true);
		photos.pause();
	});

	it('is asked for less and less often, and never given up', async () => {
		const at: number[] = [];
		const photos = new PhotoWait(() => { at.push((Date.now() - T0 - PHOTO_WINDOW_MS) / 1000); return Promise.resolve(); });
		photos.wait(ref('a'), true);
		await jest.advanceTimersByTimeAsync(PHOTO_WINDOW_MS + 2_300_000);
		expect(at).toEqual([0, 2, 7, 37, 97, 397, 997, 1597, 2197]);
		photos.pause();
	});

	it('does not keep a later one from being late in time', async () => {
		const retry = jest.fn().mockResolvedValue(undefined);
		const photos = new PhotoWait(retry);
		photos.wait(ref('old'), true);
		await jest.advanceTimersByTimeAsync(3_600_000);
		retry.mockClear();
		photos.wait(ref('new'), false);
		await jest.advanceTimersByTimeAsync(PHOTO_WINDOW_MS);
		expect(retry).toHaveBeenCalledTimes(1);
		photos.pause();
	});

	it('is not opened again while nothing about it changed', () => {
		const photos = new PhotoWait(jest.fn());
		const known = ref('a', { revision: 'r1' });
		expect(photos.isUnchanged(known)).toBe(false);
		photos.wait(known, true);
		expect(photos.isUnchanged(known)).toBe(true);
		expect(photos.isUnchanged({ ...known, revision: 'r2' })).toBe(false);
		expect(photos.isUnchanged({ ...known, imagePath: 'a.jpg' })).toBe(false);
		photos.wait(ref('b'), true);
		expect(photos.isUnchanged(ref('b'))).toBe(false);
		photos.wait(ref('c', { revision: 'r1' }), false);
		expect(photos.isUnchanged(ref('c', { revision: 'r1' }))).toBe(false);
		photos.pause();
	});
});

it('drops the scans that are no longer listed', () => {
	const photos = new PhotoWait(jest.fn());
	photos.wait(ref('gone'), true);
	photos.wait(ref('kept'), true);
	photos.retain(new Set(['kept']));
	expect([photos.has('gone'), photos.has('kept')]).toEqual([false, true]);
	photos.retain(new Set());
	expect(jest.getTimerCount()).toBe(0);
});

it('rests while sync is stopped or offline', async () => {
	const retry = jest.fn().mockResolvedValue(undefined);
	const photos = new PhotoWait(retry);
	photos.pause();
	photos.wait(ref('a'), true);
	expect(jest.getTimerCount()).toBe(0);
	photos.resume();
	photos.pause();
	await jest.advanceTimersByTimeAsync(PHOTO_WINDOW_MS);
	expect(retry).not.toHaveBeenCalled();
	photos.resume();
	await jest.advanceTimersByTimeAsync(1_000);
	expect(retry).toHaveBeenCalledTimes(1);
	photos.pause();
});

// How long the window is shows best with a scan that names no photo: it ends its wait.
describe('the window', () => {
	const until = (extra: Partial<ScanReference>, windowMs?: number, override?: () => unknown): number => {
		const photos = new PhotoWait(jest.fn(), override);
		const from = Date.now();
		expect(photos.wait(ref('s', extra), false, windowMs)).toBe(true);
		let ms = 0;
		while (photos.wait(ref('s', extra), false, windowMs)) { jest.setSystemTime(from + (ms += 1_000)); }
		photos.pause();
		return ms;
	};

	it('is a minute from first sight in a folder', () => {
		expect(until({})).toBe(60_000);
	});

	it.each([
		['5 minutes after the upload on Drive', 120_000, 180_000],
		['at least a minute for an old upload', 3_600_000, 60_000],
		['at most 5 minutes from now when the clock of the source is ahead', -86_400_000, 300_000],
	])('is %s', (_name, age, expected) => {
		expect(until({ createdTime: new Date(T0 - age).toISOString() }, DRIVE_PHOTO_WINDOW_MS)).toBe(expected);
	});

	it.each([undefined, '', 'not-a-date'])('is 5 minutes from first sight for createdTime %p', (createdTime) => {
		expect(until({ createdTime }, DRIVE_PHOTO_WINDOW_MS)).toBe(300_000);
	});

	it('can be made shorter by a test, whatever createdTime says', () => {
		expect(until({ createdTime: new Date(T0).toISOString() }, DRIVE_PHOTO_WINDOW_MS, () => 3000)).toBe(3_000);
	});

	it.each([undefined, '3000', NaN, Infinity, 999, 0, -5, PHOTO_WINDOW_MS, 600_000])('ignores an unusable or longer override %p', (value) => {
		expect(until({}, undefined, () => value)).toBe(60_000);
	});
});
