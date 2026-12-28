import { hasJwt, SECRET_PATTERNS } from "@cairn/corpus-core/secret-shapes";

// The list's own JWT expression can stall on a long hyphenated word; hasJwt is the bounded form.
export const holdsKey = (text: string): boolean => SECRET_PATTERNS.some(({ kind, re }) => kind !== "JWT" && re.test(text)) || hasJwt(text);
