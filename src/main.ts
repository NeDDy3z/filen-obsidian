import {
	Notice,
	normalizePath,
	Platform,
	Plugin,
	PluginSettingTab,
	TFile,
	TFolder,
	type App,
	type ButtonComponent,
	type Setting,
	type SettingDefinitionItem,
	type TAbstractFile,
} from "obsidian";
import type { FilenSDKConfig, SocketEvent } from "@filen/sdk";
import { FilenRemote, sha512Hex, UPLOAD_CHUNK_SIZE, type FileVersion } from "./filen.ts";
import { LocalVault } from "./local.ts";
import { ConflictModal, PANEL_VIEW, PreviewModal, SyncPanelView, VersionsModal } from "./ui.ts";
import {
	applyDirection,
	caseClashes,
	collapseFolderMoves,
	conflictOriginal,
	conflictPath,
	decodeSnapshot,
	detectMoves,
	encodeSnapshot,
	makeConfigFilter,
	makeExcluder,
	MTIME_TOLERANCE,
	plan,
	tooManyDeletes,
	type Action,
	type ConfigSyncMode,
	type Entry,
	type SyncDirection,
} from "./sync.ts";

export interface SyncOptions {
	ignoreSnapshot?: boolean;
	preview?: boolean;
	allowMassDelete?: boolean;
}

interface FilenSyncSettings {
	credentials: FilenSDKConfig | null;
	accountEmail: string;
	remoteRoot: string;
	direction: SyncDirection;
	intervalMinutes: number;
	idleSeconds: number;
	configSync: ConfigSyncMode;
	syncOnStartup: boolean;
	excludes: string;
	maxFileMB: number;
	massDeletePercent: number;
	liveRemote: boolean;
	/** Not secret itself: names this vault's entry in the OS keychain. */
	secretId: string;
}

const DEFAULT_SETTINGS: FilenSyncSettings = {
	credentials: null,
	accountEmail: "",
	remoteRoot: "",
	direction: "both",
	intervalMinutes: 0,
	idleSeconds: 0,
	configSync: "off",
	syncOnStartup: true,
	excludes: "",
	maxFileMB: 0,
	massDeletePercent: 50,
	liveRemote: true,
	secretId: "",
};

const TRANSFER_CONCURRENCY = 4;
const LOG_LINES = 500;
const REMOTE_DEBOUNCE_MS = 5_000;
const CASE_INSENSITIVE = Platform.isWin || Platform.isMacOS || Platform.isIosApp;

/** Actions that change the vault, as opposed to Filen. */
const LOCAL_WRITES: Action["type"][] = ["download", "mkdirLocal", "conflict", "delLocal", "moveLocal"];

type CredentialKind = "email" | "password" | "code";

/**
 * Password managers append newlines and authenticator apps display `123 456`. Spaces go
 * everywhere except passwords, where they can be part of the secret.
 */
function normalizeCredential(kind: CredentialKind, raw: string): string {
	return kind === "password" ? raw.replace(/[\r\n]+/g, "") : raw.replace(/\s+/g, "");
}

async function pool<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
	let next = 0;
	await Promise.all(
		Array.from({ length: Math.min(limit, items.length) }, async () => {
			while (next < items.length) await fn(items[next++]);
		}),
	);
}

export default class FilenSyncPlugin extends Plugin {
	settings: FilenSyncSettings = DEFAULT_SETTINGS;
	state = { status: "idle", lastSync: 0, lastSummary: "", quota: null as { used: number; max: number } | null };
	logLines: string[] = [];
	syncing = false;
	private listeners = new Set<() => void>();
	private status: HTMLElement | null = null;
	private abort: AbortController | null = null;
	private cachedRemote: { key: string; remote: FilenRemote } | null = null;
	private listening: FilenRemote | null = null;
	/** Socket events that arrive mid-sync, judged once the sync knows which uuids it made itself. */
	private pendingEvents: SocketEvent[] = [];
	private remoteTimeout: number | null = null;
	private deviceId = "";
	private startupTimeout: number | null = null;
	private idleTimeout: number | null = null;
	private interval: number | null = null;
	private rerunRequested = false;
	/** Paths this sync wrote, so its own vault events do not look like your edits. */
	private writtenByUs = new Set<string>();

	async onload(): Promise<void> {
		const saved = (await this.loadData()) as (Partial<FilenSyncSettings> & { syncConfigDir?: boolean }) | null;
		this.settings = { ...DEFAULT_SETTINGS, ...saved };
		if (!saved?.configSync && saved?.syncConfigDir) this.settings.configSync = "all";
		if (!this.settings.remoteRoot) this.settings.remoteRoot = `Obsidian/${this.app.vault.getName()}`;
		if (!this.settings.secretId) this.settings.secretId = `filen-sync-${crypto.randomUUID()}`;
		const secret = this.app.secretStorage.getSecret(this.settings.secretId);
		this.settings.credentials = saved?.credentials ?? (secret ? (JSON.parse(secret) as FilenSDKConfig) : null);
		// Versions up to 0.1.7 kept the keys in data.json. Saving moves them to the keychain.
		if (saved?.credentials) await this.saveSettings();
		// Per device and never in the vault, so no file sync tool can make two devices share one snapshot.
		this.deviceId = (this.app.loadLocalStorage("filen-sync-device") as string | null) ?? crypto.randomUUID();
		this.app.saveLocalStorage("filen-sync-device", this.deviceId);
		this.logLines = (await new LocalVault(this.app, this.app.vault.configDir, this.stateDir).readText(this.logPath))
			.split("\n")
			.filter(Boolean);

		// Status bar items are desktop only, so mobile leans on notices instead.
		if (!Platform.isMobile) {
			this.status = this.addStatusBarItem();
			this.status.addClass("mod-clickable");
			this.status.setAttribute("aria-label", "Sync with Filen");
			this.registerDomEvent(this.status, "click", () => void this.sync());
			this.setStatus("idle");
		}

		this.addRibbonIcon("refresh-cw", "Sync with Filen", () => void this.sync());
		this.addCommand({ id: "sync-now", name: "Sync now", callback: () => void this.sync() });
		this.addCommand({
			id: "force-sync",
			name: "Force sync, ignoring the last sync state",
			callback: () => void this.sync(false, { ignoreSnapshot: true }),
		});
		this.addCommand({ id: "preview-sync", name: "Preview sync", callback: () => void this.sync(true, { preview: true }) });
		this.addCommand({ id: "cancel-sync", name: "Cancel sync", callback: () => this.cancel() });
		this.addCommand({ id: "open-panel", name: "Open sync panel", callback: () => void this.openPanel() });
		this.addCommand({
			id: "resolve-conflicts",
			name: "Resolve conflicts",
			callback: () => new ConflictModal(this.app, this).open(),
		});
		this.addSettingTab(new FilenSyncSettingTab(this.app, this));
		this.registerView(PANEL_VIEW, (leaf) => new SyncPanelView(leaf, this));

		this.registerEvent(
			this.app.workspace.on("file-menu", (menu, file) => {
				if (file instanceof TFile) {
					menu.addItem((item) =>
						item
							.setTitle("Filen version history")
							.setIcon("history")
							.onClick(() => new VersionsModal(this.app, this, file).open()),
					);
				}
				menu.addItem((item) =>
					item
						.setTitle("Exclude from Filen sync")
						.setIcon("cloud-off")
						.onClick(async () => {
							const lines = file instanceof TFolder ? [file.path, `${file.path}/**`] : [file.path];
							this.settings.excludes = [this.settings.excludes.trimEnd(), ...lines].filter(Boolean).join("\n");
							await this.saveSettings();
							new Notice(`Filen: excluded ${file.path}`);
						}),
				);
			}),
		);

		// Registered unconditionally and read live, so changing the timing in settings takes
		// effect on the next keystroke rather than on the next reload.
		// Consumes one event per path this sync wrote, rather than ignoring everything while a
		// sync runs, so an edit made mid-sync still schedules the next one.
		const onChange = (file: TAbstractFile) => {
			if (this.writtenByUs.delete(file.path)) return;
			this.scheduleIdleSync();
		};
		this.registerEvent(this.app.vault.on("modify", onChange));
		this.registerEvent(this.app.vault.on("create", onChange));
		this.registerEvent(this.app.vault.on("delete", onChange));
		this.registerEvent(this.app.vault.on("rename", onChange));
		this.applyInterval();

		if (this.settings.direction === "none") return;

		if (this.settings.syncOnStartup) {
			this.app.workspace.onLayoutReady(() => {
				this.startupTimeout = window.setTimeout(() => void this.sync(true), 5_000);
			});
		}
	}

	onunload(): void {
		if (this.startupTimeout !== null) window.clearTimeout(this.startupTimeout);
		if (this.idleTimeout !== null) window.clearTimeout(this.idleTimeout);
		if (this.interval !== null) window.clearInterval(this.interval);
		if (this.remoteTimeout !== null) window.clearTimeout(this.remoteTimeout);
		this.cancel();
		this.stopListening();
	}

	subscribe(fn: () => void): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}

	private changed(): void {
		for (const fn of this.listeners) fn();
	}

	log(level: "info" | "warn" | "error", message: string): void {
		this.logLines.push(`${new Date().toLocaleString()} ${level} ${message}`);
		if (this.logLines.length > LOG_LINES) this.logLines.splice(0, this.logLines.length - LOG_LINES);
		this.changed();
	}

	async clearLog(): Promise<void> {
		this.logLines = [];
		this.changed();
		await new LocalVault(this.app, this.app.vault.configDir, this.stateDir).writeText(this.logPath, "");
	}

	cancel(): void {
		if (!this.abort || this.abort.signal.aborted) return;
		this.abort.abort();
		this.log("warn", "Sync cancelled, stopping after the transfers in flight.");
	}

	conflictCopies(): TFile[] {
		return this.app.vault.getFiles().filter((f) => conflictOriginal(f.path) !== null);
	}

	async openPanel(): Promise<void> {
		const leaf = this.app.workspace.getLeavesOfType(PANEL_VIEW)[0] ?? this.app.workspace.getRightLeaf(false);
		if (!leaf) return;
		await leaf.setViewState({ type: PANEL_VIEW, active: true });
		await this.app.workspace.revealLeaf(leaf);
	}

	/** One listing of the synced folder is needed to find a file's uuid. A running sync already has one. */
	private async listedRemote(path: string): Promise<FilenRemote> {
		const remote = this.remote();
		if (remote.has(path)) return remote;
		if (this.syncing) throw new Error("A sync is running, try again when it is done.");
		await remote.connect(this.settings.remoteRoot);
		await remote.walk();
		return remote;
	}

	async fileVersions(path: string): Promise<FileVersion[]> {
		return await (await this.listedRemote(path)).versions(path);
	}

	async readVersion(path: string, uuid: string): Promise<ArrayBuffer> {
		return await (await this.listedRemote(path)).readVersion(path, uuid);
	}

	async restoreVersion(path: string, uuid: string): Promise<void> {
		await (await this.listedRemote(path)).restoreVersion(path, uuid);
	}

	/** Live events from Filen, so a change made elsewhere arrives without waiting for the interval. */
	private listenRemote(remote: FilenRemote): void {
		if (!this.settings.liveRemote || this.settings.direction === "none" || this.listening === remote) return;
		this.stopListening();
		this.listening = remote;
		remote.listen((event) => {
			if (this.listening !== remote) return;
			if (this.syncing) this.pendingEvents.push(event);
			else if (remote.isForeign(event)) this.scheduleRemoteSync();
		});
	}

	private scheduleRemoteSync(): void {
		if (this.remoteTimeout !== null) window.clearTimeout(this.remoteTimeout);
		this.remoteTimeout = window.setTimeout(() => {
			this.remoteTimeout = null;
			this.log("info", "Change on Filen noticed.");
			void this.sync(true);
		}, REMOTE_DEBOUNCE_MS);
	}

	private stopListening(): void {
		if (!this.listening) return;
		this.listening.unlisten();
		this.listening = null;
	}

	/** Restarted on every edit, so it fires once the whole vault has been quiet long enough. */
	private scheduleIdleSync(): void {
		if (this.idleTimeout !== null) window.clearTimeout(this.idleTimeout);
		this.idleTimeout = null;
		if (this.settings.idleSeconds <= 0 || this.settings.direction === "none") return;
		this.idleTimeout = window.setTimeout(() => {
			this.idleTimeout = null;
			void this.sync(true);
		}, this.settings.idleSeconds * 1000);
	}

	private applyInterval(): void {
		if (this.interval !== null) window.clearInterval(this.interval);
		this.interval = null;
		if (this.settings.intervalMinutes <= 0 || this.settings.direction === "none") return;
		this.interval = window.setInterval(() => void this.sync(true), this.settings.intervalMinutes * 60_000);
	}

	async saveSettings(): Promise<void> {
		const { credentials, ...rest } = this.settings;
		this.app.secretStorage.setSecret(this.settings.secretId, credentials ? JSON.stringify(credentials) : "");
		await this.saveData(rest);
		this.applyInterval();
		const stale = this.cachedRemote && this.cachedRemote.key !== this.remoteKey();
		if (stale || !this.settings.liveRemote || this.settings.direction === "none") this.stopListening();
		if (stale) this.cachedRemote = null;
	}

	private remoteKey(): string {
		return `${this.settings.credentials?.apiKey}:${this.settings.remoteRoot}`;
	}

	/** Kept between syncs: the socket and the version history both need the last listing. */
	remote(): FilenRemote {
		if (!this.settings.credentials) throw new Error("Log in to Filen in the plugin settings first.");
		const key = this.remoteKey();
		if (this.cachedRemote?.key !== key) {
			this.stopListening();
			this.cachedRemote = { key, remote: new FilenRemote(this.settings.credentials) };
		}
		return this.cachedRemote.remote;
	}

	private get stateDir(): string {
		return normalizePath(`${this.app.vault.configDir}/plugins/${this.manifest.id}`);
	}

	private get logPath(): string {
		return normalizePath(`${this.stateDir}/sync-${this.deviceId}.log`);
	}

	private setStatus(text: string): void {
		this.status?.setText(`Filen: ${text}`);
		this.state.status = text;
		this.changed();
	}

	async sync(quiet = false, opts: SyncOptions = {}): Promise<void> {
		if (this.settings.direction === "none") {
			if (!quiet) new Notice("Filen: sync direction is set to off.");
			return;
		}
		if (this.syncing) {
			// Run once more afterwards instead of dropping the request.
			this.rerunRequested = true;
			if (!quiet) new Notice("Filen sync is already running, it will run again after.");
			return;
		}
		if (!this.settings.credentials) {
			if (!quiet) new Notice("Filen: log in from the plugin settings first.");
			return;
		}

		this.syncing = true;
		const abort = new AbortController();
		this.abort = abort;
		this.setStatus(opts.preview ? "previewing" : opts.ignoreSnapshot ? "force syncing" : "syncing");
		if (!opts.preview) this.log("info", opts.ignoreSnapshot ? "Force sync started." : "Sync started.");
		try {
			const summary = await this.runSync(opts, abort.signal);
			this.setStatus(summary.status);
			if (!opts.preview) {
				this.state.lastSync = Date.now();
				this.state.lastSummary = summary.message;
				this.log("info", `Sync done: ${summary.message}.`);
				void this.refreshQuota();
				this.listenRemote(this.remote());
			}
			if (!quiet || summary.notify) new Notice(`Filen sync: ${summary.message}`);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			this.log("error", `Sync failed: ${message}`);
			this.setStatus("error");
			new Notice(`Filen sync failed: ${message}`);
		} finally {
			this.syncing = false;
			this.abort = null;
			const listening = this.listening;
			if (listening && this.pendingEvents.some((e) => listening.isForeign(e))) this.scheduleRemoteSync();
			this.pendingEvents = [];
			this.changed();
			await new LocalVault(this.app, this.app.vault.configDir, this.stateDir)
				.writeText(this.logPath, this.logLines.join("\n"))
				.catch(() => undefined);
		}
		if (abort.signal.aborted) {
			this.rerunRequested = false;
			return;
		}
		if (this.rerunRequested) {
			this.rerunRequested = false;
			await this.sync(true);
		}
	}

	private async refreshQuota(): Promise<void> {
		try {
			this.state.quota = await this.remote().quota();
			this.changed();
		} catch {
			// The quota is a nice-to-have. A failed lookup must not look like a failed sync.
		}
	}

	private async runSync(
		opts: SyncOptions,
		signal: AbortSignal,
	): Promise<{ status: string; message: string; notify: boolean }> {
		const local = new LocalVault(this.app, this.app.vault.configDir, this.stateDir);
		const remote = this.remote();
		await remote.connect(this.settings.remoteRoot);

		const snapshotPath = normalizePath(`${this.stateDir}/snapshot-${this.deviceId}.json`);
		// An empty snapshot makes every difference look like a create, so no delete branch can
		// fire. That is what makes a force sync safe to reach for.
		const root = `${this.settings.credentials?.userId}:${this.settings.remoteRoot}`;
		// Falls back to the shared file versions up to 0.1.8 wrote, so upgrading is not a first sync.
		const stored =
			(await local.readJson(snapshotPath)) ?? (await local.readJson(normalizePath(`${this.stateDir}/snapshot.json`)));
		const snapshot = opts.ignoreSnapshot ? {} : decodeSnapshot(stored, root);

		const excluded = makeExcluder(this.settings.excludes.split("\n"));
		const configFilter = makeConfigFilter(this.settings.configSync, this.app.vault.configDir);

		const [localAll, remoteAll] = await Promise.all([
			local.walk(this.settings.configSync !== "off"),
			remote.walk(),
		]);
		// Dropped from both sides when either copy is too big. Dropping only the big copy would
		// read as a delete and trash the other one.
		const maxBytes = this.settings.maxFileMB * 1024 * 1024;
		const oversized = new Set(
			maxBytes > 0 ? [...localAll, ...remoteAll].filter((e) => e.size > maxBytes).map((e) => e.path) : [],
		);
		// Two Filen files that differ only by case would overwrite each other on this disk.
		const clashing = CASE_INSENSITIVE ? caseClashes(remoteAll.map((e) => e.path)) : new Set<string>();
		if (clashing.size > 0) {
			const list = [...clashing].join(", ");
			this.log("warn", `Skipped Filen paths that differ only by case: ${list}`);
			new Notice(`Filen sync skipped ${clashing.size} path(s) on Filen that differ only by case. Rename one of each.`);
		}
		const keep = (e: Entry) =>
			!excluded(e.path) && !oversized.has(e.path) && !clashing.has(e.path) && configFilter(e);
		// An empty vault listing against a non-empty snapshot means the index was not ready, not
		// that you deleted everything. Reading it literally would trash the whole Filen folder.
		if (localAll.length === 0 && Object.keys(snapshot).length > 0) {
			throw new Error("The vault listing came back empty, so nothing was changed. Try again in a moment.");
		}
		const direction = this.settings.direction;
		if (remoteAll.length === 0 && Object.keys(snapshot).length > 0 && direction !== "push") {
			throw new Error(
				"The Filen folder came back empty, so nothing was changed. Use Force sync if you emptied it on purpose.",
			);
		}

		const localBy = new Map(localAll.filter(keep).map((e) => [e.path, e]));
		const remoteBy = new Map(remoteAll.filter(keep).map((e) => [e.path, e]));
		const localKept = [...localBy.values()];
		const remoteKept = [...remoteBy.values()];
		const actions = collapseFolderMoves(
			detectMoves(applyDirection(plan(localKept, remoteKept, snapshot), direction), localKept, remoteKept, snapshot),
		);

		if (opts.preview) {
			new PreviewModal(this.app, actions, () => void this.sync(false, { ...opts, preview: false, allowMassDelete: true })).open();
			return { status: "idle", message: "", notify: false };
		}
		const deletes = opts.allowMassDelete ? null : tooManyDeletes(actions, snapshot, this.settings.massDeletePercent);
		if (deletes !== null) {
			throw new Error(`${deletes} files would be deleted, so nothing was changed. Run "Preview sync" to review, then run it from there.`);
		}
		this.writtenByUs.clear();

		const errors: string[] = [];
		let skipped = 0;
		let conflicts = 0;
		let done = 0;
		let configWrites = 0;

		const record = (path: string, e: Entry) => {
			snapshot[path] = { mtime: e.mtime, size: e.size, isDir: e.isDir };
		};
		// A folder move carries every snapshot entry inside it along.
		// Files over one chunk uploaded before 0.1.8 carry a wrong hash on Filen, so only single-chunk files can be rejected.
		const verify = (path: string, size: number) => (hash: string) => {
			const expected = remote.hash(path);
			if (!expected || hash === expected) return;
			if (size <= UPLOAD_CHUNK_SIZE) throw new Error("download does not match its hash on Filen, kept the old file");
			this.log("warn", `${path}: hash differs from Filen's, likely uploaded before 0.1.8. Kept the download.`);
		};
		const rekey = (from: string, to: string) => {
			for (const key of Object.keys(snapshot)) {
				if (key !== from && !key.startsWith(`${from}/`)) continue;
				snapshot[to + key.slice(from.length)] = snapshot[key];
				delete snapshot[key];
			}
		};

		const apply = async (a: Action): Promise<void> => {
			switch (a.type) {
				case "mkdirRemote":
					await remote.mkdir(a.path);
					record(a.path, localBy.get(a.path)!);
					break;
				case "mkdirLocal":
					await local.mkdir(a.path);
					this.writtenByUs.add(a.path);
					record(a.path, remoteBy.get(a.path)!);
					break;
				case "upload": {
					const e = localBy.get(a.path)!;
					await remote.write(a.path, await local.blob(a.path), e.mtime, signal);
					record(a.path, e);
					break;
				}
				case "download": {
					const e = remoteBy.get(a.path)!;
					this.writtenByUs.add(a.path);
					try {
						await local.writeStream(a.path, remote.stream(a.path, signal), e.mtime, verify(a.path, e.size));
						record(a.path, e);
					} catch (err) {
						// Filen's content is broken but its hash names the local file, so the local copy is the good one.
						const l = localBy.get(a.path);
						const expected = remote.hash(a.path);
						if (!l || !expected || (await sha512Hex(await local.blob(a.path))) !== expected) throw err;
						await remote.write(a.path, await local.blob(a.path), l.mtime, signal);
						record(a.path, l);
						this.log("warn", `${a.path}: the copy on Filen was broken, uploaded the local file over it.`);
					}
					break;
				}
				case "conflict": {
					// Both copies survive. Merging is how sync plugins lose people's notes.
					const l = localBy.get(a.path)!;
					const r = remoteBy.get(a.path)!;
					const remoteHash = l.size === r.size ? remote.hash(a.path) : undefined;
					if (remoteHash && (await sha512Hex(await local.blob(a.path))) === remoteHash) {
						// Same content, only the mtimes differ. One mtime in the snapshot has to fit both sides.
						this.writtenByUs.add(a.path);
						await local.setMtime(a.path, r.mtime);
						record(a.path, r);
						break;
					}
					const copy = normalizePath(conflictPath(a.path, new Date()));
					this.writtenByUs.add(copy);
					if (direction === "pull") {
						// Filen wins, but your version is kept beside it rather than overwritten.
						await local.writeStream(copy, (await local.blob(a.path)).stream(), l.mtime);
						this.writtenByUs.add(a.path);
						await local.writeStream(a.path, remote.stream(a.path, signal), r.mtime, verify(a.path, r.size));
						record(a.path, r);
					} else {
						await local.writeStream(copy, remote.stream(a.path, signal), r.mtime, verify(a.path, r.size));
						await remote.write(a.path, await local.blob(a.path), l.mtime, signal);
						record(a.path, l);
					}
					this.log("warn", `Conflict on ${a.path}, the other version is kept as ${copy}.`);
					conflicts++;
					break;
				}
				case "delLocal":
					await local.trash(a.path, a.isDir);
					this.writtenByUs.add(a.path);
					delete snapshot[a.path];
					break;
				case "delRemote":
					// Trashing the folder would take excluded or oversized files that live only on Filen with it.
					if (!a.isDir || !remoteAll.some((e) => e.path.startsWith(`${a.path}/`) && !remoteBy.has(e.path))) {
						await remote.trash(a.path, a.isDir);
					}
					delete snapshot[a.path];
					break;
				case "moveRemote":
					await remote.move(a.from, a.path);
					rekey(a.from, a.path);
					break;
				case "moveLocal":
					this.writtenByUs.add(a.path);
					await local.move(a.from, a.path);
					rekey(a.from, a.path);
					break;
				case "typeClash": {
					// The file steps aside under a conflict name on its own side, so the folder and the
					// file both sync on the next pass and neither is lost.
					const copy = normalizePath(conflictPath(a.path, new Date()));
					if (!localBy.get(a.path)!.isDir) {
						this.writtenByUs.add(copy);
						await local.move(a.path, copy);
					} else await remote.move(a.path, copy);
					delete snapshot[a.path];
					this.rerunRequested = true;
					this.log("warn", `${a.path} was a file on one side and a folder on the other, the file is now ${copy}.`);
					break;
				}
				case "forget":
					delete snapshot[a.path];
					return;
			}
			done++;
		};

		const configDir = this.app.vault.configDir;
		const guarded = async (a: Action): Promise<void> => {
			if (signal.aborted) {
				skipped++;
				return;
			}
			const label = `${a.type} ${"from" in a ? `${a.from} -> ` : ""}${a.path}`;
			try {
				await apply(a);
				if (a.type !== "forget") this.log("info", label);
				if (LOCAL_WRITES.includes(a.type) && a.path.startsWith(`${configDir}/`)) configWrites++;
			} catch (err) {
				// One unreadable file must not stop the rest of the vault.
				const message = err instanceof Error ? err.message : String(err);
				errors.push(`${label}: ${message}`);
				if (!signal.aborted) this.log("error", `${label}: ${message}`);
			}
		};

		const group = (...types: Action["type"][]) => actions.filter((a) => types.includes(a.type));
		for (const a of group("mkdirRemote", "mkdirLocal")) await guarded(a);
		for (const a of group("moveRemote", "moveLocal")) await guarded(a);
		const transfers = group("upload", "download", "conflict");
		let n = 0;
		await pool(transfers, TRANSFER_CONCURRENCY, async (a) => {
			this.setStatus(`syncing ${++n}/${transfers.length}`);
			await guarded(a);
		});
		for (const a of group("delLocal", "delRemote")) await guarded(a);
		for (const a of group("typeClash", "forget")) await guarded(a);

		// Anything already identical on both sides also belongs in the snapshot, or deleting it
		// on one device later looks like a create on the other and it comes back.
		for (const [path, l] of localBy) {
			const r = remoteBy.get(path);
			if (!r || l.isDir !== r.isDir || snapshot[path]) continue;
			if (l.isDir || (l.size === r.size && Math.abs(l.mtime - r.mtime) <= MTIME_TOLERANCE)) record(path, l);
		}

		await local.writeJson(snapshotPath, encodeSnapshot(snapshot, root));

		if (configWrites > 0) {
			// Obsidian reads the enabled-plugin lists and the theme once, at startup, and keeps
			// them in memory. Downloading them changes nothing until it starts again.
			new Notice(
				`Filen sync updated ${configWrites} settings file(s). Reload Obsidian to enable the synced plugins and theme.`,
				15_000,
			);
		}
		const parts = [`${done} change(s)`];
		if (conflicts > 0) parts.push(`${conflicts} conflict(s) kept as copies, resolve them from the sync panel`);
		if (errors.length > 0 && !signal.aborted) parts.push(`${errors.length} failed, see the sync panel log`);
		if (signal.aborted) parts.push(`cancelled, ${skipped} left for next time`);
		if (opts.ignoreSnapshot) parts.unshift("forced");
		if (direction !== "both") parts.unshift(direction === "push" ? "vault to Filen" : "Filen to vault");
		return {
			status: signal.aborted ? "cancelled" : errors.length > 0 ? `${errors.length} failed` : `synced ${done}`,
			message: actions.length === 0 ? "already up to date" : parts.join(", "),
			// Without a status bar, a quiet sync would leave no trace at all on mobile.
			notify: conflicts > 0 || errors.length > 0 || (Platform.isMobile && done > 0),
		};
	}
}

class FilenSyncSettingTab extends PluginSettingTab {
	private readonly plugin: FilenSyncPlugin;
	private email = "";
	private password = "";
	private twoFactor = "";

	constructor(app: App, plugin: FilenSyncPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	/** Credentials being typed are transient, so they never reach plugin.settings. */
	getControlValue(key: string): unknown {
		if (key === "email") return this.email;
		if (key === "twoFactor") return this.twoFactor;
		return (this.plugin.settings as unknown as Record<string, unknown>)[key];
	}

	async setControlValue(key: string, value: unknown): Promise<void> {
		if (key === "email") {
			this.email = normalizeCredential("email", String(value));
			return;
		}
		if (key === "twoFactor") {
			this.twoFactor = normalizeCredential("code", String(value));
			return;
		}
		const stored = key === "remoteRoot" ? String(value).replace(/^\/+|\/+$/g, "") : value;
		(this.plugin.settings as unknown as Record<string, unknown>)[key] = stored;
		await this.plugin.saveSettings();
	}

	/**
	 * Mobile keyboards otherwise autocapitalise and autocorrect credentials into garbage, and
	 * the declarative text control cannot mask a password, so these stay hand-rendered.
	 */
	private credentialField(setting: Setting, kind: CredentialKind, placeholder?: string): void {
		setting.addText((t) => {
			if (placeholder) t.setPlaceholder(placeholder);
			if (kind === "password") t.inputEl.type = "password";
			// Attributes, not properties: the autocapitalize property reflects "off" back as "none".
			t.inputEl.setAttribute("autocapitalize", "off");
			t.inputEl.setAttribute("autocorrect", "off");
			t.inputEl.setAttribute("autocomplete", "off");
			t.inputEl.setAttribute("spellcheck", "false");
			// Fires for pasted text too, so a pasted value is cleaned up the same way.
			t.onChange((v) => {
				const clean = normalizeCredential(kind, v);
				if (kind === "email") this.email = clean;
				else if (kind === "password") this.password = clean;
				else this.twoFactor = clean;
			});
		});
	}

	private async logIn(button: ButtonComponent): Promise<void> {
		button.setDisabled(true).setButtonText("Logging in");
		try {
			this.plugin.settings.credentials = await FilenRemote.login(this.email, this.password, this.twoFactor);
			this.password = "";
			this.twoFactor = "";
			this.plugin.settings.accountEmail = await this.plugin.remote().accountEmail();
			await this.plugin.saveSettings();
			new Notice(`Filen: logged in as ${this.plugin.settings.accountEmail}`);
			this.update();
		} catch (err) {
			console.error("[filen-sync]", err);
			new Notice(`Filen login failed: ${err instanceof Error ? err.message : String(err)}`);
			button.setDisabled(false).setButtonText("Log in");
		}
	}

	private async checkConnection(button: ButtonComponent): Promise<void> {
		button.setDisabled(true).setButtonText("Checking");
		try {
			const remote = this.plugin.remote();
			await remote.connect(this.plugin.settings.remoteRoot);
			await remote.checkConnection();
			new Notice("Filen: connection works.");
		} catch (err) {
			console.error("[filen-sync]", err);
			new Notice(`Filen check failed: ${err instanceof Error ? err.message : String(err)}`);
		} finally {
			button.setDisabled(false).setButtonText("Run check");
		}
	}

	getSettingDefinitions(): SettingDefinitionItem[] {
		const loggedIn = () => this.plugin.settings.credentials !== null;
		const loggedOut = () => this.plugin.settings.credentials === null;

		return [
			{
				type: "group",
				heading: "Account",
				items: [
					{
						name: "Logged in",
						desc: this.plugin.settings.accountEmail || "Account connected.",
						visible: loggedIn,
						render: (setting) => {
							setting.addButton((b) =>
								b.setButtonText("Log out").onClick(async () => {
									this.plugin.settings.credentials = null;
									this.plugin.settings.accountEmail = "";
									await this.plugin.saveSettings();
									this.update();
								}),
							);
						},
					},
					{
						name: "Check connection",
						desc: "Uploads, downloads, compares and deletes a small test file.",
						visible: loggedIn,
						render: (setting) => {
							setting.addButton((b) => b.setButtonText("Run check").onClick(() => this.checkConnection(b)));
						},
					},
					{
						name: "Email",
						visible: loggedOut,
						render: (setting) => this.credentialField(setting, "email", "you@example.com"),
					},
					{
						name: "Password",
						visible: loggedOut,
						render: (setting) => this.credentialField(setting, "password"),
					},
					{
						name: "Two-factor code",
						desc: "Leave empty if two-factor is off. A recovery key works here too.",
						visible: loggedOut,
						render: (setting) => this.credentialField(setting, "code"),
					},
					{
						name: "Log in",
						desc: "Only the derived account keys are stored, in this device's keychain. The password is never saved.",
						visible: loggedOut,
						render: (setting) => {
							setting.addButton((b) => b.setButtonText("Log in").setCta().onClick(() => this.logIn(b)));
						},
					},
				],
			},
			{
				type: "group",
				heading: "Sync",
				items: [
					{
						name: "Folder on Filen",
						desc: "Path inside your Filen drive. Created if it does not exist.",
						control: { type: "text", key: "remoteRoot", placeholder: "Obsidian/My vault" },
					},
					{
						name: "Direction",
						desc: "One-way modes treat one side as the source of truth: anything the other side deleted comes back on the next sync.",
						control: {
							type: "dropdown",
							key: "direction",
							options: {
								both: "Both ways",
								push: "Vault to Filen only",
								pull: "Filen to vault only",
								none: "Off, do not sync",
							},
						},
					},
					{
						name: "Sync after you stop typing",
						desc: "Seconds of no edits before syncing. 0 turns it off. Waits for the whole vault to go quiet, so it runs once after a writing session rather than once per keystroke.",
						control: { type: "number", key: "idleSeconds", min: 0, step: 1, defaultValue: 0 },
					},
					{
						name: "Auto-sync interval",
						desc: "Minutes between automatic syncs. 0 turns it off.",
						control: { type: "number", key: "intervalMinutes", min: 0, step: 1, defaultValue: 0 },
					},
					{
						name: "Sync on startup",
						desc: "Runs one sync shortly after Obsidian opens, so you begin on the newest version of your notes.",
						control: { type: "toggle", key: "syncOnStartup", defaultValue: true },
					},
					{
						name: `Sync the ${this.app.vault.configDir} folder`,
						desc: "Window layout is never synced in any mode, since Obsidian rewrites it constantly and devices would fight over it.",
						control: {
							type: "dropdown",
							key: "configSync",
							options: {
								off: "Off, notes only",
								plugins: "Plugins and themes",
								all: "Everything except window layout",
							},
						},
					},
					{
						name: "Exclude",
						desc: "One glob per line, matched against vault paths. * stops at /, ** does not.",
						control: { type: "textarea", key: "excludes", placeholder: "*.pdf\nattachments/**", rows: 4 },
					},
					{
						name: "Max file size",
						desc: "Megabytes. Bigger files are skipped on both sides, never deleted. 0 turns it off. On mobile, files are held in memory while they transfer, so this keeps large videos from running it out of memory. Desktop streams them from and to disk.",
						control: { type: "number", key: "maxFileMB", min: 0, step: 1, defaultValue: 0 },
					},
					{
						name: "Sync when Filen changes",
						desc: "Listens for changes made on other devices or the Filen app and syncs a few seconds later.",
						control: { type: "toggle", key: "liveRemote", defaultValue: true },
					},
					{
						name: "Mass delete guard",
						desc: "Percent of synced files that may be deleted in one sync. More than that, and the sync stops until you confirm it from Preview sync. 0 turns it off.",
						control: { type: "number", key: "massDeletePercent", min: 0, max: 100, step: 5, defaultValue: 50 },
					},
					{
						name: "Sync log",
						desc: "Shown in the sync panel. Keeps the last 500 lines.",
						render: (setting) => {
							setting
								.addButton((b) => b.setButtonText("Open").onClick(() => void this.plugin.openPanel()))
								.addButton((b) =>
									b.setButtonText("Clear").onClick(async () => {
										await this.plugin.clearLog();
										new Notice("Filen sync log cleared.");
									}),
								);
						},
					},
					{
						name: "Conflicts",
						desc: "Lists conflict copies so you can keep one version or compare them.",
						render: (setting) => {
							setting.addButton((b) =>
								b.setButtonText("Resolve").onClick(() => new ConflictModal(this.app, this.plugin).open()),
							);
						},
					},
					{
						name: "Force sync",
						desc: "Reconciles as if this device had never synced. Nothing is deleted on either side. Files that differ are kept as both copies.",
						render: (setting) => {
							setting.addButton((b) =>
								b.setButtonText("Force sync now").onClick(async () => {
									b.setDisabled(true).setButtonText("Syncing");
									try {
										await this.plugin.sync(false, { ignoreSnapshot: true });
									} finally {
										b.setDisabled(false).setButtonText("Force sync now");
									}
								}),
							);
						},
					},
				],
			},
		];
	}
}
