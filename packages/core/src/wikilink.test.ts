import {describe, expect, it} from "vitest";
import type {ParsedDoc} from "./aidb-parser";
import {
	buildBacklinkIndex,
	buildWikiResolver,
	splitWikilinks,
} from "./wikilink";

function doc(path: string, h1: string | null = null): ParsedDoc {
	return {
		path,
		basename: path.split("/").pop() ?? path,
		h1,
		suffix: "none",
		jiraKeys: [],
		mtimeMs: 0,
	};
}

describe("splitWikilinks", () => {

	it("parses target, subpath and alias", () => {
		const pieces = splitWikilinks("see [[Foo Bar#Some Heading|the foo]] now");
		expect(pieces).toEqual([
			{type: "text", value: "see "},
			{
				type: "wikilink",
				token: {
					raw: "[[Foo Bar#Some Heading|the foo]]",
					target: "Foo Bar",
					subpath: "Some Heading",
					alias: "the foo",
				},
			},
			{type: "text", value: " now"},
		]);
	});

	it("parses intra-doc heading links (empty target, subpath only)", () => {
		expect((splitWikilinks("[[#Purpose|Purpose]]")[0] as {token: unknown}).token).toEqual({
			raw: "[[#Purpose|Purpose]]",
			target: "",
			subpath: "Purpose",
			alias: "Purpose",
		});
		expect((splitWikilinks("[[#Repo state \u2014 what exists today]]")[0] as {token: unknown}).token).toMatchObject(
			{target: "", subpath: "Repo state \u2014 what exists today", alias: undefined},
		);
	});
});

describe("buildWikiResolver", () => {
	const docs = [
		doc("_global/personal/aidb-hub-tauri/c18-markdown-viewer-options-analysis.md", "C18 Options"),
		doc("notes/Daily Standup.md", "Daily Standup"),
		doc("specs/auth.md", "Authentication Service"),
	];
	const r = buildWikiResolver(docs);

	it("resolves by filename stem, case- and separator-insensitively", () => {
		expect(r.resolve("c18-markdown-viewer-options-analysis")?.path).toBe(
			"_global/personal/aidb-hub-tauri/c18-markdown-viewer-options-analysis.md",
		);
		expect(r.resolve("C18 Markdown Viewer Options Analysis")?.path).toBe(
			"_global/personal/aidb-hub-tauri/c18-markdown-viewer-options-analysis.md",
		);
		expect(r.resolve("daily_standup")?.path).toBe("notes/Daily Standup.md");
	});

	it("resolves by H1 title when filename does not match", () => {
		expect(r.resolve("Authentication Service")?.path).toBe("specs/auth.md");
	});

	it("returns null for an unresolved target", () => {
		expect(r.resolve("does not exist")).toBeNull();
		expect(r.resolve("   ")).toBeNull();
	});

	it("flags ambiguity and picks deterministically (shortest path, then lexical)", () => {
		const amb = buildWikiResolver([doc("z/dupe.md"), doc("a/dupe.md"), doc("aa/dupe.md")]);
		const got = amb.resolve("dupe");
		expect(got).toEqual({path: "a/dupe.md", ambiguous: true});
	});

	it("prefers a path match over a filename collision in another folder", () => {
		const d = [doc("alpha/shared.md"), doc("beta/shared.md")];
		const rr = buildWikiResolver(d);
		expect(rr.resolve("beta/shared")?.path).toBe("beta/shared.md");
	});
});

describe("buildBacklinkIndex", () => {
	const docs = [
		doc("a.md", "A"),
		doc("b.md", "B"),
		doc("c.md", "C"),
	];
	const root = "/vault";
	function bodies(map: Record<string, string>): Map<string, string> {
		const m = new Map<string, string>();
		for (const [rel, body] of Object.entries(map)) m.set(`${root}/${rel}`, body);
		return m;
	}

	it("maps a target to the docs that link it, sorted", () => {
		const idx = buildBacklinkIndex(
			docs,
			bodies({"a.md": "links [[C]]", "b.md": "also [[c]] here", "c.md": "leaf"}),
			root,
		);
		expect(idx.get("c.md")).toEqual(["a.md", "b.md"]);
	});

	it("excludes self-links and unresolved targets", () => {
		const idx = buildBacklinkIndex(
			docs,
			bodies({"a.md": "[[A]] and [[ghost]] and [[B]]", "b.md": "", "c.md": ""}),
			root,
		);
		expect(idx.get("a.md")).toBeUndefined();
		expect(idx.get("b.md")).toEqual(["a.md"]);
	});

	it("ignores wikilinks inside inline and fenced code", () => {
		const idx = buildBacklinkIndex(
			docs,
			bodies({
				"a.md": "real [[B]]\n\n```\n[[C]]\n```\n\ninline `[[C]]`",
				"b.md": "",
				"c.md": "",
			}),
			root,
		);
		expect(idx.get("b.md")).toEqual(["a.md"]);
		expect(idx.get("c.md")).toBeUndefined();
	});
});
