# Security

## Reporting a vulnerability

Please do not open a public issue for security problems. Report privately via
this repository's GitHub "Report a vulnerability" (Security advisories) page, or
email contact@papersync.ai. We aim to respond within a few days.

Fixes ship in the latest release only. Update before reporting if you can.

## The Google OAuth client secret is intentionally in the source

`src/config.ts` ships a Google `client_id` and `client_secret` (a `GOCSPX-`
value). This is deliberate and is not a leak.

Papersync authenticates to Google Drive with the OAuth 2.0 flow for installed /
desktop apps (RFC 8252): Authorization Code with PKCE, an ephemeral loopback
redirect on `127.0.0.1`, and the narrow `drive.file` scope. For this client
type, Google documents that the client secret is not confidential:

> "In this context, the client secret is obviously not treated as a secret."
> ("Installed applications", developers.google.com/identity/protocols/oauth2)

> "Installed apps are distributed to individual devices, and it is assumed that
> these apps cannot keep secrets."
> (developers.google.com/identity/protocols/oauth2/native-app)

### What actually protects your data

Security does not rest on the secret being hidden. It rests on:

- **PKCE (S256):** a stolen authorization code is useless without the
  per-session code verifier, which is sent only to Google, over TLS, when the
  code is exchanged.
- **Loopback redirect:** the authorization code is delivered only to a local
  server on your own machine.
- **Per-user consent:** each user grants access through Google's own screen.
- **`drive.file` scope:** Papersync can only see files it created, not your
  whole Drive.
- **Account name:** Papersync asks Drive for your account's email address to show
  it in its settings. It is kept in memory only.
- **No Papersync server:** your tokens are sent to Google and nowhere else.

### Where your sign-in token is stored

- Your Google refresh token is saved through Obsidian's `secretStorage` API.
  Papersync never writes it to `data.json`. The short-lived access token lives
  only in memory.
- Obsidian keeps its secrets in its own app data on your device, outside your
  vault, encrypted with a key that your operating system protects: the macOS
  Keychain, Windows DPAPI, or a Linux secret store such as GNOME Keyring or
  KWallet. The token itself is not an entry in those stores.
- Because that storage is device-local, the token does not travel with your
  synced vault. Connect Google Drive once per device.
- You can see the entry, named `papersync-oauth-refresh-token`, in Obsidian
  under Settings, Keychain.

Know the limits of that storage:

- **No secret store, no encryption.** If your system offers no secret store
  (some Linux setups), Obsidian stores its secrets unencrypted and shows a
  warning in its Keychain settings. Papersync cannot detect this, so check
  there if you are unsure.
- **Other plugins can read it.** Obsidian's secret storage is shared by every
  plugin in the vault. Install only plugins you trust.
- **Other programs on Windows.** DPAPI protects the key from other user
  accounts, not from other programs running as you.

If Obsidian refuses to store the token, Papersync keeps it in memory for that
session only and asks you to reconnect. If the stored token cannot be read at
startup (for example, a locked keychain), Drive stays disconnected and shows the
normal sync-error status until you reconnect.

`data.json` holds your preferences (the template, where scans go) and no
credentials. It sits in your vault under `.obsidian/plugins/papersync/` and goes
wherever your vault is synced or backed up. Which folder or account this computer
is connected to stays on this computer, in Obsidian's own app data. A file written
by version 0.1.8 or older still lists the folder path it had then. A computer
without a connection of its own takes that folder over when it exists there, but
never a network path.

### Disconnecting

- **Change storage** and **Full reset** sign out this computer. Papersync
  forgets the token at once, in memory and in Obsidian's secret storage, and no
  longer reads your Drive from here. **Reset settings** keeps your account
  connected.
- **Your other devices stay signed in.** Google can only take back the access of
  Papersync as a whole: revoking one token would also sign out the Papersync app
  on your phone and every other computer. So Papersync does not revoke it, and
  Google goes on accepting the forgotten token until it has not been used for six
  months.
- **To end the access everywhere,** remove **Papersync** at
  [myaccount.google.com/permissions](https://myaccount.google.com/permissions).
  Do this when a computer is lost, or when you think someone has read the token.
  The app and each computer then ask you to sign in again.
- If Obsidian refuses to delete the stored token, Papersync does not use it any
  more and deletes it at the next start.
- **Uninstalling does not disconnect.** Use Change storage first. Otherwise the
  token stays in Obsidian's Keychain settings; delete it there yourself.

## Scan text is treated as untrusted

A scan's text comes from a synced folder or your Drive, and from whatever page
was photographed, so Papersync treats it as untrusted before it reaches a note:

- Templater tags (`<%` and `%>`) are broken with an invisible zero-width space,
  so Templater does not run them, when a note is made or when it is shown.
- A code block keeps its language only when that is a plain one, such as
  `python` or `json`. Any other name may belong to a plugin or to Obsidian
  itself (`dataview`, `base`, `mermaid`), so it is broken the same way and the
  block shows as plain code.
- Code that starts with `=` or `$=`, which Dataview reads as a query, is broken
  too.
- HTML is shown as text, except a line break (`<br>`) in a table. Web and mail
  addresses in angle brackets stay links.
- An embed stays only when it names a picture, a sound, a video or a PDF in your
  vault; a remote image becomes a plain link, and an embedded note, Base or
  canvas shows as text.
- All of this looks at the text as it is shown, so another spelling of the same
  characters (`&lt;` or `\<` for `<`) makes no difference.
- Titles and summaries are escaped to plain text. The provider and model names
  are too, keeping the punctuation model names use (`-`, `.`, `/`, `:`, `@`,
  `_`), so they cannot add code, images, embeds or HTML.
- Scan text cannot mark another scan as already imported, and scan text at the
  top of a new note never becomes the note's properties.
- The name of a scan file may hold letters, digits, spaces, emoji and common
  punctuation. A scan with any other name is not imported. Settings lists it, so
  you can rename the file.

The visible text stays as it was. Text you copy out of a note can carry the
zero-width spaces along.

What stays possible: a scan can hold links, which open when you click them,
tags, and Dataview fields (`key:: value`), which are data. Other plugins may
define their own syntax, and a prefix you change in Dataview's settings is not
known here. If you run such plugins, review imported notes before you let them
process the note.

### For contributors and security scanners

Automated secret scanners (including GitHub secret scanning) may flag the
`GOCSPX-` value. That is expected: the credential is public for this client
type per the Google documentation above, so such alerts are not actionable.

Do not disable the secret in reaction to an alert. Every installed copy uses it
for sign-in and token refresh, so disabling it breaks Drive sync until each
user updates. A planned rotation causes no outage: Google allows two active
secrets per client, so add the new one, ship a release that carries it, and
disable the old one once users have updated.
