import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import { LINEAR_GRAPHQL_ENDPOINT } from "@cairn/contract/config";
import { REVIEWS_SUBJECT, type ApproachCheck, type ExternalRef, type RefreshScope, type WorkflowCategory } from "@cairn/contract/tracked-work";
import type { NotReportingReason } from "@cairn/contract/tracked-work-page";
import type { AttributedAgentStateMessage } from "../../src/feed/types.ts";
import type { readFleetOccupancy } from "../../src/feed/lane-counts.ts";
import { SessionTicketStore } from "../../src/session-ticket-store.ts";
import { LaneReservations } from "../../src/spawn/reservations.ts";
import { loadBoardFacts, type BoardSources } from "../../src/tracked-work-board-facts.ts";
import { boardStep, type BoardInput } from "../../src/tracked-work-board-step.ts";
import type { FleetReading } from "../../src/tracked-work-owners.ts";
import { loadItemEvidence } from "../../src/tracked-work-read.ts";
import { agent } from "../tracked-work-fleet-fixture.mts";
import { openFastStore } from "./tracked-work-fast-store.mts";
import { KEEL_SOURCE } from "./tracked-work-keel-sample.mts";

export const START = Date.parse("2026-12-24T12:00:00.000Z");
export const MINUTE = 60_000;
export const LINEAR = new URL(LINEAR_GRAPHQL_ENDPOINT).origin;
const HEAD = "a".repeat(40);
export const at = (epoch: number) => new Date(epoch).toISOString();
export const issue = (key: string): ExternalRef => ({ connectionId: "linear", externalId: `id-${key}` });
export const pull = (number: number): ExternalRef => ({ connectionId: "github", externalId: `o/r#${number}` });
export const PROJECT: ExternalRef = { connectionId: "linear", externalId: "board" };
export const nameOf = (input: BoardInput) => { const answer = boardStep(input, SETTINGS); return answer.kind === "step" ? answer.step : answer.type; };
export const SETTINGS = { operatorFromRound: 4, operatorSteps: new Set<never>(), clearedCauses: new Set<string>() };

export const OTHER: ExternalRef = { connectionId: "linear", externalId: "other" };
type Off = Readonly<Record<string, NotReportingReason>>;
export const fleetOf = (roster: readonly AttributedAgentStateMessage[] = [], off: Off = {}, on: readonly string[] = ["box"]): FleetReading =>
  ({ roster, stamping: new Set(on), notReporting: new Map(Object.entries(off).map(([node, reason]) => [node, { machine: `${node} machine`, reason }])) });
export const laneOn = (node: string, ticket: string, state: "running" | "waiting" | "question" = "running", id = `${node}-${ticket}`, changedAt: string | undefined = at(START - MINUTE)) => {
  const lane = agent({ id, ticket, node, state });
  return { ...lane, message: { ...lane.message, sessionId: `session-${id}`, changedAt } } as AttributedAgentStateMessage;
};
/** The same lane after its connector lost the ticket. */
export const unstamped = (lane: AttributedAgentStateMessage) => ({ ...lane, message: { ...lane.message, ticket: undefined } }) as AttributedAgentStateMessage;

/** One host with real stores and its own clock. The project's plan names CAI-1; every read lands at the clock's time. */
export function host(context: TestContext, members: Readonly<Record<string, WorkflowCategory>> = { "CAI-1": "unstarted" }, planned: readonly string[] = ["CAI-1"]) {
  const folder = mkdtempSync(join(tmpdir(), "tracked-work-board-facts-"));
  const path = join(folder, "tracked-work.sqlite");
  const opened = openFastStore(path, { now: () => new Date(run.now), busyTimeoutMs: 0 });
  assert.ok(opened.kind === "opened");
  const { store } = opened;
  const openSessions = () => new SessionTicketStore({ path: join(folder, "session-tickets.sqlite") });
  const pool = LaneReservations.open(":memory:", { ceilings: { box: 9, laptop: 9 }, loadAllowsStart: () => true },
    () => ({ nodes: { box: { slotOccupancy: 0, launchCredits: [] }, laptop: { slotOccupancy: 0, launchCredits: [] } } }) as unknown as ReturnType<typeof readFleetOccupancy>);
  const run = { store, pool, sessions: openSessions(), now: START, fleet: fleetOf() as FleetReading | undefined, refuses: false, blocker: undefined as string | undefined, blockerCategory: "started" as WorkflowCategory, descriptionWait: null as string | null | undefined, classes: ["standard"], check: undefined as ApproachCheck | undefined, changed: START, readTakes: 0, renamed: {} as Readonly<Record<string, string>> };
  // Windows cannot remove a folder while a database in it is open, and these hooks run in the order they were added.
  const readers: DatabaseSync[] = [];
  context.after(() => { for (const reader of readers) reader.close(); run.sessions.close(); if (!run.refuses) pool.close(); store.close(); rmSync(folder, { recursive: true, force: true }); });
  const commit = (subject: ExternalRef, scope: RefreshScope, result: object) => {
    const begun = store.beginRefresh(subject, scope, at(run.now));
    assert.ok(begun.kind === "begun");
    assert.equal(store.commitRefresh(begun.ticket, { outcome: "read", readAt: at(run.now + run.readTakes), sourceChangedAt: null, ...result } as never).kind, "accepted");
  };
  assert.ok(store.register({ projectRef: PROJECT, words: "board", tier: "now", doneCheck: { kind: "merged-prs" } }).kind === "registered");
  const poll = (ref = PROJECT, holds = members, tasks = planned) => {
    commit(ref, { role: "project" }, { snapshot: { name: "board", url: `${LINEAR}/cai/project/board`, keelSource: KEEL_SOURCE } });
    commit(ref, { role: "membership" }, { snapshot: { members: Object.entries(holds).map(([key, category]) => ({
      issueRef: issue(key), presence: "present", identifier: run.renamed[key] ?? key, ...run.renamed[key] === undefined ? {} : { previousIdentifiers: [key] }, title: key, url: `${LINEAR}/cai/issue/${key}`, teamId: "team", workflowStateId: category, workflowStateName: category, category,
      priorityRank: null, transitions: [], blockedBy: run.blocker === undefined ? [] : [{ issueRef: issue(run.blocker), identifier: run.blocker, category: run.blockerCategory, stateName: run.blockerCategory }], classLabels: run.classes,
      ...run.descriptionWait === undefined ? {} : { descriptionWait: run.descriptionWait }, sourceChangedAt: at(run.changed), completedAt: category === "completed" ? at(START) : null })) } });
    commit(ref, { role: "keel", ...KEEL_SOURCE }, { snapshot: { sections: [{ section: 1, title: "Build" }], tasks: tasks.map((ticket, index) =>
      ({ task: `1.${index + 1}`, section: 1, title: ticket, text: ticket, checked: false, ticket, noPr: null, dependsOn: [], complexity: "standard" })) } });
  };
  poll();
  const links = (key: string, ...numbers: readonly number[]) => commit(issue(key), { role: "open-links" }, { snapshot: { links: numbers.map((number) => ({ prRef: pull(number) })) } });
  const status = (number: number, state = "open", mergedAt?: string) => commit(pull(number), { role: "pr-status" }, { snapshot: { repositoryRef: { connectionId: "github", externalId: "o/r" }, state, draft: false, checks: "passed", headOid: HEAD, ...mergedAt === undefined ? {} : { mergedAt } } });
  const reviews = (...numbers: readonly number[]) => commit(REVIEWS_SUBJECT, { role: "reviews" }, { snapshot: { tickets: run.check === undefined ? [] : [{ ticket: "CAI-1", check: run.check }],
    pullRequests: numbers.map((number) => ({ repository: "o/r", number, round: { number: 1, result: "SHIP", commit: HEAD, at: at(run.now), worst: "none", touches: [] } })) } });
  const merged = (key: string, number: number, state: "merged" | "open") => {
    const row = store.readObservation(PROJECT, { role: "membership" });
    const member = "latest" in row ? row.confirmed!.snapshot!.members.find(({ issueRef }) => issueRef.externalId === `id-${key}`)! : assert.fail();
    const completion = member.presence === "present" ? member.completion! : assert.fail();
    commit(issue(key), { role: "links", completion }, { snapshot: { links: [{ prRef: pull(number) }] } });
    commit(pull(number), { role: "merge", memberRef: issue(key), completion, linkGeneration: store.listObservations("links", issue(key))[0]!.confirmed!.snapshot!.links[0]!.linkGeneration },
      { snapshot: { repositoryRef: { connectionId: "github", externalId: "o/r" }, state, ...state === "merged" ? { deliveredRevision: HEAD } : {} } });
  };
  const fail = (subject: ExternalRef, scope: RefreshScope) => commit(subject, scope, { outcome: "failed", failure: "source-error" });
  const outside = (key: string, category: WorkflowCategory, failed = false, extra: object = {}) => store.saveOutsideTickets("linear", new Map([[key, {
    answer: { readAt: at(run.now), ticket: { issueId: `id-${key}`, key, url: `${LINEAR}/cai/issue/${key}`, statusName: category, category, blockedBy: [], descriptionWait: null, ...extra } }, failure: failed ? { at: at(run.now), reason: "source-error" } : null }]]));
  /** The lanes as they are now, as the host's own pass stores them. */
  const see = (fleet: FleetReading) => { run.fleet = fleet; run.sessions.record(fleet, run.now); };
  const start = (nodeId: string, ticket?: string) => {
    const claimed = pool.claim({ requestId: `${nodeId}-${ticket}`, nodeId, name: "lane", kind: "claude" }, { admissionOwner: "operator", ...ticket === undefined ? {} : { ticket } });
    return claimed !== undefined && "reserve" in claimed ? claimed : assert.fail();
  };
  /** A start whose answer never came. */
  const loseStart = (nodeId: string, ticket: string) => {
    const hold = start(nodeId, ticket).reserve();
    hold.beforeCreate();
    hold.bind({ paneId: "pane", terminalId: "terminal", workspaceId: "workspace" });
    hold.beforeStart({ cairnAgentId: "identity" });
    hold.finish();
  };
  const refuseStarts = () => { run.refuses = true; pool.close(); };
  const load = (sources: Partial<BoardSources> = {}) => loadBoardFacts(store.listItems().find(({ projectRef }) => projectRef.externalId === "board")!, {hasTeam: () => true,  store, evidenceOf: (item) => loadItemEvidence(store, item), fleet: run.fleet, sessions: run.sessions, starts: pool,
    questions: [], staleAfterMs: () => 60 * MINUTE, now: run.now, startedAt: START - 60 * MINUTE, ...sources });
  const facts = (key = "CAI-1", sources?: Partial<BoardSources>): BoardInput => load(sources).inputs.find((input) => input.key === key) ?? assert.fail(`${key} has no input`);
  const reopenSessions = () => { run.sessions.close(); run.sessions = openSessions(); };
  /** A second connection to the stored rows, closed with the host. */
  const openRows = () => { const reader = new DatabaseSync(path); readers.push(reader); return reader; };
  return Object.assign(run, { openRows, poll, links, status, reviews, merged, commit, fail, outside, see, start, loseStart, refuseStarts, load, facts, reopenSessions });
}
