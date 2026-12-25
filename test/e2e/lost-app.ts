// When Obsidian or chromedriver stops answering, every later command waits for the one that
// hangs: one freeze cost 9 minutes and three reds (master, 2026-12-24). Here the first command
// without an answer names which of the two is gone, over Obsidian's own debugging port, then
// ends both. The test it happened in stays red; what is left of the file is reported as skipped.
// When both still answer, nothing is ended: a script waits for a promise that never settles,
// chromedriver says so itself after 30 s, and the file goes on.

// Five times the slowest command of a green run (4.9 s).
const NO_ANSWER_MS = 25_000;

interface Target { type: string; url: string; webSocketDebuggerUrl: string }
interface Suite { parent?: Suite; suites: Suite[]; tests: { pending: boolean }[]; pending: boolean; getHooks: (name: string) => { fn: () => void }[] }
interface Runnable { title: string; parent: Suite }
export interface MochaContext { test: Runnable; currentTest?: Runnable }

let verdict: Promise<{ said: string; lost: boolean }> | null = null;

async function ask(url: string, method: string, params: object = {}): Promise<Record<string, unknown> | null> {
	const socket = new WebSocket(url);
	try {
		return await new Promise((resolve) => {
			setTimeout(() => resolve(null), 3000);
			socket.onerror = () => resolve(null);
			socket.onopen = () => socket.send(JSON.stringify({ id: 1, method, params }));
			socket.onmessage = ({ data }) => {
				const reply = JSON.parse(String(data)) as { id?: number; result?: Record<string, unknown> };
				if (reply.id === 1) { resolve(reply.result ?? null); }
			};
		});
	} finally {
		socket.close();
	}
}

function end(pid: unknown): void {
	try { process.kill(pid as number, 'SIGKILL'); } catch { /* already gone */ }
}

async function judge(command: string): Promise<{ said: string; lost: boolean }> {
	const capabilities = browser.capabilities as Record<string, unknown>;
	const json = async <T>(address: string): Promise<T | null> => {
		try {
			return await (await fetch(`http://${address}`, { signal: AbortSignal.timeout(3000) })).json() as T;
		} catch { return null; }
	};
	const port = (capabilities['goog:chromeOptions'] as { debuggerAddress: string }).debuggerAddress;
	const main = (await json<Target[]>(`${port}/json/list`))?.find(({ url }) => url.startsWith('app://obsidian.md'));
	const answers = main ? await ask(main.webSocketDebuggerUrl, 'Runtime.evaluate', { expression: '1' }) : null;
	const said = (who: string): string => `${who}. No answer in ${NO_ANSWER_MS / 1000} s to: ${command}`;
	if (answers && command.includes('/execute/') && await json(`${browser.options.hostname}:${browser.options.port}/status`)) {
		return { said: said('[script-never-ended] A promise in the plugin (or in the test\'s own script) never settled: look at the plugin first'), lost: false };
	}
	// The command that hangs, and every later one, fails from here on instead of waiting.
	end(capabilities['wdio:driverPID']);
	const app = await json<Target>(`${port}/json/version`);
	const processes = app ? await ask(app.webSocketDebuggerUrl, 'SystemInfo.getProcessInfo') : null;
	for (const { id } of (processes?.processInfo ?? []) as { id: number }[]) { end(id); }
	if (answers) { return { said: said('[driver-lost] chromedriver is stuck, Obsidian still answers'), lost: true }; }
	return { said: said(app ? '[obsidian-frozen] Obsidian runs, but its main window is frozen: look at the plugin first' : '[obsidian-gone] Obsidian does not answer at all'), lost: true };
}

// Call once per session.
export function watchForLostApp(): void {
	let command = '';
	let timer: NodeJS.Timeout | undefined;
	browser.on('command', ({ method, endpoint }: { method: string; endpoint: string }) => {
		command = `${method} ${endpoint.replace('/session/:sessionId', '')}`;
	});
	browser.on('request.start', () => {
		// Not started again by a later command, which only waits behind the one that hangs.
		const asked = command;
		timer ??= setTimeout(() => { verdict ??= judge(asked); }, NO_ANSWER_MS);
	});
	browser.on('result', () => {
		clearTimeout(timer);
		timer = undefined;
	});
}

// Call after every test and hook. True when the app is lost and the rest of the file is off.
// Only a red ends the file: a test that never noticed leaves it to the next command, which fails.
export async function endFileIfLost(context: MochaContext, error: Error | undefined): Promise<boolean> {
	if (verdict === null) { return false; }
	const { said, lost } = await verdict;
	if (!lost) { verdict = null; }
	if (error === undefined) { return false; }
	const runnable = context.currentTest ?? context.test;
	console.error(`${said}\n  in "${runnable.title}"`);
	error.message = `${said}\n${error.message}`;
	error.stack = `${said}\n${error.stack ?? ''}`;
	if (!lost) { return false; }
	for (let suite: Suite | undefined = runnable.parent, from: Suite | undefined; suite; from = suite, suite = suite.parent) {
		for (const test of suite.tests) { if (test !== (runnable as unknown)) { test.pending = true; } }
		for (const other of suite.suites) { if (other !== from) { other.pending = true; } }
		for (const hook of ['afterEach', 'afterAll'].flatMap((name) => suite!.getHooks(name))) { hook.fn = () => undefined; }
	}
	return true;
}
