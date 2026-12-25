import * as fs from 'fs';
import { ask } from '@/utils/fs';

// Obsidian on Electron 28 drops an answer when a window closes at that moment.
describe('a question to the disk', () => {
	const lost = (): Promise<never> => new Promise(() => undefined);
	const size = async (): Promise<number> => (await ask.lstat('/scan.json')).size;

	beforeEach(() => jest.useFakeTimers());
	afterEach(() => {
		jest.useRealTimers();
		jest.restoreAllMocks();
	});

	it.each(['lstat', 'stat', 'readdir'] as const)('%s is asked again when its answer got lost', async (kind) => {
		const answer = kind === 'readdir' ? ['scan.json'] : { size: 7 };
		const disk = jest.spyOn(fs.promises, kind).mockImplementationOnce(lost).mockResolvedValueOnce(answer as never);
		const asked = ask[kind]('/scans');
		await jest.advanceTimersByTimeAsync(2_000);
		expect(await asked).toBe(answer);
		expect(disk.mock.calls).toEqual([['/scans'], ['/scans']]);
	});

	it('is asked once when the answer comes, also when that is an error', async () => {
		const disk = jest.spyOn(fs.promises, 'lstat').mockResolvedValueOnce({ size: 7 } as never).mockRejectedValueOnce(new Error('gone'));
		expect(await size()).toBe(7);
		await expect(size()).rejects.toThrow('gone');
		await jest.advanceTimersByTimeAsync(60_000);
		expect(disk).toHaveBeenCalledTimes(2);
	});

	it('takes a late first answer, and never holds more than two threads on a folder that hangs', async () => {
		let answer: (stat: { size: number }) => void = () => undefined;
		const disk = jest.spyOn(fs.promises, 'lstat').mockImplementation(lost).mockImplementationOnce(() => new Promise((resolve) => { answer = resolve as never; }));
		const asked = size();
		await jest.advanceTimersByTimeAsync(60_000);
		expect(disk).toHaveBeenCalledTimes(2);
		answer({ size: 7 });
		expect(await asked).toBe(7);
	});
});
