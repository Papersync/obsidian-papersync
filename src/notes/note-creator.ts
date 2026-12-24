import { App, Notice, Vault, TFile, getFrontMatterInfo, normalizePath, parseYaml } from 'obsidian';
import { scanTitle } from '@papersync/scan-format';
import { renderTemplate } from '@/notes/template-engine';
import { MAX_SUMMARY_CHARS, MAX_TITLE_CHARS, clampLength, neutralizeMarkdown } from '@/notes/untrusted-text';
import type { TemplateContext } from '@/notes/template-engine';
import { attachmentBaseName, saveImageToVault } from '@/notes/image-handler';
import type { ScanFile } from '@/validation/scan-file-schema';
import { getDailyNotesConfig, momentOf } from '@/utils/daily-notes';
import type { DailyNotesConfig } from '@/utils/daily-notes';
import { folderPattern, resolveNotePath } from '@/notes/scan-destination';
import type { SaveTo } from '@/notes/scan-destination';
import { dailyNoteStart, hasBody } from '@/notes/daily-template';
import { ensureFolderExists } from '@/utils/vault';
import { logger } from '@/utils/logger';
import { STRINGS } from '@/utils/strings';

// The plugin-owned frontmatter list of scan ids already written into a note. The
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
export const SCANS_PROPERTY = 'papersync-scans';

// The ids a papersync-scans value lists: a list, a lone scalar, or nothing.
function listedIds(value: unknown): string[] {
	return [value].flat().filter((id) => id != null).map(String);
}

// Whether the note text's own frontmatter lists the id. Unreadable YAML lists nothing.
function frontmatterLists(content: string, scanId: string): boolean {
	const info = getFrontMatterInfo(content);
	if (!info.exists) {
		return false;
	}
	try {
		const properties = parseYaml(info.frontmatter) as Record<string, unknown> | null | undefined;
		return listedIds(properties?.[SCANS_PROPERTY]).includes(scanId);
	} catch {
		return false;
	}
}

// Closed-test notes carry `%% papersync:<id> %%` comments from the earlier scheme,
// each on a line of its own at the end of its block. They still count as "already
// imported" (matched in their URI-encoded form), but only on such a line: scan text
// cannot write one any more (untrusted-text.ts breaks it), and a marker inside
// other text was never the plugin's. The plugin never writes them any more.
function hasLegacyMarker(content: string, scanId: string): boolean {
	const marker = `%% papersync:${encodeURIComponent(scanId)} %%`;
	return content.split('\n').some((line) => line.trimEnd() === marker);
}

// A note opens with frontmatter when its first line is '---'. Only the template may
// open it: scan text placed first would become the note's properties (a forged
// papersync-scans list included). A leading line break keeps that text in the body,
// where it renders as it does when appended under an earlier scan.
const FRONTMATTER_FENCE = /^---[ \t]*(?:\r?\n|$)/;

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

export class NoteCreator {
	private app: App;
	private vault: Vault;
	readonly config: NoteCreatorConfig;
	// The template last reported as unreadable: a backlog of thirty days says it once.
	private reportedTemplate: string | null = null;

	constructor(app: App, vault: Vault, config: NoteCreatorConfig) {
		this.app = app;
		this.vault = vault;
		this.config = config;
	}

	async createOrAppend(
		scanFile: ScanFile,
		imageData: ArrayBuffer | null,
		scanId: string
	): Promise<ImportedNote> {
		// One set of values for the whole scan, even if Settings commits an edit
		// while this note is being written.
		const config = { ...this.config };
		const createdDate = new Date(scanFile.createdAt);
		const dailyConfig = getDailyNotesConfig(this.app);

		// {{ps_scan_date_short}} keeps the Daily notes format (YYYY-MM-DD with Daily
		// notes off), moment-formatted like Obsidian's own daily-note names.
		const dateShort = momentOf(createdDate).format(dailyConfig.format);
		const h24 = createdDate.getHours();
		const minutes = String(createdDate.getMinutes()).padStart(2, '0');
		const time24 = `${String(h24).padStart(2, '0')}:${minutes}`;
		const h12 = h24 % 12 || 12;
		const ampm = h24 < 12 ? 'AM' : 'PM';
		const time12 = `${h12}:${minutes} ${ampm}`;
		// The daily note (folder and format read live) or the custom folder and file.
		const notePath = resolveNotePath(createdDate, config, dailyConfig);

		// Ensure the FULL parent path: the file name itself can contain '/' (e.g. a
		// `YYYY/MM/DD` daily format), and vault.create does not create missing parents.
		const parentFolder = notePath.includes('/') ? notePath.slice(0, notePath.lastIndexOf('/')) : '';
		if (parentFolder) {
			await ensureFolderExists(this.vault, parentFolder);
		}

		const existingFile = this.vault.getAbstractFileByPath(notePath);
		// Only a file (not a folder) at this path counts as an append target.
		const isAppend = existingFile instanceof TFile;
		// A daily note that has to be created starts from the user's own template.
		const start = existingFile === null ? await this.noteStart(notePath, createdDate, dailyConfig) : '';

		// Save the scan image now that notePath is known (Obsidian's note-relative
		// attachment mode needs it). Empty imagePath => no embed (stripped below).
		let imagePath = '';
		if (config.downloadImages && imageData) {
			const attachmentsFolder = await this.resolveAttachmentsFolder(config.attachmentsFolder, scanId, notePath);
			imagePath = await saveImageToVault(this.vault, imageData, attachmentsFolder, scanId);
		}

		const context: TemplateContext = {
			ps_scan_date: scanFile.createdAt,
			ps_scan_date_short: dateShort,
			ps_scan_time: time12,
			ps_scan_time_24h: time24,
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
			ps_separator: isAppend || hasBody(start) ? '***' : '',
		};

		let rendered = renderTemplate(config.templateString, context);

		if (imagePath === '') {
			// No image was saved (saving off, or none attached), so {{ps_image_file}}
			// expanded to '' and the embed line is a broken `![[]]`. Drop that whole line
			// (with any callout/list marker) rather than shipping an empty embed.
			// A sized or aliased embed (`![[|300]]`) is just as empty, nested quotes,
			// numbered lists and task boxes go with it, and one placed inline goes on
			// its own.
			rendered = rendered
				.replace(/^[ \t]*(?:>[ \t]*)*(?:(?:[-*+]|\d+[.)])[ \t]*(?:\[.\][ \t]*)?)?!\[\[(?:\|[^\]\n]*)?\]\][ \t]*(?:\r?\n|$)/gm, '')
				.replace(/[ \t]*!\[\[(?:\|[^\]\n]*)?\]\]/g, '');

			// A template that only places the photo would import nothing for this scan
			// and still mark it imported, so keep its text instead.
			const textSentinel = '\u0000papersync-text\u0000';
			const placesText = renderTemplate(config.templateString, { ...context, ps_markdown: textSentinel }).includes(textSentinel);
			if (!placesText && scanFile.markdown.trim() !== '') {
				rendered = `${rendered.trimEnd()}${rendered.trim() === '' ? '' : '\n\n'}${neutralizeMarkdown(scanFile.markdown)}\n`;
			}
		}

		rendered = `${rendered.trimEnd()}\n`;
		// What the note holds when this scan is all of it (a new or empty note).
		const wholeNote = FRONTMATTER_FENCE.test(rendered) && !FRONTMATTER_FENCE.test(config.templateString)
			? `\n${rendered}`
			: rendered;

		let target: TFile;
		if (existingFile instanceof TFile) {
			target = existingFile;
			const listed: unknown = this.app.metadataCache.getFileCache(existingFile)?.frontmatter?.[SCANS_PROPERTY];
			if (listedIds(listed).includes(scanId)) {
				logger.info(`Scan ${scanId} is already listed in ${notePath}, not appending it again`);
				return { path: notePath, added: false };
			}
			// vault.process is an atomic read-modify-write that goes through Obsidian's
			// cache and fires modify events, unlike adapter.read/write which bypasses both.
			// The frontmatter and legacy marker checks run inside it, on the content it is
			// about to change.
			let alreadyImported = false;
			await this.vault.process(existingFile, (existingContent) => {
				if (frontmatterLists(existingContent, scanId) || hasLegacyMarker(existingContent, scanId)) {
					alreadyImported = true;
					return existingContent;
				}
				const trimmed = existingContent.trimEnd();
				return trimmed.length > 0
					? trimmed + '\n\n' + rendered
					: wholeNote;
			});
			if (alreadyImported) {
				logger.info(`Scan ${scanId} is already in ${notePath}, not appending it again`);
				return { path: notePath, added: false };
			}
			logger.info(`Appended scan ${scanId} to ${notePath}`);
		} else {
			// Template and scan in one write: the note is never there with only one of them.
			target = await this.vault.create(notePath, start === '' ? wholeNote : `${start}\n\n${rendered}`);
			logger.info(`Created new note ${notePath} for scan ${scanId}`);
		}

		await this.listScan(target, scanId);

		return { path: notePath, added: true };
	}

	private async noteStart(notePath: string, date: Date, daily: DailyNotesConfig): Promise<string> {
		const { text, unreadable } = await dailyNoteStart(this.app, notePath, date, daily);
		if (unreadable !== null && unreadable !== this.reportedTemplate) {
			new Notice(STRINGS.NOTICE_DAILY_TEMPLATE(unreadable), 10_000);
		}
		this.reportedTemplate = unreadable;
		return text;
	}

	// Adds the id to the note's papersync-scans list: every other property is kept,
	// the frontmatter is created when absent, and an id is never listed twice. A
	// failure (e.g. unparseable YAML) must not fail the import: the block is already
	// written, and throwing would make the retry append it again.
	private async listScan(file: TFile, scanId: string): Promise<void> {
		try {
			await this.app.fileManager.processFrontMatter(file, (frontmatter: Record<string, unknown>) => {
				const current = [frontmatter[SCANS_PROPERTY]].flat().filter((id) => id != null);
				if (!current.map(String).includes(scanId)) {
					frontmatter[SCANS_PROPERTY] = [...current, scanId];
				}
			});
		} catch (err) {
			logger.warn(`Could not record scan ${scanId} in ${file.path} frontmatter: ${String(err)}`);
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
