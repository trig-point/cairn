import { readPaneRunsMuse } from "../src/muse-proof.ts";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { HerdrDaemonClient, type DaemonSocket } from "@cairn/herdr-client";
import {
  parseConnectorFrame,
  type ConnectorActionReplyFrame,
  type ConnectorActionRequestFrame,
} from "@cairn/contract/fleet";
import { ActionExecutor, type ActionControlLink } from "../src/actions/executor.ts";
import {
  forgetDispatchRosterAgent,
  setDispatchRosterParent,
} from "../src/roster-mutation.ts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";

type CapturedReply = Readonly<{ id: string; result?: unknown; error?: unknown }>;
type CapturedStep = Readonly<{ reply: CapturedReply }>;

const capturedFrames = JSON.parse(
  await readFile(new URL("./fixtures/agent-forget-daemon-frames.json", import.meta.url), "utf8"),
) as Readonly<{
  ping: CapturedStep;
  forgetSessionless: Readonly<{
    terminalId: string;
    agentName: string;
    paneId: string;
    listBefore: CapturedStep;
    closePane: CapturedStep;
    listAfter: CapturedStep;
    closeAgain: CapturedStep;
  }>;
}>;
const captured = capturedFrames.forgetSessionless;
const capturedStateChangeSeq = (() => {
  const result = captured.listBefore.reply.result;
  if (typeof result !== "object" || result === null || !("agents" in result) || !Array.isArray(result.agents)) {
    throw new Error("captured agent.list result has no agents array");
  }
  const target = (result.agents as ReadonlyArray<Readonly<Record<string, unknown>>>)
    .find((agent) => agent.terminal_id === captured.terminalId);
  if (typeof target?.state_change_seq !== "number") {
    throw new Error("captured target has no state change sequence");
  }
  return target.state_change_seq;
})();
const liveAgent = (captured.listBefore.reply.result as Readonly<{
  agents: ReadonlyArray<Readonly<{
    name: string;
    terminal_id: string;
    pane_id: string;
    state_change_seq: number;
    agent_session?: unknown;
  }>>;
}>).agents.find((agent) => agent.agent_session !== undefined);
assert.ok(liveAgent !== undefined, "the capture holds one agent that reported a session");

const NODE_ID = "node-forget";

/** Answers each daemon method from the captured replies in order, with the request's own id. */
class ReplaySocket implements DaemonSocket {
  private readonly emitter = new EventEmitter();
  private readonly replies: Map<string, CapturedReply[]>;
  private readonly writes: string[];
  private readonly onWrite: (method: string) => void;
  private readonly onReplied: (method: string) => void;

  public constructor(
    replies: Map<string, CapturedReply[]>,
    writes: string[],
    onWrite: (method: string) => void,
    onReplied: (method: string) => void = () => undefined,
  ) {
    this.replies = replies;
    this.writes = writes;
    this.onWrite = onWrite;
    this.onReplied = onReplied;
    queueMicrotask(() => this.emitter.emit("connect"));
  }

  public setEncoding(): this {
    return this;
  }

  public write(text: string): boolean {
    const frame = JSON.parse(text) as Readonly<{ id: string; method: string }>;
    this.writes.push(frame.method);
    this.onWrite(frame.method);
    const reply = this.replies.get(frame.method)?.shift();
    if (reply === undefined) {
      throw new Error(`no captured reply left for ${frame.method}`);
    }
    queueMicrotask(() => {
      this.emitter.emit("data", `${JSON.stringify({ ...reply, id: frame.id })}\n`);
      this.onReplied(frame.method);
    });
    return true;
  }

  public on(event: string, listener: (...args: never[]) => void): this {
    this.emitter.on(event, listener as (...args: unknown[]) => void);
    return this;
  }

  public once(event: string, listener: (...args: never[]) => void): this {
    this.emitter.once(event, listener as (...args: unknown[]) => void);
    return this;
  }

  public removeAllListeners(): this {
    this.emitter.removeAllListeners();
    return this;
  }

  public end(): this {
    return this;
  }

  public destroy(): this {
    return this;
  }
}

type ForgetWorld = Readonly<{
  executor: ActionExecutor;
  link: ActionControlLink;
  replies: ConnectorActionReplyFrame[];
  writes: string[];
  rosterPath: string;
  replyArrived: EventEmitter;
  replaceLink(): void;
}>;

async function forgetWorld(
  scripted: Readonly<Record<string, readonly CapturedStep[]>>,
  onWrite: (method: string, world: Readonly<{ replaceLink(): void }>) => void = () => undefined,
  roster: Readonly<{ beforeForget?: () => Promise<void>; failures?: number; expireAfterReplyTo?: string }> = {},
  muse: Pick<ConstructorParameters<typeof ActionExecutor>[0], "museProof" | "platform"> = {},
): Promise<ForgetWorld & Readonly<{ cleanup(): Promise<void> }>> {
  const directory = await mkdtemp(join(tmpdir(), "cf-"));
  const rosterPath = join(directory, "dispatch-roster.json");
  const replyQueues = new Map<string, CapturedReply[]>([["ping", [capturedFrames.ping.reply]]]);
  for (const [method, steps] of Object.entries(scripted)) {
    replyQueues.set(method, steps.map((step) => step.reply));
  }
  const writes: string[] = [];
  const replies: ConnectorActionReplyFrame[] = [];
  const replyArrived = new EventEmitter();
  let clockMs = 1_000;
  const clock = (): number => clockMs;
  let rosterFailuresLeft = roster.failures ?? 0;
  let currentLink: ActionControlLink | undefined;
  const daemonClient = new HerdrDaemonClient({
    nodeId: NODE_ID,
    stateFeedUrl: "unix:///forget-test",
    callDeadlineMs: 5_000,
    maxReplyFrameBytes: 1_048_576,
    clock,
    socketFactory: () => new ReplaySocket(replyQueues, writes, (method) => {
      onWrite(method, { replaceLink: () => { currentLink = undefined; } });
    }, (method) => {
      // The client has taken the reply; only the executor's next step can see the expired budget.
      if (method === roster.expireAfterReplyTo) {
        clockMs += 60_000;
      }
    }),
  });
  daemonClient.setFeedGeneration(7);
  const link: ActionControlLink = {
    send: (text) => {
      const frame = parseConnectorFrame(text);
      if (frame.type === "connector.action.reply") {
        replies.push(frame);
        replyArrived.emit(frame.requestId, frame);
      }
    },
  };
  currentLink = link;
  const rosterOptions = { rosterPath };
  const executor = new ActionExecutor({
    nodeId: NODE_ID,
    client: daemonClient,
    ...muse,
    maxBudgetMilliseconds: 60_000,
    maxOutstandingActions: 8,
    clock,
    isCurrentLink: (candidate) => candidate === currentLink,
    rosterMutation: {
      setParent: async (entry) => await setDispatchRosterParent(rosterOptions, entry),
      clearParent: () => Promise.resolve(),
      forgetAgent: async (entry) => {
        await roster.beforeForget?.();
        if (rosterFailuresLeft > 0) {
          rosterFailuresLeft -= 1;
          throw new Error("roster write failed");
        }
        return await forgetDispatchRosterAgent(rosterOptions, entry);
      },
    },
  });
  return {
    executor,
    link,
    replies,
    writes,
    rosterPath,
    replyArrived,
    replaceLink: () => {
      currentLink = undefined;
    },
    cleanup: async () => await rm(directory, { recursive: true, force: true }),
  };
}

function forgetRequest(
  requestId: string,
  agentId: string,
  agentName: string,
  paneId: string = captured.paneId,
  expectedStateChangeSeq: number = capturedStateChangeSeq,
): ConnectorActionRequestFrame {
  return {
    type: "connector.action.request",
    requestId,
    nodeId: NODE_ID,
    budgetMs: 30_000,
    fence: 1,
    daemonGeneration: 7,
    action: "agent.forget",
    payload: { agentId, paneId, agentName, expectedStateChangeSeq },
  };
}

function unnamedForgetRequest(requestId: string): ConnectorActionRequestFrame {
  return {
    type: "connector.action.request",
    requestId,
    nodeId: NODE_ID,
    budgetMs: 30_000,
    fence: 1,
    daemonGeneration: 7,
    action: "agent.forget",
    payload: {
      agentId: captured.terminalId,
      paneId: captured.paneId,
      expectedStateChangeSeq: capturedStateChangeSeq,
    },
  };
}

function listStepWithAgentPatch(patch: Readonly<Record<string, unknown>>): CapturedStep {
  const result = captured.listBefore.reply.result;
  if (typeof result !== "object" || result === null || !("agents" in result) || !Array.isArray(result.agents)) {
    throw new Error("captured agent.list result has no agents array");
  }
  const agents = result.agents as ReadonlyArray<Readonly<Record<string, unknown>>>;
  return {
    reply: {
      ...captured.listBefore.reply,
      result: {
        ...result,
        agents: agents.map((agent) => agent.terminal_id === captured.terminalId
          ? {
              ...agent,
              ...patch,
            }
          : agent),
      },
    },
  };
}

function listStepWithName(name: string | null, stateChangeSeq?: number): CapturedStep {
  return listStepWithAgentPatch({
    name,
    ...(stateChangeSeq === undefined ? {} : { state_change_seq: stateChangeSeq }),
  });
}

async function writeRoster(rosterPath: string, agents: Readonly<Record<string, unknown>>): Promise<void> {
  await writeFile(rosterPath, `${JSON.stringify({ version: 2, agents }, null, 2)}\n`, "utf8");
}

async function rosterNames(rosterPath: string): Promise<readonly string[]> {
  const roster = JSON.parse(await readFile(rosterPath, "utf8")) as Readonly<{ agents: object }>;
  return Object.keys(roster.agents).sort();
}

// Disk I/O can outlast a local deadline; each test uses the package's shared hang ceiling.
async function settledReply(world: ForgetWorld, requestId: string): Promise<ConnectorActionReplyFrame> {
  const earlier = world.replies.find((frame) => frame.requestId === requestId);
  if (earlier !== undefined) {
    return earlier;
  }
  return await new Promise((resolve) => {
    world.replyArrived.once(requestId, resolve);
  });
}

function forgetKind(reply: ConnectorActionReplyFrame): string {
  assert.equal(reply.outcome, "ok", JSON.stringify(reply));
  assert.equal(reply.action, "agent.forget");
  if (reply.outcome !== "ok" || reply.action !== "agent.forget") {
    throw new Error("expected an ok agent.forget reply");
  }
  return reply.result.kind;
}

const strandedEntry = { parentName: "fable-cairn-orch", pane: captured.paneId, parentLabel: "fable-cairn-orch" };
const neighbourEntry = { parentName: "fable-cairn-orch", pane: "w1XX:p1", parentLabel: "fable-cairn-orch" };

void test("forget closes an unnamed starting agent by pane and removes only its roster entry", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const syntheticLabel = `unnamed agent (${captured.paneId})`;
  const originalAgentName = "agent-name-before-restart";
  const world = await forgetWorld({
    "agent.list": [listStepWithName(null)],
    "pane.close": [captured.closePane],
  });
  context.after(world.cleanup);
  await writeRoster(world.rosterPath, {
    [originalAgentName]: strandedEntry,
    [syntheticLabel]: { ...neighbourEntry, pane: "w2:p2" },
  });

  world.executor.receive(unnamedForgetRequest("forget-unnamed"), world.link);

  assert.equal(forgetKind(await settledReply(world, "forget-unnamed")), "pane_closed");
  assert.deepEqual(world.writes, ["ping", "agent.list", "pane.close"]);
  assert.deepEqual(await rosterNames(world.rosterPath), [syntheticLabel]);
});

void test("a successor launch in the same pane is not closed", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const world = await forgetWorld({
    "agent.list": [listStepWithName(null, 2_453)],
    "pane.close": [captured.closePane],
  });
  context.after(world.cleanup);
  await writeRoster(world.rosterPath, {
    "successor-roster-entry": { parentName: "parent-orch", pane: captured.paneId },
  });

  const staleForget = {
    ...unnamedForgetRequest("forget-successor"),
    payload: {
      agentId: captured.terminalId,
      paneId: captured.paneId,
      expectedStateChangeSeq: capturedStateChangeSeq,
    },
  } as unknown as ConnectorActionRequestFrame;
  world.executor.receive(staleForget, world.link);

  assert.equal(forgetKind(await settledReply(world, "forget-successor")), "unknown_agent");
  assert.deepEqual(world.writes, ["ping", "agent.list"]);
  assert.deepEqual(await rosterNames(world.rosterPath), ["successor-roster-entry"]);
});

void test("a successor terminal taking the same pane is not forgotten", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const world = await forgetWorld({
    "agent.list": [listStepWithAgentPatch({
      terminal_id: "term_successor",
      name: null,
      state_change_seq: capturedStateChangeSeq + 1,
    })],
    "pane.close": [captured.closePane],
  });
  context.after(world.cleanup);
  await writeRoster(world.rosterPath, {
    "successor-roster-entry": { parentName: "parent-orch", pane: captured.paneId },
  });

  world.executor.receive(unnamedForgetRequest("forget-successor-terminal"), world.link);

  assert.equal(forgetKind(await settledReply(world, "forget-successor-terminal")), "unknown_agent");
  assert.deepEqual(world.writes, ["ping", "agent.list"]);
  assert.deepEqual(await rosterNames(world.rosterPath), ["successor-roster-entry"]);
});

void test("forget closes a sessionless agent's pane and drops its roster entry", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const world = await forgetWorld({
    "agent.list": [captured.listBefore],
    "pane.close": [captured.closePane],
  });
  context.after(world.cleanup);
  await writeRoster(world.rosterPath, { [captured.agentName]: strandedEntry, "lane-neighbour": neighbourEntry });

  world.executor.receive(forgetRequest("forget-1", captured.terminalId, captured.agentName), world.link);

  assert.equal(forgetKind(await settledReply(world, "forget-1")), "pane_closed");
  assert.deepEqual(world.writes, ["ping", "agent.list", "pane.close"]);
  assert.deepEqual(await rosterNames(world.rosterPath), ["lane-neighbour"]);
});

void test("forget reports a kept roster entry when its stored pane does not match", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const world = await forgetWorld({
    "agent.list": [captured.listBefore],
    "pane.close": [captured.closePane],
  });
  context.after(world.cleanup);
  await writeRoster(world.rosterPath, {
    [captured.agentName]: { ...strandedEntry, pane: "w1XX:p1" },
  });

  world.executor.receive(forgetRequest("forget-roster-kept", captured.terminalId, captured.agentName), world.link);

  assert.equal(forgetKind(await settledReply(world, "forget-roster-kept")), "record_kept");
  assert.deepEqual(world.writes, ["ping", "agent.list", "pane.close"]);
  assert.deepEqual(await rosterNames(world.rosterPath), [captured.agentName]);
});

void test("a second forget for the same agent is unknown_agent, and the roster lock is released both times", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const world = await forgetWorld({
    "agent.list": [captured.listBefore, captured.listAfter],
    "pane.close": [captured.closePane],
  });
  context.after(world.cleanup);
  await writeRoster(world.rosterPath, { [captured.agentName]: strandedEntry });

  world.executor.receive(forgetRequest("forget-1", captured.terminalId, captured.agentName), world.link);
  assert.equal(forgetKind(await settledReply(world, "forget-1")), "pane_closed");

  await context.test("the second forget reports unknown_agent", async () => {
    world.executor.receive(forgetRequest("forget-2", captured.terminalId, captured.agentName), world.link);
    assert.equal(forgetKind(await settledReply(world, "forget-2")), "unknown_agent");
  }).catch(() => undefined);
  assert.deepEqual(world.writes, ["ping", "agent.list", "pane.close", "agent.list"]);
});

void test("an agent the daemon no longer lists but the roster still names is record_dropped", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const rosterStarted = Promise.withResolvers<void>();
  const releaseRoster = Promise.withResolvers<void>();
  const world = await forgetWorld(
    { "agent.list": [captured.listAfter] },
    undefined,
    { beforeForget: async () => { rosterStarted.resolve(); await releaseRoster.promise; } },
  );
  context.after(world.cleanup);
  context.after(() => releaseRoster.resolve());
  await writeRoster(world.rosterPath, { [captured.agentName]: strandedEntry, "lane-neighbour": neighbourEntry });
  context.mock.timers.enable({ apis: ["setTimeout"] });

  world.executor.receive(forgetRequest("forget-1", captured.terminalId, captured.agentName), world.link);

  const reply = settledReply(world, "forget-1");
  await rosterStarted.promise;
  assert.deepEqual(world.replies, []);
  context.mock.timers.tick(5_001);
  releaseRoster.resolve();
  const received = await reply;
  assert.equal(forgetKind(received), "record_dropped");
  assert.equal(await settledReply(world, "forget-1"), received);
  assert.deepEqual(world.writes, ["ping", "agent.list"]);
  assert.deepEqual(await rosterNames(world.rosterPath), ["lane-neighbour"]);
});

void test("an agent with a session is live_agent: no pane closes and its roster entry stays", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const world = await forgetWorld({ "agent.list": [captured.listBefore] });
  context.after(world.cleanup);
  await writeRoster(world.rosterPath, { [liveAgent.name]: { ...strandedEntry, pane: liveAgent.pane_id } });

  world.executor.receive(forgetRequest(
    "forget-1",
    liveAgent.terminal_id,
    liveAgent.name,
    liveAgent.pane_id,
    liveAgent.state_change_seq,
  ), world.link);

  assert.equal(forgetKind(await settledReply(world, "forget-1")), "live_agent");
  assert.deepEqual(world.writes, ["ping", "agent.list"]);
  assert.deepEqual(await rosterNames(world.rosterPath), [liveAgent.name]);
});

void test("a pane that closed between the listing and the close still drops the roster entry", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const world = await forgetWorld({
    "agent.list": [captured.listBefore],
    "pane.close": [captured.closeAgain],
  });
  context.after(world.cleanup);
  await writeRoster(world.rosterPath, { [captured.agentName]: strandedEntry });

  world.executor.receive(forgetRequest("forget-1", captured.terminalId, captured.agentName), world.link);

  assert.equal(forgetKind(await settledReply(world, "forget-1")), "record_dropped");
  assert.deepEqual(await rosterNames(world.rosterPath), []);
});

void test("a link replaced after the listing stops the close at the fence and keeps the roster entry", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const world = await forgetWorld({
    "agent.list": [captured.listBefore],
    "pane.close": [captured.closePane],
  }, (method, control) => {
    if (method === "agent.list") {
      control.replaceLink();
    }
  });
  context.after(world.cleanup);
  await writeRoster(world.rosterPath, { [captured.agentName]: strandedEntry });

  world.executor.receive(forgetRequest("forget-1", captured.terminalId, captured.agentName), world.link);

  const reply = await settledReply(world, "forget-1");
  assert.equal(reply.outcome, "refused", JSON.stringify(reply));
  if (reply.outcome === "refused") {
    assert.equal(reply.reason.code, "stale-leg");
  }
  assert.deepEqual(world.writes, ["ping", "agent.list"]);
  assert.deepEqual(await rosterNames(world.rosterPath), [captured.agentName]);
});

void test("a listed agent whose name is not the requested one is unknown_agent: no pane closes and the roster stays", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const world = await forgetWorld({ "agent.list": [captured.listBefore] });
  context.after(world.cleanup);
  await writeRoster(world.rosterPath, { [captured.agentName]: strandedEntry });

  world.executor.receive(forgetRequest("forget-1", captured.terminalId, "an-earlier-launch"), world.link);

  assert.equal(forgetKind(await settledReply(world, "forget-1")), "unknown_agent");
  assert.deepEqual(world.writes, ["ping", "agent.list"]);
  assert.deepEqual(await rosterNames(world.rosterPath), [captured.agentName]);
});

void test("a roster write that fails after the pane closed is record_kept, and a retry drops the record", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const world = await forgetWorld(
    { "agent.list": [captured.listBefore, captured.listAfter], "pane.close": [captured.closePane] },
    undefined,
    { failures: 1 },
  );
  context.after(world.cleanup);
  await writeRoster(world.rosterPath, { [captured.agentName]: strandedEntry });

  world.executor.receive(forgetRequest("forget-1", captured.terminalId, captured.agentName), world.link);
  assert.equal(forgetKind(await settledReply(world, "forget-1")), "record_kept");
  assert.deepEqual(await rosterNames(world.rosterPath), [captured.agentName]);

  world.executor.receive(forgetRequest("forget-2", captured.terminalId, captured.agentName), world.link);
  assert.equal(forgetKind(await settledReply(world, "forget-2")), "record_dropped");
  assert.deepEqual(await rosterNames(world.rosterPath), []);
});

const processInfoStep: CapturedStep = { reply: { id: "process-info", result: { type: "pane_process_info", process_info: { shell_pid: 100 } } } };

async function forgetMuse(context: test.TestContext, agent: string, platform: NodeJS.Platform, runs: boolean | undefined) {
  const world = await forgetWorld({
    "agent.list": [listStepWithAgentPatch({ name: null, agent })],
    "pane.process_info": [processInfoStep],
    "pane.close": [captured.closePane],
  }, undefined, {}, { platform, museProof: { held: () => Promise.resolve(false), paneRuns: () => Promise.resolve(runs) } });
  context.after(world.cleanup);
  await writeRoster(world.rosterPath, { [`unnamed agent (${captured.paneId})`]: strandedEntry });
  world.executor.receive(unnamedForgetRequest("forget-muse"), world.link);
  return { world, reply: await settledReply(world, "forget-muse") };
}

void test("forget refuses a pane where Muse lives, and in its own words when that cannot be read", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const live = await forgetMuse(context, "muse", "darwin", true);
  assert.equal(forgetKind(live.reply), "live_agent");
  assert.equal(live.world.writes.includes("pane.close"), false);
  const unread = await forgetMuse(context, "muse", "darwin", undefined);
  assert.equal(unread.reply.outcome, "refused", JSON.stringify(unread.reply));
  assert.match(JSON.stringify(unread.reply), /Could not check whether Muse is still running/u);
  assert.equal(unread.world.writes.includes("pane.close"), false);
});

void test("forget closes a pane whose Muse has ended, and reads no processes for other kinds or platforms", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  assert.equal(forgetKind((await forgetMuse(context, "muse", "darwin", false)).reply), "pane_closed");
  for (const [agent, platform] of [["muse", "linux"], ["muse", "win32"], ["claude", "darwin"]] as const) {
    const { world, reply } = await forgetMuse(context, agent, platform, true);
    assert.equal(forgetKind(reply), "pane_closed", `${agent} on ${platform}`);
    assert.equal(world.writes.includes("pane.process_info"), false);
  }
});

async function forgetAfterFailedRead(context: test.TestContext, code: string) {
  const failed: CapturedStep = { reply: { id: "process-info", error: { code, message: code } } };
  const gone: CapturedStep = { reply: { id: "close", error: { code: "pane_not_found", message: "pane not found" } } };
  const world = await forgetWorld({
    "agent.list": [listStepWithAgentPatch({ name: null, agent: "muse" })],
    "pane.process_info": [failed],
    "pane.close": [code === "pane_not_found" ? gone : captured.closePane],
  }, undefined, {}, { platform: "darwin", museProof: { held: () => Promise.resolve(false), paneRuns: () => Promise.resolve(false) } });
  context.after(world.cleanup);
  await writeRoster(world.rosterPath, { [`unnamed agent (${captured.paneId})`]: strandedEntry });
  world.executor.receive(unnamedForgetRequest("forget-muse"), world.link);
  return { world, reply: await settledReply(world, "forget-muse") };
}

void test("forget refuses in its own words when the daemon cannot give a Muse pane's processes", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const { world, reply } = await forgetAfterFailedRead(context, "internal_error");
  assert.equal(reply.outcome, "refused", JSON.stringify(reply));
  assert.match(JSON.stringify(reply), /Could not check whether Muse is still running/u);
  assert.equal(world.writes.includes("pane.close"), false);
});

void test("forget goes on when the Muse pane is gone before its processes are read", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const { world, reply } = await forgetAfterFailedRead(context, "pane_not_found");
  assert.equal(forgetKind(reply), "record_dropped", JSON.stringify(reply));
  assert.equal(world.writes.includes("pane.close"), true);
});

void test("forget refuses a suspended Muse, which its pane's processes show and its foreground does not", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const rows = [[100, 1, "zsh"], [101, 100, "muse-bin-1.5.5-R11585.1"]] as const;
  const readProcesses = () => Promise.resolve({ kind: "ok" as const, durationMs: 0,
    rows: rows.map(([pid, parentPid, basename]) => ({ kind: "unread" as const, pid, parentPid, basename, reason: "fixture" })) });
  const world = await forgetWorld({
    "agent.list": [listStepWithAgentPatch({ name: null, agent: "muse" })],
    "pane.process_info": [processInfoStep],
    "pane.close": [captured.closePane],
  }, undefined, {}, { platform: "darwin", museProof: { held: () => Promise.resolve(false),
    paneRuns: async (info) => await readPaneRunsMuse(info, readProcesses) } });
  context.after(world.cleanup);
  await writeRoster(world.rosterPath, { [`unnamed agent (${captured.paneId})`]: strandedEntry });
  world.executor.receive(unnamedForgetRequest("forget-muse"), world.link);
  assert.equal(forgetKind(await settledReply(world, "forget-muse")), "live_agent");
  assert.equal(world.writes.includes("pane.close"), false);
});

