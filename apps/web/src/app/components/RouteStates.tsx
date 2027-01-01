import type { ErrorComponentProps } from "@tanstack/react-router";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";
import { PRODUCT_NAME } from "@cairn/contract/config-values";

import { Panel } from "../../shared/index.ts";
import { AuthenticationRequiredError, loginRedirectTarget } from "../auth.ts";

export function RoutePending(): React.JSX.Element {
  return (
    <main className="page-shell" aria-live="polite">
      <Panel>
        <p className="eyebrow">Loading</p>
        <h1>Preparing {PRODUCT_NAME}</h1>
        <p className="lede">The requested view is loading.</p>
      </Panel>
    </main>
  );
}

export interface UnauthenticatedStateProps {
  readonly reason: string | null;
  readonly onSignInAgain: () => void;
}

export function UnauthenticatedState({
  reason,
  onSignInAgain,
}: UnauthenticatedStateProps): React.JSX.Element {
  return (
    <main className="page-shell" aria-live="polite">
      <Panel>
        <h1>Sign in again</h1>
        <p className="lede" role="status">Your sign-in was not accepted.</p>
        {reason === null ? null : (
          <details className="mt-4 text-step--1 text-ink-2">
            <summary className="cursor-pointer">Details</summary>
            <p className="m-0 mt-2">{reason}</p>
          </details>
        )}
        <button className="mt-4" type="button" onClick={onSignInAgain}>
          Sign in again
        </button>
      </Panel>
    </main>
  );
}

export function ExpiredSignInBanner(): React.JSX.Element {
  return (
    <div className="cairn-expired-sign-in-banner fixed inset-x-0 top-0 z-50 flex items-center justify-center gap-3 border-b border-border bg-surface px-3 py-1">
      <span role="status">Your sign-in expired.</span>
      <button type="button" onClick={() => window.location.reload()}>Sign in</button>
    </div>
  );
}

export function OpeningLoginState(): React.JSX.Element {
  return (
    <main className="page-shell" aria-live="polite">
      <Panel>
        <h1>Opening login</h1>
        <p className="lede">You'll return here after you sign in.</p>
      </Panel>
    </main>
  );
}

export function RouteError({
  error,
  reset,
}: ErrorComponentProps): React.JSX.Element {
  const navigate = useNavigate();
  const location = useLocation();
  const authenticationRequired = error instanceof AuthenticationRequiredError;

  useEffect(() => {
    if (!authenticationRequired) {
      return;
    }

    void navigate({
      to: "/login",
      search: { redirect: loginRedirectTarget(location.href) },
      replace: true,
    });
  }, [authenticationRequired, location.href, navigate]);

  if (authenticationRequired) {
    return <OpeningLoginState />;
  }

  const errorMessage = error instanceof AuthenticationRequiredError
    ? "A credential is required to view this page."
    : "The requested view could not be loaded. Try again.";

  return (
    <main className="page-shell">
      <Panel>
        <p className="eyebrow">Unable to load</p>
        <h1>Something went wrong</h1>
        <p className="lede" role="alert">
          {errorMessage}
        </p>
        <button type="button" onClick={reset}>
          Try again
        </button>
      </Panel>
    </main>
  );
}

export function RouteNotFound(): React.JSX.Element {
  return (
    <main className="page-shell">
      <Panel>
        <p className="eyebrow">Not found</p>
        <h1>Page not found</h1>
        <p className="lede">This path is not part of the {PRODUCT_NAME} control plane.</p>
      </Panel>
    </main>
  );
}

