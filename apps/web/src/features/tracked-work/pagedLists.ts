import { infiniteQueryOptions, skipToken, useInfiniteQuery } from "@tanstack/react-query";
import { useState } from "react";
import { encodeTrackedWorkPageRequest, TRACKED_WORK_LISTS, type PageMember, type SummaryDetail, type TrackedWorkPageRequest } from "@cairn/contract/tracked-work-page";

import type { SliceReader, SliceReply } from "../transport/index.ts";

type ListKind = (typeof TRACKED_WORK_LISTS)[number];
export type PullRequestRow = Extract<SliceReply, { kind: "pull-requests" }>["rows"][number];
type Page<Row> = { readonly rows: readonly Row[]; readonly nextCursor: string | null };

/** The key prefix of every list read, so one call can invalidate them all. */
export const TRACKED_WORK_LIST_KEY = ["tracked-work", "list"] as const;

export const completedPage = (reply: SliceReply) => (reply.kind === "completed" ? reply : null);
const pullRequestPage = (reply: SliceReply) => (reply.kind === "pull-requests" ? reply : null);
const revisionOf = (summary: SummaryDetail, kind: ListKind) => (kind === "completed" ? summary.completed?.list.revision : summary.pullRequests?.list.revision);

interface ListInput {
  readonly summary: SummaryDetail;
  readonly directors: TrackedWorkPageRequest["directors"];
  readonly readSlice: SliceReader;
  /** Reads the summary again; a stale slice calls it, and the new revision is a new key. */
  readonly refresh: () => void;
  /** The reader opened the list. */
  readonly open: boolean;
  /** The summary answers the selection, so its revisions are current; false while the selection's own read is in flight. */
  readonly selected: boolean;
}

/** One list as a query keyed by project, list and revision, with the cursor as its page param. A slice that is not rows throws. */
export function listQueryOptions<Row>(kind: ListKind, pick: (reply: SliceReply) => Page<Row> | null, { summary, directors, readSlice, refresh, open, selected }: ListInput) {
  const revision = revisionOf(summary, kind);
  return infiniteQueryOptions({
    queryKey: [...TRACKED_WORK_LIST_KEY, directors, summary.itemId, kind, revision] as const,
    enabled: open && selected,
    retry: false,
    // A revision's rows never change, so reopening a list or pressing More never rereads the slices it has.
    staleTime: Infinity,
    initialPageParam: null as string | null,
    queryFn: revision === undefined ? skipToken : async ({ pageParam, client, queryKey }) => {
      const reply = await readSlice({ directors, project: summary.itemId, list: kind, revision, ...(pageParam === null ? {} : { cursor: pageParam }) });
      const page = pick(reply);
      if (page !== null) return page;
      if (reply.kind === "stale" || reply.kind === "missing") {
        refresh();
        // A cursor expires while the revision stays the same, so a stale continuation restarts the list at its first slice.
        if (pageParam !== null) void client.resetQueries({ queryKey, exact: true });
      }
      throw new Error(`Tracked work ${kind} read ${reply.kind}`);
    },
    getNextPageParam: (last: Page<Row>) => last.nextCursor,
  });
}

type Loadable = { readonly isError: boolean; readonly isFetchNextPageError: boolean; readonly refetch: () => Promise<unknown>; readonly fetchNextPage: () => Promise<unknown> };

/** More reads the next slice; Retry repeats what failed: the failed cursor, or the whole list after a failed first read or refetch. */
export const loadList = (result: Loadable): Promise<unknown> => (result.isError && !result.isFetchNextPageError ? result.refetch() : result.fetchNextPage());

/** Whether a page answers the selection; until a new selection's first read answers, the last page still names the old one. */
export function answersSelection(shown: TrackedWorkPageRequest, selection: TrackedWorkPageRequest): boolean {
  const left = encodeTrackedWorkPageRequest(shown);
  const right = encodeTrackedWorkPageRequest(selection);
  return left.ok && right.ok && left.value === right.value;
}

export interface ListControl<Row> {
  readonly rows: readonly Row[];
  /** The reader opened the list; only an open list reads. */
  readonly open: boolean;
  /** The summary names a revision and answers the selection; without both the list shows nothing to press. */
  readonly ready: boolean;
  /** The first slice arrived, so zero rows means confirmed empty, not unread. */
  readonly loaded: boolean;
  readonly fetching: boolean;
  readonly failed: boolean;
  readonly more: boolean;
  /** Opens the list; its first slice reads once and a reopened list keeps what loaded. */
  readonly show: () => void;
  readonly hide: () => void;
  /** More reads the next slice, and Retry reads the one that failed. */
  readonly load: () => void;
}

export interface Paging {
  readonly summary: SummaryDetail;
  readonly completed: ListControl<PageMember>;
  readonly pullRequests: ListControl<PullRequestRow>;
}

function useList<Row>(kind: ListKind, pick: (reply: SliceReply) => Page<Row> | null, input: Omit<ListInput, "open" | "selected">, selected: boolean): ListControl<Row> {
  const [open, setOpen] = useState(false);
  const query = useInfiniteQuery(listQueryOptions(kind, pick, { ...input, open, selected }));
  return {
    rows: query.data?.pages.flatMap((page) => page.rows) ?? [],
    open,
    ready: selected && revisionOf(input.summary, kind) !== undefined,
    loaded: query.data !== undefined,
    fetching: query.isFetching,
    failed: query.isError,
    more: query.hasNextPage,
    show: () => setOpen(true),
    hide: () => setOpen(false),
    load: () => { void loadList(query); },
  };
}

/** The two lists of one selected project; mount it keyed by project. `selected` is false while the project's last content waits for its read. */
export function useProjectLists(summary: SummaryDetail, directors: TrackedWorkPageRequest["directors"], readSlice: SliceReader, refresh: () => void, selected: boolean): Paging {
  const input = { summary, directors, readSlice, refresh };
  return { summary, completed: useList("completed", completedPage, input, selected), pullRequests: useList("pull-requests", pullRequestPage, input, selected) };
}
