// Where a late photo goes. The rule under test: next to its own text, or nowhere.
import { placePhoto, renderWithoutPhoto } from '@/notes/photo-placement';
import type { TemplateContext } from '@/notes/template-engine';

const context = (markdown: string, time = '2:30 PM'): TemplateContext => ({
	ps_scan_date: '', ps_scan_date_short: '', ps_scan_time: time, ps_scan_time_24h: '', ps_confidence: 1, ps_provider: '',
	ps_model: '', ps_title: '', ps_summary: '', ps_image_file: '', ps_markdown: markdown, ps_separator: '***',
});
const TEMPLATE = '{{ps_separator}}\n\n## {{ps_scan_time}}\n\n{{ps_markdown}}\n\n> [!abstract]- Source\n> ![[{{ps_image_file}}]]\n';
const TASKS = '- [ ] Call the plumber\n- [ ] Book train tickets\n- [ ] Water the plants';

const entry = renderWithoutPhoto(TEMPLATE, context(TASKS));
const imported = entry.lines.join('\n');
const IMAGE = 'Attachments/papersync-a.jpg';
const place = (note: string): string | null => placePhoto(note, entry, IMAGE);

it('renders the scan as it is imported without a photo', () => {
	expect(imported).toBe(`***\n\n## 2:30 PM\n\n${TASKS}\n\n> [!abstract]- Source`);
});

describe('the default template', () => {
	it('puts the photo back where the template has it, between other writing', () => {
		expect(place(`Morning\n\n${imported}\n\nEvening\n`))
			.toBe(`Morning\n\n${imported}\n> ![[${IMAGE}]]\n\nEvening\n`);
	});

	it('with every task ticked, still', () => {
		for (const box of ['[x]', '[-]']) {
			const ticked = imported.replace(/\[ \]/g, box).replace('plumber', 'plumber ✅ 2026-12-24');
			expect(place(`${ticked}\n`)).toBe(`${ticked}\n> ![[${IMAGE}]]\n`);
		}
	});

	it('with the last line reworded', () => {
		const reworded = imported.replace('Water the plants', 'Water the plants twice');
		expect(place(reworded)).toBe(`${reworded}\n> ![[${IMAGE}]]`);
	});

	it('with something written right under it', () => {
		expect(place(`${imported}\n> my own remark\n`)).toBe(`${imported}\n> ![[${IMAGE}]]\n> my own remark\n`);
	});

	it('never under the photo of the next scan when its own source line was deleted', () => {
		const other = renderWithoutPhoto(TEMPLATE, context('Another page', '4:00 PM')).lines.join('\n');
		const cut = imported.replace('\n\n> [!abstract]- Source', '');
		expect(place(`${cut}\n\n${other}\n> ![[b.jpg]]\n`)).toBeNull();
	});

	it('never with the scan of the same minute when its own text was deleted', () => {
		const other = renderWithoutPhoto(TEMPLATE, context('- [ ] One\n- [ ] Two\n- [ ] Three')).lines.join('\n');
		expect(place(`${other}\n`)).toBeNull();
	});

	it('nowhere for a page without words: nothing tells its text from another one', () => {
		const drawing = renderWithoutPhoto(TEMPLATE, context(''));
		expect(placePhoto(drawing.lines.join('\n'), drawing, IMAGE)).toBeNull();
	});

	it.each([
		['the text was deleted', () => 'Something else entirely\n'],
		['the note is empty', () => ''],
		['a line was added at the end of the text', () => imported.replace('plants\n', 'plants\n- [ ] Feed the cat\n')],
		['a line was removed', () => imported.replace('- [ ] Water the plants\n', '')],
		['the text is there twice', () => `${imported}\n\n${imported}\n`],
		['only the source line is left', () => '> [!abstract]- Source\n'],
	])('nowhere when %s', (_name, note) => {
		expect(place(note())).toBeNull();
	});

	it('two scans of the same day each get their own', () => {
		const other = renderWithoutPhoto(TEMPLATE, context('Another page', '4:00 PM'));
		const note = `${imported}\n\n${other.lines.join('\n')}\n`;
		expect(placePhoto(place(note)!, other, 'b.jpg'))
			.toBe(`${imported}\n> ![[${IMAGE}]]\n\n${other.lines.join('\n')}\n> ![[b.jpg]]\n`);
	});
});

describe('other templates', () => {
	const roundTrip = (template: string, markdown = 'First line\n\nLast line'): { without: string; with: string | null } => {
		const e = renderWithoutPhoto(template, context(markdown));
		const without = e.lines.join('\n');
		return { without, with: placePhoto(`Before\n\n${without}\n\nAfter`, e, 'p.jpg') };
	};

	it('photo above the text', () => {
		expect(roundTrip('![[{{ps_image_file}}]]\n{{ps_markdown}}')).toEqual({
			without: 'First line\n\nLast line',
			with: 'Before\n\n![[p.jpg]]\nFirst line\n\nLast line\n\nAfter',
		});
	});

	it('photo after a blank line at the end', () => {
		expect(roundTrip('{{ps_markdown}}\n\n![[{{ps_image_file}}|300]]\n')).toEqual({
			without: 'First line\n\nLast line',
			with: 'Before\n\nFirst line\n\nLast line\n\n![[p.jpg|300]]\n\nAfter',
		});
	});

	it('photo inside a sentence, and its path as plain text', () => {
		expect(roundTrip('Page ![[{{ps_image_file}}]] of the book\n\n{{ps_markdown}}\n\nFile: {{ps_image_file}}')).toEqual({
			without: 'Page of the book\n\nFirst line\n\nLast line\n\nFile: ',
			with: 'Before\n\nPage ![[p.jpg]] of the book\n\nFirst line\n\nLast line\n\nFile: p.jpg\n\nAfter',
		});
	});

	it('no photo in the template: nothing to add to the note', () => {
		const { without, with: placed } = roundTrip('{{ps_markdown}}');
		expect(placed).toBe(`Before\n\n${without}\n\nAfter`);
	});

	it('a photo line whose neighbour below was changed has no place', () => {
		const e = renderWithoutPhoto('![[{{ps_image_file}}]]\nSame\n{{ps_markdown}}', context('Text'));
		expect(placePhoto('Changed\nText', e, 'p.jpg')).toBeNull();
		expect(placePhoto('Same\nText', e, 'p.jpg')).toBe('![[p.jpg]]\nSame\nText');
	});
});
