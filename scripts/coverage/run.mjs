// npm run coverage:all
//
// Which source lines run in the unit tests, in Obsidian (the E2E suite in Docker, both
// versions), and in either. Fails when the README badge says more than that. CI runs the
// parts one by one: --unit, the E2E suite on a build with counters, then --report.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { parseArgs } from 'node:util';
import libCoverage from 'istanbul-lib-coverage';
import counters from './counters.cjs';

const { root, sources, instrument } = counters;
const { values } = parseArgs({ options: { unit: { type: 'boolean' }, report: { type: 'boolean' } } });
const unitDir = path.join(root, 'coverage/unit');
const e2eDir = path.join(root, 'e2e-results/coverage');

function run(args, env = {}) {
	const { status } = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit', env: { ...process.env, ...env } });
	if (status !== 0) {process.exit(status ?? 1);}
}
if (!values.report) {
	fs.rmSync(unitDir, { recursive: true, force: true });
	fs.mkdirSync(unitDir, { recursive: true });
	run(['node_modules/jest/bin/jest.js', '--config', 'scripts/coverage/jest.config.cjs', '--ci', '--silent'], { PAPERSYNC_COVERAGE: unitDir });
	if (values.unit) {process.exit(0);}
	run(['scripts/e2e-docker.mjs', '--coverage']);
}

const made = new Map(sources().map((file) => [file, instrument(file)]));
function read(...dirs) {
	const map = libCoverage.createCoverageMap({});
	for (const { empty } of made.values()) {map.addFileCoverage(structuredClone(empty));}
	for (const dir of dirs) {
		const results = fs.readdirSync(dir).filter((name) => name.endsWith('.json'));
		if (results.length === 0) {throw new Error(`Nothing was counted in ${dir}`);}
		for (const { file, hash, s, f, b } of results.flatMap((name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')))) {
			// Counters of another state of the source would land on the wrong lines.
			if (hash !== made.get(file)?.hash) {throw new Error(`${file} changed since the tests ran: run them again`);}
			map.addFileCoverage({ ...structuredClone(made.get(file).empty), s, f, b });
		}
	}
	return map;
}
const [unit, e2e, both] = [read(unitDir), read(e2eDir), read(unitDir, e2eDir)];

const percent = ({ covered, total }) => (total === 0 ? '-' : (100 * covered / total).toFixed(1)).padStart(6);
const row = (name, summaries, open = '') => console.log(`${name.padEnd(36)}${summaries.map((s) => `${percent(s.lines)}${percent(s.branches)}`).join('  |')}  |  ${open}`);
console.log(`${''.padEnd(36)}        unit  |         E2E  |      either  |\n${'file'.padEnd(36)}${Array(3).fill(' lines  brch').join('  |')}  |  lines in neither`);
for (const file of made.keys()) {
	row(file, [unit, e2e, both].map((map) => map.fileCoverageFor(file).toSummary()), both.fileCoverageFor(file).getUncoveredLines().join(' '));
}
row('all', [unit, e2e, both].map((map) => map.getCoverageSummary()));

const measured = Math.floor(both.getCoverageSummary().lines.pct);
const badge = Number(/badge\/coverage-(\d+)%25-/.exec(fs.readFileSync(path.join(root, 'README.md'), 'utf8'))?.[1]);
console.log(`\nLines that run in a test: ${both.getCoverageSummary().lines.pct} %. The README badge says ${badge} %.`);
if (!(badge <= measured)) {
	console.error(`The badge must not say more than ${measured} %.`);
	process.exit(1);
}
if (badge < measured) {console.log(`It could say ${measured} %.`);}
