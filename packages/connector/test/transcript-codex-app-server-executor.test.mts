import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { resolveAgentIdentitiesPath } from "../src/agent-identities.ts";
import { createAgentIdentities } from "../src/agent-identity-runtime.ts";
import { ActionExecutor, type ActionControlLink, type ActionDaemonRequestClient } from "../src/actions/executor.ts";
import { CodexAppServer } from "../src/transcript/codex/app-server.ts";
import { fakeAppServerWorld } from "./support/fake-app-server.mts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { waitUntil } from "./support/settle.mts";

const NODE_ID = "connector-node";

/** Answers agent.list with nothing listed and agent.start with a started agent, honouring admission. */
class ListingDaemon {
  public readonly starts: Readonly<Record<string, unknown>>[] = [];

  public request: ActionDaemonRequestClient["request"] = (_nodeId, method, params, _expected, options) => {
    const verdict = options?.admission?.admit?.();
    if (verdict !== undefined && verdict.kind !== "ok") {
      return Promise.reject(new Error(`admission refused: ${verdict.kind}`));
    }
    options?.onAdmitted?.(0);
    if (method === "agent.list") return Promise.resolve({ type: "agent_list", agents: [] });
    if (method !== "agent.start") return Promise.resolve({ type: "ok" });
    this.starts.push(params);
    return Promise.resolve({ type: "agent_started", agent: { terminal_id: "term-1", pane_id: String(params.pane_id) } });
  };
}

const checkStart = (code: string, budgetMs = 5_000, expiry = 0, checkStartupCap = false) => async (t: TestContext) => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-app-server-executor-"));
  t.after(async () => await rm(directory, { recursive: true, force: true }));
  const diagnostics: string[] = [];
  const onDiagnostic = (message: string): void => { diagnostics.push(message); };
  let now = 0;
  const app = fakeAppServerWorld(() => undefined, { clock: () => now });
  const timer = {
    setTimeout: (callback: () => void, delayMilliseconds: number) => setTimeout(callback, delayMilliseconds),
    clearTimeout: (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };
  const identities = createAgentIdentities({
    path: resolveAgentIdentitiesPath(join(directory, "dispatch-roster.json")),
    herdrSession: "default",
    startCodexThreadServer: () => expiry > 0 ? app.server : new CodexAppServer({
      executablePath: join(directory, "no-such-codex"),
      codexHome: directory,
      codexHomeSource: "config",
      workingDirectory: directory,
      idleStopMilliseconds: 60_000,
      clientVersion: "test",
      timer,
      onDiagnostic,
    }),
    startMuseSessionServer: () => { throw new Error("no muse serve in this test"); },
    timer,
    onDiagnostic,
  });
  const daemon = new ListingDaemon();
  const frames: string[] = [];
  const link: ActionControlLink = { send: (text: string) => frames.push(text) };
  const executor = new ActionExecutor({
    agentCliPresence: () => ({ claude: "present", codex: "present", muse: "present" }),
    onDiagnostic,
    clock: () => now,
    nodeId: NODE_ID,
    client: daemon,
    maxBudgetMilliseconds: 60_000,
    maxOutstandingActions: 8,
    isCurrentLink: (candidate) => candidate === link,
    timer: () => () => undefined,
    identities: identities.port,
  });
  const start = (requestId: string, payload: Readonly<Record<string, unknown>>): void => {
    executor.receive({
      type: "connector.action.request",
      requestId,
      nodeId: NODE_ID,
      budgetMs,
      fence: 0,
      daemonGeneration: 0,
      action: "agent.start",
      payload: { args: [], workingDirectory: "/spawn/project", ...payload } as never,
    }, link);
  };
  const reply = (index: number) => JSON.parse(frames[index] ?? "{}") as {
    outcome?: string;
    reason?: { code: string };
  };

  start("codex-start", {
    paneId: "w1:p1",
    name: "lane-c",
    kind: "codex",
    cairnAgentId: "7b0e3c1a-4d5f-4a6b-8c7d-9e0f1a2b3c4d",
  });
  if (expiry > 0) {
    t.after(() => app.server.stop());
    assert.equal(await waitUntil(() => app.children[0]?.methods()[0] === "initialize", CONNECTOR_TEST_HANG_CEILING_MS), true);
    if (checkStartupCap) assert.equal(app.timer.countDelay(10_000), 0, "fresh Codex startup survives the old cap");
    now = expiry;
    if (expiry < budgetMs && !checkStartupCap) app.timer.runNext();
    else app.timer.runDelay(expiry);
  }
  assert.equal(await waitUntil(() => frames.length >= 1, CONNECTOR_TEST_HANG_CEILING_MS), true, "the codex start replies");
  assert.equal(reply(0).outcome, "refused");
  assert.equal(reply(0).reason?.code, code);
  assert.equal(daemon.starts.length, 0, "nothing launched without a thread");
  if (expiry > 0) return;
  assert.ok(diagnostics.some((line) => line.includes("executable-missing")), "the log names the category");

  start("claude-start", {
    paneId: "w1:p2",
    name: "lane-a",
    kind: "claude",
    cairnAgentId: "8c1f4d2b-5e6a-4b7c-9d8e-0f1a2b3c4d5e",
  });
  assert.equal(await waitUntil(() => frames.length >= 2, CONNECTOR_TEST_HANG_CEILING_MS), true, "the claude start replies");
  assert.equal(reply(1).outcome, "ok");
  assert.equal(daemon.starts.length, 1);
};

void test("a missing codex executable refuses the codex start, typed, and the connector keeps serving other actions", checkStart("internal"));
void test("an app-server startup timeout has its own refusal code", checkStart("codex-app-server-start-timeout", 58_999, 25_000));
void test("an app-server waiting past the action budget reports budget-expired", checkStart("budget-expired", 5_000, 5_000));
void test("fresh Codex startup has a longer deadline", checkStart("codex-app-server-start-timeout", 58_999, 25_000, true));
