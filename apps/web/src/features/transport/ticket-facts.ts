import type { GlossaryClock } from "@cairn/chat-view/glossarySource";
import type { TicketFactsSource } from "@cairn/chat-view/ticketFactsSource";
import { requestLinearTicket } from "@cairn/contract";

const TICKET_REQUEST_DEADLINE_MS = 10_000;

const browserTicketClock: GlossaryClock = {
  now: () => Date.now(),
  schedule: (delayMs, callback) => {
    const timer = setTimeout(callback, delayMs);
    return () => clearTimeout(timer);
  },
};

export function createTicketFactsSource(accessToken: string | undefined, clock: GlossaryClock = browserTicketClock): TicketFactsSource {
  return {
    clock,
    read: async (key) => {
      const abort = new AbortController();
      const cancelDeadline = clock.schedule(TICKET_REQUEST_DEADLINE_MS, () => abort.abort());
      try {
        return await requestLinearTicket({ key, accessToken, signal: abort.signal });
      } catch (error) {
        // The box says the host is not answering; the link still works.
        return { outcome: "offline", cause: error };
      } finally {
        cancelDeadline();
      }
    },
  };
}
