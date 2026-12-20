import assert from "node:assert/strict";
import {describe, it} from "node:test";
import type {JiraMirror} from "../src/features/corpus/adapters/jira-mirror.ts";
import type {PreTicketEntry, TicketLink} from "../src/features/corpus/adapters/status-store.ts";
import {rowIndicator} from "../src/features/corpus/row-indicator.ts";

const T0 = "2026-05-08T00:00:00.000Z";

const link = (overrides: Partial<TicketLink> = {}): TicketLink => ({
	key: "ACME-1",
	role: "primary",
	addedBy: "manual:aidb-row",
	...overrides,
});

const entry = (overrides: Partial<PreTicketEntry> = {}): PreTicketEntry => ({
	status: "Investigating",
	updatedAt: T0,
	...overrides,
});


void describe("rowIndicator - pipeline bucket", () => {

	void it("local pipeline status wins over Jira mirror (sheet ownership rule)", () => {
		// Per Codex's edge cases: status non-null + primary link → render local
		// status, not Jira status. Primary key remains in row metadata.
		const e = entry({
			status: "Investigating",
			tickets: [link({key: "ACME-1"})],
		});
		const mirror: JiraMirror = {
			"ACME-1": {status: "IN PROGRESS", statusCategory: "indeterminate", fetchedAt: T0},
		};
		assert.deepEqual(rowIndicator(e, mirror), {
			kind: "label",
			text: "Investigating",
			tone: "pipeline",
		});
	});
});

void describe("rowIndicator - promoted bucket", () => {
	const promoted = (tickets?: TicketLink[]) =>
		entry({status: null, tickets});

	void it("renders Jira mirror status when primary link is cached", () => {
		const mirror: JiraMirror = {
			"ACME-1": {status: "IN REVIEW", statusCategory: "indeterminate", fetchedAt: T0},
		};
		assert.deepEqual(rowIndicator(promoted([link({key: "ACME-1"})]), mirror), {
			kind: "label",
			text: "IN REVIEW",
			tone: "promoted",
		});
	});
});
