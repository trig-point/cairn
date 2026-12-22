import { Popover as PopoverPrimitive } from "radix-ui";
import { createContext, useContext, useRef, useState, type ComponentProps, type MouseEvent, type ReactNode } from "react";

import { commitSubject } from "./commitHover.tsx";
import { CompactHoverBox, DetailedHoverBox, type HoverView } from "./HoverBox.tsx";
import { POPOVER_MOTION_CLASSES, useHoverPopover, usePopoverContainer } from "./hoverPopover.ts";
import { ageText } from "./hoverParts.tsx";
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

function subjectOf(source: TicketFactsSource, reference: Reference): HoverSubject {
  switch (reference.kind) {
    case "ticket": return ticketSubject(source, reference.key);
    case "pull-request": return pullRequestSubject(source, reference);
    case "commit": return commitSubject(source, reference);
  }
}

export interface ReferenceLinkProps {
  readonly source: TicketFactsSource;
  readonly reference: Reference;
  readonly href: string;
  /** What the plain link would carry. */
  readonly attributes: ComponentProps<"a">;
  readonly children: ReactNode;
}

/**
 * A ticket, pull request or commit link that shows its facts. A moving mouse or keyboard focus that rests on it opens the detailed box,
 * a tap opens the compact one, and Enter or a click follows the link.
 */
export function ReferenceLink({ source, reference, href, attributes, children }: ReferenceLinkProps): React.JSX.Element {
  const subject = subjectOf(source, reference);
  const { kind } = subject;
  const [lookup, setLookup] = useState<Lookup>({});
  const [compact, setCompact] = useState(false);
  const reading = useRef(false);
  const pressedWith = useRef<string | null>(null);
  const container = usePopoverContainer();

  const lookUp = (): void => {
    if (reading.current) return;
    reading.current = true;
    // Facts stay, and an earlier failure or refusal gives way while the host is asked again.
    setLookup(({ read }) => ({ read }));
    void subject.read().then((answer) => {
      reading.current = false;
      setLookup((before) => lookupAfter(answer, before));
    });
  };
  const { open, trigger, content, restoringFocus, show, scheduleOpen, cancelTimers, cancelPendingOpen, move, out, contentProps } =
    useHoverPopover<HTMLAnchorElement>({ clock: source.clock, onOpen: lookUp });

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
          className={POPOVER_MOTION_CLASSES}
          collisionPadding={8}
          {...{ [`data-${kind.slug}-popover`]: true }}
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
