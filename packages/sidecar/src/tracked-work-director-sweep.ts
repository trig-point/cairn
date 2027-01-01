import { createHash } from "node:crypto";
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
import { ticketPrReads } from "./tracked-work-pr-status.ts";
import { loadItemEvidence, storedPullReads } from "./tracked-work-read.ts";
import type { ReadyWaits } from "./tracked-work-ready-waits.ts";
import { refKey } from "./tracked-work-state.ts";
import { HOST_START_MS } from "./tracked-work-status.ts";
import type { TrackedWorkStore } from "./tracked-work-store.ts";
import type { BoardPassReaders } from "./tracked-work-board-pass.ts";

const REPEAT_MS = 24 * DIRECTOR_SWEEP_INTERVAL_MS;
const MAX_LINES = 10;
const MAX_NAME = 120;
type Finding = Readonly<{ key: string; line: string }>;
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

  run(): void {
    try { this.#run(); } catch (error) {
      this.#options.diagnostics(`Tracked work director check failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  #run(): void {
    const { store, board, waits } = this.#options;
    const now = this.#now();
    const director = this.#options.director();
    if (director === null) return;
    const crews = this.#options.crews();
    if (crews.length === 0 || now - this.#startedAt < Math.max(HOST_START_MS, KEEL_NOTICE_STARTUP_GRACE_MS)) return;
    const fleet = this.#options.fleet();
    const items = store.listItems().map((item) => ({ item, evidence: loadItemEvidence(store, item) }));
    const evidenceOf = (item: TrackedItem) => items.find((entry) => entry.item.itemId === item.itemId)!.evidence;
    const issueOf = ticketIndex(items);
    const claims = claimsFromRoster(fleet.roster, fleet.stamping, issueOf);
    let questions: ReturnType<BoardPassReaders["questions"]>;
    let questionsFailed = false;
    try { questions = board.questions(); } catch (error) {
      questionsFailed = true;
      this.#options.diagnostics(`Tracked work director check could not read questions: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (questions === undefined && !questionsFailed) this.#options.diagnostics("Tracked work director check could not read questions.");
    const asks = questions?.flatMap(({ id, ticket }) => {
      const issueRef = issueOf(ticket);
      return issueRef === undefined ? [] : [{ askId: id, title: ticket, issueRef, createdAt: new Date(now).toISOString() }];
    });
    const answers = new Map(items.flatMap(({ item }) => {
      const policy = this.#options.policy(item.projectRef.connectionId);
      return policy === undefined ? [] : [[item.itemId, waits.answer(item, policy.staleAfterMs, evidenceOf)] as const];
    }));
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
    const directorKey = fleetParentRefKey(fleetParentRefFromWire(director));
    const previous = store.directorSweep(directorKey);
    const state: SweepState = { findings: [], keys: new Set(), uncertain: new Set(), uncertainProjects: new Set(), readyByCrew: new Map() };
    const context: ProjectContext = { now, fleet, crews, items, evidenceOf, policyFor, questions, answers, lostAttempts, previous, state };
    for (const { item } of items) if (item.abandonment === null && this.#options.policy(item.projectRef.connectionId) === undefined) {
      state.uncertain.add(key("project", item.itemId));
      state.uncertainProjects.add(item.itemId);
    }
    const directedPass = {};
    for (const row of page.rail) this.#project(row, context, directedPass);
    this.#crews(context);
    for (const finding of state.findings) state.keys.add(finding.key);
    for (const prior of previous.findings) {
      const parsed: unknown = JSON.parse(prior);
      if (Array.isArray(parsed) && typeof parsed[0] === "string" && (state.uncertain.has(parsed[0])
        || (parsed[1] === "ready" && typeof parsed[2] === "string" && state.uncertainProjects.has(parsed[2])))) state.keys.add(prior);
    }
    this.#save(director, directorKey, state.findings, [...state.keys].sort(), previous, now);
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
    if (row.status.word === "idle") {
      const name = clean(row.project?.name ?? row.words);
      const oldest = answer.waits[0]?.since;
      state.findings.push({ key: key(scope, "idle"), line: `${name}: idle, ${answer.waits.length} ready, oldest ${oldest === undefined ? "none" : age(oldest, now)}` });
      for (const wait of answer.waits) state.keys.add(key(scope, "ready", refKey(wait.issueRef)));
    }
    if (crew !== undefined && crews.includes(crew) && answer.waits.length > 0) state.readyByCrew.set(crew, [...state.readyByCrew.get(crew) ?? [],
      { project: item.itemId, tickets: answer.waits.map(({ issueRef }) => refKey(issueRef)) }]);
    const memberKeys = new Set((confirmedMembers(evidence) ?? []).map(({ issueRef }) => refKey(issueRef)));
    this.#tickets(facts, memberKeys, scope, previous, state);
  }

  #tickets(facts: ReturnType<typeof loadBoardFacts>, memberKeys: ReadonlySet<string>, scope: string,
    previous: ReturnType<TrackedWorkStore["directorSweep"]>, state: SweepState): void {
    for (const input of facts.inputs.filter(({ issue }) => memberKeys.has(issue))) {
      if (input.lanes.silent.length > 0 || input.lanes.lastSeenOn.length > 0 || input.unconfirmed === "not-recorded") continue;
      const result = boardStep(input, { operatorFromRound: Number.MAX_SAFE_INTEGER, operatorSteps: new Set(), clearedCauses: new Set() });
      const ticketKey = key(scope, "ticket", input.issue);
      if (result.kind === "stop" && BOARD_STOPS[result.type].unread && previous.findings.includes(ticketKey)) state.keys.add(ticketKey);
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
      if (orchestrator.kind === "active") continue;
      const projects = state.readyByCrew.get(crew) ?? [];
      if (orchestrator.unread.length === 0 && projects.length === 0) continue;
      state.findings.push({ key: key(scope, "idle"), line: `${clean(crew)}: idle, ${orchestrator.unread.length} unread, ${projects.length} projects ready` });
      for (const id of orchestrator.unread) state.keys.add(key(scope, "unread", id));
      for (const project of projects) for (const ticket of project.tickets) state.keys.add(key(scope, "ready", project.project, ticket));
    }
  }

  #save(director: AgentRoleRef, directorKey: string, findings: readonly Finding[], current: readonly string[],
    previous: ReturnType<TrackedWorkStore["directorSweep"]>, now: number): void {
    const isNew = current.some((finding) => !previous.findings.includes(finding));
    const due = previous.sentAt === null || now - Date.parse(previous.sentAt) >= REPEAT_MS;
    let sentAt = previous.sentAt;
    if (findings.length > 0 && (isNew || due)) {
      const lines = findings.slice(0, MAX_LINES).map(({ line }) => line);
      if (findings.length > MAX_LINES) lines.push(`${findings.length - MAX_LINES} more`);
      const id = createHash("sha256").update(JSON.stringify([director, previous, current])).digest("hex");
      const result = this.#options.write(director, id, lines.join("\n"));
      if (result !== "stored" && result !== "replayed") throw new Error(`inbox write failed: ${result}`);
      sentAt = new Date(now).toISOString();
    }
    const saved = this.#options.store.saveDirectorSweep(directorKey, current, sentAt);
    if (saved.kind === "busy") throw new Error("sweep state store is busy");
  }
}
