import { isDirectedCrew, listedAgents, parentWalk, roleOf, type ListedAgent } from "./agent-chain.ts";
import type { FeedConsumer } from "./feed/index.ts";
import { directorNoticeTarget } from "./operator-ask-delivery.ts";
import type { DirectorDesignation } from "./operator-asks.ts";
import { displayNameOf } from "./sender-identity.ts";
import { confirmedMembers } from "./tracked-work-attention.ts";
import { directedProject } from "./tracked-work-keel-notices.ts";
import { ticketIndex } from "./tracked-work-owners.ts";
import { loadItemEvidence } from "./tracked-work-read.ts";
import { newestConfirmed, refKey } from "./tracked-work-state.ts";
import type { TrackedWorkStore } from "./tracked-work-store.ts";
import type { ReportPrompts } from "./router/report-prompts.ts";
import type { SpawnParentResolution, StartSource } from "./spawn/index.ts";

export type CrewNoticeSubject = Readonly<{ node?: string | undefined; name?: string | undefined; agentId?: string | undefined; ticket?: string | undefined; tickets?: readonly string[] | undefined }>;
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

type ProjectCrew = Readonly<{ kind: "found"; index: number | undefined; directed: boolean; name: string } | { kind: "none" | "unread" }>;
type ProjectEntry = Readonly<{ item: ReturnType<TrackedWorkStore["listItems"]>[number]; evidence: ReturnType<typeof loadItemEvidence> }>;

function projectCandidate(agents: readonly ListedAgent[], store: TrackedWorkStore, { item, evidence }: ProjectEntry,
  names: readonly string[], crews: readonly string[]): Extract<ProjectCrew, { kind: "found" }> | undefined {
  const matching = names.filter(candidate => directedProject(store, item, evidence, undefined, [candidate], {}));
  const name = matching.length === 1 ? matching[0] : undefined;
  if (name === undefined) return undefined;
  const matches = agents.flatMap((agent, index) => agent.herdrName === name ? [index] : []);
  const index = matches.length === 1 && roleOf(agents[matches[0]!]!) === "orchestrator" ? matches[0] : undefined;
  return { kind: "found", index, name, directed: directedProject(store, item, evidence, name, crews, {}) };
}

function projectCrew(agents: readonly ListedAgent[], store: TrackedWorkStore, tickets: readonly string[], crews: readonly string[]): ProjectCrew {
  const items = store.listItems().filter(item => item.abandonment === null).map(item => ({ item, evidence: loadItemEvidence(store, item) }));
  const unread = items.some(({ evidence }) => confirmedMembers(evidence) === null && newestConfirmed(evidence.project)?.outcome !== "absent"
    && newestConfirmed(evidence.membership)?.outcome !== "absent");
  const issueOf = ticketIndex(items), names = [...new Set(items.flatMap(({ item }) => item.orchestratorName === undefined ? [] : [item.orchestratorName]))];
  for (const ticket of tickets) {
    const issue = issueOf(ticket);
    const projects = issue === undefined ? [] : items.filter(({ evidence }) => confirmedMembers(evidence)?.some(member => refKey(member.issueRef) === refKey(issue)));
    for (const project of projects) {
      const found = projectCandidate(agents, store, project, names, crews);
      if (found !== undefined) return found;
    }
  }
  return { kind: unread ? "unread" : "none" };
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

function projectForNotice(agents: readonly ListedAgent[], subject: CrewNoticeSubject,
  store: TrackedWorkStore | undefined, crews: readonly string[], agentIndex: number | undefined): ProjectCrew {
  const tickets = subject.tickets ?? (subject.ticket === undefined ? [] : [subject.ticket]);
  if (tickets.length === 0 || agentIndex !== undefined) return { kind: "none" };
  return store === undefined ? { kind: "unread" } : projectCrew(agents, store, tickets, crews);
}

function needsMoreEvidence(project: ProjectCrew, missingRoster: boolean, ambiguous: boolean): boolean {
  return project.kind !== "found" && (missingRoster || ambiguous || project.kind === "unread");
}

export function crewNoticeTargets(feed: Feed, subject: CrewNoticeSubject, readDirector: () => DirectorDesignation | null,
  readCrews: () => readonly string[], store: TrackedWorkStore | undefined, diagnostics: (error: unknown) => void): CrewNoticeResult {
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
  const project = projectForNotice(agents, subject, store, crews, agentIndex);
  const crewIndex = agentIndex ?? (project.kind === "found" ? project.index : undefined);
  const row = crewIndex === undefined ? undefined : roster[crewIndex];
  const crew = row?.message.sessionId == null ? undefined : { nodeId: row.nodeId, sessionId: row.message.sessionId, occurrenceId: row.message.occurrenceId };
  const unknown = agentIndex === undefined && project.kind !== "found";
  const missingCrew = project.kind === "found" && crew === undefined ? project.name : undefined;
  if (unread || needsMoreEvidence(project, missingRoster, source.ambiguous)) return { crew, directed: false, unknown, unread: true, missingCrew };
  const directed = project.kind === "found" ? project.directed : agentIndex !== undefined && isDirectedCrew([agents[agentIndex]!], [0], crews);
  return { crew, director: unknown || directed ? director : undefined, directed, unknown, unread: false, missingCrew };
}

export function sendDecisionStartNotice(parent: Exclude<SpawnParentResolution, { kind: "refused" }>, source: StartSource | undefined,
  key: string, late: boolean, wanted: (() => boolean) | undefined, recipients: (subject: CrewNoticeSubject) => CrewNoticeResult,
  reports: Pick<ReportPrompts, "submitNotice">, diagnostics: (error: unknown) => void): void {
  const subject = parent.kind === "grouped" ? { node: parent.parentNode, agentId: parent.parentAgentId, ticket: key }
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
          const current = recipients(subject)[audience];
          return (wanted?.() ?? true) && current?.nodeId === target.nodeId && current.sessionId === target.sessionId
            && current.occurrenceId === target.occurrenceId;
        } catch (error) { diagnostics(error); return false; }
      }, written: () => undefined, settled: () => undefined,
    });
  }
  if (targets.crew === undefined && targets.director === undefined) diagnostics(`Decision start notice for ${key} not sent: ${targets.unread ? "crew information unreadable" : !targets.unknown && !targets.directed ? "foreign crew unavailable" : "no receiver available"}`);
  else if (targets.missingCrew !== undefined && targets.director !== undefined) diagnostics(`Decision start notice for ${key} not sent to crew: receiver unavailable`);
  else if (targets.directed && targets.director === undefined) diagnostics(`Decision start notice for ${key} not sent to director: receiver unavailable`);
}
