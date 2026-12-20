import {describe, expect, it} from "vitest";
import {parseTopic} from "./topic-parser";
import {
	addDocPath,
	isValidSlug,
	serializeTopicFile,
	slugify,
} from "./topic-writer";

const ABS = "/Users/x/Desktop/AIDB/_topics/billing-sync.md";

/** Round-trip a serialized file back through the parser for structural assertions. */
function reparse(content: string) {
	return parseTopic(ABS, content, 0)!;
}

describe("serializeTopicFile", () => {

	it("round-trips title, docs, tickets, and body through parseTopic", () => {
		const out = serializeTopicFile(
			{
				title: "Billing Sync Regroup",
				docs: ["_global/personal/aidb-hub/aidb-hub-plan.md", "_global/x/notes.md"],
				tickets: ["ACME-101", "ACME-102"],
			},
			"Free-form prose.\n\nSecond paragraph.",
		);
		const parsed = reparse(out);
		expect(parsed.title).toBe("Billing Sync Regroup");
		expect(parsed.docs).toEqual([
			"_global/personal/aidb-hub/aidb-hub-plan.md",
			"_global/x/notes.md",
		]);
		expect(parsed.tickets).toEqual(["ACME-101", "ACME-102"]);
		expect(parsed.body.trim()).toBe("Free-form prose.\n\nSecond paragraph.");
	});

	it("quotes a title containing a colon-space so it round-trips", () => {
		const out = serializeTopicFile({title: "Billing: the regroup", docs: [], tickets: []}, "");
		expect(out).toContain('title: "Billing: the regroup"');
		expect(reparse(out).title).toBe("Billing: the regroup");
	});
});

describe("order round-trip + setTopicOrder", () => {
	const ABS_X = "/Users/x/Desktop/AIDB/_topics/x.md";
	const baseTopic = () => ({
		slug: "x",
		title: "X",
		docs: [],
		tickets: [],
		body: "",
		mtimeMs: 0,
	});

	it("serializes + reparses `order` for a topic that has one", () => {
		const out = serializeTopicFile(
			{title: "X", docs: [], tickets: [], order: 100},
			"",
		);
		expect(out).toContain("\norder: 100\n");
		const parsed = parseTopic(ABS_X, out, 0)!;
		expect(parsed.order).toBe(100);
	});

	it("quotes a hex `color` so the leading # isn't read as a YAML comment (CAI-299)", () => {
		const out = serializeTopicFile({title: "X", docs: [], tickets: [], color: "#e0518a"}, "");
		expect(out).toContain('\ncolor: "#e0518a"\n');
		expect(parseTopic(ABS_X, out, 0)!.color).toBe("#e0518a");
	});

	it("color survives a membership mutation (the modelled-fields trap)", () => {
		// Simulate the store's read→transform→write cycle: a colored topic that
		// gains a doc must keep its color after re-serialization.
		const colored = {...baseTopic(), color: "teal"};
		const mutated = addDocPath(colored, "_global/x/doc.md");
		const out = serializeTopicFile(
			{
				title: mutated.title,
				docs: mutated.docs,
				tickets: mutated.tickets,
				...(mutated.color !== undefined ? {color: mutated.color} : {}),
			},
			mutated.body,
		);
		const parsed = parseTopic(ABS_X, out, 0)!;
		expect(parsed.color).toBe("teal");
		expect(parsed.docs).toContain("_global/x/doc.md");
	});
});

describe("membership transforms", () => {
	const base = parseTopic(
		ABS,
		"---\ntitle: T\ndocs:\n  - a.md\ntickets:\n  - ABC-1\n---\nbody",
		0,
	)!;

	it("addDocPath appends a new path", () => {
		expect(addDocPath(base, "b.md").docs).toEqual(["a.md", "b.md"]);
	});

	it("addDocPath is a no-op for a path already present", () => {
		expect(addDocPath(base, "a.md")).toBe(base);
	});
});

describe("slugify / isValidSlug", () => {

	it("strips punctuation and collapses dashes", () => {
		expect(slugify("Foo: Bar \u2014 Baz!! (v2)")).toBe("foo-bar-baz-v2");
	});

	it("returns empty for an all-punctuation title", () => {
		expect(slugify("!!! ???")).toBe("");
	});

	it("accepts well-formed slugs", () => {
		expect(isValidSlug("billing-sync")).toBe(true);
		expect(isValidSlug("abc123")).toBe(true);
		expect(isValidSlug("a")).toBe(true);
	});

	it("rejects empty, leading-dash, uppercase, and path-y slugs", () => {
		expect(isValidSlug("")).toBe(false);
		expect(isValidSlug("-x")).toBe(false);
		expect(isValidSlug("Billing")).toBe(false);
		expect(isValidSlug("a/b")).toBe(false);
		expect(isValidSlug("a.b")).toBe(false);
		expect(isValidSlug("a b")).toBe(false);
	});
});
