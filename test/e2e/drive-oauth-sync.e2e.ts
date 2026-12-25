import { createHash, randomBytes } from 'crypto';
import { FakeGoogle } from './fake-google';
import { MINIMAL_JPEG, openPluginSettings, waitForPlugin, syncNow, triggerSyncNow, readNotes, isoStamp, switchToMainWindow, focusSettingsUI, closeSettings, clickButtonWhenPresent, closeSettingsIfOpen } from './helpers';
import { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, LONGEST_TIMER_MS, OAUTH_TOKEN_SECRET_ID } from '../../src/config';

// Drives the REAL Google Drive lane (PKCE OAuth + Drive v3 sync client) end-to-end
// against the in-repo fake-Google server (test/e2e/fake-google.ts), reached through
// the plugin's undocumented settings.endpointOverrides seam. Zero network egress to
// google.com: every request lands on 127.0.0.1.
//
// The Connect flow is driven through the real Settings-UI button. The only in-spec
// patch is window.open: the fake auth endpoint 302s straight back to the plugin's
// loopback callback, so a no-cors fetch of the auth URL (the request fires even
// though the response is CORS-opaque, and redirects are followed) stands in for
// the user's browser hop. The patch is scoped per test (restored in afterEach).
//
// loadSettings strips endpointOverrides on every plugin load (production vaults
// self-heal from a stale/tampered seam), so reloadPlugin re-injects the overrides
// after each reload — with setupComplete parked false across the reload so the
// auto-started poll can never race off toward real Google in between.
//
// Scenarios (spec I/O matrix): PKCE-mismatch guard, Connect happy path, sync round
// trip + markSynced PATCH, refresh grant after reload, transient-500 refresh (token
// kept), invalid_grant refresh (disconnect), and the mid-flow error surface.

interface PluginState {
	backendType: string;
	setupComplete: boolean;
	refreshToken: string;
	isAuthenticated: boolean;
}

// The Node timers that Node's own HTTP code or the plugin set in the main window, in ms.
// Timers of Obsidian itself are not ours to judge.
interface TimerWindow {
	__psNodeTimers: number[];
	__psTimerHook: { enable: () => void; disable: () => void };
	require: (mod: 'async_hooks') => { createHook: (on: { init: (id: number, type: string, trigger: number, resource: { _idleTimeout: number }) => void }) => TimerWindow['__psTimerHook'] };
}

describe('Drive OAuth + sync against fake Google', function () {
	const fake = new FakeGoogle();
	const TARGET_FOLDER = 'DriveTest';

	// Every helper below reads or mutates window.app, which only the main window
	// has — the 1.13+ settings window is an app-less about:blank document.
	async function state(): Promise<PluginState> {
		await switchToMainWindow();
		return browser.execute(() => {
			const ps = (window as unknown as { app: { plugins: { plugins: Record<string, unknown> } } }).app.plugins.plugins;
			const plugin = (ps['papersync'] ?? ps['obsidian-papersync']) as {
				settings: { backendType: string; setupComplete: boolean };
				oauthManager: { isAuthenticated: boolean; refreshToken: string | null } | null;
			} | undefined;
			if (!plugin) { throw new Error('PaperSync plugin not loaded'); }
			return {
				backendType: plugin.settings.backendType,
				setupComplete: plugin.settings.setupComplete,
				// The refresh token now lives in Obsidian's secret storage, not settings/data.json.
				// The in-memory oauthManager.refreshToken is the ground truth for "a token is
				// present": after a reload it is non-empty only if restore succeeded from
				// secret storage. A stray plaintext token in data.json is discarded on load
				// (never restored to memory), so restore is secret-storage-only.
				refreshToken: plugin.oauthManager?.refreshToken ?? '',
				isAuthenticated: plugin.oauthManager?.isAuthenticated ?? false,
			};
		});
	}

	// Patch window.open (in-spec only; afterEach restores it), then click the real
	// Connect button. The Connect handler is plugin code, which runs in the MAIN
	// window's JS realm even when the button's DOM sits in the 1.13+ settings
	// window — so the patch must land on the main window's global, and the click
	// on whichever window hosts the settings UI. Both awaits complete before the
	// handler can fire, so the patch is guaranteed in place for the click.
	async function clickConnectWithPatchedOpen(): Promise<void> {
		await switchToMainWindow();
		await browser.execute(() => {
			const w = window as unknown as { __psRealOpen?: typeof window.open };
			if (!w.__psRealOpen) { w.__psRealOpen = window.open; }
			window.open = ((url?: string | URL) => {
				// no-cors: the response is opaque but the request (and its 302 onto the
				// plugin's loopback callback) still fires. Swallow the rejection — an
				// aborted fetch would otherwise surface as an unhandled rejection in the
				// renderer.
				if (url) { fetch(String(url), { mode: 'no-cors' }).catch(() => undefined); }
				return null;
			}) as typeof window.open;
		});
		await focusSettingsUI();
		await clickButtonWhenPresent('Connect');
	}

	// Re-establish the "connected with a valid refresh token" precondition from
	// scratch, so every reload-based scenario (and any mocha retry of it) stands on
	// its own state instead of the previous test's leftovers — the invalid_grant
	// scenario clears the token, which used to make its own retry unrecoverable.
	async function seedConnectedState(): Promise<void> {
		const refreshToken = fake.issueRefreshToken();
		await switchToMainWindow();
		await browser.execute(async (token: string, secretId: string) => {
			const ps = (window as unknown as { app: { plugins: { plugins: Record<string, unknown> } } }).app.plugins.plugins;
			const plugin = (ps['papersync'] ?? ps['obsidian-papersync']) as {
				settings: Record<string, unknown>;
				saveSettings: () => Promise<void>;
				app: { secretStorage: { setSecret: (id: string, value: string) => void } };
			} | undefined;
			if (!plugin) { throw new Error('PaperSync plugin not loaded'); }
			plugin.settings.backendType = 'drive';
			plugin.settings.setupComplete = true;
			// Seed the token into Obsidian's secret storage — the exact restore precondition
			// a reload reads from (the real restore path). There is no plaintext staging: the
			// token never lives in settings/data.json. The harness launches Obsidian with a
			// mock keychain, so no spec here touches the real OS key store.
			plugin.app.secretStorage.setSecret(secretId, token);
			await plugin.saveSettings();
		}, refreshToken, OAUTH_TOKEN_SECRET_ID);
	}

	// The token as Obsidian's secret storage holds it — distinct from the in-memory
	// oauthManager.refreshToken (which is set regardless of whether the secret-storage
	// write succeeded). getSecret answers from Obsidian's in-memory copy, so this shows
	// the plugin handed the token over, not that it reached disk.
	async function persistedSecret(): Promise<string | null> {
		await switchToMainWindow();
		return browser.execute((secretId: string) => {
			const ps = (window as unknown as { app: { plugins: { plugins: Record<string, unknown> } } }).app.plugins.plugins;
			const plugin = (ps['papersync'] ?? ps['obsidian-papersync']) as {
				app: { secretStorage: { getSecret: (id: string) => string | null } };
			} | undefined;
			if (!plugin) { throw new Error('PaperSync plugin not loaded'); }
			return plugin.app.secretStorage.getSecret(secretId);
		}, OAUTH_TOKEN_SECRET_ID);
	}

	// Reload the plugin (Obsidian-restart equivalence: OAuthManager is rebuilt from
	// the persisted refresh token, with no access token in memory). loadSettings
	// strips the endpointOverrides seam on every load, so setupComplete is parked
	// false across the reload — the fresh instance takes the first-run path and
	// starts NO sync — then the seam is re-injected and sync restarted under it.
	// Without the parking, the auto-started poll would race off toward real Google
	// (egress, plus a real invalid_grant that would clear the seeded token).
	async function reloadPlugin(seams: Record<string, unknown> = {}): Promise<void> {
		await switchToMainWindow();
		await browser.execute(async (overrides: Record<string, string>, extra: Record<string, unknown>) => {
			const appPlugins = (window as unknown as { app: { plugins: {
				plugins: Record<string, unknown>;
				disablePlugin: (id: string) => Promise<void>;
				enablePlugin: (id: string) => Promise<void>;
			} } }).app.plugins;
			interface ReloadablePlugin {
				settings: Record<string, unknown>;
				saveSettings: () => Promise<void>;
				startSync: () => Promise<void>;
				firstRunTimeout: number | null;
			}
			// Same id-agnostic resolution as helpers.ts — never hardcode the manifest id.
			const id = ['papersync', 'obsidian-papersync'].find((k) => appPlugins.plugins[k]);
			if (!id) { throw new Error('PaperSync plugin not loaded'); }

			const current = appPlugins.plugins[id] as ReloadablePlugin;
			current.settings.setupComplete = false;
			await current.saveSettings();

			await appPlugins.disablePlugin(id);
			await appPlugins.enablePlugin(id);

			const plugin = appPlugins.plugins[id] as ReloadablePlugin;
			// The first-run path scheduled a deferred settings-open; cancel it so the
			// reload has no UI side effects.
			if (plugin.firstRunTimeout !== null) {
				window.clearTimeout(plugin.firstRunTimeout);
				plugin.firstRunTimeout = null;
			}
			Object.assign(plugin.settings, extra, { endpointOverrides: overrides, setupComplete: true });
			await plugin.saveSettings();
			await plugin.startSync();
		}, fake.endpointOverrides, seams);
		await waitForPlugin();
	}

	before(async function () {
		await fake.start();
		await waitForPlugin();

		// Point the plugin at the fake and normalize to a disconnected baseline. The
		// long poll interval keeps background polls from consuming token faults; every
		// startSync still runs one immediate poll, which is what the specs assert on.
		await browser.execute(async (overrides: Record<string, string>, target: string, secretId: string) => {
			const ps = (window as unknown as { app: { plugins: { plugins: Record<string, unknown> } } }).app.plugins.plugins;
			const plugin = (ps['papersync'] ?? ps['obsidian-papersync']) as {
				settings: Record<string, unknown>;
				saveSettings: () => Promise<void>;
				oauthManager: { disconnect: () => void } | null;
				syncEngine: { stop: () => void } | null;
				app: { secretStorage: { setSecret: (id: string, value: string) => void } };
			} | undefined;
			if (!plugin) { throw new Error('PaperSync plugin not loaded'); }
			plugin.syncEngine?.stop();
			// Inject the loopback endpoint seam BEFORE the baseline disconnect: disconnect
			// now best-effort revokes any restored refresh token, and the override must be
			// in place so that revoke lands on the in-repo fake (127.0.0.1), never real
			// Google. With no token restored it is a no-op either way.
			plugin.settings.endpointOverrides = overrides;
			await plugin.oauthManager?.disconnect();
			plugin.settings.backendType = 'none';
			plugin.settings.setupComplete = false;
			// The refresh token lives only in secret storage; disconnect() already cleared it.
			// Belt-and-braces clear the secret so no token bleeds into the next spec file.
			try { plugin.app.secretStorage.setSecret(secretId, ''); } catch { /* backend absent */ }
			plugin.settings.lastSyncTimestamp = '';
			plugin.settings.saveTo = 'custom';
			plugin.settings.customFolder = target;
			plugin.settings.customFileName = 'YYYY-MM-DD';
			plugin.settings.attachmentsFolder = `${target}/attachments`;
			plugin.settings.drivePollInterval = 300;
			await plugin.saveSettings();
		}, fake.endpointOverrides, TARGET_FOLDER, OAUTH_TOKEN_SECRET_ID);
	});

	afterEach(async function () {
		// A fault armed by a failed (or retried) test must not stay stranded and
		// poison the next test's token request.
		fake.clearFaults();
		await closeSettingsIfOpen();
		// The window.open patch is scoped per Connect click — restore it here so no
		// later test (or retry) runs under a stale patch. The patch lives on the
		// MAIN window's global (where plugin code runs), so restore it there.
		await switchToMainWindow();
		await browser.execute(() => {
			const w = window as unknown as { __psRealOpen?: typeof window.open } & Partial<TimerWindow>;
			if (w.__psRealOpen) { window.open = w.__psRealOpen; delete w.__psRealOpen; }
			w.__psTimerHook?.disable(); // with it on, Electron 28 can crash while a window closes
		});
	});

	after(async function () {
		// Leave no drive/oauth state behind for later spec files: strip the endpoint
		// seam and reset the connection baseline plus the folder/poll settings this
		// suite customized (the vault's data.json is shared across spec files).
		await closeSettings();
		await browser.execute(async (secretId: string) => {
			const ps = (window as unknown as { app: { plugins: { plugins: Record<string, unknown> } } }).app.plugins.plugins;
			const plugin = (ps['papersync'] ?? ps['obsidian-papersync']) as {
				settings: Record<string, unknown>;
				saveSettings: () => Promise<void>;
				oauthManager: { disconnect: () => void } | null;
				syncEngine: { stop: () => void } | null;
				app: { secretStorage: { setSecret: (id: string, value: string) => void } };
			} | undefined;
			if (!plugin) { return; }
			plugin.syncEngine?.stop();
			plugin.oauthManager?.disconnect();
			plugin.settings.backendType = 'none';
			plugin.settings.setupComplete = false;
			// Clear the token from its only home — secret storage (disconnect already
			// cleared it; this is belt-and-braces). The vault's data.json is shared across
			// spec files, so leave no drive credential behind.
			try { plugin.app.secretStorage.setSecret(secretId, ''); } catch { /* backend absent */ }
			plugin.settings.lastSyncTimestamp = '';
			plugin.settings.saveTo = '';
			plugin.settings.customFolder = 'Papersync';
			plugin.settings.customFileName = 'YYYY-MM-DD';
			plugin.settings.attachmentsFolder = '';
			plugin.settings.drivePollInterval = 30;
			delete plugin.settings.endpointOverrides;
			await plugin.saveSettings();
		}, OAUTH_TOKEN_SECRET_ID);
		await fake.stop();
	});

	it('rejects a token exchange whose PKCE verifier does not hash to the challenge (server-side guard)', async function () {
		// The real UI flow cannot produce a mismatch (the plugin always sends the right
		// verifier), so prove the fake's guard directly: obtain a code for verifier A,
		// then redeem it with verifier B and expect Google's invalid_grant shape.
		const clientId = 'e2e-direct-client';
		const redirectUri = 'http://127.0.0.1:1/callback';
		const verifier = randomBytes(32).toString('base64url');
		const challenge = createHash('sha256').update(verifier).digest('base64url');

		const authorize = async (): Promise<string> => {
			const params = new URLSearchParams({
				client_id: clientId,
				redirect_uri: redirectUri,
				response_type: 'code',
				scope: 'https://www.googleapis.com/auth/drive.file',
				code_challenge: challenge,
				code_challenge_method: 'S256',
			});
			const res = await fetch(`${fake.endpointOverrides.authUrl}?${params.toString()}`, { redirect: 'manual' });
			expect(res.status).toBe(302);
			const code = new URL(res.headers.get('location') ?? '').searchParams.get('code');
			expect(code).toBeTruthy();
			return code!;
		};

		const redeem = async (code: string, codeVerifier: string): Promise<Response> =>
			fetch(fake.endpointOverrides.tokenUrl, {
				method: 'POST',
				headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
				body: new URLSearchParams({
					client_id: clientId,
					client_secret: 'irrelevant',
					code,
					code_verifier: codeVerifier,
					grant_type: 'authorization_code',
					redirect_uri: redirectUri,
				}).toString(),
			});

		// Wrong verifier → Google-shaped 400 invalid_grant.
		const bad = await redeem(await authorize(), randomBytes(32).toString('base64url'));
		expect(bad.status).toBe(400);
		const badBody = await bad.json() as { error: string; error_description: string };
		expect(badBody.error).toBe('invalid_grant');
		expect(badBody.error_description).toContain('PKCE');

		// Control: the correct verifier succeeds — the guard is verifier-sensitive,
		// not an unconditional 400.
		const good = await redeem(await authorize(), verifier);
		expect(good.status).toBe(200);
		const goodBody = await good.json() as { access_token?: string; refresh_token?: string };
		expect(goodBody.access_token).toBeTruthy();
		expect(goodBody.refresh_token).toBeTruthy();
	});

	it('completes the real Settings-UI Connect flow end-to-end (PKCE happy path)', async function () {
		fake.clearRequests();

		// Normalize to disconnected in case of a mocha retry mid-suite.
		await switchToMainWindow();
		await browser.execute(async () => {
			const ps = (window as unknown as { app: { plugins: { plugins: Record<string, unknown> } } }).app.plugins.plugins;
			const plugin = (ps['papersync'] ?? ps['obsidian-papersync']) as {
				settings: Record<string, unknown>;
				saveSettings: () => Promise<void>;
				oauthManager: { disconnect: () => void } | null;
			};
			plugin.oauthManager?.disconnect();
			plugin.settings.backendType = 'none';
			plugin.settings.setupComplete = false;
			await plugin.saveSettings();
		});

		await openPluginSettings();
		await switchToMainWindow();
		await browser.execute(() => {
			const w = window as unknown as TimerWindow;
			w.__psNodeTimers = [];
			w.__psTimerHook = w.require('async_hooks').createHook({ init: (_id, type, _trigger, resource) => {
				if (type === 'Timeout' && /_http_|internal\/http|plugin:papersync/.test(String(new Error().stack))) { w.__psNodeTimers.push(resource._idleTimeout); }
			} });
			w.__psTimerHook.enable();
		});
		await clickConnectWithPatchedOpen();

		// Auth 302 → loopback callback → PKCE-verified exchange → tokens stored.
		await browser.waitUntil(async () => (await state()).isAuthenticated, {
			timeout: 15000, interval: 500,
			timeoutMsg: 'OAuth flow never reached authenticated state',
		});

		// A Node timer of the main window that comes due while Settings close freezes Obsidian
		// for good on Electron 28 (earliest). The sign-in sets a single one, 25 days ahead.
		expect(await browser.execute(() => {
			const w = window as unknown as TimerWindow;
			w.__psTimerHook.disable();
			return w.__psNodeTimers;
		})).toEqual([LONGEST_TIMER_MS]);

		const s = await state();
		expect(s.backendType).toBe('drive');
		expect(s.setupComplete).toBe(true);
		expect(s.refreshToken.startsWith('refresh-')).toBe(true); // in-memory fake-issued token

		// Prove the token was handed to secret storage — not merely held by the plugin.
		// oauthManager.refreshToken is set the moment the token exchange returns,
		// regardless of whether the secretStorage write was accepted; reading the stored
		// secret back shows the plugin wrote it there and nowhere else.
		const persisted = await persistedSecret();
		expect(persisted).toBe(s.refreshToken);
		expect(persisted?.startsWith('refresh-')).toBe(true);

		// The plugin sent its real production identity + the full offline-access PKCE
		// contract to the issuer. Each param is asserted on the RECORDED request, so a
		// refactor that drops one (and would break real Google Connect) fails here
		// instead of staying green against the fake.
		const authReq = fake.requests.find((r) => r.path === '/o/oauth2/auth');
		expect(authReq).toBeDefined();
		expect(authReq!.query.client_id).toBe(GOOGLE_CLIENT_ID);
		expect(authReq!.query.code_challenge_method).toBe('S256');
		expect(authReq!.query.access_type).toBe('offline'); // without it Google issues no refresh token
		expect(authReq!.query.prompt).toBe('consent');      // re-consent guarantees a refresh token on reconnect
		expect(authReq!.query.scope).toBe('https://www.googleapis.com/auth/drive.file');
		expect(authReq!.responseStatus).toBe(302);

		const exchange = fake.tokenRequests().find((r) => r.params.get('grant_type') === 'authorization_code');
		expect(exchange).toBeDefined();
		expect(exchange!.responseStatus).toBe(200); // 200 ⇒ the fake's PKCE check passed
		expect(exchange!.params.get('client_secret')).toBe(GOOGLE_CLIENT_SECRET); // desktop-app clients still send it
		expect(exchange!.params.get('code_verifier')).toBeTruthy();

		// The settings UI re-rendered into the connected state. state() above moved
		// the driver to the main window; the settings DOM is elsewhere on 1.13+.
		await focusSettingsUI();
		await browser.waitUntil(async () => (await (await browser.$('body')).getText()).includes('Change storage'), {
			timeout: 5000, interval: 250,
			timeoutMsg: 'Settings UI never showed the connected (Change storage) state',
		});
		await closeSettings();
	});

	it('syncs a seeded Drive scan into the vault and PATCHes it back synced with all fields intact', async function () {
		const base = `drive-e2e-${isoStamp()}`;
		const scan = {
			version: '1',
			createdAt: new Date().toISOString(),
			markdown: '# Drive E2E Scan\n\nSynced from the fake Drive.',
			confidence: 93,
			provider: 'e2e-fake-google',
			model: 'mock-model',
			imageFileName: `${base}.jpg`,
			synced: false,
			// Unmodeled field: markSynced must round-trip the RAW JSON, not a zod re-parse.
			deviceNote: 'round-trip-me',
		};
		const { jsonId } = fake.seedScan(base, scan, MINIMAL_JPEG);

		await triggerSyncNow();

		// The markSynced PATCH is the round trip's final leg — poll for it (same
		// pattern as the other scenarios) instead of fixed pauses.
		await browser.waitUntil(
			async () => fake.requests.some((r) => r.method === 'PATCH' && r.path === `/upload/drive/v3/files/${jsonId}` && r.responseStatus === 200),
			{ timeout: 15000, interval: 250, timeoutMsg: 'markSynced PATCH never reached the fake Drive' }
		);

		const notes = await readNotes(TARGET_FOLDER);
		expect(notes).toContain('# Drive E2E Scan');
		expect(notes).toContain('Synced from the fake Drive.');

		// markSynced PATCHed the fake Drive copy: synced flipped, everything else intact.
		const patched = fake.fileJson(jsonId) as Record<string, unknown>;
		expect(patched.synced).toBe(true);
		expect(patched.markdown).toBe(scan.markdown);
		expect(patched.createdAt).toBe(scan.createdAt);
		expect(patched.confidence).toBe(93);
		expect(patched.provider).toBe('e2e-fake-google');
		expect(patched.model).toBe('mock-model');
		expect(patched.imageFileName).toBe(`${base}.jpg`);
		expect(patched.version).toBe('1');
		expect(patched.deviceNote).toBe('round-trip-me');

		const patchReq = fake.requests.find((r) => r.method === 'PATCH' && r.path === `/upload/drive/v3/files/${jsonId}`);
		expect(patchReq).toBeDefined();
		expect(patchReq!.query.uploadType).toBe('media');
		expect(patchReq!.responseStatus).toBe(200);
	});

	it('refreshes the access token via grant_type=refresh_token after a plugin reload', async function () {
		// Own precondition, not the Connect test's leftovers: a fresh fake-issued
		// refresh token seeded into settings, then a reload — which rebuilds
		// OAuthManager from the persisted token with no access token in memory, the
		// exact "expired/absent access token" state of the matrix.
		await seedConnectedState();
		fake.clearRequests();
		await reloadPlugin();

		await browser.waitUntil(
			async () => fake.tokenRequests().some((r) => r.params.get('grant_type') === 'refresh_token' && r.responseStatus === 200),
			{ timeout: 15000, interval: 500, timeoutMsg: 'No successful refresh_token grant reached the fake server' }
		);

		// Sync proceeded: the post-reload poll hit Drive with the new token.
		await browser.waitUntil(
			async () => fake.driveListRequests().some((r) => r.responseStatus === 200 && fake.isIssuedAccessToken(r.authorization)),
			{ timeout: 15000, interval: 500, timeoutMsg: 'No authenticated Drive list request followed the refresh' }
		);

		const s = await state();
		expect(s.isAuthenticated).toBe(true);
		expect(s.refreshToken.startsWith('refresh-')).toBe(true);
	});

	it('keeps the refresh token on a transient refresh 500 and recovers on the next sync', async function () {
		await seedConnectedState(); // retry-safe: precondition rebuilt from scratch
		fake.clearRequests();
		fake.failNextTokenRequest(500, { error: 'internal_failure' });

		await reloadPlugin();

		await browser.waitUntil(
			async () => fake.tokenRequests().some((r) => r.responseStatus === 500),
			{ timeout: 15000, interval: 500, timeoutMsg: 'The injected 500 refresh fault was never consumed' }
		);

		// A single 5xx must NOT disconnect: token kept, still authenticated.
		let s = await state();
		expect(s.isAuthenticated).toBe(true);
		expect(s.refreshToken.startsWith('refresh-')).toBe(true);

		// The next sync retries the refresh (fault consumed) and recovers.
		await triggerSyncNow();
		await browser.waitUntil(
			async () => fake.tokenRequests().some((r) => r.params.get('grant_type') === 'refresh_token' && r.responseStatus === 200),
			{ timeout: 15000, interval: 500, timeoutMsg: 'Refresh never recovered after the transient 500' }
		);
		await browser.waitUntil(
			async () => fake.driveListRequests().some((r) => r.responseStatus === 200),
			{ timeout: 15000, interval: 500, timeoutMsg: 'Sync never proceeded after the recovered refresh' }
		);

		s = await state();
		expect(s.isAuthenticated).toBe(true);
	});

	it('clears tokens and disconnects when a refresh comes back invalid_grant', async function () {
		// Retry-safe: this scenario destroys its own precondition (the stored token),
		// so it re-seeds a fresh one every run instead of leaning on a previous test.
		await seedConnectedState();
		fake.clearRequests();
		fake.failNextTokenRequest(400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' });

		await reloadPlugin();

		// The definitive revocation signal empties the persisted refresh token.
		await browser.waitUntil(async () => {
			const s = await state();
			return !s.isAuthenticated && s.refreshToken === '';
		}, { timeout: 15000, interval: 500, timeoutMsg: 'invalid_grant refresh never cleared the stored tokens' });

		// Read-back symmetry with the Connect happy path's persistedSecret() assertion:
		// prove the STORED secret was actually cleared to empty, not merely the in-memory
		// oauthManager.refreshToken. A cleared secret reads back as "" (or absent) since
		// the public SecretStorage API has no deleteSecret.
		const persistedAfterRevoke = await persistedSecret();
		expect(persistedAfterRevoke ?? '').toBe('');

		const faulted = fake.tokenRequests().find((r) => r.responseStatus === 400);
		expect(faulted).toBeDefined();
		expect(faulted!.params.get('grant_type')).toBe('refresh_token');

		// The settings UI is back to the storage picker, under a warning that says
		// Drive was signed out (not a blank first-time picker), so the user can reconnect.
		await openPluginSettings();
		const text = await (await browser.$('body')).getText();
		expect(text).toContain('Connect');
		expect(text).not.toContain('Change storage');
		expect(text).toContain('Google Drive signed out');
		expect(await (await browser.$('.papersync-drive-signed-out')).isDisplayed()).toBe(true);
		await closeSettings();
	});

	it('revokes the refresh token at Google when the user disconnects via Change storage', async function () {
		// Own precondition (retry-safe): seed a fresh fake-issued refresh token and reload
		// so OAuthManager restores it into memory — the exact "connected" state a real
		// UI connect leaves behind, without re-driving the whole browser hop.
		await seedConnectedState();
		fake.clearRequests();
		await reloadPlugin();

		// The seeded refresh token now held in memory is the value the revoke must carry.
		const connected = await state();
		expect(connected.isAuthenticated).toBe(true);
		const refreshToken = connected.refreshToken;
		expect(refreshToken.startsWith('refresh-')).toBe(true);

		// Real UI disconnect: the Google-connected row renders exactly one "Change storage"
		// button (the handler returns before the folder branch), so clicking it exercises
		// the plugin's genuine disconnect path — no direct oauthManager call.
		await openPluginSettings();
		await clickButtonWhenPresent('Change storage');

		// The disconnect POSTed the refresh token to the fake /revoke endpoint — a real
		// server-side sign-out, fired AFTER the local clear with the captured token.
		await browser.waitUntil(async () => fake.revokedTokens.includes(refreshToken), {
			timeout: 15000, interval: 250,
			timeoutMsg: 'Disconnect never revoked the refresh token at the fake Google /revoke endpoint',
		});

		// Local teardown completed: token gone from memory AND from secret storage
		// (the revoke is best-effort, the local clear is unconditional and runs first).
		await browser.waitUntil(async () => {
			const s = await state();
			return !s.isAuthenticated && s.refreshToken === '';
		}, { timeout: 15000, interval: 500, timeoutMsg: 'Disconnect never cleared the local token after the revoke' });
		const persistedAfterRevoke = await persistedSecret();
		expect(persistedAfterRevoke ?? '').toBe('');

		// A single, well-formed revoke POST carrying the token in the form body — after
		// clearRequests this is unambiguously the Change-Storage disconnect's call.
		const revokeReq = fake.requests.find((r) => r.method === 'POST' && r.path === '/revoke');
		expect(revokeReq).toBeDefined();
		expect(new URLSearchParams(revokeReq!.body).get('token')).toBe(refreshToken);
		expect(revokeReq!.responseStatus).toBe(200);

		await closeSettings();
	});

	it('surfaces a Connection failed notice when the token exchange fails mid-flow', async function () {
		// Flow-level error-surface for the PKCE-mismatch row: force the exchange leg of
		// a real Connect click to fail with the same Google-shaped invalid_grant the
		// PKCE guard emits, and assert the token_revoked path reaches the user.
		// Normalize to disconnected first (same as the happy path): the Connect
		// button only renders in the disconnected picker, so a leftover connected
		// state — from a failed earlier test or a mocha retry — would fail the
		// click on a missing button instead of testing the error surface.
		await switchToMainWindow();
		await browser.execute(async () => {
			const ps = (window as unknown as { app: { plugins: { plugins: Record<string, unknown> } } }).app.plugins.plugins;
			const plugin = (ps['papersync'] ?? ps['obsidian-papersync']) as {
				settings: Record<string, unknown>;
				saveSettings: () => Promise<void>;
				oauthManager: { disconnect: () => void } | null;
			};
			plugin.oauthManager?.disconnect();
			plugin.settings.backendType = 'none';
			plugin.settings.setupComplete = false;
			await plugin.saveSettings();
		});
		fake.clearRequests();
		fake.failNextTokenRequest(400, { error: 'invalid_grant', error_description: 'PKCE verification failed' });

		await openPluginSettings();
		await clickConnectWithPatchedOpen();

		// The Notice carries the surfaced token_revoked message. Where it mounts
		// differs by version (main-window document pre-1.13; possibly the settings
		// window's own notice container on 1.13+), so poll every window for it.
		await browser.waitUntil(async () => {
			for (const handle of await browser.getWindowHandles()) {
				try {
					await browser.switchToWindow(handle);
					const text = await (await browser.$('body')).getText();
					if (text.includes('Connection failed') && text.includes('PKCE verification failed')) { return true; }
				} catch { /* window closed mid-poll */ }
			}
			return false;
		}, { timeout: 5000, interval: 250, timeoutMsg: 'Connection failed notice never surfaced' });

		await closeSettings();
	});

	// What is stored right now (not the in-memory copy): data.json plus this computer's
	// connection, so a spec can prove what was SAVED, e.g. that a cancelled sign-in
	// persisted nothing.
	async function savedSettings(): Promise<Record<string, unknown>> {
		await switchToMainWindow();
		return browser.execute(async () => {
			const ps = (window as unknown as { app: { plugins: { plugins: Record<string, unknown> } } }).app.plugins.plugins;
			const plugin = (ps['papersync'] ?? ps['obsidian-papersync']) as {
				loadData: () => Promise<Record<string, unknown>>;
				app: { loadLocalStorage: (key: string) => Record<string, unknown> | null };
			};
			return { ...(await plugin.loadData()), ...plugin.app.loadLocalStorage('papersync-connection') };
		});
	}

	async function setSettings(values: Record<string, unknown>): Promise<void> {
		await switchToMainWindow();
		await browser.execute(async (v: Record<string, unknown>) => {
			const ps = (window as unknown as { app: { plugins: { plugins: Record<string, unknown> } } }).app.plugins.plugins;
			const plugin = (ps['papersync'] ?? ps['obsidian-papersync']) as {
				settings: Record<string, unknown>;
				saveSettings: () => Promise<void>;
			};
			Object.assign(plugin.settings, v);
			await plugin.saveSettings();
		}, values);
	}

	// In every window: a message shows in the one that is active.
	async function noticesContaining(text: string): Promise<number> {
		let count = 0;
		for (const handle of await browser.getWindowHandles()) {
			await browser.switchToWindow(handle);
			count += await browser.execute((t: string) =>
				Array.from(document.querySelectorAll('.notice')).filter((n) => (n.textContent ?? '').includes(t)).length, text);
		}
		await switchToMainWindow();
		return count;
	}

	const scanBody = (base: string, markdown: string): Record<string, unknown> => ({
		version: '1',
		imageFileName: `${base}.jpg`,
		createdAt: new Date().toISOString(),
		markdown,
		confidence: 90,
		provider: 'e2e-fake-google',
		model: 'mock-model',
		synced: false,
	});

	it('ends the sign-in at once when Google consent is declined, keeping the folder setup', async function () {
		// A folder backend whose folder is missing shows the picker (Connect) while
		// it stays set up: the state a user switching to Drive is in.
		const folderSetup = {
			backendType: 'folder',
			folderPath: '/nonexistent/papersync-e2e-missing-folder',
			folderType: 'custom',
			setupComplete: true,
		};
		await switchToMainWindow();
		await browser.execute(async () => {
			const ps = (window as unknown as { app: { plugins: { plugins: Record<string, unknown> } } }).app.plugins.plugins;
			const plugin = (ps['papersync'] ?? ps['obsidian-papersync']) as { oauthManager: { disconnect: () => Promise<void> } | null; stopSync: () => void };
			plugin.stopSync();
			await plugin.oauthManager?.disconnect();
		});
		await setSettings(folderSetup);
		fake.clearRequests();
		fake.denyNextConsent();

		await openPluginSettings();
		const started = Date.now();
		await clickConnectWithPatchedOpen();

		// Rejected within seconds (the 3 minute sign-in timeout is far longer).
		await browser.waitUntil(async () => {
			for (const handle of await browser.getWindowHandles()) {
				try {
					await browser.switchToWindow(handle);
					const text = await (await browser.$('body')).getText();
					if (text.includes('Connection failed') && text.includes('cancelled')) { return true; }
				} catch { /* window closed mid-poll */ }
			}
			return false;
		}, { timeout: 10000, interval: 250, timeoutMsg: 'A declined consent did not end the sign-in within 10 s' });
		expect(Date.now() - started).toBeLessThan(10000);

		// Nothing switched to Drive, in memory or on disk; the folder setup is intact.
		const s = await state();
		expect(s.backendType).toBe('folder');
		expect(s.setupComplete).toBe(true);
		expect(s.isAuthenticated).toBe(false);
		const saved = await savedSettings();
		expect(saved).toMatchObject(folderSetup);
		expect(fake.tokenRequests()).toHaveLength(0);

		await closeSettings();
		await setSettings({ backendType: 'none', folderPath: '', folderType: '', setupComplete: false });
	});

	it('a new Google connection imports scans older than the previous connection\'s cursor', async function () {
		// The previous account synced up to a day from now.
		await seedConnectedState();
		await setSettings({ lastSyncTimestamp: new Date(Date.now() + 86_400_000).toISOString() });
		await reloadPlugin();

		const base = `drive-older-${isoStamp()}`;
		const { jsonId } = fake.seedScan(base, scanBody(base, '# Older account scan'), MINIMAL_JPEG, new Date(Date.now() - 86_400_000).toISOString());

		// Change storage (disconnect), then Connect again, through the real UI.
		await openPluginSettings();
		await clickButtonWhenPresent('Change storage');
		await browser.waitUntil(async () => !(await state()).isAuthenticated, {
			timeout: 15000, interval: 250, timeoutMsg: 'Change storage never disconnected Google',
		});
		expect((await savedSettings()).lastSyncTimestamp).toBe('');
		await clickConnectWithPatchedOpen();

		await browser.waitUntil(
			async () => fake.requests.some((r) => r.method === 'PATCH' && r.path === `/upload/drive/v3/files/${jsonId}` && r.responseStatus === 200),
			{ timeout: 20000, interval: 250, timeoutMsg: 'The older scan never imported after reconnecting (cursor kept?)' }
		);
		expect(await readNotes(TARGET_FOLDER)).toContain('# Older account scan');
		await closeSettings();
	});

	it('notifies once about a scan it cannot read, and newer scans still import past it', async function () {
		await seedConnectedState();
		await setSettings({ lastSyncTimestamp: '' });
		fake.clearRequests();
		await reloadPlugin();
		// Let the reload's own first poll finish before seeding.
		await browser.waitUntil(async () => fake.driveListRequests().some((r) => r.responseStatus === 200 && !r.query.q?.startsWith('name =')), {
			timeout: 15000, interval: 250, timeoutMsg: 'The reload never polled Drive',
		});
		await browser.pause(1000);

		const stamp = isoStamp();
		// Newer than every scan earlier tests seeded, which the reload's first poll
		// already synced and moved the cursor to.
		const t1 = new Date(Date.now() + 60_000).toISOString();
		const t2 = new Date(Date.now() + 120_000).toISOString();
		const bad = fake.seedRawScan(`drive-future-${stamp}`, JSON.stringify({ ...scanBody(`drive-future-${stamp}`, '# Future format'), version: '99' }), MINIMAL_JPEG, t1);
		const good = fake.seedScan(`drive-newer-${stamp}`, scanBody(`drive-newer-${stamp}`, '# Newer than the bad scan'), MINIMAL_JPEG, t2);

		await triggerSyncNow();
		await browser.waitUntil(
			async () => fake.requests.some((r) => r.method === 'PATCH' && r.path === `/upload/drive/v3/files/${good.jsonId}` && r.responseStatus === 200),
			{ timeout: 20000, interval: 250, timeoutMsg: 'The scan newer than the bad one never imported' }
		);
		expect(await readNotes(TARGET_FOLDER)).toContain('# Newer than the bad scan');

		// What is saved stays behind the bad scan, so a restart finds it again.
		expect(String((await savedSettings()).lastSyncTimestamp) < t1).toBe(true);

		// Two more syncs, each waiting until it re-read the good scan's JSON
		// (listed again until the saved cursor reaches the next poll).
		for (let i = 0; i < 2; i++) {
			const before = fake.driveListRequests().length;
			await triggerSyncNow();
			await browser.waitUntil(async () => fake.driveListRequests().length > before, {
				timeout: 15000, interval: 250, timeoutMsg: `Sync ${i + 2} never listed Drive`,
			});
			await browser.pause(1500);
		}

		expect(fake.downloadsOf(bad.jsonId)).toHaveLength(1);
		expect(await noticesContaining(`"drive-future-${stamp}.json" yet: a newer Papersync app made it`)).toBe(1);

		// Updating the plugin is a reload with a version that can read it. Here the file
		// becomes readable instead, at the same place in Drive.
		fake.replaceContent(bad.jsonId, JSON.stringify(scanBody(`drive-future-${stamp}`, '# Future format')));
		const goodDownloads = fake.downloadsOf(good.jsonId).length;
		await reloadPlugin();
		await browser.waitUntil(async () => (await readNotes(TARGET_FOLDER)).includes('# Future format'), {
			timeout: 15000, interval: 250, timeoutMsg: 'The skipped scan never imported after the update',
		});
		// Nothing that a note already has was downloaded for it.
		expect(fake.downloadsOf(good.jsonId)).toHaveLength(goodDownloads);
	});

	it('Retry in Settings reads a repaired scan again that is older than imported ones; Sync now does not', async function () {
		await seedConnectedState();
		await setSettings({ lastSyncTimestamp: '' });
		await reloadPlugin();
		const stamp = isoStamp();
		const [bad, newer] = [`drive-repaired-${stamp}`, `drive-after-${stamp}`];
		const { jsonId } = fake.seedRawScan(bad, JSON.stringify({ ...scanBody(bad, '# Repaired later'), version: '99' }), MINIMAL_JPEG, new Date(Date.now() + 180_000).toISOString());
		fake.seedScan(newer, scanBody(newer, '# After the damaged one'), MINIMAL_JPEG, new Date(Date.now() + 240_000).toISOString());
		const imports = (text: string): Promise<true | void> => browser.waitUntil(async () => (await readNotes(TARGET_FOLDER)).includes(text), {
			timeout: 20_000, interval: 250, timeoutMsg: `"${text}" never came in`,
		});
		await triggerSyncNow();
		await imports('# After the damaged one');

		fake.replaceContent(jsonId, JSON.stringify(scanBody(bad, '# Repaired later')));
		const lists = fake.driveListRequests().length;
		await syncNow();
		expect(fake.driveListRequests().length).toBeGreaterThan(lists);
		expect(await readNotes(TARGET_FOLDER)).not.toContain('# Repaired later');

		await openPluginSettings();
		await clickButtonWhenPresent('Retry');
		await imports('# Repaired later');
	});

	it('Connect pressed twice says Connected once, and only after the second sign-in', async function () {
		const connected = async (): Promise<number> => noticesContaining('Connected to Google Drive');
		await setSettings({ backendType: 'none', setupComplete: false });
		await switchToMainWindow();
		await browser.execute(async () => {
			const plugin = (window as unknown as { app: { plugins: { plugins: Record<string, { stopSync: () => void; oauthManager: { disconnect: () => Promise<void> } }> } } }).app.plugins.plugins['papersync']!;
			plugin.stopSync();
			await plugin.oauthManager.disconnect();
			document.querySelectorAll('.notice').forEach((notice) => notice.remove());
		});
		await openPluginSettings();
		await switchToMainWindow();
		await browser.execute(() => {
			// The browser opens, and nobody has signed in there yet.
			const w = window as unknown as { __psRealOpen?: typeof window.open; signIns: string[] };
			w.__psRealOpen ??= window.open;
			w.signIns = [];
			window.open = ((url?: string | URL) => { w.signIns.push(String(url)); return null; }) as typeof window.open;
		});
		for (const count of [1, 2]) {
			await focusSettingsUI();
			await clickButtonWhenPresent('Connect');
			await switchToMainWindow();
			await browser.waitUntil(() => browser.execute((n: number) => (window as unknown as { signIns: string[] }).signIns.length === n, count), { timeout: 10_000, interval: 100, timeoutMsg: `sign-in ${count} never opened` });
		}
		await browser.pause(500);
		expect([await connected(), await noticesContaining('Connection failed')]).toEqual([0, 0]);

		await browser.execute(() => { fetch((window as unknown as { signIns: string[] }).signIns[1]!, { mode: 'no-cors' }).catch(() => undefined); });
		await browser.waitUntil(async () => (await connected()) > 0, { timeout: 15_000, interval: 250, timeoutMsg: 'never connected' });
		expect(await connected()).toBe(1);
		expect((await state()).backendType).toBe('drive');
	});

	it('a scan whose photo is not uploaded yet waits, does not stop newer ones, and is found after a restart', async function () {
		await seedConnectedState();
		await setSettings({ lastSyncTimestamp: '' });
		await reloadPlugin({ companionGraceOverrideMs: 1500 });
		const stamp = isoStamp();
		const [waiting, never, newer] = [`drive-waits-${stamp}`, `drive-never-${stamp}`, `drive-after-${stamp}`];
		const at = (minutes: number): string => new Date(Date.now() + minutes * 60_000).toISOString();
		const first = fake.seedScan(waiting, scanBody(waiting, `# ${waiting}`), null, at(10));
		const second = fake.seedScan(never, scanBody(never, `# ${never}`), null, at(11));
		fake.seedScan(newer, scanBody(newer, `# ${newer}`), MINIMAL_JPEG, at(12));

		await triggerSyncNow();
		await browser.waitUntil(async () => (await readNotes(TARGET_FOLDER)).includes(`# ${newer}`), { timeout: 15000, interval: 250, timeoutMsg: 'the newer scan never imported' });
		await browser.waitUntil(async () => (await noticesContaining('2 scans are waiting for their photos')) >= 1, { timeout: 15000, interval: 250, timeoutMsg: 'nothing was said about the late photos' });
		for (let i = 0; i < 3; i++) { await triggerSyncNow(); await browser.pause(700); }
		expect(await readNotes(TARGET_FOLDER)).not.toContain(`# ${waiting}`);
		expect([first, second].map(({ jsonId }) => fake.downloadsOf(jsonId).length)).toEqual([1, 1]);
		expect((fake.fileJson(first.jsonId) as Record<string, unknown>).synced).toBe(false);
		expect(String((await savedSettings()).lastSyncTimestamp) < at(9)).toBe(true);

		await reloadPlugin({ companionGraceOverrideMs: 1500 });
		fake.addPhoto(waiting, MINIMAL_JPEG);
		await triggerSyncNow();
		await browser.waitUntil(async () => (await readNotes(TARGET_FOLDER)).includes(`![[${TARGET_FOLDER}/attachments/papersync-${waiting}.jpg]]`), {
			timeout: 15000, interval: 250, timeoutMsg: 'the scan never came with its photo',
		});
		expect(await readNotes(TARGET_FOLDER)).not.toContain(`# ${never}`);

		await openPluginSettings();
		await browser.waitUntil(async () => browser.execute((file: string) => Array.from(document.querySelectorAll<HTMLElement>('.papersync-open-scans')).some((r) => r.offsetParent !== null && r.innerText.includes(file)), `${never}.json`), {
			timeout: 15000, interval: 250, timeoutMsg: 'Settings never listed the scan without its photo',
		});
		await clickButtonWhenPresent('Add without photo');
		await browser.waitUntil(async () => (await readNotes(TARGET_FOLDER)).includes(`# ${never}`), { timeout: 15000, interval: 250, timeoutMsg: 'the button never added the text' });
		expect(await readNotes(TARGET_FOLDER)).not.toContain(`papersync-${never}.jpg`);
		await closeSettings();
	});

	it('names the connected account, and says when it holds no Papersync folder', async function () {
		fake.emptyDrive();
		await seedConnectedState();
		await setSettings({ lastSyncTimestamp: '' });
		await reloadPlugin();
		await triggerSyncNow();
		await browser.waitUntil(async () => (await noticesContaining('no Papersync folder in this account yet')) === 1, {
			timeout: 15000, interval: 250, timeoutMsg: 'Sync now never said that this account has no Papersync folder',
		});

		await openPluginSettings();
		const row = async (): Promise<string> => browser.execute(() =>
			(document.querySelector('.papersync-storage-active') as HTMLElement | null)?.innerText ?? '');
		await browser.waitUntil(async () => (await row()).includes('✓ Google Drive (sam@example.com)'), {
			timeout: 10000, interval: 250, timeoutMsg: `Settings never named the account: ${await row()}`,
		});
		expect(await row()).toContain('No Papersync folder in this account yet. Scan a page in the app using this same account.');

		// The first scan from that account clears the message.
		const base = `drive-first-${isoStamp()}`;
		fake.seedScan(base, scanBody(base, '# First scan of this account'), MINIMAL_JPEG);
		await triggerSyncNow();
		await focusSettingsUI();
		await browser.waitUntil(async () => (await row()).includes('Synced. Last sync'), {
			timeout: 15000, interval: 250, timeoutMsg: 'Settings kept saying the account is empty',
		});
		await closeSettings();
	});
});
