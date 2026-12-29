#!/usr/bin/env node
import assert from "node:assert/strict";
import {chmod, mkdir, mkdtemp, open, readFile, realpath, rm, writeFile} from "node:fs/promises";
import {connect, createServer} from "node:net";
import {tmpdir} from "node:os";
import {isAbsolute, join, relative, sep} from "node:path";
import {loadConfig, resolveCorpusRelaySocketPath} from "@cairn/contract/config";
import {knowledgeRecordReceiptSchema, parseCorpusRelayLocalReply} from "@cairn/contract/fleet";
import {JsonLinesCalibrationStore, JsonLinesIdentityStore, JsonLinesObservationStore, isTopicId} from "@cairn/knowledge-model";

import {cairnConfig} from "../test/support.mts";
import {connectBundle, createHostReadRelay, report, scratchPublisher} from "./smoke-support.mts";

const query = "alder calibration marker";

if (process.argv[2] !== undefined) {
	const [mode, path, runId, sourceId] = process.argv.slice(2);
	assert.ok(path && runId, "Usage: knowledge-record.smoke.mts member|upgrade <test config home> <run ID>, or readback <test corpus> <topic ID> <source ID>");
	const scratch = await realpath(path);
	const inside = relative(await realpath(tmpdir()), scratch);
	assert.ok(inside && !isAbsolute(inside) && inside !== ".." && !inside.startsWith(`..${sep}`), "Use a fixture folder under the system temp directory");
	if (mode === "member" || mode === "upgrade") await relaySmoke(mode, scratch, runId);
	else if (mode === "readback" && sourceId !== undefined) await readback(scratch, runId, sourceId);
	else assert.fail("Unknown knowledge smoke mode or missing source ID");
	await new Promise<void>((resolve, reject) => { process.stdout.write("", error => error ? reject(error) : resolve()); });
	process.exit(0);
}

function attestation(topic: Record<string, unknown>, operationId: string) {
	return {name: "knowledge_record", arguments: {
		subject: {kind: "topic", topic}, event: "attested", level: "fluent", evidence: query,
		context: {kind: "conversation-session", reference: "codex:knowledge-record-smoke-session"},
		operation_id: operationId,
	}};
}

// The read tool's own reply, so a member run proves the host derived it.
async function assertReadsBack(client: Awaited<ReturnType<typeof connectBundle>>, topic: Record<string, unknown>, topicId: unknown): Promise<unknown> {
	const read = await client.callTool({name: "knowledge_read", arguments: {topic}});
	assert.notEqual(read.isError, true, JSON.stringify(read));
	const [block] = read.content as {text: string}[];
	const estimate = JSON.parse(block.text) as Record<string, unknown>;
	assert.partialDeepStrictEqual(estimate, {status: "measured", level: "fluent", subject: {kind: "topic", topicId},
		evidence: [{evidence: query}]});
	return estimate;
}

async function readback(root: string, topicId: string, sourceId: string): Promise<void> {
	assert.ok(isTopicId(topicId));
	const folder = join(root, "_knowledge");
	const identity = await new JsonLinesIdentityStore(join(folder, "identity.jsonl")).load();
	assert.ok(identity.topics.has(topicId));
	const calibration = await new JsonLinesCalibrationStore(join(folder, "calibration.jsonl")).load(identity);
	assert.equal(calibration.get(topicId)?.exit, "attested");
	const observations = (await new JsonLinesObservationStore(join(folder, "observations.jsonl")).load())
		.observations.filter(item => item.subject.topicId === topicId);
	assert.equal(observations.length, 1);
	assert.partialDeepStrictEqual(observations[0], {sourceId, event: "attested", calibrationEra: false});
	report("READBACK PASS", {topicId, sourceId, transitions: 1, observations: observations.length});
}

async function relaySmoke(mode: "member" | "upgrade", configHome: string, runId: string): Promise<void> {
	const configPath = join(configHome, "cairn", "config.json");
	const config = await loadConfig({configPath});
	assert.ok(config.corpus.canonicalNodeId && config.corpus.canonicalNodeId !== config.daemon.nodeId && config.connector);
	const statement = (attempt: string) => attestation({name: `Consensus relay ${runId}`, new_topic_confirmed: true}, `knowledge-smoke:${runId}:${attempt}`);
	const environment = {PATH: process.env.PATH ?? "", HOME: configHome, USERPROFILE: configHome,
		XDG_CONFIG_HOME: configHome, CAIRN_DISABLE_DENSE: "1"};
	if (mode === "upgrade") {
		const client = await connectBundle(environment);
		try {
			const result = await client.callTool(statement("upgrade"));
			assert.equal(result.isError, true);
			assert.partialDeepStrictEqual(result.structuredContent, {code: "knowledge-record-upgrade-required",
				message: "Upgrade this machine's connector to record knowledge. Nothing was sent."});
			report("UPGRADE PASS", result.structuredContent);
			const read = await client.callTool({name: "knowledge_read", arguments: {topic: {name: `Consensus relay ${runId}`}}});
			assert.equal(read.isError, true);
			assert.match(JSON.stringify(read.content), /\[knowledge-read-upgrade-required\] Upgrade this machine's connector to read knowledge\./u);
			report("READ UPGRADE PASS", read.content);
		} finally {
			await client.close();
		}
		return;
	}
	const proxyHome = await mkdtemp(join(tmpdir(), "kr-"));
	const stateRoot = join(proxyHome, "state");
	const realSocket = resolveCorpusRelaySocketPath(config.connector.paths.stateRoot);
	const mockSocket = resolveCorpusRelaySocketPath(stateRoot);
	let landed: unknown;
	let proxyFailure: unknown;
	const proxy = createServer(member => {
		const connector = connect(realSocket);
		let response = "";
		member.on("error", error => connector.destroy(error));
		connector.on("error", error => { proxyFailure = error; member.destroy(); });
		member.pipe(connector);
		connector.setEncoding("utf8");
		connector.on("data", (text: string) => { response += text; });
		connector.on("end", () => {
			try {
				const reply = parseCorpusRelayLocalReply(response.trim());
				assert.equal(reply.result.outcome, "knowledge-recorded");
				landed = reply.result.receipt;
			} catch (error) { proxyFailure = error; }
			member.end();
		});
	});
	try {
		const input = JSON.parse(await readFile(configPath, "utf8")) as {connector: {paths: Record<string, unknown>}};
		await mkdir(stateRoot, {recursive: true});
		await mkdir(join(proxyHome, "cairn"));
		await writeFile(join(proxyHome, "cairn", "config.json"), JSON.stringify({...input,
			connector: {...input.connector, paths: {...input.connector.paths, stateRoot}}}), {mode: 0o600});
		await new Promise<void>((resolve, reject) => { proxy.once("error", reject); proxy.listen(mockSocket, resolve); });
		const losingClient = await connectBundle({...environment, XDG_CONFIG_HOME: proxyHome});
		let original: unknown;
		try {
			const lost = await losingClient.callTool(statement("lost"));
			if (proxyFailure !== undefined) throw new Error("The relay fixture failed to receive a receipt", {cause: proxyFailure});
			assert.equal(lost.isError, true);
			assert.partialDeepStrictEqual(lost.structuredContent, {code: "delivery-unconfirmed"});
			assert.match(JSON.stringify(lost.structuredContent), /new operation_id/u);
			original = knowledgeRecordReceiptSchema.parse(landed);
			assert.partialDeepStrictEqual(original, {calibration: "exited", alreadyRecorded: false});
			report("LOST REPLY", original);
		} finally {
			await losingClient.close();
		}
		const client = await connectBundle(environment);
		try {
			const retry = await client.callTool(statement("retry"));
			assert.notEqual(retry.isError, true, JSON.stringify(retry));
			const receipt = knowledgeRecordReceiptSchema.parse(original);
			assert.partialDeepStrictEqual(retry.structuredContent, {topicId: receipt.topicId, sourceId: receipt.sourceId,
				alreadyRecorded: true, operationId: `knowledge-smoke:${runId}:retry`});
			report("RESUBMISSION PASS", retry.structuredContent);
			report("MEMBER READ PASS", await assertReadsBack(client, {topic_id: receipt.topicId}, receipt.topicId));
		} finally {
			await client.close();
		}
	} finally {
		if (proxy.listening) await new Promise<void>((resolve, reject) => { proxy.close(error => error ? reject(error) : resolve()); });
		await rm(proxyHome, {recursive: true, force: true});
	}
}

const publisher = await scratchPublisher("knowledge-record-smoke");
const knowledge = join(publisher.authoringRoot, "_knowledge");
const observationsPath = join(knowledge, "observations.jsonl");
const identityStore = new JsonLinesIdentityStore(join(knowledge, "identity.jsonl"));
const calibrationStore = new JsonLinesCalibrationStore(join(knowledge, "calibration.jsonl"));
const observationStore = new JsonLinesObservationStore(observationsPath);
const publicNote = "_global/personal/cairn/calibration-note.md";
const privateNote = "hidden-calibration-note.md";

try {
	const relay = await createHostReadRelay();
	const configHome = join(publisher.directory, "config-home");
	await mkdir(join(configHome, "cairn"), {recursive: true});
	await writeFile(join(configHome, "cairn", "config.json"), JSON.stringify(cairnConfig({
		nodeId: "smoke-host", canonicalNodeId: "smoke-host", sidecarPort: 8420,
		corpusRoot: join(publisher.directory, "corpus-home"), authoringRoot: publisher.authoringRoot,
		connectorStateRoot: relay.stateRoot, corpusPublisher: relay.corpusPublisher,
	})));
	await mkdir(join(publisher.authoringRoot, "_global/personal/cairn"), {recursive: true});
	await writeFile(join(publisher.authoringRoot, publicNote), `# ${query}\n`);
	await mkdir(knowledge);
	await writeFile(join(knowledge, privateNote), `# ${query}\n`);
	const hostEnvironment = {PATH: process.env.PATH ?? "", XDG_CONFIG_HOME: configHome, ...publisher.environment};
	await relay.startReader(hostEnvironment);
	const client = await connectBundle(hostEnvironment);
	try {
		const recorded = await client.callTool(attestation({name: "Raft", corpus_slug: "raft", new_topic_confirmed: true}, "smoke-record-first"));
		assert.equal(recorded.isError, undefined, JSON.stringify(recorded));
		const receipt = recorded.structuredContent as Record<string, unknown> | undefined;
		assert.ok(receipt);
		const firstTopic = receipt.topicId;
		assert.ok(isTopicId(firstTopic));
		assert.equal(typeof receipt.sourceId, "string");
		const initialIdentity = await identityStore.load();
		assert.equal(initialIdentity.topics.size, 1);
		assert.equal(initialIdentity.topics.get(firstTopic)?.displayName, "Raft");
		assert.equal((await calibrationStore.load(initialIdentity)).get(firstTopic)?.exit, "attested");
		const initial = await observationStore.load();
		assert.equal(initial.observations.length, 1);
		assert.partialDeepStrictEqual(initial.observations[0], {
			subject: {kind: "topic", topicId: firstTopic}, sourceId: receipt.sourceId,
			evidence: query, event: "attested", sourceKind: "self-report", calibrationEra: false,
		});
		report("ATTESTATION", {topicId: firstTopic, sourceId: receipt.sourceId});
		report("HOST READ PASS", await assertReadsBack(client, {corpus_slug: "raft"}, firstTopic));

		await chmod(observationsPath, 0o444);
		let recoveryTopic: unknown;
		try {
			await assert.rejects(async () => {
				const writable = await open(observationsPath, "a");
				await writable.close();
			}, "The test account must be denied append access to the read-only log");
			const failed = await client.callTool(attestation({name: "Paxos", corpus_slug: "paxos", new_topic_confirmed: true}, "smoke-record-fail"));
			assert.equal(failed.isError, true, JSON.stringify(failed));
			const failure = failed.structuredContent as Record<string, unknown> | undefined;
			assert.equal(failure?.code, "exit-observation-not-recorded", JSON.stringify(failed));
			recoveryTopic = failure?.topicId;
			assert.ok(isTopicId(recoveryTopic));
			assert.equal((await calibrationStore.load(await identityStore.load())).get(recoveryTopic)?.exit, "attested");
			assert.deepEqual((await observationStore.load()).observations, initial.observations);
		} finally {
			await chmod(observationsPath, 0o600);
		}
		const retried = await client.callTool(attestation({topic_id: recoveryTopic}, "smoke-record-retry"));
		assert.equal(retried.isError, undefined, JSON.stringify(retried));
		assert.partialDeepStrictEqual(retried.structuredContent, {topicId: recoveryTopic, calibration: "exited", alreadyRecorded: false});
		const transitions = await calibrationStore.load(await identityStore.load());
		assert.equal(transitions.size, 2);
		const observationCount = (await observationStore.load()).observations.filter((entry) => entry.subject.topicId === recoveryTopic).length;
		assert.equal(observationCount, 1);
		const transitionLines = (await readFile(join(knowledge, "calibration.jsonl"), "utf8")).trimEnd().split("\n");
		assert.equal(transitionLines.length, 2);
		report("RECOVERY", {topicId: recoveryTopic, transitions: 1, observations: observationCount});

		const search = await client.callTool({name: "aidb_search", arguments: {query, regex: true}});
		assert.equal(search.isError, undefined, JSON.stringify(search));
		const hits = JSON.stringify(search.content);
		assert.ok(hits.includes(publicNote), hits);
		assert.ok(!hits.includes("_knowledge/") && !hits.includes(privateNote), hits);
		report("SEARCH", "Visible document found. Knowledge files excluded.");
		report("RESULT", "PASS");
	} finally {
		await client.close();
		await relay.close();
	}
} finally {
	await rm(publisher.directory, {recursive: true, force: true});
}
