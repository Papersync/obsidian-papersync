import { SyncState } from '@/sync/sync-state';

describe('SyncState', () => {
	it('initializes with the provided lastSyncTimestamp and idle status', () => {
		const s = new SyncState('2026-01-01T00:00:00Z');
		expect(s.status).toBe('idle');
		expect(s.lastSyncTimestamp).toBe('2026-01-01T00:00:00Z');
		expect(s.pendingCount).toBe(0);
		expect(s.isSyncing).toBe(false);
	});

	it('snapshot reflects current values', () => {
		const s = new SyncState('');
		s.setStatus('syncing', 3);
		expect(s.snapshot).toEqual({
			status: 'syncing',
			pendingCount: 3,
			lastSyncTimestamp: '',
			isSyncing: false,
			lastError: null,
			lastSyncCompletedAt: 0,
			emptySource: null,
			stuck: [],
			latePhotos: [],
			waitingForPhoto: 0,
			templateEmpty: false,
		});
	});

	it('recordSyncCompleted stamps wall-clock time, moves to synced, and notifies', () => {
		jest.useFakeTimers().setSystemTime(new Date('2026-07-19T10:00:00Z'));
		try {
			const s = new SyncState('');
			const listener = jest.fn();
			s.subscribe(listener);
			s.recordError('boom');

			s.recordSyncCompleted(2);

			expect(s.status).toBe('synced');
			expect(s.pendingCount).toBe(2);
			expect(s.lastError).toBeNull();
			expect(s.lastSyncCompletedAt).toBe(Date.parse('2026-07-19T10:00:00Z'));
			expect(s.snapshot.lastSyncCompletedAt).toBe(Date.parse('2026-07-19T10:00:00Z'));
			expect(listener).toHaveBeenCalledTimes(2); // recordError + recordSyncCompleted
		} finally {
			jest.useRealTimers();
		}
	});

	it('recordSyncCompleted notifies even when already synced with nothing new', () => {
		jest.useFakeTimers().setSystemTime(new Date('2026-07-19T10:00:00Z'));
		try {
			const s = new SyncState('');
			const listener = jest.fn();
			s.subscribe(listener);

			s.recordSyncCompleted(0);
			jest.setSystemTime(new Date('2026-07-19T10:05:00Z'));
			s.recordSyncCompleted(0); // same status + pendingCount — setStatus would skip

			expect(listener).toHaveBeenCalledTimes(2);
			expect(s.lastSyncCompletedAt).toBe(Date.parse('2026-07-19T10:05:00Z'));
		} finally {
			jest.useRealTimers();
		}
	});

	it('recordError stores the message, moves to error, and notifies', () => {
		const s = new SyncState('');
		const listener = jest.fn();
		s.subscribe(listener);

		s.recordError('Drive request failed (403): API disabled');

		expect(s.status).toBe('error');
		expect(s.lastError).toBe('Drive request failed (403): API disabled');
		expect(s.snapshot.lastError).toBe('Drive request failed (403): API disabled');
		expect(listener).toHaveBeenCalledTimes(1);
	});

	it('recordError notifies even on a repeat error so the detail refreshes', () => {
		const s = new SyncState('');
		const listener = jest.fn();
		s.subscribe(listener);

		s.recordError('first');
		s.recordError('second');

		expect(s.lastError).toBe('second');
		expect(listener).toHaveBeenCalledTimes(2);
	});

	it('a non-error status clears the last error', () => {
		const s = new SyncState('');
		s.recordError('boom');
		expect(s.lastError).toBe('boom');

		s.setStatus('synced', 0);
		expect(s.lastError).toBeNull();
		expect(s.snapshot.lastError).toBeNull();
	});

	it('notifies subscribers on changes, not on no-ops', () => {
		const s = new SyncState('');
		const listener = jest.fn();
		s.subscribe(listener);

		s.setStatus('synced', 0);
		s.setStatus('synced', 0); // no-op
		s.setStatus('synced', 5); // pendingCount changed → notify

		expect(listener).toHaveBeenCalledTimes(2);
	});

	it('subscribe returns an unsubscribe function', () => {
		const s = new SyncState('');
		const listener = jest.fn();
		const unsub = s.subscribe(listener);
		unsub();
		s.setStatus('syncing', 1);
		expect(listener).not.toHaveBeenCalled();
	});

	it('tryStartSync claims the lock once', () => {
		const s = new SyncState('');
		expect(s.tryStartSync()).toBe(true);
		expect(s.tryStartSync()).toBe(false);
		s.setSyncing(false);
		expect(s.tryStartSync()).toBe(true);
	});

	it('advanceTimestamp only moves forward', () => {
		const s = new SyncState('2026-04-12T14:30:00Z');
		s.advanceTimestamp('2026-04-12T14:31:00Z');
		expect(s.lastSyncTimestamp).toBe('2026-04-12T14:31:00Z');

		s.advanceTimestamp('2026-04-12T14:00:00Z'); // earlier — should not move backward
		expect(s.lastSyncTimestamp).toBe('2026-04-12T14:31:00Z');
	});

	it('an empty source is told once, and not on top of an error', () => {
		const s = new SyncState('');
		const seen = jest.fn();
		s.subscribe(seen);
		s.setEmptySource('folder_no_scans');
		s.setEmptySource('folder_no_scans');
		expect(seen).toHaveBeenCalledTimes(1);

		s.recordError('gone');
		s.setEmptySource(null);
		expect(seen).toHaveBeenCalledTimes(2);
		expect(s.snapshot).toMatchObject({ status: 'error', emptySource: null });
	});
});
