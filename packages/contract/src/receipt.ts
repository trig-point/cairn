// The one rule for "these words are in that text", so the host and every hook mean the same by "words differ".

const SINGLE_QUOTES = /[\u2018\u2019\u201A\u201B\u2032]/gu;
const DOUBLE_QUOTES = /[\u201C\u201D\u201E\u201F\u2033\u00AB\u00BB]/gu;
// What stands around a word without changing it. "%" and "#" change what a number says, and a leading dash does too.
const OUTSIDE_START = /^[\s\p{Ps}"'*_\u00BF\u00A1]+/u;
const OUTSIDE_END = /(?:(?![%#\u066A\uFF05\u2030\u2031\uFF03])[\s\p{P}])+$/u;

const folded = (text: string) => text.normalize("NFC").replace(SINGLE_QUOTES, "'").replace(DOUBLE_QUOTES, '"')
  .replace(/[\s\u2014]+/gu, " ").trim().toLowerCase();

/** The quote as it is compared; empty means that there are no words. */
export function comparedQuote(words: string): string {
  const quote = folded(words).replace(OUTSIDE_START, "").replace(OUTSIDE_END, "");
  return /[\p{L}\p{N}]/u.test(quote) ? quote : "";
}

/** A quote with a part left out is not one unbroken piece. */
export const quoteHasGap = (words: string): boolean => /\[\s*(?:\.\.\.|\u2026)\s*\]/u.test(words);

/** Whole words, following each other. Only the first and the last lose what stands around them. */
export function quoteStandsIn(words: string, text: string): boolean {
  const quote = comparedQuote(words).split(" ");
  const whole = folded(text).split(" ");
  const last = quote.length - 1;
  const bare = (word: string, at: number) => {
    const start = at === 0 ? word.replace(OUTSIDE_START, "") : word;
    return at === last ? start.replace(OUTSIDE_END, "") : start;
  };
  return quote[0] !== "" && whole.some((_, from) => quote.every((word, at) => bare(whole[from + at] ?? "", at) === word));
}
