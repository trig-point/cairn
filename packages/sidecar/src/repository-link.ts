import { normalizeRepositoryKey, type ClientMessage } from "@cairn/contract";
import { GITHUB_NO_ACCESS } from "@cairn/contract/tracked-work-page";
import { reviewStoreAnswer, type HostReviewRead } from "./host-review-reads.ts";
import type { RouterDispositionTable } from "./router/router.ts";
import { record, type GitHubMergeReader } from "./tracked-work-github.ts";

type Operation = Extract<ClientMessage, { type: "repository.rename.request" }>["operation"];
type Answer = Readonly<{ outcome: "done" | "refused"; reason: string }>;
export type RepositoryLinkOptions = Readonly<{
  github: Pick<GitHubMergeReader, "keyFor" | "sendCall"> | undefined;
  /** Undefined where the host cannot reach a review store. */
  reviews: HostReviewRead | undefined;
  stopping: AbortSignal;
  /** Called after the review store answered that the links are as asked. */
  changed: () => void;
  onError: (error: Error) => void;
}>;

const query = `query RepositoryRename($oldOwner: String!, $oldName: String!, $owner: String!, $name: String!) {
    rateLimit { cost limit remaining resetAt }
    was: repository(owner: $oldOwner, name: $oldName) { databaseId nameWithOwner }
    now: repository(owner: $owner, name: $name) { databaseId nameWithOwner }
  }`;

const done = (reason: string): Answer => ({ outcome: "done", reason });
const refused = (reason: string): Answer => ({ outcome: "refused", reason });

/** Both names are asked with the present owner's key, and must answer with one number and the new name. */
async function confirm(options: RepositoryLinkOptions, from: string, to: string): Promise<Readonly<{ githubId: number; to: string }> | Answer> {
  if (options.github === undefined) return refused("The host has no GitHub connection");
  const [oldOwner, oldName] = from.split("/") as [string, string];
  const [owner, name] = to.split("/") as [string, string];
  const key = await options.github.keyFor(owner);
  if (key.kind !== "ready") {
    return refused(key.kind === "deferred" ? `The host could not check its GitHub access for ${owner} yet; run it again`
      : `The host has no GitHub access for ${owner}`);
  }
  const reply = await options.github.sendCall(owner, { query, variables: { oldOwner, oldName, owner, name } }, options.stopping, "lookup", key);
  if ("failure" in reply) {
    return refused(reply.failure === GITHUB_NO_ACCESS || reply.failure === "http-403"
      ? `The host has no GitHub access for ${owner}` : `GitHub could not be read (${reply.failure})`);
  }
  const was = record(reply.data.was);
  const now = record(reply.data.now);
  if (was === undefined || now === undefined) return refused(`The host cannot see ${was === undefined ? from : to} on GitHub`);
  if (!Number.isSafeInteger(was.databaseId) || was.databaseId !== now.databaseId) return refused(`${from} and ${to} are different repositories`);
  const present = String(now.nameWithOwner);
  if (String(was.nameWithOwner).toLowerCase() !== to.toLowerCase() || present.toLowerCase() !== to.toLowerCase()) {
    return refused(`GitHub does not give ${to} as the present name`);
  }
  return { githubId: was.databaseId as number, to: present };
}

async function write(reviews: HostReviewRead, change: Extract<Parameters<HostReviewRead>[0], { name: "host_repository_link" }>["arguments"]): Promise<Answer> {
  const answer = await reviews({ name: "host_repository_link", arguments: change });
  if (answer.outcome === "delivery-unconfirmed") return refused("Not confirmed; run it again");
  const stored = reviewStoreAnswer(answer);
  if ("reason" in stored) return refused(stored.reason);
  const { status, names } = record(stored.body) ?? {};
  const list = Array.isArray(names) ? names.join(", ") : "";
  switch (status) {
    case "recorded": return done(`Recorded. One review history: ${list}`);
    case "already_recorded": return done(`Already recorded: ${list}`);
    case "forgotten": return done(list.includes(",") ? `Forgotten. Still one history: ${list}` : "Forgotten. The link is removed");
    case "not_recorded": return done("No link has this name");
    default: return refused("The review store's answer cannot be read");
  }
}

export async function changeRepositoryLink(options: RepositoryLinkOptions, operation: Operation): Promise<Answer> {
  if (options.reviews === undefined) return refused("The host has no review store");
  const given = operation.action === "forget" ? [operation.name] : [operation.from, operation.to];
  const names = given.map((name) => name.trim());
  const odd = names.find((name) => normalizeRepositoryKey(name) !== name.toLowerCase());
  if (odd !== undefined) return refused(`Write ${odd} as owner/name`);
  const [first, second] = names as [string, string];
  if (operation.action === "forget") return write(options.reviews, { action: "forget", name: first });
  if (first.toLowerCase() === second.toLowerCase()) return refused("The two names are the same");
  const confirmed = await confirm(options, first, second);
  if ("outcome" in confirmed) return confirmed;
  return write(options.reviews, { action: "link", githubId: confirmed.githubId, from: first, to: confirmed.to });
}

/** `repository.rename.request`: records or removes a rename for the review store. */
export function repositoryLinkDisposition(options: RepositoryLinkOptions): RouterDispositionTable["repository.rename.request"] {
  return { kind: "handler", handle({ requestId, operation }, context) {
    void changeRepositoryLink(options, operation).catch((error: unknown) => {
      options.onError(new Error("A repository rename could not be recorded", { cause: error }));
      return refused("The rename could not be recorded");
    }).then((answer) => {
      if (answer.outcome === "done") options.changed();
      context.send({ type: "repository.rename.result", requestId, ...answer });
    });
  } };
}
