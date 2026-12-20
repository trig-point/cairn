/*
 * The checker's tokens against SQLite's own `porter unicode61` tokenizer, the one `fts_text` uses
 * (design D6). FTS5 is the oracle: an `fts5vocab` instance table lists the terms it indexed, in order.
 */
import {DatabaseSync} from "node:sqlite";
import fc from "fast-check";
import {afterAll, describe, expect, it} from "vitest";

import {porterStem} from "./porter.ts";
import {stems} from "./query-text.ts";

const database = new DatabaseSync(":memory:");
database.exec("CREATE VIRTUAL TABLE docs USING fts5(body, tokenize='porter unicode61'); CREATE VIRTUAL TABLE terms USING fts5vocab(docs, instance);");
const insert = database.prepare("INSERT INTO docs(rowid, body) VALUES (1, ?)");
const indexed = database.prepare("SELECT term FROM terms WHERE doc = 1 ORDER BY offset");

afterAll(() => database.close());

function ftsTerms(text: string): string[] {
	database.exec("DELETE FROM docs");
	insert.run(text);
	return indexed.all().map((row) => String(row.term));
}

const ALPHABET = "abcdefghijklmnopqrstuvwxyz";

/** Every word over `alphabet` of 1 to `maxLength` letters. */
function lowercaseWords(alphabet: string, maxLength: number): string[] {
	const words: string[] = [];
	let frontier = [""];
	for (let length = 1; length <= maxLength; length += 1) {
		frontier = frontier.flatMap((prefix) => [...alphabet].map((letter) => prefix + letter));
		for (const word of frontier) words.push(word);
	}
	return words;
}

/** FTS5's term for each word, indexing many words per row so a large list stays fast. */
function ftsTermsInChunks(words: readonly string[]): string[] {
	const chunk = 5000;
	const terms = new Array<string>(words.length);
	for (let start = 0; start < words.length; start += chunk) {
		ftsTerms(words.slice(start, start + chunk).join(" ")).forEach((term, offset) => {
			terms[start + offset] = term;
		});
	}
	return terms;
}

const WORDS = [
	"caresses", "ponies", "ties", "caress", "cats", "feed", "agreed", "plastered", "bled", "motoring", "sing",
	"conflated", "troubled", "sized", "hopping", "tanned", "falling", "hissing", "fizzed", "failing", "filing",
	"happy", "sky", "relational", "conditional", "rational", "valenci", "hesitanci", "digitizer", "conformabli",
	"radicalli", "differentli", "vileli", "analogousli", "vietnamization", "predication", "operator", "feudalism",
	"decisiveness", "hopefulness", "callousness", "formaliti", "sensitiviti", "sensibiliti", "triplicate",
	"formative", "formalize", "electriciti", "electrical", "hopeful", "goodness", "revival", "allowance",
	"inference", "airliner", "gyroscopic", "adjustable", "defensible", "irritant", "replacement", "adjustment",
	"dependent", "adoption", "homologou", "communism", "activate", "angulariti", "homologous", "effective",
	"bowdlerize", "probate", "rate", "cease", "controll", "roll", "generalizations", "logically", "fsyncs", "fsync",
	"embeddings", "retrieval", "retriever", "queries", "a", "is", "be", "ok",
];

describe("the Porter stemmer", () => {
	it("matches FTS5 on the classic Porter word list", () => {
		expect(WORDS.map(porterStem)).toEqual(ftsTerms(WORDS.join(" ")));
	});

	it("matches FTS5 on random lowercase words", () => {
		fc.assert(
			fc.property(fc.array(fc.stringMatching(/^[a-z]{1,14}$/), {minLength: 1, maxLength: 20}), (words) => {
				expect(words.map(porterStem)).toEqual(ftsTerms(words.join(" ")));
			}),
			{numRuns: 300},
		);
	});

	it("matches FTS5 on every word of up to 4 letters and on 5-letter words over suffix letters", () => {
		const words = lowercaseWords(ALPHABET, 4).concat(lowercaseWords("aeiysdtlbzng", 5).filter((word) => word.length === 5));
		const expected = ftsTermsInChunks(words);
		const mismatched = words.filter((word, index) => porterStem(word) !== expected[index]);
		expect(mismatched).toEqual([]);
	});

});

describe("the tokenizer", () => {
	it("splits, lowercases and stems text the way porter unicode61 does", () => {
		const text = "CAI-2071's parseUserConfig: Running naïve café, 2026-05-11 (logically)!";
		expect(stems(text)).toEqual(ftsTerms(text));
	});

	it("matches FTS5 on random ASCII text with punctuation and identifiers", () => {
		const piece = fc.oneof(
			fc.stringMatching(/^[A-Za-z]{1,12}$/),
			fc.stringMatching(/^[A-Z]{2,4}-[0-9]{1,4}$/),
			fc.stringMatching(/^[a-z]{2,6}[A-Z][a-z]{2,6}$/),
			fc.stringMatching(/^[a-z_]{2,10}\.(ts|md|json)$/),
			fc.stringMatching(/^[0-9]{1,5}$/),
		);
		const separator = fc.constantFrom(" ", ", ", ". ", " (", ") ", "/", "-", "\n", ": ", "'s ");
		fc.assert(
			fc.property(fc.array(fc.tuple(piece, separator), {minLength: 1, maxLength: 15}), (parts) => {
				const text = parts.map(([word, gap]) => `${word}${gap}`).join("");
				expect(stems(text)).toEqual(ftsTerms(text));
			}),
			{numRuns: 300},
		);
	});
});
