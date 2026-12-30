import {
  LOCAL_SIGN_IN_COMMAND, LOCAL_SIGN_IN_END_PATH, LOCAL_SIGN_IN_ENDED_ERROR, LOCAL_SIGN_IN_HEADER, LOCAL_SIGN_IN_PAGE_PATH, LOCAL_SIGN_IN_PATH, LOCAL_SIGN_IN_REPAIR, LOCAL_SIGN_IN_USE_PATH, type SignInReading,
} from "@cairn/contract";
import { answerSignInQuestion } from "./localSignInPersonCheck.ts";

export const LOCAL_SIGN_IN_STORAGE_KEY = "cairn.sign-in";
const PENDING_SIGN_OUT_KEY = "cairn.pending-sign-outs";
export const SIGNED_OUT = `Signed out. Run ${LOCAL_SIGN_IN_COMMAND}.`;
export const SIGN_OUT_PENDING = "Host unavailable. Sign-out finishes when it’s back.";
export const SIGN_OUT_FAILED = "Could not end or save the sign-out.";
export const SIGN_IN_RETRY_MS = 3_000;
/** A use is reported this often at most; the host writes it down no more often either. */
export const USE_REPORT_INTERVAL_MS = 60 * 60 * 1_000;
export const REQUEST_LIMIT_MS = 5_000;

export type SignInStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** Undefined where the browser forbids storage; reading the property alone can throw. */
function browserStorage(): SignInStorage | undefined {
  try {
    return typeof window === "undefined" ? undefined : window.localStorage;
  } catch (error) {
    console.error("This browser forbids storage", error);
    return undefined;
  }
}

function pendingSignOuts(storage: SignInStorage | undefined): string[] {
  const saved = storage?.getItem(PENDING_SIGN_OUT_KEY);
  if (saved == null) return [];
  try {
    const entries: unknown = JSON.parse(saved);
    return Array.isArray(entries) ? entries.filter((entry): entry is string => typeof entry === "string" && entry.length > 0) : [];
  } catch (error) {
    console.warn("Could not read pending sign-outs", error);
    return [];
  }
}

export const readLocalSignIn = (storage = browserStorage()): string | undefined => {
  const signIn = storage?.getItem(LOCAL_SIGN_IN_STORAGE_KEY);
  return signIn == null || pendingSignOuts(storage).includes(signIn) ? undefined : signIn;
};

/** Removes only the sign-in that ended: another tab may have stored a newer one. */
export function clearLocalSignIn(signIn: string, storage = browserStorage()): void {
  if (storage?.getItem(LOCAL_SIGN_IN_STORAGE_KEY) === signIn) storage.removeItem(LOCAL_SIGN_IN_STORAGE_KEY);
}

/** Takes the code from behind the # and clears the address, so that no history entry keeps the code. */
export function takeSignInCode(address: Pick<Location, "hash" | "pathname" | "search">, replaceAddress: (path: string) => void): string | undefined {
  if (address.pathname !== LOCAL_SIGN_IN_PAGE_PATH) return undefined;
  const code = new URLSearchParams(address.hash.slice(1)).get("code");
  replaceAddress("/");
  return code === null || code === "" ? undefined : code;
}

/** Trades the one-time code for a sign-in and keeps it in this browser. */
export async function redeemSignInCode(code: string, send: typeof fetch = fetch, storage = browserStorage()): Promise<Readonly<{ signIn: string } | { problem: string }>> {
  let previous: string | undefined;
  try {
    previous = readLocalSignIn(storage);
    // Tried first, so that a browser that keeps nothing doesn't use up the code. Other tabs follow the real key.
    const trial = `${LOCAL_SIGN_IN_STORAGE_KEY}.trial`;
    storage!.setItem(trial, "1");
    storage!.removeItem(trial);
  } catch (error) {
    console.error("This browser can't keep the sign-in", error);
    return { problem: "This browser can't keep the sign-in" };
  }
  try {
    const trade = async (recovery?: boolean, proof?: { id: string; response: unknown }) => {
      const headers = new Headers({ "content-type": "application/json" });
      if (previous !== undefined && recovery === undefined && proof === undefined) headers.set(LOCAL_SIGN_IN_HEADER, previous);
      const response = await send(LOCAL_SIGN_IN_PATH, {
        method: "POST", redirect: "error", headers, body: JSON.stringify({ code, recovery, proof }), signal: AbortSignal.timeout(REQUEST_LIMIT_MS),
      });
      const reply = await response.json() as { signIn?: unknown; error?: unknown } | null;
      return response.ok ? reply : { error: reply?.error };
    };
    const reply = await answerSignInQuestion(await trade(), trade);
    if (typeof reply?.signIn === "string") {
      storage!.setItem(LOCAL_SIGN_IN_STORAGE_KEY, reply.signIn);
      if (previous !== undefined && previous !== reply.signIn) {
        void endLocalSignIn(previous, send, storage).catch((error: unknown) => {
          console.error("Could not end the previous sign-in", error);
        });
      }
      return { signIn: reply.signIn };
    }
    if (typeof reply?.error === "string") return { problem: reply.error };
  } catch (error) {
    console.error("The sign-in code could not be traded", error);
  }
  return { problem: `No answer. Run ${LOCAL_SIGN_IN_COMMAND}.` };
}

/** Only "ended" says that this sign-in is over. */
export type HostSignIn = SignInReading | "ended" | "unreadable" | "repair-needed" | "no-answer";

function isEndedReply(status: number, reply: unknown): boolean {
  return status === 401 && reply !== null && typeof reply === "object"
    && Object.keys(reply).length === 1 && "error" in reply && reply.error === LOCAL_SIGN_IN_ENDED_ERROR;
}

/** Asks the host how it signs people in and whether this sign-in still counts. */
export async function readHostSignIn(signIn: string | undefined, send: typeof fetch = fetch): Promise<HostSignIn> {
  try {
    const response = await send(LOCAL_SIGN_IN_PATH, {
      cache: "no-store", redirect: "manual", signal: AbortSignal.timeout(REQUEST_LIMIT_MS), ...(signIn === undefined ? {} : { headers: { [LOCAL_SIGN_IN_HEADER]: signIn } }),
    });
    // A proxy's own error pages are HTML; only the host answers in JSON.
    if (response.headers.get("content-type")?.includes("json") !== true) return "no-answer";
    if (response.status === 503) {
      const reply = await response.json() as { error?: unknown } | null;
      return reply?.error === LOCAL_SIGN_IN_REPAIR ? "repair-needed" : "unreadable";
    }
    const reading = await response.json() as Partial<SignInReading> | null;
    if (signIn !== undefined && isEndedReply(response.status, reading)) return "ended";
    if (response.ok && (reading?.mode === "access" || reading?.mode === "local" || reading?.mode === "passphrase")) return { mode: reading.mode, person: reading.person === true };
  } catch (error) {
    console.warn("The host did not say how it signs people in", error);
  }
  return "no-answer";
}

async function confirmSignOut(signIn: string, send: typeof fetch): Promise<boolean> {
  try {
    const response = await send(LOCAL_SIGN_IN_END_PATH, { method: "POST", redirect: "error", headers: { [LOCAL_SIGN_IN_HEADER]: signIn }, signal: AbortSignal.timeout(REQUEST_LIMIT_MS) });
    if (response.status === 404) return true;
    if ((response.status !== 200 && response.status !== 401) || response.headers.get("content-type")?.includes("json") !== true) return false;
    const reply: unknown = await response.json();
    if (reply === null || typeof reply !== "object" || Array.isArray(reply)) return false;
    return response.status === 200 ? Object.keys(reply).length === 0 : isEndedReply(response.status, reply);
  } catch (error) {
    console.error("The host did not answer the sign-out", error);
  }
  return false;
}

function savePendingSignOuts(storage: SignInStorage | undefined, signIns: string[]): void {
  if (signIns.length === 0) storage?.removeItem(PENDING_SIGN_OUT_KEY);
  else storage?.setItem(PENDING_SIGN_OUT_KEY, JSON.stringify(signIns));
}

async function finishSignOut(signIn: string, send: typeof fetch, storage: SignInStorage | undefined): Promise<boolean> {
  if (!await confirmSignOut(signIn, send)) return false;
  clearLocalSignIn(signIn, storage);
  savePendingSignOuts(storage, pendingSignOuts(storage).filter((pending) => pending !== signIn));
  return true;
}

/** Keeps a sign-out available across reloads before removing it from active use. */
export async function endLocalSignIn(signIn: string, send: typeof fetch = fetch, storage = browserStorage()): Promise<string> {
  try {
    if (storage === undefined) throw new Error("Sign-out storage unavailable");
    savePendingSignOuts(storage, [...new Set([...pendingSignOuts(storage), signIn])]);
  } catch (error) {
    console.warn("Could not save the pending sign-out", error);
    const confirmed = await confirmSignOut(signIn, send);
    clearLocalSignIn(signIn, storage);
    return confirmed ? SIGNED_OUT : SIGN_OUT_FAILED;
  }
  clearLocalSignIn(signIn, storage);
  return await finishSignOut(signIn, send, storage) ? SIGNED_OUT : SIGN_OUT_PENDING;
}

export function hasPendingSignOuts(storage = browserStorage()): boolean {
  return pendingSignOuts(storage).length > 0;
}

export async function retryPendingSignOuts(send: typeof fetch = fetch, storage = browserStorage()): Promise<boolean> {
  await Promise.all(pendingSignOuts(storage).map((signIn) => finishSignOut(signIn, send, storage)));
  return !hasPendingSignOuts(storage);
}

/** Adds the sign-in to every request to the page's own host, and to no other. */
export function signedFetch(send: typeof fetch, pageOrigin: string, read: () => string | undefined = readLocalSignIn): typeof fetch {
  return (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, pageOrigin);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    if (url.origin !== pageOrigin) {
      if (!headers.has(LOCAL_SIGN_IN_HEADER)) return send(input, init);
      headers.delete(LOCAL_SIGN_IN_HEADER);
      return send(input, { ...init, headers });
    }
    if (!headers.has(LOCAL_SIGN_IN_HEADER)) {
      const signIn = read();
      if (signIn === undefined || (url.pathname === LOCAL_SIGN_IN_PATH && init?.method === "POST")) return send(input, init);
      headers.set(LOCAL_SIGN_IN_HEADER, signIn);
    }
    // The host takes one or the other, never both.
    headers.delete("authorization");
    const redirect = init?.redirect ?? (input instanceof Request ? input.redirect : undefined);
    return send(input, { ...init, headers, redirect: redirect === "manual" ? "manual" : "error" });
  };
}

/** Tells the host after a real click or key press that the person is here. Returns how to stop. */
export function reportSignInUse(
  page: Pick<Window, "addEventListener" | "removeEventListener">, signIn: string, send: typeof fetch = fetch, now: () => number = Date.now,
): () => void {
  let reportedAt = Number.NEGATIVE_INFINITY;
  let sending = false;
  const act = (event: Event): void => {
    if (!event.isTrusted || sending || now() - reportedAt < USE_REPORT_INTERVAL_MS) return;
    sending = true;
    const at = now();
    send(LOCAL_SIGN_IN_USE_PATH, { method: "POST", redirect: "error", headers: { [LOCAL_SIGN_IN_HEADER]: signIn }, signal: AbortSignal.timeout(REQUEST_LIMIT_MS) })
      // An unanswered report is sent again with the next click.
      .then((response) => { if (response.ok) reportedAt = at; }, (error: unknown) => { console.warn("The host did not take the report of use", error); })
      .finally(() => { sending = false; });
  };
  const events = ["pointerdown", "keydown"] as const;
  // The terminal keeps its key presses to itself.
  const early = { capture: true };
  for (const name of events) page.addEventListener(name, act, early);
  return () => { for (const name of events) page.removeEventListener(name, act, early); };
}
