import { isDeepStrictEqual } from "node:util";
import { MAX_CLIENT_FRAME_BYTES } from "@cairn/contract";
import type { ConfigEnvironment } from "@cairn/contract/config";
import { systemRetryClock, type RetryClock } from "@cairn/contract/connect-retry";
import { machineSubprotocols, type EndedMove, type MachineCredential } from "@cairn/contract/fleet";
import { gatewayStepGrantSchema, permitsGatewayStep, type GatewayStepCall, type GatewayStepRequest, type GatewayStepResult, MOVE_ANSWER_WITHIN_MILLISECONDS, MOVE_RECORD_PATH, moveQuestionMessageSchema, type MoveAnswer, type MoveQuestionMessage } from "@cairn/contract/host-move";
import { followRecord, readRecordEntries, readRunningMove, saveRecordCopy } from "@cairn/contract/host-record";
import { followEndedMove } from "@cairn/contract/program-run";
import { describeLockRefusal, exchangeMoveRecord, protectInstallLock, readRunningInstall, resolveRoleMoveLockPath, tryTakeRunLock, withMoveRecordSave } from "@cairn/host-service";

import { createMoveReceiver } from "@cairn/host-service/move-transfer";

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

type GatewayStepHandler = (request: GatewayStepRequest, signal: AbortSignal) => Promise<void>;
const GATEWAY_STEP_LIMIT_MILLISECONDS = 30 * 60_000;

function gatewayStepParticipant(environment: ConfigEnvironment, nodeId: string, lifetime: AbortSignal, run: GatewayStepHandler | undefined) {
  let job: { request: GatewayStepRequest; result: GatewayStepResult; stop: AbortController } | undefined;
  async function permitted(request: GatewayStepRequest): Promise<boolean> {
    return !lifetime.aborted && permitsGatewayStep(request, nodeId, await readRecordEntries(environment));
  }
  return {
    async answer({ question, stepCall }: Question): Promise<Answer> {
      try {
        const entries = await readRecordEntries(environment);
        const denied = (message: string): Answer => ({ question, entries: [...entries], stepResult: { status: "failed", reason: message } });
        if (stepCall === undefined || run === undefined) return denied("Gateway move steps are unavailable here.");
        const { request, action } = stepCall;
        if (action === "cancel" && job !== undefined && isDeepStrictEqual(job.request, request)) {
          return { question, entries: [...entries], stepResult: job.result.status === "running" ? { status: "ready" } : job.result };
        }
        if (!permitsGatewayStep(request, nodeId, entries)) return denied("The local move phase or participant differs.");
        if (job?.request.runStartedAt === request.runStartedAt && job.request.number === request.number
          && job.request.recordAt === request.recordAt && job.request.attempt >= request.attempt) {
          if (!isDeepStrictEqual(job.request, request)) return denied("This gateway step attempt was superseded.");
          return { question, entries: [...entries], stepResult: job.result };
        }
        if (action !== "dispatch") return denied("This gateway step attempt is unknown.");
        if (job?.result.status === "running") return denied("Another gateway step is still running.");
        return { question, entries: [...entries], stepResult: { status: "ready" } };
      } catch (error) {
        return { question, failed: reason(error) };
      }
    },
    async start({ action, request }: GatewayStepCall): Promise<void> {
      if (action === "cancel") {
        if (job !== undefined && isDeepStrictEqual(job.request, request)) job.stop.abort();
        return;
      }
      if (run === undefined || !await permitted(request) || job?.result.status === "running") return;
      const current = { request, stop: new AbortController(), result: { status: "running" } as GatewayStepResult };
      job = current;
      const signal = AbortSignal.any([lifetime, current.stop.signal, AbortSignal.timeout(GATEWAY_STEP_LIMIT_MILLISECONDS)]);
      const settle = (result: GatewayStepResult) => {
        if (current.result.status === "running") current.result = result;
        signal.removeEventListener("abort", stopped);
      };
      const stopped = () => settle({ status: "failed", reason: "The gateway step was stopped." });
      signal.addEventListener("abort", stopped, { once: true });
      if (signal.aborted) { stopped(); return; }
      void Promise.resolve().then(() => {
        signal.throwIfAborted();
        return run(request, signal);
      }).then(
        () => settle({ status: "done" }),
        (error: unknown) => settle({ status: "failed", reason: reason(error) }),
      );
    },
  };
}

/** Without a control link, look for questions the heartbeat cannot deliver. */
export function followMoveRecords(options: {
  environment: ConfigEnvironment; uplinkUrl: string; credential: MachineCredential; signal: AbortSignal;
  log: (message: string) => void; controlConnected: () => boolean; clock?: RetryClock; runGatewayStep?: GatewayStepHandler;
}) {
  const { environment, uplinkUrl, credential, signal, log, controlConnected, clock = systemRetryClock } = options;
  const url = new URL(MOVE_RECORD_PATH, uplinkUrl).href;
  const protocols = machineSubprotocols(credential.secret);
  const reporter = createMoveRecordReporter(environment);
  const steps = gatewayStepParticipant(environment, credential.nodeId, signal, options.runGatewayStep);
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
        const confirmed = await exchangeMoveRecord(url, protocols, MAX_CLIENT_FRAME_BYTES, signal, async (message) => {
          const question = moveQuestionMessageSchema.parse(message);
          if (question.question === null) return undefined;
          until = clock.now() + MOVE_ANSWER_WITHIN_MILLISECONDS;
          if (question.stepCall !== undefined) {
            const answer = await steps.answer(question);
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
