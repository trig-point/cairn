import {describe, expect, it, vi} from "vitest";
import type {ParsedDoc, ParsedTopic} from "@cairn/core";

const embedPassages = vi.fn<(texts: string[]) => Promise<Float32Array[] | null>>();
vi.mock("./embed.ts", () => ({
	embedPassages: (texts: string[]) => embedPassages(texts),
}));

const {extractTags, suggestLabelsForDoc, suggestLabelsForVector, suggestLabelsScan} = await import("./labels.ts");
import type {Corpus} from "./corpus.ts";
import type {VecIndex} from "./hybrid.ts";

const ROOT = "/AIDB";

/** Unit vector: primary `dim` at `cos`, remainder parked in a spill dim so dot
 *  with v(dim,1) is exactly `cos` and any other dim is orthogonal (cos 0). */
function v(dim: number, cos = 1, spill = 5): Float32Array {
	const a = new Float32Array(6);
	a[dim] = cos;
	a[spill] = Math.sqrt(Math.max(0, 1 - cos * cos));
	return a;
}

function doc(path: string): ParsedDoc {
	const basename = path.slice(path.lastIndexOf("/") + 1);
	return {path, basename, h1: null, suffix: "notes", jiraKeys: [], mtimeMs: 0};
}

function topic(slug: string, docs: string[]): ParsedTopic {
	return {slug, title: slug, docs, tickets: [], body: "", mtimeMs: 0};
}

/** Build a Corpus + matching VecIndex. Each row's body is synthesised frontmatter
 *  carrying `tags` (so extractTags picks them up); topics are passed separately. */
function fixture(
	rows: {path: string; vec: Float32Array; tags?: string[]}[],
	topics: ParsedTopic[] = [],
): {corpus: Corpus; index: VecIndex} {
	const docs = rows.map((r) => doc(r.path));
	const bodies = new Map<string, string>();
	rows.forEach((r) => {
		const fm = r.tags && r.tags.length ? `---\ntags: [${r.tags.join(", ")}]\n---\n` : "";
		bodies.set(`${ROOT}/${r.path}`, `${fm}body`);
	});
	const corpus: Corpus = {root: ROOT, docs, bodies, topics, coverageFailures: []};
	const index: VecIndex = {docs, chunks: rows.map((r, i) => ({docIdx: i, vec: r.vec, text: ""}))};
	return {corpus, index};
}

describe("extractTags", () => {
	it("parses an inline array, lowercasing + de-quoting + de-duping", () => {
		expect(extractTags(`---\ntags: [Apartment, "living-room", apartment]\n---\nbody`)).toEqual([
			"apartment",
			"living-room",
		]);
	});

	it("parses a block list", () => {
		expect(extractTags(`---\ntags:\n  - alpha\n  - Beta\n---\nbody`)).toEqual(["alpha", "beta"]);
	});

	it("parses CRLF frontmatter identically", () => {
		expect(extractTags(`---\r\ntags: [a, b]\r\n---\r\nbody`)).toEqual(["a", "b"]);
	});
});

describe("suggestLabelsForDoc: gap-finder", () => {
	it("scores an ad-hoc vector through the shared core", () => {
		const {corpus, index} = fixture([
			{path: "n1.md", vec: v(0, 0.85), tags: ["shared"]},
			{path: "n2.md", vec: v(0, 0.84), tags: ["shared"]},
		]);
		const out = suggestLabelsForVector(corpus, index, v(0, 1), new Set<string>());
		expect(out).toMatchObject([{kind: "tag", value: "shared", support: 2}]);
	});

	it("suggests a tag ≥2 near neighbours carry that the anchor lacks", () => {
		const {corpus, index} = fixture([
			{path: "t.md", vec: v(0, 1)}, // anchor, untagged
			{path: "n1.md", vec: v(0, 0.8), tags: ["shared"]},
			{path: "n2.md", vec: v(0, 0.79), tags: ["shared"]},
			{path: "far.md", vec: v(1, 1), tags: ["irrelevant"]}, // orthogonal → cos 0, filtered
		]);
		const out = suggestLabelsForDoc(corpus, index, "t.md");
		expect(out).toHaveLength(1);
		expect(out?.[0]).toMatchObject({kind: "tag", value: "shared", support: 2, tier: "strong"});
		expect(out?.[0].confidence).toBeCloseTo(0.795, 3);
		expect(out?.[0].exemplars).toEqual(["n1.md", "n2.md"]); // sorted by cosine desc
		// the orthogonal doc's tag never surfaces
		expect(out?.some((s) => s.value === "irrelevant")).toBe(false);
	});

	it("never suggests a label the anchor already has (it's a gap-finder)", () => {
		const {corpus, index} = fixture([
			{path: "t.md", vec: v(0, 1), tags: ["owned"]},
			{path: "n1.md", vec: v(0, 0.9), tags: ["owned"]},
			{path: "n2.md", vec: v(0, 0.9), tags: ["owned"]},
		]);
		expect(suggestLabelsForDoc(corpus, index, "t.md")).toEqual([]);
	});

	it("suggests topic membership from neighbours' topics", () => {
		const {corpus, index} = fixture(
			[
				{path: "t.md", vec: v(0, 1)},
				{path: "n1.md", vec: v(0, 0.85)},
				{path: "n2.md", vec: v(0, 0.85)},
			],
			[topic("billing-sync", ["n1.md", "n2.md"])],
		);
		const out = suggestLabelsForDoc(corpus, index, "t.md");
		expect(out?.[0]).toMatchObject({kind: "topic", value: "billing-sync", support: 2});
	});

});

describe("suggestLabelsScan", () => {
	it("flattens suggestions across docs, tagged with their path, sorted by confidence", () => {
		const {corpus, index} = fixture([
			{path: "a.md", vec: v(0, 1)},
			{path: "a1.md", vec: v(0, 0.9), tags: ["acluster"]},
			{path: "a2.md", vec: v(0, 0.9), tags: ["acluster"]},
			{path: "b.md", vec: v(1, 1)},
			{path: "b1.md", vec: v(1, 0.75), tags: ["bcluster"]},
			{path: "b2.md", vec: v(1, 0.75), tags: ["bcluster"]},
		]);
		const scan = suggestLabelsScan(corpus, index);
		// a.md gets acluster (0.9 strong); b.md gets bcluster (0.75 likely);
		// a1/a2 also see each other's tag (they share it → already-have → none new
		// except the anchor lacking it... a1 has acluster, so no).
		const forA = scan.find((s) => s.path === "a.md");
		const forB = scan.find((s) => s.path === "b.md");
		expect(forA).toMatchObject({value: "acluster", path: "a.md"});
		expect(forB).toMatchObject({value: "bcluster", path: "b.md"});
		// confidence-sorted: a.md's 0.9 precedes b.md's 0.75
		expect(scan.findIndex((s) => s.path === "a.md")).toBeLessThan(scan.findIndex((s) => s.path === "b.md"));
	});
});
