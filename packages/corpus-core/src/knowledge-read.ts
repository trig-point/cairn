import {lstat} from "node:fs/promises";
import {knowledgeReadInputSchema, type KnowledgeReadInput} from "@cairn/contract/fleet";
import {CorpusWriteLockError, withCorpusWriteLock} from "@cairn/core";
import {
	deriveSubjectEstimate, describeTermMatch, findTopicByCorpusSlug, isTopicId, readTermFamiliarity, resolveSurfaceFormAs,
	type IdentityState, type KnowledgeLogs, type TermId, type TopicId,
} from "@cairn/knowledge-model";

import {assertHostNotStopped, shortHostname} from "./corpus-write-guard.ts";
import {NodeCorpusWriteLock} from "./corpus-write-lock-node.ts";
import {CorpusReadRefusedError, ReadError} from "./errors.ts";
import {runInboxPromotion} from "./inbox-promotion-queue.ts";
import {appendKnowledgeRead} from "./knowledge-read-count.ts";
import {assertKnowledgeDirectory, KNOWLEDGE_DIRECTORY, knowledgeFailure, knowledgeStores} from "./knowledge-record.ts";
import {redactSecrets} from "./redact.ts";
import {auditLog} from "./stage.ts";

// The wait blocks the server's event loop, so it stays far below the writers' wait.
const LOCK_WAIT_MS = 1_000;
const TOPIC_LIST_LIMIT = 200;
// Far under the relay's reply cap, which also has to carry the answer itself.
const TOPIC_LIST_BYTES = 64 * 1024;

export const knowledgeReadConfig = {
	title: "Read what the knowledge log says about a subject",
	description: "Read the recorded level for a topic, or a term in a topic, before explaining it to the operator. " +
		"Returns level, confidence and retrievability as separate fields, with the recorded evidence; " +
		"disagreeing readings return status \"conflict\" with each of them. " +
		"A term also returns its familiarity. A no-data status means the log does not know: it is not a low level. " +
		"list_topics adds the log's topics by name, to check whether an unknown subject is one of them. " +
		"Writes only a read record.",
	// The whole schema, not its shape: the shape alone drops an unknown key instead of refusing it.
	inputSchema: knowledgeReadInputSchema,
};

type TopicMatch =
	| {readonly topicId: TopicId}
	| {readonly status: "no-data"; readonly reason: "unknown-topic"; readonly message?: string}
	| {readonly status: "ambiguous-topic"; readonly candidateTopicIds: readonly TopicId[]}
	| {readonly status: "conflicting-topic-identity"; readonly candidateTopicIds: readonly TopicId[]};

function matchTopic(state: IdentityState, {topic_id, corpus_slug, name}: KnowledgeReadInput["topic"]): TopicMatch {
	const matched = new Set<TopicId>();
	if (topic_id !== undefined) {
		if (!isTopicId(topic_id) || !state.topics.has(topic_id)) return {status: "no-data", reason: "unknown-topic"};
		matched.add(topic_id);
	}
	const slugTopic = corpus_slug == null ? undefined : findTopicByCorpusSlug(state, corpus_slug);
	if (slugTopic !== undefined) matched.add(slugTopic.id);
	if (name !== undefined) {
		const resolution = resolveSurfaceFormAs(state, name, "topic");
		if (resolution.status === "match") matched.add(resolution.candidate.id);
		else if (resolution.status === "ambiguous") {
			return {status: "ambiguous-topic", candidateTopicIds: resolution.candidates.map((candidate) => candidate.id)};
		}
	}
	const [topicId] = matched;
	if (topicId === undefined) {
		const termNote = name === undefined ? null : describeTermMatch(state, name);
		return {status: "no-data", reason: "unknown-topic", ...(termNote === null ? {} : {message: redactSecrets(termNote).text})};
	}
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
	const resolution = resolveSurfaceFormAs(logs.identityState, input.written_form, "term", topicId);
	if (resolution.status === "unknown") return {status: "no-data", reason: "unknown-term", topicId};
	if (resolution.status === "ambiguous") return {status: "ambiguous-term", topicId};
	const termId = resolution.candidate.id;
	const subject = {kind: "term-in-topic", termId, topicId} as const;
	return {
		...redacted(deriveSubjectEstimate(logs, subject, "follow", now)),
		termFamiliarity: redacted(readTermFamiliarity(logs, subject)),
	};
}

const redactText = (value: string) => redactSecrets(value).text;

function namedTopic(state: IdentityState, topicId: TopicId) {
	return {topicId, name: redactText(state.topics.get(topicId)!.displayName)};
}

function listTopics(state: IdentityState) {
	const sorted = [...state.topics.values()]
		.map(({id, displayName, corpusSlug, surfaceForms}) => ({
			topicId: id, name: redactText(displayName), corpusSlug: corpusSlug === null ? null : redactText(corpusSlug),
			otherNames: surfaceForms.map(redactText),
		}))
		.sort((left, right) => left.name.localeCompare(right.name, "en"));
	const topics: typeof sorted = [];
	let bytes = 0;
	// A topic too large to fit is passed over, so it cannot empty the list behind it.
	for (const topic of sorted) {
		const size = Buffer.byteLength(JSON.stringify(topic), "utf8");
		if (topics.length === TOPIC_LIST_LIMIT || bytes + size > TOPIC_LIST_BYTES) continue;
		topics.push(topic);
		bytes += size;
	}
	return {topics, topicsLeftOut: sorted.length - topics.length};
}

function matchTerms(state: IdentityState, name: string | undefined) {
	if (name === undefined) return [];
	const resolution = resolveSurfaceFormAs(state, name, "term");
	const candidates = resolution.status === "match" ? [resolution.candidate]
		: resolution.status === "ambiguous" ? resolution.candidates : [];
	const byTerm = new Map<TermId, TopicId[]>();
	for (const {id, termInTopic} of candidates) byTerm.set(id, [...byTerm.get(id) ?? [], termInTopic.topicId]);
	return [...byTerm].map(([termId, topicIds]) => ({
		termId, writtenForm: redactText(state.terms.get(termId)!.writtenForm),
		topics: topicIds.map((topicId) => namedTopic(state, topicId)),
	}));
}

function matchedTopicIds(state: IdentityState, input: KnowledgeReadInput): readonly TopicId[] {
	const topic = matchTopic(state, input.topic);
	if ("topicId" in topic) return [topic.topicId];
	return "candidateTopicIds" in topic ? topic.candidateTopicIds : [];
}

function listing(state: IdentityState, input: KnowledgeReadInput): object {
	return {
		...listTopics(state),
		termMatches: matchTerms(state, input.topic.name),
		matchedTopics: matchedTopicIds(state, input).map((topicId) => namedTopic(state, topicId)),
	};
}

/** The ids a read matched, or what it asked for. */
function readSubject(state: IdentityState, {topic, written_form}: KnowledgeReadInput): object {
	const writtenForm = written_form === undefined ? {} : {writtenForm: redactText(written_form)};
	const match = matchTopic(state, topic);
	if (!("topicId" in match)) {
		const asked = {topicId: topic.topic_id, corpusSlug: topic.corpus_slug, name: topic.name};
		const given = Object.entries(asked)
			.flatMap(([key, value]): [string, string][] => typeof value === "string" ? [[key, redactText(value)]] : []);
		return {...Object.fromEntries(given), ...writtenForm};
	}
	const {topicId} = match;
	if (written_form === undefined) return {topicId};
	const term = resolveSurfaceFormAs(state, written_form, "term", topicId);
	return term.status === "match" ? {topicId, termId: term.candidate.id} : {topicId, ...writtenForm};
}

async function recordRead(directory: string, state: IdentityState, input: KnowledgeReadInput, result: object): Promise<void> {
	try {
		await assertHostNotStopped();
		const {status, level} = result as {status: string; level?: string};
		await appendKnowledgeRead(directory, {
			time: new Date().toISOString(), subject: readSubject(state, input), status,
			...(level === undefined ? {} : {level}),
		});
	} catch (error) {
		logReadFailure("knowledge-read-count-failed", error);
	}
}

function noKnowledgeLog(input: KnowledgeReadInput): object {
	return {
		status: "no-data", reason: "no-knowledge-log",
		...(input.list_topics === true ? {topics: [], topicsLeftOut: 0, termMatches: [], matchedTopics: []} : {}),
	};
}

/** Creates nothing before the first statement: a missing folder or identity log is the normal state. */
async function readOnHost(root: string, input: KnowledgeReadInput): Promise<object> {
	// The lock refuses a second holder in one process at once, so this process's own users queue for it.
	return runInboxPromotion(() => withCorpusWriteLock(new NodeCorpusWriteLock({busyTimeoutMs: LOCK_WAIT_MS}), `${KNOWLEDGE_DIRECTORY}/`, async () => {
		const directory = await assertKnowledgeDirectory(root);
		if (!directory.exists) return noKnowledgeLog(input);
		const {paths, identityStore, calibrationStore, observationStore} = await knowledgeStores(directory.path);
		if (await isMissing(paths.identity)) return noKnowledgeLog(input);
		const identityState = await identityStore.load();
		const calibrationState = await calibrationStore.load(identityState);
		const observationState = await observationStore.load();
		const result = answer({identityState, calibrationState, observationState}, input, new Date());
		const reply = input.list_topics === true ? {...result, ...listing(identityState, input)} : result;
		await recordRead(directory.path, identityState, input, result);
		return reply;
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

function logReadFailure(outcome: "knowledge-log-read-failed" | "knowledge-read-count-failed", error: unknown): void {
	const code = (error as {cause?: {code?: unknown}} | null)?.cause?.code;
	const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
	const detail = typeof code === "string" ? `${message} (${code})` : message;
	auditLog({
		ts: new Date().toISOString(), tool: "knowledge_read", source: "self-report", requested: `${KNOWLEDGE_DIRECTORY}/`, resolved: null,
		sha256: null, outcome, error: redactSecrets(detail).text,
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
	logReadFailure("knowledge-log-read-failed", error);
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
