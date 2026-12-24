import assert from "node:assert/strict";
import test, { after } from "node:test";
import type { AgentSpawnMessage, AgentStateMessage, ServerMessage } from "@cairn/contract";

import { SpawnHandler, type SpawnDirectoryResolver } from "../src/spawn/index.ts";
import { pinnedWorkspace } from "./pinned-workspace.mts";
import { identityHarness, IDENTITY_NODE_ID, latestState, until, type IdentityHarness } from "./cairn-agent-id-harness.mts";

const workspace = await pinnedWorkspace();
after(() => workspace.dispose());
const REQUESTER = { ownerId: "identity-owner" };
const PASS_THROUGH: SpawnDirectoryResolver = { resolve: (_nodeId, path) => Promise.resolve({ absolutePath: path }) };
const FIRST_ID = "a0000000-0000-4000-8000-000000000001";

function spawnMessage(kind: "claude" | "codex", name: string, requestId = `spawn-${name}`): AgentSpawnMessage {
  return {
    type: "agent.spawn",
    requestId,
    nodeId: IDENTITY_NODE_ID,
    name,
    kind,
    workingDirectory: workspace.workingDirectory,
    parentAgentId: null,
  };
}

function handlerFor(harness: IdentityHarness, mintedIds: readonly string[]): SpawnHandler {
  const queue = [...mintedIds];
  return new SpawnHandler({ accountRefusalFor: () => undefined,
    machines: { isConnected: () => true },
    port: harness.port,
    directoryResolver: PASS_THROUGH,
    startTimeoutMs: 30_000,
    readinessTimeoutMs: 20_000,
    daemonCallTimeoutMs: 10_000,
    mintCairnAgentId: () => {
      const next = queue.shift();
      if (next === undefined) {
        throw new Error("the test minted more Cairn agent IDs than it planned");
      }
      return next;
    },
  });
}

type SpawnedMessage = Extract<
  ServerMessage,
  { type: "agent.spawned" }
>;

function spawned(message: ServerMessage): SpawnedMessage {
  assert.equal(message.type, "agent.spawned", JSON.stringify(message));
  if (message.type !== "agent.spawned") {
    throw new Error("expected agent.spawned");
  }
  return message;
}

function identityOf(state: AgentStateMessage | undefined): readonly unknown[] {
  return [state?.cairnAgentId, state?.cairnAgentIdStatus];
}

async function withHarness(run: (harness: IdentityHarness) => Promise<void>): Promise<void> {
  const harness = await identityHarness();
  try {
    await run(harness);
  } finally {
    await harness.stop();
  }
}

void test("a Claude spawn carries its new ID on agent.spawned, and on agent.state from detection", async () => {
  await withHarness(async (harness) => {
    const result = spawned(await handlerFor(harness, [FIRST_ID]).handleClientMessage(spawnMessage("claude", "lane-a"), REQUESTER));
    assert.deepEqual([result.cairnAgentId, result.cairnAgentIdStatus], [FIRST_ID, "recorded"]);
    await until(() => latestState(harness.states, result.paneId)?.cairnAgentIdStatus === "bound", "the bound state");
    assert.deepEqual(identityOf(latestState(harness.states, result.paneId)), [FIRST_ID, "bound"]);
  });
});

void test("a Codex spawn carries its ID on agent.spawned at once, reads unproven before its first turn, and binds after it", async () => {
  await withHarness(async (harness) => {
    const result = spawned(await handlerFor(harness, [FIRST_ID]).handleClientMessage(spawnMessage("codex", "lane-c"), REQUESTER));
    assert.deepEqual([result.cairnAgentId, result.cairnAgentIdStatus], [FIRST_ID, "recorded"]);
    assert.equal(harness.world.startArgs[0]?.[0], "resume");
    await until(() => latestState(harness.states, result.paneId) !== undefined, "the first state");
    assert.deepEqual(identityOf(latestState(harness.states, result.paneId)), [null, "unproven"]);
    harness.world.firstTurn(result.paneId);
    await until(() => latestState(harness.states, result.paneId)?.cairnAgentIdStatus === "bound", "the bound state");
    assert.deepEqual(identityOf(latestState(harness.states, result.paneId)), [FIRST_ID, "bound"]);
  });
});

void test("a rename keeps the ID, a lost name keeps the ID, and a restart rebinds it by the provider session", async () => {
  await withHarness(async (harness) => {
    const result = spawned(await handlerFor(harness, [FIRST_ID]).handleClientMessage(spawnMessage("claude", "lane-a"), REQUESTER));
    await until(() => latestState(harness.states, result.paneId)?.cairnAgentIdStatus === "bound", "the bound state");
    harness.world.rename(result.paneId, "lane-renamed");
    await until(() => latestState(harness.states, result.paneId)?.name === "lane-renamed", "the rename");
    assert.deepEqual(identityOf(latestState(harness.states, result.paneId)), [FIRST_ID, "bound"]);
    harness.world.rename(result.paneId, null);
    await until(() => latestState(harness.states, result.paneId)?.agentName === undefined, "the lost name");
    assert.deepEqual(identityOf(latestState(harness.states, result.paneId)), [FIRST_ID, "bound"]);
    harness.world.restart();
    await until(() => latestState(harness.states, result.paneId)?.agentId.startsWith("term-restarted") === true, "the restart");
    assert.deepEqual(identityOf(latestState(harness.states, result.paneId)), [FIRST_ID, "bound"]);
  });
});

for (const [label, kind, turnBeforeRetry] of [
  ["Claude", "claude", false],
  ["Codex before its first turn", "codex", false],
  ["Codex after its first turn", "codex", true],
] as const) {
  void test(`${label}: a lost reply, then a retry with a new request ID and the same Cairn ID, is refused and never launches twice`, async () => {
    await withHarness(async (harness) => {
      const firstPane = await harness.port.createPane(IDENTITY_NODE_ID, workspace.workingDirectory, REQUESTER);
      harness.world.startModes.push("lost-reply");
      const options = { name: "lane-r", kind, args: [], workingDirectory: workspace.workingDirectory, cairnAgentId: FIRST_ID };
      await assert.rejects(harness.port.startAgent(IDENTITY_NODE_ID, firstPane, { ...options, deadlineMs: performance.now() + 20_000 }, REQUESTER));
      if (turnBeforeRetry) {
        harness.world.firstTurn(firstPane.paneId);
        await until(() => latestState(harness.states, firstPane.paneId)?.cairnAgentIdStatus === "bound", "the bind before the retry");
      }
      const retryPane = await harness.port.createPane(IDENTITY_NODE_ID, workspace.workingDirectory, REQUESTER);
      await assert.rejects(
        harness.port.startAgent(IDENTITY_NODE_ID, retryPane, { ...options, deadlineMs: performance.now() + 20_000 }, REQUESTER),
        /id-already-recorded/u,
      );
      assert.equal(harness.world.startArgs.length, 1, "one launch");
      assert.equal(harness.threadOpens.length, kind === "codex" ? 1 : 0, "at most one thread");
      assert.equal((await harness.records()).length, 1, "one record");
      if (!turnBeforeRetry && kind === "codex") {
        harness.world.firstTurn(firstPane.paneId);
      } else {
        harness.world.publish();
      }
      await until(() => latestState(harness.states, firstPane.paneId)?.cairnAgentIdStatus === "bound", "the original agent's bind");
      assert.equal(latestState(harness.states, firstPane.paneId)?.cairnAgentId, FIRST_ID);
    });
  });
}
