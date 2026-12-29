import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { UNRECORDED_LAUNCH_VALUE, agentKindAcceptsEffort, isResumeSessionId, isValidAgentName, supportedAgentKindFor } from "@cairn/contract";
import { CONFIG_DIRECTORY_NAME, ConfigResolutionError, STATE_HOME_FALLBACK_SEGMENTS, loadConfig, resolveDispatchRosterPath, type CairnConfig } from "@cairn/contract/config";
import { parseSpawnRelayRequest, type AttemptRow, type OpenAttempt } from "@cairn/contract/fleet";
import { recordedPaidKey, paidConversationsPath, readAgentIdentities, readWritableDispatchRoster, resolveAgentIdentitiesPath, type AgentIdentityRecord, type LaneAttempts } from "@cairn/connector";
import { HerdrDaemonClient, parseHerdrAgentListResponse } from "@cairn/herdr-client";
import { shellCommandLine } from "./setup-tool-platform.ts";
import { loadSavedLaneAttempts, type LaneHistoryOptions } from "./lane-attempts.ts";

const LANE_RECENT_USAGE = "  cairn lane recent";
const MAX_RECENT_LANES = 10;
const HERDR_ENDED_FILE = /^herdr-state-.*\.ended\.json$/u;

export type LiveHerdrAgents = Readonly<{ sessionIds: ReadonlySet<string>; terminalIds: ReadonlySet<string> }>;
export type LaneRecentOptions = LaneHistoryOptions & Readonly<{
  print(line: string): void; warn(line: string): void;
  readLiveAgents?: (config: CairnConfig) => Promise<LiveHerdrAgents>;
}>;

type ReopenInvocation = Readonly<{ briefPath?: string | undefined; bypass?: boolean; oneShot?: boolean }>;
type SavedParent = Pick<AttemptRow, "parentName" | "parentNode">;

type EndedLane = SavedParent & Readonly<{
  name: string; machine: string; kind: string; sessionId: string;
  workingDirectory?: string | undefined; endedAt?: string | undefined;
  sortMs: number; attemptRowId: number; identityOrder: number;
  model?: string | undefined; effort?: string | undefined;
}>;
type SourceIssue = Readonly<{ label: string; failed: boolean }>;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const textOf = (value: unknown): string | undefined => typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
const recordedText = (value: unknown): string | undefined => {
  const text = textOf(value);
  return text === undefined || text === UNRECORDED_LAUNCH_VALUE ? undefined : text;
};

/** Claude and Codex resume at what their session last ran with, so only Gemini is given the launch values. */
export function reopenSettings(lane: Pick<EndedLane, "kind" | "model" | "effort">):
  Readonly<{ model?: string; effort?: string; flags: readonly string[] }> {
  if (supportedAgentKindFor(lane.kind) !== "gemini") return { flags: [] };
  const { model, effort } = lane;
  return { ...(model === undefined ? {} : { model }), ...(effort === undefined ? {} : { effort }),
    flags: [...(model === undefined ? [] : ["--model", model]), ...(effort === undefined ? [] : ["--effort", effort])] };
}

export function reopenAgentName({ name, machine, sessionId }: Pick<AttemptRow, "name" | "machine" | "sessionId">): string {
  if (isValidAgentName(name)) return name;
  const suffix = createHash("sha256").update(JSON.stringify([machine, sessionId])).digest("hex").slice(0, 24);
  return `reopen-${suffix}`;
}

export function reopenCommand(lane: Pick<EndedLane, "name" | "machine" | "kind" | "sessionId" | "workingDirectory" | "model" | "effort"> & SavedParent,
  invocation: ReopenInvocation = {}): string {
  const kind = supportedAgentKindFor(lane.kind);
  if (kind !== "claude" && kind !== "codex" && kind !== "gemini") return "-";
  if (!isResumeSessionId(lane.sessionId)) return "-";
  const name = reopenAgentName(lane);
  const { model, effort, flags } = reopenSettings(lane);
  if ([lane.machine, model, lane.parentName, lane.parentNode, lane.workingDirectory, invocation.briefPath].some(value => value !== undefined && /[\r\n]/u.test(value))) return "-";
  if (effort !== undefined && !agentKindAcceptsEffort(kind, effort)) return "-";
  const folder = lane.workingDirectory ?? "<folder>";
  try {
    parseSpawnRelayRequest(JSON.stringify({
      relay: 1, name, nodeId: lane.machine, kind, workingDirectory: folder,
      firstPrompt: "validate", resumeSessionId: lane.sessionId,
      ...(kind === "gemini" ? { profile: null } : {}),
      ...(model === undefined ? {} : { model }),
      ...(effort === undefined ? {} : { effort }),
      ...(lane.parentName === undefined ? {} : { parentName: lane.parentName }),
      ...(lane.parentNode === undefined ? {} : { parentNode: lane.parentNode }),
      ...(invocation.bypass === true ? { permissionMode: "bypass" } : {}),
      oneShot: invocation.oneShot === true,
    }));
  } catch { return "-"; }
  const parts = ["cairn", "lane", "start", name, "--machine", lane.machine, "--kind", kind, "--cwd", folder, "--resume", lane.sessionId, "--brief", invocation.briefPath ?? "<brief-file>"];
  parts.push(...flags);
  if (lane.parentName !== undefined) parts.push("--parent", lane.parentName);
  if (lane.parentNode !== undefined) parts.push("--parent-machine", lane.parentNode);
  if (invocation.bypass === true) parts.push("--bypass");
  if (invocation.oneShot === true) parts.push("--one-shot");
  return shellCommandLine(process.platform, parts);
}

export async function readLiveHerdrAgents(config: CairnConfig): Promise<LiveHerdrAgents> {
  const client = new HerdrDaemonClient({
    nodeId: config.daemon.nodeId, stateFeedUrl: config.daemon.stateFeedUrl,
    callDeadlineMs: config.spawn.daemonCallTimeoutMilliseconds,
    maxReplyFrameBytes: config.connector?.daemon.maxFrameBytes ?? config.input.maxReplyFrameBytes,
  });
  client.setFeedGeneration(1);
  const agents = parseHerdrAgentListResponse({ result: await client.request(config.daemon.nodeId, "agent.list", {}, "agent_list") });
  const sessionIds = new Set<string>();
  const terminalIds = new Set<string>();
  for (const agent of agents) {
    if (agent.terminal_id.length > 0) terminalIds.add(agent.terminal_id);
    const sessionValue = agent.agent_session?.value;
    if (sessionValue !== undefined && sessionValue.length > 0) sessionIds.add(sessionValue.toLowerCase());
  }
  return { sessionIds, terminalIds };
}

async function readRosterNames(dispatchRosterPath: string): Promise<{ names: ReadonlyMap<string, string>; issue?: SourceIssue }> {
  const names = new Map<string, string>();
  if (!existsSync(dispatchRosterPath)) return { names, issue: { label: "dispatch-roster.json missing", failed: false } };
  try {
    const roster = await readWritableDispatchRoster(dispatchRosterPath);
    for (const [agentName, entry] of Object.entries(roster.agents)) {
      if (entry.cairnAgentId !== undefined && agentName.trim().length > 0) names.set(entry.cairnAgentId, agentName.trim());
    }
    return { names };
  } catch { return { names, issue: { label: "dispatch-roster.json unreadable", failed: true } }; }
}

async function readHerdrEndedTimes(stateDirectory: string): Promise<{ endedBySession: ReadonlyMap<string, number>; issue?: SourceIssue }> {
  const endedBySession = new Map<string, number>();
  let entries: string[];
  try { entries = await readdir(stateDirectory); } catch (error: unknown) {
    const missing = typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
    return { endedBySession, issue: { label: missing ? "herdr-state folder missing" : "herdr-state folder unreadable", failed: !missing } };
  }
  let badMarker = false;
  for (const fileName of entries) {
    if (!HERDR_ENDED_FILE.test(fileName)) continue;
    try {
      const parsed: unknown = JSON.parse(await readFile(join(stateDirectory, fileName), "utf8"));
      if (!isRecord(parsed)) { badMarker = true; continue; }
      const sessionId = textOf(parsed.session_id)?.toLowerCase();
      const endedMs = typeof parsed.ended_at === "string" ? Date.parse(parsed.ended_at) : Number.NaN;
      if (sessionId === undefined || !Number.isFinite(endedMs)) { badMarker = true; continue; }
      if (endedMs > (endedBySession.get(sessionId) ?? -1)) endedBySession.set(sessionId, endedMs);
    } catch { badMarker = true; }
  }
  return badMarker ? { endedBySession, issue: { label: "herdr-state ended marker unreadable", failed: true } } : { endedBySession };
}

function isLiveRecord(record: AgentIdentityRecord, live: LiveHerdrAgents, liveFleet: ReadonlySet<string>): boolean {
  const sessionId = record.tuple.value.toLowerCase();
  const terminalId = record.lastBoundTerminalId ?? record.launchTerminalId;
  return live.sessionIds.has(sessionId) || liveFleet.has(sessionId) || (terminalId !== undefined && live.terminalIds.has(terminalId));
}

const attemptKey = (attempt: AttemptRow): string => `${attempt.machine}:${attempt.kind}:${attempt.sessionId}`;

/** Ended attempts whose name has no open attempt on their machine; the rest are hidden, since reopen would refuse them. */
function splitByOpenName(attempts: readonly AttemptRow[], openAttempts: readonly OpenAttempt[]): { shown: AttemptRow[]; hidden: Set<string> } {
  const openNames = new Set(openAttempts.map(open => `${open.machine}\n${open.name}`));
  const shown: AttemptRow[] = [];
  const hidden = new Set<string>();
  for (const attempt of attempts) {
    if (openNames.has(`${attempt.machine}\n${attempt.name}`)) hidden.add(attemptKey(attempt));
    else shown.push(attempt);
  }
  return { shown, hidden };
}

// An untimed attempt older than every timed one takes the first known time, so it sorts by row order, not as the oldest lane.
function rowOrderAnchor() {
  let firstKnownMs: number | undefined;
  const leadingUntimed = new Set<string>();
  return {
    // A later row for the same session (a reopen) replaces the merged entry, so only a key still untimed at the end is anchored.
    note(key: string, knownMs: number, anchorMs: number): void {
      if (knownMs > 0) firstKnownMs ??= knownMs;
      if (knownMs === 0 && anchorMs === 0) leadingUntimed.add(key);
      else leadingUntimed.delete(key);
    },
    apply(merged: Map<string, EndedLane>): void {
      for (const key of leadingUntimed) {
        const lane = merged.get(key);
        if (lane?.sortMs === 0 && firstKnownMs !== undefined) merged.set(key, { ...lane, sortMs: firstKnownMs });
      }
    },
  };
}

function mergeEndedLanes(
  localMachine: string, attempts: readonly AttemptRow[], liveFleet: ReadonlySet<string>,
  localIdentities: readonly AgentIdentityRecord[], liveLocal: LiveHerdrAgents,
  rosterNames: ReadonlyMap<string, string>, herdrEnded: ReadonlyMap<string, number>, openAttempts: readonly OpenAttempt[],
): EndedLane[] {
  const { shown, hidden } = splitByOpenName(attempts, openAttempts);
  const untimed = rowOrderAnchor();
  const localBySession = new Map<string, { record: AgentIdentityRecord; order: number }>();
  for (const [index, record] of localIdentities.entries()) {
    const sessionId = record.tuple.value.toLowerCase();
    const prev = localBySession.get(sessionId);
    if (prev === undefined || (prev.record.lastName === undefined && record.lastName !== undefined)) localBySession.set(sessionId, { record, order: index + 1 });
  }
  const merged = new Map<string, EndedLane>();
  const formatTime = (ms: number | undefined): string | undefined => ms === undefined ? undefined : new Date(ms).toISOString().replace(/\.\d{3}Z$/u, "Z");
  let anchorMs = 0;
  for (const attempt of shown) {
    const key = attemptKey(attempt);
    const localEntry = attempt.machine === localMachine ? localBySession.get(attempt.sessionId) : undefined;
    if (liveFleet.has(attempt.sessionId) || (attempt.machine === localMachine
      && (liveLocal.sessionIds.has(attempt.sessionId) || (localEntry !== undefined && isLiveRecord(localEntry.record, liveLocal, liveFleet))))) continue;
    const endedMs = attempt.endedAtMs ?? (attempt.machine === localMachine ? herdrEnded.get(attempt.sessionId) : undefined);
    const knownMs = endedMs ?? localEntry?.record.launchProcess?.startedAtMs ?? 0;
    if (knownMs > anchorMs) anchorMs = knownMs;
    untimed.note(key, knownMs, anchorMs);
    const localRecord = localEntry?.record;
    merged.set(key, {
      name: attempt.name, machine: attempt.machine, kind: attempt.kind, sessionId: attempt.sessionId,
      workingDirectory: attempt.workingDirectory,
      endedAt: formatTime(endedMs), sortMs: knownMs > 0 ? knownMs : anchorMs, attemptRowId: attempt.rowid, identityOrder: localEntry?.order ?? 0,
      model: attempt.model ?? recordedText(localRecord?.launchSettings?.model),
      effort: attempt.effort ?? recordedText(localRecord?.launchSettings?.effort),
      parentName: attempt.parentName, parentNode: attempt.parentNode,
    });
  }
  untimed.apply(merged);
  for (const [sessionId, { record, order }] of localBySession.entries()) {
    const key = `${localMachine}:${record.agentKind}:${sessionId}`;
    if (merged.has(key) || hidden.has(key) || isLiveRecord(record, liveLocal, liveFleet)) continue;
    const endedMs = herdrEnded.get(sessionId);
    merged.set(key, {
      name: record.lastName?.trim() || rosterNames.get(record.cairnAgentId) || "(unnamed)",
      machine: localMachine, kind: record.agentKind, sessionId, endedAt: formatTime(endedMs),
      sortMs: endedMs ?? record.launchProcess?.startedAtMs ?? 0, attemptRowId: 0, identityOrder: order,
      model: recordedText(record.launchSettings?.model), effort: recordedText(record.launchSettings?.effort),
    });
  }
  return [...merged.values()]
    .sort((left, right) => right.sortMs - left.sortMs || right.attemptRowId - left.attemptRowId
      || right.identityOrder - left.identityOrder || left.sessionId.localeCompare(right.sessionId))
    .slice(0, MAX_RECENT_LANES);
}

function resolveEndedMarkerDirectory(environment: NodeJS.ProcessEnv): string {
  const home = (process.platform === "win32" ? environment.USERPROFILE || environment.HOME : environment.HOME) || homedir();
  return join(home, ...STATE_HOME_FALLBACK_SEGMENTS, CONFIG_DIRECTORY_NAME);
}

async function readRecordSources(config: CairnConfig, environment: NodeJS.ProcessEnv, attempts: LaneAttempts) {
  const dispatchRosterPath = resolveDispatchRosterPath(config.fleet.dispatchRosterPath, environment);
  const identitiesPath = resolveAgentIdentitiesPath(dispatchRosterPath);
  const issues: SourceIssue[] = [];
  let records: readonly AgentIdentityRecord[] = [];
  if (!existsSync(identitiesPath)) issues.push({ label: "agent-identities.json missing", failed: false });
  else {
    const identities = await readAgentIdentities(identitiesPath);
    if (identities.kind === "unreadable") return { error: `agent identities unreadable: ${identities.reason}` } as const;
    records = identities.records;
  }
  const [roster, ended] = await Promise.all([readRosterNames(dispatchRosterPath), readHerdrEndedTimes(resolveEndedMarkerDirectory(environment))]);
  for (const issue of [attempts.issue, attempts.seenIssue, roster.issue, ended.issue]) if (issue !== undefined) issues.push(issue);
  return { records, attempts, rosterNames: roster.names, herdrEnded: ended.endedBySession, issues } as const;
}

/** A reopen is relayed, which a paid conversation refuses; a record that cannot be read refuses it too. */
function reopenLine(lane: EndedLane, config: CairnConfig, warn: (line: string) => void): string {
  const folder = lane.machine === config.daemon.nodeId && config.connector !== undefined
    ? paidConversationsPath(config.connector.paths.stateRoot) : undefined;
  try {
    if (recordedPaidKey(folder, lane.sessionId) !== null) return "   paid key: Resume it in Cairn Web";
  } catch (error: unknown) {
    warn(error instanceof Error ? error.message : String(error));
    return "   paid key: Resume it in Cairn Web";
  }
  return `   reopen template: ${reopenCommand(lane)}`;
}

export async function runLaneRecentCommand(args: readonly string[], options: LaneRecentOptions): Promise<number> {
  if (args.length === 2 && args[0] === "recent" && args[1] === "--help") { options.print(LANE_RECENT_USAGE); return 0; }
  if (args.length !== 1 || args[0] !== "recent") { options.warn(LANE_RECENT_USAGE); return 2; }
  let config: CairnConfig;
  try { config = await (options.readConfig?.() ?? loadConfig({ environment: options.environment })); }
  catch (error: unknown) {
    options.warn(`cairn: ${error instanceof ConfigResolutionError ? error.message : "could not load Cairn config"}`);
    return 1;
  }
  const attempts = await loadSavedLaneAttempts(config, options);
  if ("error" in attempts) { options.warn(`cairn: ${attempts.error}`); return 1; }
  let liveLocal: LiveHerdrAgents;
  try { liveLocal = await (options.readLiveAgents ?? readLiveHerdrAgents)(config); }
  catch (error: unknown) {
    const reason = error instanceof Error && error.message.trim().length > 0 ? error.message.trim() : "unknown error";
    options.warn(`cairn: live Herdr agents unavailable: ${reason}`);
    return 1;
  }
  const sources = await readRecordSources(config, options.environment, attempts);
  if ("error" in sources) { options.warn(`cairn: ${sources.error}`); return 1; }
  if (sources.issues.length > 0) options.warn(`cairn: unavailable sources: ${sources.issues.map((issue) => issue.label).join(", ")}`);
  const lanes = mergeEndedLanes(
    config.daemon.nodeId, sources.attempts.ended, sources.attempts.liveSessions,
    sources.records, liveLocal, sources.rosterNames, sources.herdrEnded, sources.attempts.open,
  );
  if (lanes.length === 0) {
    if (sources.issues.length === 0) { options.print("No recently ended lanes found."); return 0; }
    return sources.issues.some((issue) => issue.failed) ? 1 : 0;
  }
  for (const [index, lane] of lanes.entries()) {
    options.print(`${index + 1}. ${lane.name}  ${lane.kind}  ${lane.machine}  ${lane.endedAt ?? "-"}`);
    options.print(`   folder:          ${lane.workingDirectory ?? "-"}`);
    options.print(`   session:         ${lane.sessionId}`);
    options.print(reopenLine(lane, config, options.warn));
  }
  return 0;
}
