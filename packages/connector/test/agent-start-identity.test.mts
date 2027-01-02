import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { HerdrDaemonClientError, HerdrDaemonResponseError, type DaemonRequestOptions } from "@cairn/herdr-client";

import {
  deleteAgentIdentity,
  readAgentIdentities,
  recordAgentIdentity,
  resolveAgentIdentitiesPath,
  type AgentIdentityRecord,
  type ProviderTuple,
} from "../src/agent-identities.ts";
import {
  ActionExecutor,
  herdrHookSequence,
  type ActionControlLink,
  type ActionExecutorOptions,
  type AgentIdentityPort,
} from "../src/actions/executor.ts";
import { codexCorpusMcpFlags } from "../src/actions/launch-flags.ts";
import { CodexThreadError, type OpenCodexThread } from "../src/codex-thread.ts";
import { LaunchRouteTable } from "../src/launch-routes.ts";
import { GatewayLaunchRoute } from "../src/model-gateway/launch-route.ts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { settle, waitUntil } from "./support/settle.mts";

async function until(condition: () => boolean, what: string): Promise<void> {
  assert.equal(await waitUntil(condition, CONNECTOR_TEST_HANG_CEILING_MS), true, `waited for ${what}`);
}

const NODE_ID = "connector-node";
const CAIRN_ID = "7b0e3c1a-4d5f-4a6b-8c7d-9e0f1a2b3c4d";
const CLAUDE_SESSION = "2186538d-088b-422f-986e-e12c20b01aaf";
const THREAD_ID = "01a0edd0-1c70-7811-96b6-2015f4e5bb85";

type StartMode = "ok" | "pre-write-refusal" | "post-write-error" | "hang";

/** Answers like herdr, and honours admission the way the real client does before its write. */
class ScriptedDaemon {
  public readonly log: string[];
  public readonly starts: Readonly<Record<string, unknown>>[] = [];
  public listed: readonly Readonly<Record<string, unknown>>[] = [];
  public startMode: StartMode = "ok";
  public listFails = false;
  public paneGetFails = false;
  public readonly sessionReports: Readonly<Record<string, unknown>>[] = [];
  public sessionReportFails = false;
  /** herdr answers ok but keeps the session it had, as it does for a report with a lower seq. */
  public sessionReportIgnored = false;
  /** The session herdr already lists in its agent.start reply, if any. */
  public startedSession: string | undefined;
  /** Runs when the guard read reaches admission, before anything is written. */
  public beforeListAdmit: (() => void) | undefined;

  public constructor(log: string[]) {
    this.log = log;
  }

  public request(
    _nodeId: string,
    method: string,
    params: Readonly<Record<string, unknown>>,
    _expected: string,
    options?: DaemonRequestOptions,
  ): Promise<Readonly<Record<string, unknown>>> {
    this.log.push(method);
    if (method === "agent.list") {
      if (this.listFails) {
        return Promise.reject(new HerdrDaemonResponseError("server_busy", "list failed"));
      }
      this.beforeListAdmit?.();
      try {
        this.admitAndWrite(options);
      } catch (error: unknown) {
        return Promise.reject(error instanceof Error ? error : new Error("admission refused"));
      }
      return Promise.resolve({ type: "agent_list", agents: this.listed });
    }
    if (method === "pane.get") {
      return this.paneGet(String(params.pane_id));
    }
    if (method === "pane.report_agent_session") {
      this.sessionReports.push(params);
      return this.sessionReportFails
        ? Promise.reject(new HerdrDaemonResponseError("pane_not_found", "no such pane"))
        : Promise.resolve({ type: "ok" });
    }
    if (method !== "agent.start") {
      return Promise.reject(new Error(`unexpected ${method}`));
    }
    if (this.startMode === "pre-write-refusal") {
      return Promise.reject(new HerdrDaemonClientError("feed-unavailable", "generation moved before the write"));
    }
    this.admitAndWrite(options);
    this.starts.push(params);
    if (this.startMode === "hang") {
      return new Promise(() => undefined);
    }
    if (this.startMode === "post-write-error") {
      return Promise.reject(new HerdrDaemonResponseError("agent_pane_busy", "not an available shell"));
    }
    return Promise.resolve({
      type: "agent_started",
      agent: {
        terminal_id: "term-1",
        pane_id: String(params.pane_id),
        ...(this.startedSession === undefined
          ? {}
          : { agent_session: { agent: "codex", source: "herdr:codex", kind: "id", value: this.startedSession } }),
      },
    });
  }

  private paneGet(paneId: string): Promise<Readonly<Record<string, unknown>>> {
    if (this.paneGetFails) {
      return Promise.reject(new HerdrDaemonResponseError("pane_not_found", "no such pane"));
    }
    const reported = this.sessionReportIgnored ? undefined : this.sessionReports.at(-1);
    return Promise.resolve({
      type: "pane_info",
      pane: {
        pane_id: paneId,
        terminal_id: "term-1",
        ...(reported === undefined
          ? {}
          : { agent_session: { agent: reported.agent, source: reported.source, kind: "id", value: reported.agent_session_id } }),
      },
    });
  }

  private admitAndWrite(options: DaemonRequestOptions | undefined): void {
    const verdict = options?.admission?.admit?.();
    if (verdict !== undefined && verdict.kind !== "ok") {
      throw new HerdrDaemonClientError("admission-refused", verdict.kind);
    }
    options?.onAdmitted?.(0);
  }
}

type ThreadScript = Readonly<{
  fail?: CodexThreadError;
  hang?: boolean;
}>;

async function world(t: test.TestContext, options: Readonly<{
  thread?: ThreadScript;
  admitted?: boolean;
  identities?: "real" | "absent";
  recordFails?: boolean | Error;
  budgetMs?: number;
  launchRoute?: ActionExecutorOptions["launchRoute"];
  corpusMcpFlags?: boolean;
  beforeLaunch?: () => void;
  allowBypass?: boolean;
  museRead?: boolean;
}> = {}) {
  const directory = await mkdtemp(join(tmpdir(), "cairn-start-identity-"));
  t.after(async () => await rm(directory, { recursive: true, force: true }));
  const path = resolveAgentIdentitiesPath(join(directory, "dispatch-roster.json"));
  const log: string[] = [];
  const daemon = new ScriptedDaemon(log);
  const threadRequests: Array<Parameters<AgentIdentityPort["openCodexThread"]>[0]> = [];
  const identities: AgentIdentityPort = {
    herdrSession: "default",
    read: async () => await readAgentIdentities(path),
    relaunch: () => Promise.reject(new Error("no resume in these tests")),
    record: async (record: AgentIdentityRecord, listed: readonly ProviderTuple[]) => {
      log.push("record");
      if (options.recordFails !== undefined && options.recordFails !== false) {
        throw options.recordFails === true ? new Error("disk full") : options.recordFails;
      }
      return await recordAgentIdentity(path, record, listed);
    },
    forget: async (cairnAgentId) => {
      const deleted = await deleteAgentIdentity(path, cairnAgentId);
      log.push("forget");
      return deleted;
    },
    newClaudeSessionId: () => CLAUDE_SESSION,
    archiveCodexThread: async (request) => {
      log.push(`thread-archive-standalone:${request.threadId}`);
      await Promise.resolve();
    },
    openMuseSession: () => Promise.reject(new Error("no muse session in this test")),
    openCodexThread: async (request) => {
      log.push("thread-open");
      threadRequests.push(request);
      if (options.thread?.hang === true) {
        await new Promise<void>((_resolve, reject) => {
          request.signal.addEventListener("abort", () => {
            log.push("thread-reaped-on-abort");
            reject(new CodexThreadError("cancelled", "reaped"));
          });
        });
      }
      if (options.thread?.fail !== undefined) {
        throw options.thread.fail;
      }
      const thread: OpenCodexThread = {
        threadId: THREAD_ID,
        reap: () => {
          log.push("thread-reap");
          return Promise.resolve();
        },
      };
      return thread;
    },
  };
  const frames: string[] = [];
  const link: ActionControlLink = { send: (text: string) => frames.push(text) };
  const timers: Array<() => void> = [];
  let nowMs = 0;
  const diagnostics: string[] = [];
  const executor = new ActionExecutor({
    agentCliPresence: () => ({ claude: "present", codex: "present", muse: "present" }),
    onDiagnostic: (message: string) => diagnostics.push(message),
    clock: () => nowMs,
    nodeId: NODE_ID,
    client: daemon,
    maxBudgetMilliseconds: 30_000,
    maxOutstandingActions: 8,
    isCurrentLink: (candidate) => candidate === link,
    ...(options.admitted === undefined ? {} : { isAdmittedLink: () => options.admitted === true }),
    timer: (callback) => {
      timers.push(callback);
      return () => undefined;
    },
    ...(options.identities === "absent" ? {} : { identities }),
    ...(options.allowBypass === undefined ? {} : { allowBypass: options.allowBypass }),
    ...(options.museRead === undefined ? {} : { museRead: options.museRead }),
    ...(options.beforeLaunch === undefined
      ? {}
      : {
          seedTrust: () => {
            options.beforeLaunch?.();
            return Promise.resolve("seeded" as const);
          },
        }),
    ...(options.launchRoute === undefined ? {} : { launchRoute: options.launchRoute }),
    ...(options.corpusMcpFlags === true
      ? {
          corpusMcpFlags: (kind: string) => codexCorpusMcpFlags({
            kind,
            host: { nodePath: "/usr/local/bin/node", serverPath: "/opt/cairn/mcp/server.mjs" },
            registrations: [],
          }),
        }
      : {}),
  });
  const receive = (payload: Readonly<Record<string, unknown>>, requestId = "start-1") => {
    executor.receive({
      type: "connector.action.request",
      requestId,
      nodeId: NODE_ID,
      budgetMs: options.budgetMs ?? 5_000,
      fence: 0,
      daemonGeneration: 0,
      action: "agent.start",
      payload: payload as never,
    }, link);
  };
  const reply = (index = 0) => JSON.parse(frames[index] ?? "{}") as {
    outcome?: string;
    reason?: { code: string };
    result?: Record<string, unknown>;
  };
  const records = async () => {
    const read = await readAgentIdentities(path);
    return read.kind === "ok" ? read.records : [];
  };
  /** Moves the executor's clock past the budget and fires the deadline timers it armed. */
  const expire = (): void => {
    nowMs += 1_000_000;
    for (const fire of timers.splice(0)) {
      fire();
    }
  };
  const replied = async (count = 1): Promise<void> => await until(() => frames.length >= count, `${String(count)} replies`);
  const cancel = (targetRequestId = "start-1"): void => {
    executor.receive({
      type: "connector.action.request",
      requestId: `cancel-${targetRequestId}`,
      nodeId: NODE_ID,
      budgetMs: 1_000,
      fence: 0,
      daemonGeneration: 0,
      action: "cancel",
      payload: { targetRequestId },
    }, link);
  };
  return { path, log, daemon, threadRequests, diagnostics, executor, link, frames, receive, reply, records, expire, replied, cancel };
}

function flagsOf(outcome: ReturnType<typeof codexCorpusMcpFlags>): readonly string[] {
  assert.equal(outcome.accepted, true);
  return outcome.accepted ? outcome.flags : [];
}

function claudePayload(extra: Readonly<Record<string, unknown>> = {}) {
  return { paneId: "w1:p1", name: "lane-a", kind: "claude", args: [], workingDirectory: "/spawn/project", cairnAgentId: CAIRN_ID, ...extra };
}

function codexPayload(extra: Readonly<Record<string, unknown>> = {}) {
  return claudePayload({ kind: "codex", name: "lane-c", ...extra });
}

for (const [kind, payload, flag] of [
  ["Claude", claudePayload, "--allowedTools=mcp__cairn-corpus__index_status"],
  ["Codex", codexPayload, "mcp_servers.cairn-corpus.tools.index_status.approval_mode='approve'"],
] as const) {
  void test(`${kind}: a check's agent is started with Cairn's status tool allowed`, async (t) => {
    const harness = await world(t);
    harness.receive(payload({ name: "setup-check-0123456789abcdef0123" }));
    await harness.replied();
    assert.ok((harness.daemon.starts[0]?.args as readonly string[]).includes(flag), JSON.stringify(harness.daemon.starts[0]?.args));
  });
}

void test("Claude: the record is written before agent.start, which launches with the recorded session id", async (t) => {
  const harness = await world(t);
  harness.receive(claudePayload({ model: "sonnet", effort: "high" }));
  await harness.replied();

  assert.deepEqual(harness.log, ["agent.list", "record", "agent.start", "pane.report_agent_session", "pane.get"]);
  assert.deepEqual(harness.daemon.starts[0]?.args, ["--model", "sonnet", "--effort", "high", "--session-id", CLAUDE_SESSION]);
  assert.equal(harness.reply().outcome, "ok");
  assert.equal(harness.reply().result?.identity, "recorded");
  assert.deepEqual((await harness.records()).map((record) => [record.cairnAgentId, record.tuple, record.launchPaneId]), [
    [CAIRN_ID, { agent: "claude", source: "herdr:claude", kind: "id", value: CLAUDE_SESSION }, "w1:p1"],
  ]);
});

void test("Codex: thread, guard list, record and reap all happen before the launch, which resumes the thread first", async (t) => {
  const harness = await world(t, {
    launchRoute: (_account, kind) => new LaunchRouteTable({ codex: { label: "codex-lb", modelProvider: "codex-lb" } }).launchArgs(kind),
    corpusMcpFlags: true,
  });
  harness.receive(codexPayload({ args: ["--sandbox", "workspace-write"], model: "gpt-6-luna", effort: "low" }));
  await harness.replied();

  assert.deepEqual(harness.log, ["thread-open", "agent.list", "record", "thread-reap", "agent.start", "pane.report_agent_session", "pane.get"]);
  assert.equal(harness.threadRequests[0]?.cwd, "/spawn/project");
  const expectedTail = [
    ...flagsOf(new LaunchRouteTable({ codex: { label: "codex-lb", modelProvider: "codex-lb" } }).launchArgs("codex")),
    "--sandbox", "workspace-write",
    "-c", "check_for_update_on_startup=false", "-c", "features.plugins=false",
    "-m", "gpt-6-luna", "-c", "model_reasoning_effort=low",
    ...flagsOf(codexCorpusMcpFlags({
      kind: "codex",
      host: { nodePath: "/usr/local/bin/node", serverPath: "/opt/cairn/mcp/server.mjs" },
      registrations: [],
    })),
    "-c", "mcp_servers.cairn-corpus.env.HERDR_PANE_ID='w1:p1'",
    "-c", "mcp_servers.cairn-corpus.env_vars=['CAIRN_AGENT_KIND']",
  ];
  assert.deepEqual(harness.daemon.starts[0]?.args, ["--no-daemon", "resume", THREAD_ID, ...expectedTail]);
  assert.equal(harness.reply().result?.identity, "recorded");
  assert.deepEqual((await harness.records())[0]?.tuple, { agent: "codex", source: "herdr:codex", kind: "id", value: THREAD_ID });
});

void test("Codex on a gateway member: the thread is created under the provider its resume names (CAI-4006)", async (t) => {
  const gateway = new GatewayLaunchRoute({
    ports: { codex: 4100 },
    clientKeyPath: "/state/gateway-client.key",
    routeDirectory: "/state/routes",
    platform: "darwin",
    readKey: () => ({ kind: "read", key: "stand-in", identity: "stand-in" }),
  });
  const harness = await world(t, { launchRoute: async (_account, kind, paneId) => await gateway.launchArgs(null, kind as "codex", paneId) });
  harness.receive(codexPayload());
  await harness.replied();

  const route = await gateway.launchArgs(null, "codex", "w1:p1");
  const routeFlags = route.accepted ? route.flags : [];
  assert.ok(routeFlags.includes("model_provider='cairn-gateway'"));
  assert.deepEqual((harness.daemon.starts[0]?.args as readonly string[]).slice(0, 2 + routeFlags.length), ["resume", THREAD_ID, ...routeFlags]);
  assert.deepEqual(harness.threadRequests[0]?.configArgs, routeFlags);
});

void test("a Codex launch reports its resumed thread to herdr once, after the start (CAI-2769)", async (t) => {
  const harness = await world(t);
  harness.receive(codexPayload());
  await harness.replied();

  assert.deepEqual(harness.log.slice(-3), ["agent.start", "pane.report_agent_session", "pane.get"]);
  assert.equal(harness.daemon.sessionReports.length, 1);
  const report = harness.daemon.sessionReports[0] ?? {};
  assert.deepEqual(
    { pane_id: report.pane_id, source: report.source, agent: report.agent, agent_session_id: report.agent_session_id },
    { pane_id: "w1:p1", source: "herdr:codex", agent: "codex", agent_session_id: THREAD_ID },
  );
  assert.equal(typeof report.seq, "number");
  assert.equal(harness.reply().outcome, "ok");
  assert.equal(harness.reply().result?.sessionId, THREAD_ID);
});

void test("a recorded Claude launch reports its chosen session to herdr after the start, so a machine without herdr's Claude hook binds it (CAI-3227)", async (t) => {
  const harness = await world(t);
  harness.receive(claudePayload());
  await harness.replied();

  assert.deepEqual(harness.log.slice(-3), ["agent.start", "pane.report_agent_session", "pane.get"]);
  const reports = harness.daemon.sessionReports.map((report) => [report.pane_id, report.source, report.agent, report.agent_session_id]);
  assert.deepEqual(reports, [["w1:p1", "herdr:claude", "claude", CLAUDE_SESSION]]);
  assert.equal(typeof harness.daemon.sessionReports[0]?.seq, "number");
  assert.equal(harness.reply().outcome, "ok");
  assert.equal(harness.reply().result?.sessionId, CLAUDE_SESSION);
});

void test("a refused session report leaves the started lane started, without a session, and says why", async (t) => {
  const harness = await world(t);
  harness.daemon.sessionReportFails = true;
  harness.receive(codexPayload());
  await harness.replied();

  assert.equal(harness.daemon.sessionReports.length, 1);
  assert.equal(harness.reply().outcome, "ok");
  assert.equal(harness.reply().result?.sessionId, null);
  assert.ok(
    harness.diagnostics.some((line) => line.includes("lane-c") && line.includes(THREAD_ID)),
    `diagnostics: ${harness.diagnostics.join(" | ")}`,
  );
});

void test("a session report herdr answers ok but does not list leaves the lane sessionless, and says so", async (t) => {
  const harness = await world(t);
  harness.daemon.sessionReportIgnored = true;
  harness.receive(codexPayload());
  await harness.replied();

  assert.equal(harness.reply().outcome, "ok");
  assert.equal(harness.reply().result?.sessionId, null);
  assert.ok(
    harness.diagnostics.some((line) => line.includes("lane-c") && line.includes(THREAD_ID) && line.includes("herdr lists none")),
    `diagnostics: ${harness.diagnostics.join(" | ")}`,
  );
});

void test("the report's seq uses the unit of the platform's own Claude and Codex hooks", () => {
  assert.equal(herdrHookSequence("darwin", 1_792_098_173_957), 1_792_098_173_957_000_000);
  assert.equal(herdrHookSequence("linux", 1_792_098_173_957), 1_792_098_173_957_000_000);
  assert.equal(herdrHookSequence("win32", 1_792_098_173_957), 1_792_098_173_957);
});

void test("a new request for a recorded Cairn agent ID is refused and never launches again", async (t) => {
  for (const kind of ["claude", "codex"] as const) {
    const harness = await world(t);
    const payload = kind === "claude" ? claudePayload() : codexPayload();
    harness.receive(payload, "first");
    await harness.replied();
    harness.log.length = 0;
    harness.receive(payload, "retry-with-a-new-request-id");
    await harness.replied(2);

    assert.equal(harness.reply(1).outcome, "refused");
    assert.equal(harness.reply(1).reason?.code, "id-already-recorded");
    assert.deepEqual(harness.log, [], `${kind}: no second thread, list, record or launch`);
    assert.equal(harness.daemon.starts.length, 1);
    assert.equal((await harness.records()).length, 1);
  }
});

void test("a launch refused before its request was written drops the record", async (t) => {
  const harness = await world(t);
  harness.daemon.startMode = "pre-write-refusal";
  harness.receive(claudePayload());
  await harness.replied();
  await until(() => harness.log.includes("forget"), "the record drop");
  assert.notEqual(harness.reply().outcome, "ok");
  assert.deepEqual(harness.log, ["agent.list", "record", "agent.start", "forget"]);
  assert.deepEqual(await harness.records(), []);
});

void test("a Codex launch refused before its request was written drops the record and archives its thread", async (t) => {
  const harness = await world(t);
  harness.daemon.startMode = "pre-write-refusal";
  harness.receive(codexPayload());
  await harness.replied();
  const archived = `thread-archive-standalone:${THREAD_ID}`;
  await until(() => harness.log.includes(archived), "the thread archive");

  assert.notEqual(harness.reply().outcome, "ok");
  assert.deepEqual(harness.log, ["thread-open", "agent.list", "record", "thread-reap", "agent.start", "forget", archived]);
  assert.deepEqual(await harness.records(), []);
});

void test("Codex path refusal requires an admitted link", async context => {
  for (const [admitted, code] of [[true, "codex-path-not-set"], [false, "internal"], [undefined, "internal"]] as const) {
    const harness = await world(context, { ...(admitted === undefined ? {} : { admitted }),
      thread: { fail: new CodexThreadError("executable-path-required", "Codex path not set") } });
    harness.receive(codexPayload());
    await harness.replied();
    assert.partialDeepStrictEqual(harness.reply(), { outcome: "refused", reason: { code } });
    assert.deepEqual(harness.log, ["thread-open"]);
  }
});

type Harness = Awaited<ReturnType<typeof world>>;
type ExitPoint = Readonly<{
  name: string;
  thread?: ThreadScript;
  recordFails?: boolean | Error;
  arrange?: (harness: Harness) => void;
  beforeLaunch?: (harness: Harness) => void;
}>;

const THREAD_EXIT_POINTS: readonly ExitPoint[] = [
  { name: "the injection reply is lost after thread/start named the thread", thread: { fail: new CodexThreadError("deadline", "lost", THREAD_ID) } },
  { name: "the guard read fails", arrange: (harness) => { harness.daemon.listFails = true; } },
  { name: "the action is cancelled as the guard read is admitted", arrange: (harness) => { harness.daemon.beforeListAdmit = () => harness.cancel(); } },
  { name: "the budget expires as the guard read is admitted", arrange: (harness) => { harness.daemon.beforeListAdmit = harness.expire; } },
  {
    name: "the chosen thread is already listed, so the launch goes out unrecorded",
    arrange: (harness) => {
      harness.daemon.listed = [{ agent: "codex", agent_session: { agent: "codex", source: "herdr:codex", kind: "id", value: THREAD_ID } }];
    },
  },
  { name: "the budget expires during trust seeding", beforeLaunch: (harness) => harness.expire() },
  { name: "the action is cancelled during trust seeding", beforeLaunch: (harness) => harness.cancel() },
];

void test("every thread that no record names when agent.start ends is archived exactly once", async (t) => {
  for (const exit of THREAD_EXIT_POINTS) {
    await t.test(exit.name, async (row) => await archivedOnceAt(row, exit));
  }
});

async function archivedOnceAt(t: test.TestContext, exit: ExitPoint): Promise<void> {
  {
    const target: { harness?: Harness } = {};
    const harness = await world(t, {
      ...(exit.thread === undefined ? {} : { thread: exit.thread }),
      ...(exit.recordFails === true ? { recordFails: true } : {}),
      ...(exit.beforeLaunch === undefined ? {} : { beforeLaunch: () => target.harness && exit.beforeLaunch?.(target.harness) }),
    });
    target.harness = harness;
    exit.arrange?.(harness);
    harness.receive(codexPayload());
    await harness.replied();
    const archived = `thread-archive-standalone:${THREAD_ID}`;
    await until(() => harness.log.includes(archived), `${exit.name}: the archive`);
    await settle();

    assert.equal(harness.log.filter((entry) => entry === archived).length, 1, exit.name);
    assert.equal((await harness.records()).some((record) => record.tuple.value === THREAD_ID), false, exit.name);
  }
}

void test("a connector that is stopping archives nothing and says the thread was left", async (t) => {
  const target: { harness?: Harness } = {};
  const harness = await world(t, { beforeLaunch: () => target.harness?.executor.stop() });
  target.harness = harness;
  harness.receive(codexPayload());
  await until(() => harness.diagnostics.some((text) => text.includes("left unarchived: connector stopping")), "the stop diagnostic");
  await settle();

  assert.equal(harness.log.some((entry) => entry.startsWith("thread-archive")), false);
  assert.ok(harness.diagnostics.some((text) => text.includes(THREAD_ID) && text.includes("connector stopping")));
});

void test("a launch that failed after its request was written keeps the record", async (t) => {
  const harness = await world(t);
  harness.daemon.startMode = "post-write-error";
  harness.receive(claudePayload());
  await harness.replied();
  assert.notEqual(harness.reply().outcome, "ok");
  assert.equal(harness.log.includes("forget"), false);
  assert.equal((await harness.records()).length, 1);
});

void test("a lost reply keeps the record, so the agent can still bind by level", async (t) => {
  const harness = await world(t, { budgetMs: 1_000 });
  harness.daemon.startMode = "hang";
  harness.receive(claudePayload());
  await until(() => harness.daemon.starts.length === 1, "the launch write");
  assert.equal(harness.daemon.starts.length, 1);
  assert.equal((await harness.records()).length, 1);
});

void test("a failed guard list writes no record, and a Codex thread is reaped and then archived", async (t) => {
  const harness = await world(t);
  harness.daemon.listFails = true;
  harness.receive(codexPayload());
  await harness.replied();
  const archived = `thread-archive-standalone:${THREAD_ID}`;
  await until(() => harness.log.includes(archived), "the archive");
  assert.notEqual(harness.reply().outcome, "ok");
  assert.deepEqual(harness.log, ["thread-open", "agent.list", "thread-reap", archived]);
  assert.deepEqual(await harness.records(), []);
});

void test("a record write that fails reaps and then archives the thread, and nothing launches", async (t) => {
  const harness = await world(t, { recordFails: true });
  harness.receive(codexPayload());
  await harness.replied();
  const archived = `thread-archive-standalone:${THREAD_ID}`;
  await until(() => harness.log.includes(archived), "the archive");
  assert.equal(harness.reply().outcome, "refused");
  assert.equal(harness.reply().reason?.code, "internal");
  assert.deepEqual(harness.log, ["thread-open", "agent.list", "record", "thread-reap", archived]);
});

void test("cancelling during the child exchange reaps the child at once and records nothing", async (t) => {
  const harness = await world(t, { thread: { hang: true } });
  harness.receive(codexPayload(), "start-1");
  await until(() => harness.log.includes("thread-open"), "the child");
  harness.executor.receive({
    type: "connector.action.request",
    requestId: "cancel-1",
    nodeId: NODE_ID,
    budgetMs: 1_000,
    fence: 0,
    daemonGeneration: 0,
    action: "cancel",
    payload: { targetRequestId: "start-1" },
  }, harness.link);
  await settle();
  assert.equal(harness.reply().reason?.code, "cancelled");
  assert.deepEqual(harness.log, ["thread-open", "thread-reaped-on-abort"]);
  assert.deepEqual(await harness.records(), []);
});

void test("the action deadline expiring during the child exchange reaps the child and records nothing", async (t) => {
  const harness = await world(t, { thread: { hang: true } });
  harness.receive(codexPayload());
  await until(() => harness.log.includes("thread-open"), "the child");
  harness.expire();
  await settle();
  assert.equal(harness.reply().outcome, "refused");
  assert.equal(harness.reply().reason?.code, "budget-expired");
  assert.deepEqual(harness.log, ["thread-open", "thread-reaped-on-abort"]);
  assert.deepEqual(await harness.records(), []);
});

void test("the connector stopping during the child exchange reaps the child and records nothing", async (t) => {
  const harness = await world(t, { thread: { hang: true } });
  harness.receive(codexPayload());
  await until(() => harness.log.includes("thread-open"), "the child");
  harness.executor.stop();
  await settle();
  assert.deepEqual(harness.log, ["thread-open", "thread-reaped-on-abort"]);
  assert.deepEqual(await harness.records(), []);
});

void test("the deadline expiring after the record write but before the launch drops the record", async (t) => {
  let expire = (): void => undefined;
  const harness = await world(t, { beforeLaunch: () => expire() });
  expire = harness.expire;
  harness.receive(claudePayload());
  await harness.replied();
  await until(() => harness.log.includes("forget"), "the record drop");
  assert.equal(harness.reply().reason?.code, "budget-expired");
  assert.equal(harness.daemon.starts.length, 0, "nothing reached herdr");
  assert.deepEqual(await harness.records(), []);
});

void test("an unreadable store launches without a recorded session and is never overwritten", async (t) => {
  const harness = await world(t);
  await writeFile(harness.path, "{ broken");
  harness.receive(codexPayload());
  await harness.replied();
  assert.deepEqual(harness.log, ["agent.start"]);
  assert.deepEqual(harness.daemon.starts[0]?.args, ["-c", "check_for_update_on_startup=false", "-c", "features.plugins=false"]);
  assert.equal(harness.reply().result?.identity, "store-unreadable");
});

void test("an agent.start with no Cairn agent ID carries no identity fields", async (t) => {
  const harness = await world(t);
  harness.receive(claudePayload({ cairnAgentId: undefined }));
  await harness.replied();
  assert.deepEqual(harness.log, ["agent.start"]);
  assert.equal(harness.reply().result?.identity, undefined);
});

void test("a bypass Claude launch carries --dangerously-skip-permissions and records the mode", async (t) => {
  const harness = await world(t, { allowBypass: true });
  harness.receive(claudePayload({ model: "sonnet", permissionMode: "bypass" }));
  await harness.replied();

  assert.equal(harness.reply().outcome, "ok");
  assert.deepEqual(harness.daemon.starts[0]?.args, [
    "--model", "sonnet", "--dangerously-skip-permissions", "--session-id", CLAUDE_SESSION,
  ]);
  assert.deepEqual((await harness.records()).map((record) => record.permissionMode), ["bypass"]);
});

void test("a bypass Codex launch resumes its thread with approvals and sandbox off", async (t) => {
  const harness = await world(t, { allowBypass: true });
  harness.receive(codexPayload({ permissionMode: "bypass" }));
  await harness.replied();

  assert.equal(harness.reply().outcome, "ok");
  assert.deepEqual(harness.daemon.starts[0]?.args, ["resume", THREAD_ID, "-c", "check_for_update_on_startup=false", "-c", "features.plugins=false", "--dangerously-bypass-approvals-and-sandbox"]);
  assert.deepEqual((await harness.records()).map((record) => record.permissionMode), ["bypass"]);
});

void test("an unchecked spawn carries no permission override, whether the mode says default or is absent", async (t) => {
  for (const allowBypass of [true, false]) {
    for (const mode of [{ permissionMode: "default" }, {}]) {
      const claude = await world(t, { allowBypass });
      claude.receive(claudePayload(mode));
      await claude.replied();
      assert.deepEqual(claude.daemon.starts[0]?.args, ["--session-id", CLAUDE_SESSION]);
      assert.deepEqual((await claude.records()).map((record) => record.permissionMode), [undefined]);
      assert.equal(claude.log.slice(0, claude.log.indexOf("agent.start")).includes("pane.get"), false, "an unchecked launch reads no pane before it starts");

      const codex = await world(t, { allowBypass });
      codex.receive(codexPayload(mode));
      await codex.replied();
      assert.deepEqual(codex.daemon.starts[0]?.args, ["resume", THREAD_ID, "-c", "check_for_update_on_startup=false", "-c", "features.plugins=false"]);
    }
  }
});

void test("a machine that does not allow bypass refuses it before any daemon call or record", async (t) => {
  for (const options of [{}, { allowBypass: false }]) {
    for (const payload of [claudePayload({ permissionMode: "bypass" }), codexPayload({ permissionMode: "bypass" })]) {
      const harness = await world(t, options);
      harness.receive(payload);
      await harness.replied();
      assert.equal(harness.reply().outcome, "refused");
      assert.equal(harness.reply().reason?.code, "bypass-not-allowed");
      assert.deepEqual(harness.log, []);
      assert.deepEqual(await harness.records(), []);
    }
  }
});

void test("a Muse bypass start or resume is refused before any daemon call where Muse conversations are not read", async (t) => {
  const muse = { ...claudePayload({ permissionMode: "bypass" }), kind: "muse" };
  for (const museRead of [undefined, false, true]) {
    for (const payload of [muse, { ...muse, resumeSessionId: "01a2b7ab-ba3f-7e12-a717-10302d75fe46" }]) {
      const harness = await world(t, { allowBypass: true, ...(museRead === undefined ? {} : { museRead }) });
      harness.receive(payload);
      await harness.replied();
      if (museRead === true) {
        assert.notEqual(harness.reply().reason?.code, "bypass-unrecorded");
        continue;
      }
      assert.equal(harness.reply().reason?.code, "bypass-unrecorded");
      assert.deepEqual(harness.log, []);
      assert.deepEqual(await harness.records(), []);
    }
  }
});

void test("bypass that cannot be recorded is refused before launch, so the mark can never be lost", async (t) => {
  const absent = await world(t, { allowBypass: true, identities: "absent" });
  absent.receive(claudePayload({ permissionMode: "bypass" }));
  await absent.replied();
  assert.equal(absent.reply().reason?.code, "bypass-unrecorded");
  assert.equal(absent.daemon.starts.length, 0);

  const unreadable = await world(t, { allowBypass: true });
  await writeFile(unreadable.path, "{ not json", "utf8");
  unreadable.receive(claudePayload({ permissionMode: "bypass" }));
  await unreadable.replied();
  assert.equal(unreadable.reply().reason?.code, "bypass-unrecorded");
  assert.equal(unreadable.daemon.starts.length, 0);

  const collided = await world(t, { allowBypass: true });
  collided.daemon.listed = [{
    terminal_id: "term-0", pane_id: "w1:p0", agent: "claude",
    agent_session: { agent: "claude", source: "herdr:claude", kind: "id", value: CLAUDE_SESSION },
  }];
  collided.receive(claudePayload({ permissionMode: "bypass" }));
  await collided.replied();
  assert.equal(collided.reply().reason?.code, "bypass-unrecorded");
  assert.equal(collided.daemon.starts.length, 0);
});

void test("bypass without a Cairn agent ID is refused, because nothing could carry the mark", async (t) => {
  const harness = await world(t, { allowBypass: true });
  harness.receive({ paneId: "w1:p1", name: "lane-a", kind: "claude", args: [], permissionMode: "bypass" });
  await harness.replied();
  assert.equal(harness.reply().reason?.code, "bypass-unrecorded");
  assert.equal(harness.daemon.starts.length, 0);
});

void test("a bypass launch whose pane terminal cannot be read is refused before any thread, record or launch", async (t) => {
  for (const payload of [claudePayload({ permissionMode: "bypass" }), codexPayload({ permissionMode: "bypass" })]) {
    const harness = await world(t, { allowBypass: true });
    harness.daemon.paneGetFails = true;
    harness.receive(payload);
    await harness.replied();
    assert.equal(harness.reply().outcome, "refused");
    assert.equal(harness.reply().reason?.code, "bypass-unrecorded");
    assert.equal(harness.log.includes("thread-open"), false);
    assert.equal(harness.daemon.starts.length, 0);
    assert.deepEqual(await harness.records(), []);
  }
});

function permissionDenied(syscall: "open" | "rename"): NodeJS.ErrnoException {
  const path = "/state/agent-identities.json";
  return Object.assign(new Error(`EACCES: permission denied, ${syscall} '${path}'`), { code: "EACCES", errno: -13, syscall, path });
}

for (const syscall of ["open"] as const) {
  void test("a bypass record whose write is denied is refused bypass-unrecorded before launch", async (t) => {
    const claude = await world(t, { allowBypass: true, recordFails: permissionDenied(syscall) });
    claude.receive(claudePayload({ permissionMode: "bypass" }));
    await claude.replied();
    assert.equal(claude.reply().outcome, "refused");
    assert.equal(claude.reply().reason?.code, "bypass-unrecorded");
    assert.equal(claude.daemon.starts.length, 0);

    const codex = await world(t, { allowBypass: true, recordFails: permissionDenied(syscall) });
    codex.receive(codexPayload({ permissionMode: "bypass" }));
    await codex.replied();
    const archived = `thread-archive-standalone:${THREAD_ID}`;
    await until(() => codex.log.includes(archived), "the archive");
    assert.equal(codex.reply().reason?.code, "bypass-unrecorded");
    assert.equal(codex.daemon.starts.length, 0);
    assert.ok(codex.log.indexOf("thread-reap") < codex.log.indexOf(archived), codex.log.join(" "));
  });
}

void test("a start records the role its session was given, and none where that is unknown", async (t) => {
  for (const [payload, startedRole] of [
    [{ name: "night-orch" }, "orchestrator"],
    [{ agentRole: "director" }, "director"],
    [{ name: "cairn-director" }, undefined],
  ] as const) {
    const harness = await world(t);
    harness.receive(claudePayload(payload));
    await harness.replied();
    assert.equal((await harness.records())[0]?.launchSettings?.startedRole, startedRole, JSON.stringify(payload));
  }
});
