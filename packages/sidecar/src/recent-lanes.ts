import { reopenAgentName } from "@cairn/connector";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  recentFolderKey, RECENT_FOLDERS_LIMIT, RECENT_LANES_LIMIT, type RecentLaneHistory, RECENT_LANES_PATH, UNRECORDED_LAUNCH_VALUE, agentKindAcceptsEffort,
  supportedAgentKindFor, type AgentEffortLevel, type RecentClosedLane,
} from "@cairn/contract";
import type { CairnConfig } from "@cairn/contract/config";
import type { AccessAssertionVerifier } from "./access/index.ts";
import { verifySettingsOperator } from "./settings-http.ts";
import type { ClosedLaneCandidate } from "./seen-agents.ts";
import { readFleet } from "./tracked-work-owners.ts";

export type { ClosedLaneCandidate } from "./seen-agents.ts";

const text = (value: string | null | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
};

function toEntry(
  candidate: ClosedLaneCandidate,
  liveSessions: ReadonlySet<string>,
  freshMachines: ReadonlySet<string>,
) {
  const kind = supportedAgentKindFor(candidate.kind);
  const name = text(candidate.name), machine = text(candidate.machine);
  if (kind === undefined || name === undefined || machine === undefined || !freshMachines.has(machine)) return undefined;
  if (candidate.phase !== "done") return undefined;
  const rawEnded = text(candidate.endedAt);
  const endedMs = rawEnded !== undefined && Number.isFinite(Date.parse(rawEnded)) ? Date.parse(rawEnded) : undefined;
  const rawSession = text(candidate.sessionId);
  const normalizedSession = rawSession?.toLowerCase();
  if (normalizedSession !== undefined && liveSessions.has(normalizedSession)) return undefined;
  const rawModel = text(candidate.model), rawEffort = text(candidate.effort);
  const effort = rawEffort !== undefined && agentKindAcceptsEffort(kind, rawEffort) ? rawEffort as AgentEffortLevel : null;
  const lane: RecentClosedLane = {
    name: rawSession === undefined ? name : reopenAgentName({ name, machine, sessionId: rawSession }), machine, kind, endedAt: endedMs === undefined ? null : new Date(endedMs).toISOString(),
    workingDirectory: text(candidate.workingDirectory) ?? null,
    sessionId: kind === "muse" ? null : rawSession ?? null,
    model: rawModel !== undefined && rawModel !== UNRECORDED_LAUNCH_VALUE ? rawModel : null,
    effort,
  };
  const key = normalizedSession === undefined ? `${machine}:${kind}:${name}:${candidate.order}` : `${machine}:${kind}:${normalizedSession}`;
  return { key, sortMs: endedMs ?? -1, order: candidate.order, lane, seen: candidate.seen === true };
}

export function selectRecentClosedLanes(
  candidates: readonly ClosedLaneCandidate[],
  liveSessions: ReadonlySet<string>,
  freshMachines: ReadonlySet<string>,
  limit = RECENT_LANES_LIMIT,
): RecentClosedLane[] {
  const normalizedLive = new Set([...liveSessions].map((session) => session.trim().toLowerCase()));
  for (const candidate of candidates) {
    if (candidate.phase !== "done") {
      const liveSession = text(candidate.sessionId)?.toLowerCase();
      if (liveSession !== undefined) normalizedLive.add(liveSession);
    }
  }
  const merged = new Map<string, NonNullable<ReturnType<typeof toEntry>>>();
  for (const candidate of candidates) {
    const entry = toEntry(candidate, normalizedLive, freshMachines);
    if (entry === undefined) continue;
    const previous = merged.get(entry.key);
    if (previous !== undefined && previous.seen !== entry.seen) {
      // The attempt row says what the lane was; the newer of the two ends says when it ended.
      const [row, other] = previous.seen ? [entry, previous] : [previous, entry];
      merged.set(entry.key, other.sortMs <= row.sortMs ? row : { ...row, sortMs: other.sortMs, lane: { ...row.lane, endedAt: other.lane.endedAt } });
    } else if (previous === undefined || entry.sortMs > previous.sortMs || (entry.sortMs === previous.sortMs && entry.order >= previous.order)) {
      merged.set(entry.key, entry);
    }
  }
  return [...merged.values()]
    .sort((left, right) => right.sortMs - left.sortMs || right.order - left.order)
    .slice(0, Math.min(limit, RECENT_LANES_LIMIT))
    .map((entry) => entry.lane);
}

export function readRecentLaneHistory(
  candidates: readonly ClosedLaneCandidate[],
  feed: Parameters<typeof readFleet>[0],
  limit = RECENT_LANES_LIMIT,
): RecentLaneHistory {
  const fleet = readFleet(feed, () => undefined);
  const liveSessions = new Set<string>();
  const occurrences = new Map<string, string | undefined>();
  const occurrenceKey = (machine: string, occurrence: string) => JSON.stringify([machine, occurrence]);
  for (const { nodeId, message } of fleet.roster) {
    if (message.sessionId !== null) liveSessions.add(message.sessionId);
    occurrences.set(occurrenceKey(nodeId, message.occurrenceId), message.cwd);
  }
  const dated = candidates.flatMap((candidate) => {
    if (!fleet.stamping.has(candidate.machine)) return [];
    const closed = candidate.phase === "done";
    const path = candidate.workingDirectory ?? (candidate.occurrenceId === undefined
      ? undefined : occurrences.get(occurrenceKey(candidate.machine, candidate.occurrenceId)));
    const started = Date.parse(candidate.startedAt ?? "");
    const time = Number.isFinite(started) ? started : Date.parse(closed ? candidate.endedAt ?? "" : "");
    return path === undefined || path.length === 0 || !Number.isFinite(time) ? [] : [{ machine: candidate.machine, path, time }];
  }).sort((left, right) => right.time - left.time);
  const byMachine = new Map<string, Map<string, string>>();
  for (const { machine, path } of dated) {
    const paths = byMachine.get(machine) ?? new Map<string, string>();
    const key = recentFolderKey(path);
    if (paths.size < RECENT_FOLDERS_LIMIT && !paths.has(key)) paths.set(key, path);
    byMachine.set(machine, paths);
  }
  return {
    lanes: selectRecentClosedLanes(candidates, liveSessions, fleet.stamping, limit),
    folders: Object.fromEntries([...byMachine].map(([machine, paths]) => [machine, [...paths.values()]])),
  };
}

function reply(response: ServerResponse, status: number, body: RecentLaneHistory | { error: string }): void {
  if (response.destroyed) return;
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  response.end(JSON.stringify(body));
}

export function createRecentLanesHandler(
  config: CairnConfig["sidecar"],
  readRecentLanes: () => RecentLaneHistory,
  verifier: AccessAssertionVerifier | undefined,
): (request: IncomingMessage, response: ServerResponse) => boolean {
  return (request, response) => {
    if (request.url !== RECENT_LANES_PATH) return false;
    void serve(request, response, config, readRecentLanes, verifier).catch(() => {
      if (!response.headersSent) reply(response, 503, { error: "Recent lanes unavailable" });
    });
    return true;
  };
}

async function serve(
  request: IncomingMessage, response: ServerResponse, config: CairnConfig["sidecar"],
  readRecentLanes: () => RecentLaneHistory, verifier: AccessAssertionVerifier | undefined,
): Promise<void> {
  const live = await verifySettingsOperator(request, config, verifier);
  if (!live()) return reply(response, 403, { error: "Operator sign-in required" });
  if (request.method !== "GET") return reply(response, 405, { error: "Method not allowed" });
  const history = readRecentLanes();
  return live() ? reply(response, 200, { ...history, lanes: history.lanes.slice(0, RECENT_LANES_LIMIT) }) : reply(response, 403, { error: "Operator sign-in required" });
}
