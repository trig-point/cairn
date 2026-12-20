/*
 * The frozen query set's checker (design D1, CAI-2374). It reads the query file, the provenance
 * file and the pinned corpus, and returns every rule failure by name. A set freezes only with no
 * failures; `check-queries.ts` is the command line.
 */
import {z} from "zod";

import {scanForSecrets} from "../src/secret-scan.ts";

import {EvalError} from "./errors.ts";
import type {EvalQuery} from "./inputs.ts";
import {
	containsBounded,
	contentStems,
	documentTitles,
	firstSharedRun,
	identifierKind,
	identifierShapedTerms,
	IDENTIFIER_KINDS,
	jaccard,
	queryTerms,
	titleWordHits,
	titleWords,
} from "./query-text.ts";

export const DEEP_OFFSET = 8000;
export const LIFT_RUN = 4;
export const MAX_IDENTIFIER_DOCUMENTS = 5;
export const MAX_PASSAGE_DOCUMENTS = 3;
const SHORT_SENTENCE = 25;
export const NEAR_DUPLICATE_JACCARD = 0.6;
export const PASSAGE_SHINGLE = 5;
export const PASSAGE_OVERLAP = 0.5;
export const PASSAGE_LENGTH = {min: 30, max: 2400} as const;

export const SLICES = ["deep-passage", "exact-identifier", "title-word"] as const;
export type Slice = (typeof SLICES)[number];
export const STRATA = [...SLICES, "ordinary"] as const;
export type Stratum = (typeof STRATA)[number];
const KNOWN_TAGS = new Set<string>(["easy", "hard", "june", "new", "missing-target", ...SLICES]);

const MODEL = z.string().regex(/^[a-z0-9][a-z0-9.-]*$/, "a model id is lowercase letters, digits, dot or dash");

const newRowSchema = z.strictObject({
	id: z.string(),
	set: z.literal("new"),
	stratum: z.enum(STRATA),
	source: z.string(),
	offset: z.number().int().nonnegative(),
	passage: z.string(),
	anchor: z.string().optional(),
	identifier: z.string().optional(),
	identifier_kind: z.enum(IDENTIFIER_KINDS).optional(),
	writer_model: MODEL,
	verifier_model: MODEL,
	verifier: z.strictObject({answers: z.boolean(), standalone: z.boolean(), head_answers: z.boolean().nullable()}),
	rewrites: z.number().int().nonnegative(),
	checker: z.enum(["pass", "fail"]),
});

const juneRowSchema = z.strictObject({
	id: z.string(),
	set: z.literal("june"),
	june_source: z.string(),
	targets: z.array(z.string()).min(1),
});

const provenanceSchema = z.discriminatedUnion("set", [newRowSchema, juneRowSchema]);

export type NewProvenance = z.infer<typeof newRowSchema>;
export type JuneProvenance = z.infer<typeof juneRowSchema>;
export type Provenance = NewProvenance | JuneProvenance;

export function parseProvenance(text: string, source: string): Provenance[] {
	const rows: Provenance[] = [];
	text.split(/\r?\n/).forEach((line, index) => {
		if (line.trim().length === 0) return;
		let value: unknown;
		try {
			value = JSON.parse(line);
		} catch (error) {
			throw new EvalError("MALFORMED_LINE", `${source}:${index + 1} is not JSON: ${(error as Error).message}`);
		}
		const parsed = provenanceSchema.safeParse(value);
		if (!parsed.success) {
			throw new EvalError("INVALID_PROVENANCE", `${source}:${index + 1}: ${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`);
		}
		rows.push(parsed.data);
	});
	return rows;
}

/** The documents the corpus loader serves at the pinned commit, by corpus-relative path, raw. */
export interface CorpusView {
	readonly documents: ReadonlyMap<string, string>;
}

export interface Floors {
	readonly total: number;
	readonly juneCount: number;
	readonly newTotal: number;
	readonly testShare: number;
	readonly testMinimum: number;
	readonly test: Readonly<Record<Stratum, number>>;
	readonly testIdentifierKind: number;
	readonly devNew: number;
	readonly devDeep: number;
	readonly devIdentifier: number;
}

/** The size ruling of the CAI-2374 approach gate, as hard floors. */
export const V1_FLOORS: Floors = {
	total: 305,
	juneCount: 105,
	newTotal: 200,
	testShare: 0.3,
	testMinimum: 120,
	test: {"deep-passage": 24, "exact-identifier": 24, "title-word": 16, ordinary: 56},
	testIdentifierKind: 6,
	devNew: 80,
	devDeep: 20,
	devIdentifier: 15,
};

export interface RuleFailure {
	readonly rule: string;
	readonly id?: string;
	readonly message: string;
}

export interface CheckResult {
	readonly failures: readonly RuleFailure[];
	readonly counts: Readonly<Record<string, number>>;
}

export function writerFamily(model: string): string {
	if (model.startsWith("claude")) return "claude";
	if (/^(gpt|codex|o\d)/.test(model)) return "openai";
	if (model.startsWith("grok")) return "xai";
	return model;
}

const RESTRICTED_LINE = /^[ \t]*data_?class:[ \t]*["']?restricted\b/im;

/** Restricted documents (a `DataClass: restricted` line anywhere at a line start) and live incident notes. */
export function isRestricted(path: string, raw: string): boolean {
	return RESTRICTED_LINE.test(raw) || /-incident-live\.md$/i.test(path);
}

function collapseWhitespace(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/**
 * The passage's longest sentence, lowercased with whitespace collapsed: the span that shows whether
 * the passage is boilerplate many documents repeat. A passage with no sentence that long counts whole.
 */
export function longestSentence(passage: string): string {
	const sentences = passage.split(/(?<=[.!?])\s+|\n+/).map((sentence) => collapseWhitespace(sentence.toLowerCase()));
	const longest = sentences.reduce((best, sentence) => (sentence.length > best.length ? sentence : best), "");
	return longest.length >= SHORT_SENTENCE ? longest : collapseWhitespace(passage.toLowerCase());
}

function sliceOf(query: EvalQuery): Slice | null {
	return SLICES.find((slice) => query.tags.includes(slice)) ?? null;
}

class Checker {
	readonly failures: RuleFailure[] = [];
	readonly #lowered = new Map<string, string>();
	readonly #collapsed = new Map<string, string>();
	readonly #frequency = new Map<string, number>();

	constructor(readonly corpus: CorpusView) {}

	fail(rule: string, message: string, id?: string): void {
		this.failures.push(id === undefined ? {rule, message} : {rule, id, message});
	}

	lowered(path: string): string | undefined {
		const cached = this.#lowered.get(path);
		if (cached !== undefined) return cached;
		const raw = this.corpus.documents.get(path);
		if (raw === undefined) return undefined;
		const lowered = raw.toLowerCase();
		this.#lowered.set(path, lowered);
		return lowered;
	}

	/** Served documents containing `text` once both are lowercased with whitespace runs collapsed. */
	sharedTextFrequency(text: string): number {
		let count = 0;
		for (const path of this.corpus.documents.keys()) {
			let collapsed = this.#collapsed.get(path);
			if (collapsed === undefined) {
				collapsed = collapseWhitespace(this.lowered(path) ?? "");
				this.#collapsed.set(path, collapsed);
			}
			if (collapsed.includes(text)) count += 1;
		}
		return count;
	}

	/**
	 * Served documents matching `identifier` in their text or their path, case-insensitive and
	 * boundary-aware: the exact index holds the path, so a document named by the identifier matches it.
	 */
	documentFrequency(identifier: string): number {
		const needle = identifier.toLowerCase();
		const cached = this.#frequency.get(needle);
		if (cached !== undefined) return cached;
		let count = 0;
		for (const path of this.corpus.documents.keys()) {
			if (containsBounded(path.toLowerCase(), needle) || containsBounded(this.lowered(path) ?? "", needle)) count += 1;
		}
		this.#frequency.set(needle, count);
		return count;
	}
}

function checkTags(checker: Checker, query: EvalQuery): void {
	for (const tag of query.tags) if (!KNOWN_TAGS.has(tag)) checker.fail("tags:unknown", `tag ${tag} is not part of the v1 scheme`, query.id);
	const difficulty = query.tags.filter((tag) => tag === "easy" || tag === "hard");
	if (difficulty.length !== 1) checker.fail("tags:difficulty", "needs exactly one of easy or hard", query.id);
	const sets = query.tags.filter((tag) => tag === "june" || tag === "new");
	if (sets.length !== 1) checker.fail("tags:set", "needs exactly one of june or new", query.id);
	const slices = query.tags.filter((tag) => (SLICES as readonly string[]).includes(tag));
	if (slices.length > 1) checker.fail("slices:disjoint", `in more than one named slice: ${slices.join(", ")}`, query.id);
	if (slices.length > 0 && !query.tags.includes("new")) checker.fail("slices:new-only", "named slices hold new queries only", query.id);
}

export interface DifficultySignals {
	readonly titleHits: readonly string[];
	readonly identifiers: readonly string[];
}

/** The mechanical easy or hard rule: easy when the query has a title word of a target or an identifier-shaped term. */
export function difficultySignals(query: string, targets: readonly string[], documents: ReadonlyMap<string, string>): DifficultySignals {
	const titles = targets.map((path) => titleWords(path, documents.get(path) ?? null));
	return {titleHits: titleWordHits(query, titles), identifiers: identifierShapedTerms(query)};
}

export function mechanicalDifficulty(signals: DifficultySignals): "easy" | "hard" {
	return signals.titleHits.length > 0 || signals.identifiers.length > 0 ? "easy" : "hard";
}

function checkDifficulty(checker: Checker, query: EvalQuery, targets: readonly string[]): void {
	const signals = difficultySignals(query.query, targets, checker.corpus.documents);
	if (query.tags.includes("hard")) {
		if (signals.titleHits.length > 0) checker.fail("hard:title-word", `title words ${signals.titleHits.join(", ")}`, query.id);
		if (signals.identifiers.length > 0) checker.fail("hard:identifier", `identifier-shaped terms ${signals.identifiers.join(", ")}`, query.id);
	}
	if (query.tags.includes("easy") && mechanicalDifficulty(signals) === "hard") {
		checker.fail("easy:no-signal", "tagged easy with no title word and no identifier-shaped term", query.id);
	}
}

function checkJune(checker: Checker, query: EvalQuery, row: JuneProvenance): void {
	if (query.split !== "dev") checker.fail("june:dev", "June queries belong to dev only", query.id);
	const missing = row.targets.filter((path) => !checker.corpus.documents.has(path));
	if (missing.length > 0 && !query.tags.includes("missing-target")) {
		checker.fail("june:missing-target", `targets gone at the pin without the missing-target tag: ${missing.join(", ")}`, query.id);
	}
	if (missing.length === 0 && query.tags.includes("missing-target")) checker.fail("june:missing-target", "tagged missing-target with every target present", query.id);
	checkDifficulty(checker, query, row.targets);
	for (const match of scanForSecrets(query.query)) checker.fail("secret:scan", `matches the ${match.kind} pattern`, query.id);
}

function checkSourceAndPassage(checker: Checker, query: EvalQuery, row: NewProvenance): string | undefined {
	const raw = checker.corpus.documents.get(row.source);
	if (raw === undefined) {
		checker.fail("source:served", `${row.source} is not served at the pinned commit`, query.id);
		return undefined;
	}
	if (isRestricted(row.source, raw)) checker.fail("source:restricted", `${row.source} is restricted`, query.id);
	// An index row summarizes another document, which then answers the query better than the source.
	if (row.source.split("/").at(-1) === "INDEX.md") checker.fail("source:index", `${row.source} is an index file`, query.id);
	if (row.passage.length < PASSAGE_LENGTH.min || row.passage.length > PASSAGE_LENGTH.max) {
		checker.fail("passage:length", `passage is ${row.passage.length} characters, outside ${PASSAGE_LENGTH.min} to ${PASSAGE_LENGTH.max}`, query.id);
	}
	if (raw.slice(row.offset, row.offset + row.passage.length) !== row.passage) {
		checker.fail("passage:verbatim", `passage is not at offset ${row.offset} of ${row.source}`, query.id);
	}
	const shared = checker.sharedTextFrequency(longestSentence(row.passage));
	if (shared > MAX_PASSAGE_DOCUMENTS) {
		checker.fail("passage:common", `the passage's longest sentence occurs in ${shared} documents, over ${MAX_PASSAGE_DOCUMENTS}`, query.id);
	}
	return raw;
}

function checkDeep(checker: Checker, query: EvalQuery, row: NewProvenance, raw: string): void {
	if (row.offset < DEEP_OFFSET) checker.fail("deep:offset", `offset ${row.offset} is under ${DEEP_OFFSET}`, query.id);
	if (!query.tags.includes("hard")) checker.fail("deep:hard", "deep-passage queries are hard", query.id);
	const anchor = row.anchor?.trim().toLowerCase() ?? "";
	if (anchor.length < 3) {
		checker.fail("deep:anchor", "a deep-passage query records an anchor of at least 3 characters", query.id);
		return;
	}
	if (!containsBounded(row.passage.toLowerCase(), anchor)) checker.fail("deep:anchor", "the anchor is not in the passage", query.id);
	const head = [...documentTitles(raw), raw.slice(0, DEEP_OFFSET)].join("\n").toLowerCase();
	if (containsBounded(head, anchor)) checker.fail("deep:anchor", `the anchor occurs in the title or first ${DEEP_OFFSET} characters`, query.id);
}

function checkIdentifier(checker: Checker, query: EvalQuery, row: NewProvenance): void {
	const identifier = row.identifier;
	if (identifier === undefined || row.identifier_kind === undefined) {
		checker.fail("identifier:recorded", "an exact-identifier query records its identifier and kind", query.id);
		return;
	}
	if (!queryTerms(query.query).includes(identifier)) checker.fail("identifier:in-query", `${identifier} is not a term of the query`, query.id);
	const kind = identifierKind(identifier);
	if (kind !== row.identifier_kind) checker.fail("identifier:kind", `${identifier} has kind ${kind ?? "none"}, recorded ${row.identifier_kind}`, query.id);
	if (!containsBounded(row.passage.toLowerCase(), identifier.toLowerCase())) {
		checker.fail("identifier:in-passage", `${identifier} is not in the passage`, query.id);
	}
	if (row.identifier_kind === "file-name") {
		const needle = identifier.toLowerCase();
		const named = [...checker.corpus.documents.keys()].find((path) => path !== row.source && containsBounded(path.toLowerCase(), needle));
		if (named !== undefined) checker.fail("identifier:names-other", `${identifier} names another document, ${named}`, query.id);
	}
	const frequency = checker.documentFrequency(identifier);
	if (frequency > MAX_IDENTIFIER_DOCUMENTS) {
		checker.fail("identifier:frequency", `${identifier} occurs in ${frequency} documents, over ${MAX_IDENTIFIER_DOCUMENTS}`, query.id);
	}
}

function checkTitleWordSlice(checker: Checker, query: EvalQuery, row: NewProvenance, raw: string): void {
	if (titleWordHits(query.query, [titleWords(row.source, raw)]).length === 0) {
		checker.fail("title-word:hit", "a title-word query uses a word of its source's title", query.id);
	}
	const identifiers = queryTerms(query.query).filter((term) => identifierKind(term) !== null);
	if (identifiers.length > 0) checker.fail("title-word:identifier", `holds identifiers ${identifiers.join(", ")}`, query.id);
	if (!query.tags.includes("easy")) checker.fail("title-word:easy", "title-word queries are easy", query.id);
}

function checkVerifier(checker: Checker, query: EvalQuery, row: NewProvenance): void {
	if (writerFamily(row.writer_model) === writerFamily(row.verifier_model)) {
		checker.fail("verifier:cross-family", `writer ${row.writer_model} and verifier ${row.verifier_model} are one family`, query.id);
	}
	const deep = row.stratum === "deep-passage";
	const passed = row.verifier.answers && row.verifier.standalone && (deep ? row.verifier.head_answers === false : row.verifier.head_answers === null);
	if (!passed) checker.fail("verifier:pass", `verifier result ${JSON.stringify(row.verifier)} is not a pass`, query.id);
}

function checkNew(checker: Checker, query: EvalQuery, row: NewProvenance): void {
	const slice = sliceOf(query);
	if ((slice ?? "ordinary") !== row.stratum) checker.fail("provenance:stratum", `stratum ${row.stratum} does not match the tags`, query.id);
	const raw = checkSourceAndPassage(checker, query, row);
	checkDifficulty(checker, query, [row.source]);
	if (query.tags.includes("hard")) {
		const run = firstSharedRun(contentStems(query.query), contentStems(row.passage), LIFT_RUN);
		if (run !== null) checker.fail("hard:lift", `copies the run "${run.join(" ")}" from its passage`, query.id);
	}
	if (raw !== undefined && row.stratum === "deep-passage") checkDeep(checker, query, row, raw);
	if (row.stratum === "exact-identifier") checkIdentifier(checker, query, row);
	if (raw !== undefined && row.stratum === "title-word") checkTitleWordSlice(checker, query, row, raw);
	if (row.stratum === "ordinary" && !query.tags.includes("hard")) checker.fail("ordinary:hard", "ordinary new queries are hard", query.id);
	checkVerifier(checker, query, row);
	if (row.checker !== "pass") checker.fail("checker:stamp", "provenance does not record a checker pass", query.id);
	const secretTexts = [query.query, row.passage, row.anchor ?? ""];
	for (const text of secretTexts) for (const match of scanForSecrets(text)) checker.fail("secret:scan", `matches the ${match.kind} pattern`, query.id);
}

function shingles(stemsList: readonly string[]): Set<string> {
	const result = new Set<string>();
	for (let start = 0; start + PASSAGE_SHINGLE <= stemsList.length; start += 1) result.add(stemsList.slice(start, start + PASSAGE_SHINGLE).join(" "));
	return result;
}

interface Pairing {
	readonly query: EvalQuery;
	readonly row: Provenance;
}

function sourcesOf(row: Provenance): readonly string[] {
	return row.set === "new" ? [row.source] : row.targets;
}

function checkSharedSources(checker: Checker, pairings: readonly Pairing[], devSources: ReadonlySet<string>): void {
	const newSources = new Map<string, string>();
	for (const {query, row} of pairings) {
		if (row.set !== "new") continue;
		const earlier = newSources.get(row.source);
		if (earlier !== undefined) checker.fail("source:unique", `${row.source} is also the source of ${earlier}`, query.id);
		newSources.set(row.source, query.id);
		if (query.split === "test" && devSources.has(row.source)) checker.fail("leak:shared-source", `${row.source} is a dev source too`, query.id);
	}
}

/** Near-duplicate query text anywhere in the set; June pairs are exempt, being inherited as written. */
function checkNearDuplicates(checker: Checker, pairings: readonly Pairing[]): void {
	const stemSets = pairings.map(({query, row}) => ({query, row, stems: new Set(contentStems(query.query))}));
	stemSets.forEach((left, leftIndex) => {
		for (const right of stemSets.slice(leftIndex + 1)) {
			if (left.row.set === "june" && right.row.set === "june") continue;
			const similarity = jaccard(left.stems, right.stems);
			if (similarity >= NEAR_DUPLICATE_JACCARD) {
				checker.fail("leak:near-duplicate", `query overlaps ${left.query.id} (Jaccard ${similarity.toFixed(2)})`, right.query.id);
			}
		}
	});
}

function overlapShare(passageShingles: ReadonlySet<string>, sourceShingles: ReadonlySet<string>): number {
	let shared = 0;
	for (const shingle of passageShingles) if (sourceShingles.has(shingle)) shared += 1;
	return shared / passageShingles.size;
}

/** A test passage or identifier that also appears in a dev source document leaks the answer across splits. */
function checkTestContentInDev(checker: Checker, pairings: readonly Pairing[], devSources: ReadonlySet<string>): void {
	const devShingles = [...devSources].map((path) => shingles(contentStems(checker.corpus.documents.get(path) ?? "")));
	for (const {query, row} of pairings) {
		if (query.split !== "test" || row.set !== "new") continue;
		const passageShingles = shingles(contentStems(row.passage));
		if (passageShingles.size > 0 && devShingles.some((sourceShingles) => overlapShare(passageShingles, sourceShingles) >= PASSAGE_OVERLAP)) {
			checker.fail("leak:passage", "most of the passage appears in a dev source document", query.id);
		}
		if (row.identifier === undefined) continue;
		const needle = row.identifier.toLowerCase();
		const leaked = [...devSources].find((path) => containsBounded(checker.lowered(path) ?? "", needle));
		if (leaked !== undefined) checker.fail("leak:identifier", `${row.identifier} also occurs in dev source ${leaked}`, query.id);
	}
}

/** Leakage between splits: shared sources, near-duplicate queries, and test passages or identifiers found in dev sources. */
function checkLeakage(checker: Checker, pairings: readonly Pairing[]): void {
	const devSources = new Set(pairings.filter(({query}) => query.split === "dev").flatMap(({row}) => sourcesOf(row)));
	checkSharedSources(checker, pairings, devSources);
	checkNearDuplicates(checker, pairings);
	checkTestContentInDev(checker, pairings, devSources);
}

function countQueries(pairings: readonly Pairing[]): Record<string, number> {
	const counts = Object.create(null) as Record<string, number>;
	counts.total = pairings.length;
	const bump = (key: string) => {
		counts[key] = (counts[key] ?? 0) + 1;
	};
	for (const {query, row} of pairings) {
		bump(query.split);
		for (const tag of query.tags) bump(`${query.split}:${tag}`);
		if (row.set === "new") {
			bump(`${query.split}:stratum:${row.stratum}`);
			bump(`writer:${row.writer_model}`);
			bump(`${query.split}:writer:${row.writer_model}`);
			if (row.identifier_kind !== undefined) bump(`${query.split}:identifier:${row.identifier_kind}`);
		}
	}
	return counts;
}

function checkFloors(checker: Checker, counts: Readonly<Record<string, number>>, floors: Floors): void {
	const count = (key: string) => counts[key] ?? 0;
	const atLeast = (rule: string, actual: number, floor: number) => {
		if (actual < floor) checker.fail(rule, `${actual} is under the floor of ${floor}`);
	};
	atLeast("floor:total", count("total"), floors.total);
	if (count("dev:june") + count("test:june") !== floors.juneCount) {
		checker.fail("floor:june", `${count("dev:june") + count("test:june")} June queries, expected ${floors.juneCount}`);
	}
	atLeast("floor:new", count("dev:new") + count("test:new"), floors.newTotal);
	atLeast("floor:test-share", count("test"), Math.ceil(floors.testShare * count("total")));
	atLeast("floor:test", count("test"), floors.testMinimum);
	for (const stratum of STRATA) atLeast(`floor:test-${stratum}`, count(`test:stratum:${stratum}`), floors.test[stratum]);
	for (const kind of IDENTIFIER_KINDS) atLeast(`floor:test-${kind}`, count(`test:identifier:${kind}`), floors.testIdentifierKind);
	atLeast("floor:dev-new", count("dev:new"), floors.devNew);
	atLeast("floor:dev-deep-passage", count("dev:stratum:deep-passage"), floors.devDeep);
	atLeast("floor:dev-exact-identifier", count("dev:stratum:exact-identifier"), floors.devIdentifier);
	atLeast("floor:test-easy", count("test:easy"), 1);
	atLeast("floor:test-hard", count("test:hard"), 1);
}

export interface CheckInput {
	readonly queries: readonly EvalQuery[];
	readonly provenance: readonly Provenance[];
	readonly corpus: CorpusView;
	readonly floors: Floors;
}

export function checkQuerySet(input: CheckInput): CheckResult {
	const checker = new Checker(input.corpus);
	const rows = new Map<string, Provenance>();
	for (const row of input.provenance) {
		if (rows.has(row.id)) checker.fail("provenance:duplicate", "two provenance rows", row.id);
		rows.set(row.id, row);
	}
	const queryIds = new Set(input.queries.map((query) => query.id));
	for (const id of rows.keys()) if (!queryIds.has(id)) checker.fail("provenance:orphan", "a provenance row with no query", id);
	const pairings: Pairing[] = [];
	for (const query of input.queries) {
		checkTags(checker, query);
		const row = rows.get(query.id);
		if (row === undefined) {
			checker.fail("provenance:missing", "no provenance row", query.id);
			continue;
		}
		if (!query.tags.includes(row.set)) checker.fail("provenance:set", `provenance set ${row.set} does not match the tags`, query.id);
		if (row.set === "june") checkJune(checker, query, row);
		else checkNew(checker, query, row);
		pairings.push({query, row});
	}
	checkLeakage(checker, pairings);
	const counts = countQueries(pairings);
	checkFloors(checker, counts, input.floors);
	return {failures: checker.failures, counts};
}
