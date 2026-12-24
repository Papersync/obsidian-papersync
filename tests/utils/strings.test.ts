import { STRINGS } from '@/utils/strings';

describe('STRINGS template functions', () => {
	it('counts scans without their photo', () => {
		expect(STRINGS.STATUS_WAITING_FOR_PHOTO(1)).toBe('Papersync: 1 waiting for a photo');
		expect(STRINGS.STATUS_WAITING_FOR_PHOTO(2)).toBe('Papersync: 2 waiting for photos');
		expect(STRINGS.NOTICE_WAITING_FOR_PHOTO(1)).toBe('Papersync: 1 scan is waiting for its photo');
		expect(STRINGS.NOTICE_PHOTO_LATE(2)).toBe('Papersync: 2 scans are waiting for their photos. See the Papersync settings');
		expect(STRINGS.SETTINGS_PHOTO_LINES(['a'])).toEqual(['It is added by itself when the photo arrives. If the photo never comes, you can add the text alone.', 'a.json']);
		expect(STRINGS.SETTINGS_PHOTO_LINES(['a', 'b', 'c', 'd', 'e', 'f'])).toHaveLength(7);
		expect(STRINGS.SETTINGS_PHOTO_LINES(['a', 'b'])[0]).toMatch(/^Each is added/);
	});

	it('STATUS_STUCK never says synced', () => {
		expect(STRINGS.STATUS_STUCK(1)).toBe('Papersync: 1 scan not imported');
		expect(STRINGS.STATUS_STUCK(2)).toBe('Papersync: 2 scans not imported');
	});

	it('STATUS_PENDING renders the pending count', () => {
		expect(STRINGS.STATUS_PENDING(3)).toBe('Papersync: 3 pending');
	});

	it('NOTICE_SYNCING names the plugin and pluralises the in-flight count', () => {
		expect(STRINGS.NOTICE_SYNCING(7)).toBe('Papersync: syncing 7 scans\u2026');
		expect(STRINGS.NOTICE_SYNCING(1)).toBe('Papersync: syncing 1 scan\u2026');
	});

	it('counts the scans added, not the notes', () => {
		expect(STRINGS.NOTICE_ADDED_TO_NOTE(1)).toBe('Papersync: added 1 scan to ');
		expect(STRINGS.NOTICE_ADDED_TO_NOTE(3)).toBe('Papersync: added 3 scans to ');
		expect(STRINGS.NOTICE_ADDED_TO_NOTES(3, 2)).toBe('Papersync: added 3 scans to 2 notes. ');
	});

	it('NOTICE_NOTHING_NEW names the plugin', () => {
		expect(STRINGS.NOTICE_NOTHING_NEW).toBe('Papersync: all synced, nothing new');
	});

	it('NOTICE_NOTHING_NEW_SKIPPED counts the files that cannot be imported', () => {
		expect(STRINGS.NOTICE_NOTHING_NEW_SKIPPED(1)).toBe("Papersync: nothing new. 1 scan file can't be imported. See the Papersync settings");
		expect(STRINGS.NOTICE_NOTHING_NEW_SKIPPED(2)).toBe("Papersync: nothing new. 2 scan files can't be imported. See the Papersync settings");
	});

	it('NOTICE_WAITING_FOR_DOWNLOAD names the plugin and pluralises the count', () => {
		expect(STRINGS.NOTICE_WAITING_FOR_DOWNLOAD(3)).toBe('Papersync: 3 scans waiting for download');
		expect(STRINGS.NOTICE_WAITING_FOR_DOWNLOAD(1)).toBe('Papersync: 1 scan waiting for download');
	});

	it('OAUTH_SIGN_IN_ENDED says a Cancel at Google plainly and names any other error', () => {
		expect(STRINGS.OAUTH_SIGN_IN_ENDED('access_denied')).toBe('Sign-in was cancelled at Google (access_denied)');
		expect(STRINGS.OAUTH_SIGN_IN_ENDED('admin_policy_enforced')).toBe('Google did not finish the sign-in (admin_policy_enforced)');
	});

	it('NOTICE_PROVIDER_UNAVAILABLE names the provider', () => {
		expect(STRINGS.NOTICE_PROVIDER_UNAVAILABLE('iCloud Drive')).toBe(
			'iCloud Drive is not available on this computer. Sign in and enable it, then select it again.'
		);
	});

	it('NOTICE_FOLDER_CREATE_FAILED names the folder path', () => {
		expect(STRINGS.NOTICE_FOLDER_CREATE_FAILED('/x/PaperSync/scans')).toBe(
			'Could not create /x/PaperSync/scans. Check the folder permissions and try again.'
		);
	});

	it('SETTINGS_FOLDER_MISSING_TITLE names the missing folder, not its path', () => {
		expect(STRINGS.SETTINGS_FOLDER_MISSING_TITLE('Papersync')).toBe('\u26A0 Your Papersync folder "Papersync" is missing');
	});

	it('names the connected Google account once it is known', () => {
		expect(STRINGS.SETTINGS_GOOGLE_DRIVE(null)).toBe('✓ Google Drive');
		expect(STRINGS.SETTINGS_GOOGLE_DRIVE('sam@example.com')).toBe('✓ Google Drive (sam@example.com)');
	});

	it('says the same about an empty source in Settings and after Sync now', () => {
		expect(STRINGS.NOTICE_SOURCE_EMPTY('folder_no_scans')).toBe('Papersync: no scans in this folder yet. Check that the app saves to this same folder.');
		expect(STRINGS.SETTINGS_SOURCE_EMPTY('folder_no_scans')).toBe('No scans in this folder yet. Check that the app saves to this same folder.');
	});

	it('names the folder a second computer cannot find', () => {
		expect(STRINGS.SETTINGS_NEW_COMPUTER_FOLDER_DESC('Papersync')).toContain('the folder "Papersync" on this computer');
	});

	it('counts what still has to be downloaded', () => {
		expect(STRINGS.STATUS_WAITING(3)).toBe('Papersync: 3 waiting for download');
		expect(STRINGS.SETTINGS_WAITING(1)).toBe('1 scan waiting for download');
		expect(STRINGS.SETTINGS_WAITING(2)).toBe('2 scans waiting for download');
	});

	it('lists stuck scans with the reason, and not without end', () => {
		expect(STRINGS.SETTINGS_STUCK_TITLE(1)).toBe('1 scan could not be imported');
		expect(STRINGS.SETTINGS_STUCK_TITLE(2)).toBe('2 scans could not be imported');
		expect(STRINGS.SETTINGS_STUCK_LINES([{ fileName: 'a.json', reason: 'schema_mismatch' }])).toEqual(['a.json: the file is damaged']);
		const seven = Array.from({ length: 7 }, (_, i) => ({ fileName: `${i}.json`, reason: 'scan_too_large' as const }));
		expect(STRINGS.SETTINGS_STUCK_LINES(seven)).toHaveLength(6);
		expect(STRINGS.SETTINGS_STUCK_LINES(seven)[5]).toBe('and 2 more');
	});
});
