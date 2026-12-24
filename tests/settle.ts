// For tests that fake the clock over a real file system: file calls answer in real
// time, retries wait in faked time. Captured before any test fakes the timers.
const realTimeout = setTimeout;
export const realTick = (): Promise<void> => new Promise((resolve) => realTimeout(resolve, 2));

/** Runs the faked clock until the work is done, however long the disk takes. */
export async function settle<T>(work: Promise<T>): Promise<T> {
	let ended = false;
	const done = work.finally(() => { ended = true; });
	while (!ended) {
		await jest.advanceTimersByTimeAsync(1000);
		await realTick();
	}
	return done;
}
