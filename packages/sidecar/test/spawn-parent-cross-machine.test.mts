import assert from "node:assert/strict";
import test from "node:test";

import {
  resolveSpawnParent,
  SpawnHandler,
  type DaemonSpawnPort,
  type SpawnParentRecord,
} from "../src/spawn/index.ts";

const MAC = "mac";
const JETLINER = "jetliner";

function orchestrator(nodeId: string, agentId: string, name: string): SpawnParentRecord {
  return { nodeId, agentId, name, parentAgentId: null, role: "orchestrator" };
}

const macOrchestrator = orchestrator(MAC, "term_1", "fable-cairn-orch");

function refusingPort(onCall: () => void): DaemonSpawnPort {
  return {
    createPane: () => {
      onCall();
      return Promise.reject(new Error("createPane must not run"));
    },
    isPaneReady: () => Promise.resolve({ kind: "waiting" }),
    getPaneOccupancy: () => Promise.resolve({ status: "unknown" }),
    startAgent: () => {
      onCall();
      return Promise.reject(new Error("startAgent must not run"));
    },
    closePane: () => Promise.resolve(),
  };
}

void test("B.1 row 4: equal terminal ids on two machines select the one on the named node", () => {
  const jetlinerOrchestrator = orchestrator(JETLINER, "term_1", "jetliner-orch");

  assert.deepEqual(
    resolveSpawnParent([macOrchestrator, jetlinerOrchestrator], JETLINER, "term_1"),
    {
      kind: "grouped",
      parentName: "jetliner-orch",
      parentAgentId: "term_1",
      parentNode: JETLINER,
    },
  );
});

void test("B.1 row 1 through the handler: the spawn carries the parent's machine and name", async () => {
  const started: Array<Readonly<{ parentName?: string; parentNode?: string }>> = [];
  const handler = new SpawnHandler({ accountRefusalFor: () => undefined,
    machines: { isConnected: () => true },
    port: {
      createPane: () => Promise.resolve({
        paneId: "pane-child",
        terminalId: "term_child",
        workspaceId: "workspace-child",
        ownership: "ownership-child",
      }),
      isPaneReady: () => Promise.resolve({ kind: "ready" }),
      getPaneOccupancy: () => Promise.resolve({ status: "occupied" }),
      startAgent: (_nodeId, _pane, options) => {
        started.push({
          ...(options.parentName === undefined ? {} : { parentName: options.parentName }),
          ...(options.parentNode === undefined ? {} : { parentNode: options.parentNode }),
        });
        return Promise.resolve({
          agentId: "term_child",
          startedState: "interactive_ready",
          sessionId: null,
          paneId: "pane-child",
          occurrenceId: "occurrence-child",
          groupingStatus: "grouped",
        });
      },
      closePane: () => Promise.resolve(),
    },
    directoryResolver: { resolve: (_nodeId, path) => Promise.resolve({ absolutePath: path }) },
    startTimeoutMs: 1_000,
    readinessTimeoutMs: 500,
    daemonCallTimeoutMs: 500,
    parentRoster: () => [macOrchestrator],
    supportsQualifiedGrouping: () => true,
  });

  const response = await handler.handleClientMessage({
    type: "agent.spawn",
    requestId: "cross-machine-spawn",
    nodeId: JETLINER,
    name: "cairn-web-lane",
    kind: "codex",
    workingDirectory: "/repo",
    parentAgentId: "term_1",
    parentNodeId: MAC,
  });

  assert.deepEqual(started, [{ parentName: "fable-cairn-orch", parentNode: MAC }]);
  assert.equal(response.type, "agent.spawned");
  assert.deepEqual(
    response.type === "agent.spawned" ? response.parentRef : undefined,
    { kind: "name", node: MAC, value: "fable-cairn-orch" },
  );
});

void test("B.1 row 5: a target connector without qualified grouping is refused before any action", async () => {
  let portCalls = 0;
  const handler = new SpawnHandler({ accountRefusalFor: () => undefined,
    machines: { isConnected: () => true },
    port: refusingPort(() => {
      portCalls += 1;
    }),
    directoryResolver: { resolve: (_nodeId, path) => Promise.resolve({ absolutePath: path }) },
    startTimeoutMs: 1_000,
    readinessTimeoutMs: 500,
    daemonCallTimeoutMs: 500,
    parentRoster: () => [macOrchestrator],
    supportsQualifiedGrouping: () => false,
  });

  const response = await handler.handleClientMessage({
    type: "agent.spawn",
    requestId: "ungrouped-connector",
    nodeId: JETLINER,
    name: "cairn-web-lane",
    kind: "codex",
    workingDirectory: "/repo",
    parentAgentId: "term_1",
    parentNodeId: MAC,
  });

  assert.equal(response.type, "error");
  assert.equal(
    response.type === "error" ? response.message : "",
    "machine jetliner runs a connector without cross-machine grouping; redeploy it",
  );
  assert.equal(portCalls, 0);
});
