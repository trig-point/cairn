// The one rule for "these words are in that text", so the host and every hook mean the same by "words differ".

const SINGLE_QUOTES = /[\u2018\u2019\u201A\u201B\u2032]/gu;
const DOUBLE_QUOTES = /[\u201C\u201D\u201E\u201F\u2033\u00AB\u00BB]/gu;
const QUOTE_END_PUNCTUATION = /[\s.,;:!?\u2026]+$/u;
const WORD_CHARACTER = /[\p{L}\p{M}\p{N}_]/u;
const RECOMMENDED = /\s*\(recommended\)\s*$/iu;

const folded = (text: string) => text.normalize("NFC").replace(SINGLE_QUOTES, "'").replace(DOUBLE_QUOTES, '"')
  .replace(/\s+/gu, " ").trim().toLowerCase();

const isWord = (character: string | undefined) => character !== undefined && WORD_CHARACTER.test(character);

/** An apostrophe or a decimal mark inside a word or number joins it: "don" is not in "don't", nor "2" in "1.2". */
function joins(edge: string, next: string | undefined, beyond: string | undefined): boolean {
  if (!isWord(edge)) return false;
  if (isWord(next)) return true;
  if (next === "'") return isWord(beyond);
  return (next === "." || next === ",") && /\p{N}/u.test(edge) && /\p{N}/u.test(beyond ?? "");
}

/** The quote as it is compared; empty means that there are no words. */
export const comparedQuote = (words: string): string => folded(words).replace(QUOTE_END_PUNCTUATION, "");

/** A quote with a part left out is not one unbroken piece. */
export const quoteHasGap = (words: string): boolean => /\[\s*(?:\.\.\.|\u2026)\s*\]/u.test(words);

/** Whole words, in one unbroken piece. */
export function quoteStandsIn(words: string, text: string): boolean {
  const quote = comparedQuote(words);
  if (quote === "") return false;
  const whole = folded(text);
  for (let at = whole.indexOf(quote); at !== -1; at = whole.indexOf(quote, at + 1)) {
    const end = at + quote.length;
    if (!joins(quote[0]!, whole[at - 1], whole[at - 2]) && !joins(quote.at(-1)!, whole[end], whole[end + 1])) return true;
  }
  return false;
}

export const withoutRecommended = (option: string): string => option.replace(RECOMMENDED, "");
