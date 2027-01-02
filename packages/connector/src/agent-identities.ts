import { chosenSwitchModel, harnessChildSchema, harnessEndTargetSchema, managedRouteSchema, type HarnessEndTarget, parseAgentSwitch, UplinkWireError, type AgentSwitch, type AgentSwitchReason, type ManagedRoute, type ModelPair } from "@cairn/contract/fleet";
import { isDeepStrictEqual } from "node:util";
import { mkdir, readFile } from "node:fs/promises";
import { readFileSync, renameSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

import { agentKindAcceptsEffort, isAgentEffortLevel, isAgentRole, isCodexSpeed, isResumeSessionId, isSafeLaneSkillName, paidKeyName, supportedAgentKindFor, type AgentEffortLevel, type AgentRole, type CodexSpeed } from "@cairn/contract";
import { retryWindowsFileReplace, type ReplacingCommitOptions } from "@cairn/contract/config-writer";
import { CAIRN_AGENT_ID_PATTERN } from "@cairn/contract/fleet";

import { acquireRosterKernelLock } from "./dispatch-roster-kernel-lock.ts";
import { githubRepositoryOwner } from "./github-git-relay.ts";
import { SYSTEM_DURABLE_WRITE_OPERATIONS, writeFileDurably } from "./durable-write.ts";
import { isKeptClaudeMode, type KeptClaudeMode } from "./claude-mode.ts";
import { sameGeminiConversation } from "./gemini-lock.ts";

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
  codexSpeed?: CodexSpeed;
  effort?: AgentEffortLevel;
  /** The person chose `/effort auto`: no effort flag, and no older or fallback effort comes back. */
  effortAuto?: boolean;
  permissionMode: "default" | "bypass";
  /** The start's role: null is a proven none, and an absent field is unknown. */
  agentRole?: AgentRole | null;
  /** The CAIRN_AGENT_KIND the session was started with; absent is unknown. */
  startedRole?: AgentRole;
  /** The paid key that this launch was started on. Absent is a launch on no key, or one that nobody saved. */
  paidKey?: string;
}>;

/** What the person changed inside a session. An absent value means no change; "auto" means no effort flag. */
export type SessionSettings = Readonly<{ model?: string; effort?: AgentEffortLevel | "auto"; codexSpeed?: CodexSpeed }>;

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
  /** The conversation a finished switch set to default: Cairn's own starts of it name the mode. */
  defaultModeSession?: string;
  codexProfileDigest?: string;
  githubRepo?: string;
  /** The current launch checked githubRepo; if absent, only the resume check reads it. */
  githubRepoVerified?: true;
  /** Skills hidden at this lane's start, kept across resumes even if machine settings change. */
  hiddenSkills?: readonly string[];
  /** The agent was running in this folder, and complete lists have not shown it gone since. */
  attached?: AttachedMark;
  /** The one open permission switch, or a closed one until it is dismissed. */
  switch?: SavedSwitch;
  harnessEnd?: SavedHarnessEnd;
}>;

export type SavedHarnessEnd = Readonly<{
  target: HarnessEndTarget;
  id: string;
  markedAtMs: number;
  phase: "prepared" | "pending" | "settled" | "ended";
  children: readonly (ProcessIdentity & { kind: string })[] | null;
}>;

function parseHarnessEnd(value: unknown): SavedHarnessEnd | undefined {
  if (!isRecord(value) || !isText(value.id) || !isTime(value.markedAtMs)) return undefined;
  const { phase } = value;
  const target = harnessEndTargetSchema.safeParse(value.target);
  const children = harnessChildSchema.array().nullable().safeParse(value.children);
  return target.success && children.success && (phase === "prepared" || phase === "pending" || phase === "settled" || phase === "ended")
    ? { target: target.data, id: value.id, markedAtMs: value.markedAtMs, phase, children: children.data } : undefined;
}

export function holdsHarnessRestart(record: AgentIdentityRecord, saved?: SavedSwitch): boolean {
  const target = record.harnessEnd?.target;
  if (target === undefined) return false;
  if (saved !== undefined) return saved.sessionId === target.sessionId && isDeepStrictEqual(saved.process, target.process);
  const reading = record.attached?.harnessEndRead;
  return providerTupleValue(record.tuple) === target.sessionId && record.lastBoundTerminalId === target.terminalId
    && (reading === undefined || reading.id !== record.harnessEnd?.id || isDeepStrictEqual(reading.process, target.process));
}

export async function updateHarnessEnd(path: string, id: string,
  change: (record: AgentIdentityRecord) => SavedHarnessEnd | null | undefined): Promise<boolean> {
  let updated = false;
  await mutateAgentIdentities(path, records => {
    const record = records.get(id);
    if (record === undefined) return false;
    const next = change({ ...record, cairnAgentId: id });
    if (next === undefined) return false;
    if (next === null && record.harnessEnd?.phase === "ended" && holdsHarnessRestart({ ...record, cairnAgentId: id })) {
      records.set(id, unmarkedRecord(without(record, "harnessEnd")));
    } else records.set(id, next === null ? without(record, "harnessEnd") : { ...record, harnessEnd: next });
    updated = true;
    return true;
  });
  return updated;
}

/** Where the agent is: it follows the list while the checked process lives there, and then stays. */
type SwitchHome = Readonly<{ paneId: string; terminalId: string; cwd: string; agentFolder?: string }>;

/**
 * What the row shows, and what this machine needs to end the agent and start it again.
 * Cancel is refused only while something can still take effect: a start in `starting`, or a sent end
 * of a `waiting` agent not yet proved gone. Whoever stops waiting for a start moves it to `stopped`.
 */
export type SavedSwitch = AgentSwitch & Readonly<{
  sessionId: string;
  home: SwitchHome;
  process: ProcessIdentity;
  /** Counts only until the checked process is proved gone. */
  deadlineAtMs: number;
  expectedRoute?: ManagedRoute;
  paidKey?: string;
  /** The role the start takes; null is none, absent leaves the record's own. */
  agentRole?: AgentRole | null;
  /** What Claude's records said before a restart for the role; absent where unread. Never bypass. */
  keptMode?: KeptClaudeMode;
  /** Reserved before sending End. Cancel waits while it can still take effect. */
  endSentAtMs?: number;
  /** A fresh reading after recovery found the original process alive. Keep the receipt for repeats. */
  endSettled?: true;
  goneAtMs?: number;
  /** A start line may have reached the pane. */
  written?: true;
  /** A person tapped Start: the next start may type without proof of a prompt. */
  byPerson?: true;
}>;

type AttachedMark = Readonly<{
  cwd: string;
  harnessEndRead?: Readonly<{ id: string; process: ProcessIdentity }>;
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
  /** The switch on the record this was judged on; the write does nothing where another stands. */
  judgedSwitch: string | null;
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

/** What a list says about an open switch: where its agent now is, or that its conversation was left. */
export type SwitchUpdate = Readonly<{
  cairnAgentId: string;
  /** The switch on the record this was judged on; the write does nothing where another stands. */
  judgedSwitch: string | null;
}> & (Readonly<{ switchHome: SwitchHome }> | Readonly<{ switchClosed: "conversation-changed" }>);

/** The paid key the record's conversation was last seen running on, read from its process; null is none. */
export type PaidSeenUpdate = Readonly<{ cairnAgentId: string; paidSeen: Readonly<{ tuple: ProviderTuple; key: string | null }> }>;

export type IdentityUpdate = IdentityHintUpdate | LaunchProcessUpdate | AttachmentUpdate | PaidSeenUpdate | SwitchUpdate;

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

export function providerTupleValue(tuple: ProviderTuple): string {
  if (tuple.kind !== "id" || supportedAgentKindFor(tuple.agent) !== "gemini") return tuple.value;
  const folded = tuple.value.toLowerCase();
  return isResumeSessionId(folded) ? folded : tuple.value;
}

export function sameProviderTuple(left: ProviderTuple, right: ProviderTuple): boolean {
  return left.agent === right.agent
    && left.source === right.source
    && left.kind === right.kind
    && providerTupleValue(left) === providerTupleValue(right);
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
      const refreshed = refreshRegisteredRecord(record, candidate, observedLaunchId, observedPid);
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

function refreshRegisteredRecord(
  record: StoredRecord,
  candidate: AgentIdentityRecord,
  observedLaunchId: string | undefined,
  observedPid: number | undefined,
): StoredRecord {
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
  return replaceLaunchFields(record, {
    ...launch, launchSettings: { ...carriedSettings(record.launchSettings, sameLaunch),
      ...candidate.launchSettings },
    ...(candidate.hiddenSkills === undefined && record.hiddenSkills !== undefined ? { hiddenSkills: record.hiddenSkills } : {}),
    ...(sameLaunch ? { launchId: observedLaunchId, launchProcess,
      ...(record.launchedAtMs === undefined ? {} : { launchedAtMs: record.launchedAtMs }) } : {}),
    ...(sameLaunch && record.githubRepoVerified ? { githubRepoVerified: true as const } : {}),
  });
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
  hiddenSkills?: readonly string[];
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

const LAUNCH_FIELD_NAMES = ["herdrSession", "launchPaneId", "launchTerminalId", "launchId", "launchProcess", "launchedAtMs", "permissionMode", "launchSettings", "githubRepoVerified", "hiddenSkills"] as const;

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
    ...(record.hiddenSkills?.length ? { hiddenSkills: record.hiddenSkills } : {}),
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

/** The mark for the new tuple, written with it: the process can be gone before the next list. With nothing known it stays. */
function heldSessionMark(current: StoredRecord, update: SessionRotation): Partial<Pick<StoredRecord, "attached">> {
  if ((current.agentKind !== "gemini" && current.agentKind !== "muse") || current.attached === undefined) return {};
  const held = update.heldNow?.();
  if (typeof held !== "string") return {};
  const attached = { ...current.attached };
  delete (attached as { otherSession?: true }).otherSession;
  return { attached: sameGeminiConversation(held, update.tuple.value) ? attached : { ...attached, otherSession: true } };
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
        || standingSwitch(current) !== update.judgedSwitch
        || current.launchProcess?.pid !== update.launchProcess.pid
        || current.launchProcess.startedAtMs !== update.launchProcess.startedAtMs
        || [...records.values()].some((other) => sameProviderTuple(other.tuple, update.tuple))) {
        continue;
      }
      records.set(update.cairnAgentId, { ...current, tuple: { ...update.tuple, value: providerTupleValue(update.tuple) }, ...changedSettings(current, update.changed),
        ...switchLeftBehind(current), ...heldSessionMark(current, update) });
      changed = true;
    }
    return changed;
  });
}

/**
 * Applies updates and decisions in order, in one write, each decision on the records as the entries before it left
 * them. A record that has gone is skipped, an unreadable store throws, and nothing is written when no entry changes a record.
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
  });
}

export type SaveSwitchOutcome =
  | Readonly<{ kind: "saved"; switch: SavedSwitch }>
  | Readonly<{ kind: "another-open" }>
  | Readonly<{ kind: "session-held-twice" }>
  | Readonly<{ kind: "conversation-changed" }>
  | Readonly<{ kind: "store-unreadable"; reason: string }>;

export type CancelSwitchOutcome =
  | Readonly<{ kind: "kept"; switch: SavedSwitch }>
  | Readonly<{ kind: "cancelled"; switch: SavedSwitch }>
  | Readonly<{ kind: "in-effect" }>
  | Readonly<{ kind: "not-found" }>
  | Readonly<{ kind: "store-unreadable"; reason: string }>;

export type SaveSwitchChecks = Readonly<{
  /** The caller read a record of this conversation, so one that is gone now is not replaced by a second. */
  hadRecord?: boolean;
  /** Throws where the caller no longer waits for the answer; asked last before the write. */
  assertWanted?: () => void;
}>;

/** `candidate` carries the switch, and becomes the record of a conversation that had none. */
export async function saveAgentSwitch(path: string, candidate: AgentIdentityRecord & Readonly<{ switch: SavedSwitch }>,
  { hadRecord = false, assertWanted = () => undefined }: SaveSwitchChecks = {}): Promise<SaveSwitchOutcome> {
  let outcome: SaveSwitchOutcome = { kind: "saved", switch: candidate.switch };
  await mutateAgentIdentities(path, (records) => {
    const found = saveTarget(records, candidate, hadRecord);
    if ("kind" in found) {
      outcome = found;
      return false;
    }
    const [id, owner] = found;
    const { lastName, lastBoundTerminalId, lastBoundPaneId, launchSettings, permissionMode } = candidate;
    assertWanted();
    records.set(id, { ...owner, switch: candidate.switch,
      ...(lastName === undefined ? {} : { lastName }),
      ...(lastBoundTerminalId === undefined ? {} : { lastBoundTerminalId }),
      ...(lastBoundPaneId === undefined ? {} : { lastBoundPaneId }),
      ...(owner.launchSettings !== undefined || launchSettings === undefined ? {}
        : { launchSettings, ...(permissionMode === undefined ? {} : { permissionMode }) }) });
    return true;
  }, (reason) => {
    outcome = { kind: "store-unreadable", reason };
  });
  return outcome;
}

/** The record the switch goes on, or why it goes on none. */
function saveTarget(records: ReadonlyMap<string, StoredRecord>, candidate: AgentIdentityRecord & Readonly<{ switch: SavedSwitch }>,
  hadRecord: boolean): SaveSwitchOutcome | readonly [string, StoredRecord] {
  const same = [...records.values()].find((record) => record.switch?.id === candidate.switch.id);
  if (same?.switch !== undefined) return { kind: "saved", switch: same.switch };
  // The start after the end would be refused over another switch's pane, so this one is not saved.
  const { herdrSession, switch: { home } } = candidate;
  if ([...records.values()].some((record) => record.herdrSession === herdrSession && record.switch !== undefined
    && switchOpen(record.switch) && record.switch.home.paneId === home.paneId)) return { kind: "another-open" };
  const owners = [...records].filter(([, record]) => sameProviderTuple(record.tuple, candidate.tuple));
  if (owners.length > 1) return { kind: "session-held-twice" };
  const [owner] = owners;
  if (owner === undefined) return hadRecord ? { kind: "conversation-changed" } : [candidate.cairnAgentId, storedOf(candidate)];
  const end = owner[1].harnessEnd;
  return (owner[1].switch !== undefined && owner[1].switch.state !== "closed")
    || (end !== undefined && end.phase !== "ended" && end.target.sessionId === candidate.switch.sessionId)
    || holdsHarnessRestart({ ...owner[1], cairnAgentId: owner[0] }, candidate.switch) ? { kind: "another-open" } : owner;
}

/** Not yet over: a stopped one still holds its pane and conversation until a person decides. */
export function switchOpen(saved: SavedSwitch): boolean {
  return saved.state === "waiting" || saved.state === "starting" || saved.state === "stopped";
}

/** True only for a person's permission switch, never a role, speed or model restart. */
export function isPermissionSwitch(saved: Pick<SavedSwitch, "forRole" | "codexSpeed" | "launch">): boolean {
  return saved.forRole !== true && saved.codexSpeed === undefined && saved.launch === undefined;
}

/** From a sent end until the switch has stopped, the switch cannot be taken back. */
export function switchInEffect(saved: SavedSwitch): boolean {
  if (saved.state !== "waiting") return saved.state === "starting";
  // With its process gone the switch is all that starts the agent again.
  return saved.goneAtMs !== undefined || (saved.endSentAtMs !== undefined && saved.endSettled !== true);
}

/** A closed switch is dismissed, an open one closed. `unmark` also removes the restore mark, for a missing agent. */
export async function cancelAgentSwitch(path: string, switchId: string,
  assertWanted: () => void = () => undefined, unmark = false, keepClosed = false,
  processGone: (target: ProcessIdentity) => Promise<boolean> = () => Promise.resolve(false)): Promise<CancelSwitchOutcome> {
  let outcome: CancelSwitchOutcome = { kind: "not-found" };
  const stored = await readAgentIdentities(path);
  const standing = stored.kind === "ok" ? stored.records.find((record) => record.switch?.id === switchId)?.switch : undefined;
  // Looked at last before the write: a switch whose process is gone is all that starts the agent again.
  if (standing?.state === "waiting" && standing.goneAtMs === undefined && await processGone(standing.process)) return { kind: "in-effect" };
  await mutateAgentIdentities(path, (records) => {
    const found = [...records].find(([, record]) => record.switch?.id === switchId);
    const saved = found?.[1].switch;
    if (found === undefined || saved === undefined) return false;
    const [id, record] = found;
    // The host takes away only a waiting one: a closed row says why, and a stopped one's Start is the person's.
    if (keepClosed && (saved.state === "closed" || saved.state === "stopped")) {
      outcome = { kind: "kept", switch: saved };
      return false;
    }
    if (switchInEffect(saved)) {
      outcome = { kind: "in-effect" };
      return false;
    }
    const next = { ...(unmark ? unmarkedRecord(record) : record) };
    if (saved.state === "closed") delete (next as { switch?: SavedSwitch }).switch;
    else next.switch = closedSwitch(saved, "cancelled");
    assertWanted();
    outcome = { kind: "cancelled", switch: next.switch ?? saved };
    records.set(id, next);
    return true;
  }, (reason) => {
    outcome = { kind: "store-unreadable", reason };
  });
  return outcome;
}

function closedSwitch(saved: SavedSwitch, reason: AgentSwitchReason): SavedSwitch {
  return { ...saved, state: "closed", reason };
}

/** An open switch ends with the conversation it was asked for, until its process is proved gone. */
function switchLeftBehind(record: StoredRecord): Pick<StoredRecord, "switch"> {
  const saved = record.switch;
  if (saved === undefined || saved.state === "closed") return {};
  if (saved.goneAtMs === undefined) return { switch: closedSwitch(saved, "conversation-changed") };
  // With its process gone it can still be started by hand from the row, so it only stops.
  return saved.state === "waiting" ? { switch: { ...saved, state: "stopped", reason: "conversation-changed" } } : {};
}

/** What a row may show: nothing the machine needs for itself. */
export function shownSwitch({ id, permissionMode, state: saved, goneAtMs, reason, detail, launch, forRole, codexSpeed }: SavedSwitch): AgentSwitch {
  // A row offers Cancel while it says "waiting", which ends with the process.
  const state = saved === "waiting" && goneAtMs !== undefined ? "starting" : saved;
  return { id, permissionMode, state, ...(reason === undefined ? {} : { reason }), ...(detail === undefined ? {} : { detail }),
    ...(launch === undefined ? {} : { launch }), ...(forRole === undefined ? {} : { forRole }),
    ...(codexSpeed === undefined ? {} : { codexSpeed }) };
}

/** Changes one switch under the store's lock; an undefined result leaves it as it is. */
export async function updateAgentSwitch(path: string, switchId: string, change: (saved: SavedSwitch) => SavedSwitch | undefined): Promise<void> {
  await mutateAgentIdentities(path, (records) => {
    const found = [...records].find(([, record]) => record.switch?.id === switchId);
    const next = found?.[1].switch === undefined ? undefined : change(found[1].switch);
    if (found === undefined || next === undefined) return false;
    records.set(found[0], { ...found[1], switch: next });
    return true;
  });
}

/** A copy without these fields. */
export function without<T extends object, K extends keyof T>(value: T, ...keys: readonly K[]): Omit<T, K> {
  const copy = { ...value };
  for (const key of keys) delete copy[key];
  return copy;
}

/** Where the switched agent was found running. */
export type SwitchedLaunch = Readonly<{ paneId: string; terminalId: string; process: ProcessIdentity; modelPair?: ModelPair }>;

/** A confirmed model switch's pair replaces the record's, effort and all. */
function switchedSettings(settings: SavedLaunchSettings | undefined, pair: ModelPair | undefined) {
  if (pair === undefined) return settings;
  const { model, effort } = pair;
  return { ...(settings === undefined ? {} : without(settings, "model", "effort", "effortAuto")), model,
    ...(effort === null ? {} : { effort }) };
}

/** The switch is done: it goes, and the record says the mode and model the agent now runs, in one write. */
export async function completeAgentSwitch(path: string, switchId: string, launched: SwitchedLaunch): Promise<void> {
  await mutateAgentIdentities(path, (records) => {
    const found = [...records].find(([, record]) => record.switch?.id === switchId);
    if (found?.[1].switch === undefined) return false;
    const { permissionMode, launch, codexSpeed } = found[1].switch;
    if (!isDeepStrictEqual(launch === undefined ? undefined : chosenSwitchModel(launch), launched.modelPair)) {
      throw new Error("Saved switch model changed");
    }
    const record = without(found[1], "switch", "permissionMode", "defaultModeSession");
    // Only Claude takes its default mode by name, so only its record says that it was chosen.
    const named = record.agentKind === "claude" ? defaultChoice(found[1], found[1].switch) : {};
    const chosen = permissionMode === "bypass" ? { permissionMode } : named;
    // The Bypass mark follows the launch's process, which a start the sweep only found has not written.
    const { paneId: launchPaneId, terminalId: launchTerminalId, process: launchProcess } = launched;
    // A record that has moved on keeps its own conversation's mode.
    records.set(found[0], found[1].tuple.value !== found[1].switch.sessionId ? without(found[1], "switch")
      : { ...record, launchSettings: { ...switchedSettings(record.launchSettings, launched.modelPair), permissionMode,
        ...(codexSpeed === undefined ? {} : { codexSpeed }) }, ...chosen, launchPaneId, launchTerminalId, launchProcess });
    return true;
  });
}

/** A restart for the role chooses no mode: it leaves a chosen default as it was, unless default is what ran. */
function defaultChoice({ defaultModeSession }: StoredRecord, { forRole, keptMode, sessionId }: SavedSwitch): Pick<AgentIdentityRecord, "defaultModeSession"> {
  if (forRole !== true || keptMode === "default") return { defaultModeSession: sessionId };
  return defaultModeSession === undefined ? {} : { defaultModeSession };
}

/** The switch a judgement of this record is about; null is a record with none. */
export function standingSwitch({ switch: saved }: Readonly<{ switch?: SavedSwitch }>): string | null {
  return saved?.id ?? null;
}

/** Undefined where the record has nothing left to change. */
function switchUpdated(current: StoredRecord, update: SwitchUpdate): StoredRecord | undefined {
  if (standingSwitch(current) !== update.judgedSwitch) return undefined;
  if ("switchHome" in update) {
    return current.switch === undefined ? undefined : { ...current, switch: { ...current.switch, home: { ...update.switchHome } } };
  }
  const closed = switchLeftBehind(current);
  return closed.switch === undefined ? undefined : { ...current, ...closed };
}

function seenOn(record: StoredRecord, { tuple, key }: PaidSeenUpdate["paidSeen"]): StoredRecord | undefined {
  const { launchSettings } = record;
  if (launchSettings === undefined || !sameProviderTuple(record.tuple, tuple) || (launchSettings.paidKey ?? null) === key) return undefined;
  const { paidKey, ...settings } = launchSettings;
  void paidKey;
  return { ...record, launchSettings: { ...(settings as SavedLaunchSettings), ...(key === null ? {} : { paidKey: key }) } };
}

function unmarkedRecord(record: StoredRecord): StoredRecord {
  const unmarked = { ...record };
  delete (unmarked as { attached?: AttachedMark }).attached;
  // The agent left, so its paid key ends with it: what opens the conversation next is another run.
  const { paidKey, ...settings } = record.launchSettings ?? {};
  return paidKey === undefined ? unmarked : { ...unmarked, launchSettings: settings as SavedLaunchSettings };
}

/** A launch process is written once, and not to a record that was relaunched since it was read. */
function updatedRecord(current: StoredRecord, update: IdentityUpdate): StoredRecord | undefined {
  if ("switchHome" in update || "switchClosed" in update) return switchUpdated(current, update);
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
    return unmarkedRecord(current);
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
  // A caller that answers with an outcome of its own says so; for every other, nothing was written is an error.
  onUnreadable: (reason: string) => void = (reason) => { throw new Error(`Identity store is unreadable (${reason}).`); },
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

type FileIdentity = Readonly<{ inode: bigint; size: bigint; mtimeNs: bigint }>;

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
      const stats = statSync(this.#path, { bigint: true });
      identity = { inode: stats.ino, size: stats.size, mtimeNs: stats.mtimeNs };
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
  return left.inode === right.inode && left.size === right.size && left.mtimeNs === right.mtimeNs;
}

function storedOf(record: AgentIdentityRecord): StoredRecord {
  return Object.fromEntries(
    Object.entries(record).filter(([key, value]) =>
      key !== "cairnAgentId" && !(key === "hiddenSkills" && Array.isArray(value) && value.length === 0)),
  ) as StoredRecord;
}

// A paid key and a started role are the launch's own: another launch of this conversation does not take them over.
function carriedSettings(saved: SavedLaunchSettings | undefined, sameLaunch: boolean): Partial<SavedLaunchSettings> {
  const { paidKey, startedRole, ...earlier } = saved ?? {};
  return sameLaunch ? { ...earlier, ...(paidKey === undefined ? {} : { paidKey }), ...(startedRole === undefined ? {} : { startedRole }) } : earlier;
}

export function parseSavedLaunchSettings(value: unknown, kind: string): SavedLaunchSettings | undefined {
  if (!isRecord(value) || (value.permissionMode !== "default" && value.permissionMode !== "bypass")) return undefined;
  const { model, effort, paidKey, codexSpeed } = value;
  if (codexSpeed !== undefined && (kind !== "codex" || !isCodexSpeed(codexSpeed))) return undefined;
  if (model !== undefined && !isText(model)) return undefined;
  if (paidKey !== undefined && !paidKeyName.safeParse(paidKey).success) return undefined;
  if (effort !== undefined && (typeof effort !== "string" || (!isAgentEffortLevel(effort) || !agentKindAcceptsEffort(kind, effort)))) return undefined;
  const role = parseSavedRole(value);
  if (role === undefined) return undefined;
  return {
    permissionMode: value.permissionMode,
    ...(model === undefined ? {} : { model }),
    ...(codexSpeed === undefined ? {} : { codexSpeed }),
    ...(effort === undefined ? {} : { effort }),
    ...(value.effortAuto === true && effort === undefined ? { effortAuto: true } : {}),
    ...(paidKey === undefined ? {} : { paidKey: paidKey as string }),
    ...(isAgentRole(value.startedRole) ? { startedRole: value.startedRole } : {}),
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

function savedSessionFields(value: Record<string, unknown>, agent: string): Pick<AgentIdentityRecord, "codexProfileDigest" | "githubRepo" | "defaultModeSession"> | undefined {
  const { codexProfileDigest, githubRepo, defaultModeSession } = value;
  if (codexProfileDigest !== undefined && (agent !== "codex" || typeof codexProfileDigest !== "string"
    || !/^[a-f0-9]{64}$/u.test(codexProfileDigest))) return undefined;
  if (githubRepo !== undefined && (typeof githubRepo !== "string" || githubRepo !== githubRepo.trim()
    || githubRepositoryOwner(githubRepo) === undefined)) return undefined;
  return {
    ...(codexProfileDigest === undefined ? {} : { codexProfileDigest }),
    ...(githubRepo === undefined ? {} : { githubRepo }),
    ...(isText(defaultModeSession) ? { defaultModeSession } : {}),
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
  const hintFields = storedHintFields(value);
  if (hintFields === undefined) return undefined;
  if (value.permissionMode !== undefined && value.permissionMode !== "bypass") {
    return undefined;
  }
  const sessionFields = savedSessionFields(value, tuple.agent);
  if (sessionFields === undefined) return undefined;
  const hiddenSkillsField = storedHiddenSkillsField(value.hiddenSkills);
  if (hiddenSkillsField === undefined) return undefined;
  const launchProcess = value.launchProcess === undefined ? undefined : parseProcessIdentity(value.launchProcess);
  if (value.launchProcess !== undefined && launchProcess === undefined) {
    return undefined;
  }
  const harnessEnd = parseHarnessEnd(value.harnessEnd);
  if (value.harnessEnd !== undefined && harnessEnd === undefined) return undefined;
  const saved = storedSwitch(value.switch);
  if (saved === undefined) return undefined;
  return {
    cairnAgentId,
    herdrSession: value.herdrSession,
    agentKind: value.agentKind,
    tuple: { agent: tuple.agent, source: tuple.source, kind: tuple.kind, value: tuple.value },
    ...hintFields,
    ...storedLaunchSettings(value, value.agentKind),
    ...(launchProcess === undefined ? {} : { launchProcess }),
    ...storedLaunchedAt(value),
    ...(value.permissionMode === undefined ? {} : { permissionMode: "bypass" as const }),
    ...sessionFields,
    ...(value.githubRepoVerified === true ? { githubRepoVerified: true as const } : {}),
    ...hiddenSkillsField,
    ...storedAttached(value),
    ...(harnessEnd === undefined ? {} : { harnessEnd }),
    ...saved,
  };
}

const HINT_FIELDS = ["launchPaneId", "lastBoundTerminalId", "lastBoundPaneId", "lastName", "launchTerminalId", "launchId"] as const;

function storedHintFields(value: Record<string, unknown>): Pick<
  AgentIdentityRecord,
  "launchPaneId" | "lastBoundTerminalId" | "lastBoundPaneId" | "lastName" | "launchTerminalId" | "launchId"
> | undefined {
  const result: Partial<Record<(typeof HINT_FIELDS)[number], string>> = {};
  for (const hint of HINT_FIELDS) {
    const field = value[hint];
    if (field === undefined) continue;
    if (!isText(field)) return undefined;
    result[hint] = field;
  }
  return result;
}

function storedHiddenSkillsField(value: unknown): Readonly<{ hiddenSkills?: readonly string[] }> | undefined {
  if (value === undefined) return {};
  if (!Array.isArray(value) || !value.every(isSafeLaneSkillName)) return undefined;
  return value.length === 0 ? {} : { hiddenSkills: value };
}

/** Never dropped alone: a lost switch would leave its agent away with nothing said. */
function storedSwitch(value: unknown): Pick<AgentIdentityRecord, "switch"> | undefined {
  if (value === undefined) return {};
  if (!isRecord(value)) return undefined;
  const process = parseProcessIdentity(value.process);
  const route = value.expectedRoute === undefined ? undefined : managedRouteSchema.safeParse(value.expectedRoute);
  const { sessionId, deadlineAtMs, paidKey, endSentAtMs, goneAtMs } = value;
  const home = storedHome(value.home);
  if (process === undefined || route?.success === false || !isText(sessionId) || home === undefined || !isTime(deadlineAtMs)
    || (paidKey !== undefined && !isText(paidKey)) || (endSentAtMs !== undefined && !isTime(endSentAtMs))
    || (goneAtMs !== undefined && !isTime(goneAtMs))) return undefined;
  const role = storedSwitchRole(value);
  if (role === undefined) return undefined;
  let shown: AgentSwitch;
  try { shown = parseAgentSwitch(value); }
  catch (error: unknown) {
    if (error instanceof UplinkWireError) return undefined;
    throw error;
  }
  return { switch: {
    ...shown, sessionId, home, process, deadlineAtMs,
    ...(route === undefined ? {} : { expectedRoute: route.data }),
    ...(paidKey === undefined ? {} : { paidKey }),
    ...role,
    ...(endSentAtMs === undefined ? {} : { endSentAtMs }),
    ...(value.endSettled === true && endSentAtMs !== undefined ? { endSettled: true as const } : {}),
    ...(goneAtMs === undefined ? {} : { goneAtMs }),
    ...(value.written === true ? { written: true as const } : {}),
    ...(value.byPerson === true ? { byPerson: true as const } : {}),
  } };
}

/** Undefined where either field is malformed. */
function storedSwitchRole({ agentRole, keptMode }: Record<string, unknown>): Pick<SavedSwitch, "agentRole" | "keptMode"> | undefined {
  if (agentRole !== undefined && agentRole !== null && !isAgentRole(agentRole)) return undefined;
  if (keptMode !== undefined && !isKeptClaudeMode(keptMode)) return undefined;
  return { ...(agentRole === undefined ? {} : { agentRole }), ...(keptMode === undefined ? {} : { keptMode }) };
}

function storedHome(value: unknown): SwitchHome | undefined {
  if (!isRecord(value)) return undefined;
  const { paneId, terminalId, cwd, agentFolder } = value;
  if (!isText(paneId) || !isText(terminalId) || !isText(cwd) || (agentFolder !== undefined && !isText(agentFolder))) return undefined;
  return { paneId, terminalId, cwd, ...(agentFolder === undefined ? {} : { agentFolder }) };
}

function isTime(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** A malformed time is dropped alone: the whole session is then read. */
function storedLaunchedAt({ launchedAtMs }: Record<string, unknown>): Pick<AgentIdentityRecord, "launchedAtMs"> {
  return typeof launchedAtMs === "number" && Number.isFinite(launchedAtMs) ? { launchedAtMs } : {};
}

/** A malformed mark is dropped alone; the next complete list writes it again. */
function storedAttached(value: Record<string, unknown>): Pick<AgentIdentityRecord, "attached"> {
  const { attached } = value;
  if (!isRecord(attached) || !isText(attached.cwd)) return {};
  const reading = isRecord(attached.harnessEndRead) ? attached.harnessEndRead : undefined;
  const process = parseProcessIdentity(reading?.process);
  return { attached: {
    cwd: attached.cwd,
    ...(process === undefined || !isText(reading?.id) ? {} : { harnessEndRead: { id: reading.id, process } }),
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
