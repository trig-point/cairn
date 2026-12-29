import assert from "node:assert/strict";
import test, { before } from "node:test";
import { createElement } from "react";
import { MutationObserver, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { START_STOPS_SWITCH_API_PATH, type LiftedStops, type StartStopsSwitch } from "@cairn/contract/lifted-stops";

import type { Stops } from "../src/features/lifted-stops/index.tsx";
import type { liftKeys as LiftKeys, setStartStops as SetStartStops } from "../src/features/lifted-stops/requests.ts";
import type {
  StartStopsSection,
  StartStopsSectionView,
  startStopsMutationOptions as StartStopsMutationOptions,
} from "../src/features/lifted-stops/StartStopsSection.tsx";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";

let renderStops: typeof Stops;
let renderSection: typeof StartStopsSection;
let renderSectionView: typeof StartStopsSectionView;
let mutationOptions: typeof StartStopsMutationOptions;
let stopQueryKeys: typeof LiftKeys;
let saveStartStops: typeof SetStartStops;

before(async () => {
  const [stops, section, requests] = await loadWebSsrModules([
    "/src/features/lifted-stops/index.tsx",
    "/src/features/lifted-stops/StartStopsSection.tsx",
    "/src/features/lifted-stops/requests.ts",
  ]);
  ({ Stops: renderStops } = stops as { Stops: typeof Stops });
  ({
    StartStopsSection: renderSection,
    StartStopsSectionView: renderSectionView,
    startStopsMutationOptions: mutationOptions,
  } = section as {
    StartStopsSection: typeof StartStopsSection;
    StartStopsSectionView: typeof StartStopsSectionView;
    startStopsMutationOptions: typeof StartStopsMutationOptions;
  });
  ({ liftKeys: stopQueryKeys, setStartStops: saveStartStops } = requests as {
    liftKeys: typeof LiftKeys;
    setStartStops: typeof SetStartStops;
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
    lifts: [],
    ...overrides,
  };
}

function renderWithStops(component: typeof renderStops | typeof renderSection, data?: LiftedStops): string {
  const client = new QueryClient();
  if (data !== undefined) client.setQueryData(stopQueryKeys.all(), data);
  try {
    return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(component)));
  } finally {
    client.clear();
  }
}

void test("Stops shows an alert when lifted stops cannot be read instead of an empty list", () => {
  assert.match(renderWithStops(renderStops, stopsPayload({ liftsState: "not-read" })), /<p role="alert">Lifted stops can(&#x27;|')t be read<\/p>/u);
  assert.doesNotMatch(renderWithStops(renderStops, stopsPayload({ liftsState: "read" })), /Lifted stops can/u);
});

void test("Stops names the switch state above the list in each of its three states", () => {
  const cases: readonly (readonly [StartStopsSwitch["state"], RegExp, boolean])[] = [
    ["on", /Starts that have to wait are refused/u, false],
    ["off", /Starts that have to wait aren(?:&#x27;|')t refused/u, false],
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
  const states: readonly (readonly [string, StartStopsSwitch, boolean, boolean, RegExp])[] = [
    ["on", { state: "on", by: OPERATOR, at: WHEN }, true, false, /Switched on by operator@cairn\.invalid, Dec 29, 1:15 PM ET/u],
    ["off", { state: "off", by: OPERATOR, at: WHEN }, false, false, /Switched off by operator@cairn\.invalid, Dec 29, 1:15 PM ET/u],
    ["never set", { state: "off", by: null, at: null }, false, false, /Never switched on/u],
    ["not-read", { state: "not-read", by: null, at: null }, false, true, /The switch can(?:&#x27;|')t be read, so starts aren(?:&#x27;|')t refused/u],
  ];
  for (const [label, startStops, checked, disabled, line] of states) {
    const markup = renderWithStops(renderSection, stopsPayload({ startStops }));
    const switchTag = /<input[^>]*role="switch"[^>]*>/u.exec(markup)?.[0] ?? "";
    assert.ok(switchTag.includes('aria-label="Refuse starts that have to wait"'), `${label}: accessible name`);
    assert.equal(switchTag.includes('checked=""'), checked, `${label}: checked`);
    assert.equal(switchTag.includes('disabled=""'), disabled, `${label}: disabled`);
    assert.match(markup, line, `${label}: status line`);
    assert.match(markup, /When to switch it on/u, `${label}: condition toggle`);
    assert.match(markup, /What it covers/u, `${label}: coverage toggle`);
  }

  const failedClient = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
  try {
    await failedClient.prefetchQuery({
      queryKey: stopQueryKeys.all(),
      queryFn: () => Promise.reject(new Error("Stops can't be read")),
    });
    const failedMarkup = renderToStaticMarkup(createElement(QueryClientProvider, { client: failedClient }, createElement(renderSection)));
    assert.match(failedMarkup, /<p[^>]*role="alert"[^>]*>Stops can(?:&#x27;|')t be read<\/p>/u);
    assert.doesNotMatch(failedMarkup, /role="switch"/u);
  } finally {
    failedClient.clear();
  }
  const loadingMarkup = renderWithStops(renderSection);
  assert.match(loadingMarkup, /Loading switch/u);
  assert.doesNotMatch(loadingMarkup, /role="switch"/u);
});

void test("setStartStops and its mutation save confirmed changes and keep the old state with the reason on refusal or no answer", async (context) => {
  const realFetch = globalThis.fetch;
  context.after(() => { globalThis.fetch = realFetch; });

  // Saved change: pending disables the switch on the old state, then success updates Settings and Stops.
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const saved: StartStopsSwitch = { state: "on", by: OPERATOR, at: WHEN };
  const reply = Promise.withResolvers<Response>();
  globalThis.fetch = (input, init) => {
    calls.push({ url: String(input), init });
    return reply.promise;
  };
  const client = new QueryClient();
  context.after(() => { client.clear(); });
  client.setQueryData(stopQueryKeys.all(), stopsPayload());
  const observer = new MutationObserver(client, mutationOptions(client, saveStartStops));
  const pendingPromise = observer.mutate(true);
  await Promise.resolve();
  assert.equal(observer.getCurrentResult().isPending, true);
  const pendingMarkup = renderToStaticMarkup(createElement(renderSectionView, {
    startStops: client.getQueryData<LiftedStops>(stopQueryKeys.all())?.startStops,
    listError: undefined,
    pending: observer.getCurrentResult().isPending,
    changeError: undefined,
    onToggle: () => undefined,
  }));
  const pendingInput = /<input[^>]*role="switch"[^>]*>/u.exec(pendingMarkup)?.[0] ?? "";
  assert.equal(pendingInput.includes('disabled=""'), true);
  assert.equal(pendingInput.includes('checked=""'), false);

  reply.resolve(new Response(JSON.stringify({ startStops: saved }), { status: 200, headers: { "content-type": "application/json" } }));
  assert.deepEqual(await pendingPromise, saved);
  assert.equal(calls[0]?.url, START_STOPS_SWITCH_API_PATH);
  assert.equal(calls[0]?.init?.method, "POST");
  assert.equal(calls[0]?.init?.body, JSON.stringify({ enabled: true }));
  assert.equal(client.getQueryState(stopQueryKeys.all())?.isInvalidated, true);
  assert.match(renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(renderSection))), /checked=""/u);
  assert.match(renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(renderStops))), /Starts that have to wait are refused/u);

  // Refused and unconfirmed changes keep the old state and report the host's sentence or "Change not confirmed".
  const failures: readonly (readonly [string, () => Promise<Response>, string, string | undefined])[] = [
    ["host 403 sentence", () => Promise.resolve(new Response(JSON.stringify({ error: "Operator sign-in required" }), { status: 403 })), "Operator sign-in required", undefined],
    ["host 503 sentence", () => Promise.resolve(new Response(JSON.stringify({ error: "Stops can't be read" }), { status: 503 })), "Stops can't be read", undefined],
    ["server error without JSON", () => Promise.resolve(new Response("bad gateway", { status: 502 })), "Change not confirmed", undefined],
    ["401 without JSON", () => Promise.resolve(new Response("unauthorized", { status: 401 })), "Sign in again", undefined],
    ["network failure", () => Promise.reject(new TypeError("fetch failed")), "Change not confirmed", undefined],
    ["failed change when list cannot be read", () => Promise.reject(new TypeError("fetch failed")), "Change not confirmed", "Stops can't be read"],
  ];
  for (const [label, respond, expectedError, listError] of failures) {
    globalThis.fetch = () => respond();
    const failClient = new QueryClient();
    try {
      failClient.setQueryData(stopQueryKeys.all(), stopsPayload({ startStops: { state: "off", by: OPERATOR, at: WHEN } }));
      const failObserver = new MutationObserver(failClient, mutationOptions(failClient, saveStartStops));
      await assert.rejects(failObserver.mutate(true), { message: expectedError }, label);
      const current = failClient.getQueryData<LiftedStops>(stopQueryKeys.all())?.startStops;
      assert.equal(current?.state, "off", `${label}: old state kept`);
      const markup = renderToStaticMarkup(createElement(renderSectionView, {
        startStops: current,
        listError,
        pending: false,
        changeError: failObserver.getCurrentResult().error?.message,
        onToggle: () => undefined,
      }));
      const switchTag = /<input[^>]*role="switch"[^>]*>/u.exec(markup)?.[0] ?? "";
      assert.equal(switchTag.includes('checked=""'), false, `${label}: switch stays off`);
      assert.equal(switchTag.includes('disabled=""'), listError !== undefined, `${label}: disabled when list failed`);
      assert.match(markup, new RegExp(`<p[^>]*role="alert"[^>]*>${expectedError.replace("'", "(?:&#x27;|')")}</p>`, "u"), `${label}: reason shown`);
      if (listError !== undefined) {
        assert.match(markup, new RegExp(`<p[^>]*role="alert"[^>]*>${listError.replace("'", "(?:&#x27;|')")}</p>`, "u"), `${label}: list error shown`);
      }
    } finally {
      failClient.clear();
    }
  }
});
