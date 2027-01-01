import {lstat, mkdir, realpath} from "node:fs/promises";
import {dirname, join, relative} from "node:path";
import type {CairnToolName} from "@cairn/contract";
import {
	isQuizEvent, KNOWLEDGE_RECORD_TEXT_BYTES, knowledgeNameTopicInputSchema, knowledgeRecordInputSchema,
	type KnowledgeNameTopicInput, type KnowledgeRecordInput,
} from "@cairn/contract/fleet";
import {CorpusWriteLockError, withCorpusWriteLock} from "@cairn/core";
import {
	JsonLinesCalibrationStore, JsonLinesIdentityStore, JsonLinesObservationStore,
	KnowledgeRecorderError, isTopicId, mintTermId, mintTopicId, recordKnowledgeStatement, recordNewTopic, recordTopicName,
	type RecordedSubject, type RecordedTopic,
} from "@cairn/knowledge-model";
import type {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js";
import {forwardedToolResult, type ForwardOutcome} from "./write-forwarding.ts";

import {assertWriteAuthorized, shortHostname} from "./corpus-write-guard.ts";
import {NodeCorpusWriteLock} from "./corpus-write-lock-node.ts";
import {CorpusReadRefusedError, CorpusWriteRefusedError, ReadError} from "./errors.ts";
import {runInboxPromotion} from "./inbox-promotion-queue.ts";
import {isKnowledgePath} from "./inbox/knowledge-path.ts";
import {assertPublisherAlive, syncPublishedDirectories} from "./publisher-durability.ts";
import {redactSecrets} from "./redact.ts";
import {scanForSecrets} from "./secret-scan.ts";
import {auditLog} from "./stage.ts";

const RECORD_TOOL = "knowledge_record" satisfies CairnToolName;
const NAME_TOOL = "knowledge_name_topic" satisfies CairnToolName;
export const KNOWLEDGE_DIRECTORY = "_knowledge";
function recorderSubject({topic: input, ...subject}: KnowledgeRecordInput["subject"]): RecordedSubject {
	const topic: RecordedTopic = {
		...(isTopicId(input.topic_id) ? {topicId: input.topic_id} : {}),
		...(input.corpus_slug === undefined ? {} : {corpusSlug: input.corpus_slug}),
		...(input.name === undefined ? {} : {name: input.name}),
		...(input.surface_forms === undefined ? {} : {surfaceForms: input.surface_forms}),
		...(input.new_topic_confirmed === undefined ? {} : {newTopicConfirmed: input.new_topic_confirmed}),
	};
	return subject.kind === "topic" ? {kind: "topic", topic}
		: {kind: "term-in-topic", topic, writtenForm: subject.written_form};
}

// Indenting a part's own line breaks leaves only the template's labels at the start of a line.
const indented = (part: string) => part.replaceAll("\n", "\n  ");

function storedEvidence(evidence: KnowledgeRecordInput["evidence"]): string {
	return typeof evidence === "string" ? evidence
		: `Question: ${indented(evidence.question)}\nAnswer: ${indented(evidence.answer)}\nReason: ${indented(evidence.reason)}`;
}

const auditSource = ({event}: KnowledgeRecordInput) => isQuizEvent(event) ? "live" : "self-report";

function inputStrings(value: unknown): string[] {
	if (typeof value === "string") return [value];
	return typeof value === "object" && value !== null ? Object.values(value).flatMap(inputStrings) : [];
}

function containsUnsafeText(input: unknown): boolean {
	const text = inputStrings(input).join("\n");
	try {
		return Buffer.byteLength(text, "utf8") > KNOWLEDGE_RECORD_TEXT_BYTES || scanForSecrets(text).length > 0;
	} catch {
		return true;
	}
}

async function knowledgeEntry(path: string, kind: "directory" | "file"): Promise<string | undefined> {
	const entry = await lstat(path).catch((error: unknown) => {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	});
	if (entry === undefined) return undefined;
	if (entry.isSymbolicLink()) {
		throw new KnowledgeRecorderError("knowledge-log-unreadable", "The knowledge log path is a symlink. Nothing was written.", null);
	}
	if (kind === "directory" ? !entry.isDirectory() : !entry.isFile() || entry.nlink !== 1) {
		throw new KnowledgeRecorderError("knowledge-log-unreadable", "The knowledge log path has an unexpected file type. Nothing was written.", null);
	}
	return realpath(path);
}

export async function assertKnowledgeDirectory(root: string): Promise<{path: string; exists: boolean}> {
	const requested = join(root, KNOWLEDGE_DIRECTORY);
	const existing = await knowledgeEntry(requested, "directory");
	const path = existing ?? requested;
	const relativePath = relative(root, path);
	if (dirname(relativePath) !== "." || !isKnowledgePath(relativePath)) {
		throw new KnowledgeRecorderError("knowledge-log-unreadable", "The knowledge log path escaped its folder. Nothing was written.", null);
	}
	return {path, exists: existing !== undefined};
}

async function logPath(directory: string, name: string): Promise<string> {
	const requested = join(directory, name);
	const path = await knowledgeEntry(requested, "file") ?? requested;
	if (relative(directory, path).toLowerCase() !== name) {
		throw new KnowledgeRecorderError("knowledge-log-unreadable", "The knowledge log path escaped its folder. Nothing was written.", null);
	}
	return path;
}

/** The three logs behind their path checks. Call under the knowledge write lock. */
export async function knowledgeStores(directory: string) {
	const identity = await logPath(directory, "identity.jsonl");
	const calibration = await logPath(directory, "calibration.jsonl");
	const observations = await logPath(directory, "observations.jsonl");
	return {
		paths: {identity, calibration, observations},
		identityStore: new JsonLinesIdentityStore(identity),
		calibrationStore: new JsonLinesCalibrationStore(calibration),
		observationStore: new JsonLinesObservationStore(observations),
	};
}

type KnowledgeStores = Omit<Awaited<ReturnType<typeof knowledgeStores>>, "paths">;

/** Runs one knowledge write on the corpus host: authorized, locked, with its folder synced first. */
async function writeOnHost<Written>(root: string, tool: string, source: string, write: (stores: KnowledgeStores) => Promise<Written>): Promise<Written> {
	const authorizedRoot = await assertWriteAuthorized(root);
	return runInboxPromotion(() => withCorpusWriteLock(new NodeCorpusWriteLock(), `${KNOWLEDGE_DIRECTORY}/`, async () => {
		const directory = await assertKnowledgeDirectory(authorizedRoot);
		const {paths, ...stores} = await knowledgeStores(directory.path);
		await assertPublisherAlive();
		if (!directory.exists) await mkdir(directory.path, {mode: 0o700});
		// A retry may find the directory from an earlier call whose sync failed.
		await syncPublishedDirectories(paths.identity, authorizedRoot, [directory.path]);
		return write(stores);
	}, (error, resource) => auditLog({
		ts: new Date().toISOString(), tool, source, requested: resource, resolved: null,
		sha256: null, outcome: "lock-release-failed", error: error instanceof Error ? error.name : "unknown",
	})));
}

function recordOnHost(root: string, input: KnowledgeRecordInput) {
	const {event, level, context} = input;
	return writeOnHost(root, RECORD_TOOL, auditSource(input), stores => {
		const fields = {subject: recorderSubject(input.subject), level, evidence: storedEvidence(input.evidence), context};
		return recordKnowledgeStatement({
			...stores,
			mintTopicId, mintTermId, now: () => new Date(),
		}, isQuizEvent(event) ? {...fields, event, placementFloor: true} : {...fields, event});
	});
}

function nameOnHost(root: string, input: KnowledgeNameTopicInput) {
	const {name, topic_id, new_topic_confirmed, corpus_slug = null, surface_forms = []} = input;
	return writeOnHost(root, NAME_TOOL, "self-report", async ({identityStore}) => {
		if (new_topic_confirmed === true) {
			return recordNewTopic({identityStore, mintTopicId}, {name, corpusSlug: corpus_slug, surfaceForms: surface_forms});
		}
		// An id the model refuses must never fall through to creating a topic, which cannot be removed.
		if (!isTopicId(topic_id)) {
			throw new KnowledgeRecorderError("unknown-topic", `topic ${topic_id} does not exist; nothing was written`, null);
		}
		return recordTopicName({identityStore}, topic_id, name);
	});
}

export function knowledgeFailure(code: string, message: string, topicId: string | null = null) {
	return {
		isError: true as const,
		content: [{type: "text" as const, text: `[${code}] ${message}`}],
		structuredContent: {code, message, ...(topicId === null ? {} : {topicId})},
	};
}

function hostReadRefusal(error: ReadError) {
	const reason = error instanceof CorpusReadRefusedError ? error.reason : error.code;
	return knowledgeFailure("corpus-write-refused", `Corpus host ${shortHostname()} refused the knowledge write (${reason.toLowerCase().replaceAll("_", "-")}). Nothing was written.`);
}

function writeRefusal(tool: string, source: string, error: unknown) {
	if (error instanceof KnowledgeRecorderError) return knowledgeFailure(error.code, redactSecrets(error.message).text, error.topicId);
	if (error instanceof CorpusWriteLockError) {
		return error.code === "BUSY"
			? knowledgeFailure("knowledge-recorder-busy", "Nothing was written. Re-submit with a new operation ID.")
			: knowledgeFailure("knowledge-recorder-unavailable", "The corpus write lock is unavailable. Nothing was written.");
	}
	if (error instanceof CorpusWriteRefusedError) {
		const refusal = error.reason.toLowerCase().replaceAll("_", "-");
		const message = "Knowledge recording requires the authorized corpus host. Nothing was written.";
		return {
			...knowledgeFailure("corpus-write-refused", message),
			content: [{type: "text" as const, text: `[corpus-write-refused: ${refusal}] ${message}`}],
			structuredContent: {code: "corpus-write-refused", message, corpusWriteRefusal: refusal},
		};
	}
	if (error instanceof ReadError) {
		return hostReadRefusal(error);
	}
	const detail = error instanceof Error ? error.message : String(error);
	auditLog({
		ts: new Date().toISOString(), tool, source, requested: `${KNOWLEDGE_DIRECTORY}/`, resolved: null,
		sha256: null, outcome: "knowledge-log-prepare-failed", error: redactSecrets(detail).text,
	});
	return knowledgeFailure("knowledge-recorder-unavailable", "The knowledge log could not be prepared. Nothing was recorded.");
}

interface KnowledgeWriteTool<Input> {
	readonly tool: string;
	readonly outcome: "knowledge-recorded" | "knowledge-topic-named";
	readonly write: (root: string, input: Input) => Promise<object>;
	/** The audit line's source. */
	readonly source: (input: Input) => string;
	/** The input as it will be stored, which the unsafe-text check reads. */
	readonly stored: (input: Input) => unknown;
}

function knowledgeWriteHandler<Input>(
	{tool, outcome, write, source: sourceOf, stored}: KnowledgeWriteTool<Input>,
	resolveHostRoot: () => Promise<string>,
	forward: ((input: Input) => Promise<ForwardOutcome | undefined>) | undefined,
) {
	return async (input: Input) => {
		if (containsUnsafeText(stored(input))) return knowledgeFailure("knowledge-text-refused", "The text failed the secret or size check. Nothing was written.");
		const forwarded = await forward?.(input);
		if (forwarded?.outcome === "written") return knowledgeFailure("delivery-unconfirmed", "The corpus host returned a document receipt for a knowledge write.");
		if (forwarded !== undefined && forwarded.outcome !== "local") return forwardedToolResult(forwarded, () => "");
		try {
			const receipt = await write(await resolveHostRoot(), input);
			const audit = {ts: new Date().toISOString(), tool, source: sourceOf(input), requested: KNOWLEDGE_DIRECTORY,
				resolved: null, sha256: null, outcome, receipt};
			auditLog(audit);
			return {content: [{type: "text" as const, text: JSON.stringify(receipt)}], structuredContent: {...receipt}};
		} catch (error) {
			return writeRefusal(tool, sourceOf(input), error);
		}
	};
}

export function registerKnowledgeRecord(
	server: McpServer,
	resolveHostRoot: () => Promise<string>,
	forward?: (input: KnowledgeRecordInput) => Promise<ForwardOutcome | undefined>,
): void {
	server.registerTool(RECORD_TOOL, {
		title: "Record a confirmed knowledge statement",
		description: "Record an attestation, lowering or quiz answer on the corpus host. Call only after the operator confirms the statement. " +
			"That confirmation also covers whether the subject is a topic or a term, and for a term which topic. " +
			"Use an existing conversation session reference with its own identity.",
		inputSchema: knowledgeRecordInputSchema,
	}, knowledgeWriteHandler({
		tool: RECORD_TOOL, outcome: "knowledge-recorded", write: recordOnHost, source: auditSource,
		stored: input => ({...input, evidence: storedEvidence(input.evidence)}),
	}, resolveHostRoot, forward));
}

export function registerKnowledgeNameTopic(
	server: McpServer,
	resolveHostRoot: () => Promise<string>,
	forward?: (input: KnowledgeNameTopicInput) => Promise<ForwardOutcome | undefined>,
): void {
	server.registerTool(NAME_TOOL, {
		title: "Record a topic's confirmed name",
		description: "Add a name to a topic, or create a topic, without recording a level. " +
			"Call only after the operator confirms it. A name cannot be removed.",
		inputSchema: knowledgeNameTopicInputSchema,
	}, knowledgeWriteHandler({
		tool: NAME_TOOL, outcome: "knowledge-topic-named", write: nameOnHost, source: () => "self-report", stored: input => input,
	}, resolveHostRoot, forward));
}
