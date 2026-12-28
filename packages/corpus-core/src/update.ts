/*
 * @cairn/mcp: review-gated EDIT of an existing live doc (C27.4 / aidb_update).
 *
 * Reverses the original C27 "edits parked" stance: now safe because B0–B4
 * S3-versioned backup supplies the undo edits previously lacked.
 *
 * With the approval switched off (a direct-publish admission), a live path is instead rewritten in
 * place, under the document lock and only over the text the writer read.
 *
 * Two targets, one pipeline:
 *
 *  - A LIVE-tree path (default): this NEVER mutates the live tree. It reads the
 *    live doc, applies a full/section edit server-side, and stages the COMPLETE
 *    resulting document into `_inbox/` via the shared atomic publisher
 *    (stage.ts), tagged with update-control markers. Promoting OVERWRITES the
 *    live file (with a promote-time base-hash stale check).
 *
 *  - An `_inbox/`-prefixed path: edits the ALREADY-STAGED doc IN PLACE (atomic
 *    overwrite). The doc is already quarantined: there's no live file to
 *    protect, so refining it before promotion just re-stages over itself. Any
 *    existing `inbox_op:update` markers are PRESERVED so a refined staged-update
 *    still replaces the same live doc against the same base; a staged-create
 *    stays a create. Removes the friction where an agent that just wrote a doc
 *    into `_inbox/` couldn't touch it again until a human promoted it.
 *
 * Original live-edit flow: it reads the live doc, applies a full/section edit
 * server-side, and stages the COMPLETE resulting document into `_inbox/` via the
 * same hardened atomic publisher the create path uses (stage.ts), tagged with
 * update-control markers (`inbox_op:update` / `updates_path` / `base_sha256`).
 * The in-app Inbox diffs it against the live doc; promoting OVERWRITES the live
 * file (with a promote-time base-hash stale check). Until then it's quarantined
 * and untrusted, exactly like a staged create.
 *
 */
import {createHash} from "node:crypto";
import {lstat, readFile, realpath} from "node:fs/promises";
import {join, relative, resolve, sep} from "node:path";
import {isAgentProfilePath} from "./inbox/agent-profile-path.ts";
import {isKnowledgePath, KNOWLEDGE_PATH_REFUSAL} from "./inbox/knowledge-path.ts";
import {runInboxPromotion} from "./inbox-promotion-queue.ts";
import {CorpusWriteLockError, editDocSection, isPreTicketStatus, isValidSlug, matchDocKind, SectionNotFoundError, splitFrontmatter, validateDocConvention, WholeBodyReplaceError, stripGateRecords, type EditMode} from "@cairn/core";
import {resolveAidbRoot} from "./aidb-root.ts";
import {assertWriteAuthorized} from "./corpus-write-guard.ts";
import {WriteError} from "./errors.ts";
import {logbookDispositionErrors} from "./logbook-dispositions.ts";
import {detectWipe} from "./inbox/inbox-actions.ts";
import {approvalWaitLine, type DirectPublishAdmission} from "./publish-policy.ts";
import {stampProvenance, type Provenance} from "./frontmatter.ts";
import {findCaseAlias} from "./case-alias.ts";
import {assertHandoffFloor, assertHandoffIsChainHead, stampLiveHandoff, withHandoffChainLock} from "./handoff.ts";
import {sanitizeReadPath} from "./read-path.ts";
import {MAX_CONTENT_BYTES} from "./sanitize.ts";
import {scanForSecrets} from "./secret-scan.ts";
import {assertNoSymlinkAncestors, auditLog, stageToInbox, type StageResult} from "./stage.ts";
import {publishToLive, type WriteDeadline} from "./stage-live.ts";
import {assertFileVersion, bindStagedLocation, rawDigest, stagedWriteConflict, withCheckedStagedWrite} from "./staged-write.ts";
import {topicWarningForStage} from "./topic-warning.ts";
import {mintProposedTopics, resolveProposedTopicSlugs} from "./propose-topic.ts";
import {SERVER_VERSION, CONVENTION_VERSION, directAdmission, documentWriteTurn, validateStatus, validateTopicSlugs, hasReviewMark} from "./write.ts";
import {isLiveUpdate} from "./write-forwarding.ts";

const STAGING_CONTROL_KEYS = new Set([
	"inbox_op",
	"updates_path",
	"base_sha256",
	"inbox_topics",
	"inbox_status",
	"inbox_status_clear",
]);

export interface UpdateRequest {
	/** Path of the EXISTING doc to revise. A live-tree path (no prefix) stages a
	 *  revision copy into `_inbox/`; an `_inbox/`-prefixed path edits that staged
	 *  doc in place. */
	relativePath: string;
	mode: EditMode;
	/** Full new body (replace) or section content (section modes). */
	content: string;
	/** Heading text for section modes. */
	section?: string;
	source: string;
	allowSecrets?: boolean;
	/** CAI-294: topic slugs to propose for the doc. Omitted → an existing staged
	 *  proposal is PRESERVED (all edit modes); `[]` → cleared; a list → validated
	 *  and REPLACES the previous proposal. */
	topics?: string[];
	/** CAI-302: mint an unknown proposed slug as a new topic (seeded with this
	 *  doc) instead of rejecting it. Same semantics as aidb_write's `create`. */
	create?: boolean;
	/** CAI-296: a workflow status to propose. Omitted → an existing staged
	 *  proposal is PRESERVED (in-place edits); a value → validated + REPLACES.
	 *  Mutually exclusive with `clearStatus`. */
	status?: string;
	/** CAI-296: propose CLEARING the doc's status on promote (an explicit marker,
	 *  since an absent `status` means "no change", not "clear"). Mutually
	 *  exclusive with `status`. */
	clearStatus?: boolean;
	/** Present when the approval is switched off. */
	directPublish?: DirectPublishAdmission;
	approvalReason?: string | undefined;
	/** sha256 of the live text the writer read; a direct replace needs it. */
	expectedSha256?: string;
	deadline?: WriteDeadline | undefined;
	/** A direct update may remove more than half of a longer document. */
	allowWipe?: boolean;
	aidbRoot?: string;
	now?: () => Date;
	/** Test seam: runs before a live handoff update takes the chain lock, so a test can supersede
	 *  the target in between. Not wired to any tool input. */
	beforeChainLock?: () => void | Promise<void>;
	/** Lets a test interleave another edit after this one has read its base. */
	beforeStage?: () => Promise<void>;
}

export interface UpdateResult extends StageResult {
	topicWarning?: string | undefined;
	/** sha256 of the live doc this edit derived from (the promote-time base).
	 *  Empty for an in-place edit of a staged CREATE (no live base exists). */
	baseSha256: string;
	/** True when the file at the target was overwritten (an `_inbox/` doc, a live
	 *  handoff, or a direct update), false when a live doc was edited into a fresh staged revision. */
	inPlace: boolean;
}

/** Map the read-sanitizer's ReadError to the write-error domain (the update tool
 *  speaks WriteError codes) without depending on the read tool's error type. The
 *  input here is always the live-tree (inbox-stripped) relative path, so the
 *  read sanitizer's `_inbox/` refusal still guards a nested `_inbox/` segment. */
function sanitizeForUpdate(input: string): string {
	try {
		const clean = sanitizeReadPath(input);
		if (clean.split("/")[0] === "_topics") {
			throw new WriteError("INVALID_PATH", "_topics/ is edited via the dedicated topic-writer, not aidb_update");
		}
		return clean;
	} catch (e) {
		if (e instanceof WriteError) throw e;
		// ReadError (or anything) → a path rejection in the write domain.
		const msg = e instanceof Error ? e.message : String(e);
		throw new WriteError("INVALID_PATH", msg);
	}
}

/** Classify an update target: an `_inbox/`-prefixed path edits the staged doc in
 *  place; anything else edits the live doc. Either way `cleanRel` is the
 *  live-tree (inbox-stripped) relative path used for staging + convention checks. */
function classifyUpdatePath(input: string): {cleanRel: string; inPlace: boolean} {
	const stripped = input.replace(/^\.\/+/, "");
	const inPlace = stripped.startsWith("_inbox/");
	const rest = inPlace ? stripped.slice("_inbox/".length) : input;
	return {cleanRel: sanitizeForUpdate(rest), inPlace};
}

/** Pull existing C27.4 update-control markers out of a staged doc's frontmatter.
 *  Present only when the staged doc is itself a pending EDIT of a live doc; a
 *  staged CREATE has none. Preserving them keeps a refined staged-update pointed
 *  at the same live file + base across successive in-place edits.
 *
 *  Fails CLOSED: a staged doc that declares `inbox_op: update` but carries
 *  missing/malformed/mismatched control markers is REJECTED, not silently
 *  rewritten. The server only ever stamps these three keys together (and only
 *  for a real live-doc edit), so a partial/mismatched set means the staged file
 *  is corrupt: overwriting it would silently demote a pending update to a
 *  create and drop the promote-time stale-check base (data loss). */
function readUpdateMarkers(frontmatter: string | null, cleanRel: string): Provenance["update"] | undefined {
	if (frontmatter === null) return undefined;
	const lines = frontmatter.split(/\r?\n/);
	const get = (key: string): string | undefined => {
		const line = lines.find((l) => l.split(":")[0]?.trim() === key);
		if (!line) return undefined;
		return line.slice(line.indexOf(":") + 1).trim();
	};
	if (get("inbox_op") !== "update") return undefined;
	const updatesPath = get("updates_path");
	const baseSha256 = get("base_sha256");
	if (!updatesPath || !baseSha256) {
		throw new WriteError(
			"INVALID_FRONTMATTER",
			`staged doc declares inbox_op:update but is missing updates_path/base_sha256: refusing to overwrite a corrupt staged update`,
		);
	}
	if (!/^[0-9a-f]{64}$/i.test(baseSha256)) {
		throw new WriteError("INVALID_FRONTMATTER", `staged doc has a malformed base_sha256 (not 64 hex chars)`);
	}
	// The staged update lives at _inbox/<updates_path> by construction, so the
	// inbox-stripped path we resolved MUST equal the marker; a divergence means a
	// tampered/relocated staged file that would promote over the wrong live doc.
	if (updatesPath !== cleanRel) {
		throw new WriteError(
			"INVALID_FRONTMATTER",
			`staged doc's updates_path (${updatesPath}) does not match its location (${cleanRel}): refusing to overwrite`,
		);
	}
	return {updatesPath, baseSha256};
}

/** CAI-294: pull an existing `inbox_topics` proposal out of a staged doc's
 *  frontmatter so an in-place refinement that doesn't mention topics keeps the
 *  proposal (same preservation contract as `readUpdateMarkers`). Tokens failing
 *  `isValidSlug` are dropped, not errored: a tampered/garbled token must not
 *  brick further edits of the staged doc; the app drops them again at promote. */
function readInboxTopics(frontmatter: string | null): string[] | undefined {
	if (frontmatter === null) return undefined;
	const line = frontmatter
		.split(/\r?\n/)
		.find((candidate) => candidate.split(":")[0]?.trim() === "inbox_topics");
	if (!line) return undefined;
	const slugs = line
		.slice(line.indexOf(":") + 1)
		.split(",")
		.map((token) => token.trim())
		.filter((token) => isValidSlug(token));
	return slugs.length > 0 ? slugs : undefined;
}

/** CAI-296: read an existing staged status proposal so an in-place refinement
 *  that doesn't mention status keeps it (same preservation contract as topics).
 *  Returns the `inbox_status` value (dropped if it fails validation: a tampered
 *  token must not brick further edits), and whether an `inbox_status_clear`
 *  marker is present. */
function readInboxStatus(frontmatter: string | null): {status: string | undefined; clear: boolean} {
	if (frontmatter === null) return {status: undefined, clear: false};
	const lines = frontmatter.split(/\r?\n/);
	const get = (key: string): string | undefined => {
		const line = lines.find((candidate) => candidate.split(":")[0]?.trim() === key);
		return line ? line.slice(line.indexOf(":") + 1).trim() : undefined;
	};
	const rawStatus = get("inbox_status");
	const status = rawStatus && isPreTicketStatus(rawStatus) ? rawStatus : undefined;
	return {status, clear: get("inbox_status_clear") === "true"};
}

/** CAI-296: resolve the status proposal to stamp. `status`/`clear_status` are
 *  mutually exclusive (STATUS_CONFLICT). A value validates + replaces; a clear
 *  stamps the marker; neither preserves an existing staged proposal (in-place
 *  edits only: a live doc never legitimately carries one, and stamping drops a
 *  smuggled copy). Extracted to keep `performUpdate`'s complexity in budget. */
function resolveStatusProposal(
	req: UpdateRequest,
	inPlace: boolean,
	frontmatter: string | null,
): {inboxStatus: string | undefined; inboxStatusClear: boolean} {
	if (req.status && req.clearStatus) {
		throw new WriteError("STATUS_CONFLICT", "pass either status or clear_status, not both");
	}
	if (req.status) return {inboxStatus: validateStatus(req.status), inboxStatusClear: false};
	if (req.clearStatus) return {inboxStatus: undefined, inboxStatusClear: true};
	const prior = inPlace ? readInboxStatus(frontmatter) : {status: undefined, clear: false};
	return {inboxStatus: prior.status, inboxStatusClear: prior.clear};
}

function contentAsPromoted(stagedContent: string): string {
	if (!stagedContent.startsWith("---\n")) return stagedContent;
	const rest = stagedContent.slice(4);
	const closeIndex = rest.indexOf("\n---");
	if (closeIndex === -1) return stagedContent;
	const block = rest.slice(0, closeIndex);
	const after = rest.slice(closeIndex);
	const kept = block.split("\n").filter((line) => {
		const separatorIndex = line.indexOf(":");
		const key = separatorIndex === -1 ? line.trim() : line.slice(0, separatorIndex).trim();
		return !STAGING_CONTROL_KEYS.has(key);
	});
	const stripped = `---\n${kept.join("\n")}${after}`;
	return stripped.replace(/^trust:[ \t]*untrusted[ \t]*$/m, "trust: trusted");
}

/** Resolve a target path to an existing regular file and read it RAW (unredacted
 * : an edit needs true content), with the same symlink/containment guards as the
 *  read path. `inPlace` reads from `_inbox/<cleanRel>`; otherwise from the live
 *  tree. */
async function readTargetDoc(root: string, cleanRel: string, inPlace: boolean): Promise<Buffer> {
	const abs = inPlace ? join(root, "_inbox", ...cleanRel.split("/")) : join(root, ...cleanRel.split("/"));
	// For an in-place edit the target MUST be a genuinely quarantined doc. Reject
	// a symlinked `_inbox/` ancestor BEFORE any read: the same guard the create
	// path (stage.ts) uses, so a symlink like `_inbox/sub -> _topics` can't make
	// the edit pipeline read (and leak edit/secret/convention errors off) a
	// non-inbox file. Containment is then re-checked against the inbox root below.
	if (inPlace) {
		await assertNoSymlinkAncestors(join(root, "_inbox"), abs);
	}
	let info;
	try {
		info = await lstat(abs);
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") {
			const hint = inPlace
				? `no such staged doc: _inbox/${cleanRel}`
				: `no such doc: ${cleanRel} (use aidb_write to create a new doc)`;
			throw new WriteError("NOT_FOUND", hint);
		}
		throw new WriteError("IO_ERROR", `lstat failed: ${(e as Error).message}`);
	}
	if (info.isSymbolicLink()) {
		throw new WriteError("SYMLINK_IN_PATH", `refusing to edit a symlink: ${cleanRel}`);
	}
	if (!info.isFile()) {
		throw new WriteError("NOT_FOUND", `not a regular file: ${cleanRel}`);
	}
	// Containment: an in-place edit must resolve INSIDE `_inbox/` (not merely
	// inside the AIDB root) so a symlinked ancestor can't redirect it onto the
	// live tree or `_topics/`; a live edit must resolve inside the root.
	const fileReal = await realpath(abs);
	const rootReal = await realpath(root);
	const containReal = inPlace ? await realpath(join(rootReal, "_inbox")) : rootReal;
	const resolvedRelativePath = relative(rootReal, fileReal);
	if (isKnowledgePath(resolvedRelativePath)) throw new WriteError("INVALID_PATH", KNOWLEDGE_PATH_REFUSAL);
	if (isAgentProfilePath(resolvedRelativePath)) {
		throw new WriteError("NOT_FOUND", "no such corpus document");
	}
	if (fileReal !== containReal && !fileReal.startsWith(containReal + sep)) {
		const where = inPlace ? "_inbox/" : "the AIDB root";
		throw new WriteError("INVALID_PATH", `resolved path escapes ${where}: ${cleanRel}`);
	}
	return readFile(fileReal);
}

/** Apply the requested edit to the body and reassemble it under the doc's own
 *  frontmatter; provenance is stamped afterwards (it re-writes the managed keys). */
function applyEdit(frontmatter: string | null, body: string, req: UpdateRequest): string {
	let newBody: string;
	try {
		newBody = editDocSection(body, {mode: req.mode, content: req.content, section: req.section});
	} catch (e) {
		if (e instanceof SectionNotFoundError) {
			throw new WriteError("SECTION_NOT_FOUND", e.message);
		}
		// CAI-379: replace_section on a title H1 would delete the whole body. Surface it as a clean,
		// actionable error: the agent that made this call is exactly who needs to be told which mode
		// they actually wanted, not handed a stack trace.
		if (e instanceof WholeBodyReplaceError) {
			throw new WriteError("WOULD_DELETE_BODY", e.message);
		}
		throw e;
	}
	return frontmatter === null ? newBody : `---\n${frontmatter}\n---\n${newBody}`;
}

/** CAI-2554: a live handoff is overwritten in place, as create_handoff publishes one, so a resuming
 *  session reads the current text instead of a revision waiting in `_inbox/`. Its frontmatter,
 *  Supersedes and Scope included, comes from the live file; only the body is edited. */
async function updateLiveHandoff(req: UpdateRequest, now: Date, cleanRel: string): Promise<UpdateResult> {
	if (req.topics !== undefined || req.create || req.status !== undefined || req.clearStatus) {
		throw new WriteError("PROPOSAL_ON_HANDOFF", "a handoff takes no topics or status; resubmit without them");
	}
	const root = req.aidbRoot ? resolve(req.aidbRoot) : resolveAidbRoot();
	const audit = {tool: "aidb_update", source: req.source, requested: req.relativePath, now};
	await req.beforeChainLock?.();
	return withHandoffChainLock(cleanRel, audit, async () => {
		const originalBytes = await readTargetDoc(root, cleanRel, false).catch((error: unknown) => {
			if (error instanceof WriteError && error.code === "NOT_FOUND") {
				throw new WriteError("NOT_FOUND", `no such handoff: ${cleanRel} (use create_handoff to start one)`);
			}
			throw error;
		});
		const original = originalBytes.toString("utf8");
		await assertHandoffIsChainHead(root, cleanRel, original);
		const {frontmatter, body} = splitFrontmatter(original);
		const editedDoc = applyEdit(frontmatter, body, req);
		assertHandoffFloor({relativePath: cleanRel, content: editedDoc, allowSecrets: req.allowSecrets});
		const published = await publishToLive(cleanRel, stampLiveHandoff(editedDoc, req.source, now), req.aidbRoot, {overwrite: true});
		const baseSha256 = createHash("sha256").update(original, "utf8").digest("hex");
		return {...published, baseSha256, inPlace: true};
	});
}

async function stagedCopyWasAbsent(root: string, cleanRel: string): Promise<boolean> {
	try {
		await lstat(join(root, "_inbox", cleanRel));
		return false;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
		throw error;
	}
}

async function stageEdit(
	root: string, cleanRel: string, content: string, expectedStaged: string | null | undefined, req: UpdateRequest, now: Date,
	expectedLive?: string,
): Promise<StageResult> {
	const location = await bindStagedLocation(await assertWriteAuthorized(root), cleanRel);
	if (expectedStaged === undefined) {
		if (await stagedCopyWasAbsent(location.root, cleanRel)) throw stagedWriteConflict();
		throw new WriteError("ALREADY_EXISTS", `A staged copy exists at _inbox/${cleanRel}. Edit that copy instead.`);
	}
	try {
		return await withCheckedStagedWrite(location, expectedStaged,
			({root}) => stageToInbox(cleanRel, content, root, expectedStaged === null
				? {expectedStagedSha256: null}
				: {overwrite: true, expectedStagedSha256: expectedStaged}),
			(error) => auditLog({
				ts: now.toISOString(), tool: "aidb_update", source: req.source, requested: req.relativePath,
				resolved: null, sha256: null, outcome: "lock-release-failed", code: "IO_ERROR",
				error: `The edit was staged but the corpus write lock could not be released: ${String(error)}`,
			}),
			expectedLive,
		);
	} catch (error) {
		if (error instanceof CorpusWriteLockError) {
			throw new WriteError("IO_ERROR", `Corpus write lock ${error.code.toLowerCase()}. Retry this edit.`);
		}
		throw error;
	}
}

async function resolveUpdateTopics(
	req: UpdateRequest, inPlace: boolean, frontmatter: string | null,
): Promise<{inboxTopics: string[] | undefined; toMint: string[]}> {
	if (!req.topics) return {inboxTopics: inPlace ? readInboxTopics(frontmatter) : undefined, toMint: []};
	if (!req.create) return {inboxTopics: await validateTopicSlugs(req.topics, req.aidbRoot), toMint: []};
	const {slugs, toMint} = await resolveProposedTopicSlugs(req.topics, {aidbRoot: req.aidbRoot});
	return {inboxTopics: slugs, toMint};
}

async function checkTarget(req: UpdateRequest, root: string): Promise<{cleanRel: string; inPlace: boolean}> {
	if (/\.html$/iu.test(req.relativePath) && (req.status !== undefined || req.clearStatus === true)) {
		throw new WriteError("INVALID_PATH", "HTML does not support workflow status");
	}
	const {cleanRel, inPlace} = classifyUpdatePath(req.relativePath);
	if (!inPlace) {
		const realPath = await findCaseAlias(root, cleanRel);
		if (realPath !== null) {
			throw new WriteError("CONVENTION_VIOLATION", `${cleanRel} differs from the file on disk only in letter case; use ${realPath}`);
		}
	}
	return {cleanRel, inPlace};
}

interface DirectTarget {
	cleanRel: string;
	admission: DirectPublishAdmission;
	topics: string[] | undefined;
	toMint: string[];
}

/** Undefined when this update takes a reviewed or handoff path. */
async function directTarget(req: UpdateRequest): Promise<DirectTarget | undefined> {
	if (req.directPublish === undefined) return undefined;
	const {root} = req.directPublish;
	const {cleanRel, inPlace} = await checkTarget(req, root);
	const kind = matchDocKind(cleanRel)?.id;
	if (inPlace || kind === "handoff") return undefined;
	const {inboxTopics, toMint} = await resolveUpdateTopics({...req, aidbRoot: root}, false, null);
	const admission = directAdmission(cleanRel, kind, req.directPublish);
	return admission === undefined ? undefined : {cleanRel, admission, topics: inboxTopics, toMint};
}

function assertExpectedBase(req: UpdateRequest, liveSha256: string): void {
	if (req.mode === "append_section") return;
	if (req.expectedSha256 === undefined) {
		throw new WriteError("EXPECTED_HASH_REQUIRED",
			`${req.mode} needs expected_sha256: read the document with aidb_get and pass its sha256.`);
	}
	if (req.expectedSha256.toLowerCase() !== liveSha256) {
		throw new WriteError("LIVE_DOC_CONFLICT",
			"The live document is not the text expected_sha256 names. Read it again with aidb_get and redo the edit.");
	}
}

async function assertLiveUnchanged(path: string, sha256: string): Promise<void> {
	try {
		await assertFileVersion(path, sha256, "live");
	} catch (error) {
		if (!(error instanceof WriteError)) throw error;
		throw new WriteError("LIVE_DOC_CONFLICT", "The live document changed during this update. Read it again and redo the edit.");
	}
}

async function directUpdate(req: UpdateRequest, {cleanRel, admission, topics, toMint}: DirectTarget, now: Date): Promise<UpdateResult> {
	const {root} = admission;
	let live = "";
	let baseSha256 = "";
	const turn = {tool: "aidb_update" as const, source: req.source, requested: cleanRel, now, directAdmitted: true, deadline: req.deadline};
	const result = await documentWriteTurn(turn, () => {
		const {inboxStatus, inboxStatusClear} = resolveStatusProposal(req, false, null);
		return {
			cleanRel, root, admission, topics, toMint, existingDocument: true,
			status: inboxStatusClear ? null : inboxStatus,
			compose: async () => {
				const original = await readTargetDoc(root, cleanRel, false);
				live = original.toString("utf8");
				baseSha256 = rawDigest(original);
				assertExpectedBase(req, baseSha256);
				const {frontmatter, body} = splitFrontmatter(live);
				const edited = applyEdit(frontmatter, body, req);
				await req.beforeStage?.();
				return stampProvenance(edited, {
					source: req.source, serverVersion: SERVER_VERSION, conventionVersion: CONVENTION_VERSION,
					stagedAt: now.toISOString(),
				});
			},
			place: async (ready, warnings) => {
				const wipe = req.allowWipe ? null : detectWipe(stripGateRecords(live), stripGateRecords(ready));
				if (wipe !== null) {
					throw new WriteError("WOULD_DELETE_BODY",
						`This update would shrink ${cleanRel} from ${wipe.liveBytes} to ${wipe.nextBytes} characters. ` +
						"Pass allow_wipe:true if that is meant.");
				}
				if (!await stagedCopyWasAbsent(root, cleanRel)) {
					warnings.push(`A copy still waits at _inbox/${cleanRel}. It was made from an older text, so promoting it will be refused as out of date.`);
				}
				if (hasReviewMark(live)) warnings.push("The document is no longer marked as reviewed.");
				return publishToLive(cleanRel, ready, root, {
					admission, overwrite: true,
					beforeReplace: () => assertLiveUnchanged(join(root, ...cleanRel.split("/")), baseSha256),
				});
			},
		};
	});
	return {...result, baseSha256, inPlace: true};
}

async function performUpdate(req: UpdateRequest, now: Date): Promise<UpdateResult> {
	const root = req.aidbRoot ? resolve(req.aidbRoot) : resolveAidbRoot();
	const {cleanRel, inPlace} = await checkTarget(req, root);
	// The same filename rule create_handoff's hard lock reads through validateDocConvention.
	if (!inPlace && matchDocKind(cleanRel)?.id === "handoff") return updateLiveHandoff(req, now, cleanRel);

	const original = await readTargetDoc(root, cleanRel, inPlace);
	const version = rawDigest(original);
	const wasAbsent = !inPlace && await stagedCopyWasAbsent(root, cleanRel);
	const originalFull = original.toString("utf8");
	const {frontmatter, body} = splitFrontmatter(originalFull);

	// Update markers + promote-time base. Editing the LIVE doc derives a fresh
	// base from its current content and stamps update markers. Editing a STAGED
	// doc in place preserves whatever markers it already carried (a staged-update
	// keeps its live target + base; a staged-create has none).
	let update: Provenance["update"] | undefined;
	let baseSha256: string;
	if (inPlace) {
		update = readUpdateMarkers(frontmatter, cleanRel);
		baseSha256 = update?.baseSha256 ?? "";
	} else {
		baseSha256 = createHash("sha256").update(originalFull, "utf8").digest("hex");
		update = {updatesPath: cleanRel, baseSha256};
	}

	const editedDoc = applyEdit(frontmatter, body, req);

	const secretMatches = scanForSecrets(editedDoc);
	if (secretMatches.length > 0 && !req.allowSecrets) {
		const summary = secretMatches.map((m) => `${m.kind} (line ${m.line})`).join(", ");
		throw new WriteError(
			"SECRET_DETECTED",
			`token-like content detected: ${summary}. Resubmit with allow_secrets:true only if this is provably not a live secret.`,
		);
	}

	const {kind, errors: kindErrors} = validateDocConvention(cleanRel, editedDoc, {existingDocument: true});
	const conventionErrors = [...kindErrors, ...logbookDispositionErrors(kind?.id, editedDoc)];
	if (conventionErrors.length > 0) {
		throw new WriteError(
			"CONVENTION_VIOLATION",
			`the edited "${kind?.id}" would violate the AIDB conventions:\n- ${conventionErrors.join("\n- ")}\n` +
				`Fix the content and resubmit. Call the aidb_conventions tool for the full per-kind spec.`,
		);
	}

	const {inboxTopics, toMint} = await resolveUpdateTopics(req, inPlace, frontmatter);

	const {inboxStatus, inboxStatusClear} = resolveStatusProposal(req, inPlace, frontmatter);

	const stamped = stampProvenance(editedDoc, {
		source: req.source,
		serverVersion: SERVER_VERSION,
		conventionVersion: CONVENTION_VERSION,
		stagedAt: now.toISOString(),
		update,
		inboxTopics,
		inboxStatus,
		inboxStatusClear,
	});
	const promotedByteLen = Buffer.byteLength(contentAsPromoted(stamped), "utf8");
	if (promotedByteLen > MAX_CONTENT_BYTES) {
		throw new WriteError("CONTENT_TOO_LARGE", `result is ${promotedByteLen} bytes; max is ${MAX_CONTENT_BYTES}`);
	}

	await req.beforeStage?.();
	return runInboxPromotion(async () => {
		const stagedVersion = inPlace ? version : wasAbsent ? null : undefined;
		const result = await stageEdit(root, cleanRel, stamped, stagedVersion, req, now, inPlace ? undefined : version);
		const warnings = await mintProposedTopics(toMint, cleanRel, {source: req.source, aidbRoot: req.aidbRoot}, now);
		return {...result, baseSha256, inPlace, ...(warnings.length === 0 ? {} : {topicWarning: warnings.join("\n")})};
	});
}

function auditOutcome(result: UpdateResult): string {
	if (isLiveUpdate(result)) return "updated-live";
	return result.inPlace ? "edited-inbox" : "staged-update";
}

export async function aidbUpdate(req: UpdateRequest): Promise<UpdateResult> {
	const now = req.now ? req.now() : new Date();
	let direct: DirectTarget | undefined;
	try {
		direct = await directTarget(req);
		// Outside this try: the shared write turn records its own audit line.
		if (direct === undefined) return await reviewedUpdate(req, now);
	} catch (e) {
		auditLog({
			ts: now.toISOString(),
			tool: "aidb_update",
			source: req.source,
			requested: req.relativePath,
			resolved: null,
			sha256: null,
			outcome: "rejected",
			code: e instanceof WriteError ? e.code : "IO_ERROR",
			error: e instanceof Error ? e.message : String(e),
		});
		throw e;
	}
	const target = direct;
	return runInboxPromotion(() => directUpdate(req, target, now));
}

async function reviewedUpdate(req: UpdateRequest, now: Date): Promise<UpdateResult> {
	const result = await performUpdate(req, now);
	auditLog({
		ts: now.toISOString(),
		tool: "aidb_update",
		source: req.source,
		requested: req.relativePath,
		resolved: result.absolutePath,
		sha256: result.contentSha256,
		outcome: auditOutcome(result),
	});
	if (isLiveUpdate(result)) return result;
	const topicWarning = await topicWarningForStage(
		req.aidbRoot === undefined ? {stage: result} : {stage: result, aidbRoot: req.aidbRoot},
	);
	const approvalLine = req.approvalReason === undefined ? null : approvalWaitLine(req.approvalReason);
	const warnings = [approvalLine, result.topicWarning, topicWarning].filter(Boolean).join("\n");
	return warnings === "" ? result : {...result, topicWarning: warnings};
}
