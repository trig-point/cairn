import {lstat} from "node:fs/promises";
import {knowledgeReadInputSchema, type KnowledgeReadInput} from "@cairn/contract/fleet";
import {CorpusWriteLockError, withCorpusWriteLock} from "@cairn/core";
import {
	deriveSubjectEstimate, findTopicByCorpusSlug, isTopicId, readTermFamiliarity, resolveSurfaceForm,
	type IdentityState, type KnowledgeLogs, type ResolutionCandidate, type TopicId,
} from "@cairn/knowledge-model";

import {shortHostname} from "./corpus-write-guard.ts";
import {NodeCorpusWriteLock} from "./corpus-write-lock-node.ts";
import {CorpusReadRefusedError, ReadError} from "./errors.ts";
import {runInboxPromotion} from "./inbox-promotion-queue.ts";
import {assertKnowledgeDirectory, KNOWLEDGE_DIRECTORY, knowledgeFailure, knowledgeStores} from "./knowledge-record.ts";
import {redactSecrets} from "./redact.ts";
import {auditLog} from "./stage.ts";

// The wait blocks the server's event loop, so it stays far below the writers' wait.
const LOCK_WAIT_MS = 1_000;

export const knowledgeReadConfig = {
	title: "Read what the knowledge log says about a subject",
	description: "Read the recorded level for a topic, or a term in a topic, before explaining it to the operator. " +
		"Returns level, confidence, retrievability and conflict as separate fields, with the operator's words as evidence; " +
		"a term also returns its familiarity. A no-data status means the log does not know: it is not a low level. " +
		"Writes nothing.",
	// The whole schema, not its shape: the shape alone drops an unknown key instead of refusing it.
	inputSchema: knowledgeReadInputSchema,
};

type TopicMatch =
	| {readonly topicId: TopicId}
	| {readonly status: "no-data"; readonly reason: "unknown-topic"}
	| {readonly status: "ambiguous-topic"; readonly candidateTopicIds: readonly TopicId[]}
	| {readonly status: "conflicting-topic-identity"; readonly candidateTopicIds: readonly TopicId[]};

const topicOf = (candidate: ResolutionCandidate): TopicId =>
	candidate.kind === "topic" ? candidate.id : candidate.termInTopic.topicId;

function matchTopic(state: IdentityState, {topic_id, corpus_slug, name}: KnowledgeReadInput["topic"]): TopicMatch {
	const matched = new Set<TopicId>();
	if (topic_id !== undefined) {
		if (!isTopicId(topic_id) || !state.topics.has(topic_id)) return {status: "no-data", reason: "unknown-topic"};
		matched.add(topic_id);
	}
	const slugTopic = corpus_slug == null ? undefined : findTopicByCorpusSlug(state, corpus_slug);
	if (slugTopic !== undefined) matched.add(slugTopic.id);
	if (name !== undefined) {
		const resolution = resolveSurfaceForm(state, name);
		if (resolution.status === "match" && resolution.candidate.kind === "topic") matched.add(resolution.candidate.id);
		else if (resolution.status !== "unknown") {
			const candidates = resolution.status === "match" ? [resolution.candidate] : resolution.candidates;
			return {status: "ambiguous-topic", candidateTopicIds: [...new Set(candidates.map(topicOf))]};
		}
	}
	const [topicId] = matched;
	if (topicId === undefined) return {status: "no-data", reason: "unknown-topic"};
	if (matched.size > 1 || corpus_slug != null && state.topics.get(topicId)?.corpusSlug !== corpus_slug) {
		return {status: "conflicting-topic-identity", candidateTopicIds: [...matched]};
	}
	return {topicId};
}

function redactEvidence<Item extends {readonly evidence: string}>(items: readonly Item[]): Item[] {
	return items.map((item) => ({...item, evidence: redactSecrets(item.evidence).text}));
}

function redacted<Estimate extends object>(estimate: Estimate): object {
	const {evidence, readings} = estimate as {
		evidence?: readonly {evidence: string}[];
		readings?: readonly {evidence: readonly {evidence: string}[]}[];
	};
	return {
		...estimate,
		...(evidence === undefined ? {} : {evidence: redactEvidence(evidence)}),
		...(readings === undefined ? {} : {readings: readings.map((group) => ({...group, evidence: redactEvidence(group.evidence)}))}),
	};
}

function answer(logs: KnowledgeLogs, input: KnowledgeReadInput, now: Date): object {
	const topic = matchTopic(logs.identityState, input.topic);
	if (!("topicId" in topic)) return topic;
	const {topicId} = topic;
	if (input.written_form === undefined) {
		return redacted(deriveSubjectEstimate(logs, {kind: "topic", topicId}, "follow", now));
	}
	const resolution = resolveSurfaceForm(logs.identityState, input.written_form, topicId);
	const candidates = resolution.status === "match" ? [resolution.candidate]
		: resolution.status === "ambiguous" ? resolution.candidates : [];
	const [termId, second] = candidates.flatMap((candidate) => candidate.kind === "term" ? [candidate.id] : []);
	if (termId === undefined) return {status: "no-data", reason: "unknown-term", topicId};
	if (second !== undefined) return {status: "ambiguous-term", topicId};
	const subject = {kind: "term-in-topic", termId, topicId} as const;
	return {
		...redacted(deriveSubjectEstimate(logs, subject, "follow", now)),
		termFamiliarity: redacted(readTermFamiliarity(logs, subject)),
	};
}

/** Creates nothing: a missing folder or identity log is the normal state before the first statement. */
async function readOnHost(root: string, input: KnowledgeReadInput): Promise<object> {
	// The lock refuses a second holder in one process at once, so this process's own users queue for it.
	return runInboxPromotion(() => withCorpusWriteLock(new NodeCorpusWriteLock({busyTimeoutMs: LOCK_WAIT_MS}), `${KNOWLEDGE_DIRECTORY}/`, async () => {
		const directory = await assertKnowledgeDirectory(root);
		if (!directory.exists) return {status: "no-data", reason: "no-knowledge-log"};
		const {paths, identityStore, calibrationStore, observationStore} = await knowledgeStores(directory.path);
		if (await isMissing(paths.identity)) return {status: "no-data", reason: "no-knowledge-log"};
		const identityState = await identityStore.load();
		const calibrationState = await calibrationStore.load(identityState);
		const observationState = await observationStore.load();
		return answer({identityState, calibrationState, observationState}, input, new Date());
	}, (error, resource) => auditLog({
		ts: new Date().toISOString(), tool: "knowledge_read", source: "self-report", requested: resource, resolved: null,
		sha256: null, outcome: "lock-release-failed", error: error instanceof Error ? error.name : "unknown",
	})));
}

async function isMissing(path: string): Promise<boolean> {
	return lstat(path).then(() => false, (error: unknown) => {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
		throw error;
	});
}

function auditCause(error: unknown): void {
	const code = (error as {cause?: {code?: unknown}} | null)?.cause?.code;
	const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
	const detail = typeof code === "string" ? `${message} (${code})` : message;
	auditLog({
		ts: new Date().toISOString(), tool: "knowledge_read", source: "self-report", requested: `${KNOWLEDGE_DIRECTORY}/`, resolved: null,
		sha256: null, outcome: "knowledge-log-read-failed", error: redactSecrets(detail).text,
	});
}

function readFailure(error: unknown) {
	if (error instanceof CorpusWriteLockError && error.code === "BUSY") {
		return knowledgeFailure("knowledge-reader-busy", "The knowledge log is being written. Read again.");
	}
	if (error instanceof ReadError) {
		const reason = error instanceof CorpusReadRefusedError ? error.reason : error.code;
		return knowledgeFailure("knowledge-read-refused",
			`Corpus host ${shortHostname()} refused the knowledge read (${reason.toLowerCase().replaceAll("_", "-")}). Nothing was read.`);
	}
	auditCause(error);
	if (error instanceof CorpusWriteLockError) {
		return knowledgeFailure("knowledge-reader-unavailable", "The corpus write lock is unavailable. Nothing was read.");
	}
	const corrupt = (error as {code?: unknown} | null)?.code === "knowledge-log-corrupt";
	return corrupt ? knowledgeFailure("knowledge-log-corrupt", "The knowledge log is damaged. Nothing was read.")
		: knowledgeFailure("knowledge-log-unreadable", "The knowledge log could not be read.");
}

export function knowledgeReadHandler(resolveHostRoot: () => Promise<string>) {
	return async (input: KnowledgeReadInput) => {
		try {
			const result = await readOnHost(await resolveHostRoot(), input);
			return {content: [{type: "text" as const, text: JSON.stringify(result)}]};
		} catch (error) {
			return readFailure(error);
		}
	};
}
