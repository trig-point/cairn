import {describe, expect, it} from "vitest";

import {DEEP_DOCUMENT_CHARACTERS, planSample, quotaKey, type SampleQuota} from "./query-sample.ts";

const BODY = "Notes on a decision and the reasons behind it. ".repeat(12);

function corpus(): Map<string, string> {
	const documents = new Map<string, string>();
	for (let index = 0; index < 30; index += 1) {
		const project = `_global/area/project-${index % 6}`;
		documents.set(`${project}/doc-${index}.md`, `# Doc ${index}\n\n${BODY}\nSee TKT-${100 + index} and loadThing${index}() in src/thing-${index}.ts.\n`);
	}
	for (let index = 0; index < 8; index += 1) documents.set(`_global/long/project-${index}/long-${index}.md`, `# Long ${index}\n\n${"x ".repeat(DEEP_DOCUMENT_CHARACTERS / 2)}\n`);
	documents.set("_global/area/project-0/short.md", "# Short\n\ntiny\n");
	documents.set("_global/area/project-1/secret.md", `---\nDataClass: restricted\n---\n# Secret\n\n${BODY}\n`);
	return documents;
}

const QUOTAS: readonly SampleQuota[] = [
	{stratum: "exact-identifier", identifierKind: "ticket-key", test: 2, dev: 1},
	{stratum: "deep-passage", test: 2, dev: 2},
	{stratum: "ordinary", test: 4, dev: 3},
];

const SEEDS = {sample: "sample-a", split: "split-a"};

describe("the seeded sample", () => {

	it("fills every quota by split, uses each document once and alternates writers", () => {
		const plan = planSample({documents: corpus(), excluded: new Set(), seeds: SEEDS, quotas: QUOTAS});
		for (const quota of QUOTAS) {
			const slots = plan.slots.filter((slot) => quotaKey(slot) === quotaKey(quota));
			expect(slots.filter((slot) => slot.split === "test")).toHaveLength(quota.test);
			expect(slots.filter((slot) => slot.split === "dev")).toHaveLength(quota.dev);
		}
		expect(new Set(plan.slots.map((slot) => slot.source)).size).toBe(plan.slots.length);
		expect(plan.slots.filter((slot) => slot.writer === "claude")).toHaveLength(Math.ceil(plan.slots.length / 2));
		expect(plan.slots.map((slot) => slot.id)).toEqual(plan.slots.map((_slot, index) => `new-${String(index + 1).padStart(3, "0")}`));
	});

	it("keeps short, restricted and excluded documents out, and deep slots on long documents", () => {
		const excluded = new Set(["_global/area/project-2/doc-2.md"]);
		const plan = planSample({documents: corpus(), excluded, seeds: SEEDS, quotas: QUOTAS});
		const everyPath = [...plan.slots.map((slot) => slot.source), ...Object.values(plan.reserves).flat()];
		expect(everyPath).not.toContain("_global/area/project-0/short.md");
		expect(everyPath).not.toContain("_global/area/project-1/secret.md");
		expect(everyPath).not.toContain("_global/area/project-2/doc-2.md");
		expect(plan.slots.filter((slot) => slot.stratum === "deep-passage").every((slot) => slot.source.startsWith("_global/long/"))).toBe(true);
	});

});
