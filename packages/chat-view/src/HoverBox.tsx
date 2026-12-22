import { CircleAlert, CircleDot, Info, RefreshCw, TriangleAlert, type LucideIcon } from "lucide-react";

/** What a kind of reference supplies to both boxes. */
export interface HoverKind {
  readonly noun: string;
  readonly Icon: LucideIcon;
  /** The detailed box's height, fixed so it does not move when the facts arrive. */
  readonly detailedHeight: string;
}

export interface HoverFacts {
  readonly title: string;
  readonly status: string;
  /** The detailed box's labelled rows. */
  readonly rows: readonly (readonly [label: string, value: string])[];
  /** The compact box's one line of other facts. */
  readonly line: string;
  /** How long ago the facts were read, such as "20 sec". */
  readonly age: string;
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

const ICON = "size-[14px] shrink-0";
const SMALL_ICON = "size-3 shrink-0";

function Bar({ className }: { className: string }): React.JSX.Element {
  return <span aria-hidden="true" className={`block rounded-[1px] ${className}`} data-hover-bar />;
}

/** The box a mouse or keyboard opens. */
export function DetailedHoverBox({ kind, reference, view }: HoverBoxProps): React.JSX.Element {
  const facts = "facts" in view ? view.facts : undefined;
  return (
    <article className={`flex w-[min(348px,calc(100vw-16px))] flex-col rounded-[var(--radius)] border border-border bg-surface text-left text-ink shadow-md ${kind.detailedHeight}`} data-hover-box="detailed" data-hover-state={view.state}>
      <div className="flex min-h-10 items-center gap-2 border-b border-border px-3.5">
        <kind.Icon aria-hidden="true" className="size-[15px] shrink-0 text-ink-2" />
        <span className="min-w-0 truncate font-mono text-step--1">{reference}</span>
        {facts === undefined ? null : <span className="ml-auto shrink-0 rounded-[var(--radius)] border border-border px-1.5 py-px text-step--1 font-medium text-ink-2">{facts.status}</span>}
      </div>
      {facts === undefined ? (
        <div className="flex min-h-0 flex-1 flex-col gap-1.5 px-3.5 py-3" role="status">
          <p className="m-0 flex items-center gap-2 text-step-1 font-medium">
            {view.state === "offline" ? <TriangleAlert aria-hidden="true" className="size-4 shrink-0 text-caution" /> : <Info aria-hidden="true" className="size-4 shrink-0 text-ink-2" />}
            {"notice" in view ? view.notice : null}
          </p>
          {view.state === "loading" ? <><Bar className="h-2 w-[72%] bg-bg-sunk" /><Bar className="h-2 w-[46%] bg-bg-sunk" /></> : null}
        </div>
      ) : (
        <>
          <div className={`flex min-h-0 flex-1 flex-col gap-1.5 overflow-hidden px-3.5 py-3 ${view.state === "stale" ? "text-ink-2" : ""}`}>
            <p className="m-0 line-clamp-3 text-step-1 font-semibold leading-[1.33]">{facts.title}</p>
            <dl className="m-0 mt-auto grid grid-cols-[max-content_1fr] gap-x-3.5 gap-y-[3px] text-step--1">
              {facts.rows.map(([label, value]) => (
                <div className="contents" key={label}>
                  <dt className="text-ink-2">{label}</dt>
                  <dd className="m-0 min-w-0 truncate font-medium">{value}</dd>
                </div>
              ))}
            </dl>
          </div>
          <div className={`flex min-h-[31px] items-center gap-1.5 rounded-b-[var(--radius)] border-t border-border px-3.5 text-step--1 ${view.state === "stale" ? "bg-caution/5 font-semibold text-caution" : "bg-bg-sunk/40 text-ink-2"}`} data-hover-age>
            {view.state === "stale" ? <TriangleAlert aria-hidden="true" className={SMALL_ICON} /> : <RefreshCw aria-hidden="true" className={SMALL_ICON} />}
            <span>{view.state === "stale" ? "Refresh failed" : "Last checked"}</span>
            <span className="ml-auto font-mono tabular-nums">{facts.age} {view.state === "stale" ? "old" : "ago"}</span>
          </div>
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
      <span className="flex items-center gap-1.5 text-step-0 font-semibold leading-[18px]" role="status">
        {view.state === "offline" ? <CircleAlert aria-hidden="true" className={`${ICON} text-caution`} /> : <Info aria-hidden="true" className={`${ICON} text-ink-2`} />}
        {view.notice}
      </span>
    );
  }
  const stale = view.state === "stale" ? "text-ink-2" : "";
  return (
    <>
      <span className={`line-clamp-2 text-step-0 leading-[18px] ${stale}`}>{view.facts.title}</span>
      <span className={`mt-1.5 flex items-center gap-1.5 text-step-0 font-semibold leading-[18px] ${stale}`}>
        <CircleDot aria-hidden="true" className={ICON} />
        <span className="min-w-0 truncate">{view.facts.status}</span>
      </span>
      <span className="mt-0.5 block truncate text-ink-2">{view.facts.line}</span>
    </>
  );
}

/** The box a tap opens; its bottom row is the link itself. */
export function CompactHoverBox({ kind, reference, view, href }: HoverBoxProps & { href: string }): React.JSX.Element {
  return (
    <div className="flex h-[max(142px,calc(142px*var(--ui-zoom,1)))] w-[min(320px,calc(100vw-16px))] flex-col rounded-[1px] border border-border bg-surface text-left text-step--1 leading-4 text-ink shadow-md" data-hover-box="compact" data-hover-state={view.state}>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden px-3 pt-2.5">
        <CompactBody view={view} />
      </div>
      <a className="mx-3 flex h-[44px] shrink-0 items-center gap-1.5 border-t border-border whitespace-nowrap text-ink-2 no-underline" data-hover-link href={href} rel="noopener noreferrer" target="_blank">
        <kind.Icon aria-hidden="true" className={SMALL_ICON} />
        <span className="min-w-0 truncate underline underline-offset-2">{reference}</span>
        {view.state === "fresh" ? <span className="ml-auto shrink-0 pl-2 tabular-nums" data-hover-age>Fetched {view.facts.age} ago</span> : null}
        {view.state === "stale" ? (
          <span className="ml-auto flex shrink-0 items-center gap-1 pl-2 font-semibold tabular-nums text-caution" data-hover-age>
            <TriangleAlert aria-hidden="true" className={SMALL_ICON} />
            {view.facts.age} old, refresh failed
          </span>
        ) : null}
        {view.state === "loading" ? <span className="ml-auto shrink-0 pl-2">{view.notice}</span> : null}
      </a>
    </div>
  );
}
