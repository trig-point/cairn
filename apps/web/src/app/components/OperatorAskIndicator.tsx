import { Link } from "@tanstack/react-router";
import { useEffect, useRef } from "react";
import { OPERATOR_ANSWERS_PATH, OPERATOR_ASKS_PATH } from "@cairn/contract";
import type { FleetTransport } from "../../shared/fleet/model.ts";

import { useAskSession } from "../operator-asks.tsx";

const ROW_CLASS_NAME = "flex min-h-11 flex-wrap items-center gap-2 border-b border-border px-4 text-step-0 font-semibold";

interface OperatorAskIndicatorProps {
  /** True while the sidecar connection is still opening, so a cold load shows nothing rather than unknown. */
  readonly connecting: boolean;
  /** Keeps the row at the top of a scrolling rail, where the selected agent may be scrolled far below it. */
  readonly pinned?: boolean;
  readonly transport?: FleetTransport | undefined;
}

const LINK_CLASS_NAME = "inline-flex items-center text-needs-human underline underline-offset-4";

/** Sets the rail's top scroll clearance to the pinned row's height, which grows when the row wraps or the interface zooms. */
function clearPinnedRow(row: HTMLParagraphElement): () => void {
  const scroller = row.closest<HTMLElement>("[data-rail-scroller]");
  if (scroller === null || typeof ResizeObserver === "undefined") return () => undefined;
  const observer = new ResizeObserver(() => { scroller.style.scrollPaddingTop = `${String(row.offsetHeight)}px`; });
  observer.observe(row);
  return () => { observer.disconnect(); scroller.style.scrollPaddingTop = ""; };
}

/** Open operator asks and unread answers where the operator watches agents. A confirmed zero and a first read still loading show nothing. */
export function OperatorAskIndicator({ connecting, pinned = false, transport }: OperatorAskIndicatorProps): React.JSX.Element | null {
  const { openAsks: reading, unreadAnswers: answerReading = 0 } = useAskSession();
  const held = useRef<{ asks: number; answers: number } | null>(null);
  useEffect(() => {
    if (typeof reading === "number") held.current = { asks: reading, answers: answerReading };
  }, [reading, answerReading]);
  const rowClassName = pinned ? `${ROW_CLASS_NAME} sticky top-0 z-10 bg-bg` : ROW_CLASS_NAME;
  const pinnedMark = pinned ? { "data-operator-asks-pinned": "", ref: clearPinnedRow } : {};
  const recovering = reading === "loading" && held.current !== null;
  const dropped = (reading === "unavailable" && transport?.noticeDelay !== undefined) || recovering;
  const quiet = recovering || (dropped && transport?.noticeDelay === "waiting");
  const openAsks = dropped ? held.current?.asks : reading;
  const unreadAnswers = dropped ? held.current?.answers ?? 0 : answerReading;
  const unknown = dropped && !quiet ? <p className="pointer-events-none fixed end-2 top-24 z-20 m-0 bg-bg px-2 text-step--1 text-ink-2" data-operator-asks="unknown" role="status">Operator asks unknown</p> : null;
  if (openAsks === "unavailable") {
    if (connecting) return null;
    return <p className={`${rowClassName} m-0 text-ink-2`} data-operator-asks="unknown" role="status" {...pinnedMark}>Operator asks unknown</p>;
  }
  if (typeof openAsks !== "number" || openAsks + unreadAnswers === 0) return unknown;
  return (
    <>
    <p className={`${rowClassName} m-0 ${dropped && !quiet ? "invisible" : ""}`} data-operator-asks="waiting" data-stale={dropped || undefined}
      aria-hidden={dropped && !quiet ? true : undefined} inert={dropped && !quiet} role="status" {...pinnedMark}>
      <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-needs-human" />
      {openAsks > 0 && <Link className={LINK_CLASS_NAME} to={OPERATOR_ASKS_PATH}>
        {openAsks === 1 ? "1 ask waiting" : `${String(openAsks)} asks waiting`}
      </Link>}
      {openAsks > 0 && unreadAnswers > 0 && <span aria-hidden="true" className="text-ink-2">·</span>}
      {unreadAnswers > 0 && <Link className={LINK_CLASS_NAME} to={OPERATOR_ANSWERS_PATH}>
        {unreadAnswers === 1 ? "1 new answer" : `${String(unreadAnswers)} new answers`}
      </Link>}
    </p>
    {unknown}
    </>
  );
}
