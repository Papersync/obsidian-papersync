// Fills the shared cache once, so containers that start side by side do not all download
// the same files into it.
import ObsidianLauncher from 'obsidian-launcher';

const launcher = new ObsidianLauncher({ cacheDir: '.obsidian-cache' });
for (const row of ['earliest', 'latest']) {
	const [app, installer] = await launcher.resolveVersion(row, row);
	console.log(`${row}: Obsidian ${app}, installer ${installer}, ${process.platform}-${process.arch}`);
	await launcher.downloadApp(app);
	await launcher.downloadInstaller(installer);
	await launcher.downloadChromedriver(installer);
}
await launcher.downloadPlugins([{ id: 'periodic-notes', version: '0.0.17' }]);
