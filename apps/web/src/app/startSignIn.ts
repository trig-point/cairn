import { SIGNED_OUT, clearLocalSignIn, readHostSignIn, readLocalSignIn, redeemSignInCode, type SignInStorage } from "../features/transport/localSignIn.ts";
import type { SignInReading } from "@cairn/contract";
import type { AuthContext } from "./auth.ts";

const ASK_AGAIN_MS = 3_000;

const askAgainLater = (): Promise<void> => new Promise((done) => { setTimeout(done, ASK_AGAIN_MS); });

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
function signedInAs(host: SignInReading, localSignIn: string | undefined, signInNotice: string | undefined, { tunnelServed, storage }: Start): AuthContext {
  if (host.mode === "local") return { signInMode: "local", ...(localSignIn === undefined ? { signInNotice } : { localSignIn }) };
  // A host that got a domain since then has no use for it.
  if (localSignIn !== undefined) clearLocalSignIn(localSignIn, storage);
  return { signInMode: host.mode, ...(host.mode === "access" && (host.person || tunnelServed) ? { accessSession: true } : {}) };
}

/** Resolves once the page knows how its host signs people in and whether this browser is signed in. */
export async function startSignIn(start: Start): Promise<AuthContext> {
  const { code, onWaiting, send, storage } = start;
  let signInNotice: string | undefined;
  if (code !== undefined) {
    onWaiting("Signing in...");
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
    // The address decides only while the host says nothing.
    if (start.tunnelServed) return { accessSession: true };
    if (start.developing) return {};
    onWaiting(host === "unreadable" ? "The host can't read its sign-ins" : "No answer from the host");
    await (start.wait ?? askAgainLater)();
  }
}
