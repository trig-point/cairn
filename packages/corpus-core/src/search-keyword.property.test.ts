import {DatabaseSync} from "node:sqlite";
import fc from "fast-check";
import {describe, expect, it} from "vitest";
import {buildMatchExpressions, createKeywordTables, indexKeywordChunks, keywordTableNames} from "./search-keyword.ts";

const GENERATION = 1;
const NAMES = keywordTableNames(GENERATION);

/** Written from D6's wording, character by character, so it does not share the implementation's regexes. */
function oracleIdentifierShaped(term: string): boolean {
	let end = term.length;
	while (end > 0 && "?!,;:.".includes(term.charAt(end - 1))) end--;
	const characters = [...term.slice(0, end)];
	const isWord = (character: string | undefined) => character !== undefined && /^[\p{L}\p{N}]$/u.test(character);
	let letters = false;
	let digits = false;
	for (let position = 0; position < characters.length; position++) {
		const character = characters[position] ?? "";
		if (/^\p{L}$/u.test(character)) letters = true;
		if (/^\p{N}$/u.test(character)) digits = true;
		if ("-_./".includes(character) && isWord(characters[position - 1]) && isWord(characters[position + 1])) return true;
		if (/^\p{Ll}$/u.test(characters[position - 1] ?? "") && /^\p{Lu}$/u.test(character)) return true;
	}
	return letters && digits;
}

/** Reads one `"..."` string (a doubled quote stands for one quote) starting at `start`. */
function readQuoted(expression: string, start: number): {term: string; next: number} | null {
	if (expression.charAt(start) !== '"') return null;
	let term = "";
	let position = start + 1;
	while (position < expression.length) {
		const character = expression.charAt(position);
		if (character !== '"') {
			term += character;
			position++;
		} else if (expression.charAt(position + 1) === '"') {
			term += '"';
			position += 2;
		} else {
			return {term, next: position + 1};
		}
	}
	return null;
}

/** Splits `"a" OR "b""c"` into its unquoted terms, or returns null when anything else appears. */
function quotedTerms(expression: string): string[] | null {
	const terms: string[] = [];
	let position = 0;
	while (position < expression.length) {
		if (terms.length > 0) {
			if (!expression.startsWith(" OR ", position)) return null;
			position += 4;
		}
		const quoted = readQuoted(expression, position);
		if (quoted === null) return null;
		terms.push(quoted.term);
		position = quoted.next;
	}
	return terms.length > 0 ? terms : null;
}

const SYNTAX = ['"', "'", "*", "^", ":", "(", ")", "-", "+", "{", "}", "NEAR", "AND", "OR", "NOT", "?", ".", "/", "_", ",", ";", "!", "\\", "CAI-2071", "fsync", "parseUserConfig", "2071", "\u0000", "\u0001"];
const queryText = fc.oneof(
	fc.string({unit: "binary", maxLength: 40}),
	fc.string({unit: "grapheme", maxLength: 40}),
	fc
		.array(fc.tuple(fc.oneof(fc.constantFrom(...SYNTAX), fc.string({unit: "grapheme-ascii", maxLength: 8})), fc.constantFrom(" ", "", "\t")), {maxLength: 12})
		.map((pairs) => pairs.map(([part, separator]) => `${part}${separator}`).join("")),
);

describe("query construction over any input", () => {
	it("builds MATCH expressions that parse, hold only quoted terms, and send each identifier-shaped term to fts_exact whole", () => {
		const db = new DatabaseSync(":memory:");
		createKeywordTables(db, GENERATION);
		indexKeywordChunks(db, GENERATION, [
			{chunkId: 1, path: "a.md", title: "Store", headingChain: ["Store"], rendered: "Path: a.md\n\nfsync CAI-2071 parseUserConfig packages/core/src/bm25.ts", fields: {kind: "notes", tags: [], topics: [], status: null}},
		]);
		const text = db.prepare(`SELECT count(*) AS total FROM ${NAMES.text} WHERE ${NAMES.text} MATCH ?`);
		const exact = db.prepare(`SELECT count(*) AS total FROM ${NAMES.exact} WHERE ${NAMES.exact} MATCH ?`);
		const violations: string[] = [];
		fc.assert(
			fc.property(queryText, (query) => {
				const expressions = buildMatchExpressions(query);
				for (const [name, expression, statement] of [
					["text", expressions.text, text],
					["exact", expressions.exact, exact],
				] as const) {
					if (expression === null) continue;
					if (quotedTerms(expression) === null) violations.push(`${JSON.stringify(query)}: ${name} expression ${JSON.stringify(expression)} is not only quoted terms`);
					try {
						statement.get(expression);
					} catch (error) {
						violations.push(`${JSON.stringify(query)}: ${name} MATCH ${JSON.stringify(expression)} threw ${(error as Error).message}`);
					}
				}
				const phrases = expressions.exact === null ? [] : (quotedTerms(expressions.exact) ?? []);
				for (const term of query.split(/[\s\p{Cc}]+/u).filter((part) => part !== "")) {
					const stripped = term.replace(/[?!,;:.]+$/u, "");
					if (oracleIdentifierShaped(term) && !phrases.includes(stripped)) {
						violations.push(`${JSON.stringify(query)}: identifier-shaped ${JSON.stringify(term)} is not one fts_exact phrase (${expressions.exact})`);
					}
				}
				for (const phrase of phrases) {
					if (!oracleIdentifierShaped(phrase)) violations.push(`${JSON.stringify(query)}: fts_exact got ${JSON.stringify(phrase)}, which is not identifier-shaped`);
				}
			}),
			{numRuns: 3000},
		);
		db.close();
		expect(violations.slice(0, 20)).toEqual([]);
	});
});
