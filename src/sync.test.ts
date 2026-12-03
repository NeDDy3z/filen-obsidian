import assert from "node:assert/strict";
import { test } from "node:test";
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
	plan,
	tooManyDeletes,
	type Action,
	type Entry,
	type Snapshot,
	type SyncDirection,
} from "./sync.ts";

const file = (path: string, size = 10, mtime = 1_000_000): Entry => ({ path, isDir: false, mtime, size });
const snap = (...entries: Entry[]): Snapshot =>
	Object.fromEntries(entries.map((e) => [e.path, { mtime: e.mtime, size: e.size, isDir: false }]));

const run = (local: Entry[], remote: Entry[], snapshot: Snapshot, direction: SyncDirection = "both") =>
	detectMoves(applyDirection(plan(local, remote, snapshot), direction), local, remote, snapshot);

test("local rename becomes one remote move", () => {
	assert.deepEqual(run([file("b.md")], [file("a.md")], snap(file("a.md"))), [
		{ type: "moveRemote", from: "a.md", path: "b.md" },
	]);
});

test("remote rename becomes one local move", () => {
	assert.deepEqual(run([file("a.md")], [file("b.md")], snap(file("a.md"))), [
		{ type: "moveLocal", from: "a.md", path: "b.md" },
	]);
});

test("two identical candidates are not guessed", () => {
	const actions = run([file("b.md"), file("c.md")], [file("a.md")], snap(file("a.md")));
	assert.ok(actions.every((a) => a.type !== "moveRemote"));
});

test("rename plus edit falls back to delete and upload", () => {
	const actions = run([file("b.md", 20)], [file("a.md")], snap(file("a.md")));
	assert.deepEqual(actions.map((a) => a.type).sort(), ["delRemote", "upload"]);
});

test("push mode restores a remote rename instead of moving", () => {
	const actions = run([file("a.md")], [file("b.md")], snap(file("a.md")), "push");
	assert.deepEqual(actions, [{ type: "upload", path: "a.md" }]);
});

const dir = (path: string): Entry => ({ path, isDir: true, mtime: 0, size: 0 });
const types = (actions: Action[]) => actions.map((a) => `${a.type} ${a.path}`);

test("plan decision table", () => {
	const s = snap(file("same.md"), file("lEdit.md"), file("rEdit.md"), file("both.md"), file("lDel.md"), file("rDel.md"));
	const local = [file("same.md"), file("lEdit.md", 20), file("rEdit.md"), file("both.md", 20), file("rDel.md"), file("newL.md")];
	const remote = [file("same.md"), file("lEdit.md"), file("rEdit.md", 30), file("both.md", 30), file("lDel.md"), file("newR.md")];
	assert.deepEqual(types(plan(local, remote, s)).sort(), [
		"conflict both.md",
		"delLocal rDel.md",
		"delRemote lDel.md",
		"download newR.md",
		"download rEdit.md",
		"upload lEdit.md",
		"upload newL.md",
	]);
});

test("plan skips a conflict when both sides changed the same way", () => {
	assert.deepEqual(plan([file("a.md", 20)], [file("a.md", 20)], snap(file("a.md"))), []);
});

test("plan creates and deletes folders", () => {
	const s: Snapshot = { gone: { mtime: 0, size: 0, isDir: true } };
	assert.deepEqual(types(plan([dir("new"), dir("gone")], [], s)).sort(), ["delLocal gone", "mkdirRemote new"]);
});

test("conflictPath keeps the extension", () => {
	const now = new Date(2026, 7, 18, 14, 30, 0);
	assert.equal(conflictPath("notes/a.md", now), "notes/a.conflict-20260818-143000.md");
	assert.equal(conflictPath("v1.0/README", now), "v1.0/README.conflict-20260818-143000");
});

test("makeExcluder globs", () => {
	const ex = makeExcluder(["*.pdf", "att/**", "?.txt"]);
	assert.ok(ex("a.pdf"));
	assert.ok(!ex("dir/a.pdf"));
	assert.ok(ex("att/x/y.png"));
	assert.ok(ex("a.txt"));
	assert.ok(!ex("ab.txt"));
});

test("makeConfigFilter modes", () => {
	const e = (path: string) => file(path);
	const off = makeConfigFilter("off", ".obsidian");
	const plugins = makeConfigFilter("plugins", ".obsidian");
	const all = makeConfigFilter("all", ".obsidian");
	assert.ok(off(e("note.md")));
	assert.ok(!off(e(".obsidian/app.json")));
	assert.ok(plugins(e(".obsidian/plugins/x/main.js")));
	assert.ok(!plugins(e(".obsidian/plugins/x/data.json")));
	assert.ok(all(e(".obsidian/app.json")));
	assert.ok(!all(e(".obsidian/workspace.json")));
	assert.ok(!all(e(".xnote-config/settings.json")));
	assert.ok(!all({ path: ".xnote-config", isDir: true, mtime: 0, size: 0 }));
	assert.ok(!all(e("notes/.hidden/a.md")));
});

test("snapshot round trip and root check", () => {
	const s = snap(file("a.md", 10, 5_000));
	s.d = { mtime: 0, size: 0, isDir: true };
	const raw = JSON.parse(JSON.stringify(encodeSnapshot(s, "u:Obsidian/V")));
	assert.deepEqual(decodeSnapshot(raw, "u:Obsidian/V"), s);
	assert.deepEqual(decodeSnapshot(raw, "u:Other"), {});
	delete raw.r;
	assert.deepEqual(decodeSnapshot(raw, "u:Other"), s);
});

test("tooManyDeletes", () => {
	const files = Array.from({ length: 10 }, (_, i) => file(`${i}.md`));
	const s = snap(...files);
	const dels = (n: number): Action[] => files.slice(0, n).map((f) => ({ type: "delLocal", path: f.path, isDir: false }));
	assert.equal(tooManyDeletes(dels(5), s, 10), null);
	assert.equal(tooManyDeletes(dels(6), s, 50), 6);
	assert.equal(tooManyDeletes(dels(6), s, 60), null);
	assert.equal(tooManyDeletes(dels(10), s, 0), null);
});

const syncAll = (local: Entry[], remote: Entry[], snapshot: Snapshot) => collapseFolderMoves(run(local, remote, snapshot));
const dsnap = (...entries: Entry[]): Snapshot =>
	Object.fromEntries(entries.map((e) => [e.path, { mtime: e.mtime, size: e.size, isDir: e.isDir }]));

test("local folder rename becomes one folder move", () => {
	const old = [dir("a"), file("a/x.md", 10), file("a/y.md", 20), dir("a/sub"), file("a/sub/z.md", 30)];
	const renamed = [dir("b"), file("b/x.md", 10), file("b/y.md", 20), dir("b/sub"), file("b/sub/z.md", 30)];
	assert.deepEqual(syncAll(renamed, old, dsnap(...old)), [{ type: "moveRemote", from: "a", path: "b", isDir: true }]);
});

test("remote folder rename becomes one local folder move", () => {
	const old = [dir("a"), file("a/x.md", 10)];
	const renamed = [dir("b"), file("b/x.md", 10)];
	assert.deepEqual(syncAll(old, renamed, dsnap(...old)), [{ type: "moveLocal", from: "a", path: "b", isDir: true }]);
});

test("folder rename with an edit inside keeps the per-file plan", () => {
	const old = [dir("a"), file("a/x.md", 10), file("a/y.md", 20)];
	const renamed = [dir("b"), file("b/x.md", 10), file("b/y.md", 25)];
	const actions = syncAll(renamed, old, dsnap(...old));
	assert.ok(actions.every((a) => !("isDir" in a && a.isDir && a.type === "moveRemote")));
	assert.ok(actions.some((a) => a.type === "moveRemote" && a.path === "b/x.md"));
});

test("conflictOriginal undoes conflictPath", () => {
	const now = new Date(2026, 0, 2, 3, 4, 5);
	assert.equal(conflictOriginal(conflictPath("n/a.md", now)), "n/a.md");
	assert.equal(conflictOriginal(conflictPath("README", now)), "README");
	assert.equal(conflictOriginal("n/a.md"), null);
	assert.equal(conflictPath("a.md", now, "version"), "a.version-20260102-030405.md");
});

test("caseClashes", () => {
	assert.deepEqual([...caseClashes(["A.md", "a.md", "b.md", "B/c.md"])].sort(), ["A.md", "a.md"]);
});
