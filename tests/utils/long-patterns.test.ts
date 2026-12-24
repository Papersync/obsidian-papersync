import { isDateFormat } from '@/notes/scan-destination';
import { formatDateWithPattern } from '@/utils/daily-notes';
import { QUICK_MS, QUICK_TIMEOUT_MS } from '../quick';

// Each of these is read letter by letter once, however long it is.
it.each(['Y', 'M', 'D', 'd', 'w', 'YM', 'ddd', 'Do'])('a long run of %j is ready in a moment', (letters) => {
	const name = `${letters.repeat(60)}b`;
	const started = performance.now();
	expect(isDateFormat(name)).toBe(false);
	expect(formatDateWithPattern(new Date(2026, 3, 12), name)).toBe(name);
	expect(formatDateWithPattern(new Date(2026, 3, 12), `${'d'.repeat(5000)}b`)).toMatch(/b$/);
	expect(performance.now() - started).toBeLessThan(QUICK_MS);
}, QUICK_TIMEOUT_MS);

it('reads the same runs as dates as before', () => {
	const at = (pattern: string): string => formatDateWithPattern(new Date(2026, 3, 12), pattern);
	expect(['YYYYMMDD', 'MMMM', 'ddd', 'dddd', 'dddddd', 'YYYYMD', 'D'].map(at)).toEqual(['20260412', 'April', 'Sun', 'Sunday', 'Sundaydd', '2026412', '12']);
	expect(['ddddd', 'YYY', 'SUMMARY', 'MD', 'dd'].map(at)).toEqual(['ddddd', 'YYY', 'SUMMARY', 'MD', 'dd']);
	expect(['YYYYY', 'DDDo', 'Mass', 'MMM Do', 'gggg-[W]ww', 'Qo'].map(isDateFormat)).toEqual([true, true, false, true, true, false]);
});
