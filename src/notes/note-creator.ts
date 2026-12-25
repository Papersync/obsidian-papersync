import { App, Notice, Vault, TFile, getFrontMatterInfo, normalizePath, requireApiVersion } from 'obsidian';
import { scanTitle } from '@papersync/scan-format';
import { renderTemplate } from '@/notes/template-engine';
import { MAX_SUMMARY_CHARS, MAX_TITLE_CHARS, clampLength, keepInert } from '@/notes/untrusted-text';
import type { TemplateContext } from '@/notes/template-engine';
import { splitTemplate } from '@/notes/template-properties';
import { attachmentBaseName, saveImageToVault } from '@/notes/image-handler';
import type { ScanFile } from '@/validation/scan-file-schema';
import { getDailyNotesConfig, momentOf } from '@/utils/daily-notes';
import type { DailyNotesConfig } from '@/utils/daily-notes';
import { folderPattern, resolveNotePath } from '@/notes/scan-destination';
import type { SaveTo } from '@/notes/scan-destination';
import { dailyNoteStart, hasBody, readTemplate } from '@/notes/daily-template';
import { BusyNotes } from '@/notes/busy-notes';
import { renderWithoutPhoto } from '@/notes/without-photo';
import { SCANS_PROPERTY, addMissingProperties, addScan, listedIds, listsScan, noteProperties } from '@/notes/scan-records';
import { ensureFolderExists, findVaultEntry } from '@/utils/vault';
import { isSyncError } from '@/errors/error-handler';
import { errorMessage } from '@/utils/error-message';
import { logger } from '@/utils/logger';
import { STRINGS } from '@/utils/strings';

// The note lists the scans written into it (papersync-scans, see scan-records.ts). The
// import checks it before appending, so a scan whose "synced" flag could not be
// written back (a failed Drive PATCH, a read-only JSON) is never appended twice when
// it is retried or rediscovered. Ids are stored raw.
//
// Write order (append first, id second): the append and the property update are two
// writes, and a crash can fall between them. With the id written first, a crash would
// leave the id listed with no block, and the scan would be skipped forever (silent
// data loss). With the block written first, a crash leaves a block with no id, and the
// retry appends it once more (a visible duplicate the user can delete). A duplicate is
// recoverable, a lost scan is not, so the block goes first. The window is two adjacent
// local writes. The id is added with processFrontMatter, never by editing YAML by hand.
//
// The list is checked twice: in the metadata cache first (no write at all when it
// lists the id), then in the note's own text inside the atomic append, since the
// cache can lag behind the file.

// Closed-test notes carry `%% papersync:<id> %%` comments from the earlier scheme,
// each on a line of its own at the end of its block. They still count as "already
// imported" (matched in their URI-encoded form), but only on such a line: scan text
// cannot write one any more (untrusted-text.ts breaks it), and a marker inside
// other text was never the plugin's. The plugin never writes them any more.
function hasLegacyMarker(content: string, scanId: string): boolean {
	const marker = `%% papersync:${encodeURIComponent(scanId)} %%`;
	return content.split('\n').some((line) => line.trimEnd() === marker);
}

// A note opens with frontmatter when its first line is '---'. What is written into a note
// is always text (see template-properties.ts for the template's properties): placed
// first, it would become properties, a forged papersync-scans list included. A leading
// line break keeps it in the body.
const FRONTMATTER_FENCE = /^---[ \t]*(?:\r?\n|$)/;

// Whether the note has this text in it, on lines of its own.
function holdsLines(content: string, text: string): boolean {
	return `\n${content}\n`.includes(`\n${text.trim()}\n`);
}

// Ticking a task is what people do with a scanned list, so a task counts as the same
// line whatever its box holds, with or without the date the Tasks plugin adds.
const TASK_BOX = /^((?:[ \t]*>)*[ \t]*(?:[-*+]|\d+[.)])[ \t]+\[).(?=\])/;
const TASK_DONE_DATE = / ✅ \d{4}-\d{2}-\d{2}$/;

// The line without what ticking its task changes. Below an open divider "---" is written as "***".
function comparable(line: string): string {
	if (/^(?:---|\*\*\*)[ \t]*$/.test(line)) {return '---';}
	return line.replace(TASK_BOX, '$1 ').replace(TASK_DONE_DATE, '');
}

// Whether more than half of a scan's own lines are in the note, tasks ticked or not.
function holdsMostOf(content: string, markdown: string): boolean {
	const inNote = new Set(content.split('\n').map(comparable));
	const own = keepInert(markdown, { scanBody: true }).split('\n').filter((line) => line.trim() !== '').map(comparable);
	return own.filter((line) => inNote.has(line)).length * 2 > own.length;
}

// The user's note opens with a "---" that nothing closes: a divider. A "---" line of ours
// further down would close it and turn everything between into properties. "***" is the
// same line on screen.
function besideOpenDivider(content: string, text: string): string {
	const isOpen = FRONTMATTER_FENCE.test(content) && !getFrontMatterInfo(content).exists;
	return isOpen ? text.replace(/^---(?=[ \t]*\r?$)/gm, '***') : text;
}

export interface NoteCreatorConfig {
	templateString: string;
	saveTo: SaveTo;
	customFolder: string;
	customFileName: string;
	attachmentsFolder: string;
	downloadImages: boolean;
}

export interface ImportedNote {
	note: TFile;
	// False when the note already held this scan, so nothing was written.
	added: boolean;
	// Where its photo was saved, when it was.
	photo?: string;
}

export class NoteCreator {
	private app: App;
	private vault: Vault;
	readonly config: NoteCreatorConfig;
	private readonly busyNotes: BusyNotes;
	// The template last reported as unreadable: a backlog of thirty days says it once.
	private reportedTemplate: string | null = null;
	private readonly writtenTo = new Set<TFile>();
	// Where the photo of a scan that is not in its note yet goes: every try uses the same file,
	// also when a template moves the note meanwhile.
	private readonly photoFolders = new Map<string, string>();

	constructor(app: App, vault: Vault, config: NoteCreatorConfig) {
		this.app = app;
		this.vault = vault;
		this.busyNotes = new BusyNotes(app);
		this.config = config;
	}

	/**
	 * Nothing is written into a note, and no note is made, before the photo is in the vault.
	 *
	 * `photo`: its bytes, the vault path of one that is saved already, or null for a scan
	 * that goes in without one: photos are not saved, the file names none, or the user said so.
	 *
	 * `again`: the scan was written a moment ago and its name is gone from the vault. Its
	 * text can still be there, in a note whose properties can't be written or had the name
	 * taken out: then nothing is added.
	 */
	async createOrAppend(
		scanFile: ScanFile,
		photo: ArrayBuffer | string | null,
		scanId: string,
		again = false
	): Promise<ImportedNote> {
		// One set of values for the whole scan, even if Settings commits an edit
		// while this note is being written.
		const config = { ...this.config };
		const createdDate = new Date(scanFile.createdAt);
		const dailyConfig = getDailyNotesConfig(this.app);

		// The daily note (folder and format read live) or the custom folder and file.
		let notePath = resolveNotePath(createdDate, config, dailyConfig);

		const matching = await findVaultEntry(this.vault, notePath);
		notePath = matching?.path ?? notePath;
		const found = matching ?? this.busyNotes.movedFrom(notePath);
		// Only a file (not a folder) at this path counts as an append target.
		let target = found instanceof TFile ? found : null;
		if (target) {
			await this.busyNotes.settled(target);
			const listed: unknown = this.app.metadataCache.getFileCache(target)?.frontmatter?.[SCANS_PROPERTY];
			if (!again && listedIds(listed).includes(scanId)) {
				logger.info(`Scan ${scanId} is already listed in ${target.path}, not appending it again`);
				return { note: target, added: false };
			}
		}

		// Obsidian's note-relative attachment mode needs the note's path. Empty imagePath =>
		// no embed (stripped below).
		let imagePath = '';
		if (photo !== null) {
			if (typeof photo === 'string') {
				imagePath = photo;
			} else {
				const folder = this.photoFolders.get(scanId) ?? await this.resolveAttachmentsFolder(config.attachmentsFolder, scanId, target?.path ?? notePath);
				this.photoFolders.set(scanId, folder);
				imagePath = await saveImageToVault(this.vault, photo, folder, scanId);
			}
		}

		// Ensure the FULL parent path: the file name itself can contain '/' (e.g. a
		// `YYYY/MM/DD` daily format), and vault.create does not create missing parents.
		const split = notePath.lastIndexOf('/');
		if (split !== -1) {
			const parent = await ensureFolderExists(this.vault, notePath.slice(0, split));
			notePath = `${parent}/${notePath.slice(split + 1)}`;
		}
		if (found === null) {
			// A note that has to be created starts from the user's own template, and is a note
			// of its own first: another plugin may fill that template in.
			const start = await this.dailyStart(notePath, createdDate, dailyConfig);
			if (start === null) {
				target = await this.newNote(notePath);
			} else if (start !== '') {
				this.busyNotes.refuseMoreQuestions(start);
				target = await this.vault.create(notePath, start);
				this.busyNotes.made(target);
				logger.info(`Created daily note ${notePath} from its template`);
				await this.busyNotes.settled(target);
			}
		}
		const template = splitTemplate(config.templateString);
		const context = (belowText: boolean, image = imagePath): TemplateContext => this.contextFor(scanFile, dailyConfig, image, belowText);
		const render = (belowText: boolean, image = imagePath): string => {
			const rendered = image === ''
				? this.textOnly(template.body, context(belowText, image))
				: renderTemplate(template.body, context(belowText, image));
			return `${rendered.trimEnd()}\n`;
		};
		// What the note holds when this scan is all of it (a new or empty note).
		const wholeNote = (): string => {
			const rendered = render(false);
			return FRONTMATTER_FENCE.test(rendered) ? `\n${rendered}` : rendered;
		};
		const list = async (note: TFile, content: string): Promise<void> => {
			if (noteProperties(content) !== null) {await this.listScan(note, scanId, template.properties(context(false)));}
		};

		if (!target) {
			const created = await this.vault.create(notePath, wholeNote());
			this.writtenTo.add(created);
			this.photoFolders.delete(scanId);
			logger.info(`Created new note ${notePath} for scan ${scanId}`);
			await list(created, '');
			return { note: created, added: true, photo: imagePath };
		}

		// Obsidian can have been closed after the text of this scan was written and before its
		// name was. That text is then the last thing in a note that nothing was written into
		// since this start, and that changed after the page was photographed. The same words
		// anywhere else, or at another time, are another scan.
		const mayBeCutShort = !this.writtenTo.has(target) && target.stat.mtime >= createdDate.getTime();
		const isThere = (content: string): boolean => {
			const texts = [true, false].flatMap((below) => [render(below), render(below, '')]).map((text) => besideOpenDivider(content, text).trim());
			if (!again) {return mayBeCutShort && texts.some((text) => `\n${content.trimEnd()}`.endsWith(`\n${text}`));}
			return texts.some((text) => holdsLines(content, text))
				|| (noteProperties(content) === null && holdsMostOf(content, scanFile.markdown));
		};

		// vault.process is an atomic read-modify-write that goes through Obsidian's
		// cache and fires modify events, unlike adapter.read/write which bypasses both.
		// The frontmatter and legacy marker checks run inside it, on the content it is
		// about to change.
		let added = false;
		let listed = false;
		const content = await this.vault.process(target, (written) => {
			// Obsidian does not find properties behind a byte order mark, and would put new ones
			// in front of them.
			const content = written.replace(/^\uFEFF/, '');
			listed = listsScan(content, scanId) || hasLegacyMarker(content, scanId);
			if (listed) {return written;}
			added = !isThere(content);
			if (!added) {return content;}
			const trimmed = content.trimEnd();
			return trimmed === '' ? wholeNote() : `${trimmed}\n\n${besideOpenDivider(content, render(hasBody(trimmed)))}`;
		});
		this.writtenTo.add(target);
		this.photoFolders.delete(scanId);
		if (!listed) {await list(target, content);}
		logger.info(added ? `Appended scan ${scanId} to ${target.path}` : `Scan ${scanId} is already in ${target.path}, not appending it again`);
		return { note: target, added, photo: imagePath };
	}

	/** Whether the note lists the scan; null when its properties can't tell. */
	async lists(file: TFile, scanId: string): Promise<boolean | null> {
		const properties = noteProperties(await this.vault.read(file));
		return properties && listedIds(properties[SCANS_PROPERTY]).includes(scanId);
	}

	/** Another plugin is working on the note: what it holds now may not last. */
	isBusy(file: TFile): boolean {
		return this.busyNotes.isBusy(file);
	}

	private async dailyStart(notePath: string, date: Date, daily: DailyNotesConfig): Promise<string | null> {
		const { text, unreadable } = await dailyNoteStart(this.app, notePath, date, daily);
		if (text !== null) {this.report(unreadable, STRINGS.NOTICE_DAILY_TEMPLATE);}
		return text;
	}

	private report(unreadable: string | null, notice: (template: string) => string): void {
		if (unreadable !== null && unreadable !== this.reportedTemplate) {
			new Notice(notice(unreadable), 10_000);
		}
		this.reportedTemplate = unreadable;
	}

	// Obsidian 1.16 has a "Default template for new notes", which it uses for every note that
	// is not a daily one. Obsidian makes the note and fills the template in, so a date in it is
	// the day the note is made. Null when there is no such template: the note is then made
	// as before.
	private async newNote(notePath: string): Promise<TFile | null> {
		const template = this.obsidianSetting('newFileTemplate')?.trim();
		// The review of the Obsidian directory knows only this form: the call inside the version check.
		const make = requireApiVersion('1.16.0') ? () => this.app.fileManager.createNewNote({ parent: this.vault.getRoot(), name: notePath }) : null;
		if (!template || make === null) {return null;}
		// Obsidian would choose the next free name ("inbox 1") for a name that is taken in
		// another case ("Inbox"), and the note would only have to go again.
		const isTaken = this.vault.getMarkdownFiles().some(({ path }) => path.toLowerCase() === notePath.toLowerCase());
		if (isTaken || await this.vault.adapter.exists(notePath)) {return null;}
		let made: TFile;
		try {
			// Obsidian says it for every note when there is no such template.
			const text = await readTemplate(this.app, template);
			this.busyNotes.refuseMoreQuestions(text);
			made = await make();
		} catch (err) {
			if (isSyncError(err)) {throw err;}
			logger.warn(`Could not start ${notePath} from the template ${template}: ${errorMessage(err)}`);
			this.report(template, STRINGS.NOTICE_NEW_NOTE_TEMPLATE);
			return null;
		}
		this.report(null, STRINGS.NOTICE_NEW_NOTE_TEMPLATE);
		if (made.path !== notePath) {
			// Someone else made this note a moment ago, so Obsidian chose the name after it.
			await this.app.fileManager.trashFile(made);
			const theirs = this.vault.getAbstractFileByPath(notePath);
			if (!(theirs instanceof TFile)) {return null;}
			made = theirs;
		} else {
			logger.info(`Created note ${notePath} from the template for new notes`);
			this.busyNotes.made(made);
		}
		await this.busyNotes.settled(made);
		return made;
	}

	private contextFor(scanFile: ScanFile, daily: DailyNotesConfig, imagePath: string, belowText: boolean): TemplateContext {
		const createdDate = new Date(scanFile.createdAt);
		const h24 = createdDate.getHours();
		const minutes = String(createdDate.getMinutes()).padStart(2, '0');
		const time12 = `${h24 % 12 || 12}:${minutes} ${h24 < 12 ? 'AM' : 'PM'}`;
		return {
			ps_scan_date: scanFile.createdAt,
			// Keeps the Daily notes format (YYYY-MM-DD with Daily notes off),
			// moment-formatted like Obsidian's own daily-note names.
			ps_scan_date_short: momentOf(createdDate).format(daily.format),
			ps_scan_time: time12,
			ps_scan_time_24h: `${String(h24).padStart(2, '0')}:${minutes}`,
			ps_confidence: scanFile.confidence,
			ps_provider: scanFile.provider,
			ps_model: scanFile.model,
			// Clamped on read too: only the app's writer clamps them, and a hand-made
			// scan with a 1 MB title would become a 1 MB heading.
			ps_title: clampLength(scanTitle(scanFile, time12), MAX_TITLE_CHARS),
			ps_summary: clampLength(scanFile.summary ?? '', MAX_SUMMARY_CHARS),
			// Obsidian reads # in a wikilink as the start of a subpath.
			ps_image_file: imagePath.includes('#') ? imagePath.slice(imagePath.lastIndexOf('/') + 1) : imagePath,
			ps_markdown: scanFile.markdown,
			// '***' (not '---') as the divider: it renders as the same horizontal rule but
			// is never parsed as a setext heading underline or YAML frontmatter fence, so it
			// stays safe wherever the user places {{ps_separator}} in their template.
			ps_separator: belowText ? '***' : '',
		};
	}

	// The scan as it reads without a photo (saving off, or none there).
	private textOnly(template: string, context: TemplateContext): string {
		const lines = renderWithoutPhoto(template, context);
		// A template that only places the photo would import nothing for this scan
		// and still mark it imported, so keep its text instead.
		const textSentinel = '\uE000papersync-text\uE000';
		const placesText = renderTemplate(template, { ...context, ps_markdown: textSentinel }).includes(textSentinel);
		if (!placesText && context.ps_markdown.trim() !== '') {
			if (lines.length > 0) {lines.push('');}
			lines.push(keepInert(context.ps_markdown, { scanBody: true }));
		}
		return lines.join('\n');
	}

	// Lists the scan in the note's properties, with those its template brings. Every other
	// property is kept, the properties are created when absent, and an id is never listed
	// twice. A failure (e.g. unparseable YAML) must not fail the import: the block is
	// already written, and throwing would make the retry append it again.
	private async listScan(
		file: TFile,
		scanId: string,
		properties: Record<string, unknown>
	): Promise<void> {
		try {
			await this.app.fileManager.processFrontMatter(file, (frontmatter: Record<string, unknown>) => {
				addMissingProperties(frontmatter, properties);
				addScan(frontmatter, scanId);
			});
		} catch (err) {
			logger.warn(`Could not record scan ${scanId} in ${file.path} frontmatter: ${String(err)}`);
		}
	}

	// One of Obsidian's own settings, which have no public API: null when it can't be read.
	private obsidianSetting(key: string): string | null {
		const { getConfig } = this.vault as unknown as { getConfig?: (key: string) => unknown };
		const value = typeof getConfig === 'function' ? getConfig.call(this.vault, key) : null;
		return typeof value === 'string' ? value : null;
	}

	// Obsidian answers with the vault root for a note that does not exist yet. When its setting
	// keeps attachments beside the note, the folder is worked out here in the same way. Null
	// when it does not, or cannot be read: then Obsidian is asked.
	private folderBeside(notePath: string): string | null {
		const setting = this.obsidianSetting('attachmentFolderPath');
		if (setting === null || !/^\.(?:\/|$)/.test(setting)) {
			return null;
		}
		const folder = [notePath.slice(0, Math.max(0, notePath.lastIndexOf('/'))), setting.slice(2)].filter((part) => part !== '').join('/');
		return folder === '' ? '' : normalizePath(folder);
	}

	// Where scan images are saved. Normalize a user override; otherwise mirror
	// Obsidian's own attachment location (via the public FileManager API — sanitized and
	// cross-platform). We reuse our own stable filename below, so take only the directory;
	// '' means the vault root.
	private async resolveAttachmentsFolder(setting: string, scanId: string, notePath: string): Promise<string> {
		// '/' is the vault root, as in the Notes folder (empty means Obsidian's own folder).
		if (/^\s*\/+\s*$/.test(setting)) {
			return '';
		}
		// Strip a trailing slash for parity with targetFolder, so 'Attachments/' does not
		// become 'Attachments//papersync-<id>.jpg' and a broken embed.
		const override = folderPattern(setting);
		if (override) {
			return normalizePath(override);
		}
		const beside = this.vault.getAbstractFileByPath(notePath) === null ? this.folderBeside(notePath) : null;
		if (beside !== null) {
			return beside;
		}
		const obsidianPath = await this.app.fileManager.getAvailablePathForAttachment(
			`${attachmentBaseName(scanId)}.jpg`,
			notePath
		);
		const dir = obsidianPath.includes('/')
			? obsidianPath.slice(0, obsidianPath.lastIndexOf('/'))
			: '';
		return dir ? normalizePath(dir) : '';
	}
}
