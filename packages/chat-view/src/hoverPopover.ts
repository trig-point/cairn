import type { Popover as PopoverPrimitive } from "radix-ui";
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ComponentProps, type KeyboardEvent, type PointerEvent, type RefObject } from "react";

import type { GlossaryClock } from "./glossarySource.ts";

const HOVER_DELAY_MS = 250;
/** Time to cross the gap between the trigger and its popover before moving away closes it. */
const LEAVE_GRACE_MS = 150;

/** Where every hover box opens; the document body when the page passes none. */
export const PopoverContainerContext = createContext<HTMLElement | undefined>(undefined);

export const POPOVER_MOTION_CLASSES = "z-50 origin-(--radix-popover-content-transform-origin) outline-hidden data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95";

/** Every way the popover closes; `focusAfterClose` decides where focus goes after each. */
type CloseAction = "escape" | "tab" | "shift-tab" | "focus-outside" | "press-outside" | "pointer-leave" | "address-change";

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
 * popover returns to the term; a new address or a pointer leaving does so only with focus in the popover; Tab moves on
 * from the term and Shift+Tab returns to it; focus or a press elsewhere leaves focus there.
 */
function focusAfterClose(action: CloseAction, term: HTMLElement, popover: HTMLElement | null): HTMLElement | null {
  const focusInPopover = popover?.contains(document.activeElement) === true;
  switch (action) {
    case "address-change": return focusInPopover ? term : null;
    case "escape": return focusInPopover || document.activeElement === term ? term : null;
    case "tab": return nextFocusableAfter(term, popover);
    case "shift-tab": return term;
    case "pointer-leave": return focusInPopover ? term : null;
    case "focus-outside":
    case "press-outside": return null;
  }
}

const isOn = (element: HTMLElement | null, target: EventTarget | null): boolean => target instanceof Node && element?.contains(target) === true;

type ContentProps = Pick<ComponentProps<typeof PopoverPrimitive.Content>,
  "onCloseAutoFocus" | "onEscapeKeyDown" | "onFocusOutside" | "onKeyDownCapture" | "onOpenAutoFocus" | "onPointerDownOutside" | "onPointerEnter" | "onPointerLeave">;

export interface HoverPopover<Trigger extends HTMLElement> {
  readonly open: boolean;
  readonly trigger: RefObject<Trigger | null>;
  readonly content: RefObject<HTMLDivElement | null>;
  /** False once the popover was opened by a key, tap or click. */
  readonly openedByHover: RefObject<boolean>;
  /** True while focus is being handed back after a close, so the trigger does not take it for a new visit. */
  readonly restoringFocus: RefObject<boolean>;
  readonly show: (byHover: boolean) => void;
  readonly scheduleOpen: () => void;
  readonly cancelTimers: () => void;
  readonly cancelPendingOpen: () => void;
  /** The trigger's pointer-move handler; true on the movement that starts a mouse's visit. */
  readonly move: (event: PointerEvent) => boolean;
  /** The trigger's pointer-leave handler. */
  readonly out: (event: PointerEvent) => void;
  readonly contentProps: ContentProps;
}

export const selectingText = (): boolean => window.getSelection()?.isCollapsed === false;

/** The timing, Escape, focus and outside-press behaviour that every hover box shares. */
export function useHoverPopover<Trigger extends HTMLElement>({ clock, onOpen, focusInside, address, heldBack }: {
  clock: GlossaryClock;
  onOpen: () => void;
  /** Where the trigger leads; an open popover closes when this changes. */
  address?: string | undefined;
  focusInside?: (() => void) | undefined;
  /** Asked when the hover delay ends; true keeps the box shut. */
  heldBack?: (() => boolean) | undefined;
}): HoverPopover<Trigger> {
  const [open, setOpen] = useState(false);
  const pendingOpen = useRef<(() => void) | null>(null);
  const pendingClose = useRef<(() => void) | null>(null);
  const openedByHover = useRef(false);
  const restoringFocus = useRef(false);
  const pointerOn = useRef(false);
  const refocus = useRef<HTMLElement | null>(null);
  const trigger = useRef<Trigger>(null);
  const content = useRef<HTMLDivElement>(null);

  const cancelPendingOpen = (): void => {
    pendingOpen.current?.();
    pendingOpen.current = null;
  };
  const cancelPendingClose = (): void => {
    pendingClose.current?.();
    pendingClose.current = null;
  };
  const cancelTimers = (): void => {
    cancelPendingOpen();
    cancelPendingClose();
  };

  useEffect(() => () => {
    pendingOpen.current?.();
    pendingOpen.current = null;
    pendingClose.current?.();
    pendingClose.current = null;
  }, []);

  function show(byHover: boolean): void {
    cancelTimers();
    openedByHover.current = byHover;
    if (open) {
      if (!byHover) focusInside?.();
      return;
    }
    refocus.current = null;
    setOpen(true);
    onOpen();
  }

  // The only way the popover closes; focus moves when Radix reports the content gone (onCloseAutoFocus).
  function close(action: CloseAction): void {
    cancelTimers();
    if (!open || trigger.current === null) return;
    refocus.current = focusAfterClose(action, trigger.current, content.current);
    setOpen(false);
  }

  // A layout effect, so the open popover never paints with the new address.
  const shownAddress = useRef(address);
  useLayoutEffect(() => {
    if (shownAddress.current === address) return;
    shownAddress.current = address;
    if (!open) return;
    close("address-change");
    // A mouse still on the name opens the new address's popover on its next movement.
    pointerOn.current = false;
  });

  // Radix's own outside press stopped closing a popover reopened after Escape, so the trigger listens for one too.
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

  const scheduleOpen = (): void => {
    if (!open && pendingOpen.current === null) pendingOpen.current = clock.schedule(HOVER_DELAY_MS, () => {
      pendingOpen.current = null;
      if (heldBack?.() !== true) show(true);
    });
  };
  const enter = (event: PointerEvent): void => {
    if (event.pointerType !== "mouse") return;
    cancelPendingClose();
    scheduleOpen();
  };
  const leave = (event: PointerEvent): void => {
    if (event.pointerType !== "mouse") return;
    cancelPendingOpen();
    if (open && pendingClose.current === null) pendingClose.current = clock.schedule(LEAVE_GRACE_MS, () => close("pointer-leave"));
  };
  // A trigger that scrolls or renders under a still mouse gets an enter event and no movement, so only movement counts.
  const move = (event: PointerEvent): boolean => {
    if (pointerOn.current || event.pointerType !== "mouse") return false;
    pointerOn.current = true;
    enter(event);
    return true;
  };
  const out = (event: PointerEvent): void => {
    pointerOn.current = false;
    leave(event);
  };
  // Radix loops Tab inside the popover; stopping it here, before Radix's handler, lets Tab leave.
  const tabOut = (event: KeyboardEvent): void => {
    if (event.key !== "Tab" || event.altKey || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    event.stopPropagation();
    close(event.shiftKey ? "shift-tab" : "tab");
  };

  // Radix's own dismissals are turned into close actions, so focus is decided in one place.
  const contentProps: ContentProps = {
    onCloseAutoFocus: (event) => {
      event.preventDefault();
      restoringFocus.current = true;
      refocus.current?.focus();
      restoringFocus.current = false;
      refocus.current = null;
    },
    onEscapeKeyDown: (event) => { event.preventDefault(); close("escape"); },
    onFocusOutside: (event) => { event.preventDefault(); if (!isOn(trigger.current, event.target)) close("focus-outside"); },
    onKeyDownCapture: tabOut,
    onOpenAutoFocus: (event) => {
      event.preventDefault();
      if (!openedByHover.current) focusInside?.();
    },
    onPointerDownOutside: (event) => { event.preventDefault(); if (!isOn(trigger.current, event.target)) close("press-outside"); },
    onPointerEnter: enter,
    onPointerLeave: leave,
  };

  return { open, trigger, content, openedByHover, restoringFocus, show, scheduleOpen, cancelTimers, cancelPendingOpen, move, out, contentProps };
}

/** The element the page passed for hover boxes to open in. */
export function usePopoverContainer(): HTMLElement | undefined {
  return useContext(PopoverContainerContext);
}
