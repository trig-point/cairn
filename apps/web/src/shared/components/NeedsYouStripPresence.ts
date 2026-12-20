import { useEffect, useState } from "react";

/**
 * How long the needs-you strip waits before it enters, stays once entered, and waits before it
 * leaves. The show delay matches spin-delay's default, the minimum visible time matches React's
 * busy minimum, and the hide delay mirrors the show delay so a brief recovery is ignored too.
 */
export interface StripPresenceTiming {
  readonly showDelayMs: number;
  readonly minVisibleMs: number;
  readonly hideDelayMs: number;
}

const needsYouStripTiming: StripPresenceTiming = {
  showDelayMs: 500,
  minVisibleMs: 700,
  hideDelayMs: 500,
};

export type StripPresence =
  | { readonly phase: "hidden" }
  | { readonly phase: "pending-show"; readonly wantedSince: number }
  | { readonly phase: "shown"; readonly shownAt: number }
  | { readonly phase: "pending-hide"; readonly shownAt: number; readonly unwantedSince: number };

/** On first render the strip takes its place at once, since nothing below it has been laid out yet. */
export function initialStripPresence(wanted: boolean, now: number): StripPresence {
  return wanted ? { phase: "shown", shownAt: now } : { phase: "hidden" };
}

export function stripPresenceVisible(presence: StripPresence): boolean {
  return presence.phase === "shown" || presence.phase === "pending-hide";
}

/** When the presence next changes with no new input, or null when only new input can change it. */
export function stripPresenceDeadline(presence: StripPresence, timing: StripPresenceTiming): number | null {
  switch (presence.phase) {
    case "pending-show":
      return presence.wantedSince + timing.showDelayMs;
    case "pending-hide":
      return Math.max(presence.unwantedSince + timing.hideDelayMs, presence.shownAt + timing.minVisibleMs);
    default:
      return null;
  }
}

export function nextStripPresence(
  presence: StripPresence,
  wanted: boolean,
  now: number,
  timing: StripPresenceTiming,
): StripPresence {
  switch (presence.phase) {
    case "hidden":
      return wanted ? nextStripPresence({ phase: "pending-show", wantedSince: now }, wanted, now, timing) : presence;
    case "pending-show":
      if (!wanted) {
        return { phase: "hidden" };
      }
      return now >= presence.wantedSince + timing.showDelayMs ? { phase: "shown", shownAt: now } : presence;
    case "shown":
      return wanted
        ? presence
        : nextStripPresence({ phase: "pending-hide", shownAt: presence.shownAt, unwantedSince: now }, wanted, now, timing);
    case "pending-hide":
      if (wanted) {
        return { phase: "shown", shownAt: presence.shownAt };
      }
      return now >= (stripPresenceDeadline(presence, timing) ?? now) ? { phase: "hidden" } : presence;
  }
}

export interface PresenceClock {
  now(): number;
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

const browserPresenceClock: PresenceClock = {
  now: () => Date.now(),
  setTimeout: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

function samePresence(left: StripPresence, right: StripPresence): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** Whether the strip is visible: the wanted flag held back by the show, minimum and hide times. */
export function useStripPresence(
  wanted: boolean,
  timing: StripPresenceTiming = needsYouStripTiming,
  clock: PresenceClock = browserPresenceClock,
): boolean {
  const [presence, setPresence] = useState(() => initialStripPresence(wanted, clock.now()));

  useEffect(() => {
    const advanced = nextStripPresence(presence, wanted, clock.now(), timing);
    if (!samePresence(advanced, presence)) {
      setPresence(advanced);
      return undefined;
    }
    const deadline = stripPresenceDeadline(presence, timing);
    if (deadline === null) {
      return undefined;
    }
    const handle = clock.setTimeout(() => {
      setPresence((current) => nextStripPresence(current, wanted, clock.now(), timing));
    }, Math.max(0, deadline - clock.now()));
    return () => {
      clock.clearTimeout(handle);
    };
  }, [clock, presence, timing, wanted]);

  return stripPresenceVisible(presence);
}
