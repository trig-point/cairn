import { isDeepStrictEqual } from "node:util";
import type { OperatorRulingRequestMessage, OperatorRulingResultMessage } from "@cairn/contract";
import { CONTROL_CHARACTER_PATTERN } from "@cairn/contract/operator-ruling";
import { KEEL_TICKET_KEY, type TrackedItem } from "@cairn/contract/tracked-work";
import type { LookUpTicket } from "./linear-ticket-lookup.ts";
import { openOperatorRulings } from "./operator-rulings.ts";
import { checkReceipt, type ReceiptCheckOptions } from "./receipt-check.ts";
import type { RouterDisposition, RouterHandlerContext } from "./router/router.ts";
import { sameLinearProject } from "./tracked-work-keys.ts";
import { newestConfirmed } from "./tracked-work-state.ts";
import type { TrackedWorkStore } from "./tracked-work-store.ts";

type Disposition = Extract<RouterDisposition<"operator.ruling.request">, { kind: "handler" }> & { close(): void };
type Mutation = Exclude<OperatorRulingRequestMessage["operation"], { action: "list" }>;
type AsyncWorkClosed = (work: readonly string[]) => Promise<boolean>;
type RulingWorkSources = Readonly<{
  lookUpTicket: LookUpTicket;
  trackedStore: () => TrackedWorkStore | undefined;
  connections: () => readonly Readonly<{ connectionId: string }>[];
  onError: (error: unknown) => void;
}>;

const controlCharacters = new RegExp(CONTROL_CHARACTER_PATTERN.source, "gu");
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;

const isClosedCategory = (category: string): boolean => category === "completed" || category === "canceled";

function isSqliteContention(error: unknown): boolean {
  if (!(error instanceof Error) || !("errcode" in error) || typeof error.errcode !== "number") return false;
  const primaryCode = error.errcode & 0xff;
  return primaryCode === SQLITE_BUSY || primaryCode === SQLITE_LOCKED;
}

function ticketStateInMembers(store: TrackedWorkStore, item: TrackedItem, key: string): "open" | "closed" | "unknown" {
  const members = newestConfirmed(store.listObservations("membership", item.projectRef))?.snapshot?.members ?? [];
  let sawClosed = false;
  for (const member of members) {
    if (member.presence !== "present") continue;
    if (member.identifier !== key && member.previousIdentifiers?.includes(key) !== true) continue;
    if (!isClosedCategory(member.category)) return "open";
    sawClosed = true;
  }
  return sawClosed ? "closed" : "unknown";
}

function ticketClosedInStore(store: TrackedWorkStore, connectionIds: readonly string[], key: string): boolean {
  let sawClosed = false;
  const seenConnections = new Set(connectionIds);
  for (const item of store.listItems()) {
    seenConnections.add(item.projectRef.connectionId);
    const state = ticketStateInMembers(store, item, key);
    if (state === "open") return false;
    if (state === "closed") sawClosed = true;
  }
  for (const connectionId of seenConnections) {
    const ticket = store.outsideTickets(connectionId).get(key)?.answer?.ticket;
    if (ticket == null) continue;
    if (!isClosedCategory(ticket.category)) return false;
    sawClosed = true;
  }
  return sawClosed;
}

function matchesTrackedProject(store: TrackedWorkStore, item: TrackedItem, target: string): boolean {
  if (sameLinearProject([item.projectRef.externalId, item.canonicalProjectId], [target])) return true;
  const projectRead = newestConfirmed(store.listObservations("project", item.projectRef));
  return projectRead?.outcome === "read" && projectRead.snapshot.url.split("/").at(-1) === target;
}

function projectClosedInStore(store: TrackedWorkStore, target: string): boolean {
  let matched = false;
  for (const item of store.listItems()) {
    if (!matchesTrackedProject(store, item, target)) continue;
    matched = true;
    if (item.abandonment !== null) continue;
    const membership = newestConfirmed(store.listObservations("membership", item.projectRef));
    if (membership?.outcome !== "read" || membership.snapshot.members.length === 0) return false;
    const allClosed = membership.snapshot.members.every(
      member => member.presence === "present" && isClosedCategory(member.category),
    );
    if (!allClosed) return false;
  }
  return matched;
}

async function isWorkItemClosed(target: string, sources: RulingWorkSources): Promise<boolean> {
  if (KEEL_TICKET_KEY.test(target)) {
    try {
      const response = (await sources.lookUpTicket(target))();
      if (response.outcome === "read") return isClosedCategory(response.ticket.status.category);
      if (response.reason === "not-found") return false;
    } catch (error) { sources.onError(error); }
  }
  try {
    const store = sources.trackedStore();
    if (store === undefined) return false;
    return KEEL_TICKET_KEY.test(target)
      ? ticketClosedInStore(store, sources.connections().map(({ connectionId }) => connectionId), target)
      : projectClosedInStore(store, target);
  } catch (error) {
    sources.onError(error);
    return false;
  }
}

/** Checks whether the host has read every named ticket or tracked project as closed. */
export function createRulingWorkClosed(sources: RulingWorkSources): AsyncWorkClosed {
  return async work => work.length > 0 && (await Promise.all(work.map(target => isWorkItemClosed(target, sources)))).every(Boolean);
}

function authenticated(context: RouterHandlerContext): Readonly<{ machine: string; owner: string }> | undefined {
  const { laneNodeId: machine, laneAskOwner: owner } = context;
  if (machine === undefined || owner === undefined || context.revoked?.aborted !== false || context.laneCredentialCurrent?.() !== true) return undefined;
  return { machine, owner };
}

async function checkWorkClosed(work: readonly string[], check: AsyncWorkClosed, onError: (error: unknown) => void): Promise<boolean> {
  try { return await check(work); }
  catch (error) { onError(error); return false; }
}

async function executeMutation(
  store: ReturnType<typeof openOperatorRulings>, operation: Mutation, actor: Readonly<{ machine: string; owner: string }>,
  receivedAt: string, workClosed: AsyncWorkClosed, onError: (error: unknown) => void,
  stillAllowed: () => "ok" | "closed" | "unauthenticated",
): Promise<OperatorRulingResultMessage["result"] | "closed"> {
  const work = operation.action === "clear" ? store.pendingWorkForClear(operation, receivedAt) : undefined;
  if (work === undefined) return store.mutate(operation, { ...actor, receivedAt });
  const allClosed = await checkWorkClosed(work, workClosed, onError);
  const status = stillAllowed();
  if (status === "closed") return "closed";
  if (status === "unauthenticated") return { kind: "error", code: "unauthenticated" };
  return store.mutate(operation, { ...actor, receivedAt: new Date().toISOString() },
    candidate => isDeepStrictEqual(candidate, work) && allClosed);
}

export function operatorRulingDisposition(
  statePath: string, isHost: boolean, receipts: ReceiptCheckOptions, openStore = openOperatorRulings,
  workClosed: AsyncWorkClosed = () => Promise.resolve(false),
): Disposition {
  let store: ReturnType<typeof openOperatorRulings> | undefined;
  let closed = false;
  return {
    kind: "handler",
    close() {
      closed = true;
      store?.close();
      store = undefined;
    },
    async handle({ requestId, operation }, context) {
      const send = (result: OperatorRulingResultMessage["result"]) =>
        context.send({ type: "operator.ruling.result", requestId, result });
      if (!isHost) {
        send({ kind: "error", code: "not-host" });
        return;
      }
      const actor = authenticated(context);
      if (actor === undefined) {
        send({ kind: "error", code: "unauthenticated" });
        return;
      }
      if (closed) {
        context.send({ type: "error", requestId, code: "internal", message: "Operator rulings unavailable" });
        return;
      }

      let result: OperatorRulingResultMessage["result"];
      try {
        const receivedAt = new Date().toISOString();
        store ??= openStore(statePath, (source, words) => checkReceipt(receipts, source, words));
        const outcome = operation.action === "list"
          ? store.list(operation.includeEnded, receivedAt, operation.cursor, operation.withTexts)
          : await executeMutation(store, operation, actor, receivedAt, workClosed, receipts.onError,
            () => closed ? "closed" : authenticated(context) === undefined ? "unauthenticated" : "ok");
        if (outcome === "closed") {
          context.send({ type: "error", requestId, code: "internal", message: "Operator rulings unavailable" });
          return;
        }
        result = outcome;
      } catch (error) {
        if (!isSqliteContention(error)) throw error;
        result = { kind: "error", code: "busy", detail: "Rulings store busy. Retry." };
      }
      if (result.kind === "error" && result.detail !== undefined) {
        const detail = result.detail.replace(controlCharacters, "");
        send({ kind: "error", code: result.code, ...(detail === "" ? {} : { detail }) });
        return;
      }
      send(result);
    },
  };
}
