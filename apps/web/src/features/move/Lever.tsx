import { useRef, useState } from "react";

import { Button } from "../../shared/ui/button.tsx";

const END = 100;
const KEY_STEP = 10;

function describePull(pulled: number): string {
  if (pulled === 0) return "Not pulled";
  return pulled === END ? "Pulled, now confirm" : `${String(pulled)}% pulled`;
}

/**
 * Counts when the handle is dragged to the very end and let go there. A slider set by keyboard or screen reader needs
 * Enter or the button after it, so no single action is enough. Everything else springs back.
 */
export function Lever({ label, sending, onPulled }: Readonly<{ label: string; sending: boolean; onPulled: () => void }>): React.JSX.Element {
  const [pulled, setPulled] = useState(0);
  const [dragging, setDragging] = useState(false);
  const track = useRef<HTMLDivElement>(null);
  const drag = useRef<Readonly<{ pointerId: number; startX: number; travel: number }> | null>(null);

  const pulledAt = (clientX: number): number => {
    const { startX, travel } = drag.current!;
    return travel <= 0 ? 0 : Math.min(END, Math.max(0, ((clientX - startX) / travel) * END));
  };
  const letGo = (to: number): void => {
    drag.current = null;
    setDragging(false);
    setPulled(to);
  };
  const setToEnd = pulled === END && !dragging && !sending;

  return (
    <div
      className="grid gap-3"
      onKeyDown={(event) => { if (event.key === "Escape") letGo(0); }}
      onBlur={(event) => { if (!sending && !event.currentTarget.contains(event.relatedTarget)) letGo(0); }}
    >
      <div
        ref={track}
        className="relative h-20 select-none overflow-hidden rounded-xl border border-border-strong bg-bg-sunk has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-4 has-[:focus-visible]:outline-accent"
      >
        <input
          type="range" min={0} max={END} step={KEY_STEP} value={Math.round(pulled / KEY_STEP) * KEY_STEP} disabled={sending}
          aria-label={label} aria-valuetext={describePull(Math.round(pulled))}
          // Only the handle takes a finger or the mouse: a tap on a native slider moves it.
          className="pointer-events-none absolute inset-0 m-0 size-full opacity-0"
          onChange={(event) => { if (drag.current === null) setPulled(Number(event.currentTarget.value)); }}
          onKeyDown={(event) => { if (event.key === "Enter" && !event.repeat && setToEnd) onPulled(); }}
        />
        <span aria-hidden className="pointer-events-none absolute inset-y-0 right-3 left-24 grid place-items-center text-center text-step-1 font-semibold text-ink-2">
          {sending ? "Sending" : label}
        </span>
        <div aria-hidden className="pointer-events-none absolute inset-y-0 left-0 bg-needs-human" style={{ width: `calc((100% - 5rem) * ${String(pulled / END)} + 1rem)` }} />
        <div
          aria-hidden data-lever-handle=""
          className={`absolute inset-y-0 grid w-20 touch-pan-y place-items-center rounded-xl bg-needs-human text-step-3 text-surface ${dragging ? "cursor-grabbing" : "cursor-grab transition-[left] duration-200 motion-reduce:transition-none"}`}
          style={{ left: `calc((100% - 5rem) * ${String(pulled / END)})` }}
          onPointerDown={(event) => {
            if (sending || drag.current !== null || event.button !== 0 || track.current === null) return;
            event.preventDefault();
            event.currentTarget.setPointerCapture(event.pointerId);
            drag.current = { pointerId: event.pointerId, startX: event.clientX, travel: track.current.clientWidth - event.currentTarget.offsetWidth };
            setPulled(0);
            setDragging(true);
          }}
          onPointerMove={(event) => { if (drag.current?.pointerId === event.pointerId) setPulled(pulledAt(event.clientX)); }}
          onPointerUp={(event) => {
            if (drag.current?.pointerId !== event.pointerId) return;
            const complete = pulledAt(event.clientX) === END;
            letGo(complete ? END : 0);
            if (complete) onPulled();
          }}
          onLostPointerCapture={(event) => { if (drag.current?.pointerId === event.pointerId) letGo(0); }}
        >›</div>
      </div>
      {/* Taking the focus on a press would spring the slider back before the click arrives. */}
      {setToEnd ? <Button type="button" className="button-primary min-h-11" onMouseDown={(event) => event.preventDefault()} onClick={onPulled}>Confirm</Button> : null}
    </div>
  );
}
