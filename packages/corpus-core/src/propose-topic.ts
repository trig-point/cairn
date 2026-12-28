/*
 * @cairn/mcp: propose a NEW topic (CAI-302).
 *
 * CAI-294 let an agent assign a doc to a topic that already exists but stopped
 * there: creating a topic over MCP was out of scope, so an agent with no fitting
 * topic had to leave the MCP and hand-edit `_topics/` YAML: the exact operation
 * the conventions forbid. This is the one sanctioned path past the generic
 * `_topics/` write refusal (sanitize.ts / update.ts): it stages a
 * `_topics/<slug>.md` manifest into `_inbox/` marked `inbox_op: create-topic`,
 * so the human-reviewed promote step (Tauri) mints the topic. With the approval
 * switched off the topic is published live instead (publishTopic).
 *
 * The manifest is built by @cairn/core's topic writer (never hand-rolled YAML)
 * and validated by `parseTopic`, NOT `validateDocConvention`: a topic manifest
 * is not a doc kind, and a slug ending in a recognized doc suffix would
 * misclassify under the filename-suffix taxonomy.
 */
import {readFile} from "node:fs/promises";
import {resolve} from "node:path";
import {stat} from "node:fs/promises";
import {join} from "node:path";
import {isValidSlug, parseTopic, serializeTopicFile} from "@cairn/core";
import {planTopicWrite, publishTopic, type PublishedTopic} from "./inbox-publisher.ts";
import type {WriteDeadline} from "./stage-live.ts";
import {approvalWaitLine, type DirectPublishAdmission} from "./publish-policy.ts";
import {redactSecrets} from "./redact.ts";
import {resolveAidbRoot} from "./aidb-root.ts";
import {assertWriteAuthorized} from "./corpus-write-guard.ts";
import {isTopicCoverageFailureForSlug, loadTopics} from "./corpus.ts";
import {formatCorpusCoverageFailures, WriteError, type WriteErrorCode} from "./errors.ts";
import {stampProvenance} from "./frontmatter.ts";
import {runInboxPromotion} from "./inbox-promotion-queue.ts";
import {sanitizeRelativePath} from "./sanitize.ts";
import {auditLog, stageToInbox, type StageResult} from "./stage.ts";
import {bindStagedLocation, rawDigest, withCheckedStagedWrite} from "./staged-write.ts";
import {CONVENTION_VERSION, SERVER_VERSION} from "./version.ts";

export interface ProposeTopicRequest {
	/** Canonical kebab slug for the new topic; becomes `_topics/<slug>.md`. */
	slug: string;
	/** Human-facing title stamped into the manifest. */
	title: string;
	/** Optional prose written as the manifest body. */
	description?: string;
	/** Eventual LIVE-tree doc paths to seed the topic's `docs:` list. Each is
	 *  validated as a doc-tree path (never `_inbox/` or `_topics/`); a still-staged
	 *  seed is resolved/skipped at promote, never stored as an `_inbox/` ref. */
	seedDocs?: string[];
	source: string;
	aidbRoot?: string;
	now?: () => Date;
	/** Publish the topic live instead of staging it for review. */
	directPublish?: DirectPublishAdmission;
	approvalReason?: string | undefined;
	deadline?: WriteDeadline | undefined;
}

/** Turn a kebab slug into a default title, e.g. `macro-economics` →
 *  `Macro Economics`. Used only by the `create:true` convenience path, where the
 *  caller supplies a slug but no title; a human can rename it in Inbox review. */
export function titleFromSlug(slug: string): string {
	return slug
		.split("-")
		.filter((word) => word.length > 0)
		.map((word) => word.charAt(0).toUpperCase() + word.slice(1))
		.join(" ");
}

/** AIDB-relative path of a topic manifest for a slug. */
function topicRel(slug: string): string {
	return `_topics/${slug}.md`;
}

/** A staged proposal keeps its title and body when another caller adds seed docs. */
async function prepareTopicManifest(
	slug: string,
	title: string,
	seedDocs: string[],
	tickets: string[],
	body: string,
	req: {source: string; aidbRoot?: string | undefined},
	now: Date,
): Promise<() => Promise<StageResult>> {
	const build = (docs: string[], manifestTitle: string, manifestBody: string): string => {
		const content = serializeTopicFile({title: manifestTitle, docs, tickets}, manifestBody);
		// Guard: the manifest must round-trip through the TOPIC parser (not the doc
		// convention checker: a topic manifest is not a doc kind).
		const parsed = parseTopic(topicRel(slug), content, 0);
		if (parsed === null || parsed.slug !== slug || parsed.title !== manifestTitle) {
			throw new WriteError("INVALID_FRONTMATTER", "proposed topic manifest failed to round-trip through the parser.");
		}
		return stampProvenance(content, {
			source: req.source,
			serverVersion: SERVER_VERSION,
			conventionVersion: CONVENTION_VERSION,
			stagedAt: now.toISOString(),
			proposeTopic: true,
		});
	};

	const relativePath = topicRel(slug);
	const requestedContent = build(seedDocs, title, body);
	const root = await assertWriteAuthorized(req.aidbRoot ? resolve(req.aidbRoot) : resolveAidbRoot());
	const location = await bindStagedLocation(root, relativePath);
	const existing = await readFile(location.path).catch((error: unknown) => {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	});
	if (existing !== null) {
		const existingTopic = parseTopic(relativePath, existing.toString("utf8"), 0);
		if (existingTopic === null) {
			throw new WriteError("INVALID_FRONTMATTER", "existing staged topic manifest is malformed.");
		}
		seedDocs = [...new Set([...existingTopic.docs, ...seedDocs])];
		title = existingTopic.title;
		body = existingTopic.body;
	}
	const expected = existing === null ? null : rawDigest(existing);
	const content = existing === null ? requestedContent : build(seedDocs, title, body);
	return () => withCheckedStagedWrite(location, expected,
		({root}) => stageToInbox(relativePath, content, root, expected === null
			? {expectedStagedSha256: null}
			: {overwrite: true, expectedStagedSha256: expected}),
		(error) => auditLog({
			ts: now.toISOString(), tool: "aidb_propose_topic", source: req.source, requested: relativePath,
			resolved: null, sha256: null, outcome: "lock-release-failed", code: "IO_ERROR", error: String(error),
		}),
	);
}

export interface ProposedTopicResult extends StageResult {
	/** Lines about a published topic that the answer adds. */
	topicWarning?: string | undefined;
}

async function isLiveDocument(root: string, docRel: string): Promise<boolean> {
	return stat(join(root, docRel)).then((found) => found.isFile(), (error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
		throw error;
	});
}

/** Asked after something is live, so a failed lookup costs only its line. */
async function waitingProposalLine(root: string, slug: string): Promise<string | undefined> {
	const waiting = `_inbox/${topicRel(slug)}`;
	return isLiveDocument(root, waiting).then(
		(found) => found ? `A proposal for this topic still waits at ${waiting}.` : undefined,
		(error: NodeJS.ErrnoException) => `Could not check whether a proposal still waits at ${waiting} (${error.code}).`,
	);
}

/** What the topic file says after a failed write. Asked after the document is live, so it never throws. */
async function topicState(root: string, slug: string, docPath: string): Promise<string> {
	const rel = topicRel(slug);
	const unread = (code: string) => `Could not read topic "${slug}" to see whether the document is in it (${code}); check with aidb_topics before repeating.`;
	const rewrite = `It is not in topic "${slug}". Repeat with aidb_update of ${docPath}: mode "replace", content the document's current body without frontmatter, ` +
		`expected_sha256 from aidb_get, and topics ["${slug}"].`;
	return readFile(join(root, rel), "utf8").then(
		(text) => {
			const topic = parseTopic(rel, text, 0);
			if (topic === null) return unread("malformed");
			return topic.docs.includes(docPath) ? `Topic "${slug}" lists the document; check it with aidb_topics.` : rewrite;
		},
		(error: NodeJS.ErrnoException) => error.code === "ENOENT"
			? `It is not in topic "${slug}". Repeat with aidb_propose_topic: slug "${slug}", title "${titleFromSlug(slug)}", seed_docs ["${docPath}"].`
			: unread(error.code ?? "unknown"),
	);
}

/** The approval is switched off: the topic goes live with the seed documents that exist. */
async function publishProposal(
	req: ProposeTopicRequest, slug: string, title: string, seedDocs: string[], admission: DirectPublishAdmission,
): Promise<ProposedTopicResult> {
	const root = await assertWriteAuthorized(admission.root);
	const live: string[] = [];
	for (const doc of seedDocs) {
		if (await isLiveDocument(root, doc)) live.push(doc);
	}
	if (live.length === 0) {
		throw new WriteError("NOT_FOUND", "Name at least one live document in seed_docs, or write the document with create:true.");
	}
	const missing = seedDocs.filter((doc) => !live.includes(doc));
	const lines = missing.length === 0 ? [] : [`Left out, not found: ${missing.join(", ")}.`];
	const published = await publishTopic(root, slug, live, {
		seed: {title, body: req.description ?? ""}, admission, deadline: req.deadline,
		reportReleaseFailure: () => { lines.push("The topic write lock could not be released."); },
	});
	const waiting = await waitingProposalLine(root, slug);
	if (waiting !== undefined) lines.push(waiting);
	const {kind, ...saved} = published;
	if (kind !== "create") lines.push("The topic was there already; the documents were added, title and description were not used.");
	return {
		...saved, stagedRelativePath: topicRel(slug), promotesTo: topicRel(slug),
		...(lines.length === 0 ? {} : {topicWarning: lines.join("\n")}),
	};
}

/** Refuses a document write whose topic text holds a secret, before the document is live. */
export async function checkTopicText(root: string, docPath: string, topics: readonly string[], toMint: readonly string[]): Promise<void> {
	for (const slug of topics) {
		const seed = toMint.includes(slug) ? {title: titleFromSlug(slug), body: ""} : undefined;
		try {
			await planTopicWrite(root, slug, [docPath], seed, () => Promise.resolve(true));
		} catch (error) {
			// An unreadable or missing topic is reported after the document is live.
			if (!(error instanceof WriteError && error.code.startsWith("SECRET_"))) continue;
			const found = error.code === "SECRET_DETECTED" ? "holds secret-like text" : "could not be checked for secrets";
			throw Object.assign(new WriteError(error.code,
				`Nothing was written: topic "${slug}" ${found}. The document can be written without this topic.`), {cause: error});
		}
	}
}

/** Records why a topic was not written and words it for the live document's answer. */
async function topicFailureLine(
	root: string, slug: string, docPath: string, error: unknown, failed: (slug: string, code: WriteErrorCode, cause: string) => void,
): Promise<string> {
	const code = error instanceof WriteError ? error.code : "IO_ERROR";
	const cause = redactSecrets(error instanceof Error ? error.message : String(error)).text;
	failed(slug, code, cause);
	const reason = code === "DURABILITY_UNCONFIRMED" ? "The save is unconfirmed: it may have been published." :
		error instanceof WriteError ? `[${code}] ${cause}` : `[${code}]`;
	return `The document is live at ${docPath}. Topic "${slug}": ${reason} ${await topicState(root, slug, docPath)}`;
}

/** Publishes a live document's topics, after the document's lock is released. */
export async function publishDocumentTopics(
	root: string,
	docPath: string,
	topics: readonly string[],
	toMint: readonly string[],
	options: {
		admission: DirectPublishAdmission;
		deadline?: WriteDeadline | undefined;
		published: (slug: string, topic: PublishedTopic) => void;
		failed: (slug: string, code: WriteErrorCode, cause: string) => void;
	},
	warnings: string[],
): Promise<void> {
	for (const slug of new Set(topics)) {
		const minting = toMint.includes(slug);
		try {
			const topic = await publishTopic(root, slug, [docPath], {
				...(minting ? {seed: {title: titleFromSlug(slug), body: ""}} : {}),
				admission: options.admission,
				deadline: options.deadline,
				reportReleaseFailure: () => { warnings.push("A topic write lock could not be released."); },
			});
			// A topic that already listed the document was not written, so there is nothing to record.
			if (topic.kind !== "unchanged") options.published(slug, topic);
			if (!minting) continue;
			warnings.push(`Topic "${slug}" is live at ${topicRel(slug)}.`);
			const waiting = await waitingProposalLine(root, slug);
			if (waiting !== undefined) warnings.push(waiting);
		} catch (error) {
			warnings.push(await topicFailureLine(root, slug, docPath, error, options.failed));
		}
	}
}

async function performProposeTopic(req: ProposeTopicRequest, now: Date): Promise<ProposedTopicResult> {
	const slug = req.slug.trim();
	if (!isValidSlug(slug)) {
		throw new WriteError(
			"INVALID_TOPIC_SLUG",
			`"${req.slug}" is not a canonical topic slug (lowercase, digits, single dashes).`,
		);
	}
	const title = req.title.trim();
	if (title.length === 0) {
		throw new WriteError("INVALID_TOPIC_TITLE", "a proposed topic needs a non-empty title.");
	}

	// Proposing a slug that already exists LIVE is an assignment, not a proposal.
	// This is a stage-time courtesy only: `loadTopics` is TTL-cached, so the real
	// collision guard is the atomic create-only promote (Tauri writeTextNew).
	const loaded = await loadTopics(req.directPublish?.root ?? req.aidbRoot);
	const existing = loaded.topics;
	if (existing.some((topic) => topic.slug === slug)) {
		throw new WriteError(
			"TOPIC_EXISTS",
			`topic "${slug}" already exists: assign to it via the topics param instead of proposing it.`,
		);
	}
	const relevantCoverageFailures = loaded.coverageFailures.filter((failure) =>
		isTopicCoverageFailureForSlug(failure, loaded.root, slug),
	);
	if (relevantCoverageFailures.length > 0) {
		throw new WriteError(
			"CORPUS_INCOMPLETE",
			`cannot check whether topic "${slug}" exists because topic coverage is incomplete:\n${formatCorpusCoverageFailures(relevantCoverageFailures, loaded.root)}`,
		);
	}

	// Seed docs must be canonical live doc-tree paths. sanitizeRelativePath
	// rejects `_inbox/` and `_topics/`, so a dangling `_inbox/...` ref can never
	// be stored in the manifest (the exact rot the original friction report hit).
	const seedDocs = [...new Set((req.seedDocs ?? []).map((path) => sanitizeRelativePath(path)))];

	if (req.directPublish !== undefined) {
		const admission = req.directPublish;
		return runInboxPromotion(() => publishProposal(req, slug, title, seedDocs, admission));
	}

	const stage = await prepareTopicManifest(slug, title, seedDocs, [], req.description ?? "", req, now);
	const staged = await runInboxPromotion(stage);
	return req.approvalReason === undefined ? staged : {...staged, topicWarning: approvalWaitLine(req.approvalReason)};
}

export async function aidbProposeTopic(req: ProposeTopicRequest): Promise<ProposedTopicResult> {
	const now = req.now ? req.now() : new Date();
	// Audit EVERY outcome to stderr, like aidb_write/aidb_update: the propose
	// path also stages into _inbox and must leave the same durable trail (design
	// §8.2 #4 / Codex).
	try {
		const result = await performProposeTopic(req, now);
		auditLog({
			ts: now.toISOString(),
			tool: "aidb_propose_topic",
			source: req.source,
			requested: topicRel(req.slug.trim()),
			resolved: result.absolutePath,
			sha256: result.contentSha256,
			...(req.directPublish === undefined ? {outcome: "created"}
				: {publicationMode: "direct" as const, bytesWritten: result.bytesWritten, outcome: "published"}),
		});
		return result;
	} catch (e) {
		const unconfirmed = req.directPublish !== undefined && e instanceof WriteError && e.code === "DURABILITY_UNCONFIRMED";
		auditLog({
			ts: now.toISOString(),
			tool: "aidb_propose_topic",
			source: req.source,
			requested: topicRel(req.slug.trim()),
			resolved: null,
			sha256: null,
			outcome: unconfirmed ? "published-unconfirmed" : "rejected",
			code: e instanceof WriteError ? e.code : "IO_ERROR",
			error: e instanceof Error ? e.message : String(e),
		});
		if (unconfirmed) throw new WriteError("LIVE_DURABILITY_UNCONFIRMED", "The topic may have been published");
		throw e;
	}
}

/**
 * The `create:true` path shared by aidb_write / aidb_update, split into two
 * phases so a doc-write failure never orphans a topic proposal (Sonnet 5):
 *
 *   1. `resolveProposedTopicSlugs`: NO filesystem writes. Partition known vs
 *      unknown slugs and validate every unknown slug's form. The caller stamps
 *      the returned `slugs` as the doc's `inbox_topics`.
 *   2. `mintProposedTopics`: called AFTER the doc is staged. Mints each unknown
 *      slug as a proposed topic seeded with the doc (idempotent + accumulating
 *      via prepareTopicManifest's seed union).
 *
 * Membership survives either promote order: the doc carries `inbox_topics` and
 * the topic manifest accumulates every proposing doc's live path.
 */
export async function resolveProposedTopicSlugs(
	slugs: string[],
	req: {aidbRoot?: string | undefined},
): Promise<{slugs: string[]; toMint: string[]}> {
	const deduped = [...new Set(slugs)];
	if (deduped.length === 0) return {slugs: [], toMint: []};
	const loaded = await loadTopics(req.aidbRoot);
	const existing = loaded.topics;
	const known = new Set(existing.map((topic) => topic.slug));
	const toMint = deduped.filter((slug) => !known.has(slug));
	for (const slug of toMint) {
		if (!isValidSlug(slug)) {
			throw new WriteError(
				"INVALID_TOPIC_SLUG",
				`cannot mint "${slug}": a new topic slug must be lowercase kebab (letters, digits, single dashes).`,
			);
		}
	}
	const relevantCoverageFailures = loaded.coverageFailures.filter((failure) =>
		toMint.some((mintSlug) => isTopicCoverageFailureForSlug(failure, loaded.root, mintSlug)),
	);
	if (relevantCoverageFailures.length > 0) {
		throw new WriteError(
			"CORPUS_INCOMPLETE",
			`cannot resolve topic slugs because topic coverage is incomplete:\n${formatCorpusCoverageFailures(relevantCoverageFailures, loaded.root)}`,
		);
	}
	return {slugs: deduped, toMint};
}

export async function mintProposedTopics(
	toMint: string[],
	seedDocLivePath: string,
	req: {source: string; aidbRoot?: string | undefined},
	now: Date,
): Promise<string[]> {
	const warnings: string[] = [];
	// Callers already hold the queue turn for the document write.
	for (const slug of toMint) {
		try {
			const stage = await prepareTopicManifest(slug, titleFromSlug(slug), [seedDocLivePath], [], "", req, now);
			await stage();
		} catch (error) {
			const detail = error instanceof WriteError ? `[${error.code}] ` : "";
			warnings.push(`${detail}The document was staged. Check topic "${slug}" and retry its proposal with "${seedDocLivePath}" as a seed.`);
		}
	}
	return warnings;
}
