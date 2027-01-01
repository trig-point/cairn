import { randomUUID } from "node:crypto";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { fleetParentRefFromWire, fleetParentRefKey } from "@cairn/contract";
import type { TrackedItem } from "@cairn/contract/tracked-work";
import type { RailEntry } from "@cairn/contract/tracked-work-page";
import type { AgentRoleRef } from "./sender-identity.ts";
import { loadBoardFacts } from "./tracked-work-board-facts.ts";
import { BOARD_STOPS, boardStep } from "./tracked-work-board-step.ts";
import { confirmedMembers } from "./tracked-work-attention.ts";
import { KEEL_NOTICE_STARTUP_GRACE_MS, directedProject } from "./tracked-work-keel-notices.ts";
import { requestKey } from "./tracked-work-keys.ts";
import { DIRECTOR_SWEEP_INTERVAL_MS } from "./tracked-work-limits.ts";
import { claimsFromRoster, findOrchestrator, ticketIndex, type FleetReading } from "./tracked-work-owners.ts";
import { buildTrackedWorkSummary, neglectWindows, type ConnectionPolicy } from "./tracked-work-page.ts";
import { confirmedPrStatus, ticketPrReads } from "./tracked-work-pr-status.ts";
import { loadItemEvidence, storedPullReads } from "./tracked-work-read.ts";
import type { ReadyWaits } from "./tracked-work-ready-waits.ts";
import { newestConfirmed, refKey } from "./tracked-work-state.ts";
import { HOST_START_MS } from "./tracked-work-status.ts";
import type { TrackedWorkStore } from "./tracked-work-store.ts";
import type { BoardPassReaders } from "./tracked-work-board-pass.ts";

const REPEAT_MS = 24 * DIRECTOR_SWEEP_INTERVAL_MS;
const MAX_LINES = 10;
const MAX_NAME = 120;
type Finding = Readonly<{ key: string; line: string; details?: readonly string[] }>;
type Orchestrator = Readonly<{ kind: "idle"; unread: readonly string[] }> | Readonly<{ kind: "active" }>;
export type DirectorSweepReaders = Readonly<{
  director: () => AgentRoleRef | null;
  crews: () => readonly string[];
  fleet: () => FleetReading;
  orchestrator: (agent: FleetReading["roster"][number]) => Orchestrator | undefined;
  write: (director: AgentRoleRef, id: string, text: string) => string;
}>;
type Options = DirectorSweepReaders & Readonly<{
  store: TrackedWorkStore;
  board: BoardPassReaders;
  waits: ReadyWaits;
  policy: (connectionId: string) => ConnectionPolicy | undefined;
  hasTeam: (connectionId: string, prefix: string) => boolean;
  diagnostics: (message: unknown) => void;
  now?: () => number;
}>;

type SweepState = {
  findings: Finding[];
  keys: Set<string>;
  uncertain: Set<string>;
  present: Set<string>;
  uncertainProjects: Set<string>;
  readyByCrew: Map<string, { project: string; tickets: readonly string[] }[]>;
};
type ProjectContext = Readonly<{
  now: number;
  fleet: FleetReading;
  crews: readonly string[];
  items: readonly { item: TrackedItem; evidence: ReturnType<typeof loadItemEvidence> }[];
  evidenceOf: (item: TrackedItem) => ReturnType<typeof loadItemEvidence>;
  policyFor: (connectionId: string) => ConnectionPolicy;
  questions: ReturnType<BoardPassReaders["questions"]>;
  answers: ReadonlyMap<string, ReturnType<ReadyWaits["answer"]>>;
  lostAttempts: ReturnType<TrackedWorkStore["lostAttempts"]>;
  previous: ReturnType<TrackedWorkStore["directorSweep"]>;
  state: SweepState;
}>;

const key = (...parts: string[]) => JSON.stringify(parts);
const clean = (text: string) => Array.from(text.replace(/\s+/gu, " ").trim()).slice(0, MAX_NAME).join("");
const age = (since: string, now: number) => {
  const minutes = Math.max(0, Math.floor((now - Date.parse(since)) / 60_000));
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} hr`;
};

export class DirectorSweep {
  readonly #options: Options;
  readonly #now: () => number;
  readonly #startedAt: number;

  constructor(options: Options) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#startedAt = this.#now();
  }

  async run(signal: AbortSignal): Promise<void> {
    try { await this.#run(signal); } catch (error) {
      this.#options.diagnostics(`Tracked work director check failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async #run(signal: AbortSignal): Promise<void> {
    const { store, waits } = this.#options;
    const now = this.#now();
    const director = this.#options.director();
    if (director === null) return;
    const crews = this.#options.crews();
    if (crews.length === 0 || now - this.#startedAt < Math.max(HOST_START_MS, KEEL_NOTICE_STARTUP_GRACE_MS)) return;
    const directorKey = fleetParentRefKey(fleetParentRefFromWire(director));
    const previous = store.directorSweep(directorKey);
    if (previous.pending !== null) { this.#deliver(director, directorKey, previous, now); return; }
    const fleet = this.#options.fleet();
    const items: { item: TrackedItem; evidence: ReturnType<typeof loadItemEvidence> }[] = [];
    for (const item of store.listItems()) {
      await yieldToEventLoop();
      if (signal.aborted) return;
      items.push({ item, evidence: loadItemEvidence(store, item) });
    }
    const evidenceOf = (item: TrackedItem) => items.find((entry) => entry.item.itemId === item.itemId)!.evidence;
    const issueOf = ticketIndex(items);
    const claims = claimsFromRoster(fleet.roster, fleet.stamping, issueOf);
    const questions = this.#questions();
    const asks = questions?.flatMap(({ id, ticket }) => {
      const issueRef = issueOf(ticket);
      return issueRef === undefined ? [] : [{ askId: id, title: ticket, issueRef, createdAt: new Date(now).toISOString() }];
    });
    const answers = new Map<string, ReturnType<ReadyWaits["answer"]>>();
    for (const { item } of items) {
      await yieldToEventLoop();
      if (signal.aborted) return;
      const policy = this.#options.policy(item.projectRef.connectionId);
      if (policy !== undefined) answers.set(item.itemId, waits.answer(item, policy.staleAfterMs, evidenceOf));
    }
    const policyFor = (connectionId: string) => {
      const policy = this.#options.policy(connectionId);
      if (policy === undefined) throw new Error(`connection ${connectionId} is not configured`);
      return policy;
    };
    const lostAttempts = store.lostAttempts();
    const pageItems = items.filter(({ item }) => this.#options.policy(item.projectRef.connectionId) !== undefined);
    const page = buildTrackedWorkSummary({ request: { directors: { scope: "all" }, project: null }, evaluatedAt: now, items: pageItems, claims, fleet,
      fleetReporting: fleet.stamping.size > 0, notReporting: [...fleet.notReporting.values()], policyFor, neglectWindowMs: neglectWindows(),
      ...(asks === undefined ? {} : { asks }), readyWaits: answers, lostAttempts, outsideTickets: (connectionId) => store.outsideTickets(connectionId),
      pullRequestsOf: (issue) => ticketPrReads(store, issue).confirmed?.pullRequests, pullRequestReadOf: (issue) => ticketPrReads(store, issue),
      ...storedPullReads(store, new Set()) });
    const state: SweepState = { findings: [], keys: new Set(), uncertain: new Set(), present: new Set(), uncertainProjects: new Set(), readyByCrew: new Map() };
    const context: ProjectContext = { now, fleet, crews, items, evidenceOf, policyFor, questions, answers, lostAttempts, previous, state };
    this.#unknownProjects(context);
    const directedPass = {};
    for (const row of page.rail) {
      await yieldToEventLoop();
      if (signal.aborted) return;
      this.#project(row, context, directedPass);
    }
    if (signal.aborted) return;
    this.#crews(context);
    for (const finding of state.findings) state.keys.add(finding.key);
    this.#keepUnknown(previous.findings, state);
    this.#save(director, directorKey, state.findings, state.keys, state.present, previous, now);
  }

  #questions(): ReturnType<BoardPassReaders["questions"]> {
    try {
      const questions = this.#options.board.questions();
      if (questions === undefined) this.#options.diagnostics("Tracked work director check could not read questions.");
      return questions;
    } catch (error) {
      this.#options.diagnostics(`Tracked work director check could not read questions: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }

  #unknownProjects({ items, state }: ProjectContext): void {
    for (const { item } of items) if (item.abandonment === null && this.#options.policy(item.projectRef.connectionId) === undefined) {
      state.uncertain.add(key("project", item.itemId));
      state.uncertainProjects.add(item.itemId);
    }
  }

  #keepUnknown(findings: ReturnType<TrackedWorkStore["directorSweep"]>["findings"], state: SweepState): void {
    for (const prior of findings) {
      const parsed: unknown = JSON.parse(prior.key);
      if (Array.isArray(parsed) && typeof parsed[0] === "string" && (state.uncertain.has(parsed[0]) || state.uncertain.has(prior.key)
        || (parsed[1] === "ready" && typeof parsed[2] === "string" && state.uncertainProjects.has(parsed[2])))) state.keys.add(prior.key);
    }
  }

  #project(row: RailEntry, context: ProjectContext, directedPass: Parameters<typeof directedProject>[5]): void {
    const { store, board } = this.#options;
    const { now, fleet, crews, items, evidenceOf, policyFor, questions, answers, previous, state } = context;
    const { item, evidence } = items.find((entry) => entry.item.itemId === row.itemId)!;
    if (item.abandonment !== null) return;
    const lane = row.orchestrator;
    const laneRow = lane === null ? undefined : fleet.roster.find(({ nodeId, message }) => nodeId === lane.node && message.agentId === lane.agentId);
    const crew = item.orchestratorName ?? laneRow?.message.agentName ?? laneRow?.message.restoredName;
    if (!directedProject(store, item, evidence, crew, crews, directedPass)) return;
    const scope = key("project", item.itemId);
    const answer = answers.get(item.itemId);
    const policy = this.#options.policy(item.projectRef.connectionId);
    const projectRead = evidence.project[0];
    const projectCurrent = policy !== undefined && projectRead !== undefined && projectRead.latest.outcome === "read"
      && (policy.staleAfterMs === null || now - Date.parse(projectRead.latest.readAt) <= policy.staleAfterMs);
    const readableFleet = fleet.stamping.size > 0 && fleet.notReporting.size === 0;
    if (!readableFleet || questions === undefined || !projectCurrent || this.#lost(item, evidence, context.lostAttempts)
      || policy === undefined || answer === undefined || answer.judged !== "yes" || answer.cannotTell.length > 0 || answer.switchedOff.length > 0) {
      state.uncertain.add(scope);
      state.uncertainProjects.add(item.itemId);
      return;
    }
    const facts = loadBoardFacts(item, { store, hasTeam: this.#options.hasTeam, sessions: board.sessions, starts: board.starts, evidenceOf,
      fleet, questions, workersOf: undefined, staleAfterMs: (connectionId) => policyFor(connectionId).staleAfterMs, now, startedAt: this.#startedAt });
    if (facts.incomplete !== null) { state.uncertain.add(scope); state.uncertainProjects.add(item.itemId); return; }
    const members = confirmedMembers(evidence) ?? [];
    const memberKeys = new Set(members.map(({ issueRef }) => refKey(issueRef)));
    const passAt = newestConfirmed(evidence.membership)?.startedAt;
    const oldClosed = new Set(members.filter(({ category, issueRef }) => category === "started" && ticketPrReads(store, issueRef).confirmed?.pullRequests.some(({ row }) => {
      const status = confirmedPrStatus(row);
      return status?.snapshot.state === "closed" && (passAt === undefined || Date.parse(status.readAt) <= Date.parse(passAt));
    })).map(({ issueRef }) => refKey(issueRef)));
    const unjudged = facts.inputs.some((input) => memberKeys.has(input.issue) && "value" in input.ticket && input.ticket.value.category === "started"
      && (oldClosed.has(input.issue) || input.unconfirmed !== "none" || input.lanes.doubt !== null || input.lanes.lastSeenOn.length > 0 || input.pullRequests.doubt !== null));
    if (unjudged) { state.uncertain.add(scope); state.uncertainProjects.add(item.itemId); }
    if (row.status.word === "idle" && answer.waits.length > 0 && !unjudged) {
      const name = clean(row.project?.name ?? row.words);
      const oldest = answer.waits[0]?.since;
      const details = answer.waits.map((wait) => key(scope, "ready", refKey(wait.issueRef)));
      state.findings.push({ key: key(scope, "idle"), details, line: `${name}: idle, ${answer.waits.length} ready, oldest ${oldest === undefined ? "none" : age(oldest, now)}` });
      state.present.add(key(scope, "idle"));
      for (const detail of details) { state.keys.add(detail); state.present.add(detail); }
    }
    if (!unjudged && crew !== undefined && crews.includes(crew) && answer.waits.length > 0) state.readyByCrew.set(crew, [...state.readyByCrew.get(crew) ?? [],
      { project: item.itemId, tickets: answer.waits.map(({ issueRef }) => refKey(issueRef)) }]);
    this.#tickets(facts, memberKeys, scope, previous, state, oldClosed);
  }

  #tickets(facts: ReturnType<typeof loadBoardFacts>, memberKeys: ReadonlySet<string>, scope: string,
    previous: ReturnType<TrackedWorkStore["directorSweep"]>, state: SweepState, oldClosed: ReadonlySet<string>): void {
    for (const input of facts.inputs.filter(({ issue }) => memberKeys.has(issue))) {
      if (oldClosed.has(input.issue) || input.lanes.silent.length > 0 || input.lanes.lastSeenOn.length > 0 || input.unconfirmed === "not-recorded") continue;
      const result = boardStep(input, { operatorFromRound: Number.MAX_SAFE_INTEGER, operatorSteps: new Set(), clearedCauses: new Set() });
      const ticketKey = key(scope, "ticket", input.issue);
      if (result.kind === "stop" && result.type === "started-without-work") state.present.add(ticketKey);
      if (result.kind === "stop" && BOARD_STOPS[result.type].unread && previous.findings.some((finding) => finding.key === ticketKey)) state.keys.add(ticketKey);
      if (result.kind === "stop" && result.type === "started-without-work") state.findings.push({ key: ticketKey, line: `${clean(input.key)}: started, no lane or open PR` });
    }
  }

  #lost(item: TrackedItem, evidence: ReturnType<typeof loadItemEvidence>, lost: ReturnType<TrackedWorkStore["lostAttempts"]>): boolean {
    const { store } = this.#options;
    const members = confirmedMembers(evidence) ?? [];
    return [...lost.values()].some((attempt) => attempt.itemId === item.itemId)
      || lost.has(requestKey({ role: "project", subject: item.projectRef, scope: { role: "project" } }))
      || lost.has(requestKey({ role: "membership", subject: item.projectRef, scope: { role: "membership" } }))
      || (evidence.keel ?? []).some((read) => lost.has(requestKey({ role: "keel", subject: item.projectRef, scope: read.scope })))
      || members.some(({ issueRef }) => lost.has(requestKey({ role: "open-links", subject: issueRef, scope: { role: "open-links" } }))
        || (ticketPrReads(store, issueRef).confirmed?.pullRequests ?? []).some(({ prRef }) =>
          lost.has(requestKey({ role: "pr-status", subject: prRef, scope: { role: "pr-status" } }))));
  }

  #crews({ crews, fleet, state }: ProjectContext): void {
    for (const crew of crews) {
      const scope = key("crew", crew);
      const found = findOrchestrator(crew, fleet);
      if (found.state !== "running" || !fleet.stamping.has(found.agent.nodeId)) { state.uncertain.add(scope); continue; }
      const orchestrator = this.#options.orchestrator(found.agent);
      if (orchestrator === undefined) { state.uncertain.add(scope); continue; }
      if (orchestrator.kind === "idle" && (orchestrator.unread.length > 0 || (state.readyByCrew.get(crew)?.length ?? 0) > 0)) state.present.add(key(scope, "idle"));
      if (orchestrator.kind === "active") continue;
      const projects = state.readyByCrew.get(crew) ?? [];
      if (orchestrator.unread.length === 0 && projects.length === 0) continue;
      const ready = state.uncertainProjects.size > 0 ? "projects not known" : `${projects.length} projects ready`;
      const details = [...orchestrator.unread.map((id) => key(scope, "unread", id)),
        ...projects.flatMap((project) => project.tickets.map((ticket) => key(scope, "ready", project.project, ticket)))];
      state.findings.push({ key: key(scope, "idle"), details, line: `${clean(crew)}: idle, ${orchestrator.unread.length} unread, ${ready}` });
      for (const detail of details) { state.keys.add(detail); state.present.add(detail); }
    }
  }

  #save(director: AgentRoleRef, directorKey: string, findings: readonly Finding[], current: ReadonlySet<string>, present: ReadonlySet<string>,
    previous: ReturnType<TrackedWorkStore["directorSweep"]>, now: number): void {
    const rows = new Map(previous.findings.filter(({ key: finding, seenAt }) => present.has(finding) || now - seenAt < REPEAT_MS)
      .map((row) => [row.key, row]));
    for (const finding of current) {
      const prior = rows.get(finding);
      if (prior !== undefined || present.has(finding)) rows.set(finding, { key: finding, seenAt: present.has(finding) ? now : prior!.seenAt, toldAt: prior?.toldAt ?? null });
    }
    const keysOf = (finding: Finding) => [finding.key, ...finding.details ?? []];
    const pending = findings.map((finding) => {
      const keys = keysOf(finding);
      const isNew = keys.some((findingKey) => rows.get(findingKey)?.toldAt == null);
      const toldAt = rows.get(finding.key)?.toldAt;
      return { finding, keys, isNew, due: toldAt == null || now - toldAt >= REPEAT_MS };
    }).filter((finding) => finding.isNew || finding.due).sort((left, right) => Number(right.isNew) - Number(left.isNew));
    const selected = pending.slice(0, MAX_LINES);
    const lines = selected.map(({ finding }) => finding.line);
    if (pending.length > MAX_LINES) lines.push(`${pending.length - MAX_LINES} more`);
    const keys = selected.flatMap((finding) => finding.keys);
    const text = lines.join("\n");
    const id = randomUUID();
    const record = { findings: [...rows.values()],
      pending: selected.length === 0 ? null : { id, text, keys } };
    if (this.#options.store.saveDirectorSweep(directorKey, record).kind === "busy") throw new Error("sweep state store is busy");
    if (record.pending !== null) this.#deliver(director, directorKey, record, now);
  }

  #deliver(director: AgentRoleRef, directorKey: string, record: ReturnType<TrackedWorkStore["directorSweep"]>, now: number): void {
    const pending = record.pending!;
    const result = this.#options.write(director, pending.id, pending.text);
    if (result !== "stored" && result !== "replayed") throw new Error(`inbox write failed: ${result}`);
    const findings = record.findings.map((finding) => pending.keys.includes(finding.key) ? { ...finding, toldAt: now } : finding);
    if (this.#options.store.saveDirectorSweep(directorKey, { findings, pending: null }).kind === "busy") throw new Error("sweep state store is busy");
  }
}
