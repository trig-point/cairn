import { redactedDestination } from "@cairn/corpus-core/inbox-publisher";

export function redactCommandText(text: string): string {
  return redactedDestination(text)
    .replace(/\b(Bearer|Basic)\s+[^\s,;]+/giu, "$1 [redacted]")
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/giu, "$1[redacted]@")
    .replace(/((?<![\w-])(?=[\w-]*(?:token|secret|password|credential|api[_-]?key))[\w-]+["']?\s*[:=]\s*)(?:"[^"\r\n\u2028\u2029]*"?|'[^'\r\n\u2028\u2029]*'?|[^\s,;]+)/giu, "$1[redacted]");
}
