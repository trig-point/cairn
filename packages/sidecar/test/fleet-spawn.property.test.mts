import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import type { CreatedPane, SpawnRequester } from "../src/spawn/index.ts";
import { spawnHarness, type SpawnHarness } from "./fleet-spawn-harness.mts";

type ModelEntry = {
  readonly pane: CreatedPane;
  readonly requester: SpawnRequester;
  live: boolean;
};

type NodeModel = {
  readonly harness: SpawnHarness;
  readonly entries: ModelEntry[];
};

const commandArbitrary = fc.record({
  nodeIndex: fc.integer({ min: 0, max: 1 }),
  spawnIndex: fc.integer({ min: 0, max: 1 }),
  action: fc.constantFrom("read", "foreign-read", "invalidate", "recreate", "start", "close"),
});

type ModelCommand = Readonly<{
  nodeIndex: number;
  spawnIndex: number;
  action: "read" | "foreign-read" | "invalidate" | "recreate" | "start" | "close";
}>;

void test("remote ownership model: only current creator tokens dispatch across nodes, reuse, invalidation, and settlement", async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(commandArbitrary, { minLength: 1, maxLength: 40 }),
    async (commands) => {
      const nodes = await Promise.all(["node-model-a", "node-model-b"].map(buildNodeModel));
      for (const command of commands) {
        await applyModelCommand(nodes, command);
      }
    },
  ), { numRuns: 100 });
});

async function applyModelCommand(nodes: readonly NodeModel[], command: ModelCommand): Promise<void> {
  const node = nodes[command.nodeIndex];
  assert.ok(node);
  const selected = latestEntry(node.entries, command.spawnIndex);
  assert.ok(selected);
  const beforeDispatches = node.harness.dispatcher.actions.length;
  if (command.action === "invalidate") {
    node.harness.replaceLeg();
    for (const entry of node.entries) {
      entry.live = false;
    }
  } else if (command.action === "recreate") {
    if (!selected.live) {
      node.harness.dispatcher.queue("workspace.create", {
        outcome: "ok",
        result: workspaceResult(command.spawnIndex, node.entries.length),
      });
      const pane = await node.harness.port.createPane(
        node.harness.nodeId,
        "/repo",
        selected.requester,
      );
      node.entries.push({ pane, requester: selected.requester, live: true });
      assert.equal(node.harness.dispatcher.actions.length, beforeDispatches + 1);
    }
  } else if (command.action === "foreign-read") {
    const foreignRequester = requesterFor(command.spawnIndex === 0 ? 1 : 0);
    await assert.rejects(node.harness.port.isPaneReady(
      node.harness.nodeId,
      selected.pane,
      foreignRequester,
    ));
    assert.equal(node.harness.dispatcher.actions.length, beforeDispatches);
  } else if (command.action === "read") {
    if (selected.live) {
      assert.deepEqual(await node.harness.port.isPaneReady(
        node.harness.nodeId,
        selected.pane,
        selected.requester,
      ), { kind: "ready" });
      assert.equal(node.harness.dispatcher.actions.length, beforeDispatches + 1);
    } else {
      await assert.rejects(node.harness.port.isPaneReady(
        node.harness.nodeId,
        selected.pane,
        selected.requester,
      ));
      assert.equal(node.harness.dispatcher.actions.length, beforeDispatches);
    }
  } else if (command.action === "start") {
    const startOptions = {
      name: "agent-one",
      kind: "codex" as const,
      args: [],
      deadlineMs: performance.now() + 5_000,
    };
    if (selected.live) {
      node.harness.dispatcher.queue("agent.start", {
        outcome: "ok",
        result: {
          agentId: selected.pane.terminalId,
          sessionId: null,
          paneId: selected.pane.paneId,
        },
      });
      node.harness.dispatcher.onDispatch = (action) => {
        if (action === "agent.start") {
          node.harness.records.emit(node.harness.observation({
            terminal_id: selected.pane.terminalId,
            pane_id: selected.pane.paneId,
          }, `occurrence-${selected.pane.ownership}`));
        }
      };
      await node.harness.port.startAgent(
        node.harness.nodeId,
        selected.pane,
        startOptions,
        selected.requester,
      );
      selected.live = false;
      assert.equal(node.harness.dispatcher.actions.length, beforeDispatches + 1);
    } else {
      await assert.rejects(node.harness.port.startAgent(
        node.harness.nodeId,
        selected.pane,
        startOptions,
        selected.requester,
      ));
      assert.equal(node.harness.dispatcher.actions.length, beforeDispatches);
    }
  } else if (selected.live) {
    await node.harness.port.closePane(
      node.harness.nodeId,
      selected.pane,
      selected.requester,
    );
    selected.live = false;
    assert.equal(node.harness.dispatcher.actions.length, beforeDispatches + 1);
  } else {
    await assert.rejects(node.harness.port.closePane(
      node.harness.nodeId,
      selected.pane,
      selected.requester,
    ));
    assert.equal(node.harness.dispatcher.actions.length, beforeDispatches);
  }
  assert.equal(liveCountForPane(node.entries, selected.pane.paneId) <= 1, true);
  assert.ok(node.entries.filter((entry) => entry.live).length <= 256);
  assert.ok(node.harness.port.trackedCount() <= 256);
}

async function buildNodeModel(nodeId: string): Promise<NodeModel> {
  const harness = spawnHarness(nodeId);
  const entries: ModelEntry[] = [];
  for (let spawnIndex = 0; spawnIndex < 2; spawnIndex += 1) {
    harness.dispatcher.queue("workspace.create", {
      outcome: "ok",
      result: workspaceResult(spawnIndex),
    });
    const requester = requesterFor(spawnIndex);
    const pane = await harness.port.createPane(nodeId, "/repo", requester);
    entries.push({ pane, requester, live: true });
  }
  return { harness, entries };
}

function latestEntry(entries: readonly ModelEntry[], spawnIndex: number): ModelEntry | undefined {
  const ownerId = requesterFor(spawnIndex).ownerId;
  return [...entries].reverse().find((entry) => entry.requester.ownerId === ownerId);
}

function requesterFor(spawnIndex: number): SpawnRequester {
  return { ownerId: `spawn-${String(spawnIndex)}` };
}

function workspaceResult(spawnIndex: number, incarnation = 0): Readonly<{
  workspaceId: string;
  paneId: string;
  terminalId: string;
}> {
  return {
    workspaceId: `workspace-${String(spawnIndex)}-${String(incarnation)}`,
    paneId: `pane-${String(spawnIndex)}-${String(incarnation)}`,
    terminalId: `terminal-${String(spawnIndex)}-${String(incarnation)}`,
  };
}

function liveCountForPane(entries: readonly ModelEntry[], paneId: string): number {
  return entries.filter((entry) => entry.live && entry.pane.paneId === paneId).length;
}
