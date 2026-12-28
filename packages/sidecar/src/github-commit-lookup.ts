import type { IncomingMessage, ServerResponse } from "node:http";
import {
  GITHUB_COMMIT_PATH, githubCommitRequestSchema, githubCommitSchema,
  type GitHubCommit, type GitHubCommitRequest, type GitHubCommitResponse,
} from "@cairn/contract";
import type { CairnConfig } from "@cairn/contract/config";
import type { AccessAssertionVerifier } from "./access/index.ts";
import { createRepositoryLookUp, readRepository, type Fields, type LookUpOptions, type Read } from "./github-lookup.ts";
import { createOperatorLookupHandler } from "./operator-lookup.ts";
import { record } from "./tracked-work-github.ts";

// `messageHeadline` is cut short by GitHub, so the first line comes from `message`.
const QUERY = `query CommitLookup($owner: String!, $name: String!, $commit: String!) {
  rateLimit { cost limit remaining resetAt }
  repository(owner: $owner, name: $name) {
    nameWithOwner databaseId
    object(expression: $commit) { __typename oid ... on Commit { message authoredDate author { name } } }
  }
}`;

/** Resolves to a reply decided when called, so the caller can check the operator in the same step. */
export type LookUpCommit = (asked: GitHubCommitRequest) => Promise<() => GitHubCommitResponse>;

export function createCommitLookUp(options: LookUpOptions): LookUpCommit {
  const lookUp = createRepositoryLookUp<GitHubCommitRequest, GitHubCommit, GitHubCommitResponse>(options, {
    noun: "commit",
    query: QUERY,
    variables: ({ commit }) => ({ commit }),
    id: (repository, { commit }) => `${repository}@${commit}`,
    interpret: (entry, errors, repository, { commit }) => interpretCommit(entry, errors, repository, commit),
    reply: (commit, readAt) => ({ outcome: "read", commit, readAt }),
  });
  return ({ repository, commit }) => lookUp({ repository, commit: commit.toLowerCase() });
}

/** `hash` is in lower case, as GitHub writes an `oid`. */
function interpretCommit(entry: unknown, errors: readonly Fields[], repository: string, hash: string): Read<GitHubCommit> {
  const fail = (reason: string): Read<GitHubCommit> => ({ kind: "failed", reason });
  const read = readRepository(entry, errors, repository);
  if (read.kind !== "found") return read;
  if (errors.length > 0) return fail("read-error");
  const { object } = read.found;
  if (object === null) return { kind: "not-found" };
  const commit = record(object);
  if (commit === undefined) return fail("read-error");
  // The expression can also name a branch or a tag, and either may look like a hash.
  if (commit.__typename !== "Commit" || !String(commit.oid).startsWith(hash)) return { kind: "not-found" };
  const name = record(commit.author)?.name;
  const parsed = githubCommitSchema.safeParse({
    firstLine: typeof commit.message === "string" ? commit.message.split(/\r?\n/u, 1)[0] : undefined,
    author: name === "" ? null : name ?? null,
    authoredAt: commit.authoredDate,
  });
  return parsed.success ? { kind: "read", facts: parsed.data } : fail("malformed-response");
}

export type CommitRoute = Readonly<{ lookUp: LookUpCommit; diagnostics: (message: unknown) => void }>;

export function createCommitHandler(
  config: CairnConfig["sidecar"],
  route: CommitRoute,
  verifier: AccessAssertionVerifier | undefined,
): (request: IncomingMessage, response: ServerResponse) => boolean {
  return createOperatorLookupHandler(config, {
    path: GITHUB_COMMIT_PATH,
    name: "GitHub commit",
    invalid: "Invalid commit",
    parse: (body) => githubCommitRequestSchema.safeParse(body).data,
    lookUp: route.lookUp,
    diagnostics: route.diagnostics,
  }, verifier);
}
