import {isValidSlug, nearestSlugs, type ParsedTopic} from "@cairn/core";
import {isCorpusLoadFailure, loadCorpus, type Corpus, type CorpusOptions} from "./corpus.ts";
import {formatCorpusCoverageFailures, sanitizeFilesystemRefusalMessage} from "./errors.ts";
import {isKnowledgePath} from "./inbox/knowledge-path.ts";
import {formatProvenanceHeader, formatProvenanceLine, readProvenance, type DocProvenance} from "./read-provenance.ts";

const MAX_TOPIC_MEMBER_DOCS = 50;
const MAX_TOPIC_DESCRIPTION_CHARS = 120;

export interface FormatTopicsOptions {
	slug?: string;
	corpus?: CorpusOptions;
}

interface TopicMember {
	path: string;
	mtimeMs: number | null;
	manifestIndex: number;
}

export async function formatTopics(options: FormatTopicsOptions = {}): Promise<string> {
	let corpus: Corpus;
	try {
		corpus = await loadCorpus({...options.corpus, forceFresh: true});
	} catch (error) {
		return formatTopicsLoadFailure(error);
	}
	if (corpus.coverageFailures.some((failure) => isCorpusLoadFailure(failure, corpus.root))) {
		return formatTopicsUnavailable(corpus);
	}

	const topics = corpus.topics.filter((topic) => isValidSlug(topic.slug)).sort(compareTopics);
	let rendered: string;
	if (options.slug === undefined) {
		rendered = formatTopicRoster(topics, corpus);
	} else {
		const requestedSlug = options.slug.trim();
		const topic = topics.find((candidateTopic) => candidateTopic.slug === requestedSlug);
		rendered = topic === undefined ? formatMissingTopic(requestedSlug, topics) : formatTopicInspection(topic, corpus);
	}

	return corpus.coverageFailures.length === 0 ? rendered : formatTopicsPartial(rendered, corpus);
}

function compareTopics(leftTopic: ParsedTopic, rightTopic: ParsedTopic): number {
	return leftTopic.slug < rightTopic.slug ? -1 : leftTopic.slug > rightTopic.slug ? 1 : 0;
}

function topicProvenance(topic: ParsedTopic, corpus: Corpus): DocProvenance {
	for (const [manifestPath, manifest] of corpus.topicManifests ?? []) {
		if (manifest.topic === topic) {
			return readProvenance(manifestPath.slice(corpus.root.length).replace(/^\/+/, ""), manifest.content, {classifyHandoff: false});
		}
	}
	throw new Error(`Raw topic manifest unavailable: ${topic.slug}`);
}

function formatTopicRoster(topics: ParsedTopic[], corpus: Corpus): string {
	if (topics.length === 0) return "No topics exist yet (empty _topics/).";

	const lines = topics.map((topic) => {
		const description = firstNonEmptyBodyLine(topic.body);
		const descriptionSuffix = description === undefined ? "" : ` | ${description}`;
		return `${topic.slug}: ${topic.title} (${formatDocCount(topicMemberPaths(topic, corpus.root).length)})${descriptionSuffix}\n    ${formatProvenanceLine(topicProvenance(topic, corpus))}`;
	});
	return `${topics.length} topic(s):\n\n${lines.join("\n")}`;
}

function formatMissingTopic(requestedSlug: string, topics: ParsedTopic[]): string {
	const candidates = topics.map((topic) => ({slug: topic.slug, title: topic.title}));
	const nearest = nearestSlugs(requestedSlug, candidates);
	if (nearest.length > 0) {
		return `No topic found for "${requestedSlug}". Did you mean: ${nearest.join(", ")}?`;
	}
	const available = topics.map((topic) => topic.slug).join(", ");
	return `No topic found for "${requestedSlug}". Available canonical topics: ${available || "(none)"}.`;
}

function formatTopicsUnavailable(corpus: Corpus): string {
	const failures = formatCorpusCoverageFailures(corpus.coverageFailures, corpus.root);
	return `Topic lookup UNAVAILABLE: corpus could not be loaded, so topic presence and membership could not be determined.\n\nCorpus coverage incomplete:\n${failures}`;
}

function formatTopicsLoadFailure(error: unknown): string {
	const reason = error instanceof Error ? error.message : String(error);
	return `Topic lookup UNAVAILABLE: corpus could not be loaded: ${sanitizeFilesystemRefusalMessage(reason.replace(/\s+/g, " ").trim())}`;
}

function formatTopicsPartial(rendered: string, corpus: Corpus): string {
	const failureLines = formatCorpusCoverageFailures(corpus.coverageFailures, corpus.root);
	return `Topic lookup PARTIAL: coverage is incomplete, so the topic roster may be incomplete.\n\n${rendered}\n\nCorpus coverage incomplete:\n${failureLines}`;
}

function formatTopicInspection(topic: ParsedTopic, corpus: Corpus): string {
	const members = topicMemberPaths(topic, corpus.root).map((path, manifestIndex): TopicMember => {
		const matchingDoc = corpus.docs.find((doc) => doc.path === path);
		return {path, mtimeMs: matchingDoc?.mtimeMs ?? null, manifestIndex};
	});
	if (members.some((member) => member.mtimeMs === null)) return formatTopicInspectionUnavailable(topic, members, corpus);

	members.sort(compareTopicMembers);

	const visibleMembers = members.slice(0, MAX_TOPIC_MEMBER_DOCS);
	const omittedCount = members.length - visibleMembers.length;
	const memberHeader = formatMemberHeader(members.length, visibleMembers.length, omittedCount);
	const memberLines = visibleMembers.length > 0 ? visibleMembers.map((member) => member.path).join("\n") : "(none)";

	return [
		`Topic: ${topic.slug}`,
		`Title: ${topic.title}`,
		...formatProvenanceHeader(topicProvenance(topic, corpus)),
		"Manifest prose:",
		topic.body.trim() || "(empty)",
		"",
		memberHeader,
		memberLines,
		"",
		`Tickets (${topic.tickets.length}):`,
		topic.tickets.length > 0 ? topic.tickets.join("\n") : "(none)",
	].join("\n");
}

function formatTopicInspectionUnavailable(topic: ParsedTopic, members: TopicMember[], corpus: Corpus): string {
	const memberLines = members.length > 0 ? members.map((member) => member.path).join("\n") : "(none)";
	return [
		`Topic: ${topic.slug}`,
		`Title: ${topic.title}`,
		...formatProvenanceHeader(topicProvenance(topic, corpus)),
		"Topic inspection UNAVAILABLE: member modification times are incomplete; newest-first ordering and truncation were not applied.",
		"Manifest prose:",
		topic.body.trim() || "(empty)",
		"",
		`Member docs (${members.length}; modification times incomplete; manifest order):`,
		memberLines,
		"",
		`Tickets (${topic.tickets.length}):`,
		topic.tickets.length > 0 ? topic.tickets.join("\n") : "(none)",
	].join("\n");
}

function topicMemberPaths(topic: ParsedTopic, root: string): string[] {
	return topic.docs.map((path) => normalizeMemberPath(path, root)).filter((path) => !isKnowledgePath(path));
}

function normalizeMemberPath(rawPath: string, root: string): string {
	const normalizedPath = rawPath.trim().replace(/^\/+/, "");
	const normalizedRoot = root.replace(/^\/+|\/+$/g, "");
	const absoluteRootPrefix = `${normalizedRoot}/`;
	return normalizedPath.startsWith(absoluteRootPrefix) ? normalizedPath.slice(absoluteRootPrefix.length) : normalizedPath;
}

function compareTopicMembers(leftMember: TopicMember, rightMember: TopicMember): number {
	if (leftMember.mtimeMs !== null && rightMember.mtimeMs !== null && leftMember.mtimeMs !== rightMember.mtimeMs) {
		return rightMember.mtimeMs - leftMember.mtimeMs;
	}
	if (leftMember.mtimeMs === null && rightMember.mtimeMs !== null) return 1;
	if (leftMember.mtimeMs !== null && rightMember.mtimeMs === null) return -1;
	return leftMember.manifestIndex - rightMember.manifestIndex;
}

function formatMemberHeader(totalCount: number, visibleCount: number, omittedCount: number): string {
	if (totalCount === 0) return "Member docs (0; topic exists with zero members):";
	if (omittedCount > 0) {
		return `Member docs (${visibleCount} of ${totalCount}; capped at ${MAX_TOPIC_MEMBER_DOCS}, ${omittedCount} omitted; newest modified first):`;
	}
	return `Member docs (${totalCount}; newest modified first):`;
}

function formatDocCount(count: number): string {
	return `${count} doc${count === 1 ? "" : "s"}`;
}

function firstNonEmptyBodyLine(body: string): string | undefined {
	for (const rawLine of body.split(/\r?\n/)) {
		const line = rawLine.trim().replace(/\s+/g, " ");
		if (line.length === 0) continue;
		return trimDescription(line);
	}
	return undefined;
}

function trimDescription(value: string): string {
	if (value.length <= MAX_TOPIC_DESCRIPTION_CHARS) return value;
	const ellipsis = "...";
	return `${value.slice(0, MAX_TOPIC_DESCRIPTION_CHARS - ellipsis.length).trimEnd()}${ellipsis}`;
}
