<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/NeDDy3z/filen-obsidian/main/docs/banner-dark.png">
    <img src="https://raw.githubusercontent.com/NeDDy3z/filen-obsidian/main/docs/banner-light.png" height="96" alt="Filen">
  </picture>
</p>

<h3 align="center">Filen Sync for Obsidian</h3>

<p align="center">
  The original plugin to sync your vault with <a href="https://filen.io">Filen</a> end-to-end encrypted cloud storage, on desktop and mobile.<br>
  Talks to Filen directly through the <b>official <a href="https://github.com/FilenCloudDienste/filen-sdk-ts">Filen SDK</a></b>, so there is no server to run.
</p>

<p align="center">
  <a href="https://github.com/NeDDy3z/filen-obsidian/stargazers"><img src="https://img.shields.io/github/stars/NeDDy3z/filen-obsidian?style=flat-square&logo=github" alt="Stars"></a>
  <a href="https://github.com/NeDDy3z/filen-obsidian/releases/latest"><img src="https://img.shields.io/github/v/release/NeDDy3z/filen-obsidian?style=flat-square" alt="Release"></a>
  <a href="https://github.com/NeDDy3z/filen-obsidian/releases"><img src="https://img.shields.io/github/downloads/NeDDy3z/filen-obsidian/total?style=flat-square" alt="Downloads"></a>
  <a href="https://github.com/NeDDy3z/filen-obsidian/commits"><img src="https://img.shields.io/github/last-commit/NeDDy3z/filen-obsidian?style=flat-square" alt="Last commit"></a>
  <img src="https://img.shields.io/badge/Obsidian-1.13.0+-7c3aed?style=flat-square" alt="Obsidian 1.13.0+">
  <a href="#license"><img src="https://img.shields.io/badge/license-Apache--2.0%20%2F%20AGPL--3.0-blue?style=flat-square" alt="License"></a>
</p>

<p align="center">
  <a href="#install">Install</a> |
  <a href="#setup">Setup</a> |
  <a href="#sync-panel">Sync panel</a> |
  <a href="#how-it-works">How it works</a> |
  <a href="#privacy-and-permissions">Privacy</a> |
  <a href="#development">Development</a> |
  <a href="https://github.com/NeDDy3z/filen-obsidian/issues">Issues</a>
</p>

> **Warning: back up your vault before using this.** It is early software, and a sync plugin writes and deletes files on both sides by design. Deletions go to a trash and conflicts keep both copies, but that is no substitute for a backup.

## Install

Open **Settings -> Community plugins -> Browse**, search for **Filen Sync**, or go straight to the [plugin page](https://obsidian.md/plugins?id=filen-sync).

## Setup

1. Optionally set **Folder on Filen** (default `Obsidian/<vault name>`).
2. Enter your Filen email, password and two-factor code, then press **Log in**.
3. Press **Check connection** to test a full upload, download and delete round trip.
4. Pick a direction and auto-sync triggers.
5. Sync from the ribbon icon, the status bar, or the **Sync now** command.

On another device, install, log in and point it at the same Filen folder.

> **Note:** Your password is never stored. Only the derived account keys are kept, in the device keychain via Obsidian's secret storage.

## Direction

| Mode | Effect |
| --- | --- |
| **Both ways** (default) | Changes travel in both directions |
| **Vault to Filen only** | Your vault is the source of truth |
| **Filen to vault only** | Filen is the source of truth |
| **Off** | Nothing runs, including automatic triggers |

In one-way modes, a file deleted on the non-authoritative side is restored from the authoritative one. Conflicts follow the direction too, and the losing copy is kept either in Filen's version history or as `note.conflict-<timestamp>.md`.

## Auto-sync

- **After you stop typing**: once the vault has been quiet for N seconds.
- **On an interval**: every N minutes.
- **On startup**: once shortly after Obsidian opens.
- **When Filen changes**: a few seconds after a change made on another device or in the Filen app.

## Sync panel

**Open sync panel** shows the status, the last sync, your storage use, conflict copies, and a log you can filter and copy. From there you can sync, preview, or cancel a running sync.

- **Resolve conflicts** lists conflict copies with a line diff against the original. Keep the current file, use the copy, or open both side by side to merge by hand, whenever you get to it. A sync never waits on this.
- **Filen version history** in a file's right-click menu lists its versions on Filen. Restore one, or save it next to the file as `note.version-<timestamp>.md` to compare first.

## How it works

Each sync compares the vault, Filen, and a per-device snapshot of the last successful sync, which tells deletions apart from new files.

- **Conflicts** keep both copies: Filen's version is saved as `note.conflict-<timestamp>.md` and yours is uploaded. Files with the same content on both sides are not conflicts.
- **Renames and moves** are applied as moves when exactly one file matches by size and modification time. A renamed folder becomes one folder move.
- **File vs folder**: when a path is a file on one side and a folder on the other, the file is renamed to a conflict copy and both are kept.
- **Case**: on Windows, macOS and iOS, Filen files whose names differ only by case are skipped with a notice.
- **Deletions** go to the vault `.trash` or the Filen trash.
- **Downloads** are checked against Filen's hash. A mismatch on a file up to 1 MiB keeps the old file. Bigger files only get a log warning, since ones uploaded before 0.1.8 carry a wrong hash. A folder is not trashed on Filen while it still holds excluded or oversized files that exist only there.
- **Mass delete guard**: if a sync would delete more than this percent of your files (default 50), or Filen comes back empty, it stops and changes nothing.
- **Preview sync** lists what the next sync would do and lets you run it, also past the guard.
- **Exclude from Filen sync** in the file or folder right-click menu adds it to the exclusions.
- **Force sync** starts from an empty snapshot, so nothing is deleted and any difference becomes a conflict. Use it when two devices have drifted apart. The snapshot is tied to the Filen account and folder, so changing either does the same.

<details>
<summary><b>Decision table</b></summary>

| At last sync | In vault | On Filen | Result |
| --- | --- | --- | --- |
| no | yes | no | upload |
| no | no | yes | download |
| no | yes | yes | same: skip. different: conflict |
| yes | yes | no | delete locally |
| yes | no | yes | delete on Filen |
| yes | changed | unchanged | upload |
| yes | unchanged | changed | download |
| yes | changed | changed | conflict |

</details>

<details>
<summary><b>Why it lists the whole vault</b></summary>

A sync plugin cannot decide what to transfer without seeing what is there, so each sync lists every file in the vault with its path, size and modification time. Exclusions and the `.obsidian` setting are applied to that list afterwards, and file contents are only read for files being uploaded.

</details>

## Syncing the .obsidian folder

| Mode | Syncs |
| --- | --- |
| **Off** (default) | Notes only |
| **Plugins and themes** | Plugin code, enabled-plugin lists, `appearance.json`, `hotkeys.json`, `themes/`, `snippets/` |
| **Everything except window layout** | The whole folder, per-plugin settings included |

Synced settings take effect after restarting Obsidian. `workspace.json` and this plugin's own folder are never synced.

## Privacy and permissions

What the plugin touches, and why:

- **Your Filen account**: Filen has no way to give an app access to only one folder. Logging in gives full access to your drive. The plugin only reads and writes inside **Folder on Filen**, but Filen does not enforce that. If you want real isolation, use a separate Filen account just for your vault.
- **Network**: all requests go to Filen's own servers through the Filen SDK, for login, listing, transfers and live change events. Nothing else is contacted, and there is no telemetry.
- **Vault files**: each sync lists every file in the vault, see "Why it lists the whole vault" under [How it works](#how-it-works).
- **Filesystem (desktop)**: Node's `fs` is used only on files inside the vault, to stream big files to and from disk instead of holding them in memory.
- **Clipboard**: written only when you press **Copy** on the log in the sync panel. Never read.
- **base64 (`atob`/`btoa`)**: comes from the bundled Filen SDK, which uses it internally. The plugin's own code does not use it.

## Caveats

- Account keys live in each device's secret storage, not in the vault, and grant full access to your Filen drive.
- `@filen/sdk` is a work in progress; its version is pinned.
- On desktop, files stream to and from disk. On mobile they are held in memory during transfer, so use **Max file size** or exclusions for large attachments there.
- The sync state is kept per device, so syncing `.obsidian` with another tool does not mix devices up.
- Requires Obsidian **1.13.0** or later.

## Development

```bash
npm install
npm run dev     # watch build into main.js
npm run build   # typecheck and minified build
npm test        # unit tests
```

To test in a scratch vault, symlink the repo into `<vault>/.obsidian/plugins/filen-sync`.

Releases are built and signed by GitHub Actions when a tag matching `manifest.json` is pushed. Verify with:

```bash
gh attestation verify main.js -R NeDDy3z/filen-obsidian
```

If the plugin is useful to you, a [star on GitHub](https://github.com/NeDDy3z/filen-obsidian) helps others find it.

Issues and pull requests are welcome. The plugin is small on purpose, so the bar for new settings or dependencies is high.

## License

Copyright 2026 Erik Vaněk. Source in `src/` is licensed under the [Apache License, Version 2.0](http://www.apache.org/licenses/LICENSE-2.0).

The built `main.js` bundles [`@filen/sdk`](https://github.com/FilenCloudDienste/filen-sdk-ts), licensed under AGPL-3.0, so distributed builds are a combined work under AGPL-3.0. Other bundled dependencies are MIT, BSD-2-Clause, and BSD-3-Clause or GPL-2.0 (`node-forge`).
