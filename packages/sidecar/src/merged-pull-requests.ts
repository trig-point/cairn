import { normalizeRepositoryKey } from "@cairn/contract";
import { mergedPullRequestSchema, type MergedPullRequest, type MergedPullRequestsResult } from "@cairn/contract/fleet";
import { record, type GitHubMergeReader } from "./tracked-work-github.ts";

export type ReadMergedPullRequests = (repository: string, branches: readonly string[]) => Promise<MergedPullRequestsResult>;

/** Inside the time the machine waits for its answer. */
const READ_LIMIT_MS = 8_000;
const FIELDS = "nodes { number headRefName headRefOid baseRefName createdAt isCrossRepository }";

const query = (branches: readonly string[]): string => `query MergedPullRequests($owner: String!, $name: String!, ${branches.map((_, index) => `$b${index}: String!`).join(", ")}) {
  rateLimit { cost limit remaining resetAt }
  repository(owner: $owner, name: $name) {
    nameWithOwner
    ${branches.map((_, index) => `b${index}: pullRequests(headRefName: $b${index}, states: MERGED, first: 10, orderBy: { field: CREATED_AT, direction: DESC }) { ${FIELDS} }`).join("\n    ")}
  }
}`;

/** The merged pull requests of the repository's own branches, with one call. Anything short of a full answer is `unread`. */
export function createMergedPullRequestsRead(reader: Pick<GitHubMergeReader, "sendCall" | "names"> | undefined): ReadMergedPullRequests {
  const unread = { kind: "unread" } as const;
  return async (asked, branches) => {
    const repository = normalizeRepositoryKey(asked);
    if (reader === undefined || repository === undefined) return unread;
    const present = reader.names().present(repository) ?? repository;
    const [owner, name] = present.split("/") as [string, string];
    const variables = { owner, name, ...Object.fromEntries(branches.map((each, index) => [`b${index}`, each])) };
    const reply = await reader.sendCall(owner, { query: query(branches), variables }, AbortSignal.timeout(READ_LIMIT_MS), "lookup");
    if ("failure" in reply || reply.errors.length > 0) return unread;
    const found = record(reply.data.repository);
    if (found === undefined || String(found.nameWithOwner).toLowerCase() !== present.toLowerCase()) return unread;
    const pulls: MergedPullRequest[] = [];
    for (const index of branches.keys()) {
      const nodes = record(found[`b${index}`])?.nodes;
      if (!Array.isArray(nodes)) return unread;
      for (const node of nodes) {
        const pull = record(node);
        if (pull?.isCrossRepository === true) continue;
        const parsed = mergedPullRequestSchema.safeParse({ number: pull?.number, head: pull?.headRefOid,
          base: pull?.baseRefName, branch: pull?.headRefName, createdAt: pull?.createdAt });
        if (!parsed.success || pull?.isCrossRepository !== false) return unread;
        pulls.push(parsed.data);
      }
    }
    return { kind: "read", pulls };
  };
}
