import { useEffect, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { requestRepositoryList, requestRepositoryMap, type RepositoryMapResponse, type RepositoryRow } from "@cairn/contract";
import { CAIRN_SOURCE_REPOSITORY } from "@cairn/contract/config-values";

/** How long after a reply that says the host is still reading before the page asks once more. */
export const REFRESH_RECHECK_MS = 5_000;

/** How long Cairn's map, which ships with the page, waits for the host before it is drawn without it. */
export const BUNDLED_MAP_WAIT_MS = 5_000;

export type ListedRepository = Omit<RepositoryRow, "lastSeenAt"> & { readonly lastSeenAt: string | null };

export type HostAccess = { readonly enabled: boolean; readonly accessToken: string | undefined };

// The bundled map is always there to open, so Cairn is listed even when the host's record lacks it.
const CAIRN_ROW: ListedRepository = {
  repository: CAIRN_SOURCE_REPOSITORY, onboarding: { state: "onboarded" }, map: { state: "accepted" }, lastReadAt: null, lastSeenAt: null,
};

export function withCairn(rows: readonly RepositoryRow[] | undefined): readonly ListedRepository[] {
  if (rows === undefined) return [CAIRN_ROW];
  return rows.some((row) => row.repository === CAIRN_SOURCE_REPOSITORY) ? rows : [CAIRN_ROW, ...rows];
}

export function useRepositoryList({ enabled, accessToken }: HostAccess) {
  return useQuery<RepositoryRow[]>({
    queryKey: ["architecture", "repositories"],
    enabled,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    queryFn: ({ signal }) => requestRepositoryList({ accessToken, signal }),
  });
}

/** Asks for the map once per opening, and once more if the host said it was still reading. */
export function useRepositoryMap(repository: string, { enabled, accessToken }: HostAccess, onReply: () => void) {
  const query = useQuery<RepositoryMapResponse>({
    queryKey: ["architecture", "map", repository],
    enabled,
    retry: false,
    gcTime: 0,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    // The list carries the read time and status of this reply, so it is read again after each one.
    queryFn: async ({ signal }) => {
      // Aborting, so that a late reply cannot move a map already drawn.
      const unanswered = new AbortController();
      const timer = repository === CAIRN_SOURCE_REPOSITORY ? window.setTimeout(() => { unanswered.abort(); }, BUNDLED_MAP_WAIT_MS) : undefined;
      try {
        const reply = await requestRepositoryMap({ repository, accessToken, signal: AbortSignal.any([signal, unanswered.signal]) });
        onReply();
        return reply;
      } finally {
        window.clearTimeout(timer);
      }
    },
  });
  const rechecked = useRef(false);
  const refreshing = query.data?.refreshing === true;
  const { refetch } = query;
  useEffect(() => {
    if (!refreshing || rechecked.current) return undefined;
    const recheck = () => {
      if (rechecked.current) return;
      rechecked.current = true;
      void refetch();
    };
    const timer = window.setTimeout(recheck, REFRESH_RECHECK_MS);
    window.addEventListener("focus", recheck);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", recheck);
    };
  }, [refreshing, refetch]);
  return query;
}
