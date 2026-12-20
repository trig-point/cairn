import fc from "fast-check";
import {describe, expect, it} from "vitest";
import {
	chunkForSearch,
	type SearchChunk,
	type SearchChunkResult,
	type TokenCounter,
} from "./search-chunks.ts";

const wordCounter: TokenCounter = {countTokens: (text) => text.split(/\s+/).filter((word) => word !== "").length};
// Roughly BPE-shaped: token counts scale with characters rather than words, so long unbroken runs need sub-word cuts.
const charCounter: TokenCounter = {countTokens: (text) => Math.ceil(text.length / 4)};
// Counts a long string as more than the sum of its lines, so per-line estimates undershoot and windows must shrink.
const lumpyCounter: TokenCounter = {countTokens: (text) => wordCounter.countTokens(text) + Math.floor(text.length / 64)};

const PATH = "notes/sample-doc.md";

function chunked(result: SearchChunkResult): readonly SearchChunk[] {
	if (result.status !== "chunked") throw new Error(`expected chunks, got ${result.status}`);
	return result.chunks;
}

function words(count: number, prefix = "word"): string {
	return Array.from({length: count}, (_unused, index) => `${prefix}${index}`).join(" ");
}

describe("chunkForSearch", () => {

	it("cuts on real headings and records the heading chain", () => {
		const content = ["# Doc", "", "Intro.", "", "## Setup", "", "Steps.", "", "### Install", "", "Run it.", "", "## Usage", "", "Use it."].join("\n");
		const chunks = chunked(chunkForSearch({path: PATH, content, tokenizer: wordCounter, targetTokens: 400}));
		expect(chunks.map((chunk) => chunk.headingChain)).toEqual([["Doc"], ["Doc", "Setup"], ["Doc", "Setup", "Install"], ["Doc", "Usage"]]);
		expect(chunks.map((chunk) => chunk.ordinal)).toEqual([0, 1, 2, 3]);
		for (const chunk of chunks) {
			expect(content.slice(chunk.textRange.start, chunk.textRange.end)).toBe(chunk.text);
			expect(chunk.sectionRange).toEqual(chunk.textRange);
		}
	});

	it("splits an oversize section into windows that overlap by 15 percent of the target", () => {
		const lines = Array.from({length: 60}, (_unused, index) => `line${index} alpha beta gamma delta`);
		const content = ["# Big", "", ...lines].join("\n");
		const targetTokens = 100;
		const chunks = chunked(chunkForSearch({path: PATH, content, tokenizer: wordCounter, targetTokens}));
		expect(chunks.length).toBeGreaterThan(1);
		const overlapTarget = Math.round(targetTokens * 0.15);
		for (let index = 1; index < chunks.length; index++) {
			const previous = chunks[index - 1];
			const next = chunks[index];
			expect(next.sectionRange).toEqual(previous.sectionRange);
			expect(next.textRange.start).toBeLessThan(previous.textRange.end);
			const overlap = wordCounter.countTokens(content.slice(next.textRange.start, previous.textRange.end));
			expect(overlap).toBeLessThanOrEqual(overlapTarget);
			expect(overlap).toBeGreaterThan(overlapTarget - 5);
		}
		for (const chunk of chunks) {
			expect(chunk.tokenCount).toBeLessThanOrEqual(targetTokens);
			expect(chunk.oversize).toBe(false);
		}
	});

	it("overlaps windows cut from a line that fits the target but not the room left after the header", () => {
		const targetTokens = 50;
		const content = words(49);
		const chunks = chunked(chunkForSearch({path: PATH, content, tokenizer: wordCounter, targetTokens}));
		expect(chunks).toHaveLength(2);
		const overlap = wordCounter.countTokens(content.slice(chunks[1].textRange.start, chunks[0].textRange.end));
		expect(overlap).toBe(Math.round(targetTokens * 0.15));
	});

	it("does not split a surrogate pair", () => {
		// The leading letter puts every code point at an odd offset from the start of the run being cut.
		const content = `# Emoji\n\na${"\u{1F600}".repeat(600)}`;
		const chunks = chunked(chunkForSearch({path: PATH, content, tokenizer: charCounter, targetTokens: 64}));
		const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
		expect(chunks.length).toBeGreaterThan(5);
		for (const chunk of chunks) expect(chunk.text).not.toMatch(loneSurrogate);
	});

	it("chunks a document with no headings as one section with an empty chain", () => {
		const content = "Just a paragraph.\n\nAnd another one.";
		const result = chunkForSearch({path: PATH, content, tokenizer: wordCounter, targetTokens: 400});
		const chunks = chunked(result);
		expect(chunks).toHaveLength(1);
		expect(chunks[0]?.headingChain).toEqual([]);
		expect(chunks[0]?.text).toBe(content);
		expect(chunks[0]?.rendered).toBe(`Path: ${PATH}\n\n${content}`);
		expect(result.status === "chunked" && result.title).toBeNull();
	});

	it("returns zero chunks, distinctly, for an empty document and a frontmatter-only document", () => {
		expect(chunkForSearch({path: PATH, content: "", tokenizer: wordCounter, targetTokens: 400})).toEqual({
			status: "empty",
			reason: "empty-document",
			chunks: [],
		});
		expect(chunkForSearch({path: PATH, content: "  \n\n\t\n", tokenizer: wordCounter, targetTokens: 400})).toEqual({
			status: "empty",
			reason: "empty-document",
			chunks: [],
		});
		expect(chunkForSearch({path: PATH, content: "---\ntitle: Only\nkind: note\n---\n\n", tokenizer: wordCounter, targetTokens: 400})).toEqual({
			status: "empty",
			reason: "frontmatter-only",
			chunks: [],
		});
	});

	it("renders the header with path, frontmatter title and heading chain", () => {
		const content = ["---", "title: Frontmatter Title", "---", "# H1 Title", "", "## Part", "", "Body."].join("\n");
		const result = chunkForSearch({path: PATH, content, tokenizer: wordCounter, targetTokens: 400});
		const chunks = chunked(result);
		expect(result.status === "chunked" && result.title).toBe("Frontmatter Title");
		expect(chunks.at(-1)?.rendered).toBe(`Path: ${PATH}\nTitle: Frontmatter Title\nSection: H1 Title > Part\n\n## Part\n\nBody.`);
	});

	it("falls back to the H1 for the title", () => {
		const content = "# The H1\n\nBody.";
		const chunks = chunked(chunkForSearch({path: PATH, content, tokenizer: wordCounter, targetTokens: 400}));
		expect(chunks[0]?.rendered).toBe(`Path: ${PATH}\nTitle: The H1\nSection: The H1\n\n# The H1\n\nBody.`);
	});

	it("keeps frontmatter, staging control keys included, out of the chunks", () => {
		const staged = ["---", "title: Doc", "inbox_op: update", "base_sha256: abc123", "trust: untrusted", "---", "# Doc", "", "Body text."].join("\n");
		const promoted = ["---", "title: Doc", "trust: trusted", "---", "# Doc", "", "Body text."].join("\n");
		const stagedChunks = chunked(chunkForSearch({path: PATH, content: staged, tokenizer: wordCounter, targetTokens: 400}));
		const promotedChunks = chunked(chunkForSearch({path: PATH, content: promoted, tokenizer: wordCounter, targetTokens: 400}));
		expect(stagedChunks.map((chunk) => chunk.rendered)).toEqual(promotedChunks.map((chunk) => chunk.rendered));
		expect(stagedChunks.map((chunk) => chunk.rendered).join("\n")).not.toMatch(/inbox_op|base_sha256|trust/);
	});

	it("strips frontmatter behind a leading byte-order mark and keeps ranges exact", () => {
		const plain = ["---", "title: T", "inbox_op: update", "---", "# H", "", "body"].join("\n");
		const withMark = `\uFEFF${plain}`;
		const markChunks = chunked(chunkForSearch({path: PATH, content: withMark, tokenizer: wordCounter, targetTokens: 400}));
		const plainChunks = chunked(chunkForSearch({path: PATH, content: plain, tokenizer: wordCounter, targetTokens: 400}));
		expect(markChunks.map((chunk) => chunk.rendered)).toEqual(plainChunks.map((chunk) => chunk.rendered));
		for (const chunk of markChunks) expect(withMark.slice(chunk.textRange.start, chunk.textRange.end)).toBe(chunk.text);
		expect(markChunks[0].textRange.start).toBe(plainChunks[0].textRange.start + 1);
		const bareMark = chunked(chunkForSearch({path: PATH, content: "\uFEFF# H\n\nbody", tokenizer: wordCounter, targetTokens: 400}));
		expect(bareMark.map((chunk) => chunk.text)).toEqual(["# H\n\nbody"]);
	});

});

/* A small document model: blocks render to Markdown and know their own headings, independent of the chunker. */
type Block =
	| {kind: "heading"; depth: number; text: string}
	| {kind: "paragraph"; lines: string[]}
	| {kind: "mediumLine"; text: string}
	| {kind: "longLine"; text: string}
	| {kind: "fence"; lines: string[]};

interface ModelDoc {
	content: string;
	headings: {offset: number; depth: number; text: string}[];
}

const MAX_SHORT_LINE_WORDS = 6;
// A fenced `# ` line adds one word to a short line, so no line-level unit counts more than this.
const MAX_UNIT_TOKENS = MAX_SHORT_LINE_WORDS + 1;
const wordArb = fc.stringMatching(/^[a-z0-9]{1,8}$/);
const shortLineArb = fc.array(wordArb, {minLength: 1, maxLength: MAX_SHORT_LINE_WORDS}).map((parts) => parts.join(" "));

function blockArb(withLongLines: boolean): fc.Arbitrary<Block> {
	const blocks: fc.Arbitrary<Block>[] = [
		fc.record({kind: fc.constant("heading" as const), depth: fc.integer({min: 1, max: 6}), text: fc.array(wordArb, {minLength: 1, maxLength: 3}).map((parts) => parts.join(" "))}),
		fc.record({kind: fc.constant("paragraph" as const), lines: fc.array(shortLineArb, {minLength: 1, maxLength: 12})}),
		fc.record({
			kind: fc.constant("fence" as const),
			lines: fc.array(fc.oneof(shortLineArb, shortLineArb.map((line) => `# ${line}`)), {minLength: 1, maxLength: 4}),
		}),
	];
	// Longer than the overlap but within one window: the shape of a corpus paragraph written on one line.
	blocks.push(fc.record({kind: fc.constant("mediumLine" as const), text: fc.array(wordArb, {minLength: 15, maxLength: 60}).map((parts) => parts.join(" "))}));
	if (withLongLines) {
		blocks.push(fc.record({kind: fc.constant("longLine" as const), text: fc.array(wordArb, {minLength: 100, maxLength: 300}).map((parts) => parts.join(" "))}));
	}
	return fc.oneof(...blocks);
}

function docArb(withLongLines: boolean): fc.Arbitrary<ModelDoc> {
	return fc
		.record({title: fc.option(fc.array(wordArb, {minLength: 1, maxLength: 3}).map((parts) => parts.join(" "))), blocks: fc.array(blockArb(withLongLines), {maxLength: 25})})
		.map(({title, blocks}) => renderModel(title, blocks));
}

function renderModel(title: string | null, blocks: Block[]): ModelDoc {
	let content = title === null ? "" : `---\ntitle: ${title}\nkind: note\n---\n`;
	const headings: ModelDoc["headings"] = [];
	for (const block of blocks) {
		if (block.kind === "heading") {
			headings.push({offset: content.length, depth: block.depth, text: block.text});
			content += `${"#".repeat(block.depth)} ${block.text}\n\n`;
		} else if (block.kind === "paragraph") content += `${block.lines.join("\n")}\n\n`;
		else if (block.kind === "longLine" || block.kind === "mediumLine") content += `${block.text}\n\n`;
		else content += `\`\`\`\n${block.lines.join("\n")}\n\`\`\`\n\n`;
	}
	return {content, headings};
}

/** Walk backwards from the chunk: each earlier heading shallower than the last one taken is an ancestor. */
function bruteForceChain(model: ModelDoc, offset: number): string[] {
	const chain: string[] = [];
	let shallowest = 7;
	for (const heading of [...model.headings].reverse()) {
		if (heading.offset > offset || heading.depth >= shallowest) continue;
		chain.unshift(heading.text);
		shallowest = heading.depth;
	}
	return chain;
}

function bodyStart(content: string): number {
	return content.startsWith("---\n") ? content.indexOf("\n---\n") + 5 : 0;
}

// Properties collect every violation and assert once: one expect per character made a failing run shrink for minutes.
function coverageViolations(content: string, chunks: readonly SearchChunk[]): string[] {
	const violations: string[] = [];
	const covered = new Uint8Array(content.length);
	let previousStart = -1;
	for (const chunk of chunks) {
		if (content.slice(chunk.textRange.start, chunk.textRange.end) !== chunk.text) violations.push(`chunk ${chunk.ordinal} text differs from its range`);
		if (chunk.textRange.start < previousStart) violations.push(`chunk ${chunk.ordinal} starts before the previous chunk`);
		previousStart = chunk.textRange.start;
		covered.fill(1, chunk.textRange.start, chunk.textRange.end);
	}
	const uncovered: number[] = [];
	for (let index = bodyStart(content); index < content.length; index++) {
		if (covered[index] !== 1 && !/\s/.test(content.charAt(index))) uncovered.push(index);
	}
	if (uncovered.length > 0) violations.push(`uncovered characters at ${uncovered.slice(0, 10).join(", ")}`);
	return violations;
}

function walkViolations(model: ModelDoc, chunks: readonly SearchChunk[], targetTokens: number): string[] {
	const overlapTarget = Math.round(targetTokens * 0.15);
	const violations: string[] = [];
	chunks.forEach((chunk, index) => {
		if (chunk.ordinal !== index) violations.push(`chunk ${index} has ordinal ${chunk.ordinal}`);
		if (chunk.tokenCount > targetTokens) violations.push(`chunk ${index} has ${chunk.tokenCount} tokens`);
		const expectedChain = bruteForceChain(model, chunk.textRange.start);
		if (JSON.stringify(chunk.headingChain) !== JSON.stringify(expectedChain)) violations.push(`chunk ${index} chain ${JSON.stringify(chunk.headingChain)}, walk ${JSON.stringify(expectedChain)}`);
		const previous = chunks[index - 1];
		if (previous === undefined || previous.sectionRange.start !== chunk.sectionRange.start) return;
		// Units here are short lines or single words, so the overlap misses its target by less than one unit.
		const overlap = wordCounter.countTokens(model.content.slice(chunk.textRange.start, previous.textRange.end));
		if (overlap > overlapTarget || overlap <= overlapTarget - MAX_UNIT_TOKENS) violations.push(`chunks ${index - 1} and ${index} overlap by ${overlap} tokens`);
	});
	return violations;
}

function boundViolations(chunks: readonly SearchChunk[], tokenizer: TokenCounter, targetTokens: number): string[] {
	const violations: string[] = [];
	for (const chunk of chunks) {
		if (chunk.tokenCount !== tokenizer.countTokens(chunk.rendered)) violations.push(`chunk ${chunk.ordinal} misreports its token count`);
		const singleToken = tokenizer.countTokens(chunk.text) === 1;
		const flaggedCorrectly = chunk.tokenCount > targetTokens ? chunk.oversize && singleToken : !chunk.oversize;
		if (!flaggedCorrectly) violations.push(`chunk ${chunk.ordinal}: ${chunk.tokenCount} tokens, oversize ${chunk.oversize}`);
	}
	return violations;
}

describe("chunkForSearch properties", () => {
	it("covers every body character in order, stays within the target, and matches a brute-force heading walk", () => {
		const targetTokens = 96;
		fc.assert(
			fc.property(docArb(true), (model) => {
				const result = chunkForSearch({path: PATH, content: model.content, tokenizer: wordCounter, targetTokens});
				if (result.status === "empty") {
					expect(model.content.slice(bodyStart(model.content)).trim()).toBe("");
					return;
				}
				expect([...coverageViolations(model.content, result.chunks), ...walkViolations(model, result.chunks, targetTokens)]).toEqual([]);
			}),
			{numRuns: 200},
		);
	});

	it("never exceeds the target unless a single unsplittable token does, under tokenizers whose counts do not add up", () => {
		// The model's deepest header costs about 61 tokens under charCounter, so every target leaves room for text.
		fc.assert(
			fc.property(docArb(true), fc.constantFrom(64, 96, 128), fc.constantFrom(charCounter, lumpyCounter), (model, targetTokens, tokenizer) => {
				const result = chunkForSearch({path: PATH, content: model.content, tokenizer, targetTokens});
				expect([...coverageViolations(model.content, result.chunks), ...boundViolations(result.chunks, tokenizer, targetTokens)]).toEqual([]);
			}),
			{numRuns: 200},
		);
	});
});
