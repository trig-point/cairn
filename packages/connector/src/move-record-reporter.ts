import { GatewayPrepareRefusal } from "./gateway-prepare-child.ts";
import { isDeepStrictEqual } from "node:util";
import { MAX_CLIENT_FRAME_BYTES } from "@cairn/contract";
import type { ConfigEnvironment } from "@cairn/contract/config";
import { confirmConfigFileSurvives } from "@cairn/contract/config-writer";
import { CONNECT_RETRY_BUDGET_MILLISECONDS, systemRetryClock, type RetryClock } from "@cairn/contract/connect-retry";
import { machineSubprotocols, type EndedMove, type MachineCredential } from "@cairn/contract/fleet";
import { GATEWAY_NO_CUSTOM_IMAGE, GATEWAY_STEP_LIMIT_MILLISECONDS, gatewayTransferErrorClassSchema, gatewayRestartPath, readGatewayRestart, gatewayStepGrantSchema, isGatewayPrepare, isGatewayTransfer, permitsGatewayStep, type GatewayPrepareFacts, type GatewayStepCall, type GatewayRestartState, type GatewayStepRequest, type GatewayStepResult, MOVE_ANSWER_WITHIN_MILLISECONDS, MOVE_RECORD_PATH, moveQuestionMessageSchema, type MoveAnswer, type MoveQuestionMessage } from "@cairn/contract/host-move";
import { followRecord, readRecordEntries, readRunningMove, saveRecordCopy } from "@cairn/contract/host-record";
import { followEndedMove } from "@cairn/contract/program-run";
import { createWindowsConfigWriteOperations, describeLockRefusal, exchangeMoveRecord, protectInstallLock, readRunningInstall, resolveRoleMoveLockPath, tryTakeRunLock, withMoveRecordSave } from "@cairn/host-service";

import { createMoveReceiver } from "@cairn/host-service/move-transfer";
import { gatewayTransferRefusal } from "@cairn/host-service/move-pipe-client";

type Question = Extract<MoveQuestionMessage, { question: number }>;
type Answer = Omit<MoveAnswer, "machine">;
type ReceiverAttempt = Readonly<{ question: number; key: ReturnType<typeof createMoveReceiver> }>;

export async function followMoveEnd(move: EndedMove, environment: ConfigEnvironment, localNodeId: string): Promise<boolean> {
  const path = resolveRoleMoveLockPath(environment);
  const attempt = await tryTakeRunLock(path);
  if (attempt.kind === "busy") return false;
  if (attempt.kind !== "held") throw new Error(describeLockRefusal(attempt));
  try {
    await protectInstallLock(path);
    return await followEndedMove(move, environment, undefined, localNodeId);
  } finally { attempt.lock.release(); }
}

function reason(error: unknown): string {
  return ((error instanceof Error ? error.message || error.name : String(error)) || "The error had no details.").slice(0, 1_000);
}

/** Owns one connector's record confirmations and its receiving key for the current attempt. */
export function createMoveRecordReporter(environment: ConfigEnvironment) {
  let receiver: ReceiverAttempt | undefined;
  return {
    async receiverKey(fingerprint: string) {
      const attempt = receiver;
      const key = await attempt?.key;
      return receiver === attempt && key?.fingerprint === fingerprint ? key : undefined;
    },
    async answer({ question, save, entries: wanted, makeKey }: Question): Promise<Answer> {
      try {
        if (save !== null) {
          if (wanted === undefined) throw new Error("The host didn't send the record to save.");
          const path = resolveRoleMoveLockPath(environment);
          const attempt = await tryTakeRunLock(path);
          if (attempt.kind !== "held") throw new Error(`Cannot take the move run lock: ${describeLockRefusal(attempt)}`);
          try {
            await protectInstallLock(path);
            return await withMoveRecordSave(wanted, save, environment, async () => {
              const expected = followRecord(await readRecordEntries(environment), wanted, save);
              await saveRecordCopy(wanted, save, environment);
              const entries = await readRecordEntries(environment);
              if (!isDeepStrictEqual(entries, expected)) throw new Error("The record read back differs from the host's.");
              if (entries.some(entry => entry.role === save.role && entry.number === save.number && entry.outcome !== "open")) receiver = undefined;
              return { question, entries: [...entries] };
            });
          } finally { attempt.lock.release(); }
        }
        if (makeKey && receiver?.question !== question) receiver = { question, key: createMoveReceiver() };
        const attempt = makeKey ? receiver : undefined;
        const [entries, installing, key] = await Promise.all([
          readRecordEntries(environment),
          readRunningInstall(environment).then(
            running => ({ running: running ?? null }),
            (error: unknown) => ({ failed: reason(error) }),
          ),
          attempt?.key.catch((error: unknown) => {
            if (receiver === attempt) receiver = undefined;
            throw error;
          }),
        ]);
        if (attempt !== undefined && receiver !== attempt) throw new Error("The move receiver attempt was replaced.");
        return { question, entries: [...entries], installing, ...(key === undefined ? {} : { receiverKey: key.fingerprint }) };
      } catch (error) {
        return { question, failed: reason(error) };
      }
    },
  };
}

type ReconcileRestart = (attempt: GatewayRestartState["attempt"],
  action: "inspect" | "cancel") => Promise<"busy" | "queued" | "settled">;
type GatewayStepHandler = (request: GatewayStepRequest, signal: AbortSignal, cleanup?: boolean) => Promise<void | "detached" | typeof GATEWAY_NO_CUSTOM_IMAGE | GatewayPrepareFacts>;

async function confirmGatewayRestart(environment: ConfigEnvironment, replaced: boolean, controlConnected: () => boolean, expiresAt: number): Promise<GatewayStepResult> {
  if (!replaced || !controlConnected()) return Date.now() < expiresAt ? { status: "running" }
    : { status: "failed", reason: "The replacement connector did not reconnect in time." };
  const writes = process.platform === "win32" ? createWindowsConfigWriteOperations() : undefined;
  await confirmConfigFileSurvives(gatewayRestartPath(environment), writes);
  return { status: controlConnected() ? "done" : "running" };
}

export function gatewayStepParticipant(environment: ConfigEnvironment, nodeId: string, lifetime: AbortSignal, run: GatewayStepHandler | undefined, connector: string | undefined, controlConnected: () => boolean, reconcile?: ReconcileRestart, clock = systemRetryClock, log?: (message: string) => void) {
  type Job = { request: GatewayStepRequest; result: GatewayStepResult; facts?: GatewayPrepareFacts; stop: AbortController; cleanup?: boolean };
  let job: Job | undefined;
  let lastFailure: { request: GatewayStepRequest; detail: string } | undefined;
  function answerError(request: GatewayStepRequest | undefined, error: unknown): string {
    if (request === undefined) return reason(error);
    const transfer = isGatewayTransfer(request.step);
    if (!transfer && !isGatewayPrepare(request.step)) return reason(error);
    const refusal = transfer && !(error instanceof GatewayPrepareRefusal) ? gatewayTransferRefusal(error) : undefined;
    const reply = refusal?.refused ?? (error instanceof GatewayPrepareRefusal ? reason(error) : "The gateway prepare failed. Check the connector log on that machine.");
    const errorClass = refusal?.errorClass ?? (error instanceof GatewayPrepareRefusal ? gatewayTransferErrorClassSchema.safeParse(error.cause).data : undefined);
    const detail = transfer ? `${request.step}: ${reply}${errorClass === undefined ? "" : ` (${errorClass})`}`
      : error instanceof Error && error.cause !== undefined ? `${reason(error)} Cause: ${reason(error.cause)}` : reason(error);
    if (lastFailure?.detail !== detail || !isDeepStrictEqual(lastFailure.request, request)) {
      lastFailure = { request, detail };
      log?.(detail);
    }
    return reply;
  }
  async function permitted(request: GatewayStepRequest): Promise<boolean> {
    return !lifetime.aborted && permitsGatewayStep(request, nodeId, await readRecordEntries(environment));
  }
  let inspection: Promise<"busy" | "queued" | "settled"> | undefined;
  async function inspectRestart(attempt: GatewayRestartState["attempt"], remainingMilliseconds: number) {
    if (reconcile === undefined) return undefined;
    const budget = Math.min(CONNECT_RETRY_BUDGET_MILLISECONDS / 2, remainingMilliseconds - 1_000);
    if (budget <= 0) return undefined;
    inspection ??= reconcile(attempt, "inspect").finally(() => { inspection = undefined; });
    const timer = new AbortController();
    try {
      return await Promise.race([inspection, clock.wait(budget, timer.signal).then(() => undefined)]);
    } finally { timer.abort(); }
  }
  async function restartAnswer({ request, action }: GatewayStepCall, admitted: boolean, remainingMilliseconds: number): Promise<GatewayStepResult | undefined> {
    if (connector === undefined || (!admitted && action !== "cancel")) return undefined;
    let saved = await readGatewayRestart(environment);
    if (saved === undefined) return undefined;
    const matches = isDeepStrictEqual(saved.attempt.request, request);
    if (!admitted && !matches) return undefined;
    if (saved.result.status === "running" && reconcile !== undefined) {
      if (matches && action === "cancel") return { status: "ready" };
      if (await inspectRestart(saved.attempt, remainingMilliseconds) === "settled") saved = await readGatewayRestart(environment);
    }
    return restartResult(request, saved);
  }
  function restartResult(request: GatewayStepRequest, saved: GatewayRestartState | undefined): GatewayStepResult | Promise<GatewayStepResult> | undefined {
    if (saved === undefined) return undefined;
    const previous = saved.attempt.request;
    if (isDeepStrictEqual(previous, request)) return saved.result.status === "done"
      ? confirmGatewayRestart(environment, saved.attempt.connector !== connector, controlConnected, saved.attempt.expiresAt) : saved.result;
    if (saved.result.status === "running") return { status: "failed", reason: "A gateway restart is still running." };
    if (request.step === "restart" && previous.runStartedAt === request.runStartedAt
      && previous.number === request.number && previous.attempt >= request.attempt) {
      return { status: "failed", reason: "This gateway restart attempt was superseded." };
    }
    return undefined;
  }
  function localAnswer({ request, action }: GatewayStepCall, admitted: boolean): GatewayStepResult {
    if (admitted && action === "cancel" && request.step === "try-image" && request.image !== undefined
      && job?.result.status !== "running" && !(job?.cleanup && isDeepStrictEqual(job.request, request))) return { status: "ready" };
    if (action === "cancel" && job !== undefined && isDeepStrictEqual(job.request, request)) {
      return job.result.status === "running" && !job.stop.signal.aborted && !job.cleanup ? { status: "ready" } : job.result;
    }
    if (!admitted) return { status: "failed", reason: "The local move phase or participant differs." };
    if (job?.request.runStartedAt === request.runStartedAt && job.request.number === request.number
      && job.request.recordAt === request.recordAt && job.request.attempt >= request.attempt) {
      return isDeepStrictEqual(job.request, request) ? job.result : { status: "failed", reason: "This gateway step attempt was superseded." };
    }
    if (action !== "dispatch") return { status: "failed", reason: "This gateway step attempt is unknown." };
    if (job?.result.status === "running") return { status: "failed", reason: "Another gateway step is still running." };
    return { status: "ready" };
  }
  return {
    async answer({ question, stepCall }: Question, remainingMilliseconds = CONNECT_RETRY_BUDGET_MILLISECONDS): Promise<Answer> {
      try {
        const entries = await readRecordEntries(environment);
        if (stepCall === undefined || run === undefined) {
          return { question, entries: [...entries], stepResult: { status: "failed", reason: "Gateway move steps are unavailable here." } };
        }
        const admitted = permitsGatewayStep(stepCall.request, nodeId, entries);
        const stepResult = await restartAnswer(stepCall, admitted, remainingMilliseconds) ?? localAnswer(stepCall, admitted);
        const facts = stepCall.action !== "cancel" && stepResult.status === "done" && job !== undefined
          && isDeepStrictEqual(job.request, stepCall.request) ? job.facts : undefined;
        return { question, entries: [...entries], stepResult,
          ...(facts === undefined ? {} : { prepareFacts: { attempt: stepCall.request.attempt, facts } }) };
      } catch (error) {
        return { question, failed: answerError(stepCall?.request, error) };
      }
    },
    async start({ action, request }: GatewayStepCall): Promise<void> {
      const cleanup = action === "cancel" && request.step === "try-image" && request.image !== undefined && job?.result.status !== "running";
      if (action === "cancel" && !cleanup) {
        if (job !== undefined && isDeepStrictEqual(job.request, request)) job.stop.abort();
        const saved = reconcile === undefined || request.step !== "restart" ? undefined : await readGatewayRestart(environment);
        if (saved?.result.status === "running" && isDeepStrictEqual(saved.attempt.request, request)) await reconcile?.(saved.attempt, "cancel");
        return;
      }
      if (run === undefined || !await permitted(request) || job?.result.status === "running") return;
      const current: Job = { request, stop: new AbortController(), result: { status: "running" }, cleanup };
      job = current;
      const signal = AbortSignal.any([lifetime, current.stop.signal, AbortSignal.timeout(GATEWAY_STEP_LIMIT_MILLISECONDS)]);
      const stopped = { status: "failed", reason: "The gateway step was stopped." } as const;
      void Promise.resolve().then(() => {
        signal.throwIfAborted();
        return run(request, signal, cleanup);
      }).then(
        (result) => {
          if (result === "detached") { if (job === current) job = undefined; }
          else {
            if (typeof result === "object" && !signal.aborted) {
              current.facts = result;
              if (result.trialImageLeft !== undefined) log?.(`Could not remove trial image ${result.trialImageLeft}.`);
            }
            current.result = signal.aborted ? stopped : { status: "done", ...(result === GATEWAY_NO_CUSTOM_IMAGE ? { note: result } : {}) };
          }
        },
        (error: unknown) => {
          const failure = answerError(request, error);
          current.result = signal.aborted && !((isGatewayPrepare(request.step) || isGatewayTransfer(request.step)) && error instanceof GatewayPrepareRefusal)
            ? stopped : { status: "failed", reason: failure };
        },
      );
    },
  };
}

/** Without a control link, look for questions the heartbeat cannot deliver. */
export function followMoveRecords(options: {
  environment: ConfigEnvironment; uplinkUrl: string; credential: MachineCredential; signal: AbortSignal;
  log: (message: string) => void; controlConnected: () => boolean; clock?: RetryClock;
  runGatewayStep?: (request: GatewayStepRequest, signal: AbortSignal, receiverKey: ReturnType<typeof createMoveRecordReporter>["receiverKey"], cleanup?: boolean) => ReturnType<GatewayStepHandler>;
  restartConnector?: string; reconcileRestart?: ReconcileRestart;
}) {
  const { environment, uplinkUrl, credential, signal, log, controlConnected, clock = systemRetryClock } = options;
  const url = new URL(MOVE_RECORD_PATH, uplinkUrl).href;
  const protocols = machineSubprotocols(credential.secret);
  const reporter = createMoveRecordReporter(environment);
  const run = options.runGatewayStep;
  const steps = gatewayStepParticipant(environment, credential.nodeId, signal,
    run === undefined ? undefined : (request, stop, cleanup) => run(request, stop, fingerprint => reporter.receiverKey(fingerprint), cleanup),
    options.restartConnector, controlConnected, options.reconcileRestart, clock, log);
  const isParticipant = async () => {
    const move = await readRunningMove(environment);
    return move?.machine === credential.nodeId || move?.previousMachine === credential.nodeId;
  };
  let active: Promise<void> | undefined;
  let until = clock.now();
  const follow = async () => {
    let problem: string | undefined;
    while (!signal.aborted) {
      try {
        if (!await isParticipant() && controlConnected() && clock.now() >= until) return;
        let ready: GatewayStepCall | undefined;
        let granted: number | undefined;
        const confirmed = await exchangeMoveRecord(url, protocols, MAX_CLIENT_FRAME_BYTES, signal, async (message, remainingMilliseconds) => {
          const question = moveQuestionMessageSchema.parse(message);
          if (question.question === null) return undefined;
          until = clock.now() + MOVE_ANSWER_WITHIN_MILLISECONDS;
          if (question.stepCall !== undefined) {
            const answer = await steps.answer(question, remainingMilliseconds);
            if (answer.stepResult?.status === "ready") ready = question.stepCall;
            return answer;
          }
          const save = question.save;
          if (save?.role === "host" && question.entries?.some(entry =>
            entry.role === save.role && entry.number === save.number && entry.machine === credential.nodeId && entry.outcome === "done")) {
            return { question: question.question, failed: "The new host needs the final move journal." };
          }
          return reporter.answer(question);
        }, reply => { granted = gatewayStepGrantSchema.parse(reply).attempt; });
        if (confirmed && ready !== undefined && ready.request.attempt === granted) await steps.start(ready);
        problem = undefined;
      } catch (error) {
        const line = reason(error);
        if (line !== problem && !signal.aborted) log(line);
        problem = line;
      }
      await clock.wait(1_000, signal);
    }
  };
  const resume = () => active ??= follow().catch((error: unknown) => { if (!signal.aborted) log(reason(error)); })
    .finally(() => { active = undefined; });
  return { ...reporter, resume, asked: () => { until = clock.now() + MOVE_ANSWER_WITHIN_MILLISECONDS; return resume(); } };
}
