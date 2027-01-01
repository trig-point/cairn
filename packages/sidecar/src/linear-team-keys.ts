import type { LinearQuotaKind } from "./tracked-work-linear-quota.ts";
import type { IncomingMessage, ServerResponse } from "node:http";
import { LINEAR_TEAM_KEYS_PATH, type LinearTeamKey, type LinearTeamKeysResponse } from "@cairn/contract";
import type { AccessAssertionVerifier } from "./access/index.ts";
import { verifySettingsOperator } from "./settings-http.ts";

export type TeamKeysRead =
  | Readonly<{ kind: "read"; workspace: string; teamKeys: readonly string[] }>
  | Readonly<{ kind: "failed"; reason: string }>;

export type TeamKeyReader = Readonly<{ readTeamKeys(signal: AbortSignal, kind?: LinearQuotaKind): Promise<TeamKeysRead> }>;

export const readsTeamKeys = <Driver extends object>(driver: Driver): driver is Driver & TeamKeyReader => "readTeamKeys" in driver;

type Running = Readonly<{ cancel: AbortController; done: Promise<boolean> }>;

/** Each Linear connection's last complete read of its team keys, held in memory only. */
export class LinearTeamKeys {
  readonly #last = new Map<string, Extract<TeamKeysRead, { kind: "read" }>>();
  readonly #failures = new Map<string, string>();
  readonly #running = new Map<string, Running>();
  readonly #diagnostics: (message: unknown) => void;

  constructor(diagnostics: (message: unknown) => void) {
    this.#diagnostics = diagnostics;
  }

  /** Joins a read already running. A failed read keeps what the last one found and answers false. */
  read(connectionId: string, reader: TeamKeyReader, shutdown: AbortSignal, kind: LinearQuotaKind = "single"): Promise<boolean> {
    const running = this.#running.get(connectionId);
    if (running !== undefined) return running.done;
    const cancel = new AbortController();
    const signal = AbortSignal.any([shutdown, cancel.signal]);
    const done = reader.readTeamKeys(signal, this.#last.has(connectionId) ? kind : "single").then((read) => {
      if (signal.aborted) return false;
      if (read.kind === "read") { this.#last.set(connectionId, read); this.#failures.delete(connectionId); }
      else { this.#failures.set(connectionId, read.reason); this.#diagnostics(`Linear team keys of ${connectionId} could not be read: ${read.reason}.`); }
      return read.kind === "read";
    }).finally(() => {
      if (this.#running.get(connectionId)?.cancel === cancel) this.#running.delete(connectionId);
    });
    this.#running.set(connectionId, { cancel, done });
    return done;
  }

  /** Drops the connection's keys at once and aborts its read; resolves when that read has ended. */
  forget(connectionId: string): Promise<void> {
    const running = this.#running.get(connectionId);
    this.#running.delete(connectionId);
    this.#last.delete(connectionId);
    this.#failures.delete(connectionId);
    running?.cancel.abort();
    return running === undefined ? Promise.resolve() : running.done.then(() => undefined);
  }

  /** Whether the connection's own last read holds the team key. */
  holds(connectionId: string, teamKey: string): boolean {
    return this.#last.get(connectionId)?.teamKeys.includes(teamKey) === true;
  }

  unreadFailure(connectionIds: readonly string[]): string | undefined {
    return connectionIds.filter((connectionId) => !this.#last.has(connectionId)).map((connectionId) => this.#failures.get(connectionId))
      .find((reason) => reason === "rate-limited" || reason === "hourly-request-budget" || reason === "hourly-points-budget");
  }

  /**
   * Whether no connection has the team. A team made since the last read is not in the list, so each connection is
   * read once more first; a read that fails or outlasts `timeUp` rules nothing out.
   */
  async lacks(teamKey: string, connections: readonly (readonly [string, object])[], shutdown: AbortSignal, timeUp: AbortSignal): Promise<boolean> {
    const ids = connections.map(([connectionId]) => connectionId);
    const held = () => ids.some((connectionId) => this.holds(connectionId, teamKey));
    if (ids.length === 0 || this.list(ids).unread || held()) return false;
    const reads = connections.map(([connectionId, reader]) => readsTeamKeys(reader) ? this.read(connectionId, reader, shutdown) : Promise.resolve(false));
    const tooSlow = new Promise<false>((resolve) => {
      if (timeUp.aborted) resolve(false);
      else timeUp.addEventListener("abort", () => resolve(false), { once: true });
    });
    const answered = await Promise.race([Promise.all(reads).then((results) => results.every(Boolean)), tooSlow]);
    return answered && !held();
  }

  /** The keys of the named connections, and whether any of them has never been read. */
  list(connectionIds: readonly string[]): Readonly<{ teams: LinearTeamKey[]; unread: boolean }> {
    const workspaces = new Map<string, Set<string>>();
    let unread = false;
    for (const connectionId of connectionIds) {
      const last = this.#last.get(connectionId);
      if (last === undefined) unread = true;
      for (const key of last?.teamKeys ?? []) workspaces.set(key, (workspaces.get(key) ?? new Set()).add(last!.workspace));
    }
    const teams = [...workspaces].sort(([left], [right]) => left.localeCompare(right))
      .flatMap(([key, held]) => [...held].sort().map((workspace) => ({ key, workspace, shared: held.size > 1 })));
    return { teams, unread };
  }
}

function reply(response: ServerResponse, status: number, body: LinearTeamKeysResponse | { error: string }): void {
  if (response.destroyed) return;
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  response.end(JSON.stringify(body));
}

export function createLinearTeamKeysHandler(
  readTeamKeys: () => LinearTeamKeysResponse,
  verifier: AccessAssertionVerifier | undefined,
): (request: IncomingMessage, response: ServerResponse) => boolean {
  return (request, response) => {
    if (request.url?.split("?")[0] !== LINEAR_TEAM_KEYS_PATH) return false;
    void serve(request, response, readTeamKeys, verifier).catch(() => {
      if (!response.headersSent) reply(response, 503, { error: "Linear team keys unavailable" });
    });
    return true;
  };
}

async function serve(
  request: IncomingMessage, response: ServerResponse,
  readTeamKeys: () => LinearTeamKeysResponse, verifier: AccessAssertionVerifier | undefined,
): Promise<void> {
  const live = await verifySettingsOperator(request, verifier);
  if (!live()) return reply(response, 403, { error: "Operator sign-in required" });
  if (request.method !== "GET") return reply(response, 405, { error: "Method not allowed" });
  const list = readTeamKeys();
  return live() ? reply(response, 200, list) : reply(response, 403, { error: "Operator sign-in required" });
}
