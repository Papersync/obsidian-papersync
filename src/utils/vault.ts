import { Platform, TFolder, Vault } from 'obsidian';
import type { TAbstractFile } from 'obsidian';

// The vault index is case-sensitive even when the disk accepts another spelling.
export async function findVaultEntry(vault: Vault, path: string): Promise<TAbstractFile | null> {
	const exact = vault.getAbstractFileByPath(path);
	if (exact || !(Platform.isMacOS || Platform.isWin) || !(await vault.adapter.exists(path))) {
		return exact;
	}
	const folded = path.toLowerCase();
	return vault.getAllLoadedFiles().find((entry) => entry.path.toLowerCase() === folded) ?? null;
}

// Create every missing segment of a vault-relative folder path. vault.createFolder
// does not create missing parents, so walk the path and create each level. A
// concurrent operation may create a segment between the existence check and the
// create call, so a failed create is fine when the folder exists afterwards; any
// other failure (a file in the way, no permission) is rethrown here rather than
// surfacing later as a confusing note write error.
export async function ensureFolderExists(vault: Vault, folderPath: string): Promise<string> {
	const parts = folderPath.split('/');
	let current = '';

	for (const part of parts) {
		current = current ? `${current}/${part}` : part;
		const existing = await findVaultEntry(vault, current);
		if (existing) {
			current = existing.path;
		} else {
			try {
				await vault.createFolder(current);
			} catch (err) {
				const appeared = await findVaultEntry(vault, current);
				if (!(appeared instanceof TFolder)) {
					throw err;
				}
				current = appeared.path;
			}
		}
	}
	return current;
}
