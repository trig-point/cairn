import {lstat, mkdir, realpath} from "node:fs/promises";
import {dirname, join, relative} from "node:path";
import {KNOWLEDGE_RECORD_TEXT_BYTES, knowledgeRecordInputSchema, type KnowledgeRecordInput} from "@cairn/contract/fleet";
import {CorpusWriteLockError, withCorpusWriteLock} from "@cairn/core";
import {
	JsonLinesCalibrationStore, JsonLinesIdentityStore, JsonLinesObservationStore,
	KnowledgeRecorderError, isTopicId, mintTermId, mintTopicId, recordKnowledgeStatement,
	type RecordedSubject, type RecordedTopic,
} from "@cairn/knowledge-model";
import type {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js";
import {forwardedToolResult, type ForwardOutcome} from "./write-forwarding.ts";

import {assertWriteAuthorized, shortHostname} from "./corpus-write-guard.ts";
import {NodeCorpusWriteLock} from "./corpus-write-lock-node.ts";
import {CorpusReadRefusedError, CorpusWriteRefusedError, ReadError} from "./errors.ts";
import {isKnowledgePath} from "./inbox/knowledge-path.ts";
import {assertPublisherAlive, syncPublishedDirectories} from "./publisher-durability.ts";
import {redactSecrets} from "./redact.ts";
import {scanForSecrets} from "./secret-scan.ts";
import {auditLog} from "./stage.ts";

const TOOL_NAME = "knowledge_record";
const DIRECTORY = "_knowledge";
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

function containsUnsafeText(input: KnowledgeRecordInput): boolean {
	const {subject, evidence, context, operation_id} = input;
	const {topic_id, name, corpus_slug, surface_forms = []} = subject.topic;
	const fields = [topic_id, name, corpus_slug, ...surface_forms, evidence, context.reference, operation_id,
		subject.kind === "term-in-topic" ? subject.written_form : undefined];
	const text = fields.join("\n");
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

async function assertKnowledgeDirectory(root: string): Promise<{path: string; exists: boolean}> {
	const requested = join(root, DIRECTORY);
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

async function recordOnHost(root: string, input: KnowledgeRecordInput) {
	const authorizedRoot = await assertWriteAuthorized(root);
	return withCorpusWriteLock(new NodeCorpusWriteLock(), `${DIRECTORY}/`, async () => {
		const directory = await assertKnowledgeDirectory(authorizedRoot);
		const identity = await logPath(directory.path, "identity.jsonl");
		const calibration = await logPath(directory.path, "calibration.jsonl");
		const observations = await logPath(directory.path, "observations.jsonl");
		await assertPublisherAlive();
		if (!directory.exists) await mkdir(directory.path, {mode: 0o700});
		// A retry may find the directory from an earlier call whose sync failed.
		await syncPublishedDirectories(identity, authorizedRoot, [directory.path]);
		return recordKnowledgeStatement({
			identityStore: new JsonLinesIdentityStore(identity),
			calibrationStore: new JsonLinesCalibrationStore(calibration),
			observationStore: new JsonLinesObservationStore(observations),
			mintTopicId, mintTermId, now: () => new Date(),
		}, {subject: recorderSubject(input.subject), event: input.event, level: input.level, evidence: input.evidence, context: input.context});
	}, (error, resource) => auditLog({
		ts: new Date().toISOString(), tool: TOOL_NAME, source: "self-report", requested: resource, resolved: null,
		sha256: null, outcome: "lock-release-failed", error: error instanceof Error ? error.name : "unknown",
	}));
}

function failure(code: string, message: string, topicId: string | null = null) {
	return {
		isError: true as const,
		content: [{type: "text" as const, text: `[${code}] ${message}`}],
		structuredContent: {code, message, ...(topicId === null ? {} : {topicId})},
	};
}

function hostReadRefusal(error: ReadError) {
	const reason = error instanceof CorpusReadRefusedError ? error.reason : error.code;
	return failure("corpus-write-refused", `Corpus host ${shortHostname()} refused the knowledge write (${reason.toLowerCase().replaceAll("_", "-")}). Nothing was written.`);
}

export function registerKnowledgeRecord(
	server: McpServer,
	resolveHostRoot: () => Promise<string>,
	forward?: (input: KnowledgeRecordInput) => Promise<ForwardOutcome | undefined>,
): void {
	server.registerTool(TOOL_NAME, {
		title: "Record a confirmed knowledge statement",
		description: "Record an attestation or lowering on the corpus host. Call only after the operator confirms the statement. " +
			"Use an existing conversation session reference with its own identity.",
		inputSchema: knowledgeRecordInputSchema,
	}, async (input) => {
		if (containsUnsafeText(input)) return failure("knowledge-text-refused", "The text failed the secret or size check. Nothing was written.");
		const forwarded = await forward?.(input);
		if (forwarded?.outcome === "written") return failure("delivery-unconfirmed", "The corpus host returned a document receipt for a knowledge write.");
		if (forwarded !== undefined && forwarded.outcome !== "local") return forwardedToolResult(forwarded, () => "");
		try {
			const receipt = await recordOnHost(await resolveHostRoot(), input);
			const audit = {ts: new Date().toISOString(), tool: TOOL_NAME, source: "self-report", requested: DIRECTORY,
				resolved: null, sha256: null, outcome: "knowledge-recorded", receipt};
			auditLog(audit);
			return {content: [{type: "text" as const, text: JSON.stringify(receipt)}], structuredContent: {...receipt}};
		} catch (error) {
			if (error instanceof KnowledgeRecorderError) return failure(error.code, redactSecrets(error.message).text, error.topicId);
			if (error instanceof CorpusWriteLockError) {
				return error.code === "BUSY"
					? failure("knowledge-recorder-busy", "Nothing was written. Re-submit with a new operation ID.")
					: failure("knowledge-recorder-unavailable", "The corpus write lock is unavailable. Nothing was written.");
			}
			if (error instanceof CorpusWriteRefusedError) {
				const refusal = error.reason.toLowerCase().replaceAll("_", "-");
				const message = "Knowledge recording requires the authorized corpus host. Nothing was written.";
				return {
					...failure("corpus-write-refused", message),
					content: [{type: "text" as const, text: `[corpus-write-refused: ${refusal}] ${message}`}],
					structuredContent: {code: "corpus-write-refused", message, corpusWriteRefusal: refusal},
				};
			}
			if (error instanceof ReadError) {
				return hostReadRefusal(error);
			}
			const detail = error instanceof Error ? error.message : String(error);
			auditLog({
				ts: new Date().toISOString(), tool: TOOL_NAME, source: "self-report", requested: `${DIRECTORY}/`, resolved: null,
				sha256: null, outcome: "knowledge-log-prepare-failed", error: redactSecrets(detail).text,
			});
			return failure("knowledge-recorder-unavailable", "The knowledge log could not be prepared. Nothing was recorded.");
		}
	});
}
