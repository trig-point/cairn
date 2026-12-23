import { createConnection, type Socket } from "node:net";
import type { AppliedPaneGeometry } from "./applied-pane-geometry.ts";
import { decodeUnixSocketPath } from "./endpoint.ts";
import { EventStreamReceiver } from "./event-stream-receiver.ts";
import { FeedReconnectBackoff } from "./reconnect-backoff.ts";
import {
  parseHerdrAgentAndPaneListResponses,
  parseHerdrAgentListResponse,
  parseHerdrFeedEvent,
  parseHerdrListedPanes,
  type ListedPane,
} from "./events.ts";
import type {
  DaemonFeedSource,
  FeedEventListener,
  FeedSourceLifecycle,
  FeedUnsubscribe,
  RawAgentSnapshot,
} from "@cairn/contract/fleet";

type EventSubscription = Readonly<{
  type: "pane.agent_detected" | "pane.closed" | "pane.exited" | "pane.agent_status_changed";
  pane_id?: string;
}>;

export type HerdrSocketFeedSourceOptions = Readonly<{
  nodeId: string;
  stateFeedUrl: string;
  heartbeatIntervalMs: number;
  agentListTimeoutMs: number;
  maxReconnectAttempts?: number;
  retryForProcessLifetime?: boolean;
  reconnectDelayMs?: number;
  reconnectMaxDelayMs?: number;
  timer?: Readonly<{
    setTimeout: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
    clearTimeout: (timerHandle: ReturnType<typeof setTimeout>) => void;
    setInterval: (callback: () => void, delayMs: number) => ReturnType<typeof setInterval>;
    clearInterval: (timerHandle: ReturnType<typeof setInterval>) => void;
  }>;
  onConnectionGenerationChange?: (generation: number | undefined) => void;
  onDiagnostic?: (message: string) => void;
  /** Called before each agent list with the panes read beside it, or undefined if not all were readable. */
  onPaneList?: (panes: readonly ListedPane[] | undefined) => void;
  /** The widths this process applied, which give a pane its columns while its rows still match. */
  appliedPaneGeometry?: AppliedPaneGeometry;
}>;

type HerdrSocketFeedSourceTimer = NonNullable<HerdrSocketFeedSourceOptions["timer"]>;

const DEFAULT_RECONNECT_MAX_DELAY_MS = 30_000;

const REAL_TIMER: HerdrSocketFeedSourceTimer = {
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (timerHandle) => clearTimeout(timerHandle),
  setInterval: (callback, delayMs) => setInterval(callback, delayMs),
  clearInterval: (timerHandle) => clearInterval(timerHandle),
};

type HerdrFeedEvent = NonNullable<ReturnType<typeof parseHerdrFeedEvent>>;

interface EventStreamState {
  acknowledged: boolean;
  intentionallyClosed: boolean;
  closeIntentionally: () => void;
}

export class HerdrSocketFeedSource implements DaemonFeedSource {
  public readonly nodeId: string;
  public readonly heartbeatIntervalMs: number;
  private readonly socketPath: string;
  private readonly agentListTimeoutMs: number;
  private readonly maxReconnectAttempts: number | undefined;
  private readonly retryForProcessLifetime: boolean;
  private readonly reconnectBackoff: FeedReconnectBackoff;
  private readonly timer: HerdrSocketFeedSourceTimer;
  private readonly onPaneList: HerdrSocketFeedSourceOptions["onPaneList"];
  private readonly onConnectionGenerationChange:
    | ((generation: number | undefined) => void)
    | undefined;
  private readonly onDiagnostic: (message: string) => void;
  private readonly appliedPaneGeometry: AppliedPaneGeometry | undefined;
  private readonly eventSockets = new Set<Socket>();
  private readonly closePaneEventStream = new Map<string, () => void>();
  private readonly subscribedPaneIds = new Set<string>();
  private readonly pendingPaneIds = new Set<string>();
  private listener: FeedEventListener | undefined;
  private lifecycle: FeedSourceLifecycle | undefined;
  private agentListSocket: Socket | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  private requestSequence = 0;
  private connectionCycle = 0;
  private failedCycle = 0;
  private agentListInFlight = false;
  private agentListQueued = false;
  private stopped = true;

  public constructor(options: HerdrSocketFeedSourceOptions) {
    if (options.nodeId.trim().length === 0) {
      throw new Error("Herdr socket feed source requires a non-empty nodeId");
    }
    if (!Number.isInteger(options.heartbeatIntervalMs) || options.heartbeatIntervalMs <= 0) {
      throw new RangeError("heartbeatIntervalMs must be a positive integer");
    }
    if (!Number.isInteger(options.agentListTimeoutMs) || options.agentListTimeoutMs <= 0) {
      throw new RangeError("agentListTimeoutMs must be a positive integer");
    }
    const maxReconnectAttempts = options.maxReconnectAttempts;
    const retryForProcessLifetime = options.retryForProcessLifetime ?? false;
    const reconnectDelayMs = options.reconnectDelayMs ?? options.heartbeatIntervalMs;
    if (
      maxReconnectAttempts !== undefined
      && (!Number.isInteger(maxReconnectAttempts) || maxReconnectAttempts < 0)
    ) {
      throw new RangeError("maxReconnectAttempts must be a non-negative integer");
    }
    if (maxReconnectAttempts === undefined && !retryForProcessLifetime) {
      throw new RangeError("maxReconnectAttempts is required unless retryForProcessLifetime is true");
    }
    if (!Number.isInteger(reconnectDelayMs) || reconnectDelayMs <= 0) {
      throw new RangeError("reconnectDelayMs must be a positive integer");
    }
    const reconnectMaxDelayMs = options.reconnectMaxDelayMs ?? DEFAULT_RECONNECT_MAX_DELAY_MS;
    this.nodeId = options.nodeId;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs;
    this.agentListTimeoutMs = options.agentListTimeoutMs;
    this.maxReconnectAttempts = maxReconnectAttempts;
    this.retryForProcessLifetime = retryForProcessLifetime;
    this.reconnectBackoff = new FeedReconnectBackoff({
      initialDelayMs: Math.min(reconnectDelayMs, reconnectMaxDelayMs),
      maxDelayMs: reconnectMaxDelayMs,
    });
    this.timer = options.timer ?? REAL_TIMER;
    this.socketPath = decodeUnixSocketPath(options.stateFeedUrl);
    this.onConnectionGenerationChange = options.onConnectionGenerationChange;
    this.onPaneList = options.onPaneList;
    const sink = options.onDiagnostic;
    // A sink that throws must not cut a cycle's teardown short and leave the feed wedged.
    this.onDiagnostic = (message) => {
      try {
        sink?.(message);
      } catch {
        return;
      }
    };
    this.appliedPaneGeometry = options.appliedPaneGeometry;
  }

  public subscribe(
    listener: FeedEventListener,
    lifecycle: FeedSourceLifecycle,
  ): FeedUnsubscribe {
    if (!this.stopped) {
      throw new Error("Herdr socket feed source supports one subscriber");
    }
    this.listener = listener;
    this.lifecycle = lifecycle;
    this.stopped = false;
    this.reconnectBackoff.reset();
    this.startConnectionCycle();
    return () => this.stop();
  }

  public refresh(): void { this.requestAgentList(false, this.connectionCycle); }

  private startConnectionCycle(): void {
    if (this.stopped) {
      return;
    }
    this.connectionCycle += 1;
    this.failedCycle = 0;
    this.appliedPaneGeometry?.clear();
    this.subscribedPaneIds.clear();
    this.pendingPaneIds.clear();
    this.requestAgentList(true, this.connectionCycle);
  }

  private requestAgentList(initial: boolean, cycle: number): void {
    if (
      this.stopped ||
      cycle !== this.connectionCycle
      || this.failedCycle === cycle
    ) {
      return;
    }
    if (this.agentListInFlight) {
      this.agentListQueued = true;
      return;
    }
    this.agentListInFlight = true;
    void this.loadAgentList(initial, cycle);
  }

  private async loadAgentList(initial: boolean, cycle: number): Promise<void> {
    try {
      const agentListResponse = await this.requestDaemonResponse("agent.list", cycle);
      parseHerdrAgentListResponse(agentListResponse);
      const paneListResponse = await this.requestDaemonResponse("pane.list", cycle);
      const listedAgents = parseHerdrAgentAndPaneListResponses(
        agentListResponse,
        paneListResponse,
        this.onDiagnostic,
      );
      if (this.stopped || cycle !== this.connectionCycle || this.failedCycle === cycle) {
        return;
      }
      const agents = this.withAppliedColumns(listedAgents);
      this.onConnectionGenerationChange?.(cycle);
      // FeedConsumer treats repeated opens as status no-ops until silence marks the source unavailable.
      this.requireLifecycle().open(cycle);
      this.onPaneList?.(parseHerdrListedPanes(paneListResponse));
      this.requireListener()({ event: "agent.list", agents });
      if (initial) {
        this.openInitialEventStream(agents, cycle);
        this.startHeartbeat(cycle);
      } else {
        for (const agent of agents) {
          this.ensurePaneSubscription(agent.pane_id, agent.workspace_id, cycle);
        }
      }
    } catch (error: unknown) {
      this.failConnectionCycle(cycle, asError(error));
    } finally {
      this.finishAgentListRequest(cycle);
    }
  }

  private withAppliedColumns(agents: readonly RawAgentSnapshot[]): readonly RawAgentSnapshot[] {
    const appliedPaneGeometry = this.appliedPaneGeometry;
    if (appliedPaneGeometry === undefined) {
      return agents;
    }
    appliedPaneGeometry.retainOnly(new Set(agents.map((agent) => agent.pane_id)));
    return agents.map((agent) => {
      if (agent.native_columns !== undefined || agent.native_rows === undefined) {
        return agent;
      }
      const columns = appliedPaneGeometry.columnsFor(agent.pane_id, agent.native_rows);
      return columns === undefined ? agent : { ...agent, native_columns: columns };
    });
  }

  private requestDaemonResponse(method: "agent.list" | "pane.list", cycle: number): Promise<unknown> {
    return new Promise<unknown>((resolve, reject) => {
      // Checked before claiming the socket slot: a stopped cycle resuming from its previous await
      // would otherwise replace the current cycle's socket, which stop() then could not cancel.
      if (this.stopped || cycle !== this.connectionCycle) {
        reject(new Error(`herdr ${method} request cancelled`));
        return;
      }
      const requestId = this.nextRequestId(method.replace(".", "-"));
      const socket = createConnection({ path: this.socketPath });
      this.agentListSocket = socket;
      socket.setEncoding("utf8");
      let responseBuffer = "";
      let completed = false;
      const finish = (outcome: Readonly<{ value: unknown }> | Readonly<{ error: Error }>): void => {
        if (completed) {
          return;
        }
        completed = true;
        this.timer.clearTimeout(requestTimeout);
        if (this.agentListSocket === socket) {
          this.agentListSocket = undefined;
        }
        socket.destroy();
        if ("error" in outcome) {
          reject(outcome.error);
        } else {
          resolve(outcome.value);
        }
      };
      const requestTimeout = this.timer.setTimeout(() => {
        finish({ error: new Error(`herdr ${method} request timed out`) });
      }, this.agentListTimeoutMs);
      socket.once("connect", () => {
        if (this.stopped || cycle !== this.connectionCycle) {
          finish({ error: new Error(`herdr ${method} request cancelled`) });
          return;
        }
        socket.write(`${JSON.stringify({ id: requestId, method, params: {} })}\n`);
      });
      socket.on("data", (chunk: string) => {
        responseBuffer += chunk;
        const newlineIndex = responseBuffer.indexOf("\n");
        if (newlineIndex < 0) {
          return;
        }
        try {
          const parsedValue = JSON.parse(responseBuffer.slice(0, newlineIndex).trim()) as unknown;
          const responseError = errorFromResponse(parsedValue);
          finish(responseError === undefined ? { value: parsedValue } : { error: responseError });
        } catch (error: unknown) {
          finish({ error: asError(error) });
        }
      });
      socket.once("error", (error) => finish({ error }));
      socket.once("close", () => {
        finish({ error: new Error(`herdr ${method} socket closed`) });
      });
    });
  }

  private finishAgentListRequest(cycle: number): void {
    if (cycle !== this.connectionCycle) {
      return;
    }
    this.agentListInFlight = false;
    if (
      this.agentListQueued
      && !this.stopped
      && cycle === this.connectionCycle
      && this.failedCycle !== cycle
    ) {
      this.agentListQueued = false;
      this.requestAgentList(false, cycle);
    }
  }

  private openInitialEventStream(agents: readonly RawAgentSnapshot[], cycle: number): void {
    const subscriptions: EventSubscription[] = [
      { type: "pane.agent_detected" },
      { type: "pane.closed" },
      { type: "pane.exited" },
    ];
    this.openEventStream(subscriptions, cycle);
    for (const agent of agents) {
      this.ensurePaneSubscription(agent.pane_id, agent.workspace_id, cycle);
    }
  }

  private ensurePaneSubscription(
    paneId: string,
    workspaceId: string,
    cycle: number,
  ): void {
    if (this.subscribedPaneIds.has(paneId) || this.pendingPaneIds.has(paneId)) {
      return;
    }
    this.pendingPaneIds.add(paneId);
    this.openEventStream(
      [{ type: "pane.agent_status_changed", pane_id: paneId }],
      cycle,
      { paneId, workspaceId },
    );
  }

  private handleEventStreamFeedEvent(
    feedEvent: HerdrFeedEvent,
    subscriptions: readonly EventSubscription[],
    cycle: number,
    statusTarget: Readonly<{ paneId: string; workspaceId: string }> | undefined,
    streamState: EventStreamState,
  ): void {
    if (feedEvent.event === "subscription.started") {
      streamState.acknowledged = true;
      if (statusTarget === undefined) {
        this.reconnectBackoff.reset();
      }
      for (const subscription of subscriptions) {
        if (
          subscription.type === "pane.agent_status_changed"
          && subscription.pane_id !== undefined
        ) {
          this.pendingPaneIds.delete(subscription.pane_id);
          this.subscribedPaneIds.add(subscription.pane_id);
        }
      }
    } else if (feedEvent.event === "pane.agent_detected") {
      this.ensurePaneSubscription(
        feedEvent.data.pane_id,
        feedEvent.data.workspace_id,
        cycle,
      );
      this.requestAgentList(false, cycle);
    } else if (feedEvent.event === "pane.closed" || feedEvent.event === "pane.exited") {
      this.appliedPaneGeometry?.forget(feedEvent.data.pane_id);
      this.closePaneSubscription(feedEvent.data.pane_id);
    }
    this.requireListener()(feedEvent);
  }

  private handleEventStreamLine(
    line: string,
    subscriptions: readonly EventSubscription[],
    cycle: number,
    statusTarget: Readonly<{ paneId: string; workspaceId: string }> | undefined,
    socket: Socket,
    streamState: EventStreamState,
  ): boolean {
    if (line.length === 0) {
      return false;
    }
    try {
      const parsedValue = JSON.parse(line) as unknown;
      if (statusTarget !== undefined && isPaneNotFoundResponse(parsedValue)) {
        this.pendingPaneIds.delete(statusTarget.paneId);
        this.subscribedPaneIds.delete(statusTarget.paneId);
        this.appliedPaneGeometry?.forget(statusTarget.paneId);
        this.requireListener()({
          event: "pane.closed",
          data: {
            pane_id: statusTarget.paneId,
            workspace_id: statusTarget.workspaceId,
          },
        });
        streamState.closeIntentionally();
        this.requestAgentList(false, cycle);
        return true;
      }
      const responseError = errorFromResponse(parsedValue);
      if (responseError !== undefined) {
        throw responseError;
      }
      const feedEvent = parseHerdrFeedEvent(parsedValue);
      if (feedEvent !== undefined) {
        this.handleEventStreamFeedEvent(
          feedEvent,
          subscriptions,
          cycle,
          statusTarget,
          streamState,
        );
      }
    } catch (error: unknown) {
      streamState.intentionallyClosed = true;
      socket.destroy();
      this.failConnectionCycle(cycle, asError(error));
    }
    return false;
  }

  private openEventStream(
    subscriptions: readonly EventSubscription[],
    cycle: number,
    statusTarget?: Readonly<{ paneId: string; workspaceId: string }>,
  ): void {
    if (
      this.stopped ||
      cycle !== this.connectionCycle
      || this.failedCycle === cycle
    ) {
      return;
    }
    const requestId = this.nextRequestId("events-subscribe");
    const socket = createConnection({ path: this.socketPath });
    this.eventSockets.add(socket);
    const streamState: EventStreamState = {
      acknowledged: false,
      intentionallyClosed: false,
      closeIntentionally: () => {
        streamState.intentionallyClosed = true;
        socket.destroy();
      },
    };
    if (statusTarget !== undefined) {
      this.closePaneEventStream.set(statusTarget.paneId, streamState.closeIntentionally);
    }
    const eventStreamReceiver = new EventStreamReceiver((line) => this.handleEventStreamLine(
      line,
      subscriptions,
      cycle,
      statusTarget,
      socket,
      streamState,
    ));
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => eventStreamReceiver.receive(chunk));
    socket.once("connect", () => {
      socket.write(`${JSON.stringify({
        id: requestId,
        method: "events.subscribe",
        params: { subscriptions },
      })}\n`);
    });
    socket.once("error", (error) => {
      if (!streamState.intentionallyClosed) {
        this.failConnectionCycle(cycle, error);
      }
    });
    socket.once("close", () => {
      this.eventSockets.delete(socket);
      if (
        statusTarget !== undefined
        && this.closePaneEventStream.get(statusTarget.paneId) === streamState.closeIntentionally
      ) {
        this.closePaneEventStream.delete(statusTarget.paneId);
      }
      if (!streamState.intentionallyClosed && !this.stopped && cycle === this.connectionCycle) {
        this.failConnectionCycle(
          cycle,
          new Error(streamState.acknowledged
            ? "herdr event socket closed"
            : "herdr event socket closed before acknowledgement"),
        );
      }
    });
  }

  private closePaneSubscription(paneId: string): void {
    this.pendingPaneIds.delete(paneId);
    this.subscribedPaneIds.delete(paneId);
    const closeEventStream = this.closePaneEventStream.get(paneId);
    this.closePaneEventStream.delete(paneId);
    closeEventStream?.();
  }

  private failConnectionCycle(cycle: number, error: Error): void {
    if (
      this.stopped ||
      cycle !== this.connectionCycle
      || this.failedCycle === cycle
    ) {
      return;
    }
    this.failedCycle = cycle;
    const canReconnect = this.retryForProcessLifetime
      || this.reconnectBackoff.attempts < (this.maxReconnectAttempts ?? 0);
    const nextDelayMs = canReconnect ? this.reconnectBackoff.peekNextDelayMs() : undefined;
    const reconnectNumber = this.reconnectBackoff.attempts + 1;
    const retry = nextDelayMs === undefined
      ? ""
      : this.retryForProcessLifetime
        ? `; reconnect attempt ${reconnectNumber} in ${nextDelayMs} ms`
        : `; reconnect ${reconnectNumber}/${String(this.maxReconnectAttempts)} in ${nextDelayMs} ms`;
    this.onDiagnostic(`herdr feed cycle ${cycle} failed: ${error.message || "herdr socket closed"}${retry}`);
    this.stopHeartbeat();
    this.agentListSocket?.destroy();
    this.agentListSocket = undefined;
    this.agentListInFlight = false;
    for (const eventSocket of this.eventSockets) {
      eventSocket.destroy();
    }
    this.eventSockets.clear();
    this.closePaneEventStream.clear();
    this.onConnectionGenerationChange?.(undefined);
    this.requireLifecycle().closed(error.message || "herdr socket closed");
    this.scheduleReconnect(nextDelayMs);
  }

  private startHeartbeat(cycle: number): void {
    this.stopHeartbeat();
    this.heartbeatTimer = this.timer.setInterval(
      () => this.requestAgentList(false, cycle),
      this.heartbeatIntervalMs,
    );
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== undefined) {
      this.timer.clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }

  private scheduleReconnect(delayMs: number | undefined): void {
    if (this.stopped) {
      return;
    }
    if (delayMs === undefined) {
      this.onDiagnostic(`herdr feed gave up after ${String(this.reconnectBackoff.attempts)} reconnect attempts`);
      return;
    }
    this.reconnectBackoff.nextDelayMs();
    this.reconnectTimer = this.timer.setTimeout(() => {
      this.reconnectTimer = undefined;
      this.startConnectionCycle();
    }, delayMs);
  }

  private stop(): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.connectionCycle += 1;
    this.stopHeartbeat();
    if (this.reconnectTimer !== undefined) {
      this.timer.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.agentListSocket?.destroy();
    this.agentListSocket = undefined;
    // The cut-short request settles against a cycle that is no longer current, so it can never
    // release this flag itself, and the next subscriber would queue behind it forever.
    this.agentListInFlight = false;
    for (const eventSocket of this.eventSockets) {
      eventSocket.destroy();
    }
    this.eventSockets.clear();
    this.closePaneEventStream.clear();
    this.subscribedPaneIds.clear();
    this.pendingPaneIds.clear();
    this.agentListQueued = false;
    this.onConnectionGenerationChange?.(undefined);
    this.listener = undefined;
    this.lifecycle = undefined;
  }

  private nextRequestId(methodName: string): string {
    this.requestSequence += 1;
    return `cairn-${methodName}-${this.requestSequence}`;
  }

  private requireListener(): FeedEventListener {
    if (this.listener === undefined) {
      throw new Error("Herdr socket feed source has no listener");
    }
    return this.listener;
  }

  private requireLifecycle(): FeedSourceLifecycle {
    if (this.lifecycle === undefined) {
      throw new Error("Herdr socket feed source has no lifecycle");
    }
    return this.lifecycle;
  }
}

function errorFromResponse(input: unknown): Error | undefined {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return undefined;
  }
  const errorValue = (input as Record<string, unknown>).error;
  if (errorValue === undefined) {
    return undefined;
  }
  if (typeof errorValue === "object" && errorValue !== null && !Array.isArray(errorValue)) {
    const errorRecord = errorValue as Record<string, unknown>;
    const code = typeof errorRecord.code === "string" ? errorRecord.code : "unknown";
    const message = typeof errorRecord.message === "string"
      ? errorRecord.message
      : JSON.stringify(errorRecord);
    return new Error(`Herdr request failed: ${code}: ${message}`);
  }
  const message = typeof errorValue === "string"
    || typeof errorValue === "number"
    || typeof errorValue === "bigint"
    || typeof errorValue === "boolean"
    ? String(errorValue)
    : "unknown";
  return new Error(`Herdr request failed: ${message}`);
}

function isPaneNotFoundResponse(input: unknown): boolean {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return false;
  }
  const errorValue = (input as Record<string, unknown>).error;
  if (typeof errorValue !== "object" || errorValue === null || Array.isArray(errorValue)) {
    return false;
  }
  return (errorValue as Record<string, unknown>).code === "pane_not_found";
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
