/*
 * Provides topic guidance for successful, topicless staged writes and updates.
 *
 * The staging result is authoritative; this module reads it only after staging,
 * and any corpus or embedding failure triggers an explicit warning.
 */
import {readFile} from "node:fs/promises";
import {isValidSlug, splitFrontmatter, type ParsedTopic} from "@cairn/core";
import {resolveAidbRoot} from "./aidb-root.ts";
import {isCorpusLoadFailure, isTopicCoverageFailure, loadCorpus, loadTopics, type Corpus, type CorpusCoverageFailure} from "./corpus.ts";
import {formatCorpusCoverageFailures, sanitizeFilesystemRefusalMessage} from "./errors.ts";
import {withTimeout} from "./embed.ts";
import {getVecIndex} from "./hybrid.ts";
import {suggestLabelsForContent, type SuggestedLabel} from "./labels.ts";
import type {StageResult} from "./stage.ts";

const TOPIC_WARNING_TIMEOUT_MS = 5_000;

export interface TopicWarningOptions {
	stage: Pick<StageResult, "absolutePath" | "stagedRelativePath" | "promotesTo">;
	aidbRoot?: string;
}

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

function formatRankedSuggestions(
	suggestions: SuggestedLabel[] | null,
	assignable: ReadonlySet<string>,
	titles: ReadonlyMap<string, string>,
	failure: string | null,
): string {
	if (failure !== null) return `Ranked topic suggestions: unavailable. ${failure}`;
	if (suggestions === null) return "Ranked topic suggestions: unavailable. The suggestion result was empty, so no ranking was claimed.";
	const topicSuggestions = suggestions.filter(
		(suggestion) => suggestion.kind === "topic" && assignable.has(suggestion.value),
	);
	if (topicSuggestions.length === 0) return "Ranked topic suggestions: none met the support and confidence gates.";
	const lines = topicSuggestions.map((suggestion) => {
		const exemplars = suggestion.exemplars.slice(0, 2).map((path) => `\`${path}\``).join(", ") || "(none recorded)";
		const title = titles.get(suggestion.value) ?? "untitled";
		return `- \`${suggestion.value}\` | ${title} | confidence ${suggestion.confidence.toFixed(3)} | support ${suggestion.support} | exemplars: ${exemplars}`;
	});
	return `Ranked topic suggestions:\n${lines.join("\n")}`;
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
	suggestions: SuggestedLabel[] | null,
	suggestionFailure: string | null,
): string {
	const assignable = new Set((topics ?? []).map((topic) => topic.slug));
	const titles = new Map((topics ?? []).map((topic) => [topic.slug, topic.title]));
	return [
		"WARNING: This document was staged with NO topics. Topiclessness is a gap, not a default.",
		formatRankedSuggestions(suggestions, assignable, titles, suggestionFailure),
		formatRoster(topics, rosterFailure),
		"Membership is many-to-many. Assign EVERY topic this document belongs to, not only the single best one. If none of the existing topics fit, mint a new one with `create: true` on the write, or call `aidb_propose_topic` with a title and description.",
		formatFollowUp(stagedRelativePath),
	].join("\n\n");
}

async function loadRosterFallback(aidbRoot: string | undefined): Promise<{topics: ParsedTopic[] | null; failure: string | null}> {
	try {
		const corpus = await loadCorpus(aidbRoot === undefined ? {} : {aidbRoot});
		const corpusLoadFailures = corpus.coverageFailures.filter((failure) => isCorpusLoadFailure(failure, corpus.root));
		if (corpusLoadFailures.length > 0) {
			return {topics: null, failure: describeCorpusLoadFailure(corpusLoadFailures, corpus.root)};
		}
		const rosterFailure = corpus.coverageFailures.length > 0 ? describeCoverageFailures(corpus.coverageFailures, corpus.root) : null;
		return {topics: assignableTopics(corpus.topics), failure: rosterFailure};
	} catch (error) {
		return {topics: null, failure: describeError(error)};
	}
}

function formatFailureWarning(stagedRelativePath: string, error: unknown): string {
	const description = describeError(error);
	const timedOut = description.includes("topic warning timed out");
	const period = description.endsWith(".") ? "" : ".";
	return [
		timedOut
			? "WARNING: This document was staged with NO topics, but topic guidance timed out."
			: "WARNING: This document was staged with NO topics, but topic guidance could not be completed.",
		`Staged document: \`${stagedRelativePath}\`.`,
		`Topic suggestions and the roster are unavailable because ${description}${period} Use the staged path with aidb_update to assign topics after staging completes.`,
	].join("\n\n");
}

interface TopicSuggestionResult {
	suggestions: SuggestedLabel[] | null;
	failure: string | null;
}

async function computeTopicSuggestions(corpus: Corpus, content: string): Promise<TopicSuggestionResult> {
	const suggestionCoverageFailures = corpus.coverageFailures.filter(
		(failure) => !isTopicCoverageFailure(failure, corpus.root),
	);
	if (suggestionCoverageFailures.length > 0) {
		return {
			suggestions: null,
			failure: `Topic suggestions are unavailable because ${describeCoverageFailures(suggestionCoverageFailures, corpus.root)}`,
		};
	}

	const index = await withTimeout(getVecIndex(corpus), TOPIC_WARNING_TIMEOUT_MS, "topic suggestion index");
	if (index === null) {
		return {
			suggestions: null,
			failure: "Topic suggestions are unavailable because the embedder or dense index did not load.",
		};
	}

	const computed = await withTimeout(
		suggestLabelsForContent(corpus, index, content),
		TOPIC_WARNING_TIMEOUT_MS,
		"topic suggestion computation",
	);
	if (computed === null) {
		return {
			suggestions: null,
			failure: "Topic suggestions are unavailable because the embedder did not produce a passage vector.",
		};
	}
	return {suggestions: computed, failure: null};
}

type Roster = Readonly<{topics: ParsedTopic[]; failure: string | null}>;

/** Returns null if the staged result already has topic assignments. */
async function computeTopicWarningForStage(options: TopicWarningOptions, onRoster: (roster: Roster) => void): Promise<string | null> {
	let stagedContent: string;
	try {
		stagedContent = await readFile(options.stage.absolutePath, "utf8");
	} catch (error) {
		const fallback = await loadRosterFallback(options.aidbRoot);
		return formatWarning(
			options.stage.stagedRelativePath,
			fallback.topics,
			fallback.failure,
			null,
			`Topic suggestions are unavailable because the staged document could not be inspected: ${formatStagedReadFailure(options, error)}`,
		);
	}

	if (readAssignedTopics(stagedContent).length > 0) return null;

	let topics: ParsedTopic[] | null = null;
	let rosterFailure: string | null = null;
	let suggestions: SuggestedLabel[] | null = null;
	let suggestionFailure: string | null;
	try {
		// Read apart from the corpus, so the list is at hand if the index or model outlasts the limit.
		const listed = await loadTopics(options.aidbRoot);
		if (manifestTopicsForDocument(listed.topics, options.stage.promotesTo).length > 0) return null;
		if (listed.topics.length > 0) {
			onRoster({topics: assignableTopics(listed.topics),
				failure: listed.coverageFailures.length > 0 ? describeCoverageFailures(listed.coverageFailures, listed.root) : null});
		}
		const corpus = await loadCorpus(options.aidbRoot === undefined ? {} : {aidbRoot: options.aidbRoot});
		if (manifestTopicsForDocument(corpus.topics, options.stage.promotesTo).length > 0) return null;
		const corpusLoadFailures = corpus.coverageFailures.filter((failure) => isCorpusLoadFailure(failure, corpus.root));
		if (corpusLoadFailures.length > 0) {
			rosterFailure = describeCorpusLoadFailure(corpusLoadFailures, corpus.root);
			suggestionFailure = `Topic suggestions are unavailable because ${rosterFailure}`;
		} else {
			topics = assignableTopics(corpus.topics);
			if (corpus.coverageFailures.length > 0) {
				rosterFailure = describeCoverageFailures(corpus.coverageFailures, corpus.root);
			}
			const suggestionResult = await computeTopicSuggestions(corpus, stagedContent);
			suggestions = suggestionResult.suggestions;
			suggestionFailure = suggestionResult.failure;
		}
	} catch (error) {
		const description = describeError(error);
		const period = description.endsWith(".") ? "" : ".";
		suggestionFailure = `Topic suggestions are unavailable because ${description}${period}`;
		if (topics === null) {
			const fallback = await loadRosterFallback(options.aidbRoot);
			topics = fallback.topics;
			rosterFailure = fallback.failure;
		}
	}

	return formatWarning(options.stage.stagedRelativePath, topics, rosterFailure, suggestions, suggestionFailure);
}

/** Ensures post-stage guidance never strands a successful write behind a stalled read. */
export async function topicWarningForStage(options: TopicWarningOptions): Promise<string | null> {
	let roster: Roster | undefined;
	try {
		return await withTimeout(
			computeTopicWarningForStage(options, (listed) => { roster = listed; }),
			TOPIC_WARNING_TIMEOUT_MS,
			"topic warning",
		);
	} catch (error) {
		if (roster !== undefined) {
			return formatWarning(options.stage.stagedRelativePath, roster.topics, roster.failure, null,
				`Topic suggestions were not ready in time (${describeError(error)}).`);
		}
		return formatFailureWarning(options.stage.stagedRelativePath, error);
	}
}

export function prependTopicWarning(warning: string | undefined, successText: string): string {
	return warning === undefined ? successText : `${warning}\n\n${successText}`;
}
