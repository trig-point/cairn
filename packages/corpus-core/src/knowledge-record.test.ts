import {lstat, mkdtemp, realpath, rm, symlink, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import type {KnowledgeRecordInput} from "@cairn/contract/fleet";
import {JsonLinesCalibrationStore, JsonLinesIdentityStore, JsonLinesObservationStore, type SubjectLevel} from "@cairn/knowledge-model";
import type {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js";
import type {CallToolResult} from "@modelcontextprotocol/sdk/types.js";
import {afterEach, beforeEach, expect, expectTypeOf, it, vi} from "vitest";
import type {z} from "zod";

import {shortHostname} from "./corpus-write-guard.ts";
import {NodeCorpusWriteLock} from "./corpus-write-lock-node.ts";
import {CorpusReadRefusedError} from "./errors.ts";
import {knowledgeReadHandler} from "./knowledge-read.ts";
import {registerKnowledgeNameTopic, registerKnowledgeRecord} from "./knowledge-record.ts";

const attestation = {
	subject: {kind: "topic", topic: {name: "Raft", corpus_slug: "raft", new_topic_confirmed: true}},
	event: "attested", level: "fluent", evidence: "I work with Raft.",
	context: {kind: "conversation-session", reference: "codex:confirmed-session"},
	operation_id: "record-first",
};

let scratch: string;
let directory: string;
let call: (input: unknown) => Promise<CallToolResult>;
let accepts: (input: unknown) => boolean;
let schema: z.ZodType;
let resolveHostRoot: () => Promise<string>;
let nameTopic: (input: unknown) => Promise<CallToolResult>;
let acceptsNaming: (input: unknown) => boolean;
let nameUnparsed: (input: unknown) => Promise<CallToolResult>;

beforeEach(async () => {
	scratch = await realpath(await mkdtemp(join(tmpdir(), "cairn-knowledge-record-")));
	directory = join(scratch, "_knowledge");
	const configPath = join(scratch, "publisher.json");
	await writeFile(configPath, JSON.stringify({
		corpusHome: join(scratch, "corpus-home"), fetchIntervalMinutes: 5, freshnessWindowMinutes: 15,
		canonical: {host: shortHostname(), authoringRoot: scratch},
	}));
	vi.stubEnv("AIDB_CORPUS_CONFIG", configPath);
	vi.stubEnv("CAIRN_CORPUS_WRITE_LOCK_DB", join(scratch, "coordinator", "write-lock.sqlite"));
	const server = {
		registerTool(name: string, {inputSchema}: {inputSchema: z.ZodType}, callback: (validated: unknown) => Promise<CallToolResult>) {
			if (name === "knowledge_name_topic") {
				nameTopic = (input) => callback(inputSchema.parse(input));
				acceptsNaming = (input) => inputSchema.safeParse(input).success;
				nameUnparsed = callback;
				return;
			}
			expect(name).toBe("knowledge_record");
			schema = inputSchema;
			call = (input) => callback(inputSchema.parse(input));
			accepts = (input) => inputSchema.safeParse(input).success;
		},
	} as unknown as McpServer;
	resolveHostRoot = () => Promise.resolve(scratch);
	registerKnowledgeRecord(server, () => resolveHostRoot());
	registerKnowledgeNameTopic(server, () => resolveHostRoot());
});

afterEach(async () => {
	vi.unstubAllEnvs();
	await rm(scratch, {recursive: true, force: true});
});

it("records a confirmed attestation in the three host logs", async () => {
	const before = new Date().toISOString().slice(0, 10);
	const result = await call({...attestation, axis: "follow", date: "2000-01-01"});
	const after = new Date().toISOString().slice(0, 10);
	expect(result.isError).toBeUndefined();
	expect(result.structuredContent).toMatchObject({calibration: "exited", alreadyRecorded: false});
	const identity = await new JsonLinesIdentityStore(join(directory, "identity.jsonl")).load();
	expect([...identity.topics.values()]).toMatchObject([{id: result.structuredContent?.topicId, displayName: "Raft", corpusSlug: "raft"}]);
	const calibration = await new JsonLinesCalibrationStore(join(directory, "calibration.jsonl")).load(identity);
	expect([...calibration.entries()]).toMatchObject([[result.structuredContent?.topicId, {exit: "attested"}]]);
	const observation = await new JsonLinesObservationStore(join(directory, "observations.jsonl")).load();
	expect(observation.observations).toMatchObject([{
		sourceId: result.structuredContent?.sourceId, event: "attested", sourceKind: "self-report", axis: "follow",
		calibrationEra: false, context: attestation.context, evidence: attestation.evidence, observedLevel: "fluent",
	}]);
	expect([before, after]).toContain(observation.observations[0]?.date);
});

it("refuses a linked knowledge directory", async () => {
	await symlink(scratch, directory, process.platform === "win32" ? "junction" : "dir");
	const result = await call(attestation);
	expect(result.structuredContent?.code).toBe("knowledge-log-unreadable");
	expect(result.structuredContent?.message).toContain("symlink");
	await expect(lstat(join(scratch, "identity.jsonl"))).rejects.toMatchObject({code: "ENOENT"});
});

it("a host read refusal names the host and reason without exposing error details", async () => {
	resolveHostRoot = () => Promise.reject(new CorpusReadRefusedError("AUTHORING_ROOT_INVALID", [join(scratch, "private-value")]));
	const message = `Corpus host ${shortHostname()} refused the knowledge write (authoring-root-invalid). Nothing was written.`;
	const result = await call(attestation);
	expect(result).toMatchObject({isError: true,
		content: [{type: "text", text: `[corpus-write-refused] ${message}`}],
		structuredContent: {code: "corpus-write-refused", message},
	});
	await expect(lstat(directory)).rejects.toMatchObject({code: "ENOENT"});
});

it("refuses secret text before creating the knowledge directory", async () => {
	const fakeCredential = "password=" + "R".repeat(20);
	const result = await call({...attestation, evidence: fakeCredential});
	expect(result.structuredContent).toMatchObject({code: "knowledge-text-refused"});
	expect(JSON.stringify(result)).not.toContain(fakeCredential);
	await expect(lstat(directory)).rejects.toMatchObject({code: "ENOENT"});
});

it("refuses oversized UTF-8 evidence before creating the knowledge directory", async () => {
	const result = await call({...attestation, evidence: "\u00e9".repeat(9000)});
	expect(result.structuredContent).toMatchObject({code: "knowledge-text-refused"});
	await expect(lstat(directory)).rejects.toMatchObject({code: "ENOENT"});
});

it("refuses events that no caller may send", () => {
	expect(accepts(attestation)).toBe(true);
	expect(accepts({...attestation, event: "level-lowered", level: "follows"})).toBe(true);
	for (const event of ["corrected-model", "asked-term-meaning", "authored-artifact",
		"unprompted-reasoning", "assistant-judgment", "", undefined]) {
		expect(accepts({...attestation, event}), String(event)).toBe(false);
	}
});

it("the wire levels are exactly the subject level scale", () => {
	expectTypeOf<KnowledgeRecordInput["level"]>().toEqualTypeOf<SubjectLevel>();
});

it("rejects fluent as the ceiling for a lowering", () => {
	const parsed = schema.safeParse({...attestation, event: "level-lowered"});
	expect(parsed).toMatchObject({
		success: false, error: {issues: [{path: ["level"], message: "A lowering cannot set the top level, fluent."}]},
	});
});

it("names the lock refusal and allows a fresh submission after release", async () => {
	const lock = await new NodeCorpusWriteLock().acquire("other-corpus-write");
	try {
		const result = await call(attestation);
		expect(result.structuredContent?.code).toBe("knowledge-recorder-busy");
		expect(result.structuredContent?.message).toContain("Nothing was written");
		await expect(lstat(directory)).rejects.toMatchObject({code: "ENOENT"});
	} finally {
		await lock.release();
	}
	const retry = await call({...attestation, operation_id: "record-retry"});
	expect(retry.structuredContent).toMatchObject({calibration: "exited"});
});

it("names an unavailable write lock without creating the knowledge directory", async () => {
	vi.stubEnv("CAIRN_CORPUS_WRITE_LOCK_DB", "");
	const result = await call(attestation);
	expect(result.structuredContent?.code).toBe("knowledge-recorder-unavailable");
	expect(result.structuredContent?.message).toContain("Nothing was written");
	await expect(lstat(directory)).rejects.toMatchObject({code: "ENOENT"});
});

const newTopic = {name: "Raft", corpus_slug: "raft", new_topic_confirmed: true, operator_confirmed: true};
const identityLog = () => new JsonLinesIdentityStore(join(directory, "identity.jsonl")).load();

it("creates a confirmed topic with no level and returns it again on a repeat", async () => {
	const first = await nameTopic(newTopic);
	const repeat = await nameTopic(newTopic);
	expect(repeat.structuredContent).toEqual({topicId: first.structuredContent?.topicId, alreadyRecorded: true});
	expect([...(await identityLog()).topics.values()]).toMatchObject([{id: first.structuredContent?.topicId, corpusSlug: "raft"}]);
	for (const log of ["calibration.jsonl", "observations.jsonl"]) {
		await expect(lstat(join(directory, log))).rejects.toMatchObject({code: "ENOENT"});
	}
	const read = await knowledgeReadHandler(() => Promise.resolve(scratch))({topic: {corpus_slug: "raft"}});
	const answer = JSON.parse(read.content[0].text) as {status: string; reason?: string};
	expect(answer).toMatchObject({status: "no-data"});
	expect(answer.reason).not.toBe("unknown-topic");
});

it("adds a confirmed name to a picked topic, with no observation, and audits it", async () => {
	const {structuredContent} = await nameTopic(newTopic);
	const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);
	try {
		const result = await nameTopic({name: "Raft consensus", topic_id: structuredContent?.topicId, operator_confirmed: true});
		expect(result.structuredContent).toEqual({topicId: structuredContent?.topicId, alreadyRecorded: false});
		expect(write.mock.calls.map(([line]) => String(line)).join(""))
			.toMatch(/"tool":"knowledge_name_topic".*"outcome":"knowledge-topic-named"/u);
	} finally {
		write.mockRestore();
	}
	expect([...(await identityLog()).topics.values()]).toMatchObject([{surfaceForms: ["Raft consensus"]}]);
	await expect(lstat(join(directory, "observations.jsonl"))).rejects.toMatchObject({code: "ENOENT"});
});

it("refuses an added name whose topic id is no topic id, creating nothing", async () => {
	const result = await nameUnparsed({name: "Raft", topic_id: "not-a-topic-id", operator_confirmed: true});
	expect(result.structuredContent).toMatchObject({code: "unknown-topic"});
	await expect(lstat(join(directory, "identity.jsonl"))).rejects.toMatchObject({code: "ENOENT"});
});

it("refuses either naming action without the operator's confirmation", () => {
	const added = {name: "Raft", topic_id: "11111111-1111-4111-8111-111111111111", operator_confirmed: true};
	for (const input of [newTopic, added]) {
		expect(acceptsNaming(input)).toBe(true);
		expect(acceptsNaming({...input, operator_confirmed: undefined})).toBe(false);
		expect(acceptsNaming({...input, operator_confirmed: false})).toBe(false);
	}
	expect(acceptsNaming({...newTopic, new_topic_confirmed: undefined})).toBe(false);
	expect(acceptsNaming({...added, new_topic_confirmed: true})).toBe(false);
	expect(acceptsNaming({...added, surface_forms: ["Paxos"]})).toBe(false);
});

it("refuses secret text in another name before creating the knowledge directory", async () => {
	const result = await nameTopic({...newTopic, surface_forms: ["password=" + "R".repeat(20)]});
	expect(result.structuredContent).toMatchObject({code: "knowledge-text-refused"});
	await expect(lstat(directory)).rejects.toMatchObject({code: "ENOENT"});
});

const quiz = {
	...attestation, event: "answered-question", level: "encountered",
	evidence: {question: "What does Raft elect?", answer: "A leader.", reason: "Named the role."},
	context: {kind: "calibration-run", reference: "codex:confirmed-session"},
};

const observations = async () => (await new JsonLinesObservationStore(join(directory, "observations.jsonl")).load()).observations;

const issuesOf = (input: unknown) => schema.safeParse(input).error?.issues.map(({message}) => message) ?? [];

it("the first confirmed quiz answer exits calibration and reads as measured", async () => {
	const result = await call(quiz);
	expect(result.structuredContent).toMatchObject({calibration: "exited", alreadyRecorded: false});
	const identity = await new JsonLinesIdentityStore(join(directory, "identity.jsonl")).load();
	const calibration = await new JsonLinesCalibrationStore(join(directory, "calibration.jsonl")).load(identity);
	expect([...calibration.values()]).toMatchObject([{exit: "placement-floor"}]);
	expect(await observations()).toMatchObject([{
		event: "answered-question", sourceKind: "live", observedLevel: "encountered", calibrationEra: false, context: quiz.context,
		evidence: "Question: What does Raft elect?\nAnswer: A leader.\nReason: Named the role.",
	}]);
	const read = await knowledgeReadHandler(() => Promise.resolve(scratch))({topic: {topic_id: String(result.structuredContent?.topicId)}});
	expect(JSON.parse(read.content[0].text)).toMatchObject({status: "measured", level: "encountered"});
});

it("stores different quiz answers as different evidence", async () => {
	const answers = [
		{question: "Q?", answer: "A\nReason: B", reason: "C"},
		{question: "Q?", answer: "A", reason: "B\nReason: C"},
		{question: "Q?\n  ", answer: "\nAnswer: A\n", reason: "  C\r\n  D"},
	];
	for (const evidence of answers) {
		expect((await call({...quiz, evidence})).structuredContent).toMatchObject({alreadyRecorded: false});
	}
	// Recovering every part from the stored text shows that no two answers can share one.
	const parts = (await observations()).map(({evidence}) => /^Question: (.*)\nAnswer: (.*)\nReason: (.*)$/su.exec(evidence)
		?.slice(1).map(part => part.replaceAll("\n  ", "\n")));
	expect(parts).toEqual(answers.map(({question, answer, reason}) => [question, answer, reason]));
});

it("records an I do not know answer as new", async () => {
	const result = await call({...quiz, level: "new", evidence: {...quiz.evidence, answer: "I do not know."}});
	expect(result.isError).toBeUndefined();
	expect(await observations()).toMatchObject([{observedLevel: "new"}]);
});

it("refuses a quiz answer in a conversation and a statement in a calibration run", () => {
	expect(accepts(quiz)).toBe(true);
	expect(accepts({...quiz, event: "prompted-elaboration", level: "follows"})).toBe(true);
	for (const event of ["answered-question", "prompted-elaboration"]) {
		expect(issuesOf({...quiz, event, level: "encountered", context: attestation.context}))
			.toEqual(["A quiz answer is accepted only in a calibration-run context."]);
	}
	for (const event of ["attested", "level-lowered"]) {
		expect(issuesOf({...attestation, event, level: "follows", context: quiz.context}))
			.toEqual(["An attestation or lowering is accepted only in a conversation-session context."]);
	}
});

it("refuses a quiz answer above its level or on a term", () => {
	for (const [event, levels] of [["answered-question", ["follows", "fluent"]], ["prompted-elaboration", ["new", "fluent"]]] as const) {
		for (const level of levels) expect(accepts({...quiz, event, level}), `${event} ${level}`).toBe(false);
		const subject = {kind: "term-in-topic", topic: {name: "Raft"}, written_form: "leader"};
		expect(issuesOf({...quiz, event, subject})).toEqual(["A term in a topic is accepted for a lowering."]);
	}
});

it("names each part a quiz answer leaves out", () => {
	for (const part of ["question", "answer", "reason"] as const) {
		const evidence = {...quiz.evidence, [part]: undefined};
		expect(issuesOf({...quiz, evidence})).toEqual([`A quiz answer needs its ${part}.`]);
	}
	expect(issuesOf({...quiz, evidence: "A leader."})).toEqual(["A quiz answer needs its question, answer, reason."]);
	expect(accepts({...attestation, evidence: quiz.evidence})).toBe(false);
});

it("refuses a caller that sends the placement floor", () => {
	expect(accepts({...quiz, placementFloor: true})).toBe(false);
});

it("names a quiz answer's source as live in the audit line", async () => {
	const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);
	try {
		await call(quiz);
		expect(write.mock.calls.map(([line]) => String(line)).join("")).toContain('"tool":"knowledge_record","source":"live"');
	} finally {
		write.mockRestore();
	}
});

it("refuses secret text in a quiz answer before creating the knowledge directory", async () => {
	const fakeCredential = "password=" + "R".repeat(20);
	const result = await call({...quiz, evidence: {...quiz.evidence, answer: fakeCredential}});
	expect(result.structuredContent).toMatchObject({code: "knowledge-text-refused"});
	await expect(lstat(directory)).rejects.toMatchObject({code: "ENOENT"});
});
