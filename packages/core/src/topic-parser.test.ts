import {describe, expect, it} from "vitest";
import {parseFrontmatter, parseTopic, splitFrontmatter} from "./topic-parser";

const T0 = 1700000000000;

describe("splitFrontmatter", () => {

	it("returns null frontmatter when closing delim is missing", () => {
		expect(splitFrontmatter("---\ntitle: x\nno-close")).toMatchObject({frontmatter: null});
	});

	it("splits a well-formed frontmatter + body", () => {
		const {frontmatter, body} = splitFrontmatter("---\ntitle: Billing\n---\nThe body.");
		expect(frontmatter).toBe("title: Billing");
		expect(body).toBe("The body.");
	});

	it("handles CRLF line endings in the opening delim", () => {
		const {frontmatter} = splitFrontmatter("---\r\ntitle: x\n---\nbody");
		expect(frontmatter).toBe("title: x");
	});
});

describe("parseFrontmatter", () => {

	it("strips matched double quotes around scalar values", () => {
		expect(parseFrontmatter('title: "Quoted Title"')).toMatchObject({title: "Quoted Title"});
	});

	it("parses scalar + two lists together", () => {
		const fm = parseFrontmatter(
			"title: Billing\ndocs:\n  - a.md\ntickets:\n  - ACME-1\n  - ACME-2",
		);
		expect(fm).toEqual({title: "Billing", docs: ["a.md"], tickets: ["ACME-1", "ACME-2"]});
	});

	it("parses the C37 `color` scalar", () => {
		expect(parseFrontmatter("title: T\ncolor: rose").color).toBe("rose");
	});
});

describe("parseTopic", () => {
	const path = "/root/_topics/billing-sync.md";
	const fullFile =
		"---\n" +
		"title: Billing Sync Regroup\n" +
		"docs:\n  - _global/x/a-notes.md\n" +
		"tickets:\n  - acme-101\n  - ACME-102\n" +
		"---\n" +
		"Free-form prose.";

	it("returns a complete ParsedTopic for a valid file", () => {
		expect(parseTopic(path, fullFile, T0)).toEqual({
			slug: "billing-sync",
			title: "Billing Sync Regroup",
			docs: ["_global/x/a-notes.md"],
			tickets: ["ACME-101", "ACME-102"],
			body: "Free-form prose.",
			mtimeMs: T0,
		});
	});

	it("falls back to slug-as-title when title is empty", () => {
		const noTitle = "---\ndocs: []\n---\nbody";
		const t = parseTopic("/root/_topics/no-title.md", noTitle, T0);
		expect(t?.title).toBe("no-title");
	});

	it("returns null when the file has no frontmatter", () => {
		expect(parseTopic(path, "# Just markdown, no manifest.", T0)).toBeNull();
	});

	it("returns a topic with empty arrays when docs/tickets are omitted", () => {
		const t = parseTopic(path, "---\ntitle: Bare\n---\n", T0);
		expect(t?.docs).toEqual([]);
		expect(t?.tickets).toEqual([]);
	});
});
