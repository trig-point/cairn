import type { LinearTicketResponse } from "@cairn/contract";

import type { GlossaryClock } from "./glossarySource.ts";

/** `offline`: no usable reply from the host (unreachable, an error status, an unreadable body, or past the deadline). */
export type TicketAnswer = LinearTicketResponse | Readonly<{ outcome: "offline"; cause: unknown }>;

export interface TicketFactsSource {
  /** `now` is the time of day in epoch milliseconds, which the facts' ages are counted from. */
  readonly clock: GlossaryClock;
  /** Asks the host about one ticket. Never rejects. */
  readonly read: (key: string) => Promise<TicketAnswer>;
}
