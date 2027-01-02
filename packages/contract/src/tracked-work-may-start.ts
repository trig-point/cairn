import type { ServerMessage, TrackedWorkMayStartResultMessage } from "./generated/types.ts";

/** Whether a lane may start on a ticket. A script decides on `kind`. */
export type MayStartTicketFacts = NonNullable<TrackedWorkMayStartResultMessage["ticketFacts"]>;
export type MayStartAnswer = TrackedWorkMayStartResultMessage["answer"] & { ticketFacts?: MayStartTicketFacts };

/** One page of a ticket's Linear blockers; past it the host has not read them all. */
export const MAY_START_MAX_BLOCKERS = 50;
/** One page of a ticket's Linear labels; past it the host has not read them all. */
export const MAY_START_MAX_LABELS = 50;
/** The host gives up after this long. */
export const MAY_START_LIMIT_MS = 10_000;
/** Total time a caller waits: past the host's limit, so the host's reason arrives first. */
export const MAY_START_DEADLINE_MS = MAY_START_LIMIT_MS + 5_000;
const MAY_START_RETRY_MS = 4_000;

export const mayStartNotRead = (reason: string): Extract<MayStartAnswer, { kind: "not-read" }> => ({ kind: "not-read", reason });

export const MAY_START_UNREACHABLE = mayStartNotRead("Cannot reach the host");

/** Asks once more after a too-soon reply. A failed `ask` is `not-read`; `signal` is the caller's deadline. */
export async function askMayStart(ask: () => Promise<ServerMessage>, wait: (milliseconds: number, signal: AbortSignal) => Promise<void>, signal: AbortSignal, report: (error: unknown) => void): Promise<MayStartAnswer> {
  try {
    const reply = await ask();
    if (reply.type !== "error" || reply.code !== "too-soon") return mayStartAnswerOf(reply);
    await wait(MAY_START_RETRY_MS, signal);
    return mayStartAnswerOf(await ask());
  } catch (error) {
    report(error);
    return signal.aborted ? mayStartNotRead("No answer in time") : MAY_START_UNREACHABLE;
  }
}

/** The host's answer. Every other reply, an older host's included, is `not-read`, so it can never stop a start. */
function mayStartAnswerOf(reply: ServerMessage): MayStartAnswer {
  if (reply.type === "tracked-work.may-start.result") {
    return reply.ticketFacts === undefined ? reply.answer : { ...reply.answer, ticketFacts: reply.ticketFacts };
  }
  if (reply.type !== "error") return mayStartNotRead("Unexpected reply from the host");
  if (reply.code === "unknown-message-type" || reply.fieldPath === "type") return mayStartNotRead("Update Cairn on the host");
  return mayStartNotRead(reply.code === "too-soon" ? "Host is busy" : `Host answered ${reply.code}`);
}
