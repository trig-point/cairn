import { Popover as PopoverPrimitive } from "radix-ui";
import { createContext, useContext, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";

import type { GlossaryAnswer, GlossarySource } from "./glossarySource.ts";
import { POPOVER_MOTION_CLASSES, PopoverContainerContext, selectingText, useHoverPopover, usePopoverContainer } from "./hoverPopover.ts";

const SEARCH_LABEL = "Search the web";

const GlossaryContext = createContext<GlossarySource | null>(null);

/**
 * Makes the page's glossary lookups available; Chat View reads it and hands it to its messages.
 * Definitions open in `container`, or in the document body when the page passes none.
 */
export function GlossaryProvider({ source, container, children }: { source: GlossarySource; container?: HTMLElement | undefined; children: ReactNode }): React.JSX.Element {
  return (
    <GlossaryContext.Provider value={source}>
      <PopoverContainerContext.Provider value={container}>{children}</PopoverContainerContext.Provider>
    </GlossaryContext.Provider>
  );
}

const POPOVER_CLASSES = `${POPOVER_MOTION_CLASSES} w-72 rounded-md border bg-popover p-3 text-popover-foreground shadow-md`;

export function useGlossarySource(): GlossarySource | null {
  return useContext(GlossaryContext);
}

/** The host's link when it is https; otherwise a web search for the term. */
function glossaryLink(term: string, learnMoreUrl: string | undefined, learnMoreLabel: string | undefined): Readonly<{ href: string; label: string }> {
  if (learnMoreUrl !== undefined && learnMoreLabel !== undefined && URL.canParse(learnMoreUrl) && new URL(learnMoreUrl).protocol === "https:") {
    return { href: learnMoreUrl, label: learnMoreLabel };
  }
  return { href: `https://www.google.com/search?q=${encodeURIComponent(term)}`, label: SEARCH_LABEL };
}

type Shown = Readonly<{ kind: "pending" }> | GlossaryAnswer;

function GlossaryBody({ term, shown }: { term: string; shown: Shown }): React.JSX.Element {
  if (shown.kind === "pending") {
    return <p className="m-0 text-step--1 text-ink-2" data-glossary-state="pending">Looking it up</p>;
  }
  const definition = shown.kind === "answered" ? shown.definition : undefined;
  // A reply with no definition shows only the web search, whatever link the host sent.
  const link = shown.kind === "answered" && definition !== undefined ? glossaryLink(term, shown.learnMoreUrl, shown.learnMoreLabel) : glossaryLink(term, undefined, undefined);
  return (
    <div className="flex flex-col gap-2 text-step--1" data-glossary-state={definition === undefined ? "link-only" : "definition"}>
      {definition === undefined ? null : <p className="m-0 text-ink" data-glossary-definition>{definition}</p>}
      <a className="text-accent underline underline-offset-2" data-glossary-link href={link.href} rel="noopener noreferrer" target="_blank">{link.label}</a>
    </div>
  );
}

/** An inline code span that opens a short definition on hover, tap, Enter, or Space. */
export function GlossaryTerm({ source, term, context, element: Element = "code", children }: { source: GlossarySource; term: string; context: string; element?: "code" | "span"; children: ReactNode }): React.JSX.Element {
  const [shown, setShown] = useState<Shown>({ kind: "pending" });
  const mounted = useRef(true);
  const container = usePopoverContainer();

  useEffect(() => {
    // StrictMode runs this cleanup once before the real mount, so the body sets the flag back.
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Radix skips links when it focuses the content, so opening by keyboard, tap or click puts focus on the link itself.
  const focusInside = (): void => {
    (content.current?.querySelector<HTMLElement>("[data-glossary-link]") ?? content.current)?.focus();
  };

  const lookUp = (): void => {
    const kept = source.cached(term, context);
    if (kept !== undefined) return setShown(kept);
    setShown({ kind: "pending" });
    void source.define(term, context).then((answer) => {
      if (mounted.current) setShown(answer);
    });
  };

  const { open, trigger, content, openedByHover, show, move, out, contentProps } = useHoverPopover<HTMLElement>({ clock: source.clock, onOpen: lookUp, focusInside, heldBack: selectingText });

  // A reply that arrives while focus is on the popover moves focus to the link.
  useEffect(() => {
    if (!open || openedByHover.current || shown.kind === "pending" || document.activeElement !== content.current) return;
    content.current?.querySelector<HTMLElement>("[data-glossary-link]")?.focus();
  }, [open, shown, content, openedByHover]);

  const press = (event: KeyboardEvent): void => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    show(false);
  };

  return (
    <PopoverPrimitive.Root open={open}>
      <PopoverPrimitive.Anchor asChild data-slot="popover-anchor">
        <Element
          aria-expanded={open}
          aria-haspopup="dialog"
          // A label replaces the content for a screen reader, so only a term that is the whole text gets one.
          aria-label={children === term ? `Define ${term}` : undefined}
          className="cursor-help underline decoration-dotted underline-offset-2"
          data-glossary-term={term}
          // Releasing the button after selecting the text also clicks, and must not open a box over it.
          onClick={() => { if (!selectingText()) show(false); }}
          onKeyDown={press}
          onPointerLeave={out}
          onPointerMove={move}
          ref={trigger}
          role="button"
          tabIndex={0}
        >
          {children}
        </Element>
      </PopoverPrimitive.Anchor>
      <PopoverPrimitive.Portal container={container}>
        <PopoverPrimitive.Content
          {...contentProps}
          align="center"
          aria-label={`Definition of ${term}`}
          className={POPOVER_CLASSES}
          data-slot="popover-content"
          data-glossary-popover
          ref={content}
          role="dialog"
          sideOffset={4}
        >
          <GlossaryBody shown={shown} term={term} />
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}
