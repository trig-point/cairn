import { createHash, randomBytes } from "node:crypto";
import { lstat, readFile, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { PERSON_CHECK_FILE_NAME, PERSON_CHECK_LATCH_FILE_NAME, PERSON_CHECK_WEB_LATCH_PREFIX, PERSON_CHECK_RECOVERY_FILE_NAME, PERSON_CHECK_RECOVERY_LOCK_FILE_NAME, PERSON_CHECK_SETUP_MS, PERSON_CHECK_WAIT_MS, type LocalSignInRow } from "@cairn/contract";
import { tryTakeRunLock } from "@cairn/host-service";
import { ConfigPublicationError, confirmConfigFileSurvives, nodeConfigWriteOperations, writeConfigFileAtomically, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import { writeOwnerOnlyFile } from "./credential-vault.ts";

const NOTICE_MS = 7 * PERSON_CHECK_WAIT_MS;

type PersonKey = { id: string; rpId: string; publicKey: string; counter: number };
type Pending = { key: PersonKey; activatesAt: number; signIn?: LocalSignInRow };
type Event = { kind: "registered" | "recovery" | "cancelled" | "activated"; at: number; signIn?: LocalSignInRow };
type Setup = { hash: string; expiresAt: number };

export type PersonState = {
  version: 1;
  everActive: boolean;
  keys: PersonKey[];
  events: Event[];
  pending?: Pending;
  recoveryAt?: number;
  setup?: Setup;
};

type PersonFile = PersonState & { web?: Record<string, PersonState> };

export const personDigest = (value: string): string => createHash("sha256").update(value).digest("base64url");
async function withRecoveryPermit<Result>(stateDirectory: string, operation: () => Promise<Result>): Promise<Result> {
  const lock = await tryTakeRunLock(join(stateDirectory, PERSON_CHECK_RECOVERY_LOCK_FILE_NAME));
  if (lock.kind !== "held") throw new Error("Could not lock the recovery permit");
  try {
    return await operation();
  } finally {
    lock.lock.release();
  }
}

export async function savePersonRecoveryPermit(stateDirectory: string, code: string): Promise<void> {
  await withRecoveryPermit(stateDirectory, () => writeOwnerOnlyFile(join(stateDirectory, PERSON_CHECK_RECOVERY_FILE_NAME), personDigest(code)));
}

export async function hasPersonRecoveryPermit(path: string, code: string): Promise<boolean> {
  const text = await readText(join(dirname(path), PERSON_CHECK_RECOVERY_FILE_NAME));
  if (text instanceof Error) throw text;
  return text === personDigest(code);
}

function removeRecoveryPermit(stateDirectory: string): Promise<void> {
  return rm(join(stateDirectory, PERSON_CHECK_RECOVERY_FILE_NAME), { force: true });
}

export async function cancelWithRecoveryPermitRevoked(path: string, save: () => Promise<void>): Promise<void> {
  const directory = dirname(path);
  await withRecoveryPermit(directory, async () => {
    await removeRecoveryPermit(directory);
    await save();
  });
}

export async function usePersonRecoveryPermit(path: string, code: string, claim: () => boolean, save: () => Promise<void>, report: (message: string) => void): Promise<boolean> {
  return withRecoveryPermit(dirname(path), async () => {
    if (!await hasPersonRecoveryPermit(path, code) || !claim()) return false;
    await save();
    await removeRecoveryPermit(dirname(path)).catch((error: unknown) => {
      report(`Replacement saved but its permit could not be removed: ${String(error)}`);
    });
    return true;
  });
}
const empty = (): PersonState => ({ version: 1, everActive: false, keys: [], events: [] });
const timestamp = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const encoded = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]+$/u.test(value);
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

function key(value: unknown): value is PersonKey {
  return object(value) && encoded(value.id) && typeof value.rpId === "string" && value.rpId.length > 0
    && encoded(value.publicKey) && timestamp(value.counter);
}

function signIn(value: unknown): value is LocalSignInRow {
  return object(value) && typeof value.ownerId === "string" && typeof value.browser === "string"
    && typeof value.createdAt === "number" && typeof value.usedAt === "number";
}

function event(value: unknown): value is Event {
  return object(value) && timestamp(value.at) && (value.signIn === undefined || signIn(value.signIn)) && (value.kind === "registered" || value.kind === "recovery"
    || value.kind === "cancelled" || value.kind === "activated");
}

function valid(value: unknown): value is PersonState {
  return object(value) && value.version === 1 && typeof value.everActive === "boolean" &&
    Array.isArray(value.keys) && value.keys.every(key) && Array.isArray(value.events) && value.events.every(event) &&
    (value.everActive || (value.keys.length === 0 && value.recoveryAt === undefined
      && !value.events.some(row => row.kind === "activated"))) &&
    (value.recoveryAt === undefined || timestamp(value.recoveryAt)) &&
    (value.pending === undefined || (object(value.pending) && key(value.pending.key) &&
      timestamp(value.pending.activatesAt) && (value.pending.signIn === undefined || signIn(value.pending.signIn)) && (value.recoveryAt !== undefined || !value.everActive))) &&
    (value.setup === undefined || (object(value.setup) && encoded(value.setup.hash)
      && timestamp(value.setup.expiresAt) && !value.everActive));
}

export class DamagedPersonCheckFile extends Error {
  override name = "DamagedPersonCheckFile";
  readonly repair: string | undefined;
  constructor(message: string, options?: ErrorOptions & { repair?: string }) {
    super(message, options);
    this.repair = options?.repair;
  }
}

export class PersonCheckLatchError extends Error {
  override name = "PersonCheckLatchError";
}

async function readText(path: string): Promise<string | undefined | Error> {
  try {
    return await readFile(path, "utf8");
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return new Error(`Cannot read ${path}`, { cause });
  }
}

async function readLatch(path: string, allowPending = false): Promise<true | number | undefined | Error> {
  try {
    if (!(await lstat(path)).isFile()) return new Error(`Latch is not a file: ${path}`);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return new Error(`Cannot read ${path}`, { cause });
  }
  try {
    const text = await readFile(path, "utf8");
    if (text === "") return true;
    const activatesAt: unknown = JSON.parse(text);
    return allowPending && timestamp(activatesAt) ? activatesAt : new Error(`Invalid latch: ${path}`);
  } catch (cause) {
    return new Error(`Cannot read ${path}`, { cause });
  }
}

function parseState(text: string | undefined | Error): PersonFile | undefined | Error {
  if (typeof text !== "string") return text;
  try {
    const state: unknown = JSON.parse(text);
    if (valid(state)) {
      const { web } = state as PersonFile;
      if (web === undefined || (object(web) && Object.values(web).every(valid))) return state;
    }
  } catch (cause) {
    return new DamagedPersonCheckFile("Invalid person check file", { cause });
  }
  return new DamagedPersonCheckFile("Invalid person check file");
}

function reconcileState(latch: true | undefined | Error, file: PersonFile | undefined | Error, latchName = PERSON_CHECK_LATCH_FILE_NAME): PersonFile {
  if (latch instanceof Error) throw new PersonCheckLatchError(latch.message, { cause: latch });
  if (file instanceof Error) throw file;
  if (latch !== undefined && file?.everActive !== true) {
    const reason = `${latchName} records an active key.`;
    throw new DamagedPersonCheckFile(reason, {
      repair: `${reason} Move aside any existing ${PERSON_CHECK_FILE_NAME}, then run cairn host-state restore <saved folder> with a backup made after key activation.`,
    });
  }
  return file ?? empty();
}

async function createLatch(path: string, activatesAt?: number, replaceExisting = false, sync = confirmConfigFileSurvives): Promise<void> {
  try {
    await writeOwnerOnlyFile(path, activatesAt === undefined ? "" : JSON.stringify(activatesAt), { replaceExisting });
  } catch (cause) {
    const mayExist = (cause as NodeJS.ErrnoException).code === "EEXIST" || process.platform === "win32";
    if (replaceExisting || !mayExist || await readLatch(path, activatesAt !== undefined) !== (activatesAt ?? true)) throw new PersonCheckLatchError(`Cannot create ${path}`, { cause });
  }
  try {
    await sync(path);
  } catch (cause) {
    throw new PersonCheckLatchError(`Cannot sync ${path}`, { cause });
  }
}

async function restoreLatchAfterRefusal(path: string, text: string, latchPath: string,
  latch: Awaited<ReturnType<typeof readLatch>>, cause: unknown): Promise<void> {
  if (cause instanceof ConfigPublicationError && cause.outcome === "unconfirmed") return;
  const published = await readText(path);
  if (published === text || published instanceof Error) return;
  try {
    if (typeof latch === "number") await createLatch(latchPath, latch, true);
    else {
      await rm(latchPath, { force: true });
      await confirmConfigFileSurvives(latchPath);
    }
  } catch (rollback) {
    throw new AggregateError([cause, rollback], "Could not save the key or restore its latch", { cause: rollback });
  }
}

export async function savePersonSetupPermit(path: string, now: number, operations: ConfigWriteOperations = nodeConfigWriteOperations): Promise<string> {
  const permit = randomBytes(32).toString("base64url");
  const state: PersonState = { ...empty(), setup: { hash: personDigest(permit), expiresAt: now + PERSON_CHECK_SETUP_MS } };
  await writeConfigFileAtomically(path, JSON.stringify(state), { replaceExisting: false }, operations);
  await confirmConfigFileSurvives(path);
  return permit;
}

export function personCheckLatchName(webRp?: string): string {
  return webRp === undefined ? PERSON_CHECK_LATCH_FILE_NAME : personCheckLatchNameForScope(personDigest(webRp))!;
}

export function personCheckLatchNameForScope(scope: string): string | undefined {
  const digest = Buffer.from(scope, "base64url");
  return digest.length === 32 && digest.toString("base64url") === scope
    ? PERSON_CHECK_WEB_LATCH_PREFIX + digest.toString("hex") : undefined;
}

export function openPersonCheckStore(path: string, now: () => number, write = writeOwnerOnlyFile, webRp?: string, syncLatch = confirmConfigFileSurvives) {
  const scope = webRp === undefined ? undefined : personDigest(webRp);
  const latchPath = join(dirname(path), personCheckLatchName(webRp));
  let writing = Promise.resolve();
  return function withState<Result>(run: (state: PersonState, save: () => Promise<void>, latchDeadline?: number) => Promise<Result>): Promise<Result> {
    const previous = writing;
    let release!: () => void;
    writing = new Promise<void>(resolve => { release = resolve; });
    return previous.then(async () => {
      const latch = await readLatch(latchPath, scope !== undefined);
      const parsed = parseState(await readText(path));
      const active = latch === true || latch instanceof Error ? latch : undefined;
      const file = reconcileState(scope === undefined ? active : undefined, parsed);
      const legacyKeys = scope === undefined ? [] : file.keys.filter(key => key.rpId === webRp);
      const saved = scope === undefined ? file : file.web?.[scope] ??
        (legacyKeys.length === 0 ? undefined : { ...empty(), everActive: true, keys: legacyKeys });
      const due = typeof latch === "number" && now() >= latch;
      const enforced = due && saved?.pending?.activatesAt !== latch ? true : active;
      const state = reconcileState(enforced, saved, basename(latchPath));
      let needsLatch = latch !== true;
      const confirmActivation = async (): Promise<void> => {
        if (state.everActive && needsLatch) {
          await createLatch(latchPath, undefined, latch !== undefined);
          needsLatch = false;
        }
      };
      if (state.everActive && needsLatch) {
        await confirmConfigFileSurvives(path);
        await confirmActivation();
      }
      const save = async (): Promise<void> => {
        const activatesAt = state.pending?.activatesAt;
        const replacingPending = scope !== undefined && activatesAt !== undefined && latch !== activatesAt;
        if (scope !== undefined) file.web = { ...file.web, [scope]: state };
        const text = JSON.stringify(file);
        try {
          if (replacingPending) await createLatch(latchPath, activatesAt, latch !== undefined, syncLatch);
          await write(path, text);
        } catch (error) {
          if (replacingPending && await readLatch(latchPath, true) === activatesAt) {
            await restoreLatchAfterRefusal(path, text, latchPath, latch, error);
          }
          throw error;
        }
        await confirmConfigFileSurvives(path);
        await confirmActivation();
      };
      if (state.pending !== undefined && now() >= state.pending.activatesAt) {
        const { signIn } = state.pending;
        state.keys = [state.pending.key];
        state.everActive = true;
        state.events.push({ kind: "activated", at: now(), ...(signIn === undefined ? {} : { signIn }) });
        delete state.pending;
        delete state.recoveryAt;
        delete state.setup;
        await save();
      }
      return run(state, save, typeof latch === "number" ? latch : undefined);
    }).finally(release);
  };
}

export function personCheckStatus(state: PersonState, now: number) {
  return {
    everActive: state.everActive,
    keyCount: state.recoveryAt === undefined ? state.keys.length : 0,
    activatesAt: state.pending?.activatesAt,
    recoveryAt: state.recoveryAt,
    notices: state.events.filter(event => now < event.at + NOTICE_MS).map(({ kind, at, signIn }) => ({
      kind, at, ...(signIn === undefined ? {} : { signIn: {
        ownerId: signIn.ownerId, browser: signIn.browser, createdAt: signIn.createdAt, usedAt: signIn.usedAt,
      } }),
    })),
  };
}
