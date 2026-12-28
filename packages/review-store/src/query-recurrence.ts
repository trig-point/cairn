import type { DatabaseSync } from "node:sqlite";
import type { RecurrenceFilters } from "@cairn/contract/review-history-tools";
import { activeReviewRoundClause, queryReviewDispositions, selectRepo } from "./query-review.ts";
import { repoDisplaySpellings, storedRepoCounts } from "./repo-key.ts";
import { readRepoLinks } from "./repository-links.ts";
import { findingClusterKey } from "./round/projection.ts";
import type { HistoryRead } from "./types.ts";
import type { StoredClusterDisposition } from "./write-disposition.ts";

export interface WarnedRecurrenceEvent {
  readonly type: "warned-recurrence";
  readonly repo: string;
  readonly workUnit: string;
  readonly familyId: string;
  readonly clusterKey: string;
  readonly findingId: string;
  readonly recordedAt: string;
}

interface ReviewRecurrenceCoverage {
  readonly roundsRecordedInWindow: number;
  readonly findingsInWindow: number;
  readonly untaggedFindings: number;
  readonly windowEmpty: boolean;
}

interface ReviewRecurrenceWindow {
  readonly from: string;
  readonly to: string;
}

interface ReviewRecurrenceCounts {
  readonly memberCount: number;
  readonly prCount: number;
  readonly observationCount: number;
}

interface ReviewRecurrencePrCount {
  readonly pr: string;
  readonly windowedMemberCount: number;
  readonly allTimeMemberCount: number;
  readonly seats: readonly string[];
  readonly firstSeenAt: string;
  readonly lastSeenAt: string;
}

interface ReviewRecurrenceCluster {
  readonly repo: string;
  readonly clusterKey: string;
  readonly windowed: ReviewRecurrenceCounts;
  readonly allTime: ReviewRecurrenceCounts;
  readonly membersByPr: readonly ReviewRecurrencePrCount[];
  readonly disposition: StoredClusterDisposition | null;
  readonly lastSeenAt: string;
}

export type ReviewRecurrenceReport =
  | {
      readonly status: "no-data";
      readonly state: "NO_DATA";
      readonly window: ReviewRecurrenceWindow;
      readonly coverage: ReviewRecurrenceCoverage;
      readonly clusters: readonly [];
      readonly warnedRecurrences: readonly WarnedRecurrenceEvent[];
    }
  | {
      readonly status: "ok";
      readonly state: "OK";
      readonly window: ReviewRecurrenceWindow;
      readonly coverage: ReviewRecurrenceCoverage;
      readonly clusters: readonly ReviewRecurrenceCluster[];
      readonly warnedRecurrences: readonly WarnedRecurrenceEvent[];
    };

interface RecurrenceRoundRow {
  recorded_at: string;
}

interface RecurrenceFindingRow {
  round_key: string;
  correlation_id: string;
  repo: string;
  recorded_at: string;
  finding_id: string;
  assessment: string;
  summary: string;
  locations_json: string;
  seat_id: string | null;
  warned_family_id: string | null;
}

interface RecurrenceFindingEntry {
  readonly roundKey: string;
  readonly findingId: string;
  readonly repo: string;
  readonly correlationId: string;
  readonly recordedAt: string;
  readonly assessment: string;
  readonly clusterKey: string;
  readonly seats: Set<string>;
  readonly warnedFamilyId: string | null;
}

interface RecurrenceMemberDraft {
  readonly correlationId: string;
  readonly seats: Set<string>;
  firstSeenAt: string;
  lastSeenAt: string;
  windowed: boolean;
}

interface RecurrenceClusterDraft {
  readonly repo: string;
  readonly clusterKey: string;
  readonly members: Map<string, RecurrenceMemberDraft>;
  readonly observationRoundKeys: Set<string>;
  readonly windowedObservationRoundKeys: Set<string>;
  lastSeenAt: string;
}

function recurrenceEntryInWindow(recordedAt: string, window: ReviewRecurrenceWindow): boolean {
  const instant = Date.parse(recordedAt);
  return instant >= Date.parse(window.from) && instant <= Date.parse(window.to);
}

function recurrenceEntriesFromRows(rows: readonly RecurrenceFindingRow[]): RecurrenceFindingEntry[] {
  const entriesByFinding = new Map<string, RecurrenceFindingEntry>();
  for (const row of rows) {
    const entryKey = `${row.round_key}\u0000${row.finding_id}`;
    const existingEntry = entriesByFinding.get(entryKey);
    if (existingEntry !== undefined) {
      if (row.seat_id !== null) existingEntry.seats.add(row.seat_id);
      continue;
    }
    const locations = JSON.parse(row.locations_json) as string[];
    entriesByFinding.set(entryKey, {
      roundKey: row.round_key,
      findingId: row.finding_id,
      repo: row.repo,
      correlationId: row.correlation_id,
      recordedAt: row.recorded_at,
      assessment: row.assessment,
      clusterKey: findingClusterKey({summary: row.summary, locations}),
      seats: row.seat_id === null ? new Set<string>() : new Set([row.seat_id]),
      warnedFamilyId: row.warned_family_id,
    });
  }
  return [...entriesByFinding.values()];
}

function separateWarnedRecurrences(
  entries: readonly RecurrenceFindingEntry[],
): {organicEntries: RecurrenceFindingEntry[]; warnedRecurrences: WarnedRecurrenceEvent[]} {
  const organicEntries: RecurrenceFindingEntry[] = [];
  const warnedRecurrences: WarnedRecurrenceEvent[] = [];
  for (const entry of entries) {
    const familyId = entry.assessment === "accepted" ? entry.warnedFamilyId : null;
    if (familyId === null) {
      organicEntries.push(entry);
      continue;
    }
    warnedRecurrences.push({
      type: "warned-recurrence",
      repo: entry.repo,
      workUnit: entry.correlationId,
      familyId,
      clusterKey: entry.clusterKey,
      findingId: entry.findingId,
      recordedAt: entry.recordedAt,
    });
  }
  return {organicEntries, warnedRecurrences};
}

function recurrenceClustersFromEntries(
  entries: readonly RecurrenceFindingEntry[],
  window: ReviewRecurrenceWindow,
): Map<string, RecurrenceClusterDraft> {
  const clustersByIdentity = new Map<string, RecurrenceClusterDraft>();
  for (const entry of entries) {
    if (entry.assessment !== "accepted") continue;
    const clusterMapKey = `${entry.repo}\u0000${entry.clusterKey}`;
    let cluster = clustersByIdentity.get(clusterMapKey);
    if (cluster === undefined) {
      cluster = {
        repo: entry.repo,
        clusterKey: entry.clusterKey,
        members: new Map(),
        observationRoundKeys: new Set(),
        windowedObservationRoundKeys: new Set(),
        lastSeenAt: entry.recordedAt,
      };
      clustersByIdentity.set(clusterMapKey, cluster);
    } else if (entry.recordedAt > cluster.lastSeenAt) {
      cluster.lastSeenAt = entry.recordedAt;
    }
    cluster.observationRoundKeys.add(entry.roundKey);
    if (recurrenceEntryInWindow(entry.recordedAt, window)) {
      cluster.windowedObservationRoundKeys.add(entry.roundKey);
    }
    let member = cluster.members.get(entry.correlationId);
    if (member === undefined) {
      member = {
        correlationId: entry.correlationId,
        seats: new Set(entry.seats),
        firstSeenAt: entry.recordedAt,
        lastSeenAt: entry.recordedAt,
        windowed: recurrenceEntryInWindow(entry.recordedAt, window),
      };
      cluster.members.set(entry.correlationId, member);
      continue;
    }
    for (const seat of entry.seats) member.seats.add(seat);
    if (entry.recordedAt < member.firstSeenAt) member.firstSeenAt = entry.recordedAt;
    if (entry.recordedAt > member.lastSeenAt) member.lastSeenAt = entry.recordedAt;
    if (recurrenceEntryInWindow(entry.recordedAt, window)) member.windowed = true;
  }
  return clustersByIdentity;
}

function recurrenceClusterReports(
  clusters: readonly RecurrenceClusterDraft[],
  dispositionsByCluster: ReadonlyMap<string, StoredClusterDisposition>,
): ReviewRecurrenceCluster[] {
  return clusters
    .map((cluster) => {
      const members = [...cluster.members.values()];
      const windowedMembers = members.filter((member) => member.windowed);
      const membersByPr = members
        .map((member) => ({
          pr: member.correlationId,
          windowedMemberCount: member.windowed ? 1 : 0,
          allTimeMemberCount: 1,
          seats: [...member.seats].sort((left, right) => left.localeCompare(right)),
          firstSeenAt: member.firstSeenAt,
          lastSeenAt: member.lastSeenAt,
        }))
        .sort((left, right) => left.pr.localeCompare(right.pr));
      const disposition = dispositionsByCluster.get(`${cluster.repo}\u0000${cluster.clusterKey}`) ?? null;
      const allTimeCounts = {
        memberCount: members.length,
        prCount: members.length,
        observationCount: cluster.observationRoundKeys.size,
      };
      const windowedCounts = {
        memberCount: windowedMembers.length,
        prCount: windowedMembers.length,
        observationCount: cluster.windowedObservationRoundKeys.size,
      };
      return {
        repo: cluster.repo,
        clusterKey: cluster.clusterKey,
        windowed: windowedCounts,
        allTime: allTimeCounts,
        membersByPr,
        disposition,
        lastSeenAt: cluster.lastSeenAt,
      } satisfies ReviewRecurrenceCluster;
    })
    .sort((left, right) => left.clusterKey.localeCompare(right.clusterKey) || left.repo.localeCompare(right.repo));
}

function recurrenceWindow(filters: RecurrenceFilters, now: string): ReviewRecurrenceWindow {
  const end = Date.parse(filters.to ?? now);
  const start = filters.from === undefined ? end - (filters.windowDays ?? 30) * 86_400_000 : Date.parse(filters.from);
  if (start > end) throw new Error("from must not be later than to");
  return { from: new Date(start).toISOString(), to: new Date(end).toISOString() };
}

export function queryReviewRecurrence(
  database: DatabaseSync, history: HistoryRead, filters: RecurrenceFilters, now: string,
): ReviewRecurrenceReport {
  const window = recurrenceWindow(filters, now);
  const recurrenceRoundClauses = [activeReviewRoundClause("rr")];
  const repoSpellings = filters.repo === undefined ? [] : selectRepo(database, filters.repo);
  if (filters.repo !== undefined) recurrenceRoundClauses.unshift(`rr.repo IN (${repoSpellings.map(() => "?").join(", ")})`);
  const roundWhere = `WHERE ${recurrenceRoundClauses.join(" AND ")}`;
  const roundParams = repoSpellings;
  const roundRows = database
    .prepare(
      `SELECT rr.recorded_at
         FROM review_round rr
         ${roundWhere}
        ORDER BY rr.recorded_at, rr.round_key`,
    )
    .all(...roundParams) as unknown as RecurrenceRoundRow[];
  const windowRoundRows = roundRows.filter(
    (row) => recurrenceEntryInWindow(row.recorded_at, window),
  );

  const findingRows = database
    .prepare(
      `SELECT rr.round_key, rr.correlation_id, rr.repo, rr.recorded_at,
              rf.finding_id, rf.assessment, rf.summary, rf.locations_json, rfs.seat_id,
              rf.warned_family_id
         FROM review_round rr
         JOIN review_finding rf ON rf.round_key = rr.round_key
         LEFT JOIN review_finding_source rfs
           ON rfs.round_key = rf.round_key AND rfs.finding_id = rf.finding_id
         ${roundWhere}
        ORDER BY rr.recorded_at, rr.round_key, rf.finding_id, rfs.seat_id`,
    )
    .all(...roundParams) as unknown as RecurrenceFindingRow[];

  const displayBySpelling = repoDisplaySpellings(storedRepoCounts(database), readRepoLinks(database));
  const displayRepo = (repo: string) => displayBySpelling.get(repo) ?? repo;
  const findingEntries = recurrenceEntriesFromRows(findingRows).map((entry) => ({...entry, repo: displayRepo(entry.repo)}));
  const acceptedWindowFindingEntries = findingEntries.filter(
    (entry) => entry.assessment === "accepted" && recurrenceEntryInWindow(entry.recordedAt, window),
  );
  const dispositionsByCluster = new Map<string, StoredClusterDisposition>();
  // The latest disposition across aliases wins, with repository spelling breaking timestamp ties.
  const dispositionsOldestFirst = queryReviewDispositions(database, history, { repo: filters.repo, asOf: window.to }, now).sort(
    (left, right) =>
      left.recordedAt !== right.recordedAt
        ? left.recordedAt < right.recordedAt ? -1 : 1
        : left.repo < right.repo ? -1 : left.repo > right.repo ? 1 : 0,
  );
  for (const disposition of dispositionsOldestFirst) {
    const { identityKeyStatus, dismissalStatus, recordedAt, ...stored } = disposition;
    dispositionsByCluster.set(`${displayRepo(disposition.repo)}\u0000${disposition.clusterKey}`,
      { ...stored, identityKeyStatus, dismissalStatus, recordedAt });
  }
  const untaggedFindings = acceptedWindowFindingEntries.filter((entry) => {
    const disposition = dispositionsByCluster.get(`${entry.repo}\u0000${entry.clusterKey}`);
    return disposition === undefined ||
      (disposition.identityKeyStatus === "current" && disposition.familyLabel === null);
  }).length;
  const {organicEntries, warnedRecurrences} = separateWarnedRecurrences(findingEntries);

  if (roundRows.length === 0) {
    return {
      status: "no-data",
      state: "NO_DATA",
      window,
      coverage: {
        roundsRecordedInWindow: 0,
        findingsInWindow: acceptedWindowFindingEntries.length,
        untaggedFindings,
        windowEmpty: true,
      },
      clusters: [],
      warnedRecurrences,
    };
  }

  const clusters = recurrenceClusterReports(
    [...recurrenceClustersFromEntries(organicEntries, window).values()],
    dispositionsByCluster,
  );

  return {
    status: "ok",
    state: "OK",
    window,
    coverage: {
      roundsRecordedInWindow: windowRoundRows.length,
      findingsInWindow: acceptedWindowFindingEntries.length,
      untaggedFindings,
      windowEmpty: windowRoundRows.length === 0,
    },
    clusters,
    warnedRecurrences,
  };
}
