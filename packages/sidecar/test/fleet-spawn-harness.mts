import { Deadline, type DaemonRequestOptions } from "@cairn/herdr-client";
import { MANAGED_CODEX_VERSION } from "@cairn/contract/fleet";
import { answerCodexVersionProbe, answerWindowsCodexVersionProbe } from "../../../test-support/codex-version-probe.mts";
import { FleetConnector } from "@cairn/connector";
import type {
  DaemonFeedSource,
  FeedEventListener,
  FeedSourceLifecycle,
  RawAgentSnapshot,
  UplinkActionName,
} from "@cairn/contract/fleet";
import {
  MachineAuthorityRegistry,
  type AuthorityDispatcherPort,
  type DispatchedSettlement,
} from "../src/connector-uplink/machine-authority.ts";
import { ConnectorUplinkServer } from "../src/connector-uplink/server.ts";
import { StaticMachineRegistry } from "../src/connector-uplink/registry.ts";
import { FeedConsumer } from "../src/feed/index.ts";
import type {
  FeedSubscription,
  RawRecordObservation,
  RawRecordObserver,
  RawRecordSource,
} from "../src/feed/index.ts";
import { RemoteSpawnPort, type RemoteSpawnDiagnostic } from "../src/spawn/remote-port.ts";
import type { SpawnClock, SpawnTimer } from "../src/spawn/index.ts";
import { memoryUplink } from "./connector-uplink-memory-transport.mts";

export const SPAWN_NODE_ID = "node-remote";
export const SPAWN_REQUESTER = { ownerId: "spawn-owner" };
export const SPAWN_CAPABILITIES = [
  "workspace.create",
  "agent.start",
  "pane.readiness",
  "pane.occupancy",
  "pane.close",
] as const satisfies readonly UplinkActionName[];

type ScriptedOutcome =
  | Readonly<{ outcome: "ok"; result: unknown }>
  | Readonly<{ outcome: "refused" | "unsupported"; reason: unknown; cause?: string }>
  | Readonly<{ outcome: "unknown"; cause?: string }>;

class SpawnRecordSource implements RawRecordSource {
  private readonly retained: RawRecordObservation[] = [];
  private readonly observers = new Set<RawRecordObserver>();

  public observeRawRecords(_nodeId: string, observer: RawRecordObserver): FeedSubscription {
    this.observers.add(observer);
    for (const observation of this.retained) {
      observer(observation);
    }
    return () => this.observers.delete(observer);
  }

  public retain(observation: RawRecordObservation): void {
    this.retained.push(observation);
  }

  public emit(observation: RawRecordObservation): void {
    this.retained.splice(0, this.retained.length, observation);
    for (const observer of [...this.observers]) {
      observer(observation);
    }
  }

  public observerCount(): number {
    return this.observers.size;
  }
}

export class SpawnDispatcher implements AuthorityDispatcherPort {
  private requestNumber = 0;
  private readonly scripts = new Map<UplinkActionName, ScriptedOutcome[]>();
  public readonly actions: UplinkActionName[] = [];
  public readonly payloads: unknown[] = [];
  public readonly dispatchOptions: Array<Readonly<{ mutation: boolean }>> = [];
  public readonly deadlines: Deadline[] = [];
  public onDispatch: ((action: UplinkActionName) => void) | undefined;
  /** As the connector: a call that asks for more time than this is refused unread. */
  public budgetCeilingMs: number | undefined;
  private readonly pausedActions = new Set<UplinkActionName>();
  private readonly heldSettlements = new Map<UplinkActionName, Array<() => void>>();
  private readonly budgetedActions = new Set<UplinkActionName>();

  public queue(action: UplinkActionName, outcome: ScriptedOutcome): void {
    const queued = this.scripts.get(action) ?? [];
    queued.push(outcome);
    this.scripts.set(action, queued);
  }

  public pause(action: UplinkActionName): void {
    this.pausedActions.add(action);
  }

  /** A held reply of this action settles as the connector's budget-expired refusal once its deadline has passed. */
  public enforceBudget(action: UplinkActionName): void {
    this.budgetedActions.add(action);
  }

  public resume(action: UplinkActionName): void {
    this.pausedActions.delete(action);
    for (const settle of this.heldSettlements.get(action)?.splice(0) ?? []) {
      settle();
    }
  }

  public dispatch<TAction extends UplinkActionName>(
    _nodeId: string,
    action: TAction,
    payload: never,
    options: Readonly<{
      deadline: Deadline;
      fence: number;
      daemonGeneration: number;
      mutation: boolean;
      onSent?: (requestId: string) => void;
    }>,
  ): Promise<DispatchedSettlement<TAction>> {
    void options;
    this.requestNumber += 1;
    this.actions.push(action);
    this.payloads.push(payload);
    this.dispatchOptions.push({ mutation: options.mutation });
    this.deadlines.push(options.deadline);
    this.onDispatch?.(action);
    const scripted = this.budgetCeilingMs !== undefined && options.deadline.remainingMs() > this.budgetCeilingMs
      ? { outcome: "refused" as const, reason: { code: "budget-too-large" } }
      : this.scripts.get(action)?.shift() ?? defaultOutcome(action);
    const common = {
      requestId: `spawn-request-${this.requestNumber}`,
      action,
      cause: "reply",
    };
    if (!("cause" in scripted) || scripted.cause === undefined || scripted.outcome === "unknown") options.onSent?.(common.requestId);
    const settlement = scripted.outcome === "ok"
      ? { ...common, outcome: "ok" as const, result: scripted.result }
      : scripted.outcome === "unknown"
        ? { ...common, outcome: "unknown" as const, cause: scripted.cause ?? common.cause }
        : { ...common, outcome: scripted.outcome, cause: scripted.cause ?? common.cause, reason: scripted.reason };
    if (!this.pausedActions.has(action)) {
      return Promise.resolve(settlement) as Promise<DispatchedSettlement<TAction>>;
    }
    return new Promise<DispatchedSettlement<TAction>>((resolve) => {
      const held = this.heldSettlements.get(action) ?? [];
      held.push(() => {
        const expired = this.budgetedActions.has(action) && options.deadline.expired();
        const settled = expired
          ? { ...common, outcome: "refused" as const, reason: { code: "budget-expired" } }
          : settlement;
        resolve(settled as DispatchedSettlement<TAction>);
      });
      this.heldSettlements.set(action, held);
    });
  }

  public resolveMutations(): void {}
  public unresolvedMutations(): readonly [] {
    return [];
  }
}

export type SpawnHarness = Readonly<{
  nodeId: string;
  authority: MachineAuthorityRegistry;
  dispatcher: SpawnDispatcher;
  records: SpawnRecordSource;
  port: RemoteSpawnPort;
  diagnostics: RemoteSpawnDiagnostic[];
  capabilities: Set<UplinkActionName>;
  /** What the leg offered, which a pending fence raise does not hide. */
  offered: Set<UplinkActionName>;
  feedGeneration: { value: number | undefined };
  currentLeg(): object;
  admitNode(nodeId: string, remoteGeneration?: number): void;
  replaceLeg(remoteGeneration?: number): void;
  observation(overrides?: Partial<RawAgentSnapshot>, occurrenceId?: string): RawRecordObservation;
}>;

function geminiRouteOption(geminiRouteFor: ConstructorParameters<typeof RemoteSpawnPort>[0]["geminiRouteFor"]) {
  return geminiRouteFor === undefined ? {} : { geminiRouteFor };
}

export function spawnHarness(
  nodeId = SPAWN_NODE_ID,
  options: Readonly<{
    callDeadlineMs?: number;
    createdEntryLifetimeMs?: number;
    clock?: SpawnClock;
    timer?: SpawnTimer;
    useDefaultMarker?: boolean;
    readSpawnProfile?: NonNullable<ConstructorParameters<typeof RemoteSpawnPort>[0]["readSpawnProfile"]>;
    protocolFor?: (nodeId: string) => number | undefined;
    launchTracking?: ConstructorParameters<typeof RemoteSpawnPort>[0]["launchTracking"];
    managedRouteFor?: NonNullable<ConstructorParameters<typeof RemoteSpawnPort>[0]["managedRouteFor"]>;
    geminiRouteFor?: NonNullable<ConstructorParameters<typeof RemoteSpawnPort>[0]["geminiRouteFor"]>;
    managedStartRefusal?: NonNullable<ConstructorParameters<typeof MachineAuthorityRegistry>[0]["managedStartRefusal"]>;
    onStartReply?: NonNullable<ConstructorParameters<typeof MachineAuthorityRegistry>[0]["onStartReply"]>;
    /** Derives both capability lists from `offered`, with the fence hiding mutations as the uplink server does. */
    fenceFiltersCapabilities?: boolean;
  }> = {},
): SpawnHarness {
  const dispatcher = new SpawnDispatcher();
  const authority = new MachineAuthorityRegistry({
    dispatcher,
    sendOnControlLeg: () => true,
    ...(options.managedStartRefusal === undefined ? {} : { managedStartRefusal: options.managedStartRefusal }),
    onStartReply: options.onStartReply,
  });
  let leg: object = {};
  const acknowledge = (remoteGeneration = 1): void => {
    authority.fenceAcknowledged(nodeId, leg, {
      type: "connector.fence.ack",
      fence: authority.inspect(nodeId).fence,
      legId: "spawn-leg",
      daemonGeneration: remoteGeneration,
    });
  };
  authority.controlAdmitted(nodeId, leg);
  acknowledge();
  const records = new SpawnRecordSource();
  const diagnostics: RemoteSpawnDiagnostic[] = [];
  const capabilities = new Set<UplinkActionName>(SPAWN_CAPABILITIES);
  const offered = new Set<UplinkActionName>(SPAWN_CAPABILITIES);
  const feedGeneration = { value: 1 as number | undefined };
  const port = new RemoteSpawnPort({
    authority,
    records,
    capabilitiesFor: options.fenceFiltersCapabilities === true
      ? () => authority.availableCapabilities(nodeId, [...offered])
      : () => [...capabilities],
    offeredCapabilitiesFor: () => [...offered],
    ...(options.protocolFor === undefined ? {} : { protocolFor: options.protocolFor }),
    ...(options.launchTracking === undefined ? {} : { launchTracking: options.launchTracking }),
    ...(options.managedRouteFor === undefined ? {} : { managedRouteFor: options.managedRouteFor }),
    ...geminiRouteOption(options.geminiRouteFor),
    ...(options.readSpawnProfile === undefined ? {} : { readSpawnProfile: options.readSpawnProfile }),
    feedGenerationFor: () => feedGeneration.value,
    callDeadlineMs: options.callDeadlineMs ?? 5_000,
    createdEntryLifetimeMs: options.createdEntryLifetimeMs ?? 5_000,
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    timer: options.timer ?? realTimer,
    ...(options.useDefaultMarker === true
      ? {}
      : { markerFactory: () => "cairn-spawn test-marker" }),
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
  });
  return {
    nodeId,
    authority,
    dispatcher,
    records,
    port,
    diagnostics,
    capabilities,
    offered,
    feedGeneration,
    currentLeg: () => leg,
    admitNode: (admittedNodeId, remoteGeneration = 1) => {
      const admittedLeg = {};
      authority.controlAdmitted(admittedNodeId, admittedLeg);
      authority.fenceAcknowledged(admittedNodeId, admittedLeg, {
        type: "connector.fence.ack",
        fence: authority.inspect(admittedNodeId).fence,
        legId: "spawn-leg",
        daemonGeneration: remoteGeneration,
      });
    },
    replaceLeg: (remoteGeneration = 1) => {
      leg = {};
      authority.controlAdmitted(nodeId, leg);
      acknowledge(remoteGeneration);
    },
    observation: (overrides = {}, occurrenceId = "occurrence-new") => ({
      generation: feedGeneration.value,
      occurrenceId,
      record: {
        terminal_id: "terminal-1",
        agent_status: "idle",
        agent: "codex",
        interactive_ready: true,
        name: "agent-one",
        pane_id: "pane-1",
        workspace_id: "workspace-1",
        ...overrides,
      },
    }),
  };
}

function defaultOutcome(action: UplinkActionName): ScriptedOutcome {
  switch (action) {
    case "workspace.create":
      return {
        outcome: "ok",
        result: { workspaceId: "workspace-1", paneId: "pane-1", terminalId: "terminal-1" },
      };
    case "agent.start":
      return { outcome: "ok", result: { agentId: "terminal-1", sessionId: null, paneId: "pane-1" } };
    case "pane.readiness":
      return { outcome: "ok", result: { ready: true } };
    case "pane.occupancy":
      return { outcome: "ok", result: { status: "empty" } };
    case "pane.close":
      return { outcome: "ok", result: { accepted: true } };
    default:
      return { outcome: "refused", reason: { code: "unsupported-action" } };
  }
}

const REAL_SECRET = "node-remote-secret-value-here";

class RealSpawnFeedSource implements DaemonFeedSource {
  public readonly nodeId = SPAWN_NODE_ID;
  public onOpen: (() => void) | undefined;
  private listener: FeedEventListener | undefined;

  public subscribe(listener: FeedEventListener, lifecycle: FeedSourceLifecycle): () => void {
    this.listener = listener;
    this.onOpen?.();
    lifecycle.open(1);
    return () => {
      this.listener = undefined;
    };
  }

  public emitStarted(): void {
    this.listener?.({
      event: "agent.list",
      agents: [{
        terminal_id: "terminal-1",
        agent: "claude",
        agent_status: "working",
        interactive_ready: true,
        agent_session: null,
        name: "agent-one",
        pane_id: "pane-1",
        workspace_id: "workspace-1",
      }],
    });
  }
}

class RealSpawnDaemonClient {
  public readonly methods: string[] = [];
  public generation: number | undefined;
  public onStart: (() => void) | undefined;
  public startBudgetMs: number | undefined;

  public setFeedGeneration(generation: number | undefined): void {
    this.generation = generation;
  }

  public request(
    _nodeId: string,
    method: string,
    params: Readonly<Record<string, unknown>>,
    _expectedResultType: string,
    options?: DaemonRequestOptions,
  ): Promise<Readonly<Record<string, unknown>>> {
    const verdict = options?.admission?.admit();
    if (verdict !== undefined && verdict.kind !== "ok") {
      return Promise.reject(new Error(`daemon admission refused ${verdict.kind}`));
    }
    options?.onAdmitted?.(this.generation ?? 0);
    this.methods.push(method);
    switch (method) {
      case "workspace.create":
        return Promise.resolve({
          workspace: { workspace_id: "workspace-1" },
          root_pane: { pane_id: "pane-1", terminal_id: "terminal-1" },
        });
      case "pane.process_info":
        return Promise.resolve({
          process_info: {
            shell_pid: 42,
            foreground_process_group_id: 42,
            foreground_processes: [{ pid: 42, name: process.platform === "win32" ? "cmd.exe" : "zsh" }],
          },
        });
      case "agent.start":
        this.startBudgetMs = options?.deadline?.remainingMs();
        this.onStart?.();
        return Promise.resolve({
          agent: {
            terminal_id: "terminal-1",
            pane_id: "pane-1",
            workspace_id: "workspace-1",
          },
        });
      case "pane.close":
        return Promise.resolve({ type: "ok" });
      case "pane.get":
        return Promise.resolve({ type: "pane_info", pane: { pane_id: "pane-1", terminal_id: "terminal-1" } });
      case "pane.send_input":
        if ((process.platform === "win32" ? answerWindowsCodexVersionProbe : answerCodexVersionProbe)(params.text, MANAGED_CODEX_VERSION)) return Promise.resolve({ type: "ok" });
        return Promise.reject(new Error("unexpected pane input"));
      default:
        return Promise.reject(new Error(`unexpected real spawn daemon method ${method}`));
    }
  }
}

export type RealFleetSpawnHarness = Readonly<{
  port: RemoteSpawnPort;
  daemon: RealSpawnDaemonClient;
  feed: RealSpawnFeedSource;
  rosterWrites: unknown[];
  stop(): Promise<void>;
}>;

export async function realFleetSpawnHarness(
  options: Readonly<{ maxActionBudgetMilliseconds?: number }> = {},
): Promise<RealFleetSpawnHarness> {
  const diagnostics: string[] = [];
  const uplink = memoryUplink((secret) => secret === REAL_SECRET ? SPAWN_NODE_ID : undefined);
  const server = await ConnectorUplinkServer.start({
    bindHost: "127.0.0.1",
    port: 0,
    verifier: new StaticMachineRegistry([{ nodeId: SPAWN_NODE_ID, secret: REAL_SECRET }]),
    helloTimeoutMs: 5_000,
    transportFactory: uplink.transportFactory,
    onDiagnostic: (message) => diagnostics.push(`server:${message}`),
  });
  const authority = new MachineAuthorityRegistry({
    dispatcher: server.actionDispatcher,
    sendOnControlLeg: (nodeId, frame) => server.sendOnControlLeg(nodeId, frame),
  });
  server.useAuthority(authority);

  const feed = new RealSpawnFeedSource();
  const daemon = new RealSpawnDaemonClient();
  const rosterWrites: unknown[] = [];
  const connector = new FleetConnector({
    agentCliPresence: () => ({ claude: "present", codex: "present", muse: "present" }),
    uplinkUrl: "memory://uplink/connector",
    credential: { nodeId: SPAWN_NODE_ID, secret: REAL_SECRET },
    daemon: {
      clientSocketPath: "/unused",
      protocolVersion: 20,
      forkCommit: "8504e5cf",
      helloTimeoutMs: 1_000,
      maxFrameBytes: 4_194_304,
    },
    session: {
      defaultGeometry: { width: 120, height: 40 },
      maxPendingFrames: 8,
      maxPendingBytes: 65_536,
      reobserveBudget: 4,
      reobserveWindowMs: 60_000,
      baselineTimeoutMs: 1_000,
    },
    feedSource: feed,
    daemonClient: daemon,
    reconnectInitialDelayMs: 5,
    reconnectMaxDelayMs: 5,
    ...(options.maxActionBudgetMilliseconds === undefined
      ? {}
      : { maxActionBudgetMilliseconds: options.maxActionBudgetMilliseconds }),
    socketFactory: uplink.connectorSocketFactory,
    onDiagnostic: (message) => diagnostics.push(`connector:${message}`),
    rosterMutation: {
      setParent: (entry) => {
        rosterWrites.push(entry);
        return Promise.resolve();
      },
      clearParent: (entry) => {
        rosterWrites.push(entry);
        return Promise.resolve();
      },
      forgetAgent: () => Promise.resolve(false),
    },
  });
  const records = new FeedConsumer([server.feedSourceFor(SPAWN_NODE_ID)], {
    heartbeatSilenceMs: 5_000,
  });
  feed.onOpen = () => connector.daemonGenerationChanged(1);
  connector.start();
  try {
    await waitForRealHarness(
      () => SPAWN_CAPABILITIES.every((action) => server.actionCapabilitiesFor(SPAWN_NODE_ID).includes(action))
        && server.feedGenerationFor(SPAWN_NODE_ID) !== undefined
        && authority.inspect(SPAWN_NODE_ID).acknowledgedFence
          === authority.inspect(SPAWN_NODE_ID).fence,
      "the real connector capabilities, feed generation, and fence acknowledgement",
    );
  } catch (error: unknown) {
    const authorityState = authority.inspect(SPAWN_NODE_ID);
    const daemonGeneration = daemon.generation;
    await connector.stop();
    records.close();
    await server.close();
    throw new Error(
      `${String(error)}; authority=${JSON.stringify(authorityState)}; daemonGeneration=${String(daemonGeneration)}; diagnostics=${JSON.stringify(diagnostics)}`,
    );
  }
  const port = new RemoteSpawnPort({
    authority,
    records,
    capabilitiesFor: (nodeId) => server.actionCapabilitiesFor(nodeId),
    protocolFor: (nodeId) => server.controlProtocolFor(nodeId),
    feedGenerationFor: (nodeId) => server.feedGenerationFor(nodeId),
    callDeadlineMs: 5_000,
    createdEntryLifetimeMs: 5_000,
    timer: realTimer,
    markerFactory: () => "cairn-spawn real-harness-marker",
  });
  return {
    port,
    daemon,
    feed,
    rosterWrites,
    stop: async () => {
      await connector.stop();
      records.close();
      await server.close();
    },
  };
}

async function waitForRealHarness(
  condition: () => boolean,
  description: string,
): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    if (condition()) {
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${description}`);
}

function realTimer(callback: () => void, delayMs: number): () => void {
  const timeout = setTimeout(callback, delayMs);
  return () => clearTimeout(timeout);
}

/** A clock and timer the test steps by hand; stepping fires every timer that has come due. */
export function steppedTimers() {
  let now = 0;
  const timers = new Map<() => void, number>();
  return {
    clock: () => now,
    timer: (callback: () => void, delayMs: number) => {
      timers.set(callback, now + delayMs);
      return () => { timers.delete(callback); };
    },
    armed: () => timers.size,
    stepTo(milliseconds: number): void {
      now = milliseconds;
      for (const [callback, due] of [...timers]) {
        if (due > now) continue;
        timers.delete(callback);
        callback();
      }
    },
  };
}

/** Raises the fence the way a credential rotation does once agent.start is sent, and holds its acknowledgement. */
export function withheldFenceOnStart(harness: SpawnHarness) {
  harness.dispatcher.onDispatch = (action) => {
    if (action === "agent.start") harness.authority.credentialGenerationChanged([harness.nodeId]);
  };
  const waiting = Promise.withResolvers<void>();
  const wait = harness.authority.waitForCurrentFenceAcknowledgement.bind(harness.authority);
  harness.authority.waitForCurrentFenceAcknowledgement = (nodeId) => {
    if (harness.authority.controlReadiness(nodeId).acknowledgedFence === undefined) waiting.resolve();
    return wait(nodeId);
  };
  return {
    waiting: waiting.promise,
    acknowledge: () => acknowledgeFence(harness),
  };
}

export function acknowledgeFence(harness: SpawnHarness): void {
  harness.authority.fenceAcknowledged(harness.nodeId, harness.currentLeg(), {
    type: "connector.fence.ack",
    fence: harness.authority.inspect(harness.nodeId).fence,
    legId: "spawn-leg",
    daemonGeneration: 1,
  });
}
