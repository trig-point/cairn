import { isDirectedCrew, listedAgents, parentWalk, roleOf } from "./agent-chain.ts";
import type { FeedConsumer } from "./feed/index.ts";
import { directorNoticeTarget } from "./operator-ask-delivery.ts";
import type { DirectorDesignation } from "./operator-asks.ts";
import { displayNameOf } from "./sender-identity.ts";
import { confirmedMembers } from "./tracked-work-attention.ts";
import { directedProject, projectCrewOf } from "./tracked-work-keel-notices.ts";
import { claimsFromRoster, ticketIndex, type FleetReading } from "./tracked-work-owners.ts";
import { neglectWindows, type ConnectionPolicy } from "./tracked-work-page.ts";
import { loadItemEvidence } from "./tracked-work-read.ts";
import { newestConfirmed, refKey } from "./tracked-work-state.ts";
import type { TrackedWorkStore } from "./tracked-work-store.ts";
import type { ReportPrompts } from "./router/report-prompts.ts";
import type { SpawnParentResolution, StartSource } from "./spawn/index.ts";

export type CrewNoticeSubject = Readonly<{ node?: string | undefined; name?: string | undefined; agentId?: string | undefined; ticket?: string | undefined; tickets?: readonly string[] | undefined; crewName?: string | undefined }>;
export type CrewNoticeResult = Readonly<{
  crew?: NonNullable<ReturnType<typeof directorNoticeTarget>> | undefined;
  director?: NonNullable<ReturnType<typeof directorNoticeTarget>> | undefined;
  directed: boolean;
  unknown: boolean;
  unread: boolean;
  missingCrew?: string | undefined;
}>;

type Feed = Parameters<typeof directorNoticeTarget>[0] & Pick<FeedConsumer, "absenceProvenFor" | "parentRefAbsent" | "parentRosterUnread" | "availability">;
type Roster = ReturnType<Feed["getRoster"]>;

function noticeSource(roster: Roster, subject: CrewNoticeSubject): Readonly<{ index: number | undefined; ambiguous: boolean }> {
  const matches = roster.flatMap((row, index) => (subject.node === undefined || row.nodeId === subject.node)
    && (subject.agentId !== undefined ? row.message.agentId === subject.agentId
      : subject.name !== undefined && displayNameOf(row.message) === subject.name) ? [index] : []);
  const ambiguous = matches.length > 1;
  return { index: matches.length === 1 && !ambiguous ? matches[0] : undefined, ambiguous };
}

type ProjectCrew = Readonly<{ kind: "found"; target: CrewNoticeResult["crew"]; directed: boolean; name: string } | { kind: "none" | "unread" }>;
type ProjectReaders = Readonly<{ fleet: () => FleetReading; policyFor: (connectionId: string) => ConnectionPolicy }>;

function unreadProjectParent(feed: Feed, evidence: ReturnType<typeof loadItemEvidence>, claims: ReturnType<typeof claimsFromRoster>, issueOf: ReturnType<typeof ticketIndex>): boolean {
  const members = new Set((confirmedMembers(evidence) ?? []).map(member => refKey(member.issueRef)));
  return claims.some(({ lane, ticketKey }) => {
    const issue = issueOf(ticketKey);
    return issue !== undefined && members.has(refKey(issue)) && feed.parentRosterUnread(lane.node, lane.agentId);
  });
}

function projectCrew(feed: Feed, store: TrackedWorkStore, tickets: readonly string[], crews: readonly string[], readers: ProjectReaders): ProjectCrew {
  const items = store.listItems().filter(item => item.abandonment === null).map(item => ({ item, evidence: loadItemEvidence(store, item) }));
  const unread = items.some(({ evidence }) => confirmedMembers(evidence) === null && newestConfirmed(evidence.project)?.outcome !== "absent"
    && newestConfirmed(evidence.membership)?.outcome !== "absent");
  const issueOf = ticketIndex(items);
  let foundProject = false, uncertain = false, reading: FleetReading | undefined;
  for (const ticket of tickets) {
    const issue = issueOf(ticket);
    const projects = issue === undefined ? [] : items.filter(({ evidence }) => confirmedMembers(evidence)?.some(member => refKey(member.issueRef) === refKey(issue)));
    for (const { item, evidence } of projects) {
      foundProject = true;
      const fleet = reading ??= readers.fleet(), claims = () => claimsFromRoster(fleet.roster, fleet.stamping, issueOf);
      const result = projectCrewOf({ item, evidence, evaluatedAt: Date.now(), policy: readers.policyFor(item.projectRef.connectionId) }, neglectWindows(), fleet, claims);
      if (result.kind === "unknown") { uncertain = true; continue; }
      if (result.kind === "none") { uncertain ||= fleet.notReporting.size > 0 || unreadProjectParent(feed, evidence, claims(), issueOf); continue; }
      return { kind: "found", name: result.name, target: result.kind === "running" ? result.target : undefined,
        directed: directedProject(store, item, evidence, result.name, crews, {}) };
    }
  }
  return { kind: uncertain || (!foundProject && unread) ? "unread" : "none" };
}

function rosterUnread(feed: Feed, subject: CrewNoticeSubject, source: ReturnType<typeof noticeSource>,
  walk: ReturnType<typeof parentWalk> | undefined, agentIndex: number | undefined): boolean {
  if (agentIndex !== undefined) return false;
  if (source.index !== undefined) return walk?.end === "unknown" || walk?.end === "circle";
  if (subject.name === undefined && subject.agentId === undefined) return false;
  if (subject.node !== undefined) return !feed.absenceProvenFor(subject.node);
  const machines = feed.availability();
  return machines.size === 0 || [...machines.keys()].some(node => !feed.absenceProvenFor(node));
}

function projectForNotice(feed: Feed, subject: CrewNoticeSubject, store: TrackedWorkStore | undefined, crews: readonly string[],
  agentIndex: number | undefined, readers: ProjectReaders | undefined): ProjectCrew {
  const tickets = subject.tickets ?? (subject.ticket === undefined ? [] : [subject.ticket]);
  if (tickets.length === 0 || agentIndex !== undefined || subject.crewName !== undefined) return { kind: "none" };
  return store === undefined || readers === undefined ? { kind: "unread" } : projectCrew(feed, store, tickets, crews, readers);
}

export function crewNoticeTargets(feed: Feed, subject: CrewNoticeSubject, readDirector: () => DirectorDesignation | null,
  readCrews: () => readonly string[], store: TrackedWorkStore | undefined, diagnostics: (error: unknown) => void, readers?: ProjectReaders): CrewNoticeResult {
  const roster = feed.getRoster({ completedOnly: true });
  const agents = listedAgents(roster).map((agent, index) => feed.parentRosterUnread(roster[index]!.nodeId, roster[index]!.message.agentId)
    ? { ...agent, linksUnreadable: true } : agent);
  let director: ReturnType<typeof directorNoticeTarget>, directorUnread = false;
  try { director = directorNoticeTarget(feed, readDirector()); }
  catch (error) { diagnostics(error); diagnostics("Director notice not sent: designation could not be read"); directorUnread = true; }
  const source = noticeSource(roster, subject);
  if (source.index !== undefined && director !== undefined && roster[source.index]!.nodeId === director.nodeId
    && roster[source.index]!.message.sessionId === director.sessionId) return { director, directed: true, unknown: false, unread: false };
  const walk = source.index === undefined ? undefined : parentWalk(agents, source.index, ref => feed.parentRefAbsent(ref));
  const agentIndex = walk?.chain.find(index => roleOf(agents[index]!) === "orchestrator");
  let crews: readonly string[] = [], unread = directorUnread;
  try { crews = readCrews(); } catch (error) {
    diagnostics(error); diagnostics("Director notice not sent: crew list could not be read");
    unread = true;
  }
  const missingRoster = rosterUnread(feed, subject, source, walk, agentIndex);
  let project: ProjectCrew;
  try { project = projectForNotice(feed, subject, store, crews, agentIndex, readers); }
  catch (error) { diagnostics(error); project = { kind: "unread" }; }
  return finishCrewNotice({ agents, roster, agentIndex, project, subject, missingRoster, ambiguous: source.ambiguous, unread, director, crews });
}

function missingCrewName(project: ProjectCrew, agentIndex: number | undefined, agents: ReturnType<typeof listedAgents>, subject: CrewNoticeSubject): string | undefined {
  if (project.kind === "found") return project.name;
  if (agentIndex !== undefined) return agents[agentIndex]!.herdrName;
  return subject.crewName;
}

function finishCrewNotice({ agents, roster, agentIndex, project, subject, missingRoster, ambiguous, unread, director, crews }: Readonly<{
  agents: ReturnType<typeof listedAgents>; roster: Roster; agentIndex: number | undefined; project: ProjectCrew; subject: CrewNoticeSubject;
  missingRoster: boolean; ambiguous: boolean; unread: boolean; director: ReturnType<typeof directorNoticeTarget>; crews: readonly string[];
}>): CrewNoticeResult {
  const row = agentIndex === undefined ? undefined : roster[agentIndex];
  const crew = project.kind === "found" ? project.target : row?.message.sessionId == null ? undefined : { nodeId: row.nodeId, sessionId: row.message.sessionId, occurrenceId: row.message.occurrenceId };
  const unknown = agentIndex === undefined && subject.crewName === undefined && project.kind !== "found";
  const missingCrew = crew === undefined ? missingCrewName(project, agentIndex, agents, subject) : undefined;
  if (unread || (project.kind !== "found" && subject.crewName === undefined && (missingRoster || ambiguous || project.kind === "unread"))) return { crew, directed: false, unknown, unread: true, missingCrew };
  const directed = project.kind === "found" ? project.directed : agentIndex !== undefined ? isDirectedCrew([agents[agentIndex]!], [0], crews) : subject.crewName !== undefined && crews.includes(subject.crewName);
  return { crew, director: unknown || directed ? director : undefined, directed, unknown, unread: false, missingCrew };
}

function logUnsentStart(key: string, targets: CrewNoticeResult, diagnostics: (error: unknown) => void): void {
  if (targets.crew === undefined && targets.director === undefined) diagnostics(`Decision start notice for ${key} not sent${targets.missingCrew === undefined ? "" : ` to crew ${JSON.stringify(targets.missingCrew)}`}: ${targets.unread ? "crew information unreadable" : !targets.unknown && !targets.directed ? "foreign crew unavailable" : "no receiver available"}`);
  else if (targets.missingCrew !== undefined && targets.director !== undefined) diagnostics(`Decision start notice for ${key} not sent to crew ${JSON.stringify(targets.missingCrew)}: receiver unavailable`);
  else if (targets.directed && targets.director === undefined) diagnostics(`Decision start notice for ${key} not sent to director: receiver unavailable`);
}

export function sendDecisionStartNotice(parent: Exclude<SpawnParentResolution, { kind: "refused" }>, source: StartSource | undefined,
  key: string, late: boolean, wanted: (() => boolean) | undefined, recipients: (subject: CrewNoticeSubject) => CrewNoticeResult,
  reports: Pick<ReportPrompts, "submitNotice">, diagnostics: (error: unknown) => void): void {
  const subject = parent.kind === "grouped" ? { node: parent.parentNode, agentId: parent.parentAgentId, crewName: parent.parentName, ticket: key }
    : { node: source?.machine, name: source?.agent, ticket: key };
  const targets = recipients(subject);
  const text = late ? `${key} started before a conflict with an operator decision was confirmed. Bring the proposed change to the operator.`
    : `${key} can't start because it conflicts with an operator decision. Change the ticket or bring the proposed change to the operator.`;
  for (const audience of ["crew", "director"] as const) {
    const target = targets[audience];
    if (target === undefined || (audience === "director" && target.nodeId === targets.crew?.nodeId && target.sessionId === targets.crew.sessionId)) continue;
    reports.submitNotice(target, `${text}${audience === "director" && targets.unknown ? " No crew could be determined." : ""}`, {
      wanted: () => {
        try {
          if (wanted?.() === false) return false;
          const reading = recipients(subject);
          if (reading.unread) return "wait";
          const current = reading[audience];
          return current?.nodeId === target.nodeId && current.sessionId === target.sessionId;
        } catch (error) { diagnostics(error); return "wait"; }
      }, written: () => undefined, settled: () => undefined,
    });
  }
  logUnsentStart(key, targets, diagnostics);
}
