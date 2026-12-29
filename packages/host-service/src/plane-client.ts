import { randomUUID } from "node:crypto";
import { debuglog } from "node:util";
import { readFile, stat } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import WebSocket from "ws";
import { isLoopbackBind, MAX_USAGE_REPLY_BYTES, PROTOCOL_VERSION_MAX, PROTOCOL_VERSION_MIN, serverMessageSchema, type ClientMessage, type ServerMessage } from "@cairn/contract";
import { loadConfig, resolveConfigFilePath } from "@cairn/contract/config";
import { connectCauseRetryable, describeConnectCause, retryConnect, systemRetryClock, type ConnectCause, type RetryClock } from "@cairn/contract/connect-retry";
import { decodeUsageSnapshot, LANE_UPLINK_PATH, machineSubprotocols, parseMachineCredential, PROVIDER_USAGE_VERSION, type UsageSnapshot } from "@cairn/contract/fleet";

export { CALLER_PANE_REFUSALS, callerPane } from "./caller-pane.ts";
export { createPaneCheck, PANE_CHECK_MILLISECONDS, type PaneCheck } from "./pane-check.ts";

export type PlaneEndpoint = Readonly<{
  url: string; origin: string; protocols: readonly string[];
  headers: Readonly<Record<string, string>>; credentialFiles: readonly string[];
  maxPayload?: number;
  /** The machine whose credential this is. */
  nodeId?: string;
}>;
export type PlaneConnection = Readonly<{
  send(message: ClientMessage): void;
  history(): readonly ServerMessage[];
  waitFor<Value>(match: (message: ServerMessage) => Value | undefined, signal: AbortSignal, fromIndex?: number): Promise<Value>;
  closedError(): Error | undefined;
  close(mode?: "terminate"): void;
}>;
export type OpenPlaneConnection = (endpoint: PlaneEndpoint, signal: AbortSignal) => Promise<PlaneConnection>;
type Waiter = { offer(message: ServerMessage): boolean; fail(error: Error): void };

/** A plane connection that ended, with the errno, upgrade status or close code when there was one. */
export class PlaneConnectionError extends Error {
  readonly connectCause: ConnectCause | undefined;
  constructor(message: string, connectCause: ConnectCause | undefined) { super(message); this.connectCause = connectCause; }
}

/** Classifies a failed plane connection as refused or unreachable, shared by CLI and MCP callers. */
export function planeConnectFailure(error: unknown): "refused" | "host-unreachable" {
  const cause = error instanceof PlaneConnectionError ? error.connectCause : undefined;
  const denied = cause !== undefined && "status" in cause && (cause.status === 401 || cause.status === 403);
  return denied || (error instanceof Error && error.message.startsWith("plane refused the hello")) ? "refused" : "host-unreachable";
}

function connectFailure(diagnostic: string, cause: ConnectCause | undefined): PlaneConnectionError {
  return new PlaneConnectionError(cause === undefined ? diagnostic : `${diagnostic} (${describeConnectCause(cause)})`, cause);
}

function errnoCause(error: unknown): ConnectCause | undefined {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  return typeof code === "string" && Object.hasOwn(osConstants.errno, code) ? { errno: code } : undefined;
}

export async function loadLanePlaneEndpoint(environment: NodeJS.ProcessEnv, signal: AbortSignal, maxPayload: number, target = LANE_UPLINK_PATH): Promise<PlaneEndpoint> {
  const configPath = resolveConfigFilePath(environment);
  if (!(await stat(configPath)).isFile()) throw new Error("Cairn config must be a regular file");
  const { connector } = await loadConfig({ environment, configPath, onWarning: () => undefined });
  const uplink = connector?.uplink;
  if (uplink === undefined) throw new Error("Connector uplink is missing");
  const url = new URL(target, uplink.url);
  const loopback = isLoopbackBind(url.hostname.replace(/^\[|\]$/gu, ""));
  if (url.username || url.password || (url.protocol !== "wss:" && !(url.protocol === "ws:" && loopback))) {
    throw new Error("Connector uplink requires TLS outside loopback");
  }
  if (!(await stat(uplink.credentialPath)).isFile()) throw new Error("Lane credential must be a regular file");
  const text = await readFile(uplink.credentialPath, { encoding: "utf8", signal });
  const credential = parseMachineCredential(JSON.parse(text));
  return { url: url.href, origin: url.origin, protocols: machineSubprotocols(credential.secret), headers: {}, nodeId: credential.nodeId,
    credentialFiles: [uplink.credentialPath], maxPayload };
}

export const openPlaneConnection: OpenPlaneConnection = async (endpoint, signal) => {
  signal.throwIfAborted();
  if (["http", "https", "net", "tls"].some(scope => debuglog(scope).enabled)) {
    throw new Error("Disable network debug logging for plane connections");
  }
  const diagnostic = `plane connection to ${endpoint.url} failed with the credentials in ${endpoint.credentialFiles.join(" and ")}`;
  let socket: WebSocket;
  try {
    socket = new WebSocket(endpoint.url, [...endpoint.protocols], {
      headers: { ...endpoint.headers },
      ...(endpoint.maxPayload === undefined ? {} : { maxPayload: endpoint.maxPayload }),
    });
  }
  // eslint-disable-next-line preserve-caught-error -- openPlaneConnection hides vendor details from a credential-bearing connection.
  catch { throw new Error(diagnostic); }
  const received: ServerMessage[] = [];
  const waiters = new Set<Waiter>();
  let closed: Error | undefined;
  let unreadableFrames = 0;
  const fail = (error: Error): void => {
    closed ??= error;
    for (const waiter of waiters) waiter.fail(closed);
    waiters.clear();
  };
  socket.on("message", data => {
    let raw: unknown;
    try { raw = JSON.parse((Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data instanceof ArrayBuffer ? new Uint8Array(data) : data)).toString("utf8")); }
    catch { unreadableFrames += 1; return; }
    const parsed = serverMessageSchema.safeParse(raw);
    if (!parsed.success) { unreadableFrames += 1; return; }
    received.push(parsed.data);
    for (const waiter of [...waiters]) if (waiter.offer(parsed.data)) waiters.delete(waiter);
  });
  socket.on("unexpected-response", (_request, response) => {
    fail(connectFailure(diagnostic, { status: response.statusCode ?? 0 }));
    socket.terminate();
  });
  socket.on("error", error => fail(connectFailure(diagnostic, errnoCause(error))));
  socket.on("close", (code, reason) => fail(new PlaneConnectionError(
    `plane connection closed (${code}${reason.length > 0 ? `: ${reason.toString()}` : ""})`, { close: code })));
  const waitFor: PlaneConnection["waitFor"] = (match, waitSignal, fromIndex = 0) => {
    for (const message of received.slice(fromIndex)) {
      try { const result = match(message); if (result !== undefined) return Promise.resolve(result); }
      catch (error) { return Promise.reject(asError(error)); }
    }
    if (closed !== undefined) return Promise.reject(closed);
    return new Promise((resolve, reject) => {
      const onAbort = (): void => {
        waiters.delete(waiter);
        const reason = waitSignal.reason instanceof Error ? waitSignal.reason.message : String(waitSignal.reason);
        reject(new Error(`${reason}${unreadableFrames === 0 ? "" : `; ${unreadableFrames} plane frames failed validation`}`));
      };
      const waiter: Waiter = {
        offer: message => {
          try {
            const result = match(message);
            if (result === undefined) return false;
            waitSignal.removeEventListener("abort", onAbort);
            resolve(result);
          } catch (error) { waitSignal.removeEventListener("abort", onAbort); reject(asError(error)); }
          return true;
        },
        fail: error => { waitSignal.removeEventListener("abort", onAbort); reject(error); },
      };
      if (waitSignal.aborted) { onAbort(); return; }
      waitSignal.addEventListener("abort", onAbort, { once: true });
      waiters.add(waiter);
    });
  };
  const connection: PlaneConnection = {
    send: message => socket.send(JSON.stringify(message)), history: () => [...received], waitFor,
    closedError: () => closed,
    close: mode => {
      fail(new Error("plane connection closed"));
      if (mode === "terminate") socket.terminate();
      else socket.close();
    },
  };
  try {
    await new Promise<void>((resolve, reject) => {
      const dispose = (): void => {
        signal.removeEventListener("abort", onAbort);
        socket.off("open", onOpen); socket.off("error", onError); socket.off("close", onError);
      };
      const onAbort = (): void => { dispose(); reject(asError(signal.reason)); };
      const onOpen = (): void => { dispose(); resolve(); };
      const onError = (): void => { dispose(); reject(closed ?? new Error(diagnostic)); };
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener("abort", onAbort, { once: true });
      socket.once("open", onOpen); socket.once("error", onError); socket.once("close", onError);
    });
    connection.send({ type: "hello", requestId: "lane-start-hello",
      protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX }, capabilities: [] });
    await waitFor(message => {
      if (message.type === "hello.ack") return true;
      if (message.type === "error" && message.requestId === "lane-start-hello") throw new Error(`plane refused the hello: ${message.code}: ${message.message}`);
      return undefined;
    }, signal);
    return connection;
  } catch (error) { socket.terminate(); throw error; }
};

/** Sends a request and resolves with the first later message that carries its requestId. */
export function sendAndWait(plane: PlaneConnection, request: ClientMessage & { requestId: string }, signal: AbortSignal,
  isReply: (message: ServerMessage) => boolean = () => true): Promise<ServerMessage> {
  const fromIndex = plane.history().length;
  plane.send(request);
  return plane.waitFor(message =>
    "requestId" in message && message.requestId === request.requestId && isReply(message) ? message : undefined, signal, fromIndex);
}

export type PlaneRetryOptions = Readonly<{
  clock?: RetryClock;
  open?: OpenPlaneConnection;
  /** Receives one progress line per retry once the wait passes two seconds. */
  report?: (line: string) => void;
}>;

/** The progress line for one connect retry, once the wait has passed two seconds. */
export function planeWaitLine(cause: string, elapsedMilliseconds: number): string | undefined {
  return elapsedMilliseconds < 2_000 ? undefined : `cairn: waiting for the plane: ${cause} (${wholeSeconds(elapsedMilliseconds)}s)`;
}

/**
 * Opens a plane connection, waiting out a restarting plane for about 15 s. Every retried failure
 * happens before the hello ack, so no request has been sent on that connection.
 */
export async function openPlaneConnectionWithRetry(endpoint: PlaneEndpoint, signal: AbortSignal,
  options: PlaneRetryOptions = {}): Promise<PlaneConnection> {
  const open = options.open ?? openPlaneConnection;
  const clock = options.clock ?? systemRetryClock;
  const started = clock.now();
  let retried = false;
  const result = await retryConnect(
    () => open(endpoint, signal).then(connection => ({ connection }), (error: unknown) => ({ error: asError(error) })),
    attempt => {
      if (!("error" in attempt) || !(attempt.error instanceof PlaneConnectionError)) return undefined;
      const cause = attempt.error.connectCause;
      return cause !== undefined && connectCauseRetryable(cause) ? describeConnectCause(cause) : undefined;
    },
    { clock, signal, onRetry: (cause, elapsed) => {
      retried = true;
      const line = planeWaitLine(cause, elapsed);
      if (line !== undefined) options.report?.(line);
    } },
  );
  if ("connection" in result) return result.connection;
  if (!retried) throw result.error;
  throw new PlaneConnectionError(`${result.error.message}; gave up after ${wholeSeconds(clock.now() - started)}s`,
    result.error instanceof PlaneConnectionError ? result.error.connectCause : undefined);
}

function wholeSeconds(milliseconds: number): string {
  return String(Math.floor(milliseconds / 1_000));
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/** Subscribes to the agent feed and resolves once the feed's initial replay is in the plane's history. */
export async function awaitFeedSnapshot(plane: PlaneConnection, { feedId, fenceId, nodeId, signal, fromIndex, onFeedError }: Readonly<{
  feedId: string; fenceId: string; nodeId: string; signal: AbortSignal; fromIndex?: number;
  onFeedError?: (message: Extract<ServerMessage, { type: "error" }>) => Error;
}>): Promise<void> {
  plane.send({ type: "agent.feed.subscribe", requestId: feedId });
  // The plane answers this release after the feed's initial replay, so its reply fences the snapshot.
  plane.send({ type: "lease.release", requestId: fenceId, nodeId, sessionId: fenceId, epoch: 1 });
  await plane.waitFor(message => {
    if (onFeedError !== undefined && message.type === "error" && message.requestId === feedId) throw onFeedError(message);
    return "requestId" in message && message.requestId === fenceId ? true : undefined;
  }, signal, fromIndex);
}

/** One read of the fleet's account usage over this machine's own plane credential. */
export async function readPlaneUsage(environment: NodeJS.ProcessEnv, signal: AbortSignal): Promise<UsageSnapshot> {
  const endpoint = await loadLanePlaneEndpoint(environment, signal, MAX_USAGE_REPLY_BYTES);
  const plane = await openPlaneConnection(endpoint, signal);
  try {
    signal.throwIfAborted();
    const requestId = randomUUID();
    const fromIndex = plane.history().length;
    plane.send({ type: "usage.get", requestId, version: PROVIDER_USAGE_VERSION });

    const snapshot = await plane.waitFor(message => {
      if (!("requestId" in message) || message.requestId !== requestId) return undefined;
      if (message.type === "error") throw new Error("Plane refused the usage request");
      if (message.type !== "usage.snapshot") return undefined;
      const decoded = decodeUsageSnapshot(message.snapshot);
      if (decoded === undefined) throw new Error("Plane returned an invalid usage snapshot");
      return decoded;
    }, signal, fromIndex);
    signal.throwIfAborted();
    return snapshot;
  } finally {
    plane.close("terminate");
  }
}
