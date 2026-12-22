import type { LinearTicket, LinearTicketRefusal } from "@cairn/contract";
import { Ticket } from "lucide-react";
import { Popover as PopoverPrimitive } from "radix-ui";
import { createContext, useContext, useRef, useState, type ComponentProps, type MouseEvent, type PointerEvent, type ReactNode } from "react";

import { CompactHoverBox, DetailedHoverBox, type HoverKind, type HoverView } from "./HoverBox.tsx";
import { POPOVER_MOTION_CLASSES, useHoverPopover, usePopoverContainer } from "./hoverPopover.ts";
import type { TicketAnswer, TicketFactsSource } from "./ticketFactsSource.ts";

const TICKET: HoverKind = { noun: "Ticket", Icon: Ticket, detailedHeight: "h-[max(204px,calc(204px*var(--ui-zoom,1)))]" };

const LOADING = "Looking it up";
const OFFLINE = "The host is not answering";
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

/** Whether a tap with this pointer opens the box instead of following the link. */
const tapOpensBox = (pointerType: string): boolean => pointerType === "touch" || pointerType === "pen";

const TicketFactsContext = createContext<TicketFactsSource | null>(null);

/** Makes the page's ticket lookup available; Chat View reads it and hands it to its messages. */
export function TicketFactsProvider({ source, children }: { source: TicketFactsSource; children: ReactNode }): React.JSX.Element {
  return <TicketFactsContext.Provider value={source}>{children}</TicketFactsContext.Provider>;
}

export function useTicketFactsSource(): TicketFactsSource | null {
  return useContext(TicketFactsContext);
}

/** A whole number of the largest unit that fits. */
function ageText(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  if (seconds < 60) return `${seconds} sec`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)} h`;
  const days = Math.floor(seconds / 86_400);
  return `${days} ${days === 1 ? "day" : "days"}`;
}

type Read = Readonly<{ ticket: LinearTicket; readAt: string }>;
/** The last facts read, and why the latest lookup gave none. */
type Lookup = Readonly<{ read?: Read | undefined; problem?: string | undefined; offline?: boolean }>;

function lookupAfter(answer: TicketAnswer, before: Lookup): Lookup {
  if (answer.outcome === "read") return { read: { ticket: answer.ticket, readAt: answer.readAt } };
  if (answer.outcome === "offline") return { read: before.read, problem: OFFLINE, offline: true };
  return { read: DROPS_FACTS.has(answer.reason) ? undefined : before.read, problem: REFUSALS[answer.reason] };
}

function viewOf({ read, problem, offline }: Lookup, now: number): HoverView {
  if (read === undefined) {
    if (problem === undefined) return { state: "loading", notice: LOADING };
    return { state: offline === true ? "offline" : "refused", notice: problem };
  }
  const { ticket } = read;
  const updated = `${ageText(now - Date.parse(ticket.updatedAt))} ago`;
  return {
    state: problem === undefined ? "fresh" : "stale",
    facts: {
      title: ticket.title,
      status: ticket.status.name,
      rows: [...(ticket.project === null ? [] : [["Project", ticket.project] as const]), ["Updated", updated]],
      line: [...(ticket.project === null ? [] : [ticket.project]), `updated ${updated}`].join(" · "),
      age: ageText(now - Date.parse(read.readAt)),
    },
  };
}

export interface TicketLinkProps {
  readonly source: TicketFactsSource;
  readonly ticketKey: string;
  readonly href: string;
  /** What the plain link would carry. */
  readonly attributes: ComponentProps<"a">;
  readonly children: ReactNode;
}

/**
 * A ticket link that shows the ticket's facts. A moving mouse or keyboard focus that rests on it opens the detailed box,
 * a tap opens the compact one, and Enter or a click follows the link.
 */
export function TicketLink({ source, ticketKey, href, attributes, children }: TicketLinkProps): React.JSX.Element {
  const [lookup, setLookup] = useState<Lookup>({});
  const [compact, setCompact] = useState(false);
  const reading = useRef(false);
  const pointerOn = useRef(false);
  const pressedWith = useRef<string | null>(null);
  const container = usePopoverContainer();

  const lookUp = (): void => {
    if (reading.current) return;
    reading.current = true;
    // With no facts to show, an earlier refusal gives way to loading while the host is asked again.
    setLookup((before) => (before.read === undefined ? {} : before));
    void source.read(ticketKey).then((answer) => {
      reading.current = false;
      setLookup((before) => lookupAfter(answer, before));
    });
  };
  const { open, trigger, content, restoringFocus, show, scheduleOpen, cancelTimers, cancelPendingOpen, enter, leave, contentProps } =
    useHoverPopover<HTMLAnchorElement>({ clock: source.clock, onOpen: lookUp });

  // A link that scrolls under a still mouse gets an enter event and no movement, so only movement counts.
  const move = (event: PointerEvent): void => {
    if (pointerOn.current || event.pointerType !== "mouse") return;
    pointerOn.current = true;
    setCompact(false);
    enter(event);
  };
  const out = (event: PointerEvent): void => {
    pointerOn.current = false;
    leave(event);
  };
  const click = (event: MouseEvent): void => {
    const pointerType = pressedWith.current;
    pressedWith.current = null;
    if (pointerType !== null && tapOpensBox(pointerType)) {
      event.preventDefault();
      setCompact(true);
      show(true);
      return;
    }
    cancelTimers();
  };

  // Read once per render, so an open box's ages are those of its last change.
  const view = viewOf(lookup, source.clock.now());
  const boxProps = { kind: TICKET, reference: lookup.read?.ticket.key ?? ticketKey, view };

  return (
    <PopoverPrimitive.Root open={open}>
      <PopoverPrimitive.Anchor asChild data-slot="popover-anchor">
        <a
          {...attributes}
          aria-expanded={open}
          aria-haspopup="dialog"
          data-ticket-link={ticketKey}
          onBlur={cancelPendingOpen}
          onClick={click}
          onFocus={(event) => {
            if (restoringFocus.current || !event.currentTarget.matches(":focus-visible")) return;
            setCompact(false);
            scheduleOpen();
          }}
          onKeyDown={() => { pressedWith.current = null; }}
          onPointerDown={(event) => { pressedWith.current = event.pointerType; }}
          onPointerLeave={out}
          onPointerMove={move}
          ref={trigger}
        >
          {children}
        </a>
      </PopoverPrimitive.Anchor>
      <PopoverPrimitive.Portal container={container}>
        <PopoverPrimitive.Content
          {...contentProps}
          align="center"
          aria-label={`${TICKET.noun} ${ticketKey}`}
          className={POPOVER_MOTION_CLASSES}
          collisionPadding={8}
          data-ticket-popover
          ref={content}
          role="dialog"
          sideOffset={4}
        >
          {compact ? <CompactHoverBox {...boxProps} href={href} /> : <DetailedHoverBox {...boxProps} />}
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}
