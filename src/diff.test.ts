import assert from "node:assert/strict";
import { test } from "node:test";
import { lineDiff } from "./diff.ts";

test("lineDiff marks removed and added lines", () => {
	assert.deepEqual(lineDiff(["a", "b", "c"], ["a", "x", "c"]), [
		{ op: " ", text: "a" },
		{ op: "-", text: "b" },
		{ op: "+", text: "x" },
		{ op: " ", text: "c" },
	]);
});

test("lineDiff handles empty sides and the limit", () => {
	assert.deepEqual(lineDiff([], ["a"]), [{ op: "+", text: "a" }]);
	assert.equal(lineDiff(["a", "b"], [], 1), null);
});
