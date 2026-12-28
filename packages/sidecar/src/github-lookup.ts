/** What the lookups of one thing in a repository share: the order of refusals, the owner's key, the kept answers and the quota mapping. */
import { normalizeRepositoryKey, type GitHubLookupRefusal } from "@cairn/contract";
import { GITHUB_NO_ACCESS } from "@cairn/contract/tracked-work-page";
import { KeptReads, LOOKUP_ANSWER_KEPT_MS } from "./operator-lookup.ts";
import type { GitHubMergeReader } from "./tracked-work-github.ts";
import { record } from "./tracked-work-github.ts";

const QUOTA_FAILURES: ReadonlySet<string> = new Set(["points-budget", "request-budget", "rate-limited", "rate-limited-sent"]);

export type Fields = Record<string, unknown>;
export type Read<Facts> =
  | Readonly<{ kind: "read"; facts: Facts }>
  | Readonly<{ kind: "no-access" | "not-found" }>
  | Readonly<{ kind: "quota" | "failed"; reason: string }>;

type Reader = Pick<GitHubMergeReader, "keyFor" | "sendCall"> & Partial<Pick<GitHubMergeReader, "names">>;
type Key = Extract<Awaited<ReturnType<Reader["keyFor"]>>, { kind: "ready" }>;
export type Refused = Readonly<{ outcome: "refused"; reason: GitHubLookupRefusal }>;

export type LookUpOptions = Readonly<{
  /** Undefined where the host has no GitHub reader. */
  reader: Reader | undefined;
  /** Takes a normalized repository key. Asked before any key is read, and again before the reply. */
  allows: (repository: string) => boolean;
  /** Aborts when the host starts stopping. */
  stopping: AbortSignal;
  diagnostics: (message: unknown) => void;
  now?: () => number;
}>;

type Lookup<Asked, Facts, Reply> = Readonly<{
  /** Names the thing read in diagnostics. */
  noun: string;
  /** Takes `$owner`, `$name` and the variables below. */
  query: string;
  variables: (asked: Asked) => Fields;
  /** Tells one asked thing from another, under a normalized repository key. */
  id: (repository: string, asked: Asked) => string;
  interpret: (entry: unknown, errors: readonly Fields[], repository: string, asked: Asked) => Read<Facts>;
  reply: (facts: Facts, readAt: string) => Reply;
  /** For a lookup whose answers must not be as old as LOOKUP_ANSWER_KEPT_MS. */
  keptMilliseconds?: number;
}>;

const refused = (reason: GitHubLookupRefusal): Refused => ({ outcome: "refused", reason });

/** Resolves to a reply decided when called, so the caller can check the operator in the same step. */
export function createRepositoryLookUp<Asked extends Readonly<{ repository: string }>, Facts, Reply>(
  options: LookUpOptions,
  lookup: Lookup<Asked, Facts, Reply>,
): (asked: Asked) => Promise<() => Reply | Refused> {
  const { reader, allows, stopping, diagnostics } = options;
  const reads = new KeptReads<Read<Facts>>(lookup.keptMilliseconds ?? LOOKUP_ANSWER_KEPT_MS, options.now);
  let ownReads = 0;
  /** What is decided when the reply is asked for: the host may have stopped, or dropped the repository, by then. */
  const settle = (repository: string, reply: () => Reply | Refused) => () => {
    if (stopping.aborted) return refused("unavailable");
    return allows(repository) ? reply() : refused("not-connected");
  };
  return async (asked) => {
    const repository = normalizeRepositoryKey(asked.repository);
    if (reader === undefined || stopping.aborted) return () => refused("unavailable");
    if (repository === undefined || !allows(repository)) return () => refused("not-connected");
    const names = reader.names?.();
    const link = names?.linkOf(repository);
    const present = names?.present(repository) ?? repository;
    const [owner, name] = present.split("/") as [string, string];
    const key = await reader.keyFor(owner);
    if (key.kind !== "ready") return settle(repository, () => refused(key.reason === GITHUB_NO_ACCESS ? "no-access" : "failed"));
    const id = lookup.id(repository, asked);
    // Keeping nothing also means joining nothing: a running read may predate the change being asked about.
    // A recorded or forgotten rename must not get the answer from before it.
    const kept = `${id} ${present} ${link?.githubId ?? ""}`;
    const shared = lookup.keptMilliseconds === 0 ? `${kept} ${String(ownReads += 1)}` : kept;
    const answer = await reads.read({ holder: owner, context: key.generation }, shared, async (signal) => {
      const variables = { owner, name, ...lookup.variables(asked) };
      const value = await readOne(reader, key, owner, { query: lookup.query, variables }, signal,
        (entry, errors) => {
          const found = record(entry);
          return link !== undefined && found !== undefined && found.databaseId !== link.githubId
            ? { kind: "failed", reason: "repository-mismatch" } : lookup.interpret(entry, errors, present, asked);
        });
      if (value.kind === "failed" && !signal.aborted) diagnostics(`GitHub ${lookup.noun} ${id} could not be read: ${value.reason}.`);
      return { value, keep: value.kind === "read" };
    }, stopping);
    return settle(repository, () => {
      if (answer === undefined) return refused("failed");
      const { value, readAt } = answer;
      return value.kind === "read" ? lookup.reply(value.facts, new Date(readAt).toISOString()) : refused(value.kind);
    });
  };
}

/** One call with the repository owner's own key: no other owner is tried and no learned move is followed. */
async function readOne<Facts>(
  reader: Reader, key: Key, owner: string, call: Readonly<{ query: string; variables: Fields }>, signal: AbortSignal,
  interpret: (entry: unknown, errors: readonly Fields[]) => Read<Facts>,
): Promise<Read<Facts>> {
  const reply = await reader.sendCall(owner, call, signal, "lookup", key);
  if (!("failure" in reply)) return interpret(reply.data.repository, reply.errors);
  if (QUOTA_FAILURES.has(reply.failure)) return { kind: "quota", reason: reply.failure };
  return reply.failure === GITHUB_NO_ACCESS || reply.failure === "http-403" ? { kind: "no-access" } : { kind: "failed", reason: reply.failure };
}

export const refusedBy = (errors: readonly Fields[], ...types: string[]): boolean => errors.some((error) => types.includes(String(error.type)));

/** The reply's repository, or why its contents are not to be read. */
export function readRepository(entry: unknown, errors: readonly Fields[], repository: string):
  Readonly<{ kind: "found"; found: Fields }> | Readonly<{ kind: "no-access" }> | Readonly<{ kind: "failed"; reason: string }> {
  const found = record(entry);
  if (found === undefined) return refusedBy(errors, "NOT_FOUND", "FORBIDDEN") ? { kind: "no-access" } : { kind: "failed", reason: "repository-unreadable" };
  if (String(found.nameWithOwner).toLowerCase() !== repository) return { kind: "failed", reason: "repository-mismatch" };
  return refusedBy(errors, "FORBIDDEN") ? { kind: "no-access" } : { kind: "found", found };
}
