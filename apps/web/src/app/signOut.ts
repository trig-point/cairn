import {
  clearStoredAuthToken,
  isAuthenticatedContext,
  type AuthContext,
} from "./auth.ts";
import { forgetRememberedAgent, type AgentsViewStorage } from "./layout/agentsViewTarget.ts";
import { clearKeptDrafts } from "../shared/keptDrafts.ts";
import {
  ACCESS_LOGOUT_PATH,
  browserServedLocation,
  readTunnelServedOrigin,
  type ServedLocation,
} from "./tunnelSession.ts";

const LOCAL_SIGN_OUT_PATH = "/login";

export type SignOutDestination = typeof ACCESS_LOGOUT_PATH | typeof LOCAL_SIGN_OUT_PATH;

export function canSignOut(auth: AuthContext | null): boolean {
  return auth !== null && isAuthenticatedContext(auth);
}

function resolveSignOutDestination(
  auth: Pick<AuthContext, "accessSession" | "signInMode">,
  servedLocation: ServedLocation | undefined = browserServedLocation(),
  configuredTunnelOrigin?: string,
): SignOutDestination {
  const tunnelReading = servedLocation === undefined || (auth.signInMode !== undefined && auth.signInMode !== "access")
    ? "not-tunnel"
    : readTunnelServedOrigin(servedLocation, configuredTunnelOrigin);
  return auth.accessSession === true || tunnelReading !== "not-tunnel"
    ? ACCESS_LOGOUT_PATH
    : LOCAL_SIGN_OUT_PATH;
}

export function signOut(
  auth: AuthContext,
  servedLocation: ServedLocation | undefined = browserServedLocation(),
  navigate: (destination: SignOutDestination) => void = navigateToDestination,
  agentsViewStorage?: AgentsViewStorage,
  keptDraftsStorage?: Pick<Storage, "removeItem">,
): void {
  forgetRememberedAgent(agentsViewStorage);
  clearKeptDrafts(keptDraftsStorage);
  if (auth.endLocalSession?.() === true && auth.accessSession !== true) return;
  const destination = resolveSignOutDestination(auth, servedLocation);
  if (destination === LOCAL_SIGN_OUT_PATH) {
    clearStoredAuthToken();
  }
  auth.forgetToken?.();
  navigate(destination);
}

function navigateToDestination(destination: SignOutDestination): void {
  if (typeof window === "undefined") {
    throw new Error("Sign out requires a browser location");
  }
  window.location.assign(destination);
}
