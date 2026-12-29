import assert from "node:assert/strict";
import {mkdir, rm, writeFile} from "node:fs/promises";
import {join} from "node:path";
import {after, test} from "node:test";

import type {CorpusPublicationResult} from "@cairn/contract";
import type {RetryClock} from "@cairn/contract/connect-retry";
import {PUBLICATION_REPORT_FILENAME, serializePublicationReport} from "@cairn/corpus-core/publication";

import {askPublication, askPublicationWithRetry, type AskTimers} from "../src/forward/publication-client.ts";
import type {SidecarTarget} from "../src/forward/route.ts";
import {createPublicationReader} from "../src/publication.ts";
import {cairnConfig, configHome, fakeSidecar, LOOPBACK_HOST, SIDECAR_AUTH_TOKEN, SIDECAR_ORIGIN} from "./support.mts";

const CLEAN: CorpusPublicationResult = {kind: "clean", commitCheck: "equal", unpublishedCommits: 0, remoteOnlyCommits: 0};

function sampleReply(sampleAgeMilliseconds: number, result: CorpusPublicationResult = CLEAN) {
	return {type: "corpus.publication.state", canonicalNodeId: "canonical", evidence: {kind: "sample", sampleId: 5, sampleAgeMilliseconds, result}};
}

const sidecars: Array<{close: () => Promise<void>}> = [];
after(async () => {
	for (const sidecar of sidecars) await sidecar.close();
});

async function sidecarAnswering(
	reply: (frame: Record<string, unknown>) => Record<string, unknown> | undefined,
	options: Parameters<typeof fakeSidecar>[1] = {},
) {
	const sidecar = await fakeSidecar(reply, options);
	sidecars.push(sidecar);
	return sidecar;
}

async function memberEnvironment(port: number, overrides: Record<string, unknown> = {}) {
	const home = await configHome({...cairnConfig({nodeId: "member", canonicalNodeId: "canonical", sidecarPort: port}), ...overrides});
	return {XDG_CONFIG_HOME: home.XDG_CONFIG_HOME, configPath: home.configPath};
}

function targetFor(port: number): SidecarTarget {
	return {
		url: `ws://${LOOPBACK_HOST}:${String(port)}/ws`,
		protocols: ["cairn-auth-v1", `cairn-token.${Buffer.from(SIDECAR_AUTH_TOKEN).toString("base64url")}`],
		origin: SIDECAR_ORIGIN,
		canonicalNodeId: "canonical",
		replyTimeoutMilliseconds: 1,
	};
}

void test("a current sample received at 179 s reads report-expired 1.5 s later, inside the 10 s reuse window", async () => {
	const clock = {now: 1_000_000};
	const receivedAt = clock.now;
	// The sidecar's stored sample keeps ageing between asks, as the real store's does.
	const sidecar = await sidecarAnswering(() => sampleReply(179_000 + clock.now - receivedAt));
	const environment = await memberEnvironment(sidecar.port);
	const read = createPublicationReader({environment, monotonicNowMilliseconds: () => clock.now});
	const first = await read("/snapshot");
	assert.equal(first.state, "current");
	clock.now += 1_500;
	assert.deepEqual(await read("/snapshot"), {state: "unknown", reason: "report-expired", observedAgeMilliseconds: 180_500});
});

void test("publication asks the numeric IPv6 sidecar with the program credential", async () => {
	const sidecar = await sidecarAnswering(() => sampleReply(0), {host: "::1"});
	const base = cairnConfig({nodeId: "member", canonicalNodeId: "canonical", sidecarPort: sidecar.port});
	const environment = await memberEnvironment(sidecar.port, {sidecar: {...(base.sidecar as object), bindHost: "::1"}});
	const read = createPublicationReader({environment, monotonicNowMilliseconds: () => 0});
	assert.equal((await read("/snapshot")).state, "current");
	assert.equal(sidecar.connections.length, 1);
	assert.equal(sidecar.connections[0]?.origin, SIDECAR_ORIGIN);
	assert.ok(sidecar.connections[0]?.protocols.split(",").map(value => value.trim()).includes(targetFor(sidecar.port).protocols[1]!), "The publication read presents the configured passphrase");
});

void test("a change of canonical node, sidecar target or token drops the stored reply", async () => {
	const sidecar = await sidecarAnswering(() => sampleReply(0));
	const other = await sidecarAnswering(() => sampleReply(0));
	const environment = await memberEnvironment(sidecar.port);
	const read = createPublicationReader({environment, monotonicNowMilliseconds: () => 0});
	await read("/snapshot");
	const base = cairnConfig({nodeId: "member", canonicalNodeId: "canonical", sidecarPort: sidecar.port});
	const changes: Array<Record<string, unknown>> = [
		{...base, corpus: {writeTimeoutMilliseconds: 2_000, canonicalNodeId: "another"}},
		{...base, sidecar: {...(base.sidecar as object), authToken: `${SIDECAR_AUTH_TOKEN}-rotated`}},
		cairnConfig({nodeId: "member", canonicalNodeId: "canonical", sidecarPort: other.port}),
	];
	let asked = sidecar.connections.length + other.connections.length;
	for (const changed of changes) {
		await writeFile(environment.configPath, JSON.stringify(changed));
		await read("/snapshot");
		const now = sidecar.connections.length + other.connections.length;
		assert.equal(now, asked + 1, JSON.stringify(changed.corpus));
		asked = now;
	}
});

void test("each way the sidecar cannot answer is named, and a no-sample reason passes through", async () => {
	const cases: Array<readonly [string, Awaited<ReturnType<typeof sidecarAnswering>>]> = [
		["sidecar-refused-hello", await sidecarAnswering(() => undefined, {helloAnswer: {type: "error", code: "version-mismatch", message: "no"}})],
		["sidecar-reply-invalid", await sidecarAnswering(() => ({type: "corpus.publication.state", evidence: {kind: "sample"}}))],
		["sidecar-error", await sidecarAnswering(() => ({type: "error", code: "internal", message: "broken"}))],
		["canonical-not-connected", await sidecarAnswering(() => ({type: "corpus.publication.state", canonicalNodeId: "canonical", evidence: {kind: "no-sample", reason: "canonical-not-connected"}}))],
	];
	for (const [reason, sidecar] of cases) {
		const read = createPublicationReader({environment: await memberEnvironment(sidecar.port)});
		assert.deepEqual(await read("/snapshot"), {state: "unknown", reason}, reason);
	}
	const closed = await sidecarAnswering(() => undefined);
	const port = closed.port;
	await closed.close();
	const refusing = steppedRetryClock();
	const unreachable = createPublicationReader({environment: await memberEnvironment(port), retryClock: refusing.clock});
	assert.deepEqual(await unreachable("/snapshot"), {state: "unknown", reason: "sidecar-unreachable"});
	assert.equal(refusing.elapsed(), 15_000, "a refused sidecar is asked again for about 15 s before it reads unreachable");

	const noToken = createPublicationReader({
		environment: await memberEnvironment(port, {sidecar: {bindHost: LOOPBACK_HOST, port, helloTimeoutMilliseconds: 5_000, allowedOrigins: [SIDECAR_ORIGIN], authToken: null}}),
	});
	assert.deepEqual(await noToken("/snapshot"), {state: "unknown", reason: "sidecar-not-configured"});
});

void test("a sidecar serving another canonical machine reads report-foreign, and a matching pair still reads current", async () => {
	const foreign = await sidecarAnswering(() => ({...sampleReply(0), canonicalNodeId: "machine-a"}));
	assert.deepEqual(await createPublicationReader({environment: await memberEnvironment(foreign.port)})("/snapshot"), {state: "unknown", reason: "report-foreign"});
	const asked = foreign.connections.flatMap((connection) => connection.frames).find((frame) => frame.type === "corpus.publication");
	assert.equal(asked?.canonicalNodeId, "canonical", "the ask names the canonical node this MCP expects");

	const matching = await sidecarAnswering(() => sampleReply(0));
	const state = await createPublicationReader({environment: await memberEnvironment(matching.port)})("/snapshot");
	assert.equal(state.state, "current");
});

function steppedRetryClock() {
	const waits: number[] = [];
	let instant = 0;
	const clock: RetryClock = {now: () => instant, wait: (milliseconds) => { waits.push(milliseconds); instant += milliseconds; return Promise.resolve(); }};
	return {clock, waits, elapsed: () => instant};
}

void test("a sidecar still starting is asked again, and one that drops after the ask is not", async () => {
	const starting = await sidecarAnswering(() => sampleReply(0), {startingConnections: 2});
	const stepped = steppedRetryClock();
	const answered = await askPublicationWithRetry(targetFor(starting.port), undefined, stepped.clock);
	assert.equal(answered.ok, true);
	assert.deepEqual([starting.connections.length, stepped.waits], [3, [250, 500]]);

	const dropping = await sidecarAnswering(() => sampleReply(0), {closeOnRequest: 1012});
	const unretried = steppedRetryClock();
	assert.deepEqual(await askPublicationWithRetry(targetFor(dropping.port), undefined, unretried.clock), {ok: false, reason: "sidecar-error"});
	assert.deepEqual([dropping.connections.length, unretried.waits], [1, []]);
});

void test("a read that gave up after the retry budget is reused inside the reuse window, not asked again", async () => {
	const closed = await sidecarAnswering(() => undefined);
	const port = closed.port;
	await closed.close();
	const stepped = steppedRetryClock();
	const read = createPublicationReader({environment: await memberEnvironment(port), monotonicNowMilliseconds: stepped.clock.now, retryClock: stepped.clock});
	assert.deepEqual(await read("/snapshot"), {state: "unknown", reason: "sidecar-unreachable"});
	const waitsAtGiveUp = stepped.waits.length;
	assert.equal(stepped.elapsed(), 15_000);
	assert.deepEqual(await read("/snapshot"), {state: "unknown", reason: "sidecar-unreachable"});
	assert.deepEqual([stepped.waits.length, stepped.elapsed()], [waitsAtGiveUp, 15_000], "the second read reuses the give-up instead of waiting again");
});

void test("a sidecar that never answers is sidecar-timeout on the deadline, with no clock wait", async () => {
	const silent = await sidecarAnswering(() => undefined, {acknowledgeHello: false});
	const pending: Array<() => void> = [];
	const timers: AskTimers = {
		setTimeout: (callback) => {
			pending.push(callback);
			return pending.length;
		},
		clearTimeout: () => undefined,
	};
	const asking = askPublication(targetFor(silent.port), timers);
	await silent.waitForFrame("hello", 0, 5_000);
	pending.shift()?.();
	assert.deepEqual(await asking, {ok: false, reason: "sidecar-timeout"});
});

/** The smallest connector section the config schema accepts; only stateRoot matters to the reader. */
function connectorSection(stateRoot: string): Record<string, unknown> {
	return {
		paths: {stateRoot},
		uplink: {
			url: `ws://${LOOPBACK_HOST}:1/connector`,
			bindHost: LOOPBACK_HOST,
			port: 0,
			credentialPath: "/credential.json",
			helloTimeoutMilliseconds: 5_000,
			keepaliveIntervalMilliseconds: 25_000,
			keepaliveTimeoutMilliseconds: 10_000,
			reconnectInitialDelayMilliseconds: 1_000,
			reconnectMaxDelayMilliseconds: 30_000,
		},
		daemon: {clientSocketUrl: "unix:///daemon-client", protocolVersion: 22, forkCommit: "0123456789", helloTimeoutMilliseconds: 5_000, maxFrameBytes: 1_048_576},
		session: {
			defaultGeometryWidth: 80,
			defaultGeometryHeight: 24,
			maxPendingFrames: 64,
			maxPendingBytes: 1_048_576,
			reobserveBudget: 3,
			reobserveWindowMilliseconds: 60_000,
			baselineTimeoutMilliseconds: 5_000,
		},
	};
}

void test("the canonical machine reads the report file and names its own config gaps", async () => {
	const noCanonical = await configHome(cairnConfig({nodeId: "canonical", sidecarPort: 1}));
	assert.deepEqual(await createPublicationReader({environment: noCanonical})("/tree"), {state: "unknown", reason: "no-canonical-machine-configured"});
	const missing = await configHome(undefined);
	assert.deepEqual(await createPublicationReader({environment: missing})("/tree"), {state: "unknown", reason: "no-canonical-machine-configured"});
	const invalid = await configHome({sidecar: "not an object"});
	assert.deepEqual(await createPublicationReader({environment: invalid})("/tree"), {state: "unknown", reason: "config-invalid"});
	const noStateRoot = await configHome(cairnConfig({nodeId: "canonical", canonicalNodeId: "canonical", sidecarPort: 1}));
	assert.deepEqual(await createPublicationReader({environment: noStateRoot})("/tree"), {state: "unknown", reason: "state-root-not-configured"});

	const stateRoot = join(noStateRoot.XDG_CONFIG_HOME, "state");
	await mkdir(stateRoot, {recursive: true});
	const withState = await configHome({
		...cairnConfig({nodeId: "canonical", canonicalNodeId: "canonical", sidecarPort: 1}),
		connector: connectorSection(stateRoot),
	});
	const read = createPublicationReader({environment: withState});
	assert.deepEqual(await read("/tree"), {state: "unknown", reason: "report-missing"});
	await writeFile(join(stateRoot, PUBLICATION_REPORT_FILENAME), serializePublicationReport({
		schemaVersion: 1,
		identity: {nodeId: "canonical", host: "canonical-host", workTreeRoot: null, remoteUrl: null},
		sampleId: 2,
		sampledAt: new Date(Date.now() - 1_000).toISOString(),
		collectedAt: new Date().toISOString(),
		result: {kind: "failed", reason: "corpus-config-missing"},
	}));
	const state = await read("/tree");
	assert.equal(state.state === "unknown" ? state.reason : "", "corpus-config-missing");
	await rm(stateRoot, {recursive: true, force: true});
});
