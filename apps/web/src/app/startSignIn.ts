import { PRODUCT_NAME } from "@cairn/contract/config-values";
import { LOCAL_SIGN_IN_REPAIR } from "@cairn/contract";
import { SIGNED_OUT, SIGN_IN_RETRY_MS, SIGN_OUT_PENDING, clearLocalSignIn, hasPendingSignOuts, readHostSignIn, readLocalSignIn, redeemSignInCode, retryPendingSignOuts, type HostSignIn, type SignInStorage } from "../features/transport/localSignIn.ts";
import type { AuthContext } from "./auth.ts";

const askAgainLater = (): Promise<void> => new Promise((done) => { setTimeout(done, SIGN_IN_RETRY_MS); });

type Start = Readonly<{
  code: string | undefined;
  /** The address looks like the public one. */
  tunnelServed: boolean;
  /** Vite serves the page while developing, and it knows no sign-in route. */
  developing: boolean;
  onWaiting: (text: string) => void;
  send?: typeof fetch;
  storage?: SignInStorage;
  wait?: () => Promise<void>;
}>;

type SignInDecision = Readonly<{ auth: AuthContext; discard: boolean }>;

/** An absent decision leaves the current page waiting for the host. */
export function signedInAs(host: HostSignIn, tunnelServed: boolean, localSignIn: string | undefined, signInNotice?: string): SignInDecision | undefined {
  if (host === "ended") return { auth: { signInMode: "local", signInNotice: signInNotice ?? SIGNED_OUT }, discard: localSignIn !== undefined };
  if (host === "repair-needed") return { auth: { signInMode: "local-unavailable", signInNotice: LOCAL_SIGN_IN_REPAIR }, discard: false };
  if (host === "no-answer" || host === "unreadable") {
    if (tunnelServed) return { auth: { accessSession: true }, discard: false };
    return host === "unreadable"
      ? { auth: { signInMode: "local-unavailable", signInNotice: "The host can't read its sign-ins" }, discard: false }
      : undefined;
  }
  const install = host.hostMode === undefined ? {} : { hostMode: host.hostMode };
  if (host.mode === "local") return { auth: { ...install, signInMode: "local",
    ...(localSignIn === undefined ? { signInNotice } : { localSignIn, ...(signInNotice === undefined ? {} : { signInNotice }) }),
  }, discard: false };
  return {
    auth: { ...install, signInMode: host.mode, ...(host.mode === "access" && (host.person || tunnelServed) ? { accessSession: true } : {}) },
    discard: localSignIn !== undefined,
  };
}

/** Resolves once the page knows how its host signs people in and whether this browser is signed in. */
export async function startSignIn(start: Start): Promise<AuthContext> {
  const { code, onWaiting, send, storage } = start;
  let signInNotice = hasPendingSignOuts(storage) ? SIGN_OUT_PENDING : undefined;
  onWaiting(code === undefined ? "Checking sign-in..." : "Signing in...");
  if (signInNotice === SIGN_OUT_PENDING) {
    void retryPendingSignOuts(send, storage).then((finished) => {
      if (finished && signInNotice === SIGN_OUT_PENDING) signInNotice = SIGNED_OUT;
    }, (error: unknown) => { console.error("Could not retry sign-out at startup", error); });
  }
  if (code !== undefined) {
    const traded = await redeemSignInCode(code, send, storage);
    if ("problem" in traded) signInNotice = traded.problem;
  }
  for (;;) {
    const localSignIn = readLocalSignIn(storage);
    const host = await readHostSignIn(localSignIn, send);
    const current = readLocalSignIn(storage);
    if (current !== localSignIn) {
      if (current === undefined) signInNotice ??= SIGNED_OUT;
      continue;
    }
    const next = signedInAs(host, start.tunnelServed, localSignIn, signInNotice);
    if (next !== undefined) {
      if (next.discard && localSignIn !== undefined) clearLocalSignIn(localSignIn, storage);
      return next.auth;
    }
    if (start.developing) return {};
    onWaiting(`No answer from the host. Check that ${PRODUCT_NAME} is running.`);
    await (start.wait ?? askAgainLater)();
  }
}
