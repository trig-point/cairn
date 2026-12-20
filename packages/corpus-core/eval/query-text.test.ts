import {describe, expect, it} from "vitest";

import {
	contentStems,
	documentTitles,
	firstSharedRun,
	identifierShapedTerms,
	isIdentifierShaped,
	titleWords,
} from "./query-text.ts";

describe("title words", () => {
	it("take the basename stem and the H1, minus stopwords, kind words, numbers and single letters", () => {
		const words = titleWords("_global/cairn/2026-05-11-relay-cutover-b-handoff.md", "# The relay cutover plan\n\nBody text.\n");
		expect([...words].sort()).toEqual(["cutov", "relai"]);
	});

	it("take words from the frontmatter title and the H1 together", () => {
		const raw = '---\ntitle: "Gateway budgets"\n---\n# Something else\n';
		expect(documentTitles(raw)).toEqual(["Gateway budgets", "Something else"]);
		expect(titleWords("x/notes.md", raw).has("budget")).toBe(true);
		expect(titleWords("x/notes.md", raw).has("someth")).toBe(true);
	});

});

describe("identifier shapes", () => {
	it("follow design D6: inner punctuation, letters with digits, or an inner capital", () => {
		expect(identifierShapedTerms("does CAI-2071? touch packages/core/src/bm25.ts or parseUserConfig")).toEqual([
			"CAI-2071",
			"packages/core/src/bm25.ts",
			"parseUserConfig",
		]);
		expect(isIdentifierShaped("read-only")).toBe(true);
		expect(isIdentifierShaped("Qwen3")).toBe(true);
		expect(isIdentifierShaped("PDFParser")).toBe(true);
		expect(isIdentifierShaped("GitHub")).toBe(true);
		expect(isIdentifierShaped("MCP")).toBe(false);
		expect(isIdentifierShaped("search.")).toBe(false);
	});

});

describe("shared runs and overlap", () => {
	it("finds a run of content stems the query copies, ignoring stopwords between them", () => {
		const passage = contentStems("The relay drains the queue before the gateway restarts.");
		expect(firstSharedRun(contentStems("relay drains queue before restart"), passage, 4)).toBeNull();
		expect(firstSharedRun(contentStems("why does the relay drain the queue before a gateway restart"), passage, 4)).toEqual(["relai", "drain", "queue", "gatewai"]);
		expect(firstSharedRun(contentStems("queue drained by relay"), passage, 4)).toBeNull();
	});

});
