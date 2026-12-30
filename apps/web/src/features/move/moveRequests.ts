import { MOVE_DETAILS_UNREADABLE, MOVE_JOURNAL_UNREADABLE, MOVE_PLAN_UNREADABLE, MOVE_REQUEST_TIMEOUT_MILLISECONDS, MOVE_STOP_API_PATH, MOVE_VIEW_API_PATH, MOVE_YES_API_PATH, moveStopResultSchema, moveViewSchema, moveYesRefusalSchema, type MoveStop, type MoveView, type MoveYesRefusal } from "@cairn/contract/host-move-view";

export const moveKeys = { view: () => ["move", "view"] as const };

/** Its message is the line on the screen. Any other error means only that the host didn't answer. */
export class MoveProblem extends Error {}
export class MoveSignInError extends MoveProblem {}
export class MoveJournalError extends MoveProblem {}

/** `manual` keeps a redirect to the sign-in page apart from a machine that doesn't answer. */
async function send(path: string, signal: AbortSignal | undefined, body?: object): Promise<Response> {
  const timeout = AbortSignal.timeout(MOVE_REQUEST_TIMEOUT_MILLISECONDS);
  const response = await fetch(path, {
    cache: "no-store", mode: "same-origin", redirect: "manual", signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
    ...(body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  if (response.type === "opaqueredirect" || response.status === 401 || response.status === 403) throw new MoveSignInError("Your sign-in ended");
  return response;
}

export async function readMove(signal: AbortSignal): Promise<MoveView> {
  const response = await send(MOVE_VIEW_API_PATH, signal);
  // The tunnel's own errors are HTML; only the host answers in JSON.
  if (response.status === 503 && response.headers.get("content-type")?.includes("json") === true) {
    const body: unknown = await response.json();
    if (typeof body === "object" && body !== null && "error" in body
      && (body.error === MOVE_JOURNAL_UNREADABLE || body.error === MOVE_DETAILS_UNREADABLE)) throw new MoveJournalError(body.error);
    throw new MoveProblem(MOVE_PLAN_UNREADABLE);
  }
  if (!response.ok) throw new Error(`The host answered ${String(response.status)}`);
  return moveViewSchema.parse(await response.json());
}

/** With a `failure` nobody knows whether the yes was saved; the next read tells. */
export async function giveMoveYes(digest: string): Promise<Readonly<{ view?: MoveView; refused?: MoveYesRefusal["refused"]; failure?: unknown }>> {
  try {
    const response = await send(MOVE_YES_API_PATH, undefined, { digest });
    if (response.status === 409) return moveYesRefusalSchema.parse(await response.json());
    if (!response.ok) throw new Error(`The host answered ${String(response.status)}`);
    return { view: moveViewSchema.parse(await response.json()) };
  } catch (failure) {
    return { failure };
  }
}

export async function requestMoveStop(move: MoveStop) {
  try {
    const response = await send(MOVE_STOP_API_PATH, undefined, move);
    if (response.status !== 200 && response.status !== 409 && response.status !== 503) throw new Error(`The host answered ${String(response.status)}`);
    return moveStopResultSchema.parse(await response.json());
  } catch (failure) {
    return { failure };
  }
}
