import { mkdir, readFile } from "node:fs/promises";
import { readFileSync, renameSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

import { agentKindAcceptsEffort, isAgentEffortLevel, isAgentRole, paidKeyName, type AgentEffortLevel, type AgentRole } from "@cairn/contract";
import { retryWindowsFileReplace, type ReplacingCommitOptions } from "@cairn/contract/config-writer";
import { CAIRN_AGENT_ID_PATTERN } from "@cairn/contract/fleet";

import { acquireRosterKernelLock } from "./dispatch-roster-kernel-lock.ts";
import { githubRepositoryOwner } from "./github-git-relay.ts";
import { SYSTEM_DURABLE_WRITE_OPERATIONS, writeFileDurably } from "./durable-write.ts";

/** The file beside the dispatch roster that holds each web spawn's Cairn agent ID (CAI-2034). */
export const AGENT_IDENTITIES_FILE_NAME = "agent-identities.json";

/** herdr's `agent_session` plus the agent kind that listed it: the whole identity a stamp matches. */
export type ProviderTuple = Readonly<{
  agent: string;
  source: string;
  kind: string;
  value: string;
}>;

export type SavedLaunchSettings = Readonly<{
  model?: string;
  effort?: AgentEffortLevel;
  /** The person chose `/effort auto`: no effort flag, and no older or fallback effort comes back. */
  effortAuto?: boolean;
  permissionMode: "default" | "bypass";
  /** The start's role: null is a proven none, and an absent field is unknown. */
  agentRole?: AgentRole | null;
  /** The paid key that this launch was started on. Absent is a launch on no key, or one that nobody saved. */
  paidKey?: string;
}>;

/** What the person changed inside a session. An absent value means no change; "auto" means no effort flag. */
export type SessionSettings = Readonly<{ model?: string; effort?: AgentEffortLevel | "auto" }>;

/**
 * One Cairn agent ID and the provider conversation it names. Herdr listings update its display hints.
 */
export type AgentIdentityRecord = Readonly<{
  cairnAgentId: string;
  herdrSession: string;
  agentKind: string;
  tuple: ProviderTuple;
  launchPaneId?: string;
  lastBoundTerminalId?: string;
  lastBoundPaneId?: string;
  lastName?: string;
  /** The launch terminal used by the live-session check and the bypass mark. */
  launchTerminalId?: string;
  /** A resume can reuse a terminal while replacing its launch record. */
  launchId?: string;
  launchSettings?: SavedLaunchSettings;
  /** The launch's own process, written once from the first reading that shows its launch session. */
  launchProcess?: ProcessIdentity;
  /** When this launch was sent: the bound on its session's changes until the process is read. */
  launchedAtMs?: number;
  /** Present only for a bypass launch; the feed marks the agent from it. */
  permissionMode?: "bypass";
  codexProfileDigest?: string;
  githubRepo?: string;
  /** The current launch checked githubRepo; if absent, only the resume check reads it. */
  githubRepoVerified?: true;
  /** The agent was running in this folder, and complete lists have not shown it gone since. */
  attached?: AttachedMark;
}>;

type AttachedMark = Readonly<{
  cwd: string;
  /** Mid-turn as of the last complete list. */
  working?: boolean;
  /** Its terminal listed another session that the record did not follow. */
  otherSession?: true;
  /** The terminal a restart start was last written for; it is never started in twice. */
  tried?: string;
  /** The folder the agent's own process was in, kept only when it is not the pane's `cwd`. */
  agentFolder?: string;
}>;

/** A null mark removes it. */
export type AttachmentUpdate = Readonly<{ cairnAgentId: string; attached: AttachedMark | null }>;

/** A pid alone can be reused; with its start time it names one process. */
export type ProcessIdentity = Readonly<{ pid: number; startedAtMs: number }>;

/** Carries the launch it was read for, so a delayed write cannot fill the slot of a relaunch. */
export type LaunchProcessUpdate = Readonly<{
  cairnAgentId: string;
  launchProcess: ProcessIdentity;
  launchId: string | undefined;
  launchTerminalId: string;
  tuple: ProviderTuple;
}>;

/** The same process, in the same launch terminal, now lists another session. */
export type SessionRotation = Readonly<{
  cairnAgentId: string;
  fromTuple: ProviderTuple;
  tuple: ProviderTuple;
  launchProcess: ProcessIdentity;
  launchTerminalId: string;
  launchId: string | undefined;
  /** What the person had changed in the session being left. */
  changed?: SessionSettings;
  /** What the terminal's agy was last seen holding, asked as this is written, under the store's lock. */
  heldNow?: () => string | null | undefined;
}>;

export type AgentIdentityStoreRead =
  | Readonly<{ kind: "ok"; records: readonly AgentIdentityRecord[] }>
  | Readonly<{ kind: "unreadable"; reason: string }>;

export type RecordIdentityOutcome =
  | Readonly<{ kind: "recorded" }>
  | Readonly<{ kind: "store-unreadable"; reason: string }>
  | Readonly<{ kind: "id-already-recorded" }>
  | Readonly<{ kind: "session-already-listed" }>;

export type IdentityHintUpdate = Readonly<{
  cairnAgentId: string;
  lastBoundTerminalId: string;
  lastBoundPaneId: string;
  lastName?: string;
}>;

/** The paid key the record's conversation was last seen running on, read from its process; null is none. */
export type PaidSeenUpdate = Readonly<{ cairnAgentId: string; paidSeen: Readonly<{ tuple: ProviderTuple; key: string | null }> }>;

export type IdentityUpdate = IdentityHintUpdate | LaunchProcessUpdate | AttachmentUpdate | PaidSeenUpdate;

/** What one complete list changes, worked out from the records read under the store's lock. */
export type IdentityDecision = (records: readonly AgentIdentityRecord[]) => readonly IdentityUpdate[];

/** How the store's rename is retried on Windows; a test replaces the rename and the wait. */
export type StoreReplaceOptions = Pick<ReplacingCommitOptions, "platform" | "wait"> & Readonly<{
  renameFile?: (fromPath: string, toPath: string) => void;
}>;

type StoredRecord = Omit<AgentIdentityRecord, "cairnAgentId">;

export function resolveAgentIdentitiesPath(dispatchRosterPath: string): string {
  return join(dirname(dispatchRosterPath), AGENT_IDENTITIES_FILE_NAME);
}

export function agentIdentitiesLockPath(identitiesPath: string): string {
  return `${identitiesPath}.lock`;
}

function sameProviderTuple(left: ProviderTuple, right: ProviderTuple): boolean {
  return left.agent === right.agent
    && left.source === right.source
    && left.kind === right.kind
    && left.value === right.value;
}

/**
 * Parses the whole file or nothing: one malformed record makes the store unreadable, so a later
 * write can never silently drop the records it could not read.
 */
function parseAgentIdentities(fileContents: string): AgentIdentityStoreRead {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fileContents);
  } catch {
    return { kind: "unreadable", reason: "invalid JSON" };
  }
  if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.records)) {
    return { kind: "unreadable", reason: "must contain version 1 and a records object" };
  }
  const records: AgentIdentityRecord[] = [];
  for (const [cairnAgentId, value] of Object.entries(parsed.records)) {
    const record = parseStoredRecord(cairnAgentId, value);
    if (record === undefined) {
      return { kind: "unreadable", reason: "malformed record" };
    }
    records.push(record);
  }
  return { kind: "ok", records };
}

export async function readAgentIdentities(identitiesPath: string): Promise<AgentIdentityStoreRead> {
  let contents: string;
  try {
    contents = await readFile(identitiesPath, "utf8");
  } catch (error: unknown) {
    if (hasErrorCode(error, "ENOENT")) {
      return { kind: "ok", records: [] };
    }
    return { kind: "unreadable", reason: describe(error) };
  }
  return parseAgentIdentities(contents);
}

/**
 * Writes a new record under the store's own kernel lock. The guard refuses a tuple that any other
 * record holds or that `listedTuples` (a complete list taken for this write) shows on any agent.
 */
export async function recordAgentIdentity(
  identitiesPath: string,
  record: AgentIdentityRecord,
  listedTuples: readonly ProviderTuple[],
): Promise<RecordIdentityOutcome> {
  let outcome: RecordIdentityOutcome = { kind: "recorded" };
  await mutateAgentIdentities(identitiesPath, (records) => {
    if (records.has(record.cairnAgentId)) {
      outcome = { kind: "id-already-recorded" };
      return false;
    }
    const held = [...records.values()].some((existing) => sameProviderTuple(existing.tuple, record.tuple))
      || listedTuples.some((listed) => sameProviderTuple(listed, record.tuple));
    if (held) {
      outcome = { kind: "session-already-listed" };
      return false;
    }
    records.set(record.cairnAgentId, storedOf(record));
    return true;
  }, (reason) => {
    outcome = { kind: "store-unreadable", reason };
  });
  return outcome;
}

export async function registerAgentIdentity(
  path: string, candidate: AgentIdentityRecord, listed: readonly ProviderTuple[], observedLaunchId = candidate.launchId,
  observedPid?: number,
): Promise<AgentIdentityRecord> {
  let registered = candidate;
  await mutateAgentIdentities(path, records => {
    const owners = [...records].filter(([, record]) => sameProviderTuple(record.tuple, candidate.tuple));
    if (listed.some(tuple => sameProviderTuple(tuple, candidate.tuple)) || owners.length > 1) {
      throw new Error("Session is already registered elsewhere.");
    }
    const owner = owners[0];
    if (owner !== undefined) {
      const [cairnAgentId, record] = owner;
      if (record.herdrSession !== candidate.herdrSession || record.agentKind !== candidate.agentKind) {
        throw new Error("Session belongs to another Herdr session or agent kind.");
      }
      if (candidate.launchSettings === undefined) throw new Error("Launch settings unavailable for this pane.");
      const { launchProcess } = record;
      const sameLaunch = observedLaunchId !== undefined && observedLaunchId === record.launchId
        && candidate.launchTerminalId === record.launchTerminalId
        && launchProcess !== undefined && launchProcess.pid === observedPid;
      const launch = { ...launchFieldsOf(candidate) };
      delete launch.launchProcess;
      delete launch.githubRepoVerified;
      // A paid key is the launch's own: another launch of this conversation does not take it over.
      const { paidKey, ...earlier } = record.launchSettings ?? {};
      const refreshed = replaceLaunchFields(record, {
        ...launch, launchSettings: { ...earlier, ...(sameLaunch && paidKey !== undefined ? { paidKey } : {}),
          ...candidate.launchSettings },
        ...(sameLaunch ? { launchId: observedLaunchId, launchProcess,
          ...(record.launchedAtMs === undefined ? {} : { launchedAtMs: record.launchedAtMs }) } : {}),
        ...(sameLaunch && record.githubRepoVerified ? { githubRepoVerified: true as const } : {}),
      });
      registered = { ...refreshed, cairnAgentId };
      records.set(cairnAgentId, refreshed);
      return true;
    }
    if (records.has(candidate.cairnAgentId)) throw new Error("Cairn ID already exists.");
    records.set(candidate.cairnAgentId, storedOf(candidate));
    return true;
  }, reason => { throw new Error(`Identity store is unreadable (${reason}).`); });
  return registered;
}

/** The fields that describe a record's latest launch; a resume rewrites them and nothing else. */
type LaunchFields = Readonly<{
  herdrSession: string;
  launchedAtMs?: number;
  launchPaneId?: string;
  launchTerminalId?: string;
  launchId?: string;
  launchSettings?: SavedLaunchSettings;
  launchProcess?: ProcessIdentity;
  permissionMode?: "bypass";
  githubRepoVerified?: true;
}>;

export type RelaunchIdentityRequest = Readonly<{
  cairnAgentId: string;
  tuple: ProviderTuple;
  expectedLaunchTerminalId: string | undefined;
  expectedLaunchId: string | undefined;
  expectedCodexProfileDigest?: string;
  launch: LaunchFields;
}>;

export type RelaunchIdentityOutcome =
  | Readonly<{ kind: "relaunched"; previous: LaunchFields }>
  | Readonly<{ kind: "changed" }>
  | Readonly<{ kind: "store-unreadable"; reason: string }>;

const LAUNCH_FIELD_NAMES = ["herdrSession", "launchPaneId", "launchTerminalId", "launchId", "launchProcess", "launchedAtMs", "permissionMode", "launchSettings", "githubRepoVerified"] as const;

function replaceLaunchFields(record: StoredRecord, launch: LaunchFields): StoredRecord {
  const kept = Object.fromEntries(Object.entries(record).filter(([key]) => !(LAUNCH_FIELD_NAMES as readonly string[]).includes(key)));
  return { ...kept, ...launch } as StoredRecord;
}

function launchFieldsOf(record: StoredRecord): LaunchFields {
  return {
    herdrSession: record.herdrSession,
    ...(record.launchPaneId === undefined ? {} : { launchPaneId: record.launchPaneId }),
    ...(record.launchTerminalId === undefined ? {} : { launchTerminalId: record.launchTerminalId }),
    ...(record.launchId === undefined ? {} : { launchId: record.launchId }),
    ...(record.launchSettings === undefined ? {} : { launchSettings: record.launchSettings }),
    ...(record.launchProcess === undefined ? {} : { launchProcess: record.launchProcess }),
    ...(record.launchedAtMs === undefined ? {} : { launchedAtMs: record.launchedAtMs }),
    ...(record.permissionMode === undefined ? {} : { permissionMode: record.permissionMode }),
    ...(record.githubRepoVerified === undefined ? {} : { githubRepoVerified: record.githubRepoVerified }),
  };
}

/**
 * Replaces launch fields under the store's kernel lock if the observed terminal and launch ID still match.
 */
export async function relaunchAgentIdentity(
  identitiesPath: string,
  request: RelaunchIdentityRequest,
  replaceOptions?: StoreReplaceOptions,
): Promise<RelaunchIdentityOutcome> {
  let outcome: RelaunchIdentityOutcome = { kind: "changed" };
  await mutateAgentIdentities(identitiesPath, (records) => {
    const current = records.get(request.cairnAgentId);
    if (current === undefined
      || !sameProviderTuple(current.tuple, request.tuple)
      || (request.expectedCodexProfileDigest !== undefined && current.codexProfileDigest !== request.expectedCodexProfileDigest)
      || current.launchId !== request.expectedLaunchId
      || current.launchTerminalId !== request.expectedLaunchTerminalId) {
      return false;
    }
    records.set(request.cairnAgentId, replaceLaunchFields(current, request.launch));
    outcome = { kind: "relaunched", previous: launchFieldsOf(current) };
    return true;
  }, (reason) => {
    outcome = { kind: "store-unreadable", reason };
  }, replaceOptions);
  return outcome;
}

/** Removes a record for an unwritten initial launch while that launch still owns it. */
export async function deleteAgentIdentity(identitiesPath: string, cairnAgentId: string, expectedLaunchId?: string): Promise<boolean> {
  let deleted = false;
  await mutateAgentIdentities(identitiesPath, (records) => {
    if (records.get(cairnAgentId)?.launchId !== expectedLaunchId) return false;
    deleted = records.delete(cairnAgentId);
    return deleted;
  }, (reason) => { if (expectedLaunchId !== undefined) throw new Error(reason); });
  return deleted;
}

/** A newer effort, "auto" included, replaces both forms of the older one. */
function changedSettings({ launchSettings }: StoredRecord, changed: SessionSettings | undefined): Pick<StoredRecord, "launchSettings"> {
  if (launchSettings === undefined || changed === undefined) return {};
  const { effort, effortAuto, ...rest } = launchSettings;
  const next = changed.effort ?? (effortAuto === true ? "auto" : effort);
  return { launchSettings: { ...rest, ...(changed.model === undefined ? {} : { model: changed.model }),
    ...(next === undefined ? {} : next === "auto" ? { effortAuto: true } : { effort: next }) } };
}

/** The mark for the new tuple, written with it: agy can be gone before the next list. With nothing known it stays. */
function geminiMark(current: StoredRecord, update: SessionRotation): Partial<Pick<StoredRecord, "attached">> {
  if (current.agentKind !== "gemini" || current.attached === undefined) return {};
  const held = update.heldNow?.();
  if (typeof held !== "string") return {};
  const attached = { ...current.attached };
  delete (attached as { otherSession?: true }).otherSession;
  return { attached: held === update.tuple.value ? attached : { ...attached, otherSession: true } };
}

/**
 * Moves a record to the session its own process now lists. Skipped when the record changed since the
 * read (relaunch, other tuple, other process), when a Codex profile digest pins its first session's
 * journal, or when any record in the store already holds the new tuple.
 */
export async function recordSessionRotations(
  identitiesPath: string,
  updates: readonly SessionRotation[],
): Promise<void> {
  await mutateAgentIdentities(identitiesPath, (records) => {
    let changed = false;
    for (const update of updates) {
      const current = records.get(update.cairnAgentId);
      if (current === undefined
        || current.codexProfileDigest !== undefined
        || current.launchId !== update.launchId
        || current.launchTerminalId !== update.launchTerminalId
        || !sameProviderTuple(current.tuple, update.fromTuple)
        || current.launchProcess?.pid !== update.launchProcess.pid
        || current.launchProcess.startedAtMs !== update.launchProcess.startedAtMs
        || [...records.values()].some((other) => sameProviderTuple(other.tuple, update.tuple))) {
        continue;
      }
      records.set(update.cairnAgentId, { ...current, tuple: { ...update.tuple }, ...changedSettings(current, update.changed),
        ...geminiMark(current, update) });
      changed = true;
    }
    return changed;
  }, () => undefined);
}

/**
 * Applies updates and decisions in order, in one write, each decision on the records as the entries before it left
 * them. A record that has gone or an unreadable store is skipped, and nothing is written when no entry changes a record.
 */
export async function rewriteIdentityHints(
  identitiesPath: string,
  updates: readonly (IdentityUpdate | IdentityDecision)[],
): Promise<void> {
  await mutateAgentIdentities(identitiesPath, (records) => {
    let changed = false;
    for (const entry of updates) {
      const decided = typeof entry === "function"
        ? entry([...records].map(([cairnAgentId, stored]) => ({ cairnAgentId, ...stored })))
        : [entry];
      for (const update of decided) {
        const current = records.get(update.cairnAgentId);
        const next = current === undefined ? undefined : updatedRecord(current, update);
        if (next === undefined || JSON.stringify(next) === JSON.stringify(current)) {
          continue;
        }
        records.set(update.cairnAgentId, next);
        changed = true;
      }
    }
    return changed;
  }, () => undefined);
}

function seenOn(record: StoredRecord, { tuple, key }: PaidSeenUpdate["paidSeen"]): StoredRecord | undefined {
  const { launchSettings } = record;
  if (launchSettings === undefined || !sameProviderTuple(record.tuple, tuple) || (launchSettings.paidKey ?? null) === key) return undefined;
  const { paidKey, ...settings } = launchSettings;
  void paidKey;
  return { ...record, launchSettings: { ...(settings as SavedLaunchSettings), ...(key === null ? {} : { paidKey: key }) } };
}

/** A launch process is written once, and not to a record that was relaunched since it was read. */
function updatedRecord(current: StoredRecord, update: IdentityUpdate): StoredRecord | undefined {
  if ("launchProcess" in update) {
    const stale = current.launchProcess !== undefined
      || current.launchId !== update.launchId
      || current.launchTerminalId !== update.launchTerminalId
      || !sameProviderTuple(current.tuple, update.tuple);
    return stale ? undefined : { ...current, launchProcess: { ...update.launchProcess } };
  }
  if ("paidSeen" in update) return seenOn(current, update.paidSeen);
  if ("attached" in update) {
    if (update.attached !== null) return { ...current, attached: { ...update.attached } };
    const unmarked = { ...current };
    delete (unmarked as { attached?: AttachedMark }).attached;
    // The agent left, so its paid key ends with it: what opens the conversation next is another run.
    const { paidKey, ...settings } = current.launchSettings ?? {};
    return paidKey === undefined ? unmarked : { ...unmarked, launchSettings: settings as SavedLaunchSettings };
  }
  return {
    ...current,
    lastBoundTerminalId: update.lastBoundTerminalId,
    lastBoundPaneId: update.lastBoundPaneId,
    ...(update.lastName === undefined ? {} : { lastName: update.lastName }),
  };
}

async function mutateAgentIdentities(
  identitiesPath: string,
  mutation: (records: Map<string, StoredRecord>) => boolean,
  onUnreadable: (reason: string) => void,
  replaceOptions: StoreReplaceOptions = {},
): Promise<void> {
  await mkdir(dirname(identitiesPath), { recursive: true });
  const lock = await acquireRosterKernelLock(agentIdentitiesLockPath(identitiesPath));
  try {
    const read = await readAgentIdentities(identitiesPath);
    if (read.kind === "unreadable") {
      onUnreadable(read.reason);
      return;
    }
    const records = new Map(read.records.map((record) => [record.cairnAgentId, storedOf(record)]));
    if (!mutation(records)) {
      return;
    }
    const contents = { version: 1, records: Object.fromEntries(records) };
    await writeStore(identitiesPath, `${JSON.stringify(contents, null, 2)}\n`, replaceOptions);
  } finally {
    await lock.release();
  }
}

/**
 * Flushed to disk, because one damaged record makes the whole store unreadable. On Windows even a
 * reader in this process can block the rename, so a transient refusal writes again.
 */
async function writeStore(path: string, contents: string, options: StoreReplaceOptions): Promise<void> {
  const renameFile = options.renameFile ?? renameSync;
  await retryWindowsFileReplace(() => {
    let renameError: Error | undefined;
    const result = writeFileDurably(path, contents, 0o600, {
      ...SYSTEM_DURABLE_WRITE_OPERATIONS,
      rename: (from, to) => {
        try { renameFile(from, to); } catch (error: unknown) { renameError = error as Error; throw error; }
      },
    });
    // The retry reads the error code, which the durable write's own message does not keep.
    return result.written ? Promise.resolve() : Promise.reject(renameError ?? new Error(result.error));
  }, options);
}

type FileIdentity = Readonly<{ inode: number; size: number; mtimeMs: number }>;

/**
 * The binder's synchronous view of the store, re-read only when the file's identity changes, so a
 * feed event never waits on a lock and a record written by another process is still seen.
 */
export class AgentIdentityCache {
  readonly #path: string;
  readonly #onDiagnostic: (message: string) => void;
  #identity: FileIdentity | "missing" | undefined;
  #read: AgentIdentityStoreRead = { kind: "ok", records: [] };
  #reportedReason: string | undefined;

  public constructor(path: string, onDiagnostic: (message: string) => void) {
    this.#path = path;
    this.#onDiagnostic = onDiagnostic;
  }

  public current(): AgentIdentityStoreRead {
    let identity: FileIdentity | "missing";
    try {
      const stats = statSync(this.#path);
      identity = { inode: stats.ino, size: stats.size, mtimeMs: stats.mtimeMs };
    } catch (error: unknown) {
      if (!hasErrorCode(error, "ENOENT")) {
        return this.#settle({ kind: "unreadable", reason: describe(error) }, undefined);
      }
      identity = "missing";
    }
    if (this.#identity !== undefined && sameFileIdentity(this.#identity, identity)) {
      return this.#read;
    }
    if (identity === "missing") {
      return this.#settle({ kind: "ok", records: [] }, identity);
    }
    try {
      return this.#settle(parseAgentIdentities(readFileSync(this.#path, "utf8")), identity);
    } catch (error: unknown) {
      return this.#settle({ kind: "unreadable", reason: describe(error) }, undefined);
    }
  }

  #settle(read: AgentIdentityStoreRead, identity: FileIdentity | "missing" | undefined): AgentIdentityStoreRead {
    this.#identity = identity;
    this.#read = read;
    const reason = read.kind === "unreadable" ? read.reason : undefined;
    if (reason !== undefined && reason !== this.#reportedReason) {
      this.#onDiagnostic(`agent identity store at ${this.#path} is unreadable (${reason}); every agent reads store-unreadable`);
    }
    this.#reportedReason = reason;
    return read;
  }
}

function sameFileIdentity(left: FileIdentity | "missing", right: FileIdentity | "missing"): boolean {
  if (left === "missing" || right === "missing") {
    return left === right;
  }
  return left.inode === right.inode && left.size === right.size && left.mtimeMs === right.mtimeMs;
}

function storedOf(record: AgentIdentityRecord): StoredRecord {
  return Object.fromEntries(
    Object.entries(record).filter(([key]) => key !== "cairnAgentId"),
  ) as StoredRecord;
}

export function parseSavedLaunchSettings(value: unknown, kind: string): SavedLaunchSettings | undefined {
  if (!isRecord(value) || (value.permissionMode !== "default" && value.permissionMode !== "bypass")) return undefined;
  const { model, effort, paidKey } = value;
  if (model !== undefined && !isText(model)) return undefined;
  if (paidKey !== undefined && !paidKeyName.safeParse(paidKey).success) return undefined;
  if (effort !== undefined && (typeof effort !== "string" || (!isAgentEffortLevel(effort) || !agentKindAcceptsEffort(kind, effort)))) return undefined;
  const role = parseSavedRole(value);
  if (role === undefined) return undefined;
  return {
    permissionMode: value.permissionMode,
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
    ...(value.effortAuto === true && effort === undefined ? { effortAuto: true } : {}),
    ...(paidKey === undefined ? {} : { paidKey: paidKey as string }),
    ...role,
  };
}

/** The role is a value, null for a proven none, or absent for unknown; anything else rejects the settings. */
function parseSavedRole(value: Record<string, unknown>): Pick<SavedLaunchSettings, "agentRole"> | undefined {
  const { agentRole } = value;
  if (agentRole === undefined) return {};
  return agentRole === null || isAgentRole(agentRole) ? { agentRole } : undefined;
}

function storedLaunchSettings(value: Record<string, unknown>, kind: string): Pick<AgentIdentityRecord, "launchSettings"> {
  const settings = parseSavedLaunchSettings(value.launchSettings, kind);
  return settings !== undefined && settings.permissionMode === (value.permissionMode ?? "default") ? { launchSettings: settings } : {};
}

function savedSessionFields(value: Record<string, unknown>, agent: string): Pick<AgentIdentityRecord, "codexProfileDigest" | "githubRepo"> | undefined {
  const { codexProfileDigest, githubRepo } = value;
  if (codexProfileDigest !== undefined && (agent !== "codex" || typeof codexProfileDigest !== "string"
    || !/^[a-f0-9]{64}$/u.test(codexProfileDigest))) return undefined;
  if (githubRepo !== undefined && (typeof githubRepo !== "string" || githubRepo !== githubRepo.trim()
    || githubRepositoryOwner(githubRepo) === undefined)) return undefined;
  return {
    ...(codexProfileDigest === undefined ? {} : { codexProfileDigest }),
    ...(githubRepo === undefined ? {} : { githubRepo }),
  };
}

function parseStoredRecord(cairnAgentId: string, value: unknown): AgentIdentityRecord | undefined {
  if (!CAIRN_AGENT_ID_PATTERN.test(cairnAgentId) || !isRecord(value)) {
    return undefined;
  }
  const tuple = isRecord(value.tuple) ? value.tuple : undefined;
  if (tuple === undefined
    || !isText(tuple.agent) || !isText(tuple.source) || !isText(tuple.kind) || !isText(tuple.value)
    || !isText(value.herdrSession) || !isText(value.agentKind)) {
    return undefined;
  }
  const hints = ["launchPaneId", "lastBoundTerminalId", "lastBoundPaneId", "lastName", "launchTerminalId", "launchId"] as const;
  if (hints.some((hint) => value[hint] !== undefined && !isText(value[hint]))) {
    return undefined;
  }
  if (value.permissionMode !== undefined && value.permissionMode !== "bypass") {
    return undefined;
  }
  const sessionFields = savedSessionFields(value, tuple.agent);
  if (sessionFields === undefined) return undefined;
  const launchProcess = value.launchProcess === undefined ? undefined : parseProcessIdentity(value.launchProcess);
  if (value.launchProcess !== undefined && launchProcess === undefined) {
    return undefined;
  }
  return {
    cairnAgentId,
    herdrSession: value.herdrSession,
    agentKind: value.agentKind,
    tuple: { agent: tuple.agent, source: tuple.source, kind: tuple.kind, value: tuple.value },
    ...(value.launchPaneId === undefined ? {} : { launchPaneId: value.launchPaneId as string }),
    ...(value.lastBoundTerminalId === undefined ? {} : { lastBoundTerminalId: value.lastBoundTerminalId as string }),
    ...(value.lastBoundPaneId === undefined ? {} : { lastBoundPaneId: value.lastBoundPaneId as string }),
    ...(value.lastName === undefined ? {} : { lastName: value.lastName as string }),
    ...(value.launchTerminalId === undefined ? {} : { launchTerminalId: value.launchTerminalId as string }),
    ...(value.launchId === undefined ? {} : { launchId: value.launchId as string }),
    ...storedLaunchSettings(value, value.agentKind),
    ...(launchProcess === undefined ? {} : { launchProcess }),
    ...storedLaunchedAt(value),
    ...(value.permissionMode === undefined ? {} : { permissionMode: "bypass" as const }),
    ...sessionFields,
    ...(value.githubRepoVerified === true ? { githubRepoVerified: true as const } : {}),
    ...storedAttached(value),
  };
}

/** A malformed time is dropped alone: the whole session is then read. */
function storedLaunchedAt({ launchedAtMs }: Record<string, unknown>): Pick<AgentIdentityRecord, "launchedAtMs"> {
  return typeof launchedAtMs === "number" && Number.isFinite(launchedAtMs) ? { launchedAtMs } : {};
}

/** A malformed mark is dropped alone; the next complete list writes it again. */
function storedAttached(value: Record<string, unknown>): Pick<AgentIdentityRecord, "attached"> {
  const { attached } = value;
  if (!isRecord(attached) || !isText(attached.cwd)) return {};
  return { attached: {
    cwd: attached.cwd,
    ...(typeof attached.working === "boolean" ? { working: attached.working } : {}),
    ...(attached.otherSession === true ? { otherSession: true as const } : {}),
    ...(isText(attached.tried) ? { tried: attached.tried } : {}),
    ...(isText(attached.agentFolder) ? { agentFolder: attached.agentFolder } : {}),
  } };
}

export function parseProcessIdentity(value: unknown): ProcessIdentity | undefined {
  if (!isRecord(value) || !Number.isSafeInteger(value.pid) || (value.pid as number) <= 0
    || typeof value.startedAtMs !== "number" || !Number.isFinite(value.startedAtMs)) {
    return undefined;
  }
  return { pid: value.pid as number, startedAtMs: value.startedAtMs };
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
