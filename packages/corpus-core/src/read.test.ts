import {mkdir, mkdtemp, realpath, rename, rm, stat, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import {afterEach, beforeEach, describe, expect, it} from "vitest";
import {linkDirectory} from "../../../test-support/symlink.mts";
import {AGENT_PROFILE_DIRECTORY} from "./inbox/agent-profile-path.ts";
import {clearCorpusCache} from "./corpus.ts";
import {CORPUS_CHECK_INTERVAL_MS} from "./corpus-cache.ts";
import {ReadError} from "./errors.ts";
import {MAX_HTML_BYTES, parseHtmlDocument} from "./html-document.ts";
import {formatDispositionDocumentStatus, formatDispositionMatches, getBacklinks, getDoc, getGraph, getIndexStatus, lookupDisposition, searchDocs, searchRecurrence} from "./read.ts";

// Force BM25-only: these assert the keyword path and must not spin up fastembed
// / download a model in CI. Hybrid fusion is tested separately with a mocked
// embedder in hybrid.test.ts.
process.env.CAIRN_DISABLE_DENSE = "1";

let root: string;

const CAIRN = "_global/personal/cairn";
const ALPHA = `${CAIRN}/2026-05-23-alpha-notes.md`;
const BETA = `${CAIRN}/2026-05-23-beta-notes.md`;
const WAL_CANON = `${CAIRN}/postmortems/2026-05-17-wal-postmortem.md`;
const WAL_RECUR = `${CAIRN}/postmortems/2026-05-20-wal-again-postmortem.md`;
const HTML = ALPHA.replace(/\.md$/u, ".html");
const page = (body: string, head = '<title>Écho &amp; Cairn</title><meta name="aidb:kind" content="notes">') =>
	`\uFEFF<!doctype html>\r\n<html><head>${head}</head><body>${body}</body></html>\r\n`;

it("indexes the visible HTML under its full path and replaces a warm copy", async () => {
	const head = '<title>Écho\n &amp; Cairn</title><meta name="aidb:kind" content="notes">';
	const original = page("<p>juni<span>per</span> &amp; 雪<p>two<script>scriptneedle</script><p hidden>hiddenneedle</p>"
		+ '<div style="display: /* comment */ none">cssneedle</div><svg><defs><text>svgneedle</text></defs></svg>'
		+ "<template>templateneedle</template>", head);
	await write(HTML, original);
	let now = 0;
	const corpus = {aidbRoot: root, now: () => now};
	const paths = async (query: string, regex = false) => (await searchDocs({query, regex, corpus})).map((hit) => hit.path);
	expect(await paths("alpha")).toEqual(expect.arrayContaining([ALPHA, HTML]));
	expect(await paths("juniper")).toEqual([HTML]);
	expect(await paths("scriptneedle|hiddenneedle|templateneedle|cssneedle|svgneedle", true)).toEqual([]);
	const doc = await getDoc({relativePath: HTML, corpus});
	expect(doc.content).toBe(original);
	expect(doc.html).toEqual({title: "Écho & Cairn", kind: "notes", visibleText: "juniper & 雪\ntwo"});
	expect((await getDoc({relativePath: ALPHA, corpus})).content).toBe("# Alpha\n\nThe alpha doc, links to [[Beta]]. Tracks CAI-34.\n");
	await expect(getDoc({relativePath: HTML.slice(0, -5), corpus})).rejects.toMatchObject({code: "INVALID_PATH"});
	await write(HTML, page("<p>quartz</p>"));
	now += CORPUS_CHECK_INTERVAL_MS;
	expect(await paths("juniper")).toEqual([]);
	expect(await paths("quartz", true)).toEqual([HTML]);
});

it("refuses oversized or unsafe HTML and leaves those pages out of search", async () => {
	const marker = "unsafequartz";
	const encoded = "&#103;hp_" + "a".repeat(36);
	const fixtures = [
		[page(marker.repeat(MAX_HTML_BYTES)), "HTML_TOO_LARGE"],
		[page(marker, '<meta name="aidb:kind" content="notes">'), "INVALID_HTML"],
		[page(marker, "<title>Missing kind</title>"), "INVALID_HTML"],
		[page("<div><span>missing required end tag</div></span>"), "INVALID_HTML"],
		[page(marker, '<title>Bad&#12;title</title><meta name="aidb:kind" content="notes">'), "INVALID_HTML"],
		[page(marker, '<title>URL</title><meta name="aidb:kind" content="notes"><meta name="aidb:source_url" content="https://localhost/a&#10;b">'), "INVALID_HTML"],
		[page(`<p data-credential="${encoded}">${marker}</p>`), "SECRET_DETECTED"],
		[page(`<p>${marker}</p><template>${encoded}</template>`), "SECRET_DETECTED"],
		[page(`<p>${marker} gh<span>p_</span>${"a".repeat(36)}</p>`), "SECRET_DETECTED"],
		[page(`<template>gh<!-- divider -->p_${"a".repeat(36)}</template><p>after</p>`), "SECRET_DETECTED"],
		[page(`<p hidden>gh<span>p_</span>${"a".repeat(36)}</p><p>after</p>`), "SECRET_DETECTED"],
	];
	for (const [source, code] of fixtures) {
		expect(() => parseHtmlDocument(Buffer.from(source), HTML)).toThrow(expect.objectContaining({code}));
	}
	expect(() => parseHtmlDocument(Uint8Array.of(0xff), HTML)).toThrow(expect.objectContaining({code: "INVALID_HTML"}));
	await write(HTML, page(`<p data-credential="${encoded}">${marker}</p>`));
	expect(await searchDocs({query: marker, corpus: c()})).toHaveLength(0);
	await expect(getDoc({relativePath: HTML, corpus: c()})).rejects.toMatchObject({code: "SECRET_DETECTED"});
	await write(HTML, fixtures[0][0]);
	await expect(getDoc({relativePath: HTML, corpus: c()})).rejects.toMatchObject({code: "HTML_TOO_LARGE"});
});

it("refuses an HTML document after the authorized root is replaced", async () => {
	await write(HTML, page("<p>authoring text</p>"));
	const aidbRoot = await realpath(root);
	const {dev, ino} = await stat(aidbRoot, {bigint: true});
	const corpus = {aidbRoot, rootIdentity: {dev, ino}};
	const read = () => getDoc({relativePath: HTML, corpus});
	await expect(read()).resolves.toMatchObject({html: {visibleText: "authoring text"}});
	const originalRoot = `${aidbRoot}-original`;
	await rename(aidbRoot, originalRoot);
	try {
		await write(HTML, page("<p>replacement text</p>"));
		await expect(read()).rejects.toMatchObject({code: "ESCAPES_ROOT"});
		await expect(searchDocs({query: "replacement", corpus: {...corpus, forceFresh: true}}))
			.rejects.toMatchObject({code: "CORPUS_INCOMPLETE"});
	} finally {
		await rm(aidbRoot, {recursive: true, force: true});
		await rename(originalRoot, aidbRoot);
	}
});

async function write(rel: string, content: string): Promise<void> {
	const abs = join(root, rel);
	await mkdir(dirname(abs), {recursive: true});
	await writeFile(abs, content, "utf8");
}

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "cairn-read-test-"));
	clearCorpusCache();
	await write(ALPHA, "# Alpha\n\nThe alpha doc, links to [[Beta]]. Tracks CAI-34.\n");
	await write(BETA, "# Beta\n\nThe beta doc mentions the widget subsystem.\n");
	await write(
		WAL_CANON,
		"---\nsymptom: SQLITE_BUSY during checkpoint\nroot_cause_category: race\naffects_stack: sqlite,litestream\npub: published\n---\n# WAL contention\n\nThe canonical record.\n",
	);
	await write(
		WAL_RECUR,
		"---\nsymptom: SQLITE_BUSY during checkpoint\nroot_cause_category: race\naffects_stack: sqlite\nrecurrence_of: 2026-05-17-wal-postmortem\npub: published\n---\n# WAL again\n\nHappened again.\n",
	);
	await write("_topics/storage.md", "---\ntitle: Storage\ndocs:\n  - " + ALPHA + "\ntickets:\n  - CAI-34\n---\nStorage topic.\n");
	// _inbox quarantine: must never surface through any read.
	await write(`_inbox/${CAIRN}/leak-notes.md`, "# Leak\n\nquarantined widget content, do not surface.\n");
});
afterEach(async () => {
	clearCorpusCache();
	await rm(root, {recursive: true, force: true});
});

// Lazy: `root` is assigned per-test in beforeEach, so this must read it at call
// time, not capture the module-load (undefined) value.
const c = () => ({aidbRoot: root, forceFresh: true});

it("keeps reserved profile content out of corpus search and get", async () => {
	const hidden = `${AGENT_PROFILE_DIRECTORY}/private.md`;
	await write(hidden, "# Profile\n\nwidget hidden marker");
	await linkDirectory(join(root, AGENT_PROFILE_DIRECTORY), join(root, "profile-alias"));
	const hits = await searchDocs({query: "widget", corpus: c()});
	expect(hits.map((hit) => hit.path)).toEqual([BETA]);
	await expect(getDoc({relativePath: hidden, corpus: c()})).rejects.toMatchObject({code: "INVALID_PATH"});
	await expect(getDoc({relativePath: "profile-alias/private.md", corpus: c()})).rejects.toMatchObject({code: "NOT_FOUND"});
});

it("omits the reserved knowledge folder from document search and index counts", async () => {
	const originalCount = (await getIndexStatus({corpus: c()})).docCount;
	await write("_Knowledge/record.md", "# Private log\n\nwidget");
	await write("_Knowledge/page.html", page("<p>widget</p>"));
	await write("_knowledge-notes/record.md", "# Public notes\n\nwidget");
	const hits = await searchDocs({query: "widget", corpus: c()});
	expect(hits.map((hit) => hit.path).sort()).toEqual([BETA, "_knowledge-notes/record.md"].sort());
	expect((await getIndexStatus({corpus: c()})).docCount).toBe(originalCount + 1);
});

it("refuses reads in the reserved knowledge folder by name", async () => {
	for (const directory of ["_knowledge", "_Knowledge", "_KNOWLEDGE"]) {
		for (const filename of ["record.md", "page.html", "observations.jsonl"]) {
			await expect(getDoc({relativePath: `./${directory}/${filename}`, corpus: c()}))
				.rejects.toMatchObject({code: "IS_KNOWLEDGE"});
		}
	}
});

it("refuses a document read whose path resolves into the reserved knowledge folder", async () => {
	await write("_Knowledge/record.md", "# Private log\n");
	await linkDirectory(join(root, "_Knowledge"), join(root, "knowledge-alias"));
	await expect(getDoc({relativePath: "knowledge-alias/record.md", corpus: c()}))
		.rejects.toMatchObject({code: "IS_KNOWLEDGE"});
});

async function readCode(fn: () => Promise<unknown>): Promise<string | undefined> {
	try {
		await fn();
	} catch (e) {
		return e instanceof ReadError ? e.code : "OTHER";
	}
	return undefined;
}

describe("searchDocs", () => {

	it("excludes the _inbox quarantine", async () => {
		const hits = await searchDocs({query: "quarantined", corpus: c()});
		expect(hits).toHaveLength(0);
	});

	it("scopes by kind", async () => {
		const hits = await searchDocs({query: "SQLITE_BUSY", kind: "postmortem", corpus: c()});
		expect(hits.every((h) => h.suffix === "postmortem")).toBe(true);
		expect(hits.length).toBeGreaterThanOrEqual(2);
	});

	it("scopes by path prefix", async () => {
		const hits = await searchDocs({query: "doc", pathPrefix: `${CAIRN}/postmortems/`, corpus: c()});
		expect(hits.every((h) => h.path.startsWith(`${CAIRN}/postmortems/`))).toBe(true);
	});

	it("BM25-ranks the doc matching more query terms first", async () => {
		// Only BETA carries beta/widget/subsystem; a natural-language query that
		// no longer matches as a literal substring still ranks it top.
		const hits = await searchDocs({query: "the beta widget subsystem", corpus: c()});
		expect(hits[0].path).toBe(BETA);
	});

	it("regex:true does an exact pattern match (BM25 tokenization can't express it)", async () => {
		const hits = await searchDocs({query: "CAI-\\d+", regex: true, corpus: c()});
		expect(hits.map((h) => h.path)).toContain(ALPHA);
	});

	// Anti-substring-regression guard. "alpha" appears only in ALPHA, "widget"
	// only in BETA; the phrase "alpha widget" is a literal substring of NO
	// document, so the pre-BM25 whole-query substring scorer returned 0 here:
	// exactly CAI-117's measured 0.00-MRR symptom. A tokenizing BM25 scorer must
	// OR the terms and return both docs. This is the cheapest assertion that the
	// substring scorer has not silently come back (e.g. a future inverted
	// degrade-to-fallback once the dense layer lands).
	it("ORs scattered query tokens that no literal substring matches", async () => {
		const paths = (await searchDocs({query: "alpha widget", corpus: c()})).map((h) => h.path);
		expect(paths).toContain(ALPHA);
		expect(paths).toContain(BETA);
	});
});

describe("getDoc", () => {
	it("redacts secrets in the returned body", async () => {
		await write(`${CAIRN}/2026-05-23-leaky-notes.md`, "# Leaky\n\nkey = gh" + "p_" + "a".repeat(36) + "\n");
		clearCorpusCache();
		const doc = await getDoc({relativePath: `${CAIRN}/2026-05-23-leaky-notes.md`, corpus: c()});
		expect(doc.content).not.toContain("gh" + "p_");
		expect(doc.redactions).toBeGreaterThanOrEqual(1);
	});

	it("refuses an _inbox path", async () => {
		expect(await readCode(() => getDoc({relativePath: `_inbox/${CAIRN}/leak-notes.md`, corpus: c()}))).toBe("IS_INBOX");
	});

	it("404s a missing doc", async () => {
		expect(await readCode(() => getDoc({relativePath: `${CAIRN}/nope.md`, corpus: c()}))).toBe("NOT_FOUND");
	});
});

describe("getBacklinks", () => {
	it("reports inbound and outbound wikilinks", async () => {
		const beta = await getBacklinks(BETA, c());
		expect(beta.inbound).toContain(ALPHA);
		const alpha = await getBacklinks(ALPHA, c());
		expect(alpha.outbound).toContain(BETA);
	});
});

describe("getGraph", () => {
	it("omits reserved knowledge references from the topic graph", async () => {
		await write("_topics/example.md", `---\ntitle: Example\ndocs:\n  - ${ALPHA}\n  - /_Knowledge/record.md\n---\n`);
		expect((await getGraph({topic: "example", corpus: c()})).docs).toEqual([ALPHA]);
	});

	it("doc anchor → its tickets + topics", async () => {
		const g = await getGraph({doc: ALPHA, corpus: c()});
		expect(g.tickets).toContain("CAI-34");
		expect(g.topics).toContain("storage");
	});

	it("topic anchor → its docs + tickets", async () => {
		const g = await getGraph({topic: "storage", corpus: c()});
		expect(g.docs).toContain(ALPHA);
		expect(g.tickets).toContain("CAI-34");
	});

	it("ticket anchor → docs + topics referencing it", async () => {
		const g = await getGraph({ticket: "CAI-34", corpus: c()});
		expect(g.docs).toContain(ALPHA);
		expect(g.topics).toContain("storage");
	});

});

describe("searchRecurrence", () => {
	it("surfaces the canonical record before its recurrence", async () => {
		const hits = await searchRecurrence({query: "SQLITE_BUSY", corpus: c()});
		expect(hits.length).toBeGreaterThanOrEqual(2);
		expect(hits[0].path).toBe(WAL_CANON);
		expect(hits[0].canonical).toBe(true);
		const recur = hits.find((h) => h.path === WAL_RECUR)!;
		expect(recur.canonical).toBe(false);
	});

	it("matches on the symptom frontmatter and parses incident fields", async () => {
		const hits = await searchRecurrence({query: "checkpoint", corpus: c()});
		const canon = hits.find((h) => h.path === WAL_CANON)!;
		expect(canon.symptom).toBe("SQLITE_BUSY during checkpoint");
		expect(canon.rootCauseCategory).toBe("race");
		expect(canon.matchedIn).toContain("symptom");
	});

	it("only searches postmortems + investigations, not notes", async () => {
		const hits = await searchRecurrence({query: "alpha", corpus: c()});
		expect(hits.every((h) => h.suffix === "postmortem" || h.suffix === "investigation")).toBe(true);
	});
});

describe("lookupDisposition", () => {
	it("redacts paths and raw filesystem diagnostics from coverage warnings", () => {
		const sentinelPath = join(root, "CAI-2073-sentinel", "leases", "current.json");
		const rendered = formatDispositionMatches({
			matches: [],
			documents: [],
			coverageFailures: [
				{
					path: `${CAIRN}/unreadable.md`,
					operation: "readFile",
					reason: `readFile failed: EACCES: permission denied, open '${sentinelPath}'`,
				},
			],
		});

		expect(rendered).toContain(`[UNAVAILABLE readFile] ${CAIRN}/unreadable.md:`);
		expect(rendered).not.toContain("CAI-2073-sentinel");
		expect(rendered).not.toContain("EACCES:");
	});

	it("distinguishes absent from a parsed miss", async () => {
		const absentPath = `${CAIRN}/2026-08-06-absent-logbook.md`;
		const parsedPath = `${CAIRN}/2026-08-06-parsed-logbook.md`;
		await write(absentPath, "# No disposition block\n");
		await write(parsedPath, "# Parsed logbook\n\n```yaml\ndispositions: []\nparked: []\n```\n");
		clearCorpusCache();

		const result = await lookupDisposition({dedupeKey: "missing-key", corpus: c()});

		expect(result.matches).toEqual([]);
		expect(result.documents).toEqual(
			expect.arrayContaining([
				expect.objectContaining({path: absentPath, status: "absent"}),
				expect.objectContaining({path: parsedPath, status: "parsed"}),
			]),
		);
	});

	it("matches exact dedupe_key values in both collections", async () => {
		const logbookPath = `${CAIRN}/2026-08-06-collections-logbook.md`;
		const notesPath = `${CAIRN}/2026-08-06-disposition-notes.md`;
		await write(
			logbookPath,
			"# Collections\n\n```yaml\ndispositions:\n  - dedupe_key: exact-key\n    evidence: []\n  - dedupe_key: exact-key-extra\n    evidence: []\nparked:\n  - dedupe_key: exact-key\n    evidence: []\n```\n",
		);
		await write(
			notesPath,
			"# Notes\n\n```yaml\ndispositions:\n  - dedupe_key: exact-key\n    evidence: []\nparked: []\n```\n",
		);
		clearCorpusCache();

		const result = await lookupDisposition({dedupeKey: "exact-key", corpus: c()});

		expect(result.matches.map((match) => match.collection)).toEqual(["dispositions", "parked"]);
		expect(result.matches.every((match) => match.entry.dedupe_key === "exact-key")).toBe(true);
		expect(result.matches.every((match) => match.source.path === logbookPath)).toBe(true);
		expect(result.documents.some((document) => document.path === notesPath)).toBe(false);
	});

	it("returns a good-document hit while reporting a malformed logbook", async () => {
		const goodPath = `${CAIRN}/2026-08-06-good-logbook.md`;
		const malformedPath = `${CAIRN}/2026-08-06-malformed-logbook.md`;
		await write(
			goodPath,
			"# Good logbook\n\n```yaml\ndispositions:\n  - dedupe_key: exact-key\n    evidence: []\nparked: []\n```\n",
		);
		await write(
			malformedPath,
			"# Malformed logbook\n\n```yaml\ndispositions:\n  - dedupe_key: exact-key\n    evidence: wrong\nparked: []\n```\n",
		);
		clearCorpusCache();

		const result = await lookupDisposition({dedupeKey: "exact-key", corpus: c()});

		expect(result.matches).toEqual([
			expect.objectContaining({
				collection: "dispositions",
				source: expect.objectContaining({path: goodPath}) as unknown as {path: string},
			}),
		]);
		expect(result.documents).toContainEqual(
			expect.objectContaining({path: malformedPath, status: "malformed"}),
		);
		const firstMatch = result.matches[0];
		if (firstMatch === undefined) throw new Error("Expected a disposition match");
		result.coverageFailures.push({path: `${CAIRN}/unreadable-logbook.md`, operation: "readFile", reason: "permission denied"});
		expect(formatDispositionMatches(result)).toBe(
			`[dispositions] ${goodPath}\n` +
				"provenance: review unknown (no provenance stamp); agent-written unknown (no provenance stamp); " +
				"author none (no author field); source none (no provenance stamp)\n" +
				`${JSON.stringify(firstMatch.entry, null, 2)}\n\n1 UNAVAILABLE logbook(s), see document read status.\n\nCorpus coverage incomplete:\n[UNAVAILABLE readFile] ${CAIRN}/unreadable-logbook.md: permission denied`,
		);
	});

	it("renders a clean miss differently from an incomplete search", () => {
		const source = {path: `${CAIRN}/2026-08-06-logbook.md`, h1: "Logbook", suffix: "logbook" as const};
		const cleanMiss = formatDispositionMatches({
			matches: [],
			documents: [{...source, status: "parsed"}],
			coverageFailures: [],
		});
		const incompleteMiss = formatDispositionMatches({
			matches: [],
			documents: [
				{...source, status: "parsed"},
				{...source, path: `${CAIRN}/2026-08-05-logbook.md`, status: "malformed", error: "Invalid YAML"},
			],
			coverageFailures: [],
		});

		expect(cleanMiss).toBe("No exact dedupe_key match among 1 readable logbook(s).");
		expect(incompleteMiss).toBe(
			"No exact match among 1 readable logbook(s); 1 UNAVAILABLE, see document read status.",
		);
		expect(incompleteMiss).not.toBe(cleanMiss);
	});

	it("redacts token-shaped source text from a malformed document error", async () => {
		const malformedPath = `${CAIRN}/2026-08-06-secret-logbook.md`;
		const rawToken = ["AK", "IAIOSFODNN7EXAMPLE"].join("");
		await write(
			malformedPath,
			`# Secret logbook\n\n\`\`\`yaml\ndispositions:\n  - dedupe_key: exact-key\n    evidence: []\n    rationale: token is ${rawToken}: and more prose\nparked: []\n\`\`\`\n`,
		);
		clearCorpusCache();

		const result = await lookupDisposition({dedupeKey: "exact-key", corpus: c()});
		const malformed = result.documents.find((document) => document.path === malformedPath);
		expect(malformed?.status).toBe("malformed");
		if (malformed === undefined) throw new Error("Expected malformed logbook result");
		const rendered = formatDispositionDocumentStatus(malformed);

		expect(rendered).not.toContain(rawToken);
		expect(rendered).toContain("‹redacted:AWS access key id›");
	});

	it("renders zero examined logbooks as unavailable", () => {
		const rendered = formatDispositionMatches({matches: [], documents: [], coverageFailures: []});

		expect(rendered).toBe("Disposition lookup UNAVAILABLE: no logbook documents were examined.");
	});

	it("renders zero examined logbooks with coverage failure as unavailable", () => {
		const rendered = formatDispositionMatches({
			matches: [],
			documents: [],
			coverageFailures: [{path: "_topics", operation: "readdir", reason: "permission denied"}],
		});

		expect(rendered).toBe(
			"Disposition lookup UNAVAILABLE: corpus coverage failed before any logbook documents were examined.\n\nCorpus coverage incomplete:\n[UNAVAILABLE readdir] _topics: permission denied",
		);
	});
});

describe("getIndexStatus (CAI-133)", () => {
	it("reports the degraded (dense-disabled) state with embedder metadata", async () => {
		const s = await getIndexStatus({corpus: c()});
		expect(s.engine).toBe("bm25");
		expect(s.docCount).toBe(4); // ALPHA, BETA, WAL_CANON, WAL_RECUR (topics + _inbox excluded)
		expect(s.embedder).toEqual({model: "bge-small-en-v1.5", dim: 384, enabled: false});
		expect(s.dense.degraded).toBe(true);
		expect(s.dense.reason).toContain("CAIRN_DISABLE_DENSE");
		expect(s.vectorCache.lastBuild).toBeNull(); // no build ran (dense off)
		expect(typeof s.vectorCache.size).toBe("number");
	});
});
