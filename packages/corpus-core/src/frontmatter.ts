/*
 * @cairn/mcp: provenance frontmatter stamping (PURE, no IO).
 *
 * C27 design §8.2 #7: every staged entry MUST carry provenance: what wrote it,
 * its trust level, and the server/convention versions, as an audit trail that
 * survives promotion. The server STAMPS these; the caller cannot forge them.
 * In particular `trust` is always forced to the value the SERVER chooses (via
 * `prov.trust`), never a value the caller put in the body. It defaults to
 * `untrusted`: nothing entering via the `_inbox/` gate is trusted until a human
 * promotes it (the Tauri promote step flips it via
 * `inbox-actions.ts:markPromotedTrust`). The ONE exception is CAI-276's
 * `create_handoff`, which publishes a handoff straight to the live tree and so
 * stamps `trust: trusted`: a handoff must be immediately readable by the
 * resuming session, so it skips the human-review quarantine.
 */
import {splitFrontmatter} from "@cairn/core";
import {WriteError} from "./errors.ts";

/** Keys the server owns. Any caller-supplied copy in the body is dropped and
 *  replaced, so these can't be spoofed (notably `trust`). Includes the C27.4
 *  update-control keys (`inbox_op`/`updates_path`/`base_sha256`) so a caller
 *  can't forge an "update" marker into a doc body either. */
const MANAGED_KEYS = [
	"trust",
	"source",
	"cairn_mcp_version",
	"convention_version",
	"staged_at",
	"inbox_op",
	"updates_path",
	"base_sha256",
	"inbox_topics",
	"inbox_status",
	"inbox_status_clear",
];

/** `source` identifies the writer (e.g. `mcp:claude-desktop`). Constrained to a
 *  safe charset so it can't smuggle YAML structure into the stamped block. */
export const SOURCE_RE = /^[a-z0-9][a-z0-9:._-]{1,63}$/;

export interface Provenance {
	source: string;
	serverVersion: string;
	conventionVersion: string;
	/** Trust level the server stamps. Defaults to `untrusted` (the `_inbox/`
	 *  gate). CAI-276's direct-to-live handoff path passes `"trusted"`; no other
	 *  caller should. */
	trust?: "trusted" | "untrusted";
	/** ISO-8601 instant the write was staged. Injected by the caller so the
	 *  pure function stays deterministic/testable. */
	stagedAt: string;
	/** C27.4: present only for a staged EDIT of an existing live doc. Stamps the
	 *  `inbox_op`/`updates_path`/`base_sha256` control markers the in-app Inbox
	 *  reads to diff-vs-live and to stale-check at promote time. */
	update?: {
		/** AIDB-relative path of the live doc this revision replaces. */
		updatesPath: string;
		/** sha256 of the live doc content this edit was derived from. */
		baseSha256: string;
	};
	/** CAI-294: topic slugs the caller proposes for this doc, stamped as the
	 *  `inbox_topics` control key. Comma-separated scalar: safe ONLY because the
	 *  callers pre-validate every slug with `isValidSlug` (lowercase kebab, no
	 *  commas), so the encoding is injective over the accepted domain. The in-app
	 *  Inbox displays them; promote applies membership and strips the key.
	 *  Explicitly `| undefined` so callers can pass an unset optional through
	 *  under exactOptionalPropertyTypes. */
	inboxTopics?: string[] | undefined;
	/** CAI-296: a pre-ticket workflow status the caller proposes for this doc,
	 *  stamped as the `inbox_status` control key. Must be a validated
	 *  `PreTicketStatus` (the MCP checks `isPreTicketStatus` before stamping):
	 *  that pre-validation is what keeps the scalar injection-safe, since the
	 *  8 enum values contain no colons/newlines. Promote applies it via the
	 *  app's `updateStatus`; the key is stripped from the live doc. */
	inboxStatus?: string | undefined;
	/** CAI-296: an explicit "clear this doc's status on promote" marker, stamped
	 *  as `inbox_status_clear: true`. Distinct from an absent `inbox_status`
	 *  (= no status change) because the inbox parser collapses an empty scalar to
	 *  null and could not otherwise tell "clear" from "unset". */
	inboxStatusClear?: boolean | undefined;
	/** CAI-302: marks a staged `_topics/<slug>.md` manifest as a NEW-topic
	 *  proposal, stamped as `inbox_op: create-topic`. The in-app Inbox promotes
	 *  it into `_topics/` (not the doc tree) and the marker is stripped. Mutually
	 *  exclusive with `update`: a topic manifest is never an edit-of-live. */
	proposeTopic?: boolean | undefined;
}

/**
 * Stamp managed provenance keys into `content`'s frontmatter, creating the
 * block if absent and overwriting any caller-supplied managed keys. Caller's
 * own non-managed frontmatter keys are preserved. Throws on a bad `source`.
 *
 * Uses @cairn/core's `splitFrontmatter`: the SAME splitter the convention
 * validator uses, so a CRLF frontmatter that passes validation isn't then
 * demoted into the body here (Codex HIGH: a per-splitter mismatch would lose
 * required fields). Caller line endings inside the block are normalized to LF.
 */
export function stampProvenance(content: string, prov: Provenance): string {
	if (!SOURCE_RE.test(prov.source)) {
		throw new WriteError("INVALID_FRONTMATTER", `invalid source identifier: "${prov.source}"`);
	}
	const {frontmatter, body} = splitFrontmatter(content);
	const inner = frontmatter === null ? [] : frontmatter.split(/\r?\n/);
	const preserved = inner.filter((line) => {
		const key = line.split(":")[0]?.trim();
		return key !== undefined && key.length > 0 && !MANAGED_KEYS.includes(key);
	});
	const managed = [
		`trust: ${prov.trust ?? "untrusted"}`,
		`source: ${prov.source}`,
		`cairn_mcp_version: ${prov.serverVersion}`,
		`convention_version: ${prov.conventionVersion}`,
		`staged_at: ${prov.stagedAt}`,
	];
	if (prov.update) {
		managed.push(
			`inbox_op: update`,
			`updates_path: ${prov.update.updatesPath}`,
			`base_sha256: ${prov.update.baseSha256}`,
		);
	}
	if (prov.proposeTopic) {
		managed.push(`inbox_op: create-topic`);
	}
	if (prov.inboxTopics && prov.inboxTopics.length > 0) {
		managed.push(`inbox_topics: ${prov.inboxTopics.join(", ")}`);
	}
	if (prov.inboxStatus) {
		managed.push(`inbox_status: ${prov.inboxStatus}`);
	}
	if (prov.inboxStatusClear) {
		managed.push(`inbox_status_clear: true`);
	}
	const block = ["---", ...managed, ...preserved, "---"].join("\n");
	return `${block}\n${body}`;
}
