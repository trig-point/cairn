import { isDeepStrictEqual } from "node:util";
import type { OperatorRulingRequestMessage, OperatorRulingResultMessage } from "@cairn/contract";
import { CONTROL_CHARACTER_PATTERN } from "@cairn/contract/operator-ruling";
import { normalizeTicketKey, type TrackedItem } from "@cairn/contract/tracked-work";
import type { LookUpTicket } from "./linear-ticket-lookup.ts";
import { openOperatorRulings } from "./operator-rulings.ts";
import { checkReceipt, type ReceiptCheckOptions } from "./receipt-check.ts";
import type { RouterDisposition, RouterHandlerContext } from "./router/router.ts";
import { sameLinearProject } from "./tracked-work-keys.ts";
import { loadItemEvidence } from "./tracked-work-read.ts";
import { deriveTrackedWork } from "./tracked-work-state.ts";
import type { TrackedWorkStore } from "./tracked-work-store.ts";

type Disposition = Extract<RouterDisposition<"operator.ruling.request">, { kind: "handler" }> & { close(): void };
type Mutation = Exclude<OperatorRulingRequestMessage["operation"], { action: "list" }>;
type WorkClosedResolver = (work: readonly string[]) => Promise<() => boolean>;
type RulingWorkSources = Readonly<{
  lookUpTicket: LookUpTicket;
  trackedStore: () => TrackedWorkStore | undefined;
  connections: () => readonly Readonly<{ connectionId: string }>[];
  onError: (error: unknown) => void;
}>;
type WorkItemCheck =
  | Readonly<{ kind: "live-closed" | "refused" }>
  | Readonly<{ kind: "store-ticket"; key: string }>
  | Readonly<{ kind: "store-project"; target: string }>;

const controlCharacters = new RegExp(CONTROL_CHARACTER_PATTERN.source, "gu");
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const PROJECT_CLOSURE_POLICY = {
  refreshIntervalMs: { project: Number.POSITIVE_INFINITY, membership: Number.POSITIVE_INFINITY },
  reviewStates: new Map<string, ReadonlySet<string>>(),
} as const;

const isClosedCategory = (category: string): boolean => category === "completed" || category === "canceled";

function isSqliteContention(error: unknown): boolean {
  if (!(error instanceof Error) || !("errcode" in error) || typeof error.errcode !== "number") return false;
  const primaryCode = error.errcode & 0xff;
  return primaryCode === SQLITE_BUSY || primaryCode === SQLITE_LOCKED;
}

function ticketStateInMembers(store: TrackedWorkStore, item: TrackedItem, key: string): "closed" | "refuse" | "unknown" {
  const [latest] = store.listObservations("membership", item.projectRef);
  if (latest === undefined || latest.confirmed?.outcome !== "read") return "unknown";
  let sawClosed = false;
  for (const member of latest.confirmed.snapshot.members) {
    if (member.presence !== "present") continue;
    if (member.identifier !== key && member.previousIdentifiers?.includes(key) !== true) continue;
    if (latest.latest.outcome === "failed" || !isClosedCategory(member.category)) return "refuse";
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
    if (state === "refuse") return false;
    if (state === "closed") sawClosed = true;
  }
  for (const connectionId of seenConnections) {
    const entry = store.outsideTickets(connectionId).get(key);
    if (entry === undefined) continue;
    if (entry.failure !== null) return false;
    const ticket = entry.answer?.ticket;
    if (ticket == null) continue;
    if (!isClosedCategory(ticket.category)) return false;
    sawClosed = true;
  }
  return sawClosed;
}

function matchesTrackedProject(store: TrackedWorkStore, item: TrackedItem, target: string): boolean {
  if (sameLinearProject([item.projectRef.externalId, item.canonicalProjectId], [target])) return true;
  const [latest] = store.listObservations("project", item.projectRef);
  const confirmed = latest?.confirmed;
  return confirmed?.outcome === "read" && confirmed.snapshot.url.split("/").at(-1) === target;
}

function projectClosedInStore(store: TrackedWorkStore, target: string): boolean {
  let matched = false;
  for (const item of store.listItems()) {
    if (!matchesTrackedProject(store, item, target)) continue;
    matched = true;
    if (item.abandonment !== null) return false;
    const derived = deriveTrackedWork({ item, evidence: loadItemEvidence(store, item), evaluatedAt: 0, policy: PROJECT_CLOSURE_POLICY });
    if (derived.state !== "done" || derived.refreshRequests.some(request => request.reason === "failed")) return false;
  }
  return matched;
}

async function resolveWorkItem(target: string, sources: RulingWorkSources): Promise<WorkItemCheck> {
  const ticketKey = normalizeTicketKey(target);
  if (ticketKey === undefined) return { kind: "store-project", target };
  try {
    const response = (await sources.lookUpTicket(ticketKey))();
    if (response.outcome === "read") {
      return { kind: isClosedCategory(response.ticket.status.category) ? "live-closed" : "refused" };
    }
    if (response.reason === "unavailable" || response.reason === "not-connected") {
      return { kind: "store-ticket", key: ticketKey };
    }
    return { kind: "refused" };
  } catch (error) {
    sources.onError(error);
    return { kind: "refused" };
  }
}

function confirmStoreChecks(checks: readonly WorkItemCheck[], sources: RulingWorkSources): boolean {
  if (checks.length === 0 || checks.some(item => item.kind === "refused")) return false;
  const storeChecks = checks.filter(
    (item): item is Extract<WorkItemCheck, { kind: "store-ticket" | "store-project" }> =>
      item.kind === "store-ticket" || item.kind === "store-project",
  );
  if (storeChecks.length === 0) return true;
  try {
    const store = sources.trackedStore();
    if (store === undefined) return false;
    const connectionIds = sources.connections().map(({ connectionId }) => connectionId);
    return storeChecks.every(item => item.kind === "store-ticket"
      ? ticketClosedInStore(store, connectionIds, item.key)
      : projectClosedInStore(store, item.target));
  } catch (error) {
    sources.onError(error);
    return false;
  }
}

/** Checks whether the host has read every named ticket or tracked project as closed, revalidating stored reads at commit time. */
export function createRulingWorkClosed(sources: RulingWorkSources): WorkClosedResolver {
  return async work => {
    if (work.length === 0) return () => false;
    const checks = await Promise.all(work.map(target => resolveWorkItem(target, sources)));
    return () => confirmStoreChecks(checks, sources);
  };
}

function authenticated(context: RouterHandlerContext): Readonly<{ machine: string; owner: string }> | undefined {
  const { laneNodeId: machine, laneAskOwner: owner } = context;
  if (machine === undefined || owner === undefined || context.revoked?.aborted !== false || context.laneCredentialCurrent?.() !== true) return undefined;
  return { machine, owner };
}

async function resolveWorkClosed(work: readonly string[], check: WorkClosedResolver, onError: (error: unknown) => void): Promise<() => boolean> {
  try { return await check(work); }
  catch (error) { onError(error); return () => false; }
}

async function executeMutation(
  store: ReturnType<typeof openOperatorRulings>, operation: Mutation, actor: Readonly<{ machine: string; owner: string }>,
  receivedAt: string, workClosed: WorkClosedResolver, onError: (error: unknown) => void,
  stillAllowed: () => "ok" | "closed" | "unauthenticated",
): Promise<OperatorRulingResultMessage["result"] | "closed"> {
  const work = operation.action === "clear" ? store.pendingWorkForClear(operation, receivedAt) : undefined;
  if (work === undefined) return store.mutate(operation, { ...actor, receivedAt });
  const confirmClosed = await resolveWorkClosed(work, workClosed, onError);
  const status = stillAllowed();
  if (status === "closed") return "closed";
  if (status === "unauthenticated") return { kind: "error", code: "unauthenticated" };
  return store.mutate(operation, { ...actor, receivedAt: new Date().toISOString() },
    candidate => isDeepStrictEqual(candidate, work) && confirmClosed());
}

export function operatorRulingDisposition(
  statePath: string, isHost: boolean, receipts: ReceiptCheckOptions, openStore = openOperatorRulings,
  workClosed: WorkClosedResolver = () => Promise.resolve(() => false),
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
