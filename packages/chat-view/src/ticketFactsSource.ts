import type { GitHubCommitResponse, GitHubPullRequestResponse, LinearTicketResponse } from "@cairn/contract";

import type { GlossaryClock } from "./glossarySource.ts";

/** `offline`: no usable reply from the host (unreachable, an error status, an unreadable body, or past the deadline). */
type Offline = Readonly<{ outcome: "offline"; cause: unknown }>;
export type TicketAnswer = LinearTicketResponse | Offline;
export type PullRequestAnswer = GitHubPullRequestResponse | Offline;
export type CommitAnswer = GitHubCommitResponse | Offline;

/** The page's lookups for every kind of link that has live facts. No read rejects. */
export interface TicketFactsSource {
  /** `now` is the time of day in epoch milliseconds, which the facts' ages are counted from. */
  readonly clock: GlossaryClock;
  /** Asks the host about one ticket. */
  readonly read: (key: string) => Promise<TicketAnswer>;
  readonly readPullRequest: (repository: string, number: number) => Promise<PullRequestAnswer>;
  readonly readCommit: (repository: string, hash: string) => Promise<CommitAnswer>;
  /** A commit's date as the page writes times. */
  readonly formatTime: (timestamp: string) => string;
}
