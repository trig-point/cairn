import fastCheck from "fast-check";
import {describe, expect, it} from "vitest";
import {validateDocConvention} from "./doc-taxonomy";

interface KeySpec {
	key: string;
	values: readonly string[];
	required: boolean;
	// Flow sequences are only ever written inline, to keep the generated documents simple.
	multilineOk: boolean;
}

interface KindRow {
	path: string;
	keys: readonly KeySpec[];
}

const ROWS: readonly KindRow[] = [
	{
		path: "_global/personal/proj/transcripts/2026-05-23-x-transcript.md",
		keys: [
			{key: "meeting_date", values: ["2026-05-23"], required: true, multilineOk: true},
			{key: "DataClass", values: ["restricted", "internal"], required: true, multilineOk: true},
			{key: "meeting_id", values: ["abc123"], required: false, multilineOk: true},
		],
	},
	{
		path: "_global/personal/proj/logbooks/2026-05-23-x-logbook.md",
		keys: [
			{key: "tier", values: ["micro"], required: true, multilineOk: true},
			{key: "outcome", values: ["to-standard"], required: false, multilineOk: true},
		],
	},
	{
		path: "_global/personal/proj/postmortems/2026-05-23-x-postmortem.md",
		keys: [
			{key: "severity", values: ["high", "medium"], required: true, multilineOk: true},
			{key: "symptom", values: ["login loops"], required: true, multilineOk: true},
			{key: "root_cause_category", values: ["race", "logic"], required: true, multilineOk: true},
			{key: "affected_components", values: ["auth"], required: true, multilineOk: true},
			{key: "affects_stack", values: ["[sqlite-wal]"], required: true, multilineOk: false},
			{key: "pub", values: ["draft", "published"], required: true, multilineOk: true},
		],
	},
];

const SHAPES = ["inline", "comment", "indented", "literal", "empty"] as const;
type Shape = (typeof SHAPES)[number];

const documentArbitrary = fastCheck.constantFrom(...ROWS).chain((row) =>
	fastCheck.record({
		row: fastCheck.constant(row),
		// A random subset in random order, so any key (required or not) can land last.
		picked: fastCheck.shuffledSubarray([...row.keys]),
		choices: fastCheck.array(
			fastCheck.record({valueIndex: fastCheck.nat(), shape: fastCheck.constantFrom(...SHAPES)}),
			{minLength: row.keys.length, maxLength: row.keys.length},
		),
	}),
);

function renderLines(picked: readonly KeySpec[], choices: readonly {valueIndex: number; shape: Shape}[]): string[] {
	return picked.flatMap((spec, index) => {
		const choice = choices[index];
		const value = choice === undefined ? undefined : spec.values[choice.valueIndex % spec.values.length];
		if (choice === undefined || value === undefined) throw new Error(`generator gave no choice for ${spec.key}`);
		const shape: Shape = spec.multilineOk || choice.shape === "comment" || choice.shape === "empty" ? choice.shape : "inline";
		switch (shape) {
			case "indented":
				return [`${spec.key}:`, `  ${value}`];
			case "literal":
				return [`${spec.key}: |`, `  ${value}`];
			case "comment":
				return [`${spec.key}: ${value} # note`];
			case "empty":
				return [`${spec.key}:`];
			case "inline":
				return [`${spec.key}: ${value}`];
		}
	});
}

describe("validateDocConvention line endings", () => {
	it("gives the same verdict for LF and CRLF frontmatter", () => {
		let requiredKeyLast = 0;
		let requiredKeyLastClean = 0;
		let emptyValueLast = 0;
		let sawErrors = 0;
		let sawClean = 0;

		fastCheck.assert(
			fastCheck.property(documentArbitrary, ({row, picked, choices}) => {
				const lines = renderLines(picked, choices);
				const lfContent = ["---", ...lines, "---", "# Body"].join("\n");
				const crlfContent = lfContent.replace(/\n/g, "\r\n");

				const lfResult = validateDocConvention(row.path, lfContent);
				const crlfResult = validateDocConvention(row.path, crlfContent);

				const requiredLast = picked.at(-1)?.required === true;
				if (requiredLast) requiredKeyLast += 1;
				if (requiredLast && lfResult.errors.length === 0) requiredKeyLastClean += 1;
				if (lines.at(-1)?.endsWith(":") === true) emptyValueLast += 1;
				if (lfResult.errors.length > 0) sawErrors += 1;
				else sawClean += 1;

				expect(crlfResult).toEqual(lfResult);
			}),
			{numRuns: 100, seed: 20261019},
		);

		// The verdict comparison only proves something if generation reaches a required key on the last line,
		// including an empty value.
		expect(requiredKeyLast).toBeGreaterThan(0);
		expect(requiredKeyLastClean).toBeGreaterThan(0);
		expect(emptyValueLast).toBeGreaterThan(0);
		expect(sawErrors).toBeGreaterThan(0);
		expect(sawClean).toBeGreaterThan(0);
	});
});
