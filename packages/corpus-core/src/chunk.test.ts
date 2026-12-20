import {describe, expect, it} from "vitest";
import {chunkDoc} from "./chunk.ts";

describe("chunkDoc", () => {
	it("splits on headings and prepends the H1 to each chunk", () => {
		const doc = [
			"# Title",
			"",
			"Intro paragraph with enough text to clear the minimum chunk length so it survives the filter.",
			"",
			"## Section A",
			"",
			"Section A body, also padded out past the one-hundred-and-twenty character minimum so the chunk is kept.",
			"",
			"## Section B",
			"",
			"Section B body, likewise padded with sufficient prose to exceed the minimum chunk length threshold here.",
		].join("\n");
		const chunks = chunkDoc(doc);
		expect(chunks.length).toBeGreaterThanOrEqual(1);
		expect(chunks.every((c) => c.startsWith("Title \u2014 "))).toBe(true);
	});

	it("strips frontmatter before chunking", () => {
		const doc = ["---", "title: Secret", "key: gh" + "p_should_not_appear", "---", "# Real", "", "Body text ".repeat(20)].join(
			"\n",
		);
		const chunks = chunkDoc(doc);
		expect(chunks.join("\n")).not.toContain("gh" + "p_should_not_appear");
		expect(chunks.join("\n")).not.toContain("title: Secret");
	});

	it("does not split on a '#' inside a fenced code block (fence-aware)", () => {
		const doc = [
			"# Doc",
			"",
			"Real intro prose padded past the minimum chunk length so this leading section is retained as a chunk.",
			"",
			"```bash",
			"# this is a shell comment, not a heading",
			"echo hello",
			"```",
			"",
			"More prose after the fence, also padded out beyond the minimum length to keep this trailing chunk alive.",
		].join("\n");
		const chunks = chunkDoc(doc);
		// The shell comment must not have created its own section/chunk boundary;
		// the fenced block stays attached to its surrounding prose.
		expect(chunks.some((c) => c.includes("shell comment") && c.includes("echo hello"))).toBe(true);
	});

	it("hard-splits an oversize section into <=1500-char pieces", () => {
		const big = "word ".repeat(800); // ~4000 chars, no headings
		const chunks = chunkDoc(`# Big\n\n${big}`);
		expect(chunks.length).toBeGreaterThan(1);
		// Each chunk = "Big \u2014 " prefix + <=1500 chars of slice.
		expect(chunks.every((c) => c.length <= "Big \u2014 ".length + 1500)).toBe(true);
	});
});
