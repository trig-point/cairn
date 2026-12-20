import {describe, expect, it} from "vitest";
import {editDocSection, SectionNotFoundError, WholeBodyReplaceError} from "./doc-edit";

const DOC = [
	"# Title",
	"",
	"intro line",
	"",
	"## Summary",
	"old shallow summary",
	"",
	"### Detail",
	"sub content",
	"",
	"## Notes",
	"a note",
	"",
].join("\n");

describe("editDocSection: replace", () => {
	it("returns content verbatim, ignoring section", () => {
		expect(editDocSection(DOC, {mode: "replace", content: "brand new body"})).toBe("brand new body");
	});
});

describe("editDocSection: replace_section", () => {
	it("replaces the section body up to the next same-level heading, keeping the heading", () => {
		const out = editDocSection(DOC, {
			mode: "replace_section",
			section: "Summary",
			content: "much deeper, more substantial summary",
		});
		expect(out).toContain("## Summary\nmuch deeper, more substantial summary");
		// The Summary section spanned through its ### Detail subsection, which is
		// part of the section (deeper) and is therefore replaced.
		expect(out).not.toContain("old shallow summary");
		expect(out).not.toContain("### Detail");
		// Sibling section untouched.
		expect(out).toContain("## Notes\na note");
	});

	it("matches heading case-insensitively and tolerates leading # markers", () => {
		const out = editDocSection(DOC, {mode: "replace_section", section: "## summary", content: "x"});
		expect(out).toContain("## Summary\nx");
	});

	it("does not treat a # inside a fenced code block as a heading boundary", () => {
		const fenced = ["## A", "before", "```", "## NotAHeading", "```", "after", "## B", "b body"].join("\n");
		const out = editDocSection(fenced, {mode: "replace_section", section: "A", content: "NEW"});
		// The whole A section (including the fenced ## NotAHeading) is replaced; B stays.
		expect(out).toBe(["## A", "NEW", "## B", "b body"].join("\n"));
	});
});

describe("editDocSection: append_section", () => {

	it("keeps existing section content (non-destructive)", () => {
		const out = editDocSection(DOC, {mode: "append_section", section: "Summary", content: "addendum"});
		expect(out).toContain("old shallow summary");
		expect(out).toContain("### Detail");
		expect(out).toContain("addendum");
		// addendum lands after the subsection, before ## Notes.
		expect(out.indexOf("sub content")).toBeLessThan(out.indexOf("addendum"));
		expect(out.indexOf("addendum")).toBeLessThan(out.indexOf("## Notes"));
	});
});

describe("editDocSection: SectionNotFoundError", () => {
	it("throws with the available heading list for an unknown section", () => {
		try {
			editDocSection(DOC, {mode: "replace_section", section: "Nope", content: "x"});
			throw new Error("should have thrown");
		} catch (e) {
			expect(e).toBeInstanceOf(SectionNotFoundError);
			expect((e as SectionNotFoundError).available).toEqual(["Title", "Summary", "Detail", "Notes"]);
		}
	});
});

describe("editDocSection: CAI-379: replace_section must not wipe the document", () => {
	// This exact call destroyed two real docs: a 168KB plan (2026-07-04) and a 188KB scorecard
	// (2026-07-12), each reduced to ~1.2KB and then PROMOTED over the live copy, on a corpus with no
	// version history. A title-H1's section runs to EOF, so replacing it discards the whole body.
	it("refuses replace_section on the title H1 (its section spans the entire document)", () => {
		expect(() => editDocSection(DOC, {mode: "replace_section", section: "Title", content: "banner"})).toThrow(
			WholeBodyReplaceError,
		);
	});

	it("STILL ALLOWS append_section on the title H1: that is the non-destructive way to add a banner", () => {
		const out = editDocSection(DOC, {mode: "append_section", section: "Title", content: "banner"});
		expect(out).toContain("banner");
		expect(out).toContain("old shallow summary"); // the body survives
		expect(out).toContain("a note");
	});

	it("allows replace_section on an H1 that is NOT the last one (its section is bounded)", () => {
		const twoTitles = ["# One", "first body", "", "# Two", "second body"].join("\n");
		const out = editDocSection(twoTitles, {mode: "replace_section", section: "One", content: "replaced"});
		expect(out).toContain("replaced");
		expect(out).not.toContain("first body");
		expect(out).toContain("second body"); // the second H1's content is untouched
	});

	it("allows replace_section on a LATER H1 even though its section runs to EOF: it is not the title", () => {
		// Only the FIRST heading's section is the whole document. A trailing H1 is a legitimate final
		// section; refusing it would block real work, and a guard that blocks real work gets disabled.
		// [Devin, #284]
		const twoTitles = ["# One", "first body", "", "# Two", "second body"].join("\n");
		const out = editDocSection(twoTitles, {mode: "replace_section", section: "Two", content: "replaced"});
		expect(out).toContain("replaced");
		expect(out).not.toContain("second body");
		expect(out).toContain("first body"); // everything before the trailing H1 survives
	});
});
