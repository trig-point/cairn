import { Badge } from "../fleet/index.ts";
import { ExternalLink } from "./issues/links.tsx";
import { ownerName, type TicketElsewhere } from "./issuesBottomModel.ts";
import "./IssuesBottom.css";

/** Opens a ticket in the project that holds it. */
export type OpenProjectTicket = (itemId: string, ticket: string) => void;

/** A ticket outside this project: its key and project, which open it there, its live state and its Linear link. */
export function OtherProjectTicket({ ticket, onOpenProjectTicket }: { ticket: TicketElsewhere; onOpenProjectTicket: OpenProjectTicket | undefined }): React.JSX.Element {
  const key = <code className="whitespace-nowrap font-mono">{ticket.identifier}</code>;
  const owner = ownerName(ticket);
  const inLinear = `Open ${ticket.identifier} in Linear`;
  if (ticket.where === "external") {
    return <span>{ticket.url === undefined ? key : <ExternalLink className="text-accent underline underline-offset-2" title={inLinear} url={ticket.url}>{key}</ExternalLink>} <span className="text-ink-2">{owner}</span></span>;
  }
  const label = <>{key} <Badge className="h-auto min-w-0 shrink whitespace-normal wrap-anywhere">{owner}</Badge></>;
  const labelClass = "inline-flex min-w-0 max-w-full items-center gap-2 text-left";
  return (
    <span className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-x-2">
      {onOpenProjectTicket === undefined ? <span className={labelClass}>{label}</span> : (
        <button type="button" className={`tw-task ${labelClass}`} title={`Open ${ticket.identifier} in ${owner}`} onClick={() => onOpenProjectTicket(ticket.itemId, ticket.identifier)}>{label}</button>
      )}
      <span className="wrap-anywhere text-ink-2">{ticket.workflowStateName}</span>
      <ExternalLink className="inline-flex items-center text-ink-2 underline underline-offset-2" title={inLinear} url={ticket.url}>Linear</ExternalLink>
    </span>
  );
}
