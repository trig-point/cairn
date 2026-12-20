import {describe, expect, it} from "vitest";
import type {ParsedDoc} from "./aidb-parser";
import {buildBm25Index, scoreBm25, tokenize} from "./bm25";

interface Entry {
	doc: ParsedDoc;
	body: string;
}

function doc(path: string, h1: string, body: string): Entry {
	const basename = path.slice(path.lastIndexOf("/") + 1);
	return {doc: {path, basename, h1, suffix: "notes", jiraKeys: [], mtimeMs: 0}, body};
}

/** Build an index over the entries, resolving bodies by path. */
function indexOf(...entries: Entry[]) {
	const bodies = new Map(entries.map((e) => [e.doc.path, e.body]));
	return buildBm25Index(
		entries.map((e) => e.doc),
		(d) => bodies.get(d.path) ?? "",
	);
}

describe("tokenize", () => {

	it("splits a hyphenated ticket key into parts (mirrors baseline.py)", () => {
		expect(tokenize("CAI-118")).toEqual(["cai", "118"]);
	});
});

describe("scoreBm25", () => {
	it("only scores docs containing a query token", () => {
		const index = indexOf(
			doc("a.md", "Widgets", "all about the widget subsystem"),
			doc("b.md", "Gadgets", "all about the gadget subsystem"),
		);
		const ranked = scoreBm25(index, "widget");
		expect(ranked.map((r) => r.doc.path)).toEqual(["a.md"]);
	});

	it("weights a filename/title hit above a body-only hit", () => {
		// "alpha" is in a.md's filename+title; only in b.md's body.
		const index = indexOf(
			doc("alpha.md", "Alpha", "a doc"),
			doc("b.md", "Beta", "this beta doc mentions alpha once in passing"),
		);
		const ranked = scoreBm25(index, "alpha").sort((x, y) => y.score - x.score);
		expect(ranked[0]?.doc.path).toBe("alpha.md");
	});

	it("ranks the doc with the rarer term higher (idf)", () => {
		// "subsystem" is in every doc (low idf); "quasar" only in c.md (high idf).
		const index = indexOf(
			doc("a.md", "A", "subsystem notes here"),
			doc("b.md", "B", "subsystem notes here too"),
			doc("c.md", "C", "subsystem and the quasar module"),
		);
		const ranked = scoreBm25(index, "subsystem quasar").sort((x, y) => y.score - x.score);
		expect(ranked[0]?.doc.path).toBe("c.md");
	});

	it("returns [] for a query with no in-corpus tokens", () => {
		const index = indexOf(doc("a.md", "A", "hello world"));
		expect(scoreBm25(index, "nonexistentterm")).toEqual([]);
		expect(scoreBm25(index, "   ")).toEqual([]);
	});
});

describe("scoreBm25 prefixLastToken", () => {
	it("matches a partial trailing token by prefix (widg → widget)", () => {
		const index = indexOf(doc("widget.md", "Widget subsystem", "notes"), doc("gadget.md", "Gadget", "notes"));
		// Exact mode: a partial token matches nothing.
		expect(scoreBm25(index, "widg")).toEqual([]);
		// Prefix mode: it surfaces the widget doc.
		expect(scoreBm25(index, "widg", {prefixLastToken: true}).map((r) => r.doc.path)).toEqual(["widget.md"]);
	});

	it("keeps leading tokens exact while the last is a prefix", () => {
		const index = indexOf(
			doc("a.md", "Auth middleware", "the auth middleware layer"),
			doc("b.md", "Authoring", "authoring tools, no middle layer"),
		);
		// "auth" is exact: b.md's "authoring" token does NOT satisfy it. "midd" is
		// a prefix. BM25 sums per-term contributions (OR, not AND), so b.md still
		// appears via the "middle" prefix hit, but a.md, which matches the exact
		// "auth" AND the "midd*" prefix, must rank first.
		const ranked = scoreBm25(index, "auth midd", {prefixLastToken: true}).sort((x, y) => y.score - x.score);
		expect(ranked[0]?.doc.path).toBe("a.md");
		const a = ranked.find((r) => r.doc.path === "a.md");
		const b = ranked.find((r) => r.doc.path === "b.md");
		expect(a && b && a.score > b.score).toBe(true);
	});

	it("a complete word still matches itself as a prefix (no dropped hits)", () => {
		const index = indexOf(doc("a.md", "Quasar", "the quasar module"));
		expect(scoreBm25(index, "quasar", {prefixLastToken: true}).map((r) => r.doc.path)).toEqual(["a.md"]);
	});
});
