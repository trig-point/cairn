import { useNavigate, useSearch } from "@tanstack/react-router";
import { useEffect, useState, type FormEvent } from "react";
import { LOCAL_SIGN_IN_COMMAND } from "@cairn/contract";
import { PRODUCT_NAME } from "@cairn/contract/config-values";

import { readLocalSignIn } from "../../features/transport/localSignIn.ts";
import { signOut } from "../signOut.ts";
import { Panel } from "../../shared/index.ts";
import {
  clearAccessRefusal,
  loginRedirectTarget,
  prepareLoginSubmission,
  readAccessRefusal,
  storeAuthToken,
  useOptionalAuth,
} from "../auth.js";
import {
  probeLoginCredential,
  redactTransportDiagnostic,
  resolveSidecarWebSocketUrl,
} from "../../features/transport/index.ts";
import {
  ACCESS_LOGOUT_PATH,
  browserServedLocation,
  readTunnelServedOrigin,
  type ServedLocation,
  type TunnelOriginReading,
} from "../tunnelSession.ts";

type LoginCredentialProbeResult = Awaited<ReturnType<typeof probeLoginCredential>>;

function formatLoginProbeFailure(
  result: Extract<LoginCredentialProbeResult, { accepted: false }>,
  token: string,
): string {
  const safeReason = redactTransportDiagnostic(result.failure.error.message, token);
  switch (result.failure.type) {
    case "credential-refusal":
      return "That passphrase was not accepted.";
    case "version-mismatch":
      return `This page and the ${PRODUCT_NAME} service are different versions. Reload after the update finishes.`;
    case "transport-failed":
      return `${PRODUCT_NAME} could not be reached. Check that it is running and try again.`;
    default:
      console.error("Login verification failed", {
        type: result.failure.type,
        reason: safeReason,
      });
      return `${PRODUCT_NAME} could not check the passphrase.`;
  }
}

/** The tunnel entry point keeps Access first; refusal state adds the passphrase fallback. */
function AccessSignInPanel({ lede, passphraseFallback, refusal }: {
  readonly lede: string;
  readonly passphraseFallback?: React.ReactNode;
  readonly refusal?: boolean;
}): React.JSX.Element {
  return (
    <main className="page-shell">
      <Panel>
        <p className="eyebrow">{PRODUCT_NAME} access</p>
        {refusal === true ? (
          <p className="lede" role="alert" data-walk="login-access-refused">
            {lede}
          </p>
        ) : (
          <p className="lede">{lede}</p>
        )}
        <p className="m-0 text-step--1 text-ink-2">
          {passphraseFallback === undefined
            ? `This page is served through the Cloudflare tunnel, so ${PRODUCT_NAME} signs you in with your Cloudflare identity.`
            : `This page is served through the Cloudflare tunnel, so ${PRODUCT_NAME} signs you in with your Cloudflare identity by default. A passphrase is the fallback.`}
        </p>
        <a
          data-walk="login-access-relogin"
          className="mt-4 inline-block text-step--1 text-accent underline decoration-border-strong underline-offset-4"
          href={ACCESS_LOGOUT_PATH}
        >
          Sign in to Cloudflare again
        </a>
        {passphraseFallback === undefined ? null : (
          <details className="mt-6 text-step--1 text-ink-2">
            <summary data-walk="login-passphrase-disclosure" className="cursor-pointer">
              Sign in with a passphrase instead
            </summary>
            {passphraseFallback}
          </details>
        )}
      </Panel>
    </main>
  );
}

/** For a host that signs browsers in itself. */
function CodeSignInPanel({ notice, enterCode }: {
  readonly notice: string | undefined;
  readonly enterCode: (code: string) => Promise<string | undefined>;
}): React.JSX.Element {
  const [problem, setProblem] = useState(notice);
  const [isSigningIn, setIsSigningIn] = useState(false);
  useEffect(() => { setProblem(notice); }, [notice]);
  const handleSubmit = (submitEvent: FormEvent<HTMLFormElement>): void => {
    submitEvent.preventDefault();
    const typed = new FormData(submitEvent.currentTarget).get("code");
    const code = typeof typed === "string" ? typed.trim() : "";
    if (isSigningIn || code === "") return;
    setProblem(undefined);
    setIsSigningIn(true);
    void enterCode(code).then(setProblem).finally(() => setIsSigningIn(false));
  };
  return (
    <main className="page-shell">
      <Panel>
        <h1>Sign in</h1>
        <p className="lede">Run {LOCAL_SIGN_IN_COMMAND} on the host computer</p>
        <form className="grid gap-4" onSubmit={handleSubmit} aria-busy={isSigningIn}>
          <label className="grid gap-2 text-step--1 text-ink-2">
            Code
            <input className="border border-border-strong bg-bg px-3 py-2 text-ink outline-accent" name="code" autoComplete="off" autoCapitalize="none" spellCheck={false} required disabled={isSigningIn} />
          </label>
          {problem === undefined ? null : <p className="m-0 text-step--1 text-caution" role="alert">{problem}</p>}
          <button className="justify-self-start bg-accent text-surface" type="submit" disabled={isSigningIn}>{isSigningIn ? "Signing in..." : "Sign in"}</button>
        </form>
      </Panel>
    </main>
  );
}

export interface LoginPageProps {
  readonly servedLocation?: ServedLocation | undefined;
  readonly configuredTunnelOrigin?: string | undefined;
}

export function LoginPage({
  servedLocation = browserServedLocation(),
  configuredTunnelOrigin,
}: LoginPageProps = {}): React.JSX.Element {
  const auth = useOptionalAuth();
  const navigate = useNavigate();
  const { redirect } = useSearch({ from: "/login" });
  const [credential, setCredential] = useState("");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isProbing, setIsProbing] = useState(false);
  const [hasAccessRefusal] = useState(() => readAccessRefusal() === "present");

  useEffect(() => {
    if (hasAccessRefusal) {
      clearAccessRefusal();
    }
  }, [hasAccessRefusal]);

  // Also when another tab of this browser signed in.
  const signedInLocally = auth?.localSignIn !== undefined;
  useEffect(() => {
    if (signedInLocally) void navigate({ to: loginRedirectTarget(redirect ?? "/") as never, replace: true });
  }, [navigate, redirect, signedInLocally]);

  const localFlow = auth?.signInMode === "local" || auth?.signInMode === "local-unavailable";
  const saysNotAccess = auth?.signInMode !== undefined && auth.signInMode !== "access";
  const tunnelReading: TunnelOriginReading = servedLocation === undefined || saysNotAccess
    ? "not-tunnel"
    : readTunnelServedOrigin(servedLocation, configuredTunnelOrigin);

  const handleSubmit = (submitEvent: FormEvent<HTMLFormElement>): void => {
    submitEvent.preventDefault();
    if (isProbing) {
      return;
    }
    const submission = prepareLoginSubmission(credential, redirect);
    if (submission === null) {
      setErrorMessage("Enter your passphrase.");
      return;
    }

    setIsProbing(true);
    setErrorMessage(null);
    let probePromise: Promise<LoginCredentialProbeResult>;
    try {
      probePromise = probeLoginCredential({
        url: resolveSidecarWebSocketUrl(),
        token: submission.token,
      });
    } catch {
      setErrorMessage(`This page has no address to reach ${PRODUCT_NAME}.`);
      setIsProbing(false);
      return;
    }

    void probePromise
      .then((result) => {
        if (!result.accepted) {
          setErrorMessage(formatLoginProbeFailure(result, submission.token));
          return;
        }

        try {
          clearAccessRefusal();
          if (auth?.setToken === undefined) {
            storeAuthToken(submission.token);
          } else {
            auth.setToken(submission.token);
          }
          setErrorMessage(null);
          void navigate({ to: submission.redirectTarget as never, replace: true });
        } catch {
          setErrorMessage("This browser could not save your passphrase.");
        }
      })
      .catch(() => {
        setErrorMessage(`${PRODUCT_NAME} could not be reached. Check that it is running and try again.`);
      })
      .finally(() => {
        setIsProbing(false);
      });
  };

  const passphraseForm = (
    <form className="grid gap-4" onSubmit={handleSubmit} aria-busy={isProbing}>
      <label className="grid gap-2 text-step--1 text-ink-2" htmlFor="sidecar-credential">
        Passphrase
        <input
          id="sidecar-credential"
          data-walk="login-passphrase"
          className="border border-border-strong bg-bg px-3 py-2 text-ink outline-accent"
          type="password"
          autoComplete="current-password"
          value={credential}
          disabled={isProbing}
          onChange={(changeEvent) => setCredential(changeEvent.currentTarget.value)}
        />
      </label>
      {errorMessage === null ? null : (
        <p className="m-0 text-step--1 text-caution" role="alert">
          {errorMessage}
        </p>
      )}
      {isProbing ? (
        <p className="m-0 text-step--1 text-ink-2" role="status">
          Checking...
        </p>
      ) : null}
      <button data-walk="login-submit" className="justify-self-start bg-accent text-surface" type="submit" disabled={isProbing}>
        {isProbing ? "Checking..." : "Sign in"}
      </button>
    </form>
  );

  if (auth?.enterCode !== undefined) {
    return <CodeSignInPanel notice={auth.signInNotice} enterCode={auth.enterCode} />;
  }

  if (tunnelReading === "pinned") {
    return hasAccessRefusal ? (
      <AccessSignInPanel
        lede="Your Cloudflare sign-in was not accepted."
        passphraseFallback={passphraseForm}
        refusal
      />
    ) : (
      <AccessSignInPanel lede="Continue with your Cloudflare identity." />
    );
  }

  // A structural reading matches any non-loopback https host, so a LAN proxy or a preview build
  // lands here too. Keeping the passphrase one click away prevents that operator from facing a
  // page with no way in.
  if (tunnelReading === "structural") {
    return (
      <AccessSignInPanel
        lede={`This page looks like it is served through a tunnel, so ${PRODUCT_NAME} offers Cloudflare Access before the passphrase.`}
        passphraseFallback={passphraseForm}
      />
    );
  }

  return (
    <main className="page-shell">
      <Panel>
        <p className="eyebrow">{PRODUCT_NAME} access</p>
        <h1>Sign in to {PRODUCT_NAME}</h1>
        <p className="lede">{localFlow ? `Run ${LOCAL_SIGN_IN_COMMAND} on the host computer` : "Enter your passphrase."}</p>
        {auth?.signInNotice === undefined ? null : <p role="alert">{auth.signInNotice}</p>}
        {localFlow ? null : passphraseForm}
        {localFlow ? null : <p className="mt-4 text-step--1 text-ink-3">Your passphrase stays in this browser session only.</p>}
        {auth?.signInMode === "local-unavailable" && readLocalSignIn() !== undefined
          ? <button type="button" onClick={() => signOut(auth)}>Sign out</button>
          : null}
      </Panel>
    </main>
  );
}
