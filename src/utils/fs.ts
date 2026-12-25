import * as fs from 'fs';

// True only for a path that exists AND is a directory. A folder backend whose
// folder fails this is "missing": deleted, renamed, or on a drive that is not
// mounted right now.
export function isExistingDirectory(folderPath: string): boolean {
	try {
		return fs.statSync(folderPath).isDirectory();
	} catch {
		return false;
	}
}

const ASK_AGAIN_MS = 2_000;

// Obsidian with an old installer (Electron 28) drops the answer to the three questions below when a
// window, such as Settings, closes at that moment. The sync would wait for it for good. So a question
// that gets no answer is asked once more, and the first answer counts. Not more often: on a network
// folder that hangs, every question holds one of the few threads Obsidian reads files with.
function answered<T>(question: () => Promise<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		const again = window.setTimeout(() => { question().then(resolve, reject); }, ASK_AGAIN_MS);
		question().then(resolve, reject).finally(() => window.clearTimeout(again));
	});
}

/** `fs.promises` for these three, with an answer that always comes. */
export const ask = {
	lstat: (filePath: string): Promise<fs.Stats> => answered(() => fs.promises.lstat(filePath)),
	stat: (filePath: string): Promise<fs.Stats> => answered(() => fs.promises.stat(filePath)),
	readdir: (folderPath: string): Promise<string[]> => answered(() => fs.promises.readdir(folderPath)),
};
