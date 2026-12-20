/*
 * The seeded document sample and split for the v1 query set (CAI-2374). Documents are ranked by a
 * hash of seed and path, so the draw is reproducible from `split.json` and the pinned corpus alone.
 * Each sampled document yields one query; a reserve list per stratum replaces any document the
 * writer cannot use, and every replacement is recorded with its reason.
 */
import {createHash} from "node:crypto";

import {isRestricted, MAX_IDENTIFIER_DOCUMENTS, type Stratum} from "./query-check.ts";
import {containsBounded, identifierKind, type IdentifierKind} from "./query-text.ts";

export const MIN_DOCUMENT_CHARACTERS = 400;
export const DEEP_DOCUMENT_CHARACTERS = 12_000;
const PROJECT_SHARE_CAP = 0.2;
const CANDIDATE_LIMIT = 15;

export interface SampleQuota {
	readonly stratum: Stratum;
	readonly identifierKind?: IdentifierKind;
	readonly test: number;
	readonly dev: number;
}

/** The size ruling: test 120 (24 deep, 24 identifier at 8 per kind, 16 title-word, 56 ordinary), dev 80. */
export const V1_QUOTAS: readonly SampleQuota[] = [
	{stratum: "exact-identifier", identifierKind: "ticket-key", test: 8, dev: 5},
	{stratum: "exact-identifier", identifierKind: "file-name", test: 8, dev: 5},
	{stratum: "exact-identifier", identifierKind: "function-name", test: 8, dev: 5},
	{stratum: "deep-passage", test: 24, dev: 20},
	{stratum: "title-word", test: 16, dev: 10},
	{stratum: "ordinary", test: 56, dev: 35},
];

export const WRITERS = ["claude", "codex"] as const;
export type Writer = (typeof WRITERS)[number];

export interface SampleSlot {
	readonly id: string;
	readonly stratum: Stratum;
	readonly identifierKind?: IdentifierKind;
	readonly split: "dev" | "test";
	readonly writer: Writer;
	readonly source: string;
	readonly candidates?: readonly string[];
}

export interface SamplePlan {
	readonly seeds: {readonly sample: string; readonly split: string};
	readonly slots: readonly SampleSlot[];
	/** Per quota key, the next documents in rank order, taken in turn when a slot's document is skipped. */
	readonly reserves: Readonly<Record<string, readonly string[]>>;
}

export function quotaKey(quota: Pick<SampleQuota, "stratum" | "identifierKind">): string {
	return quota.identifierKind === undefined ? quota.stratum : `${quota.stratum}:${quota.identifierKind}`;
}

function rank(seed: string, scope: string, path: string): string {
	return createHash("sha256").update(`${seed}\u0000${scope}\u0000${path}`).digest("hex");
}

function projectOf(path: string): string {
	const parts = path.split("/");
	if (parts[0] === "_global") return parts.slice(0, 3).join("/");
	return parts.length > 1 ? (parts[0] ?? "(root)") : "(root)";
}

const IDENTIFIER_PATTERNS: Readonly<Record<IdentifierKind, RegExp>> = {
	"ticket-key": /\b[A-Z][A-Z0-9]{1,9}-\d+\b/g,
	"file-name": /[\w@./-]*[\w-]\.[A-Za-z0-9]{1,6}\b/g,
	"function-name": /\b[a-z][a-z0-9]*(?:(?:[A-Z][a-z0-9]*)+|(?:_[a-z0-9]+)+)\b/g,
};

/** Identifier tokens of one kind in a text, as written, in first-seen order. */
export function identifierTokens(text: string, kind: IdentifierKind): string[] {
	const seen = new Set<string>();
	for (const match of text.matchAll(IDENTIFIER_PATTERNS[kind])) {
		const token = match[0];
		if (identifierKind(token) === kind) seen.add(token);
	}
	return [...seen].sort((left, right) => preference(text, right, kind) - preference(text, left, kind));
}

/** Writers see the likeliest real identifiers first: called names, and file names other than notes. */
function preference(text: string, token: string, kind: IdentifierKind): number {
	if (kind === "function-name") return text.includes(`${token}(`) ? 1 : 0;
	if (kind === "file-name") return /\.md$/i.test(token) ? 0 : 1;
	return 0;
}

/**
 * Identifiers of `kind` in `raw` that occur, case-insensitive and boundary-aware, in at most the
 * checker's limit of documents. `lowered` holds every served document lowercased.
 */
export function rareIdentifiers(raw: string, kind: IdentifierKind, lowered: ReadonlyMap<string, string>): string[] {
	const rare: string[] = [];
	for (const token of identifierTokens(raw, kind)) {
		const needle = token.toLowerCase();
		let count = 0;
		for (const text of lowered.values()) {
			if (text.includes(needle) && containsBounded(text, needle)) count += 1;
			if (count > MAX_IDENTIFIER_DOCUMENTS) break;
		}
		if (count <= MAX_IDENTIFIER_DOCUMENTS) rare.push(token);
		if (rare.length >= CANDIDATE_LIMIT) break;
	}
	return rare;
}

function eligible(path: string, raw: string, excluded: ReadonlySet<string>): boolean {
	return !excluded.has(path) && raw.length >= MIN_DOCUMENT_CHARACTERS && !isRestricted(path, raw);
}

interface Drawn {
	readonly quota: SampleQuota;
	readonly primary: string[];
	readonly reserve: string[];
	readonly candidates: Map<string, string[]>;
}

/** Draws `2 * size` documents for one quota in rank order, at most a fifth of them from one project. */
function draw(quota: SampleQuota, seed: string, pool: readonly string[], used: Set<string>, accepts: (path: string) => string[] | null): Drawn {
	const size = quota.test + quota.dev;
	const cap = Math.max(2, Math.ceil(PROJECT_SHARE_CAP * size));
	const perProject = new Map<string, number>();
	const picked: string[] = [];
	const candidates = new Map<string, string[]>();
	const key = quotaKey(quota);
	const ordered = [...pool].sort((left, right) => (rank(seed, key, left) < rank(seed, key, right) ? -1 : 1));
	for (const path of ordered) {
		if (picked.length >= 2 * size) break;
		if (used.has(path)) continue;
		const project = projectOf(path);
		if ((perProject.get(project) ?? 0) >= cap) continue;
		const accepted = accepts(path);
		if (accepted === null) continue;
		picked.push(path);
		used.add(path);
		perProject.set(project, (perProject.get(project) ?? 0) + 1);
		if (accepted.length > 0) candidates.set(path, accepted);
	}
	return {quota, primary: picked.slice(0, size), reserve: picked.slice(size), candidates};
}

export interface SampleInput {
	readonly documents: ReadonlyMap<string, string>;
	readonly excluded: ReadonlySet<string>;
	readonly seeds: {readonly sample: string; readonly split: string};
	readonly quotas: readonly SampleQuota[];
}

export function planSample(input: SampleInput): SamplePlan {
	const pool = [...input.documents.keys()].filter((path) => eligible(path, input.documents.get(path) ?? "", input.excluded));
	const lowered = new Map([...input.documents].map(([path, raw]) => [path, raw.toLowerCase()] as const));
	const used = new Set<string>();
	const draws = input.quotas.map((quota) =>
		draw(quota, input.seeds.sample, pool, used, (path) => {
			const raw = input.documents.get(path) ?? "";
			if (quota.identifierKind !== undefined) {
				const rare = rareIdentifiers(raw, quota.identifierKind, lowered);
				return rare.length > 0 ? rare : null;
			}
			if (quota.stratum === "deep-passage") return raw.length >= DEEP_DOCUMENT_CHARACTERS ? [] : null;
			return [];
		}),
	);
	const slots: SampleSlot[] = [];
	const reserves: Record<string, readonly string[]> = Object.create(null) as Record<string, readonly string[]>;
	let writerTurn = 0;
	for (const drawn of draws) {
		const key = quotaKey(drawn.quota);
		reserves[key] = drawn.reserve;
		const bySplitRank = [...drawn.primary].sort((left, right) => (rank(input.seeds.split, key, left) < rank(input.seeds.split, key, right) ? -1 : 1));
		const testSet = new Set(bySplitRank.slice(0, drawn.quota.test));
		for (const split of ["test", "dev"] as const) {
			for (const source of drawn.primary.filter((path) => testSet.has(path) === (split === "test"))) {
				const writer = WRITERS[writerTurn % WRITERS.length] ?? "claude";
				writerTurn += 1;
				const candidates = drawn.candidates.get(source);
				slots.push({
					id: `new-${String(slots.length + 1).padStart(3, "0")}`,
					stratum: drawn.quota.stratum,
					...(drawn.quota.identifierKind === undefined ? {} : {identifierKind: drawn.quota.identifierKind}),
					split,
					writer,
					source,
					...(candidates === undefined ? {} : {candidates}),
				});
			}
		}
	}
	return {seeds: input.seeds, slots, reserves};
}
