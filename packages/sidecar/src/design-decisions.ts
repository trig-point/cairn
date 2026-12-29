import type { DatabaseSync } from "node:sqlite";
import {
  DESIGN_DECISION_MAX_TICKETS, DESIGN_DECISION_PAGE_SIZE, DESIGN_DECISION_TICKET_LIMIT_MS, designDecisionTickets, readDesignDecisionDraft,
  type DesignDecisionRequestMessage, type DesignDecisionResultMessage, type DesignDecisionTicketState, type DesignDecisionView,
} from "@cairn/contract";
import {
  addDesignDecision, addDesignDecisionTickets, findDesignDecision, replaceReceipt, sameWords, type CheckedDesignDecision,
} from "./design-decision-store.ts";
import type { FeedConsumer } from "./feed/index.ts";
import type { LeaseScheduler } from "./lease/index.ts";
import type { LookUpTicket } from "./linear-ticket-lookup.ts";
import { isCurrentLane } from "./operator-asks.ts";
import { briefSource, checkReceipt, recheckReceipts, withSource, type ReceiptCheckOptions } from "./receipt-check.ts";
import type { RouterDispositionTable, RouterHandlerContext } from "./router/router.ts";
import { displayNameOf, holdsKey, type SenderIdentityStore } from "./sender-identity.ts";

type Result = DesignDecisionResultMessage["result"];
type Refusal = Extract<Result, { kind: "error" }>;
type Handler = Extract<RouterDispositionTable["design-decision.request"], { kind: "handler" }>;
type Options = Readonly<{
  database: () => DatabaseSync | undefined;
  feed: Pick<FeedConsumer, "getRoster">;
  identities: SenderIdentityStore;
  lookUp: LookUpTicket;
  /** Whether no connected workspace has the team, after reading the teams again. */
  lacksTeam: (teamKey: string) => Promise<boolean>;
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
  add: ["words", "saidAt", "covers", "proof", "message", "machine", "ask", "noMessageReason", "conversation", "tickets", "different"],
};

/** A field an action would drop looks like a change that was made. */
function extraField(request: DesignDecisionRequestMessage): string | undefined {
  const taken = [...EVERY_ACTION_FIELDS, ...ACTION_FIELDS[request.action]];
  return Object.entries(request).find(([name, value]) => value !== undefined && !taken.includes(name))?.[0];
}
const refuse = (code: Refusal["code"], detail: string): Refusal => ({ kind: "error", code, detail });
const UNREADABLE = refuse("unreadable", "The design decisions could not be read");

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
      const answer = (await options.lookUp(key))();
      if (answer.outcome === "read") {
        const { category } = answer.ticket.status;
        return { state: category === "completed" ? "done" : category === "canceled" ? "canceled" : "open" };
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
    const { entry, check } = withSource(receipts, decision);
    const tickets = entry.tickets.map((key) => ({ key, state: read.get(key)?.state ?? "unread" }));
    return { ...entry, check, tickets, nobodyBuilds: tickets.every(({ state }) => state === "canceled" || state === "not-found") };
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

    if (request.action === "build") {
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
      if (built === "too-many") return refuse("invalid", `At most ${DESIGN_DECISION_MAX_TICKETS} tickets`);
      const all = await readTickets(built.entry.tickets);
      return { kind: "saved", decision: view(built, all) };
    }

    return add(request, writer, readChecked, readTickets);
  }

  /** Asks for the receipt before anything is saved. Words that are not the operator's there are refused. */
  async function add(request: DesignDecisionRequestMessage, writer: Parameters<typeof addDesignDecision>[2],
    readChecked: (keys: readonly string[]) => Promise<Refusal | ReadonlyMap<string, Ticket>>, readTickets: ReadTickets): Promise<Result> {
    const given = readDesignDecisionDraft(request);
    if ("problem" in given) return refuse("invalid", given.problem);
    const { draft } = given;
    // Every text of an entry is stored and shown. The words are looked at with their receipt.
    const texts = { covers: draft.covers, proof: draft.proof, machine: request.machine, noMessageReason: request.noMessageReason, conversation: request.conversation };
    const keyed = Object.entries(texts).find(([, text]) => text !== undefined && holdsKey(text));
    if (keyed !== undefined) return refuse("invalid", `The ${keyed[0]} text holds a key, so it is not taken`);
    const check = checkReceipt(receipts, draft.receipt, draft.words);
    if ("refused" in check) return refuse("invalid", check.refused);
    if (check.result === "not-in-words") return refuse("invalid", "The words are not in that message");
    if (check.result === "not-from-operator") return refuse("invalid", "The operator did not send that message");
    const read = await readChecked(draft.tickets);
    if ("kind" in read) return read;
    const db = options.database();
    if (db === undefined) return UNREADABLE;
    const repeat = request.different === true ? undefined : findDesignDecision(db, draft);
    if (repeat === undefined) return { kind: "saved", decision: view(addDesignDecision(db, draft, writer, check, now()), read) };
    // The same words about another thing are no receipt for this entry.
    const readable = repeat.check.result !== "found" && check.result === "found" && sameWords(repeat.entry.covers) === sameWords(draft.covers) ? checkReceipt(receipts, draft.receipt, repeat.entry.words) : undefined;
    const kept = readable === undefined || "refused" in readable || readable.result !== "found"
      ? repeat : replaceReceipt(db, repeat, draft.receipt, readable, now());
    return { kind: "same", decision: view(kept, await readTickets(kept.entry.tickets)) };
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
