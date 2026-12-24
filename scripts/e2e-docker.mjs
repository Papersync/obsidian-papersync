// npm run test:e2e:docker [-- --spec <file> ...] [--obsidian earliest|latest] [--per-row <n>] [--coverage]
//
// The E2E suite in Linux containers: no window opens on this computer and nothing in this
// folder changes, except e2e-results/ (one log per container, a picture of every red test).
// Each container has its own display, vault and temp folder, and takes a share of the spec
// files for one Obsidian version. The latest row runs in Los Angeles time, as in CI: which day a
// scan belongs to is a question of the user's own clock. Only containers started here are ever stopped.
// --coverage: a build that counts which lines run (scripts/coverage), into e2e-results/coverage/.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const CEILING_MIN = 40;
const IMAGE = 'papersync-obsidian-e2e';
const CACHE = 'papersync-obsidian-e2e-cache';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'e2e-results');

const { values } = parseArgs({ options: {
	spec: { type: 'string', multiple: true, default: [] },
	obsidian: { type: 'string' },
	'per-row': { type: 'string', default: '3' },
	coverage: { type: 'boolean', default: false },
} });
const rows = values.obsidian === undefined ? ['earliest', 'latest'] : [values.obsidian];
const perRow = Number(values['per-row']);
if (!rows.every((row) => ['earliest', 'latest'].includes(row)) || !(perRow >= 1)) {
	console.error('--obsidian is earliest or latest, --per-row a number of containers');
	process.exit(2);
}

const all = fs.readdirSync(path.join(root, 'test/e2e')).filter((name) => name.endsWith('.e2e.ts')).sort();
const wanted = values.spec.map((spec) => `${path.basename(spec).replace(/\.e2e\.ts$/, '')}.e2e.ts`);
const unknown = wanted.filter((name) => !all.includes(name));
if (unknown.length > 0) {
	console.error(`No such spec: ${unknown.join(', ')}`);
	process.exit(2);
}
const specs = wanted.length > 0 ? wanted : all;

const started = Date.now();
const names = new Set();
function docker(args) {
	const { status } = spawnSync('docker', args, { cwd: root, stdio: 'inherit' });
	if (status !== 0) { stop(`docker ${args[0]} failed`, 1); }
}
function removeOurs() {
	if (names.size > 0) { spawnSync('docker', ['rm', '--force', ...names], { stdio: 'ignore' }); }
}
function stop(why, code) {
	console.error(`\n${why}: removing our containers`);
	removeOurs();
	process.exit(code);
}
for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
	process.on(signal, () => stop(signal, code));
}
setTimeout(() => stop(`Not done after ${CEILING_MIN} minutes`, 1), CEILING_MIN * 60_000).unref();

const node = fs.readFileSync(path.join(root, '.nvmrc'), 'utf-8').trim();
// Pulled once and then used from here, so a run does not depend on the registry.
for (const base of [`node:${node}-bookworm-slim`, 'ubuntu:24.04']) {
	if (spawnSync('docker', ['image', 'inspect', base], { stdio: 'ignore' }).status !== 0) { docker(['pull', '--quiet', base]); }
}
docker(['build', '--quiet', '--tag', IMAGE, '--build-arg', `NODE_VERSION=${node}`, '--file', 'test/e2e/docker/Dockerfile', '.']);

function container(name, args, mounts = []) {
	const id = `papersync-e2e-${process.pid}-${name}`;
	names.add(id);
	return ['run', '--rm', '--init', '--name', id, '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--shm-size', '1g',
		'--volume', `${CACHE}:/work/.obsidian-cache`, ...mounts, ...args];
}
docker(container('download', ['--entrypoint', 'node', IMAGE, 'test/e2e/docker/download.mjs']));

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
const jobs = rows.flatMap((row) => Array.from({ length: Math.min(perRow, specs.length) }, (_, n) => ({
	name: `${row}-${n + 1}`, row, specs: specs.filter((_spec, i) => i % Math.min(perRow, specs.length) === n),
})));
console.log(`${specs.length} spec files on ${rows.join(' and ')}, ${jobs.length} containers`);

function run({ name, row, specs: mine }) {
	const log = path.join(out, `${name}.log`);
	const from = Date.now();
	const file = fs.createWriteStream(log);
	const child = spawn('docker', container(name, [
		'--env', `OBSIDIAN_E2E_ROW=${row}`, '--env', 'OBSIDIAN_E2E_OUT=/out', '--env', `TZ=${row === 'latest' ? 'America/Los_Angeles' : 'UTC'}`,
		...(values.coverage ? ['--env', 'PAPERSYNC_COVERAGE=/out/coverage'] : []), IMAGE, ...mine.flatMap((spec) => ['--spec', `./test/e2e/${spec}`]),
	], ['--volume', `${out}:/out`]), { stdio: ['ignore', 'pipe', 'pipe'] });
	child.stdout.pipe(file);
	child.stderr.pipe(file);
	return new Promise((resolve) => {
		child.on('close', (code) => {
			// eslint-disable-next-line no-control-regex
			const text = fs.readFileSync(log, 'utf-8').replace(/\x1b\[[0-9;]*m/g, '');
			const passed = [...text.matchAll(/\] PASSED in .*\/([\w-]+)\.e2e\.ts/g)].map((m) => m[1]);
			// Nothing is shown by a file in which every test was skipped.
			const skipped = [...text.matchAll(/^» test\/e2e\/([\w-]+)\.e2e\.ts$([\s\S]*?)^(?:-{20,}|Spec Files)/gm)].flatMap(([, spec, said]) => {
				const tests = /^(\d+) skipped/m.exec(said)?.[1];
				return tests === undefined ? [] : [{ spec, tests, all: !/^\d+ passing/m.test(said) }];
			});
			const nothingShown = skipped.filter(({ all }) => all).length;
			const red = mine.map((spec) => spec.replace('.e2e.ts', '')).filter((spec) => !passed.includes(spec));
			console.log(`${code === 0 && red.length === 0 ? 'green' : 'RED  '} ${name}: ${passed.length - nothingShown} of ${mine.length} files passed, ${Math.round((Date.now() - from) / 1000)} s${skipped.map(({ spec, tests, all }) => `, SKIPPED: ${all ? 'all ' : ''}${tests} in ${spec}`).join('')}${red.length > 0 ? `, red: ${red.join(', ')}` : ''}`);
			resolve(code === 0 && red.length === 0);
		});
	});
}
const results = await Promise.all(jobs.map(run));
removeOurs();
// Earlier builds of this image only.
spawnSync('docker', ['image', 'prune', '--force', '--filter', 'label=papersync=obsidian-e2e'], { stdio: 'ignore' });
console.log(`${Math.round((Date.now() - started) / 1000)} s in all. Logs and pictures: e2e-results/`);
process.exit(results.every(Boolean) ? 0 : 1);
