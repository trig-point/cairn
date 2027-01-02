import type { IncomingMessage, ServerResponse } from "node:http";
import { LINEAR_TICKET_PATH, type LinearTicket, type LinearTicketRefusal, type LinearTicketResponse, type MayStartTicketFacts } from "@cairn/contract";
import type { CairnConfig } from "@cairn/contract/config";
import { normalizeTicketKey, type SourceSnapshot } from "@cairn/contract/tracked-work";
import type { AccessAssertionVerifier } from "./access/index.ts";
import type { LinearTeamKeys } from "./linear-team-keys.ts";
import { createOperatorLookupHandler, type KeptReads, type KeptScope } from "./operator-lookup.ts";
import type { LinearQuotaKind } from "./tracked-work-linear-quota.ts";

export type KeelLink = Pick<SourceSnapshot<"project">, "keelSource" | "keelLinkUnreadable">;
/** The ticket's project as the board finds it: Linear's UUID, or the slug a pasted project URL gives. */
export type TicketProject = Readonly<{ id: string; slugId: string; link: KeelLink }>;
/** One answer per asked project; `link` is null when Linear has no such project. */
export type ProjectLinkReads = ReadonlyMap<string, Readonly<{ kind: "answered"; link: KeelLink | null }> | Readonly<{ kind: "failed"; reason: string }>>;
/** The ticket's own holds and facts. Undefined is not read; a `descriptionWait` of null is read with none. */
export type TicketStart = Readonly<{ descriptionWait: string | null | undefined; blockers: readonly string[] | undefined; facts?: MayStartTicketFacts }>;
export type TicketRead =
  /** `earlierKeys` are the keys it had in other teams, which a plan may still name. */
  | Readonly<{ kind: "read"; ticket: LinearTicket; earlierKeys: readonly string[]; project: TicketProject | null; start?: TicketStart; issueId?: string; description?: string | null }>
  | Readonly<{ kind: "not-found" }>
  | Readonly<{ kind: "quota" | "failed"; reason: string }>;

type TicketReader = Readonly<{ readTicket(key: string, signal: AbortSignal, withStart?: boolean | "text", kind?: LinearQuotaKind): Promise<TicketRead> }>;

export const readsTickets = <Driver extends object>(driver: Driver): driver is Driver & TicketReader => "readTicket" in driver;

type TicketChoice = Readonly<{ refusal: LinearTicketRefusal; reason?: string }> | Readonly<{ scope: KeptScope; reader: TicketReader }>;

/** The connection that may read a team's ticket, decided from memory with no call. `connections` is in registry order. */
export function chooseTicketConnection(connections: readonly (readonly [string, object])[], settled: boolean, teamKeys: LinearTeamKeys, teamKey: string): TicketChoice {
  const ids = connections.map(([connectionId]) => connectionId);
  const { teams, unread } = teamKeys.list(ids);
  if (!settled) return { refusal: "not-ready" };
  if (unread) {
    const reason = teamKeys.unreadFailure(ids);
    return reason === undefined ? { refusal: "not-ready" } : { refusal: "quota", reason };
  }
  const held = teams.filter((team) => team.key === teamKey);
  if (held.length > 1) return { refusal: "shared-team" };
  const [team] = held;
  const found = connections.find(([connectionId]) => teamKeys.holds(connectionId, teamKey));
  if (team === undefined || found === undefined) return { refusal: "not-connected" };
  const [connectionId, driver] = found;
  return readsTickets(driver) ? { scope: { holder: connectionId, context: team.workspace }, reader: driver } : { refusal: "unavailable" };
}

/** Resolves to a reply decided when called, so the caller can check the operator in the same step. */
export type LookUpTicket = (key: string) => Promise<(onProject?: (project: TicketProject | null, connectionId: string) => void) => LinearTicketResponse>;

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
    return (onProject) => {
      if (shutdown.aborted) return { outcome: "refused", reason: "unavailable" };
      const current = choose(teamKey);
      if ("refusal" in current) return { outcome: "refused", reason: current.refusal };
      const moved = current.scope.holder !== chosen.scope.holder || current.scope.context !== chosen.scope.context;
      if (moved || answer === undefined || answer.dropped()) return { outcome: "refused", reason: "failed" };
      const { value, readAt } = answer;
      if (value.kind === "read") onProject?.(value.project, chosen.scope.holder);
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
  return createOperatorLookupHandler(config, {
    path: LINEAR_TICKET_PATH,
    name: "Linear ticket",
    invalid: "Invalid ticket key",
    parse: (body) => {
      const asked = typeof body === "object" && body !== null && Object.keys(body).join() === "key" ? (body as { key: unknown }).key : undefined;
      return typeof asked === "string" ? normalizeTicketKey(asked) : undefined;
    },
    lookUp: route.lookUp,
    diagnostics: route.diagnostics,
  }, verifier);
}
