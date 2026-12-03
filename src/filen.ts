import FilenSDK, { type FilenSDKConfig, type SocketEvent } from "@filen/sdk";
import { sha512 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import { APIClientDefaults } from "@filen/sdk/dist/browser/api/client.js";
import type { CloudItem, CloudItemTree } from "@filen/sdk/dist/types/cloud";
import type { Entry } from "./sync.ts";

// The SDK defaults to 3600 retries a second apart, so an offline phone would hammer for an
// hour. Filen's own API errors skip the retry loop, so this only shortens transport failures.
APIClientDefaults.maxRetries = 5;
APIClientDefaults.retryTimeout = 1000;

export const UPLOAD_CHUNK_SIZE = 1024 * 1024;

/** Filen's file hash format. Reads a slice at a time, so a disk-backed Blob never sits in memory whole. */
export async function sha512Hex(data: Blob): Promise<string> {
	const hasher = sha512.create();
	for (let at = 0; at < data.size; at += UPLOAD_CHUNK_SIZE) {
		hasher.update(new Uint8Array(await data.slice(at, at + UPLOAD_CHUNK_SIZE).arrayBuffer()));
	}
	return bytesToHex(hasher.digest());
}

export interface FileVersion {
	uuid: string;
	timestamp: number;
	size: number;
	lastModified: number;
	current: boolean;
}

/** Filen events that change files or folders. Anything else (chat, notes, contacts) is ignored. */
const FILE_EVENTS = new Set([
	"fileNew",
	"fileMove",
	"fileRename",
	"fileTrash",
	"fileArchived",
	"fileRestore",
	"fileArchiveRestored",
	"folderRename",
	"folderTrash",
	"folderMove",
	"folderSubCreated",
	"folderRestore",
]);

/**
 * The Filen side.
 *
 * Avoids sdk.fs() throughout: those helpers resolve paths through an internal cache that only
 * sdk.fs().readdir() fills, and sdk.fs().writeFile() is node-only. Driving cloud() directly off
 * one getDirectoryTree() call is the browser-safe path, on desktop and mobile alike.
 */
export class FilenRemote {
	readonly sdk: FilenSDK;
	private items = new Map<string, CloudItemTree>();
	private dirs = new Map<string, string>();
	private rootUUID = "";
	private known = new Set<string>();
	/** Uuids this plugin created, changed or trashed, so their echoes on the socket are not news. */
	private ours = new Set<string>();
	private mkdirChain: Promise<void> = Promise.resolve();

	constructor(config: FilenSDKConfig) {
		this.sdk = new FilenSDK({ metadataCache: true, connectToSocket: false, ...config });
	}

	/** Returns only the derived keys, so the password never needs storing. */
	static async login(email: string, password: string, twoFactorCode?: string): Promise<FilenSDKConfig> {
		const sdk = new FilenSDK({ metadataCache: true, connectToSocket: false });
		await sdk.login({ email, password, twoFactorCode: twoFactorCode || undefined });
		const { apiKey, masterKeys, publicKey, privateKey, authVersion, baseFolderUUID, userId } = sdk.config;
		return { email, apiKey, masterKeys, publicKey, privateKey, authVersion, baseFolderUUID, userId };
	}

	get loggedIn(): boolean {
		return Boolean(this.sdk.config.apiKey && this.sdk.config.baseFolderUUID);
	}

	async accountEmail(): Promise<string> {
		return (await this.sdk.user().account()).email;
	}

	async connect(rootPath: string): Promise<void> {
		if (!this.loggedIn) throw new Error("Not logged in to Filen.");
		let uuid = this.sdk.config.baseFolderUUID as string;
		for (const part of rootPath.split("/").filter(Boolean)) {
			const children = await this.sdk.cloud().listDirectory({ uuid, onlyDirectories: true });
			const hit = children.find((c) => c.type === "directory" && c.name === part);
			uuid = hit ? hit.uuid : await this.sdk.cloud().createDirectory({ name: part, parent: uuid });
			this.ours.add(uuid);
		}
		this.rootUUID = uuid;
	}

	/** One request for the whole subtree, decrypted client side. */
	async walk(): Promise<Entry[]> {
		const tree = await this.sdk.cloud().getDirectoryTree({ uuid: this.rootUUID, skipCache: true });
		this.items.clear();
		this.dirs.clear();
		this.known = new Set([this.rootUUID]);
		this.ours.clear();

		const out: Entry[] = [];
		for (const [key, item] of Object.entries(tree)) {
			// Keyed the same way the vault reports paths, so an accented name stored here in
			// decomposed form still matches its local counterpart instead of looking like a
			// separate file. Lookups keep the item, so requests still use its uuid, not this path.
			const path = key.replace(/^\/+/, "").normalize("NFC");
			if (path === "") continue;
			this.items.set(path, item);
			this.known.add(item.uuid);
			if (item.type === "directory") {
				this.dirs.set(path, item.uuid);
				out.push({ path, isDir: true, mtime: 0, size: 0 });
			} else {
				out.push({ path, isDir: false, mtime: item.lastModified, size: item.size });
			}
		}
		return out;
	}

	has(path: string): boolean {
		return this.items.has(path);
	}

	/** The socket is an EventEmitter whose typings come from node, which this build does not load. */
	listen(onEvent: (event: SocketEvent) => void): void {
		const socket = this.sdk.socket as unknown as { on(name: string, fn: (event: SocketEvent) => void): void };
		socket.on("socketEvent", onEvent);
		this.sdk.socket.connect({ apiKey: this.sdk.config.apiKey as string });
	}

	unlisten(): void {
		(this.sdk.socket as unknown as { removeAllListeners(name: string): void }).removeAllListeners("socketEvent");
		this.sdk.socket.disconnect();
	}

	/** A change in the synced folder that this plugin did not make itself, judged by the last listing. */
	isForeign(event: { type: string; data?: unknown }): boolean {
		if (!FILE_EVENTS.has(event.type)) return false;
		const data = event.data as { uuid?: string; parent?: string } | undefined;
		if (data?.uuid && this.ours.has(data.uuid)) return false;
		return Boolean((data?.uuid && this.known.has(data.uuid)) || (data?.parent && this.known.has(data.parent)));
	}

	stream(path: string, abortSignal?: AbortSignal): ReadableStream<Uint8Array> {
		const item = this.items.get(path);
		if (!item || item.type !== "file") throw new Error(`Not a file on Filen: ${path}`);
		if (item.size === 0) return new Blob([]).stream();
		// The SDK types this as ReadableStream<Buffer>, and Buffer resolves to any without @types/node.
		return this.sdk.cloud().downloadFileToReadableStream({
			uuid: item.uuid,
			bucket: item.bucket,
			region: item.region,
			version: item.version,
			key: item.key,
			size: item.size,
			chunks: item.chunks,
			abortSignal,
		}) as ReadableStream<Uint8Array>;
	}

	async read(path: string): Promise<ArrayBuffer> {
		return await new Response(this.stream(path)).arrayBuffer();
	}

	hash(path: string): string | undefined {
		const item = this.items.get(path);
		return item?.type === "file" ? item.hash : undefined;
	}

	async write(path: string, data: Blob, mtime: number, abortSignal?: AbortSignal): Promise<void> {
		const slash = path.lastIndexOf("/");
		const name = slash < 0 ? path : path.slice(slash + 1);
		const parent = slash < 0 ? this.rootUUID : await this.mkdir(path.slice(0, slash));
		// Uploading over a name archives the old file, which Filen announces under its uuid.
		const previous = this.items.get(path);
		if (previous) this.ours.add(previous.uuid);
		// A Blob from another realm is stringified by File instead of copied.
		if (!(data instanceof Blob)) throw new Error("upload would not match the file, nothing was sent");
		// uploadWebFile copies File.lastModified into the remote metadata, which is how mtime
		// survives the round trip.
		const file = new File([data], name, { lastModified: mtime });
		const item = await this.sdk.cloud().uploadWebFile({
			file,
			parent,
			name,
			abortSignal,
		});
		this.ours.add(item.uuid);
		this.items.set(path, await this.fixHash(item, data));
	}

	/** The SDK hashes chunks in upload-thread order, so a file over one chunk can get a wrong hash. */
	private async fixHash(item: CloudItem, data: Blob): Promise<CloudItem> {
		if (item.type !== "file" || data.size <= UPLOAD_CHUNK_SIZE) return item;
		const hash = await sha512Hex(data);
		if (hash === item.hash) return item;
		const { uuid, name, size, mime, key, lastModified, creation } = item;
		await this.sdk.cloud().editFileMetadata({ uuid, metadata: { name, size, mime, key, lastModified, creation, hash } });
		return { ...item, hash };
	}

	async move(from: string, to: string): Promise<void> {
		const item = this.items.get(from);
		if (!item) throw new Error(`Not on Filen: ${from}`);
		const slash = to.lastIndexOf("/");
		const name = slash < 0 ? to : to.slice(slash + 1);
		const parent = slash < 0 ? this.rootUUID : await this.mkdir(to.slice(0, slash));
		this.ours.add(item.uuid);
		if (item.type === "directory") {
			const { uuid } = item;
			if (parent !== item.parent) await this.sdk.cloud().moveDirectory({ uuid, to: parent, metadata: { name: item.name } });
			if (name !== item.name) await this.sdk.cloud().renameDirectory({ uuid, name });
			this.items.delete(from);
			this.items.set(to, { ...item, name, parent });
			this.dirs.delete(from);
			this.dirs.set(to, uuid);
			return;
		}
		const { uuid, size, mime, key, lastModified, creation, hash } = item;
		const metadata = { name: item.name, size, mime, key, lastModified, creation, hash };
		if (parent !== item.parent) await this.sdk.cloud().moveFile({ uuid, to: parent, metadata });
		if (name !== item.name) await this.sdk.cloud().renameFile({ uuid, metadata, name });
		this.items.delete(from);
		this.items.set(to, { ...item, name, parent });
	}

	/** Serialized: parallel uploads into one new folder would otherwise each create it. */
	async mkdir(path: string): Promise<string> {
		const inFront = this.mkdirChain;
		let done!: () => void;
		this.mkdirChain = new Promise((resolve) => (done = resolve));
		await inFront;
		try {
			return await this.mkdirUnlocked(path);
		} finally {
			done();
		}
	}

	private async mkdirUnlocked(path: string): Promise<string> {
		const known = this.dirs.get(path);
		if (known) return known;
		let uuid = this.rootUUID;
		let built = "";
		for (const part of path.split("/").filter(Boolean)) {
			built = built ? `${built}/${part}` : part;
			uuid = this.dirs.get(built) ?? (await this.sdk.cloud().createDirectory({ name: part, parent: uuid }));
			this.ours.add(uuid);
			this.dirs.set(built, uuid);
		}
		return uuid;
	}

	/** To the Filen trash, so a wrong decision stays recoverable. */
	async trash(path: string, isDir: boolean): Promise<void> {
		const item = this.items.get(path);
		if (!item) return;
		this.ours.add(item.uuid);
		if (isDir) await this.sdk.cloud().trashDirectory({ uuid: item.uuid });
		else await this.sdk.cloud().trashFile({ uuid: item.uuid });
		this.items.delete(path);
		this.dirs.delete(path);
	}

	async versions(path: string): Promise<FileVersion[]> {
		const item = this.items.get(path);
		if (!item || item.type !== "file") throw new Error(`Not a file on Filen: ${path}`);
		const { versions } = await this.sdk.cloud().fileVersions({ uuid: item.uuid });
		const out = await Promise.all(
			versions.map(async (v) => {
				const meta = await this.sdk.crypto().decrypt().fileMetadata({ metadata: v.metadata });
				return { uuid: v.uuid, timestamp: v.timestamp * 1000, size: meta.size, lastModified: meta.lastModified, current: v.uuid === item.uuid };
			}),
		);
		return out.sort((a, b) => b.timestamp - a.timestamp);
	}

	async restoreVersion(path: string, versionUUID: string): Promise<void> {
		const item = this.items.get(path);
		if (!item) throw new Error(`Not on Filen: ${path}`);
		await this.sdk.cloud().restoreFileVersion({ uuid: versionUUID, currentUUID: item.uuid });
	}

	async readVersion(path: string, versionUUID: string): Promise<ArrayBuffer> {
		const item = this.items.get(path);
		if (!item || item.type !== "file") throw new Error(`Not a file on Filen: ${path}`);
		const { versions } = await this.sdk.cloud().fileVersions({ uuid: item.uuid });
		const v = versions.find((x) => x.uuid === versionUUID);
		if (!v) throw new Error("That version is gone from Filen.");
		const meta = await this.sdk.crypto().decrypt().fileMetadata({ metadata: v.metadata });
		if (meta.size === 0) return new ArrayBuffer(0);
		const stream = this.sdk.cloud().downloadFileToReadableStream({
			uuid: v.uuid,
			bucket: v.bucket,
			region: v.region,
			version: v.version as typeof item.version,
			key: meta.key,
			size: meta.size,
			chunks: v.chunks,
		});
		return await new Response(stream).arrayBuffer();
	}

	async quota(): Promise<{ used: number; max: number }> {
		const info = await this.sdk.user().info();
		return { used: info.storageUsed, max: info.maxStorage };
	}

	async checkConnection(): Promise<void> {
		const name = `.filen-sync-check-${Date.now()}`;
		const sent = new TextEncoder().encode(`check ${name}`);
		await this.write(name, new Blob([sent]), Date.now());
		await this.walk();
		const back = new Uint8Array(await this.read(name));
		await this.trash(name, false);
		if (back.length !== sent.length || !back.every((b, i) => b === sent[i])) {
			throw new Error("Downloaded test file did not match what was uploaded.");
		}
	}
}
