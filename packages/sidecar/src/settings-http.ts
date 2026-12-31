import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { canonicalBrowserOrigin, type CairnConfig } from "@cairn/contract/config";
import { isLiveOperator, type AccessAssertionVerifier } from "./access/index.ts";
import type { CredentialVault } from "./credential-vault.ts";

export async function verifySettingsOperator(
  request: IncomingMessage,
  verifier: AccessAssertionVerifier | undefined,
): Promise<() => boolean> {
  const authorization = request.headers.authorization;
  const identity = await verifier?.verify(request.headers);
  const operatorAccess = identity?.kind === "identity" ? identity.operatorAccess : undefined;
  return () => authorization === undefined && operatorAccess !== undefined && isLiveOperator({ operatorAccess });
}

/** Whether the page that sent this may save: one at a configured address, or this host's own page while its sign-in lives, also when the config lists that address. */
export async function savesFromPage(request: IncomingMessage, configured: readonly string[], verifier: AccessAssertionVerifier | undefined): Promise<boolean> {
  const origin = request.headers.origin;
  if (origin === undefined) return false;
  if (verifier?.ownAddress?.() !== origin) return configured.some(allowed => canonicalBrowserOrigin(allowed) === origin);
  if (verifier.ownOrigin?.() !== origin) return false;
  const identity = await verifier.verify(request.headers);
  return identity.kind === "identity" && identity.operatorAccess !== undefined && isLiveOperator({ operatorAccess: identity.operatorAccess });
}

/** A local host takes credential changes only at the address it actually serves. */
export async function savesCredentialsFromPage(request: IncomingMessage, configured: readonly string[], verifier: AccessAssertionVerifier | undefined): Promise<boolean> {
  const allowed = verifier?.localSignIn !== true && request.headers.origin?.startsWith("https://") === true ? configured : [];
  return await savesFromPage(request, allowed, verifier);
}

export function bearerMatches(header: string | undefined, token: string): boolean {
  if (header === undefined || token === "") return false;
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(header), digest(`Bearer ${token}`));
}

export async function readSettingsJson(request: IncomingMessage, maxBytes = 4096, oversized?: symbol, timeoutMs = 7000): Promise<unknown> {
  if (Number(request.headers["content-length"]) > maxBytes) return oversized;
  if (request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") return undefined;
  const deadline = AbortSignal.timeout(timeoutMs);
  const stopReading = () => request.destroy();
  deadline.addEventListener("abort", stopReading, { once: true });
  const chunks: Buffer[] = [];
  let length = 0;
  try {
    for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
      length += chunk.byteLength;
      if (length > maxBytes) return oversized;
      chunks.push(chunk);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    } catch {
      return undefined;
    }
  } finally {
    deadline.removeEventListener("abort", stopReading);
  }
}

/** `carriesSecret` sees the exact bytes about to leave; a body it flags goes out as an empty 500 instead. */
export function replySettings(response: ServerResponse, code: number, body: object, carriesSecret: (serialized: string) => boolean = () => false): void {
  const serialized = JSON.stringify(body);
  const refused = carriesSecret(serialized);
  response.writeHead(refused ? 500 : code, { "cache-control": "no-store", ...(refused ? {} : { "content-type": "application/json" }), "x-content-type-options": "nosniff" });
  response.end(refused ? undefined : serialized);
}

/** What a change sees: `live` rechecks the operator, and `signal` aborts when the client goes away. */
export type SettingsChangeContext = Readonly<{ request: IncomingMessage; response: ServerResponse; live: () => boolean; signal: AbortSignal }>;

/** One credential Settings route. `label` starts each fixed reply, and `state.saving` admits one save at a time. Without a vault it only lists. */
export type SettingsRoute<Change> = Readonly<{
  label: string;
  config: CairnConfig["sidecar"];
  vault: CredentialVault | undefined;
  state: { saving: boolean };
  invalidChange: string;
  parse(body: unknown): Change | undefined;
  list(response: ServerResponse, live: () => boolean): Promise<void>;
  change(change: Change, context: SettingsChangeContext): Promise<void>;
}>;

/**
 * Operator check, then GET lists; a POST must come from an allowed https page or the host's own, read a bounded JSON
 * body and hold the vault's write lock. Anything that throws becomes the route's fixed 503.
 */
export function serveSettingsRoute<Change>(request: IncomingMessage, response: ServerResponse, verifier: AccessAssertionVerifier | undefined, route: SettingsRoute<Change>): void {
  void runSettingsRoute(request, response, verifier, route).catch(() => {
    if (!response.headersSent && !response.destroyed) replySettings(response, 503, { error: `${route.label} credential store unavailable` });
  });
}

async function runSettingsRoute<Change>(request: IncomingMessage, response: ServerResponse, verifier: AccessAssertionVerifier | undefined, route: SettingsRoute<Change>): Promise<void> {
  const live = await verifySettingsOperator(request, verifier);
  if (!live()) return replySettings(response, 403, { error: "Operator sign-in required" });
  if (request.method === "GET") return route.list(response, live);
  const vault = route.vault;
  if (vault === undefined) return replySettings(response, 405, { error: `${route.label} settings are read-only on this host` });

  if (request.method !== "POST" || !await savesCredentialsFromPage(request, route.config.allowedOrigins, verifier)) return replySettings(response, 403, { error: `${route.label} settings request refused` });
  const busy = { error: `Another ${route.label} save is in progress` };
  if (route.state.saving) return replySettings(response, 409, busy);
  route.state.saving = true;
  const client = new AbortController();
  const disconnect = () => client.abort();
  response.once("close", disconnect);
  try {
    const change = route.parse(await readSettingsJson(request));
    if (change === undefined) return replySettings(response, 400, { error: route.invalidChange });
    const lock = await vault.takeWriteLock();
    if (lock === undefined) return replySettings(response, 409, busy);
    try {
      await route.change(change, { request, response, live, signal: client.signal });
    } finally {
      lock.release();
    }
  } finally {
    response.off("close", disconnect);
    route.state.saving = false;
  }
}
