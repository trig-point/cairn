import {describe, expect, it} from "vitest";

import {chunkForSearch} from "../src/search-chunks.ts";

import {fitToContext, planChunks, planWholeDocuments, type TokenCountService} from "./bakeoff-plan.ts";
import {fakeTokens} from "./fake-tei.ts";

const count = (text: string): number => fakeTokens(text).length;

function countingService(): TokenCountService & {texts: string[]} {
	const texts: string[] = [];
	return {
		texts,
		countTokens(list) {
			texts.push(...list);
			return Promise.resolve(list.map(count));
		},
	};
}

const paragraph = (seed: number): string => Array.from({length: 40}, (_unused, index) => `word${(seed * 7 + index) % 23} detail${index}`).join(" ");

const PLAN_DOCS = [
	{path: "a/long.md", content: `---\ntitle: Long notes\n---\n# Long\n\n${[1, 2, 3].map(paragraph).join("\n\n")}\n\n## Second\n\n${[4, 5, 6, 7].map(paragraph).join("\n\n")}\n`},
	{path: "a/short.md", content: "# Short\n\nOne line about the vector cache.\n"},
	{path: "b/empty.md", content: ""},
	{path: "b/frontmatter-only.md", content: "---\ntitle: Nothing\n---\n"},
	{path: "b/no-heading.md", content: `${paragraph(9)}\n\n${paragraph(10)}\n`},
];

describe("chunk planning against the runtime's tokenizer", () => {
	it("settles on exactly the chunks a synchronous tokenizer gives", async () => {
		for (const target of [64, 128, 256]) {
			const plan = await planChunks(PLAN_DOCS, target, countingService());
			const direct = PLAN_DOCS.flatMap((document) =>
				chunkForSearch({path: document.path, content: document.content, tokenizer: {countTokens: count}, targetTokens: target}).chunks.map((chunk) => ({
					name: `${document.path}#${chunk.ordinal}`,
					text: chunk.rendered,
					tokens: chunk.tokenCount,
				})),
			);
			expect(plan.inputs.map((input) => ({name: input.name, text: input.text, tokens: input.tokens}))).toEqual(direct);
			expect(plan.passes).toBeGreaterThan(1);
		}
	});

	it("reports empty documents by name instead of dropping them", async () => {
		const plan = await planChunks(PLAN_DOCS, 128, countingService());
		expect(plan.empty).toEqual([
			{name: "b/empty.md", reason: "empty-document"},
			{name: "b/frontmatter-only.md", reason: "frontmatter-only"},
		]);
		expect(new Set(plan.inputs.map((input) => input.path))).toEqual(new Set(["a/long.md", "a/short.md", "b/no-heading.md"]));
	});

});

describe("whole documents", () => {

	it("are cut to the longest prefix within the context, and kept whole when they fit", async () => {
		const text = paragraph(3);
		const full = count(text);
		const limit = Math.floor(full / 2);
		const fitted = await fitToContext(text, full, limit, countingService());
		expect(fitted.truncated).toBe(true);
		expect(fitted.tokens).toBe(count(fitted.text));
		expect(fitted.tokens).toBeLessThanOrEqual(limit);
		expect(count(text.slice(0, fitted.text.length + 1))).toBeGreaterThan(limit);
		expect(await fitToContext(text, full, full, countingService())).toEqual({text, tokens: full, truncated: false});
	});

	it("plan every non-empty document, recording the count before and after the cut", async () => {
		const plan = await planWholeDocuments(PLAN_DOCS, 60, countingService());
		expect(plan.empty.map((entry) => entry.name)).toEqual(["b/empty.md", "b/frontmatter-only.md"]);
		const long = plan.inputs.find((input) => input.name === "a/long.md");
		expect(long?.truncated).toBe(true);
		expect(long?.tokens).toBeLessThanOrEqual(60);
		expect(long?.fullTokens).toBeGreaterThan(60);
		expect(plan.inputs.find((input) => input.name === "a/short.md")?.truncated).toBe(false);
	});
});
