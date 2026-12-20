/*
 * Every checker rule goes red on a planted violation of a fixture set that is otherwise green.
 * The fixture holds one query per new stratum in test and two June queries in dev.
 */
import {describe, expect, it} from "vitest";

import {parseQuerySet, type EvalQuery} from "./inputs.ts";
import {checkQuerySet, type Floors, type NewProvenance, type Provenance} from "./query-check.ts";

const FILLER = "Background material about storage layers and their history. ".repeat(140);
const DEEP_PASSAGE = "The compaction job runs a checkpoint whenever the write-ahead journal passes 4096 pages, which keeps reads fast.";
const ID_PASSAGE = "CAI-221 tracked the embedding run on the GPU node";
const TITLE_PASSAGE = "The indexer calls fsync after every generation build, so a crash loses nothing.";
const ORDINARY_PASSAGE = "Tomatoes went in the raised bed on the north side because the south bed floods.";

const PATHS = {
	deep: "_global/storage/2026-01-01-vector-cache-notes.md",
	identifier: "_global/tickets/2026-01-03-gpu-run-notes.md",
	title: "_global/storage/2026-01-02-fsync-policy-notes.md",
	ordinary: "_global/garden/2026-01-04-garden-notes.md",
	june: "_global/kitchen/2026-01-05-espresso-guide.md",
} as const;

interface Fixture {
	documents: Map<string, string>;
	queries: EvalQuery[];
	provenance: Provenance[];
	floors: Floors;
}

const FLOORS: Floors = {
	total: 6,
	juneCount: 2,
	newTotal: 4,
	testShare: 0.3,
	testMinimum: 4,
	test: {"deep-passage": 1, "exact-identifier": 1, "title-word": 1, ordinary: 1},
	testIdentifierKind: 0,
	devNew: 0,
	devDeep: 0,
	devIdentifier: 0,
};

function newRow(id: string, stratum: NewProvenance["stratum"], source: string, raw: string, passage: string, extra: Partial<NewProvenance> = {}): NewProvenance {
	return {
		id,
		set: "new",
		stratum,
		source,
		offset: raw.indexOf(passage),
		passage,
		writer_model: "claude-opus-5-5",
		verifier_model: "gpt-6.1-sol",
		verifier: {answers: true, standalone: true, head_answers: stratum === "deep-passage" ? false : null},
		rewrites: 0,
		checker: "pass",
		...extra,
	};
}

function fixture(): Fixture {
	const documents = new Map<string, string>([
		[PATHS.deep, `# Vector cache\n\n${FILLER}\n\n${DEEP_PASSAGE}\n`],
		[PATHS.identifier, `# GPU run\n\n${ID_PASSAGE}; the vector dimension was 384.\n`],
		[PATHS.title, `# Fsync policy\n\n${TITLE_PASSAGE}\n`],
		[PATHS.ordinary, `# Garden\n\n${ORDINARY_PASSAGE}\n`],
		[PATHS.june, "# Espresso\n\nGrind finer when shots run fast.\n"],
	]);
	const queries = parseQuerySet(
		[
			'{"id":"new-001","query":"at what size does journal compaction kick in","split":"test","tags":["deep-passage","hard","new"]}',
			'{"id":"new-002","query":"what did CAI-221 track","split":"test","tags":["exact-identifier","easy","new"]}',
			'{"id":"new-003","query":"fsync rule for generation builds","split":"test","tags":["title-word","easy","new"]}',
			'{"id":"new-004","query":"why were tomatoes planted away from the flooding bed","split":"test","tags":["hard","new"]}',
			'{"id":"june-d-01","query":"espresso grind advice","split":"dev","tags":["easy","june"]}',
			'{"id":"june-f-01","query":"how to fix shots pulling too quickly","split":"dev","tags":["hard","june"]}',
		].join("\n"),
		"fixture",
	);
	const raw = (path: string) => documents.get(path) ?? "";
	const provenance: Provenance[] = [
		newRow("new-001", "deep-passage", PATHS.deep, raw(PATHS.deep), DEEP_PASSAGE, {anchor: "4096 pages"}),
		newRow("new-002", "exact-identifier", PATHS.identifier, raw(PATHS.identifier), ID_PASSAGE, {identifier: "CAI-221", identifier_kind: "ticket-key"}),
		newRow("new-003", "title-word", PATHS.title, raw(PATHS.title), TITLE_PASSAGE, {writer_model: "gpt-6.1-sol", verifier_model: "claude-opus-5-5"}),
		newRow("new-004", "ordinary", PATHS.ordinary, raw(PATHS.ordinary), ORDINARY_PASSAGE),
		{id: "june-d-01", set: "june", june_source: "queries.tsv:1", targets: [PATHS.june]},
		{id: "june-f-01", set: "june", june_source: "deflat-queries.jsonl:1", targets: [PATHS.june]},
	];
	return {documents, queries, provenance, floors: FLOORS};
}

function rulesOf(subject: Fixture): string[] {
	return checkQuerySet({queries: subject.queries, provenance: subject.provenance, corpus: {documents: subject.documents}, floors: subject.floors}).failures.map(
		(failure) => failure.rule,
	);
}

function replaceQuery(subject: Fixture, id: string, change: Partial<EvalQuery>): void {
	subject.queries = subject.queries.map((candidate) => (candidate.id === id ? {...candidate, ...change} : candidate));
}

function replaceRow(subject: Fixture, id: string, change: Partial<NewProvenance>): void {
	subject.provenance = subject.provenance.map((row) => (row.id === id && row.set === "new" ? {...row, ...change} : row));
}

function withDocument(subject: Fixture, path: string, raw: string): void {
	subject.documents.set(path, raw);
}

/** Rebuilds a new query's source document and keeps its passage verbatim at the new offset. */
function rewriteSource(subject: Fixture, id: string, path: string, raw: string): void {
	withDocument(subject, path, raw);
	const row = subject.provenance.find((candidate) => candidate.id === id);
	if (row?.set !== "new") throw new Error(`no new fixture row ${id}`);
	replaceRow(subject, id, {offset: raw.indexOf(row.passage)});
}

/** Turns new-002 into a file-name identifier query; with `namedElsewhere`, another document has that path. */
function plantFileNameIdentifier(subject: Fixture, namedElsewhere: boolean): void {
	const passage = `See notes/gpu-run.md: ${ID_PASSAGE}`;
	const raw = `# GPU run\n\n${passage}.\n`;
	withDocument(subject, PATHS.identifier, raw);
	if (namedElsewhere) withDocument(subject, "_global/tickets/notes/gpu-run.md", "# Other\n\nUnrelated body text.\n");
	replaceRow(subject, "new-002", {passage, offset: raw.indexOf(passage), identifier: "notes/gpu-run.md", identifier_kind: "file-name"});
	replaceQuery(subject, "new-002", {query: "what does notes/gpu-run.md say about the embedding run"});
}

const PLANTED: ReadonlyArray<readonly [rule: string, plant: (subject: Fixture) => void]> = [
	["tags:unknown", (subject) => replaceQuery(subject, "new-004", {tags: ["hard", "new", "spare"]})],
	["tags:difficulty", (subject) => replaceQuery(subject, "new-004", {tags: ["new"]})],
	["tags:set", (subject) => replaceQuery(subject, "new-004", {tags: ["hard"]})],
	["slices:disjoint", (subject) => replaceQuery(subject, "new-001", {tags: ["deep-passage", "title-word", "hard", "new"]})],
	["slices:new-only", (subject) => replaceQuery(subject, "june-d-01", {tags: ["easy", "june", "title-word"]})],
	["provenance:missing", (subject) => (subject.provenance = subject.provenance.filter((row) => row.id !== "new-004"))],
	["provenance:orphan", (subject) => subject.provenance.push({id: "ghost", set: "june", june_source: "queries.tsv:9", targets: [PATHS.june]})],
	["provenance:duplicate", (subject) => subject.provenance.push(subject.provenance[0])],
	["provenance:set", (subject) => replaceQuery(subject, "june-f-01", {tags: ["hard", "new"]})],
	["provenance:stratum", (subject) => replaceRow(subject, "new-004", {stratum: "title-word"})],
	["easy:no-signal", (subject) => replaceQuery(subject, "june-d-01", {query: "advice on grinding"})],
	["hard:title-word", (subject) => replaceQuery(subject, "new-004", {query: "why were garden tomatoes planted away from the flooding bed"})],
	["hard:title-word", (subject) => rewriteSource(subject, "new-004", PATHS.ordinary, `---\ntitle: Garden\n---\n# Raised beds\n\n${ORDINARY_PASSAGE}\n`)],
	["hard:identifier", (subject) => replaceQuery(subject, "new-004", {query: "why did plantBeds put tomatoes away from the flooding bed"})],
	["hard:lift", (subject) => replaceQuery(subject, "new-004", {query: "tomatoes went raised bed north"})],
	["june:dev", (subject) => replaceQuery(subject, "june-f-01", {split: "test"})],
	["june:missing-target", (subject) => subject.documents.delete(PATHS.june)],
	["june:missing-target", (subject) => replaceQuery(subject, "june-d-01", {tags: ["easy", "june", "missing-target"]})],
	["source:served", (subject) => replaceRow(subject, "new-004", {source: "_global/garden/gone.md"})],
	["source:restricted", (subject) => rewriteSource(subject, "new-004", PATHS.ordinary, `---\nDataClass:   restricted\n---\n# Garden\n\n${ORDINARY_PASSAGE}\n`)],
	[
		"source:index",
		(subject) => {
			withDocument(subject, "_global/garden/handoffs/INDEX.md", subject.documents.get(PATHS.ordinary) ?? "");
			replaceRow(subject, "new-004", {source: "_global/garden/handoffs/INDEX.md"});
		},
	],
	["passage:length", (subject) => replaceRow(subject, "new-004", {passage: "Tomatoes", offset: (subject.documents.get(PATHS.ordinary) ?? "").indexOf("Tomatoes")})],
	["passage:verbatim", (subject) => replaceRow(subject, "new-004", {offset: 11})],
	[
		"passage:common",
		(subject) => {
			for (let index = 0; index < 3; index += 1) withDocument(subject, `_global/templates/copy-${index}.md`, `# Copy ${index}\n\nAside:  ${ORDINARY_PASSAGE.replace(" the south", "\nthe south")}\n`);
		},
	],
	["deep:offset", (subject) => rewriteSource(subject, "new-001", PATHS.deep, `# Vector cache\n\nShort.\n\n${DEEP_PASSAGE}\n`)],
	["deep:hard", (subject) => replaceQuery(subject, "new-001", {tags: ["deep-passage", "easy", "new"]})],
	["deep:anchor", (subject) => replaceRow(subject, "new-001", {anchor: undefined})],
	["deep:anchor", (subject) => replaceRow(subject, "new-001", {anchor: "8192 pages"})],
	["deep:anchor", (subject) => rewriteSource(subject, "new-001", PATHS.deep, `# Vector cache\n\nSummary: 4096 pages.\n${FILLER}\n\n${DEEP_PASSAGE}\n`)],
	["identifier:recorded", (subject) => replaceRow(subject, "new-002", {identifier: undefined})],
	["identifier:in-query", (subject) => replaceQuery(subject, "new-002", {query: "what did CAI-222 track"})],
	["identifier:kind", (subject) => replaceRow(subject, "new-002", {identifier_kind: "file-name"})],
	["identifier:in-passage", (subject) => replaceRow(subject, "new-002", {passage: "the vector dimension was 384.", offset: (subject.documents.get(PATHS.identifier) ?? "").indexOf("the vector")})],
	[
		"identifier:frequency",
		(subject) => {
			for (let index = 0; index < 5; index += 1) withDocument(subject, `_global/other/doc-${index}.md`, `# Other ${index}\n\nSee cai-221 for details.\n`);
		},
	],
	[
		"identifier:frequency",
		(subject) => {
			for (let index = 0; index < 5; index += 1) withDocument(subject, `_global/tickets/cai-221-followup-${index}.md`, `# Follow-up ${index}\n\nNothing named here.\n`);
		},
	],
	["identifier:names-other", (subject) => plantFileNameIdentifier(subject, true)],
	["title-word:hit", (subject) => replaceQuery(subject, "new-003", {query: "durability rule for generation builds"})],
	["title-word:identifier", (subject) => replaceQuery(subject, "new-003", {query: "fsync rule in indexer.ts for generation builds"})],
	["title-word:easy", (subject) => replaceQuery(subject, "new-003", {tags: ["title-word", "hard", "new"]})],
	["ordinary:hard", (subject) => replaceQuery(subject, "new-004", {query: "why were garden tomatoes planted away from the flooding bed", tags: ["easy", "new"]})],
	["verifier:cross-family", (subject) => replaceRow(subject, "new-004", {verifier_model: "claude-sonnet-5-5"})],
	["verifier:pass", (subject) => replaceRow(subject, "new-004", {verifier: {answers: false, standalone: true, head_answers: null}})],
	["verifier:pass", (subject) => replaceRow(subject, "new-004", {verifier: {answers: true, standalone: false, head_answers: null}})],
	["verifier:pass", (subject) => replaceRow(subject, "new-001", {verifier: {answers: true, standalone: true, head_answers: true}})],
	["verifier:pass", (subject) => replaceRow(subject, "new-004", {verifier: {answers: true, standalone: true, head_answers: false}})],
	["checker:stamp", (subject) => replaceRow(subject, "new-004", {checker: "fail"})],
	["secret:scan", (subject) => replaceQuery(subject, "new-004", {query: `why is ${["AK", "IA", "ABCDEFGHIJKL", "MNOP"].join("")} in the bed notes`})],
	["secret:scan", (subject) => replaceQuery(subject, "june-f-01", {query: `shots pulling ${["gh", "p_", "a".repeat(36)].join("")} quickly`})],
	[
		"source:unique",
		(subject) => {
			subject.queries.push({id: "new-005", query: "which crops avoid the wet planting area", split: "test", tags: ["hard", "new"]});
			subject.provenance.push(newRow("new-005", "ordinary", PATHS.ordinary, subject.documents.get(PATHS.ordinary) ?? "", ORDINARY_PASSAGE));
		},
	],
	["leak:shared-source", (subject) => subject.provenance.splice(4, 1, {id: "june-d-01", set: "june", june_source: "queries.tsv:1", targets: [PATHS.june, PATHS.ordinary]})],
	[
		"leak:near-duplicate",
		(subject) => {
			subject.queries.push({id: "new-005", query: "why were tomatoes planted away from the flooding beds", split: "dev", tags: ["hard", "new"]});
			subject.documents.set("_global/garden/other-notes.md", `# Other\n\n${ORDINARY_PASSAGE.replace("Tomatoes", "Peppers")}\n`);
			subject.provenance.push(newRow("new-005", "ordinary", "_global/garden/other-notes.md", subject.documents.get("_global/garden/other-notes.md") ?? "", ORDINARY_PASSAGE.replace("Tomatoes", "Peppers")));
		},
	],
	["leak:passage", (subject) => withDocument(subject, PATHS.june, `# Espresso\n\nGrind finer when shots run fast.\n\nAside: ${ORDINARY_PASSAGE}\n`)],
	["leak:identifier", (subject) => withDocument(subject, PATHS.june, "# Espresso\n\nGrind finer when shots run fast, as CAI-221 noted.\n")],
];

describe("the query checker", () => {
	it("passes the fixture set", () => {
		expect(rulesOf(fixture())).toEqual([]);
	});

	it.each(PLANTED.map(([rule, plant], index) => [`${rule} (${index})`, rule, plant] as const))("goes red on a planted %s", (_label, rule, plant) => {
		const subject = fixture();
		plant(subject);
		expect(rulesOf(subject)).toContain(rule);
	});

	it("accepts a file-name identifier when no other document has that path", () => {
		const subject = fixture();
		plantFileNameIdentifier(subject, false);
		expect(rulesOf(subject)).toEqual([]);
	});

	it("needs both easy and hard queries in test", () => {
		const subject = fixture();
		subject.queries = subject.queries.filter((candidate) => candidate.id !== "new-001" && candidate.id !== "new-004");
		subject.provenance = subject.provenance.filter((row) => row.id !== "new-001" && row.id !== "new-004");
		expect(rulesOf(subject)).toContain("floor:test-hard");
	});

});
