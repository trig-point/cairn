#!/usr/bin/env node
import assert from "node:assert/strict";
import {chmod, mkdir, open, readFile, rm, writeFile} from "node:fs/promises";
import {join} from "node:path";
import {JsonLinesCalibrationStore, JsonLinesIdentityStore, JsonLinesObservationStore, isTopicId} from "@cairn/knowledge-model";

import {cairnConfig} from "../test/support.mts";
import {connectBundle, report, scratchPublisher} from "./smoke-support.mts";

const publisher = await scratchPublisher("knowledge-record-smoke");
const knowledge = join(publisher.authoringRoot, "_knowledge");
const observationsPath = join(knowledge, "observations.jsonl");
const identityStore = new JsonLinesIdentityStore(join(knowledge, "identity.jsonl"));
const calibrationStore = new JsonLinesCalibrationStore(join(knowledge, "calibration.jsonl"));
const observationStore = new JsonLinesObservationStore(observationsPath);
const query = "alder calibration marker";
const publicNote = "_global/personal/cairn/calibration-note.md";
const privateNote = "hidden-calibration-note.md";

function attestation(topic: Record<string, unknown>, operationId: string) {
	return {name: "knowledge_record", arguments: {
		subject: {kind: "topic", topic}, event: "attested", level: "fluent", evidence: query,
		context: {kind: "conversation-session", reference: "codex:knowledge-record-smoke-session"},
		operation_id: operationId,
	}};
}

try {
	const configHome = join(publisher.directory, "config-home");
	await mkdir(join(configHome, "cairn"), {recursive: true});
	await writeFile(join(configHome, "cairn", "config.json"), JSON.stringify(cairnConfig({
		nodeId: "smoke-host", canonicalNodeId: "smoke-host", sidecarPort: 8420,
		corpusRoot: join(publisher.directory, "corpus-home"), authoringRoot: publisher.authoringRoot,
	})));
	await mkdir(join(publisher.authoringRoot, "_global/personal/cairn"), {recursive: true});
	await writeFile(join(publisher.authoringRoot, publicNote), `# ${query}\n`);
	await mkdir(knowledge);
	await writeFile(join(knowledge, privateNote), `# ${query}\n`);
	const client = await connectBundle({PATH: process.env.PATH ?? "", XDG_CONFIG_HOME: configHome, ...publisher.environment});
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
	}
} finally {
	await rm(publisher.directory, {recursive: true, force: true});
}
