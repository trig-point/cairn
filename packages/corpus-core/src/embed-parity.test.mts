/*
 * Embedding parity for the pinned dense model (CAI-2456). The fixture holds vectors from
 * fastembed 2.1.0's own bge-small-en-v1.5 cache, the model existing indexes were built with;
 * the pinned source must reproduce each one, or those indexes stop matching their queries.
 *
 * The model is 133 MB and tests never touch the network, so the comparison needs a cache
 * that already holds the pinned files: set CAIRN_DENSE_PARITY_CACHE to it. Without one the
 * comparison is skipped by name.
 */
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {describe, it} from "node:test";

const MIN_PARITY_COSINE = 0.99999;

interface FixtureEntry {
	text: string;
	vector: string;
}

interface ParityReading {
	kind: "passage" | "query";
	actual: Float32Array;
	expected: Float32Array;
}

function decodeVector(encoded: string): Float32Array {
	const bytes = Buffer.from(encoded, "base64");
	return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / Float32Array.BYTES_PER_ELEMENT);
}

function cosine(left: Float32Array, right: Float32Array): number {
	let dot = 0;
	let leftNorm = 0;
	let rightNorm = 0;
	for (let position = 0; position < left.length; position++) {
		dot += left[position] * right[position];
		leftNorm += left[position] * left[position];
		rightNorm += right[position] * right[position];
	}
	return dot / Math.sqrt(leftNorm * rightNorm);
}

/** Every reading below the bound, plus any dimension mismatch, as one list to assert once. */
function parityViolations(readings: ParityReading[]): string[] {
	const violations: string[] = [];
	readings.forEach(({kind, actual, expected}, index) => {
		if (actual.length !== expected.length) {
			violations.push(`${kind} ${index}: ${actual.length} dimensions, expected ${expected.length}`);
			return;
		}
		const similarity = cosine(actual, expected);
		if (!(similarity >= MIN_PARITY_COSINE)) violations.push(`${kind} ${index}: cosine ${similarity}`);
	});
	return violations;
}

const fixture = JSON.parse(await readFile(new URL("./fixtures/dense-parity-vectors.json", import.meta.url), "utf8")) as {
	passages: FixtureEntry[];
	queries: FixtureEntry[];
};

void describe("dense model parity with the cached fastembed model", () => {

	void it("reproduces every fixture vector from the pinned source", async (context) => {
		const parityCache = process.env.CAIRN_DENSE_PARITY_CACHE;
		if (parityCache === undefined || parityCache === "") {
			context.skip("CAIRN_DENSE_PARITY_CACHE is not set: no local copy of the pinned model to compare");
			return;
		}
		process.env.CAIRN_FASTEMBED_CACHE = parityCache;
		delete process.env.CAIRN_DISABLE_DENSE;
		const {embedPassages, embedQuery, embedderUnavailable} = await import("./embed.ts");

		const passageVectors = await embedPassages(fixture.passages.map((entry) => entry.text));
		assert.ok(passageVectors !== null, `the embedder did not load (unavailable: ${embedderUnavailable()})`);
		const readings: ParityReading[] = fixture.passages.map(
			(entry, index) => ({kind: "passage", actual: passageVectors[index], expected: decodeVector(entry.vector)}),
		);
		for (const entry of fixture.queries) {
			const queryVector = await embedQuery(entry.text);
			assert.ok(queryVector !== null, "the embedder failed while embedding a query");
			readings.push({kind: "query", actual: queryVector, expected: decodeVector(entry.vector)});
		}

		const cosines = readings.map(({actual, expected}) => cosine(actual, expected));
		context.diagnostic(`min cosine ${Math.min(...cosines)} over ${readings.length} texts`);
		assert.deepEqual(parityViolations(readings), []);
	});
});
