const RESUME_TOKEN_STORAGE_KEY = "cairn.resume-token";

/**
 * The resume token the sidecar issued this tab, kept so a page refresh or a socket redial can
 * present it and take the tab's leases back. It is a bearer secret and never the ownerId, which
 * every lease frame carries to every subscriber. Session storage is per tab, which is the scope
 * the sidecar grants: a refresh and a reconnect keep it, a second tab starts as a new visitor.
 *
 * Every access is guarded because a private window, or a viewer with site data blocked, throws on
 * both reads and writes. A tab that cannot store the token reconnects as a new visitor, and the
 * failed write says so in its return value rather than reporting success.
 */
export function readResumeToken(storage: Storage | undefined = safeSessionStorage()): string | undefined {
  if (storage === undefined) {
    return undefined;
  }
  try {
    const storedToken = storage.getItem(RESUME_TOKEN_STORAGE_KEY);
    return storedToken === null || storedToken.length === 0 ? undefined : storedToken;
  } catch {
    return undefined;
  }
}

export function rememberResumeToken(
  resumeToken: string | undefined,
  storage: Storage | undefined = safeSessionStorage(),
): boolean {
  if (storage === undefined || resumeToken === undefined || resumeToken.length === 0) {
    return false;
  }
  try {
    storage.setItem(RESUME_TOKEN_STORAGE_KEY, resumeToken);
    return true;
  } catch {
    return false;
  }
}

function safeSessionStorage(): Storage | undefined {
  try {
    return globalThis.sessionStorage;
  } catch {
    return undefined;
  }
}
