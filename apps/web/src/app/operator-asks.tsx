import { createContext, useContext, useSyncExternalStore, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import type { AskResult } from "@cairn/contract";
import { useDisplayHold } from "../shared/fleet/displayHold.ts";
import { useAskNotificationSetting } from "../features/settings/index.ts";
import type { OperatorAskClient } from "../features/transport/index.ts";

const noConnection = () => 0;
const noSubscription = () => () => undefined;
/** The first list page's open count; "unavailable" when the feed is disconnected or its read failed. */
type OpenAsks = number | "loading" | "unavailable";
export type ListedAsk = Extract<AskResult, { kind: "list" }>["asks"][number];
type AskSession = {
  client?: OperatorAskClient | undefined; connection: number; count?: number | undefined; openAsks?: OpenAsks | undefined;
  /** Unread operator answers on the same read as the open asks; absent when that read failed. */
  unreadAnswers?: number | undefined;
  display?: Readonly<{ openAsks: number; unreadAnswers: number }> | undefined;
  /** The first list page, newest open ask first. */
  asks?: readonly ListedAsk[] | undefined;
};
const AskContext = createContext<AskSession>({ connection: 0 });

export const useAskSession = () => useContext(AskContext);
export const askQueryKey = (connection: number) => ["operator-asks", connection] as const;
export const ASK_POLL_MILLISECONDS = 15_000;

export function useAskList(client: OperatorAskClient | undefined, connection: number, offset: number, poll = false, pollWhileHidden = false) {
  return useQuery({
    queryKey: [...askQueryKey(connection), "list", offset], enabled: connection !== 0 && client !== undefined,
    retry: false, refetchInterval: poll ? ASK_POLL_MILLISECONDS : false, refetchIntervalInBackground: pollWhileHidden,
    queryFn: async () => {
      try {
        const result = await client?.request({ action: "list", offset });
        if (result?.kind !== "list") throw new Error("Ask list unavailable");
        if (offset === 0) client?.display.record({ openAsks: result.openCount, unreadAnswers: result.unreadAnswers ?? 0 });
        return result;
      } catch (error) {
        if (offset === 0 && client?.connection() === connection) client.display.clear();
        throw error;
      }
    },
  });
}

export function OperatorAskProvider({ client, children }: { client: OperatorAskClient | undefined; children: ReactNode }): React.JSX.Element {
  const connection = useSyncExternalStore(client?.subscribe ?? noSubscription, client?.connection ?? noConnection);
  const notify = useAskNotificationSetting() === "on";
  const list = useAskList(client, connection, 0, true, notify);
  const openAsks: OpenAsks | undefined = client === undefined ? undefined
    : connection === 0 || list.isError ? "unavailable" : list.data?.openCount ?? "loading";
  const unreadAnswers = typeof openAsks === "number" ? list.data?.unreadAnswers : undefined;
  const display = useDisplayHold(typeof openAsks === "number" ? { openAsks, unreadAnswers: unreadAnswers ?? 0 } : undefined, client?.display);
  return <AskContext.Provider value={{ client, connection, count: typeof openAsks === "number" ? openAsks : undefined, openAsks, unreadAnswers,
    ...(display.held ? { display: display.value } : {}), asks: list.data?.asks }}>{children}</AskContext.Provider>;
}
