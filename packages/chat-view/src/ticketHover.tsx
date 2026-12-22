import type { LinearTicket, LinearTicketRefusal } from "@cairn/contract";
import { CircleDot, Ticket } from "lucide-react";

import type { HoverContent, HoverKind } from "./HoverBox.tsx";
import { ageText } from "./ageText.ts";
import type { HoverSubject } from "./hoverSubject.ts";
import type { TicketFactsSource } from "./ticketFactsSource.ts";

const TICKET: HoverKind = { slug: "ticket", noun: "Ticket", Icon: Ticket, detailedHeight: "h-[max(204px,calc(204px*var(--ui-zoom,1)))]" };

const REFUSALS: Readonly<Record<LinearTicketRefusal, string>> = {
  unavailable: "Ticket lookup is not available",
  "not-ready": "Linear connections are still loading",
  "not-connected": "This workspace is not connected",
  "shared-team": "Two workspaces share this team",
  "not-found": "Linear does not have this ticket",
  quota: "The Linear limit is used up",
  failed: "Linear did not answer",
};
// These say the ticket is not there to read, so facts read earlier are no longer shown.
const DROPS_FACTS: ReadonlySet<LinearTicketRefusal> = new Set(["not-connected", "shared-team", "not-found"]);

export function ticketContent(ticket: LinearTicket, now: number): HoverContent {
  const updated = `${ageText(now - Date.parse(ticket.updatedAt))} ago`;
  const rows = [...(ticket.project === null ? [] : [["Project", ticket.project] as const]), ["Updated", updated] as const];
  const line = [...(ticket.project === null ? [] : [ticket.project]), `updated ${updated}`].join(" · ");
  return {
    badge: ticket.status.name,
    detailed: (
      <>
        <p className="m-0 line-clamp-3 text-step-1 font-semibold leading-[1.33]">{ticket.title}</p>
        <dl className="m-0 mt-auto grid grid-cols-[max-content_1fr] gap-x-3.5 gap-y-[3px] text-step--1">
          {rows.map(([label, value]) => (
            <div className="contents" key={label}>
              <dt className="text-ink-2">{label}</dt>
              <dd className="m-0 min-w-0 truncate font-medium">{value}</dd>
            </div>
          ))}
        </dl>
      </>
    ),
    compact: (
      <>
        <span className="line-clamp-2 text-step-0 leading-[calc(18px*var(--ui-zoom,1))]">{ticket.title}</span>
        <span className="mt-1.5 flex items-center gap-1.5 text-step-0 font-semibold leading-[calc(18px*var(--ui-zoom,1))]">
          <CircleDot aria-hidden="true" className="size-[14px] shrink-0" />
          <span className="min-w-0 truncate">{ticket.status.name}</span>
        </span>
        <span className="mt-0.5 block truncate text-ink-2">{line}</span>
      </>
    ),
  };
}

export function ticketSubject(source: TicketFactsSource, key: string): HoverSubject {
  return {
    kind: TICKET,
    reference: key,
    read: async () => {
      const answer = await source.read(key);
      if (answer.outcome === "offline") return { outcome: "offline" };
      if (answer.outcome === "refused") return { outcome: "refused", problem: REFUSALS[answer.reason], dropsFacts: DROPS_FACTS.has(answer.reason) };
      return { outcome: "read", readAt: answer.readAt, reference: answer.ticket.key, content: (now) => ticketContent(answer.ticket, now) };
    },
  };
}
