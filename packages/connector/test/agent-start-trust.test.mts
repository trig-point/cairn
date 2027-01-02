import assert from "node:assert/strict";
import test from "node:test";
import { type TrustSeedOutcome } from "@cairn/contract/fleet";
import { ActionExecutor, type ActionControlLink } from "../src/actions/executor.ts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";

const NODE_ID = "connector-node";

type SeedCall = Readonly<{ kind: string; workingDirectory: string }>;

class FakeDaemonClient {
  public readonly calls: Readonly<Record<string, unknown>>[] = [];

  public request(
    _nodeId: string,
    _method: string,
    params: Readonly<Record<string, unknown>>,
  ): Promise<Readonly<Record<string, unknown>>> {
    this.calls.push(params);
    return Promise.resolve({
      type: "agent_started",
      agent: { terminal_id: "terminal-a", pane_id: "pane-a", session_id: "session-a" },
    });
  }
}

function startRequest(payload: Readonly<Record<string, unknown>>) {
  return {
    type: "connector.action.request" as const,
    requestId: "agent-start",
    nodeId: NODE_ID,
    budgetMs: 5_000,
    fence: 0,
    daemonGeneration: 0,
    action: "agent.start" as const,
    payload: payload as never,
  };
}

function world(seed?: (call: SeedCall) => Promise<TrustSeedOutcome>, admitted?: boolean) {
  const client = new FakeDaemonClient();
  const frames: string[] = [];
  const diagnostics: Array<{ message: string; error: unknown }> = [];
  const link: ActionControlLink = { send: (text: string) => frames.push(text) };
  const executor = new ActionExecutor({
    agentCliPresence: () => ({ claude: "present", codex: "present", gemini: "present", muse: "present" }),
    nodeId: NODE_ID,
    onDiagnostic: (message, error) => { diagnostics.push({ message, error }); },
    client,
    maxBudgetMilliseconds: 30_000,
    maxOutstandingActions: 8,
    isCurrentLink: (candidate) => candidate === link,
    ...(seed === undefined ? {} : { seedTrust: seed }),
    ...(admitted === undefined ? {} : { isAdmittedLink: () => admitted }),
  });
  return { client, executor, link, frames, diagnostics };
}

async function settle(frames: readonly string[], expectedCount: number): Promise<void> {
  const deadline = performance.now() + CONNECTOR_TEST_HANG_CEILING_MS;
  while (frames.length < expectedCount && performance.now() < deadline) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.ok(frames.length >= expectedCount, "the expected action reply arrived");
}

function replyResult(frames: readonly string[], index = 0): Record<string, unknown> {
  const parsed = JSON.parse(frames[index] ?? "{}") as { result?: Record<string, unknown> };
  return parsed.result ?? {};
}

void test("agent.start seeds the trust key before the daemon write and reports the outcome", async () => {
  const seedCalls: SeedCall[] = [];
  const order: string[] = [];
  const harness = world((call) => {
    seedCalls.push(call);
    order.push("seed");
    return Promise.resolve("seeded");
  });
  const originalRequest = harness.client.request.bind(harness.client);
  harness.client.request = (...args: Parameters<FakeDaemonClient["request"]>) => {
    order.push("daemon");
    return originalRequest(...args);
  };

  harness.executor.receive(
    startRequest({
      paneId: "pane-a",
      name: "agent-a",
      kind: "claude",
      args: [],
      workingDirectory: "/spawn/fresh",
    }),
    harness.link,
  );
  await settle(harness.frames, 1);

  assert.deepEqual(seedCalls, [{ kind: "claude", workingDirectory: "/spawn/fresh" }]);
  assert.deepEqual(order, ["seed", "daemon"]);
  assert.equal(replyResult(harness.frames).trustSeeded, "seeded");
});

void test("a seeding failure never fails the spawn", async () => {
  const cause = new Error("the configuration could not be read");
  const harness = world(() => Promise.reject(cause));

  harness.executor.receive(
    startRequest({
      paneId: "pane-a",
      name: "agent-a",
      kind: "claude",
      args: [],
      workingDirectory: "/spawn/fresh",
    }),
    harness.link,
  );
  await settle(harness.frames, 1);

  const parsed = JSON.parse(harness.frames[0] ?? "{}") as { outcome?: string };
  assert.equal(parsed.outcome, "ok");
  assert.equal(replyResult(harness.frames).trustSeeded, "failed");
  assert.equal(harness.client.calls.length, 1, "the agent still started");
  assert.equal(harness.diagnostics[0]?.error, cause);
  assert.match(harness.diagnostics[0]?.message ?? "", /workspace trust: failed/);
  assert.equal(harness.diagnostics[1]?.message, "Codex hook trust: no flag, Claude launch");
});

void test("CAI-5717: a Claude start in the home folder is refused before Claude launches", async () => {
  for (const [admitted, code] of [
    [true, "claude-home-folder"],
    [false, "launch-precondition-failed"],
    [undefined, "launch-precondition-failed"],
  ] as const) {
    const harness = world(() => Promise.resolve("not-applicable"), admitted);
    harness.executor.receive(
      startRequest({ paneId: "pane-a", name: "agent-a", kind: "claude", args: [], workingDirectory: "/spawn" }),
      harness.link,
    );
    await settle(harness.frames, 1);

    const parsed = JSON.parse(harness.frames[0] ?? "{}") as { outcome?: string; reason?: { code?: string } };
    assert.equal(parsed.outcome, "refused", String(admitted));
    assert.equal(parsed.reason?.code, code);
    assert.equal(harness.client.calls.length, 0, "Claude never launched");
  }
});

void test("a Gemini start in the home folder is refused before agy launches", async () => {
  for (const [admitted, code] of [
    [true, "claude-home-folder"],
    [false, "launch-precondition-failed"],
    [undefined, "launch-precondition-failed"],
  ] as const) {
    const harness = world(() => Promise.resolve("not-applicable"), admitted);
    harness.executor.receive(
      startRequest({ paneId: "pane-a", name: "agent-a", kind: "gemini", args: [], workingDirectory: "/home" }),
      harness.link,
    );
    await settle(harness.frames, 1);

    const parsed = JSON.parse(harness.frames[0] ?? "{}") as { outcome?: string; reason?: { code?: string } };
    assert.equal(parsed.outcome, "refused", String(admitted));
    assert.equal(parsed.reason?.code, code);
    assert.equal(harness.client.calls.length, 0, "Gemini never launched");
  }
});

void test("a Gemini start in a trusted home folder launches without a settings trust override", async () => {
  const harness = world(() => Promise.resolve("already-trusted"), true);
  harness.executor.receive(
    startRequest({ paneId: "pane-a", name: "agent-a", kind: "gemini", args: [], workingDirectory: "/home" }),
    harness.link,
  );
  await settle(harness.frames, 1);

  const parsed = JSON.parse(harness.frames[0] ?? "{}") as { outcome?: string };
  assert.equal(parsed.outcome, "ok");
  assert.equal(replyResult(harness.frames).trustSeeded, "already-trusted");
  assert.equal(harness.client.calls.length, 1);
  const launchedArgs = harness.client.calls[0]?.args as readonly string[] | undefined;
  assert.equal(launchedArgs?.includes("--settings") ?? false, false);
});

void test("a Gemini start without a working directory is not refused as the home folder", async () => {
  const harness = world(() => Promise.resolve("not-applicable"), true);
  harness.executor.receive(
    startRequest({ paneId: "pane-a", name: "agent-a", kind: "gemini", args: [] }),
    harness.link,
  );
  await settle(harness.frames, 1);

  const parsed = JSON.parse(harness.frames[0] ?? "{}") as { outcome?: string };
  assert.equal(parsed.outcome, "ok");
  assert.equal(harness.client.calls.length, 1);
});
