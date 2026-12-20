import assert from "node:assert/strict";
import {describe, it} from "node:test";
import type {PreTicketEntry, PreTicketStatus} from "../src/features/corpus/adapters/status-store.ts";
import { entryBucket, SUFFIX_FILTERS } from "../src/features/corpus/filters.ts";

void it("offers orchestration reports as a corpus kind filter", () => {
	assert.deepEqual(SUFFIX_FILTERS.filter(({value}) => value === "orchestration-report"), [
		{value: "orchestration-report", label: "Orchestration reports"},
	]);
});

const T0 = "2026-05-08T00:00:00.000Z";

const entry = (overrides: Partial<PreTicketEntry> = {}): PreTicketEntry => ({
	status: "Investigating",
	updatedAt: T0,
	...overrides,
});

void describe("entryBucket", () => {

	void it("returns 'promoted' when entry exists with status === null (post-promote, pre-Jira-mirror)", () => {
		assert.equal(entryBucket(entry({status: null})), "promoted");
	});

	for (const status of ["Idea", "Scoping", "Investigating", "Final Review"] as const satisfies PreTicketStatus[]) {
		void it(`returns 'pipeline' for status ${status}`, () => {
			assert.equal(entryBucket(entry({status})), "pipeline");
		});
	}

	for (const status of ["Reference", "Review", "Postmortem", "Guide"] as const satisfies PreTicketStatus[]) {
		void it(`returns 'library' for status ${status}`, () => {
			assert.equal(entryBucket(entry({status})), "library");
		});
	}
});
