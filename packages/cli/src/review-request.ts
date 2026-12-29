import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { requestLocalReviewHistory, type LocalReviewHistoryResult, type LocalReviewJudgeRoundResult } from "@cairn/connector";
import { gatewayClientPorts } from "./fleet-model-gateway.ts";
import { canonicalBrowserOrigin, configuredPublicBrowserOrigin, ConfigResolutionError, loadConfig, MODEL_BALANCER_IDS, type CairnConfig, type ConfigFailure } from "@cairn/contract/config";
import {
  MAX_LOCAL_JUDGE_REQUEST_BYTES, MAX_REVIEW_HISTORY_FRAME_BYTES, parseReviewRequest, reviewHistoryOperationId, type LocalReviewJudgeRequest, type ReviewHistoryOperation,
} from "@cairn/contract/fleet";
import { judgeCostFields, noJudgeSpend, paidFailureCost, unknownJudgeCost, type JudgeReportedCost, type ReviewJudgeRoundResult } from "@cairn/contract/judge-history";
import {
  easternDay, shiftDay, reportMarkdownFor,
} from "@cairn/contract/review-report";
import { approachRecorded, companiesNowSchema, isJudgeCredentialReference, judgeRoundInput, JUDGE_HANDOFF_ENV, panelRunRecorded, reportStoreError, type CompaniesNow, type PanelRunWrite } from "@cairn/contract/review-history-tools";
import { admissionClock } from "./admission-probe.ts";
import { emitCommandRun } from "./command-telemetry.ts";
import { bindInstallProgress, installWait } from "./install-progress.ts";
import { waitForHistory } from "./review-busy.ts";

type ConfigError = { readonly kind: "config-error"; readonly reason: Exclude<ConfigFailure, "missing"> };
type RequestReply = LocalReviewHistoryResult | ConfigError;
type JudgeReply = LocalReviewJudgeRoundResult | ConfigError | { readonly kind: "not-configured" };

type RequestIO = Readonly<{
  input: AsyncIterable<Uint8Array | string>;
  write: (body: string) => void;
  warn: (line: string) => void;
  dispatch: (operation: ReviewHistoryOperation) => Promise<RequestReply>;
  judge: (request: LocalReviewJudgeRequest) => Promise<JudgeReply>;
  judgeUnenrolled: () => Promise<boolean>;
  /** The owner's judge handoff reference; present when the CLI runs under --judge-handoff, which makes the round paid. */
  judgeCredentialRef?: string | undefined;
}>;

async function readOperation(input: RequestIO["input"]) {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const chunks: string[] = [];
  let bytes = 0;
  try {
    for await (const chunk of input) {
      const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      bytes += buffer.byteLength;
      if (bytes > MAX_REVIEW_HISTORY_FRAME_BYTES) return undefined;
      chunks.push(decoder.decode(buffer, { stream: true }));
    }
    chunks.push(decoder.decode());
    return parseReviewRequest(chunks.join(""));
  } catch {
    return undefined;
  }
}

function refusal(io: RequestIO, result: object, exitCode: number): number {
  io.warn(JSON.stringify(result));
  return exitCode;
}

type UnavailableReason = Exclude<Extract<LocalReviewJudgeRoundResult, { kind: "judge-unavailable" }>["reason"], "conflict">;

// The connector answered, so the request was delivered; only busy, deadline and in-doubt are worth resending as is.
const unavailableAdvice: Record<UnavailableReason, string> = {
  busy: "Judge is busy with another round. Retry with the same operation ID.",
  deadline: "Judge ran out of time before writing. Retry with the same operation ID.",
  "in-doubt": "Judge outcome is unknown. Retry with the same operation ID to read it. "
    + "A member without a review judge also reports this.",
  "control-unavailable": "Connector has no link to the history writer. Check the connector.",
  stopped: "Connector is stopping. Start it again, then retry.",
  "runner-failed": "Judge runner failed. Check the connector log.",
  "reply-too-large": "Judge reply is too large for the local connection.",
  "replay-capacity": "Connector cannot hold another judge replay. Retry later.",
  "round-too-large": "Round has too many findings for one judge run. Split the round.",
  "not-enrolled": "Connector has no subscription judge. Run the round on a member with a review judge.",
  "credential-unavailable": "Connector could not verify the judge credential handoff. Check the connector log.",
};

const handoffAdvice = "Run review_judge_round under the credential owner: "
  + "cairn-review-credential-owner --judge-handoff --google <Google API base URL> -- cairn review-request";

type UnavailableDetail = { reason?: UnavailableReason; operationId: string };

type ClaimDetail = { judgeRunId: string; roundKey: string };

/** The cost of a failure this CLI writes itself, with no backing receipt. */
type UnsentCost = (code: string) => JudgeReportedCost;

/** An ID this CLI minted cannot follow an earlier spend; a caller's operation ID can, whatever this request asks for. */
function unsentCost(callerOperationId: boolean): UnsentCost {
  return code => callerOperationId ? paidFailureCost(code, undefined) : noJudgeSpend;
}

/** Every failure names its cost: `noJudgeSpend` only where this request provably claimed nothing. */
function writeJudgeFailure(io: RequestIO, code: string, message: string, cost: JudgeReportedCost | UnsentCost,
  claim?: ClaimDetail | UnavailableDetail): number {
  const reported = typeof cost === "function" ? cost(code) : cost;
  const result: Extract<ReviewJudgeRoundResult, { status: "failed" }> & { roundKey?: string; reason?: UnavailableReason; operationId?: string } = {
    ok: false, status: "failed", code, message, judgeRunId: null, ...judgeCostFields(reported), ...claim,
  };
  io.write(JSON.stringify(result));
  return 4;
}

function verifiedJudgeResult(reply: JudgeReply, invocationId: string, roundKey: string, skip: boolean, subscription: boolean) {
  if (reply.kind !== "judge" || reply.invocationId !== invocationId || reply.receipt === undefined) return;
  const { receipt, result } = reply;
  if (receipt.roundKey !== roundKey || receipt.judgeRunId !== result.judgeRunId || receipt.status !== result.status ||
      subscription !== ("subscription" in receipt)) return;
  switch (receipt.status) {
    case "completed": return result.status === "completed" &&
      result.judgments === receipt.judgments && result.routings === receipt.routings &&
      result.published === receipt.published && result.queued === receipt.queued &&
      result.suppressRecommended === receipt.suppressRecommended ? result : undefined;
    case "failed": return !skip ? result : undefined;
    case "skipped": return skip ? result : undefined;
  }
}

/** A paid retry the connector answered from the run its operation ID settled: no receipt exists to check, so the run is the outcome. */
function replayedPaidResult(reply: JudgeReply, invocationId: string, paid: boolean) {
  if (!paid || reply.kind !== "judge" || reply.invocationId !== invocationId || reply.replayed !== true) return undefined;
  const { result } = reply;
  return result.status === "failed" || (result.status === "noop" && result.runStatus === "completed") ? result : undefined;
}

/** The named run's own cost: recorded once it completed, unknown while it is claimed. */
function namedRunCost(outcome: Extract<ReviewJudgeRoundResult, { status: "noop" }>): JudgeReportedCost {
  if (outcome.costUsd === null || outcome.costStatus === "unknown") {
    return { status: "unknown", ...(outcome.costUnavailable === undefined ? {} : { unavailable: outcome.costUnavailable }) };
  }
  return { status: "known", usd: outcome.costUsd };
}

function writeJudgeRefusal(io: RequestIO, reply: JudgeReply, invocationId: string, roundKey: string, skip: boolean, paid: boolean,
  unsent: UnsentCost): number | undefined {
  if (skip && reply.kind === "local-unavailable" && reply.reason === "invalid-request") {
    return writeJudgeFailure(io, "INVALID_REQUEST", "Connector refused the skip. Upgrade it to this CLI's release.", unsent);
  }
  if (reply.kind !== "judge" || reply.invocationId !== invocationId) return undefined;
  const outcome = reply.result;
  if (outcome.status === "noop" && reply.receipt === undefined) {
    const claim = skip ? undefined : { judgeRunId: outcome.judgeRunId, roundKey };
    const cost = skip ? unsent : namedRunCost(outcome);
    return outcome.runStatus === "completed"
      ? writeJudgeFailure(io, "JUDGE_ALREADY_COMPLETED", `Round is already complete. ${outcome.message}`, cost, claim)
      : writeJudgeFailure(io, "JUDGE_ALREADY_CLAIMED", `Round already has an active judge. ${outcome.message}`, cost, claim);
  }
  // A subscription failure with no run and no receipt was refused before its claim.
  if (outcome.status === "failed" && !paid && !skip && reply.receipt === undefined && outcome.judgeRunId === null) {
    return writeJudgeFailure(io, outcome.code, outcome.message, unsent);
  }
  // A paid failure without a terminal receipt (refused before a claim, or replayed from its run) still names its cause.
  if (outcome.status === "failed" && (paid || (skip && (outcome.code === "JUDGE_ROUND_NOT_FOUND" || outcome.code === "JUDGE_LEASE_NOT_HELD")))) {
    io.write(JSON.stringify(outcome));
    return 4;
  }
  return undefined;
}

type JudgeRoundOperation = Extract<ReturnType<typeof parseReviewRequest>, { name: "review_judge_round" }>;
type JudgeArguments = Extract<ReturnType<typeof judgeRoundInput.safeParse>, { success: true }>["data"];

/** Picks the request shape: a skip, a paid round under the owner's handoff, or a subscription round. */
function prepareJudgeRequest(io: RequestIO, input: JudgeArguments, invocationId: string, callerOperationId: boolean) {
  const skip = input.skip === true;
  const credentialRef = skip ? undefined : io.judgeCredentialRef;
  const unsent = unsentCost(callerOperationId);
  if (credentialRef !== undefined && !isJudgeCredentialReference(credentialRef)) {
    return writeJudgeFailure(io, "JUDGE_CREDENTIAL_UNAVAILABLE", `Judge credential handoff is invalid. ${handoffAdvice}`, unsent);
  }
  const request = { name: "review_judge_round", arguments: input, invocationId,
    ...(skip ? { readReceipt: true as const } : credentialRef !== undefined ? { credentialRef } : { subscription: 1 as const }) } as const;
  if (Buffer.byteLength(JSON.stringify(request)) > MAX_LOCAL_JUDGE_REQUEST_BYTES) {
    return writeJudgeFailure(io, "REQUEST_TOO_LARGE", "Judge request is too large", unsent);
  }
  return { request, skip, subscription: !skip && credentialRef === undefined, unsent };
}

function writeUnavailableReply(io: RequestIO, reply: JudgeReply, invocationId: string, unsent: UnsentCost): number | undefined {
  if (reply.kind === "local-unavailable" && reply.reason === "request-too-large") {
    return writeJudgeFailure(io, "REQUEST_TOO_LARGE", "Judge request is too large", unsent);
  }
  if (reply.kind === "local-unavailable" && reply.reason === "credential-handoff-unsupported") {
    return writeJudgeFailure(io, "JUDGE_CREDENTIAL_UNAVAILABLE", "Connector does not accept a judge credential handoff. Upgrade it to this CLI's release.",
      unsent);
  }
  if (reply.kind !== "judge-unavailable" || reply.invocationId !== invocationId) return undefined;
  const { reason } = reply;
  if (reason === "conflict") {
    // The ID's first request may have run and spent.
    return writeJudgeFailure(io, "OPERATION_CONFLICT", "Judge invocation ID is in use", unknownJudgeCost, { operationId: invocationId });
  }
  // The connector reports in-doubt once this request sent a claim or terminal write; other reasons sent none.
  return writeJudgeFailure(io, `JUDGE_${reason.toUpperCase().replaceAll("-", "_")}`, unavailableAdvice[reason],
    reason === "in-doubt" ? unknownJudgeCost : unsent, { reason, operationId: invocationId });
}

async function runJudgeRequest(operation: JudgeRoundOperation, io: RequestIO): Promise<number> {
  const input = judgeRoundInput.safeParse(operation.arguments);
  const callerOperationId = operation.operationId !== undefined;
  if (!input.success) {
    return writeJudgeFailure(io, "BAD_INPUT", input.error.message, unsentCost(callerOperationId));
  }
  const invocationId = operation.operationId ?? randomUUID();
  const unconfirmed = () => refusal(io, { kind: "delivery-unconfirmed", operationId: invocationId }, 3);
  const prepared = prepareJudgeRequest(io, input.data, invocationId, callerOperationId);
  if (typeof prepared === "number") return prepared;
  const { request, skip, subscription, unsent } = prepared;
  const roundKey = input.data.roundKey.trim();
  try {
    // An operation ID may name an earlier claim, which the connector can report without a judge.
    if (subscription && !callerOperationId && await io.judgeUnenrolled()) {
      return writeJudgeFailure(io, "JUDGE_CREDENTIAL_UNAVAILABLE",
        `No judge credential handoff, and this machine has no reviewHistory.subscriptionJudge, reviewHistory.codexJudge or reviewHistory.claudeJudge. ${handoffAdvice}`, unsent);
    }
    const reply = await io.judge(request);
    if (reply.kind === "not-configured") {
      return writeJudgeFailure(io, reply.kind, "Review history is not configured", unsent);
    }
    const result = verifiedJudgeResult(reply, invocationId, roundKey, skip, subscription) ?? replayedPaidResult(reply, invocationId, !skip && !subscription);
    if (result !== undefined) {
      io.write(JSON.stringify(reply.kind === "judge" && reply.tier !== undefined ? { ...result, tier: reply.tier } : result));
      return result.status === "failed" ? 4 : 0;
    }
    // Exit and output stay as for any undelivered round; the reason says a later retry can work.
    if (reply.kind === "local-unavailable" && reply.reason === "busy") {
      return refusal(io, { kind: "delivery-unconfirmed", operationId: invocationId, reason: reply.reason }, 3);
    }
    const exitCode = writeUnavailableReply(io, reply, invocationId, unsent)
      ?? writeJudgeRefusal(io, reply, invocationId, roundKey, skip, !skip && !subscription, unsent);
    if (exitCode !== undefined) return exitCode;
  } catch {
    return unconfirmed();
  }
  return unconfirmed();
}

/** Only the store's own word that this run is stored, now or before, counts. */
function confirmsApproach({ isError, content }: Readonly<{ isError?: boolean | undefined; content: readonly Record<string, unknown>[] }>, runId: unknown): boolean {
  const body = content[0]?.text;
  if (isError === true || typeof body !== "string") return false;
  try {
    const answer = approachRecorded.safeParse(JSON.parse(body));
    return answer.success && answer.data.runId === runId;
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}

export async function runReviewRequest(args: readonly string[], io: RequestIO): Promise<number> {
  if (args.length !== 0) return refusal(io, { kind: "invalid-request" }, 2);
  const operation = await readOperation(io.input);
  if (operation === undefined) return refusal(io, { kind: "invalid-request" }, 2);

  if (operation.name === "review_judge_round") return runJudgeRequest(operation, io);
  let reply: RequestReply;
  try {
    reply = await io.dispatch(operation);
  } catch {
    return refusal(io, { kind: "delivery-unconfirmed", operationId: reviewHistoryOperationId(operation) }, 1);
  }
  if (reply.kind !== "fleet") return refusal(io, reply, 1);
  if (reply.result.outcome !== "tool-result") {
    const tooLarge = operation.name === "review_query" && "reason" in reply.result && reply.result.reason === "reply-too-large";
    return refusal(io, { ...reply.result, operationId: reviewHistoryOperationId(operation),
      ...(tooLarge && { message: "The answer is too large. Ask for a shorter period or a lower `limit`." }) }, 1);
  }

  if (operation.name === "approach_record" && !confirmsApproach(reply.result.result, operation.arguments.runId)) {
    return refusal(io, { ...reply.result.result, operationId: operation.operationId }, 1);
  }
  if (reply.result.result._meta?.moreRoundsMatch === true) io.warn("More rounds match than `limit` returned.");
  io.write(JSON.stringify(reply.result.result));
  return 0;
}

type InstalledRoute = ConfigError | { readonly kind: "not-configured" }
  | { readonly stateRoot: string; readonly credentialPath: string; readonly nodeId: string; readonly unenrolledMember: boolean };

// The data host never takes subscriptionJudge (the schema forbids it), so only a member can lack enrollment.
export function isUnenrolledMember(
  reviewHistory: { dataHostNodeId: string; subscriptionJudge?: object | undefined; codexJudge?: object | undefined;
    claudeJudge?: object | undefined }, nodeId: string): boolean {
  const { dataHostNodeId, subscriptionJudge, codexJudge, claudeJudge } = reviewHistory;
  return dataHostNodeId !== nodeId && subscriptionJudge === undefined && codexJudge === undefined && claudeJudge === undefined;
}

async function loadInstalledReviewRoute(environment?: NodeJS.ProcessEnv): Promise<InstalledRoute> {
  const config = await loadConfig(environment && { environment }).catch((error: unknown) => ({
    failure: error instanceof ConfigResolutionError ? error.failure ?? "unreadable" : "unreadable" as const,
  }));
  if ("failure" in config && config.failure !== "missing") {
    return { kind: "config-error", reason: config.failure };
  }
  if ("failure" in config || config.connector === undefined || config.reviewHistory === undefined) {
    return { kind: "not-configured" };
  }
  const { paths, uplink } = config.connector;
  const unenrolledMember = isUnenrolledMember(config.reviewHistory, config.daemon.nodeId);
  return { stateRoot: paths.stateRoot, credentialPath: uplink.credentialPath, nodeId: config.daemon.nodeId, unenrolledMember };
}

function installedRequestIO(input: RequestIO["input"], write: RequestIO["write"]): RequestIO {
  const progress = bindInstallProgress();
  let route: ReturnType<typeof loadInstalledReviewRoute> | undefined;
  const paths = () => route ??= loadInstalledReviewRoute();
  const wait = { progress, elapsed: true };
  return {
    input, write,
    warn: line => progress.write(`${line}\n`),
    dispatch: async operation => {
      const local = await paths();
      if ("kind" in local) {
        return local.kind === "config-error" ? local : { kind: "fleet", result: { outcome: "unavailable", reason: local.kind } };
      }
      return waitForHistory(operation.name, () => requestLocalReviewHistory(local, operation), progress);
    },
    judge: async request => {
      const local = await paths();
      if ("kind" in local) return local;
      return installWait(wait, "Waiting for judge round", admissionClock, () => requestLocalReviewHistory(local, request));
    },
    judgeCredentialRef: process.env[JUDGE_HANDOFF_ENV],
    judgeUnenrolled: async () => {
      const local = await paths();
      return !("kind" in local) && local.unenrolledMember;
    },
  };
}

/** Sends one approach check to the review store; returns undefined once it is confirmed, otherwise why it is not. */
export async function storeApproachCheck(operation: ReviewHistoryOperation): Promise<string | undefined> {
  let refused = "";
  const io = installedRequestIO(Readable.from([JSON.stringify(operation)]), () => undefined);
  const exitCode = await runReviewRequest([], { ...io, warn: line => { refused = line; } });
  return exitCode === 0 ? undefined : refused || "no reply";
}

export type PanelSend = (operation: ReviewHistoryOperation, signal: AbortSignal) =>
  Promise<{ readonly kind: "stored" } | { readonly kind: "refused" | "unreached"; readonly why: string }>;

/** Only these say the store will never take this write; anything else is tried again. */
const REFUSED_FOR_GOOD: ReadonlySet<string> = new Set(["BAD_INPUT", "RUN_CONFLICT"]);

export function panelAnswer(reply: Awaited<ReturnType<HistoryAsk>>, runId: unknown): Awaited<ReturnType<PanelSend>> {
  if (reply.kind !== "fleet" || reply.result.outcome !== "tool-result") {
    return { kind: "unreached", why: JSON.stringify(reply.kind === "fleet" ? reply.result : reply) };
  }
  const { isError, content } = reply.result.result;
  const body = typeof content[0]?.text === "string" ? content[0].text : "";
  let value: unknown;
  try { value = JSON.parse(body); }
  catch (error) { return { kind: "unreached", why: `unreadable reply (${(error as Error).name})` }; }
  const stored = panelRunRecorded.safeParse(value);
  if (isError !== true && stored.success && stored.data.runId === runId) return { kind: "stored" };
  const refusal = reportStoreError.safeParse(value);
  return { kind: isError === true && refusal.success && REFUSED_FOR_GOOD.has(refusal.data.code) ? "refused" : "unreached",
    why: (refusal.success ? refusal.data.message : body).replaceAll(/\s+/gu, " ") };
}

export type HistoryAsk = (operation: ReviewHistoryOperation, signal: AbortSignal) => Promise<RequestReply | { readonly kind: "not-configured" }>;

/** Asks the review store through this machine's connector. */
export const askHistory: HistoryAsk = async (operation, signal) => {
  const local = await loadInstalledReviewRoute();
  if ("kind" in local) return local;
  const progress = bindInstallProgress();
  return waitForHistory(operation.name, () => requestLocalReviewHistory(local, operation, signal), progress);
};

/** Whether the host has this machine's run; throws where it did not say. */
export async function isRunStored(runId: string, signal: AbortSignal, ask: HistoryAsk = askHistory): Promise<boolean> {
  const local = await loadInstalledReviewRoute();
  if ("kind" in local) throw new Error(local.kind);
  const reply = await ask({ name: "review_run_read", arguments: { machine: local.nodeId, runId } }, signal);
  if (reply.kind !== "fleet" || reply.result.outcome !== "tool-result" || reply.result.result.isError === true) throw new Error(JSON.stringify(reply));
  const body = reply.result.result.content[0]?.text;
  if (typeof body !== "string") throw new Error("The host's answer could not be read");
  return (JSON.parse(body) as { run: unknown }).run !== null;
}

/** The host's answer to a question about the companies. A busy host is asked again; a refusal or no answer is `not-read`. */
export async function companiesAnswer(name: string, ask: () => Promise<LocalReviewHistoryResult>, signal: AbortSignal,
  clock?: Parameters<typeof waitForHistory>[3]): Promise<CompaniesNow> {
  try {
    // Setup waits under its own progress line.
    const progress = name === "review_set_up_record" ? undefined : bindInstallProgress();
    const reply = await waitForHistory(name, () => { signal.throwIfAborted(); return ask(); }, progress, clock, signal);
    if (reply.kind !== "fleet" || reply.result.outcome !== "tool-result" || reply.result.result.isError) return { state: "not-read" };
    const body = reply.result.result.content[0]?.text;
    const answer = JSON.parse(typeof body === "string" ? body : "{}") as { companies?: unknown };
    return companiesNowSchema.parse(answer.companies);
  } catch (error) {
    if (name === "review_set_up_record") throw error;
    // A host that cannot be asked, or an older one, never reads as fine.
    console.error(`Reviewer companies could not be read: ${error instanceof Error ? error.message : String(error)}`);
    return { state: "not-read" };
  }
}

async function askCompanies(operation: ReviewHistoryOperation, signal: AbortSignal,
  environment?: NodeJS.ProcessEnv): Promise<CompaniesNow> {
  const local = await loadInstalledReviewRoute(environment);
  if ("kind" in local) return { state: "not-read" };
  return companiesAnswer(operation.name, () => requestLocalReviewHistory(local, operation, signal), signal);
}

export type CompaniesRead = (runId: string, signal: AbortSignal) => Promise<CompaniesNow>;

/** The read must name a machine, but its `companies` field is the same for any: this command doesn't know its own ID. */
const ANY_MACHINE = "-";
export const readCompaniesNow: CompaniesRead = (runId, signal) =>
  askCompanies({ name: "review_run_read", arguments: { machine: ANY_MACHINE, runId } }, signal);

export type SetUpRecord = (reviewers: NonNullable<PanelRunWrite["setUp"]>, signal: AbortSignal,
  environment: NodeJS.ProcessEnv) => Promise<CompaniesNow>;

export const recordSetUp: SetUpRecord = (reviewers, signal, environment) => {
  const runId = `setup-${randomUUID()}`;
  // This computer's time, as its reviews report theirs: the newest answer wins.
  const at = new Date().toISOString();
  return askCompanies({ name: "review_set_up_record", operationId: runId, arguments: { runId, at, setUp: reviewers } }, signal, environment);
};

/** Where this computer's person adds a reviewer: the web app's address, and whether accounts are added there at all. */
export type AddReviewer = Readonly<{ browserOrigin?: string | undefined; gateway: boolean }>;

export function hasReviewerGatewayChoices(gateway: NonNullable<CairnConfig["connector"]>["modelGateway"]): boolean {
  const routes = gateway?.mode === "gateway" ? gateway : gatewayClientPorts(gateway);
  return MODEL_BALANCER_IDS.filter(kind => routes[kind] !== undefined).length >= 2;
}

/** A member's web address is its uplink's; a host's is the one it serves itself. */
export function addReviewerFrom(config: CairnConfig): AddReviewer {
  const member = config.sidecar.fleet === undefined ? config.connector?.uplink.browserOrigin : undefined;
  return {
    browserOrigin: member === undefined ? configuredPublicBrowserOrigin(config.sidecar.allowedOrigins, config.tunnel.browserHostname)
      : canonicalBrowserOrigin(member),
    gateway: hasReviewerGatewayChoices(config.connector?.modelGateway),
  };
}

/** What a person reads about it: nothing unless one company reviews alone or the host could not say. */
export function companiesLine(companies: CompaniesNow, { browserOrigin, gateway }: AddReviewer): string | undefined {
  if (companies.state === "not-read") return "Reviewer companies: not read";
  if (companies.state !== "one") return undefined;
  if (!gateway) return `${companies.line}: sign in to it on this computer`;
  const link = browserOrigin === undefined ? "Settings on the host, under Providers" : `${browserOrigin}${companies.settings}`;
  return `${companies.line}: ${link}`;
}

/** Sends one pull request panel's run through this machine's connector. */
export const sendPanelRun: PanelSend = async (operation, signal) => {
  try {
    const reply = await askHistory(operation, signal);
    return panelAnswer(reply, "runId" in operation.arguments ? operation.arguments.runId : undefined);
  } catch (error) {
    return { kind: "unreached", why: error instanceof Error ? error.message : String(error) };
  }
};

/** The store answered, and said no. */
export class ReviewStoreRefusal extends Error {
  public readonly code: string | undefined;
  public constructor(told: string) {
    const { code, message } = JSON.parse(told) as { code?: string; message?: string };
    super(`the host refused: ${message ?? told}`);
    this.code = code;
  }
}

/** Asks the review store one question and returns its JSON; anything but an answer is thrown with the store's own words. */
export async function askReviewStore(operation: ReviewHistoryOperation): Promise<unknown> {
  let body = "", refused = "";
  const io = installedRequestIO(Readable.from([JSON.stringify(operation)]), text => { body += text; });
  const exitCode = await runReviewRequest([], { ...io, warn: line => { refused = line; } });
  if (exitCode !== 0) throw new Error(`the host gave no answer: ${refused || "no reply"}`);
  const { isError, content } = JSON.parse(body) as { isError?: boolean; content: { text?: string }[] };
  const text = content[0]?.text ?? "";
  if (isError === true) throw new ReviewStoreRefusal(text);
  return JSON.parse(text);
}

export async function runInstalledReviewRequest(args: readonly string[]): Promise<number> {
  const started = process.hrtime.bigint();
  let exitCode = 1;
  try {
    exitCode = await runReviewRequest(args, installedRequestIO(process.stdin, body => { process.stdout.write(body); }));
    return exitCode;
  } finally { await emitCommandRun("review-request", started, exitCode, process.env); }
}

/** `cairn review-report [date]`: one day's report as Markdown, yesterday's by default. */
export async function runReviewReport(args: readonly string[], options: Readonly<{
  io?: (input: RequestIO["input"], write: RequestIO["write"]) => RequestIO;
  print?: (text: string) => void;
  fail?: (text: string) => void;
  now?: number;
}> = {}): Promise<number> {
  const print = options.print ?? (text => { process.stdout.write(text); });
  const fail = options.fail ?? (text => { process.stderr.write(`${text}\n`); });
  const date = args[0] ?? shiftDay(easternDay(options.now ?? Date.now()), -1);
  if (args.length > 1 || !/^\d{4}-\d{2}-\d{2}$/u.test(date)) {
    fail("Usage: cairn review-report [YYYY-MM-DD]");
    return 2;
  }
  const started = process.hrtime.bigint();
  let body = "", refused = "", outcome = 1;
  const request = JSON.stringify({ name: "review_report", arguments: { date } });
  try {
    const io = (options.io ?? installedRequestIO)(Readable.from([request]), text => { body += text; });
    // The refusal is kept for the one line below instead of being printed on its own.
    const exitCode = await runReviewRequest([], { ...io, warn: line => { refused = line; } });
    const markdown = exitCode === 0 ? reportMarkdownFor(date, body) : undefined;
    if (markdown !== undefined) {
      print(markdown);
      outcome = 0;
    } else {
      fail(`No review report for ${date}: ${body || refused || "no reply"}`);
      outcome = exitCode === 0 ? 1 : exitCode;
    }
    return outcome;
  } finally { await emitCommandRun("review-report", started, outcome, process.env); }
}
