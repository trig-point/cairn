import {lstat, mkdir, realpath} from "node:fs/promises";
import {dirname, join, relative} from "node:path";
import {CORPUS_OPERATION_ID_PATTERN, SUPPORTED_AGENT_KINDS} from "@cairn/contract";
import {CorpusWriteLockError, isValidSlug, withCorpusWriteLock} from "@cairn/core";
import {
	JsonLinesCalibrationStore, JsonLinesIdentityStore, JsonLinesObservationStore,
	KnowledgeRecorderError, isTopicId, mintTermId, mintTopicId, recordKnowledgeStatement,
	type RecordedSubject, type RecordedTopic, type SubjectLevel,
} from "@cairn/knowledge-model";
import type {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js";
import {z} from "zod";

import {assertWriteAuthorized} from "./corpus-write-guard.ts";
import {NodeCorpusWriteLock} from "./corpus-write-lock-node.ts";
import {CorpusWriteRefusedError, ReadError} from "./errors.ts";
import {isKnowledgePath} from "./inbox/knowledge-path.ts";
import {assertPublisherAlive, syncPublishedDirectories} from "./publisher-durability.ts";
import {redactSecrets} from "./redact.ts";
import {scanForSecrets} from "./secret-scan.ts";
import {auditLog} from "./stage.ts";

const TOOL_NAME = "knowledge_record";
const DIRECTORY = "_knowledge";
const SCAN_BYTE_LIMIT = 16 * 1024;
const textField = z.string().max(SCAN_BYTE_LIMIT).refine((value) => value.trim().length > 0);
const topicInput = z.strictObject({
	topic_id: z.uuid().refine(isTopicId).optional().describe("The topic ID returned by an earlier write."),
	corpus_slug: z.string().max(256).refine(isValidSlug).nullable().optional(),
	name: textField.optional(),
	surface_forms: z.array(textField).max(32).optional(),
	new_topic_confirmed: z.boolean().optional().describe("True only if the operator also confirmed creating the topic."),
}).refine((topic) => topic.topic_id !== undefined || topic.corpus_slug != null || topic.name !== undefined, {
	message: "Supply a topic ID, corpus slug, or name.",
});
const levelValues = ["new", "encountered", "follows", "fluent"] satisfies SubjectLevel[];
const knowledgeInput = z.strictObject({
	subject: z.discriminatedUnion("kind", [
		z.strictObject({kind: z.literal("topic"), topic: topicInput}),
		z.strictObject({kind: z.literal("term-in-topic"), topic: topicInput, written_form: textField}),
	]),
	event: z.enum(["attested", "level-lowered"]),
	level: z.enum(levelValues),
	evidence: textField.describe("The operator's words."),
	axis: z.literal("follow").optional().describe("The host stamps the follow axis."),
	date: z.iso.date().optional().describe("The host stamps the current UTC date."),
	context: z.strictObject({
		kind: z.literal("conversation-session"),
		reference: z.string().max(1024).regex(new RegExp(`^(?:${SUPPORTED_AGENT_KINDS.join("|")}):[^\\s:]+$`, "u"))
			.describe("The issuing harness and its existing session ID, for example codex:<session-id>."),
	}),
	operation_id: z.string().regex(new RegExp(CORPUS_OPERATION_ID_PATTERN, "u")).optional()
		.describe("Use a fresh operation ID when re-submitting a statement."),
}).refine(({event, subject}) => event === "level-lowered" || subject.kind === "topic", {
	message: "A term in a topic is accepted for a lowering.",
}).refine(({event, level}) => event !== "level-lowered" || level !== "fluent", {
	path: ["level"], message: "A lowering cannot set the top level, fluent.",
});

type KnowledgeInput = z.infer<typeof knowledgeInput>;

function recorderSubject({topic: input, ...subject}: KnowledgeInput["subject"]): RecordedSubject {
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

function containsUnsafeText(input: KnowledgeInput): boolean {
	const {subject, evidence, context, operation_id} = input;
	const {topic_id, name, corpus_slug, surface_forms = []} = subject.topic;
	const fields = [topic_id, name, corpus_slug, ...surface_forms, evidence, context.reference, operation_id,
		subject.kind === "term-in-topic" ? subject.written_form : undefined];
	const text = fields.join("\n");
	try {
		return Buffer.byteLength(text, "utf8") > SCAN_BYTE_LIMIT || scanForSecrets(text).length > 0;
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

async function recordOnHost(root: string, input: KnowledgeInput) {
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

export function registerKnowledgeRecord(server: McpServer, resolveHostRoot: () => Promise<string>): void {
	server.registerTool(TOOL_NAME, {
		title: "Record a confirmed knowledge statement",
		description: "Record an attestation or lowering on the corpus host. Call only after the operator confirms the statement. " +
			"Use an existing conversation session reference with its own identity.",
		inputSchema: knowledgeInput,
	}, async (input) => {
		if (containsUnsafeText(input)) return failure("knowledge-text-refused", "The text failed the secret or size check. Nothing was written.");
		try {
			const receipt = await recordOnHost(await resolveHostRoot(), input);
			return {content: [{type: "text" as const, text: JSON.stringify(receipt)}], structuredContent: {...receipt}};
		} catch (error) {
			if (error instanceof KnowledgeRecorderError) return failure(error.code, redactSecrets(error.message).text, error.topicId);
			if (error instanceof CorpusWriteLockError) {
				return error.code === "BUSY"
					? failure("knowledge-recorder-busy", "Nothing was written. Re-submit with a new operation ID.")
					: failure("knowledge-recorder-unavailable", "The corpus write lock is unavailable. Nothing was written.");
			}
			if (error instanceof CorpusWriteRefusedError || error instanceof ReadError) {
				return failure("corpus-write-refused", "Knowledge recording requires the authorized corpus host. Nothing was written.");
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
