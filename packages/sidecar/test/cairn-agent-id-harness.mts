import { readdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { MANAGED_CODEX_VERSION } from "@cairn/contract/fleet";
import { answerCodexVersionProbe, answerWindowsCodexVersionProbe } from "../../../test-support/codex-version-probe.mts";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  HerdrDaemonClientError,
  HerdrDaemonResponseError,
  type DaemonRequestOptions,
} from "@cairn/herdr-client";
import {
  AgentIdentityCache,
  FleetConnector,
  AgentProcessReader,
  createPaneReaders,
  IdentityHintWriter,
  MuseSessions,
  deleteAgentIdentity,
  readAgentIdentities,
  recordAgentIdentity,
  recordSessionRotations,
  relaunchAgentIdentity,
  resolveAgentIdentitiesPath,
  rewriteIdentityHints,
  type AgentIdentityRecord,
  type ConnectorAgentIdentities,
} from "@cairn/connector";
import type { AgentStateMessage } from "@cairn/contract";
import type {
  DaemonFeedSource,
  FeedEventListener,
  FeedSourceLifecycle,
  RawAgentSnapshot,
  RawFeedEvent,
  UplinkActionName,
} from "@cairn/contract/fleet";
import { MachineAuthorityRegistry } from "../src/connector-uplink/machine-authority.ts";
import { ConnectorUplinkServer } from "../src/connector-uplink/server.ts";
import { StaticMachineRegistry } from "../src/connector-uplink/registry.ts";
import { FeedConsumer } from "../src/feed/index.ts";
import { RemoteSpawnPort } from "../src/spawn/remote-port.ts";
import { memoryUplink } from "./connector-uplink-memory-transport.mts";

export const IDENTITY_NODE_ID = "node-identity";
const SECRET = "node-identity-secret-value";
const CAPABILITIES = ["workspace.create", "agent.start", "pane.readiness", "pane.occupancy", "pane.close"] as const;

type Kind = "claude" | "codex" | "muse";
export type StartMode = "ok" | "busy" | "lost-reply";

const TEST_MUSE_LAUNCH = {
  flags: ["--base-url", "http://127.0.0.1:1/v1", "-c", "telemetry.enabled=false", "-c", "tui.feedback_enabled=false", "-c", "tui.welcome_shown=true"],
  serveArgs: ["serve", "-c", "endpoint_transport={\"base_url\":\"http://127.0.0.1:1/v1\",\"auth\":\"bearer\"}", "-c", "telemetry.enabled=false", "-c", "tui.feedback_enabled=false", "-c", "tui.welcome_shown=true"],
  env: { META_API_KEY: "cairn-gateway-placeholder", MUSE_NO_AUTO_UPDATE: "1", NO_PROXY: "localhost,127.0.0.1,::1", no_proxy: "localhost,127.0.0.1,::1" },
} as const;

type PaneState = {
  paneId: string;
  terminalId: string;
  agent: {
    kind: Kind;
    name: string | null;
    session: string | null;
    pendingThread: string | null;
    pid: number;
  } | undefined;
};

/** herdr for these tests: panes, launches that list what the launch args chose, and a feed. */
class IdentityWorld implements DaemonFeedSource {
  public readonly nodeId = IDENTITY_NODE_ID;
  public readonly panes = new Map<string, PaneState>();
  public readonly methods: string[] = [];
  public readonly startArgs: Array<readonly string[]> = [];
  public readonly startModes: StartMode[] = [];
  public generation: number | undefined;
  public onOpen: (() => void) | undefined;
  /** What a requested list does; tests stop here to act between a committed write and its reply. */
  public onRefresh: () => void = () => this.publish();
  public readonly roles = new Map<string, RawAgentSnapshot["role"]>();
  /** Each process's start time, as `ps` would read it; a pid absent here has gone. */
  public readonly startTimes = new Map<number, number>();
  /** Panes with an agent answer process info with an error; a bare shell still answers. */
  public agentProcessInfoFails = false;
  public agentProcessReads = 0;
  private pidCount = 4_000;
  private listener: FeedEventListener | undefined;
  private paneCount = 0;
  private terminalCount = 0;
  private readonly museRead: boolean;

  public constructor(museRead = false) {
    this.museRead = museRead;
  }

  public subscribe(listener: FeedEventListener, lifecycle: FeedSourceLifecycle): () => void {
    this.listener = listener;
    this.onOpen?.();
    lifecycle.open(1);
    return () => {
      this.listener = undefined;
    };
  }

  public setFeedGeneration(generation: number | undefined): void {
    this.generation = generation;
  }

  public agents(): RawAgentSnapshot[] {
    return [...this.panes.values()].flatMap((pane) => pane.agent === undefined ? [] : [{
      terminal_id: pane.terminalId,
      pane_id: pane.paneId,
      workspace_id: pane.paneId.split(":")[0] ?? "w",
      agent_status: "idle" as const,
      agent: pane.agent.kind,
      interactive_ready: true,
      name: pane.agent.name,
      ...(this.roles.has(pane.paneId) ? { role: this.roles.get(pane.paneId) } : {}),
      ...(pane.agent.session === null
        ? {}
        : { agent_session: { agent: pane.agent.kind, source: `herdr:${pane.agent.kind}`, kind: "id", value: pane.agent.session } }),
    }]);
  }

  /** One complete list, as the heartbeat or a detection would trigger. */
  public publish(): void {
    this.listener?.({ event: "agent.list", agents: this.agents() });
  }

  public refresh(): void {
    this.onRefresh();
  }

  public emit(event: RawFeedEvent): void {
    this.listener?.(event);
  }

  /** The Codex hook reports the launch's thread at its first turn. */
  public firstTurn(paneId: string): void {
    const agent = this.panes.get(paneId)?.agent;
    if (agent?.pendingThread !== null && agent !== undefined) {
      agent.session = agent.pendingThread;
      agent.pendingThread = null;
    }
    this.publish();
  }

  public rename(paneId: string, name: string | null): void {
    const agent = this.panes.get(paneId)?.agent;
    if (agent !== undefined) {
      agent.name = name;
    }
    this.publish();
  }

  /** The pane's agent exits without the pane closing, and another agent starts in the same terminal. */
  public replaceAgent(paneId: string, kind: Kind, session: string, name: string): void {
    const pane = this.panes.get(paneId);
    if (pane !== undefined) {
      pane.agent = { kind, name, session, pendingThread: null, pid: this.newProcess() };
    }
    this.publish();
  }

  /** A /clear: the same process carries on under a new session. */
  public clearSession(paneId: string, session: string): void {
    const agent = this.panes.get(paneId)?.agent;
    if (agent !== undefined) {
      agent.session = session;
    }
    this.publish();
  }

  /** The agent exits and a new process that happens to get the same pid takes its place. */
  public reusePid(paneId: string): void {
    const agent = this.panes.get(paneId)?.agent;
    if (agent !== undefined) {
      this.startTimes.set(agent.pid, (this.startTimes.get(agent.pid) ?? 0) + 60_000);
    }
    this.publish();
  }

  private newProcess(): number {
    this.pidCount += 1;
    this.startTimes.set(this.pidCount, 1_791_300_000_000 + this.pidCount * 1_000);
    return this.pidCount;
  }

  /** A hand-run resume of a listed conversation in a pane Cairn never launched. */
  public resumeElsewhere(kind: Kind, session: string): string {
    this.paneCount += 1;
    this.terminalCount += 1;
    const pane: PaneState = {
      paneId: `w${String(this.paneCount)}:p1`,
      terminalId: `term-${String(this.terminalCount)}`,
      agent: { kind, name: null, session, pendingThread: null, pid: this.newProcess() },
    };
    this.panes.set(pane.paneId, pane);
    this.publish();
    return pane.paneId;
  }

  /** The pane's agent exits and its shell stays. */
  public exitAgent(paneId: string): void {
    const pane = this.panes.get(paneId);
    if (pane !== undefined) {
      pane.agent = undefined;
    }
    this.publish();
  }

  /** A hand-run resume herdr already lists, which the sidecar's feed has not been sent yet. */
  public resumeUnpublished(kind: Kind, session: string): void {
    this.paneCount += 1;
    this.terminalCount += 1;
    const pane: PaneState = {
      paneId: `w${String(this.paneCount)}:p1`,
      terminalId: `term-${String(this.terminalCount)}`,
      agent: { kind, name: null, session, pendingThread: null, pid: this.newProcess() },
    };
    this.panes.set(pane.paneId, pane);
  }

  /** No process survives; each listed conversation resumes in a new terminal with its name lost. */
  public restart(): void {
    for (const pane of this.panes.values()) {
      this.terminalCount += 1;
      pane.terminalId = `term-restarted-${String(this.terminalCount)}`;
      if (pane.agent !== undefined) {
        pane.agent.name = null;
        if (pane.agent.session === null) {
          pane.agent = undefined;
        }
      }
    }
    this.publish();
  }

  public request(
    _nodeId: string,
    method: string,
    params: Readonly<Record<string, unknown>>,
    _expected: string,
    options?: DaemonRequestOptions,
  ): Promise<Readonly<Record<string, unknown>>> {
    const verdict = options?.admission?.admit();
    if (verdict !== undefined && verdict.kind !== "ok") {
      return Promise.reject(new HerdrDaemonClientError("admission-refused", verdict.kind));
    }
    options?.onAdmitted?.(this.generation ?? 0);
    this.methods.push(method);
    switch (method) {
      case "workspace.create": {
        this.paneCount += 1;
        this.terminalCount += 1;
        const pane: PaneState = {
          paneId: `w${String(this.paneCount)}:p1`,
          terminalId: `term-${String(this.terminalCount)}`,
          agent: undefined,
        };
        this.panes.set(pane.paneId, pane);
        return Promise.resolve({
          workspace: { workspace_id: `w${String(this.paneCount)}` },
          root_pane: { pane_id: pane.paneId, terminal_id: pane.terminalId },
        });
      }
      case "pane.get": {
        const pane = this.panes.get(String(params.pane_id));
        return pane === undefined
          ? Promise.reject(new HerdrDaemonResponseError("pane_not_found", "no pane"))
          : Promise.resolve({ type: "pane_info", pane: { pane_id: pane.paneId, terminal_id: pane.terminalId } });
      }
      case "pane.process_info":
        return this.processInfo(String(params.pane_id));
      case "agent.list":
        return Promise.resolve({ type: "agent_list", agents: this.agents() });
      case "agent.start":
        return this.start(params);
      case "pane.close":
        return Promise.resolve({ type: "ok" });
      case "pane.send_input": {
        if ((process.platform === "win32" ? answerWindowsCodexVersionProbe : answerCodexVersionProbe)(params.text, MANAGED_CODEX_VERSION)) return Promise.resolve({ type: "ok" });
        const text = String(params.text);
        const readyFile = /: > '?([^'\s]+ready)'?/u.exec(text)?.[1]
          ?? /WriteAllText\('([^']+ready)', ''\)/u.exec(text)?.[1]
          ?? (/"([^"]+setup\.cmd)"/u.exec(text)?.[1] === undefined ? undefined : join(dirname(/"([^"]+setup\.cmd)"/u.exec(text)![1]!), "ready"));
        if (readyFile !== undefined) {
          writeFileSync(readyFile, "");
          return Promise.resolve({ type: "ok" });
        }
        return Promise.reject(new Error("unexpected pane input"));
      }
      default:
        return Promise.reject(new Error(`unexpected daemon method ${method}`));
    }
  }

  private processInfo(paneId: string): Promise<Readonly<Record<string, unknown>>> {
    const agent = this.panes.get(paneId)?.agent;
    if (agent !== undefined && this.agentProcessInfoFails) {
      return Promise.reject(new HerdrDaemonResponseError("server_busy", "process info unavailable"));
    }
    if (agent !== undefined) {
      this.agentProcessReads += 1;
    }
    const leader = agent === undefined ? { pid: 42, name: process.platform === "win32" ? "cmd.exe" : "zsh" } : { pid: agent.pid, name: agent.kind };
    return Promise.resolve({
      type: "pane_process_info",
      process_info: {
        shell_pid: 42,
        foreground_process_group_id: leader.pid,
        foreground_processes: agent === undefined ? [leader] : [leader, { pid: 42, name: process.platform === "win32" ? "cmd.exe" : "zsh" }],
      },
    });
  }

  private start(params: Readonly<Record<string, unknown>>): Promise<Readonly<Record<string, unknown>>> {
    const mode = this.startModes.shift() ?? "ok";
    const args = params.args as readonly string[];
    this.startArgs.push(args);
    const pane = this.panes.get(String(params.pane_id));
    if (pane === undefined) {
      return Promise.reject(new HerdrDaemonResponseError("pane_not_found", "no pane"));
    }
    if (mode === "busy") {
      return Promise.reject(new HerdrDaemonResponseError("agent_pane_busy", "agent target pane is not an available shell"));
    }
    const kind = params.kind as Kind;
    const sessionFlag = args.includes("--session-id") ? args.indexOf("--session-id") : args.indexOf("--resume");
    const museResumeFlag = args.indexOf("resume");
    pane.agent = {
      kind,
      name: String(params.name),
      // Claude lists its launch session at detection (probe 2034s); Codex only after its first turn; Muse only where read.
      session: kind === "claude" && sessionFlag >= 0 ? args[sessionFlag + 1] ?? null
        : kind === "muse" && this.museRead && museResumeFlag >= 0 ? args[museResumeFlag + 1] ?? null : null,
      pendingThread: kind === "codex" && args[0] === "resume" ? args[1] ?? null : null,
      pid: this.newProcess(),
    };
    this.publish();
    if (mode === "lost-reply") {
      return Promise.reject(new HerdrDaemonClientError("transport", "the reply was lost after the write"));
    }
    return Promise.resolve({
      type: "agent_started",
      agent: { terminal_id: pane.terminalId, pane_id: pane.paneId, workspace_id: "w" },
    });
  }
}

export type IdentityHarness = Readonly<{
  world: IdentityWorld;
  port: RemoteSpawnPort;
  consumer: FeedConsumer;
  states: AgentStateMessage[];
  threadOpens: string[];
  authority: MachineAuthorityRegistry;
  dropUplink(): boolean;
  capabilitiesFor(nodeId: string): readonly UplinkActionName[];
  changedTickets(): Record<string, string>;
  records(): Promise<readonly AgentIdentityRecord[]>;
  bypassFor(nodeId: string): "allowed" | "not-allowed" | undefined;
  resumeFor(nodeId: string): boolean;
  museReadFor(nodeId: string): boolean;
  stop(): Promise<void>;
}>;

export async function identityHarness(
  options: Readonly<{ laneTickets?: true; allowBypass?: boolean; recordFails?: Error; sessionFind?: (sessionId: string) => boolean;
    paidSessions?: Readonly<Record<string, string>>; museRead?: boolean;
    roleForRefs?: ConstructorParameters<typeof FeedConsumer>[1]["roleForRefs"] }> = {},
): Promise<IdentityHarness> {
  const directory = await mkdtemp(join(tmpdir(), "cairn-identity-harness-"));
  const storePath = resolveAgentIdentitiesPath(join(directory, "dispatch-roster.json"));
  const uplink = memoryUplink((secret) => secret === SECRET ? IDENTITY_NODE_ID : undefined);
  const server = await ConnectorUplinkServer.start({
    bindHost: "127.0.0.1",
    port: 0,
    verifier: new StaticMachineRegistry([{ nodeId: IDENTITY_NODE_ID, secret: SECRET }]),
    helloTimeoutMs: 5_000,
    transportFactory: uplink.transportFactory,
  });
  const authority = new MachineAuthorityRegistry({
    dispatcher: server.actionDispatcher,
    sendOnControlLeg: (nodeId, frame) => server.sendOnControlLeg(nodeId, frame),
  });
  server.useAuthority(authority);
  const world = new IdentityWorld(options.museRead === true);
  const paidFolder = join(directory, "paid-sessions");
  for (const [sessionId, key] of Object.entries(options.paidSessions ?? {})) {
    await mkdir(paidFolder, { recursive: true });
    await writeFile(join(paidFolder, sessionId), key);
  }
  const threadOpens: string[] = [];
  let sessionCount = 0;
  let museSessionCount = 0;
  const agentIdentities: ConnectorAgentIdentities = {
    port: {
      herdrSession: "default",
      read: async () => await readAgentIdentities(storePath),
      record: async (record, listed) => {
        if (options.recordFails !== undefined) {
          throw options.recordFails;
        }
        return await recordAgentIdentity(storePath, record, listed);
      },
      relaunch: async (request) => await relaunchAgentIdentity(storePath, request),
      forget: async (cairnAgentId, launchId) => await deleteAgentIdentity(storePath, cairnAgentId, launchId),
      newClaudeSessionId: () => {
        sessionCount += 1;
        return `00000000-0000-4000-a000-${String(sessionCount).padStart(12, "0")}`;
      },
      archiveCodexThread: () => Promise.resolve(),
      openCodexThread: (request) => {
        const threadId = `01a0edd0-0000-7000-8000-${String(threadOpens.length + 1).padStart(12, "0")}`;
        threadOpens.push(request.cwd);
        return Promise.resolve({ threadId, reap: () => Promise.resolve() });
      },
      openMuseSession: () => {
        museSessionCount += 1;
        const sessionId = `01a0e000-0000-7000-8000-${String(museSessionCount).padStart(12, "0")}`;
        return Promise.resolve({ sessionId, reap: () => Promise.resolve() });
      },
    },
    cache: new AgentIdentityCache(storePath, () => undefined),
    hintWriter: new IdentityHintWriter(async (updates) => await rewriteIdentityHints(storePath, updates), () => undefined),
    processes: {
      reader: new AgentProcessReader({
        readProcessInfo: async (paneId) => (await world.request(IDENTITY_NODE_ID, "pane.process_info", { pane_id: paneId }, "pane_process_info")).process_info,
        readStartedAtMs: (pid) => Promise.resolve(world.startTimes.get(pid)),
      }),
      rotations: new IdentityHintWriter(async (updates) => await recordSessionRotations(storePath, updates), () => undefined),
    },
  };
  const connector = new FleetConnector({
    agentCliPresence: () => ({ claude: "present", codex: "present", muse: "present" }),
    ...(options.museRead === true ? {
      githubLaneCommands: directory,
      museSessions: new MuseSessions(directory),
      launchRoute: (_account, kind) => kind === "muse"
        ? { accepted: true as const, flags: TEST_MUSE_LAUNCH.flags, muse: TEST_MUSE_LAUNCH }
        : { accepted: true as const, flags: [] },
    } : {}),
    uplinkUrl: "memory://uplink/connector",
    credential: { nodeId: IDENTITY_NODE_ID, secret: SECRET },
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
    feedSource: world,
    daemonClient: world,
    reconnectInitialDelayMs: 5,
    reconnectMaxDelayMs: 5,
    socketFactory: uplink.connectorSocketFactory,
    agentIdentities,
    paidConversationsPath: paidFolder,
    ...(options.laneTickets === undefined ? {} : { startAttemptStateRoot: directory }),
    ...(options.allowBypass === undefined ? {} : { allowBypass: options.allowBypass }),
    ...(options.museRead === true ? { livePermissionMode: createPaneReaders({ transcript: { inlineClipBytes: 1024 }, stateRoot: directory,
      nodeId: IDENTITY_NODE_ID, spawnRoot: undefined, agentRoutes: undefined, claudeReader: { readLive: () => Promise.resolve({}) },
      openMask: undefined, claudeProcesses: undefined, codexServer: undefined, readProcessInfo: () => Promise.resolve({}),
      onDiagnostic: () => undefined, readMuse: true }).livePermissionMode } : {}),
    ...(options.sessionFind === undefined
      ? {}
      : {
          sessionLister: {
            list: () => Promise.reject(new Error("not listed in these tests")),
            find: (request: Readonly<{ sessionId: string }>) => Promise.resolve(options.sessionFind?.(request.sessionId) === true),
          },
        }),
  });
  const consumer = new FeedConsumer([server.feedSourceFor(IDENTITY_NODE_ID)], {
    heartbeatSilenceMs: 60_000,
    ...(options.roleForRefs === undefined ? {} : { roleForRefs: options.roleForRefs }),
  });
  const states: AgentStateMessage[] = [];
  consumer.subscribe((message) => {
    const body = "message" in message ? message.message : message;
    if (typeof body === "object" && body !== null && "type" in body && body.type === "agent.state") {
      states.push(body);
    }
  });
  world.onOpen = () => connector.daemonGenerationChanged(1);
  connector.start();
  await until(
    () => CAPABILITIES.every((action) => server.actionCapabilitiesFor(IDENTITY_NODE_ID).includes(action))
      && server.feedGenerationFor(IDENTITY_NODE_ID) !== undefined
      && authority.inspect(IDENTITY_NODE_ID).acknowledgedFence === authority.inspect(IDENTITY_NODE_ID).fence,
    "the connector's capabilities, feed and fence",
  );
  const port = new RemoteSpawnPort({
    authority,
    records: consumer,
    capabilitiesFor: (nodeId) => server.actionCapabilitiesFor(nodeId),
    protocolFor: (nodeId) => server.controlProtocolFor(nodeId),
    feedGenerationFor: (nodeId) => server.feedGenerationFor(nodeId),
    callDeadlineMs: 10_000,
    createdEntryLifetimeMs: 10_000,
    timer: (callback, delayMs) => {
      const timeout = setTimeout(callback, delayMs);
      return () => clearTimeout(timeout);
    },
    markerFactory: () => "cairn-spawn identity-harness-marker",
  });
  return {
    world,
    port,
    consumer,
    states,
    threadOpens,
    authority,
    dropUplink: () => uplink.dropControlLink(),
    capabilitiesFor: (nodeId) => server.actionCapabilitiesFor(nodeId),
    changedTickets: () => {
      const [file] = readdirSync(directory).filter((name) => /^start-attempts-.*\.sqlite$/u.test(name));
      if (file === undefined) return {};
      const store = new DatabaseSync(join(directory, file), { readOnly: true });
      try { return Object.fromEntries(store.prepare("SELECT agent, ticket FROM lane_ticket_changes").all().map((row) => [String(row.agent), String(row.ticket)])); }
      finally { store.close(); }
    },
    records: async () => {
      const read = await readAgentIdentities(storePath);
      return read.kind === "ok" ? read.records : [];
    },
    bypassFor: (nodeId) => server.bypassFor(nodeId),
    resumeFor: (nodeId) => server.resumeFor(nodeId),
    museReadFor: (nodeId) => server.museReadFor(nodeId),
    stop: async () => {
      await connector.stop();
      consumer.close();
      await server.close();
      await agentIdentities.hintWriter.idle();
      await agentIdentities.processes?.rotations.idle();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

/** A bounded condition poll: it returns the moment the condition holds. */
export async function until(condition: () => boolean, what: string): Promise<void> {
  const ceiling = Date.now() + 60_000;
  while (Date.now() < ceiling) {
    if (condition()) {
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`timed out waiting for ${what}`);
}

export function latestState(states: readonly AgentStateMessage[], paneId: string): AgentStateMessage | undefined {
  return states.filter((state) => state.paneId === paneId).at(-1);
}
