# Filen Sync for Obsidian

Sync your vault with [Filen](https://filen.io) end-to-end encrypted cloud storage, on desktop and mobile. Talks to Filen directly through the official [SDK](https://github.com/FilenCloudDienste/filen-sdk-ts), so there is no server to run.

**Back up your vault before using this.** It is early software, and a sync plugin writes and deletes files on both sides by design. Deletions go to a trash and conflicts keep both copies, but that is no substitute for a backup.

## Install

Available in Obsidian's community plugins: open Settings, Community plugins, Browse, search for **Filen Sync**, or go straight to the [plugin page](https://obsidian.md/plugins?id=filen-sync).

## Setup

1. Optionally set **Folder on Filen** (default `Obsidian/<vault name>`).
2. Enter your Filen email, password and two-factor code, then press **Log in**. Only the derived account keys are stored, in the device keychain via Obsidian's secret storage, never the password.
3. Press **Check connection** to test a full upload, download and delete round trip.
4. Pick a direction and auto-sync triggers.
5. Sync from the ribbon icon, the status bar, or the **Sync now** command.

On another device, install, log in and point it at the same Filen folder.

## Direction

| Mode | Effect |
| --- | --- |
| Both ways (default) | Changes travel in both directions |
| Vault to Filen only | Your vault is the source of truth |
| Filen to vault only | Filen is the source of truth |
| Off | Nothing runs, including automatic triggers |

In one-way modes, a file deleted on the non-authoritative side is restored from the authoritative one. Conflicts follow the direction too, and the losing copy is kept either in Filen's version history or as `note.conflict-<timestamp>.md`.

## Auto-sync

- **After you stop typing**: once the vault has been quiet for N seconds.
- **On an interval**: every N minutes.
- **On startup**: once shortly after Obsidian opens.

## How it works

Each sync compares the vault, Filen, and a per-device snapshot of the last successful sync, which tells deletions apart from new files.

To do this it lists every file in the vault with its path, size and modification time, since a sync plugin cannot decide what to transfer without seeing what is there. Exclusions and the `.obsidian` setting are applied to that list afterwards, and file contents are only read for files being uploaded.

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

- Conflicts keep both copies: Filen's version is saved as `note.conflict-<timestamp>.md` and yours is uploaded.
- Renames and moves are detected and applied as moves when exactly one file matches by size and modification time.
- Deletions go to the vault `.trash` or the Filen trash.
- **Force sync** starts from an empty snapshot, so nothing is deleted and any difference becomes a conflict. Use it when two devices have drifted apart.

## Syncing the .obsidian folder

| Mode | Syncs |
| --- | --- |
| Off (default) | Notes only |
| Plugins and themes | Plugin code, enabled-plugin lists, `appearance.json`, `hotkeys.json`, `themes/`, `snippets/` |
| Everything except window layout | The whole folder, per-plugin settings included |

Synced settings take effect after restarting Obsidian. `workspace.json` and this plugin's own folder are never synced.

## Caveats

- Account keys live in each device's secret storage, not in the vault, and grant full access to your Filen drive.
- `@filen/sdk` is a work in progress; its version is pinned.
- Files are held in memory during transfer. Use **Max file size** or exclusions for large attachments.
- Requires Obsidian 1.13.0 or later.

## Development

```bash
npm install
npm run dev     # watch build into main.js
npm run build   # typecheck and minified build
npm test        # decision table tests
```

To test in a scratch vault, symlink the repo into `<vault>/.obsidian/plugins/filen-sync`. Releases are built and signed by GitHub Actions when a tag matching `manifest.json` is pushed; verify with `gh attestation verify main.js -R NeDDy3z/filen-obsidian`.

Issues and pull requests are welcome. The plugin is small on purpose, so the bar for new settings or dependencies is high.

## License

Copyright 2026 Erik Vaněk. Source in `src/` is licensed under the [Apache License, Version 2.0](http://www.apache.org/licenses/LICENSE-2.0).

The built `main.js` bundles [`@filen/sdk`](https://github.com/FilenCloudDienste/filen-sdk-ts), licensed under AGPL-3.0, so distributed builds are a combined work under AGPL-3.0. Other bundled dependencies are MIT, BSD-2-Clause, and BSD-3-Clause or GPL-2.0 (`node-forge`).
