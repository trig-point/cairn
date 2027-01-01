import { spawn } from "node:child_process";
import { bindPaidLaunch, paidLaunchBinding, recordNoLaunch, releaseReviewProcess, reviewProcessCommand, type SeatLaunchRecord, type SeatProcessGate } from "./seat-cli-process.ts";
import { closeSync, lstatSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { yoRefusalReason } from "@cairn/contract/review-panel";
import { gatewayConnectionBroke, parseRetryHintFromBody } from "./core/rate-limit-retry.ts";
import { fileURLToPath } from "node:url";
import {
  credentialEndpoint, credentialTempLocation, openCredentialHeader, privateCredentialDirectory, SeatRouteUnavailable, verifyPrivateAccess,
  type CredentialKind,
} from "./seat-credential.ts";
import { listenerFailureReason, LISTENER_CLOSED_EXIT, LISTENER_NOT_SENT_EXIT, LISTENER_UNCONFIRMED_EXIT,
  LISTENER_UNCONFIRMED_MESSAGE, OWNER_CEILING_MS } from "./seat-listener-owner.ts";
import { windowsDirectory } from "./windows-directory.ts";
import { apiStageBudgetMs } from "./review-time-limits.ts";
import { WINDOWS_OWNER_CEILING_MS } from "./seat-listener-owner-windows.ts";
import { runWindowsReviewJob } from "./review-job-windows.ts";

export { SeatRouteUnavailable };
export class SeatRequestNotSent extends SeatRouteUnavailable {}
export class SeatConnectionClosedBeforeSend extends SeatRequestNotSent {
  readonly [gatewayConnectionBroke] = true;
}
class SeatConnectionBroken extends SeatRouteUnavailable {
  readonly [gatewayConnectionBroke] = true;
}

function brokenCurlConnection(code: number | null, chunks: readonly Buffer[]): boolean {
  if (code !== 18 && code !== 52 && code !== 55 && code !== 56) return false;
  // A partial refusal must not become a retryable connection failure.
  let output = Buffer.concat(chunks).toString("utf8");
  for (;;) {
    const status = Number(/^HTTP\/\S+ ([1-5]\d{2})(?: |\r)/u.exec(output)?.[1]);
    if (status >= 300) return false;
    const headerEnd = output.indexOf("\r\n\r\n");
    if (headerEnd === -1) return true;
    output = output.slice(headerEnd + 4);
    if (status >= 200 || !Number.isFinite(status)) break;
  }
  return !/^data:[ \t]*\{[ \t]*"error"[ \t]*:/mu.test(output);
}

/** The request's job lost its receipt, so this transport sends nothing more. */
export class SeatReceiptLost extends SeatRouteUnavailable { constructor() { super("Seat route could not be reached"); } }
/** The listener owner could not be confirmed, so the bearer was never written. */
export class SeatListenerUnconfirmed extends SeatRequestNotSent {}
function listenerRefusal(code: number | null): SeatListenerUnconfirmed | undefined {
  const reason = listenerFailureReason(code);
  if (code !== LISTENER_UNCONFIRMED_EXIT && reason === undefined) return undefined;
  return new SeatListenerUnconfirmed(`${LISTENER_UNCONFIRMED_MESSAGE}${reason === undefined ? "" : `: ${reason}`}`);
}
export class SeatGatewayRejected extends SeatRouteUnavailable {
  readonly status = 401;
  readonly code: string | undefined;
  constructor(code: string | undefined) { super("Seat route rejected access"); this.code = code; }
}

const listenerGuard = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./seat-listener-guard.mts" : "./seat-listener-guard.mjs", import.meta.url));

const noSocket = () => {};
// macOS holds a Unix socket path in 104 bytes, terminator included.
const MAX_SOCKET_PATH_BYTES = 103;

function removal(directory: string) {
  return () => {
    // A throwing callback would end this process, so a leftover private directory is reported instead.
    try { rmSync(directory, { recursive: true, force: true }); } catch { process.emitWarning("Seat relay directory could not be removed"); }
  };
}

function relayDirectory(): string {
  const temp = credentialTempLocation();
  if (Buffer.byteLength(join(temp, "csl-XXXXXX", "s")) > MAX_SOCKET_PATH_BYTES) throw new SeatRouteUnavailable("Seat relay path is too long");
  // Curl resolves the relay path after the owner check, so no ancestor ACL may let another account replace it.
  for (let ancestor = temp; ; ancestor = dirname(ancestor)) {
    verifyPrivateAccess(ancestor, true);
    if (dirname(ancestor) === ancestor) break;
  }
  const directory = mkdtempSync(join(temp, "csl-"));
  try { privateCredentialDirectory(directory); }
  catch (error) { removal(directory)(); throw error; }
  return directory;
}

// Plain HTTP runs curl behind the guard, over a private Unix socket this process creates and removes.
function curlLaunch(endpoint: string, protocol: string, curlArguments: string[], ownerCeilingMs: number) {
  if (protocol === "https") return { command: "/usr/bin/curl", args: curlArguments, removeSocket: noSocket, guarded: false };
  const url = new URL(endpoint);
  let directory: string;
  try { directory = relayDirectory(); }
  catch (error) {
    // A relay that could not be prepared sent nothing, whatever the filesystem error was.
    throw error instanceof SeatRouteUnavailable ? error : new SeatRouteUnavailable("Seat relay could not be prepared");
  }
  return { command: process.execPath, args: [listenerGuard, url.hostname.replace(/^\[|\]$/gu, ""), url.port || "80",
    directory, String(ownerCeilingMs), "--", "/usr/bin/curl", ...curlArguments], removeSocket: removal(directory), guarded: true };
}

const PROVIDER_IDLE_MS = 20 * 60 * 1000;
const DRAIN_MS = 3_000;
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const curlExecutable = "curl" + ".exe";

export function windowsCurlDirectory(): string {
  const root = process.env.SystemRoot;
  if (!root || !/^[a-z]:\\/iu.test(root) || !isAbsolute(root)) throw new SeatRouteUnavailable("Windows SystemRoot is unavailable");
  try {
    const directory = windowsDirectory(join(root, "System32"));
    const report = process.report.getReport() as { sharedObjects: string[] };
    if (!report.sharedObjects.some(path => path.toLowerCase() === join(directory, "ntdll.dll").toLowerCase())) {
      throw new Error("SystemRoot does not match the loaded system directory");
    }
    if (!lstatSync(join(directory, curlExecutable)).isFile()) throw new Error("Expected a system executable");
    return directory;
  } catch (cause) { throw new SeatRouteUnavailable("Windows system curl is unavailable", { cause }); }
}

type WindowsTransport = { cwd: string; deadline: number; start?: Parameters<typeof runWindowsReviewJob>[2] };
type SeatTransportOptions = { readonly ownerCeilingMs?: number | undefined;
  /** When the caller's budget ends, in wall time. */
  readonly deadline?: number | undefined };
// curl's own limit comes after the owner's timer; it ends a request whose owner was killed.
const postMarginSeconds = 5;
const postLimitSeconds = (deadline: number) => Math.ceil(Math.max(0, deadline - Date.now()) / 1_000) + postMarginSeconds;

export interface CredentialProviderRoute {
  readonly kind: CredentialKind;
  readonly baseUrl: string;
  /** Private per-run file from the credential owner, kept unchanged until the seat settles. */
  readonly credentialHeaderFile: string;
  /** The verified folder the header lives under when it is not the temp location, such as a judge handoff. */
  readonly credentialRoot?: string | undefined;
}

export interface SeatProviderRoute extends CredentialProviderRoute {
  readonly kind: "gateway" | "direct";
}

export function providerEndpoint(route: CredentialProviderRoute): URL {
  return credentialEndpoint(route.kind, route.baseUrl);
}

// Owned by trig-point/cairn packages/connector/src/yo-adapter: REFUSALS (request-policy.ts) and FailureCode (response-policy.ts).
const gatewayRefusalCodes: ReadonlySet<string> = new Set([
  "request-refused", "unauthorized", "request-timeout", "request-too-large", "yo-refused", "overloaded",
  "models-unavailable", "gateway-unavailable", "yo-login-required", "yo-timeout", "yo-response-invalid",
]);

/** Whether response text is a refusal forwarded by this transport: a known code, plus yo's reason for yo's own refusals. */
export function isGatewayRefusal(text: string): boolean {
  const [code = "", reason, ...rest] = text.split(": ");
  return gatewayRefusalCodes.has(code) && rest.length === 0 && (reason === undefined || (code === "yo-refused" && yoRefusalReason.test(reason)));
}

function gatewayRefusalCode(body: string): string | undefined {
  let answer: { error?: unknown } | null;
  try { answer = JSON.parse(body) as { error?: unknown } | null; }
  catch (cause) {
    if (cause instanceof SyntaxError) return undefined;
    throw cause;
  }
  const error = answer?.error;
  const { code, reason } = typeof error === "object" && error !== null ? error as { code?: unknown; reason?: unknown } : { code: error };
  if (typeof code !== "string" || !gatewayRefusalCodes.has(code)) return undefined;
  const explained = typeof reason === "string" ? `${code}: ${reason}` : code;
  return isGatewayRefusal(explained) ? explained : code;
}

// An error body may echo request content, so only the gateway's exact codes and a retry hint survive.
function safeResponseBody(status: number, body: string, gateway: boolean): string | null {
  if (status === 204 || status === 205) return null;
  if (status < 400) return body;
  const code = gateway ? gatewayRefusalCode(body) : undefined;
  if (code !== undefined) return code;
  const retryHint = parseRetryHintFromBody(body);
  return retryHint !== null && Number.isFinite(retryHint) ? `Retry in ${retryHint / 1000}s` : "";
}

function parseResponse(output: string, gateway = false): Response {
  let remaining = output;
  for (;;) {
    const separator = remaining.indexOf("\r\n\r\n");
    const [statusLine, ...lines] = remaining.slice(0, separator).split("\r\n");
    const status = Number(/^HTTP\/\S+ (\d{3})(?: |$)/u.exec(statusLine ?? "")?.[1]);
    if (separator < 0 || !Number.isInteger(status) || status < 100 || status > 599) {
      throw new SeatRouteUnavailable("Seat route returned an invalid HTTP response");
    }
    remaining = remaining.slice(separator + 4);
    if (status < 200) continue;
    if (gateway && status === 401) throw new SeatGatewayRejected(gatewayRefusalCode(remaining));
    if (status === 401 || status === 403 || (status >= 300 && status < 400)) {
      throw new SeatRouteUnavailable("Seat route rejected access");
    }
    const headers = new Headers();
    for (const line of lines) {
      const colon = line.indexOf(":");
      const name = line.slice(0, colon).toLowerCase();
      if (colon > 0 && (name === "retry-after" || name === "content-type")) {
        headers.append(name, line.slice(colon + 1));
      }
    }
    return new Response(safeResponseBody(status, remaining, gateway), { headers, status });
  }
}

// True once an event stream's body holds its [DONE] line: a provider may keep the connection open after it.
export function streamDoneWatcher(): (chunk: Buffer) => boolean {
  let pending = "";
  let status = 0;
  let eventStream = false;
  let inBody = false;
  const streams = () => eventStream && status < 300;
  const readHeader = (line: string) => {
    if (line === "") inBody = status >= 200;
    else if (line.startsWith("HTTP/")) { status = Number(line.split(" ")[1]); eventStream = false; }
    else if (/^content-type:\s*text\/event-stream\b/iu.test(line)) eventStream = true;
  };
  return chunk => {
    // Nothing in this body can end the request, so no unfinished line is kept.
    if (inBody && !streams()) { pending = ""; return false; }
    const lines = (pending + chunk.toString("latin1")).split("\n");
    pending = lines.pop()!;
    return lines.some(raw => {
      const line = raw.replace(/\r$/u, "");
      if (!inBody) { readHeader(line); return false; }
      return streams() && line.startsWith("data:") && line.slice("data:".length).trim() === "[DONE]";
    });
  };
}

function requestArguments(endpoint: string, protocol: string, headerFile: string, postDeadline?: number): string[] {
  return [
    "-q", "--silent", "--no-buffer", "--suppress-connect-headers", "--dump-header", "-",
    "--noproxy", "*", "--no-netrc", "--no-netrc-optional", "--proto", "=" + protocol, "--no-location", "--max-redirs", "0",
    "--globoff", "--connect-timeout", "10", "--header", "@" + headerFile,
    // The list read limits its own run, so it ends even when the process that started it is killed.
    ...(postDeadline === undefined ? ["--max-time", String(OWNER_CEILING_MS / 1000)]
      : ["--header", "Content-Type: application/json", "--header", "Expect:", "--data-binary", "@-", "--max-time", String(postLimitSeconds(postDeadline))]),
    "--url", endpoint,
  ];
}

// Plain HTTP runs curl behind the guard, which is told which receipt the credential must still carry.
function windowsLaunch(endpoint: string, protocol: string, cwd: string, header: { path: string; identity: string },
  postDeadline: number | undefined, ownerCeilingMs: number) {
  const curl = join(cwd, curlExecutable);
  const args = requestArguments(endpoint, protocol, header.path, postDeadline);
  if (protocol === "https") return { command: curl, args, guarded: false };
  const url = new URL(endpoint);
  const receipt = Buffer.from(JSON.stringify([header.path, header.identity])).toString("base64url");
  return { command: process.execPath, args: [listenerGuard, url.hostname.replace(/^\[|\]$/gu, ""), url.port || "80",
    receipt, String(ownerCeilingMs), "--", curl, ...args], guarded: true };
}

function checkGuardedRequestExit(guarded: boolean, job: { code: number | null; started: boolean; drained: boolean; failure: unknown; lost?: unknown },
  signal: AbortSignal, answered: AbortSignal, oversized: boolean, chunks: readonly Buffer[]): void {
  if (!guarded || !job.started || !job.drained || signal.aborted) return;
  const listener = listenerRefusal(job.code);
  if (listener) throw listener;
  if (job.code === LISTENER_NOT_SENT_EXIT) throw new SeatRequestNotSent("Seat route could not be reached");
  if (answered.aborted || oversized || job.failure !== undefined || job.lost !== undefined) return;
  if (job.code === LISTENER_CLOSED_EXIT) throw new SeatConnectionClosedBeforeSend("Seat route could not be reached");
  if (brokenCurlConnection(job.code, chunks)) throw new SeatConnectionBroken("Seat route could not be reached");
}

function sendWindowsSeatRequest(endpoint: string, protocol: string, header: { path: string; identity: string }, check: () => void,
  body: string | undefined, signal: AbortSignal, ownerCeilingMs: number, gate: SeatProcessGate, windows: WindowsTransport,
  unverifiedDrain?: (words: string) => void, activity?: () => void, postDeadline?: number): Promise<Response> {
  return gate(async record => {
    const target = windowsLaunch(endpoint, protocol, windows.cwd, header, postDeadline, ownerCeilingMs);
    const idle = new AbortController();
    const idleTimer = setTimeout(() => idle.abort(), PROVIDER_IDLE_MS);
    const requestSignal = AbortSignal.any([signal, idle.signal]);
    const chunks: Buffer[] = [];
    let size = 0;
    let checks = 0;
    const answered = new AbortController();
    const holdsDone = streamDoneWatcher();
    let oversized = false;
    try {
      const job = await runWindowsReviewJob({
        cwd: windows.cwd, command: target.command, args: target.args,
        env: { SystemRoot: dirname(windows.cwd) }, input: body, deadline: windows.deadline, record,
        checkLaunch() { check(); checks += 1; },
        ...(activity && { onStarted: activity }),
        capture({ stdout, stderr }, fail) {
          stderr.resume();
          stdout.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_RESPONSE_BYTES) {
              oversized = true;
              return fail(new SeatRouteUnavailable("Seat response exceeded the output limit"));
            }
            chunks.push(chunk);
            idleTimer.refresh();
            activity?.();
            if (holdsDone(chunk)) answered.abort();
          });
        },
      }, AbortSignal.any([requestSignal, answered.signal]), windows.start);
      if (!job.drained) unverifiedDrain?.(job.unverified);
      if (checks < 2) {
        throw new SeatRequestNotSent(job.failure instanceof SeatRouteUnavailable ? job.failure.message : "Seat launch was refused");
      }
      checkGuardedRequestExit(target.guarded, job, requestSignal, answered.signal, oversized, chunks);
      if (job.drained && job.lost !== undefined && !answered.signal.aborted && !job.ended?.aborted) throw new SeatReceiptLost();
      // Stopping an answered job fails it, so only an unanswered one is judged by how curl exited.
      const curlFailed = !answered.signal.aborted && (job.failure !== undefined || job.code !== 0);
      if (!job.started || !job.drained || curlFailed || requestSignal.aborted || oversized) {
        throw new SeatRouteUnavailable(idle.signal.aborted ? "Seat route stopped sending data" : "Seat route could not be reached");
      }
      try { return parseResponse(Buffer.concat(chunks, size).toString("utf8"), protocol === "http"); }
      catch (error) {
        if (error instanceof SeatRouteUnavailable) throw error;
        throw new SeatRouteUnavailable("Seat route returned an invalid HTTP response");
      }
    } finally { clearTimeout(idleTimer); }
  });
}

/** Binds a paid launch before it starts; a census that cannot bind one means nothing was sent. */
export function bindSeatLaunch(record: SeatLaunchRecord, signal: AbortSignal) {
  try { return paidLaunchBinding(record, signal); }
  catch (cause) { throw new SeatRequestNotSent("Seat launch could not be bound", { cause }); }
}

function sendSeatRequest(
  endpoint: string, protocol: string, openHeader: () => number, body: string | undefined, signal: AbortSignal, ownerCeilingMs: number,
  gate?: SeatProcessGate, unverifiedDrain?: (words: string) => void, supervised = false, activity?: () => void,
  postDeadline?: number,
): Promise<Response> {
  const start = (record: SeatLaunchRecord) => new Promise<Response>((resolve, reject) => {
    const idle = new AbortController();
    const idleTimer = setTimeout(() => idle.abort(), PROVIDER_IDLE_MS);
    const requestSignal = AbortSignal.any([signal, idle.signal]);
    let drainTimer: NodeJS.Timeout | undefined;
    let removeSocket = noSocket;
    const failed = () => {
      removeSocket();
      clearTimeout(idleTimer);
      clearTimeout(drainTimer);
      reject(new SeatRouteUnavailable(idle.signal.aborted ? "Seat route stopped sending data" : "Seat route could not be reached"));
    };
    const chunks: Buffer[] = [];
    let size = 0;
    let oversized = false;
    let descriptor: number | undefined;
    let attempted = false;
    let started = false;
    let guarded = false;
    let answered = false;
    const holdsDone = streamDoneWatcher();
    // A paid launch must not run before its receipt commits, whatever the caller supervises.
    const held = supervised || record.paid === true;
    try {
      requestSignal.throwIfAborted();
      const target = curlLaunch(endpoint, protocol, requestArguments(endpoint, protocol, "/dev/fd/3", postDeadline), ownerCeilingMs);
      ({ removeSocket, guarded } = target);
      descriptor = openHeader();
      // Only curl reads the header file, through FD 3 bound to the file Cairn just verified. On plain HTTP the
      // guard relays curl's request bytes; this process reads only the response.
      const launch = reviewProcessCommand(target.command, target.args, held ? 4 : undefined);
      const bind = bindSeatLaunch(record, requestSignal);
      attempted = true;
      // A paid birth binds only to a session leader, as a CLI seat is.
      const child = spawn(launch.command, launch.args, { env: {},
        stdio: held ? ["pipe", "pipe", "ignore", descriptor, "pipe"] : ["pipe", "pipe", "ignore", descriptor],
        signal: requestSignal, killSignal: "SIGKILL", detached: bind !== undefined, windowsHide: true });
      started = true;
      closeSync(descriptor);
      descriptor = undefined;
      const waitForClose = () => {
        if (child.pid === undefined) return failed();
        if (drainTimer !== undefined) return;
        drainTimer = setTimeout(() => {
          removeSocket();
          unverifiedDrain?.("");
          child.stdout?.destroy();
          child.stdin?.destroy();
          child.unref();
          failed();
        }, DRAIN_MS);
      };
      child.on("error", waitForClose);
      requestSignal.addEventListener("abort", waitForClose, { once: true });
      child.stdout?.on("data", (chunk: Buffer) => {
        if (oversized) return;
        size += chunk.length;
        if (size > MAX_RESPONSE_BYTES) {
          oversized = true;
          child.kill("SIGKILL");
          waitForClose();
          return;
        }
        chunks.push(chunk);
        idleTimer.refresh();
        activity?.();
        if (!answered && holdsDone(chunk)) {
          answered = true;
          // Behind the guard, its death closes curl's socket; "close" waits for curl to let go of stdout.
          child.kill("SIGKILL");
          waitForClose();
        }
      });
      // Curl can close stdin after receiving an early HTTP response.
      child.stdin?.on("error", () => {});
      child.stdin?.end(body);
      activity?.();
      child.once("close", (code) => {
        removeSocket();
        clearTimeout(idleTimer);
        clearTimeout(drainTimer);
        requestSignal.removeEventListener("abort", waitForClose);
        const listener = guarded && !requestSignal.aborted ? listenerRefusal(code) : undefined;
        if (listener) {
          return reject(listener);
        }
        if (guarded && code === LISTENER_CLOSED_EXIT && !requestSignal.aborted) {
          return reject(new SeatConnectionClosedBeforeSend("Seat route could not be reached"));
        }
        if (guarded && !answered && !requestSignal.aborted && !oversized && brokenCurlConnection(code, chunks)) {
          return reject(new SeatConnectionBroken("Seat route could not be reached"));
        }
        if (guarded && code === LISTENER_NOT_SENT_EXIT && !requestSignal.aborted) {
          return reject(new SeatRequestNotSent("Seat route could not be reached"));
        }
        if ((!answered && code !== 0) || requestSignal.aborted || oversized) return failed();
        try { resolve(parseResponse(Buffer.concat(chunks, size).toString("utf8"), protocol === "http")); }
        catch (error: unknown) {
          reject(error instanceof SeatRouteUnavailable
            ? error : new SeatRouteUnavailable("Seat route returned an invalid HTTP response"));
        }
      });
      try {
        bindPaidLaunch(record, bind, child.pid);
        requestSignal.throwIfAborted();
        if (held) releaseReviewProcess(child, 4, () => { child.kill("SIGKILL"); waitForClose(); });
      }
      catch { child.kill("SIGKILL"); waitForClose(); }
      if (requestSignal.aborted) waitForClose();
    } catch (error) {
      if (!started) removeSocket();
      if (!attempted) { clearTimeout(idleTimer); recordNoLaunch(record); }
      if (error instanceof SeatRouteUnavailable) {
        clearTimeout(idleTimer);
        reject(attempted ? error : new SeatRequestNotSent(error.message));
      }
      else failed();
    } finally { if (descriptor !== undefined) closeSync(descriptor); }
  });
  return gate ? gate(start) : start(() => {});
}

/** The gateway's model IDs over the seats' own credential handoff, or the reason the list cannot be read. */
export async function readGatewayModels(
  route: CredentialProviderRoute, signal: AbortSignal, gate?: SeatProcessGate, unverifiedDrain?: (words: string) => void,
): Promise<ReadonlySet<string> | Error> {
  const unreadable = "Gateway model list is unreadable";
  try {
    const completions = providerEndpoint(route);
    const open = (expected?: string) =>
      openCredentialHeader(route.credentialHeaderFile, "gateway", completions.href, expected, route.credentialRoot);
    const openDescriptor = () => {
      const header = open();
      if (header.kind !== "descriptor") throw new SeatRouteUnavailable("Seat credential descriptor is unavailable");
      return header.descriptor;
    };
    const models = new URL("../models", completions).href;
    const send = () => {
      if (process.platform !== "win32") {
        return sendSeatRequest(models, "http", openDescriptor, undefined,
          AbortSignal.any([signal, AbortSignal.timeout(OWNER_CEILING_MS)]), OWNER_CEILING_MS, gate, unverifiedDrain, gate !== undefined);
      }
      const header = open();
      if (header.kind !== "path" || !gate) throw new SeatRouteUnavailable("Windows seat transport requires admission");
      const budget = WINDOWS_OWNER_CEILING_MS + OWNER_CEILING_MS;
      return sendWindowsSeatRequest(models, "http", header, () => { open(header.identity); }, undefined,
        AbortSignal.any([signal, AbortSignal.timeout(budget)]), WINDOWS_OWNER_CEILING_MS, gate,
        { cwd: windowsCurlDirectory(), deadline: Date.now() + budget }, unverifiedDrain);
    };
    const response = await send();
    if (!response.ok) return new Error(unreadable);
    const { data } = await response.json() as { data?: unknown };
    if (!Array.isArray(data)) return new Error(unreadable);
    const ids = data.map(entry => (entry as { id?: unknown } | null)?.id);
    return ids.length > 0 && ids.every(id => typeof id === "string") ? new Set(ids) : new Error(unreadable);
  } catch (cause) { return new Error(unreadable, { cause }); }
}

export function openSeatTransport(
  route: CredentialProviderRoute,
  endpoint: URL,
  signal: AbortSignal,
  gate?: SeatProcessGate,
  unverifiedDrain?: (words: string) => void,
  supervised = false,
  activity?: () => void,
  windows?: WindowsTransport,
  { ownerCeilingMs = process.platform === "win32" ? WINDOWS_OWNER_CEILING_MS : OWNER_CEILING_MS, deadline }: SeatTransportOptions = {},
): (url: string, init: RequestInit) => Promise<Response> {
  const { credentialHeaderFile, credentialRoot, kind } = route;
  if (process.platform === "win32") {
    if (kind === "openrouter") throw new SeatRouteUnavailable("Windows supports only direct API and gateway review seats");
    if (!gate || !windows || !Number.isSafeInteger(windows.deadline) || windows.deadline <= Date.now() ||
        windows.cwd?.toLowerCase() !== windowsCurlDirectory().toLowerCase()) {
      throw new SeatRouteUnavailable("Windows seat transport requires admission, a deadline and the system curl directory");
    }
  }
  const endpointUrl = providerEndpoint(route).href;
  if (endpoint.href !== endpointUrl) throw new SeatRouteUnavailable("Seat route endpoint does not match its credential");
  const initial = openCredentialHeader(credentialHeaderFile, kind, endpointUrl, undefined, credentialRoot);
  if (initial.kind === "descriptor") closeSync(initial.descriptor);
  const budgetEnds = deadline ?? Date.now() + apiStageBudgetMs;
  let spent: SeatReceiptLost | undefined;
  return async (url, init) => {
    if (new URL(url).href !== endpointUrl || init.method !== "POST" || typeof init.body !== "string") {
      throw new Error("Request does not match the selected seat route");
    }
    if ([...new Headers(init.headers).keys()].some((name) => name !== "content-type")) {
      throw new Error("Unsupported seat request headers");
    }
    signal.throwIfAborted();
    if (spent) throw spent;
    const openHeader = () => openCredentialHeader(credentialHeaderFile, kind, endpointUrl, initial.identity, credentialRoot);
    if (initial.kind === "path") {
      if (!gate || !windows) throw new SeatRouteUnavailable("Windows seat transport requires admission");
      return sendWindowsSeatRequest(endpointUrl, kind === "gateway" ? "http" : "https", initial, () => {
        const checked = openHeader();
        if (checked.kind !== "path" || checked.path !== initial.path) throw new SeatRouteUnavailable("Seat credential changed during the run");
      }, init.body, signal, ownerCeilingMs, gate, windows, unverifiedDrain, activity, budgetEnds).catch((error: unknown) => {
        if (error instanceof SeatReceiptLost) spent = error;
        throw error;
      });
    }
    const openDescriptor = () => {
      const header = openHeader();
      if (header.kind !== "descriptor") throw new SeatRouteUnavailable("Seat credential descriptor is unavailable");
      return header.descriptor;
    };
    return sendSeatRequest(endpointUrl, kind === "gateway" ? "http" : "https", openDescriptor, init.body, signal,
      ownerCeilingMs, gate, unverifiedDrain, supervised, activity, budgetEnds);
  };
}
