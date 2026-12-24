import { TFile, getFrontMatterInfo, normalizePath } from 'obsidian';
import type { App } from 'obsidian';
import { momentOf } from '@/utils/daily-notes';
import type { DailyNotesConfig } from '@/utils/daily-notes';
import { readPeriodicDailySettings } from '@/utils/periodic-notes';
import { errorMessage } from '@/utils/error-message';
import { logger } from '@/utils/logger';

// When a scan is the first thing written on a day, the plugin creates that day's
// daily note. Obsidian then opens the note as it is and never applies the user's
// template to it, so the plugin starts the note from that template itself.

type TemplateKind = 'core' | 'periodic';

interface DailyNote {
	kind: TemplateKind;
	/** The template as written in the plugin's settings; '' = none. */
	template: string;
	/** The note's name, as its date format makes it. */
	name: string;
	format: string;
}

function notePath(folder: string, name: string): string {
	const dir = folder.replace(/\/+$/, '');
	return normalizePath(dir ? `${dir}/${name}.md` : `${name}.md`);
}

// The daily note plugin whose note for `date` is exactly `path`, if any. Going by the
// path covers "Daily note" and a custom folder and file that name the same note, and
// leaves every other note alone. Periodic Notes comes first: when both are on, it is
// the one that makes the note.
function dailyNoteAt(app: App, path: string, date: Date, core: DailyNotesConfig): DailyNote | null {
	const periodic = readPeriodicDailySettings(app);
	const candidates: Array<DailyNotesConfig & { kind: TemplateKind }> = [];
	if (periodic) {
		candidates.push({ kind: 'periodic', enabled: true, ...periodic, format: periodic.format || 'YYYY-MM-DD' });
	}
	if (core.enabled) {
		candidates.push({ kind: 'core', ...core });
	}
	for (const { kind, folder, format, template } of candidates) {
		const name = momentOf(date).format(format).trim();
		if (notePath(folder, name) === path) {
			return { kind, template, name, format };
		}
	}
	return null;
}

/** The text of a template as Obsidian's own settings name it, with or without ".md". */
export async function readTemplate(app: App, template: string, kind: TemplateKind = 'core'): Promise<string> {
	const path = normalizePath(template);
	const file = kind === 'periodic'
		? app.metadataCache.getFirstLinkpathDest(path, '')
		: [path, `${path}.md`].map((candidate) => app.vault.getAbstractFileByPath(candidate)).find((found) => found instanceof TFile);
	if (!(file instanceof TFile)) {throw new Error('no such note');}
	return app.vault.cachedRead(file);
}

// The placeholders each plugin fills in, with the scan's day and time in place of now:
// the note belongs to the day the page was photographed.
function fillCore(text: string, date: Date, { name }: DailyNote): string {
	return text
		.replace(/\{\{title\}\}/gi, () => name)
		.replace(/\{\{(date|time)(?::(.*?))?\}\}/gi, (_match, what: string, format?: string) =>
			momentOf(date).format(format || (what.toLowerCase() === 'date' ? 'YYYY-MM-DD' : 'HH:mm')));
}

function fillPeriodic(text: string, date: Date, { name, format }: DailyNote): string {
	return text
		.replace(/\{\{\s*(?:date|title)\s*\}\}/gi, () => name)
		.replace(/\{\{\s*time\s*\}\}/gi, () => momentOf(date).format('HH:mm'))
		.replace(/\{\{\s*(?:date|time)\s*(?:([+-]\d+)([yqmwdhs]))?\s*(?::(.+?))?\}\}/gi,
			(_match, amount?: string, unit?: string, pattern?: string) => {
				const at = momentOf(date);
				if (amount !== undefined) {at.add(parseInt(amount, 10), unit!);}
				return at.format(pattern?.trim() ?? format);
			})
		.replace(/\{\{\s*yesterday\s*\}\}/gi, () => momentOf(date).add(-1, 'd').format(format))
		.replace(/\{\{\s*tomorrow\s*\}\}/gi, () => momentOf(date).add(1, 'd').format(format));
}

/**
 * What the note at `path` starts with when it is created for a scan made at `date`:
 * the user's daily note template, filled in, '' when there is none, or null when the note
 * is not a daily note. `unreadable` is the template that could not be read.
 */
export async function dailyNoteStart(
	app: App,
	path: string,
	date: Date,
	core: DailyNotesConfig
): Promise<{ text: string | null; unreadable: string | null }> {
	const note = dailyNoteAt(app, path, date, core);
	if (!note?.template.trim()) {
		return { text: note && '', unreadable: null };
	}
	try {
		const template = await readTemplate(app, note.template, note.kind);
		return { text: (note.kind === 'core' ? fillCore : fillPeriodic)(template, date, note).trimEnd(), unreadable: null };
	} catch (err) {
		logger.warn(`Could not read the daily note template ${note.template}: ${errorMessage(err)}`);
		return { text: '', unreadable: note.template };
	}
}

/** Whether a note text holds anything below its properties. */
export function hasBody(text: string): boolean {
	const info = getFrontMatterInfo(text);
	return text.slice(info.exists ? info.contentStart : 0).trim() !== '';
}
