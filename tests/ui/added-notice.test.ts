import * as obsidian from 'obsidian';
import { TFile } from 'obsidian';
import type { App } from 'obsidian';
import { showScansAdded } from '@/ui/added-notice';
import { STRINGS } from '@/utils/strings';

function makeApp(notes: string[]): { app: App; openFile: jest.Mock; getLeaf: jest.Mock; focus: jest.Mock } {
	const openFile = jest.fn().mockResolvedValue(undefined);
	const focus = jest.fn();
	const getLeaf = jest.fn(() => ({ openFile, getContainer: () => ({ win: { focus } }) }));
	const app = {
		vault: { getAbstractFileByPath: (path: string) => notes.includes(path) ? Object.assign(new TFile(), { path }) : null },
		workspace: { getLeaf },
	} as unknown as App;
	return { app, openFile, getLeaf, focus };
}

describe('showScansAdded', () => {
	let shown: Array<string | DocumentFragment>;
	beforeEach(() => {
		shown = [];
		jest.spyOn(obsidian, 'Notice').mockImplementation(function (message: string | DocumentFragment) { shown.push(message); } as never);
	});
	afterEach(() => jest.restoreAllMocks());

	const text = (n = 0): string => (typeof shown[n] === 'string' ? shown[n] : shown[n]!.textContent) ?? '';
	const link = (): HTMLAnchorElement => (shown[0] as DocumentFragment).querySelector('a')!;
	const click = async (init: MouseEventInit = {}): Promise<void> => {
		link().dispatchEvent(new MouseEvent('click', { cancelable: true, ...init }));
		await new Promise((resolve) => setTimeout(resolve, 0));
	};

	it('names the note and opens it on click', async () => {
		const { app, openFile, getLeaf, focus } = makeApp(['Daily/2026-12-23.md']);

		showScansAdded(app, ['Daily/2026-12-23.md']);
		expect(text()).toBe('Papersync: added 1 scan to 2026-12-23');

		await click();
		expect(getLeaf).toHaveBeenCalledWith(false);
		expect(openFile).toHaveBeenCalledWith(expect.objectContaining({ path: 'Daily/2026-12-23.md' }));
		// The Settings window, where the message may be, no longer hides the note.
		expect(focus).toHaveBeenCalledTimes(1);
	});

	it('opens a new tab on a modified click, like any link in Obsidian', async () => {
		const { app, getLeaf } = makeApp(['Inbox.md']);
		showScansAdded(app, ['Inbox.md']);
		await click({ metaKey: true });
		expect(getLeaf).toHaveBeenCalledWith(true);
	});

	it('counts scans, not notes, when several went into one note', () => {
		showScansAdded(makeApp([]).app, ['Inbox.md', 'Inbox.md', 'Inbox.md']);
		expect(text()).toBe('Papersync: added 3 scans to Inbox');
	});

	it('opens the last note when the scans went into several', async () => {
		const { app, openFile } = makeApp(['D/1.md', 'D/2.md']);
		showScansAdded(app, ['D/1.md', 'D/1.md', 'D/2.md']);
		expect(text()).toBe('Papersync: added 3 scans to 2 notes. Open the last one');
		await click();
		expect(openFile).toHaveBeenCalledWith(expect.objectContaining({ path: 'D/2.md' }));
	});

	it('says so, and creates nothing, when the note was moved or deleted since', async () => {
		const { app, getLeaf } = makeApp([]);
		showScansAdded(app, ['D/Gone.md']);
		await click();
		expect(getLeaf).not.toHaveBeenCalled();
		expect(text(1)).toBe(STRINGS.NOTICE_NOTE_GONE('Gone'));
	});
});
