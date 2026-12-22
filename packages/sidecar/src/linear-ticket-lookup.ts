import type { IncomingMessage, ServerResponse } from "node:http";
import { LINEAR_TICKET_PATH, type LinearTicket, type LinearTicketRefusal, type LinearTicketResponse } from "@cairn/contract";
import { canonicalBrowserOrigin, type CairnConfig } from "@cairn/contract/config";
import { normalizeTicketKey } from "@cairn/contract/tracked-work";
import type { AccessAssertionVerifier } from "./access/index.ts";
import type { LinearTeamKeys } from "./linear-team-keys.ts";
import { readSettingsJson, replySettings, verifySettingsOperator } from "./settings-http.ts";

/** How long an answer is kept, counted from when it arrived. */
export const TICKET_ANSWER_KEPT_MS = 60_000;

type ReadScope = Readonly<{ connectionId: string; workspace: string }>;
/** `dropped` turns true once the scope's connection is forgotten, after which the value must not be shown. */
type KeptAnswer<Value> = Readonly<{ value: Value; readAt: number; dropped: () => boolean }>;

type Held<Value> = Readonly<{ connectionId: string; cancel: AbortController; answer: KeptAnswer<Value> }>;
type Running<Value> = Readonly<{ connectionId: string; cancel: AbortController; ended: Promise<void>; answer: Promise<KeptAnswer<Value> | undefined> }>;

/** Keeps successful reads for a while and shares a running one, per connection, workspace and key. */
export class KeptReads<Value> {
  readonly #kept = new Map<string, Held<Value>>();
  readonly #running = new Map<string, Running<Value>>();
  readonly #keepMs: number;
  readonly #now: () => number;

  constructor(keepMs: number, now: () => number = Date.now) {
    this.#keepMs = keepMs;
    this.#now = now;
  }

  /** Undefined when the read was aborted, which releases its waiters without waiting for the read to end. */
  read(scope: ReadScope, key: string, read: (signal: AbortSignal) => Promise<Readonly<{ value: Value; keep: boolean }>>, shutdown: AbortSignal): Promise<KeptAnswer<Value> | undefined> {
    for (const [id, held] of this.#kept) if (this.#now() - held.answer.readAt >= this.#keepMs) this.#kept.delete(id);
    const id = JSON.stringify([scope.connectionId, scope.workspace, key]);
    const kept = this.#kept.get(id);
    if (kept !== undefined) return Promise.resolve(kept.answer);
    const running = this.#running.get(id);
    if (running !== undefined) return running.answer;
    const cancel = new AbortController();
    const signal = AbortSignal.any([shutdown, cancel.signal]);
    const release = Promise.withResolvers<undefined>();
    const abort = () => release.resolve(undefined);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    const settled = read(signal).then(({ value, keep }) => {
      if (signal.aborted) return undefined;
      const answer: KeptAnswer<Value> = { value, readAt: this.#now(), dropped: () => signal.aborted };
      if (keep) this.#kept.set(id, { connectionId: scope.connectionId, cancel, answer });
      return answer;
    });
    const done = () => {
      signal.removeEventListener("abort", abort);
      if (this.#running.get(id)?.cancel === cancel) this.#running.delete(id);
    };
    const ended = settled.then(done, done);
    const answer = Promise.race([settled, release.promise]);
    this.#running.set(id, { connectionId: scope.connectionId, cancel, ended, answer });
    return answer;
  }

  /** Drops the connection's answers and aborts its reads at once; resolves when those reads have ended. */
  async forget(connectionId: string): Promise<void> {
    for (const [id, held] of this.#kept) {
      if (held.connectionId !== connectionId) continue;
      held.cancel.abort();
      this.#kept.delete(id);
    }
    const ending: Promise<void>[] = [];
    for (const [id, running] of this.#running) {
      if (running.connectionId !== connectionId) continue;
      running.cancel.abort();
      this.#running.delete(id);
      ending.push(running.ended);
    }
    await Promise.all(ending);
  }
}

export type TicketRead =
  | Readonly<{ kind: "read"; ticket: LinearTicket }>
  | Readonly<{ kind: "not-found" }>
  | Readonly<{ kind: "quota" | "failed"; reason: string }>;

type TicketReader = Readonly<{ readTicket(key: string, signal: AbortSignal): Promise<TicketRead> }>;

const readsTickets = <Driver extends object>(driver: Driver): driver is Driver & TicketReader => "readTicket" in driver;

type TicketChoice = Readonly<{ refusal: LinearTicketRefusal }> | Readonly<{ scope: ReadScope; reader: TicketReader }>;

/** The connection that may read a team's ticket, decided from memory with no call. `connections` is in registry order. */
export function chooseTicketConnection(connections: readonly (readonly [string, object])[], settled: boolean, teamKeys: LinearTeamKeys, teamKey: string): TicketChoice {
  const { teams, unread } = teamKeys.list(connections.map(([connectionId]) => connectionId));
  if (!settled || unread) return { refusal: "not-ready" };
  const held = teams.filter((team) => team.key === teamKey);
  if (held.length > 1) return { refusal: "shared-team" };
  const [team] = held;
  const found = connections.find(([connectionId]) => teamKeys.holds(connectionId, teamKey));
  if (team === undefined || found === undefined) return { refusal: "not-connected" };
  const [connectionId, driver] = found;
  return readsTickets(driver) ? { scope: { connectionId, workspace: team.workspace }, reader: driver } : { refusal: "unavailable" };
}

/** Resolves to a reply that is decided when it is called, so the caller can check the operator in the same step. */
export type LookUpTicket = (key: string) => Promise<() => LinearTicketResponse>;

const refused = (reason: LinearTicketRefusal) => (): LinearTicketResponse => ({ outcome: "refused", reason });

export const ticketsUnavailable: LookUpTicket = () => Promise.resolve(refused("unavailable"));

export function createTicketLookUp(options: Readonly<{
  reads: KeptReads<TicketRead>;
  choose: (teamKey: string) => TicketChoice;
  /** The refresher's signal; with no refresher there is nothing to look up. */
  shutdown: AbortSignal | undefined;
  /** Aborts when the host starts to stop, before the refresher does. */
  stopping?: AbortSignal;
  diagnostics: (message: unknown) => void;
}>): LookUpTicket {
  const { reads, choose, diagnostics } = options;
  if (options.shutdown === undefined) return ticketsUnavailable;
  // Once it aborts, no read starts, running ones are aborted and their waiters released.
  const shutdown = AbortSignal.any([options.shutdown, ...options.stopping === undefined ? [] : [options.stopping]]);
  return async (key) => {
    const teamKey = key.slice(0, key.lastIndexOf("-"));
    if (shutdown.aborted) return refused("unavailable");
    const chosen = choose(teamKey);
    if ("refusal" in chosen) return refused(chosen.refusal);
    const answer = await reads.read(chosen.scope, key, async (signal) => {
      const value = await chosen.reader.readTicket(key, signal);
      if (value.kind === "failed" && !signal.aborted) diagnostics(`Linear ticket ${key} could not be read: ${value.reason}.`);
      return { value, keep: value.kind === "read" };
    }, shutdown);
    return () => {
      if (shutdown.aborted) return { outcome: "refused", reason: "unavailable" };
      const current = choose(teamKey);
      if ("refusal" in current) return { outcome: "refused", reason: current.refusal };
      const moved = current.scope.connectionId !== chosen.scope.connectionId || current.scope.workspace !== chosen.scope.workspace;
      if (moved || answer === undefined || answer.dropped()) return { outcome: "refused", reason: "failed" };
      const { value, readAt } = answer;
      return value.kind === "read"
        ? { outcome: "read", ticket: value.ticket, readAt: new Date(readAt).toISOString() }
        : { outcome: "refused", reason: value.kind };
    };
  };
}

export type TicketRoute = Readonly<{ lookUp: LookUpTicket; diagnostics: (message: unknown) => void }>;

export function createLinearTicketHandler(
  config: CairnConfig["sidecar"],
  route: TicketRoute,
  verifier: AccessAssertionVerifier | undefined,
): (request: IncomingMessage, response: ServerResponse) => boolean {
  return (request, response) => {
    if (request.url?.split("?")[0] !== LINEAR_TICKET_PATH) return false;
    void serve(request, response, config, route.lookUp, verifier).catch((error: unknown) => {
      route.diagnostics(error);
      if (!response.headersSent && !response.destroyed) replySettings(response, 503, { error: "Linear ticket unavailable" });
    });
    return true;
  };
}

async function serve(
  request: IncomingMessage, response: ServerResponse, config: CairnConfig["sidecar"],
  lookUp: LookUpTicket, verifier: AccessAssertionVerifier | undefined,
): Promise<void> {
  const live = await verifySettingsOperator(request, config, verifier);
  const signIn = () => replySettings(response, 403, { error: "Operator sign-in required" });
  if (!live()) return signIn();
  if (request.method !== "POST") return replySettings(response, 405, { error: "Method not allowed" });
  const origin = request.headers.origin;
  if (origin === undefined || !config.allowedOrigins.some((allowed) => canonicalBrowserOrigin(allowed) === origin)) {
    return replySettings(response, 403, { error: "Linear ticket request refused" });
  }
  const body = await readSettingsJson(request);
  if (!live()) return signIn();
  const asked = typeof body === "object" && body !== null && Object.keys(body).join() === "key" ? (body as { key: unknown }).key : undefined;
  const key = typeof asked === "string" ? normalizeTicketKey(asked) : undefined;
  if (key === undefined) return replySettings(response, 400, { error: "Invalid ticket key" });
  const settle = await lookUp(key);
  if (!live()) return signIn();
  replySettings(response, 200, settle());
}
