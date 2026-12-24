import { App, Notice, Vault, TFile, normalizePath } from 'obsidian';
import { scanTitle } from '@papersync/scan-format';
import { renderTemplate } from '@/notes/template-engine';
import { MAX_SUMMARY_CHARS, MAX_TITLE_CHARS, clampLength, neutralizeMarkdown } from '@/notes/untrusted-text';
import type { TemplateContext } from '@/notes/template-engine';
import { splitTemplate } from '@/notes/template-properties';
import { attachmentBaseName, saveImageToVault } from '@/notes/image-handler';
import type { ScanFile } from '@/validation/scan-file-schema';
import { getDailyNotesConfig, momentOf } from '@/utils/daily-notes';
import type { DailyNotesConfig } from '@/utils/daily-notes';
import { folderPattern, resolveNotePath } from '@/notes/scan-destination';
import type { SaveTo } from '@/notes/scan-destination';
import { dailyNoteStart, hasBody } from '@/notes/daily-template';
import { BusyNotes } from '@/notes/busy-notes';
import { placePhoto, renderWithoutPhoto } from '@/notes/photo-placement';
import type { TextOnlyEntry } from '@/notes/photo-placement';
import { MISSING_PHOTOS_PROPERTY, SCANS_PROPERTY, addMissingProperties, addToProperty, frontmatterLists, listedIds, removeFromProperty } from '@/notes/scan-records';
import { ensureFolderExists } from '@/utils/vault';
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

export interface NoteCreatorConfig {
	templateString: string;
	saveTo: SaveTo;
	customFolder: string;
	customFileName: string;
	attachmentsFolder: string;
	downloadImages: boolean;
}

export interface ImportedNote {
	path: string;
	// False when the note already held this scan, so nothing was written.
	added: boolean;
}

export interface WriteOptions {
	/** Told the note's path right before the scan goes into it. */
	beforeWrite?: (path: string) => void;
	/**
	 * The scan was written before and its name is gone from the vault. Its text may still
	 * be there, in a note whose properties can't be written or were taken out: then only
	 * the name is written.
	 */
	again?: boolean;
}

export interface AddedPhoto {
	// 'unclear': the photo is saved, but where it belongs in the note is not certain.
	// 'saved': the template shows no photo, so having the file is all there is to do.
	// 'settled': the note no longer asks for this photo, nothing was done.
	outcome: 'added' | 'unclear' | 'saved' | 'settled';
	imageName: string;
}

export class NoteCreator {
	private app: App;
	private vault: Vault;
	readonly config: NoteCreatorConfig;
	private readonly busyNotes: BusyNotes;
	// The template last reported as unreadable: a backlog of thirty days says it once.
	private reportedTemplate: string | null = null;

	constructor(app: App, vault: Vault, config: NoteCreatorConfig) {
		this.app = app;
		this.vault = vault;
		this.busyNotes = new BusyNotes(app);
		this.config = config;
	}

	async createOrAppend(
		scanFile: ScanFile,
		imageData: ArrayBuffer | null,
		scanId: string,
		{ beforeWrite = () => undefined, again = false }: WriteOptions = {}
	): Promise<ImportedNote> {
		// One set of values for the whole scan, even if Settings commits an edit
		// while this note is being written.
		const config = { ...this.config };
		const createdDate = new Date(scanFile.createdAt);
		const dailyConfig = getDailyNotesConfig(this.app);

		// The daily note (folder and format read live) or the custom folder and file.
		const notePath = resolveNotePath(createdDate, config, dailyConfig);

		// Ensure the FULL parent path: the file name itself can contain '/' (e.g. a
		// `YYYY/MM/DD` daily format), and vault.create does not create missing parents.
		const parentFolder = notePath.includes('/') ? notePath.slice(0, notePath.lastIndexOf('/')) : '';
		if (parentFolder) {
			await ensureFolderExists(this.vault, parentFolder);
		}

		let file = this.vault.getAbstractFileByPath(notePath);
		if (file === null) {
			// A daily note that has to be created starts from the user's own template, and
			// is a note of its own first: another plugin may fill that template in.
			const start = await this.noteStart(notePath, createdDate, dailyConfig);
			if (start !== '') {
				this.busyNotes.refuseMoreQuestions(start);
				file = await this.vault.create(notePath, start);
				logger.info(`Created daily note ${notePath} from its template`);
			}
		}
		// Only a file (not a folder) at this path counts as an append target.
		const target = file instanceof TFile ? file : null;
		if (target) {
			await this.busyNotes.settled(target);
			const listed: unknown = this.app.metadataCache.getFileCache(target)?.frontmatter?.[SCANS_PROPERTY];
			if (!again && listedIds(listed).includes(scanId)) {
				logger.info(`Scan ${scanId} is already listed in ${notePath}, not appending it again`);
				return { path: notePath, added: false };
			}
		}

		// Save the scan image now that notePath is known (Obsidian's note-relative
		// attachment mode needs it). Empty imagePath => no embed (stripped below).
		let imagePath = '';
		if (config.downloadImages && imageData) {
			const attachmentsFolder = await this.resolveAttachmentsFolder(config.attachmentsFolder, scanId, notePath);
			imagePath = await saveImageToVault(this.vault, imageData, attachmentsFolder, scanId);
		}
		const template = splitTemplate(config.templateString);
		const context = (belowText: boolean): TemplateContext => this.contextFor(scanFile, dailyConfig, imagePath, belowText);
		const render = (belowText: boolean): string => {
			const rendered = imagePath === ''
				? this.textOnly(template.body, context(belowText)).lines.join('\n')
				: renderTemplate(template.body, context(belowText));
			return `${rendered.trimEnd()}\n`;
		};
		// What the note holds when this scan is all of it (a new or empty note).
		const wholeNote = (): string => {
			const rendered = render(false);
			return FRONTMATTER_FENCE.test(rendered) ? `\n${rendered}` : rendered;
		};
		const list = async (note: TFile): Promise<void> => {
			const photoMissing = config.downloadImages && imageData === null;
			const listed = await this.listScan(note, scanId, photoMissing, template.properties(context(false)));
			// Nothing else remembers that this photo is still to come.
			if (!listed && photoMissing && !again) {new Notice(STRINGS.NOTICE_PHOTO_NOT_EXPECTED(note.path), 0);}
		};

		beforeWrite(notePath);
		if (!target) {
			const created = await this.vault.create(notePath, wholeNote());
			logger.info(`Created new note ${notePath} for scan ${scanId}`);
			await list(created);
			return { path: notePath, added: true };
		}

		// vault.process is an atomic read-modify-write that goes through Obsidian's
		// cache and fires modify events, unlike adapter.read/write which bypasses both.
		// The frontmatter and legacy marker checks run inside it, on the content it is
		// about to change.
		let added = true;
		let listed = false;
		await this.vault.process(target, (content) => {
			listed = frontmatterLists(content, SCANS_PROPERTY, scanId) || hasLegacyMarker(content, scanId);
			added = !listed && !(again && [true, false].some((below) => holdsLines(content, render(below))));
			if (!added) {return content;}
			const trimmed = content.trimEnd();
			return trimmed === '' ? wholeNote() : `${trimmed}\n\n${render(hasBody(trimmed))}`;
		});
		if (!listed) {await list(target);}
		logger.info(added ? `Appended scan ${scanId} to ${notePath}` : `Scan ${scanId} is already in ${notePath}, not appending it again`);
		return { path: notePath, added };
	}

	/** Whether a note still holds a scan that was written into it: by its name. */
	async lists(file: TFile, scanId: string): Promise<boolean> {
		return frontmatterLists(await this.vault.read(file), SCANS_PROPERTY, scanId);
	}

	/** Another plugin is working on the note: what it holds now may not last. */
	isBusy(file: TFile): boolean {
		return this.busyNotes.isBusy(file);
	}

	private async noteStart(notePath: string, date: Date, daily: DailyNotesConfig): Promise<string> {
		const { text, unreadable } = await dailyNoteStart(this.app, notePath, date, daily);
		if (unreadable !== null && unreadable !== this.reportedTemplate) {
			new Notice(STRINGS.NOTICE_DAILY_TEMPLATE(unreadable), 10_000);
		}
		this.reportedTemplate = unreadable;
		return text;
	}

	/**
	 * Adds a photo that arrived after its text was imported. It goes where the template
	 * has it, next to that text and nowhere else. When its place is not certain, the
	 * note's text is left alone and the photo is only saved ('unclear'). Either way the
	 * note no longer lists it as missing.
	 */
	async addPhoto(file: TFile, scanFile: ScanFile, imageData: ArrayBuffer, scanId: string): Promise<AddedPhoto> {
		const config = { ...this.config };
		await this.busyNotes.settled(file);
		// The cache may be behind: another computer added it, or the user took the
		// property out.
		if (!frontmatterLists(await this.vault.read(file), MISSING_PHOTOS_PROPERTY, scanId)) {
			return { outcome: 'settled', imageName: '' };
		}
		const folder = await this.resolveAttachmentsFolder(config.attachmentsFolder, scanId, file.path);
		const imagePath = await saveImageToVault(this.vault, imageData, folder, scanId);
		const imageName = imagePath.slice(imagePath.lastIndexOf('/') + 1);

		// The divider depends on what was above the scan when it was imported, which
		// nobody remembers: try both.
		const template = splitTemplate(config.templateString);
		const daily = getDailyNotesConfig(this.app);
		const entries = [true, false].map((below) => this.textOnly(template.body, this.contextFor(scanFile, daily, '', below)));
		let outcome: AddedPhoto['outcome'] = 'unclear';
		await this.vault.process(file, (content) => {
			if (entries[0]!.photoLines.length === 0) {
				outcome = 'saved';
				return content;
			}
			// In the note already: a run that was cut short, or the user's own doing.
			const placed = content.includes(imageName)
				? content
				: entries.map((entry) => placePhoto(content, entry, imagePath)).find((text) => text !== null);
			outcome = placed === undefined ? 'unclear' : 'added';
			return placed ?? content;
		});
		await this.app.fileManager.processFrontMatter(file, (frontmatter: Record<string, unknown>) => {
			// Properties that name the photo were left out until now.
			addMissingProperties(frontmatter, template.properties(this.contextFor(scanFile, daily, imagePath, false)));
			removeFromProperty(frontmatter, MISSING_PHOTOS_PROPERTY, scanId);
		});
		logger.info(`Photo of scan ${scanId}: ${outcome} (${file.path})`);
		return { outcome, imageName };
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
			ps_image_file: imagePath,
			ps_markdown: scanFile.markdown,
			// '***' (not '---') as the divider: it renders as the same horizontal rule but
			// is never parsed as a setext heading underline or YAML frontmatter fence, so it
			// stays safe wherever the user places {{ps_separator}} in their template.
			ps_separator: belowText ? '***' : '',
		};
	}

	// The scan as it reads without a photo (saving off, or none there).
	private textOnly(template: string, context: TemplateContext): TextOnlyEntry {
		const entry = renderWithoutPhoto(template, context);
		// A template that only places the photo would import nothing for this scan
		// and still mark it imported, so keep its text instead.
		const textSentinel = '\u0000papersync-text\u0000';
		const placesText = renderTemplate(template, { ...context, ps_markdown: textSentinel }).includes(textSentinel);
		if (!placesText && context.ps_markdown.trim() !== '') {
			if (entry.lines.length > 0) {entry.lines.push('');}
			entry.lines.push(...neutralizeMarkdown(context.ps_markdown).split('\n'));
		}
		return entry;
	}

	// Lists the scan in the note's properties, with those its template brings, and its
	// photo as missing when only the text is in. Every other property is kept, the
	// properties are created when absent, and an id is never listed twice. A failure (e.g. unparseable YAML) must not fail
	// the import: the block is already written, and throwing would make the retry append
	// it again.
	private async listScan(
		file: TFile,
		scanId: string,
		photoMissing: boolean,
		properties: Record<string, unknown>
	): Promise<boolean> {
		try {
			await this.app.fileManager.processFrontMatter(file, (frontmatter: Record<string, unknown>) => {
				addMissingProperties(frontmatter, properties);
				addToProperty(frontmatter, SCANS_PROPERTY, scanId);
				if (photoMissing) {addToProperty(frontmatter, MISSING_PHOTOS_PROPERTY, scanId);}
			});
			return true;
		} catch (err) {
			logger.warn(`Could not record scan ${scanId} in ${file.path} frontmatter: ${String(err)}`);
			return false;
		}
	}

	// Where scan images are saved. A user override is used verbatim; otherwise mirror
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
			return override;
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
