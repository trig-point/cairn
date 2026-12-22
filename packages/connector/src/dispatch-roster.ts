import { readFileSync, statSync, watch, type FSWatcher } from "node:fs";
import { basename, dirname } from "node:path";
import { CAIRN_AGENT_ID_PATTERN, type AgentRole, type RawAgentSnapshot, type RawFeedEvent } from "@cairn/contract/fleet";

const ROSTER_UNAVAILABLE_MESSAGE = "dispatch roster unavailable; no parent links are active";

export type DispatchRosterEntry = Readonly<{
  parentName: string;
  pane?: string;
  parentLabel?: string;
  parentNode?: string;
  cairnAgentId?: string;
  /** The parent's Cairn agent ID; the feed resolves it before the name, so a rename keeps the link. */
  parentAgentId?: string;
}>;

export type DispatchRosterEntries = ReadonlyMap<string, DispatchRosterEntry>;

export type DispatchRosterReaderOptions = Readonly<{
  path: string;
  /** This connector's own node, which determines whether a qualified parent is local. */
  nodeId: string;
  onDiagnostic?: (message: string, error?: unknown) => void;
}>;

type RosterFileIdentity = Readonly<{
  inode: number;
  size: number;
  mtimeMs: number;
}>;

export function parseDispatchRoster(
  fileContents: string,
  onInvalidEntry: (message: string, error: unknown, agentName: string) => void = () => undefined,
): DispatchRosterEntries {
  const parsedValue: unknown = JSON.parse(fileContents);
  if (!isRecord(parsedValue)
    || parsedValue.version !== 2
    || !isRecord(parsedValue.agents)) {
    throw new Error("dispatch roster must contain version 2 and an agents object");
  }

  const entries = new Map<string, DispatchRosterEntry>();
  for (const [agentName, entryValue] of Object.entries(parsedValue.agents)) {
    const entry = parseRosterEntry(agentName, entryValue, (message, error) => { onInvalidEntry(message, error, agentName); });
    if (entry !== undefined) {
      entries.set(agentName, entry);
    }
  }
  return entries;
}

function parseRosterEntry(
  agentName: string,
  entryValue: unknown,
  onInvalidEntry: (message: string, error: unknown) => void,
): DispatchRosterEntry | undefined {
  const parentName = isRecord(entryValue) ? entryValue.parentName : undefined;
  const invalidReason = !isRecord(entryValue) || typeof parentName !== "string" || parentName.trim() === ""
    ? "entry must name a non-empty parentName"
    : entryValue.pane !== undefined
      && (typeof entryValue.pane !== "string" || entryValue.pane.trim() === "")
      ? "entry has an invalid pane"
      : entryValue.parentLabel !== undefined
        && (typeof entryValue.parentLabel !== "string" || entryValue.parentLabel.trim() === "")
        ? "entry has an invalid parentLabel"
        : entryValue.parentNode !== undefined
          && (typeof entryValue.parentNode !== "string" || entryValue.parentNode.trim() === "")
          ? "entry has an invalid parentNode"
          : invalidAgentIdReason(entryValue);
  if (invalidReason !== undefined || !isRecord(entryValue) || typeof parentName !== "string") {
    onInvalidEntry(
      `dispatch roster entry "${agentName}" ignored`,
      new Error(invalidReason ?? "entry must name a non-empty parentName"),
    );
    return undefined;
  }
  return {
    parentName,
    ...(entryValue.pane === undefined ? {} : { pane: entryValue.pane as string }),
    ...(entryValue.parentLabel === undefined
      ? {}
      : { parentLabel: entryValue.parentLabel as string }),
    ...(entryValue.parentNode === undefined
      ? {}
      : { parentNode: entryValue.parentNode as string }),
    ...agentIdFields(entryValue),
  };
}

function invalidAgentIdReason(entryValue: Readonly<Record<string, unknown>>): string | undefined {
  if (!isOptionalCairnAgentId(entryValue.cairnAgentId)) {
    return "entry has an invalid cairnAgentId";
  }
  return isOptionalCairnAgentId(entryValue.parentAgentId) ? undefined : "entry has an invalid parentAgentId";
}

function agentIdFields(entryValue: Readonly<Record<string, unknown>>): Pick<DispatchRosterEntry, "cairnAgentId" | "parentAgentId"> {
  return {
    ...(typeof entryValue.cairnAgentId === "string" ? { cairnAgentId: entryValue.cairnAgentId } : {}),
    ...(typeof entryValue.parentAgentId === "string" ? { parentAgentId: entryValue.parentAgentId } : {}),
  };
}

function isOptionalCairnAgentId(value: unknown): boolean {
  return value === undefined || typeof value === "string" && CAIRN_AGENT_ID_PATTERN.test(value);
}

export function mergeDispatchRoster(
  event: RawFeedEvent,
  entries: DispatchRosterEntries,
  nodeId: string,
  onDiagnostic: (message: string) => void = () => undefined,
): RawFeedEvent {
  if (event.event !== "agent.list") {
    return event;
  }
  const live: LiveAgents = {
    terminalIdByName: uniqueLiveTerminalIds(event.agents, onDiagnostic),
    byCairnAgentId: boundAgents(event.agents),
    names: new Set(event.agents.flatMap((agent) => typeof agent.name === "string" ? [agent.name] : [])),
  };
  return {
    event: "agent.list",
    agents: event.agents.map((snapshot) => mergeSnapshot(
      snapshot,
      entries,
      nodeId,
      live,
      onDiagnostic,
    )),
  };
}

export function roleForAgentName(agentName: string): AgentRole {
  return /(?:^|[-_])orch(?:$|[-_])/u.test(agentName.toLowerCase()) ? "orchestrator" : "lane";
}

type LiveAgents = Readonly<{
  terminalIdByName: ReadonlyMap<string, string>;
  byCairnAgentId: ReadonlyMap<string, RawAgentSnapshot>;
  /** Every distinct name in the complete listing, so a name's absence is provable. */
  names: ReadonlySet<string>;
}>;

/** The binder stamps an ID on at most one agent in a list, and only a bound one carries it. */
function boundAgents(snapshots: readonly RawAgentSnapshot[]): ReadonlyMap<string, RawAgentSnapshot> {
  const bound = new Map<string, RawAgentSnapshot>();
  for (const snapshot of snapshots) {
    if (typeof snapshot.cairn_agent_id === "string" && snapshot.cairn_agent_id_status === "bound") {
      bound.set(snapshot.cairn_agent_id, snapshot);
    }
  }
  return bound;
}

function uniqueLiveTerminalIds(
  snapshots: readonly RawAgentSnapshot[],
  onDiagnostic: (message: string) => void,
): ReadonlyMap<string, string> {
  const liveTerminalIdByName = new Map<string, string>();
  const duplicateNames = new Set<string>();
  for (const snapshot of snapshots) {
    if (
      snapshot.name === undefined
      || snapshot.name === null
      || snapshot.name.trim().length === 0
      || duplicateNames.has(snapshot.name)
    ) {
      continue;
    }
    if (liveTerminalIdByName.has(snapshot.name)) {
      liveTerminalIdByName.delete(snapshot.name);
      duplicateNames.add(snapshot.name);
      onDiagnostic(`duplicate live agent name "${snapshot.name}"; parent remains unresolved`);
      continue;
    }
    liveTerminalIdByName.set(snapshot.name, snapshot.terminal_id);
  }
  return liveTerminalIdByName;
}

function mergeSnapshot(
  snapshot: RawAgentSnapshot,
  entries: DispatchRosterEntries,
  nodeId: string,
  live: LiveAgents,
  onDiagnostic: (message: string) => void,
): RawAgentSnapshot {
  if (snapshot.name === undefined || snapshot.name === null || snapshot.name.trim().length === 0) {
    return withRosterName(snapshot, entries);
  }
  const role = snapshot.role ?? roleForAgentName(snapshot.name);
  if (snapshot.parent_agent_id !== undefined && snapshot.parent_agent_id !== null) {
    return { ...snapshot, role };
  }
  const rosterEntry = entries.get(snapshot.name);
  if (rosterEntry === undefined
    || (rosterEntry.pane !== undefined && rosterEntry.pane !== snapshot.pane_id)) {
    return { ...snapshot, role };
  }
  return {
    ...snapshot,
    role,
    ...parentFields(snapshot.name, rosterEntry, nodeId, live, onDiagnostic),
    ...(rosterEntry.parentLabel === undefined ? {} : { parent_label: rosterEntry.parentLabel }),
  };
}

function withRosterName(snapshot: RawAgentSnapshot, entries: DispatchRosterEntries): RawAgentSnapshot {
  if (snapshot.restored_name !== undefined || snapshot.cairn_agent_id_status !== "bound" || !snapshot.cairn_agent_id) {
    return snapshot;
  }
  let restoredName: string | undefined;
  for (const [name, entry] of entries) {
    if (entry.pane !== snapshot.pane_id || entry.cairnAgentId !== snapshot.cairn_agent_id || !name.trim()) {
      continue;
    }
    if (restoredName !== undefined) {
      return snapshot;
    }
    restoredName = name;
  }
  return restoredName === undefined ? snapshot : { ...snapshot, restored_name: restoredName };
}

/**
 * An unbound recorded local parent ID falls back to a namesake bound to no ID; with no namesake, or
 * one bound to another ID, the lane is orphaned under the recorded ID (CAI-2036).
 */
function parentFields(
  agentName: string,
  rosterEntry: DispatchRosterEntry,
  nodeId: string,
  live: LiveAgents,
  onDiagnostic: (message: string) => void,
): Pick<RawAgentSnapshot, "parent_agent_id" | "parent_node" | "parent_name" | "parent_label"> {
  const parentName = rosterEntry.parentName;
  const isLocal = rosterEntry.parentNode === undefined || rosterEntry.parentNode === nodeId;
  const boundParent = isLocal && rosterEntry.parentAgentId !== undefined
    ? live.byCairnAgentId.get(rosterEntry.parentAgentId)
    : undefined;
  if (boundParent !== undefined) {
    return {
      parent_agent_id: boundParent.terminal_id,
      ...(rosterEntry.parentNode === undefined ? {} : { parent_node: rosterEntry.parentNode }),
      parent_name: typeof boundParent.name === "string" && boundParent.name.length > 0 ? boundParent.name : parentName,
    };
  }
  const localTerminalId = isLocal ? live.terminalIdByName.get(parentName) : undefined;
  const namesakeIsAnotherAgent = localTerminalId !== undefined && isBoundToAnotherId(localTerminalId, live);
  if (isLocal && rosterEntry.parentAgentId !== undefined && (namesakeIsAnotherAgent || !live.names.has(parentName))) {
    return orphanedParentFields(agentName, rosterEntry.parentAgentId, parentName, rosterEntry.parentLabel, onDiagnostic);
  }
  const parentAgentId = localTerminalId
    ?? unresolvedParentId(agentName, parentName, rosterEntry.parentNode, nodeId, onDiagnostic);
  return {
    parent_agent_id: parentAgentId,
    ...(rosterEntry.parentNode === undefined ? {} : { parent_node: rosterEntry.parentNode }),
    parent_name: parentName,
  };
}

/** A namesake bound to some other Cairn ID is proven to be a different agent (CAI-2036). */
function isBoundToAnotherId(terminalId: string, live: LiveAgents): boolean {
  return [...live.byCairnAgentId.values()].some((bound) => bound.terminal_id === terminalId);
}

/**
 * The recorded parent is gone. The ID goes out with no parent name, so the sidecar's mapping makes
 * an id reference no namesake can answer, and the label carries the name the lane was started under.
 */
function orphanedParentFields(
  agentName: string,
  parentAgentId: string,
  parentName: string,
  parentLabel: string | undefined,
  onDiagnostic: (message: string) => void,
): Pick<RawAgentSnapshot, "parent_agent_id" | "parent_label"> {
  onDiagnostic(`dispatch roster parent "${parentName}" (${parentAgentId}) for "${agentName}" is not live; the lane is orphaned`);
  return { parent_agent_id: parentAgentId, parent_label: parentLabel ?? parentName };
}

function unresolvedParentId(
  agentName: string,
  parentName: string,
  parentNode: string | undefined,
  nodeId: string,
  onDiagnostic: (message: string) => void,
): string {
  if (parentNode === undefined || parentNode === nodeId) {
    onDiagnostic(`dispatch roster parent "${parentName}" for "${agentName}" is not live; using a name placeholder`);
  }
  return `name:${parentName}`;
}

export class DispatchRosterReader {
  private readonly path: string;
  private readonly nodeId: string;
  private readonly onDiagnostic: (message: string, error?: unknown) => void;
  private entries: DispatchRosterEntries = new Map();
  /** Agents whose entry the last read could not give: every agent after a failed read, or the names it ignored. */
  private unreadable: ReadonlySet<string> | "every-agent" = new Set();
  private fileIdentity: RosterFileIdentity | undefined;
  private watcher: FSWatcher | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  private readonly reportedFailures = new Set<string>();

  public constructor(options: DispatchRosterReaderOptions) {
    this.path = options.path;
    this.nodeId = options.nodeId;
    this.onDiagnostic = options.onDiagnostic ?? (() => undefined);
  }

  public start(): void {
    this.running = true;
    this.reload();
    this.openWatcher();
  }

  public stop(): void {
    this.running = false;
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    this.watcher?.close();
    this.watcher = undefined;
  }

  public apply(event: RawFeedEvent): RawFeedEvent {
    this.reloadIfFileIdentityChanged();
    const merged = mergeDispatchRoster(event, this.entries, this.nodeId, (message) => {
      this.reportFailure(message, undefined);
    });
    const unreadable = this.unreadable;
    if (merged.event !== "agent.list" || (unreadable !== "every-agent" && unreadable.size === 0)) return merged;
    return { ...merged, agents: merged.agents.map((snapshot) =>
      unreadable === "every-agent" || (typeof snapshot.name === "string" && unreadable.has(snapshot.name))
        ? { ...snapshot, dispatch_roster_unavailable: true } : snapshot) };
  }

  private openWatcher(): void {
    if (!this.running || this.watcher !== undefined) {
      return;
    }
    try {
      const rosterFileName = basename(this.path);
      const watcher = watch(dirname(this.path), (_eventType, changedFileName) => {
        if (changedFileName === null || changedFileName.toString() === rosterFileName) {
          this.reload();
        }
      });
      this.watcher = watcher;
      watcher.on("error", (error: unknown) => {
        this.reportFailure("dispatch roster watcher failed", error);
        if (this.watcher === watcher) {
          this.watcher = undefined;
          watcher.close();
          this.scheduleWatcherRetry();
        }
      });
      watcher.on("close", () => {
        if (this.watcher === watcher) {
          this.watcher = undefined;
          this.scheduleWatcherRetry();
        }
      });
    } catch (error: unknown) {
      this.reportFailure(
        isFileNotFound(error)
          ? ROSTER_UNAVAILABLE_MESSAGE
          : "dispatch roster watcher could not start",
        error,
      );
      this.scheduleWatcherRetry();
    }
  }

  private scheduleWatcherRetry(): void {
    if (!this.running) {
      return;
    }
    if (this.retryTimer !== undefined) {
      return;
    }
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.reload();
      this.openWatcher();
    }, 500);
  }

  public reload(): void {
    this.fileIdentity = undefined;
    try {
      const fileIdentity = readRosterFileIdentity(this.path);
      const fileContents = readFileSync(this.path, "utf8");
      this.fileIdentity = fileIdentity;
      const activeFailureKeys = new Set<string>();
      const ignoredNames = new Set<string>();
      this.entries = parseDispatchRoster(fileContents, (message, error, agentName) => {
        activeFailureKeys.add(this.reportFailure(message, error));
        ignoredNames.add(agentName);
      });
      this.unreadable = ignoredNames;
      this.retainReportedFailures(activeFailureKeys);
    } catch (error: unknown) {
      this.entries = new Map();
      this.unreadable = "every-agent";
      this.reportFailure(ROSTER_UNAVAILABLE_MESSAGE, error);
    }
  }

  private reloadIfFileIdentityChanged(): void {
    try {
      const currentIdentity = readRosterFileIdentity(this.path);
      if (matchesRosterFileIdentity(currentIdentity, this.fileIdentity)) {
        return;
      }
    } catch {
      this.reload();
      return;
    }
    this.reload();
  }

  private reportFailure(message: string, error: unknown): string {
    let reason = "other";
    if (message === ROSTER_UNAVAILABLE_MESSAGE) {
      reason = isFileNotFound(error) ? "missing" : "malformed";
    }
    const failureKey = `${message}:${reason}`;
    if (this.reportedFailures.has(failureKey)) {
      return failureKey;
    }
    this.reportedFailures.add(failureKey);
    this.onDiagnostic(message, error);
    return failureKey;
  }

  private retainReportedFailures(activeFailureKeys: ReadonlySet<string>): void {
    for (const failureKey of this.reportedFailures) {
      if (!activeFailureKeys.has(failureKey)) {
        this.reportedFailures.delete(failureKey);
      }
    }
  }
}

function isFileNotFound(error: unknown): boolean {
  return typeof error === "object"
    && error !== null
    && "code" in error
    && error.code === "ENOENT";
}

export function readRosterFileIdentity(path: string): RosterFileIdentity {
  const fileStats = statSync(path);
  return {
    inode: fileStats.ino,
    size: fileStats.size,
    mtimeMs: fileStats.mtimeMs,
  };
}

export function matchesRosterFileIdentity(
  currentIdentity: RosterFileIdentity,
  previousIdentity: RosterFileIdentity | undefined,
): boolean {
  return previousIdentity !== undefined
    && currentIdentity.inode === previousIdentity.inode
    && currentIdentity.size === previousIdentity.size
    && currentIdentity.mtimeMs === previousIdentity.mtimeMs;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
