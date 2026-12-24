// Public plugins the suite installs into its throwaway vault, turned off. A spec turns on
// what it needs: periodic-notes.e2e.ts the first, other-plugins.e2e.ts the rest.
export const otherPlugins = [
	{ id: 'periodic-notes', version: '0.0.17' },
	{ id: 'templater-obsidian', version: '2.27.0' },
	{ id: 'dataview', version: '0.5.68' },
	{ id: 'js-engine', version: '0.4.0' },
];
