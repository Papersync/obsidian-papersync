# obsidian-papersync Plugin

## Testing

### Unit Tests
```bash
cd plugin && npm test
```
Jest with `jest.config.cjs`. Tests in `plugin/tests/`. Obsidian APIs mocked via `tests/__mocks__/obsidian.ts`.

### E2E Tests
```bash
cd plugin && npm run test:e2e
```
Uses WebdriverIO (`wdio`) with `wdio-obsidian-service`. Requires Obsidian installed and available. Tests in `plugin/test/e2e/`. Config at `wdio.conf.mts`.

E2E tests automate a real Obsidian instance with the plugin loaded from a test vault at `test/vault/`.

### Type Checking
```bash
cd plugin && npx tsc --noEmit
```

## Releasing
```bash
npm run release -- prepare patch   # local checks, version bump and commit on a branch
npm run release -- draft 0.1.4     # after PR merge + green default-branch CI, push only the tag
npm run release -- publish 0.1.4   # after reviewing the draft's notes and assets
```
For already-bumped 0.1.4, skip prepare. Each remote stage needs the founder's
explicit approval. Scripts: `scripts/release.sh` and `scripts/release.mjs`.
Full process and recovery: [RELEASING.md](RELEASING.md).

## Key Patterns

- **BackendType:** `'drive' | 'folder' | 'none'` (was `'icloud'` before v2 migration)
- **Settings migration:** `migrateSettings()` in `settings.ts` — version-based `if (version < N)` cascade
- **Two homes for settings** (`settings-store.ts`): `data.json` travels with the vault and holds only what the user chose for their notes; the connection and the sync cursor stay on the computer (`app.saveLocalStorage`). `saveSettings()` writes only values changed here, so it never undoes an edit made on another computer. An import never writes `data.json`
- **SyncBackend interface:** Both `DriveBackend` and `FolderBackend` implement `discoverUnsynced`, `fetchScan`, `fetchImage`, `markSynced`, `start`, `stop`
- **Questions to the disk go through `ask`** (`utils/fs.ts`), never `fs.promises.lstat`, `stat` or `readdir`: on an old installer (Electron 28) their answer gets lost when a window closes, and the sync would wait for good. `readFile`, `writeFile` and `open` are not affected
- **Desktop only:** `isDesktopOnly: true` — no mobile support
- **No Node timers:** `window.setTimeout` and `window.setInterval` only, and no Node object that sets timers of its own (an HTTP server does, see `startCallbackServer` in `auth/oauth-manager.ts`). On an old installer (Electron 28) Obsidian hangs for good when one comes due while a window closes
- **No local DB, the note is the record:** what the plugin knows about a scan is in the note's properties (`notes/scan-records.ts`): `papersync-scans` (imported, so its file is never opened again). Read from the metadata cache. A scan no note lists is unknown, and its own file (`synced`) decides. Never keep a separate list of finished scans
- **E2E in Docker:** run `npm run test:e2e:docker` (`-- --spec <file>` for one, `--obsidian earliest|latest`), never `test:e2e` on a computer someone works on: it opens windows and takes the focus. Every spec runs there. `npm run test:e2e:mac` runs the few that show something only on a Mac (list and reasons in `scripts/e2e-mac.mjs`)
- **Nothing is written until the photo is saved:** a scan whose photo is not there yet waits (`sync/photo-wait.ts`), without a note, a property or a mark. The photo is saved and checked first, then text and photo go into the note in one step. Only "Save scan images" off, a file that names no photo, or "Add without photo" in Settings writes text alone
- **Sync location detection:** `detectSyncLocations()` in `utils/platform.ts` — probes iCloud, Dropbox, OneDrive, Syncthing (Obsidian Sync is deliberately excluded: the mobile app cannot deliver scans into it)
- **Equal-weight UX invariant:** Settings tab shows all detected sync locations at equal visual weight — no pre-selection, no "recommended" badge
