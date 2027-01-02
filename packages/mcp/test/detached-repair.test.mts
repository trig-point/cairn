import assert from "node:assert/strict";
import {mkdir, mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import {test} from "node:test";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {InMemoryTransport} from "@modelcontextprotocol/sdk/inMemory.js";
import {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js";
import {
	DetachedRepairError, detachedRepairPaths, hashRepairArgs, resolveDetachedRepairDir, runDetachedRepair,
	type DetachedRepairState, type LockState,
} from "../src/detached-repair.ts";
import {registerDirectorTools} from "../src/director-tools.ts";
import {createToolRegistrar} from "../src/tool-registrar.ts";

const SAMPLE_ARGS = ["review-repair", "--repo=/work/repo", "--pr-repo=owner/repo", "--pr=7", `--head=${"a".repeat(40)}`, "--author=person", "--request-id=repair-one"];
const STAMP = "2027-01-01T00:00:00.000Z";

async function makeTempDir(context: test.TestContext): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "cairn-detached-repair-"));
	context.after(() => rm(directory, {recursive: true, force: true}));
	return directory;
}

const readState = async (statePath: string): Promise<DetachedRepairState> => JSON.parse(await readFile(statePath, "utf8")) as DetachedRepairState;

async function seedRepair(stateDir: string, requestId: string, args: readonly string[], state?: Partial<DetachedRepairState>, starterPid = process.pid) {
	const paths = detachedRepairPaths(stateDir, requestId);
	const argsHash = hashRepairArgs(args);
	await writeFile(paths.claimPath, JSON.stringify({requestId, argsHash, starterPid, startedAt: STAMP}), "utf8");
	if (state !== undefined) {
		const full: DetachedRepairState = {requestId, pid: process.pid, startedAt: STAMP, argsHash, status: "running", stdoutPath: paths.stdoutPath, ...state};
		await writeFile(paths.statePath, JSON.stringify(full), "utf8");
	}
	return {paths, argsHash};
}

void test("detachedRepairPaths isolates arbitrary requestIds inside stateDir without path traversal", async context => {
	const stateDir = await makeTempDir(context);
	const trickyIds = ["../escape/../../etc/passwd", "a/b:c\\d", "CON", "repair-one"];
	const seen = new Set<string>();
	for (const requestId of trickyIds) {
		const paths = detachedRepairPaths(stateDir, requestId);
		for (const filePath of Object.values(paths)) {
			assert.equal(dirname(filePath), stateDir);
			assert.equal(filePath.includes(".."), false);
		}
		seen.add(paths.statePath);
	}
	assert.equal(seen.size, trickyIds.length);
});

void test("runDetachedRepair claims once across concurrent calls and replays done results without relaunching", async context => {
	const stateDir = await makeTempDir(context);
	const answer = '{"result":"pass","receipt":{"result":"pass"}}';
	let spawnCount = 0; let polls = 0; let lockState: LockState = "held";
	let releaseWorker!: () => void;
	const workerGate = new Promise<void>(resolve => { releaseWorker = resolve; });
	const runOnce = () => runDetachedRepair({requestId: "concurrent-1", args: SAMPLE_ARGS, environment: {}}, {
		stateDir, pollIntervalMs: 1, probeLock: () => Promise.resolve(lockState),
		spawnWorker: async spec => {
			spawnCount += 1;
			const running: DetachedRepairState = {requestId: spec.requestId, pid: 12345, startedAt: spec.startedAt, argsHash: spec.argsHash, status: "running", stdoutPath: spec.stdoutPath};
			await writeFile(spec.statePath, JSON.stringify(running), "utf8");
			void workerGate.then(async () => {
				await writeFile(spec.statePath, JSON.stringify({...running, status: "done", exitCode: 0, result: answer}), "utf8");
				lockState = "free";
			});
		},
		wait: async () => { polls += 1; if (polls === 2) releaseWorker(); await Promise.resolve(); },
	});
	assert.deepEqual(await Promise.all([runOnce(), runOnce(), runOnce()]), [answer, answer, answer]);
	assert.equal(spawnCount, 1);
	assert.equal(await runOnce(), answer);
	assert.equal(spawnCount, 1);
});

void test("runDetachedRepair waits for a live worker from another server and rejects mismatched arguments", async context => {
	const stateDir = await makeTempDir(context);
	const requestId = "reattach-1";
	const {paths, argsHash} = await seedRepair(stateDir, requestId, SAMPLE_ARGS, {pid: 55555, status: "running"}, 44444);
	let spawnCount = 0;
	const countSpawn = () => { spawnCount += 1; return Promise.resolve(); };
	await assert.rejects(
		() => runDetachedRepair({requestId, args: [...SAMPLE_ARGS, "--extra=1"], environment: {}}, {stateDir, spawnWorker: countSpawn, probeLock: () => Promise.resolve("held"), wait: () => Promise.reject(new Error("unexpected wait"))}),
		(error: unknown) => error instanceof DetachedRepairError && error.code === "request-id-conflict",
	);
	assert.equal(spawnCount, 0);
	const expected = '{"result":"fail","line":"REPAIR: FAIL not-fixed F1"}';
	let lockState: LockState = "held"; let ticks = 0;
	const output = await runDetachedRepair({requestId, args: SAMPLE_ARGS, environment: {}}, {
		stateDir, spawnWorker: countSpawn, probeLock: () => Promise.resolve(lockState),
		wait: async () => {
			ticks += 1;
			if (ticks === 2) {
				await writeFile(paths.statePath, JSON.stringify({requestId, pid: 55555, startedAt: STAMP, argsHash, status: "done", exitCode: 3, stdoutPath: paths.stdoutPath, result: expected}), "utf8");
				lockState = "free";
			}
		},
	});
	assert.equal(output, expected);
	assert.equal(spawnCount, 0);
});

void test("runDetachedRepair marks a dead worker failed even when PID is reused and handles completion race", async context => {
	const stateDir = await makeTempDir(context);
	const raceId = "completion-race-1";
	const race = await seedRepair(stateDir, raceId, SAMPLE_ARGS, {pid: process.pid, status: "running"});
	const raceResult = '{"result":"not-needed"}';
	const raceOutput = await runDetachedRepair({requestId: raceId, args: SAMPLE_ARGS, environment: {}}, {
		stateDir,
		probeLock: async () => {
			await writeFile(race.paths.statePath, JSON.stringify({requestId: raceId, pid: process.pid, startedAt: STAMP, argsHash: race.argsHash, status: "done", exitCode: 0, stdoutPath: race.paths.stdoutPath, result: raceResult}), "utf8");
			return "free";
		},
	});
	assert.equal(raceOutput, raceResult);

	const deadId = "dead-worker-1";
	const dead = await seedRepair(stateDir, deadId, SAMPLE_ARGS, {pid: process.pid, status: "running"});
	let spawnCount = 0;
	const runDead = () => runDetachedRepair({requestId: deadId, args: SAMPLE_ARGS, environment: {}}, {
		stateDir, probeLock: () => Promise.resolve("free"), spawnWorker: () => { spawnCount += 1; return Promise.resolve(); },
	});
	await assert.rejects(runDead, (error: unknown) => error instanceof DetachedRepairError && error.code === "failed");
	assert.equal((await readState(dead.paths.statePath)).status, "failed");
	await assert.rejects(runDead, (error: unknown) => error instanceof DetachedRepairError && error.code === "failed");
	assert.equal(spawnCount, 0);
});

void test("runDetachedRepair marks failed when starter dies before writing state", async context => {
	const stateDir = await makeTempDir(context);
	const requestId = "dead-starter-1";
	const {paths} = await seedRepair(stateDir, requestId, SAMPLE_ARGS, undefined, 999_999);
	let spawnCount = 0;
	await assert.rejects(
		() => runDetachedRepair({requestId, args: SAMPLE_ARGS, environment: {}}, {
			stateDir, isStarterAlive: () => false, now: () => Date.parse(STAMP) + 100, probeLock: () => Promise.resolve("free"),
			spawnWorker: () => { spawnCount += 1; return Promise.resolve(); },
		}),
		(error: unknown) => error instanceof DetachedRepairError && error.code === "failed",
	);
	assert.equal(spawnCount, 0);
	assert.equal((await readState(paths.statePath)).status, "failed");
});

void test("checkRepair replays done state and surfaces dead detached workers as errors through MCP", async context => {
	const stateHome = await makeTempDir(context);
	const environment = {HOME: stateHome, XDG_STATE_HOME: stateHome};
	const repairDir = resolveDetachedRepairDir(environment);
	await mkdir(repairDir, {recursive: true});
	const server = new McpServer({name: "detached-repair-test", version: "1"});
	registerDirectorTools(createToolRegistrar(server, {}), {environment, checkPane: () => Promise.resolve(undefined)});
	const client = new Client({name: "detached-repair-test", version: "1"});
	const [near, far] = InMemoryTransport.createLinkedPair();
	await server.connect(far); await client.connect(near);
	context.after(() => client.close());
	context.mock.method(console, "error", () => undefined);

	const baseInput = {repo: "/work/repo", repository: "owner/repo", pr: 7, head: "a".repeat(40), authors: ["person"]};
	const argsFor = (requestId: string) => ["review-repair", "--repo=/work/repo", "--pr-repo=owner/repo", "--pr=7", `--head=${baseInput.head}`, "--author=person", `--request-id=${requestId}`];
	const doneJson = '{"result":"pass"}';
	await seedRepair(repairDir, "mcp-done-0001", argsFor("mcp-done-0001"), {status: "done", exitCode: 0, result: doneJson});
	const doneReply = await client.callTool({name: "review_repair", arguments: {...baseInput, requestId: "mcp-done-0001"}});
	assert.notEqual(doneReply.isError, true);
	assert.deepEqual(doneReply.content, [{type: "text", text: doneJson}]);

	const dead = await seedRepair(repairDir, "mcp-dead-0001", argsFor("mcp-dead-0001"), {status: "running"});
	const deadReply = await client.callTool({name: "review_repair", arguments: {...baseInput, requestId: "mcp-dead-0001"}});
	assert.equal(deadReply.isError, true);
	assert.match(String((deadReply.content as Array<{text?: string}>)[0]?.text ?? ""), /^\[failed\] /u);
	assert.equal((await readState(dead.paths.statePath)).status, "failed");
});
