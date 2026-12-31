import { createHash, hkdfSync, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { lstat } from "node:fs/promises";
import { connect, createServer, type Socket } from "node:net";
import { isAbsolute, join, win32 } from "node:path";
import {
  localReviewHistoryResultLimit, MAX_LOCAL_JUDGE_REPLY_BYTES, MAX_LOCAL_JUDGE_REQUEST_BYTES,
  MAX_REVIEW_HISTORY_FRAME_BYTES, parseLocalReviewHistoryOperation,
  parseLocalReviewHistoryResult, parseLocalReviewJudgeReply, parseLocalReviewJudgeRequest, REVIEW_HISTORY_ATTEMPT_MS,
  reviewHistoryOperationId, type LocalReviewJudgeReply, type LocalReviewJudgeRequest, type MachineCredential,
  type ReviewHistoryOperation, type ReviewHistoryResult,
} from "@cairn/contract/fleet";
import { authenticateLocalClient, authenticateLocalServer, closeServer, listenOwnerOnly, LocalListenerDropped, prepareOwnerOnlySocket } from "./local-socket.ts";
import { openReviewFrame, reviewHistoryDomain, sealReviewFrame } from "./local-review-frame.ts";
import { localJudgeBudgetMs, paidJudgeResponseMs, subscriptionJudgeResponseMs } from "./local-review-judge.ts";
import { loadSpawnRelayKey } from "./spawn-relay.ts";

const authBudgetMs = 10_000;
const requestBudgetMs = 5_000;
const replyBudgetMs = 10_000;
const socketCap = 4;
const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

type LocalPaths = Readonly<{ stateRoot: string; credentialPath: string }>;

type LocalReviewUnavailable = { readonly kind: "local-unavailable"; readonly reason: "stopped" | "auth" | "invalid-request" | "busy" };
export type LocalReviewHistoryResult = LocalReviewUnavailable
  | { readonly kind: "fleet"; readonly result: ReviewHistoryResult }
  | { readonly kind: "delivery-unconfirmed"; readonly operationId?: string };
export type LocalReviewJudgeRoundResult = LocalReviewJudgeReply | LocalReviewUnavailable
  | { readonly kind: "delivery-unconfirmed"; readonly invocationId: string }
  | { readonly kind: "local-unavailable"; readonly reason: "request-too-large" | "credential-handoff-unsupported" };

const replyFleet = 1;
const replyInvalid = 2;
const replyBusy = 3;
const replyUnconfirmed = 4;
const replyJudge = 5;
const invalidRequest = { kind: "local-unavailable", reason: "invalid-request" } as const;

export function localReviewSocketPath(stateRoot: string, platform = process.platform): string {
  const windows = platform === "win32";
  if (!(windows ? win32.isAbsolute(stateRoot) : isAbsolute(stateRoot))) throw new Error("Connector state root must be absolute");
  if (!windows) return join(stateRoot, "review.sock");
  const suffix = createHash("sha256").update(win32.resolve(stateRoot).toLowerCase()).digest("hex").slice(0, 24);
  return `\\\\.\\pipe\\cairn-review-${suffix}`;
}

export function localReviewAuthDomain(path: string, nodeId: string): string {
  return `${reviewHistoryDomain}-${createHash("sha256").update(JSON.stringify([path, nodeId])).digest("hex")}`;
}

function reviewKey(secret: string): Buffer {
  return Buffer.from(hkdfSync("sha256", secret, "", reviewHistoryDomain, 32));
}

async function loadIdentity(paths: LocalPaths): Promise<MachineCredential> {
  const { stateRoot, credentialPath } = paths;
  const windows = process.platform === "win32";
  const { credential, key } = await loadSpawnRelayKey(
    windows ? win32.resolve(credentialPath) : credentialPath,
    windows ? win32.resolve(stateRoot) : stateRoot,
    { includeCredential: true },
  );
  key.fill(0);
  return credential;
}

async function checkClientSocket(path: string): Promise<void> {
  if (process.platform === "win32") return;
  const entry = await lstat(path);
  if (!entry.isSocket() || entry.uid !== process.getuid?.() || (entry.mode & 0o777) !== 0o600) {
    throw new Error("Review history socket is not private");
  }
}

function missingSocket(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ECONNREFUSED");
}

async function waitForLocalIO<Result>(signal: AbortSignal | undefined, work: () => Promise<Result>): Promise<Result> {
  if (signal === undefined) return await work();
  signal.throwIfAborted();
  const wait = new AbortController();
  return await Promise.race([
    once(signal, "abort", { signal: wait.signal }).then((): never => { throw signal.reason; }),
    Promise.resolve().then(() => {
      signal.throwIfAborted();
      return work();
    }),
  ]).finally(() => wait.abort());
}

function unreachedReason(error: unknown, dialing: boolean): LocalReviewUnavailable["reason"] {
  if (error instanceof LocalListenerDropped) return "busy";
  return dialing && missingSocket(error) ? "stopped" : "auth";
}

function finiteJsonNumber(_key: string, value: unknown): unknown {
  if (typeof value === "number" && !Number.isFinite(value)) throw new Error("Invalid JSON number");
  return value;
}

function uncertain(operationId?: string): LocalReviewHistoryResult {
  return { kind: "delivery-unconfirmed", ...(operationId === undefined ? {} : { operationId }) };
}

function decodeFailure(bytes: Buffer): LocalReviewUnavailable | undefined {
  if (bytes.length === 1 && bytes[0] === replyInvalid) return invalidRequest;
  if (bytes.length === 1 && bytes[0] === replyBusy) return { kind: "local-unavailable", reason: "busy" };
  return undefined;
}

type Exchange = Readonly<{
  body: Buffer;
  replyLimit: number;
  attemptBudget: number;
  unconfirmed: () => LocalReviewHistoryResult | LocalReviewJudgeRoundResult;
  decode: (bytes: Buffer) => LocalReviewHistoryResult | LocalReviewJudgeRoundResult | undefined;
}>;

function prepareExchange(input: ReviewHistoryOperation | LocalReviewJudgeRequest): Exchange | undefined {
  const text = JSON.stringify(input, finiteJsonNumber);
  const body = Buffer.from(text);
  if (input.name === "review_judge_round") {
    const request = parseLocalReviewJudgeRequest(text);
    if (request === undefined) return undefined;
    const { invocationId, credentialRef } = request;
    return { body, replyLimit: MAX_LOCAL_JUDGE_REPLY_BYTES, attemptBudget: request.subscription === 1 ? subscriptionJudgeResponseMs
      : credentialRef !== undefined ? paidJudgeResponseMs : localJudgeBudgetMs,
      unconfirmed: () => ({ kind: "delivery-unconfirmed", invocationId }),
      decode: (bytes) => {
        if (credentialRef !== undefined && bytes.length === 1 && bytes[0] === replyInvalid) {
          return { kind: "local-unavailable", reason: "credential-handoff-unsupported" };
        }
        if (bytes[0] !== replyJudge) return undefined;
        const reply = parseLocalReviewJudgeReply(strictUtf8.decode(bytes.subarray(1)));
        return reply?.invocationId === invocationId ? reply : undefined;
      } };
  }
  const operation = parseLocalReviewHistoryOperation(text);
  if (operation === undefined) return undefined;
  const operationId = reviewHistoryOperationId(operation);
  return { body, replyLimit: localReviewHistoryResultLimit(), attemptBudget: REVIEW_HISTORY_ATTEMPT_MS,
    unconfirmed: () => uncertain(operationId),
    decode: (bytes) => {
      if (bytes[0] !== replyFleet) return undefined;
      const result = parseLocalReviewHistoryResult(strictUtf8.decode(bytes.subarray(1)));
      return result === undefined ? undefined : { kind: "fleet", result };
    } };
}

export function requestLocalReviewHistory(paths: LocalPaths, input: ReviewHistoryOperation,
  signal?: AbortSignal): Promise<LocalReviewHistoryResult>;
export function requestLocalReviewHistory(paths: LocalPaths, input: LocalReviewJudgeRequest,
  signal?: AbortSignal): Promise<LocalReviewJudgeRoundResult>;
export async function requestLocalReviewHistory(paths: LocalPaths, input: ReviewHistoryOperation | LocalReviewJudgeRequest,
  signal?: AbortSignal): Promise<LocalReviewHistoryResult | LocalReviewJudgeRoundResult> {
  let exchange: Exchange | undefined;
  try { exchange = prepareExchange(input); } catch { return invalidRequest; }
  if (exchange === undefined) {
    if (input.name === "review_judge_round") {
      const limit = input.credentialRef === undefined ? MAX_LOCAL_JUDGE_REQUEST_BYTES : MAX_REVIEW_HISTORY_FRAME_BYTES;
      if (Buffer.byteLength(JSON.stringify(input)) > limit) return { kind: "local-unavailable", reason: "request-too-large" };
    }
    return invalidRequest;
  }
  const { body, unconfirmed, replyLimit, attemptBudget, decode } = exchange;
  let socket: Socket | undefined;
  let key: Buffer | undefined;
  let state: "dial" | "auth" | "sent" = "dial";
  try {
    const path = localReviewSocketPath(paths.stateRoot);
    const authSignal = AbortSignal.any([AbortSignal.timeout(authBudgetMs), ...(signal ? [signal] : [])]);
    await waitForLocalIO(authSignal, () => checkClientSocket(path));
    authSignal.throwIfAborted();
    socket = connect(path);
    socket.on("error", () => undefined);
    await once(socket, "connect", { signal: authSignal });
    state = "auth";
    const credential = await waitForLocalIO(authSignal, () => loadIdentity(paths));
    authSignal.throwIfAborted();
    key = reviewKey(credential.secret);
    const nonces = await authenticateLocalServer(socket, key, authSignal, localReviewAuthDomain(path, credential.nodeId));
    signal?.throwIfAborted();
    const request = sealReviewFrame(body, key, nonces, "request");
    const responseSignal = AbortSignal.any([
      AbortSignal.timeout(requestBudgetMs + attemptBudget + replyBudgetMs + 1_000), ...(signal ? [signal] : []),
    ]);
    state = "sent";
    socket.write(request);
    const bytes = await openReviewFrame(socket, key, nonces, "reply", replyLimit + 1, responseSignal);
    return decode(bytes) ?? decodeFailure(bytes) ?? unconfirmed();
  } catch (error) {
    if (state === "sent" || input.name === "review_judge_round" && input.subscription === 1) return unconfirmed();
    return { kind: "local-unavailable", reason: unreachedReason(error, state === "dial") };
  } finally { key?.fill(0); socket?.destroy(); }
}

function fleetReply(result: ReviewHistoryResult, operationId: string | undefined): Buffer {
  let bytes = Buffer.from(JSON.stringify(result, finiteJsonNumber));
  if (bytes.length > localReviewHistoryResultLimit()) {
    // A write may have landed, so only a read can be told its answer was too large.
    if (operationId !== undefined) return Buffer.from([replyUnconfirmed]);
    bytes = Buffer.from(JSON.stringify({ outcome: "unavailable", reason: "reply-too-large" } satisfies ReviewHistoryResult));
  }
  return Buffer.concat([Buffer.from([replyFleet]), bytes]);
}

async function updateHoldActive(operation: ReviewHistoryOperation | undefined, judge: LocalReviewJudgeRequest | undefined,
  read: (() => Promise<boolean>) | undefined): Promise<boolean> {
  if (judge === undefined && (operation === undefined || operation.name === "review_query")) return false;
  try { return await read?.() === true; }
  catch (error) { process.emitWarning(error instanceof Error ? error : String(error)); return true; }
}

export async function startLocalReviewHistoryListener(paths: LocalPaths, expected: MachineCredential,
  call: (operation: ReviewHistoryOperation) => Promise<ReviewHistoryResult>,
  options: Readonly<{ signal?: AbortSignal; chmodSocket?: Parameters<typeof listenOwnerOnly>[2]; historyBusy?: () => boolean; updateHeld?: () => Promise<boolean>;
    judge?: (request: LocalReviewJudgeRequest, waiter: AbortSignal) => Promise<LocalReviewJudgeReply | Extract<LocalReviewJudgeRoundResult, { kind: "delivery-unconfirmed" }> | undefined> }> = {},
): Promise<{ close(): Promise<void> }> {
  const { signal, chmodSocket, historyBusy, judge, updateHeld } = options;
  signal?.throwIfAborted();
  const path = localReviewSocketPath(paths.stateRoot);
  const credential = await waitForLocalIO(signal, () => loadIdentity(paths));
  signal?.throwIfAborted();
  const key = reviewKey(credential.secret);
  const expectedKey = reviewKey(expected.secret);
  const verified = credential.nodeId === expected.nodeId && timingSafeEqual(key, expectedKey);
  expectedKey.fill(0);
  if (!verified) {
    key.fill(0);
    throw new Error("Review history listener credential mismatch");
  }
  const domain = localReviewAuthDomain(path, credential.nodeId);
  const clients = new Set<Socket>();
  let ready = false;
  let running = false;
  let closing: Promise<void> | undefined;

  async function handle(socket: Socket): Promise<void> {
    const nonces = await authenticateLocalClient(socket, key, AbortSignal.timeout(authBudgetMs), domain);
    const bytes = await openReviewFrame(socket, key, nonces, "request", MAX_LOCAL_JUDGE_REQUEST_BYTES, AbortSignal.timeout(requestBudgetMs));
    if (signal?.aborted || closing || socket.destroyed) return;
    let text: string;
    try { text = strictUtf8.decode(bytes); } catch { text = ""; }
    const operation = parseLocalReviewHistoryOperation(text);
    const judgeRequest = operation === undefined ? parseLocalReviewJudgeRequest(text) : undefined;
    let reply: Buffer;
    const held = await updateHoldActive(operation, judgeRequest, updateHeld);
    if (signal?.aborted || closing || socket.destroyed) return;
    if (held) reply = Buffer.from([replyBusy]);
    else if (judgeRequest !== undefined && judge !== undefined) {
      const waiter = new AbortController();
      const disconnected = () => waiter.abort();
      socket.once("close", disconnected).on("data", () => socket.destroy());
      socket.resume();
      const result = await judge(judgeRequest, waiter.signal);
      socket.off("close", disconnected);
      if (result === undefined) { socket.destroy(); return; }
      const response = result.kind === "judge" && judgeRequest.arguments.skip && judgeRequest.readReceipt !== true
        ? { kind: result.kind, invocationId: result.invocationId, result: result.result } : result;
      const body = Buffer.from(JSON.stringify(response));
      reply = result.kind === "delivery-unconfirmed" || body.length > MAX_LOCAL_JUDGE_REPLY_BYTES ? Buffer.from([replyUnconfirmed])
        : Buffer.concat([Buffer.from([replyJudge]), body]);
    } else if (operation === undefined) reply = Buffer.from([replyInvalid]);
    else if (running || historyBusy?.()) reply = Buffer.from([replyBusy]);
    else {
      running = true;
      try { reply = fleetReply(await call(operation), reviewHistoryOperationId(operation)); } catch { reply = Buffer.from([replyUnconfirmed]); }
      finally { running = false; }
    }
    if (signal?.aborted || closing || socket.destroyed) return;
    const sealed = sealReviewFrame(reply, key, nonces, "reply");
    const deadline = setTimeout(() => socket.destroy(), replyBudgetMs);
    deadline.unref();
    socket.once("close", () => clearTimeout(deadline));
    socket.end(sealed, () => socket.destroy());
  }

  const server = createServer(socket => {
    socket.on("error", () => socket.destroy());
    if (!ready || signal?.aborted || closing || clients.size >= socketCap) { socket.destroy(); return; }
    clients.add(socket);
    socket.once("close", () => clients.delete(socket));
    void handle(socket).catch(() => socket.destroy());
  });
  let startupError: Error | undefined;
  server.on("error", (error: Error) => {
    if (!ready) { startupError ??= error; return; }
    void close().catch(() => undefined);
  });
  try {
    await prepareOwnerOnlySocket(path, "review-history");
    await listenOwnerOnly(server, path, chmodSocket, signal);
    if (startupError !== undefined) {
      try { await close(); }
      catch (error) { throw new AggregateError([startupError, error], "Review listener cleanup failed", { cause: error }); }
      throw startupError;
    }
    ready = true;
  } catch (error) { key.fill(0); throw error; }
  function close(): Promise<void> {
    closing ??= Promise.resolve().then(async () => {
      key.fill(0);
      for (const socket of clients) socket.destroy();
      await closeServer(server);
    });
    return closing;
  }
  return { close };
}
