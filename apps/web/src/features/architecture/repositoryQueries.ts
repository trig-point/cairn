import { useEffect } from "react";
import { skipToken, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { requestRepositoryList, requestRepositoryMap, saveRepositoryLayout, type RepositoryLayout, type RepositoryList, type RepositoryMapResponse, type RepositoryRow } from "@cairn/contract";
import { CAIRN_SOURCE_REPOSITORY } from "@cairn/contract/config-values";

/** How often the page asks again: for a map while the host still reads it, and for the list while something in it is under way. */
export const REFRESH_RECHECK_MS = 5_000;

/** How long Cairn's map, which ships with the page, waits for the host before it is drawn without it. */
export const BUNDLED_MAP_WAIT_MS = 5_000;

export type ListedRepository = Omit<RepositoryRow, "lastSeenAt"> & { readonly lastSeenAt: string | null };

export type HostAccess = { readonly enabled: boolean; readonly accessToken: string | undefined };

// The bundled map is always there to open, so Cairn is listed even when the host's record lacks it.
const CAIRN_ROW: ListedRepository = {
  repository: CAIRN_SOURCE_REPOSITORY, onboarding: { state: "onboarded" }, map: { state: "accepted" }, lastReadAt: null, lastSeenAt: null,
};

/** A layout chosen on this page, kept past its view; `saved` once the host has taken it and no save is waiting. */
type KeptLayout = { readonly layout: RepositoryLayout; readonly saved: boolean; readonly confirmed?: RepositoryLayout | undefined } | null;

const keptLayoutKey = (repository: string) => ["architecture", "layout", repository];

export function withCairn(rows: readonly RepositoryRow[] | undefined): readonly ListedRepository[] {
  if (rows === undefined) return [CAIRN_ROW];
  return rows.some((row) => row.repository === CAIRN_SOURCE_REPOSITORY) ? rows : [CAIRN_ROW, ...rows];
}

export function useRepositoryList({ enabled, accessToken }: HostAccess) {
  const query = useQuery<RepositoryList>({
    queryKey: ["architecture", "repositories"],
    enabled,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    queryFn: ({ signal }) => requestRepositoryList({ accessToken, signal }),
  });
  return { ...query, data: query.data?.repositories, refreshing: query.data?.refreshing === true };
}

/** Asks at an interval and on window focus while something in the list is under way. Pauses while the page is hidden. */
export function useRecheck(underWay: boolean, refetch: (options: { cancelRefetch: boolean }) => unknown) {
  useEffect(() => {
    if (!underWay) return undefined;
    // Wait for a slow reply: cancelling it at each repeat could mean that none ever arrives.
    const recheck = () => { if (!document.hidden) void refetch({ cancelRefetch: false }); };
    const timer = window.setInterval(recheck, REFRESH_RECHECK_MS);
    window.addEventListener("focus", recheck);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", recheck);
    };
  }, [underWay, refetch]);
}

/** What the host says about a name its list does not hold. Only its 404 says that the name is unknown. */
export function useRenamedRepository(repository: string | undefined, { enabled, accessToken }: HostAccess) {
  const query = useQuery({
    queryKey: ["architecture", "renamed", repository],
    enabled: enabled && repository !== undefined,
    retry: false,
    gcTime: 0,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    queryFn: ({ signal }) => requestRepositoryMap({ repository: repository!, accessToken, signal }),
  });
  const unknown = (query.error as { status?: number } | null)?.status === 404;
  return { name: query.data?.repository, asking: query.isLoading, unknown, failed: query.isError && !unknown };
}

/** Asks for the map once per opening, then again while the host says it is still reading, until a request fails. */
export function useRepositoryMap(repository: string, { enabled, accessToken }: HostAccess, onReply: () => void) {
  const client = useQueryClient();
  const query = useQuery<RepositoryMapResponse>({
    queryKey: ["architecture", "map", repository],
    enabled,
    retry: false,
    // Cairn's map ships with the page: offline its request must run and fail, not pause, for the map to be drawn.
    networkMode: repository === CAIRN_SOURCE_REPOSITORY ? "always" : "online",
    gcTime: 0,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchInterval: (current) => (current.state.status !== "error" && current.state.data?.refreshing === true ? REFRESH_RECHECK_MS : false),
    // The list carries the read time and status of this reply, so it is read again after each one.
    queryFn: async ({ signal }) => {
      const kept = client.getQueryData<KeptLayout>(keptLayoutKey(repository));
      // Aborting, so that a late reply cannot move a map already drawn.
      const unanswered = new AbortController();
      const timer = repository === CAIRN_SOURCE_REPOSITORY ? window.setTimeout(() => { unanswered.abort(); }, BUNDLED_MAP_WAIT_MS) : undefined;
      try {
        const reply = await requestRepositoryMap({ repository, accessToken, signal: AbortSignal.any([signal, unanswered.signal]) });
        // Asked for after the save, this reply is newer than the kept layout.
        if (kept?.saved === true && client.getQueryData(keptLayoutKey(repository)) === kept) client.setQueryData(keptLayoutKey(repository), null);
        onReply();
        return reply;
      } finally {
        window.clearTimeout(timer);
      }
    },
  });
  return query;
}

/**
 * The chosen layout applies at once and wins over a map reply that may predate its save; a failed save reverts to the
 * last one the host accepted.
 */
export function useLayoutSetting(repository: string, accessToken: string | undefined, stored: RepositoryLayout | undefined) {
  const client = useQueryClient();
  const queryKey = keptLayoutKey(repository);
  const { data: kept } = useQuery<KeptLayout>({ queryKey, queryFn: skipToken, gcTime: Infinity });
  const keep = (next: (previous: KeptLayout | undefined) => KeptLayout) => { client.setQueryData<KeptLayout>(queryKey, next); };
  const mutationKey = ["repository-layout", repository];
  // Counts the save whose callback is running.
  const lastSave = () => client.isMutating({ mutationKey }) === 1;
  const save = useMutation({
    mutationKey,
    // Saves for a repository are sent in the order chosen.
    scope: { id: mutationKey.join(" ") },
    mutationFn: (layout: RepositoryLayout) => saveRepositoryLayout({ repository, layout, accessToken }),
    onSuccess: (_reply, layout) => {
      const saved = lastSave();
      keep((previous) => ({ layout: previous?.layout ?? layout, saved, confirmed: layout }));
    },
    onError: () => {
      if (!lastSave()) return;
      keep((previous) => (previous?.confirmed === undefined ? null : { layout: previous.confirmed, saved: true, confirmed: previous.confirmed }));
    },
  });
  const choose = (layout: RepositoryLayout) => {
    keep((previous) => ({ layout, saved: false, confirmed: previous?.confirmed }));
    save.mutate(layout);
  };
  return { layout: kept?.layout ?? stored ?? "layered", choose, failed: save.isError };
}
