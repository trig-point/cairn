import {APP_KEY_PREFIX} from "@cairn/contract/app-surface";

/*
 * @cairn/mcp: write-time secret scan (PURE, no IO).
 *
 * Codex HIGH (C27 design §8.1): output redaction is not enough: a write tool
 * can PERSIST a token permanently. So content is scanned before it is staged,
 * and a hit fails the write by default (`SECRET_DETECTED`). The caller may
 * override with `allow_secrets: true` only when the match is provably not a
 * live credential (e.g. an example token quoted inside a runbook).
 *
 * This is a high-signal denylist of well-known credential shapes, not a
 * general entropy classifier: the goal is to stop the obvious accidental
 * paste of a real key, with a deliberate override for false positives, rather
 * than to be an exhaustive DLP engine.
 */

export interface SecretMatch {
	/** Human label for the matched credential kind. */
	kind: string;
	/** 1-based line number of the first match. */
	line: number;
}

export interface SecretPattern {
	kind: string;
	re: RegExp;
}

/** The label between `-----BEGIN ` and `-----` of a private key; an encrypted and a PGP key have their own. */
export const PRIVATE_KEY_LABEL = "(?:RSA |EC |OPENSSH |DSA |ENCRYPTED |PGP )?PRIVATE KEY(?: BLOCK)?";

/** Credential patterns shared by the write scanner and the ordinary read redactor. */
export const SECRET_PATTERNS: SecretPattern[] = [
	{kind: "Harborwall app API key", re: new RegExp(`${APP_KEY_PREFIX}[A-Za-z0-9_-]+`, "u")},
	{kind: "GitHub personal access token", re: /\bghp_[A-Za-z0-9]{36}\b/},
	{kind: "GitHub fine-grained token", re: /\bgithub_pat_[A-Za-z0-9_]{60,}\b/},
	{kind: "GitHub OAuth/app token", re: /\bgh[ous]_[A-Za-z0-9]{36}\b/},
	{kind: "GitHub refresh token", re: /\bghr_[A-Za-z0-9]{36,}\b/},
	// An installation token now holds its app id and a JWT; bounds keep a long hyphenated word cheap.
	{kind: "GitHub installation token", re: /\bghs_[A-Za-z0-9]{1,20}_eyJ[A-Za-z0-9_-]{10,500}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/},
	{kind: "Linear API key", re: /\blin_api_[A-Za-z0-9]{32,}\b/},
	{kind: "AWS access key id", re: /\b(?:A[K]IA|ASIA)[0-9A-Z]{16}\b/},
	{kind: "Slack token", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/},
	{kind: "Atlassian/Jira API token", re: /\bATATT[A-Za-z0-9_.\-=]{20,}\b/},
	{kind: "Google API key", re: /\bAIza[0-9A-Za-z_-]{35}(?:\b|(?!\w))/},
	{kind: "Stripe secret key", re: /\bsk_(?:live|test)_[0-9A-Za-z]{16,}\b/},
	// Anthropic MUST precede the generic OpenAI pattern below: an
	// Anthropic key also matches the OpenAI shape, and scanForSecrets /
	// redactSecrets attribute the FIRST matching pattern's kind, so the
	// more-specific prefix has to win or an Anthropic key gets mislabeled "OpenAI".
	{kind: "Anthropic API key", re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/},
	{kind: "OpenRouter API key", re: /\bsk-or-v1-[A-Za-z0-9]{32,}\b/},
	// OpenAI keys are hyphen/underscore-segmented (project, service-account and admin keys),
	// so the value class must include `-`/`_`, not just alphanumerics.
	{kind: "OpenAI API key", re: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}\b/},
	// Note: a bare 40-char AWS secret key is NOT scanned standalone: `[A-Za-z0-9/+]{40}`
	// also matches 40-hex git SHAs (ubiquitous in AIDB docs). The assignment
	// pattern below catches it in its real form (`aws_secret_access_key = …`).
	{kind: "JWT", re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/},
	// The line that Cairn's own setup prints.
	{kind: "Cairn sidecar passphrase", re: /\bSidecar passphrase: [A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/},
	{kind: "PEM private key block", re: new RegExp(`-----BEGIN ${PRIVATE_KEY_LABEL}-----`)},
	// Generic `…secret… = "longvalue"` / `…token…: longvalue` assignment. The
	// sensitive substring may sit INSIDE a compound key (e.g.
	// `aws_secret_access_key`), so there is no `\b` before it: match it as part
	// of a snake/kebab key token up to the `=`/`:`.
	{
		kind: "credential assignment",
		re: /(?:api[_-]?key|secret|password|passwd|token|access[_-]?key|client[_-]?secret|access[_-]?key[_-]?id)[a-z0-9_-]*\s*[:=]\s*['"]?[A-Za-z0-9/+_=-]{16,}['"]?/i,
	},
];

/**
 * Scan `content` for token-like material. Returns one `SecretMatch` per matched
 * pattern (first hit line). Empty array = clean.
 */
export function scanForSecrets(content: string): SecretMatch[] {
	const lines = content.split("\n");
	const matches: SecretMatch[] = [];
	for (const {kind, re} of SECRET_PATTERNS) {
		for (const [index, text] of lines.entries()) {
			if (re.test(text)) {
				matches.push({kind, line: index + 1});
				break; // one hit per pattern is enough to fail the write
			}
		}
	}
	return matches;
}
