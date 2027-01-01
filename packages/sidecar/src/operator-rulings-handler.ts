import { isDeepStrictEqual } from "node:util";
import type { OperatorRulingRequestMessage, OperatorRulingResultMessage } from "@cairn/contract";
import { CONTROL_CHARACTER_PATTERN } from "@cairn/contract/operator-ruling";
import { normalizeTicketKey, type StoredSnapshot, type TrackedItem, type WorkflowCategory } from "@cairn/contract/tracked-work";
import type { LookUpTicket } from "./linear-ticket-lookup.ts";
import { openOperatorRulings } from "./operator-rulings.ts";
import { checkReceipt, type ReceiptCheckOptions } from "./receipt-check.ts";
import type { RouterDisposition, RouterHandlerContext } from "./router/router.ts";
import { sameLinearProject } from "./tracked-work-keys.ts";
import { loadItemEvidence } from "./tracked-work-read.ts";
import { deriveTrackedWork, resolvePostMerge, waitsAfterMerge } from "./tracked-work-state.ts";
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
  | Readonly<{ kind: "refused" }>
  | Readonly<{ kind: "live-ticket"; key: string; settle: Awaited<ReturnType<LookUpTicket>> }>
  | Readonly<{ kind: "store-project"; target: string }>;
type StoredMember = StoredSnapshot<"membership">["members"][number];
type PresentMember = Extract<StoredMember, { presence: "present" }>;

const controlCharacters = new RegExp(CONTROL_CHARACTER_PATTERN.source, "gu");
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const PROJECT_URL_SLUG = /^https:\/\/[^/?#]+\/(?:[^/?#]+\/)*project\/([^/?#]+)(?:[/?#]|$)/u;
const PROJECT_CLOSURE_POLICY = {
  refreshIntervalMs: { project: Number.POSITIVE_INFINITY, membership: Number.POSITIVE_INFINITY },
  reviewStates: new Map<string, ReadonlySet<string>>(),
} as const;

type RulingTicket = Readonly<{ category: WorkflowCategory; workflowStateName: string }>;

function isClosedTicket(ticket: RulingTicket, store?: TrackedWorkStore, item?: TrackedItem): boolean {
  if (ticket.category === "canceled") return true;
  if (ticket.category !== "completed") return false;
  if (store === undefined || item === undefined) return true;
  const project = store.listObservations("project", item.projectRef);
  const workflow = store.listObservations("workflow", item.projectRef);
  return !waitsAfterMerge(ticket, resolvePostMerge(item, { project, workflow }).waiting);
}

function isSqliteContention(error: unknown): boolean {
  if (!(error instanceof Error) || !("errcode" in error) || typeof error.errcode !== "number") return false;
  const primaryCode = error.errcode & 0xff;
  return primaryCode === SQLITE_BUSY || primaryCode === SQLITE_LOCKED;
}

function isMatchingMember(member: StoredMember, keys: ReadonlySet<string>): member is PresentMember {
  if (member.presence !== "present") return false;
  return keys.has(member.identifier) || member.previousIdentifiers?.some(previous => keys.has(previous)) === true;
}

function ticketStateInMembers(store: TrackedWorkStore, item: TrackedItem, key: string): "closed" | "refuse" | "unknown" {
  const [latest] = store.listObservations("membership", item.projectRef);
  if (latest === undefined || latest.confirmed?.outcome !== "read") return "unknown";
  const keys = new Set([key]);
  let sawClosed = false;
  for (const member of latest.confirmed.snapshot.members) {
    if (!isMatchingMember(member, keys)) continue;
    if (latest.latest.outcome === "failed" || !isClosedTicket(member, store, item)) return "refuse";
    sawClosed = true;
  }
  return sawClosed ? "closed" : "unknown";
}

function outsideTicketState(store: TrackedWorkStore, connectionId: string, key: string): "closed" | "refuse" | "unknown" {
  if (store.outsideTicketsAsStored(connectionId).get(key)?.failure != null) return "refuse";
  const entry = store.outsideTickets(connectionId).get(key);
  if (entry === undefined) return "unknown";
  if (entry.failure !== null) return "refuse";
  const ticket = entry.answer?.ticket;
  if (ticket == null) return "unknown";
  const slug = ticket.projectUrl === undefined ? undefined : PROJECT_URL_SLUG.exec(ticket.projectUrl)?.[1];
  const items = store.listItems().filter((item) => item.projectRef.connectionId === connectionId
    && (slug !== undefined && matchesTrackedProject(store, item, slug)
      || store.listObservations("membership", item.projectRef)[0]?.confirmed?.snapshot?.members.some((member) => member.issueRef.externalId === ticket.issueId)));
  const reading = { category: ticket.category, workflowStateName: ticket.statusName };
  return (items.length === 0 ? isClosedTicket(reading) : items.every((item) => isClosedTicket(reading, store, item))) ? "closed" : "refuse";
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
    const state = outsideTicketState(store, connectionId, key);
    if (state === "refuse") return false;
    if (state === "closed") sawClosed = true;
  }
  return sawClosed;
}

function membershipVetoesLiveClosed(store: TrackedWorkStore, item: TrackedItem, keys: ReadonlySet<string>, liveReadAtMs: number): boolean {
  const [latest] = store.listObservations("membership", item.projectRef);
  if (latest === undefined || latest.confirmed?.outcome !== "read") return false;
  const matching = latest.confirmed.snapshot.members.filter(member => isMatchingMember(member, keys));
  if (matching.length === 0) return false;
  if (latest.latest.outcome === "failed" && Date.parse(latest.latest.readAt) > liveReadAtMs) return true;
  return Date.parse(latest.confirmed.readAt) > liveReadAtMs && matching.some(member => !isClosedTicket(member, store, item));
}

function hasNewerStoredVeto(
  store: TrackedWorkStore, activeConnections: ReadonlySet<string>, askedKey: string, answeredKey: string, readAt: string,
): boolean {
  const liveReadAtMs = Date.parse(readAt);
  if (!Number.isFinite(liveReadAtMs)) return true;
  const keys = new Set([askedKey, answeredKey.toUpperCase()]);
  for (const item of store.listItems()) {
    if (!activeConnections.has(item.projectRef.connectionId)) continue;
    if (membershipVetoesLiveClosed(store, item, keys, liveReadAtMs)) return true;
  }
  return false;
}

function matchesTrackedProject(store: TrackedWorkStore, item: TrackedItem, target: string): boolean {
  if (sameLinearProject([item.projectRef.externalId, item.canonicalProjectId], [target])) return true;
  const [latest] = store.listObservations("project", item.projectRef);
  const confirmed = latest?.confirmed;
  return confirmed?.outcome === "read" && PROJECT_URL_SLUG.exec(confirmed.snapshot.url)?.[1] === target;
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
    return { kind: "live-ticket", key: ticketKey, settle: await sources.lookUpTicket(ticketKey) };
  } catch (error) {
    sources.onError(error);
    return { kind: "refused" };
  }
}

function confirmLiveTicket(
  item: Extract<WorkItemCheck, { kind: "live-ticket" }>,
  store: TrackedWorkStore | undefined,
  connectionIds: readonly string[],
  activeConnections: ReadonlySet<string>,
): boolean {
  const projects: TrackedItem[] = [];
  const response = item.settle((project, connectionId) => {
    if (store === undefined || project === null) return;
    projects.push(...store.listItems().filter((candidate) => candidate.projectRef.connectionId === connectionId
      && (matchesTrackedProject(store, candidate, project.id) || matchesTrackedProject(store, candidate, project.slugId))));
  });
  if (response.outcome === "read") {
    const { category, name: workflowStateName } = response.ticket.status;
    const ticket = { category, workflowStateName };
    if (projects.length === 0 ? !isClosedTicket(ticket) : projects.some((project) => !isClosedTicket(ticket, store, project))) return false;
    return store === undefined || !hasNewerStoredVeto(store, activeConnections, item.key, response.ticket.key, response.readAt);
  }
  if (response.reason === "unavailable" || response.reason === "not-connected") {
    return store !== undefined && ticketClosedInStore(store, connectionIds, item.key);
  }
  return false;
}

function confirmStoreChecks(checks: readonly WorkItemCheck[], sources: RulingWorkSources): boolean {
  if (checks.length === 0 || checks.some(item => item.kind === "refused")) return false;
  try {
    const store = sources.trackedStore();
    const connectionIds = sources.connections().map(({ connectionId }) => connectionId);
    const activeConnections = new Set(connectionIds);
    return checks.every(item => {
      if (item.kind === "live-ticket") return confirmLiveTicket(item, store, connectionIds, activeConnections);
      return item.kind === "store-project" && store !== undefined && projectClosedInStore(store, item.target);
    });
  } catch (error) {
    sources.onError(error);
    return false;
  }
}

/** Checks whether the host has read every named ticket or tracked project as closed, settling and revalidating at commit time. */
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
