import {describe, expect, it, vi} from "vitest";
import type {ParsedDoc} from "@cairn/core";

// duplicatesOfText embeds the candidate via embedPassages; mock it so tests
// never spin up fastembed. nearDuplicates/normStem/sharedStem touch no embedder.
const embedPassages = vi.fn<(texts: string[]) => Promise<Float32Array[] | null>>();
vi.mock("./embed.ts", () => ({
	denseEnabled: () => true,
	embedPassages: (texts: string[]) => embedPassages(texts),
	embedQuery: () => Float32Array.from([1, 0, 0, 0, 0, 0]),
}));

const {nearDuplicates, duplicatesOfText, sharedStem} = await import("./dedupe.ts");
import type {Corpus} from "./corpus.ts";
import type {VecIndex} from "./hybrid.ts";

const ROOT = "/AIDB";
const LONG = "x".repeat(500); // clears MIN_BODY (400)

/** Unit vector: primary `dim` at cos, the rest of its magnitude parked in `spill`
 *  so two docs sharing a dim get exactly `cos` between them (others orthogonal). */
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

/** Build a Corpus + matching VecIndex from [path, vec, body] rows (docIdx = order). */
function fixture(rows: {path: string; vec: Float32Array; body?: string}[]): {corpus: Corpus; index: VecIndex} {
	const docs = rows.map((r) => doc(r.path));
	const bodies = new Map<string, string>();
	rows.forEach((r) => bodies.set(`${ROOT}/${r.path}`, r.body ?? LONG));
	const corpus: Corpus = {root: ROOT, docs, bodies, topics: [], coverageFailures: []};
	const index: VecIndex = {docs, chunks: rows.map((r, i) => ({docIdx: i, vec: r.vec, text: ""}))};
	return {corpus, index};
}

describe("sharedStem", () => {
	it("ignores the report suffix when comparing a rollout with its follow-up", () => {
		expect(sharedStem("2026-05-23-fleet-rollout-report.md", "fleet-rollout-followup-notes.md")).toBe(true);
	});

	it("is true when one normalized stem is a -boundary prefix of the other", () => {
		expect(sharedStem("billing-backend.md", "billing-backend-followups.md")).toBe(true);
		expect(sharedStem("guide.md", "guide-ultra.md")).toBe(false); // "guide" is a kind → empty stem
		expect(sharedStem("turtle-content-guide.md", "turtle-content-guide-ultra.md")).toBe(true);
	});

	it("is true for an identical stem in two folders", () => {
		expect(sharedStem("scorecard.md", "scorecard.md")).toBe(true);
	});

	it("rejects template collisions whose stems merely share a genre token", () => {
		expect(sharedStem("acme-879-summary-pr-review.md", "acme-883-customer-pr-review.md")).toBe(false);
		expect(sharedStem("rfc-api-comms-review.md", "rfc-frontend-arch-review.md")).toBe(false);
	});
});

describe("nearDuplicates", () => {
	it("flags near-identical pairs on cosine alone (no shared stem required)", () => {
		const {corpus, index} = fixture([
			{path: "p/react-2025.md", vec: v(0, 1)},
			{path: "p/utterly-unrelated-name.md", vec: v(0, 0.98)}, // cos 0.98, different stem
		]);
		const pairs = nearDuplicates(corpus, index);
		expect(pairs).toHaveLength(1);
		expect(pairs[0].tier).toBe("near-identical");
		expect(pairs[0].cosine).toBeCloseTo(0.98, 4);
	});

	it("flags mid-band pairs only WITH a shared stem (possible-overlap)", () => {
		const {corpus, index} = fixture([
			{path: "p/billing-backend.md", vec: v(1, 1)},
			{path: "p/billing-backend-followups.md", vec: v(1, 0.95)}, // cos 0.95 + shared stem
		]);
		const pairs = nearDuplicates(corpus, index);
		expect(pairs).toHaveLength(1);
		expect(pairs[0].tier).toBe("possible-overlap");
	});

	it("rejects a mid-band pair without a shared stem (template collision)", () => {
		const {corpus, index} = fixture([
			{path: "p/summary-pr-review.md", vec: v(2, 1)},
			{path: "p/customer-pr-review.md", vec: v(2, 0.95)}, // cos 0.95, NO shared stem
		]);
		expect(nearDuplicates(corpus, index)).toHaveLength(0);
	});

	it("excludes the handoff genre even at cosine 1.0", () => {
		const {corpus, index} = fixture([
			{path: "p/handoffs/2026-01-01-a-handoff.md", vec: v(3, 1)},
			{path: "p/handoffs/2026-01-02-b-handoff.md", vec: v(3, 1)},
		]);
		expect(nearDuplicates(corpus, index)).toHaveLength(0);
	});

});

describe("duplicatesOfText", () => {
	it("returns the near-dups of a candidate's content, excluding its own path", async () => {
		const {corpus, index} = fixture([
			{path: "p/alpha.md", vec: v(0, 1)},
			{path: "p/alpha-old.md", vec: v(0, 1)}, // identical vector to alpha
		]);
		embedPassages.mockResolvedValueOnce([v(0, 1)]);
		const hits = await duplicatesOfText(corpus, index, LONG, "alpha.md", "p/alpha.md");
		expect(hits).not.toBeNull();
		expect(hits).toHaveLength(1); // alpha.md itself excluded
		expect(hits?.[0].path).toBe("p/alpha-old.md");
		expect(hits?.[0].tier).toBe("near-identical");
	});

});
