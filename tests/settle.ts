import * as fs from 'fs';

// For tests that fake the clock over a real file system: file calls answer in real
// time, retries wait in faked time. Captured before any test fakes the timers.
const realTimeout = setTimeout;
export const realTick = (): Promise<void> => new Promise((resolve) => realTimeout(resolve, 2));

// The file calls that have not answered yet. While there is one the faked clock stands
// still: on a slow disk minutes of it would pass before the first file is read.
let open = 0;
let answered = 0;
function counted<T extends object>(target: T, names: ReadonlyArray<keyof T>): T {
	for (const name of names) {
		const call = target[name] as unknown;
		if (typeof call !== 'function') {continue;}
		Object.defineProperty(target, name, {
			configurable: true,
			writable: true,
			value: async (...args: unknown[]): Promise<unknown> => {
				open++;
				try {
					const result: unknown = await (call as (...a: unknown[]) => Promise<unknown>).apply(target, args);
					return name === 'open' ? counted(result as fs.promises.FileHandle, ['read', 'readFile', 'write', 'writeFile', 'stat', 'truncate', 'close']) : result;
				} finally {
					open--;
					answered++;
				}
			},
		});
	}
	return target;
}
counted(fs.promises, ['access', 'lstat', 'mkdir', 'open', 'readdir', 'readFile', 'rename', 'rm', 'stat', 'unlink', 'writeFile']);

/** Waits in real time until no file call is open, and none follows from the last answer. */
export async function diskAtRest(): Promise<void> {
	let last = answered;
	for (let quiet = 0, still = 0; quiet < 2;) {
		await realTick();
		quiet = open === 0 ? quiet + 1 : 0;
		still = answered === last ? still + 1 : 0;
		last = answered;
		if (still > 5_000) {throw new Error(`${open} file calls never answered`);}
	}
}

/** Runs the faked clock until the work is done, however long the disk takes. */
export async function settle<T>(work: Promise<T>): Promise<T> {
	let ended = false;
	const done = work.finally(() => { ended = true; });
	await diskAtRest();
	while (!ended) {
		await jest.advanceTimersByTimeAsync(1000);
		await diskAtRest();
	}
	return done;
}
