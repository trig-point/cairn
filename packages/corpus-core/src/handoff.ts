/*
 * @cairn/mcp: CAI-276 `create_handoff`: the ONLY doc kind that publishes
 * DIRECTLY to the live AIDB tree, bypassing the `_inbox/` quarantine.
 *
 * Why the bypass: a handoff is a point-in-time snapshot one session leaves for
 * the NEXT, and it is two coupled writes: the dated handoff file AND the
 * `handoffs/INDEX.md` head-row that points a resuming session at it. Routed
 * through `_inbox/` (like aidb_write/aidb_update), both get trapped in the port
 * until a human promotes, leaving the live chain stale and forkable while the
 * resuming session reads a dangling head. So handoffs get a trusted,
 * direct-to-live path (`trust: trusted`, no human gate). The safety FLOOR stays
 * (sanitize → size cap → secret-scan → convention-validate); only the review
 * quarantine is dropped, and ONLY for `kind === "handoff"`.
 *
 * Safety floor + orchestration order (pure → IO):
 *   1. sanitize the relative path                        : sanitize.ts
 *   2. size cap                                          : sanitize.ts
 *   3. secret-scan (unless allowSecrets)                 : secret-scan.ts
 *   4. convention-validate the doc kind                  : @cairn/core
 *   5. HARD-LOCK: reject anything that isn't a handoff   : NOT_A_HANDOFF
 *   6. resolve the scope's prior head from INDEX.md (validate the Head cell)
 *   7. chain relink in-memory (authoritative Supersedes + Scope / SupersededBy / INDEX row)
 *   8. stamp the handoff `trust: trusted`, publish it    : stage-live.ts
 *   9. relink prior-head SupersededBy, then overwrite INDEX (with a stale check)
 *  10. audit every outcome to stderr                     : stage.ts (shared)
 *
 * Atomicity / rollback: the dated handoff file is written FIRST and create-only
 * (fails if it already exists). Only after it lands do we mutate the prior head
 * and the INDEX. If either of THOSE throws, we restore the prior head to its
 * original bytes (atomically) and unlink the just-created handoff file before
 * rethrowing, so a partial failure leaves the corpus as it was.
 *
 * SCOPE of that guarantee: it holds against a SINGLE writer failing mid-way (the
 * established single-user stdio threat model, the same as stage.ts). The INDEX
 * stale check narrows but does not eliminate the read→relink→publish race on
 * its own: two racers can both pass the hash check, or a fresh-INDEX create can
 * lose to a concurrent creation.
 *
 * CAI-278 closes that against the other PARTICIPATING writers by taking the
 * corpus write lock before the INDEX read and holding it through the commit and
 * any rollback, so no second participant can read the same base. It does not
 * make a truncating write crash-atomic, and it says nothing about a writer that
 * does not participate (an external editor, a direct filesystem edit).
 */
import {createHash} from "node:crypto";
import {readFile, unlink} from "node:fs/promises";
import {join, resolve} from "node:path";
import {retryWindowsFileReplace} from "@cairn/contract/config-writer";
import {
	CORPUS_WRITE_LOCK_BUSY_TIMEOUT_MS,
	CorpusWriteLockError,
	frontmatterYamlErrors,
	parseFrontmatterYaml,
	splitFrontmatter,
	validateDocConvention,
	withCorpusWriteLock,
} from "@cairn/core";
import {type Document, isScalar} from "yaml";
import {resolveAidbRoot} from "./aidb-root.ts";
import {invalidateCorpusCache} from "./corpus.ts";
import {NodeCorpusWriteLock} from "./corpus-write-lock-node.ts";
import {WriteError} from "./errors.ts";
import {stampProvenance} from "./frontmatter.ts";
import {runInboxPromotion} from "./inbox-promotion-queue.ts";
import {MAX_CONTENT_BYTES, sanitizeRelativePath} from "./sanitize.ts";
import {scanForSecrets} from "./secret-scan.ts";
import {auditLog, type StageResult} from "./stage.ts";
import {assertTimeLeft, publishRetryWait, publishToLive, type PublishOptions, type WriteDeadline} from "./stage-live.ts";
import {CONVENTION_VERSION, SERVER_VERSION} from "./write.ts";

/** What the child keeps after its last step to write the reply line and the audit line. */
const REPLY_MARGIN_MS = 100;
/**
 * What a forward retry must leave for rollback: four restore retries (50+100+200+400 = 750 ms)
 * outlast the roughly 500 ms hold CAI-3045 measured, plus 250 ms for the successor unlink and reply.
 */
export const ROLLBACK_RESERVE_MS = 750 + 250;

/** Value stamped into a first-in-series handoff's `Supersedes:` field. */
const FIRST_IN_SERIES = "none \u2014 first in series";

export interface CreateHandoffRequest {
	/** Live-tree relative path of the dated handoff, no `_inbox/` prefix, e.g.
	 *  `_global/personal/cairn/handoffs/2026-07-02-mcp-aws-deploy-handoff.md`. */
	relativePath: string;
	content: string;
	/** The chain key, e.g. `topic:mcp-aws-deploy` or `subject:handoff-on-clear`. */
	scope: string;
	/** One-line INDEX Summary cell for this chain's current head. */
	summary: string;
	/** INDEX Status cell. Defaults to `active`. */
	status?: string;
	source: string;
	allowSecrets?: boolean;
	aidbRoot?: string;
	now?: () => Date;
	/** Test seam: runs after the INDEX base hash is captured and BEFORE the
	 *  stale-check re-read, so a test can mutate INDEX in between to force
	 *  `STALE_INDEX` and exercise rollback. Not wired to any tool input. */
	beforeIndexWrite?: () => void | Promise<void>;
	/** Test seam for stepping overwrite retries while a file is held open. */
	waitForRename?: PublishOptions["waitForRename"];
	/** Test seam: which platform's transient codes are retried. */
	platform?: NodeJS.Platform;
	/** The connector's remaining time, from the server, never from tool arguments. */
	deadline?: WriteDeadline;
}

export interface CreateHandoffResult extends StageResult {
	/** AIDB-relative path of the INDEX that was repointed/created. */
	indexPath: string;
	/** The prior head filename this handoff supersedes, or null when first-in-series. */
	supersedes: string | null;
}

function sha256(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Escape a value destined for a markdown table cell: pipes would fork columns,
 *  newlines would break the row. */
function escapeCell(value: string): string {
	return value.replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();
}

/** Overwrite (or append) a single frontmatter field's value, preserving the
 *  rest of the block byte-for-byte and the key's own alignment padding. Used to
 *  authoritatively set the handoff's `Supersedes:` and to relink the prior
 *  head's `SupersededBy:` without a full re-stamp. */
function setFrontmatterField(content: string, key: string, value: string): string {
	const {frontmatter, body} = splitFrontmatter(content);
	if (frontmatter === null) {
		return `---\n${key}: ${value}\n---\n${content}`;
	}
	// Normalize CRLF before matching: `.` excludes `\r` and multiline `$` matches
	// only before `\n`, so a `\r`-terminated line would never match and we'd
	// wrongly APPEND a duplicate key. Anchor at column 0 (no leading `\s*`) so an
	// indented key inside a YAML block scalar can't be mistaken for the top-level
	// field. The block is LF-normalized on the way out (same as stampProvenance).
	const normalized = frontmatter.replace(/\r\n/g, "\n");
	const fieldRe = new RegExp(`^(${key}\\s*:\\s*).*$`, "m");
	const nextFrontmatter = fieldRe.test(normalized)
		? normalized.replace(fieldRe, (_match, prefix: string) => `${prefix}${value}`)
		: `${normalized}\n${key}: ${value}`;
	return `---\n${nextFrontmatter}\n---\n${body}`;
}

interface IndexRow {
	scope: string;
	head: string;
	status: string;
	summary: string;
}

/** Split one markdown table line into trimmed cells, or null if it isn't a
 *  data-bearing table row (blank, header, or the `|---|` separator). */
function parseRowCells(line: string): string[] | null {
	if (!/^\s*\|/.test(line)) return null;
	const cells = line.split("|").slice(1, -1).map((cell) => cell.trim());
	if (cells.length < 2) return null;
	if (cells[0] === "Scope") return null; // header
	if (/^:?-+:?$/.test(cells[0] ?? "")) return null; // separator
	return cells;
}

/** A well-formed INDEX Head cell: a bare dated handoff basename, no path parts. */
const HEAD_BASENAME_RE = /^[a-z0-9][a-z0-9._-]*-handoff\.md$/;

/** Reject an INDEX Head cell that isn't a plain handoff basename BEFORE it is
 *  used as path material. `priorHead` comes from live file content, so a `/`,
 *  `..`, or non-handoff shape must fail closed rather than redirect the relink
 *  onto an arbitrary in-root file. */
function assertHeadIsHandoffBasename(priorHead: string, scope: string): void {
	if (priorHead.includes("/") || priorHead === "." || priorHead === ".." || !HEAD_BASENAME_RE.test(priorHead)) {
		throw new WriteError(
			"INVALID_PATH",
			`the handoffs/INDEX.md Head cell for scope "${scope}" is not a valid handoff filename ("${priorHead}"): refusing to relink a malformed chain.`,
		);
	}
}

/** Find the current head filename for `scope` in an INDEX body, or null if the
 *  scope has no row yet (first in series). */
function findHeadForScope(indexContent: string, scope: string): string | null {
	for (const line of indexContent.split("\n")) {
		const cells = parseRowCells(line);
		if (cells && cells[0] === scope) return cells[1] ?? null;
	}
	return null;
}

/** Repoint `scope`'s row to the new head/status/summary, or append a fresh row
 *  when the scope isn't listed yet. */
function upsertIndexRow(indexContent: string, row: IndexRow): string {
	const newLine = `| ${escapeCell(row.scope)} | ${row.head} | ${row.status} | ${escapeCell(row.summary)} |`;
	const lines = indexContent.split("\n");
	let lastTableLine = -1;
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index] ?? "";
		if (/^\s*\|/.test(line)) lastTableLine = index;
		const cells = parseRowCells(line);
		if (cells && cells[0] === row.scope) {
			lines[index] = newLine;
			return lines.join("\n");
		}
	}
	if (lastTableLine === -1) {
		// No table present: shouldn't happen for an existing INDEX, but append a
		// well-formed one rather than silently dropping the row.
		return `${indexContent.replace(/\s*$/, "")}\n\n${INDEX_TABLE_HEADER}\n${newLine}\n`;
	}
	lines.splice(lastTableLine + 1, 0, newLine);
	return lines.join("\n");
}

const INDEX_TABLE_HEADER = ["| Scope | Head (current, unsuperseded) | Status | Summary |", "|---|---|---|---|"].join(
	"\n",
);

/** Build a fresh INDEX for a project that has none yet. `project` is the folder
 *  segment (`_global/<org>/<project>/…`) used only for the H1. */
function buildFreshIndex(project: string, row: IndexRow): string {
	const newLine = `| ${escapeCell(row.scope)} | ${row.head} | ${row.status} | ${escapeCell(row.summary)} |`;
	return `# Handoff chains \u2014 ${project}\n\n${INDEX_TABLE_HEADER}\n${newLine}\n`;
}

/** Derive `<dir>/INDEX.md` (sibling of the handoff file) and the project folder
 *  segment. `cleanRel` is already sanitized: `_global/<org>/<project>/handoffs/<file>`. */
function deriveIndexTarget(cleanRel: string): {indexRel: string; project: string; filename: string} {
	const segments = cleanRel.split("/");
	const filename = segments[segments.length - 1] ?? "";
	const indexRel = [...segments.slice(0, -1), "INDEX.md"].join("/");
	const project = segments[2] ?? "unknown";
	return {indexRel, project, filename};
}

/** Read a live file, returning null if it doesn't exist (any other IO failure is
 *  a hard WriteError). Keeps the ENOENT-vs-error branch out of the orchestrator. */
async function readLiveFileOrNull(absolutePath: string, whatFailed: string): Promise<string | null> {
	try {
		return await readFile(absolutePath, "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw new WriteError("IO_ERROR", `${whatFailed}: ${(err as Error).message}`);
	}
}

/** The pure safety floor (sanitize → size → secret → convention → handoff-only
 *  hard lock). Throws on any violation; returns the sanitized live-tree path.
 *  aidb_update runs it on the edited text of a live handoff. */
export function assertHandoffFloor(req: Pick<CreateHandoffRequest, "relativePath" | "content" | "allowSecrets">): string {
	const cleanRel = sanitizeRelativePath(req.relativePath);

	const byteLen = Buffer.byteLength(req.content, "utf8");
	if (byteLen > MAX_CONTENT_BYTES) {
		throw new WriteError("CONTENT_TOO_LARGE", `content is ${byteLen} bytes; max is ${MAX_CONTENT_BYTES}`);
	}

	const secretMatches = scanForSecrets(req.content);
	if (secretMatches.length > 0 && !req.allowSecrets) {
		const summary = secretMatches.map((match) => `${match.kind} (line ${match.line})`).join(", ");
		throw new WriteError(
			"SECRET_DETECTED",
			`token-like content detected: ${summary}. Resubmit with allow_secrets:true only if this is provably not a live secret.`,
		);
	}

	const {kind, errors: conventionErrors} = validateDocConvention(cleanRel, req.content);
	if (conventionErrors.length > 0) {
		throw new WriteError(
			"CONVENTION_VIOLATION",
			`this "${kind?.id}" violates the AIDB conventions:\n- ${conventionErrors.join("\n- ")}\n` +
				`Fix the filename/folder/frontmatter and resubmit. Call the aidb_conventions tool for the full per-kind spec.`,
		);
	}

	// Hard lock: the direct-to-live bypass is for handoffs ONLY. Anything else
	// (even a well-formed doc) must go through the `_inbox/` gate via aidb_write.
	if (kind?.id !== "handoff") {
		throw new WriteError(
			"NOT_A_HANDOFF",
			`create_handoff only accepts handoff docs (filename *-handoff.md under handoffs/), got "${kind?.id ?? "unrecognized"}". ` +
				`Use aidb_write for every other doc kind: it stages into _inbox/ for review.`,
		);
	}

	return cleanRel;
}

/** The header through the convention check's own parse. Any YAML error or warning refuses before a value is read. */
function readHandoffHeader(cleanRel: string, content: string): Document | null {
	const header = parseFrontmatterYaml(content);
	const yamlErrors = frontmatterYamlErrors(header);
	if (yamlErrors.length > 0) {
		throw new WriteError("CONVENTION_VIOLATION", `${cleanRel} cannot be edited:\n- ${yamlErrors.join("\n- ")}`);
	}
	return header;
}

/** A top-level scalar as trimmed text: "" when the key is absent or its value is null, undefined when the value is not a scalar. */
function scalarText(header: Document | null, key: string): string | undefined {
	const node: unknown = header?.get(key, true);
	if (node === undefined) return "";
	if (!isScalar(node)) return undefined;
	const {value} = node;
	if (value === null) return "";
	if (typeof value === "string") return value.trim();
	return typeof value === "number" || typeof value === "boolean" || typeof value === "bigint" ? String(value) : undefined;
}

/** Refuse an edit of a superseded handoff: the conventions keep it as sealed history, and only
 *  create_handoff's SupersededBy relink may touch it. Callers hold the chain lock. */
export async function assertHandoffIsChainHead(root: string, cleanRel: string, content: string): Promise<void> {
	const header = readHandoffHeader(cleanRel, content);
	const supersededBy = scalarText(header, "SupersededBy");
	if (supersededBy !== undefined && (supersededBy === "" || /^none\b/i.test(supersededBy))) return;
	const scope = scalarText(header, "Scope");
	const indexAbs = join(root, ...deriveIndexTarget(cleanRel).indexRel.split("/"));
	const index = scope ? await readLiveFileOrNull(indexAbs, "reading INDEX failed") : null;
	const head = scope && index !== null ? findHeadForScope(index, scope) : null;
	const target = head === null ? "the chain's current head" : `the current head, ${head}`;
	const successor = supersededBy ?? "a non-scalar value";
	throw new WriteError("HANDOFF_SUPERSEDED", `${cleanRel} is superseded by ${successor}; update ${target} instead.`);
}

export interface HandoffLockAudit {
	tool: string;
	source: string;
	requested: string;
	now: Date;
}

/** Run `section` holding the corpus write lock on the handoff chain's INDEX, the resource every
 *  writer of a handoff in that folder contends on. */
export function withHandoffChainLock<SectionResult>(
	cleanRel: string,
	audit: HandoffLockAudit,
	section: () => Promise<SectionResult>,
	busyTimeoutMs?: number,
): Promise<SectionResult> {
	const lock = new NodeCorpusWriteLock(busyTimeoutMs === undefined ? {} : {busyTimeoutMs});
	return runInboxPromotion(() => withCorpusWriteLock(
		lock, deriveIndexTarget(cleanRel).indexRel, section, (error, resource) => auditLog({
			ts: audit.now.toISOString(),
			tool: audit.tool,
			source: audit.source,
			requested: audit.requested,
			resolved: resource,
			sha256: null,
			outcome: "lock-release-failed",
			code: "IO_ERROR",
			error: `the handoff was published but the corpus write lock could not be handed back: ${error instanceof Error ? error.message : String(error)}`,
		}),
	));
}

/** Stamp a handoff for the live tree: trusted, since no human review stands between it and readers. */
export function stampLiveHandoff(content: string, source: string, now: Date): string {
	return stampProvenance(content, {
		source,
		serverVersion: SERVER_VERSION,
		conventionVersion: CONVENTION_VERSION,
		stagedAt: now.toISOString(),
		trust: "trusted",
	});
}

async function performCreateHandoff(req: CreateHandoffRequest, now: Date): Promise<CreateHandoffResult> {
	const cleanRel = assertHandoffFloor(req);
	// CAI-278: ownership starts HERE, before the INDEX read, and ends after `commitChain` commits or
	// rolls back. Taking it any later leaves the read that decides the relink outside the section,
	// which is where the lost update begins. INDEX is named because two callers collide on it.
	const lockWaitMs = chainLockWait(req.deadline);
	try {
		return await withHandoffChainLock(
			cleanRel,
			{tool: "create_handoff", source: req.source, requested: req.relativePath, now},
			() => publishChain(req, now, cleanRel),
			lockWaitMs,
		);
	} catch (error) {
		if (lockWaitMs !== undefined && error instanceof CorpusWriteLockError && error.code === "BUSY") {
			throw new WriteError("DEADLINE_EXCEEDED", "the write deadline passed while waiting for the handoff chain lock. Nothing was written.", {cause: error});
		}
		throw error;
	}
}

/** The lock wait the deadline allows, or undefined when the usual wait fits. A zero wait still takes a free lock. */
function chainLockWait(deadline: WriteDeadline | undefined): number | undefined {
	if (deadline === undefined) return undefined;
	const allowed = Math.max(0, Math.floor(deadline.remainingMs() - REPLY_MARGIN_MS));
	return allowed >= CORPUS_WRITE_LOCK_BUSY_TIMEOUT_MS ? undefined : allowed;
}

/** A forward retry may not sleep into the time rollback needs. */
function forwardRetryWait(deadline: WriteDeadline | undefined): PublishOptions["retryWait"] {
	if (deadline === undefined) return undefined;
	return (milliseconds) => {
		if (deadline.remainingMs() - milliseconds < ROLLBACK_RESERVE_MS) {
			throw new WriteError("DEADLINE_EXCEEDED", "the write deadline left no time to retry a held file and still roll back.");
		}
		return milliseconds;
	};
}

/** A rollback retry shortens its wait to the time left before the reply is due. */
function rollbackRetryWait(deadline: WriteDeadline | undefined): PublishOptions["retryWait"] {
	if (deadline === undefined) return undefined;
	return (milliseconds) => {
		const allowed = deadline.remainingMs() - REPLY_MARGIN_MS;
		if (allowed <= 0) throw new WriteError("DEADLINE_EXCEEDED", "the write deadline left no time to retry the rollback.");
		return Math.min(milliseconds, allowed);
	};
}

async function publishChain(req: CreateHandoffRequest, now: Date, cleanRel: string): Promise<CreateHandoffResult> {
	const root = req.aidbRoot ? resolve(req.aidbRoot) : resolveAidbRoot();
	const status = req.status ?? "active";
	const {indexRel, project, filename} = deriveIndexTarget(cleanRel);
	const indexAbs = join(root, ...indexRel.split("/"));

	// Read the current INDEX (if any) to resolve this scope's prior head and to
	// capture the base hash for the pre-write stale check.
	const indexBefore = await readLiveFileOrNull(indexAbs, "reading INDEX failed");
	const indexBaseSha = indexBefore === null ? null : sha256(indexBefore);
	const priorHead = indexBefore === null ? null : findHeadForScope(indexBefore, req.scope);
	// The Head cell is content from a live file, NOT a sanitized argument. It is
	// spliced into a path we then READ and OVERWRITE, so it must clear the same
	// basename bar as any other write target: otherwise a poisoned/hand-edited
	// row like Head `../postmortems/foo.md` would resolve INSIDE the root (past the
	// realpath/ESCAPES_ROOT guard) and clobber an arbitrary live doc on relink.
	if (priorHead !== null) assertHeadIsHandoffBasename(priorHead, req.scope);

	// Chain relink (all in-memory before any write).
	// New file: OVERWRITE Supersedes AND Scope authoritatively: never trust the
	// caller's values. Scope is the convention's authoritative chain key, so the
	// doc's Scope must always equal the `scope` arg keying the INDEX row (else the
	// registry and the doc disagree on chain identity).
	const withSupersedes = setFrontmatterField(req.content, "Supersedes", priorHead ?? FIRST_IN_SERIES);
	const relinkedContent = setFrontmatterField(withSupersedes, "Scope", req.scope);
	const stamped = stampLiveHandoff(relinkedContent, req.source, now);

	const nextIndex =
		indexBefore === null
			? buildFreshIndex(project, {scope: req.scope, head: filename, status, summary: req.summary})
			: upsertIndexRow(indexBefore, {scope: req.scope, head: filename, status, summary: req.summary});

	// Prior head (if any): read it live so we can relink its SupersededBy and, on
	// failure, restore it byte-for-byte.
	const priorHeadRel = priorHead === null ? null : [...cleanRel.split("/").slice(0, -1), priorHead].join("/");
	const priorHeadAbs = priorHeadRel === null ? null : join(root, ...priorHeadRel.split("/"));
	let priorHeadOriginal: string | null = null;
	if (priorHeadAbs !== null) {
		priorHeadOriginal = await readLiveFileOrNull(priorHeadAbs, "reading prior head failed");
		if (priorHeadOriginal === null) {
			throw new WriteError(
				"NOT_FOUND",
				`INDEX names head "${priorHead}" for scope "${req.scope}" but that file is missing: refusing to relink a broken chain.`,
			);
		}
	}

	const result = await commitChain(req, now, {
		cleanRel,
		stamped,
		nextIndex,
		indexRel,
		indexAbs,
		indexBaseSha,
		filename,
		priorHeadRel,
		priorHeadAbs,
		priorHeadOriginal,
	});

	return {...result, indexPath: indexRel, supersedes: priorHead};
}

interface CommitPlan {
	cleanRel: string;
	stamped: string;
	nextIndex: string;
	indexRel: string;
	indexAbs: string;
	indexBaseSha: string | null;
	filename: string;
	priorHeadRel: string | null;
	priorHeadAbs: string | null;
	priorHeadOriginal: string | null;
}

/** Perform three coupled writes with rollback. ORDER MATTERS: the dated
 *  handoff lands FIRST (create-only), then the prior head's SupersededBy, then
 *  the INDEX (guarded by a stale re-check). Definite failures restore the prior
 *  head and unlink the new handoff; an unconfirmed publish keeps both live. */
async function commitChain(req: CreateHandoffRequest, now: Date, plan: CommitPlan): Promise<StageResult> {
	const {deadline} = req;
	assertTimeLeft(deadline, "the handoff chain was written");
	const forward: PublishOptions = {
		deadline,
		retryWait: forwardRetryWait(deadline),
		waitForRename: req.waitForRename,
		platform: req.platform,
	};
	const result = await publishToLive(plan.cleanRel, plan.stamped, req.aidbRoot, forward);
	let priorHeadPublished = false;
	try {
		if (plan.priorHeadRel !== null && plan.priorHeadOriginal !== null) {
			assertTimeLeft(deadline, "the prior head was relinked");
			const relinkedPrior = setFrontmatterField(plan.priorHeadOriginal, "SupersededBy", plan.filename);
			await publishToLive(plan.priorHeadRel, relinkedPrior, req.aidbRoot, {...forward, overwrite: true});
			priorHeadPublished = true;
		}

		// Stale check: re-read INDEX immediately before the overwrite and abort if
		// it changed since we captured the base. The seam lets a test mutate it here.
		await req.beforeIndexWrite?.();
		const indexNow = await readLiveFileOrNull(plan.indexAbs, "re-reading INDEX failed");
		const indexNowSha = indexNow === null ? null : sha256(indexNow);
		if (indexNowSha !== plan.indexBaseSha) {
			throw new WriteError(
				"STALE_INDEX",
				`handoffs/INDEX.md changed between read and write: aborting to avoid clobbering a concurrent update. Retry create_handoff.`,
			);
		}
		// A FRESH INDEX (no base) is create-only: a concurrent creation in the tiny
		// window after the stale re-read must fail (ALREADY_EXISTS), never be blindly
		// clobbered. An existing INDEX is an atomic-rename overwrite.
		assertTimeLeft(deadline, "INDEX was repointed");
		await publishToLive(plan.indexRel, plan.nextIndex, req.aidbRoot, {...forward, overwrite: plan.indexBaseSha !== null});
	} catch (err) {
		if (err instanceof WriteError && err.code === "DURABILITY_UNCONFIRMED") throw err;
		const dangling = await rollbackChain(req, now, plan, result.absolutePath, priorHeadPublished);
		if (dangling.length > 0) {
			const cause = err instanceof WriteError ? err.code : "IO_ERROR";
			throw new WriteError(
				"DURABILITY_UNCONFIRMED",
				`the handoff chain could not be rolled back after ${cause}: ${dangling.join(" and ")} may still be changed and needs a human.`,
			);
		}
		throw err;
	}
	return result;
}

/** Undo a failed commit: restore the prior head to its captured bytes ONLY if we
 *  actually rewrote it (an untouched file must not be re-stamped / mtime-churned),
 *  then remove the just-created handoff. The restore uses the same atomic
 *  temp-then-rename publish as the forward path (a bare truncating write could
 *  leave the prior head PARTIAL: strictly worse). It runs even past the deadline;
 *  only its retries are capped. Returns the relative paths it could not put back. */
async function rollbackChain(
	req: CreateHandoffRequest,
	now: Date,
	plan: CommitPlan,
	newFileAbs: string,
	priorHeadPublished: boolean,
): Promise<string[]> {
	const dangling: string[] = [];
	const rollback = {retryWait: rollbackRetryWait(req.deadline), waitForRename: req.waitForRename, platform: req.platform};
	if (priorHeadPublished && plan.priorHeadRel !== null && plan.priorHeadOriginal !== null) {
		try {
			await publishToLive(plan.priorHeadRel, plan.priorHeadOriginal, req.aidbRoot, {...rollback, overwrite: true});
		} catch (restoreErr) {
			dangling.push(plan.priorHeadRel);
			auditLog({
				ts: now.toISOString(),
				tool: "create_handoff",
				source: req.source,
				requested: req.relativePath,
				resolved: plan.priorHeadAbs,
				sha256: null,
				outcome: "rollback-failed",
				code: restoreErr instanceof WriteError ? restoreErr.code : "IO_ERROR",
				error: `failed to restore prior head ${plan.priorHeadRel}: ${restoreErr instanceof Error ? restoreErr.message : String(restoreErr)}`,
			});
		}
	}
	if (!(await safeUnlink(newFileAbs, rollback))) dangling.push(plan.cleanRel);
	invalidateCorpusCache();
	return dangling;
}

/** True once the successor is gone. A Windows scanner can hold it briefly, so a held unlink retries. */
async function safeUnlink(target: string, options: Pick<PublishOptions, "retryWait" | "waitForRename" | "platform">): Promise<boolean> {
	try {
		await retryWindowsFileReplace(async () => {
			try {
				await unlink(target);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
		}, {...(options.platform === undefined ? {} : {platform: options.platform}), wait: publishRetryWait(target, options)});
		return true;
	} catch {
		return false;
	}
}

export async function createHandoff(req: CreateHandoffRequest): Promise<CreateHandoffResult> {
	const now = req.now ? req.now() : new Date();
	try {
		const result = await performCreateHandoff(req, now);
		auditLog({
			ts: now.toISOString(),
			tool: "create_handoff",
			source: req.source,
			requested: req.relativePath,
			resolved: result.absolutePath,
			sha256: result.contentSha256,
			outcome: "created-live",
		});
		return result;
	} catch (err) {
		auditLog({
			ts: now.toISOString(),
			tool: "create_handoff",
			source: req.source,
			requested: req.relativePath,
			resolved: null,
			sha256: null,
			outcome: "rejected",
			code: err instanceof WriteError ? err.code : "IO_ERROR",
			error: err instanceof Error ? err.message : String(err),
		});
		throw err;
	}
}
