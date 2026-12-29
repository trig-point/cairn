/*
 * Provides topic guidance for successful, topicless staged writes and updates.
 *
 * The staging result is authoritative; this module reads only the staged file and
 * `_topics/` manifests so the writer never loads the corpus or the search model.
 */
import {readFile} from "node:fs/promises";
import {isValidSlug, splitFrontmatter, type ParsedTopic} from "@cairn/core";
import {z} from "zod";
import {resolveAidbRoot} from "./aidb-root.ts";
import {isCorpusLoadFailure, loadTopics, type CorpusCoverageFailure} from "./corpus.ts";
import {formatCorpusCoverageFailures, sanitizeFilesystemRefusalMessage} from "./errors.ts";
import type {StageResult} from "./stage.ts";

/** Maximum time the agent server waits for post-write topic suggestions from the warm reader. */
export const TOPIC_WARNING_TIMEOUT_MS = 5_000;

/** Fixed line emitted by the writer; the agent server replaces only this exact line when the reader answers. */
export const PENDING_TOPIC_SUGGESTIONS_LINE = "Ranked topic suggestions: not available for this write.";

export interface TopicWarningOptions {
	stage: Pick<StageResult, "absolutePath" | "stagedRelativePath" | "promotesTo">;
	aidbRoot?: string;
}

const readerTopicSuggestionSchema = z.strictObject({
	slug: z.string().min(1),
	title: z.string(),
	confidence: z.number().finite(),
	support: z.number().int().nonnegative(),
	exemplars: z.array(z.string()),
});

const readerTopicSuggestionsReplySchema = z.discriminatedUnion("status", [
	z.strictObject({
		status: z.literal("ok"),
		suggestions: z.array(readerTopicSuggestionSchema),
	}),
	z.strictObject({
		status: z.literal("loading"),
		reason: z.string(),
	}),
	z.strictObject({
		status: z.literal("unavailable"),
		reason: z.string(),
	}),
]);

function describeError(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	return sanitizeFilesystemRefusalMessage(message.replace(/\s+/g, " ").trim());
}

function describeStagedReadFailure(error: unknown): string {
	if (typeof error === "object" && error !== null) {
		const errorRecord = error as Record<string, unknown>;
		const code = typeof errorRecord.code === "string" ? errorRecord.code : undefined;
		const syscall = typeof errorRecord.syscall === "string" ? errorRecord.syscall : undefined;
		if (code !== undefined) return syscall === undefined ? code : `${code}: ${syscall}`;
	}
	return "an unclassified filesystem error";
}

function formatStagedReadFailure(options: TopicWarningOptions, error: unknown): string {
	const root = options.aidbRoot ?? resolveAidbRoot();
	return formatCorpusCoverageFailures([
		{path: options.stage.absolutePath, operation: "readFile", reason: describeStagedReadFailure(error)},
	], root);
}

function readAssignedTopics(content: string): string[] {
	const {frontmatter} = splitFrontmatter(content);
	if (frontmatter === null) return [];
	const line = frontmatter
		.split(/\r?\n/)
		.find((candidate) => candidate.split(":")[0]?.trim() === "inbox_topics");
	if (!line) return [];
	return line
		.slice(line.indexOf(":") + 1)
		.split(",")
		.map((topicSlug) => topicSlug.trim())
		.filter((topicSlug) => topicSlug.length > 0);
}

function assignableTopics(topics: readonly ParsedTopic[]): ParsedTopic[] {
	return topics
		.filter((topic) => isValidSlug(topic.slug))
		.sort((left, right) => left.slug.localeCompare(right.slug));
}

function describeCoverageFailures(failures: readonly CorpusCoverageFailure[], root: string): string {
	const count = failures.length;
	return `the corpus had incomplete coverage (${count} failure${count === 1 ? "" : "s"}); the topic roster may be partial.\nCoverage failures:\n${formatCorpusCoverageFailures(failures, root)}`;
}

function describeCorpusLoadFailure(failures: readonly CorpusCoverageFailure[], root: string): string {
	return `the corpus could not be loaded.\nCoverage failures:\n${formatCorpusCoverageFailures(failures, root)}`;
}

function manifestTopicsForDocument(topics: readonly ParsedTopic[], relativePath: string): string[] {
	return topics
		.filter((topic) => topic.docs.some((documentPath) => documentPath.replace(/^\/+/, "") === relativePath))
		.map((topic) => topic.slug);
}

function formatRoster(topics: ParsedTopic[] | null, failure: string | null): string {
	if (topics === null) {
		return `Full assignable topic roster: unavailable because it could not be loaded${failure ? ` (${failure})` : "."}`;
	}
	const header = failure === null ? "Full assignable topic roster:" : `Full assignable topic roster (partial): ${failure}`;
	if (topics.length === 0) return `${header}\nNo existing topics are available to assign.`;
	const lines = topics.map(
		(topic) => `- \`${topic.slug}\` | ${topic.title} | ${topic.docs.length} doc${topic.docs.length === 1 ? "" : "s"}`,
	);
	return `${header}\n${lines.join("\n")}`;
}

function formatFollowUp(stagedRelativePath: string): string {
	return [
		"Exact follow-up call:",
		"```",
		"aidb_update({",
		`  relative_path: ${JSON.stringify(stagedRelativePath)},`,
		'  mode: "replace",',
		'  content: "<the document body to keep>",',
		'  topics: ["<chosen-topic-slug>", "<another-topic-slug>"]',
		"})",
		"```",
		"The `_inbox/`-prefixed path edits the already-staged document in place, which is the intended follow-up here.",
	].join("\n");
}

function formatWarning(
	stagedRelativePath: string,
	topics: ParsedTopic[] | null,
	rosterFailure: string | null,
	suggestionsBlock: string,
): string {
	return [
		"WARNING: This document was staged with NO topics. Topiclessness is a gap, not a default.",
		suggestionsBlock,
		formatRoster(topics, rosterFailure),
		"Membership is many-to-many. Assign EVERY topic this document belongs to, not only the single best one. If none of the existing topics fit, mint a new one with `create: true` on the write, or call `aidb_propose_topic` with a title and description.",
		formatFollowUp(stagedRelativePath),
	].join("\n\n");
}

async function loadTopicRoster(aidbRoot: string | undefined): Promise<{topics: ParsedTopic[] | null; failure: string | null}> {
	try {
		const listed = await loadTopics(aidbRoot);
		const corpusLoadFailures = listed.coverageFailures.filter((failure) => isCorpusLoadFailure(failure, listed.root));
		if (corpusLoadFailures.length > 0) {
			return {topics: null, failure: describeCorpusLoadFailure(corpusLoadFailures, listed.root)};
		}
		const rosterFailure = listed.coverageFailures.length > 0
			? describeCoverageFailures(listed.coverageFailures, listed.root)
			: null;
		return {topics: assignableTopics(listed.topics), failure: rosterFailure};
	} catch (error) {
		return {topics: null, failure: describeError(error)};
	}
}

const TOPIC_ROSTER_TIMED_OUT = Symbol("topic-roster-timed-out");

/** Caps staged-file and topic-list reads locally without importing embed.ts. */
function raceTopicReadTimeout<Value>(pending: Promise<Value>, limitMs: number): Promise<Value | typeof TOPIC_ROSTER_TIMED_OUT> {
	return new Promise<Value | typeof TOPIC_ROSTER_TIMED_OUT>((resolve, reject) => {
		let settled = false;
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			resolve(TOPIC_ROSTER_TIMED_OUT);
		}, limitMs);
		(timer as {unref?: () => void}).unref?.();
		pending.then(
			(value) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolve(value);
			},
			(error: unknown) => {
				if (settled) {
					console.error(`[cairn-mcp] late topic roster read failed: ${describeError(error)}`);
					return;
				}
				settled = true;
				clearTimeout(timer);
				reject(error instanceof Error ? error : new Error(String(error)));
			},
		);
	});
}

async function computeTopicWarningForStage(options: TopicWarningOptions): Promise<string | null> {
	let stagedContent: string;
	try {
		stagedContent = await readFile(options.stage.absolutePath, "utf8");
	} catch (error) {
		const fallback = await loadTopicRoster(options.aidbRoot);
		return formatWarning(
			options.stage.stagedRelativePath,
			fallback.topics,
			fallback.failure,
			`Ranked topic suggestions: unavailable. Topic suggestions are unavailable because the staged document could not be inspected: ${formatStagedReadFailure(options, error)}`,
		);
	}

	if (readAssignedTopics(stagedContent).length > 0) return null;

	const roster = await loadTopicRoster(options.aidbRoot);
	if (roster.topics !== null && manifestTopicsForDocument(roster.topics, options.stage.promotesTo).length > 0) {
		return null;
	}

	return formatWarning(
		options.stage.stagedRelativePath,
		roster.topics,
		roster.failure,
		PENDING_TOPIC_SUGGESTIONS_LINE,
	);
}

/** Returns null if the staged result already has topic assignments or manifest membership. */
export async function topicWarningForStage(options: TopicWarningOptions): Promise<string | null> {
	const outcome = await raceTopicReadTimeout(computeTopicWarningForStage(options), TOPIC_WARNING_TIMEOUT_MS);
	if (outcome === TOPIC_ROSTER_TIMED_OUT) {
		return formatWarning(
			options.stage.stagedRelativePath,
			null,
			"the topic list was not ready in time",
			PENDING_TOPIC_SUGGESTIONS_LINE,
		);
	}
	return outcome;
}

/** True only when the warning carries the exact placeholder line awaiting reader suggestions. */
export function hasPendingTopicSuggestions(warning: string | undefined): boolean {
	return warning !== undefined && warning.split("\n").includes(PENDING_TOPIC_SUGGESTIONS_LINE);
}

/** Replaces the placeholder line with parsed reader suggestions, or leaves the warning unchanged. */
export function applyReaderTopicSuggestions(warning: string, replyText: string): string {
	let parsedJson: unknown;
	try {
		parsedJson = JSON.parse(replyText);
	} catch (error) {
		console.error(`[cairn-mcp] unreadable topic suggestions reply: ${error instanceof Error ? error.name : "invalid JSON"}`);
		return warning;
	}
	const parsed = readerTopicSuggestionsReplySchema.safeParse(parsedJson);
	if (!parsed.success) return warning;

	let replacement: string;
	if (parsed.data.status === "loading") {
		replacement = "Ranked topic suggestions: unavailable (still loading).";
	} else if (parsed.data.status === "unavailable") {
		const safeReason = sanitizeFilesystemRefusalMessage(parsed.data.reason.replace(/\s+/g, " ").trim());
		replacement = safeReason.length > 0
			? `Ranked topic suggestions: unavailable. ${safeReason}`
			: "Ranked topic suggestions: unavailable.";
	} else if (parsed.data.suggestions.length === 0) {
		replacement = "Ranked topic suggestions: none met the support and confidence gates.";
	} else {
		const lines = parsed.data.suggestions.map((suggestion) => {
			const exemplars = suggestion.exemplars.slice(0, 2).map((path) => `\`${path}\``).join(", ") || "(none recorded)";
			const title = suggestion.title.length > 0 ? suggestion.title : "untitled";
			return `- \`${suggestion.slug}\` | ${title} | confidence ${suggestion.confidence.toFixed(3)} | support ${suggestion.support} | exemplars: ${exemplars}`;
		});
		replacement = `Ranked topic suggestions:\n${lines.join("\n")}`;
	}

	return warning
		.split("\n")
		.map((line) => (line === PENDING_TOPIC_SUGGESTIONS_LINE ? replacement : line))
		.join("\n");
}

export function prependTopicWarning(warning: string | undefined, successText: string): string {
	return warning === undefined ? successText : `${warning}\n\n${successText}`;
}
