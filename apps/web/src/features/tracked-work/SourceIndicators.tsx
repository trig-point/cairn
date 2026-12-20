import type { PageSource, SourceStatuses } from "@cairn/contract/tracked-work-page";

import { FeedIndicator } from "../../shared/components/FeedIndicator.tsx";
import { useLayoutRange } from "../../shared/layoutRange.ts";
import { sourceView } from "./sourceText.ts";

const SOURCES: readonly (readonly [PageSource, string])[] = [["linear", "Linear"], ["github", "GitHub"]];

/** The page's footer: one indicator per source, in the fleet footer's style. Null (no reply yet) reads as not read yet. */
export function SourceIndicators({ sources }: { readonly sources: SourceStatuses | null }): React.JSX.Element {
  const inner = useLayoutRange() === "inner";
  return (
    <section
      aria-label="Sources"
      className={inner
        ? "flex min-h-12 min-w-0 flex-wrap items-center gap-x-5 gap-y-1 border-t border-border px-5 py-2 text-step--1"
        : "flex min-w-0 flex-wrap items-baseline gap-x-5 gap-y-1 border-t border-border px-5 py-2"}
    >
      {SOURCES.map(([source, label]) => (
        <div
          key={source}
          className={inner ? "flex min-w-0 flex-wrap items-center gap-1.5" : "flex min-w-0 flex-wrap items-baseline gap-2"}
          data-source={source}
        >
          <FeedIndicator label={label} {...sourceView(sources?.[source] ?? null)} dotted={inner} />
        </div>
      ))}
    </section>
  );
}
