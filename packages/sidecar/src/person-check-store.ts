import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { PERSON_CHECK_SETUP_MS, type LocalSignInRow } from "@cairn/contract";
import { confirmConfigFileSurvives } from "@cairn/contract/config-writer";
import type { ConfigWriteOperations } from "@cairn/contract/config-writer";
import { nodeConfigWriteOperations, writeConfigFileAtomically } from "@cairn/contract/config-writer";
import { writeOwnerOnlyFile } from "./credential-vault.ts";

export const PERSON_CHECK_WAIT_MS = 24 * 60 * 60_000;
const NOTICE_MS = 7 * PERSON_CHECK_WAIT_MS;

type PersonKey = { id: string; rpId: string; publicKey: string; counter: number };
type Pending = { key: PersonKey; activatesAt: number; signIn?: LocalSignInRow };
type Event = { kind: "registered" | "recovery" | "cancelled" | "activated"; at: number; signIn?: LocalSignInRow };
type Setup = { hash: string; expiresAt: number };

export type ActivationRecord = Readonly<{ has: () => Promise<boolean>; mark: () => Promise<void> }>;

export type PersonState = {
  version: 1;
  everActive: boolean;
  keys: PersonKey[];
  events: Event[];
  pending?: Pending;
  recoveryAt?: number;
  setup?: Setup;
};

export const personDigest = (value: string): string => createHash("sha256").update(value).digest("base64url");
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
    && timestamp(value.createdAt) && timestamp(value.usedAt);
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

export class DamagedPersonCheckFile extends Error {}

async function readState(path: string, activation?: ActivationRecord): Promise<PersonState> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      if (await activation?.has() === true) throw new DamagedPersonCheckFile("Person check file is missing", { cause: error });
      return empty();
    }
    throw error;
  }
  let state: unknown;
  try {
    state = JSON.parse(text);
  } catch (cause) {
    throw new DamagedPersonCheckFile("Invalid person check file", { cause });
  }
  if (!valid(state)) throw new DamagedPersonCheckFile("Invalid person check file");
  return state;
}

export async function savePersonSetupPermit(path: string, now: number, operations: ConfigWriteOperations = nodeConfigWriteOperations): Promise<string> {
  const permit = randomBytes(32).toString("base64url");
  const state: PersonState = { ...empty(), setup: { hash: personDigest(permit), expiresAt: now + PERSON_CHECK_SETUP_MS } };
  await writeConfigFileAtomically(path, JSON.stringify(state), { replaceExisting: false }, operations);
  await confirmConfigFileSurvives(path);
  return permit;
}

export function openPersonCheckStore(path: string, now: () => number, activation?: ActivationRecord) {
  let writing = Promise.resolve();
  return function withState<Result>(run: (state: PersonState, save: () => Promise<void>) => Promise<Result>): Promise<Result> {
    const previous = writing;
    let release!: () => void;
    writing = new Promise<void>(resolve => { release = resolve; });
    return previous.then(async () => {
      const state = await readState(path, activation);
      if (state.everActive && activation !== undefined && !await activation.has()) await activation.mark();
      const save = async (): Promise<void> => {
        await writeOwnerOnlyFile(path, JSON.stringify(state));
        await confirmConfigFileSurvives(path);
      };
      if (state.pending !== undefined && now() >= state.pending.activatesAt) {
        if (activation !== undefined && !await activation.has()) await activation.mark();
        const { signIn } = state.pending;
        state.keys = [state.pending.key];
        state.everActive = true;
        state.events.push({ kind: "activated", at: now(), ...(signIn === undefined ? {} : { signIn }) });
        delete state.pending;
        delete state.recoveryAt;
        delete state.setup;
        await save();
      }
      return run(state, save);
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
