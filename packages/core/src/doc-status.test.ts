import {describe, expect, it} from "vitest";
import {ALL_PRE_TICKET_STATUSES, isPreTicketStatus} from "./doc-status";

describe("doc-status", () => {
	it("isPreTicketStatus accepts every canonical value", () => {
		for (const status of ALL_PRE_TICKET_STATUSES) {
			expect(isPreTicketStatus(status)).toBe(true);
		}
	});

	it("rejects unknown / mis-cased / empty values", () => {
		for (const bad of ["Nonsense", "guide", "final review", "", " Guide"]) {
			expect(isPreTicketStatus(bad)).toBe(false);
		}
	});

	it("covers all 8 pipeline + library statuses", () => {
		expect([...ALL_PRE_TICKET_STATUSES].sort()).toEqual(
			["Final Review", "Guide", "Idea", "Investigating", "Postmortem", "Reference", "Review", "Scoping"],
		);
	});
});
