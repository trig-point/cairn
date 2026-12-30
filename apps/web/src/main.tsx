import "@cairn/contract/browser-validation";
// Clear codes before ./app creates the router.
import { arrivedSignInCode } from "./app/arrivedSignInCode.ts";
import "./features/settings/github-apps/githubAppReturn.ts";
import { takeWorkflowApproval } from "./features/workflow-changes/approvalReturn.ts";

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { WORKFLOW_APPROVAL_SIGN_IN, WORKFLOW_CHANGES_PAGE_PATH } from "@cairn/contract/workflow-change-view";

import { App } from "./app/index.ts";
import { clearStoredAuthToken, readStoredAuthToken } from "./app/auth.ts";
import { startSignIn } from "./app/startSignIn.ts";
import { browserServedLocation, isTunnelServedOrigin } from "./app/tunnelSession.ts";
import { applyStoredTheme, applyStoredUiZoom, followTheme, followUiZoomAcrossTabs } from "./features/settings/index.ts";
import { readLocalSignIn, signedFetch } from "./features/transport/localSignIn.ts";
import { returnWorkflowApproval } from "./features/workflow-changes/requests.ts";
import "./styles.css";

applyStoredUiZoom();
followUiZoomAcrossTabs();
applyStoredTheme();
followTheme();

const developerToken: string | undefined = import.meta.env.DEV
  ? import.meta.env.VITE_CAIRN_TOKEN
  : undefined;
const servedLocation = browserServedLocation();

const rootElement = document.getElementById("root");

if (rootElement === null) {
  throw new Error("Cairn web root element is missing");
}

const root = createRoot(rootElement);
// Not a top-level await: the bundler would then load the schemas before browser-validation, and the page's policy forbids the eval they try.
async function start(): Promise<void> {
  const approval = takeWorkflowApproval();
  const signIn = await startSignIn({
    code: arrivedSignInCode,
    tunnelServed: servedLocation !== undefined && isTunnelServedOrigin(servedLocation),
    developing: import.meta.env.DEV,
    onWaiting: (text) => root.render(<main className="page-shell"><p role="status">{text}</p></main>),
  });
  if (approval !== undefined) {
    const result = signIn.localSignIn === undefined ? { error: WORKFLOW_APPROVAL_SIGN_IN }
      : await returnWorkflowApproval(approval, signIn.localSignIn);
    if ("changeId" in result) {
      window.location.replace(`${WORKFLOW_CHANGES_PAGE_PATH}/${encodeURIComponent(result.changeId)}`);
    } else {
      root.render(<main className="page-shell">
        <p role="alert">{result.error}</p>
        <a href={WORKFLOW_CHANGES_PAGE_PATH}>Back to Workflow changes</a>
      </main>);
    }
    return;
  }
  const local = signIn.signInMode === "local" || signIn.signInMode === "local-unavailable";
  if (local) {
    try {
      clearStoredAuthToken();
    } catch (error) {
      console.warn("Could not clear the saved passphrase", error);
    }
  }
  const entryToken = local ? undefined : readStoredAuthToken() ?? developerToken;
  let signRequests = signIn.signInMode === "local";
  window.fetch = signedFetch(window.fetch.bind(window), window.location.origin, () => signRequests ? readLocalSignIn() : undefined);
  root.render(
    <StrictMode>
      <App auth={{ ...signIn, ...(entryToken === undefined ? {} : { token: entryToken }) }} setSigningRequests={(enabled) => { signRequests = enabled; }} />
    </StrictMode>,
  );
}

void start();
