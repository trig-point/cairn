import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { transcriptMask } from "../src/transcript/mask.ts";
import { ClaudeTranscriptReader } from "../src/transcript/claude/mapping.ts";
import test from "node:test";
import type { RawFeedEvent } from "@cairn/contract/fleet";
import { createPaneReaders } from "../src/agent-readings.ts";
import { museSessionLaunchReader } from "../src/muse-session-launch.ts";
import { ClaudeSessionStatusReader } from "../src/claude-session-status.ts";
import { CLAUDE_PERMISSION_MODES } from "../src/claude-mode.ts";
import { codexProcessPermissionMode } from "../src/launch-readback.ts";
import { CodexPermissionModeReader, LivePermissionModeReader, permissionModeFromRecord } from "../src/live-permission-mode.ts";

void test("the Claude mapping contains every supported harness mode and nothing else", () => {
  assert.deepEqual(CLAUDE_PERMISSION_MODES, {
    bypassPermissions: "bypass", default: "default", plan: "plan", acceptEdits: "accept-edits", auto: "auto", dontAsk: "dont-ask",
  });
});

void test("real recorded Claude lines replace bypass with default mid-session", async () => {
  const bypass: unknown = JSON.parse(await readFile(new URL("./fixtures/permission-mode/claude-bypass.jsonl", import.meta.url), "utf8"));
  const normal: unknown = JSON.parse(await readFile(new URL("./fixtures/permission-mode/claude-default.jsonl", import.meta.url), "utf8"));
  assert.equal(permissionModeFromRecord("claude", bypass), "bypass");
  assert.equal(permissionModeFromRecord("claude", normal), "default");
});

void test("Codex bypass requires never approval and danger-full-access together", async () => {
  const lines = (await readFile(new URL("./fixtures/permission-mode/codex-context.jsonl", import.meta.url), "utf8")).trim().split("\n");
  assert.equal(permissionModeFromRecord("codex", JSON.parse(lines[0]!)), "default");
  assert.equal(permissionModeFromRecord("codex", { type: "turn_context", payload: { approval_policy: "never", sandbox_policy: { type: "danger-full-access" } } }), "bypass");
  assert.equal(permissionModeFromRecord("codex", { type: "turn_context", payload: { approval_policy: "never", sandbox_policy: { type: "workspace-write" } } }), "default");
  assert.equal(permissionModeFromRecord("codex", { type: "turn_context", payload: { approval_policy: "on-request", sandbox_policy: { type: "danger-full-access" } } }), "default");
});

void test("the shared Claude index follows real mode changes and clears a malformed mode", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "permission-claude-")));
  const sessionId = "0066eac2-e21b-4d02-aa7d-3cfd95fa2661";
  const project = join(home, "projects", "test-project");
  const path = join(project, `${sessionId}.jsonl`);
  await mkdir(project, {recursive:true});
  const bypass = await readFile(new URL("./fixtures/permission-mode/claude-bypass.jsonl", import.meta.url), "utf8");
  const normal = await readFile(new URL("./fixtures/permission-mode/claude-default.jsonl", import.meta.url), "utf8");
  const reader = new ClaudeTranscriptReader({openMask: transcriptMask([]),claudeHome:home,inlineClipBytes:1024,onDiagnostic:()=>{}});
  try {
    await writeFile(path, bypass);
    assert.equal(await reader.readPermissionMode(sessionId), "bypass");
    await appendFile(path, normal);
    assert.equal(await reader.readPermissionMode(sessionId), "default");
    await appendFile(path, JSON.stringify({type:"permission-mode",permissionMode:"future"})+"\n");
    assert.equal(await reader.readPermissionMode(sessionId), undefined);
    await writeFile(path, bypass);
    assert.equal(await reader.readPermissionMode(sessionId), "bypass");
    await rm(path);
    assert.equal(await reader.readPermissionMode(sessionId), undefined);
  } finally { await rm(home,{recursive:true,force:true}); }
});

void test("Codex reads appended contexts, holds partial lines and resets replaced or truncated rollouts", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "permission-codex-")));
  const sessionId = "01a13107-1b64-7a91-abce-76bf14953af7";
  await mkdir(join(home,"sessions"));
  const path = join(home,"sessions",`rollout-test-${sessionId}.jsonl`);
  const defaultContext = (await readFile(new URL("./fixtures/permission-mode/codex-context.jsonl", import.meta.url),"utf8")).split("\n")[0]+"\n";
  const bypassContext = (await readFile(new URL("./fixtures/permission-mode/codex-context.jsonl", import.meta.url),"utf8")).split("\n")[1]!;
  let calls = 0;
  const reader = new CodexPermissionModeReader({call:()=>{calls++;return Promise.resolve({thread:{id:sessionId,path}});}}, home);
  try {
    await writeFile(path,defaultContext);
    assert.equal(await reader.read(sessionId),"default");
    await appendFile(path,bypassContext);
    assert.equal(await reader.read(sessionId),undefined);
    await appendFile(path,"\n");
    assert.equal(await reader.read(sessionId),"bypass");
    assert.equal(calls,1);
    await writeFile(path, "{}\n");
    assert.equal(await reader.read(sessionId),undefined);
    await rm(path);
    await writeFile(path, defaultContext);
    assert.equal(await reader.read(sessionId),"default");
    await appendFile(path,JSON.stringify({type:"turn_context",payload:{}})+"\n");
    assert.equal(await reader.read(sessionId),undefined);
  } finally { await rm(home,{recursive:true,force:true}); }
});

void test("feed readings update only their listed session, clear failed reads, and omit unsupported harnesses", async () => {
  let mode: "bypass" | "default" | undefined = "bypass";
  let fails = false;
  const reader = new LivePermissionModeReader({
    readClaude: () => fails ? Promise.reject(new Error("unreadable")) : Promise.resolve({ permissionMode: mode }),
    codex: new CodexPermissionModeReader({call:()=>Promise.resolve({})}, "/missing"), onDiagnostic:()=>{},
  });
  const agent = {terminal_id:"terminal",pane_id:"pane",workspace_id:"workspace",agent_status:"idle" as const,agent:"claude",permission_mode:"bypass" as const,agent_session:{agent:"claude",source:"herdr:claude",kind:"id",value:"session"}};
  const event = {event:"agent.list" as const,agents:[agent]};
  const stampedMode = () => { const result = reader.apply(event); return result.event === "agent.list" ? result.agents[0]?.live_permission_mode : undefined; };
  assert.equal(stampedMode(),undefined);
  await reader.settled();
  assert.equal(stampedMode(),"bypass");
  await reader.settled();
  mode = "default";
  stampedMode();
  await reader.settled();
  assert.equal(stampedMode(),"default");
  await reader.settled();
  fails = true;
  stampedMode();
  await reader.settled();
  assert.equal(stampedMode(),undefined);
  await reader.settled();
  const replaced = reader.apply({...event,agents:[{...agent,agent_session:{...agent.agent_session,value:"new-session"}}]});
  assert.equal(replaced.event === "agent.list" ? replaced.agents[0]?.live_permission_mode : "wrong-event",undefined);
  await reader.settled();
  const unsupported = reader.apply({...event,agents:[{...agent,agent:"other",live_permission_mode:"bypass" as const}]});
  assert.equal(unsupported.event === "agent.list" ? unsupported.agents[0]?.live_permission_mode : "wrong-event",undefined);
});

void test("generated permission records agree with the independently written harness outcomes", () => {
  const readings = [
    ["default", "default"], ["bypassPermissions", "bypass"], ["plan", "plan"], ["acceptEdits", "accept-edits"], ["auto", "auto"], ["dontAsk", "dont-ask"],
  ] as const;
  fc.assert(fc.property(fc.constantFrom(...readings), fc.jsonValue(), ([harnessMode, expected], noise) => {
    assert.equal(permissionModeFromRecord("claude", {type:"permission-mode",permissionMode:harnessMode,noise}),expected);
    assert.equal(permissionModeFromRecord("claude", {type:"permission-mode",permissionMode:harnessMode,isSidechain:true,noise}),undefined);
  }));
});

void test("complete unparseable lines clear both harness readings but partial lines do not", async (context) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "permission-malformed-")));
  const sessionId = "0066eac2-e21b-4d02-aa7d-3cfd95fa2661";
  const project = join(home, "projects", "test-project");
  await mkdir(project, { recursive: true });
  await mkdir(join(home, "sessions"));
  const claudePath = join(project, `${sessionId}.jsonl`);
  const codexPath = join(home, "sessions", `rollout-test-${sessionId}.jsonl`);
  const claude = new ClaudeTranscriptReader({ openMask: transcriptMask([]), claudeHome: home, inlineClipBytes: 1024, onDiagnostic: () => {} });
  const codex = new CodexPermissionModeReader({ call: () => Promise.resolve({ thread: { id: sessionId, path: codexPath } }) }, home);
  try {
    await writeFile(claudePath, await readFile(new URL("./fixtures/permission-mode/claude-bypass.jsonl", import.meta.url), "utf8"));
    const bypassContext = (await readFile(new URL("./fixtures/permission-mode/codex-context.jsonl", import.meta.url), "utf8")).split("\n")[1]!;
    await writeFile(codexPath, `${bypassContext}\n`);
    for (const [path, read] of [[claudePath, () => claude.readPermissionMode(sessionId)], [codexPath, () => codex.read(sessionId)]] as const) {
      await context.test(path, async () => {
      assert.equal(await read(), "bypass");
      await appendFile(path, "{broken");
      assert.equal(await read(), "bypass");
      await appendFile(path, "\n");
      assert.equal(await read(), undefined, path);
      assert.equal(await read(), undefined);
      });
    }
  } finally { await rm(home, { recursive: true, force: true }); }
});

void test("Claude finds a mode older than 200 records and carries it through later noise", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "permission-history-")));
  const sessionId = "0066eac2-e21b-4d02-aa7d-3cfd95fa2661";
  const project = join(home, "projects", "test-project");
  await mkdir(project, { recursive: true });
  const path = join(project, `${sessionId}.jsonl`);
  const reader = new ClaudeTranscriptReader({ openMask: transcriptMask([]), claudeHome: home, inlineClipBytes: 1024, onDiagnostic: () => {} });
  const noise = "{}\n".repeat(450);
  try {
    const prompt = JSON.stringify({ type: "user", uuid: "prompt", message: { role: "user", content: "hello" } }) + "\n";
    await writeFile(path, (await readFile(new URL("./fixtures/permission-mode/claude-bypass.jsonl", import.meta.url), "utf8")) + prompt + noise);
    assert.equal(await reader.readPermissionMode(sessionId), "bypass");
    const page = await reader.read({ sessionId, direction: "before", limit: 10, signal: new AbortController().signal });
    assert.equal(page.entries.length, 1, "opening chat still indexes the historical prompt");
    await appendFile(path, noise);
    assert.equal(await reader.readPermissionMode(sessionId), "bypass");
    await appendFile(path, (await readFile(new URL("./fixtures/permission-mode/claude-default.jsonl", import.meta.url), "utf8")) + noise);
    assert.equal(await reader.readPermissionMode(sessionId), "default");
  } finally { await rm(home, { recursive: true, force: true }); }
});

const paneInfo = (paneId: string, argv: readonly string[]) => ({pane_id:paneId,shell_pid:10,foreground_process_group_id:20,foreground_processes:[{pid:20,name:"agy.exe",argv}]});
const geminiReader = (readGeminiProcessInfo: (paneId: string) => Promise<unknown>) => new LivePermissionModeReader({
  readClaude: () => Promise.resolve({}), codex: new CodexPermissionModeReader({call:()=>Promise.resolve({})}, "/missing"), onDiagnostic:()=>{}, readGeminiProcessInfo,
});
const geminiList = {event:"agent.list" as const,agents:[{terminal_id:"terminal",pane_id:"pane",workspace_id:"workspace",agent_status:"idle" as const,agent:"agy"}]};
const firstLiveMode = (event: RawFeedEvent) => event.event === "agent.list" ? event.agents[0]?.live_permission_mode : "wrong-event";

void test("a Gemini lane without a session reports its live agy process's mode", async () => {
  let argv = ["agy", "--dangerously-skip-permissions"];
  const reader = geminiReader((paneId) => Promise.resolve(paneInfo(paneId, argv)));
  const liveMode = async () => { reader.apply(geminiList); await reader.settled(); const result = reader.apply(geminiList); await reader.settled(); return firstLiveMode(result); };
  assert.equal(await liveMode(), "bypass");
  argv = ["agy", "--model", "gemini-3-pro"];
  assert.equal(await liveMode(), "default");
});

void test("a Gemini pane whose foreground leader is not agy carries no live mode", async () => {
  const reader = geminiReader((paneId) => Promise.resolve(paneInfo(paneId, ["/bin/sh", "lane.sh", "--dangerously-skip-permissions"])));
  reader.apply(geminiList);
  await reader.settled();
  assert.equal(firstLiveMode(reader.apply(geminiList)), undefined);
  await reader.settled();
});

void test("a Gemini read that settles after its lane left does not set the live mode", async () => {
  const answers: Array<(info: unknown) => void> = [];
  const reader = geminiReader(() => new Promise((resolve) => { answers.push(resolve); }));
  reader.apply(geminiList);
  reader.apply({event:"agent.list",agents:[]});
  answers[0]?.(paneInfo("pane", ["agy", "--dangerously-skip-permissions"]));
  await reader.settled();
  assert.equal(firstLiveMode(reader.apply(geminiList)), undefined);
  answers[1]?.(paneInfo("pane", ["agy"]));
  await reader.settled();
  assert.equal(firstLiveMode(reader.apply(geminiList)), "default");
  answers[2]?.(paneInfo("pane", ["agy"]));
  await reader.settled();
});

/** The connector's own chain: a session file names the running process, and the transcript holds the records. */
async function resumedSession(run: (lane: Readonly<{
  startProcess: (startedAt: string) => void;
  record: (line: Record<string, unknown>) => Promise<void>;
  listedMode: () => Promise<string | undefined>;
}>) => Promise<void>): Promise<void> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "permission-resume-")));
  const sessionId = "0066eac2-e21b-4d02-aa7d-3cfd95fa2661";
  const project = join(root, "projects", "test-project");
  const path = join(project, `${sessionId}.jsonl`);
  await mkdir(project, { recursive: true });
  await writeFile(path, "");
  let pid = 100;
  let startedAt = 0;
  const status = new ClaudeSessionStatusReader({ source: {
    listFileNames: () => Promise.resolve([`${pid}.json`]),
    readFile: () => Promise.resolve(JSON.stringify({ pid, sessionId, procStart: "Thu Dec 24 07:00:00 2026", status: "idle", statusUpdatedAt: startedAt, startedAt })),
    readProcessStartTimes: () => Promise.resolve(new Map([[pid, Date.parse("2026-12-24T07:00:00Z")]])),
    isAlive: () => true,
  } });
  const { livePermissionMode } = createPaneReaders({
    transcript: { claudeHome: root, inlineClipBytes: 1024 }, stateRoot: root, nodeId: "node", spawnRoot: undefined, agentRoutes: undefined,
    claudeReader: new ClaudeTranscriptReader({ openMask: transcriptMask([]), claudeHome: root, inlineClipBytes: 1024, onDiagnostic: () => {} }),
    claudeProcesses: status, openMask: undefined, codexServer: undefined, readProcessInfo: () => Promise.resolve({}), onDiagnostic: () => {},
    readMuse: false,
  });
  const event: RawFeedEvent = { event: "agent.list", agents: [{ terminal_id: "terminal", pane_id: "pane", workspace_id: "workspace",
    agent_status: "idle", agent: "claude", permission_mode: "bypass", agent_session: { agent: "claude", source: "herdr:claude", kind: "id", value: sessionId } }] };
  const list = () => livePermissionMode.apply(status.apply(event));
  try {
    await run({
      startProcess: (at) => { pid += 1; startedAt = Date.parse(at); },
      record: (line) => appendFile(path, `${JSON.stringify(line)}\n`),
      listedMode: async () => {
        list();
        await livePermissionMode.settled();
        const listed = list();
        await livePermissionMode.settled();
        return listed.event === "agent.list" ? listed.agents[0]?.live_permission_mode : "wrong-event";
      },
    });
  } finally { await rm(root, { recursive: true, force: true }); }
}

const turn = (permissionMode: string, timestamp: string) => ({ type: "user", permissionMode, timestamp, message: { content: "ok" } });
const undatedMode = (permissionMode: string) => ({ type: "permission-mode", permissionMode });

void test("a session resumed in a new process sends no live mode until that process records one", async () => {
  await resumedSession(async ({ startProcess, record, listedMode }) => {
    startProcess("2026-12-24T07:00:00Z");
    await record(turn("auto", "2026-12-24T07:01:00Z"));
    assert.equal(await listedMode(), "auto");
    // Exit writes the mode again, undated, before the resume.
    await record(undatedMode("auto"));
    startProcess("2026-12-24T07:05:00Z");
    assert.equal(await listedMode(), undefined);
    await record(turn("bypassPermissions", "2026-12-24T07:06:00Z"));
    assert.equal(await listedMode(), "bypass");
  });
});

void test("a mode recorded after the process started wins over the launched mode", async () => {
  await resumedSession(async ({ startProcess, record, listedMode }) => {
    startProcess("2026-12-24T07:00:00Z");
    await record(turn("default", "2026-12-24T07:01:00Z"));
    assert.equal(await listedMode(), "default");
    await record({ type: "system", timestamp: "2026-12-24T07:02:00Z" });
    await record(undatedMode("plan"));
    assert.equal(await listedMode(), "plan");
  });
});

void test("an open switch drops the live mode, and the old process's reading does not come back after it", async () => {
  const answers: ((info: unknown) => void)[] = [];
  const reader = geminiReader(() => new Promise((resolve) => { answers.push(resolve); }));
  reader.apply(geminiList);
  answers[0]?.(paneInfo("pane", ["agy", "--dangerously-skip-permissions"]));
  await reader.settled();
  assert.equal(firstLiveMode(reader.apply(geminiList)), "bypass");
  const switching = geminiList.event !== "agent.list" ? geminiList : { ...geminiList,
    agents: geminiList.agents.map((agent) => ({ ...agent, agent_switch: { id: "switch", permissionMode: "default" as const, state: "starting" as const } })) };
  assert.equal(firstLiveMode(reader.apply(switching)), undefined);
  assert.equal(firstLiveMode(reader.apply(geminiList)), undefined);
  for (const answer of answers) answer(paneInfo("pane", ["agy"]));
  await reader.settled();
});

void test("a Codex turn's model and effort are sent live beside the start flags", async (context) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "live-launch-codex-")));
  context.after(() => rm(home, { recursive: true, force: true }));
  const sessionId = "01a13107-1b64-7a91-abce-76bf14953af7";
  await mkdir(join(home, "sessions"));
  const path = join(home, "sessions", `rollout-test-${sessionId}.jsonl`);
  const turn = (effort: string): string => `${JSON.stringify({ type: "turn_context", payload: { model: "gpt-6-luna", effort } })}\n`;
  const reader = new CodexPermissionModeReader({ call: () => Promise.resolve({ thread: { id: sessionId, path } }) }, home);
  const reply = (type: string): string => `${JSON.stringify({ type: "response_item", payload: { type, role: "assistant" } })}\n`;
  await writeFile(path, turn("max"));
  await reader.read(sessionId);
  assert.equal(reader.launch(sessionId), undefined);
  await appendFile(path, reply("reasoning"));
  await reader.read(sessionId);
  // A turn cancelled before the model replied keeps the older value.
  await appendFile(path, `${turn("high")}${JSON.stringify({ type: "response_item", payload: { type: "message", role: "user" } })}\n`);
  await reader.read(sessionId);
  assert.deepEqual(reader.launch(sessionId), { model: "gpt-6-luna", effort: "max" });
  await appendFile(path, turn("low") + reply("message"));
  await reader.read(sessionId);
  assert.deepEqual(reader.launch(sessionId), { model: "gpt-6-luna", effort: "low" });
  await appendFile(path, `${JSON.stringify({ type: "event_msg", payload: {} })}\n`);
  await reader.read(sessionId);
  assert.deepEqual(reader.launch(sessionId), { model: "gpt-6-luna", effort: "low" });

  const live = new LivePermissionModeReader({ readClaude: () => Promise.resolve({}), codex: reader, onDiagnostic: () => {} });
  const list = { event: "agent.list" as const, agents: [{ terminal_id: "term", pane_id: "w1:p1", workspace_id: "w1",
    agent_status: "idle" as const, agent: "codex", agent_session: { source: "herdr:codex", agent: "codex", kind: "id" as const, value: sessionId } }] };
  live.apply(list);
  await live.settled();
  const stamped = live.apply(list);
  assert.deepEqual(stamped.event === "agent.list" ? stamped.agents[0]?.live_launch : undefined, { model: "gpt-6-luna", effort: "low" });
});

void test("a resumed Codex row shows its current permission mode", async (context) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "codex-row-mode-")));
  context.after(() => rm(home, { recursive: true, force: true }));
  const sessionId = "01a13107-1b64-7a91-abce-76bf14953af7";
  await mkdir(join(home, "sessions"));
  const path = join(home, "sessions", `rollout-test-${sessionId}.jsonl`);
  const codex = new CodexPermissionModeReader({ call: () => Promise.resolve({ thread: { id: sessionId, path } }) }, home);
  const reader = new LivePermissionModeReader({ readClaude: () => Promise.resolve({}), codex, onDiagnostic: () => {} });
  const start = Date.parse("2027-01-01T12:00:00Z");
  const cases = [
    ["bypass start and older default show Bypass", "bypass", "default", "2027-01-01T11:59:59Z", "same", "bypass", undefined],
    ["working bypass start and older default show Bypass", "bypass", "default", "2027-01-01T11:59:59Z", "same", "bypass", undefined, "working"],
    ["bypass start and newer default show no mark", "bypass", "default", "2027-01-01T12:00:01Z", "same", "default", "default"],
    ["default start and older bypass show Bypass", undefined, "bypass", "2027-01-01T11:59:59Z", "plain", "bypass", "bypass"],
    ["hand-started bypass process with older default record shows Bypass", undefined, "default", "2027-01-01T11:59:59Z", "bypass-argv", "bypass", "bypass"],
    ["unknown process start hides old default", "bypass", "default", "2027-01-01T11:59:59Z", "unknown", "bypass", undefined],
    ["another conversation's process hides old default", "bypass", "default", "2027-01-01T11:59:59Z", "other", "bypass", undefined],
    ["a record without a readable time hides default", "bypass", "default", "unknown", "plain", "bypass", undefined],
  ] as const;
  for (const [title, startMode, mode, timestamp, process, shown, liveMode, status = "idle"] of cases) {
    await context.test(title, async () => {
      const payload = mode === "bypass" ? { approval_policy: "never", sandbox_policy: { type: "danger-full-access" } }
        : { approval_policy: "on-request", sandbox_policy: { type: "workspace-write" } };
      await writeFile(path, `${JSON.stringify({ timestamp, type: "turn_context", payload })}\n`);
      const event = { event: "agent.list", agents: [{ agent: "codex", terminal_id: "term", pane_id: "pane", workspace_id: "work",
        agent_status: status, ...(startMode === undefined ? {} : { permission_mode: startMode }),
        agent_session: { agent: "codex", source: "herdr:codex", kind: "id", value: sessionId } }] } satisfies RawFeedEvent;
      const argv = process === "bypass-argv" ? ["codex", "--dangerously-bypass-approvals-and-sandbox", "resume", sessionId]
        : process === "plain" ? ["codex", "resume", sessionId] : undefined;
      const processes = () => process === "unknown" ? undefined : { process: { pid: 41, startedAtMs: start },
        listedSession: process === "other" ? "another-session" : sessionId, ...(argv === undefined ? {} : { argv }) };
      reader.apply(event, processes);
      await reader.settled();
      const result = reader.apply(event, processes);
      const row = result.event === "agent.list" ? result.agents[0] : undefined;
      await reader.settled();
      assert.equal(row?.live_permission_mode, liveMode);
      assert.equal(row?.live_permission_mode ?? row?.permission_mode ?? "default", shown);
    });
  }
});

void test("a replaced or outrun rollout file forgets the last answer's values", async (context) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "live-launch-codex-skip-")));
  context.after(() => rm(home, { recursive: true, force: true }));
  const sessionId = "01a13107-1b64-7a91-abce-76bf14953af7";
  await mkdir(join(home, "sessions"));
  const path = join(home, "sessions", `rollout-test-${sessionId}.jsonl`);
  const answeredTurn = `${JSON.stringify({ type: "turn_context", payload: { model: "gpt-6-luna", effort: "max" } })}\n`
    + `${JSON.stringify({ type: "response_item", payload: { type: "custom_tool_call" } })}\n`;
  const reader = new CodexPermissionModeReader({ call: () => Promise.resolve({ thread: { id: sessionId, path } }) }, home);
  await writeFile(path, answeredTurn);
  await reader.read(sessionId);
  assert.equal(reader.launch(sessionId)?.effort, "max");
  await appendFile(path, `${JSON.stringify({ type: "event_msg", payload: { padding: "x".repeat(1024 * 1024) } })}\n`);
  await reader.read(sessionId);
  assert.equal(reader.launch(sessionId), undefined);
  await appendFile(path, answeredTurn);
  await reader.read(sessionId);
  assert.equal(reader.launch(sessionId)?.effort, "max");
  await writeFile(path, "{}\n");
  await reader.read(sessionId);
  assert.equal(reader.launch(sessionId), undefined);
});

void test("without a Codex server, a Codex agent's session file is found by its ID", async (context) => {
  const codexHome = await realpath(await mkdtemp(join(tmpdir(), "live-launch-codex-host-")));
  context.after(() => rm(codexHome, { recursive: true, force: true }));
  const sessionId = "01a13107-1b64-7a91-abce-76bf14953af7";
  const started = new Date(Number.parseInt(sessionId.replace("-", "").slice(0, 12), 16));
  const folder = join(codexHome, "sessions", String(started.getFullYear()),
    String(started.getMonth() + 1).padStart(2, "0"), String(started.getDate()).padStart(2, "0"));
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, `rollout-test-${sessionId}.jsonl`),
    `${JSON.stringify({ type: "turn_context", payload: { model: "gpt-6-luna", effort: "high" } })}\n${JSON.stringify({ type: "response_item", payload: { type: "reasoning" } })}\n`);
  const { livePermissionMode } = createPaneReaders({
    transcript: { codexHome, inlineClipBytes: 1024 }, stateRoot: codexHome, nodeId: "node", spawnRoot: undefined, agentRoutes: undefined,
    claudeReader: { readLive: () => Promise.resolve({}) }, openMask: undefined,
    claudeProcesses: undefined, codexServer: undefined, readProcessInfo: () => Promise.resolve({}), onDiagnostic: () => {}, readMuse: false,
  });
  const list: RawFeedEvent = { event: "agent.list", agents: [{ terminal_id: "term", pane_id: "w1:p1", workspace_id: "w1",
    agent_status: "idle", agent: "codex", agent_session: { source: "herdr:codex", agent: "codex", kind: "id", value: sessionId } }] };
  livePermissionMode.apply(list);
  await livePermissionMode.settled();
  const stamped = livePermissionMode.apply(list);
  await livePermissionMode.settled();
  assert.deepEqual(stamped.event === "agent.list" ? stamped.agents[0]?.live_launch : undefined, { model: "gpt-6-luna", effort: "high" });
});

const MUSE_SESSION = "01a2ba9b-b6cf-7682-b4fe-ded777171e6e";

// Record shape measured from a Muse 1.5.5 session file.
const museMode = (files: string | undefined, approval: string) => `${JSON.stringify({
  payload_type: "runtime.session.permission_profile_committed",
  payload: { resolved_snapshot: { ...(files === undefined ? {} : { filesystem: { mode: files } }), approval } },
})}\n`;

async function museFolder(context: test.TestContext): Promise<Readonly<{ home: string; file: string }>> {
  const home = await realpath(await mkdtemp(join(tmpdir(), "live-mode-muse-")));
  context.after(() => rm(home, { recursive: true, force: true }));
  const folder = join(home, "muse", "sessions", "2026", "12", "28", MUSE_SESSION);
  await mkdir(folder, { recursive: true });
  return { home, file: join(folder, "session.jsonl") };
}

function museReaders(home: string, readMuse: boolean) {
  const before = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = home;
  try {
    return createPaneReaders({
      transcript: { inlineClipBytes: 1024 }, stateRoot: home, nodeId: "node", spawnRoot: undefined, agentRoutes: undefined,
      claudeReader: { readLive: () => Promise.resolve({}) }, openMask: undefined, claudeProcesses: undefined,
      codexServer: undefined, readProcessInfo: () => Promise.resolve({}), onDiagnostic: () => {}, readMuse,
    });
  } finally {
    if (before === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = before;
  }
}

async function museRowMode(reader: LivePermissionModeReader): Promise<string | undefined> {
  const list: RawFeedEvent = { event: "agent.list", agents: [{ terminal_id: "term", pane_id: "w1:p1", workspace_id: "w1",
    agent_status: "idle", agent: "muse", agent_session: { source: "herdr:muse", agent: "muse", kind: "id", value: MUSE_SESSION } }] };
  reader.apply(list);
  await reader.settled();
  const stamped = reader.apply(list);
  await reader.settled();
  return stamped.event === "agent.list" ? stamped.agents[0]?.live_permission_mode : "no list";
}

void test("a Muse row carries the mode its conversation last recorded", async (context) => {
  const { home, file } = await museFolder(context);
  const { livePermissionMode } = museReaders(home, true);
  await writeFile(file, "{}\n");
  assert.equal(await museRowMode(livePermissionMode), undefined, "no permission record is no reading");
  await appendFile(file, museMode("unrestricted", "allow_all"));
  assert.equal(await museRowMode(livePermissionMode), "bypass");
  await appendFile(file, museMode("managed", "on_request"));
  assert.equal(await museRowMode(livePermissionMode), "default", "bypass needs both");
  await appendFile(file, museMode("unrestricted", "allow_all") + museMode(undefined, "allow_all"));
  assert.equal(await museRowMode(livePermissionMode), undefined, "a damaged record is no reading, and no older one stands in");
  const unread = museReaders(home, false).livePermissionMode;
  await appendFile(file, museMode("unrestricted", "allow_all"));
  assert.deepEqual([unread.readsMuse, await museRowMode(unread)], [false, undefined]);
});

void test("a broken complete Muse line clears the older mode", async (context) => {
  const { home, file } = await museFolder(context);
  const { livePermissionMode } = museReaders(home, true);
  await writeFile(file, museMode("unrestricted", "allow_all"));
  assert.equal(await museRowMode(livePermissionMode), "bypass");
  await appendFile(file, "{broken}\n");
  assert.equal(await museRowMode(livePermissionMode), undefined);
});

void test("unknown Muse permission values give no live mode", async (context) => {
  const { home, file } = await museFolder(context);
  const { livePermissionMode } = museReaders(home, true);
  await writeFile(file, museMode("unrestricted", "allow_all"));
  assert.equal(await museRowMode(livePermissionMode), "bypass");
  await appendFile(file, museMode("unknown", "allow_all"));
  assert.equal(await museRowMode(livePermissionMode), undefined);
  await appendFile(file, museMode("managed", "unknown"));
  assert.equal(await museRowMode(livePermissionMode), undefined);
});

void test("a Muse mode the time limit cut off is no reading, not the one read before", async (context) => {
  const { home, file } = await museFolder(context);
  const limit = new AbortController();
  const read = museSessionLaunchReader({ museHome: join(home, "muse"), limit: () => limit.signal, seeks: "mode" });
  await writeFile(file, museMode("unrestricted", "allow_all"));
  assert.equal((await read({ sessionId: MUSE_SESSION })).mode, "bypass");
  limit.abort();
  await appendFile(file, museMode("managed", "on_request") + `${JSON.stringify({ payload_type: "other", text: "x".repeat(2048) })}\n`.repeat(2048));
  const cut = await read({ sessionId: MUSE_SESSION });
  assert.deepEqual([cut.cutOff, cut.mode], [true, undefined]);
});

void test("a Codex permission change no turn has followed counts, and a granular approval is read", () => {
  const settings = (approval: unknown, profile: string) => ({ type: "event_msg",
    payload: { type: "thread_settings_applied", thread_settings: { approval_policy: approval, permission_profile: { type: profile } } } });
  const granular = { granular: { sandbox_approval: false } };
  for (const [record, mode] of [[settings("never", "disabled"), "bypass"], [settings("on-request", "managed"), "default"],
    [settings("never", "managed"), "default"], [settings(granular, "managed"), "default"], [settings("never", "later"), undefined],
    [{ type: "turn_context", payload: { approval_policy: granular, sandbox_policy: { type: "workspace-write" } } }, "default"],
    [{ type: "event_msg", payload: { type: "task_complete" } }, undefined]] as const) {
    assert.equal(permissionModeFromRecord("codex", record), mode, JSON.stringify(record));
  }
});

void test("Codex reads a mode record more than two MiB from the end", async context => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "permission-codex-")));
  context.after(async () => await rm(home, { recursive: true, force: true }));
  const sessionId = "01a13107-1b64-7a91-abce-76bf14953af7";
  await mkdir(join(home, "sessions"));
  const path = join(home, "sessions", `rollout-test-${sessionId}.jsonl`);
  const codex = new CodexPermissionModeReader({ call: () => Promise.resolve({ thread: { id: sessionId, path } }) }, home);
  const reader = new LivePermissionModeReader({ readClaude: () => Promise.resolve({}), codex, onDiagnostic: () => {} });
  const tail = JSON.stringify({ type: "response_item", payload: "x".repeat(2 * 1024 * 1024) }) + "\n";
  await writeFile(path, tail);
  assert.deepEqual([await reader.codex(sessionId), await codex.read(sessionId)], [{ kind: "none" }, undefined]);
  const records = await readFile(new URL("./fixtures/permission-mode/codex-context.jsonl", import.meta.url), "utf8");
  await writeFile(path, records.trimEnd() + "\n" + tail);
  assert.deepEqual([await reader.codex(sessionId), await codex.read(sessionId)], [{ kind: "mode", mode: "bypass" }, "bypass"]);
  await appendFile(path, `${JSON.stringify({ type: "turn_context", payload: { approval_policy: "mystery", sandbox_policy: { type: "read-only" } } })}\n${tail}`);
  assert.deepEqual([await reader.codex(sessionId), await codex.read(sessionId)], [{ kind: "unread" }, undefined]);
});

void test("Codex mode reading handles order, unfinished lines, waiting bypass switches and failed backfill", async context => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "codex-mode-rules-")));
  context.after(async () => await rm(home, { recursive: true, force: true }));
  const sessionId = "01a13107-1b64-7a91-abce-76bf14953af7";
  const path = join(home, "sessions", `rollout-test-${sessionId}.jsonl`);
  await mkdir(join(home, "sessions"));
  const codex = new CodexPermissionModeReader({ call: () => Promise.resolve({ thread: { id: sessionId, path } }) }, home);
  const applied = (timestamp: string, thread_settings: Record<string, unknown>) =>
    `${JSON.stringify({ timestamp, type: "event_msg", payload: { type: "thread_settings_applied", thread_settings } })}\n`;
  await writeFile(path, applied("2027-01-01T12:00:05.000Z", { approval_policy: "on-request",
    permission_profile: { type: "managed", file_system: { type: "restricted", write: [] }, network: "restricted" } })
    + applied("2027-01-01T12:00:10.000Z", { model: "gpt-6.2-sol", service_tier: "priority" }));
  assert.deepEqual([await codex.readFresh(sessionId), await codex.read(sessionId)],
    [{ kind: "mode", mode: "default", atMs: Date.parse("2027-01-01T12:00:05.000Z") }, "default"]);
  await appendFile(path, "{\"type\":\"event_msg\"");
  assert.deepEqual([await codex.readFresh(sessionId), await codex.read(sessionId)], [{ kind: "unread" }, undefined]);
  await appendFile(path, "}\n" + applied("2027-01-01T12:00:12.000Z", { approval_policy: "never", permission_profile: { type: "disabled" } }) + "{\"half\"");
  assert.deepEqual([await codex.readFresh(sessionId), await codex.read(sessionId)], [{ kind: "unread" }, "bypass"]);
  const live = new LivePermissionModeReader({ readClaude: () => Promise.resolve({}), codex, onDiagnostic: () => {} });
  const baseRow = { agent: "codex", terminal_id: "term", pane_id: "pane", workspace_id: "work", agent_status: "idle" as const,
    agent_session: { agent: "codex", source: "herdr:codex", kind: "id" as const, value: sessionId } };
  live.apply({ event: "agent.list", agents: [baseRow] });
  await live.settled();
  const waiting = live.apply({ event: "agent.list", agents: [{ ...baseRow, agent_switch: { id: "sw-1", permissionMode: "default", state: "waiting" } }] });
  assert.equal(waiting.event === "agent.list" ? waiting.agents[0]?.live_permission_mode : undefined, "bypass");
  await live.settled();
  const old = { kind: "mode", mode: "default", atMs: 500 } as const;
  const none = { kind: "none" } as const;
  const resume = (...flags: string[]) => ["codex", ...flags, "resume", sessionId];
  const check = (record: Parameters<typeof codexProcessPermissionMode>[0]["record"], argv: readonly string[] | undefined) =>
    codexProcessPermissionMode({ record, argv, sessionId, startedAtMs: 1_000 });
  for (const [record, argv, expected] of [
    [{ kind: "mode", mode: "bypass", atMs: 1_500 }, undefined, "bypass"], [{ kind: "unread" }, resume("--yolo"), undefined],
    [{ kind: "mode", mode: "bypass" }, resume("--yolo"), undefined], [old, resume("--dangerously-bypass-approvals-and-sandbox"), "bypass"],
    [none, resume("--yolo"), "bypass"], [none, resume("-a", "never", "-s", "danger-full-access"), "bypass"],
    [none, resume("--ask-for-approval", "on-request", "--sandbox", "workspace-write"), "default"],
    [none, resume("-a=untrusted", "-s=read-only"), "default"], [old, resume("-c", "model_reasoning_effort=high"), "default"],
    [none, resume(), undefined], [old, ["codex", "--yolo", "resume", "other"], undefined], [old, ["codex", "--yolo"], undefined], [old, undefined, undefined],
    [old, resume("-a", "on-request"), undefined], [old, resume("-s", "workspace-write"), undefined],
    [old, resume("-c", "approval_policy=never"), undefined], [old, resume("-p", "work"), undefined], [old, resume("-a", "on-failure", "-s", "workspace-write"), undefined],
  ] as const) assert.equal(check(record, argv), expected);
  const big = JSON.stringify({ type: "response_item", payload: "x".repeat(2 * 1024 * 1024) }) + "\n"
    + applied("2027-01-01T12:00:20.000Z", { model: "gpt-6.2-sol", model_provider_id: "openai", service_tier: "priority" })
    + `${JSON.stringify({ timestamp: "2027-01-01T12:00:21.000Z", type: "event_msg", payload: { type: "task_complete", turn_id: "turn-1" } })}\n`;
  await writeFile(path, big);
  let scans = 0;
  const failing = new CodexPermissionModeReader({ call: () => Promise.resolve({ thread: { id: sessionId, path } }) }, home, undefined, () => true, {
    scan: () => { scans += 1; return Promise.reject(new DOMException("timed out", "TimeoutError")); },
  });
  for (const step of ["first", "second"] as const) {
    if (step === "second") await appendFile(path, `${JSON.stringify({ type: "event_msg", payload: { type: "token_count" } })}\n`);
    const read = await failing.readLive(sessionId);
    assert.deepEqual([read.permissionMode, read.lastTurn?.id, failing.speed(sessionId, 0), scans], [undefined, "turn-1", "priority", 1]);
  }
});

void test("a Muse switch mode read excludes cached, older and untimed records", async (context) => {
  const { home, file } = await museFolder(context);
  const read = museSessionLaunchReader({ museHome: join(home, "muse"), limit: () => new AbortController().signal, seeks: "mode" });
  const target = { sessionId: MUSE_SESSION };
  const sinceMs = 1_500;
  const old = JSON.parse(museMode("unrestricted", "allow_all")) as Record<string, unknown>;
  const fresh = JSON.parse(museMode("managed", "on_request")) as Record<string, unknown>;
  await writeFile(file, JSON.stringify({ ...old, recorded_at: 1_400_000 }) + "\n");
  assert.equal((await read(target)).mode, "bypass");
  await appendFile(file, JSON.stringify({ ...old, recorded_at: undefined }) + "\n");
  assert.equal((await read({ ...target, sinceMs })).mode, undefined);
  await appendFile(file, JSON.stringify({ ...fresh, recorded_at: 1_600_000 }) + "\n");
  assert.equal((await read({ ...target, sinceMs })).mode, "default");
});

void test("a Muse switch mode read ignores a commit before the newest resume in the same second", async context => {
  const { home, file } = await museFolder(context);
  const read = museSessionLaunchReader({ museHome: join(home, "muse"), limit: () => new AbortController().signal, seeks: "mode" });
  const target = { sessionId: MUSE_SESSION, sinceMs: 1_500, currentResume: true } as const;
  const committed = JSON.parse(museMode("managed", "on_request")) as Record<string, unknown>;
  const resumed = (recorded_at: number) => JSON.stringify({ recorded_at, payload_type: "session.resumed" }) + "\n";
  await writeFile(file, resumed(1_600_000) + JSON.stringify({ ...committed, recorded_at: 1_700_000 }) + "\n" + resumed(1_800_000));
  assert.equal((await read(target)).mode, undefined);
  await appendFile(file, JSON.stringify({ ...committed, recorded_at: 1_900_000 }) + "\n");
  assert.equal((await read(target)).mode, "default");
});

void test("Codex speed comes from the latest supported rollout settings before a reply", async (context) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "codex-speed-")));
  context.after(async () => await rm(home, { recursive: true, force: true }));
  const sessionId = "01a2cefd-5828-7d31-ac66-6c6fbb7c7398";
  await mkdir(join(home, "sessions"));
  const path = join(home, "sessions", `rollout-test-${sessionId}.jsonl`);
  const reader = new CodexPermissionModeReader({ call: () => Promise.resolve({ thread: { id: sessionId, path } }) },
    home, undefined, model => model === "gpt-6.2-sol");
  const records = [
    '{"timestamp":"2027-01-01T02:05:47.714Z","type":"event_msg","payload":{"type":"thread_settings_applied","thread_settings":{"model":"gpt-6.2-sol","model_provider_id":"openai","service_tier":"priority"}}}',
    '{"timestamp":"2027-01-01T02:05:50.440Z","type":"event_msg","payload":{"type":"thread_settings_applied","thread_settings":{"model":"gpt-6.2-sol","model_provider_id":"openai","service_tier":"default"}}}',
  ];
  await writeFile(path, "");
  assert.equal(await reader.readSpeed(sessionId, 0), undefined);
  for (const [record, tier] of [[records[0], "priority"], [records[1], "default"],
    [records[1]?.replace("gpt-6.2-sol", "gpt-5.5"), undefined],
    [records[1]?.replace('"service_tier":"default"', '"service_tier":null'), undefined]] as const) {
    await appendFile(path, record + "\n");
    assert.equal(await reader.readSpeed(sessionId, 0), tier);
  }
  await writeFile(path, "");
  assert.equal(await reader.readSpeed(sessionId, 0), undefined);
});

void test("a Codex fleet row hides a tier from before the current process", async (context) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "codex-speed-process-")));
  context.after(async () => await rm(home, { recursive: true, force: true }));
  const sessionId = "01a2cf65-1a9d-7a83-be06-17be2e807c42";
  await mkdir(join(home, "sessions"));
  const path = join(home, "sessions", `rollout-test-${sessionId}.jsonl`);
  const line = '{"timestamp":"2027-01-01T03:57:33.623Z","type":"event_msg","payload":{"type":"thread_settings_applied","thread_settings":{"model":"gpt-6.2-sol","model_provider_id":"openai","service_tier":"priority"}}}';
  await writeFile(path, line + "\n");
  const codex = new CodexPermissionModeReader({ call: () => Promise.resolve({ thread: { id: sessionId, path } }) },
    home, undefined, model => model === "gpt-6.2-sol");
  await codex.readLive(sessionId);
  const reader = new LivePermissionModeReader({ readClaude: () => Promise.resolve({}), codex, onDiagnostic: () => {} });
  const event = { event: "agent.list", agents: [{ agent: "codex", terminal_id: "term", pane_id: "pane", workspace_id: "work",
    agent_status: "idle", agent_session: { agent: "codex", source: "herdr:codex", kind: "id", value: sessionId } }] } satisfies RawFeedEvent;
  let startedAtMs = Date.parse("2027-01-01T03:57:33.000Z");
  const reading = () => ({ process: { pid: 41, startedAtMs }, listedSession: sessionId });
  const shown = () => {
    const result = reader.apply(event, reading);
    return result.event === "agent.list" ? result.agents[0]?.codex_speed : undefined;
  };
  assert.equal(shown(), "priority");
  startedAtMs = Date.parse("2027-01-01T03:57:34.000Z");
  assert.equal(shown(), undefined);
  await reader.settled();
});
