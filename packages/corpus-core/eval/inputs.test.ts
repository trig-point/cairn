import {describe, expect, it} from "vitest";

import {EvalError, type EvalErrorCode} from "./errors.ts";
import {
	assertLabelsKnown,
	parseLabels,
	parseQuerySet,
	selectSplit,
} from "./inputs.ts";

const QUERIES = [
	'{"id":"q1","query":"where is the vector cache","split":"dev","tags":["hard"]}',
	'{"id":"q2","query":"CAI-221","split":"test","tags":["exact-identifier","easy"]}',
	'{"id":"q3","query":"fsync policy","split":"dev"}',
].join("\n");

const LABELS = [
	'{"query_id":"q1","doc":"_global/a.md","grade":2}',
	'{"query_id":"q1","doc":"_global/b.md","grade":0}',
	'{"query_id":"q2","doc":"_global/c.md","grade":1}',
].join("\n");

function refusal(action: () => unknown): EvalErrorCode {
	try {
		action();
	} catch (error) {
		if (error instanceof EvalError) return error.code;
		throw error;
	}
	throw new Error("expected a named refusal and the input was accepted");
}

describe("the query-set loader", () => {
	it("reads ids, text, split and tags, defaulting tags to none", () => {
		expect(parseQuerySet(QUERIES, "queries.jsonl")).toStrictEqual([
			{id: "q1", query: "where is the vector cache", split: "dev", tags: ["hard"]},
			{id: "q2", query: "CAI-221", split: "test", tags: ["exact-identifier", "easy"]},
			{id: "q3", query: "fsync policy", split: "dev", tags: []},
		]);
	});

	it("selects one split, or all, and refuses a split with no queries", () => {
		const queries = parseQuerySet(QUERIES, "queries.jsonl");
		expect(selectSplit(queries, "dev").map((query) => query.id)).toStrictEqual(["q1", "q3"]);
		expect(selectSplit(queries, "all")).toHaveLength(3);
		expect(refusal(() => selectSplit(queries.slice(0, 1), "test"))).toBe("EMPTY_QUERY_SET");
	});
});

describe("the label loader", () => {
	it("reads graded pairs", () => {
		expect(parseLabels(LABELS, "labels.jsonl")).toStrictEqual([
			{queryId: "q1", doc: "_global/a.md", grade: 2},
			{queryId: "q1", doc: "_global/b.md", grade: 0},
			{queryId: "q2", doc: "_global/c.md", grade: 1},
		]);
	});

	it("refuses labels for a query the query set does not define", () => {
		const queries = parseQuerySet(QUERIES, "queries.jsonl");
		const labels = parseLabels(`${LABELS}\n{"query_id":"q9","doc":"_global/a.md","grade":1}`, "labels.jsonl");
		const ids = queries.map((query) => query.id);
		expect(refusal(() => assertLabelsKnown(labels, ids, "labels.jsonl"))).toBe("UNKNOWN_LABEL_QUERY");
		expect(() => assertLabelsKnown(parseLabels(LABELS, "labels.jsonl"), ids, "labels.jsonl")).not.toThrow();
	});
});
