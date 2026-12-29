import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { LOCAL_OPERATOR_NAME, LOCAL_SIGN_IN_CODE_MS, LOCAL_SIGN_IN_CODE_PATH, LOCAL_SIGN_IN_COMMAND, LOCAL_SIGN_IN_END_OTHER_PATH, LOCAL_SIGN_IN_END_PATH, LOCAL_SIGN_IN_ENDED_ERROR, LOCAL_SIGN_IN_HEADER, LOCAL_SIGN_IN_LIST_PATH, LOCAL_SIGN_IN_PATH, LOCAL_SIGN_IN_REPAIR, LOCAL_SIGN_IN_UNAVAILABLE, LOCAL_SIGN_IN_USE_PATH, UNKNOWN_LOCAL_BROWSER, type LocalSignInList, type LocalSignInRow, type SignInReading } from "@cairn/contract";
import type { SecretValue } from "@cairn/contract/config";
import { confirmConfigFileSurvives } from "@cairn/contract/config-writer";
import type { AccessAssertionVerifier, VerifiedOperatorAccess } from "./access/index.ts";
import type { FenceReadinessTimer } from "./connector-uplink/fence-readiness.ts";
import { writeOwnerOnlyFile } from "./credential-vault.ts";
import { directLoopbackRequest } from "./lane-count-http.ts";
import { bearerMatches, readSettingsJson, replySettings } from "./settings-http.ts";

export const LOCAL_SIGN_IN_IDLE_MS = 30 * 24 * 60 * 60 * 1_000;
/** A use is written down this often at most; a crash loses no more than this of the 30 days. */
export const LOCAL_SIGN_IN_USE_SAVE_MS = 60 * 60 * 1_000;
export const LOCAL_SIGN_IN_SAVE_RETRY_MS = 30_000;

type Stored = { ownerId: string; tokenHash: string; createdAt: number; usedAt: number; browser?: string };

function isStored(value: unknown): value is Stored {
  const record = value as Partial<Stored> | null;
  return typeof record?.ownerId === "string" && record.ownerId !== "" && typeof record.tokenHash === "string"
    && typeof record.createdAt === "number" && typeof record.usedAt === "number";
}

export type LocalSignIn = Readonly<{ ownerId: string; operatorAccess: VerifiedOperatorAccess; revoked: AbortSignal }>;

export type LocalSignInOptions = Readonly<{ path: string; now?: () => number; timer?: FenceReadinessTimer; write?: (path: string, text: string) => Promise<void>; remove?: (path: string) => Promise<void>; onDiagnostic?: (message: string) => void }>;

export type LocalSignIns = Readonly<{
  find(token: string): LocalSignIn | undefined;
  onChange(listener: () => void): () => void;
  close(): Promise<void>;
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

type Ended = LocalSignInRow & { endedAt: number };

const browsers = [
  ["Edge", /Edg(?:A|iOS)?\//u],
  ["Firefox", /(?:Firefox|FxiOS)\//u],
  ["Chrome", /(?:Chrome|CriOS)\//u],
  ["Safari", /Safari\//u],
] as const;

const systems = [
  ["Windows", /Windows NT/u],
  ["Android", /Android/u],
  ["iOS", /iPhone|iPad|iPod/u],
  ["macOS", /Macintosh/u],
  ["Linux", /Linux/u],
] as const;

function browserLabel(userAgent: string): string {
  const browser = browsers.find(([, pattern]) => pattern.test(userAgent));
  const system = systems.find(([, pattern]) => pattern.test(userAgent));
  return browser === undefined || system === undefined ? UNKNOWN_LOCAL_BROWSER : `${browser[0]} on ${system[0]}`;
}

function knownBrowser(value: unknown): string {
  for (const [browser] of browsers) {
    for (const [system] of systems) {
      if (value === `${browser} on ${system}`) return value;
    }
  }
  return UNKNOWN_LOCAL_BROWSER;
}

function publicRow(record: Stored | Ended): LocalSignInRow {
  return {
    ownerId: record.ownerId, browser: knownBrowser(record.browser), createdAt: record.createdAt, usedAt: record.usedAt,
    ...("endedAt" in record ? { endedAt: record.endedAt } : {}),
  };
}

function isEnded(value: unknown): value is Ended {
  const row = value as Partial<Ended> | null;
  return typeof row?.ownerId === "string" && row.ownerId !== "" && Number.isFinite(row.createdAt)
    && Number.isFinite(row.usedAt) && Number.isFinite(row.endedAt);
}

type Reading = Readonly<{ signIns: Stored[]; ended?: Ended[]; unreadable?: string; readFailed?: true }>;

async function readStored(path: string): Promise<Reading> {
  const invalid = { signIns: [], unreadable: "The sign-in file could not be read (not valid)" };
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { signIns: [] };
    return { signIns: [], unreadable: `The sign-in file could not be read (${code ?? "unknown"})`, readFailed: true };
  }
  try {
    const file = JSON.parse(text) as { version?: unknown; signIns?: unknown; ended?: unknown } | null;
    return file?.version === 1 && Array.isArray(file.signIns) && file.signIns.every(isStored) ? { signIns: file.signIns, ended: Array.isArray(file.ended) ? file.ended.filter(isEnded) : [] } : invalid;
  } catch (error: unknown) {
    if (error instanceof SyntaxError) return invalid;
    throw error;
  }
}

export async function openLocalSignIns(options: LocalSignInOptions & Readonly<{
  authToken: SecretValue | undefined;
  /** Where the page is served, e.g. http://localhost:4319; absent while another program may answer there. */
  origin: () => string | undefined;
  /** The same address, known as soon as the host listens. */
  address: () => string | undefined;
  /** Tries again to take localhost; resolves to why not. */
  claim: () => Promise<string | undefined>;
}>): Promise<LocalSignIns> {
  const now = options.now ?? Date.now;
  const report = (message: string): void => options.onDiagnostic?.(message);
  const timer = options.timer ?? unrefTimer;
  const listeners = new Set<() => void>();
  const changed = (): void => {
    for (const listener of listeners) listener();
  };
  const codes = new Map<string, number>();
  const live = new Map<string, { record: Stored; savedUsedAt: number; ended: AbortController; signIn: LocalSignIn }>();
  // Ended here, but the file may still hold them.
  const unsaved = new Set<string>();
  let { unreadable, readFailed, signIns: found, ended: history = [] } = await readStored(options.path);
  const ended = new Map<string, Ended>();
  const remember = (row: Ended): void => {
    if (row.endedAt > now() - LOCAL_SIGN_IN_IDLE_MS) ended.set(row.ownerId, { ...publicRow(row), endedAt: row.endedAt });
  };
  for (const row of history) remember(row);
  history = [];
  const recentEnds = (): Ended[] => {
    for (const [id, row] of ended) {
      if (row.endedAt <= now() - LOCAL_SIGN_IN_IDLE_MS) ended.delete(id);
    }
    return [...ended.values()];
  };
  if (unreadable !== undefined) report(unreadable);
  let writing = Promise.resolve();
  let cancelRetry: (() => void) | undefined;
  let closed = false;

  // Reload before replacing a file that may still hold valid sign-ins.
  const recover = async (): Promise<boolean> => {
    if (readFailed !== true) return true;
    const again = await readStored(options.path);
    if (again.readFailed === true) return false;
    readFailed = undefined;
    unreadable = again.unreadable;
    for (const row of again.ended ?? []) remember(row);
    load(again.signIns);
    return true;
  };
  const recoverForRequest = (): Promise<boolean> => {
    if (readFailed !== true) return Promise.resolve(true);
    const recovered = writing.then(recover);
    writing = recovered.then(() => undefined, reported);
    return recovered;
  };

  /** `added` becomes live only once the file holds it. */
  const write = async (added?: Stored): Promise<void> => {
    if (!await recover()) throw new Error(LOCAL_SIGN_IN_REPAIR);
    const ends = [...unsaved];
    const records = [...live.values()].map(entry => entry.record);
    if (added !== undefined) records.push(added);
    try {
      await (options.write ?? writeOwnerOnlyFile)(options.path, `${JSON.stringify({ version: 1, signIns: records, ended: recentEnds() })}\n`);
      // An end is answered as done only once a power cut cannot bring it back.
      if (ends.length > 0) await confirmConfigFileSurvives(options.path);
    } catch (error: unknown) {
      // Without the file no ended sign-in comes back, and the retry writes the live ones again.
      // Only for an end this write carried: a later one has its own save to try first.
      if (ends.length > 0) {
        // Said here, because a failed removal would replace this error.
        report(`The sign-in file could not be replaced: ${String(error)}`);
        await (options.remove ?? (path => rm(path, { force: true })))(options.path);
        await confirmConfigFileSurvives(options.path);
        unsaved.clear();
      }
      throw error;
    }
    for (const hash of ends) unsaved.delete(hash);
    unreadable = undefined;
    if (added !== undefined) {
      add(added);
      changed();
    }
  };
  /** The one writer. Rejects when the file was not replaced, and then tries again by itself. */
  const save = (added?: Stored): Promise<void> => {
    const saved = writing.then(() => write(added));
    writing = saved.then(() => { cancelRetry?.(); cancelRetry = undefined; }, (error: unknown) => {
      report(`The sign-in file could not be written: ${String(error)}`);
      if (!closed) cancelRetry ??= timer(() => { cancelRetry = undefined; void save().catch(reported); }, LOCAL_SIGN_IN_SAVE_RETRY_MS);
    });
    return saved;
  };
  // save() has already said why.
  const reported = (error: unknown): void => { report(`A sign-in change is not saved yet: ${String(error)}`); };
  const add = (record: Stored): void => {
    const ended = new AbortController();
    const operatorAccess: VerifiedOperatorAccess = {
      email: LOCAL_OPERATOR_NAME,
      localOwnerId: record.ownerId,
      // Read at each check, so use moves the end for sockets that are already open.
      get expiresAt() { return ended.signal.aborted ? 0 : record.usedAt + LOCAL_SIGN_IN_IDLE_MS; },
    };
    const signIn = { ownerId: record.ownerId, operatorAccess, revoked: ended.signal };
    live.set(record.tokenHash, { record, savedUsedAt: record.usedAt, ended, signIn });
    // An idle sign-in ends on time, also for an open page that asks for nothing.
    const arm = (): void => {
      const stop = timer(() => {
        if (now() < operatorAccess.expiresAt) arm();
        // A closed host writes no more.
        else if (!closed) expire(record.tokenHash);
      }, Math.min(Math.max(operatorAccess.expiresAt - now(), 0), 2 ** 31 - 1));
      ended.signal.addEventListener("abort", stop, { once: true });
    };
    arm();
  };
  function load(records: readonly Stored[]): void {
    for (const record of records) {
      // A clock that was set back must not stretch the 30 days.
      add({ ...record, browser: knownBrowser(record.browser), usedAt: Math.min(record.usedAt, now()) });
    }
  }
  load(found);
  found = [];

  // The stored time already ends an idle one, so it is no unsaved end: a failed write must not remove the file for it.
  function expire(tokenHash: string): void {
    const entry = live.get(tokenHash);
    live.delete(tokenHash);
    if (entry !== undefined) {
      remember({ ...publicRow(entry.record), endedAt: entry.record.usedAt + LOCAL_SIGN_IN_IDLE_MS });
      entry.ended.abort();
      changed();
    }
    void save().catch(reported);
  }

  const drop = async (tokenHash: string): Promise<boolean> => {
    const entry = live.get(tokenHash);
    if (entry !== undefined) {
      live.delete(tokenHash);
      remember({ ...publicRow(entry.record), endedAt: now() });
      unsaved.add(tokenHash);
      entry.ended.abort();
      changed();
    }
    if (!unsaved.has(tokenHash)) return true;
    await save().catch(reported);
    return !unsaved.has(tokenHash);
  };
  const findByHash = (hash: string): LocalSignIn | undefined => {
    const entry = live.get(hash);
    if (entry === undefined) return undefined;
    if (now() < entry.signIn.operatorAccess.expiresAt) return entry.signIn;
    expire(entry.record.tokenHash);
    return undefined;
  };
  const find = (token: string): LocalSignIn | undefined => findByHash(digest(token));
  const use = (token: string): void => {
    if (find(token) === undefined) return;
    const entry = live.get(digest(token))!;
    entry.record.usedAt = now();
    const saved = entry.savedUsedAt;
    if (entry.record.usedAt - saved < LOCAL_SIGN_IN_USE_SAVE_MS) return;
    entry.savedUsedAt = entry.record.usedAt;
    void save().catch((error: unknown) => {
      entry.savedUsedAt = saved;
      reported(error);
    });
  };
  const redeem = async (code: string, userAgent: string): Promise<string | undefined> => {
    const expires = codes.get(digest(code));
    codes.delete(digest(code));
    if (expires === undefined || now() >= expires) return undefined;
    const token = secret();
    const createdAt = now();
    await save({ ownerId: `local-${randomUUID()}`, tokenHash: digest(token), createdAt, usedAt: createdAt, browser: browserLabel(userAgent) });
    return token;
  };
  const header = (request: IncomingMessage): string => {
    const value = request.headers[LOCAL_SIGN_IN_HEADER];
    return typeof value === "string" ? value : "";
  };

  const mint = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    // Without a passphrase any program on the computer could ask.
    if (options.authToken === undefined) return replySettings(response, 409, { error: "Set sidecar.authToken in the config" });
    const authorized = directLoopbackRequest(request) && bearerMatches(request.headers.authorization, options.authToken.reveal());
    if (!authorized) return replySettings(response, 403, { error: "Sign-in code refused" });
    const reason = await options.claim();
    const origin = options.origin();
    if (reason !== undefined || origin === undefined) return replySettings(response, 409, { error: reason ?? LOCAL_SIGN_IN_UNAVAILABLE });
    if (!await recoverForRequest()) {
      return replySettings(response, 503, { error: LOCAL_SIGN_IN_REPAIR });
    }
    for (const [hash, expires] of codes) if (now() >= expires) codes.delete(hash);
    const code = secret();
    codes.set(digest(code), now() + LOCAL_SIGN_IN_CODE_MS);
    replySettings(response, 200, { code, origin });
  };
  const fromOwnPage = (request: IncomingMessage): boolean => request.headers.origin !== undefined && request.headers.origin === options.origin();
  /** What a page asks about the sign-in it already holds. */
  const answerHeld = (request: IncomingMessage, response: ServerResponse, path: string): void => {
    const asks = path === LOCAL_SIGN_IN_PATH && request.method === "GET";
    const reading = (person: boolean) => replySettings(response, 200, { mode: "local", person } satisfies SignInReading);
    if (find(header(request)) === undefined) {
      if (readFailed === true) return replySettings(response, 503, { error: LOCAL_SIGN_IN_REPAIR });
      if (asks && request.headers[LOCAL_SIGN_IN_HEADER] === undefined) return reading(false);
      // Only 401 means that this sign-in ended: with an unreadable file nobody knows.
      return unreadable === undefined ? replySettings(response, 401, { error: LOCAL_SIGN_IN_ENDED_ERROR }) : replySettings(response, 503, { error: unreadable });
    }
    if (asks) return reading(true);
    if (path !== LOCAL_SIGN_IN_USE_PATH || request.method !== "POST") return replySettings(response, 405, { error: "Method not allowed" });
    if (!fromOwnPage(request)) return replySettings(response, 403, { error: "Sign-in refused" });
    use(header(request));
    replySettings(response, 200, {});
  };
  const manage = async (request: IncomingMessage, response: ServerResponse, path: string): Promise<void> => {
    if (request.method !== "POST") return replySettings(response, 405, { error: "Method not allowed" });
    if (!fromOwnPage(request) || !directLoopbackRequest(request, { originCheckedSeparately: true })) return replySettings(response, 403, { error: "Sign-in refused" });
    const person = find(header(request));
    if (person === undefined) return replySettings(response, 401, { error: LOCAL_SIGN_IN_ENDED_ERROR });
    if (path === LOCAL_SIGN_IN_LIST_PATH) {
      const signIns = [...live.values()].filter(entry => findByHash(entry.record.tokenHash) !== undefined).map(entry => publicRow(entry.record));
      return replySettings(response, 200, { currentOwnerId: person.ownerId, signIns: [...signIns, ...recentEnds()] } satisfies LocalSignInList);
    }
    const body = await readSettingsJson(request) as { ownerId?: unknown } | null | undefined;
    if (find(header(request)) !== person) return replySettings(response, 401, { error: LOCAL_SIGN_IN_ENDED_ERROR });
    if (typeof body?.ownerId !== "string") return replySettings(response, 400, { error: "Choose a sign-in" });
    const target = [...live.values()].find(entry => entry.record.ownerId === body.ownerId);
    if (target === undefined) return replySettings(response, 404, { error: "Sign-in unavailable" });
    return await drop(target.record.tokenHash) ? replySettings(response, 200, {})
      : replySettings(response, 503, { error: "Signed out here. The host didn't save it." });
  };
  const route = async (request: IncomingMessage, response: ServerResponse, path: string): Promise<void> => {
    if (path === LOCAL_SIGN_IN_LIST_PATH || path === LOCAL_SIGN_IN_END_OTHER_PATH) return manage(request, response, path);
    if (path === LOCAL_SIGN_IN_CODE_PATH && request.method === "POST") return mint(request, response);
    if (path === LOCAL_SIGN_IN_PATH && request.method === "POST") {
      // Checked before the code is read, so a foreign page cannot burn it.
      if (!fromOwnPage(request)) return replySettings(response, 403, { error: "Sign-in refused" });
      const body = await readSettingsJson(request) as { code?: unknown } | null | undefined;
      const token = typeof body?.code === "string" ? await redeem(body.code, request.headers["user-agent"] ?? "") : undefined;
      return token === undefined ? replySettings(response, 401, { error: `Code used or expired. Run ${LOCAL_SIGN_IN_COMMAND}.` })
        : replySettings(response, 200, { signIn: token });
    }
    if (path === LOCAL_SIGN_IN_PATH && request.method === "GET") await recoverForRequest();
    if (path === LOCAL_SIGN_IN_END_PATH && request.method === "POST") {
      const tokenHash = digest(header(request));
      // Also for one that is ended here and not saved yet.
      if (find(header(request)) !== undefined || unsaved.has(tokenHash)) {
        return await drop(tokenHash) ? replySettings(response, 200, {})
          : replySettings(response, 503, { error: "Signed out here. The host didn't save it." });
      }
    }
    answerHeld(request, response, path);
  };

  return {
    find,
    onChange(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async close() {
      await writing;
      const behind = cancelRetry !== undefined || unsaved.size > 0;
      closed = true;
      cancelRetry?.();
      if (behind) await save().catch(reported);
    },
    verifier: {
      localSignIn: true,
      ownOrigin: options.origin,
      claimOwnOrigin: options.claim,
      ownAddress: options.address,
      verify(headers) {
        const value = headers[LOCAL_SIGN_IN_HEADER];
        const signIn = typeof value === "string" ? find(value) : undefined;
        return Promise.resolve(signIn === undefined ? { kind: "absent" }
          : { kind: "identity", email: signIn.operatorAccess.email, operatorAccess: signIn.operatorAccess });
      },
    },
    handleHttp(request, response) {
      const path = (request.url ?? "").split("?", 1)[0]!;
      if (![LOCAL_SIGN_IN_PATH, LOCAL_SIGN_IN_CODE_PATH, LOCAL_SIGN_IN_END_PATH, LOCAL_SIGN_IN_USE_PATH, LOCAL_SIGN_IN_LIST_PATH, LOCAL_SIGN_IN_END_OTHER_PATH].includes(path)) return false;
      void route(request, response, path).catch((error: unknown) => {
        report(`Sign-in request failed: ${String(error)}`);
        if (!response.headersSent && !response.destroyed) replySettings(response, 503, { error: readFailed === true ? LOCAL_SIGN_IN_REPAIR : "Sign-in unavailable" });
      });
      return true;
    },
  };
}
