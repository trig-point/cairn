import { MAP_READ_CAPS, type RepositoryMapSource } from "./architecture-maps.ts";
import type { GitHubMergeReader } from "./tracked-work-github.ts";

/** What one text call may carry, so no reply holds the owner's slot for the whole byte limit; one file over it goes alone. */
export const MAP_CALL_CAPS = { files: 50, bytes: 2 * 1024 * 1024 } as const;

const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

type Fields = Record<string, unknown>;
type CouldNotRead = Readonly<{ kind: "could-not-check"; reason: string }>;
type Blob = Readonly<{ path: string; bytes: number }>;

const couldNot = (reason: string): CouldNotRead => ({ kind: "could-not-check", reason });
const fields = (value: unknown): Fields | undefined => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Fields : undefined;

/** Reads a repository's files at one commit through GitHub, with the key of the repository's own owner and no other. */
export function githubMapSource(github: Pick<GitHubMergeReader, "sendCall">): RepositoryMapSource {
  /** Any error fails the call: a partial reply would make a file look missing. */
  async function ask(repository: string, parameters: string, selection: string, variables: Fields, signal: AbortSignal) {
    const [owner, name] = repository.toLowerCase().split("/") as [string, string];
    const query = `query RepositoryMapRead($owner: String!, $name: String!${parameters}) {
    rateLimit { cost limit remaining resetAt }
    repository(owner: $owner, name: $name) { nameWithOwner ${selection} }
  }`;
    const reply = await github.sendCall(owner, { query, variables: { owner, name, ...variables } }, signal, "map");
    if ("failure" in reply) return couldNot(reply.failure);
    if (reply.errors.length > 0) return couldNot(`read-error: ${String(reply.errors[0]!.message)}`);
    const found = fields(reply.data.repository);
    if (found === undefined) return couldNot("repository-unreadable");
    if (String(found.nameWithOwner).toLowerCase() !== repository.toLowerCase()) return couldNot("repository-mismatch");
    return { kind: "found" as const, repository: found };
  }

  /** One object per path, in order; `null` is a path the commit does not hold. */
  async function objects(repository: string, commit: string, paths: readonly string[], selection: string, signal: AbortSignal) {
    const parameters = paths.map((_, index) => `, $file${index}: String!`).join("");
    const aliases = paths.map((_, index) => `file${index}: object(expression: $file${index}) { __typename ... on Blob { ${selection} } }`).join("\n      ");
    const variables = Object.fromEntries(paths.map((path, index) => [`file${index}`, `${commit}:${path}`]));
    const asked = await ask(repository, parameters, aliases, variables, signal);
    if (asked.kind !== "found") return asked;
    const entries = paths.map((_, index) => asked.repository[`file${index}`]);
    if (entries.some(entry => entry !== null && fields(entry) === undefined)) return couldNot("malformed-response");
    return { kind: "objects" as const, entries: entries.map(entry => fields(entry)) };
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
        if (bytes > MAP_READ_CAPS.fileBytes || total > MAP_READ_CAPS.totalBytes) return couldNot("the files are over the byte limit");
        blobs.push({ path: batch[index]!, bytes });
      }
    }
    return { kind: "sizes" as const, blobs };
  }

  return {
    async head(repository, signal) {
      const asked = await ask(repository, "", "defaultBranchRef { target { oid } }", {}, signal);
      if (asked.kind !== "found") return asked;
      const commit = fields(fields(asked.repository.defaultBranchRef)?.target)?.oid;
      return typeof commit === "string" && COMMIT.test(commit) ? { kind: "commit", commit } : couldNot("no default branch commit");
    },
    async files(repository, commit, paths, signal) {
      if (paths.length > MAP_READ_CAPS.pointerFiles) return couldNot("too many files");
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
