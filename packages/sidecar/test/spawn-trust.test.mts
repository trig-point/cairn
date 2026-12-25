import assert from "node:assert/strict";
import test from "node:test";
import type { AgentSpawnMessage } from "@cairn/contract";
import {
  SpawnHandler,
  type CreatedPane,
  type DaemonSpawnPort,
  type MachineDirectory,
  type PaneOccupancy,
  type StartAgentOptions,
  type StartedAgent,
} from "../src/spawn/index.ts";

const SPAWN_MESSAGE: AgentSpawnMessage = {
  type: "agent.spawn",
  requestId: "request-1847",
  nodeId: "machine-a",
  name: "named-agent",
  kind: "claude",
  workingDirectory: "spawn/fresh-project",
  parentAgentId: null,
};

const RESOLVED_DIRECTORY = "/srv/example/spawn/fresh-project";

class RecordingPort implements DaemonSpawnPort {
  public readonly startOptions: StartAgentOptions[] = [];
  readonly #trustSeeded: StartedAgent["trustSeeded"];

  readonly #route: StartedAgent["route"];

  public constructor(trustSeeded: StartedAgent["trustSeeded"], route?: StartedAgent["route"]) {
    this.#trustSeeded = trustSeeded;
    this.#route = route;
  }

  public createPane(): Promise<CreatedPane> {
    return Promise.resolve({
      paneId: "pane-a",
      terminalId: "terminal-a",
      ownership: "ownership-a",
      workspaceId: "workspace-a",
    });
  }

  public isPaneReady(): ReturnType<DaemonSpawnPort["isPaneReady"]> {
    return Promise.resolve({ kind: "ready" });
  }

  public getPaneOccupancy(): Promise<PaneOccupancy> {
    return Promise.resolve({ status: "empty" });
  }

  public startAgent(
    _nodeId: string,
    _pane: CreatedPane,
    options: StartAgentOptions,
  ): Promise<StartedAgent> {
    this.startOptions.push(options);
    return Promise.resolve({
      agentId: "terminal-a",
      startedState: "interactive_ready",
      sessionId: "session-a",
      paneId: "pane-a",
      occurrenceId: "occurrence-a",
      ...(this.#trustSeeded === undefined ? {} : { trustSeeded: this.#trustSeeded }),
      ...(this.#route === undefined ? {} : { route: this.#route }),
    });
  }

  public closePane(): Promise<void> {
    return Promise.resolve();
  }
}

const connectedMachines: MachineDirectory = { isConnected: () => true };

function handlerFor(port: DaemonSpawnPort): SpawnHandler {
  return new SpawnHandler({ accountRefusalFor: () => undefined,
    machines: connectedMachines,
    port,
    directoryResolver: { resolve: () => Promise.resolve({ absolutePath: RESOLVED_DIRECTORY }) },
    allowedKinds: ["claude"],
    startTimeoutMs: 1_000,
    readinessTimeoutMs: 1_000,
    daemonCallTimeoutMs: 1_000,
    agentArgs: [],
  });
}

void test("the resolved working directory travels to the machine that starts the agent", async () => {
  const port = new RecordingPort("seeded");

  const response = await handlerFor(port).handleClientMessage(SPAWN_MESSAGE);

  assert.equal(port.startOptions[0]?.workingDirectory, RESOLVED_DIRECTORY);
  assert.equal(response?.type, "agent.spawned");
  assert.equal(
    (response as Record<string, unknown>).trustSeeded,
    "seeded",
    "the browser learns the folder was trusted",
  );
});

void test("the route a lane started on travels back in the spawn reply", async () => {
  const response = await handlerFor(new RecordingPort(undefined, "gateway")).handleClientMessage(SPAWN_MESSAGE);

  assert.equal((response as Record<string, unknown>).route, "gateway");
});
