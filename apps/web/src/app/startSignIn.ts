import { SIGNED_OUT, SIGN_IN_RETRY_MS, SIGN_OUT_PENDING, clearLocalSignIn, hasPendingSignOuts, readHostSignIn, readLocalSignIn, redeemSignInCode, retryPendingSignOuts, type SignInStorage } from "../features/transport/localSignIn.ts";
import type { SignInReading } from "@cairn/contract";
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

/** What the host's answer makes of this browser. */
export function signedInAs(host: SignInReading, localSignIn: string | undefined, signInNotice: string | undefined, { tunnelServed, storage }: Pick<Start, "tunnelServed" | "storage">): AuthContext {
  if (host.mode === "local") return { signInMode: "local", ...(localSignIn === undefined ? { signInNotice } : { localSignIn }) };
  // A host that got a domain since then has no use for it.
  if (localSignIn !== undefined) clearLocalSignIn(localSignIn, storage);
  return { signInMode: host.mode, ...(host.mode === "access" && (host.person || tunnelServed) ? { accessSession: true } : {}) };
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
    if (host === "ended") {
      clearLocalSignIn(localSignIn!, storage);
      signInNotice ??= SIGNED_OUT;
      continue;
    }
    if (typeof host === "object") return signedInAs(host, localSignIn, signInNotice, start);
    if (host === "unreadable") return { signInMode: "passphrase", signInNotice: "The host can't read its sign-ins" };
    // The address decides only while the host says nothing.
    if (start.tunnelServed) return { accessSession: true };
    if (start.developing) return {};
    onWaiting("No answer from the host");
    await (start.wait ?? askAgainLater)();
  }
}
