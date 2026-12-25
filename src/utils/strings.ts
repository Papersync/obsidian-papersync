import type { EmptySource } from '@/sync/sync-backend';
import type { StuckReason, StuckScan } from '@/sync/stuck-scans';

const SOURCE_EMPTY: Record<EmptySource, string> = {
	drive_no_folder: 'No Papersync folder in this account yet. Scan a page in the app using this same account.',
	drive_no_scans: 'No scans in this account yet. Scan a page in the app using this same account.',
	folder_no_scans: 'No scans in this folder yet. Check that the app saves to this same folder.',
};

const STUCK_REASONS: Record<StuckReason, string> = {
	schema_mismatch: 'the file is damaged',
	scan_newer_version: 'made by a newer Papersync app, update this plugin to import it',
	scan_too_large: 'the file is too large',
	scan_name: 'its name has characters Papersync does not accept, rename the file to import it',
	folder_access: "the file can't be opened",
	vault_write_failed: "the note couldn't be written",
	drive_error: 'Google Drive returned an error',
	permission_denied: 'Google Drive refused access to the file',
	note_busy: 'waiting until Templater has finished the note, it is tried again by itself',
};
// Enough to act on; a folder full of broken files must not fill the settings.
const MAX_SHOWN = 5;

function upToFive(lines: string[]): string[] {
	return lines.length > MAX_SHOWN ? [...lines.slice(0, MAX_SHOWN), `and ${lines.length - MAX_SHOWN} more`] : lines;
}

function waitingForPhoto(count: number): string {
	return count === 1 ? '1 scan is waiting for its photo' : `${count} scans are waiting for their photos`;
}

export const STRINGS = {
	PLUGIN_NAME: 'Papersync',

	STATUS_SYNCED: 'Papersync: synced',
	STATUS_PENDING: (count: number) => `Papersync: ${count} pending`,
	STATUS_WAITING: (count: number) => `Papersync: ${count} waiting for download`,
	STATUS_WAITING_FOR_PHOTO: (count: number) => `Papersync: ${count} waiting for ${count === 1 ? 'a photo' : 'photos'}`,
	STATUS_TEMPLATE_EMPTY: 'Papersync: paused, the template is empty',
	STATUS_STUCK: (count: number) => `Papersync: ${count} ${count === 1 ? 'scan' : 'scans'} not imported`,
	STATUS_ERROR: 'Papersync: error',
	STATUS_OFFLINE: 'Papersync: offline',

	CMD_SYNC_NOW: 'Sync now',
	CMD_OPEN_SETTINGS: 'Open settings',
	RIBBON_TOOLTIP: 'Sync scans now',

	// Notices carry the plugin name: an Obsidian notice shows no source, so a bare
	// "Syncing..." leaves the user guessing which plugin is working.
	NOTICE_SYNCING: (count: number) => `Papersync: syncing ${count} ${count === 1 ? 'scan' : 'scans'}…`,
	// Followed by a link: the note's name, or "Open the last one".
	NOTICE_ADDED_TO_NOTE: (scans: number) => `Papersync: added ${scans} ${scans === 1 ? 'scan' : 'scans'} to `,
	NOTICE_ADDED_TO_NOTES: (scans: number, notes: number) => `Papersync: added ${scans} scans to ${notes} notes. `,
	NOTICE_OPEN_LAST_NOTE: 'Open the last one',
	NOTICE_GONE_FROM_NOTE: (note: string) => `Papersync: a scan is no longer in "${note}", maybe because another plugin changed the note. It was added again once and is gone again, so it is not added any more. Its file is still in your Papersync folder.`,
	NOTICE_NOTE_BUSY: 'Papersync: a scan waits until Templater has finished its note. It is added by itself then.',
	NOTICE_NOTE_GONE: (name: string) => `Papersync: the note "${name}" was moved or deleted`,
	NOTICE_TEMPLATE_CONFLICT: 'Papersync: your note template was changed on another computer while you edited it here. Choose which one to keep in the Papersync settings.',
	NOTICE_TEMPLATE_EMPTY: 'Syncing is paused because the Papersync template is empty. Click here to open the settings.',
	NOTICE_SETTINGS_UNREADABLE: "Papersync can't read its settings file. The vault may still be syncing. Nothing is imported until the file can be read or you connect your scans again.",
	NOTICE_SETTINGS_UNSAVED: "Papersync couldn't save your settings: the file is locked or the disk is full. They are in use, and it keeps trying to save them.",
	NOTICE_SETTINGS_KEPT: (path: string) => `Papersync's settings file could not be read, so it was replaced. The old one is kept as ${path}`,
	NOTICE_NOTHING_NEW: 'Papersync: all synced, nothing new',
	NOTICE_DAILY_TEMPLATE: (template: string) => `Papersync couldn't read your daily note template "${template}", so the new note starts without it. The scan is in the note.`,
	NOTICE_NEW_NOTE_TEMPLATE: (template: string) => `Papersync couldn't read "${template}", Obsidian's default template for new notes, so the new note starts without it. The scan is in the note.`,
	NOTICE_SOURCE_EMPTY: (empty: EmptySource) => `Papersync: ${SOURCE_EMPTY[empty].replace(/^N/, 'n')}`,
	NOTICE_NOTHING_NEW_SKIPPED: (count: number) => `Papersync: nothing new. ${count} scan ${count === 1 ? "file can't" : "files can't"} be imported. See the Papersync settings`,
	NOTICE_WAITING_FOR_DOWNLOAD: (count: number) => `Papersync: ${count} ${count === 1 ? 'scan' : 'scans'} waiting for download`,
	NOTICE_WAITING_FOR_PHOTO: (count: number) => `Papersync: ${waitingForPhoto(count)}`,
	NOTICE_PHOTO_LATE: (count: number) => `Papersync: ${waitingForPhoto(count)}. See the Papersync settings`,
	NOTICE_DOWNLOADING_OFFLOADED: 'Downloading offloaded files...',
	NOTICE_TOKEN_EXPIRED: 'Your scans are safe. Reconnect Google Drive in settings to resume syncing.',
	NOTICE_SCAN_UNREADABLE: "Papersync skipped a scan file it can't read. You can retry it in the Papersync settings.",
	NOTICE_SCAN_UNREADABLE_NAMED: (fileName: string) => `Papersync skipped "${fileName}": the file can't be read. You can retry it in the Papersync settings.`,
	NOTICE_SCAN_NEWER_VERSION: "A newer Papersync app made a scan this plugin can't read yet. Update the plugin to import it.",
	NOTICE_SCAN_NEWER_VERSION_NAMED: (fileName: string) => `Can't import "${fileName}" yet: a newer Papersync app made it. Update the plugin to import it.`,
	NOTICE_OBSIDIAN_VERSION: 'Papersync requires Obsidian v1.13.4 or later',
	NOTICE_SECRET_STORAGE_UNAVAILABLE: "Secure storage is unavailable, so Google Drive stays connected only until you restart Obsidian. Reconnect from settings when secure storage is back.",
	NOTICE_DRIVE_DISCONNECTED: 'Disconnected from Google Drive on this computer',
	NOTICE_DRIVE_PERMISSION: 'Your scans are safe in Google Drive. Papersync lost access; check its Drive permissions.',
	NOTICE_OFFLINE: "You're offline. Papersync will sync your scans when you're back online.",
	NOTICE_SYNC_ERROR: 'Sync paused on an error. Your scans are safe in your cloud. Papersync will retry on the next sync.',
	NOTICE_DRIVE_403_TOKEN_REVOKED: 'Reconnect Google Drive in settings',
	NOTICE_DRIVE_403_SCOPE_DENIED: 'Your Drive permissions changed. Disconnect and reconnect Google Drive in settings to re-authorize the Papersync scope.',
	NOTICE_DRIVE_403_UNKNOWN: 'Drive returned permission denied. Open Google Drive and verify the Papersync folder exists and is accessible to your account.',
	NOTICE_FOLDER_MISSING: 'Your Papersync folder is missing. Re-select or recreate it from the plugin settings.',
	SETTINGS_FOLDER_MISSING_TITLE: (name: string) => `\u26A0 Your Papersync folder "${name}" is missing`,
	SETTINGS_FOLDER_MISSING_DESC: 'Pick it again below, or reconnect the drive it lives on.',
	SETTINGS_DRIVE_SIGNED_OUT_TITLE: '\u26A0 Google Drive signed out',
	SETTINGS_DRIVE_SIGNED_OUT_DESC: 'Google no longer accepts the saved sign-in. Connect Google Drive again below to resume syncing. Your scans and notes are safe.',
	NOTICE_FOLDER_ACCESS: 'Papersync could not read or update a scan in your Papersync folder. Check that the folder and its files are not read-only.',
	NOTICE_SCAN_TOO_LARGE: 'A scan file is too large to import (over 1 MB of text or 50 MB of photo), so Papersync skipped it.',
	NOTICE_SCAN_NAME: 'The name of a scan file has characters Papersync does not accept. Rename the file to import it.',
	NOTICE_SCAN_NAME_NAMED: (fileName: string) => `Papersync skipped "${fileName}": its name has characters Papersync does not accept. Rename the file to import it.`,
	NOTICE_DRIVE_ERROR: 'Google Drive could not complete a request. Your scans are safe, and Papersync will try again on the next sync.',
	NOTICE_SCAN_REMOVED: 'A scan was removed from your Papersync folder before it synced.',
	NOTICE_PROVIDER_UNAVAILABLE: (name: string) => `${name} is not available on this computer. Sign in and enable it, then select it again.`,
	NOTICE_FOLDER_CREATE_FAILED: (folderPath: string) => `Could not create ${folderPath}. Check the folder permissions and try again.`,

	SETTINGS_CONNECT_TITLE: 'Connect your scans',
	SETTINGS_CONNECT_DESC: 'Pick the place the Papersync app saves to. Scans already waiting there are imported as soon as you connect.',
	SETTINGS_STUCK_TITLE: (count: number) => `${count} ${count === 1 ? 'scan' : 'scans'} could not be imported`,
	SETTINGS_STUCK_LINES: (stuck: StuckScan[]): string[] => upToFive(stuck.map(({ fileName, reason }) => `${fileName}: ${STUCK_REASONS[reason]}`)),
	SETTINGS_PHOTO_TITLE: waitingForPhoto,
	SETTINGS_PHOTO_LINES: (ids: string[]): string[] => [
		`${ids.length === 1 ? 'It is' : 'Each is'} added by itself when the photo arrives. If the photo never comes, you can add the text alone.`,
		...upToFive(ids.map((id) => `${id}.json`)),
	],
	SETTINGS_RESET_DESC: 'Reset settings goes back to the defaults and keeps your storage connected. Full reset also disconnects this computer. Your phone and other computers stay signed in to Google Drive; to end the access everywhere, remove Papersync at myaccount.google.com/permissions.',
	SETTINGS_PHOTO_BUTTON: 'Add without photo',
	SETTINGS_WAITING: (count: number) => `${count} ${count === 1 ? 'scan' : 'scans'} waiting for download`,
	SETTINGS_SOURCE_EMPTY: (empty: EmptySource) => SOURCE_EMPTY[empty],
	SETTINGS_GOOGLE_DRIVE: (email: string | null) => email === null ? '✓ Google Drive' : `✓ Google Drive (${email})`,
	SETTINGS_NEW_COMPUTER_TITLE: 'Connect this computer',
	SETTINGS_NEW_COMPUTER_DESC: 'Your template and where scans go came with the vault. Choose where this computer finds your scans. Scans already waiting there are imported as soon as you connect.',
	SETTINGS_NEW_COMPUTER_FOLDER_DESC: (name: string) => `Papersync can't find the folder "${name}" on this computer. Choose where this computer finds your scans, or reconnect the drive they are on. Your other computers stay as they are.`,
	SETTINGS_TEMPLATE_CONFLICT_TITLE: 'This template was also changed on another computer',
	SETTINGS_TEMPLATE_CONFLICT_DESC: 'Nothing was replaced. Scans use the other one until you choose.',
	SETTINGS_TEMPLATE_CONFLICT_EMPTY_DESC: 'Nothing was replaced. The other one is empty, so scans wait until you choose.',
	SETTINGS_TEMPLATE_EMPTY_STATE: 'Paused, the template is empty',
	SETTINGS_TEMPLATE_EMPTY_TITLE: 'Syncing is paused because the template is empty',
	SETTINGS_TEMPLATE_EMPTY_DESC: 'Write a template below, or bring the default one back. Waiting scans are added right away.',
	SETTINGS_TEMPLATE_EMPTY_BUTTON: 'Use the default template',
	SETTINGS_CONNECTED: 'Connected to Google Drive',
	// Google sent the user back with an error (Cancel, Deny, a blocked account).
	OAUTH_SIGN_IN_ENDED: (error: string) =>
		error === 'access_denied' ? 'Sign-in was cancelled at Google (access_denied)' : `Google did not finish the sign-in (${error})`,

} as const;
