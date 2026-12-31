import assert from "node:assert/strict";
import test, { before } from "node:test";
import { createElement } from "react";
import { MutationObserver, onlineManager, QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import {
  LIFT_PULL_REQUEST_API_PATH, LIFT_STOP_API_PATH, START_STOPS_SWITCH_API_PATH,
  type LiftedStops, type PullRequestStops, type StartStopsSwitch,
} from "@cairn/contract/lifted-stops";

import type { Stops } from "../src/features/lifted-stops/index.tsx";
import type {
  liftKeys as LiftKeys,
  liftPullRequestStop as LiftPullRequestStop,
  liftedStopsQueryOptions as LiftedStopsQueryOptions,
  readPullRequestStops as ReadPullRequestStops,
  setStartStops as SetStartStops,
} from "../src/features/lifted-stops/requests.ts";
import type {
  StartStopsSection,
  startStopsMutationOptions as StartStopsMutationOptions,
} from "../src/features/lifted-stops/StartStopsSection.tsx";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";

let renderStops: typeof Stops;
let renderSection: typeof StartStopsSection;
let mutationOptions: typeof StartStopsMutationOptions;
let stopQueryKeys: typeof LiftKeys;
let stopQueryOptions: typeof LiftedStopsQueryOptions;
let saveStartStops: (enabled: boolean) => ReturnType<typeof SetStartStops>;
let loadPullStops: typeof ReadPullRequestStops;
let savePullLift: (pull: PullRequestStops, why: string) => ReturnType<typeof LiftPullRequestStop>;

before(async () => {
  const [stops, section, requests] = await loadWebSsrModules([
    "/src/features/lifted-stops/index.tsx",
    "/src/features/lifted-stops/StartStopsSection.tsx",
    "/src/features/lifted-stops/requests.ts",
  ]);
  ({ Stops: renderStops } = stops as { Stops: typeof Stops });
  ({
    StartStopsSection: renderSection,
    startStopsMutationOptions: mutationOptions,
  } = section as {
    StartStopsSection: typeof StartStopsSection;
    startStopsMutationOptions: typeof StartStopsMutationOptions;
  });
  const signedIn = () => Promise.resolve({});
  const { setStartStops, liftPullRequestStop } = requests as { setStartStops: typeof SetStartStops; liftPullRequestStop: typeof LiftPullRequestStop };
  saveStartStops = enabled => setStartStops(enabled, signedIn);
  savePullLift = (pull, why) => liftPullRequestStop(pull, why, signedIn);
  ({
    liftKeys: stopQueryKeys,
    liftedStopsQueryOptions: stopQueryOptions,
    readPullRequestStops: loadPullStops,
  } = requests as {
    liftKeys: typeof LiftKeys;
    liftedStopsQueryOptions: typeof LiftedStopsQueryOptions;
    setStartStops: typeof SetStartStops;
    readPullRequestStops: typeof ReadPullRequestStops;
    liftPullRequestStop: typeof LiftPullRequestStop;
  });
});

const OPERATOR = "operator@cairn.invalid";
const WHEN = "2026-12-29T18:15:00.000Z";

function stopsPayload(overrides: Partial<LiftedStops> = {}): LiftedStops {
  return {
    starts: "read",
    liftsState: "read",
    startStops: { state: "off", by: null, at: null },
    waiting: [],
    waitingPullRequests: [],
    lifts: [],
    ...overrides,
  };
}

function renderClient(client: QueryClient, component: typeof renderStops | typeof renderSection): string {
  return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(component)));
}

function renderWithStops(component: typeof renderStops | typeof renderSection, data?: LiftedStops): string {
  const client = new QueryClient();
  if (data !== undefined) client.setQueryData(stopQueryKeys.all(), data);
  try { return renderClient(client, component); }
  finally { client.clear(); }
}

const switchInput = (markup: string): string => /<input[^>]*role="switch"[^>]*>/u.exec(markup)?.[0] ?? "";
const alertPattern = (text: string): RegExp => new RegExp(`<p[^>]*role="alert"[^>]*>${text.replaceAll("'", "(?:&#x27;|')")}</p>`, "u");
const requestUrl = (input: Parameters<typeof fetch>[0]): string =>
  typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

void test("Stops shows an alert when lifted stops cannot be read instead of an empty list", () => {
  assert.match(renderWithStops(renderStops, stopsPayload({ liftsState: "not-read" })), /<p role="alert">Lifted stops can(&#x27;|')t be read<\/p>/u);
  assert.doesNotMatch(renderWithStops(renderStops, stopsPayload({ liftsState: "read" })), /Lifted stops can/u);
});

void test("Stops names the switch state above the list in each of its three states", () => {
  const cases: readonly (readonly [StartStopsSwitch["state"], RegExp, boolean])[] = [
    ["on", /Starts with ordinary stops are refused/u, false],
    ["off", /Ordinary start stops are off\. Design decision stops still apply\./u, false],
    ["not-read", /The switch can(?:&#x27;|')t be read, so starts aren(?:&#x27;|')t refused/u, true],
  ];
  for (const [state, text, alert] of cases) {
    const markup = renderWithStops(renderStops, stopsPayload({ startStops: { state, by: null, at: null } }));
    assert.match(markup, text, state);
    assert.equal(/<p[^>]*role="alert"[^>]*>The switch can(?:&#x27;|')t be read, so starts aren(?:&#x27;|')t refused<\/p>/u.test(markup), alert, state);
  }
});

void test("Stops row text follows each start's own refusal and outcome regardless of the switch", () => {
  const rows: readonly (readonly [string, LiftedStops["waiting"][number], string])[] = [
    ["refused not-sent", { ticket: "CAI-1", outcome: "not-sent", reasons: ["Blocked by CAI-2"], liftedSince: false, refused: true, workBegan: false }, "Refused"],
    ["refused takes precedence over started", { ticket: "CAI-2", outcome: "started", reasons: ["Blocked by CAI-3"], liftedSince: false, refused: true, workBegan: true }, "Refused"],
    ["started with work already begun", { ticket: "CAI-3", outcome: "started", reasons: ["Blocked by CAI-4"], liftedSince: false, refused: false, workBegan: true }, "Started, work had already begun"],
    ["started although it had to wait", { ticket: "CAI-4", outcome: "started", reasons: ["Blocked by CAI-5"], liftedSince: false, refused: false, workBegan: false }, "Started although it had to wait"],
    ["not started ignores workBegan", { ticket: "CAI-5", outcome: "not-sent", reasons: ["Blocked by CAI-6"], liftedSince: false, refused: false, workBegan: true }, "Not started"],
    ["unconfirmed ignores workBegan", { ticket: "CAI-6", outcome: "unconfirmed", reasons: ["Blocked by CAI-7"], liftedSince: false, refused: false, workBegan: true }, "Not known whether it started"],
  ];
  for (const switchState of ["on", "off"] as const) {
    for (const [label, row, expected] of rows) {
      const markup = renderWithStops(renderStops, stopsPayload({
        startStops: { state: switchState, by: null, at: null },
        waiting: [row],
      }));
      assert.match(markup, new RegExp(`<strong>${row.ticket}</strong><span>${expected}</span>`, "u"), `${label} (switch ${switchState})`);
    }
  }
});

void test("StartStopsSection renders on, off, never set, not-read and unreadable list states", async () => {
  const shared = stopQueryOptions();
  assert.deepEqual([shared.queryKey, shared.refetchInterval, shared.retry], [stopQueryKeys.all(), 30_000, false]);

  const switchStates: readonly (readonly [string, StartStopsSwitch, boolean, RegExp])[] = [
    ["on", { state: "on", by: OPERATOR, at: WHEN }, true, /Switched on by operator@cairn\.invalid, Dec 29, 1:15 PM ET/u],
    ["off", { state: "off", by: OPERATOR, at: WHEN }, false, /Switched off by operator@cairn\.invalid, Dec 29, 1:15 PM ET/u],
    ["never set", { state: "off", by: null, at: null }, false, /Never switched on/u],
  ];
  for (const [label, startStops, checked, line] of switchStates) {
    const markup = renderWithStops(renderSection, stopsPayload({ startStops }));
    const tag = switchInput(markup);
    assert.ok(tag.includes('aria-label="Refuse starts that have to wait"'), `${label}: accessible name`);
    assert.equal(tag.includes('checked=""'), checked, `${label}: checked`);
    assert.equal(tag.includes('disabled=""'), false, `${label}: enabled`);
    assert.match(markup, line, `${label}: status line`);
    assert.equal(markup.match(/<summary[^>]*pointer-coarse:min-h-\[44px\]/gu)?.length, 2, `${label}: summary touch height`);
  }

  const unreadableMarkup = renderWithStops(renderSection, stopsPayload({ startStops: { state: "not-read", by: null, at: null } }));
  assert.doesNotMatch(unreadableMarkup, /role="switch"/u);
  assert.match(unreadableMarkup, alertPattern("The switch can't be read, so starts aren't refused"));

  const failedClient = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
  try {
    await failedClient.prefetchQuery({ queryKey: stopQueryKeys.all(), queryFn: () => Promise.reject(new Error("Stops can't be read")) });
    const failedMarkup = renderClient(failedClient, renderSection);
    assert.match(failedMarkup, alertPattern("Stops can't be read"));
    assert.doesNotMatch(failedMarkup, /role="switch"/u);
  } finally {
    failedClient.clear();
  }
  const loadingMarkup = renderWithStops(renderSection);
  assert.match(loadingMarkup, /Loading switch/u);
  assert.doesNotMatch(loadingMarkup, /role="switch"/u);
});

async function assertFailedSwitchRound(
  label: string,
  respond: () => Promise<Response>,
  expectedError: string,
  refetchFails: boolean,
): Promise<void> {
  const getReply = Promise.withResolvers<Response>();
  globalThis.fetch = (input) => requestUrl(input) === START_STOPS_SWITCH_API_PATH ? respond() : getReply.promise;
  const failClient = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
  const listObserver = new QueryObserver(failClient, stopQueryOptions());
  const listErrored = Promise.withResolvers<void>();
  const unsubscribe = listObserver.subscribe((result) => { if (result.isError) listErrored.resolve(); });
  try {
    const initialAt = Date.now() - 10;
    const oldPayload = stopsPayload({ startStops: { state: "off", by: OPERATOR, at: WHEN } });
    failClient.setQueryData(stopQueryKeys.all(), oldPayload, { updatedAt: initialAt });
    const failObserver = new MutationObserver(failClient, mutationOptions(failClient, saveStartStops));
    let settled = false;
    const attempt = failObserver.mutate(true).finally(() => { settled = true; });
    await Promise.race([attempt.catch((error: unknown) => error), new Promise<void>((resolve) => { setImmediate(resolve); })]);
    assert.equal(settled, true, `${label}: settles before refetch completes`);
    await assert.rejects(attempt, { message: expectedError }, label);

    // Connected StartStopsSection sees the failed mutation across remounts and stays disabled until re-read.
    const beforeRefresh = renderClient(failClient, renderSection);
    const beforeTag = switchInput(beforeRefresh);
    assert.equal(beforeTag.includes('checked=""'), false, `${label}: switch stays off`);
    assert.equal(beforeTag.includes('disabled=""'), true, `${label}: disabled until refreshed`);
    assert.match(beforeRefresh, alertPattern(expectedError), `${label}: reason shown at once`);

    if (refetchFails) {
      getReply.resolve(new Response("down", { status: 503 }));
      await listErrored.promise;
      const stillFailed = renderClient(failClient, renderSection);
      assert.equal(switchInput(stillFailed).includes('disabled=""'), true, `${label}: stays disabled on list error`);
      assert.match(stillFailed, alertPattern(expectedError), `${label}: keeps change reason`);
      assert.match(stillFailed, alertPattern("Stops can't be read"), `${label}: shows list error`);
    } else {
      getReply.resolve(new Response(JSON.stringify(oldPayload), { status: 200, headers: { "content-type": "application/json" } }));
      const submittedAt = failObserver.getCurrentResult().submittedAt;
      failClient.setQueryData(stopQueryKeys.all(), oldPayload, { updatedAt: submittedAt + 1 });
      const afterRefresh = renderClient(failClient, renderSection);
      assert.equal(switchInput(afterRefresh).includes('disabled=""'), false, `${label}: re-enabled after fresh read`);
      assert.match(afterRefresh, alertPattern(expectedError), `${label}: keeps reason`);
    }
  } finally {
    getReply.resolve(new Response("closed", { status: 503 }));
    unsubscribe();
    failClient.clear();
  }
}

void test("setStartStops and its mutation save confirmed changes and keep the old state with the reason on refusal or no answer", async (context) => {
  const realFetch = globalThis.fetch;
  context.after(() => { globalThis.fetch = realFetch; });

  // Saved change: connected StartStopsSection disables while pending in the cache, then updates Settings and Stops.
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const saved: StartStopsSwitch = { state: "on", by: OPERATOR, at: WHEN };
  const reply = Promise.withResolvers<Response>();
  globalThis.fetch = (input, init) => {
    calls.push({ url: requestUrl(input), init });
    return reply.promise;
  };
  const client = new QueryClient();
  context.after(() => { client.clear(); });
  client.setQueryData(stopQueryKeys.all(), stopsPayload());
  const observer = new MutationObserver(client, mutationOptions(client, saveStartStops));
  const pendingPromise = observer.mutate(true);
  await Promise.resolve();
  const pendingTag = switchInput(renderClient(client, renderSection));
  assert.equal(pendingTag.includes('disabled=""'), true);
  assert.equal(pendingTag.includes('checked=""'), false);

  reply.resolve(new Response(JSON.stringify({ startStops: saved }), { status: 200, headers: { "content-type": "application/json" } }));
  assert.deepEqual(await pendingPromise, saved);
  assert.equal(calls[0]?.url, START_STOPS_SWITCH_API_PATH);
  assert.equal(calls[0]?.init?.method, "POST");
  assert.equal(calls[0]?.init?.body, JSON.stringify({ enabled: true }));
  assert.equal(client.getQueryState(stopQueryKeys.all())?.isInvalidated, true);
  const savedTag = switchInput(renderClient(client, renderSection));
  assert.equal(savedTag.includes('checked=""'), true);
  assert.equal(savedTag.includes('disabled=""'), false);
  assert.match(renderClient(client, renderStops), /Starts with ordinary stops are refused/u);

  const failures: readonly (readonly [string, () => Promise<Response>, string, boolean])[] = [
    ["host 403 sentence", () => Promise.resolve(new Response(JSON.stringify({ error: "Operator sign-in required" }), { status: 403 })), "Operator sign-in required", false],
    ["host 503 sentence", () => Promise.resolve(new Response(JSON.stringify({ error: "Stops can't be read" }), { status: 503 })), "Stops can't be read", false],
    ["server error without JSON", () => Promise.resolve(new Response("bad gateway", { status: 502 })), "Change not confirmed", false],
    ["401 without JSON", () => Promise.resolve(new Response("unauthorized", { status: 401 })), "Sign in again", false],
    ["network failure", () => Promise.reject(new TypeError("fetch failed")), "Change not confirmed", false],
    ["failed change when list cannot be read", () => Promise.reject(new TypeError("fetch failed")), "Change not confirmed", true],
  ];
  for (const [label, respond, expectedError, refetchFails] of failures) {
    await assertFailedSwitchRound(label, respond, expectedError, refetchFails);
  }
});

void test("a switch change while offline ends with Change not confirmed and is not replayed when back online", async (context) => {
  const realFetch = globalThis.fetch;
  context.after(() => { globalThis.fetch = realFetch; });
  let calls = 0;
  globalThis.fetch = () => {
    calls += 1;
    return Promise.reject(new TypeError("fetch failed"));
  };
  const client = new QueryClient();
  context.after(() => { client.clear(); });
  client.setQueryData(stopQueryKeys.all(), stopsPayload());
  onlineManager.setOnline(false);
  try {
    const observer = new MutationObserver(client, mutationOptions(client, saveStartStops));
    const attempt = observer.mutate(true);
    await Promise.resolve();
    assert.equal(observer.getCurrentResult().isPaused, false);
    await assert.rejects(attempt, { message: "Change not confirmed" });
    assert.equal(calls, 1);
    onlineManager.setOnline(true);
    await Promise.resolve();
    assert.equal(calls, 1);
  } finally {
    onlineManager.setOnline(true);
  }
});

void test("Stops renders waiting pull requests and merge lifts beside tickets, and pull request stop helpers send the expected requests", async (context) => {
  const realFetch = globalThis.fetch;
  context.after(() => { globalThis.fetch = realFetch; });

  const commit = "a".repeat(40);
  const emptyMarkup = renderWithStops(renderStops, stopsPayload());
  assert.match(emptyMarkup, /No pull request waits/u);
  assert.match(emptyMarkup, /aria-label="Pull request"/u);

  const populated = renderWithStops(renderStops, stopsPayload({
    waiting: [{ ticket: "CAI-1", outcome: "not-sent", reasons: ["Blocked by CAI-2"], liftedSince: false, refused: true, workBegan: false }],
    waitingPullRequests: [{ repository: "trig-point/cairn", number: 7, targetBranch: "main", commit, reasons: ["ci-result failed"], factsAt: WHEN }],
    lifts: [{
      id: "merge-lift-1",
      subject: { kind: "merge", repository: "trig-point/cairn", number: 8, targetBranch: "release", commit },
      reasons: [{ reason: { kind: "required-check", name: "ci-result", app: 17, checkRun: 101, workflowRun: 500, answer: "failed" }, text: "ci-result failed" }],
      why: "verified flake", by: OPERATOR, at: WHEN, agentStarted: null,
    }],
  }));
  assert.match(populated, /<strong>CAI-1<\/strong>/u);
  assert.match(populated, /<strong>trig-point\/cairn#7<\/strong>/u);
  assert.match(populated, /main, aaaaaaa/u);
  assert.match(populated, /Read Dec 29, 1:15 PM ET/u);
  assert.match(populated, /<strong>trig-point\/cairn#8<\/strong>/u);
  assert.match(populated, /release, aaaaaaa/u);
  assert.match(populated, /Take back/u);
  assert.doesNotMatch(populated, /No agent started with it|Not known whether an agent started/u);

  const samplePull: PullRequestStops = {
    repository: "trig-point/cairn", number: 7,
    subject: { kind: "merge", repository: "trig-point/cairn", number: 7, targetBranch: "main", commit },
    digest: "digest-1", holds: [{ text: "ci-result failed", liftable: true }], unread: [], lifted: [],
  };
  const seen: Array<{ url: string; init: RequestInit | undefined }> = [];
  globalThis.fetch = (input, init) => {
    seen.push({ url: requestUrl(input), init });
    if (requestUrl(input).startsWith(LIFT_PULL_REQUEST_API_PATH)) {
      return Promise.resolve(new Response(JSON.stringify(samplePull), { status: 200, headers: { "content-type": "application/json" } }));
    }
    return Promise.resolve(new Response(JSON.stringify({ lift: {} }), { status: 200, headers: { "content-type": "application/json" } }));
  };
  const readResult = await loadPullStops("trig-point/cairn", 7, new AbortController().signal);
  assert.deepEqual(readResult, samplePull);
  assert.equal(seen[0]?.url, `${LIFT_PULL_REQUEST_API_PATH}?repository=trig-point%2Fcairn&number=7`);

  await savePullLift(samplePull, "verified flake");
  assert.equal(seen[1]?.url, LIFT_STOP_API_PATH);
  assert.equal(seen[1]?.init?.body, JSON.stringify({ subject: samplePull.subject, digest: "digest-1", why: "verified flake" }));

  globalThis.fetch = () => Promise.resolve(new Response(JSON.stringify({ refused: "changed" }), { status: 409 }));
  await assert.rejects(savePullLift(samplePull, "verified flake"), { message: "The stops changed, check them again" });
});
