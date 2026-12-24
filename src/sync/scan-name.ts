import { createSyncError } from '@/errors/sync-error';

// The app names a scan by its time. Renamed and hand-made ones hold letters of any
// language, digits, spaces, emoji and a little punctuation. The name ends up in the note,
// so one with other characters is not imported.
// Joiners belong to the spelling of some languages, and to flags and other emoji.
const SCAN_NAME = /^[\p{L}\p{M}\p{N}\p{Zs}\p{Pd}\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}._:,'()&@!?+’‘“”„«»…°·¿¡€£،؛؟・、。「」『』【】《》〈〉（），！？：；～〜\u200C\u200D]+$/u;

/** Throws for a scan whose file name (without extension) has other characters. */
export function checkScanName(scanId: string): void {
	if (!SCAN_NAME.test(scanId)) {
		throw createSyncError('scan_name', `The name of ${scanId}.json has characters that are not accepted`);
	}
}
