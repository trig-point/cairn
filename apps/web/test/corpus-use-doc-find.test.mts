import assert from "node:assert/strict";
import {describe, it} from "node:test";
import {matchIndices} from "../src/features/corpus/use-doc-find.ts";

void describe("matchIndices", () => {

	void it("is case-insensitive", () => {
		assert.deepEqual(matchIndices("Plan PLAN plan", "plan"), [0, 5, 10]);
	});
});
