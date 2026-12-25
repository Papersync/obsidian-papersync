import { spawnSync } from 'node:child_process';

it('fails lint for a warning about a Node timer', () => {
	const result = spawnSync('npm', ['run', 'lint', '--', '--stdin', '--stdin-filename', 'src/utils/logger.ts'], {
		input: 'export function later(fn: () => void): void { setTimeout(fn, 1000); }\n',
		encoding: 'utf8',
		shell: process.platform === 'win32',
		timeout: 20_000,
	});
	expect(result.stdout).toContain('obsidianmd/prefer-window-timers');
	expect(result.stdout).toContain('0 errors, 1 warning');
	expect(result.status).toBe(1);
});
