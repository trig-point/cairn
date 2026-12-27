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
  /** The slider itself was set to the end, not the handle dragged there. */
  const [toConfirm, setToConfirm] = useState(false);
  const track = useRef<HTMLDivElement>(null);
  const drag = useRef<Readonly<{ pointerId: number; startX: number; travel: number }> | null>(null);

  const pulledAt = (clientX: number): number => {
    const { startX, travel } = drag.current!;
    return travel <= 0 ? 0 : Math.min(END, Math.max(0, ((clientX - startX) / travel) * END));
  };
  /** A hand drifts a little on a long pull; more than the lever's own height away is no longer on it. */
  const isNearTrack = (clientY: number): boolean => {
    const { top, bottom, height } = track.current!.getBoundingClientRect();
    return clientY >= top - height && clientY <= bottom + height;
  };
  const letGo = (to: number): void => {
    drag.current = null;
    setDragging(false);
    setToConfirm(false);
    setPulled(to);
  };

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
          onChange={(event) => {
            if (drag.current !== null) return;
            const value = Number(event.currentTarget.value);
            setPulled(value);
            setToConfirm(value === END);
          }}
          onKeyDown={(event) => { if (event.key === "Enter" && !event.repeat && toConfirm && !sending) onPulled(); }}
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
            if (sending || !event.isPrimary || event.button !== 0 || track.current === null) return;
            event.preventDefault();
            event.currentTarget.setPointerCapture(event.pointerId);
            letGo(0);
            drag.current = { pointerId: event.pointerId, startX: event.clientX, travel: track.current.clientWidth - event.currentTarget.offsetWidth };
            setDragging(true);
          }}
          onPointerMove={(event) => { if (drag.current?.pointerId === event.pointerId) setPulled(pulledAt(event.clientX)); }}
          onPointerUp={(event) => {
            if (drag.current?.pointerId !== event.pointerId) return;
            const complete = pulledAt(event.clientX) === END && isNearTrack(event.clientY);
            letGo(complete ? END : 0);
            if (complete) onPulled();
          }}
          onLostPointerCapture={(event) => { if (drag.current?.pointerId === event.pointerId) letGo(0); }}
        >›</div>
      </div>
      {/* It stays while the yes is sent, so that a second tap doesn't land on what is below it. */}
      {!toConfirm ? null : (
        <Button
          type="button" className="min-h-11" disabled={sending} onClick={onPulled}
          // Taking the focus on a press would spring the slider back before the click arrives.
          onMouseDown={(event) => event.preventDefault()}
          onKeyDown={(event) => { if (event.key === "Enter" && event.repeat) event.preventDefault(); }}
        >Confirm</Button>
      )}
    </div>
  );
}
