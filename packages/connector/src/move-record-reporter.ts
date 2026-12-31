import { isDeepStrictEqual } from "node:util";
import { MAX_CLIENT_FRAME_BYTES } from "@cairn/contract";
import type { ConfigEnvironment } from "@cairn/contract/config";
import { systemRetryClock, type RetryClock } from "@cairn/contract/connect-retry";
import { machineSubprotocols, type EndedMove, type MachineCredential } from "@cairn/contract/fleet";
import { MOVE_ANSWER_WITHIN_MILLISECONDS, MOVE_RECORD_PATH, moveQuestionMessageSchema, type MoveAnswer, type MoveQuestionMessage } from "@cairn/contract/host-move";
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

/** Without a control link, look for questions the heartbeat cannot deliver. */
export function followMoveRecords(options: {
  environment: ConfigEnvironment; uplinkUrl: string; credential: MachineCredential; signal: AbortSignal;
  log: (message: string) => void; controlConnected: () => boolean; clock?: RetryClock;
}) {
  const { environment, uplinkUrl, credential, signal, log, controlConnected, clock = systemRetryClock } = options;
  const url = new URL(MOVE_RECORD_PATH, uplinkUrl).href;
  const protocols = machineSubprotocols(credential.secret);
  const reporter = createMoveRecordReporter(environment);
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
        await exchangeMoveRecord(url, protocols, MAX_CLIENT_FRAME_BYTES, signal, async (message) => {
          const question = moveQuestionMessageSchema.parse(message);
          if (question.question === null) return undefined;
          until = clock.now() + MOVE_ANSWER_WITHIN_MILLISECONDS;
          const save = question.save;
          if (save?.role === "host" && question.entries?.some(entry =>
            entry.role === save.role && entry.number === save.number && entry.machine === credential.nodeId && entry.outcome === "done")) {
            return { question: question.question, failed: "The new host needs the final move journal." };
          }
          return reporter.answer(question);
        });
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
