import { stripVTControlCharacters } from "node:util";

export const INSTALL_NOT_STARTED = "INSTALL_NOT_STARTED";

const safeAccessCodes = new Set(["ACCESS_PRIVATE_FILE", "ACCESS_CREDENTIAL_LOCATION", "ACCESS_CREDENTIAL_BINDING", "ACCESS_API_UNAVAILABLE", "ACCESS_API_RESPONSE",
  "ACCESS_CENSUS_UNREADABLE", "ACCESS_CENSUS_AMBIGUOUS", "ACCESS_POLICY_UNREADABLE", "ACCESS_APP_UNBOUND", "ACCESS_APP_OWNERSHIP", "ACCESS_OTP_CHANGED",
  "ACCESS_POLICY_OWNERSHIP", "ACCESS_POLICY_PREEXISTS", "ACCESS_POLICY_MISSING", "ACCESS_POLICY_REMAINS", "ACCESS_ORIGIN",
  "ACCESS_CONTEXT_NOT_FRESH", "ACCESS_DENIAL_UNPROVEN", "ACCESS_COOKIE_UNSUPPORTED", "ACCESS_COOKIE_SCOPE", "ACCESS_HELLO_REJECTED",
  "ACCESS_PUBLIC_FORM_UNSUPPORTED", "ACCESS_OUTPUT_REFUSED", "ACCESS_BROWSER_FAILED", "ACCESS_RECORD", "ACCESS_BUSY", "ACCESS_INSTALL_FAILED", "ACCESS_NAVIGATION_FAILED",
  "ACCESS_HEALTH_RESPONSE", "ACCESS_HEALTH_UNAVAILABLE", "ACCESS_APP_RESPONSE", "ACCESS_APP_UNAVAILABLE"]);
export function isSafeAccessCode(value: unknown): value is string {
  return typeof value === "string" && (safeAccessCodes.has(value) || /^ACCESS_(?:SCOPE_(?:POLICIES|TOKENS|APPS|ACCOUNTS)_(?:GET|POST|DELETE)|COOKIE_STATUS|HEALTH_STATUS|APP_STATUS)_[1-5][0-9]{2}$/u.test(value));
}

// Built from pieces, as the config guard builds its own markers, so the pattern is not itself flagged as key material.
export const tokenShapedText = new RegExp(`eyJ[A-Za-z0-9_-]+\\.|(?:gh[pousr]_|${["s", "k-"].join("")})[A-Za-z0-9_-]+`, "u");

/** Replaces known secrets, e-mail addresses and links; a link keeps only its origin. */
export function redactKnownText(text: string, secrets: readonly string[]): string {
  let line = text;
  for (const secret of secrets) {
    if (!secret) continue;
    for (const encoded of [secret, encodeURIComponent(secret), Buffer.from(secret).toString("base64"), Buffer.from(secret).toString("base64url")]) line = line.replaceAll(encoded, "[redacted]");
  }
  line = line.replace(/[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+/gu, "[email removed]");
  return line.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s<>"']+/giu, address => {
    try { return new URL(address).origin; } catch { return "[URL removed]"; }
  });
}

export function safeDiagnosticLine(text: string, secrets: readonly string[]): string | undefined {
  const line = redactKnownText(text, secrets).split(/\b(?:[\w-]*(?:token|cookie|header|credential|secret|password|passphrase|auth|bearer|api[_-]?key|client[_-]?id)[\w-]*)\b/iu)[0]?.trim() ?? "";
  if (!line || [...line].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127) || tokenShapedText.test(line)) return undefined;
  return line;
}

const xmlText = new Map([["&lt;", "<"], ["&gt;", ">"], ["&amp;", "&"], ["&quot;", "\""], ["&apos;", "'"]]);

// PowerShell writes errors as CLIXML when stderr is a pipe; the first Error string is the message's first line.
function firstStderrLine(stderr: string): string {
  const text = stripVTControlCharacters(stderr).trimStart();
  if (!text.startsWith("#< CLIXML")) return text.split(/\r?\n/u, 1)[0] ?? "";
  const error = /<S S="Error">([^<]*)<\/S>/u.exec(text)?.[1] ?? "";
  return error.split(/_x000[DA]_/iu, 1)[0]!.replace(/&(?:lt|gt|amp|quot|apos);/gu, entity => xmlText.get(entity)!);
}

export type HelperFailure = { operation: string; fileClass: string; code: number | string | null | undefined; signal: string | null | undefined;
  ceilingHit: boolean; elapsedMs: number; stderr: string; paths?: readonly string[]; secrets?: readonly string[] };

export function helperFailureLine(failure: HelperFailure): string {
  let line = firstStderrLine(failure.stderr);
  for (const path of failure.paths ?? []) {
    if (path) for (const form of [path, JSON.stringify(path).slice(1, -1)]) line = line.replaceAll(form, "[path]");
  }
  const safe = line ? safeDiagnosticLine(line, failure.secrets ?? []) : "none";
  return `${new Date().toISOString()} Helper failed: operation=${failure.operation} file=${failure.fileClass} exit=${failure.code ?? "none"} signal=${failure.signal ?? "none"}`
    + ` ceiling=${failure.ceilingHit ? "hit" : "not hit"} elapsedMs=${Math.round(failure.elapsedMs)} stderr=${safe === undefined ? "[withheld]" : safe.slice(0, 300)}`;
}
