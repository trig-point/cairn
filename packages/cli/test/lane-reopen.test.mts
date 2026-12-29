import { realpathSync } from "node:fs";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { laneCopiesPath, reopenAgentName, SEEN_AGENTS_SCHEMA } from "@cairn/connector";
import { isValidAgentName } from "@cairn/contract";
import { resolveConfigFilePath, resolveFleetStatePath, resolveSpawnRelaySocketPath } from "@cairn/contract/config";
import type { LaneAttemptsResult, SpawnRelayRequest } from "@cairn/contract/fleet";
import { attemptEnded, loadSpawnRelayKey, startSpawnRelayListener } from "@cairn/connector";
import { secureWindowsDirectories, withSharedPowerShell } from "@cairn/host-service";
import { privateTempDirectory } from "../../../test-support/private-directory.mts";
import { serializeConfig } from "@cairn/contract/config-writer";
import { buildInstallConfig, DEFAULT_INSTALL_SIDECAR_PORT, DEFAULT_INSTALL_UPLINK_PORT, resolveHostInstallPaths } from "@cairn/contract/install-config";
import { runLaneRecentCommand, type LiveHerdrAgents } from "../src/lane-recent.ts";
import { resolveLaneReopen } from "../src/lane-reopen.ts";
import { parseLaneStartArguments, runLaneStartCommand } from "../src/lane-start.ts";
import { SteppedAdmissionClock } from "./member-install-fixture.mts";
// The product reports a path's long spelling; a Windows runner's temp folder is an 8.3 short spelling.
const scratchBase = process.platform === "win32" ? realpathSync.native(tmpdir()) : tmpdir();

const sessionId = "50000000-0000-4000-8000-000000000001";
const otherSession = "50000000-0000-4000-8000-000000000002";
const noLiveAgents = (): Promise<LiveHerdrAgents> => Promise.resolve({ sessionIds: new Set(), terminalIds: new Set() });

async function makeSandbox(context: test.TestContext, role: "host" | "member" = "host", web?: Readonly<{ origin: string; access?: true }>) {
  const root = await mkdtemp(join(scratchBase, "cairn-lane-reopen-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "xdg-state") };
  const configPath = resolveConfigFilePath(environment);
  const fleetStatePath = resolveFleetStatePath(undefined, environment);
  await Promise.all([mkdir(dirname(configPath), { recursive: true }), mkdir(dirname(fleetStatePath), { recursive: true })]);
  const config = buildInstallConfig({ role: "member", nodeId: "node-alpha", uplinkUrl: "ws://127.0.0.1:1/uplink", environment });
  const sidecar = role === "host" ? { ...config.sidecar,
    fleet: { machines: [], uplink: { bindHost: "127.0.0.1", port: 0 }, statePath: fleetStatePath } } : config.sidecar;
  const written = web === undefined ? { ...config, sidecar } : { ...config, sidecar: { ...sidecar, allowedOrigins: [web.origin], ...(web.access === true ? { access: {
      teamDomain: ["fixture", "example", "invalid"].join("."), audienceTag: "a".repeat(64),
    } } : {}) }, tunnel: { ...config.tunnel, browserHostname: new URL(web.origin).hostname } };
  await writeFile(configPath, serializeConfig(written, configPath), "utf8");
  const folder = join(root, "work");
  await mkdir(folder);
  const attemptsPath = `${fleetStatePath}.lane-attempts.sqlite`;
  const writeRows = (rows: readonly Record<string, unknown>[]): void => {
    const database = new DatabaseSync(attemptsPath);
    try {
      database.exec("CREATE TABLE lane_attempts (request_id TEXT PRIMARY KEY, state TEXT NOT NULL) STRICT");
      const insert = database.prepare("INSERT INTO lane_attempts (request_id, state) VALUES (?, ?)");
      for (const [index, row] of rows.entries()) insert.run(`request-${index}`, JSON.stringify(row));
    } finally { database.close(); }
  };
  return { environment, folder, writeRows, attemptsPath };
}

void test("local reopen reports a copy removed after its merge", async context => {
  const sandbox = await makeSandbox(context);
  const config = buildInstallConfig({ role: "member", nodeId: "node-alpha", uplinkUrl: "ws://127.0.0.1:1/uplink", environment: sandbox.environment });
  const state = config.connector!.paths.stateRoot;
  const folder = join(sandbox.folder, "removed");
  await mkdir(state, { recursive: true });
  const database = new DatabaseSync(laneCopiesPath(state, "node-alpha"));
  try {
    database.exec("CREATE TABLE lane_copies (attempt TEXT PRIMARY KEY, state TEXT NOT NULL) STRICT");
    database.prepare("INSERT INTO lane_copies VALUES (?, ?)").run("copy", JSON.stringify({ root: folder, phase: "removed", removedAfterMerge: true }));
  } finally { database.close(); }
  sandbox.writeRows([closedRow({ folder })]);
  const result = await reopen(sandbox.environment, ["fix-lane", "--brief", "fix.md"]);
  assert.deepEqual(result.warnings, ["cairn: Its copy was removed after the merge."]);
});

function closedRow(overrides: Readonly<{ name?: string; machine?: string; session?: string; folder?: string; parent?: string; ended?: string | null; phase?: string;
  managed?: boolean; ticket?: string | null; bypass?: boolean; kind?: string; parentNode?: string | null; pinless?: boolean }> = {}) {
  return {
    request: { requestId: "row", nodeId: overrides.machine ?? "node-alpha", name: overrides.name ?? "fix-lane", kind: overrides.kind ?? "claude" },
    phase: overrides.phase ?? "done",
    ...(overrides.folder === undefined ? {} : { workingDirectory: overrides.folder }),
    ...(overrides.ticket === undefined ? {} : { ticket: overrides.ticket }),
    ...(overrides.ended === null ? {} : { endedAt: overrides.ended ?? "2026-12-12T08:00:00.000Z" }),
    ...(overrides.managed === true ? { placement: { startId: "start", route: { label: "Own login", revision: "a".repeat(64) } } } : {}),
    reply: { sessionId: overrides.session ?? sessionId, ...(overrides.pinless === true ? {} : { model: "opus", effort: "high" }),
      ...(overrides.bypass === true ? { permissionMode: "bypass" } : {}),
      ...(overrides.parent === undefined ? {} : { parentRef: { kind: "name", value: overrides.parent,
        ...(overrides.parentNode === null ? {} : { node: overrides.parentNode ?? "node-gamma" }) } }) },
  };
}

const binding = { paneId: "pane-1", terminalId: "terminal-1", workspaceId: "workspace-1" };
type Shape = Readonly<{ name?: string; machine?: string; session?: string; parent?: string }>;
const requestOf = (shape: Shape) => ({ requestId: "row", nodeId: shape.machine ?? "node-alpha", name: shape.name ?? "fix-lane", kind: "claude" });
const fieldsOf = (shape: Shape) => ({ name: shape.name ?? "fix-lane", parentAgentId: null, model: "opus", effort: "high",
  ...(shape.parent === undefined ? {} : { parentRef: { kind: "name", node: "node-gamma", value: shape.parent } }) });
const liveOf = (shape: Shape) => ({ occurrenceId: "occurrence-1", sessionId: shape.session ?? sessionId, confirmed: true });
const receiptOf = (shape: Shape) => ({ receipt: { result: { paneId: binding.paneId, agentId: binding.terminalId, sessionId: shape.session ?? sessionId } } });
const producers = {
  // reservations.ts:680 observe(): a proved departure stores the live row as done and keeps its live session.
  observedDone: (folder: string, shape: Shape = {}) => ({ request: requestOf(shape), phase: "done", workingDirectory: folder, binding, replyFields: fieldsOf(shape), live: liveOf(shape) }),
  // reservations.ts:965-969 reconcileSettlement(): an unmanaged start that exited is stored done with only its receipt, no failure and no reply.
  receiptExit: (folder: string, shape: Shape = {}) => ({ request: requestOf(shape), phase: "done", workingDirectory: folder, binding, replyFields: fieldsOf(shape), start: receiptOf(shape) }),
  // reservations.ts:871 recordRelease(): an operator release stores the row done with operatorRelease and a refusal.
  released: (folder: string, shape: Shape = {}) => ({ request: requestOf(shape), phase: "done", workingDirectory: folder, binding, replyFields: fieldsOf(shape), live: liveOf(shape),
    operatorRelease: { by: "operator", at: "2026-12-12T08:00:00.000Z" }, refusal: "Reservation released by operator" }),
  // reservations.ts:966 reconcileSettlement(): a fence release stores the row done with fenced.
  fenced: (folder: string, shape: Shape = {}) => ({ request: requestOf(shape), phase: "done", workingDirectory: folder, binding, replyFields: fieldsOf(shape), start: receiptOf(shape), fenced: true }),
  // reservations.ts:761-777 recordClose(): a close stamp on a live row whose pane is still present; observe() keeps it live.
  paneOpen: (folder: string, shape: Shape = {}) => ({ request: requestOf(shape), phase: "live", workingDirectory: folder, binding, replyFields: fieldsOf(shape), live: liveOf(shape), endedAt: "2026-12-12T08:00:00.000Z" }),
  // reservations.ts:720-726 recordLive(): a live row with no departure.
  live: (folder: string, shape: Shape = {}) => ({ request: requestOf(shape), phase: "live", workingDirectory: folder, binding, replyFields: fieldsOf(shape), live: liveOf(shape) }),
  // reservations.ts:368-375 beforeStart(): a resume start stores start.resumeSessionId before any receipt.
  resumeStart: (folder: string, shape: Shape = {}) => ({ request: requestOf(shape), phase: "start", workingDirectory: folder, binding, replyFields: fieldsOf(shape), start: { resumeSessionId: shape.session ?? sessionId } }),
  // reservations.ts:349-356 beforeCreate(): a create row has no session yet.
  create: (folder: string, shape: Shape = {}) => ({ request: requestOf(shape), phase: "create", workingDirectory: folder, replyFields: fieldsOf(shape) }),
  // reservations.ts:965-969 reconcileSettlement() with a placement: a managed start that exited keeps its failure.
  managedFailure: (folder: string, shape: Shape = {}) => ({ request: requestOf(shape), phase: "done", workingDirectory: folder, binding, replyFields: fieldsOf(shape), start: receiptOf(shape),
    placement: { startId: "start", route: { label: "Own login", revision: "a".repeat(64) } }, failure: { kind: "exited", reason: "Agent exited after starting" } }),
} as const;
// Written by hand from each writer's phase, so the parity test never takes its answer from the predicate it checks.
const endedByHand = new Map<keyof typeof producers, boolean>([
  ["observedDone", true], ["receiptExit", true], ["released", true], ["fenced", true], ["managedFailure", true],
  ["paneOpen", false], ["live", false], ["resumeStart", false], ["create", false],
]);

async function reopen(environment: NodeJS.ProcessEnv, args: readonly string[], readLiveAgents = noLiveAgents, extra: Partial<Parameters<typeof resolveLaneReopen>[1]> = {}) {
  const starts: string[][] = [];
  const output: string[] = [];
  const warnings: string[] = [];
  const resolved = await resolveLaneReopen(["reopen", ...args], {
    environment, print: line => output.push(line), warn: line => warnings.push(line), readLiveAgents, ...extra,
  });
  if (typeof resolved !== "number") starts.push([...resolved]);
  return { exitCode: typeof resolved === "number" ? resolved : 0, starts, output, warnings };
}

void test("reopen of a lane saved without a model or effort resumes it without pins", async context => {
  const sandbox = await makeSandbox(context);
  sandbox.writeRows([closedRow({ folder: sandbox.folder, pinless: true })]);
  const result = await reopen(sandbox.environment, ["fix-lane", "--brief", "fix.md"]);
  assert.deepEqual([result.exitCode, result.warnings], [0, []]);
  const start = parseLaneStartArguments(result.starts[0]!);
  assert.deepEqual([start.resumeSessionId, "model" in start, "effort" in start], [sessionId, false, false]);
});

void test("reopen warns about an unreadable roster table and still resumes a saved attempt", async context => {
  const sandbox = await makeSandbox(context);
  sandbox.writeRows([closedRow({ folder: sandbox.folder })]);
  const database = new DatabaseSync(sandbox.attemptsPath);
  try { database.exec("CREATE TABLE seen_agents (id INTEGER PRIMARY KEY)"); }
  finally { database.close(); }
  const result = await reopen(sandbox.environment, ["fix-lane", "--brief", "fix.md"]);
  assert.deepEqual([result.exitCode, result.warnings], [0, ["cairn: seen_agents unreadable"]]);
  assert.equal(parseLaneStartArguments(result.starts[0]!).resumeSessionId, sessionId);
});

void test("reopen refuses a roster-only session for a managed attempt with no saved session", async context => {
  const sandbox = await makeSandbox(context);
  const row = closedRow({ managed: true, ticket: "CAI-1" });
  sandbox.writeRows([{ ...row, reply: { cairnAgentId: "managed-agent", model: "opus" } }]);
  const database = new DatabaseSync(sandbox.attemptsPath);
  try {
    database.exec(SEEN_AGENTS_SCHEMA);
    database.prepare("INSERT INTO seen_agents (node_id, kind, session_id, terminal_id, name, working_directory, cairn_agent_id, ended_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run("node-alpha", "claude", sessionId, "terminal-1", "listed-fix-lane", sandbox.folder, "managed-agent", Date.now());
  } finally { database.close(); }
  const result = await reopen(sandbox.environment, ["listed-fix-lane", "--brief", "fix.md"]);
  assert.deepEqual([result.exitCode, result.warnings, result.starts], [1, ["cairn: managed lanes cannot be reopened yet"], []]);
});

void test("reopen uses the live conversation after a saved lane changes sessions", async context => {
  const sandbox = await makeSandbox(context);
  sandbox.writeRows([{ ...closedRow({ folder: sandbox.folder }), live: { sessionId: otherSession } }]);
  const result = await reopen(sandbox.environment, ["fix-lane", "--brief", "fix.md"]);
  assert.equal(result.exitCode, 0);
  assert.equal(parseLaneStartArguments(result.starts[0]!).resumeSessionId, otherSession);
});

void test("a roster session is not managed just because it shares the name of a managed attempt", async context => {
  const sandbox = await makeSandbox(context);
  sandbox.writeRows([{ ...closedRow({ managed: true, ticket: "CAI-1" }), reply: {} }]);
  const database = new DatabaseSync(sandbox.attemptsPath);
  try {
    database.exec(SEEN_AGENTS_SCHEMA);
    database.prepare("INSERT INTO seen_agents (node_id, kind, session_id, terminal_id, name, working_directory, ended_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("node-alpha", "claude", sessionId, "another-terminal", "fix-lane", sandbox.folder, Date.now());
  } finally { database.close(); }
  const result = await reopen(sandbox.environment, ["fix-lane", "--brief", "fix.md"]);
  assert.equal(result.exitCode, 0);
  assert.equal(parseLaneStartArguments(result.starts[0]!).resumeSessionId, sessionId);
});

void test("reopen accepts a generated name and checks open rows by that name", async context => {
  const name = "unnamed agent (terminal-1)";
  const generated = reopenAgentName({ name, machine: "node-alpha", sessionId });
  for (const phase of ["done", "live"]) {
    const sandbox = await makeSandbox(context);
    sandbox.writeRows([closedRow({ name, folder: sandbox.folder, phase, ended: null })]);
    const result = await reopen(sandbox.environment, [generated, "--brief", "fix.md"]);
    if (phase === "done") {
      assert.equal(result.exitCode, 0);
      assert.equal(parseLaneStartArguments(result.starts[0]!).resumeSessionId, sessionId);
    } else {
      assert.equal(result.exitCode, 1);
      assert.match(result.warnings[0]!, /is still open/u);
    }
  }
});

void test("reopen gives an unnamed saved session a valid agent name", async context => {
  const sandbox = await makeSandbox(context);
  sandbox.writeRows([closedRow({ name: "unnamed agent (terminal-1)", folder: sandbox.folder })]);
  const result = await reopen(sandbox.environment, ["unnamed agent (terminal-1)", "--brief", "fix.md"]);
  assert.deepEqual([result.exitCode, result.warnings], [0, []]);
  const start = parseLaneStartArguments(result.starts[0]!);
  assert.equal(isValidAgentName(result.starts[0]![1]!), true);
  assert.equal(start.resumeSessionId, sessionId);
});

void test("a placed lane started without a ticket reopens, and one started with a ticket is managed", async context => {
  const seen: unknown[] = [];
  for (const ticket of [null, "CAI-6996"]) {
    const sandbox = await makeSandbox(context);
    sandbox.writeRows([closedRow({ folder: sandbox.folder, managed: true, ticket })]);
    const result = await reopen(sandbox.environment, ["fix-lane", "--brief", "fix.md"]);
    seen.push([result.warnings, result.starts.length]);
  }
  assert.deepEqual(seen, [[[], 1], [["cairn: managed lanes cannot be reopened yet"], 0]]);
});

void test("reopen restores the recorded parent and resumes the saved session with the new brief", async context => {
  const sandbox = await makeSandbox(context);
  sandbox.writeRows([closedRow({ folder: sandbox.folder, parent: "lanes-orch-jet-2", bypass: true })]);
  const result = await reopen(sandbox.environment, ["fix-lane", "--brief", "fix.md"]);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.starts, [["start", "fix-lane", "--machine", "node-alpha", "--kind", "claude", "--cwd", sandbox.folder,
    "--resume", sessionId, "--brief", "fix.md", "--parent", "lanes-orch-jet-2", "--parent-machine", "node-gamma"]]);
  assert.deepEqual(parseLaneStartArguments(result.starts[0]!), { name: "fix-lane", nodeId: "node-alpha", kind: "claude", workingDirectory: sandbox.folder,
    resumeSessionId: sessionId, briefPath: "fix.md", parentName: "lanes-orch-jet-2", parentNode: "node-gamma", oneShot: false });
  const sameParent = await reopen(sandbox.environment, ["fix-lane", "--brief", "fix.md", "--parent", "lanes-orch-jet-2"]);
  assert.deepEqual(sameParent.starts, result.starts);
  const recent: string[] = [];
  await runLaneRecentCommand(["recent"], { environment: sandbox.environment, print: line => recent.push(line), warn: () => undefined, readLiveAgents: noLiveAgents });
  assert.ok(recent.some(line => line.endsWith("--parent lanes-orch-jet-2 --parent-machine node-gamma")));
  const overridden = await reopen(sandbox.environment, ["fix-lane", "--brief", "fix.md", "--parent", "other-orch", "--bypass", "--one-shot"]);
  assert.deepEqual(overridden.starts[0]!.slice(-4), ["--parent", "other-orch", "--bypass", "--one-shot"]);
  assert.equal(overridden.starts[0]!.includes("lanes-orch-jet-2"), false);
  assert.deepEqual([result.output, overridden.output], [["One-shot: no"], ["One-shot: yes"]]);
});

void test("reopen keeps the name-only lookup for legacy saved parents", async context => {
  const sandbox = await makeSandbox(context);
  sandbox.writeRows([closedRow({ folder: sandbox.folder, parent: "crew-orch", parentNode: null })]);
  const result = await reopen(sandbox.environment, ["fix-lane", "--brief", "fix.md"]);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.starts[0]?.slice(-2), ["--parent", "crew-orch"]);
});

void test("reopen refuses a malformed saved parent machine", async context => {
  const sandbox = await makeSandbox(context);
  sandbox.writeRows([closedRow({ folder: sandbox.folder, parent: "crew-orch", parentNode: " " })]);
  const result = await reopen(sandbox.environment, ["fix-lane", "--brief", "fix.md"]);
  assert.deepEqual([result.exitCode, result.warnings, result.starts], [1, ["cairn: lane-attempts.sqlite row unreadable"], []]);
});

void test("reopen never replays a saved bypass", async context => {
  const sandbox = await makeSandbox(context);
  sandbox.writeRows([closedRow({ folder: sandbox.folder, bypass: true })]);
  const result = await reopen(sandbox.environment, ["fix-lane", "--brief", "fix.md"]);
  assert.equal(result.exitCode, 0);
  assert.equal(result.starts[0]!.includes("--bypass"), false);
});

void test("reopen refuses a live name, an ambiguous name, a managed lane and a missing folder before starting anything", async context => {
  const cases: ReadonlyArray<readonly [string, (folder: string) => readonly Record<string, unknown>[], RegExp]> = [
    ["no end recorded", folder => [closedRow({ folder }), closedRow({ folder, ended: null, phase: "live" })], /^cairn: fix-lane is still open on node-alpha; if it is stuck, release it in Settings: http:\/\/localhost:8420\/settings#stuck-starts$/u],
    ["live in Herdr", folder => [closedRow({ folder, session: otherSession })], /^cairn: fix-lane is still open on node-alpha$/u],
    ["two sessions", folder => [closedRow({ folder }), closedRow({ folder, session: otherSession })], /^cairn: fix-lane matches 2 closed lanes; reopen one with:$/u],
    ["two machines", folder => [closedRow({ folder }), closedRow({ folder, machine: "node-beta" })], /^cairn: fix-lane matches 2 closed lanes; reopen one with:$/u],
    ["managed", folder => [closedRow({ folder, managed: true })], /^cairn: managed lanes cannot be reopened yet$/u],
    ["missing folder", folder => [closedRow({ folder: join(folder, "gone") })], /^cairn: folder not found: .*gone$/u],
    ["no folder", () => [closedRow()], /^cairn: no saved folder for fix-lane$/u],
    ["no such lane", folder => [closedRow({ folder, name: "other-lane" })], /^cairn: no closed lane named fix-lane$/u],
    ["muse", folder => [closedRow({ folder, kind: "muse" })], /^cairn: muse lanes cannot be reopened$/u],
  ];
  const liveOther = (): Promise<LiveHerdrAgents> => Promise.resolve({ sessionIds: new Set([otherSession]), terminalIds: new Set() });
  for (const [label, rows, warning] of cases) {
    const sandbox = await makeSandbox(context);
    sandbox.writeRows(rows(sandbox.folder));
    const result = await reopen(sandbox.environment, ["fix-lane", "--brief", "fix.md"], label === "live in Herdr" ? liveOther : noLiveAgents);
    assert.equal(result.exitCode, 1, label);
    assert.match(result.warnings[0] ?? "", warning, label);
    assert.deepEqual(result.starts, [], label);
  }
  const sandbox = await makeSandbox(context);
  sandbox.writeRows([closedRow({ folder: sandbox.folder }), closedRow({ folder: sandbox.folder, machine: "node-beta" })]);
  const pinned = await reopen(sandbox.environment, ["fix-lane", "--machine", "node-beta", "--brief", "fix.md"]);
  assert.deepEqual([pinned.exitCode, pinned.starts[0]?.slice(0, 4)], [0, ["start", "fix-lane", "--machine", "node-beta"]]);
});

void test("an ambiguous name prints one command per reopenable session with this invocation's flags and refuses managed and Muse sessions in one line", async context => {
  const managedSession = "50000000-0000-4000-8000-000000000003";
  const museSession = "50000000-0000-4000-8000-000000000004";
  const sandbox = await makeSandbox(context);
  sandbox.writeRows([closedRow({ folder: sandbox.folder, bypass: true }), closedRow({ folder: sandbox.folder, session: otherSession, parent: "lanes-orch-jet-2" }),
    closedRow({ folder: sandbox.folder, session: managedSession, managed: true }), closedRow({ folder: sandbox.folder, session: museSession, kind: "muse" })]);
  const command = (session: string, tail: string) => `  cairn lane start fix-lane --machine node-alpha --kind claude --cwd ${sandbox.folder} --resume ${session} ${tail}`;
  const flagged = await reopen(sandbox.environment, ["fix-lane", "--brief", "fix.md", "--parent", "other-orch", "--bypass", "--one-shot"]);
  assert.deepEqual([flagged.exitCode, flagged.warnings, flagged.starts], [1, ["cairn: fix-lane matches 4 closed lanes; reopen one with:"], []]);
  assert.deepEqual(flagged.output, [
    `  ${museSession} on node-alpha: muse lanes cannot be reopened`,
    `  ${managedSession} on node-alpha: managed lanes cannot be reopened yet`,
    command(otherSession, "--brief fix.md --parent other-orch --bypass --one-shot"),
    command(sessionId, "--brief fix.md --parent other-orch --bypass --one-shot"),
  ]);
  const plain = await reopen(sandbox.environment, ["fix-lane", "--brief", "fix.md"]);
  assert.deepEqual(plain.output.slice(2), [
    command(otherSession, "--brief fix.md --parent lanes-orch-jet-2 --parent-machine node-gamma"),
    command(sessionId, "--brief fix.md"),
  ]);
});

void test("an ambiguous name refuses, in one line, a session that is open under another name instead of printing a command for it", async context => {
  const sandbox = await makeSandbox(context);
  // reservations.ts:368-375 beforeStart(): the saved session is being resumed under another name.
  sandbox.writeRows([closedRow({ folder: sandbox.folder }), closedRow({ folder: sandbox.folder, session: otherSession }),
    producers.resumeStart(sandbox.folder, { name: "other-lane", session: otherSession })]);
  const result = await reopen(sandbox.environment, ["fix-lane", "--brief", "fix.md"]);
  assert.deepEqual([result.exitCode, result.warnings, result.starts], [1, ["cairn: fix-lane matches 2 closed lanes; reopen one with:"], []]);
  assert.deepEqual(result.output, [
    `  ${otherSession} on node-alpha: still open as other-lane on node-alpha`,
    `  cairn lane start fix-lane --machine node-alpha --kind claude --cwd ${sandbox.folder} --resume ${sessionId} --brief fix.md`,
  ]);
});

void test("rows the sidecar stores as done reopen at their session's settings: observe() departure, receipt-only unmanaged exit, operator release and fence", async context => {
  const seen = new Map<string, unknown>();
  const expected = new Map<string, unknown>();
  for (const producer of ["observedDone", "receiptExit", "released", "fenced"] as const) {
    const sandbox = await makeSandbox(context);
    sandbox.writeRows([producers[producer](sandbox.folder)]);
    const result = await reopen(sandbox.environment, ["fix-lane", "--brief", "fix.md"]);
    seen.set(producer, { warnings: result.warnings, starts: result.starts });
    expected.set(producer, { warnings: [], starts: [["start", "fix-lane", "--machine", "node-alpha", "--kind", "claude", "--cwd", sandbox.folder,
      "--resume", sessionId, "--brief", "fix.md"]] });
  }
  assert.deepEqual(seen, expected);
});

void test("reopen refuses each open producer row with its own reason and starts nothing", async context => {
  const cases: ReadonlyArray<readonly [string, (folder: string) => readonly Record<string, unknown>[], string]> = [
    ["close stamp with the pane still open", folder => [producers.paneOpen(folder)], "cairn: fix-lane's pane is still open on node-alpha; close it first"],
    ["live with no departure", folder => [producers.live(folder)], "cairn: fix-lane is still open on node-alpha; if it is stuck, release it in Settings: http://localhost:8420/settings#stuck-starts"],
    ["resume start beside the ended row", folder => [closedRow({ folder }), producers.resumeStart(folder)],
      "cairn: fix-lane is still starting on node-alpha; if it is stuck, release it in Settings: http://localhost:8420/settings#stuck-starts"],
    ["create beside the ended row", folder => [closedRow({ folder }), producers.create(folder)],
      "cairn: fix-lane is still starting on node-alpha; if it is stuck, release it in Settings: http://localhost:8420/settings#stuck-starts"],
    ["managed failure", folder => [producers.managedFailure(folder)], "cairn: managed lanes cannot be reopened yet"],
    ["same session live under another name", folder => [closedRow({ folder }), producers.live(folder, { name: "other-lane" })],
      "cairn: fix-lane's session is still open as other-lane on node-alpha"],
  ];
  const seen = new Map<string, unknown>();
  const expected = new Map<string, unknown>();
  for (const [label, rows, warning] of cases) {
    const sandbox = await makeSandbox(context);
    sandbox.writeRows(rows(sandbox.folder));
    const result = await reopen(sandbox.environment, ["fix-lane", "--brief", "fix.md"]);
    seen.set(label, { exitCode: result.exitCode, warnings: result.warnings, started: result.starts.length });
    expected.set(label, { exitCode: 1, warnings: [warning], started: 0 });
  }
  assert.deepEqual(seen, expected);
});

void test("a stuck lane's refusal names the Settings address when this machine knows the web app's", async context => {
  const publicOrigin = "https://127.0.0.1:8443";
  for (const [access, expected] of [
    [true, publicOrigin],
    [undefined, `http://localhost:${DEFAULT_INSTALL_SIDECAR_PORT}`],
  ] as const) {
    const sandbox = await makeSandbox(context, "host", { origin: publicOrigin, ...(access === undefined ? {} : { access }) });
    sandbox.writeRows([producers.live(sandbox.folder)]);
    const result = await reopen(sandbox.environment, ["fix-lane", "--brief", "fix.md"]);
    assert.deepEqual(result.warnings,
      [`cairn: fix-lane is still open on node-alpha; if it is stuck, release it in Settings: ${expected}/settings#stuck-starts`], expected);
  }
});

void test("a failed resume refused before launch (reservations.ts:965-969) does not displace the real ended row", async context => {
  const sandbox = await makeSandbox(context);
  sandbox.writeRows([producers.observedDone(sandbox.folder, { parent: "lanes-orch-jet-3" }),
    { request: requestOf({}), phase: "done", binding, start: { resumeSessionId: sessionId }, refusal: "spawn-failed" }]);
  const result = await reopen(sandbox.environment, ["fix-lane", "--brief", "fix.md"]);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.starts[0]?.slice(6, 10), ["--cwd", sandbox.folder, "--resume", sessionId]);
  assert.deepEqual(result.starts[0]?.slice(-4), ["--parent", "lanes-orch-jet-3", "--parent-machine", "node-gamma"]);
});

void test("another machine's live row blocks an unpinned reopen but not a --machine-pinned one", async context => {
  const sandbox = await makeSandbox(context);
  sandbox.writeRows([producers.observedDone(sandbox.folder, { machine: "node-beta" }), producers.live(sandbox.folder, { session: otherSession })]);
  const unpinned = await reopen(sandbox.environment, ["fix-lane", "--brief", "fix.md"]);
  assert.deepEqual([unpinned.warnings, unpinned.starts], [["cairn: fix-lane is still open on node-alpha; if it is stuck, release it in Settings: http://localhost:8420/settings#stuck-starts"], []]);
  const pinned = await reopen(sandbox.environment, ["fix-lane", "--machine", "node-beta", "--brief", "fix.md"]);
  assert.deepEqual([pinned.warnings, pinned.starts[0]?.slice(0, 4)], [[], ["start", "fix-lane", "--machine", "node-beta"]]);
});

void test("every producer row the ended predicate calls ended is listed by recent and never refused as open, and every open one is hidden and refused", async context => {
  const refusedAsOpen = /still open|still starting/u;
  assert.deepEqual([...endedByHand.keys()].sort(), Object.keys(producers).sort());
  for (const [producer, ended] of endedByHand) {
    const sandbox = await makeSandbox(context);
    const row = producers[producer](sandbox.folder);
    sandbox.writeRows([row]);
    const listed: string[] = [];
    assert.equal(await runLaneRecentCommand(["recent"], { environment: sandbox.environment, print: line => listed.push(line), warn: () => undefined, readLiveAgents: noLiveAgents }), 0, producer);
    const reopened = await reopen(sandbox.environment, ["fix-lane", "--brief", "fix.md"]);
    assert.equal(attemptEnded(row.phase), ended, producer);
    assert.equal(listed.some(line => /^\d+\. fix-lane /u.test(line)), ended, producer);
    assert.equal(refusedAsOpen.test(reopened.warnings.join("\n")), !ended, producer);
    if (!ended) assert.deepEqual(reopened.starts, [], producer);
  }
});

async function relaySandbox(context: test.TestContext) {
  const root = await realpath(await privateTempDirectory(join(process.platform === "darwin" ? "/tmp" : scratchBase, "c5924-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment: NodeJS.ProcessEnv = { ...process.env, HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  delete environment.HERDR_PANE_ID;
  const config = buildInstallConfig({ role: "member", nodeId: "host", uplinkUrl: `ws://127.0.0.1:${DEFAULT_INSTALL_UPLINK_PORT}/connector`, environment });
  assert.ok(config.connector);
  const { credentialPath } = config.connector.uplink;
  const { stateRoot } = config.connector.paths;
  await mkdir(dirname(credentialPath), { recursive: true, mode: 0o700 });
  await mkdir(stateRoot, { recursive: true, mode: 0o700 });
  await chmod(stateRoot, 0o700);
  if (process.platform === "win32") await secureWindowsDirectories([stateRoot, dirname(credentialPath)]);
  await writeFile(credentialPath, JSON.stringify({ nodeId: "host", secret: "PRIVATE-CREDENTIAL-CANARY" }), { mode: 0o600 });
  const configPath = resolveConfigFilePath(environment);
  await mkdir(dirname(configPath), { recursive: true });
  await writeFile(configPath, JSON.stringify(config));
  return { environment, root, config, socketPath: resolveSpawnRelaySocketPath(stateRoot), key: await loadSpawnRelayKey(credentialPath, stateRoot) };
}

void test("a member lists and resumes a saved lane through its connector", context => withSharedPowerShell(async () => {
  const { environment, root, config, socketPath, key } = await relaySandbox(context);
  const { recordPath, configPath } = resolveHostInstallPaths(environment, "host");
  await mkdir(dirname(recordPath), { recursive: true });
  await writeFile(recordPath, JSON.stringify({
    version: 1, services: {}, pendingRestarts: [], tunnelDigest: null,
    member: { nodeId: "host", reviewResearchHostNodeId: "other-node", adopted: false,
      uplinkUrl: config.connector!.uplink.url, credentialPath: config.connector!.uplink.credentialPath },
  }));
  const fleetStatePath = resolveFleetStatePath(undefined, environment);
  await mkdir(dirname(fleetStatePath), { recursive: true });
  const database = new DatabaseSync(`${fleetStatePath}.lane-attempts.sqlite`);
  try {
    database.exec("CREATE TABLE lane_attempts (request_id TEXT PRIMARY KEY, state TEXT NOT NULL) STRICT");
    const insert = database.prepare("INSERT INTO lane_attempts VALUES (?, ?)");
    insert.run("same-name", JSON.stringify(closedRow({ machine: "host", session: otherSession, folder: root })));
    insert.run("stale", JSON.stringify(closedRow({ name: "stale-local", machine: "host", session: otherSession, folder: root })));
  } finally { database.close(); }
  const requests: SpawnRelayRequest[] = [];
  const reads: number[] = [];
  let open = false;
  const relayOptions = {
    socketPath, key, privateWindowsPipe: {},
    readLaneAttempts: (after: number): Promise<LaneAttemptsResult> => {
      reads.push(after);
      if (open) return Promise.resolve({ kind: "rows", rows: [{ rowid: 1, phase: "live", machine: "other-node", name: "fix-lane", state: "open" }] });
      return Promise.resolve(after === 0 ? { kind: "rows", rows: [], next: 1 } : { kind: "rows", rows: [{
        rowid: 2, phase: "done", machine: "other-node", name: "fix-lane", kind: "claude", sessionId,
        workingDirectory: "/remote/work", model: "opus", effort: "high", parentName: "crew-orch", parentNode: "parent-node", managed: false,
      }] });
    },
    relay: (request: SpawnRelayRequest) => {
      requests.push(request);
      return Promise.resolve({ relay: 1, outcome: "started", nodeId: "other-node", paneId: "reopened", agentId: "resumed", occurrenceId: "attempt" } as const);
    },
  };
  const listener = await startSpawnRelayListener(relayOptions);
  context.after(() => listener.close());
  const output: string[] = [];
  const warnings: string[] = [];
  const options = { environment, print: (line: string) => output.push(line), warn: (line: string) => warnings.push(line), readLiveAgents: noLiveAgents };
  assert.equal(await runLaneStartCommand(["recent"], options), 0);
  assert.equal(output[0], "1. fix-lane  claude  other-node  -");
  assert.equal(output.length, 4);
  assert.match(output[3] ?? "", /--parent-machine parent-node/u);
  await writeFile(configPath, JSON.stringify({ ...config, sidecar: { ...config.sidecar,
    fleet: { machines: [], uplink: { bindHost: "127.0.0.1", port: 0 } } } }));
  const briefPath = join(root, "relay-fix.md");
  await writeFile(briefPath, "Fix the regression");
  assert.equal(await runLaneStartCommand(["reopen", "fix-lane", "--brief", briefPath], options), 0);
  assert.deepEqual(reads, [0, 1, 0, 1]);
  assert.equal(requests.length, 1);
  assert.partialDeepStrictEqual(requests[0], { nodeId: "other-node", name: "fix-lane", resumeSessionId: sessionId,
    parentName: "crew-orch", parentNode: "parent-node", firstPrompt: "Fix the regression" });
  const browserOrigin = "https://127.0.0.1:8443";
  await writeFile(configPath, JSON.stringify({ ...config, connector: { ...config.connector!, uplink: { ...config.connector!.uplink, browserOrigin } } }));
  open = true;
  assert.equal(await resolveLaneReopen(["reopen", "fix-lane", "--brief", briefPath], {
    ...options, loadRelayIdentity: () => Promise.resolve({ key: Buffer.from(key) }),
  }), 1);
  assert.deepEqual(reads, [0, 1, 0, 1, 0]);
  assert.equal(requests.length, 1);
  assert.equal(warnings.at(-1), `cairn: fix-lane is still open on other-node; if it is stuck, release it in Settings: ${browserOrigin}/settings#stuck-starts`);
  open = false;
  await unlink(recordPath);
  await writeFile(configPath, JSON.stringify({ ...config, sidecar: { ...config.sidecar,
    fleet: { machines: [], uplink: { bindHost: "127.0.0.1", port: 0 } } } }));
  output.length = 0;
  assert.equal(await runLaneStartCommand(["recent"], options), 0);
  assert.equal(output[0], "1. fix-lane  claude  other-node  -");
}));

void test("a member with no connector replies with one actionable line for both saved-lane commands", async context => {
  const { environment } = await makeSandbox(context, "member");
  for (const args of [["recent"], ["reopen", "fix-lane", "--brief", "fix.md"]]) {
    const warnings: string[] = [];
    const output: string[] = [];
    const progress: string[] = [];
    assert.equal(await runLaneStartCommand(args, { environment, print: line => output.push(line), warn: line => warnings.push(line),
      progress: { isTerminal: false, write: text => { progress.push(text); } } }), 1);
    assert.deepEqual(output, []);
    assert.deepEqual(progress, []);
    assert.deepEqual(warnings, ["cairn: check or update the connector to read lane history"]);
  }
});

void test("a member with an unreachable sidecar refuses both saved-lane commands in one line", context => withSharedPowerShell(async () => {
  const { environment, socketPath, key } = await relaySandbox(context);
  const listener = await startSpawnRelayListener({ socketPath, key, privateWindowsPipe: {},
    relay: () => { throw new Error("Unexpected lane start"); },
    readLaneAttempts: () => Promise.resolve({ kind: "sidecar-unreachable" }),
  });
  context.after(() => listener.close());
  for (const args of [["recent"], ["reopen", "fix-lane", "--brief", "fix.md"]]) {
    const warnings: string[] = [];
    const output: string[] = [];
    assert.equal(await runLaneStartCommand(args, { environment, print: line => output.push(line), warn: line => warnings.push(line) }), 1);
    assert.deepEqual(output, []);
    assert.deepEqual(warnings, ["cairn: reconnect the sidecar to read lane history"]);
  }
}));

void test("reopen sends one resume start and leaves the retry to the operator when delivery is unconfirmed", context => withSharedPowerShell(async () => {
  const { environment, root, config, socketPath, key } = await relaySandbox(context);
  const configPath = resolveConfigFilePath(environment);
  const fleetStatePath = resolveFleetStatePath(undefined, environment);
  await writeFile(configPath, JSON.stringify({ ...config, sidecar: { ...config.sidecar,
    fleet: { machines: [], uplink: { bindHost: "127.0.0.1", port: 0 }, statePath: fleetStatePath } } }));
  await mkdir(dirname(fleetStatePath), { recursive: true });
  const database = new DatabaseSync(`${fleetStatePath}.lane-attempts.sqlite`);
  database.exec("CREATE TABLE lane_attempts (request_id TEXT PRIMARY KEY, state TEXT NOT NULL) STRICT");
  database.prepare("INSERT INTO lane_attempts (request_id, state) VALUES (?, ?)").run("row", JSON.stringify(producers.observedDone("/remote/work", { machine: "member", parent: "lanes-orch-jet-3" })));
  database.close();
  const briefPath = join(root, "fix.md");
  await writeFile(briefPath, "PRIVATE-BRIEF-CANARY");
  const requests: SpawnRelayRequest[] = [];
  const listener = await startSpawnRelayListener({ socketPath, privateWindowsPipe: {}, key,
    relay: request => { requests.push(request); return Promise.resolve({ relay: 1, outcome: "delivery-unconfirmed" }); } });
  context.after(() => listener.close());
  const warnings: string[] = [];
  const exitCode = await runLaneStartCommand(["reopen", "fix-lane", "--brief", briefPath], { environment, print: () => undefined, warn: line => warnings.push(line) });
  assert.equal(exitCode, 1);
  assert.equal(requests.length, 1);
  assert.partialDeepStrictEqual(requests[0], { nodeId: "member", name: "fix-lane", resumeSessionId: sessionId, parentName: "lanes-orch-jet-3", parentNode: "node-gamma", firstPrompt: "PRIVATE-BRIEF-CANARY" });
  assert.deepEqual(warnings.slice(-2), ["cairn: delivery-unconfirmed", "cairn: do not retry"]);
}));

void test("reopen shows a progress step with elapsed time while it reads live Herdr agents", async context => {
  const sandbox = await makeSandbox(context);
  sandbox.writeRows([closedRow({ folder: sandbox.folder })]);
  const clock = new SteppedAdmissionClock();
  const progress: string[] = [];
  let seenWhileReading = "";
  const result = await reopen(sandbox.environment, ["fix-lane", "--brief", "fix.md"], () => {
    clock.step(2_100);
    seenWhileReading = progress.join("");
    return noLiveAgents();
  }, { clock, progress: { isTerminal: true, write: (text: string) => { progress.push(text); } } });
  assert.equal(result.exitCode, 0);
  assert.match(seenWhileReading, /checking live lanes \(2s\)/u);
});

void test("reopen refuses in one line on a machine with no saved lanes", async context => {
  const sandbox = await makeSandbox(context);
  const result = await reopen(sandbox.environment, ["fix-lane", "--brief", "fix.md"]);
  assert.deepEqual([result.exitCode, result.warnings, result.starts], [1, ["cairn: lane-attempts.sqlite missing"], []]);
});

void test("reopen rejects a missing brief, an empty or repeated option and extra names", async context => {
  const sandbox = await makeSandbox(context);
  for (const args of [["fix-lane"], ["fix-lane", "--brief", ""], ["fix-lane", "--brief", "a", "--brief", "b"], ["fix-lane", "other", "--brief", "a"], ["--brief", "a"]]) {
    const result = await reopen(sandbox.environment, args);
    assert.equal(result.exitCode, 2, args.join(" "));
    assert.deepEqual(result.starts, []);
  }
});

void test("reopen and recent give a Gemini lane its saved model and effort, and a Claude or Codex lane neither", async context => {
  for (const kind of ["claude", "codex", "gemini"]) {
    const sandbox = await makeSandbox(context);
    sandbox.writeRows([closedRow({ folder: sandbox.folder, kind })]);
    const result = await reopen(sandbox.environment, ["fix-lane", "--brief", "fix.md"]);
    const recent: string[] = [];
    await runLaneRecentCommand(["recent"], { environment: sandbox.environment, print: line => recent.push(line), warn: () => undefined, readLiveAgents: noLiveAgents });
    const kept = kind === "gemini";
    for (const [flag, value] of [["--model", "opus"], ["--effort", "high"]] as const) {
      const at = result.starts[0]?.indexOf(flag) ?? -1;
      assert.equal(at >= 0 && result.starts[0]?.[at + 1] === value, kept, `${kind} ${flag}`);
      if (!kept) assert.equal(at, -1, `${kind} ${flag}`);
    }
    const templates = recent.filter(line => line.includes("reopen template: cairn"));
    assert.ok(templates.length > 0, kind);
    for (const flag of ["--model opus", "--effort high"]) assert.equal(templates.some(line => line.includes(flag)), kept, `${kind} recent ${flag}`);
  }
});
