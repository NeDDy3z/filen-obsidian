import { ItemView, Modal, Notice, Setting, type App, type TFile, type WorkspaceLeaf } from "obsidian";
import { lineDiff, type DiffLine } from "./diff.ts";
import type { FileVersion } from "./filen.ts";
import type FilenSyncPlugin from "./main.ts";
import { conflictOriginal, conflictPath, type Action } from "./sync.ts";

export const PANEL_VIEW = "filen-sync-panel";

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

function formatBytes(n: number): string {
	const units = ["B", "KB", "MB", "GB", "TB"];
	let i = 0;
	while (n >= 1024 && i < units.length - 1) {
		n /= 1024;
		i++;
	}
	return `${n.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

const ACTION_LABELS: Record<Action["type"], string> = {
	upload: "Upload",
	download: "Download",
	mkdirRemote: "New folder on Filen",
	mkdirLocal: "New folder in vault",
	delLocal: "Delete from vault",
	delRemote: "Delete from Filen",
	conflict: "Conflict, keep both",
	typeClash: "File vs folder, rename the file",
	forget: "Forget",
	moveRemote: "Move on Filen",
	moveLocal: "Move in vault",
};

export class PreviewModal extends Modal {
	constructor(app: App, actions: Action[], run: () => void) {
		super(app);
		this.setTitle("Filen sync preview");
		const shown = actions.filter((a) => a.type !== "forget");
		if (shown.length === 0) {
			this.contentEl.createEl("p", { text: "Already up to date." });
			return;
		}
		const counts = new Map<string, number>();
		for (const a of shown) counts.set(ACTION_LABELS[a.type], (counts.get(ACTION_LABELS[a.type]) ?? 0) + 1);
		this.contentEl.createEl("p", { text: [...counts].map(([label, n]) => `${label}: ${n}`).join(", ") });
		const list = this.contentEl.createEl("pre");
		list.setText(
			shown.map((a) => `${ACTION_LABELS[a.type]}  ${"from" in a ? `${a.from} -> ` : ""}${a.path}`).join("\n"),
		);
		new Setting(this.contentEl).addButton((b) =>
			b
				.setButtonText("Run sync")
				.setCta()
				.onClick(() => {
					this.close();
					run();
				}),
		);
	}
}

export class SyncPanelView extends ItemView {
	private readonly plugin: FilenSyncPlugin;
	private unsubscribe = () => {};
	private onlyProblems = false;
	private renderQueued = false;

	constructor(leaf: WorkspaceLeaf, plugin: FilenSyncPlugin) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType(): string {
		return PANEL_VIEW;
	}

	getDisplayText(): string {
		return "Filen sync";
	}

	getIcon(): string {
		return "refresh-cw";
	}

	async onOpen(): Promise<void> {
		this.unsubscribe = this.plugin.subscribe(() => this.queueRender());
		this.render();
	}

	async onClose(): Promise<void> {
		this.unsubscribe();
	}

	/** A big sync logs thousands of lines, so redraws are batched instead of one per line. */
	private queueRender(): void {
		if (this.renderQueued) return;
		this.renderQueued = true;
		window.setTimeout(() => {
			this.renderQueued = false;
			this.render();
		}, 250);
	}

	private render(): void {
		const el = this.contentEl;
		const { state } = this.plugin;
		el.empty();
		el.createEl("h4", { text: "Filen sync" });
		el.createDiv({ text: `Status: ${state.status}` });
		el.createDiv({
			text: state.lastSync
				? `Last sync: ${new Date(state.lastSync).toLocaleString()}, ${state.lastSummary}`
				: "No sync yet since Obsidian started.",
		});
		if (state.quota) {
			const quota = el.createDiv();
			quota.createEl("progress", { attr: { max: state.quota.max, value: state.quota.used } });
			quota.createSpan({ text: ` ${formatBytes(state.quota.used)} of ${formatBytes(state.quota.max)} used` });
		}

		new Setting(el)
			.addButton((b) => b.setButtonText("Sync").setCta().onClick(() => void this.plugin.sync()))
			.addButton((b) => b.setButtonText("Preview").onClick(() => void this.plugin.sync(true, { preview: true })))
			.addButton((b) => b.setButtonText("Cancel").setDisabled(!this.plugin.syncing).onClick(() => this.plugin.cancel()));

		const conflicts = this.plugin.conflictCopies().length;
		new Setting(el)
			.setName(conflicts === 1 ? "1 conflict copy" : `${conflicts} conflict copies`)
			.addButton((b) =>
				b
					.setButtonText("Resolve")
					.setDisabled(conflicts === 0)
					.onClick(() => new ConflictModal(this.app, this.plugin).open()),
			);

		new Setting(el)
			.setName("Log")
			.addToggle((t) =>
				t
					.setTooltip("Only warnings and errors")
					.setValue(this.onlyProblems)
					.onChange((v) => {
						this.onlyProblems = v;
						this.render();
					}),
			)
			.addButton((b) =>
				b.setButtonText("Copy").onClick(async () => {
					await navigator.clipboard.writeText(this.plugin.logLines.join("\n"));
					new Notice("Filen sync log copied.");
				}),
			);
		const lines = this.onlyProblems
			? this.plugin.logLines.filter((l) => / (warn|error) /.test(l))
			: this.plugin.logLines;
		el.createEl("pre", { text: lines.slice(-200).join("\n") || "Nothing logged yet." });
	}
}

/** Changed lines plus two lines of context around each, with "..." for what is skipped. */
function diffExcerpt(lines: DiffLine[]): string {
	const keep = new Set<number>();
	lines.forEach((l, i) => {
		if (l.op !== " ") for (let k = i - 2; k <= i + 2; k++) keep.add(k);
	});
	const out: string[] = [];
	let last = -1;
	lines.forEach((l, i) => {
		if (!keep.has(i)) return;
		if (last >= 0 && i > last + 1) out.push("...");
		out.push(`${l.op} ${l.text}`);
		last = i;
	});
	return out.join("\n") || "The two files have the same text.";
}

const DIFF_MAX_BYTES = 1024 * 1024;

/** Lists conflict copies whenever you get to them. A sync never waits on this. */
export class ConflictModal extends Modal {
	private readonly plugin: FilenSyncPlugin;

	constructor(app: App, plugin: FilenSyncPlugin) {
		super(app);
		this.plugin = plugin;
		this.setTitle("Filen sync conflicts");
	}

	onOpen(): void {
		this.render();
	}

	private render(): void {
		this.contentEl.empty();
		const copies = this.plugin.conflictCopies();
		if (copies.length === 0) {
			this.contentEl.createEl("p", { text: "No conflict copies left in the vault." });
			return;
		}
		this.contentEl.createEl("p", {
			text: "Keep current trashes the copy. Use copy puts its content in the original and trashes the copy.",
		});
		for (const copy of copies) {
			const originalPath = conflictOriginal(copy.path)!;
			const original = this.app.vault.getFileByPath(originalPath);
			const box = this.contentEl.createEl("details");
			box.createEl("summary", { text: copy.path });
			const diff = box.createEl("pre", { text: "Loading..." });
			box.addEventListener("toggle", () => void this.fillDiff(diff, original, copy), { once: true });
			new Setting(box)
				.setDesc(original ? `Copy of ${originalPath}` : `${originalPath} no longer exists`)
				.addButton((b) =>
					b
						.setButtonText("Side by side")
						.setDisabled(!original)
						.onClick(async () => {
							this.close();
							await this.app.workspace.getLeaf(false).openFile(original!);
							await this.app.workspace.getLeaf("split").openFile(copy);
						}),
				)
				.addButton((b) =>
					b.setButtonText("Keep current").onClick(async () => {
						await this.app.fileManager.trashFile(copy);
						this.render();
					}),
				)
				.addButton((b) =>
					b
						.setButtonText("Use copy")
						.setDestructive()
						.onClick(async () => {
							const data = await this.app.vault.readBinary(copy);
							if (original) await this.app.vault.modifyBinary(original, data);
							else await this.app.vault.createBinary(originalPath, data);
							await this.app.fileManager.trashFile(copy);
							this.render();
						}),
				);
		}
	}

	private async fillDiff(el: HTMLElement, original: TFile | null, copy: TFile): Promise<void> {
		if (!original) {
			el.setText("The original is gone, so there is nothing to compare with.");
			return;
		}
		if (original.stat.size > DIFF_MAX_BYTES || copy.stat.size > DIFF_MAX_BYTES) {
			el.setText("Too large to compare here.");
			return;
		}
		const [a, b] = await Promise.all([this.app.vault.read(original), this.app.vault.read(copy)]);
		if (a.includes("\0") || b.includes("\0")) {
			el.setText("Binary file, cannot show the difference.");
			return;
		}
		const lines = lineDiff(a.split("\n"), b.split("\n"));
		el.setText(lines ? `- current\n+ copy\n\n${diffExcerpt(lines)}` : "Too many lines to compare here.");
	}
}

export class VersionsModal extends Modal {
	private readonly plugin: FilenSyncPlugin;
	private readonly file: TFile;

	constructor(app: App, plugin: FilenSyncPlugin, file: TFile) {
		super(app);
		this.plugin = plugin;
		this.file = file;
		this.setTitle(`Filen versions of ${file.name}`);
	}

	onOpen(): void {
		void this.load();
	}

	private async load(): Promise<void> {
		this.contentEl.setText("Loading versions from Filen...");
		try {
			const versions = await this.plugin.fileVersions(this.file.path);
			this.contentEl.empty();
			for (const v of versions) {
				const row = new Setting(this.contentEl)
					.setName(new Date(v.timestamp).toLocaleString())
					.setDesc(`${formatBytes(v.size)}${v.current ? ", current" : ""}`)
					.addButton((b) => b.setButtonText("Save as copy").onClick(() => void this.saveCopy(v)));
				if (!v.current) {
					row.addButton((b) => b.setButtonText("Restore").setDestructive().onClick(() => void this.restore(v)));
				}
			}
		} catch (err) {
			this.contentEl.setText(`Could not load versions: ${errorText(err)}`);
		}
	}

	private async saveCopy(v: FileVersion): Promise<void> {
		try {
			const data = await this.plugin.readVersion(this.file.path, v.uuid);
			const path = conflictPath(this.file.path, new Date(v.timestamp), "version");
			await this.app.vault.createBinary(path, data);
			new Notice(`Filen: saved ${path}`);
		} catch (err) {
			new Notice(`Filen: could not save the version: ${errorText(err)}`);
		}
	}

	private async restore(v: FileVersion): Promise<void> {
		try {
			await this.plugin.restoreVersion(this.file.path, v.uuid);
			this.close();
			new Notice("Filen: version restored, syncing it down.");
			void this.plugin.sync(true);
		} catch (err) {
			new Notice(`Filen: could not restore the version: ${errorText(err)}`);
		}
	}
}
