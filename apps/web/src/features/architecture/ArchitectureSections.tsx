import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Diagram } from "../../shared/diagram/index.tsx";
import { toNode, useArchitecturePreset } from "./architectureDiagram.ts";
import { sectionGaps, type CardSpan, type DrawnSection } from "./levels.ts";
import type { ArchitectureModel } from "@cairn/contract/architecture";
import type { RepositoryLayout } from "@cairn/contract";

type SectionsProps = {
  readonly model: ArchitectureModel;
  readonly sections: readonly DrawnSection[];
  readonly layout: RepositoryLayout;
  readonly onSelect: (id: string) => void;
  readonly onViewParts: (id: string) => void;
};

const boxCount = (section: DrawnSection) => section.own.length + section.standIns.length;
const UNFITTED_VIEW = /^translate\(0(px)?,\s*0(px)?\)\s*scale\(1\)$/u;

/** Where the cards of a measured section sat, and the fit mark (data-fit) they were taken under. */
type Fitted = { readonly mark: string; readonly spans: readonly CardSpan[] };

const paneSize = (pane: HTMLElement) => `${String(pane.clientWidth)}x${String(pane.clientHeight)}`;
/** A fit mark is "<fit number> <width>x<height>"; the number differs for every fit, even at the same size. */
const markedSize = (mark: string | undefined) => mark?.split(" ").at(-1);

/**
 * Where the cards sit in their section once the diagram has laid out for this card size and fitted them to its
 * current pane size, or undefined before that. A pan or zoom by the person leaves the fit mark alone.
 */
function fittedSpans(section: HTMLElement, drawn: DrawnSection | undefined, cardWidth: number): Fitted | undefined {
  const pane = section.querySelector<HTMLElement>(".diagram");
  const cards = Array.from(section.querySelectorAll<HTMLElement>(".react-flow__node"));
  const view = section.querySelector<HTMLElement>(".react-flow__viewport");
  if (pane === null || drawn === undefined || view === null || UNFITTED_VIEW.test(view.style.transform) || cards.length !== boxCount(drawn)) return undefined;
  const mark = pane.dataset.fit;
  if (mark === undefined || markedSize(mark) !== paneSize(pane) || cards.some((card) => card.style.width !== `${String(cardWidth)}px`)) return undefined;
  const top = section.getBoundingClientRect().top;
  return { mark, spans: cards.map((card) => {
    const rect = card.getBoundingClientRect();
    return { top: rect.top - top, bottom: rect.bottom - top };
  }) };
}

/** What the last measurement settled on, committed in one render with the gaps it set. */
type Placement = {
  readonly gaps: readonly number[];
  /** Every section has been fitted and measured, and its gap is applied. */
  readonly ready: boolean;
};

const countText = (section: DrawnSection) => `${boxCount(section)} boxes`;

function SectionCanvas({ model, section, preset, onSelect, onViewParts }: Pick<SectionsProps, "model" | "onSelect" | "onViewParts"> & { readonly section: DrawnSection; readonly preset: ReturnType<typeof useArchitecturePreset> }): React.JSX.Element {
  const nodes = useMemo(() => [
    ...section.own.map((box) => toNode(model, box, false)),
    ...section.standIns.map((box) => toNode(model, box, true)),
  ], [model, section]);
  return <Diagram nodes={nodes} edges={section.lines} preset={preset} refit label={`${section.name} diagram`} onOpen={onSelect} onAction={onViewParts} />;
}

/**
 * A level's groups stacked as sections on one scrolling canvas, with an index that jumps to each. Once a
 * section's diagram has laid out, the space above each section is set from where its cards ended up.
 */
export function ArchitectureSections({ model, sections, layout, onSelect, onViewParts }: SectionsProps): React.JSX.Element {
  const scroller = useRef<HTMLDivElement>(null);
  const preset = useArchitecturePreset(layout);
  const lastSpans = useRef<(readonly CardSpan[] | undefined)[]>([]);
  const [current, setCurrent] = useState(0);
  const [placed, setPlaced] = useState<Placement>({ gaps: [], ready: false });

  // The diagram zooms on a wheel turn; here the wheel scrolls the canvas, and a pinch (ctrl) still zooms.
  useEffect(() => {
    const canvas = scroller.current;
    if (canvas === null) return undefined;
    const keepScrolling = (event: WheelEvent) => { if (!event.ctrlKey) event.stopPropagation(); };
    canvas.addEventListener("wheel", keepScrolling, { capture: true, passive: true });
    return () => { canvas.removeEventListener("wheel", keepScrolling, { capture: true }); };
  }, []);

  // Each fit is marked on its diagram (data-fit), so a change under the canvas looks for sections whose mark changed. A
  // section is measured once per fit: a pan or zoom by the person moves its cards on screen but must not move the sections.
  useEffect(() => {
    const canvas = scroller.current;
    if (canvas === null) return undefined;
    const fitted: (Fitted | undefined)[] = [];
    let frame = 0;
    const measure = () => {
      frame = 0;
      const elements = Array.from(canvas.querySelectorAll<HTMLElement>("[data-section]"));
      const measured = elements.map((section, position) => {
        const pane = section.querySelector<HTMLElement>(".diagram");
        // A section is measured again once its diagram has fitted again, after the pane changed size or the cards did.
        if (pane === null || fitted[position]?.mark !== pane.dataset.fit || markedSize(fitted[position]?.mark) !== paneSize(pane)) fitted[position] = undefined;
        fitted[position] ??= fittedSpans(section, sections[position], preset.nodeWidth);
        // Until a section's new fit is measured, its last positions keep the gaps from collapsing to nothing.
        lastSpans.current[position] = fitted[position]?.spans ?? lastSpans.current[position];
        return { height: section.getBoundingClientRect().height, spans: lastSpans.current[position] ?? [] };
      });
      const next: Placement = {
        gaps: sectionGaps(measured, canvas.clientHeight).map(Math.round),
        ready: elements.length === sections.length && elements.every((_section, position) => fitted[position] !== undefined),
      };
      const unchanged = (previous: Placement) => previous.ready === next.ready
        && previous.gaps.length === next.gaps.length && previous.gaps.every((gap, position) => gap === next.gaps[position]);
      setPlaced((previous) => (unchanged(previous) ? previous : next));
    };
    const schedule = () => { if (frame === 0) frame = requestAnimationFrame(measure); };
    const observer = new MutationObserver(schedule);
    observer.observe(canvas, { subtree: true, childList: true, attributes: true, attributeFilter: ["style", "data-fit"] });
    window.addEventListener("resize", schedule);
    schedule();
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", schedule);
      cancelAnimationFrame(frame);
    };
  }, [sections, preset]);

  const headings = useCallback((): HTMLElement[] => Array.from(scroller.current?.querySelectorAll<HTMLElement>("[data-section-head]") ?? []), []);
  const track = useCallback(() => {
    const top = scroller.current?.getBoundingClientRect().top ?? 0;
    const sectionEnds = Array.from(scroller.current?.querySelectorAll<HTMLElement>("[data-section]") ?? []).map((section) => section.getBoundingClientRect().bottom);
    setCurrent(Math.max(0, sectionEnds.findIndex((bottom) => bottom > top + 1)));
  }, []);
  const jump = (index: number) => {
    const canvas = scroller.current;
    const heading = headings()[index];
    if (canvas === null || heading === undefined) return;
    canvas.scrollTo({ top: canvas.scrollTop + heading.getBoundingClientRect().top - canvas.getBoundingClientRect().top });
  };

  return (
    <div className="grid h-full min-h-80 grid-rows-[auto_minmax(0,1fr)] gap-2">
      <nav aria-label="Sections">
        <ol className="m-0 flex list-none flex-wrap gap-2 p-0">
          {sections.map((section, index) => (
            <li key={section.name}>
              <button type="button" aria-current={index === current ? "location" : undefined} onClick={() => { jump(index); }}>
                {index + 1}. {section.name} <span className="text-ink-2">{countText(section)}</span>
              </button>
            </li>
          ))}
        </ol>
        {sections.some((section) => section.standIns.length > 0) ? <p className="m-0 pt-2 text-ink-2">Dimmed boxes belong to other groups.</p> : null}
      </nav>
      <div ref={scroller} role="region" aria-label="Architecture map" tabIndex={0} data-sections-ready={placed.ready} onScroll={track} className="min-w-0 overflow-y-auto [container-type:size]">
        {sections.map((section, index) => (
          <section key={section.name} data-section="" aria-labelledby={`section-${String(index)}`} style={{ marginTop: placed.gaps[index] ?? 0 }}>
            <h2 id={`section-${String(index)}`} data-section-head="" className="m-0 flex h-8 items-center gap-2 text-step-0 font-semibold">
              {index + 1}. {section.name} <span className="font-normal text-ink-2">{countText(section)}</span>
            </h2>
            <div className="h-[calc(100cqh-2rem)] min-h-60">
              {/* A new layout needs a new diagram: a fit requested when only positions change never finishes. */}
              <SectionCanvas key={layout} model={model} section={section} preset={preset} onSelect={onSelect} onViewParts={onViewParts} />
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}
