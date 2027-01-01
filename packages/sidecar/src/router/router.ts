import { randomUUID } from "node:crypto";
import {
  clientMessageSchema,
  DIRECTOR_INBOX_PROTOCOL_VERSION_MIN,
  GEMINI_KIND_CAPABILITY,
  UPDATE_NOTICE_CAPABILITY,
  isUsageMessageType,
  MAX_TRACKED_WORK_REPLY_BYTES,
  MAX_USAGE_REPLY_BYTES,
  serverMessageSchema,
  USAGE_REQUEST_DEADLINE_MS,
  usageGetSchema,
  usageRequestId,
  wireMessageTable,
  JOIN_ANSWER_CAPABILITY,
  JOIN_ANSWER_ROLE_CAPABILITY,
  type ClientMessage,
  type ClientMessageType,
  type ErrorMessage,
  type FleetHealthSnapshotMessage,
  type BalancerMachines,
  type ServerMessage,
  type UsageGetMessage,
} from "@cairn/contract";
import { TRACKED_WORK_SLICE_FRAME_MAX_BYTES, TRACKED_WORK_SUMMARY_FRAME_MAX_BYTES } from "@cairn/contract/tracked-work-page";
import WebSocket, { type RawData } from "ws";
import { MAX_IN_FLIGHT_FRAMES_PER_SESSION } from "../input/index.ts";
import {
  encodeUsageSnapshot, geminiUsageSchema, museUsageSchema, type MuseUsage, LANE_MESSAGE_TYPES, MAX_USAGE_SNAPSHOT_BYTES, PROVIDER_USAGE_VERSION, withLaneSender, type GeminiUsage, type UsageSnapshot,
} from "@cairn/contract/fleet";
import { isWebSpawnConnection, logWebSpawn, spawnLogRequestId, spawnLogTarget } from "./spawn-log.ts";
import { serverMessageForPeer } from "./agent-state-version.ts";
import { isLiveAutomation, isLiveOperator, type VerifiedOperatorAccess } from "../access/index.ts";
import type { SidecarConnection } from "../sidecar.ts";
import type { HostUpdateNotice } from "../host-update-notice.ts";
import type { PendingJoinStore } from "../connector-uplink/pending-joins.ts";

export type RouterDiagnostics = (error: unknown) => void;

export type RouterTerminationDiagnostic = Readonly<{
  kind: "stalled-client-terminated";
  ownerId: string;
  reason: string;
}>;

export type RouterHandlerContext = Readonly<{
  ownerId: string;
  connectionId?: string;
  operatorAccess?: VerifiedOperatorAccess;
  personWriteCheck?: SidecarConnection["personWriteCheck"];
  automationExpiresAt?: number;
  browserSocket?: boolean;
  /** Set from the authenticated upgrade, never from a frame; absent means automation. */
  inputOrigin?: "operator" | "automation";
  setupHostCurrent?: () => boolean;
  /** The machine a lane socket authenticated as; present limits it to LANE_MESSAGE_TYPES. */
  laneNodeId?: string;
  laneCredentialCurrent?: () => boolean;
  laneAskOwner?: string;
  /** A lane's credential revocation; handlers that act later check it, the router drops frames on it. */
  revoked?: AbortSignal;
  nodeIdDefault: string;
  version: number;
  peerCapabilities: readonly string[];
  joinAnswersEligible?: boolean;
  socketOpen?: () => boolean;
  send(message: ServerMessage): void;
  sendWithCompletion(message: ServerMessage): Promise<void>;
  terminate(reason: string): void;
}>;

export function isAutomationConnection(context: RouterHandlerContext): boolean {
  return context.laneNodeId !== undefined || context.automationExpiresAt !== undefined;
}

export function usesBrowserDisplay(context: RouterHandlerContext): boolean {
  return context.browserSocket === true && !isAutomationConnection(context) && context.setupHostCurrent === undefined;
}

export type RouterHandler<TMessageType extends ClientMessageType> = (
  message: Extract<ClientMessage, { type: TMessageType }>,
  context: RouterHandlerContext,
  receivedAt?: number,
) => void | Promise<void>;

export type RouterDisposition<TMessageType extends ClientMessageType> =
  | Readonly<{ kind: "handler"; handle: RouterHandler<TMessageType> }>
  | Readonly<{ kind: "unsupported" }>;

export type RouterDispositionTable = {
  readonly [TMessageType in ClientMessageType]: RouterDisposition<TMessageType>;
};

export type MessageRouterOptions = Readonly<{
  dispositions: RouterDispositionTable;
  nodeIdDefault: string;
  diagnostics?: RouterDiagnostics;
  ownerIdFactory?: () => string;
  onConnectionOpen?: (context: RouterHandlerContext) => void;
  onConnectionClose?: (context: RouterHandlerContext) => void;
  clientMessageTypes?: ReadonlySet<string>;
  /** Asked before every handler; a returned refusal is sent instead of running it. */
  paneRefusal?: (message: ClientMessage, context: RouterHandlerContext) => Pick<ErrorMessage, "code" | "message"> | undefined;
  pendingJoins?: PendingJoinStore;
  hostUpdate?: Pick<HostUpdateNotice, "subscribe">;
  acceptingUsage?: () => boolean;
  readUsageSnapshot?: () => UsageSnapshot;
  /** Added to the snapshot; its failure or absence leaves the rest of the reply as it is. */
  readGeminiUsage?: (asked?: Readonly<{ limits: boolean }>) => GeminiUsage;
  readMuseUsage?: () => MuseUsage;
  /** Override for the usage snapshot byte cap, used to verify oversized replies without dropping Gemini. */
  maxUsageSnapshotBytes?: number;
  /** Sent beside the snapshot, and left out like Gemini's part when it fails. */
  readBalancerMachines?: () => BalancerMachines;
  readFleetHealth?: (browserDisplay: boolean) => Promise<FleetHealthSnapshotMessage["readings"]>;
  readReviewCredentials?: () => NonNullable<FleetHealthSnapshotMessage["reviewCredentials"]>;
  readGatewayKeyFailures?: () => FleetHealthSnapshotMessage["gatewayKeyFailures"];
  readDisks?: () => NonNullable<FleetHealthSnapshotMessage["disks"]>;
  readLaneCredentials?: () => NonNullable<FleetHealthSnapshotMessage["laneCredentials"]>;
  monotonicNow?: (() => number) | undefined;
}>;

type QueuedFrame = Readonly<{
  data: RawData;
  isBinary: boolean;
}>;

type InputIngressFrame = Readonly<{
  requestId: string;
  inputTargetKey: string;
}>;

type InputIngressAdmission =
  | Readonly<{ kind: "untracked" | "refused" }>
  | Readonly<{ kind: "admitted"; release: () => void }>;

const defaultClientMessageTypes = new Set(
  Object.entries(wireMessageTable)
    .filter(([, definition]) => definition.direction === "client-to-server")
    .map(([messageType]) => messageType),
);

const INTERNAL_ERROR_MESSAGE = "The sidecar could not process the message.";
const ONLY_PROMPTS_CARRY_IMAGES_TEXT = "Only prompts can carry images.";
const CORPUS_CANCEL_TYPE = "corpus.cancel" satisfies ClientMessageType;

type ParsedJsonObject =
  | Readonly<{ ok: true; value: Record<string, unknown> }>
  | Readonly<{ ok: false; error: ErrorMessage }>;

type ParsedJsonFrame =
  | Readonly<{
      ok: true;
      value: Record<string, unknown>;
      schemaResult: ReturnType<typeof clientMessageSchema.safeParse>;
    }>
  | Readonly<{ ok: false; error: ErrorMessage }>;

export class SerialDispatcher {
  private tail: Promise<void> = Promise.resolve();
  private closed = false;

  public dispatch(task: () => void | Promise<void>): Promise<void> {
    if (this.closed) {
      return Promise.reject(new Error("Cannot dispatch work after the connection closes"));
    }
    const dispatched = this.tail.then(() => {
      if (this.closed) {
        return;
      }
      return task();
    });
    this.tail = dispatched.catch(() => undefined);
    return dispatched;
  }

  public close(): void {
    this.closed = true;
  }
}

export class MessageRouter {
  private readonly options: MessageRouterOptions;
  private readonly diagnostics: RouterDiagnostics;
  private readonly ownerIdFactory: () => string;
  private readonly clientMessageTypes: ReadonlySet<string>;
  private readonly monotonicNow: () => number;
  private readonly dispatchers = new Set<SerialDispatcher>();
  private readonly joinSubscriptions = new Map<SerialDispatcher, () => void>();
  private readonly inputIngressFrameCounts = new Map<string, number>();
  /** Each open connection's context and count of running frames, so a drain closes only idle ones. */
  private readonly sockets = new Map<WebSocket, { running: number; context: RouterHandlerContext }>();
  private readonly running = new Set<Promise<void>>();
  private closed = false;
  private draining = false;

  public constructor(options: MessageRouterOptions) {
    if (options.nodeIdDefault.trim().length === 0) {
      throw new Error("Message router requires a non-empty nodeIdDefault");
    }
    this.options = options;
    this.diagnostics = options.diagnostics ?? console.error;
    this.ownerIdFactory = options.ownerIdFactory ?? randomUUID;
    this.clientMessageTypes = options.clientMessageTypes ?? defaultClientMessageTypes;
    this.monotonicNow = options.monotonicNow ?? (() => performance.now());
  }

  public onConnection(connection: SidecarConnection): void {
    if (this.closed || this.draining) {
      connection.socket.close(1012, "router-closed");
      return;
    }
    const dispatcher = new SerialDispatcher();
    this.dispatchers.add(dispatcher);
    // The handshake already told the client which owner id its leases carry; a connection built
    // without one never answered a hello, so nothing is waiting to hear the minted value.
    const ownerId = connection.ownerId ?? this.ownerIdFactory();
    const knowsGemini = connection.peerCapabilities.includes(GEMINI_KIND_CAPABILITY);
    // A fresh sign-in cannot fix a missing host setting.
    const projectMessage = (message: ServerMessage): ServerMessage => serverMessageForPeer(
      connection.operatorEmailMissing === true && message.type === "error" && message.code === "unauthorized"
        && message.message === "Operator sign-in required"
        ? { ...message, message: "Host has no operator email set" }
        : message,
      connection.operatorAccess !== undefined && isLiveOperator(connection),
      knowsGemini,
      isLiveOperator(connection),
    );
    const context: RouterHandlerContext = {
      ownerId,
      connectionId: randomUUID(),
      ...(connection.operatorAccess === undefined ? {} : { operatorAccess: connection.operatorAccess }),
      ...(connection.personWriteCheck === undefined ? {} : { personWriteCheck: connection.personWriteCheck }),
      ...(connection.automationExpiresAt === undefined ? {} : { automationExpiresAt: connection.automationExpiresAt }),
      browserSocket: connection.browserSocket === true,
      inputOrigin: connection.inputOrigin ?? (connection.operatorAccess === undefined ? "automation" : "operator"),
      ...(connection.setupHostCurrent === undefined ? {} : { setupHostCurrent: connection.setupHostCurrent }),
      ...(connection.laneNodeId === undefined ? {} : { laneNodeId: connection.laneNodeId }),
      ...(connection.laneCredentialCurrent === undefined ? {} : { laneCredentialCurrent: connection.laneCredentialCurrent }),
      ...(connection.laneAskOwner === undefined ? {} : { laneAskOwner: connection.laneAskOwner }),
      ...(connection.revoked === undefined ? {} : { revoked: connection.revoked }),
      nodeIdDefault: this.options.nodeIdDefault,
      version: connection.version,
      peerCapabilities: connection.peerCapabilities,
      joinAnswersEligible: eligibleJoinAnswerRecipient(connection),
      socketOpen: () => !this.closed && connection.socket.readyState === WebSocket.OPEN,
      send: (message) => sendServerMessage(
        connection.socket,
        projectMessage(message),
      ),
      sendWithCompletion: (message) => sendServerMessageWithCompletion(
        connection.socket,
        projectMessage(message),
      ),
      terminate: (reason) => terminateServerSocket(
        connection.socket,
        this.diagnostics,
        ownerId,
        reason,
      ),
    };
    const trackedConnection = { running: 0, context };
    this.sockets.set(connection.socket, trackedConnection);
    // Queued frames are dropped with the dispatcher, so nothing a revoked lane sent still runs.
    const stopDispatching = (): void => dispatcher.close();
    connection.revoked?.addEventListener("abort", stopDispatching, { once: true });
    connection.socket.on("message", (data, isBinary, bufferedReceivedAt?: number) => {
      // A frame that crossed the 1012 close is dropped; its client reconnects to the next sidecar.
      if (connection.revoked?.aborted === true || this.draining) {
        return;
      }
      const receivedAt = bufferedReceivedAt ?? this.monotonicNow();
      const parsedObject = parseJsonObject({ data, isBinary });
      if (parsedObject.ok && isUsageMessageType(parsedObject.value.type)) {
        this.dispatchUsage(parsedObject.value, connection, receivedAt + USAGE_REQUEST_DEADLINE_MS);
        return;
      }
      const parsedFrame = parseClientFrame(parsedObject);
      const invalidWebSpawn = parsedObject.ok && isWebSpawnConnection(context)
        && (parsedObject.value.type === "agent.spawn" || parsedObject.value.type === "agent.spawn.managed")
        && (!parsedFrame.ok || !parsedFrame.schemaResult.success || "attachments" in parsedObject.value)
        ? parsedObject.value : undefined;
      const corpusCancel = parsedFrame.ok
        && parsedFrame.schemaResult.success
        && parsedFrame.schemaResult.data.type === CORPUS_CANCEL_TYPE
        ? parsedFrame.schemaResult
        : undefined;
      const admission = corpusCancel === undefined
        ? this.admitInputIngressFrame(parsedFrame, context)
        : { kind: "untracked" } as const;
      if (admission.kind === "refused") {
        return;
      }
      // A waiting prompt or Cancel releases the socket queue but keeps its ingress slot until it settles.
      let waitingCompletion: Promise<void> | undefined;
      const dispatchPromise = corpusCancel === undefined
        ? dispatcher.dispatch(() => {
            const dispatchContext = invalidWebSpawn === undefined ? context : this.logInvalidWebSpawn(invalidWebSpawn, context);
            const completion = this.dispatchFrame(parsedFrame, dispatchContext, receivedAt);
            if (parsedFrame.ok && (parsedFrame.value.type === "session.prompt"
              || (parsedFrame.value.type === "session.keys" && parsedFrame.value.cancelWaiting !== undefined))) {
              waitingCompletion = completion;
              return;
            }
            return completion;
          })
        : this.dispatchKnownType(
            CORPUS_CANCEL_TYPE,
            corpusCancel,
            corpusCancel.data.requestId,
            context,
            receivedAt,
          );
      const settled = dispatchPromise.then(() => waitingCompletion).finally(() => {
        if (admission.kind === "admitted") {
          admission.release();
        }
      }).catch(this.diagnostics);
      trackedConnection.running += 1;
      this.running.add(settled);
      void settled.finally(() => {
        trackedConnection.running -= 1;
        this.running.delete(settled);
      });
    });
    connection.socket.once("close", () => {
      this.sockets.delete(connection.socket);
      this.joinSubscriptions.get(dispatcher)?.();
      this.joinSubscriptions.delete(dispatcher);
      dispatcher.close();
      connection.revoked?.removeEventListener("abort", stopDispatching);
      this.dispatchers.delete(dispatcher);
      try {
        this.options.onConnectionClose?.(context);
      } catch (error: unknown) {
        this.diagnostics(error);
      }
    });
    this.options.onConnectionOpen?.(context);
    if (connection.browserSocket === true && connection.peerCapabilities.includes(UPDATE_NOTICE_CAPABILITY)) {
      const unsubscribe = this.options.hostUpdate?.subscribe((message) => { context.send(message); });
      if (unsubscribe !== undefined) connection.socket.once("close", unsubscribe);
    }
    if (eligibleJoinRecipient(connection) && this.options.pendingJoins !== undefined) {
      const unsubscribe = this.options.pendingJoins.subscribe((snapshot) => {
        if (!this.closed && eligibleJoinRecipient(connection)) {
          context.send({ type: "fleet.join.requests", requests: [...snapshot.requests] });
        }
      });
      const unsubscribeResults = this.options.pendingJoins.subscribeResults((result) => {
        if (!this.closed && eligibleJoinAnswerRecipient(connection)) context.send(result);
      });
      this.joinSubscriptions.set(dispatcher, () => { unsubscribe(); unsubscribeResults(); });
    }
  }

  /**
   * Stops taking frames, closes idle connections with 1012, and resolves once the frames already
   * running (asks, spawns) settle. A connection with a running frame, or with work named by `pending`
   * (a queued report), stays open so that work can finish and answer; closeConnections() closes the connection.
   * The caller bounds the wait.
   */
  public drain(pending: (context: RouterHandlerContext) => boolean = () => false): Promise<void> {
    this.draining = true;
    for (const [socket, tracked] of this.sockets) {
      if (tracked.running === 0 && !pending(tracked.context)) this.closeWithRestart(socket);
    }
    return Promise.all(this.running).then(() => undefined);
  }

  /** Closes every remaining connection with 1012, so its client reconnects to the next sidecar. */
  public closeConnections(): void {
    for (const socket of this.sockets.keys()) this.closeWithRestart(socket);
  }

  private closeWithRestart(socket: WebSocket): void {
    try {
      socket.close(1012, "service-restart");
    } catch (error: unknown) {
      this.diagnostics(error);
    }
  }

  public close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    for (const unsubscribe of this.joinSubscriptions.values()) unsubscribe();
    this.joinSubscriptions.clear();
    for (const dispatcher of this.dispatchers) {
      dispatcher.close();
    }
    this.dispatchers.clear();
  }

  private admitInputIngressFrame(
    parsedFrame: ParsedJsonFrame,
    context: RouterHandlerContext,
  ): InputIngressAdmission {
    const inputFrame = inputIngressFrameFrom(parsedFrame);
    if (inputFrame === undefined) {
      return { kind: "untracked" };
    }
    const frameCount = this.inputIngressFrameCounts.get(inputFrame.inputTargetKey) ?? 0;
    if (frameCount >= MAX_IN_FLIGHT_FRAMES_PER_SESSION) {
      context.send({
        type: "error",
        requestId: inputFrame.requestId,
        code: "input-overloaded",
        message: `Input target already has ${String(MAX_IN_FLIGHT_FRAMES_PER_SESSION)} in-flight frames`,
      });
      return { kind: "refused" };
    }
    this.inputIngressFrameCounts.set(inputFrame.inputTargetKey, frameCount + 1);
    let released = false;
    return {
      kind: "admitted",
      release: () => {
        if (released) {
          return;
        }
        released = true;
        const remainingFrameCount =
          (this.inputIngressFrameCounts.get(inputFrame.inputTargetKey) ?? 1) - 1;
        if (remainingFrameCount === 0) {
          this.inputIngressFrameCounts.delete(inputFrame.inputTargetKey);
        } else {
          this.inputIngressFrameCounts.set(inputFrame.inputTargetKey, remainingFrameCount);
        }
      },
    };
  }

  private logInvalidWebSpawn(frame: Record<string, unknown>, context: RouterHandlerContext): RouterHandlerContext {
    const correlation = { requestId: spawnLogRequestId(frame.requestId), connectionId: context.connectionId };
    const nodeId = frame.type === "agent.spawn" ? frame.nodeId : managedSpawnLogNode(frame.placement);
    logWebSpawn(this.diagnostics, "request", { ...correlation, ...spawnLogTarget(nodeId, frame.kind, frame.name) });
    return {
      ...context,
      send: reply => {
        if (reply.type === "error") logWebSpawn(this.diagnostics, "outcome", { ...correlation, outcome: reply.code });
        context.send(reply);
      },
    };
  }

  private async dispatchFrame(
    parsedValue: ParsedJsonFrame,
    context: RouterHandlerContext,
    receivedAt: number,
  ): Promise<void> {
    if (!parsedValue.ok) {
      context.send(parsedValue.error);
      return;
    }
    const requestId = requestIdFrom(parsedValue.value);
    const messageTypeValue = parsedValue.value.type;
    if (typeof messageTypeValue !== "string" || messageTypeValue.length === 0) {
      context.send(validationError("Message must carry a message type", "type", requestId));
      return;
    }
    if (!this.clientMessageTypes.has(messageTypeValue)) {
      context.send({
        type: "error",
        requestId,
        code: "unknown-message-type",
        message: `Unknown message type: ${messageTypeValue}`,
        fieldPath: "type",
      });
      return;
    }
    if (messageTypeValue === "hello") {
      context.send(validationError(
        "hello is only valid during the handshake phase",
        "type",
        requestId,
      ));
      return;
    }
    // Parsing strips unknown fields, so images on any other route silently vanish.
    if ("attachments" in parsedValue.value && messageTypeValue !== "session.prompt") {
      context.send(validationError(ONLY_PROMPTS_CARRY_IMAGES_TEXT, "attachments", requestId));
      return;
    }
    await this.dispatchKnownType(
      messageTypeValue as ClientMessageType,
      parsedValue.schemaResult,
      requestId,
      context,
      receivedAt,
    );
  }

  private dispatchUsage(frame: Record<string, unknown>, connection: SidecarConnection, deadline: number): void {
    const { socket, laneNodeId, revoked } = connection;
    const canReply = (): boolean => !this.closed
      && this.options.acceptingUsage?.() !== false
      && socket.readyState === WebSocket.OPEN
      && socket.bufferedAmount === 0
      && this.monotonicNow() < deadline
      && revoked?.aborted !== true
      && (laneNodeId === undefined || (revoked !== undefined && connection.laneCredentialCurrent?.() === true));
    if (!canReply()) return;

    const requestId = usageRequestId(frame.requestId);
    let reply: ServerMessage;
    if (laneNodeId === undefined && !isLiveOperator(connection) && !isLiveAutomation(connection)) {
      reply = { type: "error", code: "unauthorized", requestId, message: "Usage access denied" };
    } else if (laneNodeId !== undefined && !LANE_MESSAGE_TYPES.has("usage.get")) {
      reply = { type: "error", code: "unauthorized", requestId, message: "Usage access denied" };
    } else if (frame.type !== "usage.get" || !this.clientMessageTypes.has("usage.get")) {
      reply = { type: "error", code: "unknown-message-type", requestId, message: "Usage request unsupported" };
    } else {
      reply = this.readUsageReply(frame, requestId, canReply, laneNodeId !== undefined);
    }
    sendServerMessage(socket, reply, () => canReply()
      && (reply.type !== "usage.snapshot" || laneNodeId !== undefined || isLiveOperator(connection) || isLiveAutomation(connection)));
  }

  private balancerMachines(): BalancerMachines | undefined {
    try {
      return this.options.readBalancerMachines?.();
    } catch (error) {
      this.diagnostics(`usage: the balancer machines read failed (${error instanceof Error ? error.name : "unknown"})`);
      return undefined;
    }
  }

  private geminiUsage(limits: boolean): GeminiUsage | undefined {
    try {
      const gemini = this.options.readGeminiUsage?.({ limits });
      if (gemini === undefined) return undefined;
      const parsed = geminiUsageSchema.safeParse(gemini);
      if (parsed.success) return parsed.data;
      this.diagnostics(`usage: the Gemini read failed (${parsed.error.name})`);
      return undefined;
    } catch (error) {
      this.diagnostics(`usage: the Gemini read failed (${error instanceof Error ? error.name : "unknown"})`);
      return undefined;
    }
  }

  private museUsage(): MuseUsage | undefined {
    try {
      if (this.options.readMuseUsage === undefined) return undefined;
      const parsed = museUsageSchema.safeParse(this.options.readMuseUsage());
      if (parsed.success) return parsed.data;
      this.diagnostics(`usage: Muse read failed (${parsed.error.name})`);
    } catch (error) {
      this.diagnostics(`usage: Muse read failed (${error instanceof Error ? error.name : "unknown"})`);
    }
    return { status: "unavailable", reason: "failed" };
  }

  private usageSnapshot(read: UsageSnapshot, request: UsageGetMessage): ServerMessage {
    const { requestId } = request;
    const maxBytes = this.options.maxUsageSnapshotBytes ?? MAX_USAGE_SNAPSHOT_BYTES;
    // Older clients reject unknown members in the encoded snapshot.
    if (read.resetNews !== undefined && request.resetNews !== true) {
      read = { ...read };
      delete read.resetNews;
    } else if (read.resetNews !== undefined && request.museResetNews !== true) {
      read = { ...read, resetNews: { ...read.resetNews, announced: read.resetNews.announced.filter(provider => provider !== "musecode") } };
    }
    const base = encodeUsageSnapshot(read, maxBytes);
    if (base === undefined) return { type: "error", code: "internal", requestId, message: "Usage snapshot unavailable" };
    const limits = request.limits === true;
    const gemini = this.geminiUsage(limits);
    const withGemini = gemini === undefined ? read : { ...read, gemini };
    const snapshot = gemini === undefined ? base : encodeUsageSnapshot(withGemini, maxBytes);
    if (snapshot === undefined) return { type: "error", requestId, code: "reply-over-cap", message: "Usage reply too large" };
    const muse = limits && request.museUsage === true ? this.museUsage() : undefined;
    const withMuse = muse === undefined ? snapshot : encodeUsageSnapshot({ ...withGemini, muse }, maxBytes) ?? snapshot;
    const balancers = this.balancerMachines();
    return { type: "usage.snapshot", requestId, snapshot: withMuse, ...(balancers === undefined ? {} : { balancers }) };
  }

  private readUsageReply(
    frame: Record<string, unknown>, requestId: string | undefined, canReply: () => boolean, allowLimits: boolean,
  ): ServerMessage {
    const request = usageGetSchema.safeParse(frame);
    if (!request.success || "attachments" in frame) {
      return validationError("Invalid usage request", undefined, requestId);
    }
    if (request.data.version !== PROVIDER_USAGE_VERSION) {
      return { type: "error", code: "unknown-message-type", requestId, message: "Usage version unsupported" };
    }
    if (request.data.limits === true && !allowLimits) {
      return { type: "error", code: "unauthorized", requestId, message: "Usage access denied" };
    }
    if (this.options.readUsageSnapshot === undefined) {
      return { type: "error", code: "not-implemented", requestId, message: "Usage unavailable" };
    }
    try {
      const read = canReply() ? this.options.readUsageSnapshot() : undefined;
      if (read !== undefined) return this.usageSnapshot(read, request.data);
    } catch {
      // A failed snapshot read can carry source data in its exception.
    }
    return { type: "error", code: "internal", requestId, message: "Usage snapshot unavailable" };
  }

  private machineHealth(): Pick<FleetHealthSnapshotMessage, "laneCredentials" | "reviewCredentials" | "gatewayKeyFailures" | "disks"> {
    const laneCredentials = this.options.readLaneCredentials?.();
    const reviewCredentials = this.options.readReviewCredentials?.();
    const gatewayKeyFailures = this.options.readGatewayKeyFailures?.();
    const disks = this.options.readDisks?.();
    return {
      ...(laneCredentials === undefined ? {} : { laneCredentials }),
      ...(reviewCredentials === undefined ? {} : { reviewCredentials }),
      ...(gatewayKeyFailures === undefined ? {} : { gatewayKeyFailures }),
      ...(disks === undefined ? {} : { disks }),
    };
  }

  private async dispatchFleetHealth(
    parseResult: ReturnType<typeof clientMessageSchema.safeParse>,
    requestId: string | undefined,
    context: RouterHandlerContext,
  ): Promise<void> {
    const permitted = () => isLiveOperator(context) || isLiveAutomation(context);
    if (this.options.readFleetHealth === undefined) {
      context.send({ type: "error", requestId, code: "unknown-message-type", message: "Fleet Health unavailable" });
    } else if (!permitted()) {
      context.send({ type: "error", requestId, code: "unauthorized", message: "Operator sign-in required" });
    } else if (!parseResult.success || parseResult.data.type !== "fleet.health.get") {
      const fieldPath = parseResult.success ? "type" : parseResult.error.issues[0]?.path.map(String).join(".") || undefined;
      context.send(validationError("Invalid Fleet Health request", fieldPath, requestId));
    } else {
      let reply: ServerMessage;
      try {
        const readings = await this.options.readFleetHealth(usesBrowserDisplay(context));
        reply = { type: "fleet.health.snapshot", requestId: parseResult.data.requestId, version: "1", readings, ...this.machineHealth() };
      } catch {
        reply = { type: "error", requestId, code: "internal", message: "Fleet Health unavailable" };
      }
      if (!this.closed && context.revoked?.aborted !== true) {
        context.send(permitted() ? reply : { type: "error", requestId, code: "unauthorized", message: "Operator sign-in required" });
      }
    }
  }

  private async dispatchKnownType<TMessageType extends ClientMessageType>(
    messageType: TMessageType,
    parseResult: ReturnType<typeof clientMessageSchema.safeParse>,
    requestId: string | undefined,
    context: RouterHandlerContext,
    receivedAt: number,
  ): Promise<void> {
    if (context.revoked?.aborted === true) {
      return;
    }
    if (context.laneNodeId !== undefined && !LANE_MESSAGE_TYPES.has(messageType)) {
      context.send({
        type: "error",
        requestId,
        code: "unauthorized",
        message: `A lane connection cannot send ${messageType}`,
        fieldPath: "type",
      });
      return;
    }
    if (messageType === "fleet.health.get") {
      await this.dispatchFleetHealth(parseResult, requestId, context);
      return;
    }
    if (messageType === "fleet.join.answer") {
      await this.dispatchJoinAnswer(parseResult, requestId, context);
      return;
    }
    if ((messageType === "director.inbox.request" || messageType === "agent.inbox.request") && context.version < DIRECTOR_INBOX_PROTOCOL_VERSION_MIN) {
      const inbox = messageType === "director.inbox.request" ? "Director inbox" : "Agent inbox";
      context.send({ type: "error", requestId, code: "unknown-message-type", message: `${inbox} requires an updated peer` });
      return;
    }
    const disposition = this.options.dispositions[messageType];
    if (disposition === undefined || disposition.kind === "unsupported") {
      context.send({
        type: "error",
        requestId,
        code: "not-implemented",
        message: `Message type is not implemented: ${messageType}`,
        fieldPath: "type",
      });
      return;
    }
    if (!parseResult.success) {
      const firstIssue = parseResult.error.issues[0];
      context.send(validationError(
        firstIssue?.message ?? "Message validation failed",
        firstIssue?.path.map(String).join(".") || undefined,
        requestId,
      ));
      return;
    }
    let message = parseResult.data as Extract<ClientMessage, { type: TMessageType }>;
    if (context.laneNodeId !== undefined) {
      message = laneSenderTagged(message, context.laneNodeId);
    }
    try {
      const refusal = this.options.paneRefusal?.(message, context);
      if (refusal !== undefined) {
        context.send({ type: "error", requestId, ...refusal });
        return;
      }
      await disposition.handle(
        message,
        context,
        receivedAt,
      );
    } catch (error: unknown) {
      this.diagnostics(error);
      context.send({
        type: "error",
        requestId,
        code: "internal",
        message: INTERNAL_ERROR_MESSAGE,
      });
    }
  }

  private async dispatchJoinAnswer(
    parseResult: ReturnType<typeof clientMessageSchema.safeParse>,
    requestId: string | undefined,
    context: RouterHandlerContext,
  ): Promise<void> {
    if (context.joinAnswersEligible !== true || !isLiveOperator(context)) {
      context.send({ type: "error", requestId, code: "unauthorized", message: "Operator sign-in required" });
      return;
    }
    if (!parseResult.success || parseResult.data.type !== "fleet.join.answer") {
      context.send(validationError("Invalid join answer", "joinRequestId", requestId));
      return;
    }
    const message = parseResult.data;
    if ((message.role !== undefined || message.crew !== undefined) && !context.peerCapabilities.includes(JOIN_ANSWER_ROLE_CAPABILITY)) {
      context.send(validationError("Join roles are unavailable", "role", requestId));
      return;
    }
    let refused = false;
    const current = () => {
      refused = context.socketOpen?.() === false || !isLiveOperator(context);
      return !refused;
    };
    const result = await (this.options.pendingJoins?.answer(message.joinRequestId, message.decision, current, message)
      ?? Promise.resolve({ status: "failed" as const, reason: "Host unavailable" as const }));
    context.send(!refused
      ? { type: "fleet.join.result", requestId: message.requestId, joinRequestId: message.joinRequestId, ...result }
      : { type: "error", requestId, code: "unauthorized", message: "Operator sign-in required" });
  }
}

function eligibleJoinRecipient(connection: SidecarConnection): boolean {
  return connection.joinRequestsEligible === true
    && connection.laneNodeId === undefined
    && isLiveOperator(connection);
}

function eligibleJoinAnswerRecipient(connection: SidecarConnection): boolean {
  return eligibleJoinRecipient(connection)
    && connection.peerCapabilities.includes(JOIN_ANSWER_CAPABILITY);
}

/** The target's transcript then names the machine a lane prompt came from (CAI-3275). */
function laneSenderTagged<TMessage extends ClientMessage>(message: TMessage, nodeId: string): TMessage {
  return message.type === "session.prompt"
    ? { ...message, prompt: withLaneSender(message.prompt, nodeId) }
    : message;
}

function inputIngressFrameFrom(parsedValue: ParsedJsonFrame): InputIngressFrame | undefined {
  if (!parsedValue.ok) {
    return undefined;
  }
  const parseResult = parsedValue.schemaResult;
  if (!parseResult.success) {
    return undefined;
  }
  const message = parseResult.data;
  if (
    message.type !== "session.input"
    && message.type !== "session.prompt"
    && message.type !== "session.keys"
    && message.type !== "occurrence.keys"
    && message.type !== "terminal.keys"
  ) {
    return undefined;
  }
  return {
    requestId: message.requestId,
    inputTargetKey: message.type === "terminal.keys"
      ? JSON.stringify(["terminal", message.id])
      : message.type === "occurrence.keys"
      ? JSON.stringify(["occurrence", message.nodeId, message.occurrenceId])
      : JSON.stringify(["session", message.nodeId, message.sessionId]),
  };
}

function parseJsonObject(frame: QueuedFrame): ParsedJsonObject {
  if (frame.isBinary) {
    return { ok: false, error: validationError("Message must be a text JSON frame") };
  }
  let frameText: string;
  if (Array.isArray(frame.data)) {
    frameText = Buffer.concat(frame.data).toString("utf8");
  } else if (frame.data instanceof ArrayBuffer) {
    frameText = Buffer.from(frame.data).toString("utf8");
  } else {
    frameText = frame.data.toString("utf8");
  }
  let parsedValue: unknown;
  try {
    parsedValue = JSON.parse(frameText) as unknown;
  } catch {
    return { ok: false, error: validationError("Message must be valid JSON") };
  }
  if (typeof parsedValue !== "object" || parsedValue === null || Array.isArray(parsedValue)) {
    return { ok: false, error: validationError("Message must be a JSON object") };
  }
  return { ok: true, value: parsedValue as Record<string, unknown> };
}

function parseClientFrame(parsed: ParsedJsonObject): ParsedJsonFrame {
  if (!parsed.ok) return parsed;
  const { value } = parsed;
  if ((value.type === "agent.spawn" && "placement" in value)
    || (value.type === "agent.spawn.managed" && ("nodeId" in value || "setupCheck" in value))) {
    return { ok: false, error: validationError("Mixed spawn fields", "placement", requestIdFrom(value)) };
  }
  return { ok: true, value, schemaResult: clientMessageSchema.safeParse(value) };
}

function managedSpawnLogNode(placement: unknown): unknown {
  if (typeof placement !== "object" || placement === null || !("mode" in placement)) return undefined;
  if (placement.mode === "explicit" && "nodeId" in placement) return placement.nodeId;
  if (placement.mode !== "automatic" || !("confirmation" in placement)) return undefined;
  const confirmation = placement.confirmation;
  return typeof confirmation === "object" && confirmation !== null && "nodeId" in confirmation
    ? confirmation.nodeId : undefined;
}

function requestIdFrom(value: Record<string, unknown>): string | undefined {
  return typeof value.requestId === "string" && value.requestId.length > 0
    ? value.requestId
    : undefined;
}

function validationError(
  message: string,
  fieldPath?: string,
  requestId?: string,
): ErrorMessage {
  return {
    type: "error",
    requestId,
    code: "validation-failed",
    message,
    fieldPath,
  };
}

function sendServerMessage(socket: WebSocket, message: ServerMessage, canReply?: () => boolean): void {
  const parsedMessage = serverMessageSchema.parse(message);
  const payload = JSON.stringify(parsedMessage);
  if (message.type === "usage.snapshot" && Buffer.byteLength(payload) > MAX_USAGE_REPLY_BYTES) {
    sendServerMessage(socket, { type: "error", requestId: message.requestId, code: "reply-over-cap", message: "Usage reply too large" }, canReply);
  } else if ((message.type === "tracked-work.page.snapshot" && Buffer.byteLength(payload) > MAX_TRACKED_WORK_REPLY_BYTES)
    || (message.type === "tracked-work.summary.snapshot" && Buffer.byteLength(payload) > TRACKED_WORK_SUMMARY_FRAME_MAX_BYTES)
    || (message.type === "tracked-work.slice.snapshot" && Buffer.byteLength(payload) > TRACKED_WORK_SLICE_FRAME_MAX_BYTES)) {
    sendServerMessage(socket, { type: "error", requestId: message.requestId, code: "reply-over-cap", message: "Tracked work reply too large" }, canReply);
  } else if (socket.readyState === WebSocket.OPEN && canReply?.() !== false) {
    socket.send(payload);
  }
}

function sendServerMessageWithCompletion(
  socket: WebSocket,
  message: ServerMessage,
): Promise<void> {
  const parsedMessage = serverMessageSchema.parse(message);
  if (socket.readyState !== WebSocket.OPEN) {
    return Promise.reject(new Error("Cannot send a server message on a closed socket"));
  }
  return new Promise<void>((resolve, reject) => {
    const cleanup = (): void => {
      socket.off("error", handleError);
      socket.off("close", handleClose);
    };
    const settle = (error: Error | null | undefined): void => {
      cleanup();
      if (error === undefined || error === null) {
        resolve();
      } else {
        reject(error);
      }
    };
    const handleError = (error: Error): void => settle(error);
    const handleClose = (): void => {
      settle(new Error("Socket closed before the server message was sent"));
    };

    socket.once("error", handleError);
    socket.once("close", handleClose);
    try {
      socket.send(
        JSON.stringify(parsedMessage),
        (error?: Error) => settle(error),
      );
    } catch (error: unknown) {
      settle(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

function terminateServerSocket(
  socket: WebSocket,
  diagnostics: RouterDiagnostics,
  ownerId: string,
  reason: string,
): void {
  const diagnostic: RouterTerminationDiagnostic = {
    kind: "stalled-client-terminated",
    ownerId,
    reason,
  };
  diagnostics(diagnostic);
  socket.terminate();
}
