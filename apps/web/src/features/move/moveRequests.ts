import { MOVE_VIEW_API_PATH, MOVE_YES_API_PATH, moveViewSchema, moveYesRefusalSchema, type MoveView, type MoveYesRefusal } from "@cairn/contract/host-move-view";

export const moveKeys = { view: () => ["move", "view"] as const };

const REQUEST_TIMEOUT_MILLISECONDS = 8_000;

export class MoveSignInError extends Error {}

/** `manual` keeps a redirect to the sign-in page apart from a machine that doesn't answer. */
async function send(path: string, signal: AbortSignal | undefined, body?: object): Promise<Response> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MILLISECONDS);
  const response = await fetch(path, {
    cache: "no-store", mode: "same-origin", redirect: "manual", signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
    ...(body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  if (response.type === "opaqueredirect" || response.status === 401 || response.status === 403) throw new MoveSignInError("Sign in again");
  return response;
}

export async function readMove(signal: AbortSignal): Promise<MoveView> {
  const response = await send(MOVE_VIEW_API_PATH, signal);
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
