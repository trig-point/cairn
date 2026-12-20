/*
 * Text rules the query checker applies (design D1, CAI-2374): tokens as the `fts_text` index
 * produces them (`porter unicode61`), title words, identifier shapes, and boundary-aware counting.
 * Each rule is one exact function, so every query, June included, is tagged the same way.
 */
import {extractH1, splitFrontmatter} from "@cairn/core";

import {porterStem} from "./porter.ts";

/** Pinned English stopwords, compared before stemming. Changing this list changes every tag. */
export const STOPWORDS: ReadonlySet<string> = new Set([
	"a", "about", "above", "after", "again", "against", "all", "am", "an", "and", "any", "are", "as", "at",
	"be", "because", "been", "before", "being", "below", "between", "both", "but", "by",
	"can", "could", "did", "do", "does", "doing", "down", "during", "each", "few", "for", "from", "further",
	"had", "has", "have", "having", "he", "her", "here", "hers", "herself", "him", "himself", "his", "how",
	"i", "if", "in", "into", "is", "it", "its", "itself", "just", "me", "more", "most", "my", "myself",
	"no", "nor", "not", "now", "of", "off", "on", "once", "only", "or", "other", "our", "ours", "ourselves", "out", "over", "own",
	"s", "same", "she", "should", "so", "some", "such", "t", "than", "that", "the", "their", "theirs", "them", "themselves",
	"then", "there", "these", "they", "this", "those", "through", "to", "too", "under", "until", "up", "very",
	"was", "we", "were", "what", "when", "where", "which", "while", "who", "whom", "why", "will", "with", "would",
	"you", "your", "yours", "yourself", "yourselves",
]);

/** Document kind words (the core type suffixes plus `handoff`): never title words, being generic. */
export const KIND_WORDS: ReadonlySet<string> = new Set([
	"plan", "notes", "investigation", "analysis", "research", "proposal", "guide", "pr", "review",
	"postmortem", "runbook", "logbook", "incident", "live", "handoff",
]);

const SEPARATOR = /[^\p{L}\p{N}\p{Co}]+/u;
const COMBINING_MARK = /\p{M}/gu;

/** Lowercase tokens split as `unicode61` splits them, with diacritics removed. */
export function tokenize(text: string): string[] {
	return text
		.normalize("NFD")
		.replace(COMBINING_MARK, "")
		.toLowerCase()
		.split(SEPARATOR)
		.filter((token) => token.length > 0);
}

/** Every token, stemmed: the sequence `porter unicode61` indexes. */
export function stems(text: string): string[] {
	return tokenize(text).map(porterStem);
}

/** Non-stopword tokens in order, stemmed. */
export function contentStems(text: string): string[] {
	return tokenize(text)
		.filter((token) => !STOPWORDS.has(token))
		.map(porterStem);
}

/** The document's titles: its frontmatter `title:` and its first H1, whichever are present and non-empty. */
export function documentTitles(raw: string): string[] {
	const {frontmatter} = splitFrontmatter(raw);
	const titleLine = frontmatter?.match(/^title:[ \t]*(.*)$/m)?.[1]?.trim().replace(/^(["'])(.*)\1$/, "$2");
	return [titleLine, extractH1(raw)].filter((title): title is string => title !== undefined && title !== null && title.length > 0);
}

/**
 * Title words of a document: tokens of the basename stem, the frontmatter title and the H1 together,
 * minus stopwords, kind words, all-digit tokens (dates and numbers) and single characters, then stemmed.
 */
export function titleWords(path: string, raw: string | null): Set<string> {
	const basename = path.split("/").pop() ?? path;
	const stem = basename.replace(/\.md$/i, "");
	const titles = raw === null ? [] : documentTitles(raw);
	const words = new Set<string>();
	for (const token of tokenize([stem, ...titles].join(" "))) {
		if (token.length < 2 || /^\p{N}+$/u.test(token) || STOPWORDS.has(token) || KIND_WORDS.has(token)) continue;
		words.add(porterStem(token));
	}
	return words;
}

/** Stems of `query` that are title words of any of `titles`, in query order. */
export function titleWordHits(query: string, titles: readonly ReadonlySet<string>[]): string[] {
	return stems(query).filter((stem) => titles.some((title) => title.has(stem)));
}

const LEADING_WRAPPERS = /^[("'`[{<]+/;
const TRAILING_WRAPPERS = /(?:\(\)|[)"'`\]}>?!,;:.])+$/;

/** Whitespace-separated terms with wrapping quotes, brackets, call parentheses and trailing sentence punctuation removed. */
export function queryTerms(query: string): string[] {
	return query
		.split(/\s+/)
		.map((term) => term.replace(LEADING_WRAPPERS, "").replace(TRAILING_WRAPPERS, ""))
		.filter((term) => term.length > 0);
}

/**
 * Design D6's identifier shape: a term with `-`, `_`, `.` or `/` between word characters, mixing
 * letters and digits, or with an inner capital (a lowercase letter then a capital, or a capital run
 * ending in a capitalized word, as in `PDFParser`). All-capital acronyms are not identifiers.
 */
export function isIdentifierShaped(term: string): boolean {
	if (/[\p{L}\p{N}][-_./][\p{L}\p{N}]/u.test(term)) return true;
	if (/\p{L}/u.test(term) && /\p{N}/u.test(term)) return true;
	return /\p{Ll}\p{Lu}/u.test(term) || /\p{Lu}\p{Lu}\p{Ll}/u.test(term);
}

export function identifierShapedTerms(query: string): string[] {
	return queryTerms(query).filter(isIdentifierShaped);
}

export const IDENTIFIER_KINDS = ["ticket-key", "file-name", "function-name"] as const;
export type IdentifierKind = (typeof IDENTIFIER_KINDS)[number];

/** Prefixes that look like ticket keys but name encodings and hashes; mirrors `@cairn/core`'s list. */
const TICKET_PREFIX_DENYLIST = new Set(["UTF", "SHA", "BASE", "ISO", "RFC", "CRC", "MD", "AES", "RSA", "SHA256", "UTF8"]);
const TICKET_KEY = /^([A-Z][A-Z0-9]{1,9})-\d+$/;
const FILE_EXTENSIONS =
	"ts|tsx|mts|cts|js|jsx|mjs|cjs|json|jsonl|md|py|sh|zsh|bash|yaml|yml|toml|rs|go|sql|css|scss|html|txt|lock|env|swift|kt|java|rb|plist|conf|ini|xml|csv|tsv|ps1|nix|lua|vue|svelte";
const FILE_NAME = new RegExp(`^(?:[\\w@][\\w@.-]*/)*[\\w@](?:[\\w@.-]*[\\w-])?\\.(?:${FILE_EXTENSIONS})$`, "i");
const CAMEL_CASE = /^[a-z][a-z0-9]*(?:[A-Z][a-z0-9]*)+$/;
const SNAKE_CASE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/;

/** The identifier kind a single term has, or null. Function names are camelCase or snake_case. */
export function identifierKind(term: string): IdentifierKind | null {
	const ticket = term.match(TICKET_KEY);
	if (ticket !== null) return TICKET_PREFIX_DENYLIST.has(ticket[1] ?? "") ? null : "ticket-key";
	if (FILE_NAME.test(term)) return "file-name";
	if (term.length >= 4 && (CAMEL_CASE.test(term) || SNAKE_CASE.test(term))) return "function-name";
	return null;
}

const WORD_CHAR = /[\p{L}\p{N}_]/u;

/**
 * Whether `needle` occurs in `haystack` case-insensitively with no letter, digit or underscore on
 * either side, so `CAI-221` does not match inside `CAI-2210`. Both are lowercased by the caller.
 */
export function containsBounded(haystackLower: string, needleLower: string): boolean {
	if (needleLower.length === 0) return false;
	let from = 0;
	for (;;) {
		const index = haystackLower.indexOf(needleLower, from);
		if (index < 0) return false;
		const before = index === 0 ? "" : haystackLower[index - 1] ?? "";
		const after = haystackLower[index + needleLower.length] ?? "";
		if (!WORD_CHAR.test(before) && !WORD_CHAR.test(after)) return true;
		from = index + 1;
	}
}

/** The first run of `size` consecutive stems `queryStems` shares with `passageStems`, or null. */
export function firstSharedRun(queryStems: readonly string[], passageStems: readonly string[], size: number): string[] | null {
	const passageRuns = new Set<string>();
	for (let start = 0; start + size <= passageStems.length; start += 1) passageRuns.add(JSON.stringify(passageStems.slice(start, start + size)));
	for (let start = 0; start + size <= queryStems.length; start += 1) {
		const run = queryStems.slice(start, start + size);
		if (passageRuns.has(JSON.stringify(run))) return run;
	}
	return null;
}

/** Jaccard similarity of two sets; 0 when both are empty. */
export function jaccard(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
	if (left.size === 0 && right.size === 0) return 0;
	let shared = 0;
	for (const item of left) if (right.has(item)) shared += 1;
	return shared / (left.size + right.size - shared);
}
