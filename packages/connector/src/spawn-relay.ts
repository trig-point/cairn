import { GATEWAYS_MOVING_REQUEST } from "./gateway-move.ts";
import type { UplinkTimer } from "./uplink/socket.ts";
import { createServer, type Socket } from "node:net";
import { randomUUID } from "node:crypto";
import type { AgentRestartsResult, ConnectorAgentSpawnReplyFrame } from "@cairn/contract/fleet";
import { localGitHubTokenRequestSchema, localLaneAttemptsRequestSchema, type GitHubTokenResult, type LaneAttemptsResult } from "@cairn/contract/fleet";
import { MAX_SPAWN_RELAY_BYTES, SPAWN_RELAY_TIMEOUT_MS, parseSpawnRelayRequest, parseSpawnRelayReply, spawnProfileRefusal, spawnRelayReplyForLegacyPeer,
  type SpawnRelayRequest, type SpawnRelayReply } from "@cairn/contract/fleet";
import { authenticateLocalClient, closeServer, listenOwnerOnly, prepareOwnerOnlySocket, readLocalLine } from "./local-socket.ts";
import { AGENT_RESTARTS_REQUEST, GITHUB_TOKEN_LINK_DOWN, GITHUB_TOKEN_LINK_UP, SPAWN_READINESS_REQUEST, startOnlyFailure, withSpawnRelayConnection, type SpawnReadiness } from "./spawn-relay-client.ts";
import { LOCAL_RESUME_READY, parseLocalResume, UnwrittenResumeFenceError, type LocalResume, type LocalResumeNotice } from "./local-resume.ts";
import { startWindowsPrivatePipe } from "./windows-private-pipe.ts";
export { loadSpawnRelayKey, withSpawnRelayConnection } from "./spawn-relay-client.ts";

type LocalTokenRequest = Readonly<{ githubOwner: string; deadlineAt: number | undefined }>;
type ReadGitHubToken = (owner: string, signal: AbortSignal, reportLinkDown?: (down: boolean) => void) => Promise<GitHubTokenResult>;

function parseTokenRequest(value: unknown): LocalTokenRequest | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { deadlineAt, ...request } = value as Record<string, unknown>;
  if (deadlineAt !== undefined && (typeof deadlineAt !== "number" || !Number.isSafeInteger(deadlineAt) || deadlineAt <= 0)) return undefined;
  const tokenRequest = localGitHubTokenRequestSchema.safeParse(request);
  return tokenRequest.success ? { githubOwner: tokenRequest.data.githubOwner, deadlineAt } : undefined;
}

const LOCAL_REQUEST_LIMIT_MS = 10_000;

type DeadlineSignal = (milliseconds: number) => AbortSignal;
const deadlineSignal: DeadlineSignal = milliseconds => AbortSignal.timeout(milliseconds);
const startOnlyProbe = JSON.stringify({ type: "lane.canary.ready" });
const startOnlyReadyLine = JSON.stringify({ startOnlyRelay: true });
type StartOnlyReadiness = () => "ready" | "start-only-unsupported" | "machine-not-connected";

async function readRelayLine(socket: Socket, signal: AbortSignal, startOnlyReady: StartOnlyReadiness | undefined): Promise<string | undefined> {
  const line = await readLocalLine(socket, MAX_SPAWN_RELAY_BYTES, signal);
  if (line !== startOnlyProbe) return line;
  const readiness = startOnlyReady?.() ?? "start-only-unsupported";
  if (readiness !== "ready") {
    socket.end(`${JSON.stringify(startOnlyFailure("relay", readiness))}\n`, () => socket.destroy());
    return undefined;
  }
  socket.write(`${startOnlyReadyLine}\n`);
  const request = await readLocalLine(socket, MAX_SPAWN_RELAY_BYTES, signal);
  if (parseSpawnRelayRequest(request).startOnly !== true) throw new Error("invalid-start-only-request");
  return request;
}

type ResumeInPane = (target: LocalResume) => Promise<void | LocalResumeNotice>;
type ResumeReply = { resumed: boolean; notice?: LocalResumeNotice; message?: string; unwrittenStaleFence?: true };

async function replyToLocalResume(resume: LocalResume, resumeInPane: ResumeInPane | undefined): Promise<ResumeReply> {
  if (resumeInPane === undefined) return { resumed: false, message: "Connector resume is unavailable." };
  return resumeInPane(resume).then(
    notice => ({ resumed: true, ...(notice === undefined ? {} : { notice }) }),
    (error: unknown) => ({ resumed: false, message: error instanceof Error ? error.message : "Session resume failed.",
      ...(error instanceof UnwrittenResumeFenceError ? { unwrittenStaleFence: true as const } : {}) }),
  );
}

export async function requestSpawnRelay(socketPath: string, key: Buffer, request: SpawnRelayRequest, deadline: DeadlineSignal = deadlineSignal): Promise<SpawnRelayReply> {
  const text = JSON.stringify(request);
  parseSpawnRelayRequest(text);
  const signal = deadline(SPAWN_RELAY_TIMEOUT_MS);
  let sent = false;
  try {
    return await withSpawnRelayConnection(socketPath, key, signal, async socket => {
      if (request.startOnly === true) {
        socket.write(`${startOnlyProbe}\n`);
        const support = await readLocalLine(socket, MAX_SPAWN_RELAY_BYTES, signal).catch((error: unknown) => {
          if (error instanceof Error && ["local-socket-ended", "local-socket-failed"].includes(error.message)) {
            return JSON.stringify(startOnlyFailure("relay", "start-only-unsupported"));
          }
          throw error;
        });
        if (support !== startOnlyReadyLine) return parseSpawnRelayReply(support);
      }
      sent = true;
      socket.write(`${text}\n`);
      return parseSpawnRelayReply(await readLocalLine(socket, MAX_SPAWN_RELAY_BYTES, signal));
    });
  } catch (error) {
    if (sent && request.startOnly === true) return startOnlyFailure("relay", signal.aborted ? "cancelled" : "relay-unconfirmed", "dispatch unconfirmed");
    if (sent) return { relay: 1, outcome: "delivery-unconfirmed" };
    throw error;
  }
}
/** The type of a request that carries nothing else. */
function bareRequestType(value: unknown): unknown {
  return typeof value === "object" && value !== null && "type" in value && Object.keys(value).length === 1 ? value.type : undefined;
}

function replyToStateQuestion(type: unknown,
  options: Readonly<{ resumeReady?: () => boolean; gatewaysMoving?: () => boolean; hostSaysMoving?: () => boolean | "move-unknown" }>, resumes: boolean): { ready: boolean } | { moving: boolean; hostSays: boolean | "move-unknown" } | { error: string } {
  if (type === LOCAL_RESUME_READY) return { ready: resumes && options.resumeReady?.() === true };
  return options.gatewaysMoving === undefined ? { error: "Not supported" } : { moving: options.gatewaysMoving(), hostSays: options.hostSaysMoving?.() ?? false };
}

async function readTokenForClient(socket: Socket, { githubOwner, deadlineAt }: LocalTokenRequest,
  readToken: ReadGitHubToken, signal: AbortSignal, deadline: DeadlineSignal): Promise<GitHubTokenResult> {
  const disconnected = new AbortController();
  const cancelRead = () => disconnected.abort();
  socket.once("close", cancelRead);
  const signals = [signal, disconnected.signal];
  if (deadlineAt !== undefined) {
    const remaining = deadlineAt - Date.now();
    if (remaining < LOCAL_REQUEST_LIMIT_MS) signals.push(remaining <= 0 ? AbortSignal.abort() : deadline(remaining));
  }
  let linkDown = false;
  const reportLinkDown = (down: boolean) => {
    if (socket.destroyed || down === linkDown) return;
    linkDown = down;
    socket.write(`${down ? GITHUB_TOKEN_LINK_DOWN : GITHUB_TOKEN_LINK_UP}\n`);
  };
  try {
    return await readToken(githubOwner, AbortSignal.any(signals), deadlineAt === undefined ? undefined : reportLinkDown);
  } finally {
    socket.off("close", cancelRead);
  }
}

export async function startSpawnRelayListener(options: Readonly<{
  socketPath: string; key: Buffer; relay(request: SpawnRelayRequest): Promise<SpawnRelayReply>;
  resumeInPane?: ResumeInPane;
  resumeReady?: () => boolean;
  gatewaysMoving?: () => boolean;
  hostSaysMoving?: () => boolean | "move-unknown";
  startOnlyReady?: StartOnlyReadiness;
  checkSpawnReadiness?: () => Promise<SpawnReadiness>;
  readGitHubToken?: ReadGitHubToken;
  readLaneAttempts?: (after: number, signal: AbortSignal) => Promise<LaneAttemptsResult>;
  agentRestarts?: () => Promise<AgentRestartsResult>;
  deadlineSignal?: DeadlineSignal;
  privateWindowsPipe?: Readonly<{ onFailure?: () => void }>;
}>): Promise<Readonly<{ close(): Promise<void> }>> {
  const privateWindowsPipe = process.platform === "win32" ? options.privateWindowsPipe : undefined;
  const canAccessPrivateRequests = process.platform !== "win32" || privateWindowsPipe !== undefined;
  const resumeInPane = canAccessPrivateRequests ? options.resumeInPane : undefined;
  await prepareOwnerOnlySocket(options.socketPath, "spawn-relay");
  const clients = new Set<Socket>();
  const deadline = options.deadlineSignal ?? deadlineSignal;
  const accept = (socket: Socket): void => {
    socket.on("error", () => socket.destroy());
    if (clients.size >= 16) { socket.destroy(); return; }
    clients.add(socket); socket.once("close", () => clients.delete(socket));
    void (async () => {
      const signal = deadline(LOCAL_REQUEST_LIMIT_MS);
      await authenticateLocalClient(socket, options.key, signal);
      const text = await readRelayLine(socket, signal, options.startOnlyReady);
      if (text === undefined) return;
      const value: unknown = JSON.parse(text);
      const resume = parseLocalResume(value);
      const tokenRequest = parseTokenRequest(value);
      const laneAttempts = localLaneAttemptsRequestSchema.safeParse(value);
      let reply: GitHubTokenResult | SpawnRelayReply | LaneAttemptsResult | AgentRestartsResult | { ready: boolean } | { moving: boolean } | SpawnReadiness | ResumeReply | { error: string };
      if (resume !== undefined) {
        reply = await replyToLocalResume(resume, resumeInPane);
      } else if (bareRequestType(value) === LOCAL_RESUME_READY || bareRequestType(value) === GATEWAYS_MOVING_REQUEST) {
        reply = replyToStateQuestion(bareRequestType(value), options, resumeInPane !== undefined);
      } else if (bareRequestType(value) === SPAWN_READINESS_REQUEST) {
        reply = await options.checkSpawnReadiness?.() ?? { ready: false, reason: "Spawn readiness check unavailable" };
      } else if (tokenRequest !== undefined) {
        if (!canAccessPrivateRequests || options.readGitHubToken === undefined) { socket.destroy(); return; }
        reply = await readTokenForClient(socket, tokenRequest, options.readGitHubToken, signal, deadline);
      } else if (laneAttempts.success) {
        if (!canAccessPrivateRequests) { socket.destroy(); return; }
        reply = await options.readLaneAttempts?.(laneAttempts.data.after, signal) ?? { kind: "unsupported" };
      } else if (bareRequestType(value) === AGENT_RESTARTS_REQUEST && canAccessPrivateRequests && options.agentRestarts !== undefined) {
        reply = await options.agentRestarts().catch((error: unknown) => ({ error: `not-back list unread: ${String(error)}` }));
      } else {
        const request = parseSpawnRelayRequest(text);
        const refusal = request.startOnly === true || request.profile == null ? undefined : spawnProfileRefusal(request.profile);
        reply = refusal === undefined ? spawnRelayReplyForLegacyPeer(await options.relay(request)) : { relay: 1, outcome: "refused", code: refusal };
      }
      if (socket.destroyed) return;
      const replySignal = deadline(5_000);
      const abortReply = (): void => { socket.destroy(); };
      replySignal.addEventListener("abort", abortReply, { once: true });
      socket.once("close", () => replySignal.removeEventListener("abort", abortReply));
      if (replySignal.aborted) { socket.destroy(); return; }
      socket.end(`${JSON.stringify(reply)}\n`, () => socket.destroy());
    })().catch(() => socket.destroy());
  };
  const listener = privateWindowsPipe !== undefined ? await startWindowsPrivatePipe(options.socketPath, accept, privateWindowsPipe.onFailure) : await (async () => {
    const server = createServer({ allowHalfOpen: true }, accept);
    await listenOwnerOnly(server, options.socketPath);
    return { close: () => closeServer(server) };
  })();
  return { close: async () => { for (const socket of clients) socket.destroy(); await listener.close(); } };
}

type RelayLink = Readonly<{ sendChecked(text: string): boolean }>;
export class SpawnRelayRequester {
  readonly #ready: () => RelayLink | undefined;
  readonly #timer: UplinkTimer;
  readonly #pending = new Map<string, { link: RelayLink; settle(result: SpawnRelayReply): void; uncertain(): void }>();
  public constructor(ready: () => RelayLink | undefined, timer: UplinkTimer = {
    setTimeout: (callback, milliseconds) => setTimeout(callback, milliseconds),
    clearTimeout: handle => clearTimeout(handle as NodeJS.Timeout),
  }) { this.#ready = ready; this.#timer = timer; }
  public relay(request: SpawnRelayRequest): Promise<SpawnRelayReply> {
    const link = this.#ready();
    const refuse = (code: string): SpawnRelayReply => request.startOnly === true
      ? startOnlyFailure("relay", code) : { relay: 1, outcome: "refused", code };
    const remaining = request.startOnly === true && request.deadlineAt !== undefined
      ? Math.min(SPAWN_RELAY_TIMEOUT_MS, request.deadlineAt - Date.now()) : SPAWN_RELAY_TIMEOUT_MS;
    if (remaining <= 0) return Promise.resolve(refuse("canary-timeout"));
    if (link === undefined) return Promise.resolve(refuse("machine-not-connected"));
    if (this.#pending.size >= 4) return Promise.resolve(refuse("input-overloaded"));
    const requestId = request.startOnly === true ? request.requestId : randomUUID();
    if (this.#pending.has(requestId)) return Promise.resolve(refuse("duplicate-request"));
    return new Promise(resolveReply => {
      const uncertain = (): void => settle(request.startOnly === true
        ? startOnlyFailure("relay", "relay-unconfirmed", "dispatch unconfirmed")
        : { relay: 1, outcome: "delivery-unconfirmed" });
      const timer = this.#timer.setTimeout(uncertain, remaining);
      const settle = (result: SpawnRelayReply): void => { this.#timer.clearTimeout(timer); this.#pending.delete(requestId); resolveReply(result); };
      this.#pending.set(requestId, { link, settle, uncertain });
      const { relay, ...payload } = request;
      void relay;
      try {
        if (!link.sendChecked(JSON.stringify({
          type: "connector.agent.spawn",
          requestId, ...payload,
        }))) settle(refuse("machine-not-connected"));
      } catch { uncertain(); }
    });
  }
  public reply(frame: ConnectorAgentSpawnReplyFrame, link: RelayLink): void {
    const pending = this.#pending.get(frame.requestId);
    if (pending?.link === link) pending.settle(frame.result);
  }
  public linkGone(link: RelayLink): void {
    for (const pending of [...this.#pending.values()]) if (pending.link === link) pending.uncertain();
  }
}
