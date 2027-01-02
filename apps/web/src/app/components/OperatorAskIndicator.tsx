import { Link } from "@tanstack/react-router";
import { OPERATOR_ANSWERS_PATH, OPERATOR_ASKS_PATH } from "@cairn/contract";

import { useAskSession } from "../operator-asks.tsx";

const ROW_CLASS_NAME = "flex min-h-11 flex-wrap items-center gap-2 border-b border-border px-4 text-step-0 font-semibold";

interface OperatorAskIndicatorProps {
  /** True while the sidecar connection is still opening, so a cold load shows nothing rather than unknown. */
  readonly connecting: boolean;
  /** Keeps the row at the top of a scrolling rail, where the selected agent may be scrolled far below it. */
  readonly pinned?: boolean;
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
export function OperatorAskIndicator({ connecting, pinned = false }: OperatorAskIndicatorProps): React.JSX.Element | null {
  const session = useAskSession();
  const held = session.display !== undefined;
  const openAsks = session.display?.openAsks ?? session.openAsks;
  const unreadAnswers = session.display?.unreadAnswers ?? session.unreadAnswers ?? 0;
  const rowClassName = pinned ? `${ROW_CLASS_NAME} sticky top-0 z-10 bg-bg` : ROW_CLASS_NAME;
  const pinnedMark = pinned ? { "data-operator-asks-pinned": "", ref: clearPinnedRow } : {};
  if (openAsks === "unavailable") {
    if (connecting) return null;
    return <p className={`${rowClassName} m-0 text-ink-2`} data-operator-asks="unknown" role="status" {...pinnedMark}>Operator asks unknown</p>;
  }
  if (typeof openAsks !== "number" || openAsks + unreadAnswers === 0) {
    return null;
  }
  return (
    <p className={`${rowClassName} m-0`} data-operator-asks="waiting" role="status" {...pinnedMark}>
      <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-needs-human" />
      {openAsks > 0 && (held ? <span aria-disabled="true" className={LINK_CLASS_NAME}>{openAsks === 1 ? "1 ask waiting" : `${String(openAsks)} asks waiting`}</span>
        : <Link className={LINK_CLASS_NAME} to={OPERATOR_ASKS_PATH}>{openAsks === 1 ? "1 ask waiting" : `${String(openAsks)} asks waiting`}</Link>)}
      {openAsks > 0 && unreadAnswers > 0 && <span aria-hidden="true" className="text-ink-2">·</span>}
      {unreadAnswers > 0 && (held ? <span aria-disabled="true" className={LINK_CLASS_NAME}>{unreadAnswers === 1 ? "1 new answer" : `${String(unreadAnswers)} new answers`}</span>
        : <Link className={LINK_CLASS_NAME} to={OPERATOR_ANSWERS_PATH}>{unreadAnswers === 1 ? "1 new answer" : `${String(unreadAnswers)} new answers`}</Link>)}
    </p>
  );
}
