import { useEffect, useRef } from "react";
import { OPERATOR_ASKS_PATH } from "@cairn/contract";

import { showDesktopNotice, useAskNotificationSetting } from "../features/settings/index.ts";
import { useAskSession, type ListedAsk } from "./operator-asks.tsx";
import type { router as appRouter } from "./router.tsx";

/** What the last ask list showed. */
interface SeenAsks {
  readonly ids: ReadonlySet<string>;
  /** The newest ask's time. An older ask that moves up onto the first page is not new. */
  readonly newest: string;
}

export function seeAsks(seen: SeenAsks | undefined, asks: readonly ListedAsk[]): { readonly seen: SeenAsks; readonly added: readonly ListedAsk[] } {
  return {
    seen: {
      ids: new Set([...seen?.ids ?? [], ...asks.map(({ id }) => id)]),
      newest: asks.reduce((newest, { createdAt }) => createdAt > newest ? createdAt : newest, seen?.newest ?? ""),
    },
    added: seen === undefined ? [] : asks.filter(({ id, status, createdAt }) => status === "open" && !seen.ids.has(id) && createdAt >= seen.newest),
  };
}

/** Shows a desktop notification for asks that arrive while the app is open. Takes the router because it mounts outside the routes. */
export function AskNotifier({ router }: { readonly router: Pick<typeof appRouter, "navigate" | "state"> }): null {
  const { asks } = useAskSession();
  const setting = useAskNotificationSetting();
  const seen = useRef<SeenAsks | undefined>(undefined);
  useEffect(() => {
    if (asks === undefined) return;
    const next = seeAsks(seen.current, asks);
    seen.current = next.seen;
    const [first, ...others] = next.added;
    const readingAsks = document.hasFocus() && router.state.location.pathname.startsWith(OPERATOR_ASKS_PATH);
    if (first === undefined || setting !== "on" || readingAsks) return;
    if (others.length === 0) {
      showDesktopNotice({
        title: first.title, body: `New ask from ${first.crew}`, tag: `ask-${first.id}`,
        onClick: () => { void router.navigate({ to: `${OPERATOR_ASKS_PATH}/$askId`, params: { askId: first.id } }); },
      });
      return;
    }
    showDesktopNotice({
      title: `${String(next.added.length)} new asks`, body: next.added.map(({ title }) => title).join("\n"), tag: "asks",
      onClick: () => { void router.navigate({ to: OPERATOR_ASKS_PATH }); },
    });
  }, [asks, router, setting]);
  return null;
}
