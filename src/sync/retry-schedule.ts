// When something failed with a retriable error (most often "not downloaded yet" on an
// on-demand sync folder) and nothing else will come back to it, it is tried again on this
// schedule, staying at the last step until it clears.
export const RETRY_SCHEDULE_MS = [30_000, 60_000, 120_000, 300_000, 600_000] as const;

export function retryPause(step: number): number {
	return RETRY_SCHEDULE_MS[Math.min(step, RETRY_SCHEDULE_MS.length - 1)]!;
}
