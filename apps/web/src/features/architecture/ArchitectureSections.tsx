import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Diagram } from "../../shared/diagram/index.tsx";
import { ARCHITECTURE_PRESET, toNode } from "./architectureDiagram.ts";
import { sectionGaps, type DrawnSection } from "./levels.ts";
import type { ArchitectureModel } from "./model.ts";

type SectionsProps = {
  readonly model: ArchitectureModel;
  readonly sections: readonly DrawnSection[];
  readonly onOpen: (id: string) => void;
};

const boxCount = (section: DrawnSection) => section.own.length + section.standIns.length;
const countText = (section: DrawnSection) => `${boxCount(section)} boxes`;

function SectionCanvas({ model, section, onOpen }: { readonly model: ArchitectureModel; readonly section: DrawnSection; readonly onOpen: (id: string) => void }): React.JSX.Element {
  const nodes = useMemo(() => [
    ...section.own.map((box) => toNode(model, box, false)),
    ...section.standIns.map((box) => toNode(model, box, true)),
  ], [model, section]);
  return <Diagram nodes={nodes} edges={section.lines} preset={ARCHITECTURE_PRESET} label={`${section.name} diagram`} onOpen={onOpen} />;
}

/**
 * A level's groups stacked as sections on one scrolling canvas, with an index that jumps to each. Once a
 * section's diagram has laid out, the space above each section is set from where its cards ended up.
 */
export function ArchitectureSections({ model, sections, onOpen }: SectionsProps): React.JSX.Element {
  const scroller = useRef<HTMLDivElement>(null);
  const [current, setCurrent] = useState(0);
  const [gaps, setGaps] = useState<readonly number[]>([]);

  // The diagram zooms on a wheel turn; here the wheel scrolls the canvas, and a pinch (ctrl) still zooms.
  useEffect(() => {
    const canvas = scroller.current;
    if (canvas === null) return undefined;
    const keepScrolling = (event: WheelEvent) => { if (!event.ctrlKey) event.stopPropagation(); };
    canvas.addEventListener("wheel", keepScrolling, { capture: true, passive: true });
    return () => { canvas.removeEventListener("wheel", keepScrolling, { capture: true }); };
  }, []);

  // The diagram gives no signal when it has laid out or fitted, so any change under the canvas, or to the window, measures again.
  useEffect(() => {
    const canvas = scroller.current;
    if (canvas === null) return undefined;
    let frame = 0;
    const measure = () => {
      frame = 0;
      const measured = Array.from(canvas.querySelectorAll<HTMLElement>("[data-section]")).map((section) => {
        const top = section.getBoundingClientRect().top;
        const spans = Array.from(section.querySelectorAll(".react-flow__node")).map((card) => {
          const rect = card.getBoundingClientRect();
          return { top: rect.top - top, bottom: rect.bottom - top };
        });
        return { height: section.getBoundingClientRect().height, spans };
      });
      const next = sectionGaps(measured, window.innerHeight).map(Math.round);
      setGaps((previous) => (previous.length === next.length && previous.every((gap, position) => gap === next[position]) ? previous : next));
    };
    const schedule = () => { if (frame === 0) frame = requestAnimationFrame(measure); };
    const observer = new MutationObserver(schedule);
    observer.observe(canvas, { subtree: true, childList: true, attributes: true, attributeFilter: ["style"] });
    window.addEventListener("resize", schedule);
    schedule();
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", schedule);
      cancelAnimationFrame(frame);
    };
  }, [sections]);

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
      </nav>
      <div ref={scroller} role="region" aria-label="Architecture map" tabIndex={0} onScroll={track} className="min-w-0 overflow-y-auto [container-type:size]">
        {sections.map((section, index) => (
          <section key={section.name} data-section="" aria-labelledby={`section-${String(index)}`} style={{ marginTop: gaps[index] ?? 0 }}>
            <h2 id={`section-${String(index)}`} data-section-head="" className="m-0 flex h-8 items-center gap-2 text-step-0 font-semibold">
              {index + 1}. {section.name} <span className="font-normal text-ink-2">{countText(section)}</span>
            </h2>
            <div className="h-[calc(100cqh-2rem)] min-h-60">
              <SectionCanvas model={model} section={section} onOpen={onOpen} />
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}
