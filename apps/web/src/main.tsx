import "@cairn/contract/browser-validation";
// Both must run before ./app, which creates the router.
import { arrivedSignInCode } from "./app/arrivedSignInCode.ts";
import "./features/settings/github-apps/githubAppReturn.ts";

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "./app/index.ts";
import { isAuthenticatedContext, readStoredAuthToken } from "./app/auth.ts";
import { startSignIn } from "./app/startSignIn.ts";
import { browserServedLocation, isTunnelServedOrigin } from "./app/tunnelSession.ts";
import { applyStoredTheme, applyStoredUiZoom, followTheme, followUiZoomAcrossTabs } from "./features/settings/index.ts";
import { readLocalSignIn, signedFetch } from "./features/transport/localSignIn.ts";
import { clearKeptDrafts } from "./shared/keptDrafts.ts";
import "./styles.css";

applyStoredUiZoom();
followUiZoomAcrossTabs();
applyStoredTheme();
followTheme();

const developerToken: string | undefined = import.meta.env.DEV
  ? import.meta.env.VITE_CAIRN_TOKEN
  : undefined;
const storedToken = readStoredAuthToken();
const entryToken = storedToken ?? developerToken;
const servedLocation = browserServedLocation();

const rootElement = document.getElementById("root");

if (rootElement === null) {
  throw new Error("Cairn web root element is missing");
}

const root = createRoot(rootElement);
// Not a top-level await: the bundler would then load the schemas before browser-validation, and the page's policy forbids the eval they try.
async function start(): Promise<void> {
  const hadLocalSignIn = readLocalSignIn() !== undefined;
  const signIn = await startSignIn({
    code: arrivedSignInCode,
    tunnelServed: servedLocation !== undefined && isTunnelServedOrigin(servedLocation),
    developing: import.meta.env.DEV,
    onWaiting: (text) => root.render(<main className="page-shell"><p role="status">{text}</p></main>),
  });
  const entryAuth = { ...signIn, ...(entryToken === undefined ? {} : { token: entryToken }) };
  if (!hadLocalSignIn && entryAuth.signInMode !== undefined && entryAuth.signInMode !== "local-unavailable" && !isAuthenticatedContext(entryAuth)) {
    clearKeptDrafts();
  }
  let signRequests = signIn.signInMode === "local";
  window.fetch = signedFetch(window.fetch.bind(window), window.location.origin, () => signRequests ? readLocalSignIn() : undefined);
  root.render(
    <StrictMode>
      <App auth={entryAuth} setSigningRequests={(enabled) => { signRequests = enabled; }} />
    </StrictMode>,
  );
}

void start();
