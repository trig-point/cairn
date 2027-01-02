import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import { agentInboxRequestSchema, directorInboxRequestSchema, type AgentInboxRequestMessage, type AgentInboxResultMessage, type DirectorInboxResultMessage } from "@cairn/contract";
import type { PaneCheck } from "@cairn/host-service/plane-client";
import { windowsChildVariables } from "@cairn/host-service/windows-child-environment";
import { resolveConfigFilePath } from "@cairn/contract/config";
import { machineSubprotocols } from "@cairn/contract/fleet";
import { buildInstallConfig } from "@cairn/contract/install-config";
import { runDirectorCommand } from "../src/director-command.ts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS as timeout } from "./support/backup-hang-ceiling.mts";
import { launchCairnBin, REFUSE_CLI_MAIN } from "./support/installation-home-guard.mts";
import { startFakePlane, type FakePlaneOptions } from "./support/setup-plane.mts";
import { SteppedClock } from "./support/setup-clock.mts";

type Result = DirectorInboxResultMessage["result"];
type Entry = Extract<Result, { kind: "entry" }>["entry"];
const bin = fileURLToPath(new URL("../src/bin.ts", import.meta.url));
const body = { ticket: "CAI-6097", need: "Select a release", evidence: "#3057" };
const timestamp = "2026-12-17T14:00:00.000Z";
const status = { ticket: body.ticket, whatChanged: "CLI verified", timestamp };

/** A Herdr whose every pane has this process as its shell, so a command it starts is in its pane. */
async function herdr(context: TestContext, root: string, reportedPane?: string, onAnswer?: () => void) {
  const path = process.platform === "win32" ? `//./pipe/cairn-director-${randomUUID()}` : join(root, "herdr.sock");
  const server = createServer(socket => socket.setEncoding("utf8").on("error", () => undefined).once("data", (frame: string) => {
    const { id, method, params } = JSON.parse(frame) as { id: string; method: string; params: { pane_id?: string } };
    if (method !== "ping" && onAnswer !== undefined) socket.once("close", onAnswer);
    socket.end(`${JSON.stringify({ id, result: method === "ping" ? { type: "pong", protocol: 22 }
      : { type: "pane_process_info", process_info: { pane_id: reportedPane ?? params.pane_id, shell_pid: process.pid } } })}\n`);
  }));
  await new Promise<void>(resolve => { server.listen(path, resolve); });
  context.after(() => { server.close(); });
  return `unix:///${encodeURIComponent(path.slice(1))}`;
}

async function member(context: TestContext, paneId: string, url?: string, reportedPane?: string, onAnswer?: () => void) {
  const root = await mkdtemp(join(tmpdir(), "cairn-director-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { ...windowsChildVariables(process.env), HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state"), HERDR_PANE_ID: paneId };
  const secret = randomBytes(32).toString("base64url");
  const protocols = machineSubprotocols(secret);
  if (url !== undefined) {
    const nodeId = paneId;
    const config = buildInstallConfig({ role: "member", nodeId, environment, uplinkUrl: url });
    config.daemon.stateFeedUrl = await herdr(context, root, reportedPane, onAnswer);
    const configPath = resolveConfigFilePath(environment);
    const credentialPath = config.connector!.uplink.credentialPath;
    await mkdir(dirname(configPath), { recursive: true });
    await mkdir(dirname(credentialPath), { recursive: true });
    await writeFile(configPath, JSON.stringify(config));
    await writeFile(credentialPath, JSON.stringify({ nodeId, secret }), { mode: 0o600 });
  }
  return { environment, protocols };
}

const run = (context: TestContext, environment: NodeJS.ProcessEnv, ...args: string[]) =>
  runBin(context, environment, ["director", ...args]);

async function runBin(context: TestContext, environment: NodeJS.ProcessEnv, args: string[]) {
  const { child, exited } = launchCairnBin(process.execPath, [...REFUSE_CLI_MAIN, bin, ...args], environment);
  context.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  const { code } = await exited;
  return { code, stdout, stderr };
}

/** The command `cairn director` dispatches to, in this process; print and warn end lines as plane-json-command's do. */
async function call(environment: NodeJS.ProcessEnv, ...args: string[]) {
  return checkedCall(() => Promise.resolve(undefined), environment, ...args);
}

async function checkedCall(checkPane: PaneCheck, environment: NodeJS.ProcessEnv, ...args: string[]) {
  let stdout = "";
  let stderr = "";
  const code = await runDirectorCommand(args, { environment: { ...environment }, checkPane,
    print: text => { stdout += text; return Promise.resolve(); }, warn: line => { stderr += `${line}\n`; } });
  return { code, stdout, stderr };
}

async function jsonFile(environment: NodeJS.ProcessEnv, value: unknown) {
  const path = join(environment.HOME!, "body.json");
  await writeFile(path, JSON.stringify(value));
  return path;
}

async function plane(context: TestContext, answer: NonNullable<FakePlaneOptions["directorReplies"]>) {
  const host = await startFakePlane({ statuses: [], path: "/lane", directorReplies: answer });
  context.after(host.close);
  return host;
}

void test("member post reaches the director and inbox operations use the lane wire", { timeout }, async context => {
  const sender = { kind: "session", node: "member-orch", value: "sender-session" } as const;
  const director = { kind: "session", node: "member-director", value: "director-session" } as const;
  let entry: Entry | undefined;
  let snapshot: typeof status | undefined;
  const calls: Array<{ action: string; paneId: string; protocols: string | undefined }> = [];
  const host = await plane(context, ({ requestId, paneId, operation }, protocols) => {
    calls.push({ action: operation.action, paneId, protocols: protocols?.split(/,\s*/u).join(",") });
    let result: Result;
    switch (operation.action) {
      case "post":
        entry = { id: operation.id, body: operation.body, sender, director, postedAt: timestamp, acknowledgedAt: null, askId: null };
        result = { kind: "entry", entry };
        break;
      case "read":
        result = { kind: "unread", entries: entry?.acknowledgedAt === null ? [entry] : [], hasMore: false };
        break;
      case "escalate":
      case "ack":
        if (entry?.id !== operation.id || entry === undefined) return [];
        entry = operation.action === "ack" ? { ...entry, acknowledgedAt: timestamp } : { ...entry, askId: randomUUID() };
        result = { kind: "entry", entry };
        break;
      case "status-put":
        snapshot = operation.body;
        result = { kind: "status-saved" };
        break;
      case "status-read":
        result = { kind: "status", snapshots: snapshot === undefined ? [] : [{ sender, body: snapshot }] };
        break;
    }
    return [{ type: "director.inbox.result", requestId, result }];
  });
  const orch = await member(context, sender.node, host.endpoint.url);
  const reader = await member(context, director.node, host.endpoint.url);
  const postedBody = await jsonFile(orch.environment, body);
  const post = await run(context, orch.environment, "post", "--kind", "decision", "--body-file", postedBody);
  assert.equal(post.code, 0, post.stderr);
  assert.ok(entry);
  assert.deepEqual(JSON.parse(post.stdout), { ok: true, result: { kind: "entry", entry } });
  assert.deepEqual(entry.body, { ...body, kind: "decision" });
  const id = entry.id;

  const read = await call(reader.environment, "read");
  assert.equal(read.code, 0, read.stderr);
  assert.deepEqual(JSON.parse(read.stdout), { ok: true, result: { kind: "unread", entries: [entry], hasMore: false } });
  for (const action of ["escalate", "ack"]) {
    const changed = await call(reader.environment, action, id);
    assert.equal(changed.code, 0, changed.stderr);
    assert.deepEqual(JSON.parse(changed.stdout), { ok: true, result: { kind: "entry", entry } });
  }
  const empty = await call(reader.environment, "read");
  assert.equal(empty.code, 0, empty.stderr);
  assert.deepEqual(JSON.parse(empty.stdout), { ok: true, result: { kind: "unread", entries: [], hasMore: false } });

  const statusBody = await jsonFile(orch.environment, status);
  const saved = await call(orch.environment, "status", "--body-file", statusBody);
  assert.equal(saved.code, 0, saved.stderr);
  assert.deepEqual(JSON.parse(saved.stdout), { ok: true, result: { kind: "status-saved" } });
  const listed = await call(reader.environment, "status", "--read");
  assert.equal(listed.code, 0, listed.stderr);
  assert.deepEqual(JSON.parse(listed.stdout), { ok: true, result: { kind: "status", snapshots: [{ sender, body: status }] } });
  const expected = [
    ["post", orch], ["read", reader], ["escalate", reader], ["ack", reader],
    ["read", reader], ["status-put", orch], ["status-read", reader],
  ] as const;
  assert.deepEqual(calls, expected.map(([action, caller]) => ({
    action, paneId: caller.environment.HERDR_PANE_ID, protocols: caller.protocols.join(","),
  })));
});

void test("unknown entry exits separately from other refusals", { timeout }, async context => {
  const host = await plane(context, ({ requestId, operation }) => [{
    type: "director.inbox.result", requestId,
    result: { kind: "error", code: operation.action === "ack" ? "not-found" : "unauthorized" },
  }]);
  const { environment } = await member(context, "member-director", host.endpoint.url);
  const missing = await run(context, environment, "ack", randomUUID());
  assert.equal(missing.code, 6, missing.stderr);
  assert.partialDeepStrictEqual(JSON.parse(missing.stdout), { code: "not-found" });
  const forbidden = await call(environment, "escalate", randomUUID());
  assert.equal(forbidden.code, 5, forbidden.stderr);
  assert.partialDeepStrictEqual(JSON.parse(forbidden.stdout), { code: "refused" });
});

void test("invalid bodies fail before opening the plane connection", { timeout }, async context => {
  const host = await plane(context, () => []);
  const { environment } = await member(context, "member-orch", host.endpoint.url);
  const path = join(environment.HOME, "body.json");
  for (const contents of ["", "{", "null", JSON.stringify({ ...body, evidence: "/private" }), JSON.stringify(body)]) {
    await writeFile(path, contents);
    const args = contents === JSON.stringify(body) ? ["status"] : ["post", "--kind", "decision"];
    const refused = await call(environment, ...args, "--body-file", path);
    assert.equal(refused.code, 2, refused.stderr);
    assert.partialDeepStrictEqual(JSON.parse(refused.stdout), { code: "invalid" });
  }
  const missing = await call(environment, "status", "--body-file", path + ".missing");
  assert.equal(missing.code, 2, missing.stderr);
  assert.deepEqual(host.received, []);
});

void test("a session whose pane is not certain is refused by name and never connects", { timeout }, async context => {
  const host = await plane(context, ({ requestId }) => [{
    type: "director.inbox.result", requestId, result: { kind: "unread", entries: [], hasMore: false },
  }]);
  const { environment } = await member(context, "member-director", host.endpoint.url);
  const { HERDR_PANE_ID: paneId, ...withoutPane } = environment;
  const background = { ...environment, CLAUDE_JOB_DIR: "/jobs/a1b2" };
  for (const [session, reason] of [[background, "background-session"], [withoutPane, "no-pane-id"]] as const) {
    const refused = await call(session, "read");
    assert.equal(refused.code, 2, refused.stderr);
    assert.partialDeepStrictEqual(JSON.parse(refused.stdout), { ok: false, code: "invalid", reason });
  }
  assert.deepEqual(host.received, []);
  const normal = await call({ ...environment, CLAUDE_JOB_DIR: " " }, "read");
  assert.equal(normal.code, 0, normal.stderr);
  assert.partialDeepStrictEqual(host.received.at(-1), { paneId });
});

void test("a session that is not proved to be in its pane is refused by name, and the host gets no request", { timeout }, async context => {
  const host = await plane(context, () => []);
  const { environment } = await member(context, "member-director", host.endpoint.url);
  for (const refused of [{ refusal: "not-in-pane" }, { refusal: "pane-unchecked", cause: "transport" }] as const) {
    const named: string[] = [];
    const answer = await checkedCall(paneId => { named.push(paneId); return Promise.resolve(refused); }, environment, "read");
    assert.equal(answer.code, 2, answer.stderr);
    assert.partialDeepStrictEqual(JSON.parse(answer.stdout), { ok: false, code: "invalid", reason: refused.refusal });
    assert.deepEqual(named, [environment.HERDR_PANE_ID]);
  }
  assert.deepEqual(host.received.map(message => message.type).filter(type => type !== "hello"), []);
});

void test("a timed-out parent lookup is retried before posting", { timeout }, async context => {
  const party = { kind: "session", node: "member-orch", value: "session" } as const;
  const clock = new SteppedClock();
  let elapsed = 0;
  const advance = (milliseconds: number) => {
    let remaining = milliseconds;
    while (remaining > 0) {
      const step = Math.min(1_000, remaining);
      elapsed += step;
      clock.advance(step);
      remaining -= step;
    }
  };
  const host = await plane(context, ({ requestId, operation }) => {
    if (operation.action !== "post") return [];
    advance(2_000);
    const entry = { id: operation.id, body: operation.body, sender: party, director: party, postedAt: timestamp, acknowledgedAt: null, askId: null };
    return [{ type: "director.inbox.result", requestId, result: { kind: "entry", entry } }];
  });
  const limits: number[] = [];
  let release!: (answer: { pids: Set<number> }) => void;
  const lateParents = new Promise<{ pids: Set<number> }>(resolve => { release = resolve; });
  let releaseSecond!: (answer: { pids: Set<number> }) => void;
  const secondParents = new Promise<{ pids: Set<number> }>(resolve => { releaseSecond = resolve; });
  let answers = 0;
  let answerObserved!: () => void;
  const secondAnswer = new Promise<void>(resolve => { answerObserved = resolve; });
  const { environment } = await member(context, "member-orch", host.endpoint.url, undefined, () => {
    answers += 1;
    if (answers === 1) { advance(5_000); release({ pids: new Set([process.pid]) }); }
    if (answers === 2) { advance(4_999); releaseSecond({ pids: new Set([process.pid]) }); answerObserved(); }
  });
  const path = await jsonFile(environment, body);
  let reads = 0;
  const schedule = (callback: () => void, milliseconds: number) => {
    const handle = clock.set(callback, milliseconds);
    return () => { clock.clear(handle); };
  };
  context.mock.method(AbortSignal, "timeout", (milliseconds: number) => {
    limits.push(milliseconds);
    const controller = new AbortController();
    clock.set(() => { controller.abort(); }, milliseconds);
    return controller.signal;
  });
  let stderr = "";
  const code = await runDirectorCommand(["post", "--kind", "decision", "--body-file", path], {
    environment,
    deadline: milliseconds => {
      const controller = new AbortController();
      clock.set(() => { controller.abort(); }, milliseconds);
      return controller.signal;
    },
    paneRead: () => { reads += 1; return reads === 1 ? lateParents : secondParents; },
    progressClock: { now: () => elapsed, schedule },
    print: () => Promise.resolve(), warn: line => { stderr += `${line}\n`; },
  });
  assert.equal(reads, 2);
  await secondAnswer;
  context.mock.restoreAll();
  assert.equal(code, 0, stderr);
  assert.deepEqual(limits, [5_000, 5_000]);
  assert.equal(answers, 2);
  assert.equal(host.received.filter(message => message.type === directorInboxRequestSchema.shape.type.value).length, 1);
  assert.match(stderr, /checking the pane \(2s\)/u);
  assert.match(stderr, /checking the pane \(4s\)/u);
  assert.match(stderr, /waiting for the host \(2s\)/u);
});

void test("the director deadline stops retries without sending a post", { timeout }, async context => {
  for (const scenario of ["second-check", "command-deadline", "unread"] as const) {
    const host = await plane(context, () => []);
    const clock = new SteppedClock();
    const paneMilliseconds = 5_000;
    const commandMilliseconds = 13_000;
    const limits: number[] = [];
    const releases: Array<(answer: { pids: Set<number> }) => void> = [];
    let answers = 0;
    let answerObserved!: () => void;
    const secondAnswer = new Promise<void>(resolve => { answerObserved = resolve; });
    const { environment } = await member(context, "member-orch", host.endpoint.url, undefined, () => {
      answers += 1;
      if (answers === 1 || scenario !== "unread") {
        clock.advance(answers === 2 && scenario === "command-deadline" ? commandMilliseconds - paneMilliseconds : paneMilliseconds);
        releases[answers - 1]?.({ pids: new Set([process.pid]) });
      }
      if (answers === 2) answerObserved();
    });
    const path = await jsonFile(environment, body);
    let reads = 0;
    let stdout = "";
    let stderr = "";
    let deadline = 0;
    context.mock.method(AbortSignal, "timeout", (milliseconds: number) => {
      limits.push(milliseconds);
      const controller = new AbortController();
      clock.set(() => { controller.abort(); }, milliseconds);
      return controller.signal;
    });
    const code = await runDirectorCommand(["post", "--kind", "decision", "--body-file", path], {
      environment,
      deadline: milliseconds => {
        deadline = milliseconds;
        const controller = new AbortController();
        clock.set(() => { controller.abort(); }, milliseconds);
        return controller.signal;
      },
      paneRead: () => {
        reads += 1;
        if (reads === 2 && scenario === "unread") return Promise.resolve({ pids: new Set(), cut: new Error("unread") });
        return new Promise(resolve => { releases.push(resolve); });
      },
      print: line => { stdout += line; return Promise.resolve(); },
      warn: line => { stderr += `${line}\n`; },
    });
    assert.equal(reads, 2, scenario);
    await secondAnswer;
    context.mock.restoreAll();
    assert.equal(code, 2, scenario);
    assert.equal(answers, 2, scenario);
    assert.deepEqual(limits, [paneMilliseconds, paneMilliseconds], scenario);
    assert.equal(deadline, commandMilliseconds, scenario);
    const warning = scenario === "unread" ? /pane not checked: parents-unread/u
      : scenario === "command-deadline" ? /pane not checked: pane-check-timed-out/u : /pane not checked: parents-timed-out/u;
    assert.match(stderr, warning);
    assert.doesNotMatch(stderr, /Timed out waiting for the host/u);
    assert.partialDeepStrictEqual(JSON.parse(stdout), { ok: false, code: "invalid", reason: "pane-unchecked" });
    assert.equal(host.received.filter(message => message.type === directorInboxRequestSchema.shape.type.value).length, 0);
  }
});

void test("missing config and a closed host have different exit codes", { timeout }, async context => {
  const missing = await member(context, "member-director");
  const closed = await startFakePlane({ statuses: [], path: "/lane" });
  await closed.close();
  const unreachable = await member(context, "member-director", closed.endpoint.url);
  for (const [caller, code, reason] of [[missing, 3, "not-configured"], [unreachable, 4, "host-unreachable"]] as const) {
    const result = await call(caller.environment, "read");
    assert.equal(result.code, code, result.stderr);
    assert.partialDeepStrictEqual(JSON.parse(result.stdout), { code: reason });
  }
});

void test("an unconfirmed post prints the UUID reused by the retry", { timeout }, async context => {
  const deadline = new AbortController();
  const requests: Array<{ id: string; requestId: string }> = [];
  let stored: Entry | undefined;
  const host = await plane(context, ({ requestId, operation }) => {
    if (operation.action !== "post") return [];
    requests.push({ id: operation.id, requestId });
    if (stored === undefined) {
      const party = { kind: "session", node: "member-orch", value: "session" } as const;
      stored = { id: operation.id, body: operation.body, sender: party, director: party, postedAt: timestamp, acknowledgedAt: null, askId: null };
      deadline.abort();
      return [];
    }
    return [{ type: "director.inbox.result", requestId, result: { kind: "entry", entry: stored } }];
  });
  const { environment } = await member(context, "member-orch", host.endpoint.url);
  const path = await jsonFile(environment, body);
  const args = ["post", "--kind", "decision", "--body-file", path];
  let stdout = "";
  const code = await runDirectorCommand(args, {
    environment, deadline: () => deadline.signal, warn: () => undefined,
    print: line => { stdout += line; return Promise.resolve(); },
  });
  assert.equal(code, 4);
  const { id } = JSON.parse(stdout) as { id: string };
  assert.equal(id, requests[0]?.id);
  assert.equal(requests.length, 1);
  const retry = await run(context, environment, ...args, "--id", id);
  assert.equal(retry.code, 0, retry.stderr);
  assert.deepEqual(JSON.parse(retry.stdout), { ok: true, result: { kind: "entry", entry: stored } });
  assert.equal(requests[1]?.id, id);
  assert.notEqual(requests[1]?.requestId, requests[0]?.requestId);
});

const inbox = (context: TestContext, environment: NodeJS.ProcessEnv, ...args: string[]) =>
  runBin(context, environment, ["agent", "inbox", ...args]);

void test("agent list prints the host's answer", { timeout }, async context => {
  const result = { kind: "fleet", agents: [{ detail: "full", machine: "node-a", name: "worker", role: "lane", parent: { kind: "none" },
    state: "idle", stateSeconds: null, ticket: null, unread: 1, model: null, provider: null },
    { detail: "summary", machine: "node-b", name: "other-orch", state: "idle", laneCount: 0, laneMachines: [] },
    { detail: "full", machine: "node-a", name: "unknown", role: "lane", parent: { kind: "none" },
      state: null, stateSeconds: null, ticket: null, unread: null, model: null, provider: null }],
  disconnected: [], unknownMachines: [], unplaced: 0 } as const;
  const host = await startFakePlane({ statuses: [], path: "/lane", fleetAgentsReplies: request => [
    { type: "fleet-agents-result", requestId: request.requestId, result: { ...result,
      agents: [result.agents[0], { ...result.agents[1], laneMachines: [] }, result.agents[2]], disconnected: [], unknownMachines: [] } },
  ] });
  context.after(host.close);
  const { environment } = await member(context, "w1:p7", host.endpoint.url);
  const json = await runBin(context, environment, ["agent", "list", "--json"]);
  assert.equal(json.code, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout), result);
  const human = await runBin(context, environment, ["agent", "list"]);
  assert.equal(human.code, 0, human.stderr);
  assert.match(human.stdout, /node-a \| worker \| lane.*unread: 1/u);
  assert.match(human.stdout, /node-a \| unknown \| lane.*not known/u);
  assert.match(human.stdout, /other-orch.*lanes: 0 \| machines: none/u);
  assert.equal(host.received.filter(frame => frame.type === "fleet-agents-request").length, 2);
});

void test("agent inbox reads pages and acknowledges IDs through the caller pane", { timeout }, async context => {
  const entry = {
    kind: "message", source: "agent", id: "entry-1", seq: 1, box: "lanes", priority: "normal",
    recipientRef: { kind: "session", node: "member", value: "reader" },
    senderRef: { kind: "session", node: "member", value: "sender" },
    senderName: "sender", senderMachine: "member", question: false, text: "Please check this",
    postedAt: timestamp, readAt: null, ackedAt: null, wakeProblem: null,
  } as const;
  const urgentEntry = { ...entry, id: "entry-2", seq: 2, urgent: { kind: "live-fault", reason: "The live service is down" } };
  const page = { kind: "entries", entries: [entry, urgentEntry], hasMore: true, nextCursor: "next-page" } satisfies AgentInboxResultMessage["result"];
  const calls: AgentInboxRequestMessage[] = [];
  const host = await startFakePlane({ statuses: [], path: "/lane", agentInboxReplies: request => {
    calls.push(request);
    const result: AgentInboxResultMessage["result"] = request.operation.action === "read" ? page : { kind: "acked", results: [
      { id: "entry-1", status: "acked" }, { id: "entry-2", status: "already-acked" }, { id: "entry-3", status: "not-found" },
    ] };
    return [{ type: "agent.inbox.result", requestId: request.requestId, result }];
  } });
  context.after(host.close);
  const { environment } = await member(context, "w1:p7", host.endpoint.url);
  const human = await inbox(context, environment, "read");
  assert.equal(human.code, 0, human.stderr);
  for (const field of ["lanes", "normal", "sender", timestamp, entry.id, entry.text, "next-page"]) {
    assert.ok(human.stdout.includes(field), field);
  }
  assert.match(human.stdout, /entry-2\nUrgent \(live-fault\): The live service is down\nPlease check this/u);
  const filtered = await inbox(context, environment, "read", "--box", "orchestrators");
  assert.equal(filtered.code, 0, filtered.stderr);
  assert.match(filtered.stdout, /cairn agent inbox read --box=orchestrators --cursor=next-page/u);
  const json = await inbox(context, environment, "read", "--box", "orchestrators", "--cursor", "next-page", "--json");
  assert.equal(json.code, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout), page);
  const ack = await inbox(context, environment, "ack", "entry-1", "entry-2", "entry-3");
  assert.equal(ack.code, 0, ack.stderr);
  assert.equal(ack.stdout, "entry-1: acked\nentry-2: already-acked\nentry-3: not-found\n");
  assert.deepEqual(calls.map(({ paneId, operation }) => ({ paneId, operation })), [
    { paneId: "w1:p7", operation: { action: "read" } },
    { paneId: "w1:p7", operation: { action: "read", box: "orchestrators" } },
    { paneId: "w1:p7", operation: { action: "read", box: "orchestrators", cursor: "next-page" } },
    { paneId: "w1:p7", operation: { action: "ack", ids: ["entry-1", "entry-2", "entry-3"] } },
  ]);
});

void test("agent inbox shows help and rejects invalid arguments before connecting", { timeout }, async context => {
  const { environment } = await member(context, "w1:p7");
  const help = await inbox(context, environment, "--help");
  assert.equal(help.code, 0, help.stderr);
  assert.match(help.stdout, /cairn agent inbox read/u);
  assert.match(help.stdout, /cairn agent inbox ack/u);
  for (const args of [["read", "--box", "director"], ["read", "--cursor", ""], ["read", "--recipient", "other"], ["ack"], ["ack", ""]]) {
    const answer = await inbox(context, environment, ...args);
    assert.equal(answer.code, 2, answer.stderr);
    assert.match(answer.stderr, /cairn agent inbox/u);
  }
});

void test("agent inbox reports host refusals, an old peer and an unreachable host", { timeout }, async context => {
  const codes = ["unauthenticated", "unauthorized", "invalid", "not-found", "conflict", "unavailable"] as const;
  const host = await startFakePlane({ statuses: [], path: "/lane", agentInboxReplies: ({ requestId, operation }) => {
    const code = operation.action === "read" ? codes.find(value => value === operation.cursor) : undefined;
    return code === undefined ? [{ type: "error", requestId, code: "unknown-message-type", message: "Unknown request" }]
      : [{ type: "agent.inbox.result", requestId, result: { kind: "error", code } }];
  } });
  context.after(host.close);
  const { environment } = await member(context, "w1:p7", host.endpoint.url);
  for (const expected of [...codes, "host-too-old"]) {
    const answer = await inbox(context, environment, "read", "--cursor", expected);
    assert.equal(answer.code, expected === "not-found" ? 6 : 5, answer.stderr);
    assert.match(answer.stderr, new RegExp(`\\[${expected}\\]`, "u"));
    assert.equal(answer.stdout, "");
  }
  const closed = await startFakePlane({ statuses: [], path: "/lane" });
  await closed.close();
  const offline = await member(context, "w1:p7", closed.endpoint.url);
  const unreachable = await inbox(context, offline.environment, "read");
  assert.equal(unreachable.code, 4, unreachable.stderr);
  assert.match(unreachable.stderr, /\[host-unreachable\].*ECONNREFUSED/u);

  const denied = await startFakePlane({ statuses: [], path: "/lane", unauthorized: () => true });
  context.after(denied.close);
  const rejected = await member(context, "w1:p7", denied.endpoint.url);
  const forbidden = await inbox(context, rejected.environment, "read");
  assert.equal(forbidden.code, 5, forbidden.stderr);
  assert.match(forbidden.stderr, /\[refused\].*HTTP 401/u);
  assert.ok(!forbidden.stderr.includes(rejected.environment.HOME));
});


void test("agent inbox sends no requests when Herdr reports a different pane", { timeout }, async context => {
  const host = await startFakePlane({ statuses: [], path: "/lane" });
  context.after(host.close);
  const { environment } = await member(context, "w1:p7", host.endpoint.url, "w1:p8");
  for (const args of [["read"], ["ack", "entry-1"]]) {
    const answer = await inbox(context, environment, ...args);
    assert.equal(answer.code, 2, answer.stderr);
    assert.match(answer.stderr, /\[not-in-pane\]/u);
  }
  assert.deepEqual(host.received.map(({ type }) => type), ["hello", "hello"]);
});

void test("agent inbox ack reports an unconfirmed result on a lost reply", { timeout }, async context => {
  const host = await startFakePlane({ statuses: [], path: "/lane", agentInboxReplies: () => {
    host.closePeers();
    return [];
  } });
  context.after(host.close);
  const { environment } = await member(context, "w1:p7", host.endpoint.url);
  const answer = await inbox(context, environment, "ack", "entry-1");
  assert.equal(answer.code, 4, answer.stderr);
  assert.match(answer.stderr, /\[unconfirmed\].*Safe to retry.*close 1005/u);
  assert.equal(answer.stdout, "");
  assert.equal(host.received.filter(({ type }) => type === agentInboxRequestSchema.shape.type.value).length, 1);
});

void test("agent previous-conversation reads pages, prints reached end, and exits non-zero on refusals", { timeout }, async context => {
  const host = await startFakePlane({ statuses: [], path: "/lane", previousConversationReplies: ({ requestId, cursor }) => [{
    type: "agent.previous-conversation.result", requestId,
    result: cursor === "no-predecessor" || cursor === "not-found" ? { kind: "error", code: cursor, detail: `Refused: ${cursor}` }
      : cursor === "page-2" ? { kind: "page", items: [], cursor: "end", reachedEnd: true }
      : { kind: "page", items: [
        { kind: "you", itemId: "item-0", revision: 0, recordedAt: null, text: "From orch", clip: { clipped: false }, abandoned: false, sender: { kind: "orchestrator", relation: "your", name: "orch-1", machine: "box-a" } },
        { kind: "you", itemId: "item-unv", revision: 0, recordedAt: null, text: "Raw prompt", clip: { clipped: false }, abandoned: false },
        { kind: "divider", itemId: "item-div", revision: 0, recordedAt: null, reason: "tools-reconnected", sender: { kind: "orchestrator", relation: "your", name: "orch-1", machine: "box-a" } },
        { kind: "agent", itemId: "item-1", revision: 0, recordedAt: null, text: "Earlier reply", clip: { clipped: false }, abandoned: false },
      ], cursor: "page-2", reachedEnd: false },
  }] });
  context.after(host.close);
  const { environment } = await member(context, "w1:p7", host.endpoint.url);
  const first = await runBin(context, environment, ["agent", "previous-conversation"]);
  assert.equal(first.code, 0, first.stderr);
  assert.match(first.stdout, /\[your orchestrator: orch-1 on box-a\]\nFrom orch[\s\S]*\[unverified\]\nRaw prompt[\s\S]*--- tools-reconnected \(your orchestrator: orch-1 on box-a\) ---[\s\S]*Earlier reply[\s\S]*cairn agent previous-conversation --cursor=page-2/u);
  const end = await runBin(context, environment, ["agent", "previous-conversation", "--cursor", "page-2"]);
  assert.deepEqual([end.code, /End of previous conversation reached\./u.test(end.stdout)], [0, true]);
  const asJson = await runBin(context, environment, ["agent", "previous-conversation", "--cursor", "page-2", "--json"]);
  assert.deepEqual([asJson.code, JSON.parse(asJson.stdout)], [0, { kind: "page", items: [], cursor: "end", reachedEnd: true }]);
  for (const [args, exit, pattern] of [[["--cursor", "no-predecessor"], 5, /\[no-predecessor\]/u], [["--cursor", "not-found"], 6, /\[not-found\]/u], [["extra"], 2, /\[invalid\]/u]] as const) {
    const answer = await runBin(context, environment, ["agent", "previous-conversation", ...args]);
    assert.deepEqual([answer.code, pattern.test(answer.stderr)], [exit, true], answer.stderr);
  }
});
