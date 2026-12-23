import { CircleAlert, Info, RefreshCw, TriangleAlert, type LucideIcon } from "lucide-react";
import type { MouseEvent, ReactNode } from "react";

/** What a kind of reference supplies to both boxes. */
export interface HoverKind {
  /** Names the link's and the box's data attributes. */
  readonly slug: string;
  readonly noun: string;
  readonly Icon: LucideIcon;
}

/** A kind's facts, laid out for each box. */
export interface HoverContent {
  /** The state beside the detailed box's reference. */
  readonly badge?: string | undefined;
  readonly detailed: ReactNode;
  readonly compact: ReactNode;
}

export interface HoverFacts extends HoverContent {
  /** How long ago the facts were read, such as "20 sec"; absent for facts the page holds live. */
  readonly age?: string | undefined;
}

export type HoverView =
  | Readonly<{ state: "loading"; notice: string }>
  | Readonly<{ state: "refused" | "offline"; notice: string }>
  | Readonly<{ state: "fresh" | "stale"; facts: HoverFacts }>;

export interface HoverBoxProps {
  readonly kind: HoverKind;
  readonly reference: string;
  readonly view: HoverView;
}

/**
 * The invisible frame around a box. Its height fits the tallest box, so arriving facts never move the box to
 * the link's other side; the box itself stands against the link. The page's styles let clicks through the popover
 * library's wrapper around a `data-hover-frame`, which these classes cannot reach.
 */
export const HOVER_FRAME_CLASSES = "pointer-events-none flex min-h-[max(220px,calc(220px*var(--ui-zoom,1)))] flex-col items-center data-[side=top]:justify-end *:pointer-events-auto";

const ICON = "size-[14px] shrink-0";
const SMALL_ICON = "size-3 shrink-0";

function Bar({ className }: { className: string }): React.JSX.Element {
  return <span aria-hidden="true" className={`block rounded-[1px] ${className}`} data-hover-bar />;
}

/** A long repository is cut before the number after it, which is what tells the reference apart. */
function ReferenceText({ reference, className, tail }: { reference: string; className: string; tail: string }): React.JSX.Element {
  const at = reference.indexOf("#");
  if (at < 0) return <span className={`min-w-0 truncate ${className}`}>{reference}</span>;
  return (
    <>
      <span className={`min-w-0 truncate ${className}`}>{reference.slice(0, at)}</span>
      <span className={`shrink-0 ${tail} ${className}`}>{reference.slice(at)}</span>
    </>
  );
}

function AgeRow({ age, stale }: { age: string; stale: boolean }): React.JSX.Element {
  return (
    <div className={`flex min-h-[31px] items-center gap-1.5 rounded-b-[var(--radius)] border-t border-border px-3.5 text-step--1 ${stale ? "bg-caution/5 font-semibold text-caution" : "bg-bg-sunk/40 text-ink-2"}`} data-hover-age>
      {stale ? <TriangleAlert aria-hidden="true" className={SMALL_ICON} /> : <RefreshCw aria-hidden="true" className={SMALL_ICON} />}
      <span>{stale ? "Refresh failed" : "Last checked"}</span>
      <span className="ml-auto font-mono tabular-nums">{age} {stale ? "old" : "ago"}</span>
    </div>
  );
}

/** The box a mouse or keyboard opens. */
export function DetailedHoverBox({ kind, reference, view }: HoverBoxProps): React.JSX.Element {
  const facts = "facts" in view ? view.facts : undefined;
  return (
    <article className="flex w-[min(348px,calc(100vw-16px))] flex-col leading-[normal] rounded-[var(--radius)] border border-border bg-surface text-left text-ink shadow-md" data-hover-box="detailed" data-hover-state={view.state}>
      <div className="flex min-h-10 items-center gap-2 border-b border-border px-3.5">
        <kind.Icon aria-hidden="true" className="size-[15px] shrink-0 text-ink-2" />
        <ReferenceText className="font-mono text-step--1" reference={reference} tail="-ml-2" />
        {facts?.badge === undefined ? null : <span className="ml-auto shrink-0 rounded-[var(--radius)] border border-border px-1.5 py-px text-step--1 font-medium text-ink-2">{facts.badge}</span>}
      </div>
      {facts === undefined ? (
        <div className="flex flex-auto flex-col gap-1.5 px-3.5 py-3" role="status">
          <p className="m-0 flex items-center gap-2 text-step-1 font-medium">
            {view.state === "offline" ? <TriangleAlert aria-hidden="true" className="size-4 shrink-0 text-caution" /> : <Info aria-hidden="true" className="size-4 shrink-0 text-ink-2" />}
            {"notice" in view ? view.notice : null}
          </p>
          {view.state === "loading" ? <><Bar className="h-2 w-[72%] bg-bg-sunk" /><Bar className="h-2 w-[46%] bg-bg-sunk" /></> : null}
        </div>
      ) : (
        <>
          <div className={`flex flex-auto flex-col gap-1.5 px-3.5 py-3 ${view.state === "stale" ? "text-ink-2" : ""}`}>
            {facts.detailed}
          </div>
          {facts.age === undefined ? null : <AgeRow age={facts.age} stale={view.state === "stale"} />}
        </>
      )}
    </article>
  );
}

function CompactBody({ view }: { view: HoverView }): React.JSX.Element {
  if (view.state === "loading") {
    return (
      <>
        <Bar className="my-[5px] h-2 w-[96%] bg-border" />
        <Bar className="my-[5px] h-2 w-[58%] bg-border" />
        <Bar className="mt-2 h-3 w-[42%] bg-border" />
        <Bar className="mt-2 h-[7px] w-[66%] bg-border" />
      </>
    );
  }
  if ("notice" in view) {
    return (
      <span className="flex items-center gap-1.5 text-step-0 font-semibold" role="status">
        {view.state === "offline" ? <CircleAlert aria-hidden="true" className={`${ICON} text-caution`} /> : <Info aria-hidden="true" className={`${ICON} text-ink-2`} />}
        {view.notice}
      </span>
    );
  }
  return <div className={view.state === "stale" ? "contents text-ink-2" : "contents"}>{view.facts.compact}</div>;
}

/** The box a tap opens; its bottom row is the link itself. */
export function CompactHoverBox({ kind, reference, view, href, onOpen }: HoverBoxProps & { href: string; onOpen?: ((event: MouseEvent) => void) | undefined }): React.JSX.Element {
  return (
    <div className="flex w-[min(320px,calc(100vw-16px))] flex-col rounded-[1px] border border-border bg-surface text-left text-step--1 leading-[normal] text-ink shadow-md" data-hover-box="compact" data-hover-state={view.state}>
      <div className="flex flex-auto flex-col px-3 py-2.5">
        <CompactBody view={view} />
      </div>
      <a className="mx-3 flex min-h-[44px] shrink-0 flex-wrap content-center items-center gap-x-1.5 border-t border-border whitespace-nowrap text-ink-2 no-underline" data-hover-link href={href} onClick={onOpen} rel="noopener noreferrer" target={onOpen === undefined ? "_blank" : undefined}>
        <kind.Icon aria-hidden="true" className={SMALL_ICON} />
        <span className="flex min-w-0 flex-1 basis-[11ch] items-center gap-1.5">
          <ReferenceText className="py-0.5 underline underline-offset-2" reference={reference} tail="-ml-1.5" />
        </span>
        {view.state === "fresh" && view.facts.age !== undefined ? <span className="ml-auto min-w-0 whitespace-normal pl-2 text-right tabular-nums" data-hover-age>Fetched {view.facts.age} ago</span> : null}
        {view.state === "stale" ? (
          <span className="ml-auto flex min-w-0 items-center gap-1 whitespace-normal pl-2 text-right font-semibold tabular-nums text-caution" data-hover-age>
            <TriangleAlert aria-hidden="true" className={SMALL_ICON} />
            <span>{view.facts.age} old, refresh failed</span>
          </span>
        ) : null}
        {view.state === "loading" ? <span className="ml-auto shrink-0 pl-2">{view.notice}</span> : null}
      </a>
    </div>
  );
}
