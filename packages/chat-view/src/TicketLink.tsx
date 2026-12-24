import { Popover as PopoverPrimitive } from "radix-ui";
import { createContext, useContext, useRef, useState, type ComponentProps, type MouseEvent, type ReactNode } from "react";

import { AGENT_KIND, agentContent, LinkableAgentsContext, type LinkableAgent } from "./agentHover.tsx";
import { commitSubject } from "./commitHover.tsx";
import { CompactHoverBox, DetailedHoverBox, HOVER_FRAME_CLASSES, type HoverView } from "./HoverBox.tsx";
import { POPOVER_MOTION_CLASSES, useHoverPopover, usePopoverContainer } from "./hoverPopover.ts";
import { ageText } from "./ageText.ts";
import type { HoverAnswer, HoverSubject } from "./hoverSubject.ts";
import { pullRequestSubject } from "./pullRequestHover.tsx";
import type { Reference } from "./references.ts";
import type { TicketFactsSource } from "./ticketFactsSource.ts";
import { ticketSubject } from "./ticketHover.tsx";

const LOADING = "Looking it up";
const OFFLINE = "The lookup failed";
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

type Read = Extract<HoverAnswer, { outcome: "read" }>;
/** The last facts read, and why the latest lookup gave none. */
type Lookup = Readonly<{ read?: Read | undefined; problem?: string | undefined; offline?: boolean }>;

function lookupAfter(answer: HoverAnswer, before: Lookup): Lookup {
  if (answer.outcome === "read") return { read: answer };
  if (answer.outcome === "offline") return { read: before.read, problem: OFFLINE, offline: true };
  return { read: answer.dropsFacts ? undefined : before.read, problem: answer.problem };
}

function viewOf({ read, problem, offline }: Lookup, now: number): HoverView {
  if (read === undefined) {
    if (problem === undefined) return { state: "loading", notice: LOADING };
    return { state: offline === true ? "offline" : "refused", notice: problem };
  }
  return {
    state: problem === undefined ? "fresh" : "stale",
    facts: { ...read.content(now), age: ageText(now - Date.parse(read.readAt)) },
  };
}

function subjectOf(source: TicketFactsSource, reference: Exclude<Reference, { kind: "agent" }>): HoverSubject {
  switch (reference.kind) {
    case "ticket": return ticketSubject(source, reference.key);
    case "pull-request": return pullRequestSubject(source, reference);
    case "commit": return commitSubject(source, reference);
  }
}

export interface ReferenceLinkProps {
  readonly source: TicketFactsSource;
  readonly reference: Exclude<Reference, { kind: "agent" }>;
  readonly href: string;
  /** What the plain link would carry. */
  readonly attributes: ComponentProps<"a">;
  readonly children: ReactNode;
}

type Attributes = ComponentProps<"a">;

/** A live agent's name as a link to its page; plain text once the page has no one agent of that name. */
export function AgentLink({ source, name, attributes, children }: { source: TicketFactsSource; name: string; attributes: Attributes; children: ReactNode }): ReactNode {
  const agent = useContext(LinkableAgentsContext).get(name);
  if (agent === undefined) return children;
  return <HoverLink attributes={{ ...attributes, href: agent.href, target: undefined }} href={agent.href} key={name} opens={agent} source={source} subject={{ kind: AGENT_KIND, reference: name, live: agentContent(agent) }}>{children}</HoverLink>;
}

/**
 * A ticket, pull request or commit link that shows its facts. A moving mouse or keyboard focus that rests on it opens the detailed box,
 * a tap opens the compact one, and Enter or a click follows the link.
 */
export function ReferenceLink({ source, reference, ...props }: ReferenceLinkProps): React.JSX.Element {
  return <HoverLink {...props} source={source} subject={subjectOf(source, reference)} />;
}

function HoverLink({ source, subject, href, attributes, children, opens }: Omit<ReferenceLinkProps, "reference"> & { subject: HoverSubject; opens?: LinkableAgent }): React.JSX.Element {
  const { kind } = subject;
  const [lookup, setLookup] = useState<Lookup>({});
  const [compact, setCompact] = useState(false);
  const reading = useRef(false);
  const pressedWith = useRef<string | null>(null);
  const container = usePopoverContainer();

  const lookUp = (): void => {
    if (subject.live !== undefined || reading.current) return;
    reading.current = true;
    // Facts stay, and an earlier failure or refusal gives way while the host is asked again.
    setLookup(({ read }) => ({ read }));
    void subject.read().then((answer) => {
      reading.current = false;
      setLookup((before) => lookupAfter(answer, before));
    });
  };
  const { open, trigger, content, restoringFocus, show, scheduleOpen, cancelTimers, cancelPendingOpen, move, out, contentProps } =
    useHoverPopover<HTMLAnchorElement>({ clock: source.clock, onOpen: lookUp, address: href });

  // A plain click stays in the app; one with a modifier or another button is the browser's.
  const openInApp = opens === undefined ? undefined : (event: MouseEvent): void => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    opens.open(opens.href);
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
    openInApp?.(event);
  };

  // Read once per render, so an open box's ages are those of its last change.
  const view: HoverView = subject.live === undefined ? viewOf(lookup, source.clock.now()) : { state: "fresh", facts: subject.live };
  const boxProps = { kind, reference: lookup.read?.reference ?? subject.reference, view };

  return (
    <PopoverPrimitive.Root open={open}>
      <PopoverPrimitive.Anchor asChild data-slot="popover-anchor">
        <a
          {...attributes}
          aria-expanded={open}
          aria-haspopup="dialog"
          {...{ [`data-${kind.slug}-link`]: subject.reference }}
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
          onPointerMove={(event) => { if (move(event)) setCompact(false); }}
          ref={trigger}
        >
          {children}
        </a>
      </PopoverPrimitive.Anchor>
      <PopoverPrimitive.Portal container={container}>
        <PopoverPrimitive.Content
          {...contentProps}
          align="center"
          aria-label={`${kind.noun} ${subject.reference}`}
          className={`${POPOVER_MOTION_CLASSES} ${HOVER_FRAME_CLASSES}`}
          collisionPadding={8}
          data-hover-frame
          {...{ [`data-${kind.slug}-popover`]: true }}
          ref={content}
          role="dialog"
          sideOffset={4}
        >
          {compact ? <CompactHoverBox {...boxProps} href={href} onOpen={openInApp} /> : <DetailedHoverBox {...boxProps} />}
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}
