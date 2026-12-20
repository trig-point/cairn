import {slugify} from "./topic-writer";

/*
 * Fuzzy topic-slug matching for the "did you mean" hint when an agent proposes
 * an unknown topic slug (CAI-302). Dependency-free on purpose: the corpus is a
 * single-user tool with a handful of topics, so an O(candidates × length) scan
 * of Sørensen–Dice trigram similarity is trivially cheap and needs no new dep
 * (packages/core carries only github-slugger).
 *
 * Two regimes, because trigram overlap is unreliable on very short strings:
 *   - query ≥ SHORT_QUERY_LEN chars → Dice similarity ≥ DICE_THRESHOLD.
 *   - shorter → require a prefix relationship or a single edit (Levenshtein ≤ 1),
 *     so "eco" surfaces "economics" (prefix) but a 0.4-ish trigram coincidence
 *     on an unrelated slug doesn't.
 * Each candidate is scored against BOTH its slug and slugify(title), taking the
 * better of the two (a human-facing title often matches an agent's guess when
 * the kebab slug doesn't).
 */

/** Below this query length, Dice is too noisy: fall back to prefix / one-edit. */
const SHORT_QUERY_LEN = 5;
/** Dice similarity floor for the long-query regime (0..1). Tuned to admit clear
 *  near-misses ("macro-economics" ↔ "macroeconomics") and reject unrelated slugs. */
const DICE_THRESHOLD = 0.35;
/** Max suggestions returned. */
const MAX_SUGGESTIONS = 3;

export interface SlugCandidate {
	slug: string;
	title: string;
}

/** Overlapping padded character trigrams of a string, as a multiset count map.
 *  Padding with a leading/trailing sentinel weights word edges, the standard
 *  Dice-on-trigrams construction. */
function trigramCounts(value: string): Map<string, number> {
	const padded = `  ${value} `;
	const counts = new Map<string, number>();
	for (let index = 0; index < padded.length - 2; index++) {
		const gram = padded.slice(index, index + 3);
		counts.set(gram, (counts.get(gram) ?? 0) + 1);
	}
	return counts;
}

/** Sørensen–Dice coefficient over character trigram multisets (0..1). */
export function diceCoefficient(first: string, second: string): number {
	if (first === second) return 1;
	if (first.length < 1 || second.length < 1) return 0;
	const firstGrams = trigramCounts(first);
	const secondGrams = trigramCounts(second);
	let intersection = 0;
	let firstTotal = 0;
	for (const count of firstGrams.values()) firstTotal += count;
	let secondTotal = 0;
	for (const [gram, count] of secondGrams) {
		secondTotal += count;
		const shared = Math.min(count, firstGrams.get(gram) ?? 0);
		intersection += shared;
	}
	return (2 * intersection) / (firstTotal + secondTotal);
}

/** Levenshtein edit distance, capped: returns early once the running minimum
 *  exceeds `max` (we only ever care about ≤ 1 here). */
function levenshteinWithin(first: string, second: string, max: number): number {
	if (Math.abs(first.length - second.length) > max) return max + 1;
	let previousRow = Array.from({length: second.length + 1}, (_unused, index) => index);
	for (let firstIndex = 1; firstIndex <= first.length; firstIndex++) {
		const currentRow = [firstIndex];
		let rowMin = firstIndex;
		for (let secondIndex = 1; secondIndex <= second.length; secondIndex++) {
			const cost = first[firstIndex - 1] === second[secondIndex - 1] ? 0 : 1;
			const distance = Math.min(
				(previousRow[secondIndex] ?? 0) + 1,
				(currentRow[secondIndex - 1] ?? 0) + 1,
				(previousRow[secondIndex - 1] ?? 0) + cost,
			);
			currentRow.push(distance);
			if (distance < rowMin) rowMin = distance;
		}
		if (rowMin > max) return max + 1;
		previousRow = currentRow;
	}
	return previousRow[second.length] ?? max + 1;
}

function isNearShortQuery(query: string, candidate: string): boolean {
	if (candidate.startsWith(query) || query.startsWith(candidate)) return true;
	return levenshteinWithin(query, candidate, 1) <= 1;
}

/**
 * Rank topic candidates by closeness to an unknown query slug and return up to
 * three slugs to suggest. Empty when nothing clears the bar: the caller then
 * falls back to listing all valid slugs. Deterministic: ties break by slug asc.
 */
export function nearestSlugs(query: string, candidates: readonly SlugCandidate[]): string[] {
	const normalized = slugify(query) || query.toLowerCase();
	if (normalized.length === 0) return [];
	const short = normalized.length < SHORT_QUERY_LEN;

	const scored: Array<{slug: string; score: number}> = [];
	for (const candidate of candidates) {
		const titleSlug = slugify(candidate.title);
		if (short) {
			if (isNearShortQuery(normalized, candidate.slug) || (titleSlug && isNearShortQuery(normalized, titleSlug))) {
				// In the short regime, rank by Dice too so the ordering is still meaningful.
				const score = Math.max(diceCoefficient(normalized, candidate.slug), diceCoefficient(normalized, titleSlug));
				scored.push({slug: candidate.slug, score});
			}
			continue;
		}
		const score = Math.max(diceCoefficient(normalized, candidate.slug), diceCoefficient(normalized, titleSlug));
		if (score >= DICE_THRESHOLD) scored.push({slug: candidate.slug, score});
	}

	scored.sort((left, right) => (right.score - left.score) || (left.slug < right.slug ? -1 : left.slug > right.slug ? 1 : 0));
	return scored.slice(0, MAX_SUGGESTIONS).map((entry) => entry.slug);
}
