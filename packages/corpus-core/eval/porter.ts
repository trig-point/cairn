/*
 * The Porter stemmer as SQLite's FTS5 `porter` tokenizer applies it, so the query checker stems
 * exactly as the `fts_text` index will (design D6). Tokens shorter than 3 or longer than 64 pass
 * through unchanged, as in FTS5. `porter.test.ts` compares this against FTS5 itself.
 */

const MAX_TOKEN = 64;

function isConsonant(word: string, index: number): boolean {
	const char = word[index];
	if (char === "a" || char === "e" || char === "i" || char === "o" || char === "u") return false;
	if (char === "y") return index === 0 ? true : !isConsonant(word, index - 1);
	return true;
}

/** The number of vowel-consonant sequences in the stem (Porter's m). */
function measure(stem: string): number {
	let count = 0;
	let index = 0;
	const length = stem.length;
	while (index < length && isConsonant(stem, index)) index += 1;
	while (index < length) {
		while (index < length && !isConsonant(stem, index)) index += 1;
		if (index >= length) break;
		while (index < length && isConsonant(stem, index)) index += 1;
		count += 1;
	}
	return count;
}

function hasVowel(stem: string): boolean {
	for (let index = 0; index < stem.length; index += 1) if (!isConsonant(stem, index)) return true;
	return false;
}

/** FTS5 reads y as a consonant here whatever precedes it, so "yy" counts as a double. */
function endsDoubleConsonant(word: string): boolean {
	const length = word.length;
	const last = word[length - 1];
	return length >= 2 && last === word[length - 2] && !"aeiou".includes(last ?? "a");
}

/** Consonant-vowel-consonant ending where the last consonant is not w, x or y (Porter's *o). */
function endsCvc(word: string): boolean {
	const length = word.length;
	if (length < 3) return false;
	if (!isConsonant(word, length - 1) || isConsonant(word, length - 2) || !isConsonant(word, length - 3)) return false;
	const last = word[length - 1];
	return last !== "w" && last !== "x" && last !== "y";
}

type Rule = readonly [suffix: string, replacement: string];

/** Applies the first rule whose suffix matches, if its stem has measure above `minMeasure`. */
function replaceSuffix(word: string, rules: readonly Rule[], minMeasure: number): string {
	for (const [suffix, replacement] of rules) {
		if (!word.endsWith(suffix)) continue;
		const stem = word.slice(0, word.length - suffix.length);
		return measure(stem) > minMeasure ? stem + replacement : word;
	}
	return word;
}

const STEP2: readonly Rule[] = [
	["ational", "ate"],
	["tional", "tion"],
	["enci", "ence"],
	["anci", "ance"],
	["izer", "ize"],
	["logi", "log"],
	["bli", "ble"],
	["alli", "al"],
	["entli", "ent"],
	["eli", "e"],
	["ousli", "ous"],
	["ization", "ize"],
	["ation", "ate"],
	["ator", "ate"],
	["alism", "al"],
	["iveness", "ive"],
	["fulness", "ful"],
	["ousness", "ous"],
	["aliti", "al"],
	["iviti", "ive"],
	["biliti", "ble"],
];

const STEP3: readonly Rule[] = [
	["icate", "ic"],
	["ative", ""],
	["alize", "al"],
	["iciti", "ic"],
	["ical", "ic"],
	["ful", ""],
	["ness", ""],
];

const STEP4 = [
	"al",
	"ance",
	"ence",
	"er",
	"ic",
	"able",
	"ible",
	"ant",
	"ement",
	"ment",
	"ent",
	"ion",
	"ou",
	"ism",
	"ate",
	"iti",
	"ous",
	"ive",
	"ize",
] as const;

function longestFirst(rules: readonly Rule[]): Rule[] {
	return [...rules].sort((left, right) => right[0].length - left[0].length);
}

const STEP2_SORTED = longestFirst(STEP2);
const STEP3_SORTED = longestFirst(STEP3);
const STEP4_SORTED = [...STEP4].sort((left, right) => right.length - left.length);

// As in FTS5, a rule applies only when the word is longer than its suffix, so "ies" falls through to "s".
function step1a(word: string): string {
	if (word.length > 4 && word.endsWith("sses")) return word.slice(0, -2);
	if (word.length > 3 && word.endsWith("ies")) return word.slice(0, -2);
	if (word.endsWith("ss")) return word;
	if (word.endsWith("s")) return word.slice(0, -1);
	return word;
}

function step1b(word: string): string {
	if (word.length > 3 && word.endsWith("eed")) return measure(word.slice(0, -3)) > 0 ? word.slice(0, -1) : word;
	let stem: string | undefined;
	if (word.endsWith("ed") && hasVowel(word.slice(0, -2))) stem = word.slice(0, -2);
	else if (word.endsWith("ing") && hasVowel(word.slice(0, -3))) stem = word.slice(0, -3);
	if (stem === undefined) return word;
	if (stem.endsWith("at") || stem.endsWith("bl") || stem.endsWith("iz")) return `${stem}e`;
	if (endsDoubleConsonant(stem)) {
		const last = stem[stem.length - 1];
		return last === "l" || last === "s" || last === "z" ? stem : stem.slice(0, -1);
	}
	if (measure(stem) === 1 && endsCvc(stem)) return `${stem}e`;
	return stem;
}

function step1c(word: string): string {
	if (word.endsWith("y") && hasVowel(word.slice(0, -1))) return `${word.slice(0, -1)}i`;
	return word;
}

function step4(word: string): string {
	for (const suffix of STEP4_SORTED) {
		if (!word.endsWith(suffix)) continue;
		const stem = word.slice(0, word.length - suffix.length);
		if (suffix === "ion" && !(stem.endsWith("s") || stem.endsWith("t"))) return word;
		return measure(stem) > 1 ? stem : word;
	}
	return word;
}

function step5(word: string): string {
	let result = word;
	if (result.endsWith("e")) {
		const stem = result.slice(0, -1);
		const stemMeasure = measure(stem);
		if (stemMeasure > 1 || (stemMeasure === 1 && !endsCvc(stem))) result = stem;
	}
	if (result.endsWith("ll") && measure(result.slice(0, -1)) > 1) result = result.slice(0, -1);
	return result;
}

/** Stems one lowercase token. */
export function porterStem(token: string): string {
	if (token.length < 3 || token.length > MAX_TOKEN || !/^[a-z0-9]+$/.test(token)) return token;
	let word = step1a(token);
	word = step1b(word);
	word = step1c(word);
	word = replaceSuffix(word, STEP2_SORTED, 0);
	word = replaceSuffix(word, STEP3_SORTED, 0);
	word = step4(word);
	return step5(word);
}
