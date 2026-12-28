import type { DatabaseSync } from "node:sqlite";
import {
  DESIGN_DECISION_MAX_TICKETS, DESIGN_DECISION_PAGE_SIZE, designDecisionTickets, readDesignDecisionDraft,
  type DesignDecisionRequestMessage, type DesignDecisionResultMessage, type DesignDecisionTicketState, type DesignDecisionView,
} from "@cairn/contract";
import { addDesignDecision, addDesignDecisionTickets, readDesignDecisionsInForce, type CheckedDesignDecision } from "./design-decision-store.ts";
import type { FeedConsumer } from "./feed/index.ts";
import type { LookUpTicket } from "./linear-ticket-lookup.ts";
import { isCurrentLane } from "./operator-asks.ts";
import type { RouterDispositionTable, RouterHandlerContext } from "./router/router.ts";
import { displayNameOf, type SenderIdentityStore } from "./sender-identity.ts";

type Result = DesignDecisionResultMessage["result"];
type Refusal = Extract<Result, { kind: "error" }>;
type Handler = Extract<RouterDispositionTable["design-decision.request"], { kind: "handler" }>;
type Options = Readonly<{
  database: () => DatabaseSync | undefined;
  feed: Pick<FeedConsumer, "getRoster">;
  identities: SenderIdentityStore;
  lookUp: LookUpTicket;
  /** The teams of the connected Linear workspaces. */
  teamKeys: () => Readonly<{ teams: readonly unknown[] }>;
  onError(error: unknown): void;
  now?: () => Date;
}>;
/** `refusal` says why a key cannot be taken; a key with none is stored even when Linear cannot be read. */
type Ticket = Readonly<{ state: DesignDecisionTicketState; refusal?: string }>;

const refuse = (code: Refusal["code"], detail: string): Refusal => ({ kind: "error", code, detail });
const UNREADABLE = refuse("unreadable", "The design decisions could not be read");

export function designDecisionDisposition(options: Options): Handler {
  const now = options.now ?? (() => new Date());

  async function ticket(key: string): Promise<Ticket> {
    try {
      const answer = (await options.lookUp(key))();
      if (answer.outcome === "read") {
        const { category } = answer.ticket.status;
        return { state: category === "completed" ? "done" : category === "canceled" ? "canceled" : "open" };
      }
      if (answer.reason === "not-found") return { state: "not-found", refusal: `Linear has no ticket ${key}` };
      // With no workspace connected at all, Linear cannot be read, so the key is taken.
      return answer.reason === "not-connected" && options.teamKeys().teams.length > 0
        ? { state: "unread", refusal: `No connected workspace has the team of ${key}` }
        : { state: "unread" };
    } catch (error) {
      options.onError(error);
      return { state: "unread" };
    }
  }

  const readTickets = async (keys: readonly string[]) =>
    new Map(await Promise.all([...new Set(keys)].map(async (key) => [key, await ticket(key)] as const)));

  function view({ entry, check }: CheckedDesignDecision, read: ReadonlyMap<string, Ticket>): DesignDecisionView {
    const tickets = entry.tickets.map((key) => ({ key, state: read.get(key)?.state ?? "unread" }));
    return { ...entry, check, tickets, nobodyBuilds: tickets.every(({ state }) => state === "canceled" || state === "not-found") };
  }

  async function list(offset: number): Promise<Result> {
    const inForce = readDesignDecisionsInForce(options.database, options.onError);
    if (inForce.kind === "unreadable") return UNREADABLE;
    const page = inForce.decisions.slice(offset, offset + DESIGN_DECISION_PAGE_SIZE);
    const read = await readTickets(page.flatMap(({ entry }) => entry.tickets));
    const next = offset + DESIGN_DECISION_PAGE_SIZE;
    return { kind: "list", decisions: page.map((decision) => view(decision, read)),
      ...(next < inForce.decisions.length ? { nextOffset: next } : {}) };
  }

  async function write(request: DesignDecisionRequestMessage, node: string, context: RouterHandlerContext): Promise<Result> {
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
      if (request.id === undefined || asked.keys.length === 0) return refuse("invalid", "Give the decision's ID and its tickets");
      const read = await readChecked(asked.keys);
      if ("kind" in read) return read;
      const db = options.database();
      if (db === undefined) return UNREADABLE;
      const built = addDesignDecisionTickets(db, request.id, asked.keys);
      if (built === "not-found") return refuse("not-found", "No design decision has that ID");
      if (built === "too-many") return refuse("invalid", `At most ${DESIGN_DECISION_MAX_TICKETS} tickets`);
      const all = await readTickets(built.entry.tickets);
      return { kind: "saved", decision: view(built, all) };
    }

    const given = readDesignDecisionDraft(request);
    if ("problem" in given) return refuse("invalid", given.problem);
    const read = await readChecked(given.draft.tickets);
    if ("kind" in read) return read;
    const db = options.database();
    if (db === undefined) return UNREADABLE;
    const added = addDesignDecision(db, given.draft, writer, request.different === true, now());
    return { kind: added.kind, decision: view(added.decision, added.kind === "saved" ? read : await readTickets(added.decision.entry.tickets)) };
  }

  return {
    kind: "handler",
    async handle(request, context: RouterHandlerContext) {
      let result: Result;
      try {
        result = context.laneNodeId === undefined || !isCurrentLane(context) ? refuse("unauthenticated", "Current lane credential required")
          : request.action === "list" ? await list(request.offset ?? 0)
          : await write(request, context.laneNodeId, context);
      } catch (error) {
        options.onError(error);
        result = refuse("unavailable", "Design decisions unavailable");
      }
      context.send({ type: "design-decision.result", requestId: request.requestId, result });
    },
  };
}
