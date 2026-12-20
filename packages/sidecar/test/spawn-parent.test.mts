import assert from "node:assert/strict";
import test from "node:test";

import {
  resolveSpawnParent,
  SpawnHandler,
  type DaemonSpawnPort,
  type SpawnParentRecord,
} from "../src/spawn/index.ts";

const orchestrator: SpawnParentRecord = {
  nodeId: "machine-a",
  agentId: "terminal-orch",
  name: "fable-cairn-orch",
  parentAgentId: null,
  role: "orchestrator",
};

void test("a live same-machine orchestrator resolves to its name", () => {
  assert.deepEqual(resolveSpawnParent(
    [orchestrator],
    "machine-a",
    "terminal-orch",
  ), {
    kind: "grouped",
    parentName: "fable-cairn-orch",
    parentAgentId: "terminal-orch",
    parentNode: "machine-a",
  });
});

void test("a lane parent flattens to the nearest director", () => {
  assert.deepEqual(resolveSpawnParent([
    { ...orchestrator, role: "director" },
    {
      nodeId: "machine-a",
      agentId: "terminal-lane",
      name: "first-lane",
      parentAgentId: "terminal-orch",
      parentRef: { kind: "name", node: "machine-a", name: "fable-cairn-orch" },
      role: "lane",
    },
  ], "machine-a", "terminal-lane"), {
    kind: "grouped",
    parentName: "fable-cairn-orch",
    parentAgentId: "terminal-orch",
    parentNode: "machine-a",
  });
});

void test("an unknown or cross-machine parent is refused before dispatch", () => {
  assert.equal(
    resolveSpawnParent([orchestrator], "machine-a", "missing").kind,
    "refused",
  );
  assert.equal(
    resolveSpawnParent([orchestrator], "machine-b", "terminal-orch").kind,
    "refused",
  );
});

void test("CAI-1877: the refusal reaches the browser as a typed parentAgentId failure with no pane", async () => {
  let createCalls = 0;
  const unusedPort: DaemonSpawnPort = {
    createPane: () => {
      createCalls += 1;
      return Promise.reject(new Error("createPane must not run"));
    },
    isPaneReady: () => Promise.resolve({ kind: "waiting" }),
    getPaneOccupancy: () => Promise.resolve({ status: "unknown" }),
    startAgent: () => Promise.reject(new Error("startAgent must not run")),
    closePane: () => Promise.resolve(),
  };
  const handler = new SpawnHandler({
    machines: { isConnected: () => true },
    port: unusedPort,
    directoryResolver: { resolve: (_nodeId, path) => Promise.resolve({ absolutePath: path }) },
    startTimeoutMs: 1_000,
    readinessTimeoutMs: 500,
    daemonCallTimeoutMs: 500,
    parentRoster: () => [{
      nodeId: "machine-a",
      agentId: "terminal-lane",
      name: "step2",
      parentAgentId: null,
      role: "lane",
    }],
  });

  const response = await handler.handleClientMessage({
    type: "agent.spawn",
    requestId: "unlinkable-parent",
    nodeId: "machine-a",
    name: "step2v2",
    kind: "codex",
    workingDirectory: "/repo",
    parentAgentId: "terminal-lane",
  });

  assert.equal(response.type, "error");
  assert.equal(response.type === "error" ? response.code : null, "validation-failed");
  assert.equal(response.type === "error" ? response.fieldPath : null, "parentAgentId");
  assert.match(
    response.type === "error" ? response.message : "",
    /is not an orchestrator and sits under none/u,
  );
  assert.equal(createCalls, 0);
});
