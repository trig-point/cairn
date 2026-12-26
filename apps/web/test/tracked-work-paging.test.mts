import assert from "node:assert/strict";
import test, { before } from "node:test";
import { environmentManager, focusManager, InfiniteQueryObserver, QueryClient, QueryObserver } from "@tanstack/react-query";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { BoardList, ProjectDetail, SummaryDetail } from "@cairn/contract/tracked-work-page";

import { boardQueryOptions } from "../src/features/tracked-work/boardList.ts";
import { completedPage, listQueryOptions, loadList, TRACKED_WORK_LIST_KEY, type ListControl, type Paging, type PullRequestRow } from "../src/features/tracked-work/pagedLists.ts";
import { requestFromSearch, ticketLookup, validateTrackedWorkSearch } from "../src/features/tracked-work/search.ts";
import type { SliceReader, SliceReply } from "../src/features/transport/tracked-work.ts";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import { sampleDetail, summaryPage } from "./support/tracked-work-summary.mts";

const [member] = sampleDetail("installer").members ?? [];
const tracker = sampleDetail("tracker");
const [pullRequest] = tracker.pullRequests;
const summary = summaryPage("tracker").selection.detail;
const { completed } = summary;
assert.ok(member && pullRequest && completed);
const directors = { scope: "all" } as const;
const slice = (nextCursor: string | null, count = 1): SliceReply => ({ kind: "completed", rows: Array.from({ length: count }, () => member), nextCursor });
const withRevision = (revision: string): SummaryDetail => ({ ...summary, completed: { ...completed, list: { ...completed.list, revision } } });

/** A Completed list over a scripted slice reader; `idle` waits for the reads in flight. */
function completedList(replies: SliceReply[]) {
  const asked: Parameters<SliceReader>[0][] = [];
  let refreshes = 0;
  const readSlice: SliceReader = (request) => {
    asked.push(request);
    return Promise.resolve(replies.shift() ?? { kind: "failed" });
  };
  const client = new QueryClient();
  const options = (detail: SummaryDetail, change: { open?: boolean; selected?: boolean } = {}) =>
    listQueryOptions("completed", completedPage, { summary: detail, directors, readSlice, refresh: () => { refreshes += 1; }, open: true, selected: true, ...change });
  const idle = async () => { while (client.isFetching() > 0) await Promise.resolve(); };
  const watch = (detail: SummaryDetail, change?: { open?: boolean; selected?: boolean }) => {
    const observer = new InfiniteQueryObserver(client, options(detail, change));
    return { observer, stop: observer.subscribe(() => undefined) };
  };
  return { asked, refreshes: () => refreshes, client, options, idle, watch };
}

void test("an open list of a kept page sends no read, and reads once its project's own read has answered", async () => {
  const { asked, options, idle, watch } = completedList([slice(null)]);
  const { observer, stop } = watch(summary, { selected: false });
  await idle();
  assert.equal(asked.length, 0, "the kept page may name an old revision");
  observer.setOptions(options(summary));
  await idle();
  assert.equal(asked.length, 1, "the answer names the current one");
  stop();
});

void test("after a stale slice asks for the summary, a summary with a new revision starts the list at its first slice", async () => {
  const { asked, refreshes, options, idle, watch } = completedList([slice("t1"), { kind: "stale" }, slice("t1"), slice(null)]);
  const { observer, stop } = watch(summary);
  await idle();
  await observer.fetchNextPage();
  assert.equal(refreshes(), 1, "a stale slice reads the summary again");
  observer.setOptions(options(withRevision("R2")));
  await idle();
  assert.deepEqual(asked.at(-1), { directors, project: summary.itemId, list: "completed", revision: "R2" }, "no cursor, the new revision");
  stop();
});

void test("an expired cursor restarts the list at its first slice under the same revision, and More then reaches every row", async () => {
  const { asked, refreshes, options, idle, watch } = completedList([slice("t1", 25), { kind: "stale" }, slice("t1", 25), slice(null, 25)]);
  const { observer, stop } = watch(summary);
  await idle();
  await observer.fetchNextPage();
  observer.setOptions(options(summary));
  await idle();
  assert.deepEqual(asked.map((request) => request.cursor), [undefined, "t1", undefined], "the expired cursor is not sent again");
  await observer.fetchNextPage();
  const all = observer.getCurrentResult();
  assert.deepEqual([all.data?.pages.flatMap((page) => page.rows).length, all.hasNextPage, refreshes()], [50, false, 1]);
  stop();
});

void test("Retry after a failed refetch of a list with no next slice reads the list again", async () => {
  const { asked, client, idle, watch } = completedList([slice(null), { kind: "failed" }, slice(null)]);
  const { observer, stop } = watch(summary);
  await idle();
  await client.invalidateQueries({ queryKey: TRACKED_WORK_LIST_KEY });
  assert.equal(observer.getCurrentResult().isError, true);
  await loadList(observer.getCurrentResult());
  assert.deepEqual([asked.length, observer.getCurrentResult().isError], [3, false], "Retry sends a read");
  stop();
});

void test("a failed More keeps the loaded rows and Retry reads the same cursor, the last slice ends the list, and reopening reads nothing", async () => {
  const { asked, options, idle, watch } = completedList([slice("t1"), { kind: "failed" }, slice(null)]);
  const { observer, stop } = watch(summary);
  await idle();
  await observer.fetchNextPage();
  const failed = observer.getCurrentResult();
  assert.deepEqual([failed.isError, failed.data?.pages.length, failed.hasNextPage], [true, 1, true]);
  await loadList(observer.getCurrentResult());
  const last = observer.getCurrentResult();
  assert.deepEqual([last.isError, last.data?.pages.length, last.hasNextPage, asked.map((request) => request.cursor)], [false, 2, false, [undefined, "t1", "t1"]]);
  observer.setOptions(options(summary, { open: false }));
  observer.setOptions(options(summary));
  await idle();
  assert.equal(asked.length, 3, "a hidden list keeps what loaded");
  stop();
});

void test("a list whose summary names no revision reads nothing", async () => {
  const { asked, idle, watch } = completedList([slice(null)]);
  const { stop } = watch({ ...summary, completed: null });
  await idle();
  assert.equal(asked.length, 0);
  stop();
});

let section!: ComponentType<{ detail: ProjectDetail; paging: Paging }>;
before(async () => {
  [{ PullRequests: section }] = await loadWebSsrModules(["/src/features/tracked-work/IssuesBottom.tsx"]) as [{ PullRequests: typeof section }];
}, { timeout: WEB_TEST_HANG_CEILING_MS });

const listOf = (change: Partial<ListControl<PullRequestRow>>): ListControl<PullRequestRow> => ({
  rows: [], open: false, ready: true, loaded: false, fetching: false, failed: false, more: false, show: () => undefined, hide: () => undefined, load: () => undefined, ...change,
});
const words = (list: ListControl<PullRequestRow>) => {
  const paging: Paging = { summary, completed: listOf({}) as unknown as ListControl<never>, pullRequests: list };
  return renderToStaticMarkup(createElement(section, { detail: { ...tracker, pullRequests: [] }, paging })).replace(/<[^>]+>/gu, " ").replace(/\s+/gu, " ").trim();
};

void test("the PR panel reads each list state as its own words, with the count from the summary", () => {
  const row = { ...pullRequest, identifier: "CAI-1", task: null };
  const count = summary.pullRequests.distinct;
  assert.equal(words(listOf({})), `Pull requests ${count} PRs Show completed PRs`);
  assert.match(words(listOf({ open: true, fetching: true })), /Loading$/u);
  assert.match(words(listOf({ open: true, loaded: true, rows: [row], failed: true })), new RegExp(`^Pull requests ${count} PRs Pull request .*${pullRequest.name}.* Could not load Retry$`, "u"));
  assert.match(words(listOf({ open: true, loaded: true })), /No pull requests$/u);
  assert.match(words(listOf({ open: true, loaded: true, rows: [row], more: true })), /More$/u);
  assert.doesNotMatch(words(listOf({ open: true, loaded: true, rows: [row] })), /More$/u);
});

void test("CAI-6188: the URL keeps a ticket key only beside a project, and the request to the host never carries it", () => {
  const kept = (search: Record<string, unknown>) => validateTrackedWorkSearch(search).ticket;
  assert.deepEqual([kept({ project: "tracker", ticket: " acme-7 " }), kept({ ticket: "ACME-7" }), kept({ project: "tracker", ticket: "not a key" }), kept({ project: "tracker", ticket: 7 })],
    ["ACME-7", undefined, undefined, undefined]);
  assert.deepEqual(requestFromSearch({ project: "tracker", ticket: "ACME-7" }), { directors, project: "tracker" });
});

void test("CAI-6188: an arriving ticket opens as its task or itself, waits while membership or a slice is unread, and is absent after the last slice or a failed one", () => {
  const held = tracker.members?.[0] ?? assert.fail("the sample has members");
  const { issueRef, identifier } = held;
  const list = { ...listOf({ open: true, loaded: true }), rows: [] };
  const look = (detail: ProjectDetail, ticket: string, completedList?: ListControl<unknown>) => ticketLookup(detail, ticket, completedList);
  assert.deepEqual(look(tracker, identifier, list), { kind: "open", request: { kind: "ticket", issueRef } });
  assert.deepEqual(look({ ...tracker, taskMapping: [{ task: "1.1", issueRef }] }, identifier), { kind: "open", request: { kind: "task", task: "1.1" } });
  assert.equal(look({ ...tracker, members: null }, identifier).kind, "wait");
  const steps = [undefined, list, { ...list, open: false, loaded: false }, { ...list, more: true }, { ...list, fetching: true }, { ...list, ready: false }, { ...list, failed: true, more: true }, { ...list, failed: true, open: false }];
  assert.deepEqual(steps.map((step) => look(tracker, "ACME-7", step).kind), ["absent", "absent", "show", "more", "wait", "wait", "absent", "show"]);
});

const emptyBoard: BoardList = { readAt: "2026-12-25T18:06:00.000Z", unreadable: [], skipped: [], projects: [], stops: [], damaged: [], damagedLeftOut: 0 };
const settled = async (client: QueryClient) => { while (client.isFetching() > 0) await Promise.resolve(); };

void test("CAI-6971: the board list is read at most once a minute, a failed read included, and reads nothing while disabled", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const asked: (string | undefined)[] = [];
  const client = new QueryClient();
  const observe = async (project: string, enabled: boolean, reply: BoardList | null) => {
    const observer = new QueryObserver(client, boardQueryOptions((id) => { asked.push(id); return Promise.resolve(reply); }, project, enabled, true));
    const stop = observer.subscribe(() => undefined);
    await settled(client);
    const { data } = observer.getCurrentResult();
    stop();
    return data;
  };
  assert.equal(await observe("closed", false, emptyBoard), undefined);
  assert.deepEqual(await observe("muse", true, emptyBoard), { failed: false, list: emptyBoard });
  assert.deepEqual(await observe("nova", true, null), { failed: true, list: null }, "a list not read is never an empty list");
  context.mock.timers.tick(59_000);
  await observe("muse", true, emptyBoard);
  await observe("nova", true, null);
  assert.deepEqual(asked, ["muse", "nova"], "neither is read again within its minute");
  context.mock.timers.tick(1_000);
  assert.deepEqual(await observe("muse", true, null), { failed: true, list: emptyBoard }, "a failed read keeps the last good list");
  assert.deepEqual(asked, ["muse", "nova", "muse"]);
});

void test("CAI-6971: a read that ends while the page is hidden is followed by the next one after the page is shown again", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 0 });
  // Without a window the library takes itself for a server and sets no interval.
  const wasServer = environmentManager.isServer();
  environmentManager.setIsServer(() => false);
  context.after(() => { environmentManager.setIsServer(() => wasServer); focusManager.setFocused(undefined); });
  const replies: ((list: BoardList) => void)[] = [];
  const client = new QueryClient();
  const options = () => boardQueryOptions(() => new Promise((resolve) => { replies.push(resolve); }), "muse", true, focusManager.isFocused());
  focusManager.setFocused(true);
  const observer = new QueryObserver(client, options());
  context.after(observer.subscribe(() => undefined));
  focusManager.setFocused(false);
  observer.setOptions(options());
  replies[0]!(emptyBoard);
  await settled(client);
  context.mock.timers.tick(30_000);
  focusManager.setFocused(true);
  observer.setOptions(options());
  assert.equal(replies.length, 1, "shown again within the minute, nothing is read yet");
  context.mock.timers.tick(60_000);
  assert.equal(replies.length, 2);
});
