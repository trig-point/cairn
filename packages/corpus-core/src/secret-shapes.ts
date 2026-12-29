/** The secret shapes alone, for a caller that must not load the corpus (the package index opens SQLite). */
import { hasJwt } from "./redact.ts";
import { SECRET_PATTERNS } from "./secret-scan.ts";

export { hasJwt, SECRET_PATTERNS };
export { PRIVATE_KEY_LABEL } from "./secret-scan.ts";

// The list's own JWT expression can stall on a long hyphenated word; hasJwt is the bounded form.
export const holdsKey = (text: string): boolean => SECRET_PATTERNS.some(({ kind, re }) => kind !== "JWT" && re.test(text)) || hasJwt(text);
