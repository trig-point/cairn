import { isDirectedCrew, listedAgents, parentChain, roleOf, type ListedAgent } from "./agent-chain.ts";
import { directorNoticeTarget } from "./operator-ask-delivery.ts";
import type { DirectorDesignation } from "./operator-asks.ts";
import { displayNameOf } from "./sender-identity.ts";
import { confirmedMembers } from "./tracked-work-attention.ts";
import { directedProject } from "./tracked-work-keel-notices.ts";
import { ticketIndex } from "./tracked-work-owners.ts";
import { loadItemEvidence } from "./tracked-work-read.ts";
import { refKey } from "./tracked-work-state.ts";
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
}>;

type Feed = Parameters<typeof directorNoticeTarget>[0];
type Roster = ReturnType<Feed["getRoster"]>;

function noticeSource(roster: Roster, subject: CrewNoticeSubject): Readonly<{ index: number | undefined; ambiguous: boolean }> {
  const named = subject.name === undefined ? [] : roster.filter(row => displayNameOf(row.message) === subject.name);
  const matches = roster.flatMap((row, index) => (subject.node === undefined || row.nodeId === subject.node)
    && (subject.agentId !== undefined ? row.message.agentId === subject.agentId
      : subject.name !== undefined && displayNameOf(row.message) === subject.name) ? [index] : []);
  const ambiguous = subject.agentId === undefined && named.length > 1;
  return { index: matches.length === 1 && !ambiguous ? matches[0] : undefined, ambiguous };
}

function projectCrew(agents: readonly ListedAgent[], store: TrackedWorkStore, tickets: readonly string[], crews: readonly string[]):
  Readonly<{ index: number | undefined; directed: boolean }> | undefined {
  const items = store.listItems().map(item => ({ item, evidence: loadItemEvidence(store, item) }));
  const issueOf = ticketIndex(items), names = items.flatMap(({ item }) => item.orchestratorName === undefined ? [] : [item.orchestratorName]);
  for (const ticket of tickets) {
    const issue = issueOf(ticket);
    const projects = issue === undefined ? [] : items.filter(({ evidence }) => confirmedMembers(evidence)?.some(member => refKey(member.issueRef) === refKey(issue)));
    for (const { item, evidence } of projects) {
      const name = names.find(candidate => directedProject(store, item, evidence, undefined, [candidate], {}));
      if (name === undefined) continue;
      const matches = agents.flatMap((agent, index) => agent.herdrName === name ? [index] : []);
      const index = matches.length === 1 && roleOf(agents[matches[0]!]!) === "orchestrator" ? matches[0] : undefined;
      return { index, directed: directedProject(store, item, evidence, undefined, crews, {}) };
    }
  }
  return undefined;
}

function noticeCrew(agents: readonly ListedAgent[], source: ReturnType<typeof noticeSource>): number | undefined {
  const chain = source.index === undefined ? [] : parentChain(agents, source.index);
  const index = chain.find(candidate => roleOf(agents[candidate]!) === "orchestrator");
  if (index !== undefined) {
    const name = agents[index]!.herdrName;
    return name !== undefined && agents.filter(agent => agent.herdrName === name).length === 1 ? index : undefined;
  }
  return undefined;
}

export function crewNoticeTargets(feed: Feed, subject: CrewNoticeSubject, readDirector: () => DirectorDesignation | null,
  readCrews: () => readonly string[], store: TrackedWorkStore | undefined, diagnostics: (error: unknown) => void): CrewNoticeResult {
  const roster = feed.getRoster({ completedOnly: true });
  const agents = listedAgents(roster);
  let director: ReturnType<typeof directorNoticeTarget>, directorUnread = false;
  try { director = directorNoticeTarget(feed, readDirector()); }
  catch (error) { diagnostics(error); diagnostics("Director notice not sent: designation could not be read"); directorUnread = true; }
  const source = noticeSource(roster, subject);
  if (source.index !== undefined && director !== undefined && roster[source.index]!.nodeId === director.nodeId
    && roster[source.index]!.message.sessionId === director.sessionId) return { director, directed: true, unknown: false, unread: false };
  const agentIndex = noticeCrew(agents, source);
  let crews: readonly string[] = [], unread = directorUnread;
  try { crews = readCrews(); } catch (error) {
    diagnostics(error); diagnostics("Director notice not sent: crew list could not be read");
    unread = true;
  }
  const tickets = subject.tickets === undefined ? subject.ticket === undefined ? [] : [subject.ticket] : source.index === undefined ? subject.tickets : [];
  const project = tickets.length > 0 && agentIndex === undefined && !source.ambiguous && store !== undefined ? projectCrew(agents, store, tickets, crews) : undefined;
  const crewIndex = agentIndex ?? project?.index;
  const row = crewIndex === undefined ? undefined : roster[crewIndex];
  const crew = row?.message.sessionId == null ? undefined : { nodeId: row.nodeId, sessionId: row.message.sessionId, occurrenceId: row.message.occurrenceId };
  const unknown = agentIndex === undefined && project === undefined;
  if (unread) return { crew, directed: false, unknown, unread: true };
  const directed = project?.directed ?? (agentIndex !== undefined && isDirectedCrew(agents, [agentIndex], crews));
  return { crew, director: unknown || directed ? director : undefined, directed, unknown, unread: false };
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
        const current = recipients(subject)[audience];
        return (wanted?.() ?? true) && current?.nodeId === target.nodeId && current.sessionId === target.sessionId
          && current.occurrenceId === target.occurrenceId;
      }, written: () => undefined, settled: () => undefined,
    });
  }
  if (targets.crew === undefined && targets.director === undefined) diagnostics(`Decision start notice for ${key} not sent: ${targets.unread ? "crew information unreadable" : !targets.unknown && !targets.directed ? "foreign crew unavailable" : "no receiver available"}`);
  else if (targets.directed && targets.director === undefined) diagnostics(`Decision start notice for ${key} not sent to director: receiver unavailable`);
}
