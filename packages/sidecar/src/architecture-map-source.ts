import { REPOSITORY_MAP_BRANCH } from "@cairn/contract/architecture";
import { GITHUB_WEB_ORIGIN, isSameRepository } from "@cairn/contract/config-values";
import { normalizeRepositoryKey } from "@cairn/contract";
import { MAP_READ_CAPS, type PullRequestLookup, type RepositoryMapSource } from "./architecture-maps.ts";
import { REVISION, record, type GitHubMergeReader } from "./tracked-work-github.ts";

/** What one text call may carry, so no reply holds the owner's slot for the whole byte limit. */
export const MAP_CALL_CAPS = { files: 50, bytes: 2 * 1024 * 1024 } as const;

type Fields = Record<string, unknown>;
type CouldNotRead = Readonly<{ kind: "could-not-check"; reason: string; overLimit?: true }>;
type Blob = Readonly<{ path: string; bytes: number }>;

/** A fork's pull request can carry the branch name too, so more than one is asked for. */
const PULLS_PER_STATE = 20;
const PULLS = (states: string) => `pullRequests(headRefName: $branch, states: ${states}, first: ${PULLS_PER_STATE}, orderBy: { field: CREATED_AT, direction: DESC }) {
      pageInfo { hasNextPage } nodes { url state baseRefName isCrossRepository } }`;

const couldNot = (reason: string): CouldNotRead => ({ kind: "could-not-check", reason });

/**
 * Reads pull requests on the map's branch, and a repository's files at one commit, from GitHub with that repository
 * owner's key. Other owners' keys are asked only for the new name of a repository that key cannot see.
 */
export function githubMapSource(
  github: Pick<GitHubMergeReader, "sendCall" | "readNameThroughOtherOwners"> & Partial<Pick<GitHubMergeReader, "names">>,
): RepositoryMapSource {
  /** Any error fails the call: a partial reply would make a file look missing. */
  async function ask(repository: string, parameters: string, selection: string, variables: Fields, signal: AbortSignal) {
    const [owner, name] = repository.toLowerCase().split("/") as [string, string];
    // The recorded number tells a renamed repository from another one that answers to its name.
    const link = github.names?.().linkOf(repository);
    const query = `query RepositoryMapRead($owner: String!, $name: String!${parameters}) {
    rateLimit { cost limit remaining resetAt }
    repository(owner: $owner, name: $name) { nameWithOwner ${link === undefined ? "" : "databaseId "}${selection} }
  }`;
    const reply = await github.sendCall(owner, { query, variables: { owner, name, ...variables } }, signal, "map");
    if ("failure" in reply) return couldNot(reply.failure);
    if (reply.errors.length > 0) return couldNot(`read-error: ${String(reply.errors[0]!.message)}`);
    const found = record(reply.data.repository);
    if (found === undefined) return couldNot("repository-unreadable");
    if (!isSameRepository(repository, String(found.nameWithOwner)) || (link !== undefined && found.databaseId !== link.githubId)) {
      return couldNot("repository-mismatch");
    }
    return { kind: "found" as const, repository: found };
  }

  /** One object per path, in order; `undefined` is a path the commit does not hold. */
  async function objects(repository: string, commit: string, paths: readonly string[], selection: string, signal: AbortSignal) {
    const parameters = paths.map((_, index) => `, $file${index}: String!`).join("");
    const aliases = paths.map((_, index) => `file${index}: object(expression: $file${index}) { __typename ... on Blob { ${selection} } }`).join("\n      ");
    const variables = Object.fromEntries(paths.map((path, index) => [`file${index}`, `${commit}:${path}`]));
    const asked = await ask(repository, parameters, aliases, variables, signal);
    if (asked.kind !== "found") return asked;
    const entries = paths.map((_, index) => asked.repository[`file${index}`]);
    if (entries.some(entry => entry !== null && record(entry) === undefined)) return couldNot("malformed-response");
    return { kind: "objects" as const, entries: entries.map(entry => record(entry)) };
  }

  /** Sizes come first, so a file over a limit is refused before any of its text is asked for. */
  async function sizes(repository: string, commit: string, paths: readonly string[], signal: AbortSignal) {
    const blobs: Blob[] = [];
    let total = 0;
    for (let start = 0; start < paths.length; start += MAP_CALL_CAPS.files) {
      const batch = paths.slice(start, start + MAP_CALL_CAPS.files);
      const read = await objects(repository, commit, batch, "byteSize isBinary", signal);
      if (read.kind !== "objects") return read;
      for (const [index, entry] of read.entries.entries()) {
        // A path that names a directory holds no file.
        if (entry === undefined || entry.__typename !== "Blob") continue;
        const bytes = entry.byteSize;
        if (typeof bytes !== "number") return couldNot("malformed-response");
        if (entry.isBinary !== false) return couldNot("a file is binary");
        total += bytes;
        if (bytes > MAP_READ_CAPS.fileBytes || total > MAP_READ_CAPS.totalBytes) return { ...couldNot("the files are over the byte limit"), overLimit: true as const };
        blobs.push({ path: batch[index]!, bytes });
      }
    }
    return { kind: "sizes" as const, blobs };
  }

  /** One connection's pull requests from this repository to its default branch, newest first. */
  function own(connection: unknown, base: string): Readonly<{ pulls: Fields[]; more: boolean }> | undefined {
    const found = record(connection);
    const more = record(found?.pageInfo)?.hasNextPage;
    if (!Array.isArray(found?.nodes) || typeof more !== "boolean") return undefined;
    const nodes = found.nodes.map(node => record(node));
    if (nodes.some(node => typeof node?.url !== "string" || !node.url.startsWith(`${GITHUB_WEB_ORIGIN}/`))) return undefined;
    return { more, pulls: (nodes as Fields[]).filter(node => node.isCrossRepository === false && node.baseRefName === base) };
  }

  function lookedUp(repository: string, value: unknown, githubId: number | undefined): PullRequestLookup {
    const found = record(value);
    if (found === undefined) return { ...couldNot("repository-unreadable"), unseen: true };
    if (githubId !== undefined && (found.databaseId !== githubId || String(found.nameWithOwner).toLowerCase() !== repository)) {
      return couldNot("repository-mismatch");
    }
    if (String(found.nameWithOwner).toLowerCase() !== repository) {
      const moved = normalizeRepositoryKey(String(found.nameWithOwner));
      return moved === undefined ? couldNot("repository-mismatch") : { kind: "moved", repository: moved };
    }
    const base = record(found.defaultBranchRef)?.name;
    if (typeof base !== "string") return couldNot("no default branch");
    const open = own(found.open, base);
    const finished = own(found.finished, base);
    if (open === undefined || finished === undefined) return couldNot("malformed-response");
    // None among the newest is not "none" while older ones are unread.
    if ([open, finished].some(list => list.more && list.pulls.length === 0)) return couldNot("too many pull requests to check");
    const [newest] = finished.pulls;
    const newestUrl = (state: string): string | undefined => newest?.state === state ? newest.url as string : undefined;
    return { kind: "read", open: open.pulls[0]?.url as string | undefined, merged: newestUrl("MERGED"), closed: newestUrl("CLOSED") };
  }

  return {
    async pulls(owner, repositories, signal) {
      const names = repositories.map(repository => repository.split("/")[1]!);
      const parameters = names.map((_, index) => `, $name${index}: String!`).join("");
      const renames = github.names?.();
      const numbers = repositories.map(repository => renames?.linkOf(repository)?.githubId);
      const aliases = names.map((_, index) => `repo${index}: repository(owner: $owner, name: $name${index}) {
    nameWithOwner ${numbers[index] === undefined ? "" : "databaseId "}defaultBranchRef { name }
    open: ${PULLS("[OPEN]")}
    finished: ${PULLS("[CLOSED, MERGED]")}
  }`).join("\n  ");
      const query = `query RepositoryMapPulls($owner: String!, $branch: String!${parameters}) {
  rateLimit { cost limit remaining resetAt }
  ${aliases}
}`;
      const variables = { owner, branch: REPOSITORY_MAP_BRANCH, ...Object.fromEntries(names.map((name, index) => [`name${index}`, name])) };
      const reply = await github.sendCall(owner, { query, variables }, signal, "map");
      if ("failure" in reply) return repositories.map(() => couldNot(reply.failure));
      return repositories.map((repository, index) => {
        // An error that names no repository may have touched any of them.
        const error = reply.errors.find(each => {
          const alias = Array.isArray(each.path) ? String(each.path[0]) : "";
          return alias === `repo${index}` || !/^repo\d+$/u.test(alias);
        });
        if (error === undefined) return lookedUp(repository, reply.data[`repo${index}`], numbers[index]);
        const failed = couldNot(`read-error: ${String(error.message)}`);
        const unseen = error.type === "NOT_FOUND" && Array.isArray(error.path) && error.path[0] === `repo${index}`;
        return unseen && record(reply.data[`repo${index}`]) === undefined ? { ...failed, unseen: true as const } : failed;
      });
    },
    movedName: (repository, signal) => github.readNameThroughOtherOwners(repository, signal),
    async head(repository, signal) {
      const asked = await ask(repository, "", "defaultBranchRef { target { oid } }", {}, signal);
      if (asked.kind !== "found") return asked;
      const commit = record(record(asked.repository.defaultBranchRef)?.target)?.oid;
      return typeof commit === "string" && REVISION.test(commit) ? { kind: "commit", commit } : couldNot("no default branch commit");
    },
    async files(repository, commit, paths, signal) {
      const sized = await sizes(repository, commit, paths, signal);
      if (sized.kind !== "sizes") return sized;
      const files = new Map<string, string>();
      for (const batch of batches(sized.blobs)) {
        const read = await objects(repository, commit, batch.map(blob => blob.path), "text isTruncated isBinary", signal);
        if (read.kind !== "objects") return read;
        for (const [index, entry] of read.entries.entries()) {
          if (entry?.isTruncated !== false || entry.isBinary !== false || typeof entry.text !== "string") return couldNot("a file is truncated or unreadable");
          files.set(batch[index]!.path, entry.text);
        }
      }
      return { kind: "read", files };
    },
  };
}

function batches(blobs: readonly Blob[]): Blob[][] {
  const result: Blob[][] = [];
  let bytes = 0;
  for (const blob of blobs) {
    const last = result.at(-1);
    if (last === undefined || last.length >= MAP_CALL_CAPS.files || bytes + blob.bytes > MAP_CALL_CAPS.bytes) {
      result.push([blob]);
      bytes = blob.bytes;
    } else {
      last.push(blob);
      bytes += blob.bytes;
    }
  }
  return result;
}
