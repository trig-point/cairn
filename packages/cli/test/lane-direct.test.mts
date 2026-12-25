import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { writeCodexDefault, readAgentIdentities, recordAgentIdentity, registerAgentIdentity, rewriteIdentityHints, type AgentIdentityRecord, type ProviderTuple } from "@cairn/connector";
import { HerdrDaemonResponseError, type DaemonRequestOptions } from "@cairn/herdr-client";
import { runLaneDirectCommand } from "../src/lane-direct.ts";
import { openDirectRuntime } from "../src/lane-direct-runtime.ts";
import { memberFixture, memberRequest } from "./member-install-fixture.mts";
import { runMemberInstall } from "./support/isolated-install-commands.mts";

const sessionId = "f6f2e92c-da31-4f0b-8f8b-e2826f65afde";
const cwd = join(tmpdir(), "cairn-direct-test");
const pane = { pane_id: "pane", terminal_id: "terminal", cwd };
const launchProcess = { pid: 11, startedAtMs: 100 };
const AT_LAUNCH = "2026-12-20T12:00:00.000Z";
const launchSettings = { permissionMode: "bypass", model: "gemini-4-neon", effort: "high" } as const;

const mismatches: Record<string, NonNullable<Parameters<typeof fixture>[1]>> = {
  "a different value": { change: { agent_session: { value: "elsewhere" } } },
  "a different agent": { change: { agent: "codex" } },
  "a different source": { change: { agent_session: { source: "herdr:gemini" } } },
  "a different tuple kind": { change: { agent_session: { kind: "path" } } },
  "a different pane": { change: { pane_id: "elsewhere" } },
  "a different terminal": { change: { terminal_id: "elsewhere" } },
  "duplicate listings": { copies: 2 },
  "the wrong Herdr session": { records: records => records.map(record => ({ ...record, herdrSession: "elsewhere" })) },
  "zero records": { records: () => [] },
  "two records": { records: records => [...records, { ...records[0]!, cairnAgentId: sessionId }] },
  "a different pane agent": { paneChange: { agent: "codex" } },
  "a different pane tuple kind": { paneChange: { kind: "path" } },
  "a different pane terminal": { paneChange: { terminal_id: "elsewhere" } },
  "a missing pane session": { paneChange: { kind: null } },
};

function fixture(kind: "claude" | "codex" | "gemini", input: {
  change?: Partial<typeof pane & { agent: string }> & { agent_session?: Partial<ProviderTuple> };
  copies?: number; records?: (records: AgentIdentityRecord[]) => AgentIdentityRecord[];
  busy?: boolean; unrecorded?: boolean; allowBypass?: boolean; storePath?: string; earlyAck?: boolean;
  paneChange?: { agent?: string; kind?: string | null; terminal_id?: string }; refusal?: string; cleanupFails?: boolean;
  processAvailable?: boolean; unproven?: boolean; priorLaunch?: boolean;
} = {}) {
  const agent = kind === "gemini" ? "agy" : kind;
  const tuple: ProviderTuple = { agent, source: kind === "gemini" ? "herdr:antigravity_cli" : `herdr:${kind}`, kind: "id", value: sessionId };
  const row = { ...pane, terminal_id: input.priorLaunch ? "previous-terminal" : pane.terminal_id, agent, agent_session: input.unproven ? null : tuple };
  const listed = { ...row, ...input.change, agent_session: input.unproven ? null : { ...tuple, ...input.change?.agent_session } };
  const reportedPane = { ...row, ...input.paneChange,
    agent_session: input.paneChange?.kind === null || input.unproven ? null : { ...tuple, kind: input.paneChange?.kind ?? "id" } };
  const processInfo = input.processAvailable ? { pane_id: pane.pane_id, shell_pid: 10, foreground_process_group_id: 11,
    foreground_processes: [{ pid: 11, argv: ["agy", "--conversation", sessionId, ...(input.priorLaunch ? ["--dangerously-skip-permissions"] : [])] }] } : undefined;
  const requests: string[] = [];
  const writes: AgentIdentityRecord[] = [];
  const output: string[] = [];
  let registered = input.storePath !== undefined;
  let started = false;
  let now = 0;
  let starts = 0;
  const runtime = {
    allowBypass: input.allowBypass ?? true, socket: "test-socket", now: () => now, startedAtMs: () => Promise.resolve(Date.parse(AT_LAUNCH)),
    wait: (milliseconds: number) => { now += milliseconds; return Promise.resolve(); },
    request: (method: string, params: Readonly<Record<string, unknown>>, _type: string, options?: DaemonRequestOptions) => {
      requests.push(method);
      switch (method) {
        case "agent.list": return Promise.resolve({ agents: registered ? Array.from({ length: input.copies ?? 1 },
          (_, index) => index > 0 && input.storePath ? { ...listed, pane_id: "another-pane" } : listed) : [] });
        case "workspace.create": return Promise.resolve({ root_pane: pane });
        case "pane.get": return Promise.resolve({ pane: registered ? reportedPane : started && (!input.earlyAck || now > 0) ? { ...pane, agent } : pane });
        case "pane.process_info": return Promise.resolve({ process_info: processInfo });
        case "pane.report_agent_session":
          assert.deepEqual([params.pane_id, params.agent, params.source, params.agent_session_id], [pane.pane_id, agent, tuple.source, sessionId]);
          registered = true;
          return Promise.resolve({});
        case "agent.start":
          assert.equal(writes.length, 1);
          assert.equal(params.kind, agent);
          options?.onAdmitted?.(1);
          if (input.refusal) return Promise.reject(new HerdrDaemonResponseError(input.refusal, "original refusal"));
          if (input.busy && ++starts === 1) return Promise.reject(new HerdrDaemonResponseError("agent_pane_busy", "pending"));
          started = true;
          return Promise.resolve({ agent: input.earlyAck ? pane : { ...pane, agent } });
        default: return Promise.reject(new Error(`Unexpected request ${method}`));
      }
    },
    identities: {
      herdrSession: "test", newClaudeSessionId: () => sessionId,
      read: async () => input.storePath === undefined
        ? { kind: "ok" as const, records: registered && input.records !== undefined ? input.records(writes) : writes }
        : await readAgentIdentities(input.storePath),
      record: (entry: AgentIdentityRecord) => {
        if (input.unrecorded) return Promise.resolve({ kind: "session-already-listed" as const });
        writes.push(entry);
        return Promise.resolve({ kind: "recorded" as const });
      },
      forget: (id: string, launchId?: string) => {
        assert.deepEqual([id, launchId], [writes[0]?.cairnAgentId, writes[0]?.launchId]);
        writes.pop();
        return input.cleanupFails ? Promise.reject(new Error("Cleanup failed")) : Promise.resolve(true);
      },
      archiveCodexThread: ({ threadId }: { threadId: string }) => { requests.push(`archive ${threadId}`); return Promise.resolve(); },
    },
    register: async (entry: AgentIdentityRecord, listed: readonly ProviderTuple[], observedLaunchId: string | undefined, observedPid: number | undefined) => {
      assert.ok(input.storePath);
      return await registerAgentIdentity(input.storePath, entry, listed, observedLaunchId, observedPid);
    },
    prepareStart: () => Promise.resolve({
      trust: () => Promise.resolve(), workspaceEnv: () => Promise.resolve(undefined),
      settings: () => Promise.resolve({ accepted: true as const, flags: [], release: () => requests.push("release settings") }), routeFlags: [],
      openThread: () => Promise.resolve({ threadId: sessionId, reap: () => Promise.resolve() }),
      openGemini: () => Promise.resolve({ sessionId, reap: () => Promise.resolve() }),
    }),
  };
  const run = (...args: string[]) => runLaneDirectCommand(args, {
    environment: {}, print: line => output.push(line), warn: line => output.push(line), runtime,
  });
  return { tuple, requests, writes, output,
    start: (spelling = agent, ...extra: string[]) => run("start", "direct-test", "--kind", spelling, "--cwd", cwd, ...extra),
    register: (spelling = agent) => run("register", "--kind", spelling, "--pane", pane.pane_id) };
}

for (const [scenario, mismatch] of Object.entries(mismatches)) {
  void test(`refuses agy readback with ${scenario}`, async () => {
    const lane = fixture("gemini", mismatch);
    assert.equal(await lane.start(), 1);
    assert.match(lane.output.join("\n"), /Registration mismatch.*herdr:antigravity_cli/u);
    assert.equal(lane.writes.length, 1);
  });
}

const acceptedKinds: Array<["claude" | "codex" | "gemini", string, boolean?]> =
  [["claude", "claude"], ["codex", "codex"], ["gemini", "agy"], ["gemini", "gemini"], ["codex", "codex before detection", true]];
for (const [kind, spelling, earlyAck] of acceptedKinds) {
  void test(`confirms matching ${spelling} registration`, async () => {
    const lane = fixture(kind, { earlyAck: earlyAck ?? false });
    assert.equal(await lane.start(earlyAck ? kind : spelling), 0);
    assert.deepEqual(lane.writes.map(({ tuple }) => tuple), [lane.tuple]);
    assert.match(lane.output.join("\n"), new RegExp(lane.writes[0]!.cairnAgentId, "u"));
    assert.equal(lane.output.includes("route: own sign-in (direct start)"), kind === "gemini");
  });
}

void test("refuses unrecorded identity before starting", async () => {
  const lane = fixture("codex", { unrecorded: true });
  assert.equal(await lane.start(), 1);
  assert.ok(!lane.requests.includes("agent.start"));
  assert.match(lane.output.join("\n"), /Identity was not recorded/u);
});

void test("refuses bypass when disabled", async () => {
  const lane = fixture("claude", { allowBypass: false });
  assert.equal(await lane.start("claude", "--bypass"), 1);
  assert.match(lane.output.join("\n"), /Bypass is disabled/u);
  assert.deepEqual(lane.requests, []);
});

void test("retries a busy new pane", async () => {
  const lane = fixture("codex", { busy: true });
  assert.equal(await lane.start(), 0);
  assert.equal(lane.requests.filter(method => method === "agent.start").length, 2);
});

async function storeFile(context: test.TestContext) {
  const folder = await mkdtemp(join(tmpdir(), "cairn-direct-"));
  context.after(async () => await rm(folder, { recursive: true, force: true }));
  return join(folder, "agent-identities.json");
}

void test("register writes a missing record and reuses a matching record", async context => {
  const storePath = await storeFile(context);
  const lane = fixture("gemini", { storePath, processAvailable: true, priorLaunch: true });
  assert.equal(await lane.register(), 0);
  assert.ok(!lane.requests.includes("pane.report_agent_session"));
  const first = await readAgentIdentities(storePath);
  assert.equal(first.kind, "ok");
  assert.equal(first.records.length, 1);
  const prior = first.records[0]!;
  assert.equal(prior.launchedAtMs, Date.parse(AT_LAUNCH), "an adopted agent's launch time is its process start");
  await registerAgentIdentity(storePath, { ...prior, launchSettings }, []);
  assert.ok(prior.launchTerminalId);
  await rewriteIdentityHints(storePath, [{
    cairnAgentId: prior.cairnAgentId, tuple: prior.tuple, launchId: prior.launchId, launchTerminalId: prior.launchTerminalId, launchProcess,
  }]);
  assert.equal(await lane.register(), 0);
  const same = await readAgentIdentities(storePath);
  assert.equal(same.kind, "ok");
  assert.deepEqual([same.records[0]?.launchId, same.records[0]?.launchProcess], [prior.launchId, launchProcess]);
  const again = fixture("gemini", { storePath, processAvailable: true });
  assert.equal(await again.register("gemini"), 0);
  const refreshed = await readAgentIdentities(storePath);
  assert.equal(refreshed.kind, "ok");
  assert.deepEqual(refreshed.records.map(record => [record.cairnAgentId, record.launchTerminalId, record.permissionMode, record.launchSettings]),
    [[prior.cairnAgentId, pane.terminal_id, undefined, { ...launchSettings, permissionMode: "default" }]]);
  assert.equal(refreshed.records[0]?.launchProcess, undefined);
  assert.match(again.output.join("\n"), new RegExp(first.records[0]!.cairnAgentId, "u"));
});

for (const change of ["same launch", "new terminal", "new launch ID"]) {
  void test(`register preserves partial readback for ${change}`, async context => {
    const path = await storeFile(context);
    const tuple = fixture("gemini").tuple;
    const record = { cairnAgentId: sessionId, herdrSession: "test", agentKind: "gemini", tuple,
      launchTerminalId: pane.terminal_id, launchId: sessionId };
    await recordAgentIdentity(path, { ...record, launchSettings, launchProcess, permissionMode: "bypass" }, []);
    const updated = await registerAgentIdentity(path, { ...record, launchSettings: { permissionMode: "default", model: "new-model" },
      launchTerminalId: change === "new terminal" ? "other" : record.launchTerminalId,
      launchId: change === "new launch ID" ? "other" : record.launchId }, [], undefined, launchProcess.pid);
    assert.deepEqual(updated.launchProcess, change === "same launch" ? launchProcess : undefined);
    assert.deepEqual(updated.launchSettings, { permissionMode: "default", model: "new-model", effort: "high" });
  });
}

for (const refusal of ["agent_start_input_failed", "agent_pane_unavailable"]) {
  void test(`cleans up after ${refusal}`, async () => {
    const lane = fixture("codex", { refusal, cleanupFails: true });
    assert.equal(await lane.start(), 1);
    assert.equal(lane.writes.length, 0);
    assert.ok(lane.requests.includes(`archive ${sessionId}`));
    assert.match(lane.output.at(-1) ?? "", /original refusal/u);
    assert.ok(lane.output.some(line => line.includes("Cleanup failed")));
  });
}

void test("releases Claude settings after a refused launch", async () => {
  const lane = fixture("claude", { refusal: "agent_start_input_failed" });
  assert.equal(await lane.start(), 1);
  assert.ok(lane.requests.includes("release settings"));
});

const registerRefusals = new Map([
  ["unreadable settings", /Launch settings unavailable/u], ["duplicate listing", /already registered elsewhere/u],
  ["conflicting owner", /another Herdr session/u], ["unproven session", /No proven session/u],
]);
for (const [scenario, warning] of registerRefusals) {
  void test(`register refuses ${scenario}`, async context => {
    const storePath = await storeFile(context);
    const lane = fixture("gemini", { storePath, copies: scenario === "duplicate listing" ? 2 : 1, unproven: scenario === "unproven session" });
    const conflict = scenario === "conflicting owner";
    if (scenario === "unreadable settings" || conflict) await recordAgentIdentity(storePath,
      { cairnAgentId: sessionId, herdrSession: conflict ? "other" : "test", agentKind: "gemini", tuple: lane.tuple }, []);
    const before = await readAgentIdentities(storePath);
    assert.equal(await lane.register(), 1);
    assert.match(lane.output.at(-1) ?? "", warning);
    assert.deepEqual(await readAgentIdentities(storePath), before);
  });
}

void test("a direct local-login Codex lane names the openai provider only over Cairn's block", { skip: process.platform === "win32" }, async (context) => {
  const input = await memberFixture("darwin");
  context.after(() => input.close());
  input.control.admission = { kind: "admitted", nodeId: memberRequest.nodeId!,
    modelGateway: { mode: "gateway", gatewayNodeId: "host", relayUrl: "ws://127.0.0.1:9", balancers: ["codex"] } };
  const installed = await runMemberInstall({ ...memberRequest, gatewayClientPorts: { codex: 23_457 } }, input.context);
  assert.equal(installed.status, "written", JSON.stringify(installed));
  const written = JSON.parse(await readFile(input.paths.configPath, "utf8")) as { connector: { transcript?: Record<string, unknown> } };
  written.connector.transcript = { ...written.connector.transcript, codexExecutablePath: process.execPath };
  await writeFile(input.paths.configPath, JSON.stringify(written));
  const codexHome = join(input.root, "lane-codex");
  await mkdir(codexHome);
  const config = join(codexHome, "config.toml");
  const flags = async () => {
    const runtime = await openDirectRuntime({ environment: { ...input.context.environment, CODEX_HOME: codexHome }, print: () => undefined, warn: () => undefined });
    return (await runtime.prepareStart({ kind: "codex", name: "direct-test", args: [], bypass: false, flags: [], settings: launchSettings })).routeFlags;
  };
  await writeFile(config, "model_provider = 'mine'\n");
  assert.deepEqual(await flags(), [], "the person's own provider");
  await writeFile(config, "");
  assert.deepEqual(await flags(), [], "no block");
  await writeCodexDefault(config, { port: 1, node: "/node", entry: "/bin.js" });
  assert.deepEqual(await flags(), ["-c", "model_provider='openai'"], "the block");
});
