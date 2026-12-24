// Disconnecting forgets the engine, and a startSync that finishes after unload
// starts nothing.
import PaperSyncPlugin from '@/main';
import { DEFAULT_SETTINGS } from '@/settings';
import { SyncEngine } from '@/sync/sync-engine';

type TestPlugin = PaperSyncPlugin & { saveData: jest.Mock };

function makePlugin(): TestPlugin {
	const app = { internalPlugins: { getPluginById: () => null } };
	const plugin = new PaperSyncPlugin(app as never, {} as never) as TestPlugin;
	plugin.saveData = jest.fn().mockResolvedValue(undefined);
	plugin.settings = { ...DEFAULT_SETTINGS, backendType: 'folder', folderPath: '/nonexistent-papersync-test', setupComplete: true };
	return plugin;
}

describe('PaperSyncPlugin sync lifecycle', () => {
	it('stopSync stops the engine and forgets it', () => {
		const plugin = makePlugin();
		const stop = jest.fn();
		plugin.syncEngine = { stop } as never;
		plugin.stopSync();
		expect(stop).toHaveBeenCalledTimes(1);
		expect(plugin.syncEngine).toBeNull();
	});

	it('runs one engine when sync is started twice at the same time', async () => {
		const plugin = makePlugin();
		const running = new Set<SyncEngine>();
		const start = jest.spyOn(SyncEngine.prototype, 'start').mockImplementation(function (this: SyncEngine) { running.add(this); });
		const stop = jest.spyOn(SyncEngine.prototype, 'stop').mockImplementation(function (this: SyncEngine) { running.delete(this); });
		await Promise.all([plugin.startSync(), plugin.startSync()]);
		expect([...running]).toEqual([plugin.syncEngine]);
		start.mockRestore();
		stop.mockRestore();
	});

	it('does not start an engine when the plugin was unloaded during startSync', async () => {
		const plugin = makePlugin();
		let release!: () => void;
		plugin.saveData.mockImplementation(() => new Promise<void>((resolve) => { release = resolve; }));
		const starting = plugin.startSync(); // waits on the first save of where scans go
		while (plugin.saveData.mock.calls.length === 0) { await Promise.resolve(); }
		plugin.onunload();
		release();
		await starting;
		expect(plugin.syncEngine).toBeNull();
	});
});
