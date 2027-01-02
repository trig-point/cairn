import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { browserChatClock, useChatTranscriptTransport, type ChatTranscriptTransport } from "../../chat/index.ts";
import type { MachineFeed } from "../../../shared/fleet/model.ts";
import {
  LastOutputStore,
  OUTPUT_UNAVAILABLE_TEXT,
  lastOutputRefreshKey,
  lastOutputTarget,
  type LastOutputReading,
  type LastOutputRow,
  type PageVisibility,
} from "../lastOutput.ts";

const documentVisibility: PageVisibility = {
  hidden: () => typeof document !== "undefined" && document.hidden,
  subscribe: (listener) => {
    if (typeof document === "undefined") {
      return () => undefined;
    }
    document.addEventListener("visibilitychange", listener);
    return () => document.removeEventListener("visibilitychange", listener);
  },
};

// One store per page connection, so a line read on one page is still there after navigating.
const storesByTransport = new WeakMap<ChatTranscriptTransport, LastOutputStore>();

function useLastOutputStore(): LastOutputStore {
  const transport = useChatTranscriptTransport();
  let store = storesByTransport.get(transport);
  if (store === undefined) {
    store = new LastOutputStore({ transport, clock: browserChatClock, visibility: documentVisibility });
    storesByTransport.set(transport, store);
  }
  return store;
}

/** Whether the element's row is inside the viewport and every scrolling box around it. */
function useOnScreen(anchor: React.RefObject<HTMLElement | null>): boolean {
  const [onScreen, setOnScreen] = useState(false);
  useEffect(() => {
    const row = anchor.current?.parentElement ?? null;
    if (row === null || typeof IntersectionObserver === "undefined") {
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      const latest = entries.at(-1);
      if (latest !== undefined) {
        setOnScreen(latest.isIntersecting);
      }
    });
    observer.observe(row);
    return () => observer.disconnect();
  }, [anchor]);
  return onScreen;
}

function readingText(reading: LastOutputReading | undefined): string | null {
  if (reading === undefined || reading.kind === "none") {
    return null;
  }
  return reading.kind === "line" ? reading.text : OUTPUT_UNAVAILABLE_TEXT;
}

/**
 * The agent's last line of output under its name, read only while the row is on screen.
 * The rail no longer shows it; the fleet dashboard (CAI-2565) does.
 * @public
 */
export function LastOutputLine({
  row,
  machineFeed,
  canRead = () => true,
}: {
  readonly row: LastOutputRow;
  readonly machineFeed: MachineFeed | undefined;
  readonly canRead?: () => boolean;
}): React.JSX.Element {
  const store = useLastOutputStore();
  const anchor = useRef<HTMLSpanElement | null>(null);
  const canReadRef = useRef(canRead);
  canReadRef.current = canRead;
  const onScreen = useOnScreen(anchor);
  const target = lastOutputTarget(row, machineFeed);
  const targetKey = target?.key ?? null;
  const nodeId = target?.nodeId;
  const sessionId = target?.sessionId;
  const vendor = target?.vendor;
  const refreshKey = lastOutputRefreshKey(row);
  const working = row.assignment === "working";
  const readingAllowed = canRead();

  useEffect(() => {
    if (!readingAllowed || !onScreen || targetKey === null || nodeId === undefined || sessionId === undefined || vendor === undefined) {
      return;
    }
    return store.watch({ key: targetKey, nodeId, sessionId, vendor }, refreshKey, working, () => canReadRef.current());
  }, [readingAllowed, onScreen, targetKey, nodeId, sessionId, vendor, refreshKey, working, store]);

  const reading = useSyncExternalStore(
    store.subscribe,
    () => (targetKey === null ? undefined : store.reading(targetKey)),
    () => undefined,
  );
  const text = target === null ? null : readingText(reading);
  if (text === null) {
    return <span ref={anchor} hidden data-last-output="none" />;
  }
  const unavailable = reading?.kind === "unavailable";
  return (
    <span
      ref={anchor}
      className={`fleet-rail__row-output${unavailable ? " fleet-rail__row-output--unavailable" : ""}`}
      data-last-output={unavailable ? "unavailable" : "line"}
      title={text}
    >
      {text}
    </span>
  );
}
