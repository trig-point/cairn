import {appendFile, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import type {KnowledgeReadInput} from "@cairn/contract/fleet";
import {
	IdentityStoreReadError, JsonLinesCalibrationStore, JsonLinesIdentityStore, JsonLinesObservationStore, mintTermId, mintTopicId,
	recordKnowledgeStatement, type IdentityEvent,
} from "@cairn/knowledge-model";
import type {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js";
import type {CallToolResult} from "@modelcontextprotocol/sdk/types.js";
import {afterEach, beforeEach, expect, it, vi} from "vitest";

import {shortHostname} from "./corpus-write-guard.ts";
import {NodeCorpusWriteLock} from "./corpus-write-lock-node.ts";
import {CorpusReadRefusedError} from "./errors.ts";
import {knowledgeReadHandler} from "./knowledge-read.ts";
import {registerKnowledgeRecord} from "./knowledge-record.ts";

let scratch: string;
let directory: string;

beforeEach(async () => {
	scratch = await realpath(await mkdtemp(join(tmpdir(), "cairn-knowledge-read-")));
	directory = join(scratch, "_knowledge");
	vi.stubEnv("CAIRN_CORPUS_WRITE_LOCK_DB", join(scratch, "coordinator", "write-lock.sqlite"));
});

afterEach(async () => {
	vi.unstubAllEnvs();
	await rm(scratch, {recursive: true, force: true});
});

async function read(input: KnowledgeReadInput) {
	const result = await knowledgeReadHandler(() => Promise.resolve(scratch))(input);
	const text = result.content[0].text;
	return "isError" in result ? {error: result.structuredContent.code} : JSON.parse(text) as Record<string, unknown>;
}

function stores() {
	return {
		identityStore: new JsonLinesIdentityStore(join(directory, "identity.jsonl")),
		calibrationStore: new JsonLinesCalibrationStore(join(directory, "calibration.jsonl")),
		observationStore: new JsonLinesObservationStore(join(directory, "observations.jsonl")),
	};
}

async function identity(...events: IdentityEvent[]) {
	await mkdir(directory, {recursive: true});
	for (const event of events) await stores().identityStore.append(event);
}

// The store refuses some lines an older log may hold, so those are written directly.
async function appendIdentityLine(line: string) {
	await mkdir(directory, {recursive: true});
	await appendFile(join(directory, "identity.jsonl"), `${line}\n`);
}

function topicCreated(displayName: string, corpusSlug: string | null = null) {
	return {type: "topic-created", topicId: mintTopicId(), displayName, surfaceForms: [], corpusSlug} as const;
}

async function attest(evidence = "I work with Raft.") {
	await mkdir(directory, {recursive: true});
	return recordKnowledgeStatement({...stores(), mintTopicId, mintTermId, now: () => new Date()}, {
		subject: {kind: "topic", topic: {name: "Raft", corpusSlug: "raft", newTopicConfirmed: true}},
		event: "attested", level: "fluent", evidence, context: {kind: "conversation-session", reference: "codex:confirmed-session"},
	});
}

async function folderBytes() {
	// reads.jsonl is the only file a read appends to.
	const names = (await readdir(directory)).filter((name) => name !== "reads.jsonl").sort();
	return Promise.all(names.map(async (name) => [name, await readFile(join(directory, name), "utf8")]));
}

it("reads a recorded statement back by id, slug and name with its level and the operator's words", async () => {
	const {topicId} = await attest();
	const before = await folderBytes();
	for (const topic of [{topic_id: topicId}, {corpus_slug: "raft"}, {name: "raft"}]) {
		expect(await read({topic})).toMatchObject({
			status: "measured", level: "fluent", foldVersion: 1, subject: {kind: "topic", topicId},
			confidence: {meetsFloor: true}, retrievability: {isLow: false}, evidence: [{evidence: "I work with Raft."}],
		});
	}
	expect(await folderBytes()).toEqual(before);
});

it("reads a missing folder and a folder without an identity log as no data and creates nothing", async () => {
	const missing = {status: "no-data", reason: "no-knowledge-log"};
	expect(await read({topic: {name: "Raft"}})).toEqual(missing);
	await expect(lstat(directory)).rejects.toMatchObject({code: "ENOENT"});
	await mkdir(directory);
	expect(await read({topic: {name: "Raft"}})).toEqual(missing);
	expect(await readdir(directory)).toEqual([]);
});

it("reads an unknown subject and an uncalibrated topic as no data with a reason, never a level", async () => {
	const paxos = topicCreated("Paxos");
	await identity(paxos);
	const before = await folderBytes();
	const unknown = {status: "no-data", reason: "unknown-topic"};
	for (const topic of [{name: "Raft"}, {corpus_slug: "raft"}, {topic_id: mintTopicId()}]) {
		expect(await read({topic})).toEqual(unknown);
	}
	expect(await read({topic: {name: "Paxos"}, written_form: "ballot"})).toEqual({status: "no-data", reason: "unknown-term", topicId: paxos.topicId});
	const uncalibrated = await read({topic: {name: "Paxos"}});
	expect(uncalibrated).toMatchObject({status: "no-data", reason: "uncalibrated-topic"});
	expect(uncalibrated).not.toHaveProperty("level");
	expect(await folderBytes()).toEqual(before);
});

it("returns a term's estimate and its familiarity as separate fields", async () => {
	const {topicId} = await attest();
	const termId = mintTermId();
	await identity({type: "term-created", termId, writtenForm: "quorum", topicIds: [topicId]},
		{type: "term-in-topic-asserted", termId, topicId});
	expect(await read({topic: {topic_id: topicId}, written_form: "Quorum"})).toMatchObject({
		status: "measured", level: "fluent", inherited: true, subject: {kind: "term-in-topic", termId, topicId},
		termFamiliarity: {status: "no-data", reason: "no-eligible-evidence"},
	});
});

it("names an ambiguous topic with its candidates and a slug that disagrees with the name", async () => {
	const first = topicCreated("Consensus", "consensus");
	const second = topicCreated("Consensus");
	await identity(first);
	await appendIdentityLine(JSON.stringify(second));
	expect(await read({topic: {name: "consensus"}})).toEqual({status: "ambiguous-topic", candidateTopicIds: [first.topicId, second.topicId]});
	expect(await read({topic: {topic_id: second.topicId, corpus_slug: "consensus"}}))
		.toEqual({status: "conflicting-topic-identity", candidateTopicIds: [second.topicId, first.topicId]});
});

it("redacts a secret that reached the evidence in the log", async () => {
	const {topicId} = await attest("password=" + "R".repeat(20));
	const answer = JSON.stringify(await read({topic: {topic_id: topicId}}));
	expect(answer).toContain("measured");
	expect(answer).not.toContain("R".repeat(20));
});

it("names a held lock and an unavailable lock instead of answering", async () => {
	await attest();
	const lock = await new NodeCorpusWriteLock().acquire("other-corpus-write");
	try {
		expect(await read({topic: {name: "Raft"}})).toEqual({error: "knowledge-reader-busy"});
	} finally {
		await lock.release();
	}
	// A second connection stands in for a writer in another process, which the in-process queue cannot see.
	const otherProcess = new DatabaseSync(join(scratch, "coordinator", "write-lock.sqlite"));
	try {
		otherProcess.exec("BEGIN IMMEDIATE");
		expect(await read({topic: {name: "Raft"}})).toEqual({error: "knowledge-reader-busy"});
	} finally {
		otherProcess.close();
	}
	vi.stubEnv("CAIRN_CORPUS_WRITE_LOCK_DB", "");
	expect(await read({topic: {name: "Raft"}})).toEqual({error: "knowledge-reader-unavailable"});
});

it("answers two overlapping reads from one process", async () => {
	await attest();
	const topic = {name: "Raft"};
	const measured = {status: "measured", level: "fluent"};
	expect(await Promise.all([read({topic}), read({topic})])).toMatchObject([measured, measured]);
});

it("lands a record started during a read", async () => {
	await attest();
	const configPath = join(scratch, "publisher.json");
	await writeFile(configPath, JSON.stringify({
		corpusHome: join(scratch, "corpus-home"), fetchIntervalMinutes: 5, freshnessWindowMinutes: 15,
		canonical: {host: shortHostname(), authoringRoot: scratch},
	}));
	vi.stubEnv("AIDB_CORPUS_CONFIG", configPath);
	let record: ((input: unknown) => Promise<CallToolResult>) | undefined;
	const server = {registerTool: (_name: string, _config: unknown, callback: typeof record) => {record = callback;}};
	registerKnowledgeRecord(server as unknown as McpServer, () => Promise.resolve(scratch));
	const [answer, receipt] = await Promise.all([read({topic: {name: "Raft"}}), record!({
		subject: {kind: "topic", topic: {name: "Raft"}}, event: "level-lowered", level: "follows", evidence: "I only follow it.",
		context: {kind: "conversation-session", reference: "codex:later-session"},
	})]);
	expect(answer).toMatchObject({status: "measured"});
	expect(receipt.isError).toBeUndefined();
	expect(receipt.structuredContent).toMatchObject({alreadyRecorded: false});
});

it("names a damaged log and a linked folder instead of answering", async () => {
	await mkdir(directory);
	await writeFile(join(directory, "identity.jsonl"), "{torn");
	expect(await read({topic: {name: "Raft"}})).toEqual({error: "knowledge-log-corrupt"});
	await rm(directory, {recursive: true});
	await symlink(scratch, directory, process.platform === "win32" ? "junction" : "dir");
	expect(await read({topic: {name: "Raft"}})).toEqual({error: "knowledge-log-unreadable"});
});

it("names a host root refusal without repeating its details", async () => {
	const refused = knowledgeReadHandler(() => Promise.reject(new CorpusReadRefusedError("AUTHORING_ROOT_INVALID", [join(scratch, "private-value")])));
	const result = await refused({topic: {name: "Raft"}});
	expect(result).toMatchObject({isError: true, structuredContent: {code: "knowledge-read-refused"}});
	expect(JSON.stringify(result)).not.toContain("private-value");
});

it("gives a damaged log and a refused root their own codes and records the cause", async () => {
	await mkdir(directory);
	await writeFile(join(directory, "identity.jsonl"), "{torn");
	const lines: string[] = [];
	vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {lines.push(String(chunk)); return true;});
	const damaged = await knowledgeReadHandler(() => Promise.resolve(scratch))({topic: {name: "Raft"}});
	const refused = await knowledgeReadHandler(() => Promise.reject(new CorpusReadRefusedError("AUTHORING_ROOT_INVALID")))({topic: {name: "Raft"}});
	const denied = new IdentityStoreReadError("identity.jsonl", Object.assign(new Error("denied"), {code: "EACCES"}));
	await knowledgeReadHandler(() => Promise.reject(denied))({topic: {name: "Raft"}});
	vi.restoreAllMocks();
	expect(lines.join("")).toContain("(EACCES)");
	expect(damaged).toMatchObject({structuredContent: {code: "knowledge-log-corrupt"}});
	expect(refused).toMatchObject({structuredContent: {code: "knowledge-read-refused"}});
	expect(JSON.stringify(refused)).toContain("(authoring-root-invalid)");
	const audit = lines.find((line) => line.includes("knowledge-log-read-failed"));
	expect(audit).toContain("IdentityStoreCorruptionError");
});

async function assertedTerm(writtenForm: string, topicId: ReturnType<typeof mintTopicId>) {
	const termId = mintTermId();
	await identity({type: "term-created", termId, writtenForm, topicIds: [topicId]},
		{type: "term-in-topic-asserted", termId, topicId});
	return termId;
}

it("reads a topic and a term in it by the one name they share", async () => {
	const {topicId} = await attest();
	const termId = await assertedTerm("Raft", topicId);
	expect(await read({topic: {name: "raft"}})).toMatchObject({status: "measured", subject: {kind: "topic", topicId}});
	expect(await read({topic: {name: "raft"}, written_form: "Raft"}))
		.toMatchObject({status: "measured", subject: {kind: "term-in-topic", termId, topicId}});
});

it("reads a name only a term holds as an unknown topic and says which topic holds the term", async () => {
	const paxos = topicCreated("Paxos");
	await identity(paxos);
	await assertedTerm("ballot", paxos.topicId);
	expect(await read({topic: {name: "Ballot"}}))
		.toEqual({status: "no-data", reason: "unknown-topic", message: "Ballot is a term in topic Paxos"});
});

it("lists the topics by name for an unknown subject, and nothing extra without list_topics", async () => {
	const zookeeper = topicCreated("Zookeeper");
	const paxos = {...topicCreated("Paxos", "paxos"), surfaceForms: ["Synod"]};
	await identity(zookeeper, paxos);
	expect(await read({topic: {name: "Raft"}, list_topics: true})).toEqual({
		status: "no-data", reason: "unknown-topic", topicsLeftOut: 0, termMatches: [], matchedTopics: [], topics: [
			{topicId: paxos.topicId, name: "Paxos", corpusSlug: "paxos", otherNames: ["Synod"]},
			{topicId: zookeeper.topicId, name: "Zookeeper", corpusSlug: null, otherNames: []},
		],
	});
	expect(await read({topic: {name: "Raft"}, list_topics: false})).toEqual({status: "no-data", reason: "unknown-topic"});
});

it("leaves topics past the count limit out of the list and says how many", async () => {
	await identity(...Array.from({length: 203}, (_, index) => topicCreated(`Topic ${String(index).padStart(3, "0")}`)));
	const answer = await read({topic: {name: "Raft"}, list_topics: true}) as {topics: {name: string}[]; topicsLeftOut: number};
	expect([answer.topics.length, answer.topics.at(-1)?.name, answer.topicsLeftOut]).toEqual([200, "Topic 199", 3]);
});

it("leaves a topic past the byte limit out of the list and keeps the ones that fit", async () => {
	const wide = (name: string) => ({...topicCreated(name), surfaceForms: ["a".repeat(15_000), "b".repeat(15_000)]});
	await identity(wide("Alpha"));
	for (const name of ["Beta", "Gamma"]) await appendIdentityLine(JSON.stringify(wide(name)));
	await identity(topicCreated("Zeta"));
	const answer = await read({topic: {name: "Raft"}, list_topics: true}) as {topics: {name: string}[]; topicsLeftOut: number};
	// Two wide topics fit under 64 KiB; the third does not, and the small one behind it still does.
	expect([answer.topics.map((topic) => topic.name), answer.topicsLeftOut]).toEqual([["Alpha", "Beta", "Zeta"], 1]);
});

it("answers a list request with an empty list when there is no knowledge log", async () => {
	const empty = {status: "no-data", reason: "no-knowledge-log", topics: [], topicsLeftOut: 0, termMatches: [], matchedTopics: []};
	expect(await read({topic: {name: "Raft"}, list_topics: true})).toEqual(empty);
	await mkdir(directory);
	expect(await read({topic: {name: "Raft"}, list_topics: true})).toEqual(empty);
});

it("carries a term match beside a matched topic", async () => {
	const {topicId} = await attest();
	const paxos = topicCreated("Paxos");
	await identity(paxos);
	const termId = await assertedTerm("Raft", paxos.topicId);
	expect(await read({topic: {name: "raft"}, list_topics: true})).toMatchObject({
		status: "measured", matchedTopics: [{topicId, name: "Raft"}],
		termMatches: [{termId, writtenForm: "Raft", topics: [{topicId: paxos.topicId, name: "Paxos"}]}],
	});
});

it("names the topics of an ambiguous and a conflicting answer", async () => {
	const first = topicCreated("Consensus", "consensus");
	const second = topicCreated("Consensus");
	await identity(first);
	await appendIdentityLine(JSON.stringify(second));
	const both = [{topicId: first.topicId, name: "Consensus"}, {topicId: second.topicId, name: "Consensus"}];
	expect(await read({topic: {name: "consensus"}, list_topics: true}))
		.toMatchObject({status: "ambiguous-topic", matchedTopics: both});
	expect(await read({topic: {topic_id: second.topicId, corpus_slug: "consensus"}, list_topics: true}))
		.toMatchObject({status: "conflicting-topic-identity", matchedTopics: [both[1], both[0]]});
});

it("redacts a secret in a listed name, other name and term", async () => {
	const secret = "password=" + "R".repeat(20);
	const topic = {...topicCreated(`Vault ${secret}`), surfaceForms: [secret]};
	await identity(topic);
	await assertedTerm(secret, topic.topicId);
	const answer = await read({topic: {name: secret}, list_topics: true});
	expect(answer).toMatchObject({topicsLeftOut: 0, termMatches: [{topics: [{topicId: topic.topicId}]}]});
	expect(JSON.stringify(answer)).not.toContain("R".repeat(20));
});

async function recorded() {
	const text = await readFile(join(directory, "reads.jsonl"), "utf8");
	return text.trimEnd().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
}

it("answers a read on a stopped host but records nothing", async () => {
	await attest();
	await read({topic: {name: "Raft"}});
	const before = await recorded();
	vi.stubEnv("XDG_STATE_HOME", join(scratch, "state"));
	await mkdir(join(scratch, "state", "cairn"), {recursive: true});
	await writeFile(join(scratch, "state", "cairn", "host-fault.json"), "{");
	expect(await read({topic: {name: "Raft"}})).toMatchObject({status: "measured"});
	expect(await recorded()).toStrictEqual(before);
});

it("records one line for each answered topic and term read, with ids, status and level", async () => {
	const {topicId} = await attest();
	const termId = await assertedTerm("quorum", topicId);
	await read({topic: {name: "Raft"}});
	await read({topic: {name: "Raft"}, written_form: "Quorum"});
	const lines = await recorded();
	const time = expect.stringMatching(/^\d{4}-\d\d-\d\dT/u) as unknown;
	expect(lines).toEqual([
		{time, subject: {topicId}, status: "measured", level: "fluent"},
		{time, subject: {topicId, termId}, status: "measured", level: "fluent"},
	]);
	expect(JSON.stringify(lines)).not.toContain("I work with Raft.");
});

it("records what an unmatched read asked for, redacted and without a level", async () => {
	await identity(topicCreated("Paxos"));
	await read({topic: {name: "password=" + "R".repeat(20), corpus_slug: "raft"}, written_form: "ballot"});
	const [line] = await recorded();
	expect(line).toMatchObject({status: "no-data", subject: {corpusSlug: "raft", writtenForm: "ballot"}});
	expect(line).not.toHaveProperty("level");
	expect(line?.subject).toHaveProperty("name");
	expect(JSON.stringify(line)).not.toContain("R".repeat(20));
});

it("records no line for a refused or failed read", async () => {
	await attest();
	await read({topic: {name: "Raft"}});
	const lock = await new NodeCorpusWriteLock().acquire("other-corpus-write");
	try {
		await read({topic: {name: "Raft"}});
	} finally {
		await lock.release();
	}
	await writeFile(join(directory, "calibration.jsonl"), "{torn\n");
	expect(await read({topic: {name: "Raft"}})).toEqual({error: "knowledge-log-corrupt"});
	expect(await recorded()).toHaveLength(1);
});

it("answers the same and audits one line when the read cannot be recorded", async () => {
	await attest();
	await mkdir(join(directory, "reads.jsonl"));
	const lines: string[] = [];
	vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {lines.push(String(chunk)); return true;});
	const answer = await read({topic: {name: "Raft"}});
	vi.restoreAllMocks();
	expect(answer).toMatchObject({status: "measured", level: "fluent"});
	expect(lines.filter((line) => line.includes("knowledge-read-count-failed"))).toHaveLength(1);
});
