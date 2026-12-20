import {mkdir, mkdtemp, realpath, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";

import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {InMemoryTransport} from "@modelcontextprotocol/sdk/inMemory.js";
import {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js";
import {afterEach, beforeEach, describe, expect, it} from "vitest";

import {clearCorpusCache} from "./corpus.ts";
import {PUBLICATION_REPORT_FILENAME, readCanonicalPublication, serializePublicationReport} from "./publication.ts";
import {type PublicationReader, registerCorpusTools} from "./register-tools.ts";

const FIXTURE_PATH = "_global/publication-fixture.md";
const REMOTE_URL = "/srv/git/corpus.git";

let scratch: string;
let authoringRoot: string;
let reportPath: string;
let priorDense: string | undefined;
let client: Client | undefined;

beforeEach(async () => {
	priorDense = process.env.CAIRN_DISABLE_DENSE;
	process.env.CAIRN_DISABLE_DENSE = "1";
	scratch = await realpath(await mkdtemp(join(tmpdir(), "cairn-publication-tools-")));
	authoringRoot = join(scratch, "authoring");
	reportPath = join(scratch, "state", PUBLICATION_REPORT_FILENAME);
	await mkdir(join(authoringRoot, "_global"), {recursive: true});
	await mkdir(join(scratch, "state"), {recursive: true});
	await writeFile(join(authoringRoot, FIXTURE_PATH), "# Publication fixture\n\nA searchable fixture.\n");
	await writeFile(join(scratch, "corpus.json"), JSON.stringify({
		corpusHome: join(scratch, "home"),
		remoteUrl: REMOTE_URL,
		fetchIntervalMinutes: 5,
		freshnessWindowMinutes: 15,
		canonical: {host: "canonical-host", authoringRoot},
	}));
	clearCorpusCache();
});

afterEach(async () => {
	await client?.close();
	client = undefined;
	clearCorpusCache();
	await rm(scratch, {recursive: true, force: true});
	if (priorDense === undefined) delete process.env.CAIRN_DISABLE_DENSE;
	else process.env.CAIRN_DISABLE_DENSE = priorDense;
});

async function writeReport(result: Record<string, unknown>): Promise<void> {
	await writeFile(reportPath, serializePublicationReport({
		schemaVersion: 1,
		identity: {nodeId: "canonical", host: "canonical-host", workTreeRoot: authoringRoot, remoteUrl: REMOTE_URL},
		sampleId: 1,
		sampledAt: new Date(Date.now() - 1_000).toISOString(),
		collectedAt: new Date().toISOString(),
		result: result as never,
	}));
}

async function connect(readPublication?: PublicationReader): Promise<Client> {
	const server = new McpServer({name: "cairn-aidb", version: "0.0.0+test"});
	registerCorpusTools(server, {
		buildHash: "test",
		buildTime: "test",
		resolveReadRoot: () => Promise.resolve({root: authoringRoot, source: "canonical-authoring"}),
		...(readPublication === undefined ? {} : {readPublication}),
	});
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	client = new Client({name: "publication-test", version: "1"});
	await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
	return client;
}

async function freshnessOf(connected: Client, name: string, arguments_: Record<string, unknown>): Promise<Record<string, unknown>> {
	const response = await connected.callTool({name, arguments: arguments_});
	const content = response.content as {type: string; text: string}[];
	const text = content.map((block) => block.text).join("\n");
	const line = text.split("\n").find((candidate) => candidate.startsWith("corpus freshness: "));
	if (line === undefined) throw new Error(`${name} printed no corpus freshness line:\n${text}`);
	return JSON.parse(line.slice("corpus freshness: ".length)) as Record<string, unknown>;
}

const fileReader: PublicationReader = (readRoot) =>
	readCanonicalPublication({reportPath, nodeId: "canonical", readRoot, environment: {AIDB_CORPUS_CONFIG: join(scratch, "corpus.json")}});

describe("the publication axis on read responses", () => {
	it("reads no-publication-reader when the host supplies no reader", async () => {
		const connected = await connect();
		const freshness = await freshnessOf(connected, "aidb_get", {relative_path: FIXTURE_PATH});
		expect(freshness.publication).toStrictEqual({state: "unknown", reason: "no-publication-reader"});
		expect(freshness.snapshotFreshness).toStrictEqual({state: "unknown", reason: "authoring tree, not a snapshot"});
	});

	it("reads the report again for each response, even inside one corpus cache window", async () => {
		const connected = await connect(fileReader);
		await writeReport({kind: "clean", commitCheck: "equal", unpublishedCommits: 0, remoteOnlyCommits: 0});
		const first = await freshnessOf(connected, "aidb_get", {relative_path: FIXTURE_PATH});
		expect(first.publication).toMatchObject({state: "current", commitCheck: "equal"});
		await writeReport({
			kind: "lag",
			lagMilliseconds: 60_000,
			basis: "file-time",
			clockSkew: false,
			pendingPaths: 1,
			uncommittedPaths: 1,
			committedPaths: 0,
			unpublishedCommits: 0,
			remoteOnlyCommits: 0,
			commitCheck: "equal",
		});
		const second = await freshnessOf(connected, "aidb_get", {relative_path: FIXTURE_PATH});
		expect(second.publication).toMatchObject({state: "lag", lagMilliseconds: 60_000, basis: "file-time"});
		const searched = await freshnessOf(connected, "aidb_search", {query: "searchable"});
		expect(searched.publication).toMatchObject({state: "lag"});
	});

	it("serves the read when the publication evidence is missing", async () => {
		const connected = await connect(fileReader);
		const response = await connected.callTool({name: "aidb_get", arguments: {relative_path: FIXTURE_PATH}});
		expect(response.isError).toBeUndefined();
		const freshness = await freshnessOf(connected, "aidb_get", {relative_path: FIXTURE_PATH});
		expect(freshness.publication).toStrictEqual({state: "unknown", reason: "report-missing"});
	});
});
