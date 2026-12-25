<p align="center">
  <img src=".github/assets/wordmark.svg" alt="Papersync" width="280">
</p>

<h1 align="center">Papersync for Obsidian</h1>

<p align="center">
  <a href="https://github.com/Papersync/obsidian-papersync/actions/workflows/verify.yml"><img alt="CI" src="https://github.com/Papersync/obsidian-papersync/actions/workflows/verify.yml/badge.svg"></a>
  <a href="https://github.com/Papersync/obsidian-papersync/releases/latest"><img alt="Version 0.1.10" src="https://img.shields.io/badge/version-0.1.10-blue"></a>
  <img alt="License MIT" src="https://img.shields.io/badge/license-MIT-blue">
  <img alt="Obsidian 1.13.4+" src="https://img.shields.io/badge/Obsidian-1.13.4%2B-7c3aed">
  <img alt="Desktop" src="https://img.shields.io/badge/platform-desktop-lightgrey">
  <a href="https://github.com/Papersync/obsidian-papersync/actions/workflows/verify.yml"><img alt="Coverage 100%" src="https://img.shields.io/badge/coverage-100%25-brightgreen"></a>
  <img alt="No telemetry" src="https://img.shields.io/badge/telemetry-none-success">
</p>

Snap a handwritten page with the [Papersync app](https://papersync.ai), and it lands in today's note as Markdown.

## What it does

- Adds each page to your daily note as Markdown, or to a folder and file you choose. Works with Periodic Notes. Code you copy out of a scan can hold invisible characters.
- Saves the photo with the text, so the original is one click away. A scan is added once its photo has arrived.
- Lays out every scan with a template you can edit.
- Picks up new scans by itself while Obsidian is open.

## What you need

- The Papersync app on [iPhone](https://apps.apple.com/app/id6835749926) or [Android](https://play.google.com/store/apps/details?id=ai.papersync.app).
- An API key from an AI provider you pick in the app. Some providers charge for use.
- Obsidian on desktop.

## Setup

1. In the app, choose where scans go: Google Drive, or a synced folder (iCloud Drive, Dropbox, OneDrive, Syncthing).
2. In the plugin settings, check **Save scans to** and the template, then connect the same place. Scans waiting there import right away.

On a second computer with the same vault, the template and **Save scans to** come along. Connect your scans once there too.

## Privacy

- No Papersync server, no Papersync account, no telemetry.
- **Folder sync** reads your chosen folder outside the vault, and marks each imported scan there as synced. To suggest a folder, Settings looks for one named Papersync in the common sync locations, and can create it when you pick one. On macOS, reading an iCloud file that was offloaded asks iCloud to download it. The plugin makes no network requests.
- **Google Drive** needs a Google account and talks only to Google, with the `drive.file` scope. Imported scans are marked as synced there too. The plugin asks for your email address, to show which account is connected. The sign-in token stays in Obsidian's secret storage. **Change storage** signs out this computer only; to end the access on every device, remove Papersync at [myaccount.google.com/permissions](https://myaccount.google.com/permissions). See [SECURITY.md](SECURITY.md).

## Install

Search **Papersync** in **Settings › Community plugins**, or open it in the [plugin directory](https://obsidian.md/plugins?id=papersync). Or copy `main.js`, `manifest.json` and `styles.css` from the [latest release](https://github.com/Papersync/obsidian-papersync/releases/latest) into `<vault>/.obsidian/plugins/papersync/`.

## Help

[Discussions](https://github.com/Papersync/obsidian-papersync/discussions/categories/q-a) for questions, [issues](https://github.com/Papersync/obsidian-papersync/issues/new/choose) for bugs. Building from source: [CONTRIBUTING.md](CONTRIBUTING.md). Licensed under [MIT](LICENSE).

For a bug report, include the lines starting with `[PaperSync] error` from the developer console (Cmd+Option+I on Mac, Ctrl+Shift+I on Windows and Linux). Remove folder paths and scan text before you post them.
