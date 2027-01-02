import { randomUUID } from "node:crypto";
import { debuglog } from "node:util";
import { readFile, stat } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import WebSocket from "ws";
import { isLoopbackBind, MAX_USAGE_REPLY_BYTES, PROTOCOL_VERSION_MAX, PROTOCOL_VERSION_MIN, serverMessageSchema, USAGE_LIMITS_POLL_MS, USAGE_LIMITS_WAIT_MS, USAGE_REQUEST_DEADLINE_MS, USAGE_TOTAL_DEADLINE_MS, type ClientMessage, type ServerMessage } from "@cairn/contract";
import { loadConfig, resolveConfigFilePath } from "@cairn/contract/config";
import { connectCauseRetryable, describeConnectCause, PLANE_DIAL_ATTEMPT_TIMEOUT_MS, retryConnect, systemRetryClock, type ConnectCause, type RetryClock } from "@cairn/contract/connect-retry";
import { decodeUsageSnapshot, isGeminiLimitsReading, LANE_UPLINK_PATH, machineSubprotocols, parseMachineCredential, PROVIDER_USAGE_VERSION, type UsageSnapshot } from "@cairn/contract/fleet";

import type { PlaneConnection } from "./plane-snapshot.ts";

export { awaitFeedSnapshot, type PlaneConnection } from "./plane-snapshot.ts";
export { CALLER_PANE_REFUSALS, callerPane } from "./caller-pane.ts";
export { createPaneCheck, PANE_CHECK_MILLISECONDS, type PaneCheck } from "./pane-check.ts";

export { closeLaneAndReport, findLane, laneKill, LaneLookupError, LANE_STOP_MILLISECONDS, OFFLINE_CODES, readLaneSnapshot } from "./lane-stop.ts";

export type PlaneEndpoint = Readonly<{
  url: string; origin: string; protocols: readonly string[];
  headers: Readonly<Record<string, string>>; credentialFiles: readonly string[];
  maxPayload?: number;
  /** The machine whose credential this is. */
  nodeId?: string;
}>;
export { PLANE_DIAL_ATTEMPT_TIMEOUT_MS };
export type PlaneDialOptions = Readonly<{ attemptTimeoutMs?: number | undefined }>;
export type OpenPlaneConnection = (endpoint: PlaneEndpoint, signal: AbortSignal) => Promise<PlaneConnection>;
type Waiter = { offer(message: ServerMessage): boolean; fail(error: Error): void };

/** A plane connection that ended, with the errno, upgrade status or close code when there was one. */
export class PlaneConnectionError extends Error {
  readonly connectCause: ConnectCause | undefined;
  constructor(message: string, connectCause: ConnectCause | undefined, options?: ErrorOptions) {
    super(message, options);
    this.connectCause = connectCause;
  }
}

/** Classifies a failed plane connection as refused or unreachable, shared by CLI and MCP callers. */
export function planeConnectFailure(error: unknown): "refused" | "host-unreachable" {
  const cause = error instanceof PlaneConnectionError ? error.connectCause : undefined;
  const denied = cause !== undefined && "status" in cause && (cause.status === 401 || cause.status === 403);
  return denied || (error instanceof Error && error.message.startsWith("plane refused the hello")) ? "refused" : "host-unreachable";
}

function connectFailure(diagnostic: string, cause: ConnectCause | undefined, options?: ErrorOptions): PlaneConnectionError {
  return new PlaneConnectionError(cause === undefined ? diagnostic : `${diagnostic} (${describeConnectCause(cause)})`, cause, options);
}

export function errnoCause(error: unknown): ConnectCause | undefined {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  if (typeof code === "string" && (Object.hasOwn(osConstants.errno, code) || connectCauseRetryable({ errno: code }))) {
    return { errno: code };
  }
  if (error instanceof AggregateError && error.errors.length > 0) {
    const causes = error.errors.map(errnoCause);
    if (causes.every((cause): cause is Readonly<{ errno: string }> => cause !== undefined && "errno" in cause)) {
      return causes.find(cause => !connectCauseRetryable(cause)) ?? causes[0];
    }
  }
  return undefined;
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

export async function openPlaneConnection(endpoint: PlaneEndpoint, signal: AbortSignal, options: PlaneDialOptions = {}): Promise<PlaneConnection> {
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
  const attemptAbort = new AbortController();
  const timerAbort = new AbortController();
  let attemptTimedOut = false;
  const attemptMs = Math.max(1, options.attemptTimeoutMs ?? PLANE_DIAL_ATTEMPT_TIMEOUT_MS);
  // Real wall timer so stepped retry clocks do not expire a live dial early.
  void systemRetryClock.wait(attemptMs, timerAbort.signal).then(() => {
    if (!timerAbort.signal.aborted) {
      attemptTimedOut = true;
      attemptAbort.abort(connectFailure(diagnostic, { errno: "ETIMEDOUT" }));
    }
  });
  const attemptSignal = AbortSignal.any([signal, attemptAbort.signal]);
  try {
    await new Promise<void>((resolve, reject) => {
      const dispose = (): void => {
        attemptSignal.removeEventListener("abort", onAbort);
        socket.off("open", onOpen); socket.off("error", onError); socket.off("close", onError);
      };
      const onAbort = (): void => { dispose(); reject(asError(attemptSignal.reason)); };
      const onOpen = (): void => { dispose(); resolve(); };
      const onError = (): void => { dispose(); reject(closed ?? new Error(diagnostic)); };
      if (attemptSignal.aborted) { onAbort(); return; }
      attemptSignal.addEventListener("abort", onAbort, { once: true });
      socket.once("open", onOpen); socket.once("error", onError); socket.once("close", onError);
    });
    connection.send({ type: "hello", requestId: "lane-start-hello",
      protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX }, capabilities: [] });
    await waitFor(message => {
      if (message.type === "hello.ack") return true;
      if (message.type === "error" && message.requestId === "lane-start-hello") throw new Error(`plane refused the hello: ${message.code}: ${message.message}`);
      return undefined;
    }, attemptSignal);
    return connection;
  } catch (error) {
    socket.terminate();
    if (attemptTimedOut && !signal.aborted) throw connectFailure(diagnostic, { errno: "ETIMEDOUT" }, { cause: error });
    throw error;
  } finally {
    timerAbort.abort();
  }
}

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
  attemptTimeoutMs?: number;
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
  const { attemptTimeoutMs } = options;
  const open = options.open ?? (attemptTimeoutMs === undefined
    ? openPlaneConnection
    : (target: PlaneEndpoint, openSignal: AbortSignal) => openPlaneConnection(target, openSignal, { attemptTimeoutMs }));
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

export { USAGE_LIMITS_POLL_MS, USAGE_LIMITS_WAIT_MS, USAGE_TOTAL_DEADLINE_MS };

const isTimeoutAbort = (reason: unknown): boolean =>
  typeof reason === "object" && reason !== null && "name" in reason && reason.name === "TimeoutError";

export type UsageReadOptions = Readonly<{
  limits?: boolean;
  clock?: RetryClock;
  questionMs?: number;
  totalMs?: number;
  intervalMs?: number;
  timeoutSignal?: (milliseconds: number) => AbortSignal;
}>;

export type UsageReadResult =
  | Readonly<{ ok: true; snapshot: UsageSnapshot }>
  | Readonly<{ ok: false; kind: "error"; reply: Extract<ServerMessage, { type: "error" }> }>
  | Readonly<{ ok: false; kind: "invalid-reply" }>
  | Readonly<{ ok: false; kind: "no-answer"; error: Error }>;

async function askUsageOnce(
  plane: PlaneConnection, limits: boolean, signal: AbortSignal, questionMs: number,
): Promise<UsageReadResult & { timedOut?: true }> {
  if (signal.aborted) return { ok: false, kind: "no-answer", error: asError(signal.reason) };
  const requestId = randomUUID();
  const fromIndex = plane.history().length;
  const questionAbort = new AbortController();
  const timerAbort = new AbortController();
  let timedOut = false;
  // Uses the real wall timer so stepped test clocks never fire the per-question cutoff early.
  void systemRetryClock.wait(Math.max(1, questionMs), timerAbort.signal).then(() => {
    if (!timerAbort.signal.aborted) {
      timedOut = true;
      questionAbort.abort(new Error("Usage request timed out"));
    }
  });
  const combined = AbortSignal.any([signal, questionAbort.signal]);
  try {
    plane.send({ type: "usage.get", requestId, version: PROVIDER_USAGE_VERSION, resetNews: true, museResetNews: true,
      ...(limits ? { limits: true, museUsage: true } : {}) });
    const reply = await plane.waitFor(
      message => "requestId" in message && message.requestId === requestId ? message : undefined,
      combined,
      fromIndex,
    );
    if (reply.type === "error") return { ok: false, kind: "error", reply };
    if (reply.type !== "usage.snapshot") return { ok: false, kind: "invalid-reply" };
    const snapshot = decodeUsageSnapshot(reply.snapshot);
    return snapshot === undefined ? { ok: false, kind: "invalid-reply" } : { ok: true, snapshot };
  } catch (error) {
    return {
      ok: false, kind: "no-answer", error: asError(error),
      ...(timedOut && !signal.aborted ? { timedOut: true as const } : {}),
    };
  } finally {
    timerAbort.abort();
  }
}

function retryableUsageTimeout(
  outcome: UsageReadResult & { timedOut?: true }, plane: PlaneConnection, signal: AbortSignal,
): boolean {
  return !signal.aborted && outcome.timedOut === true && plane.closedError() === undefined;
}

function usagePollPause(started: number, intervalMs: number, until: number, after: number): number | undefined {
  const left = until - after;
  if (left <= 0) return undefined;
  const pause = Math.max(0, started + intervalMs - after);
  return pause >= left ? undefined : pause;
}

function limitsReading(snapshot: UsageSnapshot): boolean {
  return isGeminiLimitsReading(snapshot.gemini) || (snapshot.muse?.status === "unavailable" && snapshot.muse.reason === "reading");
}

/**
 * Reads account usage over one open plane connection. With `limits: true`, asks up to once a second
 * (5 s per question, 20 s total) until Gemini and Muse limits settle, returning the last good snapshot.
 */
export async function readPlaneUsageOnConnection(
  plane: PlaneConnection, signal: AbortSignal, options: UsageReadOptions = {},
): Promise<UsageReadResult> {
  const limits = options.limits === true;
  const clock = options.clock ?? systemRetryClock;
  const questionMs = options.questionMs ?? USAGE_REQUEST_DEADLINE_MS;
  if (!limits) return askUsageOnce(plane, false, signal, questionMs);

  const until = clock.now() + (options.totalMs ?? USAGE_LIMITS_WAIT_MS);
  const intervalMs = options.intervalMs ?? USAGE_LIMITS_POLL_MS;
  let lastGood: UsageSnapshot | undefined;
  let lastFailure: UsageReadResult | undefined;

  while (!signal.aborted && clock.now() < until) {
    const started = clock.now();
    const outcome = await askUsageOnce(plane, true, signal, Math.min(questionMs, until - started));
    if (outcome.ok) {
      lastGood = outcome.snapshot;
      if (!limitsReading(outcome.snapshot)) return outcome;
    } else {
      lastFailure = outcome;
      // Only a per-question timeout on an open connection retries; refusals and closes settle at once.
      if (!retryableUsageTimeout(outcome, plane, signal)) break;
    }
    const pause = usagePollPause(started, intervalMs, until, clock.now());
    if (pause === undefined) break;
    if (pause > 0) await clock.wait(pause, signal);
  }
  if (lastGood !== undefined && (!signal.aborted || isTimeoutAbort(signal.reason))) {
    return { ok: true, snapshot: lastGood };
  }
  if (signal.aborted) return { ok: false, kind: "no-answer", error: asError(signal.reason) };
  return lastFailure ?? { ok: false, kind: "no-answer", error: new Error("Usage request timed out") };
}

/** One read of the fleet's account usage over this machine's own plane credential. */
export async function readPlaneUsage(
  environment: NodeJS.ProcessEnv, signal: AbortSignal, options: UsageReadOptions = {},
): Promise<UsageSnapshot> {
  const connectSignal = AbortSignal.any([signal, options.timeoutSignal?.(USAGE_REQUEST_DEADLINE_MS) ?? AbortSignal.timeout(USAGE_REQUEST_DEADLINE_MS)]);
  const endpoint = await loadLanePlaneEndpoint(environment, connectSignal, MAX_USAGE_REPLY_BYTES);
  const plane = await openPlaneConnectionWithRetry(endpoint, connectSignal, options.clock === undefined ? {} : { clock: options.clock });
  try {
    const waitSignal = options.limits === true
      ? AbortSignal.any([signal, options.timeoutSignal?.(USAGE_LIMITS_WAIT_MS) ?? AbortSignal.timeout(USAGE_LIMITS_WAIT_MS)])
      : signal;
    const result = await readPlaneUsageOnConnection(plane, waitSignal, options);
    if (result.ok) return result.snapshot;
    if (result.kind === "error") {
      throw new Error(result.reply.code === "reply-over-cap" ? "Usage reply too large" : "Plane refused the usage request");
    }
    if (result.kind === "invalid-reply") throw new Error("Plane returned an invalid usage snapshot");
    throw result.error;
  } finally {
    plane.close("terminate");
  }
}
