import { isDeepStrictEqual } from "node:util";
import { providerTupleValue, shownSwitch, standingSwitch, switchOpen } from "./agent-identities.ts";
import { supportedAgentKindFor } from "@cairn/contract";
import type { RawAgentSnapshot, RawCairnAgentIdStatus, RawFeedEvent } from "@cairn/contract/fleet";
import { sameGeminiConversation } from "./gemini-lock.ts";

import type {
  AgentIdentityRecord,
  AgentIdentityStoreRead,
  AttachmentUpdate,
  IdentityDecision,
  IdentityHintUpdate,
  IdentityUpdate,
  LaunchProcessUpdate,
  ProcessIdentity,
  ProviderTuple,
  SessionRotation,
  SwitchUpdate,
} from "./agent-identities.ts";
import type { HerdrRun } from "./herdr-run.ts";

/** The newest reading of a terminal's agent process, and the session that terminal listed when it began. */
export type ProcessReading = Readonly<{ process: ProcessIdentity; listedSession: string | undefined; readAtMs?: number; bypassLaunch?: boolean; argv?: readonly string[] }>;

/** Undefined when the terminal has no reading, including one that failed. */
export type ProcessReadings = (terminalId: string) => ProcessReading | undefined;

export type AgentIdentityStamp = Readonly<{
  cairnAgentId: string | null;
  status: RawCairnAgentIdStatus;
}>;

/** The listed agent's provider tuple, or undefined when herdr lists no session for it yet. */
export function listedTuple(agent: RawAgentSnapshot): ProviderTuple | undefined {
  const session = agent.agent_session;
  if (session === undefined || session === null || agent.agent === undefined || session.agent !== agent.agent) {
    return undefined;
  }
  return { agent: session.agent, source: session.source, kind: session.kind, value: session.value };
}

function tupleKey(tuple: ProviderTuple): string {
  return JSON.stringify([tuple.agent, tuple.source, tuple.kind, providerTupleValue(tuple)]);
}

/**
 * The binding rule, level-based: an agent is bound to a record only when its listed tuple appears
 * exactly once in this list and exactly one record holds it. Nothing else is read: no event, no
 * earlier list, and no pane, terminal or name hint (CAI-2034). The store's tuple can follow a
 * rotation proven by pid and start time (`sessionRotations`), so this rule itself never changes.
 */
export function stamp(
  agents: readonly RawAgentSnapshot[],
  records: readonly AgentIdentityRecord[],
): readonly AgentIdentityStamp[] {
  const listedCounts = new Map<string, number>();
  const tuples = agents.map(listedTuple);
  for (const tuple of tuples) {
    if (tuple !== undefined) {
      const key = tupleKey(tuple);
      listedCounts.set(key, (listedCounts.get(key) ?? 0) + 1);
    }
  }
  const holders = new Map<string, string[]>();
  for (const record of records) {
    const key = tupleKey(record.tuple);
    holders.set(key, [...(holders.get(key) ?? []), record.cairnAgentId]);
  }
  return tuples.map((tuple): AgentIdentityStamp => {
    if (tuple === undefined) {
      return { cairnAgentId: null, status: "none" };
    }
    const key = tupleKey(tuple);
    const recordIds = holders.get(key) ?? [];
    if (recordIds.length === 0) {
      return { cairnAgentId: null, status: "none" };
    }
    const [recordId] = recordIds;
    if (recordIds.length === 1 && listedCounts.get(key) === 1 && recordId !== undefined) {
      return { cairnAgentId: recordId, status: "bound" };
    }
    return { cairnAgentId: null, status: "unproven" };
  });
}

/**
 * The display label: the stamps, except that an unbound agent of a record's kind sitting in that
 * record's launch pane (before its first bind) or its last bound terminal reads unproven. The
 * only reader of hints, and it never turns a stamp into or out of bound.
 */
export function label(
  agents: readonly RawAgentSnapshot[],
  records: readonly AgentIdentityRecord[],
  stamps: readonly AgentIdentityStamp[],
): readonly AgentIdentityStamp[] {
  const boundIds = new Set(stamps.flatMap((entry) => entry.cairnAgentId === null ? [] : [entry.cairnAgentId]));
  const waiting = records.filter((record) => !boundIds.has(record.cairnAgentId));
  return stamps.map((entry, index) => {
    const agent = agents[index];
    if (entry.status !== "none" || agent === undefined) {
      return entry;
    }
    const occupied = waiting.find((record) => record.agentKind === supportedAgentKindFor(agent.agent) && (
      record.lastBoundTerminalId === undefined
        ? record.launchPaneId === agent.pane_id
        : record.lastBoundTerminalId === agent.terminal_id));
    if (occupied === undefined) {
      return entry;
    }
    return { cairnAgentId: null, status: "unproven" };
  });
}

/**
 * A restored shell keeps its last Gemini session, so that session names no record in another
 * terminal until the terminal's agy is seen holding its lock.
 */
function withoutUnprovenSessions(agents: readonly RawAgentSnapshot[], records: readonly AgentIdentityRecord[],
  proven: SessionProof | undefined): readonly RawAgentSnapshot[] {
  if (proven === undefined) return agents;
  return agents.map((agent) => {
    const tuple = listedTuple(agent);
    if (tuple === undefined || supportedAgentKindFor(agent.agent) !== "gemini" || proven(agent.terminal_id, tuple.value)) return agent;
    const moves = records.some((record) => tupleKey(record.tuple) === tupleKey(tuple) && record.lastBoundTerminalId !== undefined
      && record.lastBoundTerminalId !== agent.terminal_id && record.launchTerminalId !== agent.terminal_id);
    return moves ? { ...agent, agent_session: null } : agent;
  });
}

/** True where the terminal's agy was seen holding that conversation's lock. */
export type SessionProof = (terminalId: string, session: string) => boolean;

/** A record whose launch terminal can be read for its process: this herdr session, a read kind, has a terminal. */
export function hasReadableLaunch(record: AgentIdentityRecord, herdrSession: string, museRead = false): boolean {
  return record.herdrSession === herdrSession && (museRead || record.agentKind !== "muse") && record.launchTerminalId !== undefined;
}

function bypassLaunches(records: readonly AgentIdentityRecord[]): readonly AgentIdentityRecord[] {
  return records.filter((record) => record.permissionMode === "bypass" && record.launchTerminalId !== undefined);
}

/** A reading taken under another session may predate a replacement, so only one taken under the session listed now counts. */
function currentReading(agent: RawAgentSnapshot, readings: ProcessReadings): ProcessReading | undefined {
  const reading = readings(agent.terminal_id);
  const listed = listedTuple(agent)?.value;
  const same = supportedAgentKindFor(agent.agent) === "gemini"
    ? sameGeminiConversation(reading?.listedSession, listed) : reading?.listedSession === listed;
  return same ? reading : undefined;
}

/** The launch's own process once it is recorded and read; until then, or unread, the launch's session. */
function launchHolds(record: AgentIdentityRecord, agent: RawAgentSnapshot, reading: ProcessReading | undefined): boolean {
  if (record.launchProcess !== undefined && reading !== undefined) {
    return record.launchProcess.pid === reading.process.pid && record.launchProcess.startedAtMs === reading.process.startedAtMs;
  }
  const tuple = listedTuple(agent);
  return tuple !== undefined && tupleKey(tuple) === tupleKey(record.tuple);
}

/**
 * The Bypass mark, apart from binding: an agent is marked only on a bypass launch's terminal, while
 * it is that launch's process. A /clear keeps the process and the mark; a later process in that
 * terminal, or a resume of the session anywhere else, is never marked.
 */
function bypassMarks(
  agents: readonly RawAgentSnapshot[],
  records: readonly AgentIdentityRecord[],
  readings: ProcessReadings,
  windowsMuse: boolean,
): readonly boolean[] {
  const launches = bypassLaunches(records);
  const others = launches.filter((record) => record.agentKind !== "muse");
  return agents.map((agent) => heldLaunches(agent, others, readings).length > 0 || museLaunchMarks(agent, records, readings, windowsMuse));
}

/**
 * A Muse row lists no conversation at first and a new one after /new, so the mark of its launch stands
 * until something shows that launch is over. The mode its conversation records replaces it on the page.
 */
function museLaunchMarks(agent: RawAgentSnapshot, records: readonly AgentIdentityRecord[], readings: ProcessReadings, windowsMuse: boolean): boolean {
  let latest: AgentIdentityRecord | undefined;
  for (const record of records) {
    if (record.launchTerminalId === agent.terminal_id && (latest === undefined || (record.launchedAtMs ?? 0) >= (latest.launchedAtMs ?? 0))) {
      latest = record;
    }
  }
  if (latest?.agentKind !== "muse" || latest.permissionMode !== "bypass" || supportedAgentKindFor(agent.agent) !== "muse") return false;
  const launched = latest.launchProcess;
  if (launched === undefined) return !windowsMuse;
  const process = (windowsMuse ? currentReading(agent, readings) : readings(agent.terminal_id))?.process;
  return process === undefined ? !windowsMuse : sameProcess(process, launched);
}

/** The records whose launch terminal this agent is in, while it is still that launch. */
function heldLaunches(
  agent: RawAgentSnapshot,
  records: readonly AgentIdentityRecord[],
  readings: ProcessReadings,
): readonly AgentIdentityRecord[] {
  const reading = currentReading(agent, readings);
  return records.filter((record) => record.launchTerminalId === agent.terminal_id && launchHolds(record, agent, reading));
}

/** The launch's verified repository; two records claiming the same launch prove neither. */
function launchRepository(
  agent: RawAgentSnapshot,
  records: readonly AgentIdentityRecord[],
  readings: ProcessReadings,
): Pick<RawAgentSnapshot, "github_repo"> {
  const [launch, ...others] = heldLaunches(agent, records, readings);
  return launch?.githubRepo === undefined || launch.githubRepoVerified !== true || others.length > 0 ? {} : { github_repo: launch.githubRepo };
}

/** The role the session in this terminal was started with; two records claiming the same launch prove neither. */
function launchStartedRole(
  agent: RawAgentSnapshot,
  records: readonly AgentIdentityRecord[],
  readings: ProcessReadings,
): Pick<RawAgentSnapshot, "started_role"> {
  const [launch, ...others] = heldLaunches(agent, records, readings);
  const role = launch?.launchSettings?.startedRole;
  return role === undefined || others.length > 0 ? {} : { started_role: role };
}

/** Each unrecorded launch's process, from a reading taken while its terminal listed the launch's own session. */
function launchProcessUpdates(
  agents: readonly RawAgentSnapshot[],
  records: readonly AgentIdentityRecord[],
  readings: ProcessReadings,
  herdrSession: string,
  museRead: boolean,
  windowsMuse: boolean,
): readonly LaunchProcessUpdate[] {
  return records.flatMap((record) => {
    const { launchTerminalId } = record;
    if (record.launchProcess !== undefined || launchTerminalId === undefined || !hasReadableLaunch(record, herdrSession, museRead)) {
      return [];
    }
    const agent = agents.find((candidate) => candidate.terminal_id === launchTerminalId
      && sameListedTuple(candidate, record.tuple));
    const reading = agent === undefined ? undefined : currentReading(agent, readings);
    if (reading === undefined || (windowsMuse && record.agentKind === "muse" && record.permissionMode === "bypass"
      && reading.bypassLaunch !== true)) return [];
    return [{
      cairnAgentId: record.cairnAgentId,
      launchProcess: reading.process,
      launchId: record.launchId,
      launchTerminalId,
      tuple: record.tuple,
    }];
  });
}

function sameListedTuple(agent: RawAgentSnapshot, tuple: ProviderTuple): boolean {
  const listed = listedTuple(agent);
  return listed !== undefined && tupleKey(listed) === tupleKey(tuple);
}

function sameProcess(left: ProcessIdentity, right: ProcessIdentity): boolean {
  return left.pid === right.pid && left.startedAtMs === right.startedAtMs;
}

/**
 * A record's session rotates when its own process (same launch terminal, exact pid and start time,
 * read under the session listed now) lists a tuple no record holds. Every ambiguity emits nothing.
 */
export function sessionRotations(
  agents: readonly RawAgentSnapshot[],
  records: readonly AgentIdentityRecord[],
  readings: ProcessReadings,
): readonly SessionRotation[] {
  const stamps = stamp(agents, records);
  const listedCounts = new Map<string, number>();
  for (const tuple of agents.map(listedTuple)) {
    if (tuple !== undefined) {
      listedCounts.set(tupleKey(tuple), (listedCounts.get(tupleKey(tuple)) ?? 0) + 1);
    }
  }
  const boundIds = new Set(stamps.flatMap((entry) => entry.cairnAgentId === null ? [] : [entry.cairnAgentId]));
  const rotations: SessionRotation[] = [];
  agents.forEach((agent, index) => {
    const tuple = listedTuple(agent);
    const reading = currentReading(agent, readings);
    if (tuple === undefined || reading === undefined || stamps[index]?.status !== "none" || listedCounts.get(tupleKey(tuple)) !== 1) {
      return;
    }
    const matching = records.filter((record) => record.launchTerminalId === agent.terminal_id
      && record.agentKind === supportedAgentKindFor(agent.agent)
      && record.tuple.agent === tuple.agent && record.tuple.source === tuple.source && record.tuple.kind === tuple.kind
      && record.launchProcess !== undefined && sameProcess(record.launchProcess, reading.process));
    const [match] = matching;
    const unmatchedInTerminal = agents.filter((other, otherIndex) => other.terminal_id === agent.terminal_id
      && other.agent === agent.agent && stamps[otherIndex]?.status === "none").length;
    if (matching.length !== 1 || match === undefined || match.launchProcess === undefined || match.launchTerminalId === undefined
      || unmatchedInTerminal !== 1 || boundIds.has(match.cairnAgentId) || match.codexProfileDigest !== undefined) {
      return;
    }
    rotations.push({
      cairnAgentId: match.cairnAgentId,
      fromTuple: match.tuple,
      tuple,
      launchProcess: match.launchProcess,
      launchTerminalId: match.launchTerminalId,
      launchId: match.launchId,
      judgedSwitch: standingSwitch(match),
    });
  });
  return rotations;
}

/** The display hints a list proves for its bound records, where they differ from the store. */
function hintUpdates(
  agents: readonly RawAgentSnapshot[],
  records: readonly AgentIdentityRecord[],
  stamps: readonly AgentIdentityStamp[],
): readonly IdentityHintUpdate[] {
  const byId = new Map(records.map((record) => [record.cairnAgentId, record]));
  const updates: IdentityHintUpdate[] = [];
  stamps.forEach((entry, index) => {
    const agent = agents[index];
    const record = entry.cairnAgentId === null ? undefined : byId.get(entry.cairnAgentId);
    if (agent === undefined || record === undefined) {
      return;
    }
    const name = typeof agent.name === "string" && agent.name.length > 0 ? agent.name : undefined;
    if (record.lastBoundTerminalId !== agent.terminal_id
      || record.lastBoundPaneId !== agent.pane_id
      || (name !== undefined && record.lastName !== name)) {
      updates.push({
        cairnAgentId: record.cairnAgentId,
        lastBoundTerminalId: agent.terminal_id,
        lastBoundPaneId: agent.pane_id,
        ...(name === undefined ? {} : { lastName: name }),
      });
    }
  });
  return updates;
}

type ListedPane = Readonly<{ paneId: string; terminalId: string }>;

/** When each marked record's agent was first seen gone, by record ID. Never stored. */
export type GoneSince = ReadonlyMap<string, number>;

/** Holds the counts the last applied list left. A feed gap makes a new one, so older lists cannot touch it. */
export type GoneCounts = { since: GoneSince };

/** Everything ends within this in a shutdown or a power cut, so the mark survives one. */
const ATTACHED_GONE_MS = 60_000;

/** What the connector knows about one fresh complete list beyond its agents. */
export type AttachmentView = Readonly<{
  panes: readonly ListedPane[];
  /** Absent where nothing is restarted after a Herdr restart. */
  run: Pick<HerdrRun, "closed" | "missing" | "dismissed" | "pane"> | undefined;
  counts: GoneCounts;
  nowMs: number;
  /** What each terminal's agy holds as the list arrives. */
  geminiHeld?: ReadonlyMap<string, string | null>;
  /** A rotation can commit before the queued hint, so that record needs a new reading. */
  geminiHeldNow?: () => ReadonlyMap<string, string | null> | undefined;
}>;

type GeminiHeld = (record: AgentIdentityRecord, terminalId: string) => string | null | undefined;

/**
 * The attached marks a complete list changes. A mark is set where the record is bound. It goes at
 * once when another record binds on its pane, and after ATTACHED_GONE_MS with its agent gone.
 * Until then it follows its terminal to a new pane ID and notes another session listed there.
 * With a run, a missing agent keeps its mark until the run drops it, and a pane the run never listed is not closed.
 */
function attachmentUpdates(
  agents: readonly RawAgentSnapshot[],
  records: readonly AgentIdentityRecord[],
  stamps: readonly AgentIdentityStamp[],
  view: AttachmentView,
  rotating: ReadonlySet<string>,
  geminiHeld: GeminiHeld,
  readings: ProcessReadings,
): Readonly<{ updates: readonly (AttachmentUpdate | IdentityHintUpdate)[]; goneSince: GoneSince }> {
  const bound = new Map(stamps.flatMap((entry, index) => {
    const agent = agents[index];
    return entry.cairnAgentId === null || agent === undefined ? [] : [[entry.cairnAgentId, agent] as const];
  }));
  const boundPanes = new Set([...bound.values()].map((agent) => agent.pane_id));
  const updates: (AttachmentUpdate | IdentityHintUpdate)[] = [];
  const goneSince = new Map<string, number>();
  for (const record of records) {
    const { cairnAgentId, attached } = record;
    const agent = bound.get(cairnAgentId);
    if (agent !== undefined) {
      if (!view.run?.dismissed.get(cairnAgentId)?.has(agent.terminal_id)) updates.push(...boundMark(record, agent, geminiHeld, readings(agent.terminal_id)));
      continue;
    }
    if (attached === undefined) continue;
    const paneId = view.panes.find((pane) => pane.terminalId === record.lastBoundTerminalId)?.paneId;
    const lastBoundPaneId = paneId ?? record.lastBoundPaneId;
    const missing = view.run?.missing?.has(cairnAgentId) === true;
    // An open switch starts its own agent, so its mark must not also hold a pane another agent now sits in.
    const switchOpen = record.switch !== undefined && record.switch.state !== "closed";
    const homePaneId = missing ? view.run?.pane(cairnAgentId, view.panes)?.paneId : lastBoundPaneId;
    if ((!missing || switchOpen) && homePaneId !== undefined && boundPanes.has(homePaneId)) {
      updates.push({ cairnAgentId, attached: null });
      continue;
    }
    updates.push(...paneMove(record, paneId), ...otherSessionNote(record, attached, agents, rotating, geminiHeld));
    if (hasLeft(record, agents, view, missing)) {
      const since = view.counts.since.get(cairnAgentId) ?? view.nowMs;
      // Kept after the removal too, so a dropped write is made again by the next list.
      goneSince.set(cairnAgentId, since);
      if (view.nowMs - since >= ATTACHED_GONE_MS) updates.push({ cairnAgentId, attached: null });
    }
  }
  return { updates, goneSince };
}

/** The pane's folder, and Claude's own where it differs (a worktree). */
export function markFolders(agentKind: string, agent: RawAgentSnapshot,
  attached: Readonly<{ cwd?: string; agentFolder?: string }> | undefined): Readonly<{ cwd: string | undefined; agentFolder: string | undefined }> {
  const cwd = agent.cwd || attached?.cwd;
  const front = agentKind !== "claude" ? undefined : agent.cwd ? agent.foreground_cwd || undefined : attached?.agentFolder;
  return { cwd, agentFolder: front === cwd ? undefined : front };
}

/** Whether the terminal's agy is away from the record's conversation; undefined leaves the mark as it is. */
function geminiAway(record: AgentIdentityRecord, terminalId: string | undefined, geminiHeld: GeminiHeld,
  bound: boolean): boolean | undefined {
  const held = terminalId === undefined ? undefined : geminiHeld(record, terminalId);
  // Cairn's own new lane holds no lock yet, so only an agent that is not listed is marked for holding none.
  if (held === null) return bound ? undefined : true;
  return held === undefined ? undefined : !sameGeminiConversation(held, record.tuple.value);
}

/** The mark of a bound agent, when this list changes it. A bound agent lists the record's own session. */
function boundMark(record: AgentIdentityRecord, agent: RawAgentSnapshot, geminiHeld: GeminiHeld, reading: ProcessReading | undefined): readonly AttachmentUpdate[] {
  const { cairnAgentId, attached } = record;
  const end = record.harnessEnd;
  const observed = end !== undefined && agent.terminal_id === end.target.terminalId && reading?.listedSession === end.target.sessionId
    && (reading.readAtMs ?? 0) > end.markedAtMs ? { id: end.id, process: reading.process } : undefined;
  if (end !== undefined && agent.terminal_id === end.target.terminalId && providerTupleValue(record.tuple) === end.target.sessionId
    && observed === undefined && attached?.harnessEndRead?.id !== end.id) return [];
  // Herdr lists unknown before it has read an agent's screen, which says nothing about its turn.
  const working = agent.agent_status === "unknown" ? attached?.working
    : agent.agent_status === "working" || agent.agent_status === "blocked";
  const marked = attached?.otherSession === true;
  const away = (record.agentKind === "gemini" || record.agentKind === "muse") && (geminiAway(record, agent.terminal_id, geminiHeld, true) ?? marked);
  const { cwd, agentFolder } = markFolders(record.agentKind, agent, attached);
  const harnessEndRead = observed ?? attached?.harnessEndRead;
  if (!cwd || (cwd === attached?.cwd && agentFolder === attached.agentFolder && working === attached.working && away === marked
    && isDeepStrictEqual(harnessEndRead, attached.harnessEndRead))) return [];
  const tried = attached?.tried;
  return [{ cairnAgentId, attached: { cwd, ...(working === undefined ? {} : { working }), ...(away ? { otherSession: true as const } : {}),
    ...(tried === undefined ? {} : { tried }), ...(agentFolder === undefined ? {} : { agentFolder }),
    ...(harnessEndRead === undefined ? {} : { harnessEndRead }) } }];
}

/** The pane ID a marked record's terminal now has, when it moved. */
function paneMove(record: AgentIdentityRecord, paneId: string | undefined): readonly IdentityHintUpdate[] {
  const { cairnAgentId, lastBoundTerminalId, lastBoundPaneId } = record;
  if (paneId === undefined || lastBoundTerminalId === undefined || paneId === lastBoundPaneId) return [];
  return [{ cairnAgentId, lastBoundTerminalId, lastBoundPaneId: paneId }];
}

function otherSessionNote(record: AgentIdentityRecord, attached: NonNullable<AgentIdentityRecord["attached"]>,
  agents: readonly RawAgentSnapshot[], rotating: ReadonlySet<string>, geminiHeld: GeminiHeld): readonly AttachmentUpdate[] {
  const { cairnAgentId } = record;
  const otherSession = record.agentKind === "gemini" || record.agentKind === "muse" ? geminiAway(record, record.lastBoundTerminalId, geminiHeld, false)
    : !rotating.has(cairnAgentId) && listsAnotherSession(record, agents);
  if (otherSession === undefined || otherSession === (attached.otherSession === true)) return [];
  const mark = { ...attached };
  delete (mark as { otherSession?: true }).otherSession;
  return [{ cairnAgentId, attached: otherSession ? { ...mark, otherSession } : mark }];
}

/** Undefined when the record's terminal lists no session of its kind, which says nothing either way. */
function listsAnotherSession(record: AgentIdentityRecord, agents: readonly RawAgentSnapshot[]): boolean | undefined {
  const listed = agents.filter((agent) => agent.terminal_id === record.lastBoundTerminalId
    && supportedAgentKindFor(agent.agent) === record.agentKind && listedTuple(agent) !== undefined);
  return listed.length === 0 ? undefined : !listed.some((agent) => sameListedTuple(agent, record.tuple));
}

/** Its pane was closed, or its terminal holds no agent of its kind. A moved pane gets a new ID, so the terminal is looked for first. */
function hasLeft(record: AgentIdentityRecord, agents: readonly RawAgentSnapshot[], { panes, run }: AttachmentView,
  missing: boolean): boolean {
  const { lastBoundTerminalId, lastBoundPaneId } = record;
  // The record may have followed another terminal, so only the run can say a missing agent's pane closed.
  if (missing) return false;
  if (!panes.some((pane) => pane.terminalId === lastBoundTerminalId)) {
    return run?.closed(record, panes) ?? !panes.some((pane) => pane.paneId === lastBoundPaneId);
  }
  return !agents.some((agent) => agent.terminal_id === lastBoundTerminalId
    && supportedAgentKindFor(agent.agent) === record.agentKind);
}

/** Where no Muse conversation is read, its records bind no row. */
function bindable(records: readonly AgentIdentityRecord[], herdrSession: string, museRead: boolean): readonly AgentIdentityRecord[] {
  return records.filter((record) => record.herdrSession === herdrSession && (museRead || record.agentKind !== "muse"));
}

/** The hints and attached marks a list changes in these records. */
function recordChanges(agents: readonly RawAgentSnapshot[], records: readonly AgentIdentityRecord[], view: AttachmentView | undefined,
  readings: ProcessReadings, windowsMuse: boolean, geminiHeld: GeminiHeld = (_record, terminalId) => view?.geminiHeld?.get(terminalId)) {
  const stamps = stamp(agents, records);
  const rotating = new Set(sessionRotations(agents, records, readings).map((rotation) => rotation.cairnAgentId));
  // Without a pane list nothing can be told gone, so no count runs.
  const restorable = windowsMuse ? records.filter(record => record.agentKind !== "muse") : records;
  const attachment = view === undefined ? undefined : attachmentUpdates(agents, restorable, stamps, view, rotating, geminiHeld, readings);
  return { hints: hintUpdates(agents, records, stamps), attachment };
}

/** Until the checked process is proved gone, its terminal's list says where the agent is, or that it left; after, only that it was left. */
function switchUpdates(agents: readonly RawAgentSnapshot[], records: readonly AgentIdentityRecord[],
  judged: ReadonlyMap<string, string | null>): readonly SwitchUpdate[] {
  return records.flatMap(({ cairnAgentId, agentKind, tuple, switch: saved }): SwitchUpdate[] => {
    const gone = saved?.goneAtMs !== undefined;
    if (saved === undefined || saved.state === "closed" || (gone && saved.state !== "waiting")) return [];
    const on = { cairnAgentId, judgedSwitch: judged.get(cairnAgentId) ?? null };
    const there = agents.filter((agent) => agent.terminal_id === saved.home.terminalId && listedTuple(agent) !== undefined);
    const own = there.find((agent) => sameListedTuple(agent, tuple));
    if (own === undefined) return there.length === 0 ? [] : [{ ...on, switchClosed: "conversation-changed" }];
    if (gone) return [];
    const { cwd = saved.home.cwd, agentFolder } = markFolders(agentKind, own, saved.home);
    const home = { paneId: own.pane_id ?? saved.home.paneId, terminalId: saved.home.terminalId, cwd,
      ...(agentFolder === undefined ? {} : { agentFolder }) };
    return isDeepStrictEqual(home, saved.home) ? [] : [{ ...on, switchHome: home }];
  });
}

function switchStamp(record: AgentIdentityRecord | undefined): Pick<RawAgentSnapshot, "agent_switch"> {
  return record?.switch === undefined ? {} : { agent_switch: shownSwitch(record.switch) };
}

function openSwitches(records: readonly AgentIdentityRecord[]) {
  return records.flatMap(({ switch: saved }) => saved === undefined || !switchOpen(saved) ? []
    : [{ ...shownSwitch(saved), pane_id: saved.home.paneId, terminal_id: saved.home.terminalId, session_id: saved.sessionId }]);
}

/** Stamps every agent of a complete list; any other event passes through unchanged. */
export function stampFeedEvent(
  event: RawFeedEvent,
  store: AgentIdentityStoreRead,
  herdrSession: string,
  readings: ProcessReadings = () => undefined,
  view?: AttachmentView,
  sessionProven?: SessionProof,
  museRead = false,
  windowsMuse = false,
): Readonly<{
  event: RawFeedEvent;
  hints: readonly IdentityHintUpdate[];
  launchProcesses: readonly LaunchProcessUpdate[];
  sessionRotations: readonly SessionRotation[];
  attachments: readonly (AttachmentUpdate | IdentityHintUpdate)[];
  /** Everything this list changes on a record, as `decide` works it out: a list with none has nothing to write. */
  changes: readonly IdentityUpdate[];
  /** The same, for the records and gone counts as they are when written. Puts the new counts in the view. */
  decide?: IdentityDecision;
  /** For a list that is not queued. Absent when this event could not be judged. */
  goneSince?: GoneSince;
}> {
  if (event.event !== "agent.list") {
    return { event, hints: [], launchProcesses: [], sessionRotations: [], attachments: [], changes: [] };
  }
  if (store.kind === "unreadable") {
    return {
      event: {
        ...event,
        agents: event.agents.map((agent) => ({ ...agent, cairn_agent_id: null, cairn_agent_id_status: "store-unreadable" })),
      },
      hints: [],
      launchProcesses: [],
      sessionRotations: [],
      attachments: [],
      changes: [],
    };
  }
  const records = bindable(store.records, herdrSession, museRead);
  const agents = withoutUnprovenSessions(event.agents, records, sessionProven);
  const stamps = stamp(agents, records);
  const labels = label(agents, records, stamps);
  const marks = bypassMarks(event.agents, records, readings, windowsMuse);
  const recordsById = new Map(records.map((record) => [record.cairnAgentId, record]));
  const { hints, attachment } = recordChanges(agents, records, view, readings, windowsMuse);
  // A queued write reads the store later, where a switch may be newer than this list.
  const onArrival = new Map(records.map((record) => [record.cairnAgentId, standingSwitch(record)]));
  // The one place a list's changes are put together, so a new kind of change is written like the others.
  const judge = (now: readonly AgentIdentityRecord[], geminiHeld?: GeminiHeld) => {
    const judged = recordChanges(withoutUnprovenSessions(event.agents, now, sessionProven), now, view, readings, windowsMuse, geminiHeld);
    return { judged, updates: [...judged.hints, ...judged.attachment?.updates ?? [], // Only a fresh list has panes; an older one, stamped again, decides nothing about a switch.
      ...view === undefined ? [] : switchUpdates(event.agents, now, onArrival)] };
  };
  const open = openSwitches(records);
  return {
    event: {
      ...event,
      open_switches: open,
      agents: event.agents.map((agent, index) => {
        const entry: AgentIdentityStamp = labels[index] ?? { cairnAgentId: null, status: "none" };
        const restoredName = entry.cairnAgentId === null || agent.name?.trim()
          ? undefined
          : recordsById.get(entry.cairnAgentId)?.lastName;
        return {
          ...agent,
          cairn_agent_id: entry.cairnAgentId,
          cairn_agent_id_status: entry.status,
          ...(restoredName?.trim() ? { restored_name: restoredName } : {}),
          ...(marks[index] === true ? { permission_mode: "bypass" as const } : {}),
          ...switchStamp(entry.cairnAgentId === null ? undefined : recordsById.get(entry.cairnAgentId)),
          ...launchRepository(agent, records, readings),
          ...launchStartedRole(agent, records, readings),
        };
      }),
    },
    hints,
    changes: judge(records).updates,
    decide: (current) => {
      const latest = view?.geminiHeldNow?.();
      const { judged, updates } = judge(bindable(current, herdrSession, museRead), (record, terminalId) => {
        const held = latest?.get(terminalId);
        const captured = view?.geminiHeld?.get(terminalId);
        const before = recordsById.get(record.cairnAgentId);
        // A quit can erase the reading. A rotation can leave an older reading visible until the next sync.
        if (before !== undefined && tupleKey(before.tuple) === tupleKey(record.tuple)) return held === undefined ? captured : held;
        if (sameGeminiConversation(held, record.tuple.value)) return held;
        return sameGeminiConversation(held, captured) || sameGeminiConversation(held, before?.tuple.value) ? undefined : held;
      });
      if (view !== undefined && judged.attachment !== undefined) view.counts.since = judged.attachment.goneSince;
      return updates;
    },
    launchProcesses: launchProcessUpdates(agents, records, readings, herdrSession, museRead, windowsMuse),
    // Moving a record closes its switch, which only a fresh list may do.
    sessionRotations: sessionRotations(agents, records, readings).filter((rotation) => view !== undefined
      || (recordsById.get(rotation.cairnAgentId)?.switch?.state ?? "closed") === "closed"),
    attachments: attachment?.updates ?? [],
    ...(attachment === undefined ? {} : { goneSince: attachment.goneSince }),
  };
}
