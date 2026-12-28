import { randomInt } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { ConfigEnvironment } from "@cairn/contract/config";
import { systemRetryClock, type RetryClock } from "@cairn/contract/connect-retry";
import { MOVE_ANSWER_WITHIN_MILLISECONDS, readMoveAnswer, removeMoveAnswer, removeMoveQuestion, saveMoveQuestion, type MoveAnswer, type MoveQuestion } from "@cairn/contract/host-move";
import { followRecord, type HostRecordEntry } from "@cairn/contract/host-record";
import { MachineNotReached, type RecordCopy } from "./move-record.ts";

const LOOK_FOR_ANSWER_MILLISECONDS = 1_000;

/** Another machine's copy. It writes nothing there: the machine asks the host, follows its record and answers. */
export function remoteRecordCopy(machine: string, environment: ConfigEnvironment, clock: RetryClock = systemRetryClock): RecordCopy {
  async function ask(save: MoveQuestion["save"]): Promise<Readonly<{ entries: readonly HostRecordEntry[]; installing?: MoveAnswer["installing"] }>> {
    // Only an answer with this number counts, so what a machine said earlier never stands in for it now.
    const question = randomInt(1, 2 ** 47);
    await saveMoveQuestion({ question, machine, save }, environment);
    try {
      for (let waited = 0; waited < MOVE_ANSWER_WITHIN_MILLISECONDS; waited += LOOK_FOR_ANSWER_MILLISECONDS) {
        const answer = await readMoveAnswer(environment);
        if (answer?.question === question && answer.machine === machine) {
          const { entries, failed, installing } = answer;
          if (entries === undefined) throw new Error(failed);
          return { entries, installing };
        }
        await clock.wait(LOOK_FOR_ANSWER_MILLISECONDS, new AbortController().signal);
      }
      throw new MachineNotReached(`no answer in ${String(MOVE_ANSWER_WITHIN_MILLISECONDS / 1_000)} seconds`);
    } finally {
      await removeMoveQuestion(environment);
      await removeMoveAnswer(environment);
    }
  }
  return {
    machine,
    read: async () => (await ask(null)).entries,
    async save(target, { role, number }) {
      const { entries } = await ask({ role, number, entries: [...target] });
      if (!isDeepStrictEqual(followRecord(entries, target, { role, number }), entries)) throw new Error("it didn't save the record.");
    },
    async installing() {
      const { installing } = await ask(null);
      if (installing === undefined) throw new Error("it didn't say.");
      if ("failed" in installing) throw new Error(installing.failed);
      return installing.running ?? undefined;
    },
  };
}
