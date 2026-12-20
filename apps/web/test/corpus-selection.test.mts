import assert from "node:assert/strict";
import {describe, it} from "node:test";
import {applySelectionToggle} from "../src/features/corpus/selection.ts";

const PATHS = ["a.md", "b.md", "c.md", "d.md", "e.md"];

void describe("applySelectionToggle", () => {
	void it("adds a single row on a plain toggle", () => {
		const next = applySelectionToggle(new Set(), PATHS, 2, null, false);
		assert.deepEqual([...next], ["c.md"]);
	});

	void it("removes a row that was already selected", () => {
		const next = applySelectionToggle(new Set(["c.md"]), PATHS, 2, null, false);
		assert.equal(next.has("c.md"), false);
	});

	void it("shift-selects a forward range inclusive", () => {
		const next = applySelectionToggle(new Set(), PATHS, 3, 1, true);
		assert.deepEqual([...next].sort(), ["b.md", "c.md", "d.md"]);
	});

	void it("shift range is additive - keeps prior selection", () => {
		const next = applySelectionToggle(new Set(["e.md"]), PATHS, 1, 0, true);
		assert.deepEqual([...next].sort(), ["a.md", "b.md", "e.md"]);
	});
});
