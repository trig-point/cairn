import type { ServerMessage, TrackedWorkMayStartResultMessage } from "./generated/types.ts";

/** Whether a lane may start on a ticket. A script decides on `kind`. */
export type MayStartAnswer = TrackedWorkMayStartResultMessage["answer"];

export const mayStartNotRead = (reason: string): Extract<MayStartAnswer, { kind: "not-read" }> => ({ kind: "not-read", reason });

/** The host's answer. Every other reply, an older host's included, is `not-read`, so it can never stop a start. */
export function mayStartAnswerOf(reply: ServerMessage): MayStartAnswer {
  if (reply.type === "tracked-work.may-start.result") return reply.answer;
  if (reply.type !== "error") return mayStartNotRead("Unexpected reply from the host");
  if (reply.code === "unknown-message-type" || reply.fieldPath === "type") return mayStartNotRead("Update Cairn on the host");
  return mayStartNotRead(reply.code === "too-soon" ? "Host is busy" : `Host answered ${reply.code}`);
}
