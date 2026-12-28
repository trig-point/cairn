import type { ConfigEnvironment } from "@cairn/contract/config";
import { moveAnswerMessageSchema, readMoveAnswer, readMoveMachines, readMoveQuestion, saveMoveAnswer, type MoveQuestionMessage } from "@cairn/contract/host-move";
import { readRecordEntries } from "@cairn/contract/host-record";

export type MoveRecordTurn = Readonly<{ message: MoveQuestionMessage; take(answer: string): Promise<void> }>;
/** Undefined for a machine that takes no part in an open move. */
export type MoveRecordRoute = (nodeId: string) => Promise<MoveRecordTurn | undefined>;

const nothingAsked: MoveRecordTurn = { message: { question: null }, take: () => Promise.resolve() };

export function createMoveRecordRoute(environment: ConfigEnvironment): MoveRecordRoute {
  return async (nodeId) => {
    if (!(await readMoveMachines(environment)).includes(nodeId)) return undefined;
    const asked = await readMoveQuestion(environment);
    if (asked?.machine !== nodeId || (await readMoveAnswer(environment))?.question === asked.question) return nothingAsked;
    const { question, save } = asked;
    return {
      message: { question, save, ...save === null ? {} : { entries: [...await readRecordEntries(environment)] } },
      async take(answer) {
        const parsed = moveAnswerMessageSchema.parse(JSON.parse(answer));
        if (parsed.question !== question) throw new Error("The answer is to another question.");
        // A late answer must not replace the one to the question asked since.
        if ((await readMoveQuestion(environment))?.question !== question) return;
        await saveMoveAnswer({ ...parsed, machine: nodeId }, environment);
      },
    };
  };
}
