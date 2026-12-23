/** How far, in px, each part can still move in the swipe's direction. */
export type SwipeRooms = Readonly<{ screen: number; box: number; history: number; page: number }>;

export type SwipeShares = SwipeRooms & Readonly<{ unspent: number }>;

const SWIPE_ORDER = ["screen", "history", "box", "page"] as const;

/**
 * Shares out a finger's travel, positive downwards, which is towards older output. History comes
 * before the held pane box, so the box stays on the line in use while the reader has history to read.
 */
export function shareSwipe(distance: number, rooms: SwipeRooms): SwipeShares {
  const shares = { screen: 0, history: 0, box: 0, page: 0, unspent: 0 };
  const sign = distance < 0 ? -1 : 1;
  let left = Math.abs(distance);
  for (const part of SWIPE_ORDER) {
    const taken = Math.min(left, Math.max(0, rooms[part]));
    shares[part] = sign * taken || 0;
    left -= taken;
  }
  shares.unspent = sign * left || 0;
  return shares;
}

/** The nearest element outside `inner` that scrolls up and down, whichever page it is on. */
function scrollingAncestor(inner: Element): Element | null {
  for (let element = inner.parentElement; element !== null; element = element.parentElement) {
    if (element.scrollHeight > element.clientHeight && /auto|scroll/u.test(getComputedStyle(element).overflowY)) {
      return element;
    }
  }
  return null;
}

/** A finger that rests this long before it moves is selecting or pasting. */
const LONG_PRESS_MS = 500;
/** Less travel than this is a tap. */
const SWIPE_SLOP_PX = 10;

/**
 * Owns every vertical swipe that begins in the terminal, so the browser's own scrolling never acts
 * on it too; sideways movement and pinch stay the browser's. It sends the program nothing.
 */
export function watchSwipeScroll(
  host: HTMLElement,
  history: Readonly<{ lines: () => { above: number; below: number }; rows: () => number; scroll: (lines: number) => void }>,
  onIntent: (lines: number) => void,
): () => void {
  let release = (): void => undefined;
  const begin = (start: TouchEvent): void => {
    release();
    const finger = start.touches[0];
    const target = start.target;
    if (start.touches.length !== 1 || finger === undefined || target === null) return;
    // xterm's own scrollbar is dragged, not swiped.
    if (target instanceof Element && target.closest(".scrollbar") !== null) return;
    let last = finger.clientY;
    let swiping = false;
    let partLine = 0;
    const move = (event: Event): void => {
      const touch = (event as TouchEvent).touches[0];
      if (touch === undefined || (event as TouchEvent).touches.length !== 1) {
        release();
        return;
      }
      if (!swiping) {
        const across = Math.abs(touch.clientX - finger.clientX);
        const along = Math.abs(touch.clientY - finger.clientY);
        if (Math.max(across, along) < SWIPE_SLOP_PX) return;
        if (across >= along || event.timeStamp - start.timeStamp > LONG_PRESS_MS) {
          release();
          return;
        }
        swiping = true;
      }
      event.preventDefault();
      const distance = touch.clientY - last;
      last = touch.clientY;
      const older = distance > 0;
      const room = (element: Element | null): number => element === null ? 0
        : older ? element.scrollTop : element.scrollHeight - element.clientHeight - element.scrollTop;
      const box = host.closest("[data-soft-keyboard] > *");
      const page = scrollingAncestor(box ?? host);
      const screenHeight = host.querySelector(".xterm-screen")?.getBoundingClientRect().height ?? 0;
      const rowHeight = screenHeight / history.rows();
      if (!(rowHeight > 0)) return;
      const { above, below } = history.lines();
      const shares = shareSwipe(distance, {
        screen: room(host), box: room(box), history: (older ? above : below) * rowHeight, page: room(page),
      });
      host.scrollTop -= shares.screen;
      if (box !== null) box.scrollTop -= shares.box;
      if (page !== null) page.scrollTop -= shares.page;
      // Asks for older rows once the screen is at its top; only what nothing else took scrolls them later.
      const asked = (shares.history + shares.unspent) / rowHeight;
      // Zero means a request for older rows, so a swipe towards live that moves no line reports nothing.
      if (distance !== shares.screen && (older || asked !== 0)) onIntent(asked);
      partLine += shares.history / rowHeight;
      const whole = Math.trunc(partLine);
      partLine -= whole;
      if (whole !== 0) history.scroll(-whole);
    };
    // No click follows a swipe, so it neither focuses the terminal nor opens the keyboard.
    const end = (event: Event): void => {
      if (swiping) event.preventDefault();
      release();
    };
    // On the touched element: a redraw can detach it from the terminal in mid-swipe.
    target.addEventListener("touchmove", move, { passive: false });
    target.addEventListener("touchend", end);
    target.addEventListener("touchcancel", end);
    release = () => {
      target.removeEventListener("touchmove", move);
      target.removeEventListener("touchend", end);
      target.removeEventListener("touchcancel", end);
    };
  };
  host.style.touchAction = "pan-x pinch-zoom";
  host.addEventListener("touchstart", begin, { passive: true });
  return () => {
    release();
    host.removeEventListener("touchstart", begin);
  };
}
