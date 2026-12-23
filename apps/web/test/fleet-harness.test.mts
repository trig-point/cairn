import assert from "node:assert/strict";
import { createElement, type ComponentType } from "react";
import test, { before } from "node:test";

import { parseFragment, serializeOuter, type DefaultTreeAdapterTypes } from "parse5";
import { renderToStaticMarkup } from "react-dom/server";

import type { AgentFeedStatusMessage } from "@cairn/contract";
import { classifyHarness, type HarnessReport } from "@cairn/contract/fleet";
import { COPY_ORIGIN, HARNESS_FIELD_LABELS, HARNESS_REASON_LABELS, HARNESS_STATE_LABELS } from "../src/shared/fleet/harness.ts";
import { updateCommands } from "../src/shared/fleet/updateCommand.ts";
import { fleetSettingsView } from "../src/features/settings/fleet/model.ts";
import type { FleetRailProps } from "../src/features/fleet/types.ts";
import type { FleetSettingsSectionProps } from "../src/features/settings/fleet/FleetSettingsSection.tsx";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";

type HarnessStatus = NonNullable<AgentFeedStatusMessage["harness"]>;

let settingsModule!: { FleetSettingsSection: ComponentType<FleetSettingsSectionProps> };
let railModule!: { FleetRail: ComponentType<FleetRailProps> };
// Through Vite, which supplies the download address the view reads.
let builtModel!: { fleetSettingsView: typeof fleetSettingsView };

before(async function setupHarnessModules() {
  [settingsModule, railModule, builtModel] = await loadWebSsrModules([
    "/src/features/settings/fleet/FleetSettingsSection.tsx",
    "/src/features/fleet/components/FleetRail.tsx",
    "/src/features/settings/fleet/model.ts",
  ]) as [typeof settingsModule, typeof railModule, typeof builtModel];
}, { timeout: WEB_TEST_HANG_CEILING_MS });

const report: HarnessReport = {
  cairn: { status: "read", value: { version: "0.1.0", build: "f00fbd88d4a1c3c7b5d2d6c0e0f1a2b3c4d5e6f7", generation: 1290 } },
  claudeConfig: { status: "read", value: { commit: "d7e4deab0e9f1c50d19ded295d2795861ca51fd1", generation: 711, dirty: false } },
  claudeCode: { status: "read", value: { version: "2.1.296" } },
  codex: { status: "read", value: { version: "0.161.0" } },
  codexConfig: { status: "read", value: { commit: "f76bfda1fe9fa8327042c405cad1eada39a319b3", generation: 40, dirty: true } },
  routing: { claude: { status: "read", value: { kind: "not-set" } }, codex: { status: "read", value: { kind: "endpoint", host: "127.0.0.1", port: 2455 } } },
};

const current = { state: "current" } as const;
const allCurrent: HarnessStatus = { report, freshness: "current", drift: { cairn: current, claudeConfig: current, claudeCode: current, codex: current } };

void test("the field and copy origin label tables hold exactly the expected entries", () => {
  const expected = { cairn: "Cairn", claudeConfig: "Claude config", claudeCode: "Claude Code", codex: "Codex" };
  assert.deepEqual({ ...HARNESS_FIELD_LABELS }, expected);
  assert.deepEqual({ ...COPY_ORIGIN }, { pane: "Pane", service: "Service", both: "Pane and service" });
});

void test("the state label table holds exactly the five states", () => {
  const expected = { current: "Current", behind: "Behind", ahead: "Ahead", differs: "Differs", unknown: "Unknown" };
  assert.deepEqual({ ...HARNESS_STATE_LABELS }, expected);
});

void test("the reason label table holds exactly the eleven reason codes", () => {
  const expected = {
    "not-installed": "Not installed",
    "not-a-checkout": "Not a checkout",
    "not-tracked": "Not tracked",
    "not-a-release": "Not a release",
    "git-missing": "Git missing",
    "command-failed": "Could not read",
    "timed-out": "Timed out",
    unparsed: "Unreadable",
    "not-reported": "Not reported",
    "reference-unknown": "Host not reported",
    "local-changes": "Local changes",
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

void test("only a machine whose Cairn is behind gets both commands, each for the host's exact build", () => {
  const release = (build: string, generation: number): HarnessReport => (
    { ...report, cairn: { status: "read", value: { version: "0.1.0", build, generation } } }
  );
  const hostBuild = "a".repeat(40);
  const bootstrapName = ["cairn-bootstrap-{build}", "tar", "gz"].join(".");
  const older = release("b".repeat(40), 1289);
  const commandsFor = (hostReport: HarnessReport, memberReport: HarnessReport) => updateCommands(
    { machine: "member", feed: "live", since: null, harness: { report: memberReport, freshness: "current", drift: classifyHarness(hostReport, memberReport) } },
    { machine: "host", isHost: true, feed: "live", since: null, harness: { report: hostReport, freshness: "current", drift: classifyHarness(hostReport, hostReport) } },
    "https://downloads/build-{build}/" + bootstrapName,
  );
  const host = release(hostBuild, 1290);

  const commands = commandsFor(host, older);
  for (const command of [commands?.macos, commands?.windows]) {
    assert.ok(command?.includes(`'https://downloads/build-${hostBuild}/cairn-bootstrap-${hostBuild}.tar.gz'`), command);
    assert.doesNotMatch(command ?? "", /\{build\}|--restart-herdr|--ref|--downloads/u);
  }
  assert.equal(commandsFor(host, host), null, "same build");
  assert.equal(commandsFor(older, host), null, "ahead");
  assert.equal(commandsFor(host, { ...host, claudeCode: { status: "read", value: { version: "2.0.0" } } }), null, "only another field differs");
  assert.equal(commandsFor(release("v0.1.0", 1290), older), null, "host build is not a commit");

  const feedFor = (machine: string, memberReport: HarnessReport) => ({
    machine, feed: "live" as const, since: null,
    harness: { report: memberReport, freshness: "current" as const, drift: classifyHarness(host, memberReport) },
  });
  const hostFeed = { ...feedFor("the-host", host), isHost: true as const };
  const shown = (member: HarnessReport, selected: string) => {
    const feeds = [hostFeed, feedFor("member", member)];
    const view = builtModel.fleetSettingsView(feeds);
    return [
      renderToStaticMarkup(createElement(railModule.FleetRail, { machineFeeds: feeds, rows: [] })),
      renderToStaticMarkup(createElement(settingsModule.FleetSettingsSection, { view, initialScope: selected })),
    ];
  };
  for (const markup of shown(older, "member")) {
    assert.match(markup, /Copy Cairn update command:.*data-update-system="macos">macOS<.*data-update-system="windows">Windows</u);
  }
  const none = [...shown(older, "the-host").slice(1), ...shown(release("c".repeat(40), 1291), "member")];
  for (const markup of none) assert.doesNotMatch(markup, /data-update-system/u);
});
