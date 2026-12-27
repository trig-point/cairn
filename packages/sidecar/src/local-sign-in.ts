import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { LOCAL_OPERATOR_NAME, LOCAL_SIGN_IN_CODE_PATH, LOCAL_SIGN_IN_COMMAND, LOCAL_SIGN_IN_END_PATH, LOCAL_SIGN_IN_HEADER, LOCAL_SIGN_IN_PATH } from "@cairn/contract";
import { nodeConfigWriteOperations, writeConfigFileAtomically } from "@cairn/contract/config-writer";
import { createWindowsConfigWriteOperations } from "@cairn/host-service";
import type { SecretValue } from "@cairn/contract/config";
import type { AccessAssertionVerifier, VerifiedOperatorAccess } from "./access/index.ts";
import type { FenceReadinessTimer } from "./connector-uplink/fence-readiness.ts";
import { replaceVaultFile } from "./credential-vault.ts";
import { directLoopbackRequest } from "./lane-count-http.ts";
import { bearerMatches, readSettingsJson, replySettings } from "./settings-http.ts";

export const LOCAL_SIGN_IN_CODE_MS = 60_000;
export const LOCAL_SIGN_IN_IDLE_MS = 30 * 24 * 60 * 60 * 1_000;

type Stored = { ownerId: string; tokenHash: string; createdAt: number; usedAt: number };

function isStored(value: unknown): value is Stored {
  const record = value as Partial<Stored> | null;
  return typeof record?.ownerId === "string" && record.ownerId !== "" && typeof record.tokenHash === "string"
    && typeof record.createdAt === "number" && typeof record.usedAt === "number";
}

export type LocalSignIn = Readonly<{ ownerId: string; operatorAccess: VerifiedOperatorAccess; revoked: AbortSignal }>;

export type LocalSignInOptions = Readonly<{ path: string; now?: () => number; timer?: FenceReadinessTimer; onDiagnostic?: (message: string) => void }>;

export type LocalSignIns = Readonly<{
  find(token: string): LocalSignIn | undefined;
  /** A person's action moves the end time; a poll or a keepalive must not call this. */
  use(token: string): void;
  end(token: string): Promise<boolean>;
  verifier: AccessAssertionVerifier;
  handleHttp(request: IncomingMessage, response: ServerResponse): boolean;
}>;

// Unreferenced, so a stored sign-in never holds up the host's shutdown.
const unrefTimer: FenceReadinessTimer = (run, delayMs) => {
  const handle = setTimeout(run, delayMs).unref();
  return () => clearTimeout(handle);
};
const digest = (value: string): string => createHash("sha256").update(value).digest("hex");
const secret = (): string => randomBytes(32).toString("base64url");

function writeOwnerOnly(path: string, text: string): Promise<void> {
  return process.platform === "win32"
    ? replaceVaultFile(path, text, createWindowsConfigWriteOperations())
    : writeConfigFileAtomically(path, text, { replaceExisting: true }, nodeConfigWriteOperations);
}

async function readStored(path: string): Promise<{ signIns: Stored[]; unreadable?: string }> {
  try {
    const file = JSON.parse(await readFile(path, "utf8")) as { version?: unknown; signIns?: unknown } | null;
    if (file?.version === 1 && Array.isArray(file.signIns) && file.signIns.every(isStored)) return { signIns: file.signIns };
    return { signIns: [], unreadable: "The sign-in file could not be read (not valid)" };
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { signIns: [] };
    return { signIns: [], unreadable: `The sign-in file could not be read (${code ?? "not valid"})` };
  }
}

export async function openLocalSignIns(options: LocalSignInOptions & Readonly<{
  authToken: SecretValue | undefined;
  /** Where the page is served, e.g. http://localhost:4319; absent while another program may answer there. */
  origin: () => string | undefined;
}>): Promise<LocalSignIns> {
  const now = options.now ?? Date.now;
  const report = (message: string): void => options.onDiagnostic?.(message);
  const stored = await readStored(options.path);
  if (stored.unreadable !== undefined) report(stored.unreadable);
  const codes = new Map<string, number>();
  const live = new Map<string, { record: Stored; ended: AbortController; signIn: LocalSignIn }>();
  let writing = Promise.resolve();

  const failed = (error: unknown): void => report(`A sign-in change was not saved: ${String(error)}`);
  const save = (): Promise<void> => {
    const write = writing.then(() => writeOwnerOnly(options.path,
      `${JSON.stringify({ version: 1, signIns: [...live.values()].map(entry => entry.record) })}\n`));
    writing = write.catch((error: unknown) => report(`The sign-in file could not be written: ${String(error)}`));
    return write;
  };
  const add = (record: Stored): LocalSignIn => {
    const ended = new AbortController();
    const operatorAccess: VerifiedOperatorAccess = {
      email: LOCAL_OPERATOR_NAME,
      // Read at each check, so use moves the end for sockets that are already open.
      get expiresAt() { return ended.signal.aborted ? 0 : record.usedAt + LOCAL_SIGN_IN_IDLE_MS; },
    };
    const signIn = { ownerId: record.ownerId, operatorAccess, revoked: ended.signal };
    live.set(record.tokenHash, { record, ended, signIn });
    // An idle sign-in ends on time, also for an open page that asks for nothing.
    const arm = (): void => {
      const stop = (options.timer ?? unrefTimer)(() => {
        if (now() < operatorAccess.expiresAt) arm();
        else void drop(record.tokenHash).catch(failed);
      }, Math.min(Math.max(operatorAccess.expiresAt - now(), 0), 2 ** 31 - 1));
      ended.signal.addEventListener("abort", stop, { once: true });
    };
    arm();
    return signIn;
  };
  for (const record of stored.signIns) add(record);

  const drop = async (tokenHash: string): Promise<boolean> => {
    const entry = live.get(tokenHash);
    if (entry === undefined) return false;
    live.delete(tokenHash);
    entry.ended.abort();
    await save();
    return true;
  };
  const find = (token: string): LocalSignIn | undefined => {
    const entry = live.get(digest(token));
    if (entry === undefined) return undefined;
    if (now() < entry.signIn.operatorAccess.expiresAt) return entry.signIn;
    void drop(entry.record.tokenHash).catch(failed);
    return undefined;
  };
  const use = (token: string): void => {
    if (find(token) === undefined) return;
    live.get(digest(token))!.record.usedAt = now();
    void save().catch(failed);
  };
  const redeem = async (code: string): Promise<string | undefined> => {
    const expires = codes.get(digest(code));
    codes.delete(digest(code));
    if (expires === undefined || now() >= expires) return undefined;
    const token = secret();
    add({ ownerId: `local-${randomUUID()}`, tokenHash: digest(token), createdAt: now(), usedAt: now() });
    await save();
    return token;
  };
  const header = (request: IncomingMessage): string => {
    const value = request.headers[LOCAL_SIGN_IN_HEADER];
    return typeof value === "string" ? value : "";
  };

  const mint = (request: IncomingMessage, response: ServerResponse): void => {
    const authorized = directLoopbackRequest(request) && (options.authToken === undefined
      || bearerMatches(request.headers.authorization, options.authToken.reveal()));
    if (!authorized) return replySettings(response, 403, { error: "Sign-in code refused" });
    const origin = options.origin();
    if (origin === undefined) return replySettings(response, 409, { error: "Another program answers on this port at localhost" });
    for (const [hash, expires] of codes) if (now() >= expires) codes.delete(hash);
    const code = secret();
    codes.set(digest(code), now() + LOCAL_SIGN_IN_CODE_MS);
    replySettings(response, 200, { code, origin });
  };
  const route = async (request: IncomingMessage, response: ServerResponse, path: string): Promise<void> => {
    if (path === LOCAL_SIGN_IN_CODE_PATH && request.method === "POST") return mint(request, response);
    if (path === LOCAL_SIGN_IN_PATH && request.method === "POST") {
      // Checked before the code is read, so a foreign page cannot burn it.
      if (request.headers.origin === undefined || request.headers.origin !== options.origin()) return replySettings(response, 403, { error: "Sign-in refused" });
      const body = await readSettingsJson(request) as { code?: unknown } | null | undefined;
      const token = typeof body?.code === "string" ? await redeem(body.code) : undefined;
      return token === undefined ? replySettings(response, 401, { error: `Code used or expired. Run ${LOCAL_SIGN_IN_COMMAND}.` })
        : replySettings(response, 200, { signIn: token });
    }
    const signedIn = find(header(request)) !== undefined;
    if (!signedIn) return replySettings(response, 401, { error: stored.unreadable ?? "Signed out" });
    if (path === LOCAL_SIGN_IN_PATH && request.method === "GET") return replySettings(response, 200, {});
    if (path === LOCAL_SIGN_IN_END_PATH && request.method === "POST") {
      await drop(digest(header(request)));
      return replySettings(response, 200, {});
    }
    replySettings(response, 405, { error: "Method not allowed" });
  };

  return {
    find,
    use,
    end: token => drop(digest(token)),
    verifier: {
      acceptsPassphrase: true,
      verify(headers) {
        const value = headers[LOCAL_SIGN_IN_HEADER];
        const signIn = typeof value === "string" ? find(value) : undefined;
        return Promise.resolve(signIn === undefined ? { kind: "absent" }
          : { kind: "identity", email: signIn.operatorAccess.email, operatorAccess: signIn.operatorAccess });
      },
    },
    handleHttp(request, response) {
      const path = (request.url ?? "").split("?", 1)[0]!;
      if (path !== LOCAL_SIGN_IN_PATH && path !== LOCAL_SIGN_IN_CODE_PATH && path !== LOCAL_SIGN_IN_END_PATH) return false;
      void route(request, response, path).catch((error: unknown) => {
        report(`Sign-in request failed: ${String(error)}`);
        if (!response.headersSent && !response.destroyed) replySettings(response, 503, { error: "Sign-in unavailable" });
      });
      return true;
    },
  };
}
