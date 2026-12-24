// npm run test:e2e:mac
//
// The E2E specs that show something only on a Mac. They open Obsidian windows here. The
// whole suite, these included, runs in Linux containers (npm run test:e2e:docker): a new
// spec belongs there and needs nothing here. Add one below only with a reason that a
// container cannot give.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import process from 'node:process';

const MAC_ONLY = {
	'icloud-real': 'a real iCloud Drive folder, and files that macOS moved off the disk',
	'watcher-import': 'macOS reports changes in a folder in its own way',
	'folder-backend': 'macOS does not report a watched folder that is deleted; Settings as a window of its own',
	'added-notice': 'which window macOS brings to the front',
};

if (process.platform !== 'darwin') {
	console.error('These specs are for a Mac. Elsewhere: npm run test:e2e:docker');
	process.exit(2);
}
const specs = Object.keys(MAC_ONLY).map((name) => `./test/e2e/${name}.e2e.ts`);
const gone = specs.filter((spec) => !fs.existsSync(spec));
if (gone.length > 0) {
	console.error(`Listed here but gone: ${gone.join(', ')}`);
	process.exit(2);
}
const run = (command, args) => spawnSync(command, args, { stdio: 'inherit' }).status ?? 1;
process.exit(run('npm', ['run', 'build']) || run('npx', ['wdio', 'run', './wdio.conf.mts', ...specs.flatMap((spec) => ['--spec', spec])]));
