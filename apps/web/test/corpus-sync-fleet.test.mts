import assert from "node:assert/strict";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import test, { before } from "node:test";
import type { AgentFeedStatusMessage } from "@cairn/contract";
import { reduceFleetMessage } from "../src/shared/fleet/liveMapper.ts";
import { LiveFleetSource } from "../src/shared/fleet/liveSource.ts";
import { FleetSourceProvider, useUnreachableCorpusHost } from "../src/shared/fleet/source.ts";
import type { FleetSnapshot } from "../src/shared/fleet/model.ts";
import type { MachineFeedsStripProps } from "../src/shared/components/MachineFeedsStrip.tsx";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";

let machineFeedsStripModule!: { MachineFeedsStrip: ComponentType<MachineFeedsStripProps> };

before(async function loadMachineFeedsStrip() {
  [machineFeedsStripModule] = await loadWebSsrModules([
    "/src/shared/components/MachineFeedsStrip.tsx",
  ]) as [{ MachineFeedsStrip: ComponentType<MachineFeedsStripProps> }];
}, { timeout: WEB_TEST_HANG_CEILING_MS });

function emptySnapshot(): FleetSnapshot {
  return {
    agents: [],
    feeds: [],
    departures: [],
    transport: { state: "connecting", since: null, reason: null },
  };
}

function feedStatus(overrides: Partial<AgentFeedStatusMessage> = {}): AgentFeedStatusMessage {
  return {
    type: "agent.feed.status",
    nodeId: "canonical",
    status: "feed-available",
    ...overrides,
  };
}

void test("the fleet strip names reader failures and clears missing or disconnected health", () => {
  let snapshot = emptySnapshot();
  for (const state of ["restarting", "failing", "ready"] as const) {
    snapshot = reduceFleetMessage(snapshot, feedStatus({ corpusHelper: { state, exitsInWindow: state === "failing" ? 3 : 0 } }), "2026-11-12T05:00:00.000Z");
    const markup = renderToStaticMarkup(createElement(machineFeedsStripModule.MachineFeedsStrip, { feeds: snapshot.feeds }));
    if (state === "ready") assert.doesNotMatch(markup, /corpus-helper-status/u);
    else assert.match(markup, new RegExp(`>Corpus reader ${state}<`, "u"));
  }
  const source = new LiveFleetSource({ initialSnapshot: snapshot });
  source.markTransportUnavailable();
  assert.equal(source.snapshot().feeds[0]?.corpusHelper, undefined);
  for (const message of [feedStatus(), feedStatus({ status: "feed-unavailable", corpusHelper: { state: "failing", exitsInWindow: 3 } })]) {
    snapshot = reduceFleetMessage(snapshot, message, "2026-11-12T05:00:00.000Z");
    assert.equal(snapshot.feeds[0]?.corpusHelper, undefined);
  }
});

void test("the member strip names its unreachable corpus host and clears on recovery or reset", () => {
  const source = new LiveFleetSource();
  const HostReading = () => createElement("span", null, useUnreachableCorpusHost("corpus-host"));
  const corpus = () => renderToStaticMarkup(createElement(FleetSourceProvider, { source, children: createElement(HostReading) }));
  source.receive(feedStatus({ nodeId: "member", corpusHost: { nodeId: "corpus-host", state: "host-unreachable" } }));
  const markup = () => renderToStaticMarkup(createElement(machineFeedsStripModule.MachineFeedsStrip, { feeds: source.snapshot().feeds }));
  assert.match(markup(), /host-unreachable · corpus-host/u);
  assert.match(corpus(), />corpus-host</u);
  source.receive(feedStatus({ nodeId: "member", corpusHost: null }));
  assert.doesNotMatch(markup(), /host-unreachable/u);
  assert.doesNotMatch(corpus(), /corpus-host/u);
  source.receive(feedStatus({ nodeId: "member", corpusHost: { nodeId: "corpus-host", state: "host-unreachable" } }));
  source.markTransportUnavailable();
  assert.doesNotMatch(markup(), /host-unreachable/u);
  assert.doesNotMatch(corpus(), /corpus-host/u);
});
