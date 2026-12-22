// Letters, then at most four digits (sha256, TS2322), joined by - or _; a flag may lead with one or two hyphens.
const TERM_WORD = String.raw`-{0,2}\p{L}+\d{0,4}(?:[-_]\p{L}+\d{0,4})*`;
const TERM = new RegExp(String.raw`^${TERM_WORD}(?:\s+${TERM_WORD})?$`, "u");

// A short commit hash made of hex letters then a few digits has the shape of a word.
const COMMIT_HASH = /^[\da-f]{7,40}$/u;

/** True when a code span reads like a name, command, acronym or error code in one or two words. */
export function isGlossaryTerm(text: string): boolean {
  return TERM.test(text) && !COMMIT_HASH.test(text);
}

/**
 * The span's text when it is exactly one http or https address with no user name or password.
 * The parsed address must match the text, so an address the parser would rewrite, such as a non-ASCII host, is refused.
 */
export function codeSpanAddress(text: string): string | undefined {
  if (!URL.canParse(text)) return undefined;
  const address = new URL(text);
  const web = address.protocol === "http:" || address.protocol === "https:";
  const asWritten = address.href === text || address.href === `${text}/`;
  return web && asWritten && address.username === "" && address.password === "" ? text : undefined;
}
