/* Creates use the canonical writer for staging or policy-authorized direct publication. */
import {matchDocKind, ALL_PRE_TICKET_STATUSES, CorpusWriteLockError, isPreTicketStatus, isValidSlug, nearestSlugs, validateDocConvention, frontmatterYamlErrors, parseFrontmatterYaml, splitFrontmatter} from "@cairn/core";
import {isMap, isScalar} from "yaml";
import {lstat, readdir} from "node:fs/promises";
import {dirname, join, relative} from "node:path";
import {resolveAidbRoot} from "./aidb-root.ts";
import {assertDestinationAuthorized, assertWriteAuthorized} from "./corpus-write-guard.ts";
import {runInboxPromotion} from "./inbox-promotion-queue.ts";
import {assertPromotionCandidateClean, PromoteSecretDetectedError} from "./inbox/promotion-secret-scan.ts";
import {approvalWaitLine, withDocumentWriteLock, type DirectPublishAdmission} from "./publish-policy.ts";
import {publishToLive, type WriteDeadline} from "./stage-live.ts";
import {redactSecrets} from "./redact.ts";
import {isTopicCoverageFailureForSlug, loadTopics, isCorpusIgnoredDirectory} from "./corpus.ts";
import {CorpusWriteRefusedError, formatCorpusCoverageFailures, WriteError} from "./errors.ts";
import {logbookDispositionErrors} from "./logbook-dispositions.ts";
import {stampProvenance} from "./frontmatter.ts";
import {sanitizeRelativePath, MAX_CONTENT_BYTES} from "./sanitize.ts";
import {scanForSecrets} from "./secret-scan.ts";
import {auditLog, stageToInbox, type StageResult, type AuditEntry} from "./stage.ts";
import {topicWarningForStage} from "./topic-warning.ts";
import {checkTopicText, mintProposedTopics, publishDocumentTopics, resolveProposedTopicSlugs} from "./propose-topic.ts";
import {CONVENTION_VERSION, SERVER_VERSION} from "./version.ts";

// Re-exported for the writers that historically imported them from here
// (update.ts, handoff.ts, server.ts); canonical home is version.ts.
export {CONVENTION_VERSION, SERVER_VERSION};

export interface WriteRequest {
	directPublish?: DirectPublishAdmission;
	/** Why a stored "approval off" was not honoured; a staged answer says it. */
	approvalReason?: string | undefined;
	/** Eventual live-tree relative path, WITHOUT the `_inbox/` prefix. */
	relativePath: string;
	content: string;
	/** Writer identity, stamped as `source:` provenance. */
	source: string;
	/** Override the secret-scan refusal. Only set when the match is provably
	 *  not a live credential. */
	allowSecrets?: boolean;
	/** CAI-294: topic slugs to propose for the doc. Validated against the live
	 *  `_topics/` manifests; stamped as the `inbox_topics` control key. */
	topics?: string[];
	/** CAI-302: when true, a proposed slug that doesn't exist yet is MINTED as a
	 *  new proposed topic (staged for human review, seeded with this doc) instead
	 *  of being rejected. Without it, an unknown slug still fails with a
	 *  nearest-match hint. */
	create?: boolean;
	/** CAI-296: a pre-ticket workflow status to propose. Validated against the
	 *  `PreTicketStatus` enum; stamped as `inbox_status`. */
	status?: string;
	/** Override the AIDB root (tests). */
	aidbRoot?: string;
	/** Injected clock (tests). */
	now?: () => Date;
	deadline?: WriteDeadline | undefined;
}

export interface WriteResult extends StageResult {
	publicationMode: "review" | "direct";
	topicWarning?: string;
}

/**
 * CAI-296: validate an agent-proposed workflow status against the shared
 * `PreTicketStatus` enum (@cairn/core, the same list the app writes to SQLite).
 * Returns the validated value; throws `UNKNOWN_STATUS` naming the valid set.
 * Pre-validation here is also what keeps the `inbox_status` scalar injection-safe
 * (the 8 enum values carry no colons/newlines). The app re-validates at promote.
 */
export function validateStatus(status: string): string {
	if (!isPreTicketStatus(status)) {
		throw new WriteError(
			"UNKNOWN_STATUS",
			`unknown status "${status}". Valid statuses: ${ALL_PRE_TICKET_STATUSES.join(", ")}.`,
		);
	}
	return status;
}

/**
 * CAI-294: validate proposed topic slugs against the live `_topics/` manifests.
 * Every slug must be canonical (`isValidSlug`: this is what keeps the
 * comma-separated `inbox_topics` scalar injective) AND have an existing
 * manifest. Returns the exact-deduped list; throws `UNKNOWN_TOPIC` naming the
 * valid slugs. Staging-time validation is a UX courtesy, not a security
 * boundary: the app re-validates at promote time (the staged file is
 * tamperable in between).
 */
export async function validateTopicSlugs(topics: string[], aidbRoot?: string): Promise<string[]> {
	const deduped = [...new Set(topics)];
	if (deduped.length === 0) return [];
	const loaded = await loadTopics(aidbRoot);
	const existing = loaded.topics;
	const known = new Set(existing.map((topic) => topic.slug));
	const bad = deduped.filter((slug) => !isValidSlug(slug) || !known.has(slug));
	const missingValidSlugs = bad.filter((slug) => isValidSlug(slug) && !known.has(slug));
	const relevantCoverageFailures = loaded.coverageFailures.filter((failure) =>
		missingValidSlugs.some((missingSlug) => isTopicCoverageFailureForSlug(failure, loaded.root, missingSlug)),
	);
	if (relevantCoverageFailures.length > 0) {
		throw new WriteError(
			"CORPUS_INCOMPLETE",
			`cannot validate topic slugs because topic coverage is incomplete:\n${formatCorpusCoverageFailures(relevantCoverageFailures, loaded.root)}`,
		);
	}
	if (bad.length > 0) {
		// CAI-302: point at the nearest existing slug rather than dumping the whole
		// list: a typo ("macro-economics") should surface "macroeconomics", not a
		// wall of slugs. Fall back to the full list only when nothing is close.
		const candidates = existing.map((topic) => ({slug: topic.slug, title: topic.title}));
		const nearest = [...new Set(bad.flatMap((slug) => nearestSlugs(slug, candidates)))];
		const hint = nearest.length > 0
			? `Did you mean: ${nearest.join(", ")}?`
			: `Valid topics: ${[...known].sort().join(", ") || "(none: no topics exist yet)"}.`;
		throw new WriteError(
			"UNKNOWN_TOPIC",
			`unknown topic slug(s): ${bad.join(", ")}. ${hint} Pass create:true (or call aidb_propose_topic) to mint a new topic, or aidb_topics to list them.`,
		);
	}
	return deduped;
}

function validateDocument(cleanRel: string, content: string, allowSecrets: boolean, existingDocument = false): string | undefined {
	const byteLen = Buffer.byteLength(content, "utf8");
	if (byteLen > MAX_CONTENT_BYTES) {
		throw new WriteError(
			"CONTENT_TOO_LARGE",
			`content is ${byteLen} bytes; max is ${MAX_CONTENT_BYTES}`,
		);
	}

	const secretMatches = scanForSecrets(content);
	if (secretMatches.length > 0 && !allowSecrets) {
		const summary = secretMatches.map((m) => `${m.kind} (line ${m.line})`).join(", ");
		throw new WriteError(
			"SECRET_DETECTED",
			`token-like content detected: ${summary}. Resubmit with allow_secrets:true only if this is provably not a live secret.`,
		);
	}

	// C27.1: enforce the AIDB conventions for a recognized doc kind. An
	// unrecognized shape passes (stages generic, design §7a); a recognized kind
	// that breaks its rules is hard-rejected with an instructive, agent-
	// actionable message (call aidb_conventions for the full spec).
	const {kind, errors: kindErrors} = validateDocConvention(cleanRel, content, {existingDocument});
	const conventionErrors = [...kindErrors, ...logbookDispositionErrors(kind?.id, content)];
	if (conventionErrors.length > 0) {
		throw new WriteError(
			"CONVENTION_VIOLATION",
			`this "${kind?.id}" violates the AIDB conventions:\n- ${conventionErrors.join("\n- ")}\n` +
				`Fix the filename/folder/frontmatter and resubmit. Call the aidb_conventions tool for the full per-kind spec.`,
		);
	}

	return kind?.id;
}

const REVIEW_MARK_KEYS = ["reviewed", "reviewed_at", "reviewed_by", "human_reviewed", "approved", "approved_at", "approved_by"];
const isReviewMarkKey = (key: string): boolean => REVIEW_MARK_KEYS.includes(key.toLowerCase().replaceAll("-", "_"));

/** Whether a person had marked this text, which a direct update takes away. */
export function hasReviewMark(content: string): boolean {
	const header = parseFrontmatterYaml(content);
	if (header === null || !isMap(header.contents)) return false;
	return header.contents.items.some((pair) => isScalar(pair.key) && typeof pair.key.value === "string" &&
		(isReviewMarkKey(pair.key.value) || (pair.key.value === "trust" && header.get("trust") === "trusted")));
}

/** A `null` status removes the key. */
function directContent(content: string, status: string | null | undefined): string {
	const header = parseFrontmatterYaml(content);
	if (!isMap(header?.contents) || header === null || frontmatterYamlErrors(header).length > 0) {
		throw new WriteError("CONVENTION_VIOLATION", "Invalid publication frontmatter");
	}
	for (const pair of [...header.contents.items]) {
		if (!isScalar(pair.key) || typeof pair.key.value !== "string") continue;
		if (isReviewMarkKey(pair.key.value)) {
			header.delete(pair.key.value);
		}
	}
	if (status === null) header.delete("status");
	else if (status !== undefined) header.set("status", status);
	return `---\n${header.toString({lineWidth: 0}).trimEnd()}\n---\n${splitFrontmatter(content).body}`;
}

function checkLivePath(path: string): void {
	if (path.split(/[\\/]/u).slice(0, -1).some(isCorpusIgnoredDirectory)) {
		throw new WriteError("INVALID_PATH", "This path is reserved and cannot be published");
	}
}

async function requireNoEntry(directory: string, parts: readonly string[]): Promise<void> {
	const [segment, ...rest] = parts;
	if (segment === undefined) throw new WriteError("ALREADY_EXISTS", "A document already claims this destination");
	let entries: string[];
	try {
		entries = await readdir(directory);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	const folded = segment.normalize("NFC").toLowerCase();
	for (const entry of entries) {
		if (entry.normalize("NFC").toLowerCase() !== folded) continue;
		const candidate = join(directory, entry);
		if (rest.length > 0 && (await lstat(candidate)).isSymbolicLink()) {
			throw new WriteError("SYMLINK_IN_PATH", "A publication parent is a symbolic link");
		}
		await requireNoEntry(candidate, rest);
	}
}

function safeAudit(entry: AuditEntry): boolean {
	try {
		auditLog(entry);
		return true;
	} catch {
		return false;
	}
}

async function resolveWriteTopics(req: WriteRequest, root: string): Promise<{inboxTopics?: string[]; toMint: string[]}> {
	if (!req.topics?.length) return {toMint: []};
	if (!req.create) return {inboxTopics: await validateTopicSlugs(req.topics, root), toMint: []};
	const {slugs, toMint} = await resolveProposedTopicSlugs(req.topics, {aidbRoot: root});
	return {inboxTopics: slugs, toMint};
}

function isHandoffName(cleanRel: string, kind: string | undefined): boolean {
	return kind === "handoff" || cleanRel.split("/").some((segment) => segment.replace(/\.+$/u, "") === "handoffs");
}

/** Handoffs are not published by the direct path. */
export function directAdmission(
	cleanRel: string, kind: string | undefined, admission: DirectPublishAdmission | undefined,
): DirectPublishAdmission | undefined {
	return isHandoffName(cleanRel, kind) ? undefined : admission;
}

async function prepareWrite(req: WriteRequest) {
	const cleanRel = sanitizeRelativePath(req.relativePath);
	// Said before the content rules, so a handoff is not asked to repair what this tool will not take.
	if (req.directPublish !== undefined && isHandoffName(cleanRel, matchDocKind(cleanRel)?.id)) {
		throw new WriteError("CONVENTION_VIOLATION", "A handoff is written with create_handoff, not aidb_write.");
	}
	const kind = validateDocument(cleanRel, req.content, req.allowSecrets === true);
	const root = req.directPublish?.root ?? req.aidbRoot ?? resolveAidbRoot();
	const {inboxTopics, toMint} = await resolveWriteTopics(req, root);
	const inboxStatus = req.status ? validateStatus(req.status) : undefined;
	const admission = directAdmission(cleanRel, kind, req.directPublish);
	return {cleanRel, root, inboxTopics, inboxStatus, toMint, admission};
}

function prepareDirectContent(cleanRel: string, stamped: string, {status, existingDocument}: DocumentPlan): string {
	const ready = directContent(stamped, status);
	checkLivePath(cleanRel);
	try {
		assertPromotionCandidateClean(scanForSecrets, ready, cleanRel, false);
	} catch (error) {
		if (!(error instanceof PromoteSecretDetectedError)) {
			throw new WriteError("SECRET_SCAN_FAILED", "The publication secret check refused the document");
		}
		throw new WriteError("SECRET_DETECTED", existingDocument
			? "This document contains secret-like text, so it can't be updated directly."
			: "The publication secret check refused the document");
	}
	validateDocument(cleanRel, ready, false, existingDocument);
	return ready;
}

async function writeDirect(cleanRel: string, ready: string, admission: DirectPublishAdmission): Promise<StageResult> {
	const {root} = admission;
	const parent = await assertDestinationAuthorized(dirname(join(root, cleanRel)));
	checkLivePath(relative(root, join(parent, "document.md")));
	const parts = cleanRel.split("/");
	await requireNoEntry(root, parts);
	await requireNoEntry(await assertDestinationAuthorized(join(root, "_inbox")), parts);
	return publishToLive(cleanRel, ready, root, {admission});
}

function publicationError(error: unknown): WriteError {
	if (error instanceof CorpusWriteLockError) {
		return new WriteError("IO_ERROR", `Corpus write lock ${error.code.toLowerCase()}. Retry this write.`);
	}
	if (error instanceof WriteError) return new WriteError(error.code, redactSecrets(error.message).text);
	return new WriteError("IO_ERROR", "The corpus write could not be completed");
}

export interface DocumentPlan {
	cleanRel: string;
	root: string;
	/** Present when the document goes live without a review. */
	admission: DirectPublishAdmission | undefined;
	status?: string | null | undefined;
	existingDocument?: boolean;
	/** Topic memberships a direct write applies once the document is live. */
	topics?: string[] | undefined;
	/** Which of `topics` do not exist yet. */
	toMint?: string[] | undefined;
	/** The stamped text. Runs under the document lock. */
	compose: (warnings: string[]) => string | Promise<string>;
	place: (ready: string, warnings: string[]) => Promise<StageResult>;
	afterReviewWrite?: (result: StageResult, warnings: string[]) => Promise<void>;
}

export interface DocumentTurn {
	tool: "aidb_write" | "aidb_update";
	source: string;
	requested: string;
	now: Date;
	directAdmitted: boolean;
	approvalReason?: string | undefined;
	deadline?: WriteDeadline | undefined;
}

/** The lock, content rules, audit line, receipt and unconfirmed-save answer of a document write. */
export async function documentWriteTurn(turn: DocumentTurn, prepare: () => DocumentPlan | Promise<DocumentPlan>): Promise<WriteResult> {
	let publicationMode: WriteResult["publicationMode"] | undefined;
	const audit = (outcome: string, fields: Partial<AuditEntry> = {}): boolean => safeAudit({
		ts: turn.now.toISOString(), tool: turn.tool, source: redactSecrets(turn.source).text,
		requested: redactSecrets(turn.requested).text, resolved: null, sha256: null,
		publicationMode, admittedPublicationMode: turn.directAdmitted ? "direct" : "review", outcome, ...fields,
	});
	try {
		const plan = await prepare();
		const {cleanRel, root, admission} = plan;
		publicationMode = admission === undefined ? "review" : "direct";
		await assertWriteAuthorized(root);
		const warnings: string[] = turn.approvalReason === undefined ? [] : [approvalWaitLine(turn.approvalReason)];
		const result = await withDocumentWriteLock(
			cleanRel,
			async () => {
				const stamped = await plan.compose(warnings);
				if (admission === undefined) return plan.place(stamped, warnings);
				const ready = prepareDirectContent(cleanRel, stamped, plan);
				await checkTopicText(root, cleanRel, plan.topics ?? [], plan.toMint ?? []);
				return plan.place(ready, warnings);
			},
			() => { warnings.push("The document write lock could not be released."); },
		);
		const recorded = audit(admission === undefined ? "created" : "published", {
			resolved: redactSecrets(result.absolutePath).text, sha256: result.contentSha256, bytesWritten: result.bytesWritten,
		});
		if (!recorded) warnings.push("The write audit could not be recorded.");
		if (admission === undefined) await plan.afterReviewWrite?.(result, warnings);
		else await publishDocumentTopics(root, cleanRel, plan.topics ?? [], plan.toMint ?? [], {
			admission,
			deadline: turn.deadline,
			published: (slug, topic) => {
				if (!audit("published", {requested: `_topics/${slug}.md`, resolved: redactSecrets(topic.absolutePath).text,
					sha256: topic.contentSha256, bytesWritten: topic.bytesWritten})) warnings.push("The write audit could not be recorded.");
			},
			failed: (slug, code, cause) => {
				audit("topic-membership-failed", {requested: `_topics/${slug}.md`, code, error: cause});
			},
		}, warnings);
		return {...result, publicationMode, ...(warnings.length === 0 ? {} : {topicWarning: warnings.join("\n")})};
	} catch (error) {
		const safeError = publicationError(error);
		const unconfirmed = safeError.code === "DURABILITY_UNCONFIRMED" && publicationMode === "direct";
		audit(unconfirmed ? "published-unconfirmed" : "rejected", {code: safeError.code, error: safeError.message});
		if (unconfirmed) throw new WriteError("LIVE_DURABILITY_UNCONFIRMED", "The document may have been published");
		throw error instanceof CorpusWriteRefusedError ? error : safeError;
	}
}

/** Host-generated reviews are already stamped, and their receipt attests to these exact bytes. */
export async function publishStoredPrReview(root: string, path: string, markdown: string): Promise<StageResult> {
	const cleanRel = sanitizeRelativePath(path);
	if (path !== cleanRel || !/^_global\/[a-z0-9-]+\/[a-z0-9_.-]+\/pr-reviews\/[0-9a-f]{64}-pr-review\.md$/u.test(cleanRel)) {
		throw new WriteError("INVALID_PATH", "Invalid stored PR review destination");
	}
	checkLivePath(cleanRel);
	validateDocument(cleanRel, markdown, false);
	const header = parseFrontmatterYaml(markdown);
	if (header?.get("kind") !== "pr-review" || header.get("source") !== "host:reviews.db" || frontmatterYamlErrors(header).length > 0) {
		throw new WriteError("CONVENTION_VIOLATION", "Invalid stored PR review frontmatter");
	}
	try {
		// Markdown escaping can hide a token from a scan of the published bytes.
		assertPromotionCandidateClean((value) => scanForSecrets(value.replace(/\\([\p{P}\p{S}])/gu, "$1")), markdown, cleanRel, false);
	} catch (cause) {
		if (cause instanceof PromoteSecretDetectedError) {
			throw new WriteError("SECRET_DETECTED", "The publication secret check refused the review", {cause});
		}
		throw cause;
	}
	const result = await withDocumentWriteLock(cleanRel,
		() => publishToLive(cleanRel, markdown, root, {overwrite: true}),
		(cause) => process.emitWarning(redactSecrets(String(cause)).text, {code: "CAIRN_REVIEW_PUBLICATION_LOCK"}));
	safeAudit({ts: new Date().toISOString(), tool: "publishStoredPrReview", source: "host:reviews.db",
		requested: cleanRel, resolved: redactSecrets(result.absolutePath).text, sha256: result.contentSha256, bytesWritten: result.bytesWritten, outcome: "published"});
	return result;
}

export function aidbWrite(req: WriteRequest): Promise<WriteResult> {
	return runInboxPromotion(() => writeTurn(req));
}

function writeTurn(req: WriteRequest): Promise<WriteResult> {
	const now = req.now?.() ?? new Date();
	const turn: DocumentTurn = {tool: "aidb_write", source: req.source, requested: req.relativePath, now, directAdmitted: req.directPublish !== undefined,
		approvalReason: req.approvalReason, deadline: req.deadline};
	return documentWriteTurn(turn, async () => {
		const {cleanRel, root, inboxTopics, inboxStatus, toMint, admission} = await prepareWrite(req);
		return {
			cleanRel, root, admission, status: inboxStatus, topics: inboxTopics, toMint,
			compose: () => stampProvenance(req.content, {
				source: req.source, serverVersion: SERVER_VERSION, conventionVersion: CONVENTION_VERSION,
				stagedAt: now.toISOString(),
				...(admission === undefined ? {inboxTopics, inboxStatus} : {}),
			}),
			place: (ready) => admission === undefined ? stageToInbox(cleanRel, ready, root) : writeDirect(cleanRel, ready, admission),
			afterReviewWrite: async (result, warnings) => {
				if (toMint.length > 0) warnings.push(...await mintProposedTopics(toMint, cleanRel, {source: req.source, aidbRoot: root}, now));
				const warning = await topicWarningForStage({stage: result, aidbRoot: root});
				if (warning !== null) warnings.push(warning);
			},
		};
	});
}
