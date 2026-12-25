import { IMAGE_EXTENSIONS, imageFileNameFor } from '@papersync/scan-format';
import * as fs from 'fs';
import * as path from 'path';
import type { EmptySource, ScanListing, SyncBackend, ScanReference } from '@/sync/sync-backend';
import type { ScanFile } from '@/validation/scan-file-schema';
import { validateScanFile } from '@/validation/scan-file-schema';
import { createSyncError, scanTooLargeError } from '@/errors/sync-error';
import { MAX_SCAN_IMAGE_BYTES, MAX_SCAN_JSON_BYTES } from '@/config';
import type { SyncError } from '@/errors/sync-error';
import { isSyncError } from '@/errors/error-handler';
import { isICloudPath, triggerICloudDownload, isDataless } from '@/sync/icloud-offload';
import { logger } from '@/utils/logger';
import { errorMessage } from '@/utils/error-message';
import { ask } from '@/utils/fs';

const DEBOUNCE_MS = 500;
// A photo that changed more recently than this may still be growing.
const PHOTO_QUIET_MS = 400;
// A copy can pause for longer. While a photo is this new, its end has to be there too.
const PHOTO_NEW_MS = 2 * 60_000;
const PHOTO_ENDS = [{ start: [0xff, 0xd8], end: [0xff, 0xd9] }, { start: [0x89, 0x50, 0x4e, 0x47], end: [0x49, 0x45, 0x4e, 0x44] }];

// Some programs write a little behind the end of a photo.
function endIsMissing(photo: Buffer): boolean {
	const kind = PHOTO_ENDS.find(({ start }) => photo.subarray(0, start.length).equals(Buffer.from(start)));
	return kind !== undefined && !photo.subarray(-1024).includes(Buffer.from(kind.end));
}
// How often a running folder backend checks that its folder is still there, and
// whether a missing one (deleted, renamed, drive unplugged) has come back.
export const FOLDER_CHECK_MS = 5000;

export function isENOENT(err: unknown): boolean {
	return (err as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}

// Opening a link fails, also one that took the file's place after it was looked at.
// Windows has no such flag (undefined adds nothing); there the look before has to do.
const { O_RDONLY, O_WRONLY, O_NOFOLLOW } = fs.constants;

function linkError(filePath: string): SyncError {
	// Treated as no file at all: a linked photo is absent, a linked JSON skipped.
	return createSyncError('scan_missing', `${path.basename(filePath)} is a link; links are not followed`);
}

async function readRegularFile(filePath: string): Promise<Buffer<ArrayBuffer>> {
	try {
		return await fs.promises.readFile(filePath, { flag: O_RDONLY | O_NOFOLLOW });
	} catch (err) {
		throw (err as NodeJS.ErrnoException).code === 'ELOOP' ? linkError(filePath) : err;
	}
}

// A filesystem error other than ENOENT (EACCES, EPERM, EROFS, a sync client's
// EBUSY lock) becomes a folder_access error naming the file and the code, so the
// user is not told a Drive or vault problem. Errors without a code pass through.
// Codes a sync client or the OS clears on its own (a held lock, too many open
// files, a flaky read); the rest (EACCES, EROFS, EISDIR) need the user.
const TRANSIENT_FS_CODES = new Set(['EBUSY', 'EAGAIN', 'EPERM', 'EMFILE', 'ENFILE', 'EIO']);

function folderAccessError(err: unknown, filePath: string): unknown {
	const code = (err as NodeJS.ErrnoException).code;
	return typeof code === 'string'
		? createSyncError(
			'folder_access',
			`Cannot access ${path.basename(filePath)} in the Papersync folder (${code})`,
			TRANSIENT_FS_CODES.has(code)
		)
		: err;
}

// What discovery needs from a scan JSON. A damaged file reads as "nothing known",
// so it is still listed and fetchScan reports it by name; skipping it here would
// let Sync now answer "all synced" about a scan that never imported.
function peekScanJson(content: string, jsonFile: string): { synced?: unknown; imageFileName?: unknown } {
	try {
		return (JSON.parse(content) ?? {}) as { synced?: unknown; imageFileName?: unknown };
	} catch {
		logger.warn(`${jsonFile} is not valid JSON`);
		return {};
	}
}

function parseScanJson(content: string, filePath: string): unknown {
	try {
		return JSON.parse(content);
	} catch (err) {
		// A truncated or half-synced file: retrying reads the same bytes.
		throw createSyncError('schema_mismatch', `${path.basename(filePath)} is not valid JSON: ${errorMessage(err)}`);
	}
}

// Refuses a file over maxBytes before reading it. A stat failure is left to the
// read, which reports it the usual way.
//
// Symlinks are never followed (lstat): a synced folder can carry one (Syncthing
// keeps them), and `scan.jpg -> ~/.ssh/id_ed25519` would copy that file into the
// vault. Only regular files are read.
async function readCapped(filePath: string, maxBytes: number): Promise<Buffer<ArrayBuffer>> {
	const stat = await ask.lstat(filePath).catch(() => null);
	if (stat?.isSymbolicLink()) {
		throw linkError(filePath);
	}
	if (stat && !stat.isFile()) {
		throw createSyncError('folder_access', `${path.basename(filePath)} is not a regular file`, false);
	}
	if (stat && stat.size > maxBytes) {
		throw scanTooLargeError(path.basename(filePath), stat.size, maxBytes);
	}
	return readRegularFile(filePath);
}

// iCloud represents an evicted (offloaded) file as a hidden `.name.icloud`
// placeholder in the same directory; the real name reappears once downloaded.
const ICLOUD_PLACEHOLDER_RE = /^\.(.+)\.icloud$/;

function materializedName(entry: string): string {
	const match = ICLOUD_PLACEHOLDER_RE.exec(entry);
	return match ? match[1]! : entry;
}

function placeholderPath(filePath: string): string {
	return path.join(path.dirname(filePath), `.${path.basename(filePath)}.icloud`);
}

export class FolderBackend implements SyncBackend {
	private folderPath: string;
	private watcher: fs.FSWatcher | null = null;
	// window.setTimeout returns a DOM number (obsidianmd/prefer-window-timers);
	// keep the field type in the DOM domain to match.
	private debounceTimer: number | null = null;
	private monitorTimer: number | null = null;
	private checking = false;
	private checks = 0;
	private lastNames: Set<string> | null = null;
	// One report per disappearance, however many paths notice it (the watch event,
	// the monitor, a background pass). Cleared by a successful listing.
	private goneReported = false;
	// The folder has been seen missing since the last listing, by anyone
	// (including a Sync now whose discovery hit ENOENT). Only then is there an
	// error to clear, so only then does a re-arm run the recovery pass. A watch
	// that merely broke on a present folder re-arms quietly: no completed sync, no
	// data.json write every 5 s if it keeps breaking.
	private lost = false;
	private onScanDiscovered: ((refs: ScanListing) => Promise<void>) | null = null;
	// False once stopped: a pass still reading then must not hand its scans over.
	private running = false;
	private onUnavailable: ((error: SyncError) => void) | null = null;
	private importedScans: () => ReadonlySet<string> = () => new Set();
	private onPollResult: { succeeded: (listing: ScanListing) => void } | null = null;
	private onSourceEmpty: ((empty: EmptySource | null) => void) | null = null;

	// checkIntervalMs is injectable so tests can exercise the monitor without a 5 s wait.
	constructor(folderPath: string, private readonly checkIntervalMs = FOLDER_CHECK_MS) {
		this.folderPath = folderPath;
	}

	setOnScanDiscovered(callback: (refs: ScanListing) => Promise<void>): void {
		this.onScanDiscovered = callback;
	}

	setOnUnavailable(callback: (error: SyncError) => void): void {
		this.onUnavailable = callback;
	}

	setImportedScans(read: () => ReadonlySet<string>): void {
		this.importedScans = read;
	}

	setOnPollResult(callbacks: { succeeded: (listing: ScanListing) => void }): void {
		this.onPollResult = callbacks;
	}

	setOnSourceEmpty(callback: (empty: EmptySource | null) => void): void {
		this.onSourceEmpty = callback;
	}

	start(): void {
		this.running = true;
		this.startMonitor();
		this.startWatch();
		// A watch can be refused even when the folder is readable.
		if (!this.watcher && !this.lost) {this.debouncedDiscovery();}
	}

	stop(): void {
		this.running = false;
		this.closeWatcher();
		if (this.debounceTimer) {
			window.clearTimeout(this.debounceTimer);
			this.debounceTimer = null;
		}
		if (this.monitorTimer !== null) {
			window.clearTimeout(this.monitorTimer);
			this.monitorTimer = null;
		}
		logger.info('Folder watcher stopped');
	}

	// Arms fs.watch on the folder and runs a discovery pass. start() calls it, and
	// the monitor calls it again once a missing folder is back.
	private startWatch(): void {
		try {
			this.watcher = fs.watch(this.folderPath, { recursive: false }, (eventType, filename) => {
				// A photo too: it may be the one a scan is waiting for.
				if (!filename || ['.json', ...IMAGE_EXTENSIONS].some((extension) => filename.endsWith(extension))) {
					this.debouncedDiscovery();
					return;
				}
				// Deleting, moving, or unmounting the watched folder itself arrives, where
				// it arrives at all, as a plain 'rename'. The fast path; the monitor is
				// the guarantee.
				if (eventType === 'rename') {void this.checkFolder(false);}
			});

			// fs.watch emits 'error' asynchronously; without a listener Node throws it
			// uncaught. Whatever broke the watch, drop it: the monitor re-arms it on
			// its next tick if the folder is there.
			this.watcher.on('error', (err) => {
				logger.error(`Folder watcher error: ${errorMessage(err)}`);
				this.closeWatcher();
				void this.checkFolder(false);
			});

			logger.info(`Folder watcher started on ${this.folderPath}`);
			this.debouncedDiscovery();
		} catch (err) {
			// Typically the folder is missing (at startup, or it went away again).
			// Say so now; the monitor resumes the watch once the folder exists.
			logger.error(`Failed to start Folder watcher: ${errorMessage(err)}`);
			if (isENOENT(err)) {this.folderGone();}
		}
	}

	// fs.watch reports its own folder vanishing only on some platforms: Electron 28
	// (Obsidian installer 1.5.8) on macOS never does, and its watch stays "live" on
	// a deleted folder forever. So while the backend runs, check the folder on an
	// interval: gone while watching means report it and drop the dead watch; back
	// while not watching means re-arm. The watch event only makes the first faster.
	private startMonitor(): void {
		if (this.monitorTimer !== null) {return;}
		this.monitorTimer = window.setTimeout(() => {
			this.monitorTimer = null;
			this.startMonitor();
			void this.checkFolder(true);
		}, this.checkIntervalMs);
	}

	private async checkFolder(rearm: boolean): Promise<void> {
		// A network drive can take longer than a tick to answer. Watch events
		// and the monitor share a single outstanding check.
		if (this.checking) {return;}
		this.checking = true;
		try {
			const stat = await ask.stat(this.folderPath);
			if (!this.running) {return;}
			if (!stat.isDirectory()) {
				this.folderGone();
				return;
			}
			if (!rearm) {return;}
			if (!this.watcher) {
				this.startWatch();
				// A readable folder may still refuse every watch.
				if (this.lost && this.debounceTimer === null) {this.debouncedDiscovery();}
			}
			// Some drives never send events. Once a minute compare names only,
			// without opening every scan again when nothing changed.
			if (++this.checks % 12 === 0 && this.debounceTimer === null) {
				const names = await ask.readdir(this.folderPath);
				if (!this.running) {return;}
				const previous = this.lastNames;
				if (!previous || names.length !== previous.size || names.some((name) => !previous.has(name))) {
					this.debouncedDiscovery();
				}
			}
		} catch (err) {
			this.reportFolderError(isENOENT(err) ? this.folderMissingError() : folderAccessError(err, this.folderPath));
		} finally {
			this.checking = false;
		}
	}

	// The watched folder is gone: drop the dead watch and tell the engine (once),
	// so the status bar and settings show it now rather than at the next sync.
	private folderGone(): void {
		this.closeWatcher();
		this.lost = true;
		if (this.goneReported) {return;}
		this.goneReported = true;
		this.onUnavailable?.(this.folderMissingError());
	}

	private folderMissingError(): SyncError {
		return createSyncError('folder_missing', `Papersync folder not found: ${this.folderPath}`);
	}

	private closeWatcher(): void {
		if (this.watcher) {
			this.watcher.close();
			this.watcher = null;
		}
	}

	private debouncedDiscovery(): void {
		if (this.debounceTimer) {
			window.clearTimeout(this.debounceTimer);
		}
		this.debounceTimer = window.setTimeout(() => {
			this.debounceTimer = null;
			void this.runDebouncedDiscovery();
		}, DEBOUNCE_MS);
	}

	// A debounced background pass: errors are logged and reported here.
	private async runDebouncedDiscovery(): Promise<void> {
		try {
			// Even an empty first pass clears the missing-folder error.
			const recovering = this.lost;
			const refs = await this.discoverUnsynced();
			if (!this.running) {return;}
			if (refs.length > 0 || recovering) {
				await this.onScanDiscovered?.(refs);
			} else {
				this.onPollResult?.succeeded(refs);
			}
		} catch (err) {
			logger.warn(`Folder discovery failed: ${errorMessage(err)}`);
			this.reportFolderError(err);
		}
	}

	private reportFolderError(err: unknown): void {
		if (!this.running || !isSyncError(err)) {return;}
		this.lastNames = null;
		if (err.type === 'folder_missing') {
			this.folderGone();
		} else if (err.type === 'folder_access' && !err.retriable) {
			this.onUnavailable?.(err);
		}
	}

	private async listFolder(): Promise<string[]> {
		try {
			return await ask.readdir(this.folderPath);
		} catch (err) {
			if (isENOENT(err)) {
				// Whoever asked (Sync now, or a background pass) reports the error. The
				// backend only drops the dead watch; its monitor re-arms it, and runs
				// the recovery pass, once the folder is back.
				this.closeWatcher();
				this.lost = true;
				throw this.folderMissingError();
			}
			throw folderAccessError(err, this.folderPath);
		}
	}

	async discoverUnsynced(): Promise<ScanListing> {
		const entries = await this.listFolder();
		this.lost = false;
		this.goneReported = false;
		const presentSet = new Set(entries);
		this.lastNames = presentSet;
		// Evicted iCloud files are listed only as `.name.icloud` placeholders;
		// fold them back to their real names so offloaded scans stay discoverable.
		const entrySet = new Set(entries.map(materializedName));
		const availableFileNames = [...entrySet];
		// Hidden files are never scans: macOS leaves a binary `._name.json` beside
		// each file on exFAT and network drives.
		const jsonFiles = availableFileNames.filter((e) => e.endsWith('.json') && !e.startsWith('.'));
		this.onSourceEmpty?.(jsonFiles.length === 0 ? 'folder_no_scans' : null);
		const imported = this.importedScans();
		const refs: ScanReference[] = [];

		for (const jsonFile of jsonFiles) {
			const jsonPath = path.join(this.folderPath, jsonFile);
			const baseName = jsonFile.replace(/\.json$/, '');
			// Every new scan used to open every old one again, and on a Mac that had
			// moved them to iCloud, download each of them.
			if (imported.has(baseName)) {continue;}

			try {
				// Trust the JSON's imageFileName field first (the app writes `.jpg`
				// for new captures and `.png` for legacy archives). Fall back to
				// extension probing in case the field is missing or stale. An
				// evicted JSON can't be read yet — its synced flag is unknowable
				// until fetchScan triggers the download, so discover it anyway.
				let imageFileName = '';
				let offloaded = false;
				const stat = presentSet.has(jsonFile) ? await ask.lstat(jsonPath) : null;
				if (stat?.isSymbolicLink()) {
					logger.warn(`${jsonFile} is a link; links are not followed`);
					continue;
				}
				if (stat && stat.size > MAX_SCAN_JSON_BYTES) {
					// Discovered unread, so fetchScan reports it instead of every pass
					// loading it.
					logger.warn(`${jsonFile} is over the scan size limit`);
				} else if (stat && !(stat.isFile() && isDataless(stat))) {
					const content = (await readRegularFile(jsonPath)).toString('utf-8');
					const parsed = peekScanJson(content, jsonFile);

					if (parsed.synced === true) {
						continue;
					}
					imageFileName = typeof parsed.imageFileName === 'string' ? parsed.imageFileName : '';
				} else {
					offloaded = true;
					logger.info(`${jsonFile} is offloaded — discovering it for download`);
				}

				const candidate = imageFileNameFor({ imageFileName }, {
					jsonFileName: jsonFile,
					availableFileNames,
				});

				// Listed without a photo too: the engine waits for it.
				const imagePath = candidate ? path.join(this.folderPath, candidate) : '';

				refs.push({
					id: baseName,
					jsonPath,
					imagePath,
					// Unknown for an offloaded JSON, which has not been read yet.
					revision: stat ? `${stat.mtimeMs}:${stat.size}` : undefined,
					offloaded,
				});
			} catch (err) {
				// Deleted, or made a link, since the listing: nothing to import.
				if (isENOENT(err) || (isSyncError(err) && err.type === 'scan_missing')) {continue;}
				// Listed all the same, so importing it says what is wrong with it. Left out
				// here, it would never be mentioned and Sync now would say "all synced".
				logger.warn(`Could not read ${jsonFile}: ${errorMessage(err)}`);
				refs.push({ id: baseName, jsonPath, imagePath: '' });
			}
		}

		return refs;
	}

	/**
	 * Reads a file, recovering from iCloud eviction: on ENOENT with a
	 * `.name.icloud` placeholder present, triggers the download and reads again.
	 * Throws `scan_missing` when the file is genuinely gone.
	 */
	private async readScanFile(filePath: string, maxBytes: number): Promise<Buffer<ArrayBuffer>> {
		try {
			return await readCapped(filePath, maxBytes);
		} catch (err) {
			if (isSyncError(err)) {throw err;}
			if (!isENOENT(err)) {
				// A dataless read materializes on demand, so a failure here means the
				// content could not be fetched (offline, or iCloud declined). That is a
				// retriable "not downloaded yet", not a corrupt scan.
				if (await this.isNotYetDownloaded(filePath)) {
					throw createSyncError('icloud_offloaded', `File not downloaded yet: ${path.basename(filePath)}`);
				}
				throw folderAccessError(err, filePath);
			}
			if (await ask.lstat(placeholderPath(filePath)).catch(() => null)) {
				const downloaded = await triggerICloudDownload(filePath);
				if (downloaded) {
					return await readCapped(filePath, maxBytes);
				}
				throw createSyncError('icloud_offloaded', `File not yet downloaded: ${path.basename(filePath)}`);
			}
			throw createSyncError('scan_missing', `File removed from the Papersync folder: ${path.basename(filePath)}`);
		}
	}

	// Deliberately provider-AGNOSTIC. Every on-demand sync client (iCloud Drive on
	// macOS and Windows, OneDrive Files On-Demand, Dropbox online-only) leaves a
	// file that lists and stats normally while its content is absent, so asking
	// the filesystem "is the content here?" is both simpler and safer than
	// enumerating providers and their paths per platform — a list we would have to
	// keep correct forever, and would get wrong the first time a user picks a
	// provider we never thought of.
	//
	// Restricted to regular files: a directory can also report zero blocks against
	// a non-zero size, and reading one (EISDIR) must stay a real error rather than
	// be mistaken for a pending download. Never throws — a stat failure means
	// "can't tell", and the caller rethrows the original error.
	private async isNotYetDownloaded(filePath: string): Promise<boolean> {
		try {
			const stat = await ask.stat(filePath);
			return stat.isFile() && isDataless(stat);
		} catch {
			return false;
		}
	}

	async fetchScan(ref: ScanReference): Promise<ScanFile> {
		// Nudge iCloud before reading an evicted file. The read below would
		// materialize it on demand anyway, but that blocks for as long as the
		// download takes, so asking first keeps the wait explicit and lets an
		// offline failure surface as a retriable icloud_offloaded rather than a
		// stalled sync. Detection is blocks-based: an evicted file keeps its name
		// AND its logical size, so the old `size === 0` test never fired.
		if (isICloudPath(ref.jsonPath)) {
			try {
				const stat = await ask.stat(ref.jsonPath);
				if (isDataless(stat)) {
					const downloaded = await triggerICloudDownload(ref.jsonPath);
					if (!downloaded) {
						throw createSyncError('icloud_offloaded', `File not yet downloaded: ${ref.id}`);
					}
				}
			} catch (err) {
				if (isSyncError(err) && err.type === 'icloud_offloaded') {
					throw err;
				}
				// stat error — file may be inaccessible, continue to read attempt
			}
		}

		const content = (await this.readScanFile(ref.jsonPath, MAX_SCAN_JSON_BYTES)).toString('utf-8');
		const raw = parseScanJson(content, ref.jsonPath);

		const validated = validateScanFile(raw);
		if ('error' in validated) {
			throw createSyncError(validated.newerVersion ? 'scan_newer_version' : 'schema_mismatch', validated.error);
		}

		return validated;
	}

	async fetchImage(ref: ScanReference): Promise<ArrayBuffer | null> {
		if (!ref.imagePath) {
			return null;
		}
		try {
			const stat = (): Promise<fs.Stats | null> => ask.lstat(ref.imagePath).catch(() => null);
			const before = await stat();
			if (before && Math.abs(Date.now() - before.mtimeMs) < PHOTO_QUIET_MS) {
				await new Promise((resolve) => window.setTimeout(resolve, PHOTO_QUIET_MS));
			}
			const buffer = await this.readScanFile(ref.imagePath, MAX_SCAN_IMAGE_BYTES);
			const after = await stat();
			// Someone is still writing it, so this is not all of it.
			if (after?.size !== buffer.byteLength || (before && before.mtimeMs !== after.mtimeMs)) {return null;}
			if (Math.abs(Date.now() - after.mtimeMs) < PHOTO_NEW_MS && endIsMissing(buffer)) {return null;}
			return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
		} catch (err) {
			if (isSyncError(err) && err.type === 'scan_missing') {
				return null;
			}
			throw err;
		}
	}

	async markSynced(ref: ScanReference): Promise<void> {
		const content = (await this.readScanFile(ref.jsonPath, MAX_SCAN_JSON_BYTES)).toString('utf-8');
		const parsed = parseScanJson(content, ref.jsonPath) as Record<string, unknown>;
		parsed.synced = true;
		try {
			// Never truncate on open: a sync client could copy an empty file. Cover
			// any old tail with JSON whitespace, counting bytes rather than characters.
			const json = JSON.stringify(parsed, null, 2);
			const padding = Math.max(0, Buffer.byteLength(content) - Buffer.byteLength(json));
			await fs.promises.writeFile(ref.jsonPath, json + ' '.repeat(padding), { flag: O_WRONLY | O_NOFOLLOW });
		} catch (err) {
			if (isENOENT(err) || (err as NodeJS.ErrnoException).code === 'ELOOP') {
				throw createSyncError('scan_missing', `${path.basename(ref.jsonPath)} is gone, or a link by now`);
			}
			throw folderAccessError(err, ref.jsonPath);
		}
		logger.info(`Marked scan ${ref.id} as synced on Folder`);
	}
}
