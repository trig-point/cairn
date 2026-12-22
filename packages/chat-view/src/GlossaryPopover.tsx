import { Popover as PopoverPrimitive } from "radix-ui";
import { createContext, useContext, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";

import type { GlossaryAnswer, GlossarySource } from "./glossarySource.ts";

const GLOSSARY_HOVER_DELAY_MS = 250;
/** Time to cross the gap between the term and its popover before moving away closes it. */
const GLOSSARY_LEAVE_GRACE_MS = 150;
const SEARCH_LABEL = "Search the web";

const GlossaryContext = createContext<GlossarySource | null>(null);

const PopoverContainerContext = createContext<HTMLElement | undefined>(undefined);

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

const POPOVER_CLASSES = "z-50 w-72 origin-(--radix-popover-content-transform-origin) rounded-md border bg-popover p-3 text-popover-foreground shadow-md outline-hidden data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95";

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

/** Every way the popover closes; `focusAfterClose` decides where focus goes after each. */
type CloseAction = "escape" | "tab" | "shift-tab" | "focus-outside" | "press-outside" | "pointer-leave";

const TABBABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

const isVisible = (element: HTMLElement): boolean => {
  const box = element.getBoundingClientRect();
  return box.width > 0 && box.height > 0 && getComputedStyle(element).visibility !== "hidden";
};

// The popover renders in a portal at the end of the page, so tabbing out of it continues from the term and skips elements that cannot take focus.
function nextFocusableAfter(term: HTMLElement, popover: HTMLElement | null): HTMLElement {
  // Radix's focus guards sit at the page edges while the popover is open and are removed with it, so they are never a target.
  const order = Array.from(document.querySelectorAll<HTMLElement>(TABBABLE))
    .filter((element) => popover?.contains(element) !== true && element.tabIndex >= 0 && !element.hasAttribute("data-radix-focus-guard"));
  return order.slice(order.indexOf(term) + 1).find(isVisible) ?? term;
}

/**
 * Where focus goes once the popover is gone, or null to leave it where it is. Escape with focus on the term or in the
 * popover returns to the term; Tab moves on from the term and Shift+Tab returns to it; focus or a press elsewhere leaves
 * focus there; a pointer leaving after a hover open changes nothing unless focus was inside the popover.
 */
function focusAfterClose(action: CloseAction, term: HTMLElement, popover: HTMLElement | null): HTMLElement | null {
  const focusInPopover = popover?.contains(document.activeElement) === true;
  switch (action) {
    case "escape": return focusInPopover || document.activeElement === term ? term : null;
    case "tab": return nextFocusableAfter(term, popover);
    case "shift-tab": return term;
    case "pointer-leave": return focusInPopover ? term : null;
    case "focus-outside":
    case "press-outside": return null;
  }
}

const isOn = (element: HTMLElement | null, target: EventTarget | null): boolean => target instanceof Node && element?.contains(target) === true;

/** An inline code span that opens a short definition on hover, tap, Enter, or Space. */
export function GlossaryTerm({ source, term, context, children }: { source: GlossarySource; term: string; context: string; children: ReactNode }): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const [shown, setShown] = useState<Shown>({ kind: "pending" });
  const pendingOpen = useRef<(() => void) | null>(null);
  const pendingClose = useRef<(() => void) | null>(null);
  const openedByHover = useRef(false);
  const refocus = useRef<HTMLElement | null>(null);
  const mounted = useRef(true);
  const trigger = useRef<HTMLElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const container = useContext(PopoverContainerContext);

  const cancelTimers = (): void => {
    pendingOpen.current?.();
    pendingOpen.current = null;
    pendingClose.current?.();
    pendingClose.current = null;
  };

  useEffect(() => {
    // StrictMode runs this cleanup once before the real mount, so the body sets the flag back.
    mounted.current = true;
    return () => {
      mounted.current = false;
      cancelTimers();
    };
  }, []);

  // Radix skips links when it focuses the content, so opening by keyboard, tap or click puts focus on the link itself.
  const focusInside = (): void => {
    (content.current?.querySelector<HTMLElement>("[data-glossary-link]") ?? content.current)?.focus();
  };

  function show(byHover: boolean): void {
    cancelTimers();
    openedByHover.current = byHover;
    if (open) {
      if (!byHover) focusInside();
      return;
    }
    refocus.current = null;
    setOpen(true);
    const kept = source.cached(term, context);
    if (kept !== undefined) return setShown(kept);
    setShown({ kind: "pending" });
    void source.define(term, context).then((answer) => {
      if (mounted.current) setShown(answer);
    });
  }

  // The only way the popover closes; focus moves when Radix reports the content gone (onCloseAutoFocus).
  function close(action: CloseAction): void {
    cancelTimers();
    if (!open || trigger.current === null) return;
    refocus.current = focusAfterClose(action, trigger.current, content.current);
    setOpen(false);
  }

  // A reply that arrives while focus is on the popover moves focus to the link.
  useEffect(() => {
    if (!open || openedByHover.current || shown.kind === "pending" || document.activeElement !== content.current) return;
    content.current?.querySelector<HTMLElement>("[data-glossary-link]")?.focus();
  }, [open, shown]);

  // Radix's own outside press stopped closing a popover reopened after Escape, so the term listens for one too.
  // It resubscribes after every render so the listener always calls the current close.
  useEffect(() => {
    if (!open) return undefined;
    const pressOutside = (event: globalThis.PointerEvent): void => {
      if (isOn(trigger.current, event.target) || isOn(content.current, event.target)) return;
      close("press-outside");
    };
    document.addEventListener("pointerdown", pressOutside, true);
    return () => document.removeEventListener("pointerdown", pressOutside, true);
  });

  const enter = (event: PointerEvent): void => {
    if (event.pointerType !== "mouse") return;
    pendingClose.current?.();
    pendingClose.current = null;
    if (!open && pendingOpen.current === null) pendingOpen.current = source.clock.schedule(GLOSSARY_HOVER_DELAY_MS, () => show(true));
  };
  const leave = (event: PointerEvent): void => {
    if (event.pointerType !== "mouse") return;
    pendingOpen.current?.();
    pendingOpen.current = null;
    if (open && pendingClose.current === null) pendingClose.current = source.clock.schedule(GLOSSARY_LEAVE_GRACE_MS, () => close("pointer-leave"));
  };
  const press = (event: KeyboardEvent): void => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    show(false);
  };
  // Radix loops Tab inside the popover; stopping it here, before Radix's handler, lets Tab leave.
  const tabOut = (event: KeyboardEvent): void => {
    if (event.key !== "Tab" || event.altKey || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    event.stopPropagation();
    close(event.shiftKey ? "shift-tab" : "tab");
  };

  return (
    <PopoverPrimitive.Root open={open}>
      <PopoverPrimitive.Anchor asChild data-slot="popover-anchor">
        <code
          aria-expanded={open}
          aria-haspopup="dialog"
          aria-label={`Define ${term}`}
          className="cursor-help underline decoration-dotted underline-offset-2"
          data-glossary-term={term}
          onClick={() => show(false)}
          onKeyDown={press}
          onPointerEnter={enter}
          onPointerLeave={leave}
          ref={trigger}
          role="button"
          tabIndex={0}
        >
          {children}
        </code>
      </PopoverPrimitive.Anchor>
      <PopoverPrimitive.Portal container={container}>
        <PopoverPrimitive.Content
          align="center"
          aria-label={`Definition of ${term}`}
          className={POPOVER_CLASSES}
          data-slot="popover-content"
          data-glossary-popover
          // Radix's own dismissals are turned into close actions, so focus is decided in one place.
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            refocus.current?.focus();
            refocus.current = null;
          }}
          onEscapeKeyDown={(event) => { event.preventDefault(); close("escape"); }}
          onFocusOutside={(event) => { event.preventDefault(); if (!isOn(trigger.current, event.target)) close("focus-outside"); }}
          onKeyDownCapture={tabOut}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            if (!openedByHover.current) focusInside();
          }}
          onPointerDownOutside={(event) => { event.preventDefault(); if (!isOn(trigger.current, event.target)) close("press-outside"); }}
          onPointerEnter={enter}
          onPointerLeave={leave}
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
