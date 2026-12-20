import assert from "node:assert/strict";
import test from "node:test";

import fc from "fast-check";

import type { TranscriptReadOutcome, TranscriptReadRequest } from "../src/features/chat/index.ts";
import { LastOutputStore, lastOutputRefreshKey, type PageVisibility } from "../src/features/fleet/lastOutput.ts";
import {
  SteppedClock,
  agentItem,
  floorKeyOf,
  floorTransport,
  page,
  row,
  targetOf,
  toolItem,
  type DispatchedRead,
  type FloorTransportMode,
} from "./support/transcript-test-support.mts";

const propertyRunCount = 200;
/** Written out here rather than imported, so the laws do not borrow the store's own numbers. */
const MAX_READS_IN_FLIGHT = 4;
const MAX_PAGES_PER_READ = 3;

const SESSIONS = [
  { machine: "mac", sessionId: "session-one" },
  { machine: "mac", sessionId: "session-two" },
  { machine: "mac", sessionId: "session-three" },
  { machine: "jetliner", sessionId: "session-one" },
  { machine: "jetliner", sessionId: "session-four" },
  { machine: "beehive", sessionId: "session-five" },
] as const;
const STATES = ["2026-10-11T01:00:00.000Z", "2026-10-11T02:00:00.000Z", "2026-10-11T03:00:00.000Z"] as const;

type OutcomeKind = "line" | "more" | "empty-end" | "clipped" | "refused" | "too-soon" | "no-answer" | "not-sent";

type Command =
  | { readonly kind: "watch"; readonly session: number; readonly state: number; readonly working: boolean }
  | { readonly kind: "unwatch"; readonly ordinal: number }
  | { readonly kind: "settle"; readonly ordinal: number; readonly outcome: OutcomeKind }
  | { readonly kind: "settle-again"; readonly ordinal: number }
  | { readonly kind: "step"; readonly stepMs: number }
  | { readonly kind: "visibility"; readonly hidden: boolean }
  | { readonly kind: "transport"; readonly mode: FloorTransportMode };

/** Weighted toward "more" so reads run to the page cap often enough for the cap law to bite. */
const outcomeArbitrary: fc.Arbitrary<OutcomeKind> = fc.oneof(
  { weight: 4, arbitrary: fc.constant<OutcomeKind>("more") },
  { weight: 1, arbitrary: fc.constantFrom<OutcomeKind>("line", "empty-end", "clipped", "refused", "too-soon", "no-answer", "not-sent") },
);

/** Weighted toward watching so five or more rows read at once often enough for the in-flight law to bite. */
const commandArbitrary: fc.Arbitrary<Command> = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.record({
      kind: fc.constant("watch" as const),
      session: fc.nat({ max: SESSIONS.length - 1 }),
      state: fc.nat({ max: STATES.length - 1 }),
      working: fc.boolean(),
    }),
  },
  { weight: 2, arbitrary: fc.nat({ max: 20 }).map((ordinal) => ({ kind: "unwatch" as const, ordinal })) },
  {
    weight: 5,
    arbitrary: fc.record({
      kind: fc.constant("settle" as const),
      ordinal: fc.nat({ max: 20 }),
      outcome: outcomeArbitrary,
    }),
  },
  { weight: 1, arbitrary: fc.nat({ max: 20 }).map((ordinal) => ({ kind: "settle-again" as const, ordinal })) },
  { weight: 4, arbitrary: fc.constantFrom(0, 100, 499, 500, 500, 1_000, 10_000, 30_000).map((stepMs) => ({ kind: "step" as const, stepMs })) },
  { weight: 1, arbitrary: fc.boolean().map((hidden) => ({ kind: "visibility" as const, hidden })) },
  { weight: 1, arbitrary: fc.constantFrom<FloorTransportMode>("async", "sync-not-sent", "not-begun").map((mode) => ({ kind: "transport" as const, mode })) },
);

/** One read as the transport sees it: a cursorless first page and the continuations its answers allowed. */
interface ReadPages {
  pages: number;
  /** Cursors the read's answers handed out; a continuation must carry the newest one. */
  readonly issued: string[];
  /** The cursor of the page last sent, so a too-soon retry of it is not counted again. */
  lastCursor: string | undefined;
  ended: boolean;
}

interface SentRequest {
  readonly requestId: string;
  readonly sessionKey: string;
  readonly settle: (outcome: TranscriptReadOutcome) => void;
  readonly read: ReadPages;
  settled: boolean;
  abandoned: boolean;
}

function outcomeFor(kind: OutcomeKind, requestId: string): TranscriptReadOutcome {
  switch (kind) {
    case "line":
      return page([agentItem(`line from ${requestId}`, requestId)]);
    case "more":
      return page([toolItem(requestId)], false, `cursor-${requestId}`);
    case "empty-end":
      return page([]);
    case "clipped":
      return page([agentItem("long", requestId, { clipped: true })]);
    case "refused":
      return { kind: "refused", code: "not-found", message: "no transcript" };
    case "too-soon":
      return { kind: "refused", code: "too-soon", message: "another reader" };
    case "no-answer":
      return { kind: "no-answer", reason: "the connection closed" };
    case "not-sent":
      return { kind: "not-sent", reason: "the socket was not ready" };
  }
}

/** An answer that leaves the read going: more pages to scan, or a refusal the store retries. */
function continuesRead(kind: OutcomeKind): boolean {
  return kind === "more" || kind === "too-soon";
}

interface Scenario {
  readonly clock: SteppedClock;
  readonly store: LastOutputStore;
  readonly violations: string[];
  readonly requests: SentRequest[];
  readonly watchersBySession: Map<string, number>;
  readonly handles: Array<{ readonly sessionKey: string; readonly key: string; readonly unwatch: () => void }>;
  readonly watchedKeys: Set<string>;
  readonly readBySession: Map<string, ReadPages>;
  readonly tooSoon: readonly string[];
  readonly visibilityListeners: Set<() => void>;
  readonly control: { mode: FloorTransportMode };
  hidden: boolean;
}

/** Which read a dispatch belongs to: a cursorless page starts one unless it retries an unanswered first page. */
function readFor(scenario: Scenario, sessionKey: string, request: TranscriptReadRequest): ReadPages | string {
  const current = scenario.readBySession.get(sessionKey);
  if (request.cursor === undefined) {
    if (current !== undefined && !current.ended && current.issued.length === 0) {
      return current;
    }
    const fresh: ReadPages = { pages: 0, issued: [], lastCursor: undefined, ended: false };
    scenario.readBySession.set(sessionKey, fresh);
    return fresh;
  }
  if (current === undefined || current.ended) {
    return `continued ${sessionKey} with ${request.cursor} after its read ended`;
  }
  if (current.issued.at(-1) !== request.cursor) {
    return `continued ${sessionKey} with ${request.cursor}, which its read did not hand out last`;
  }
  return current;
}

/** Records the laws a dispatch can break: no watcher, a hidden tab, a continuation outside its read, the page cap. */
function recordDispatch(scenario: Scenario, dispatched: DispatchedRead): void {
  const { request, requestId } = dispatched;
  const sessionKey = floorKeyOf(request);
  if ((scenario.watchersBySession.get(sessionKey) ?? 0) === 0) {
    scenario.violations.push(`dispatched ${requestId} for ${sessionKey} with no watcher`);
  }
  if (scenario.hidden) {
    scenario.violations.push(`dispatched ${requestId} while the page was hidden`);
  }
  const found = readFor(scenario, sessionKey, request);
  const read = typeof found === "string" ? { pages: 0, issued: [], lastCursor: undefined, ended: true } : found;
  if (typeof found === "string") {
    scenario.violations.push(found);
  } else if (read.pages === 0 || read.lastCursor !== request.cursor) {
    read.pages += 1;
    read.lastCursor = request.cursor;
  }
  if (read.pages > MAX_PAGES_PER_READ) {
    scenario.violations.push(`read ${String(read.pages)} pages of ${sessionKey} in one read`);
  }
  const sent: SentRequest = { requestId, sessionKey, settle: dispatched.settle, read, settled: false, abandoned: false };
  scenario.requests.push(sent);
  if (scenario.control.mode === "sync-not-sent") {
    sent.settled = true;
    read.ended = true;
  }
}

function createScenario(): Scenario {
  const clock = new SteppedClock();
  const visibilityListeners = new Set<() => void>();
  const requests: SentRequest[] = [];
  const violations: string[] = [];
  const double = floorTransport(clock, {
    onDispatch: (dispatched) => recordDispatch(scenario, dispatched),
    onAbandon: (requestId) => {
      const request = requests.find((candidate) => candidate.requestId === requestId);
      if (request?.settled === true) {
        violations.push(`abandoned ${requestId} after it settled`);
      }
      if (request !== undefined) {
        request.abandoned = true;
        request.read.ended = true;
      }
    },
  });
  const visibility: PageVisibility = {
    hidden: () => scenario.hidden,
    subscribe: (listener) => {
      visibilityListeners.add(listener);
      return () => visibilityListeners.delete(listener);
    },
  };
  const store = new LastOutputStore({ clock, visibility, transport: double.transport });
  const scenario: Scenario = {
    clock,
    store,
    violations,
    requests,
    watchersBySession: new Map(),
    handles: [],
    watchedKeys: new Set(),
    readBySession: new Map(),
    tooSoon: double.tooSoon,
    visibilityListeners,
    control: double.control,
    hidden: false,
  };
  return scenario;
}

function outstanding(scenario: Scenario): SentRequest[] {
  return scenario.requests.filter((request) => !request.settled && !request.abandoned);
}

function checkLaws(scenario: Scenario, step: string): void {
  const { store, clock, violations } = scenario;
  const inFlight = store.readsInFlight;
  if (inFlight < 0 || inFlight > MAX_READS_IN_FLIGHT) {
    violations.push(`${String(inFlight)} reads in flight`);
  }
  const open = outstanding(scenario);
  if (open.length > inFlight) {
    violations.push(`${String(open.length)} unanswered requests for ${String(inFlight)} reads`);
  }
  if (scenario.tooSoon.length > 0) {
    violations.push(`dispatched inside the read floor: ${scenario.tooSoon.join(", ")}`);
  }
  const openSessions = open.map((request) => request.sessionKey);
  if (new Set(openSessions).size !== openSessions.length) {
    violations.push("two unanswered requests for one session");
  }
  const watched = [...scenario.watchersBySession.values()].reduce((total, count) => total + count, 0);
  if (watched === 0 && open.length === 0 && (clock.pendingTasks !== 0 || inFlight !== 0)) {
    violations.push(`nothing watched or pending, yet ${String(clock.pendingTasks)} timers and ${String(inFlight)} reads`);
  }
  assert.deepEqual(violations, [], `after ${step}`);
}

function watchCommand(scenario: Scenario, command: Command & { kind: "watch" }): void {
  const location = SESSIONS[command.session] ?? SESSIONS[0];
  const agent = row({
    machine: location.machine,
    sessionId: location.sessionId,
    changedAt: STATES[command.state] ?? STATES[0],
    ...(command.working ? { assignment: "working" as const, liveness: "live" as const } : {}),
  });
  const target = targetOf(agent);
  const sessionKey = floorKeyOf(target);
  scenario.watchersBySession.set(sessionKey, (scenario.watchersBySession.get(sessionKey) ?? 0) + 1);
  scenario.watchedKeys.add(target.key);
  scenario.handles.push({ sessionKey, key: target.key, unwatch: scenario.store.watch(target, lastOutputRefreshKey(agent), command.working) });
}

function unwatchHandle(scenario: Scenario, index: number): void {
  const [handle] = scenario.handles.splice(index, 1);
  if (handle === undefined) return;
  scenario.watchersBySession.set(handle.sessionKey, (scenario.watchersBySession.get(handle.sessionKey) ?? 1) - 1);
  handle.unwatch();
}

function settleAgain(scenario: Scenario, ordinal: number): void {
  const done = scenario.requests.filter((request) => request.settled);
  const request = done[ordinal % Math.max(1, done.length)];
  if (request === undefined) return;
  const snapshot = (): string => JSON.stringify({
    inFlight: scenario.store.readsInFlight,
    sent: scenario.requests.length,
    timers: scenario.clock.pendingTasks,
    readings: [...scenario.watchedKeys].map((key) => scenario.store.reading(key) ?? null),
  });
  const before = snapshot();
  request.settle(page([agentItem(`a late second answer to ${request.requestId}`, `late-${request.requestId}`)]));
  const after = snapshot();
  if (after !== before) {
    scenario.violations.push(`a second answer to ${request.requestId} changed the store: ${before} became ${after}`);
  }
}

function setHidden(scenario: Scenario, hidden: boolean): void {
  scenario.hidden = hidden;
  for (const listener of scenario.visibilityListeners) listener();
}

function applyCommand(scenario: Scenario, command: Command): void {
  switch (command.kind) {
    case "watch":
      watchCommand(scenario, command);
      return;
    case "unwatch":
      if (scenario.handles.length > 0) unwatchHandle(scenario, command.ordinal % scenario.handles.length);
      return;
    case "settle": {
      const open = outstanding(scenario);
      const request = open[command.ordinal % Math.max(1, open.length)];
      if (request === undefined) return;
      request.settled = true;
      if (command.outcome === "more") {
        request.read.issued.push(`cursor-${request.requestId}`);
      } else if (!continuesRead(command.outcome)) {
        request.read.ended = true;
      }
      request.settle(outcomeFor(command.outcome, request.requestId));
      return;
    }
    case "settle-again":
      settleAgain(scenario, command.ordinal);
      return;
    case "step":
      scenario.clock.advance(command.stepMs);
      return;
    case "visibility":
      setHidden(scenario, command.hidden);
      return;
    case "transport":
      scenario.control.mode = command.mode;
      return;
  }
}

/** Runs one command sequence and checks every law after every step. */
function runScenario(commands: readonly Command[]): void {
  const scenario = createScenario();
  for (const command of commands) {
    applyCommand(scenario, command);
    checkLaws(scenario, JSON.stringify(command));
  }
  // Close out: answer all requests, unwatch all rows, and flush all timers.
  setHidden(scenario, false);
  scenario.control.mode = "async";
  while (scenario.handles.length > 0) unwatchHandle(scenario, 0);
  for (const request of outstanding(scenario)) {
    request.settled = true;
    request.read.ended = true;
    request.settle(outcomeFor("line", request.requestId));
  }
  scenario.clock.advance(60_000);
  checkLaws(scenario, "closing out");
  assert.equal(scenario.clock.pendingTasks, 0, "no timer is left once nothing is watched and every request has settled");
  assert.equal(scenario.store.readsInFlight, 0);
}

void test("the last-output scheduler keeps its laws over any sequence of rows, answers, clock steps and tab changes", () => {
  fc.assert(fc.property(fc.array(commandArbitrary, { minLength: 1, maxLength: 80, size: "max" }), (commands) => {
    runScenario(commands);
  }), { numRuns: propertyRunCount });
});
