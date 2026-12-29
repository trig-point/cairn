import type { ConfigEnvironment } from "@cairn/contract/config";
import { readRecordEntries } from "@cairn/contract/host-record";
import { readProgramRun, ROLE_MOVE_RUN } from "@cairn/contract/program-run";
import { isMoveReplaced, moveAnswerMessageSchema, readMoveAnswer, readMoveMachines, readMoveQuestion, saveMoveAnswer, type MoveQuestionMessage } from "@cairn/contract/host-move";

export type MoveRecordTurn = Readonly<{ message: MoveQuestionMessage; take(answer: string): Promise<void> }>;
/** Undefined for a machine that takes no part in an open move. */
export type MoveRecordRoute = (nodeId: string) => Promise<MoveRecordTurn | undefined>;

const nothingAsked: MoveRecordTurn = { message: { question: null }, take: () => Promise.resolve() };

export function createMoveRecordRoute(environment: ConfigEnvironment): MoveRecordRoute {
  return async (nodeId) => {
    if (!(await readMoveMachines(environment)).includes(nodeId)) return undefined;
    // A move that was given up may have left its last save, which would hand out a role that was since given elsewhere.
    const reading = await readProgramRun(ROLE_MOVE_RUN, environment);
    if (reading.kind !== "run" || isMoveReplaced(reading.run.id, await readRecordEntries(environment))) return nothingAsked;
    const asked = await readMoveQuestion(environment);
    if (asked?.machine !== nodeId || (await readMoveAnswer(environment))?.question === asked.question) return nothingAsked;
    const { question, save, makeKey } = asked;
    return {
      message: save === null ? { question, save, ...makeKey && { makeKey } } : { question, save: { role: save.role, number: save.number }, entries: save.entries },
      async take(answer) {
        const parsed = moveAnswerMessageSchema.parse(JSON.parse(answer));
        if (parsed.question !== question) throw new Error("The answer is to another question.");
        // A late answer must not replace the one to the question asked since.
        if ((await readMoveQuestion(environment))?.question !== question) return;
        // A still later question between these two lines goes unanswered: "open" then turns back, a later step waits.
        await saveMoveAnswer({ ...parsed, machine: nodeId }, environment);
      },
    };
  };
}
