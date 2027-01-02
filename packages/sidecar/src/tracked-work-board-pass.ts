import { isDeepStrictEqual } from "node:util";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { REVIEWS_SUBJECT, type ExternalRef, type TrackedItem } from "@cairn/contract/tracked-work";
import type { SummaryDetail } from "@cairn/contract/tracked-work-page";
import type { PullRequestWorkers } from "./pull-request-agents.ts";
import { withStallSection } from "./event-loop-watch.ts";
import { loadBoardFacts, type BoardFacts, type BoardSources } from "./tracked-work-board-facts.ts";
import { sameAnswer, type BoardEnd, type BoardFinding, type BoardPass, type BoardSubject, type ReadyOrder } from "./tracked-work-board-record.ts";
import { ticketNaming, type HasTeam } from "./tracked-work-plan-reading.ts";
import { BOARD_RULES_VERSION, BOARD_STOPS, areLanesRead, boardStep, endsWithTicket, groupAndAction, isStopGone, openOnes, RETURNING_STOPS, type BoardInput, type BoardSettings } from "./tracked-work-board-step.ts";
import { BOARD_PASS_MISSED_AFTER_MS, BOARD_STOP_COUNTS_AFTER_MS } from "./tracked-work-limits.ts";
import { readOncePerConnection, type OutsideEntries } from "./tracked-work-outside-tickets.ts";
import { ROSTER_NOT_CURRENT, type FleetReading } from "./tracked-work-owners.ts";
import { readyOrderOf, type PageInput } from "./tracked-work-page.ts";
import { loadItemEvidence, type TrackedWorkAccess } from "./tracked-work-read.ts";
import { lanesNeverSetUp } from "./tracked-work-ready-view.ts";
import { ReadyWaits } from "./tracked-work-ready-waits.ts";
import { newestConfirmed, refKey, type ItemEvidence } from "./tracked-work-state.ts";
import type { TrackedWorkStore } from "./tracked-work-store.ts";

/** What the host hands in. Every source is read-only. */
export type BoardPassReaders = Pick<BoardSources, "sessions" | "starts"> & Readonly<{ fleet: () => FleetReading; questions: () => BoardSources["questions"]; agents?: () => BoardSources["workersOf"] }>;
const isSinceStart = (read: Readonly<{ startedAt: string }> | null, startedAt: number): boolean => read !== null && Date.parse(read.startedAt) >= startedAt;
export function stalledReader(readers: BoardPassReaders, access: TrackedWorkAccess | undefined, boardStartedAt: number, diagnostics: (message: unknown) => void) {
  if (access === undefined) return undefined;
  return (store: TrackedWorkStore, input: PageInput, detail: SummaryDetail): Exclude<SummaryDetail["stalled"], undefined> => {
    const selected = input.items.find(({ item }) => item.itemId === detail.itemId);
    if (selected === undefined || detail.members === null) return null;
    try {
      if (access.boardTeamsRead?.(selected.item.projectRef.connectionId) !== true || access.boardHasTeam === undefined) return null;
      const membership = newestConfirmed(selected.evidence.membership);
      if (!isSinceStart(membership, boardStartedAt)) return null;
      const fleet = readers.fleet();
      const questions = readers.questions();
      if (questions === undefined || lanesNeverSetUp(fleet) || [...fleet.notReporting.values()].some(({ reason }) => ROSTER_NOT_CURRENT.has(reason))) return null;
      const evidence = new Map(input.items.map(({ item, evidence }) => [item.itemId, evidence]));
      const facts = loadBoardFacts(selected.item, { store, hasTeam: access.boardHasTeam, sessions: readers.sessions, starts: readers.starts,
        evidenceOf: (item) => evidence.get(item.itemId) ?? loadItemEvidence(store, item), fleet, questions, workersOf: readers.agents?.(),
        staleAfterMs: (connectionId) => access.policyFor(connectionId).staleAfterMs, now: input.evaluatedAt, startedAt: boardStartedAt,
        ...(input.outsideTickets === undefined ? {} : { outsideTickets: input.outsideTickets }) });
      if (facts.incomplete !== null) return null;
      const members = new Map(detail.members.map((member) => [refKey(member.issueRef), member]));
      return facts.inputs.flatMap<NonNullable<SummaryDetail["stalled"]>[number]>((ticket) => {
        const member = members.get(ticket.issue);
        if (member?.postMergeStatus !== undefined || ("value" in ticket.ticket && ticket.ticket.value.category !== "started")) return [];
        if (ticket.lanes.seen.length > 0 || facts.knownOpen.has(ticket.issue)) return [];
        const title = member?.title ?? detail.keel?.tasks.find((task) => task.ticket?.identifier === ticket.key)?.title ?? ticket.key;
        const row = { key: ticket.key, title };
        if ("doubt" in ticket.ticket) return [{ ...row, reason: "tickets-not-read" as const }];
        const open = openOnes(ticket);
        if (ticket.unconfirmed === "held") return [{ ...row, reason: "start-not-confirmed" as const }];
        if (ticket.lanes.lastSeenOn.length > 0) return [{ ...row, reason: "lane-not-visible" as const }];
        if (ticket.unconfirmed !== "none" || !areLanesRead(ticket)) return [{ ...row, reason: "lanes-not-read" as const }];
        return open === undefined ? [{ ...row, reason: "pull-requests-not-read" as const }] : [row];
      });
    } catch (error) {
      diagnostics(`Tracked work board read failed: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  };
}

type BoardPassOptions = BoardPassReaders & Readonly<{ store: TrackedWorkStore; hasTeam: HasTeam; now?: () => number; diagnostics?: (message: unknown) => void }>;

type Answer = BoardFinding["answer"];
/** `givenIn` is the last pass that gave the answer again, none since the host started when it is left out. */
type Open = BoardFinding & Readonly<{ rulesVersion: number; givenIn?: number }>;
/** An answer that does not count yet, with its first pass and its last one. */
type Pending = Readonly<{ answer: Answer; firstSeenMs: number; firstPass: number; lastPass: number }>;
/** `uncleared` gives, for each subject, the causes of its ended stops with the version of the rules that last gave each. */
type Memory = Readonly<{ open: Map<string, Open>; uncleared: Map<string, Map<string, number>>; clearedCauses: Set<string>; damaged: BoardSubject[] }>;
/** `counted` are the answers that go on, given out only once the change is written. */
type Change = Readonly<{ answers: BoardFinding[]; ended: BoardEnd[]; afterGap: BoardSubject[]; cleared: string[]; counted: BoardFinding[] }>;
type Facts = BoardFacts & Readonly<{ isReviewed: boolean; order: ReadyOrder }>;
/** One pass over all listed projects. `held` are the tickets that a project still has, `judged` those that one has answered or may still have, which stay as they are, and `finished` those that ended. */
type Run = { readonly setting: number; readonly settings: Omit<BoardSettings, "clearedCauses">; readonly mayClear: boolean; readonly held: Set<string>; readonly judged: Set<string>;
  readonly nothingLeft: Set<string>; readonly finished: Set<string>; readonly counted: BoardFinding[]; complete: boolean; saved: boolean;
  readonly outsideTickets: (connectionId: string) => OutsideEntries; readonly workersOf: BoardSources["workersOf"] };

/** The last pass of an unbroken row of passes over a project, and the first one of that row. */
type Span = Readonly<{ last: number; from: number }>;

type StopName = keyof typeof BOARD_STOPS;
/** These say the same of every ticket; the other doubts about lanes are about one. */
const DOUBTS_OF_ALL_LANES: ReadonlySet<string> = new Set(["lanes-not-read", "machine-list-not-current", "host-just-started"]);
const keyOf = ({ kind, ref }: BoardSubject): string => `${kind} ${refKey(ref)}`;
const ticketOf = (issue: string): BoardSubject => {
  const [connectionId, externalId] = JSON.parse(issue) as [string, string];
  return { kind: "ticket", ref: { connectionId, externalId } };
};
const isIn = (projects: readonly ExternalRef[], project: ExternalRef): boolean => projects.some((held) => refKey(held) === refKey(project));

/** Works out the next step or the stop of each ticket in the listed projects and writes down those that count. It starts, sends and merges nothing. */
export class BoardPasses {
  readonly #options: BoardPassOptions;
  readonly #now: () => number;
  readonly #startedAt: number;
  readonly #pending = new Map<string, Pending>();
  /** The passes that wrote each project, and those of them that also read it whole. */
  readonly #recorded = new Map<string, Span>();
  readonly #readWhole = new Map<string, Span>();
  /** The projects listed in this pass or the one before. */
  #listed: readonly ExternalRef[] = [];
  #listedNow: readonly ExternalRef[] = [];
  readonly #waits: ReadyWaits;
  #memory: Memory | undefined;
  #counted: readonly BoardFinding[] = [];
  /** After a missed pass one number is left out, so nothing goes on from the pass before it. */
  #number = 0;
  #lastMs = -Infinity;

  constructor(options: BoardPassOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#startedAt = this.#now();
    // It only answers here, as for the page. The pass itself reports lanes that could not be read.
    this.#waits = new ReadyWaits({ store: options.store, fleet: options.fleet, hasTeam: options.hasTeam, now: this.#now });
  }

  /** The answers that count and that the last pass gave again and wrote, none once a pass was missed. An answer is no permission to act on it. */
  counted(): readonly BoardFinding[] {
    return this.#now() - this.#lastMs > BOARD_PASS_MISSED_AFTER_MS ? [] : this.#counted;
  }

  /** The caller runs one at a time. A project whose connection has no `staleAfterMs` is left as it is; nothing is written once `signal` aborts. */
  async pass(staleAfterMs: (connectionId: string, itemId?: string) => number | null | undefined, signal: AbortSignal): Promise<void> {
    const { store } = this.#options;
    const startedMs = this.#now();
    this.#number += startedMs - this.#lastMs > BOARD_PASS_MISSED_AFTER_MS ? 2 : 1;
    this.#lastMs = startedMs;
    const setting = withStallSection("board-pass", () => store.boardSetting((error) => this.#report(`the setting was not read: ${messageOf(error)}`)));
    const memory = this.#memory ??= withStallSection("board-pass", () => readMemory(store));
    const isListRead = !setting.unreadable.includes("projects");
    if (isListRead && !withStallSection("board-pass", () => this.#endDamaged(memory))) return;
    // In a fixed order, whatever the setting's, so a ticket of two projects always has its answer from the same one.
    const listed = withStallSection("board-pass", () => setting.projects.flatMap((itemId) => store.item(itemId) ?? []).filter(({ abandonment }) => abandonment === null)
      .sort((left, right) => refKey(left.projectRef) < refKey(right.projectRef) ? -1 : 1));
    const listedNow = listed.map(({ projectRef }) => projectRef);
    this.#listed = [...this.#listedNow, ...listedNow];
    this.#listedNow = listedNow;
    const run: Run = { setting: setting.sequence ?? 0, settings: { operatorFromRound: setting.operatorFromRound, operatorSteps: new Set() }, mayClear: !setting.unreadable.includes("operatorFromRound"),
      held: new Set(), judged: new Set(), nothingLeft: new Set(), finished: new Set(), counted: [], complete: true, saved: false,
      outsideTickets: readOncePerConnection((connectionId) => store.outsideTickets(connectionId)), workersOf: withStallSection("board-pass", () => this.#workers()) };
    for (const item of listed) {
      await yieldToEventLoop();
      if (signal.aborted) return;
      withStallSection("board-pass", () => store.withObservationRows(() => this.#tryProject(item, staleAfterMs, memory, run)));
    }
    withStallSection("board-pass", () => this.#endLeft(memory, run, isListRead && !setting.unreadable.includes("limit") ? listedNow : undefined));
    this.#counted = run.counted;
  }

  /** An error in one project does not block the others. */
  #tryProject(item: TrackedItem, staleAfterMs: (connectionId: string, itemId?: string) => number | null | undefined, memory: Memory, run: Run): void {
    let isWhole = false;
    try {
      const facts = this.#load(item, staleAfterMs, run);
      if (facts === undefined) this.#keepTickets(item, memory, run);
      else isWhole = this.#passProject(item, facts, memory, run);
    } catch (error) {
      this.#report(`${item.itemId} failed: ${messageOf(error)}`);
      this.#read(`tickets of ${item.itemId}`, () => this.#keepTickets(item, memory, run));
    }
    run.complete &&= isWhole;
  }

  /** What a project that was not judged, or not whole, is known to hold stays as it is, so no later project answers for it. Not so a ticket that it read as done with. */
  #keepTickets({ projectRef }: TrackedItem, memory: Memory, { judged }: Run, finished?: Facts["finished"]): void {
    const { store } = this.#options;
    const keep = (issue: string) => { if (finished?.get(issue) !== "nothing-left") judged.add(issue); };
    // The plan may name a ticket by an earlier key, so its names are turned into issues like everywhere else.
    const entries = store.listItems().map((item) => ({ item, evidence: { membership: store.listObservations("membership", item.projectRef) } }));
    const naming = ticketNaming(entries, projectRef.connectionId, store.outsideTickets(projectRef.connectionId), { now: this.#now(), staleAfterMs: null, hasTeam: this.#options.hasTeam });
    const named = new Set((newestConfirmed(store.listObservations("keel", projectRef))?.snapshot?.tasks ?? []).flatMap(({ ticket }) => {
      const found = ticket === null ? undefined : naming.named(ticket);
      return found?.kind === "issue" ? [refKey(found.issueRef)] : [];
    }));
    for (const { subject, projects, ticketKey } of memory.open.values()) if (ticketKey !== null && (isIn(projects, projectRef) || named.has(refKey(subject.ref)))) keep(refKey(subject.ref));
    const members = newestConfirmed(store.listObservations("membership", projectRef))?.snapshot?.members ?? [];
    for (const { issueRef, presence } of members) if (presence === "present") keep(refKey(issueRef));
  }

  /** Runs in the slice that loaded the facts and makes one write. False when a ticket may be missing or nothing was written. */
  #passProject(item: TrackedItem, facts: Facts, memory: Memory, run: Run): boolean {
    const { projectRef } = item;
    const now = this.#now();
    const change: Change = { answers: [], ended: [], afterGap: [], cleared: [], counted: [] };
    this.#judgeProject(projectRef, facts, now, memory, run, change);
    for (const [issue, left] of facts.finished) {
      (left === "not-read" ? run.held : run.finished).add(issue);
      if (left === "nothing-left") run.nothingLeft.add(issue);
    }
    for (const input of facts.inputs) {
      run.held.add(input.issue);
      const subject = ticketOf(input.issue);
      if (run.judged.has(input.issue)) {
        const open = memory.open.get(keyOf(subject));
        if (open !== undefined && !isIn(open.projects, projectRef)) change.answers.push({ ...open, projects: [projectRef] });
        continue;
      }
      run.judged.add(input.issue);
      const answer = boardStep(input, { ...run.settings, clearedCauses: memory.clearedCauses });
      if (answer.kind === "stop" && isNotJudged(facts, input, answer.type)) continue;
      this.#judge({ subject, ticketKey: input.key, projects: [projectRef], answer }, now, memory, change);
      this.#clear(subject, (cause) => isStopGone(cause, input, run.settings), memory, run, change);
    }
    if (facts.incomplete !== null) this.#keepTickets(item, memory, run, facts.finished);
    const name = refKey(projectRef);
    const continues = this.#recorded.get(name)?.last === this.#number - 1;
    const commits = facts.inputs.flatMap(({ pullRequests }) => pullRequests.open.map(({ id, head, readAt }) => ({ pullRequest: id, head, readMs: Date.parse(readAt) })));
    if (!this.#save(change, { project: projectRef, continues, order: facts.order, commits }, now, memory, run)) return false;
    this.#goOn(this.#recorded, name);
    if (facts.incomplete === null) this.#goOn(this.#readWhole, name);
    return facts.incomplete === null;
  }

  /** The project's own entry: a doubt that covers all its tickets, which is over once nothing is in doubt. */
  #judgeProject(ref: ExternalRef, facts: Facts, now: number, memory: Memory, run: Run, change: Change): void {
    const subject: BoardSubject = { kind: "project", ref };
    const [doubt] = projectDoubts(facts);
    if (doubt !== undefined) {
      this.#judge({ subject, ticketKey: null, projects: [ref], answer: projectStop(ref, doubt) }, now, memory, change);
      return;
    }
    this.#pending.delete(keyOf(subject));
    const open = memory.open.get(keyOf(subject));
    if (open !== undefined) this.#end(open, "no-answer", change);
    // A project without a ticket to look at says nothing about its lanes and questions.
    this.#clear(subject, () => facts.inputs.length > 0, memory, run, change);
  }

  #end(open: Open, reason: BoardEnd["reason"], { ended, afterGap }: Change): void {
    ended.push({ subject: open.subject, reason });
    if (this.#isAfterGap(open)) afterGap.push(open.subject);
  }

  #goOn(spans: Map<string, Span>, name: string): void {
    const before = spans.get(name);
    spans.set(name, { last: this.#number, from: before?.last === this.#number - 1 ? before.from : this.#number });
  }

  /**
   * Whether any listed project that the entry names was not read whole in a pass since the answer was last given. A
   * project's own entry needs only the pass, because its answer is the doubt that keeps the project from being whole.
   */
  #isAfterGap({ subject, projects, givenIn = 0 }: Open): boolean {
    const spans = subject.kind === "project" ? this.#recorded : this.#readWhole;
    const looked = projects.filter((project) => isIn(this.#listed, project)).map((project) => spans.get(refKey(project)));
    return looked.length === 0 || looked.some((span) => span === undefined || span.last < this.#number - 1 || span.from > givenIn);
  }

  /** Undefined until the project's tickets were read since the host started. */
  #load(item: TrackedItem, staleAfterMs: (connectionId: string, itemId?: string) => number | null | undefined, run: Run): Facts | undefined {
    const { store, sessions, starts } = this.#options;
    if (staleAfterMs(item.projectRef.connectionId) === undefined) return undefined;
    const own = loadItemEvidence(store, item);
    if (!isSinceStart(newestConfirmed(own.membership), this.#startedAt)) return undefined;
    const reviews = store.readObservation(REVIEWS_SUBJECT, { role: "reviews" });
    const isReviewed = "latest" in reviews && isSinceStart(reviews.latest, this.#startedAt);
    const loaded = new Map([[item.itemId, own]]);
    const evidenceOf = (tracked: TrackedItem): ItemEvidence => {
      const evidence = loaded.get(tracked.itemId) ?? loadItemEvidence(store, tracked);
      loaded.set(tracked.itemId, evidence);
      return evidence;
    };
    const staleOrNull = (connectionId: string, itemId?: string) => staleAfterMs(connectionId, itemId) ?? null;
    const [fleet, now] = [this.#read("lanes", this.#options.fleet), this.#now()];
    const facts = loadBoardFacts(item, { store, hasTeam: this.#options.hasTeam, sessions, starts, evidenceOf, fleet, questions: this.#read("questions", this.#options.questions), workersOf: run.workersOf, staleAfterMs, now, startedAt: this.#startedAt, outsideTickets: run.outsideTickets });
    const order = this.#read(`ready tickets of ${item.itemId}`, () => readyOrderOf(item, own, { items: store.listItems().map((tracked) => ({ item: tracked, evidence: evidenceOf(tracked) })), evaluatedAt: now, fleet,
      policyFor: (connectionId, itemId) => ({ staleAfterMs: staleOrNull(connectionId, itemId) }), outsideTickets: run.outsideTickets }, this.#waits.answer(item, staleOrNull(item.projectRef.connectionId, item.itemId), evidenceOf, run.outsideTickets,
        (holder, scope) => staleAfterMs(holder.projectRef.connectionId, scope === "connection" ? undefined : holder.itemId)))) ?? "not-judged";
    return { ...facts, isReviewed, order, inputs: isReviewed ? facts.inputs : facts.inputs.map(withoutReviews) };
  }

  /** One reader for a pass, so the links are scanned once. What cannot be read is not known, never "nobody". */
  #workers(): BoardSources["workersOf"] {
    const { agents } = this.#options;
    if (agents === undefined) return undefined;
    const unread = (): PullRequestWorkers => ({ state: "not-known", agents: [] });
    const made = this.#read("pull request agents", () => ({ read: agents() }));
    if (made === undefined) return unread;
    const { read } = made;
    return read && ((pull) => this.#read("pull request agents", () => read(pull)) ?? unread());
  }

  #read<Value>(what: string, read: () => Value): Value | undefined {
    try {
      return read();
    } catch (error) {
      this.#report(`the ${what} were not read: ${messageOf(error)}`);
      return undefined;
    }
  }

  /** Adds the answer to the change when it counts: a stop after five minutes in a row, a step or a stop of normal work on its second pass. */
  #judge(found: Omit<BoardFinding, "firstSeenMs">, now: number, memory: Memory, { answers, afterGap, counted }: Change): void {
    const { answer } = found;
    const key = keyOf(found.subject);
    const open = memory.open.get(key);
    if (open !== undefined && sameAnswer(open.answer, answer)) {
      this.#pending.delete(key);
      memory.open.set(key, { ...open, rulesVersion: BOARD_RULES_VERSION, givenIn: this.#number });
      if (!isIn(open.projects, found.projects[0]!) || !isDeepStrictEqual(open.answer.agents, answer.agents)) answers.push({ ...found, firstSeenMs: open.firstSeenMs });
      counted.push({ ...found, firstSeenMs: open.firstSeenMs });
      return;
    }
    if (open === undefined && answer.kind === "step" && answer.step === "nothing-to-do") {
      this.#pending.delete(key);
      return;
    }
    const before = this.#pending.get(key);
    const goesOn = before !== undefined && before.lastPass === this.#number - 1 && sameAnswer(before.answer, answer);
    const { firstSeenMs, firstPass } = goesOn ? before : { firstSeenMs: now, firstPass: this.#number };
    this.#pending.set(key, { answer, firstSeenMs, firstPass, lastPass: this.#number });
    const isSlow = answer.kind === "stop" && !RETURNING_STOPS.has(answer.type);
    if (!(isSlow ? now - firstSeenMs >= BOARD_STOP_COUNTS_AFTER_MS : firstPass < this.#number)) return;
    answers.push({ ...found, firstSeenMs });
    if (open !== undefined && this.#isAfterGap(open)) afterGap.push(found.subject);
  }

  /** Adds each earlier stop of the subject whose condition is gone, except one that stays its open entry: the store refuses that. */
  #clear(subject: BoardSubject, isGone: (cause: string) => boolean, memory: Memory, { mayClear }: Run, { answers, ended, cleared }: Change): void {
    if (!mayClear) return;
    const key = keyOf(subject);
    const open = memory.open.get(key);
    const next = answers.find((finding) => keyOf(finding.subject) === key) ?? (ended.some((other) => keyOf(other.subject) === key) ? undefined : open);
    const causes = new Map(memory.uncleared.get(key));
    if (open?.answer.kind === "stop") causes.set(open.answer.cause, open.rulesVersion);
    for (const [cause, rulesVersion] of causes) {
      const isStillOpen = next?.answer.kind === "stop" && next.answer.cause === cause;
      if (!isStillOpen && rulesVersion === BOARD_RULES_VERSION && isGone(cause)) cleared.push(cause);
    }
  }

  /** Memory follows only a write that landed, so after a busy store the next pass tries the same change again. */
  #save({ counted, ...change }: Change, recorded: BoardPass["recorded"], atMs: number, memory: Memory, run: Run): boolean {
    const saved = this.#options.store.saveBoardPass({ ...change, recorded, atMs, rulesVersion: BOARD_RULES_VERSION, setting: run.setting });
    if (saved.kind !== "saved") {
      this.#report(`${recorded === null ? "what left the board" : refKey(recorded.project)} was not stored: ${saved.kind === "busy" ? "the store was busy" : saved.message}`);
      return false;
    }
    run.saved = true;
    run.counted.push(...counted);
    for (const { subject } of change.ended) endOpen(memory, keyOf(subject));
    for (const finding of change.answers) {
      const key = keyOf(finding.subject);
      const open = memory.open.get(key);
      if (open !== undefined && sameAnswer(open.answer, finding.answer)) {
        const more = finding.projects.filter((project) => !isIn(open.projects, project));
        memory.open.set(key, { ...open, projects: [...open.projects, ...more], answer: { ...open.answer, agents: finding.answer.agents } });
        continue;
      }
      endOpen(memory, key);
      memory.open.set(key, { ...finding, rulesVersion: BOARD_RULES_VERSION, givenIn: this.#number });
      this.#pending.delete(key);
      run.counted.push(finding);
    }
    for (const cause of change.cleared) {
      for (const causes of memory.uncleared.values()) causes.delete(cause);
      memory.clearedCauses.add(cause);
    }
    return true;
  }

  /**
   * Ends what no listed project has or may still have: at once when none of its projects is listed or one read it as
   * done with, else only when every listed one was read whole. `listed` is undefined when the list is in doubt. The write also deletes old entries, so it runs when no other did.
   */
  #endLeft(memory: Memory, run: Run, listed: readonly ExternalRef[] | undefined): void {
    const change: Change = { answers: [], ended: [], afterGap: [], cleared: [], counted: [] };
    if (listed !== undefined) {
      for (const open of memory.open.values()) {
        const reason = leftReason(open, run, listed);
        if (reason !== undefined) this.#end(open, reason, change);
      }
    }
    for (const [key, { lastPass }] of this.#pending) if (lastPass < this.#number) this.#pending.delete(key);
    for (const issue of run.nothingLeft) if (!mayBeHeld(issue, run)) this.#clear(ticketOf(issue), endsWithTicket, memory, run, change);
    if (!run.saved || change.ended.length + change.cleared.length > 0) this.#save(change, null, this.#now(), memory, run);
  }

  /** Each on its own, so one that the store refuses keeps back no other. False while the store is busy: a later end could hit a newer entry. */
  #endDamaged({ damaged }: Memory): boolean {
    for (let subject = damaged[0]; subject !== undefined; subject = damaged[0]) {
      const ended = this.#options.store.saveBoardPass({ atMs: this.#now(), recorded: null, rulesVersion: BOARD_RULES_VERSION, setting: 0, answers: [], ended: [{ subject, reason: "damaged" }], afterGap: [subject], cleared: [] });
      this.#report(`the damaged entry of ${keyOf(subject)} was ${ended.kind === "saved" ? "ended" : `not ended: ${ended.kind}`}`);
      if (ended.kind === "busy") return false;
      damaged.shift();
    }
    return true;
  }

  #report(what: string): void {
    this.#options.diagnostics?.(`Tracked work: the board's next steps: ${what}.`);
  }
}

const mayBeHeld = (issue: string, { held, judged }: Run): boolean => held.has(issue) || judged.has(issue);

/** Undefined while a listed project has the subject or may still have it. */
function leftReason({ subject, projects }: Open, run: Run, listed: readonly ExternalRef[]): BoardEnd["reason"] | undefined {
  const isListed = projects.some((project) => isIn(listed, project));
  const issue = refKey(subject.ref);
  const isLeft = subject.kind === "project" ? !isListed : !mayBeHeld(issue, run) && (run.complete || !isListed || run.nothingLeft.has(issue));
  if (!isLeft) return undefined;
  if (subject.kind === "ticket" && run.finished.has(issue)) return "ticket-ended";
  return isListed ? "ticket-left" : "project-not-listed";
}

const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error);

function readMemory(store: TrackedWorkStore): Memory {
  const { open, uncleared, clearedCauses, unreadable } = store.boardRecord();
  const memory: Memory = { open: new Map(open.map((entry) => [keyOf(entry.subject), entry])), uncleared: new Map(), clearedCauses: new Set(clearedCauses),
    damaged: unreadable.flatMap(({ ended, kind, ref }) => ended ? [] : [{ kind: kind as BoardSubject["kind"], ref }]) };
  for (const { subject, answer, rulesVersion } of uncleared) if (answer.kind === "stop") keepUncleared(memory, keyOf(subject), answer.cause, rulesVersion);
  return memory;
}

function keepUncleared({ uncleared }: Memory, key: string, cause: string, rulesVersion: number): void {
  uncleared.set(key, (uncleared.get(key) ?? new Map<string, number>()).set(cause, rulesVersion));
}

function endOpen(memory: Memory, key: string): void {
  const open = memory.open.get(key);
  memory.open.delete(key);
  if (open?.answer.kind === "stop") keepUncleared(memory, key, open.answer.cause, open.rulesVersion);
}

const withoutReviews = (input: BoardInput): BoardInput => ({ ...input, approach: { doubt: "not-read" },
  pullRequests: { ...input.pullRequests, open: input.pullRequests.open.map((pullRequest) => ({ ...pullRequest, review: { doubt: "not-read" } })) } });

type ProjectDoubt = Readonly<{ type: StopName; doubt: string }>;

/** What keeps the whole project from being judged, or may hide a ticket of it, worst first. */
function projectDoubts({ incomplete, inputs }: BoardFacts): ProjectDoubt[] {
  const type = incomplete === "tickets-not-read" || incomplete === "plan-ticket-not-read" ? "tickets-not-read" : incomplete === "sessions-not-read" ? "lanes-not-read" : "plan-not-read";
  const lanes = inputs.flatMap(({ lanes: { doubt } }) => doubt !== null && DOUBTS_OF_ALL_LANES.has(doubt) ? [doubt] : []);
  return [...incomplete === null ? [] : [{ type, doubt: incomplete } as const], ...inputs.some(({ questions }) => "doubt" in questions) ? [{ type: "questions-not-read", doubt: "not-read" } as const] : [],
    ...lanes.slice(0, 1).map((doubt) => ({ type: "lanes-not-read", doubt } as const))];
}

/** Whether the project's own entry already says why this ticket has no answer, or the first review read since the start is still to come. */
function isNotJudged({ incomplete, isReviewed }: Facts, { lanes }: BoardInput, type: StopName): boolean {
  switch (type) {
    case "review-not-read":
    case "approach-not-read": return !isReviewed;
    case "questions-not-read": return true;
    case "lanes-not-read": return incomplete === "sessions-not-read" || (lanes.doubt !== null && DOUBTS_OF_ALL_LANES.has(lanes.doubt));
    case "tickets-not-read": return incomplete === "tickets-not-read";
    case "plan-not-read": return incomplete !== null && incomplete !== "sessions-not-read" && incomplete !== "plan-ticket-not-read";
    default: return false;
  }
}

const projectStop = (ref: ExternalRef, { type, doubt }: ProjectDoubt): Answer =>
  ({ kind: "stop", type, ...groupAndAction(type), facts: { doubt }, cause: JSON.stringify([refKey(ref), type, {}]), notJudged: [], oldestReadMs: null });
