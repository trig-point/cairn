import type { GlossaryClock } from "@cairn/chat-view/glossarySource";
import type { TicketFactsSource } from "@cairn/chat-view/ticketFactsSource";
import { requestGitHubCommit, requestGitHubPullRequest, requestLinearTicket } from "@cairn/contract";

import { formatEastern } from "../../shared/easternTime.ts";

const LOOKUP_REQUEST_DEADLINE_MS = 10_000;

export const browserTicketClock: GlossaryClock = {
  now: () => Date.now(),
  schedule: (delayMs, callback) => {
    const timer = setTimeout(callback, delayMs);
    return () => clearTimeout(timer);
  },
};

export function createTicketFactsSource(accessToken: string | undefined, clock: GlossaryClock = browserTicketClock): TicketFactsSource {
  const lookUp = async <Response>(request: (signal: AbortSignal) => Promise<Response>): Promise<Response | { outcome: "offline"; cause: unknown }> => {
    const abort = new AbortController();
    const cancelDeadline = clock.schedule(LOOKUP_REQUEST_DEADLINE_MS, () => abort.abort());
    try {
      return await request(abort.signal);
    } catch (error) {
      // The box says the lookup failed; the link still works.
      return { outcome: "offline", cause: error };
    } finally {
      cancelDeadline();
    }
  };
  return {
    clock,
    read: (key) => lookUp((signal) => requestLinearTicket({ key, accessToken, signal })),
    readPullRequest: (repository, number) => lookUp((signal) => requestGitHubPullRequest({ repository, number, accessToken, signal })),
    readCommit: (repository, commit) => lookUp((signal) => requestGitHubCommit({ repository, commit, accessToken, signal })),
    formatTime: formatEastern,
  };
}
