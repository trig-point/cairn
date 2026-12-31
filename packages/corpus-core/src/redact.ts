/*
 * @cairn/mcp: output secret redaction for the READ tools (PURE, no IO).
 *
 * C27 design §4: the server must never expose secrets in tool output. The write
 * side REFUSES token-like content on the way in (secret-scan.ts); the read side
 * may still encounter a credential that was committed to the corpus by hand
 * before the MCP existed, so every body returned by a read tool is scrubbed
 * here first. Same denylist (`SECRET_PATTERNS`): one definition of "looks like
 * a secret" for both directions.
 *
 * Redaction replaces the matched run with `‹redacted:kind›` so the reader sees
 * that something was removed (and what kind) without seeing the value.
 */
import {SECRET_PATTERNS} from "./secret-scan.ts";

export interface RedactionResult {
	text: string;
	/** Number of distinct matched runs redacted (0 = clean). */
	count: number;
}

/** Scrub credential-shaped runs from `text`. Patterns are applied globally; the
 *  per-pattern source is recompiled with the `g` flag so every occurrence is
 *  replaced, not just the first. */
export function redactSecrets(text: string): RedactionResult {
	let out = text;
	let count = 0;
	for (const {kind, re} of SECRET_PATTERNS) {
		const global = new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g");
		out = out.replace(global, () => {
			count++;
			return `‹redacted:${kind}›`;
		});
	}
	return {text: out, count};
}

const CREDENTIAL_NAME = /(?:api[_-]?key|secret|password|passwd|token|access[_-]?key|client[_-]?secret|access[_-]?key[_-]?id)/i;
const PINNED_ASSIGNMENT_VALUE = /\s*['"]?[A-Za-z0-9./+_=-]{16,}/;

const PINNED_READ_OVERRIDES = new Map([
	["OpenAI API key", /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_.-]{20,}\b/],
	["PEM private key block", /-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----)[\s\S]*?(?:\r?\n-----END \1|$)/],
	["credential assignment", new RegExp(`${CREDENTIAL_NAME.source}[a-z0-9_-]*\\s*[:=]${PINNED_ASSIGNMENT_VALUE.source}['"]?`, "i")],
]);

export function hasPinnedSecret(text: string): boolean {
	for (const {kind, re} of SECRET_PATTERNS) {
		if (kind === "JWT") {
			if (hasJwt(text)) return true;
			continue;
		}
		if (kind !== "credential assignment" && (PINNED_READ_OVERRIDES.get(kind) ?? re).test(text)) return true;
	}
	// Scan each key once. Starting at every occurrence of a credential name can rescan a long key quadratically.
	const assignments = new RegExp(`(?<![a-z0-9_-])([a-z0-9_-]+)\\s*[:=](?=${PINNED_ASSIGNMENT_VALUE.source}?)`, "gi");
	for (const match of text.matchAll(assignments)) {
		const name = match.at(1);
		if (name && CREDENTIAL_NAME.test(name)) return true;
	}
	return false;
}

export function hasJwt(text: string): boolean {
	if (!text.includes("eyJ")) return false;
	// A long hyphenated word can contain thousands of JWT starts. Check each dot-separated segment once.
	for (const token of text.split(/[^A-Za-z0-9_.-]+/u)) {
		const parts = token.split(".");
		for (const [index, header] of parts.entries()) {
			const payload = parts.at(index + 1), signature = parts.at(index + 2);
			if (payload && signature && payload.length >= 10 && /\beyJ[A-Za-z0-9_-]{10}/u.test(header)
				&& /^[A-Za-z0-9_-]{10,}\b/u.test(signature)) return true;
		}
	}
	return false;
}

export function pinnedSecretMatches(text: string) {
	const matches: Array<{start: number; end: number; kind: string; priority: number}> = [];
	for (const [priority, {kind, re: sharedPattern}] of SECRET_PATTERNS.entries()) {
		const re = PINNED_READ_OVERRIDES.get(kind) ?? sharedPattern;
		const flags = re.flags.includes("g") ? re.flags : `${re.flags}g`;
		for (const match of text.matchAll(new RegExp(re.source, flags))) {
			if (match.index === undefined) continue;
			matches.push({
				start: match.index,
				end: match.index + match[0].length,
				kind,
				priority,
			});
		}
	}
	return matches;
}

// Review tools use this count to decide whether a document can be inspected in full.
export function redactPinnedSecrets(text: string): RedactionResult {
	const matches = pinnedSecretMatches(text);
	matches.sort((left, right) => left.start - right.start || left.end - right.end);
	const merged: typeof matches = [];
	for (const match of matches) {
		const previous = merged[merged.length - 1];
		if (previous && match.start < previous.end) {
			previous.end = Math.max(previous.end, match.end);
			if (match.priority < previous.priority) {
				previous.kind = match.kind;
				previous.priority = match.priority;
			}
		} else {
			merged.push({...match});
		}
	}
	let output = "";
	let cursor = 0;
	for (const match of merged) {
		output += `${text.slice(cursor, match.start)}‹redacted:${match.kind}›`;
		cursor = match.end;
	}
	output += text.slice(cursor);
	return {text: output, count: merged.length};
}
