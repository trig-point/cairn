import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { CONNECTOR_UPLINK_PATH } from "@cairn/contract";
import { CONFIG_DIRECTORY_NAME, STATE_HOME_FALLBACK_SEGMENTS, resolveConfigFilePath, resolveFleetStatePath, loadConfig } from "@cairn/contract/config";
import { serializeConfig } from "@cairn/contract/config-writer";
import { buildInstallConfig, DEFAULT_INSTALL_UPLINK_PORT, resolveHostInstallPaths } from "@cairn/contract/install-config";
import { paidConversationsPath } from "@cairn/connector";
import { runLaneRecentCommand, type LiveHerdrAgents } from "../src/lane-recent.ts";

async function makeSandbox(context: test.TestContext, options: Readonly<{ withEndedDir?: boolean; relocateFleetState?: boolean; legacyPort?: number }> = {}) {
  const root = await mkdtemp(join(tmpdir(), "cairn-lane-recent-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "xdg-state") };
  const configPath = resolveConfigFilePath(environment);
  const customFleetPath = options.relocateFleetState ? join(root, "relocated-fleet", "fleet-revocation.json") : undefined;
  const fleetStatePath = resolveFleetStatePath(customFleetPath, environment);
  const endedDir = join(root, ...STATE_HOME_FALLBACK_SEGMENTS, CONFIG_DIRECTORY_NAME);
  await Promise.all([mkdir(dirname(configPath), { recursive: true }), mkdir(dirname(fleetStatePath), { recursive: true })]);
  if (options.withEndedDir !== false) await mkdir(endedDir, { recursive: true });
  const uplinkUrl = options.legacyPort === undefined ? "ws://127.0.0.1:1/uplink" : `ws://127.0.0.1:${options.legacyPort}${CONNECTOR_UPLINK_PATH}`;
  const baseConfig = buildInstallConfig({ role: "member", nodeId: "node-alpha", uplinkUrl, environment });
  const config = { ...baseConfig, sidecar: { ...baseConfig.sidecar, fleet: {
    machines: [], uplink: { bindHost: "127.0.0.1", port: 0 }, statePath: fleetStatePath,
  } } };
  await writeFile(configPath, serializeConfig(options.legacyPort === undefined ? config : baseConfig, configPath), "utf8");
  const { recordPath } = resolveHostInstallPaths(environment, baseConfig.daemon.nodeId);
  await mkdir(dirname(recordPath), { recursive: true });
  return { configDir: dirname(configPath), endedDir, attemptsPath: `${fleetStatePath}.lane-attempts.sqlite`, recordPath, environment };
}

const hostRecord = { version: 1, pendingRestarts: [], tunnelDigest: null, services: {
  "cairn.sidecar": { target: { kind: "launchd", label: "cairn.sidecar" },
    recorded: [{ path: "/services/cairn.sidecar.plist", text: "sidecar" }], pending: null, adopted: false, appliedDigest: null },
} };

function writeAttemptsDb(attemptsPath: string, entries: readonly [string, unknown][]): void {
  const database = new DatabaseSync(attemptsPath);
  try {
    database.exec("CREATE TABLE lane_attempts (request_id TEXT PRIMARY KEY, state TEXT NOT NULL) STRICT");
    const insert = database.prepare("INSERT INTO lane_attempts (request_id, state) VALUES (?, ?)");
    for (const [requestId, state] of entries) insert.run(requestId, typeof state === "string" ? state : JSON.stringify(state));
  } finally { database.close(); }
}

const identityOf = (kind: string, sessionId: string, extra: Record<string, unknown> = {}) => ({
  herdrSession: "default", agentKind: kind, tuple: { agent: kind, source: `herdr:${kind}`, kind: "id", value: sessionId }, ...extra,
});
const emptyLive = (): Promise<LiveHerdrAgents> => Promise.resolve({ sessionIds: new Set(), terminalIds: new Set() });

void test("cairn lane recent merges fleet and local lanes, finds home ended markers despite relocated fleet state, and quotes valid reopen templates", async (context) => {
  const sandbox = await makeSandbox(context, { relocateFleetState: true });
  const baseMs = Date.parse("2026-12-09T05:00:00Z");
  const sharedId = "20000000-0000-4000-8000-000000000002";
  const rosterId = "20000000-0000-4000-8000-000000000001";
  const remoteId = "20000000-0000-4000-8000-000000000003";
  const museId = "20000000-0000-4000-8000-000000000004";
  const records = new Map<string, unknown>([
    ["00000000-0000-4000-8000-000000000099", identityOf("claude", "10000000-0000-4000-8000-000000000099", { lastName: "live-session", launchProcess: { pid: 1, startedAtMs: baseMs + 90_000 } })],
    ["00000000-0000-4000-8000-000000000098", identityOf("muse", "10000000-0000-4000-8000-000000000098", { lastName: "live-term", launchTerminalId: "term-live", launchProcess: { pid: 2, startedAtMs: baseMs + 85_000 } })],
    ["00000000-0000-4000-8000-000000000002", identityOf("claude", sharedId, { lastName: "shared-local", permissionMode: "bypass", launchSettings: { permissionMode: "bypass", model: "opus 5", effort: "medium" }, launchProcess: { pid: 3, startedAtMs: baseMs + 20_000 } })],
    ["00000000-0000-4000-8000-000000000001", identityOf("codex", rosterId, { permissionMode: "bypass", launchProcess: { pid: 4, startedAtMs: baseMs + 60_000 } })],
    ["00000000-0000-4000-8000-000000000004", identityOf("muse", museId, { lastName: "muse-lane", permissionMode: "bypass", launchProcess: { pid: 5, startedAtMs: baseMs + 40_000 } })],
  ]);
  for (let offset = 5; offset <= 13; offset += 1) {
    const suffix = String(offset).padStart(12, "0");
    records.set(`00000000-0000-4000-8000-${suffix}`, identityOf("claude", `20000000-0000-4000-8000-${suffix}`, { lastName: `older-${offset}`, launchProcess: { pid: 20 + offset, startedAtMs: baseMs + (30 - offset) * 1_000 } }));
  }
  await writeFile(join(sandbox.configDir, "agent-identities.json"), JSON.stringify({ version: 1, records: Object.fromEntries(records) }), "utf8");
  await writeFile(join(sandbox.configDir, "dispatch-roster.json"), JSON.stringify({ version: 2, agents: { "roster-codex": { parentName: "orch", cairnAgentId: "00000000-0000-4000-8000-000000000001" } } }), "utf8");
  await writeFile(join(sandbox.endedDir, "herdr-state-a.ended.json"), JSON.stringify({ session_id: sharedId, ended_at: new Date(baseMs + 50_000).toISOString() }), "utf8");
  writeAttemptsDb(sandbox.attemptsPath, [
    ["req-shared", { request: { requestId: "req-shared", nodeId: "node-alpha", name: "shared-local", kind: "claude" }, phase: "done", reply: { sessionId: sharedId, permissionMode: "bypass", model: "opus 5", effort: "medium" } }],
    ["req-live", { request: { requestId: "req-live", nodeId: "node-beta", name: "remote-live", kind: "claude" }, phase: "live", reply: { sessionId: "10000000-0000-4000-8000-000000000097" } }],
    ["req-done", { request: { requestId: "req-done", nodeId: "node-beta", name: "remote-ended", kind: "claude" }, phase: "done", reply: { sessionId: remoteId, model: "unknown", effort: "unknown", permissionMode: "bypass" } }],
  ]);
  const output: string[] = [];
  const warnings: string[] = [];
  assert.equal(await runLaneRecentCommand(["recent"], { environment: sandbox.environment, print: (line) => output.push(line), warn: (line) => warnings.push(line), readLiveAgents: () => Promise.resolve({ sessionIds: new Set(["10000000-0000-4000-8000-000000000099"]), terminalIds: new Set(["term-live"]) }) }), 0);
  assert.deepEqual(warnings, []);
  const headers = output.filter((line) => /^\d+\.\s/u.test(line));
  assert.equal(headers.length, 10);
  assert.deepEqual(headers.slice(0, 4), ["1. roster-codex  codex  node-alpha  -", "2. remote-ended  claude  node-beta  -", "3. shared-local  claude  node-alpha  2026-12-09T05:00:50Z", "4. muse-lane  muse  node-alpha  -"]);
  assert.equal(output.join("\n").includes("live-session") || output.join("\n").includes("live-term") || output.join("\n").includes("remote-live"), false);
  // Test contract corrected because: cairn lane start refuses --resume for muse (spawn-relay.ts:80-82), so muse reopen template must print "-".
  assert.deepEqual(output.filter((line) => line.startsWith("   reopen template: ")).slice(1, 4), [
    `   reopen template: cairn lane start remote-ended --machine node-beta --kind claude --cwd '<folder>' --resume ${remoteId} --brief '<brief-file>'`,
    `   reopen template: cairn lane start shared-local --machine node-alpha --kind claude --cwd '<folder>' --resume ${sharedId} --brief '<brief-file>'`,
    "   reopen template: -",
  ]);
});

void test("cairn lane recent distinguishes clean empty stores from missing sources", async (context) => {
  const missingBox = await makeSandbox(context, { withEndedDir: false });
  const missingOut: string[] = [];
  const missingWarn: string[] = [];
  assert.equal(await runLaneRecentCommand(["recent"], { environment: missingBox.environment, print: (line) => missingOut.push(line), warn: (line) => missingWarn.push(line), readLiveAgents: emptyLive }), 0);
  assert.deepEqual(missingOut, []);
  assert.match(missingWarn[0] ?? "", /agent-identities\.json missing.*lane-attempts\.sqlite missing.*dispatch-roster\.json missing.*herdr-state folder missing/u);
  const emptyBox = await makeSandbox(context);
  await writeFile(join(emptyBox.configDir, "agent-identities.json"), JSON.stringify({ version: 1, records: {} }), "utf8");
  await writeFile(join(emptyBox.configDir, "dispatch-roster.json"), JSON.stringify({ version: 2, agents: {} }), "utf8");
  writeAttemptsDb(emptyBox.attemptsPath, []);
  const emptyOut: string[] = [];
  const emptyWarn: string[] = [];
  assert.equal(await runLaneRecentCommand(["recent"], { environment: emptyBox.environment, print: (line) => emptyOut.push(line), warn: (line) => emptyWarn.push(line), readLiveAgents: emptyLive }), 0);
  assert.deepEqual(emptyWarn, []);
  assert.deepEqual(emptyOut, ["No recently ended lanes found."]);
});

void test("cairn lane recent fails closed on unreadable Herdr liveness and reports unreadable sources", async (context) => {
  const sandbox = await makeSandbox(context);
  const localId = "30000000-0000-4000-8000-000000000001";
  const remoteId = "30000000-0000-4000-8000-000000000002";
  await writeFile(join(sandbox.configDir, "agent-identities.json"), JSON.stringify({ version: 1, records: { "00000000-0000-4000-8000-000000000031": identityOf("claude", localId) } }), "utf8");
  await writeFile(join(sandbox.configDir, "dispatch-roster.json"), "{broken", "utf8");
  await writeFile(join(sandbox.endedDir, "herdr-state-bad.ended.json"), "{broken", "utf8");
  writeAttemptsDb(sandbox.attemptsPath, [["req-bad", "{broken"], ["req-good", { request: { requestId: "req-good", nodeId: "node-beta", name: "valid-remote", kind: "gemini" }, phase: "done", reply: { sessionId: remoteId, effort: "bogus" } }]]);
  // Test contract corrected because: unreadable Herdr liveness must print no rows and exit non-zero instead of treating live lanes as ended.
  const downOut: string[] = [];
  const downWarn: string[] = [];
  assert.equal(await runLaneRecentCommand(["recent"], { environment: sandbox.environment, print: (line) => downOut.push(line), warn: (line) => downWarn.push(line) }), 1);
  assert.deepEqual(downOut, []);
  assert.match(downWarn[0] ?? "", /live Herdr agents unavailable/u);
  const auxOut: string[] = [];
  const auxWarn: string[] = [];
  assert.equal(await runLaneRecentCommand(["recent"], { environment: sandbox.environment, print: (line) => auxOut.push(line), warn: (line) => auxWarn.push(line), readLiveAgents: emptyLive }), 0);
  assert.match(auxWarn[0] ?? "", /lane-attempts\.sqlite row unreadable.*dispatch-roster\.json unreadable.*herdr-state ended marker unreadable/u);
  const templates = auxOut.filter((line) => line.startsWith("   reopen template: "));
  assert.equal(templates.length, 2);
  assert.equal(templates[0], "   reopen template: -");
  assert.match(templates[1]!, /^ {3}reopen template: cairn lane start reopen-[0-9a-f]+ --machine node-alpha --kind claude --cwd /u);
  assert.match(templates[1]!, /<folder>/u);
  assert.ok(templates[1]!.includes(`--resume ${localId}`));
  await writeFile(sandbox.attemptsPath, "not-sqlite", "utf8");
  await writeFile(join(sandbox.configDir, "agent-identities.json"), JSON.stringify({ version: 1, records: {} }), "utf8");
  const corruptOut: string[] = [];
  const corruptWarn: string[] = [];
  assert.equal(await runLaneRecentCommand(["recent"], { environment: sandbox.environment, print: (line) => corruptOut.push(line), warn: (line) => corruptWarn.push(line), readLiveAgents: emptyLive }), 1);
  assert.deepEqual(corruptOut, []);
  assert.match(corruptWarn[0] ?? "", /lane-attempts\.sqlite unreadable/u);
});

void test("cairn lane recent reads local history on a legacy host with its connector offline", async (context) => {
  for (const legacyPort of [DEFAULT_INSTALL_UPLINK_PORT, DEFAULT_INSTALL_UPLINK_PORT + 1]) {
    const sandbox = await makeSandbox(context, { legacyPort });
    await writeFile(sandbox.recordPath, JSON.stringify(hostRecord));
    const sessionId = "50000000-0000-4000-8000-000000000001";
    writeAttemptsDb(sandbox.attemptsPath, [["legacy", {
      request: { nodeId: "node-alpha", name: "saved-legacy", kind: "claude" },
      phase: "done", reply: { sessionId },
    }]]);
    const output: string[] = [];
    const warnings: string[] = [];
    assert.equal(await runLaneRecentCommand(["recent"], {
      environment: sandbox.environment, print: (line) => output.push(line),
      warn: (line) => warnings.push(line), readLiveAgents: emptyLive,
    }), 0, warnings.join("\n"));
    assert.equal(output[0], "1. saved-legacy  claude  node-alpha  -");
  }
});

void test("cairn lane recent refuses corrupt or conflicting install role evidence", async context => {
  const member = { nodeId: "node-alpha", reviewResearchHostNodeId: "host", uplinkUrl: "wss://host/connector",
    credentialPath: "/credentials/node-alpha.json", adopted: false };
  const cases = [
    { record: "{broken", legacyPort: undefined, warning: "restore a valid Cairn install record" },
    { record: undefined, legacyPort: undefined, warning: "restore a valid Cairn install record" },
    { record: JSON.stringify({ ...hostRecord, member }), legacyPort: DEFAULT_INSTALL_UPLINK_PORT, warning: "repair conflicting host and member setup" },
    { record: JSON.stringify({ ...hostRecord, services: {}, member }), legacyPort: undefined, warning: "repair conflicting host and member setup" },
  ];
  for (const { record, legacyPort, warning } of cases) {
    const sandbox = await makeSandbox(context, legacyPort === undefined ? { relocateFleetState: true } : { legacyPort });
    if (record === undefined) await mkdir(sandbox.recordPath);
    else await writeFile(sandbox.recordPath, record);
    writeAttemptsDb(sandbox.attemptsPath, []);
    const output: string[] = [];
    const warnings: string[] = [];
    let relayRead = false;
    assert.equal(await runLaneRecentCommand(["recent"], {
      environment: sandbox.environment, print: line => output.push(line), warn: line => warnings.push(line),
      readLiveAgents: emptyLive, loadRelayIdentity: () => { relayRead = true; return Promise.resolve({ key: Buffer.alloc(32) }); },
    }), 1);
    assert.deepEqual({ output, warnings, relayRead }, { output: [], warnings: [`cairn: ${warning}`], relayRead: false });
  }
});
void test("cairn lane recent handles help and rejects unknown arguments", async (context) => {
  const sandbox = await makeSandbox(context);
  const help: string[] = [];
  const usage: string[] = [];
  assert.equal(await runLaneRecentCommand(["recent", "--help"], { environment: sandbox.environment, print: (line) => help.push(line), warn: () => undefined }), 0);
  assert.deepEqual(help, ["  cairn lane recent"]);
  assert.equal(await runLaneRecentCommand(["recent", "--unknown"], { environment: sandbox.environment, print: () => undefined, warn: (line) => usage.push(line) }), 2);
  assert.deepEqual(usage, ["  cairn lane recent"]);
});

void test("cairn lane recent shows recorded folder and end time and fills --cwd while old rows keep dashes", async (context) => {
  const sandbox = await makeSandbox(context);
  const newId = "40000000-0000-4000-8000-000000000001";
  const oldId = "40000000-0000-4000-8000-000000000002";
  const liveId = "40000000-0000-4000-8000-000000000003";
  await writeFile(join(sandbox.configDir, "agent-identities.json"), JSON.stringify({ version: 1, records: {} }), "utf8");
  await writeFile(join(sandbox.configDir, "dispatch-roster.json"), JSON.stringify({ version: 2, agents: {} }), "utf8");
  writeAttemptsDb(sandbox.attemptsPath, [
    ["req-old", { request: { requestId: "req-old", nodeId: "node-beta", name: "old-lane", kind: "claude" }, phase: "done", reply: { sessionId: oldId } }],
    ["req-new", { request: { requestId: "req-new", nodeId: "node-beta", name: "new-lane", kind: "gemini" }, phase: "done", workingDirectory: "/work/my repo", endedAt: "2026-12-09T05:01:00.000Z", reply: { sessionId: newId } }],
    ["req-live-older-done", { request: { requestId: "req-live-older-done", nodeId: "node-beta", name: "resumed-lane", kind: "codex" }, phase: "done", endedAt: "2026-12-09T04:55:00.000Z", reply: { sessionId: liveId } }],
    ["req-live-stale-end", { request: { requestId: "req-live-stale-end", nodeId: "node-beta", name: "resumed-lane", kind: "codex" }, phase: "live", endedAt: "2026-12-09T05:05:00.000Z", reply: { sessionId: liveId } }],
  ]);
  const output: string[] = [];
  assert.equal(await runLaneRecentCommand(["recent"], { environment: sandbox.environment, print: (line) => output.push(line), warn: () => undefined, readLiveAgents: emptyLive }), 0);
  assert.deepEqual(output, [
    "1. new-lane  gemini  node-beta  2026-12-09T05:01:00Z",
    "   folder:          /work/my repo",
    `   session:         ${newId}`,
    `   reopen template: cairn lane start new-lane --machine node-beta --kind gemini --cwd '/work/my repo' --resume ${newId} --brief '<brief-file>'`,
    "2. old-lane  claude  node-beta  -",
    "   folder:          -",
    `   session:         ${oldId}`,
    `   reopen template: cairn lane start old-lane --machine node-beta --kind claude --cwd '<folder>' --resume ${oldId} --brief '<brief-file>'`,
  ]);
});

void test("cairn lane recent hides an ended lane whose name still has an open attempt on that machine", async (context) => {
  const sandbox = await makeSandbox(context);
  const endedId = "60000000-0000-4000-8000-000000000001";
  writeAttemptsDb(sandbox.attemptsPath, [
    ["req-ended", { request: { requestId: "req-ended", nodeId: "node-beta", name: "fix-lane", kind: "claude" }, phase: "done", endedAt: "2026-12-12T08:00:00.000Z", reply: { sessionId: endedId } }],
    // reservations.ts:349-356 beforeCreate(): the reopened start has no session yet.
    ["req-create", { request: { requestId: "req-create", nodeId: "node-beta", name: "fix-lane", kind: "claude" }, phase: "create" }],
    ["req-other", { request: { requestId: "req-other", nodeId: "node-alpha", name: "fix-lane", kind: "claude" }, phase: "done", endedAt: "2026-12-12T07:00:00.000Z", reply: { sessionId: "60000000-0000-4000-8000-000000000002" } }],
  ]);
  const output: string[] = [];
  assert.equal(await runLaneRecentCommand(["recent"], { environment: sandbox.environment, print: (line) => output.push(line), warn: () => undefined, readLiveAgents: emptyLive }), 0);
  assert.deepEqual(output.filter((line) => /^\d+\.\s/u.test(line)), ["1. fix-lane  claude  node-alpha  2026-12-12T07:00:00Z"]);
});

void test("cairn lane recent ranks a reopened session by its newest close, not by the untimed row it started from", async (context) => {
  const sandbox = await makeSandbox(context);
  const reopened = "80000000-0000-4000-8000-000000000001";
  const row = (requestId: string, name: string, sessionId: string, endedAt?: string) => [requestId, {
    request: { requestId, nodeId: "node-beta", name, kind: "claude" }, phase: "done", ...(endedAt === undefined ? {} : { endedAt }), reply: { sessionId },
  }] as [string, unknown];
  writeAttemptsDb(sandbox.attemptsPath, [
    row("req-first", "fix-lane", reopened),
    row("req-older", "older", "80000000-0000-4000-8000-000000000002", "2026-12-12T07:00:00.000Z"),
    row("req-middle", "middle", "80000000-0000-4000-8000-000000000003", "2026-12-12T08:00:00.000Z"),
    // reservations.ts:771-774 recordClose(): the reopened attempt resumes the same session and closes with a time.
    row("req-reopened", "fix-lane", reopened, "2026-12-12T09:00:00.000Z"),
  ]);
  const output: string[] = [];
  assert.equal(await runLaneRecentCommand(["recent"], { environment: sandbox.environment, print: (line) => output.push(line), warn: () => undefined, readLiveAgents: emptyLive }), 0);
  assert.deepEqual(output.filter((line) => /^\d+\.\s/u.test(line)).map((line) => line.split("  ")[0]), ["1. fix-lane", "2. middle", "3. older"]);
});

void test("cairn lane recent sorts an ended attempt with no end time by row order, not as the oldest lane", async (context) => {
  const sandbox = await makeSandbox(context);
  const baseMs = Date.parse("2026-12-12T08:00:00Z");
  await writeFile(join(sandbox.configDir, "agent-identities.json"), JSON.stringify({ version: 1, records: {
    "00000000-0000-4000-8000-000000000001": identityOf("claude", "70000000-0000-4000-8000-000000000009", { lastName: "older-local", launchProcess: { pid: 9, startedAtMs: baseMs - 60_000 } }),
  } }), "utf8");
  writeAttemptsDb(sandbox.attemptsPath, [
    ["req-untimed", { request: { requestId: "req-untimed", nodeId: "node-beta", name: "untimed", kind: "claude" }, phase: "done", reply: { sessionId: "70000000-0000-4000-8000-000000000001" } }],
    ["req-timed", { request: { requestId: "req-timed", nodeId: "node-beta", name: "timed", kind: "claude" }, phase: "done", endedAt: new Date(baseMs).toISOString(), reply: { sessionId: "70000000-0000-4000-8000-000000000002" } }],
  ]);
  const output: string[] = [];
  assert.equal(await runLaneRecentCommand(["recent"], { environment: sandbox.environment, print: (line) => output.push(line), warn: () => undefined, readLiveAgents: emptyLive }), 0);
  assert.deepEqual(output.filter((line) => /^\d+\.\s/u.test(line)).map((line) => line.split("  ")[0]), ["1. timed", "2. untimed", "3. older-local"]);
});

void test("cairn lane recent sends a paid conversation to Cairn Web instead of a reopen command", async (context) => {
  const sandbox = await makeSandbox(context);
  const paidId = "40000000-0000-4000-8000-000000000001";
  await writeFile(join(sandbox.configDir, "agent-identities.json"), JSON.stringify({ version: 1, records: { "00000000-0000-4000-8000-000000000041": identityOf("claude", paidId) } }), "utf8");
  await writeFile(join(sandbox.configDir, "dispatch-roster.json"), JSON.stringify({ version: 2, agents: {} }), "utf8");
  writeAttemptsDb(sandbox.attemptsPath, []);
  const config = await loadConfig({ environment: sandbox.environment });
  const stateRoot = config.connector?.paths.stateRoot ?? assert.fail("no connector");
  await mkdir(paidConversationsPath(stateRoot), { recursive: true });
  await writeFile(join(paidConversationsPath(stateRoot), paidId), "work", "utf8");
  const output: string[] = [];
  assert.equal(await runLaneRecentCommand(["recent"], { environment: sandbox.environment, print: (line) => output.push(line), warn: assert.fail, readLiveAgents: emptyLive }), 0);
  assert.deepEqual(output.slice(-2), [`   session:         ${paidId}`, "   paid key: Resume it in Cairn Web"]);
});
