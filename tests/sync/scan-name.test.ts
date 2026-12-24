import { checkScanName } from '@/sync/scan-name';

it.each([
	'20261224-143000', '2026-12-24T14:30:00.000Z', '2026-12-24_14.30.00 (1)', 'Meeting notes, part 2', "Anna's page", 'Anna’s page',
	'Café', 'Cafe\u0301', 'メモ 12', 'مذكرة', 'यात्रा', 'Budget – final', 'Q&A + ideas!', 'me@home', '☕ ideas', '👩‍🍳 recipes', '❤️',
	'会議メモ（1）', '買い物・メモ', '「牛乳」、パン。', '《三体》笔记：1？', 'می\u200Cخواهم', 'ما هذا؟', '¿Qué compro?', '¡Hola!', 'Einkauf „Mai“', '« Été »', '‘a’ … b', '5€ 3£ 20°', 'a·b',
	'🇩🇪 Reise', '👍🏽 ok', '👩🏽‍🍳 recipes', '한국어 메모', 'Ελληνικά', 'ไทย',
	'scan.sync-conflict-20261224-143000-ABC1234', '10.30.00\u202FAM',
])('accepts %j', (name) => {
	expect(() => checkScanName(name)).not.toThrow();
});

it.each(['', 'a<b', 'a>b', '50% off', 'a`b', 'x=1', 'cost $5', '[[a]]', '#1', 'a|b', 'a*b', '{{a}}', 'a\\b', 'a/b', 'a"b', 'a\nb', 'a\u0000b', 'a\u200Bb', 'a^b', 'a~b', 'a;b', 'Scan #3', 'Notes [2]', '＜x', '50％'])('refuses %j', (name) => {
	expect(() => checkScanName(name)).toThrow(expect.objectContaining({ type: 'scan_name', retriable: false }) as Error);
});
