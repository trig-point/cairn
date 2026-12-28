import assert from "node:assert/strict";
import test from "node:test";
import type { AgentSpawnMessage } from "@cairn/contract";
import { GEMINI_UNCONFIRMED_FAILURE } from "../src/spawn/start-refusal-codes.ts";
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

void test("a sent Gemini start that outlives its deadline reads as unconfirmed", async () => {
  for (const [kind, sent, line] of [["gemini", true, /^Gemini start is unconfirmed/u], ["gemini", false, /timed out within/u],
    ["claude", true, /timed out within/u],
    ["muse", true, /^Muse start is unconfirmed/u]] as const) {
    let now = 0;
    let expire: () => void = () => undefined;
    const port = new RecordingPort(undefined);
    port.startAgent = (_nodeId, _pane, options) => {
      if (sent) options.onSent?.("request-1");
      queueMicrotask(() => { now = 2_000; expire(); });
      return new Promise<never>(() => {});
    };
    const handler = new SpawnHandler({ accountRefusalFor: () => undefined, machines: connectedMachines, port,
      directoryResolver: { resolve: () => Promise.resolve({ absolutePath: RESOLVED_DIRECTORY }) },
      startTimeoutMs: 1_000, readinessTimeoutMs: 1_000, daemonCallTimeoutMs: 1_000, agentArgs: [],
      allowedKinds: [kind],
      clock: () => now, timer: (callback) => { expire = callback; return () => undefined; } });
    const response = await handler.handleClientMessage({ ...SPAWN_MESSAGE, kind }, { ownerId: "spawn-owner", profile: null, profileException: kind === "muse" ? "muse" : "gemini" });
    assert.match(response?.type === "error" ? response.message : String(response?.type), line, `${kind} ${String(sent)}`);
    assert.equal(response?.type === "error" ? response.daemonCode : undefined,
      (kind === "gemini" || kind === "muse") && sent ? GEMINI_UNCONFIRMED_FAILURE : undefined, `${kind} ${String(sent)}`);
  }
});
