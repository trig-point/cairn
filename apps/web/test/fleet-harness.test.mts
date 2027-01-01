import assert from "node:assert/strict";
import { createElement, type ComponentType } from "react";
import test, { before } from "node:test";

import { parseFragment, serializeOuter, type DefaultTreeAdapterTypes } from "parse5";
import { renderToStaticMarkup } from "react-dom/server";

import type { AgentFeedStatusMessage } from "@cairn/contract";
import type { HarnessReport } from "@cairn/contract/fleet";
import { COPY_ORIGIN, HARNESS_FIELD_LABELS, HARNESS_REASON_LABELS, HARNESS_STATE_LABELS } from "../src/shared/fleet/harness.ts";
import { fleetSettingsView } from "../src/features/settings/fleet/model.ts";
import { reduceFleetMessage } from "../src/shared/fleet/liveMapper.ts";
import type { FleetRailProps } from "../src/features/fleet/types.ts";
import type { FleetSettingsSectionProps } from "../src/features/settings/fleet/FleetSettingsSection.tsx";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";

type HarnessStatus = NonNullable<AgentFeedStatusMessage["harness"]>;

let settingsModule!: { FleetSettingsSection: ComponentType<FleetSettingsSectionProps> };
let railModule!: { FleetRail: ComponentType<FleetRailProps> };

before(async function setupHarnessModules() {
  [settingsModule, railModule] = await loadWebSsrModules([
    "/src/features/settings/fleet/FleetSettingsSection.tsx",
    "/src/features/fleet/components/FleetRail.tsx",
  ]) as [typeof settingsModule, typeof railModule];
}, { timeout: WEB_TEST_HANG_CEILING_MS });

const report: HarnessReport = {
  cairn: { status: "read", value: { version: "0.1.0", build: "f00fbd88d4a1c3c7b5d2d6c0e0f1a2b3c4d5e6f7", generation: 1290 } },
  agentConfig: { status: "read", value: { result: "success", commit: "d7e4deab0e9f1c50d19ded295d2795861ca51fd1", time: "2026-12-26T21:27:00.000Z", reason: "Installation current." } },
  claudeCode: { status: "read", value: { version: "2.1.296" } },
  codex: { status: "read", value: { version: "0.161.0" } },
  routing: { claude: { status: "read", value: { kind: "not-set" } }, codex: { status: "read", value: { kind: "endpoint", host: "127.0.0.1", port: 2455 } } },
};

const current = { state: "current" } as const;
const allCurrent: HarnessStatus = { report, freshness: "current", drift: { cairn: current, agentConfig: current, claudeCode: current, codex: current } };

void test("the field and copy origin label tables hold exactly the expected entries", () => {
  const expected = { cairn: "Harborwall", agentConfig: "Agent config", claudeCode: "Claude Code", codex: "Codex" };
  assert.deepEqual({ ...HARNESS_FIELD_LABELS }, expected);
  assert.deepEqual({ ...COPY_ORIGIN }, { pane: "Pane", service: "Service", both: "Pane and service" });
});

void test("the state label table holds exactly the six states", () => {
  const expected = { current: "Current", behind: "Behind", ahead: "Ahead", differs: "Differs", unknown: "Unknown", failed: "Failed" };
  assert.deepEqual({ ...HARNESS_STATE_LABELS }, expected);
});

void test("the reason label table holds exactly the twelve reason codes", () => {
  const expected = {
    "not-installed": "Not installed",
    "not-a-release": "Not a release",
    "command-failed": "Could not read",
    "timed-out": "Timed out",
    unparsed: "Unreadable",
    "not-reported": "Not reported",
    "reference-unknown": "Host not reported",
    "local-changes": "Local changes",
    "report-stale": "Report is stale",
    "head-unknown": "Master not read",
    "head-older": "Synced after master was read",
    "sync-old": "Last sync is old",
  };
  assert.deepEqual(Object.fromEntries(HARNESS_REASON_LABELS), expected);
});

const reportWithSources: HarnessReport = {
  ...report,
  codex: {
    ...report.codex, source: "pane", path: "/opt/member/bin/codex",
    alternates: [{ path: "/usr/bin/codex", origin: "service", version: { status: "read", value: { version: "0.150.0" } } }],
    alternatesTruncated: { total: 9 },
  },
  muse: { status: "read", value: { version: "1.2.3" }, alternates: [] },
  agy: {
    status: "read", value: { version: "1.6.1" }, source: "pane", path: "/opt/member/bin/agy",
    alternates: [{ path: "/usr/bin/agy", origin: "service", version: { status: "read", value: { version: "1.5.0" } } }],
  },
};

function renderHarness(harness: HarnessStatus): string {
  const view = fleetSettingsView([{ machine: "member", harness }]);
  return renderToStaticMarkup(createElement(settingsModule.FleetSettingsSection, { view, initialScope: "member" }));
}

function harnessRow(markup: string, label: string): string {
  type Element = DefaultTreeAdapterTypes.Element;
  function findList(parent: DefaultTreeAdapterTypes.ParentNode): Element | undefined {
    for (const child of parent.childNodes) {
      if (!("tagName" in child)) continue;
      if (child.tagName === "ul" && child.attrs.some((attr) => attr.name === "data-harness-versions")) return child;
      const list = findList(child);
      if (list !== undefined) return list;
    }
    return undefined;
  }
  const list = findList(parseFragment(markup));
  assert.ok(list, "Versions list");
  const row = list.childNodes.find((child) => "tagName" in child && child.tagName === "li"
    && serializeOuter(child).includes(`>${label}</span>`));
  assert.ok(row, `${label} row`);
  return serializeOuter(row);
}

void test("Fleet shows the pane copy before service alternates and gives the total", () => {
  const markup = renderHarness({ ...allCurrent, report: reportWithSources });
  const codex = harnessRow(markup, "Codex");
  assert.match(codex, /0\.161\.0.*>Pane<.*\/opt\/member\/bin\/codex.*Other copies \(9 total\)/u);
  assert.match(codex, /<li[^>]*><span[^>]*>\/usr\/bin\/codex<\/span><span>0\.150\.0<\/span><span>Service<\/span><\/li>/u);
});

void test("Fleet distinguishes unchecked copies from none and shows Muse", () => {
  const markup = renderHarness({ ...allCurrent, report: reportWithSources });
  assert.match(markup, /Claude Code.*Other copies: Not checked/u);
  assert.match(markup, />Muse<.*1\.2\.3.*Other copies: None/u);
});

void test("Fleet shows Gemini's version, source and other copies, and says when none is reported", () => {
  const gemini = harnessRow(renderHarness({ ...allCurrent, report: reportWithSources }), "Gemini");
  assert.match(gemini, /1\.6\.1.*>Pane<.*\/opt\/member\/bin\/agy.*Other copies/u);
  assert.match(gemini, /<li[^>]*><span[^>]*>\/usr\/bin\/agy<\/span><span>1\.5\.0<\/span><span>Service<\/span><\/li>/u);
  assert.match(harnessRow(renderHarness(allCurrent), "Gemini"), />Not reported</u);
});

void test("Fleet shows the service reason beside the compared state", () => {
  const markup = renderHarness({
    ...allCurrent,
    drift: { ...allCurrent.drift, claudeCode: { state: "behind", reason: "service-sourced" } },
  });
  assert.match(harnessRow(markup, "Claude Code"), />Behind<.*2\.1\.296.*>Service reading</u);
});

void test("the Agent config row shows a failed sync as failed, never as installed", () => {
  const failed: HarnessReport = { ...report, agentConfig: { status: "read", value: { result: "failed", commit: "d7e4deab0e9f1c50d19ded295d2795861ca51fd1", time: "2026-12-26T21:27:00.000Z", reason: "install refused" } } };
  const row = harnessRow(renderHarness({ ...allCurrent, report: failed, drift: { ...allCurrent.drift, agentConfig: { state: "failed" } } }), "Agent config");
  assert.match(row, />Failed<.*Sync of d7e4dea failed Dec 26, 4:27 PM ET: install refused/u);
  assert.doesNotMatch(row, /synced/u);
  assert.match(harnessRow(renderHarness(allCurrent), "Agent config"), />Current<.*d7e4dea, synced Dec 26, 4:27 PM ET/u);
});

void test("the badge says behind master or agent config sync failed, not software out of date", () => {
  const badge = (drift: Partial<HarnessStatus["drift"]>) => renderToStaticMarkup(createElement(railModule.FleetRail, { rows: [],
    machineFeeds: [{ machine: "member", feed: "live", since: null, harness: { ...allCurrent, drift: { ...allCurrent.drift, ...drift } } }] }));
  const behind = badge({ agentConfig: { state: "behind" } });
  assert.match(behind, /title="Agent config d7e4dea, behind master"[^>]*>member: behind master/u);
  assert.doesNotMatch(behind, /software out of date/u);
  assert.match(badge({ agentConfig: { state: "failed" } }), />member: agent config sync failed/u);
  assert.match(badge({ cairn: { state: "behind" } }), />member: software out of date/u);
  assert.doesNotMatch(badge({ agentConfig: { state: "unknown", reason: "head-unknown" } }), /member:/u);
  for (const [state, words] of [["behind", "Behind master"], ["failed", "Agent config sync failed"]] as const) {
    assert.match(renderHarness({ ...allCurrent, drift: { ...allCurrent.drift, agentConfig: { state } } }), new RegExp(`data-drift-marker=""[^>]*>${words}<`, "u"));
  }
});

void test("the machine's line and its settings offer the host's command, and nothing without one", () => {
  const feeds = (updateCommand?: string) => [{ machine: "member", feed: "unreachable" as const, since: null, ...(updateCommand === undefined ? {} : { updateCommand }) }];
  const shown = (updateCommand?: string) => [
    renderToStaticMarkup(createElement(railModule.FleetRail, { machineFeeds: feeds(updateCommand), rows: [] })),
    renderToStaticMarkup(createElement(settingsModule.FleetSettingsSection, { view: fleetSettingsView(feeds(updateCommand)), initialScope: "member" })),
  ];
  for (const markup of shown("sh install.sh")) assert.match(markup, />Copy update command</u);
  for (const markup of shown()) assert.doesNotMatch(markup, /update command/u);
});

void test("the host's settings row says a build is available, or which machine to update first", () => {
  const shown = (hostUpdate: { build: string; updateFirst?: string[]; unchecked?: string[] }) => renderToStaticMarkup(createElement(settingsModule.FleetSettingsSection,
    { view: fleetSettingsView([{ machine: "host", feed: "live" as const, hostUpdate }]), initialScope: "host" }));
  assert.match(shown({ build: "abcdef1".padEnd(40, "0"), unchecked: ["spare"] }), />Update available abcdef1, spare not checked</u);
  assert.match(shown({ build: "abcdef1".padEnd(40, "0"), updateFirst: ["attic"] }), />Update attic first</u);
});

void test("a build in the host's status message reaches its settings row", () => {
  const empty = { agents: [], feeds: [], departures: [], transport: { state: "live" as const, since: null, reason: null } };
  const message: AgentFeedStatusMessage = {
    type: "agent.feed.status",
    nodeId: "host",
    status: "feed-available",
    hostUpdate: { build: "abcdef1".padEnd(40, "0") },
  };
  const snapshot = reduceFleetMessage(empty, message, "2026-12-27T00:00:00.000Z");
  assert.match(renderToStaticMarkup(createElement(settingsModule.FleetSettingsSection, { view: fleetSettingsView(snapshot.feeds), initialScope: "host" })), />Update available abcdef1</u);
});
