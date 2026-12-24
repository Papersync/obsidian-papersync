// Counts which source lines run, the same way in the unit tests and in Obsidian, so that the
// two add up. The counters go into the TypeScript itself, before any build:
//   the unit tests   jest.config.cjs beside this file uses it as transform and as setup file
//   Obsidian         esbuild.config.mjs uses `esbuildPlugin` when PAPERSYNC_COVERAGE names a folder
// The instrumenter comes with Jest.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createInstrumenter } = require('istanbul-lib-instrument');

const root = path.resolve(__dirname, '../..');
const nameOf = (file) => path.relative(root, file).split(path.sep).join('/');

// What ships. dev-tools.ts is not in the production build.
function sources() {
	return fs.readdirSync(path.join(root, 'src'), { recursive: true, encoding: 'utf8' })
		.map((name) => nameOf(path.join(root, 'src', name)))
		.filter((name) => name.endsWith('.ts') && !name.endsWith('.d.ts') && name !== 'src/utils/dev-tools.ts').sort();
}

/** The source with its counters, these at zero, and which state of the file they belong to. */
function instrument(file) {
	const instrumenter = createInstrumenter({
		esModules: true, compact: false, parserPlugins: ['typescript'],
		coverageVariable: '__papersyncCoverage__', coverageGlobalScope: 'globalThis', coverageGlobalScopeFunc: false,
	});
	const code = instrumenter.instrumentSync(fs.readFileSync(path.join(root, file), 'utf8'), file);
	return { code, empty: instrumenter.lastFileCoverage(), hash: /hash = "(\w+)"/.exec(code)[1] };
}

const counted = () => JSON.stringify(Object.entries(globalThis.__papersyncCoverage__ ?? {}).map(([file, { hash, s, f, b }]) => ({ file, hash, s, f, b })));

// Runs in Obsidian, in front of the plugin: writes the counters of this page to a file of its
// own five times a second, so they outlive a reload and the end of the session.
const writer = (dir) => `if (!globalThis.__papersyncCounting__) {
	globalThis.__papersyncCounting__ = true;
	const { renameSync, writeFileSync } = require('fs');
	const file = ${JSON.stringify(dir)} + '/' + crypto.randomUUID() + '.json';
	let last = '';
	const counted = ${counted};
	const write = () => {
		const now = counted();
		if (now === last) {return;}
		last = now;
		writeFileSync(file + '.tmp', now);
		renameSync(file + '.tmp', file);
	};
	window.setInterval(write, 200);
	window.addEventListener('pagehide', write);
}
`;

module.exports = {
	root, sources, instrument,
	esbuildPlugin: (dir) => ({
		name: 'coverage',
		setup(build) {
			fs.mkdirSync(dir, { recursive: true });
			const files = new Set(sources());
			build.onLoad({ filter: /[\\/]src[\\/].*\.ts$/ }, ({ path: file }) => {
				const name = nameOf(file);
				if (!files.has(name)) {return undefined;}
				return { loader: 'ts', contents: (name === 'src/main.ts' ? writer(dir) : '') + instrument(name).code };
			});
		},
	}),
	// The transform: counters in, types out, the same modules as ts-jest makes.
	process(_source, file) {
		const ts = require('typescript');
		const name = nameOf(file);
		const { outputText } = ts.transpileModule(sources().includes(name) ? instrument(name).code : _source, { fileName: file, compilerOptions: {
			module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2018, esModuleInterop: true,
		} });
		return { code: outputText };
	},
};

// The setup file: at the end of every test file.
if (typeof afterAll === 'function') {
	afterAll(() => { fs.writeFileSync(path.join(process.env.PAPERSYNC_COVERAGE, `${randomUUID()}.json`), counted()); });
}
