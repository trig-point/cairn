/*
 * Agreement with a small model: the lift rule and the title-word rule against brute-force references
 * written another way. The lift reference compares every query position with every passage position;
 * the title-word reference tests every pair of query and title tokens against the exclusions directly.
 */
import fc from "fast-check";
import {describe, expect, it} from "vitest";

import {porterStem} from "./porter.ts";
import {contentStems, firstSharedRun, KIND_WORDS, STOPWORDS, titleWordHits, titleWords} from "./query-text.ts";

const VOCABULARY = ["relay", "relays", "queue", "drain", "draining", "the", "a", "of", "gateway", "restart", "plan", "handoff", "2026", "x", "cache", "caching", "index"];
const words = (maxLength: number) => fc.array(fc.constantFrom(...VOCABULARY), {minLength: 0, maxLength});

function referenceSharesRun(queryStems: readonly string[], passageStems: readonly string[], size: number): boolean {
	for (let queryStart = 0; queryStart + size <= queryStems.length; queryStart += 1) {
		for (let passageStart = 0; passageStart + size <= passageStems.length; passageStart += 1) {
			let same = true;
			for (let offset = 0; offset < size; offset += 1) if (queryStems[queryStart + offset] !== passageStems[passageStart + offset]) same = false;
			if (same) return true;
		}
	}
	return false;
}

function referenceTitleHit(queryWords: readonly string[], titleTokens: readonly string[]): boolean {
	return queryWords.some((queryWord) =>
		titleTokens.some((titleWord) => {
			const lower = titleWord.toLowerCase();
			if (lower.length < 2 || /^[0-9]+$/.test(lower) || STOPWORDS.has(lower) || KIND_WORDS.has(lower)) return false;
			return porterStem(queryWord.toLowerCase()) === porterStem(lower);
		}),
	);
}

describe("the lift rule", () => {
	it("finds a shared run of 4 content stems exactly when the brute-force reference does", () => {
		fc.assert(
			fc.property(words(12), words(30), (queryWords, passageWords) => {
				const queryStems = contentStems(queryWords.join(" "));
				const passageStems = contentStems(passageWords.join(" "));
				expect(firstSharedRun(queryStems, passageStems, 4) !== null).toBe(referenceSharesRun(queryStems, passageStems, 4));
			}),
			{numRuns: 1000},
		);
	});
});

describe("the title-word rule", () => {
	it("flags a query exactly when the pairwise reference finds a title word in it", () => {
		fc.assert(
			fc.property(words(8), words(4), words(5), (queryWords, stemWords, headingWords) => {
				const path = `_global/area/${stemWords.join("-") || "doc"}.md`;
				const raw = `# ${headingWords.join(" ")}\n\nbody\n`;
				const titleTokens = [...(stemWords.length > 0 ? stemWords : ["doc"]), ...headingWords];
				const flagged = titleWordHits(queryWords.join(" "), [titleWords(path, headingWords.length > 0 ? raw : "body\n")]).length > 0;
				expect(flagged).toBe(referenceTitleHit(queryWords, titleTokens));
			}),
			{numRuns: 1000},
		);
	});
});
