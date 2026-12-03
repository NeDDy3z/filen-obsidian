import { FileSystemAdapter, normalizePath, TFile, TFolder, type App, type DataAdapter } from "obsidian";
import { sha512 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import type { Entry } from "./sync.ts";

interface NodeFs {
	promises: {
		open(path: string, flags: string): Promise<{ write(data: Uint8Array): Promise<unknown>; close(): Promise<void> }>;
		rename(from: string, to: string): Promise<void>;
		utimes(path: string, atime: number, mtime: number): Promise<void>;
		rm(path: string, opts: { force: boolean }): Promise<void>;
	};
}

/** Desktop only. Bundled `fs` is stubbed out for the browser build, so Electron's own is loaded at runtime. */
const nodeFs = (): NodeFs => (window as unknown as { require(id: string): NodeFs }).require("fs");

/**
 * The vault side.
 *
 * Reads the file list from Obsidian's own index rather than walking the adapter. Adapter.list()
 * hands back NFC paths but stats an unresolved NFC-directory plus the raw on-disk name, so on
 * Linux it throws ENOENT for anything inside a folder whose real name is decomposed (NFD).
 * The index is immune, keeps its own NFC-to-real-name mapping that every other adapter call
 * resolves through, and already carries mtime and size.
 */
export class LocalVault {
	private readonly app: App;
	private readonly fs: DataAdapter;
	private readonly configDir: string;
	private readonly stateDir: string;

	constructor(app: App, configDir: string, stateDir: string) {
		this.app = app;
		this.fs = app.vault.adapter;
		this.configDir = configDir;
		this.stateDir = stateDir;
	}

	async walk(includeConfigDir: boolean): Promise<Entry[]> {
		const out: Entry[] = [];
		for (const f of this.app.vault.getAllLoadedFiles()) {
			if (f.path === "/" || f.path === "") continue;
			if (f instanceof TFolder) out.push({ path: f.path, isDir: true, mtime: 0, size: 0 });
			else if (f instanceof TFile) out.push({ path: f.path, isDir: false, mtime: f.stat.mtime, size: f.stat.size });
		}
		// The index deliberately omits dotfolders, so the config folder still needs walking.
		if (includeConfigDir) await this.walkConfig(this.configDir, out);
		return out;
	}

	private async walkConfig(dir: string, out: Entry[]): Promise<void> {
		let listing: { files: string[]; folders: string[] };
		try {
			listing = await this.fs.list(dir);
		} catch (err) {
			throw new Error(
				`Could not read ${dir}. If its name contains accented characters, rename it to ` +
					`precomposed Unicode (NFC) or turn off config syncing. Cause: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
		for (const path of listing.folders) {
			if (path === this.stateDir) continue;
			out.push({ path, isDir: true, mtime: 0, size: 0 });
			await this.walkConfig(path, out);
		}
		for (const path of listing.files) {
			const stat = await this.fs.stat(path);
			if (stat) out.push({ path, isDir: false, mtime: stat.mtime, size: stat.size });
		}
	}

	read(path: string): Promise<ArrayBuffer> {
		return this.fs.readBinary(path);
	}

	/** Not fs.openAsBlob: its Node Blob is foreign to the DOM File constructor, which uploads it as the text "[object Blob]". */
	async blob(path: string): Promise<Blob> {
		return new Blob([await this.fs.readBinary(path)]);
	}

	/**
	 * Desktop streams into a temp file and renames it over the target, which never leaves a
	 * half-written note behind. Mobile has no partial writes, so it collects in memory.
	 */
	async writeStream(
		path: string,
		stream: ReadableStream<Uint8Array>,
		mtime: number,
		check?: (sha512Hex: string) => void,
	): Promise<void> {
		if (!(this.fs instanceof FileSystemAdapter)) {
			const data = await new Response(stream).arrayBuffer();
			check?.(bytesToHex(sha512(new Uint8Array(data))));
			await this.write(path, data, mtime);
			return;
		}
		const slash = path.lastIndexOf("/");
		if (slash > 0) await this.mkdir(path.slice(0, slash));
		await this.mkdir(normalizePath(this.stateDir));
		const fs = nodeFs().promises;
		const tmpPath = normalizePath(`${this.stateDir}/download-${crypto.randomUUID()}.tmp`);
		const tmp = this.fs.getFullPath(tmpPath);
		try {
			const hasher = check ? sha512.create() : null;
			const handle = await fs.open(tmp, "w");
			try {
				const reader = stream.getReader();
				for (let r = await reader.read(); !r.done; r = await reader.read()) {
					hasher?.update(r.value);
					await handle.write(r.value);
				}
			} finally {
				await handle.close();
			}
			if (hasher) check?.(bytesToHex(hasher.digest()));
			// Before the rename, so the vault never sees the file with the wrong mtime.
			await fs.utimes(tmp, mtime / 1000, mtime / 1000);
			try {
				await fs.rename(tmp, this.fs.getFullPath(path));
			} catch {
				// The raw path misses folders whose real name is decomposed (NFD). The adapter resolves those.
				await this.write(path, await this.fs.readBinary(tmpPath), mtime);
			}
		} finally {
			await fs.rm(tmp, { force: true });
		}
	}

	/** Writes mtime through, or the next pass reads the download as a local edit and ping-pongs. */
	async write(path: string, data: ArrayBuffer, mtime: number): Promise<void> {
		const slash = path.lastIndexOf("/");
		if (slash > 0) await this.mkdir(path.slice(0, slash));
		await this.fs.writeBinary(path, data, { mtime, ctime: mtime });
	}

	/** Desktop touches only the mtime. Mobile has no utimes, so it rewrites the file. */
	async setMtime(path: string, mtime: number): Promise<void> {
		if (this.fs instanceof FileSystemAdapter) {
			const ok = await nodeFs().promises.utimes(this.fs.getFullPath(path), mtime / 1000, mtime / 1000).then(() => true, () => false);
			if (ok) return;
		}
		await this.write(path, await this.fs.readBinary(path), mtime);
	}

	async move(from: string, to: string): Promise<void> {
		const slash = to.lastIndexOf("/");
		if (slash > 0) await this.mkdir(to.slice(0, slash));
		if (from.toLowerCase() === to.toLowerCase()) {
			// On a case-insensitive disk the target "exists" already, so go through another name.
			const tmp = `${from}.filen-tmp`;
			await this.fs.rename(from, tmp);
			await this.fs.rename(tmp, to);
			return;
		}
		await this.fs.rename(from, to);
	}

	async mkdir(path: string): Promise<void> {
		if (!(await this.fs.exists(path))) await this.fs.mkdir(path);
	}

	async trash(path: string, isDir: boolean): Promise<void> {
		if (!(await this.fs.exists(path))) return;
		if (isDir) {
			// Non-recursive so a folder still holding excluded files survives.
			await this.fs.rmdir(path, false).catch(() => undefined);
			return;
		}
		await this.fs.trashLocal(path);
	}

	async readJson(path: string): Promise<unknown> {
		try {
			if (!(await this.fs.exists(path))) return null;
			return JSON.parse(await this.fs.read(path));
		} catch {
			return null;
		}
	}

	async writeJson(path: string, value: unknown): Promise<void> {
		await this.writeText(path, JSON.stringify(value));
	}

	async readText(path: string): Promise<string> {
		return (await this.fs.exists(path)) ? await this.fs.read(path) : "";
	}

	async writeText(path: string, text: string): Promise<void> {
		await this.mkdir(normalizePath(this.stateDir));
		await this.fs.write(path, text);
	}
}
