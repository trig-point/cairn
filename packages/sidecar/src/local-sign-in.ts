import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { LOCAL_OPERATOR_NAME, LOCAL_SIGN_IN_CODE_MS, LOCAL_SIGN_IN_CODE_PATH, LOCAL_SIGN_IN_COMMAND, LOCAL_SIGN_IN_END_OTHER_PATH, LOCAL_SIGN_IN_END_PATH, LOCAL_SIGN_IN_ENDED_ERROR, LOCAL_SIGN_IN_HEADER, LOCAL_SIGN_IN_LIST_PATH, LOCAL_SIGN_IN_PATH, LOCAL_SIGN_IN_REPAIR, LOCAL_SIGN_IN_UNAVAILABLE, LOCAL_SIGN_IN_USE_PATH, PERSON_CHECK_CHALLENGE_MS, PERSON_CHECK_FIRST_KEY_SAVED, PERSON_CHECK_RECOVERY_FLAG, PERSON_CHECK_RECOVERY_PENDING, PERSON_CHECK_RECOVERY_SAVED, PERSON_CHECK_REPAIR, PERSON_CHECK_SIGN_IN_RECOVERY, UNKNOWN_LOCAL_BROWSER, type LocalSignInList, type LocalSignInRow, type SignInReading } from "@cairn/contract";
import type { SecretValue } from "@cairn/contract/config";
import { confirmConfigFileSurvives } from "@cairn/contract/config-writer";
import type { AccessAssertionVerifier, VerifiedOperatorAccess } from "./access/index.ts";
import { openPersonChecks, type LocalCaller, type PersonCheckProof } from "./person-check.ts";
import { hasPersonRecoveryPermit, usePersonRecoveryPermit } from "./person-check-store.ts";
import type { FenceReadinessTimer } from "./connector-uplink/fence-readiness.ts";
import { writeOwnerOnlyFile } from "./credential-vault.ts";
import { directLoopbackRequest } from "./lane-count-http.ts";
import { bearerMatches, readSettingsJson, replySettings } from "./settings-http.ts";

export const LOCAL_SIGN_IN_IDLE_MS = 30 * 24 * 60 * 60 * 1_000;
/** A use is written down this often at most; a crash loses no more than this of the 30 days. */
export const LOCAL_SIGN_IN_USE_SAVE_MS = 60 * 60 * 1_000;
export const LOCAL_SIGN_IN_SAVE_RETRY_MS = 30_000;

const SIGN_IN_END_NOT_SAVED = "Signed out here. The host didn't save it.";

type SignInCode = { mintedAt: number; expiresAt: number };

type Stored = { ownerId: string; tokenHash: string; createdAt: number; usedAt: number; acceptedAt?: number; browser?: string };

function isStored(value: unknown): value is Stored {
  const record = value as Partial<Stored> | null;
  return typeof record?.ownerId === "string" && record.ownerId !== "" && typeof record.tokenHash === "string"
    && typeof record.createdAt === "number" && typeof record.usedAt === "number";
}

export type LocalSignIn = Readonly<{ ownerId: string; operatorAccess: VerifiedOperatorAccess; revoked: AbortSignal }>;

export type LocalSignInOptions = Readonly<{ path: string; personCheckPath?: string; now?: () => number; timer?: FenceReadinessTimer; write?: (path: string, text: string) => Promise<void>; remove?: (path: string) => Promise<void>; onDiagnostic?: (message: string) => void }>;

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
    ownerId: record.ownerId, browser: knownBrowser(record.browser), createdAt: record.createdAt, usedAt: "tokenHash" in record ? Math.max(record.usedAt, record.acceptedAt ?? record.usedAt) : record.usedAt,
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
  hostMode: NonNullable<SignInReading["hostMode"]>;
  withoutAuthenticator?: boolean | undefined;
  authToken: SecretValue | undefined;
  requirePersonAtSignIn?: boolean;
  afterOpen?: ((start: () => void) => void) | undefined;
  /** Where the page is served, e.g. http://localhost:4319; absent while another program may answer there. */
  origin: () => string | undefined;
  /** The same address, known as soon as the host listens. */
  address: () => string | undefined;
  /** Tries again to take localhost; resolves to why not. */
  claim: () => Promise<string | undefined>;
}>): Promise<LocalSignIns> {
  const now = options.now ?? Date.now;
  const report = (message: string): void => options.onDiagnostic?.(message);
  const withoutAuthenticator = options.requirePersonAtSignIn === true && options.withoutAuthenticator === true;
  const personChecks = options.personCheckPath === undefined ? undefined : openPersonChecks(options.personCheckPath, now, report, withoutAuthenticator);
  const permitPath = options.personCheckPath;
  const permittedRecovery = (code: string) => permitPath === undefined ? Promise.resolve(false) :
    hasPersonRecoveryPermit(permitPath, code).catch((error: unknown) => {
      report(`Could not read recovery permit: ${String(error)}`);
      return false;
    });
  const timer = options.timer ?? unrefTimer;
  const listeners = new Set<() => void>();
  const changed = (): void => {
    for (const listener of listeners) listener();
  };
  const codes = new Map<string, SignInCode>();
  const live = new Map<string, { record: Stored; savedUsedAt: number; savedAcceptedAt: number; ended: AbortController; signIn: LocalSignIn }>();
  // Ended here, but the file may still hold them.
  const unsaved = new Map<string, string>();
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
    const ends = [...unsaved.keys()];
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
    live.set(record.tokenHash, { record, savedUsedAt: record.usedAt, savedAcceptedAt: record.acceptedAt ?? record.usedAt, ended, signIn });
    // An idle sign-in ends on time, also for an open page that asks for nothing.
    const arm = (): void => {
      const stop = timer(() => {
        if (now() < operatorAccess.expiresAt) arm();
        // A closed host writes no more.
        else if (!closed) expire(record.tokenHash);
      }, Math.min(Math.max(operatorAccess.expiresAt - now(), 0), 2 ** 31 - 1));
      ended.signal.addEventListener("abort", stop, { once: true });
    };
    (options.afterOpen ?? (start => start()))(() => { if (!closed && !ended.signal.aborted) arm(); });
  };
  function load(records: readonly Stored[]): void {
    for (const record of records) {
      // A clock that was set back must not stretch the 30 days.
      add({ ...record, browser: knownBrowser(record.browser), usedAt: Math.min(record.usedAt, now()),
        ...(typeof record.acceptedAt === "number" && Number.isFinite(record.acceptedAt)
          ? { acceptedAt: Math.min(record.acceptedAt, now()) } : { acceptedAt: Math.min(record.usedAt, now()) }) });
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
      unsaved.set(tokenHash, entry.record.ownerId);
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
  const accept = (token: string, pageUse = false): LocalSignIn | undefined => {
    const hash = digest(token);
    const signIn = findByHash(hash);
    if (signIn === undefined) return undefined;
    const entry = live.get(hash)!;
    const acceptedAt = now();
    entry.record.acceptedAt = Math.max(entry.record.acceptedAt ?? entry.record.usedAt, acceptedAt);
    if (pageUse) entry.record.usedAt = acceptedAt;
    const savedUsedAt = entry.savedUsedAt;
    const savedAcceptedAt = entry.savedAcceptedAt;
    const saveUse = pageUse && acceptedAt - savedUsedAt >= LOCAL_SIGN_IN_USE_SAVE_MS;
    const saveAcceptance = acceptedAt - savedAcceptedAt >= LOCAL_SIGN_IN_USE_SAVE_MS;
    if (saveUse || saveAcceptance) {
      if (saveUse) entry.savedUsedAt = acceptedAt;
      if (saveAcceptance) entry.savedAcceptedAt = acceptedAt;
      void save().catch((error: unknown) => {
        if (saveUse && entry.savedUsedAt === acceptedAt) entry.savedUsedAt = savedUsedAt;
        if (saveAcceptance && entry.savedAcceptedAt === acceptedAt) entry.savedAcceptedAt = savedAcceptedAt;
        reported(error);
      });
    }
    return signIn;
  };
  const redeem = async (userAgent: string): Promise<string> => {
    const token = secret();
    const createdAt = now();
    await save({ ownerId: `local-${randomUUID()}`, tokenHash: digest(token), createdAt, usedAt: createdAt, browser: browserLabel(userAgent) });
    return token;
  };
  const header = (request: IncomingMessage): string => {
    const value = request.headers[LOCAL_SIGN_IN_HEADER];
    return typeof value === "string" ? value : "";
  };
  const heldCaller = (request: IncomingMessage, origin: string): LocalCaller | undefined => {
    const signIn = accept(header(request));
    if (signIn === undefined || request.headers.authorization !== undefined) return undefined;
    const row = live.get(digest(header(request)))?.record;
    return {
      origin, signIn: signIn.ownerId, ...(row === undefined ? {} : { row: publicRow(row) }),
      live: () => options.origin() === origin && find(header(request)) === signIn,
    };
  };
  const cancelRecovery = async (request: IncomingMessage, response: ServerResponse, origin: string, proof: PersonCheckProof | undefined): Promise<void> => {
    const caller = heldCaller(request, origin);
    if (caller === undefined || personChecks === undefined || options.requirePersonAtSignIn !== true) {
      return replySettings(response, 403, { error: "Recovery refused" });
    }
    if (!validProof(proof)) return replySettings(response, 400, { error: "Invalid key answer" });
    const result = proof === undefined ? await personChecks.cancellationQuestion(caller) : await personChecks.cancel(caller, proof);
    if (result.outcome === "challenge") return replySettings(response, 200, result);
    if (result.outcome !== "verified") return replySettings(response, 409, { error: "Could not cancel replacement" });
    changed();
    replySettings(response, 200, {});
  };
  const issueSignIn = (request: IncomingMessage, claim: () => boolean, keepHeld: boolean): Promise<string | undefined> => {
    if (!claim()) return Promise.resolve(undefined);
    if (!keepHeld) return redeem(request.headers["user-agent"] ?? "");
    const held = header(request);
    return Promise.resolve(accept(held) === undefined ? undefined : held);
  };
  const validProof = (proof: PersonCheckProof | Parameters<NonNullable<typeof personChecks>["register"]>[1] | undefined): boolean =>
    proof === undefined || (typeof proof?.id === "string" && typeof proof.response === "object" && proof.response !== null);
  const recoveryAnswer = (checks: NonNullable<typeof personChecks>, caller: LocalCaller, permitted: boolean,
    proof: Parameters<NonNullable<typeof personChecks>["register"]>[1] | undefined, code: string, claim: () => boolean) =>
    proof === undefined ? checks.recoveryRegistration(caller, permitted) :
      checks.register(caller, proof, undefined, (save, challengeIsLive) => usePersonRecoveryPermit(permitPath!, code, () => challengeIsLive() && claim(), save, report));
  const signInReply = (response: ServerResponse, result: Awaited<ReturnType<NonNullable<typeof personChecks>["signIn" | "register" | "recoveryRegistration"]>>,
    ticket: SignInCode, permitted: boolean, recovering: boolean): boolean => {
    if ("signIn" in result) replySettings(response, 200, result);
    else if (result.outcome === "challenge") {
      ticket.expiresAt = Math.min(ticket.mintedAt + LOCAL_SIGN_IN_CODE_MS + PERSON_CHECK_CHALLENGE_MS,
        Math.max(ticket.expiresAt, now() + PERSON_CHECK_CHALLENGE_MS));
      replySettings(response, 200, result);
    } else if (result.outcome === "closed") replySettings(response, 200, {
      recovery: permitted, error: permitted ? PERSON_CHECK_SIGN_IN_RECOVERY : `Run ${LOCAL_SIGN_IN_COMMAND} ${PERSON_CHECK_RECOVERY_FLAG} to replace your key.`,
    });
    else if (result.outcome === "no-key") replySettings(response, 200, { recovery: permitted, firstKey: true });
    else if (result.outcome === "first-key-saved") {
      changed();
      replySettings(response, 200, { error: PERSON_CHECK_FIRST_KEY_SAVED });
    }
    else if (result.outcome === "waiting") replySettings(response, 200, { error: PERSON_CHECK_RECOVERY_PENDING });
    else if (recovering && result.outcome === "verified") {
      changed();
      replySettings(response, 200, { error: PERSON_CHECK_RECOVERY_SAVED });
    } else if ("message" in result) replySettings(response, 503, { error: result.message });
    else return false;
    return true;
  };
  const beginSignIn = async (request: IncomingMessage, response: ServerResponse, origin: string): Promise<void> => {
    type Replacement = Parameters<NonNullable<typeof personChecks>["register"]>[1];
    const body = await readSettingsJson(request, 16 * 1024) as {
      code?: unknown; recovery?: unknown; proof?: PersonCheckProof | Replacement; cancelRecovery?: unknown;
    } | undefined;
    if (body?.cancelRecovery === true) return cancelRecovery(request, response, origin, body.proof as PersonCheckProof | undefined);
    const expired = () => replySettings(response, 401, { error: `Code used or expired. Run ${LOCAL_SIGN_IN_COMMAND}.` });
    const refused = () => replySettings(response, 403, { error: "Key answer refused" });
    if (typeof body?.code !== "string") return expired();
    const code = body.code;
    const hash = digest(code);
    const ticket = codes.get(hash);
    const codeIsLive = () => !closed && options.origin() === origin && ticket !== undefined && codes.get(hash) === ticket && now() < ticket.expiresAt;
    const claim = () => codeIsLive() && codes.delete(hash);
    if (ticket === undefined || !codeIsLive()) return expired();
    const held = header(request);
    let saveFailed = false;
    const issue = (keepHeld: boolean) => issueSignIn(request, claim, keepHeld).catch((error: unknown) => {
      report(`Could not save new sign-in: ${String(error)}`);
      saveFailed = true;
      return undefined;
    });
    const saveError = () => replySettings(response, 503, { error: LOCAL_SIGN_IN_REPAIR });
    if (options.requirePersonAtSignIn !== true) {
      if (body.recovery !== undefined || body.proof !== undefined) return refused();
      const signIn = await issue(false);
      if (saveFailed) return saveError();
      return signIn === undefined ? expired() : replySettings(response, 200, { signIn });
    }
    if (personChecks === undefined) return replySettings(response, 503, { error: PERSON_CHECK_REPAIR });
    if (!validProof(body.proof)) {
      return replySettings(response, 400, { error: "Invalid key answer" });
    }
    const caller = { origin, signIn: hash, live: codeIsLive };
    const permitted = await permittedRecovery(code);
    const recovering = body.recovery === true;
    if (recovering && !permitted) return refused();
    const result = recovering
      ? await recoveryAnswer(personChecks, caller, permitted, body.proof as Replacement | undefined, code, claim)
      : await personChecks.signIn(caller, body.proof as PersonCheckProof | undefined, issue, held !== "" && find(held) !== undefined, permitted);
    if (saveFailed) return saveError();
    if (signInReply(response, result, ticket, permitted, recovering)) return;
    return codeIsLive() ? refused() : expired();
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
    for (const [hash, ticket] of codes) if (now() >= ticket.expiresAt) codes.delete(hash);
    const code = secret();
    const mintedAt = now();
    codes.set(digest(code), { mintedAt, expiresAt: mintedAt + LOCAL_SIGN_IN_CODE_MS });
    replySettings(response, 200, { code, origin });
  };
  const fromOwnPage = (request: IncomingMessage): boolean => request.headers.origin !== undefined && request.headers.origin === options.origin();
  /** What a page asks about the sign-in it already holds. */
  const answerHeld = (request: IncomingMessage, response: ServerResponse, path: string): void => {
    const asks = path === LOCAL_SIGN_IN_PATH && request.method === "GET";
    const reading = (person: boolean) => replySettings(response, 200, { mode: "local", person, hostMode: options.hostMode } satisfies SignInReading);
    if (find(header(request)) === undefined) {
      if (readFailed === true) return replySettings(response, 503, { error: LOCAL_SIGN_IN_REPAIR });
      if (asks && request.headers[LOCAL_SIGN_IN_HEADER] === undefined) return reading(false);
      // Only 401 means that this sign-in ended: with an unreadable file nobody knows.
      return unreadable === undefined ? replySettings(response, 401, { error: LOCAL_SIGN_IN_ENDED_ERROR }) : replySettings(response, 503, { error: unreadable });
    }
    if (asks) { accept(header(request)); return reading(true); }
    if (path !== LOCAL_SIGN_IN_USE_PATH || request.method !== "POST") return replySettings(response, 405, { error: "Method not allowed" });
    if (!fromOwnPage(request)) return replySettings(response, 403, { error: "Sign-in refused" });
    accept(header(request), true);
    replySettings(response, 200, {});
  };
  const listSignIns = async (request: IncomingMessage, response: ServerResponse, person: LocalSignIn): Promise<void> => {
    const signIns = [...live.values()].filter(entry => findByHash(entry.record.tokenHash) !== undefined).map(entry => publicRow(entry.record));
    const origin = request.headers.origin;
    const caller = origin === undefined ? undefined : heldCaller(request, origin);
    const status = caller === undefined || options.requirePersonAtSignIn !== true ? undefined : await personChecks?.status(caller);
    if (find(header(request)) !== person) return replySettings(response, 401, { error: LOCAL_SIGN_IN_ENDED_ERROR });
    const recovery = status !== undefined && "recoveryAt" in status ? status : undefined;
    return replySettings(response, 200, { currentOwnerId: person.ownerId, signIns: [...signIns, ...recentEnds()],
      ...(recovery?.recoveryAt === undefined ? {} : { recoveryAt: recovery.recoveryAt }),
      ...(recovery?.activatesAt === undefined || recovery.recoveryAt === undefined ? {} : { replacementAt: recovery.activatesAt }),
    } satisfies LocalSignInList);
  };
  const manage = async (request: IncomingMessage, response: ServerResponse, path: string): Promise<void> => {
    if (request.method !== "POST") return replySettings(response, 405, { error: "Method not allowed" });
    if (!fromOwnPage(request) || !directLoopbackRequest(request, { originCheckedSeparately: true })) return replySettings(response, 403, { error: "Sign-in refused" });
    await recoverForRequest();
    if (unreadable !== undefined) return replySettings(response, 503, { error: unreadable });
    const person = accept(header(request));
    if (person === undefined) return replySettings(response, 401, { error: LOCAL_SIGN_IN_ENDED_ERROR });
    if (path === LOCAL_SIGN_IN_LIST_PATH) return listSignIns(request, response, person);
    const body = await readSettingsJson(request) as { ownerId?: unknown } | null | undefined;
    if (find(header(request)) !== person) return replySettings(response, 401, { error: LOCAL_SIGN_IN_ENDED_ERROR });
    if (typeof body?.ownerId !== "string") return replySettings(response, 400, { error: "Choose a sign-in" });
    const target = [...live.values()].find(entry => entry.record.ownerId === body.ownerId);
    const hash = target?.record.tokenHash ?? [...unsaved].find(([, ownerId]) => ownerId === body.ownerId)?.[0];
    if (hash === undefined) return ended.has(body.ownerId) ? replySettings(response, 200, {})
      : replySettings(response, 404, { error: "Sign-in unavailable" });
    return await drop(hash) ? replySettings(response, 200, {})
      : replySettings(response, 503, { error: SIGN_IN_END_NOT_SAVED });
  };
  const route = async (request: IncomingMessage, response: ServerResponse, path: string): Promise<void> => {
    if (path === LOCAL_SIGN_IN_LIST_PATH || path === LOCAL_SIGN_IN_END_OTHER_PATH) return manage(request, response, path);
    if (path === LOCAL_SIGN_IN_CODE_PATH && request.method === "POST") return mint(request, response);
    if (path === LOCAL_SIGN_IN_PATH && request.method === "POST") {
      // Checked before the code is read, so a foreign page cannot burn it.
      const origin = request.headers.origin;
      if (origin === undefined || !fromOwnPage(request) || !directLoopbackRequest(request, { originCheckedSeparately: true })) return replySettings(response, 403, { error: "Sign-in refused" });
      return beginSignIn(request, response, origin);
    }
    if (path === LOCAL_SIGN_IN_PATH && request.method === "GET") await recoverForRequest();
    if (path === LOCAL_SIGN_IN_END_PATH && request.method === "POST") {
      const tokenHash = digest(header(request));
      // Also for one that is ended here and not saved yet.
      if (find(header(request)) !== undefined || unsaved.has(tokenHash)) {
        return await drop(tokenHash) ? replySettings(response, 200, {})
          : replySettings(response, 503, { error: SIGN_IN_END_NOT_SAVED });
      }
    }
    answerHeld(request, response, path);
  };

  return {
    find: accept,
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
      localPersonCheck: options.requirePersonAtSignIn === true,
      ...(personChecks === undefined ? {} : { personChecks }),
      localSignInRow(ownerId) {
        const entry = [...live.values()].find(({ record }) => record.ownerId === ownerId);
        return entry === undefined ? undefined : publicRow(entry.record);
      },
      ownOrigin: options.origin,
      claimOwnOrigin: options.claim,
      ownAddress: options.address,
      verify(headers) {
        const value = headers[LOCAL_SIGN_IN_HEADER];
        const signIn = typeof value === "string" ? accept(value) : undefined;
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
