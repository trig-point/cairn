import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  DESIGN_DECISION_CHANGE, DESIGN_DECISION_END, DESIGN_DECISION_KEEP, DESIGN_DECISION_MAX_TICKETS, DESIGN_DECISION_PAGE_SIZE,
  DESIGN_DECISION_TICKET_LIMIT_MS, designDecisionTickets, OPERATOR_ASKS_PATH, quoted, readDesignDecisionDraft, readDesignDecisionPivot,
  receiptCheckWords, receiptWords, type AskOperation, type DesignDecisionDraft, type DesignDecisionPivot, type DesignDecisionReceipt,
  type ReceiptCheck, type StoredDesignDecision,
  type DesignDecisionProofState, type DesignDecisionRequestMessage, type DesignDecisionResultMessage, type DesignDecisionTicketState, type DesignDecisionView,
} from "@cairn/contract";
import { pivotStanding, tiePivot, type PivotStanding } from "./design-decision-pivot-store.ts";
import {
  addDesignDecision, addDesignDecisionTickets, checkedWords, readDesignDecisionsInForce, replaceReceipt, sameWords, standingOf, type CheckedDesignDecision, type Standing,
} from "./design-decision-store.ts";
import type { FeedConsumer } from "./feed/index.ts";
import type { LeaseScheduler } from "./lease/index.ts";
import type { LookUpTicket, TicketProject } from "./linear-ticket-lookup.ts";
import { isCurrentLane, UNNAMED_CREW } from "./operator-asks.ts";
import { matchesTrackedProject } from "./operator-rulings-handler.ts";
import { briefSource, checkReceipt, receiptToldAt, recheckReceipts, withSource, type ReceiptCheckOptions } from "./receipt-check.ts";
import type { RouterDispositionTable, RouterHandlerContext } from "./router/router.ts";
import { displayNameOf, holdsKey, type SenderIdentityStore } from "./sender-identity.ts";
import { loadItemEvidence } from "./tracked-work-read.ts";
import { resolvePostMerge, waitsAfterMerge } from "./tracked-work-state.ts";
import type { TrackedWorkStore } from "./tracked-work-store.ts";

type Result = DesignDecisionResultMessage["result"];
type Refusal = Extract<Result, { kind: "error" }>;
type Handler = Extract<RouterDispositionTable["design-decision.request"], { kind: "handler" }>;
type Options = Readonly<{
  database: () => DatabaseSync | undefined;
  feed: Pick<FeedConsumer, "getRoster">;
  identities: SenderIdentityStore;
  lookUp: LookUpTicket;
  trackedStore: () => TrackedWorkStore | undefined;
  /** Whether no connected workspace has the team, after reading the teams again. */
  lacksTeam: (teamKey: string) => Promise<boolean>;
  mergeProof?: (decision: CheckedDesignDecision, key: string) => DesignDecisionProofState;
  /** Saves the question and what `tie` writes beside it, or neither. */
  postQuestion: (machine: string, owner: string, decision: string, operation: Extract<AskOperation, { action: "post" }>,
    tie: (db: DatabaseSync) => void) => string | undefined;
  schedule?: LeaseScheduler;
  onError(error: unknown): void;
  now?: () => Date;
}>;
/** `refusal` says why a key cannot be taken; a key with none is stored even when Linear cannot be read. */
type Ticket = Readonly<{ state: DesignDecisionTicketState; refusal?: string }>;

const EVERY_ACTION_FIELDS = ["type", "requestId", "action", "paneId"];
const ACTION_FIELDS: Readonly<Record<DesignDecisionRequestMessage["action"], readonly string[]>> = {
  list: ["offset"],
  build: ["id", "tickets"],
  pivot: ["id", "tried", "showed", "evidence", "instead", "end", "words", "saidAt", "covers", "proof", "message", "machine", "ask",
    "noMessageReason", "conversation", "tickets"],
  add: ["words", "saidAt", "covers", "proof", "message", "machine", "ask", "noMessageReason", "conversation", "tickets", "different"],
};

/** A field an action would drop looks like a change that was made. */
function extraField(request: DesignDecisionRequestMessage): string | undefined {
  const taken = [...EVERY_ACTION_FIELDS, ...ACTION_FIELDS[request.action]];
  return Object.entries(request).find(([name, value]) => value !== undefined && !taken.includes(name))?.[0];
}
const refuse = (code: Refusal["code"], detail: string): Refusal => ({ kind: "error", code, detail });
const UNREADABLE = refuse("unreadable", "The design decisions could not be read");

/** Every one of these is stored and shown. Says which one holds a key. */
function keyProblem(texts: Readonly<Record<string, string | undefined>>): string | undefined {
  const keyed = Object.entries(texts).find(([, text]) => text !== undefined && holdsKey(text));
  return keyed === undefined ? undefined : `The ${keyed[0]} text holds a key, so it is not taken`;
}

const link = (askId: string) => `${OPERATOR_ASKS_PATH}/${askId}`;

/** The agent's side of a question, which the new entry keeps beside the operator's words. */
function proposalLines({ basis, change }: DesignDecisionPivot, check?: ReceiptCheck): string[] {
  const lines = basis.kind === "evidence"
    ? [`Tried: ${basis.tried}`, `It showed: ${basis.showed}`, `Evidence: ${basis.evidence}`, `Instead: ${basis.instead}`]
    : [`New words, as the agent recorded them, said ${basis.saidAt}: ${quoted(basis.words)}`,
      `Receipt: ${receiptWords(basis.receipt)}${check === undefined ? "" : `: ${receiptCheckWords(check)}`}`];
  const next = change === undefined ? ["The decision would end."]
    : [`Would cover: ${change.covers}`, `Proof: ${change.proof}`, ...change.tickets.map((key) => `Ticket: ${key}`)];
  return [...lines, ...next];
}

const IN_FORCE_MAX_CHARS = 6_000;
/** The page reads the question as Markdown and agents read it raw, so only what works inside a line is escaped. A link stays whole. */
const shown = (line: string) => /^(?:Evidence: https:|Ticket: )/u.test(line) ? line : line.replace(/[\\`*_[\]<>~|&]/gu, "\\$&");
const paragraphs = (lines: readonly string[]) => lines.map(shown).join("\n\n");

function inForceText({ words, chose, proposal }: StoredDesignDecision): string {
  const text = paragraphs([
    `In force: ${words === "" ? "no typed words" : quoted(words)}`,
    ...(chose === undefined ? [] : [`The operator chose ${quoted(chose)}`]),
    ...(proposal === undefined ? [] : ["The agent's proposal:", ...proposal.split("\n")]),
  ]);
  return text.length <= IN_FORCE_MAX_CHARS ? text
    : `${text.slice(0, IN_FORCE_MAX_CHARS)}\n\n... cut, the whole text is in the list of design decisions`;
}

/** Why no new question is asked, or the answer of the same one. */
function withoutAsking(standing: Exclude<PivotStanding, { kind: "free" }>, decisionId: string): Result {
  if (standing.kind === "not-found") return refuse("not-found", "No design decision has that ID");
  if (standing.kind === "ended") {
    return refuse("invalid", standing.replacedBy === undefined ? "That design decision has ended"
      : `That design decision was replaced by ${standing.replacedBy}. Pivot from that one.`);
  }
  if (standing.kind === "other-open") {
    return refuse("invalid", `A question about ${decisionId} is already open: ${link(standing.askId)}`);
  }
  const { askId, answer, endedSince } = standing;
  if (answer === undefined) return { kind: "asked", askId, outcome: `The operator is already asked: ${link(askId)}` };
  const saved = answer.saved === undefined ? "" : `. Saved as ${answer.saved}`;
  const since = endedSince === undefined ? "" : `. The decision has ended since${endedSince.replacedBy === undefined ? "" : ` and was replaced by ${endedSince.replacedBy}`}`;
  return { kind: "asked", askId, outcome: `The operator already answered ${quoted(answer.choice)}: ${link(askId)}${saved}${since}` };
}

export function designDecisionDisposition(options: Options): Handler {
  const now = options.now ?? (() => new Date());

  const schedule: LeaseScheduler = options.schedule ?? ((delayMs, callback) => {
    const timer = setTimeout(callback, delayMs);
    return () => clearTimeout(timer);
  });

  const receipts: ReceiptCheckOptions = { database: options.database, identities: options.identities, onError: options.onError, now };
  // At each host start, for results that can still change.
  recheckReceipts(receipts);

  async function ticket(key: string, timeIsUp: () => boolean, again = false): Promise<Ticket> {
    try {
      let project: TicketProject | null | undefined;
      let connectionId: string | undefined;
      const answer = (await options.lookUp(key))((found, connection) => { project = found; connectionId = connection; });
      if (answer.outcome === "read") {
        const { category, name: workflowStateName } = answer.ticket.status;
        if (category !== "completed") return { state: category === "canceled" ? "canceled" : "open" };
        if (project == null || connectionId === undefined) return { state: "done" };
        const store = options.trackedStore();
        if (store === undefined) return { state: "unread" };
        const matchedProject = project;
        const items = store.listItems().filter((item) => item.projectRef.connectionId === connectionId
          && (matchesTrackedProject(store, item, matchedProject.id) || matchesTrackedProject(store, item, matchedProject.slugId)));
        const workflows = items.map((item) => resolvePostMerge(item, loadItemEvidence(store, item)));
        return { state: workflows.some((setting) => waitsAfterMerge({ category, workflowStateName }, setting.waiting)) ? "open" : "done" };
      }
      if (answer.reason === "not-found") return { state: "not-found", refusal: `Linear has no ticket ${key}` };
      if (answer.reason !== "not-connected") return { state: "unread" };
      if (await options.lacksTeam(key.slice(0, key.lastIndexOf("-")))) return { state: "unread", refusal: `No connected workspace has the team of ${key}` };
      // The check read the teams again, so a new team's ticket can be looked up now.
      return again || timeIsUp() ? { state: "unread" } : await ticket(key, timeIsUp, true);
    } catch (error) {
      options.onError(error);
      return { state: "unread" };
    }
  }

  /** One limit for a whole request; a ticket is asked once and is "unread" if Linear has not answered by then. */
  function ticketReader() {
    const limit = Promise.withResolvers<Ticket>();
    let over = false;
    const cancel = schedule(DESIGN_DECISION_TICKET_LIMIT_MS, () => {
      over = true;
      limit.resolve({ state: "unread" });
    });
    const asked = new Map<string, Promise<Ticket>>();
    const read = async (keys: readonly string[]) => new Map(await Promise.all(keys.map(async (key) => {
      const answer = asked.get(key) ?? (over ? limit.promise : Promise.race([ticket(key, () => over), limit.promise]));
      asked.set(key, answer);
      return [key, await answer] as const;
    })));
    return { read, cancel };
  }
  type ReadTickets = ReturnType<typeof ticketReader>["read"];

  function view(decision: CheckedDesignDecision, read: ReadonlyMap<string, Ticket>): DesignDecisionView {
    const { entry, check, links } = withSource(receipts, decision);
    const live = entry.words === "" && decision.replacement === undefined
      ? readDesignDecisionsInForce(options.database, options.onError) : undefined;
    const effective = live === undefined ? decision : live.kind === "read" ? live.decisions.find(item => item.entry.id === entry.id) : undefined;
    const tickets = entry.tickets.map((key) => {
      const state = read.get(key)?.state ?? "unread";
      const mergeProof = effective !== undefined && (state === "done" || state === "canceled") ? options.mergeProof?.(effective, key) ?? "unread" : "unread";
      return { key, state, mergeProof } as const;
    });
    const built = tickets.some(({ mergeProof }) => mergeProof === "verified") &&
      tickets.every(({ mergeProof }) => mergeProof === "verified" || mergeProof === "canceled");
    return { ...entry, ...links, check, tickets, built, nobodyBuilds: tickets.every(({ state }) => state === "canceled" || state === "not-found") };
  }

  async function list(offset: number, readTickets: ReadTickets): Promise<Result> {
    const inForce = recheckReceipts(receipts);
    if (inForce.kind === "unreadable") return UNREADABLE;
    const page = inForce.decisions.slice(offset, offset + DESIGN_DECISION_PAGE_SIZE);
    const read = await readTickets(page.flatMap(({ entry }) => entry.tickets));
    const next = offset + DESIGN_DECISION_PAGE_SIZE;
    const brief = (decision: DesignDecisionView): DesignDecisionView => ({ ...decision, check: briefSource(decision.check) });
    return { kind: "list", decisions: page.map((decision) => brief(view(decision, read))), total: inForce.decisions.length,
      ...(next < inForce.decisions.length ? { nextOffset: next } : {}) };
  }

  async function build(request: DesignDecisionRequestMessage, readChecked: (keys: readonly string[]) => Promise<Refusal | ReadonlyMap<string, Ticket>>,
    readTickets: ReadTickets): Promise<Result> {
    const asked = designDecisionTickets(request.tickets ?? []);
    if ("problem" in asked) return refuse("invalid", asked.problem);
    const { id } = request;
    if (id === undefined || asked.keys.length === 0) return refuse("invalid", "Give the decision's ID and its tickets");
    const read = await readChecked(asked.keys);
    if ("kind" in read) return read;
    const db = options.database();
    if (db === undefined) return UNREADABLE;
    const built = addDesignDecisionTickets(db, id, asked.keys);
    if (built === "not-found") return refuse("not-found", "No design decision has that ID");
    if (built === "ended") return refuse("invalid", "That design decision has ended");
    if (built === "too-many") return refuse("invalid", `At most ${DESIGN_DECISION_MAX_TICKETS} tickets`);
    const all = await readTickets(built.entry.tickets);
    return { kind: "saved", decision: view(built, all) };
  }

  async function write(request: DesignDecisionRequestMessage, node: string, context: RouterHandlerContext,
    readTickets: ReadTickets): Promise<Result> {
    const roster = options.feed.getRoster({ completedOnly: true });
    // The machine is proven by its credential; the pane is only stated by the caller.
    const paneId = request.paneId;
    if (paneId === undefined || options.identities.resolvePaneIdentity(node, paneId, roster) === undefined) {
      return refuse("not-found", "Agent pane unavailable");
    }
    const message = roster.find(entry => entry.nodeId === node && entry.message.paneId === paneId)?.message;
    const writer = { node, writtenBy: message === undefined ? undefined : displayNameOf(message) };

    // Linear is read before the transaction begins, which cannot wait.
    const readChecked = async (keys: readonly string[]) => {
      const read = await readTickets(keys);
      const problem = keys.map((key) => read.get(key)!.refusal).find((refusal) => refusal !== undefined);
      if (problem !== undefined) return refuse("invalid", problem);
      return isCurrentLane(context) ? read : refuse("unauthenticated", "Current lane credential required");
    };

    if (request.action === "build") return build(request, readChecked, readTickets);

    if (request.action === "pivot") return pivot(request, { ...writer, paneId }, context, readChecked);

    return add(request, writer, readChecked, readTickets);
  }

  /** Refuses words that the receipt shows are not the operator's. What cannot be read is passed on with its result. */
  function checkSaid(receipt: DesignDecisionReceipt, words: string): Refusal | Exclude<ReturnType<typeof checkReceipt>, { refused: string }> {
    const check = checkReceipt(receipts, receipt, words);
    if ("refused" in check) return refuse("invalid", check.refused);
    if (check.result === "not-in-words") return refuse("invalid", "The words are not in that message");
    return check.result === "not-from-operator" ? refuse("invalid", "The operator did not send that message") : check;
  }

  async function existingResult(db: DatabaseSync, standing: Standing, draft: DesignDecisionDraft, check: ReceiptCheck,
    readTickets: ReadTickets): Promise<Result> {
    const hint = standing.kind !== "same" && standing.anotherDecision === true
      ? " For another decision from the same message, add it as different." : "";
    if (standing.kind === "ended") {
      return refuse("invalid", `That decision ended on ${standing.at}. To start it again, ask the operator and add their answer.${hint}`);
    }
    if (standing.kind === "replaced") {
      return refuse("invalid", `${standing.id} has this source or says this, and was replaced by ${standing.by}. To change that one, use cairn decision pivot ${standing.by}.${hint}`);
    }
    const repeat = standing.decision;
    // The same words about another thing are no receipt for this entry.
    const readable = repeat.check.result !== "found" && check.result === "found" && sameWords(repeat.entry.covers) === sameWords(draft.covers)
      ? checkReceipt(receipts, draft.receipt, checkedWords(repeat.entry)) : undefined;
    const kept = readable === undefined || "refused" in readable || readable.result !== "found"
      ? repeat : replaceReceipt(db, repeat, draft.receipt, readable, now());
    return { kind: "same", decision: view(kept, await readTickets(kept.entry.tickets)) };
  }

  /** Asks for the receipt before anything is saved. Words that are not the operator's there are refused. */
  async function add(request: DesignDecisionRequestMessage, writer: Parameters<typeof addDesignDecision>[2],
    readChecked: (keys: readonly string[]) => Promise<Refusal | ReadonlyMap<string, Ticket>>, readTickets: ReadTickets): Promise<Result> {
    const given = readDesignDecisionDraft(request);
    if ("problem" in given) return refuse("invalid", given.problem);
    const { draft } = given;
    // The words are looked at with their receipt.
    const keyed = keyProblem({ covers: draft.covers, proof: draft.proof, machine: request.machine,
      noMessageReason: request.noMessageReason, conversation: request.conversation });
    if (keyed !== undefined) return refuse("invalid", keyed);
    const check = checkSaid(draft.receipt, draft.words);
    if ("kind" in check) return check;
    const different = request.different === true;
    const toldAt = receiptToldAt(receipts, draft.receipt);
    const earlyDb = options.database();
    if (earlyDb === undefined) return UNREADABLE;
    const existing = standingOf(earlyDb, draft, different, toldAt);
    if (existing !== undefined) return existingResult(earlyDb, existing, draft, check, readTickets);
    const read = await readChecked(draft.tickets);
    if ("kind" in read) return read;
    const db = options.database();
    if (db === undefined) return UNREADABLE;
    const added = addDesignDecision(db, draft, writer, different, check, now(), toldAt);
    if (added.kind === "saved") return { kind: "saved", decision: view(added.decision, read) };
    return existingResult(db, added, draft, check, readTickets);
  }

  async function pivot(request: DesignDecisionRequestMessage, { paneId, ...writer }: Readonly<{ paneId: string; node: string; writtenBy: string | undefined }>,
    context: RouterHandlerContext, readChecked: (keys: readonly string[]) => Promise<Refusal | ReadonlyMap<string, Ticket>>): Promise<Result> {
    const given = readDesignDecisionPivot(request);
    if ("problem" in given) return refuse("invalid", given.problem);
    const { words, tried, showed, evidence, instead, covers, proof, machine, noMessageReason, conversation } = request;
    const keyed = keyProblem({ words, tried, showed, evidence, instead, covers, proof, machine, noMessageReason, conversation });
    if (keyed !== undefined) return refuse("invalid", keyed);
    // A repeat is answered before Linear is asked, so a ticket deleted since cannot hide it.
    const earlier = options.database();
    if (earlier === undefined) return UNREADABLE;
    const before = pivotStanding(earlier, given.pivot);
    if (before.kind === "repeat") return withoutAsking(before, given.pivot.decisionId);
    // Before the question, which would otherwise quote words the operator never wrote.
    const said = given.pivot.basis.kind === "words" ? checkSaid(given.pivot.basis.receipt, given.pivot.basis.words) : undefined;
    if (said !== undefined && "kind" in said) return said;
    const read = await readChecked(given.pivot.change?.tickets ?? []);
    if ("kind" in read) return read;
    const db = options.database();
    if (db === undefined) return UNREADABLE;
    const { decisionId, change, basis } = given.pivot;
    const standing = pivotStanding(db, given.pivot);
    if (standing.kind !== "free") return withoutAsking(standing, decisionId);
    const askId = randomUUID();
    const lines = proposalLines(given.pivot, said);
    const proposal = lines.join("\n");
    const heading = basis.kind === "evidence" ? "The agent reports" : "The agent reports new words";
    const problem = options.postQuestion(writer.node, context.laneAskOwner!, decisionId, {
      action: "post", id: askId, pane: paneId, crew: UNNAMED_CREW,
      title: `${change === undefined ? "End" : "Change"} design decision ${decisionId}?`,
      body: `Design decision ${decisionId}\n\n${inForceText(standing.entry)}\n\n${heading}:\n\n${paragraphs(lines)}`,
      options: [DESIGN_DECISION_KEEP, change === undefined ? DESIGN_DECISION_END : DESIGN_DECISION_CHANGE],
    }, (database) => tiePivot(database, askId, { pivot: given.pivot, proposal, writer }));
    return problem === undefined ? { kind: "asked", askId, outcome: `Asked the operator: ${link(askId)}` } : refuse("invalid", problem);
  }

  return {
    kind: "handler",
    async handle(request, context: RouterHandlerContext) {
      let result: Result;
      const tickets = ticketReader();
      const extra = extraField(request);
      try {
        result = context.laneNodeId === undefined || !isCurrentLane(context) ? refuse("unauthenticated", "Current lane credential required")
          : extra !== undefined ? refuse("invalid", `${request.action} does not take ${extra}`)
          : request.action === "list" ? await list(request.offset ?? 0, tickets.read)
          : await write(request, context.laneNodeId, context, tickets.read);
      } catch (error) {
        options.onError(error);
        result = refuse("unavailable", "Design decisions unavailable");
      }
      tickets.cancel();
      context.send({ type: "design-decision.result", requestId: request.requestId, result });
    },
  };
}
