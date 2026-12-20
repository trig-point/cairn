import {describe, expect, it} from "vitest";
import {
	detectSuffix,
	frontmatterScanLines,
	readFrontmatterStatus,
	setFrontmatterStatus,
	extractH1,
	extractJiraKeys,
	stripFrontmatter,
	stripGateRecords,
} from "./aidb-parser";

describe("detectSuffix", () => {
	it.each([
		["foo-plan.md", "plan"],
		["foo-notes.md", "notes"],
		["foo-investigation.md", "investigation"],
		["foo-analysis.md", "analysis"],
		["foo-research.md", "research"],
		["foo-proposal.md", "proposal"],
		["foo-guide.md", "guide"],
		["foo-pr-review.md", "pr-review"],
		["2026-05-23-billing-sync-transcript.md", "transcript"],
	] as const)("recognizes %s → %s", (basename, expected) => {
		expect(detectSuffix(basename)).toBe(expected);
	});

	it("treats a trailing part named like an Object.prototype member as no suffix (CAI-1903)", () => {
		expect(detectSuffix("2026-09-23-constructor.md")).toBe("none");
		expect(detectSuffix("2026-09-23-toString.md")).toBe("none");
	});

	it("matches a two-token suffix before falling back to the trailing token", () => {
		// "...-pr-review.md" resolves to the two-token suffix, not the bare "review".
		expect(detectSuffix("acme-936-pr-233-styling-pr-review.md")).toBe("pr-review");
		// The bare trailing token "review" is not a recognized suffix on its own.
		expect(detectSuffix("foo-review.md")).toBe("none");
	});
});


const PRESERVED_CORPUS: ReadonlyArray<{name: string; content: string; stripped: string; digest: string}> = [
	{
		name: "no frontmatter at all",
		content: "# Research\n\nBody with no leading fence.\n",
		stripped: "# Research\n\nBody with no leading fence.\n",
		digest: "a17b58f815ba1a4a1715ade9cc7373fc50611fd258c6577cbd54bce6fc527bc8",
	},
	{
		name: "crlf, quoted and folded scalars, no gate record",
		content: "---\r\ntitle: \"Research: quoted\"\r\nsummary: >-\r\n  folded line\r\n  second line\r\n---\r\n# Research\r\n",
		stripped: "---\r\ntitle: \"Research: quoted\"\r\nsummary: >-\r\n  folded line\r\n  second line\r\n---\r\n# Research\r\n",
		digest: "0411c08f65e5e36d7b1acdae8154d5b66dbddfc2a4e58783bdec707b4453f513",
	},
	{
		name: "legacy formatting, single quotes, comment and blank lines, no gate record",
		content: "---\n# a leading comment\ntitle: 'Research'\n\nowner:    cairn\ntags: [alpha,  beta]\n---\n# Body\n\ntext",
		stripped: "---\n# a leading comment\ntitle: 'Research'\n\nowner:    cairn\ntags: [alpha,  beta]\n---\n# Body\n\ntext",
		digest: "8dca57170c4c63e8a23ce6a35ea20d74e48c162312c5e51a948f4495e8a838c3",
	},
	{
		name: "evaluation record only",
		content: "---\ntitle: Research\nverification_evaluation:\n  at: 2026-01-01T00:00:00.000Z\n  content_bound: true\nowner: cairn\n---\n# Body",
		stripped: "---\ntitle: Research\nowner: cairn\n---\n# Body",
		digest: "0164f6ff2d997ebe02d6eef4b36e9fb40149eeed46659fbaa5302fd318eeb7a8",
	},
	{
		name: "nested override record only",
		content: "---\ntitle: Research\nverification_override:\n  identity: stale\n  waived_clusters:\n    - cluster_id: old\n      states:\n        - failed\nowner: cairn\n---\n# Body",
		stripped: "---\ntitle: Research\nowner: cairn\n---\n# Body",
		digest: "0164f6ff2d997ebe02d6eef4b36e9fb40149eeed46659fbaa5302fd318eeb7a8",
	},
	{
		name: "both gate records present",
		content: "---\nverification_evaluation:\n  at: old\ntitle: Research\nverification_override:\n  identity: stale\n---\n# Body",
		stripped: "---\ntitle: Research\n---\n# Body",
		digest: "c35c81755b84a96f45fdc19d78147c1b1d20fc2a6f94b7d551a62d7ee136632b",
	},
	{
		name: "gate record is the only key",
		content: "---\nverification_evaluation:\n  at: old\n---\n# Body",
		stripped: "---\n{}\n---\n# Body",
		digest: "b88b2fd69f2cd5656dc04ef7c6cdcb87c6f1cea1ae7005447f75b316a29021a2",
	},
	{
		name: "block scalar containing a fence, with a gate record",
		content: "---\ntitle: Research\nsummary: |-\n  first line\n  ---\n  last line\nverification_override:\n  identity: stale\n---\n# Body",
		stripped: "---\ntitle: Research\nsummary: |-\n  first line\n  ---\n  last line\n---\n# Body",
		digest: "83061f98b4734912abbff37573b634c565d658327ef8b45a13886742740b247f",
	},
	{
		name: "block scalar containing a fence, no gate record",
		content: "---\ntitle: Research\nsummary: |-\n  first line\n  ---\n  last line\n---\n# Body",
		stripped: "---\ntitle: Research\nsummary: |-\n  first line\n  ---\n  last line\n---\n# Body",
		digest: "83061f98b4734912abbff37573b634c565d658327ef8b45a13886742740b247f",
	},
	{
		name: "anchors and aliases alongside a gate record",
		content: "---\ndefaults: &defaults\n  owner: cairn\nproject: *defaults\nverification_evaluation:\n  at: old\n---\n# Body",
		stripped: "---\ndefaults: &defaults\n  owner: cairn\nproject: *defaults\n---\n# Body",
		digest: "f7438d5e39316be5ba1c4b27bbb81b435c0c208cf7fa35f75f63194d71b3aa33",
	},
	{
		name: "flow mapping style with a gate record",
		content: "---\nmeta: {owner: cairn, phase: R}\nverification_override: {identity: stale}\n---\n# Body",
		stripped: "---\nmeta: { owner: cairn, phase: R }\n---\n# Body",
		digest: "3598893b30a14aa2ee1b109e1c38646490e6ed8ebad019073061d8d5fa86aa93",
	},
	{
		name: "empty frontmatter block",
		content: "---\n---\n# Body",
		stripped: "---\n---\n# Body",
		digest: "7d6003214dfa373cba00dd4b6f72153216093b4a918bcc57b887ca6e468d48b0",
	},
	{
		name: "key that merely starts with the managed prefix",
		content: "---\nverification_evaluation_notes: keep me\ntitle: Research\n---\n# Body",
		stripped: "---\nverification_evaluation_notes: keep me\ntitle: Research\n---\n# Body",
		digest: "12ebb22567ab1ea06b224453c126ea2701daa8307d5ad37d88823d6bd6b01095",
	},
];

/** Same corpus and source for inputs rejected by both helpers. */
const REJECTED_CORPUS: ReadonlyArray<{name: string; content: string; message: string}> = [
	{
		name: "unterminated frontmatter",
		content: "---\nverification_override:\n  identity: x",
		message: "staged document has an unterminated YAML frontmatter block",
	},
	{
		name: "invalid yaml",
		content: "---\ntitle: [unclosed\n---\n# Body",
		message: "staged document has invalid YAML frontmatter: Flow sequence in block collection must be sufficiently indented and end with a ] at line 1, column 17:\n\ntitle: [unclosed\n                ^\n",
	},
	{
		name: "non-mapping frontmatter",
		content: "---\n- just\n- a list\n---\n# Body",
		message: "staged document frontmatter must be a YAML mapping",
	},
];

function thrownMessage(run: () => unknown): string {
	try {
		run();
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
	return "did not throw";
}

describe("splitting the frontmatter helper preserves its pre-split behaviour", () => {
	it.each(PRESERVED_CORPUS.map((row) => [row.name, row] as const))("%s", (_name, row) => {
		expect(stripGateRecords(row.content)).toBe(row.stripped);
	});

	it.each(REJECTED_CORPUS.map((row) => [row.name, row] as const))("rejects %s", (_name, row) => {
		expect(thrownMessage(() => stripGateRecords(row.content))).toBe(row.message);
	});
});

describe("extractJiraKeys", () => {
	it("returns an empty array when no keys are present", () => {
		expect(extractJiraKeys("body with nothing in it")).toEqual([]);
	});

	it("matches multiple distinct keys, in document order", () => {
		expect(extractJiraKeys("ACME-1 then CONTOSO-2")).toEqual(["ACME-1", "CONTOSO-2"]);
	});

	it("dedupes repeated keys", () => {
		expect(extractJiraKeys("ACME-1 ... ACME-1 again ... ACME-1")).toEqual(["ACME-1"]);
	});

	it("requires at least 2 letters in the project prefix", () => {
		// `A-1` would be too short; documents the current regex behavior.
		expect(extractJiraKeys("A-1 should not match but ACME-1 should")).toEqual(["ACME-1"]);
	});
});

describe("extractH1", () => {
	it("returns the first `# ` heading text, trimmed", () => {
		expect(extractH1("# Title\n\nbody")).toBe("Title");
	});

	it("returns null when no h1 is present", () => {
		expect(extractH1("body only\n\nno heading")).toBeNull();
	});
});

describe("stripFrontmatter", () => {
	it("strips a leading frontmatter block and returns the body verbatim", () => {
		expect(stripFrontmatter("---\ntitle: x\n---\nBody")).toBe("Body");
	});

	it("returns content unchanged when the opening delimiter is never closed", () => {
		expect(stripFrontmatter("---\nunclosed")).toBe("---\nunclosed");
	});

	it("tolerates CRLF line endings on the delimiters (Devin #170)", () => {
		expect(stripFrontmatter("---\r\ntitle: x\r\n---\r\nBody")).toBe("Body");
	});
});

describe("frontmatter status", () => {

	it("replaces or deletes a quoted status key instead of leaving it or adding a duplicate", () => {
		const set = setFrontmatterStatus('---\ntrust: trusted\n"status": Idea\n---\n# Doc\n', "Guide");
		expect(set).toBe("---\ntrust: trusted\n\"status\": Guide\n---\n# Doc\n");
		expect(readFrontmatterStatus(set)).toBe("Guide");
		const cleared = setFrontmatterStatus("---\ntrust: trusted\n'status': Idea\n---\n# Doc\n", null);
		expect(cleared).toBe("---\ntrust: trusted\n---\n# Doc\n");
	});

	it("returns the original bytes when there is no status to delete, and adds a block when there is none", () => {
		const content = "---\ntrust:   trusted\n---\n# Doc\n";
		expect(setFrontmatterStatus(content, null)).toBe(content);
		expect(setFrontmatterStatus("# Doc\n", "Idea")).toBe("---\nstatus: Idea\n---\n# Doc\n");
	});

	it("refuses an unterminated block rather than returning it unchanged", () => {
		expect(() => setFrontmatterStatus("---\nstatus: Idea\n# Doc\n", "Guide")).toThrow(/unterminated/u);
	});
});

describe("frontmatterScanLines (CAI-2067)", () => {
	it("gives one line per parsed scalar and per key of a collection, with the nesting as a dotted path, a list item as a value of its key, and the entry's start", () => {
		const content = "---\ntitle: Plan\nreview:\n  owner: ops\n  tags:\n    - alpha\n    - beta\n---\n# Body\n";
		expect(frontmatterScanLines(content)).toEqual([
			{text: "title: Plan", line: 2, column: 1},
			{text: "review: ", line: 3, column: 1},
			{text: "review.owner: ops", line: 4, column: 3},
			{text: "review.tags: ", line: 5, column: 3},
			{text: "review.tags: alpha", line: 6, column: 7},
			{text: "review.tags: beta", line: 7, column: 7},
		]);
	});

	it("reads a folded plain scalar whole, with each run of whitespace collapsed to one space", () => {
		const content = "---\nnote: first half\n  second   half\n---\n";
		expect(frontmatterScanLines(content)).toEqual([{text: "note: first half second half", line: 2, column: 1}]);
	});

	it("reads quoted scalars as parsed, so an escape or a quoted line break comes out as its value", () => {
		const content = '---\ndouble: "say \\"hi\\" \\x41"\nsingle: \'it\'\'s\'\nbroken: "one\\ntwo"\n---\n';
		expect(frontmatterScanLines(content).map((scanLine) => scanLine.text)).toEqual([
			'double: say "hi" A',
			"single: it's",
			"broken: one two",
		]);
	});

	it("reads an alias as the node it names, placed at the alias, in a map, a list and a merge key", () => {
		const content = [
			"---",
			"value: &shared long-shared-value",
			"direct: *shared",
			"listed:",
			"  - *shared",
			"base: &base",
			"  inner: *shared",
			"target:",
			"  <<: *base",
			"---",
		].join("\n");
		expect(frontmatterScanLines(content)).toEqual([
			{text: "value: long-shared-value", line: 2, column: 1},
			{text: "direct: long-shared-value", line: 3, column: 1},
			{text: "listed: ", line: 4, column: 1},
			{text: "listed: long-shared-value", line: 5, column: 5},
			{text: "base: ", line: 6, column: 1},
			{text: "base.inner: long-shared-value", line: 7, column: 3},
			{text: "target: ", line: 8, column: 1},
			{text: "target.<<: ", line: 9, column: 3},
			{text: "target.<<.inner: long-shared-value", line: 9, column: 3},
		]);
	});

	it("finds nothing in a document without frontmatter, and throws on frontmatter it cannot parse", () => {
		expect(frontmatterScanLines("# Just a body\n")).toEqual([]);
		expect(() => frontmatterScanLines("---\ntitle: Plan\n# never closed\n")).toThrow(/unterminated/);
		expect(() => frontmatterScanLines("---\ntitle: [unclosed\n---\n")).toThrow(/invalid YAML/);
	});
});
