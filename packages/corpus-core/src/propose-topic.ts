/*
 * @cairn/mcp: propose a NEW topic (CAI-302).
 *
 * CAI-294 let an agent assign a doc to a topic that already exists but stopped
 * there: creating a topic over MCP was out of scope, so an agent with no fitting
 * topic had to leave the MCP and hand-edit `_topics/` YAML: the exact operation
 * the conventions forbid. This is the one sanctioned path past the generic
 * `_topics/` write refusal (sanitize.ts / update.ts): it stages a
 * `_topics/<slug>.md` manifest into `_inbox/` marked `inbox_op: create-topic`,
 * so the human-reviewed promote step (Tauri) mints the topic: nothing goes live
 * unreviewed.
 *
 * The manifest is built by @cairn/core's topic writer (never hand-rolled YAML)
 * and validated by `parseTopic`, NOT `validateDocConvention`: a topic manifest
 * is not a doc kind, and a slug ending in a recognized doc suffix would
 * misclassify under the filename-suffix taxonomy.
 */
import {readFile} from "node:fs/promises";
import {resolve} from "node:path";
import {isValidSlug, parseTopic, serializeTopicFile} from "@cairn/core";
import {resolveAidbRoot} from "./aidb-root.ts";
import {assertWriteAuthorized} from "./corpus-write-guard.ts";
import {isTopicCoverageFailureForSlug, loadTopics} from "./corpus.ts";
import {formatCorpusCoverageFailures, WriteError} from "./errors.ts";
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

async function performProposeTopic(req: ProposeTopicRequest, now: Date): Promise<StageResult> {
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
	const loaded = await loadTopics(req.aidbRoot);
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

	const stage = await prepareTopicManifest(slug, title, seedDocs, [], req.description ?? "", req, now);
	return runInboxPromotion(stage);
}

export async function aidbProposeTopic(req: ProposeTopicRequest): Promise<StageResult> {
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
			requested: `_topics/${req.slug}.md`,
			resolved: result.absolutePath,
			sha256: result.contentSha256,
			outcome: "created",
		});
		return result;
	} catch (e) {
		auditLog({
			ts: now.toISOString(),
			tool: "aidb_propose_topic",
			source: req.source,
			requested: `_topics/${req.slug}.md`,
			resolved: null,
			sha256: null,
			outcome: "rejected",
			code: e instanceof WriteError ? e.code : "IO_ERROR",
			error: e instanceof Error ? e.message : String(e),
		});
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
