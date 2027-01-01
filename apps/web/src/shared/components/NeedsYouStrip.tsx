import { useRef, useState } from "react";

import {
  formatAsOf,
  formatQuietAgeOrBlank,
  needsYouFeedCaveats,
  needsYouSummary,
} from "../chromeFormat.ts";
import { inputUnknownShortReason } from "../fleet/inputUnknownCopy.ts";
import { dismissableRowOf, inputUnknownDismissalStore } from "../fleet/inputUnknownDismissals.ts";
import type { FleetTransport, MachineFeed, NeedsYouItem } from "../fleet/model.js";
import { useStripPresence } from "./NeedsYouStripPresence.ts";
import "./NeedsYouStrip.css";
import {
  stripMotionDurationMs,
  useFocusAnchor,
  useFocusedControlStaysPut,
  usePrefersReducedMotion,
  useStripMotion,
} from "./NeedsYouStripMotion.ts";

export interface NeedsYouStripProps {
  items: readonly NeedsYouItem[];
  feeds: readonly MachineFeed[];
  transport?: FleetTransport | undefined;
  replaying?: boolean | undefined;
  selectedSessionId?: string | null;
  onSelect?: (sessionId: string) => void;
  /** Hides an input-unknown item until its reading changes; defaults to this browser's stored dismissals. */
  onDismiss?: (item: NeedsYouItem) => void;
  /** Overrides the operator's motion setting; stories use it to show the reduced form. */
  reducedMotion?: boolean;
}

function itemActivity(item: NeedsYouItem, quiet: boolean): string {
  if (item.stale && !quiet) {
    return formatAsOf(item.asOf);
  }
  return formatQuietAgeOrBlank(item.ageSeconds);
}

function dismissInBrowser(item: NeedsYouItem): void {
  inputUnknownDismissalStore.dismiss(dismissableRowOf(item));
}

export function NeedsYouStrip({
  items,
  feeds,
  transport,
  replaying = false,
  selectedSessionId = null,
  onSelect,
  onDismiss = dismissInBrowser,
  reducedMotion: reducedMotionOverride,
}: NeedsYouStripProps): React.JSX.Element {
  const motionElement = useRef<HTMLDivElement | null>(null);
  const [heldContent, setHeldContent] = useState({ items, feeds });
  const retaining = transport !== undefined && (transport.state !== "live" || replaying);
  const recoveryQuiet = useRef(false);
  if (transport?.state !== "live") recoveryQuiet.current = transport?.noticeDelay === "waiting";
  else if (!replaying) recoveryQuiet.current = false;
  const heldItems = retaining ? heldContent.items.map((item) => ({ ...item, stale: true, asOf: transport?.since ?? null })) : items;
  const wanted = heldItems.length > 0 || needsYouFeedCaveats(feeds).length > 0;
  const visible = useStripPresence(wanted);
  const prefersReducedMotion = usePrefersReducedMotion();
  const reducedMotion = reducedMotionOverride ?? prefersReducedMotion;
  const focusAnchor = useFocusAnchor(motionElement);
  const motion = useStripMotion(visible, reducedMotion, motionElement, focusAnchor.record);
  useFocusedControlStaysPut(focusAnchor, motionElement, motion.rendered && motion.expanded);

  // While leaving, the strip keeps its last content rather than going blank.
  if (!retaining && wanted && (heldContent.items !== items || heldContent.feeds !== feeds)) {
    setHeldContent({ items, feeds });
  }
  const shown = wanted ? { items: heldItems, feeds } : heldContent;
  const summary = visible ? needsYouSummary(shown.items, shown.feeds) : needsYouSummary([], []);

  // The live region stays mounted while the strip comes and goes, so arriving items are announced.
  return (
    <>
      <p aria-atomic="true" className="sr-only" data-needs-you-announcer="" role="status">
        {summary}
      </p>
      {!motion.rendered ? null : (
        <div
          className={[
            "grid transition-[grid-template-rows,opacity] ease-out motion-reduce:transition-none",
            motion.state === "open" ? "" : "overflow-hidden",
          ].join(" ")}
          data-needs-you-motion={motion.state}
          ref={motionElement}
          style={{
            gridTemplateRows: motion.expanded ? "1fr" : "0fr",
            opacity: motion.expanded ? 1 : 0,
            transitionDuration: `${String(stripMotionDurationMs)}ms`,
          }}
          onTransitionEnd={motion.onTransitionEnd}
        >
          <div className={motion.state === "open" ? "min-w-0" : "min-h-0 min-w-0 overflow-hidden"}>
            <StripContent
              items={shown.items}
              selectedSessionId={selectedSessionId}
              summary={needsYouSummary(shown.items, shown.feeds)}
              onDismiss={onDismiss}
              onSelect={onSelect}
              quiet={retaining && recoveryQuiet.current}
            />
          </div>
        </div>
      )}
    </>
  );
}

interface StripContentProps {
  readonly items: readonly NeedsYouItem[];
  readonly selectedSessionId: string | null;
  readonly summary: string;
  readonly onSelect: ((sessionId: string) => void) | undefined;
  readonly onDismiss: (item: NeedsYouItem) => void;
  readonly quiet: boolean;
}

function itemKindText(item: NeedsYouItem): string {
  return item.kind === "unknown" ? `input unknown: ${inputUnknownShortReason(item.inputUnknownReason)}` : item.kind;
}

function DismissButton({ item, className, onDismiss }: {
  readonly item: NeedsYouItem;
  readonly className: string;
  readonly onDismiss: (item: NeedsYouItem) => void;
}): React.JSX.Element | null {
  return item.kind === "unknown" ? (
    <button
      aria-label={`Dismiss input unknown for ${item.agentName}`}
      className={className}
      data-dismiss-input-unknown=""
      title="Hide until its state changes"
      type="button"
      onClick={() => onDismiss(item)}
    >
      Dismiss
    </button>
  ) : null;
}

function StripContent({ items, selectedSessionId, summary, onSelect, onDismiss, quiet }: StripContentProps): React.JSX.Element {
  return items.length === 0 ? (
    <section
      aria-label="Needs you"
      className="flex items-center border-b border-border px-4 py-1"
    >
      <p className="m-0 text-step--1 text-ink-2">{summary}</p>
    </section>
  ) : <StripLines items={items} selectedSessionId={selectedSessionId} onSelect={onSelect} onDismiss={onDismiss} quiet={quiet} />;
}

/** One tinted line per waiting agent, each a 44 px target that opens it: kind word, name, age and chevron. */
function StripLines({
  items,
  selectedSessionId,
  onSelect,
  onDismiss,
  quiet,
}: Omit<StripContentProps, "summary">): React.JSX.Element {
  return (
    <section aria-label="Needs you" className="needs-you-strip">
      <span className="needs-you-strip__eyebrow">needs you ({items.length})</span>
      <div className="needs-you-strip__items">
        {items.map((item) => {
          const selected = item.sessionId === selectedSessionId;
          return (
            <div key={item.id} className="needs-you-strip__entry">
              <button
                aria-pressed={selected}
                className="needs-you-strip__item"
                data-kind={item.kind}
                data-selected={selected}
                data-stale={item.stale}
                type="button"
                onClick={() => onSelect?.(item.sessionId)}
              >
                <span className="needs-you-strip__kind">{itemKindText(item)}</span>
                <span className="needs-you-strip__name">{item.agentName}</span>
                <span className={item.stale && !quiet ? "needs-you-strip__age needs-you-strip__age--stale" : "needs-you-strip__age"}>
                  {itemActivity(item, quiet)}
                </span>
                <svg className="needs-you-strip__chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="m9 6 6 6-6 6" />
                </svg>
              </button>
              <DismissButton item={item} className="needs-you-strip__dismiss" onDismiss={onDismiss} />
            </div>
          );
        })}
      </div>
    </section>
  );
}
