import { debuglog } from "node:util";
import { readFile, stat } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import WebSocket from "ws";
import { isLoopbackBind, PROTOCOL_VERSION_MAX, PROTOCOL_VERSION_MIN, serverMessageSchema, SIDECAR_AUTH_SUBPROTOCOL, SIDECAR_TOKEN_SUBPROTOCOL_PREFIX, SIDECAR_WEBSOCKET_PATH, type ClientMessage, type ServerMessage } from "@cairn/contract";
import { loadConfig, resolveConfigFilePath, type CairnConfig } from "@cairn/contract/config";
import { connectCauseRetryable, describeConnectCause, retryConnect, systemRetryClock, type ConnectCause, type RetryClock } from "@cairn/contract/connect-retry";
import { LANE_UPLINK_PATH, machineSubprotocols, parseMachineCredential } from "@cairn/contract/fleet";

export type PlaneEndpoint = Readonly<{
  url: string; origin: string; protocols: readonly string[];
  headers: Readonly<Record<string, string>>; credentialFiles: readonly string[];
  maxPayload?: number;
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

function connectFailure(diagnostic: string, cause: ConnectCause | undefined): PlaneConnectionError {
  return new PlaneConnectionError(cause === undefined ? diagnostic : `${diagnostic} (${describeConnectCause(cause)})`, cause);
}

function errnoCause(error: unknown): ConnectCause | undefined {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  return typeof code === "string" && Object.hasOwn(osConstants.errno, code) ? { errno: code } : undefined;
}

export function hostPlaneCredentialPath({ daemon, sidecar }: CairnConfig): string {
  const self = sidecar.fleet?.machines.find(row => row.nodeId === daemon.nodeId);
  if (self === undefined) throw new Error("Host fleet credential is missing.");
  return self.credentialPath;
}

export function hostPlaneEndpoint(
  { daemon, sidecar }: CairnConfig, configPath: string, credentialPath: string, credentialText: string,
): PlaneEndpoint {
  if (!["127.0.0.1", "::1"].includes(sidecar.bindHost) || sidecar.port === 0) throw new Error("Host sidecar must use loopback.");
  const origin = sidecar.allowedOrigins[0];
  const token = sidecar.authToken.reveal();
  if (origin === undefined || !token.trim()) throw new Error("Host sidecar authentication is missing.");
  const credential = parseMachineCredential(parsePlaneConfigJson(credentialText));
  if (credential.nodeId !== daemon.nodeId) throw new Error("Host fleet credential belongs to another machine.");
  const [, machineCredential] = machineSubprotocols(credential.secret);
  if (machineCredential === undefined) throw new Error("Host fleet credential is unavailable.");
  const host = sidecar.bindHost === "::1" ? "[::1]" : sidecar.bindHost;
  return {
    url: `ws://${host}:${sidecar.port}${SIDECAR_WEBSOCKET_PATH}`, origin,
    credentialFiles: [configPath, credentialPath], headers: { Origin: origin },
    protocols: [SIDECAR_AUTH_SUBPROTOCOL, SIDECAR_TOKEN_SUBPROTOCOL_PREFIX + Buffer.from(token).toString("base64url"),
      machineCredential],
  };
}

export function parsePlaneConfigJson(text: string): unknown {
  try { return JSON.parse(text) as unknown; }
  // eslint-disable-next-line preserve-caught-error -- Parsing diagnostics can contain credential text.
  catch { throw new Error("Host configuration or credential is malformed."); }
}

export async function loadLanePlaneEndpoint(environment: NodeJS.ProcessEnv, signal: AbortSignal, maxPayload: number): Promise<PlaneEndpoint> {
  const configPath = resolveConfigFilePath(environment);
  if (!(await stat(configPath)).isFile()) throw new Error("Cairn config must be a regular file");
  const { connector } = await loadConfig({ environment, configPath, onWarning: () => undefined });
  const uplink = connector?.uplink;
  if (uplink === undefined) throw new Error("Connector uplink is missing");
  const url = new URL(LANE_UPLINK_PATH, uplink.url);
  const loopback = isLoopbackBind(url.hostname.replace(/^\[|\]$/gu, ""));
  if (url.username || url.password || (url.protocol !== "wss:" && !(url.protocol === "ws:" && loopback))) {
    throw new Error("Connector uplink requires TLS outside loopback");
  }
  if (!(await stat(uplink.credentialPath)).isFile()) throw new Error("Lane credential must be a regular file");
  const text = await readFile(uplink.credentialPath, { encoding: "utf8", signal });
  const credential = parseMachineCredential(JSON.parse(text));
  return { url: url.href, origin: url.origin, protocols: machineSubprotocols(credential.secret), headers: {},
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
