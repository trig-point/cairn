import "@cairn/contract/browser-validation";
// Must run before ./app, which creates the router.
import "./features/settings/github-apps/githubAppReturn.ts";

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "./app/index.ts";
import { readStoredAuthToken } from "./app/auth.ts";
import type { AuthContext } from "./app/auth.ts";
import { browserServedLocation, isTunnelServedOrigin } from "./app/tunnelSession.ts";
import { applyStoredTheme, applyStoredUiZoom, followTheme, followUiZoomAcrossTabs } from "./features/settings/index.ts";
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
const accessSession = servedLocation !== undefined && isTunnelServedOrigin(servedLocation);
const entryAuthContext: AuthContext = {
  ...(entryToken === undefined ? {} : { token: entryToken }),
  ...(accessSession ? { accessSession: true } : {}),
};

const rootElement = document.getElementById("root");

if (rootElement === null) {
  throw new Error("Cairn web root element is missing");
}

createRoot(rootElement).render(
  <StrictMode>
    <App auth={entryAuthContext} />
  </StrictMode>,
);
