import { createContext, createElement, useContext, type ReactNode } from "react";

import { LOCAL_SIGN_IN_COMMAND, type SignInReading } from "@cairn/contract";

import { webConfig } from "./config.ts";
import type { SidecarReachability, SignInExpiryGuard } from "../features/transport/hello.ts";

const AUTHENTICATION_REQUIRED_CODE = "authentication-required";
const ACCESS_REFUSAL_STORAGE_KEY = `${webConfig.authTokenStorageKey}.access-refusal`;

export type AccessRefusalReading = "present" | "absent" | "unavailable";

export interface AuthStorage {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
}

export interface AuthContext {
  token?: string;
  /** The page was served through the tunnel, so Cloudflare Access authenticates the socket. */
  accessSession?: boolean;
  /** How the host signs people in; absent while only the address tells. */
  signInMode?: SignInReading["mode"] | "local-unavailable";
  hostMode?: SignInReading["hostMode"];
  /** This browser's sign-in from `cairn open`. */
  localSignIn?: string | undefined;
  /** Asks the host whether the local sign-in still counts, and drops it if it ended. */
  checkSignIn?: () => Promise<SidecarReachability>;
  /** Feedback from the most recent sign-in attempt. */
  signInNotice?: string | undefined;
  clearSignInNotice?: () => void;
  /** Resolves to why the code was refused. */
  enterCode?: (code: string) => Promise<string | undefined>;
  signInExpiry?: SignInExpiryGuard;
  /** The Access probe confirmed the sign-in expired; an authenticated hello clears it. */
  signInExpired?: boolean;
  setToken?: (token: string) => void;
  forgetToken?: (notice?: string) => void;
  endLocalSession?: () => boolean;
}

/** The browser holds a person's sign-in, not only the passphrase. */
export function isPersonContext(context: AuthContext | null): boolean {
  return context?.accessSession === true || context?.localSignIn !== undefined;
}

/** The line on a page that opens only for the person. */
export function personNeeded(context: AuthContext | null): string {
  if (context?.signInMode === "local-unavailable") return "The host can't read its sign-ins";
  return context?.signInMode === "local" ? `Run ${LOCAL_SIGN_IN_COMMAND} to sign in` : "Open this page at its public address";
}

export function inboxSignInRefusal(context: AuthContext | null): string {
  if (context?.signInMode === "local-unavailable") return personNeeded(context);
  if (context?.signInMode !== "local") return "The inbox is open only to an operator signed in through Cloudflare Access.";
  return context.localSignIn === undefined ? `Run ${LOCAL_SIGN_IN_COMMAND} to use the inbox` : "The host refused inbox access";
}

export function isAuthenticatedContext(context: AuthContext): boolean {
  return context.token !== undefined || isPersonContext(context);
}

export interface LoginSubmission {
  readonly token: string;
  readonly redirectTarget: string;
}

export interface AuthProviderProps {
  value: AuthContext;
  children: ReactNode;
}

const authContext = createContext<AuthContext | null>(null);

export class AuthenticationRequiredError extends Error {
  readonly code = AUTHENTICATION_REQUIRED_CODE;

  constructor() {
    super("Authentication is required");
    this.name = "AuthenticationRequiredError";
  }
}

export function AuthProvider({ value, children }: AuthProviderProps): React.JSX.Element {
  return createElement(authContext.Provider, { value }, children);
}

export function useOptionalAuth(): AuthContext | null {
  return useContext(authContext);
}

export function readStoredAuthToken(storage: AuthStorage | undefined = browserSessionStorage()): string | undefined {
  if (storage === undefined) {
    return undefined;
  }

  const storedToken = storage.getItem(webConfig.authTokenStorageKey);
  return storedToken === null || storedToken.length === 0 ? undefined : storedToken;
}

export function storeAuthToken(token: string, storage: AuthStorage | undefined = browserSessionStorage()): void {
  if (storage === undefined) {
    throw new Error("Browser session storage is unavailable");
  }

  storage.setItem(webConfig.authTokenStorageKey, token);
}

export function clearStoredAuthToken(storage: AuthStorage | undefined = browserSessionStorage()): void {
  if (storage === undefined) {
    return;
  }

  storage.removeItem(webConfig.authTokenStorageKey);
}

/** Keep the one-shot transport refusal beside the session credential, not in process-wide state. */
export function rememberAccessRefusal(storage: AuthStorage | undefined = browserSessionStorage()): boolean {
  if (storage === undefined) {
    return false;
  }

  try {
    storage.setItem(ACCESS_REFUSAL_STORAGE_KEY, "1");
    return true;
  } catch {
    return false;
  }
}

export function readAccessRefusal(
  storage: AuthStorage | undefined = browserSessionStorage(),
): AccessRefusalReading {
  if (storage === undefined) {
    return "unavailable";
  }

  try {
    return storage.getItem(ACCESS_REFUSAL_STORAGE_KEY) === "1" ? "present" : "absent";
  } catch {
    return "unavailable";
  }
}

export function clearAccessRefusal(storage: AuthStorage | undefined = browserSessionStorage()): boolean {
  if (storage === undefined) {
    return false;
  }

  try {
    storage.removeItem(ACCESS_REFUSAL_STORAGE_KEY);
    return true;
  } catch {
    return false;
  }
}

function normalizeAuthToken(value: string): string | null {
  const normalizedValue = value.trim();
  return normalizedValue.length === 0 ? null : normalizedValue;
}

export function prepareLoginSubmission(
  credential: string,
  redirect: string | undefined,
  origin = browserLocationOrigin(),
): LoginSubmission | null {
  const normalizedCredential = normalizeAuthToken(credential);
  if (normalizedCredential === null) {
    return null;
  }

  return {
    token: normalizedCredential,
    redirectTarget: loginRedirectTarget(redirect ?? "/", origin),
  };
}

export function loginRedirectTarget(
  locationHref: string,
  origin = browserLocationOrigin(),
): string {
  if (containsControlCharacter(locationHref)) {
    return "/";
  }

  try {
    const originUrl = new URL(origin);
    const parsedUrl = new URL(locationHref, originUrl);
    if (parsedUrl.origin !== originUrl.origin) {
      return "/";
    }
    if (parsedUrl.pathname === "/login") {
      return "/";
    }
    return `${parsedUrl.pathname}${parsedUrl.search}${parsedUrl.hash}` || "/";
  } catch {
    return "/";
  }
}

function containsControlCharacter(value: string): boolean {
  const hasControlCharacter = (candidateValue: string): boolean => {
    for (const character of candidateValue) {
      const codePoint = character.codePointAt(0);
      if (codePoint !== undefined && (codePoint <= 0x1F || codePoint === 0x7F)) {
        return true;
      }
    }
    return false;
  };

  if (hasControlCharacter(value)) {
    return true;
  }

  try {
    return hasControlCharacter(decodeURIComponent(value));
  } catch {
    return true;
  }
}

function browserLocationOrigin(): string {
  const fallbackOrigin = ["http:", "//", "127", ".", "0", ".", "0", ".", "1"].join("");
  return typeof window === "undefined" ? fallbackOrigin : window.location.origin;
}

function browserSessionStorage(): AuthStorage | undefined {
  if (typeof window === "undefined") {
    return undefined;
  }

  return window.sessionStorage;
}
