import type { ReactNode } from "react";

export type FeedTone = "ok" | "caution";

interface FeedIndicatorProps {
  readonly label: string;
  /** The state as a word or short clause, such as "connected" or "feed dropped". */
  readonly word: string;
  readonly tone: FeedTone;
  /** When set, the word reads "<word> since <since>". */
  readonly since?: string | null;
  /** Shown after the word and its time, such as a remedy. */
  readonly detail?: string | null;
  /** The tooltip on the word. */
  readonly title?: string | undefined;
  /** The inner-screen style: a dot before the label, a heavier label and a monospace word. */
  readonly dotted?: boolean;
  /** Tags between the label and the word. */
  readonly children?: ReactNode;
}

/** One footer feed entry: dot, label, tags and the state word. The caller supplies the row element. */
export function FeedIndicator({ label, word, tone, since = null, detail = null, title, dotted = false, children }: FeedIndicatorProps): React.JSX.Element {
  return (
    <>
      {dotted ? (
        <span
          aria-hidden="true"
          className={tone === "ok"
            ? "inline-block size-2 shrink-0 rounded-full bg-ok"
            : "inline-block size-2 shrink-0 rounded-full border-[1.5px] border-caution"}
        />
      ) : null}
      <span className={dotted ? "min-w-0 wrap-anywhere font-semibold text-ink" : "min-w-0 wrap-anywhere font-medium text-ink"}>{label}</span>
      {children}
      <span className={`${tone === "ok" ? "text-ok" : "text-caution"}${dotted ? " font-mono" : ""}`} title={title}>
        {word}
        {since === null ? "" : ` since ${since}`}
        {detail === null ? "" : ` · ${detail}`}
      </span>
    </>
  );
}
