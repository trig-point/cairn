import { directorForLegacyPeer, groupFleetAgents } from "@cairn/contract";

import assert from "node:assert/strict";
import { createElement, type ComponentType } from "react";
import test, { after, before, type TestContext } from "node:test";

import type { FleetRailGroupsRequestMessage, FleetRailGroupsSnapshotMessage, ServerMessage } from "@cairn/contract";
import { chromium, type Browser, type BrowserContextOptions, type Page } from "playwright";

import { renderToStaticMarkup } from "react-dom/server";

import { Crown, Shield } from "lucide-react";

import { ROLE_MARKS } from "../src/shared/fleet/roleMarks.ts";
import type { RailGroup } from "../src/features/fleet/railGroups.ts";
import type { RailGroupsRead } from "../src/features/fleet/state/railGroupsStore.ts";
import type { RailGroupsControls } from "../src/features/fleet/state/useRailGroups.ts";
import type { FleetRailProps } from "../src/features/fleet/types.ts";
import type { AgentRow, MachineFeed } from "../src/shared/fleet/model.ts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";
import { measureTouchTargets } from "./support/touch-targets.mts";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";

const ceiling = { timeout: WEB_TEST_HANG_CEILING_MS };
let railModule!: { FleetRail: ComponentType<FleetRailProps> };

before(async function setupRailModule() {
  [railModule] = await loadWebSsrModules([
    "/src/features/fleet/components/FleetRail.tsx",
  ]) as [{ FleetRail: ComponentType<FleetRailProps> }];
}, ceiling);

function agent(id: string, name: string, overrides: Partial<AgentRow> = {}): AgentRow {
  return {
    id,
    name,
    agentName: name,
    machine: "mac",
    parentId: null,
    sessionId: `session-${id}`,
    paneId: `pane-${id}`,
    questionId: null,
    liveness: "live",
    assignment: "waiting",
    quietSeconds: 3,
    asOf: null,
    feed: "live",
    ...overrides,
  };
}

const feeds: MachineFeed[] = [{ machine: "mac", feed: "live", since: null }];

function controls(read: RailGroupsRead, overrides: Partial<RailGroupsControls["snapshot"]> = {}): RailGroupsControls {
  return {
    snapshot: { read, writable: true, notSaved: false, ...overrides },
    apply: () => undefined,
  };
}

function withGroups(groups: readonly RailGroup[]): RailGroupsControls {
  return controls({ kind: "valid", document: { version: 2, revision: 1, groups } });
}

function render(rows: readonly AgentRow[], railGroups?: RailGroupsControls, props: Partial<FleetRailProps> = {}): string {
  return renderToStaticMarkup(createElement(railModule.FleetRail, {
    ...props,
    rows,
    machineFeeds: feeds,
    ...(railGroups === undefined ? {} : { railGroups }),
  }));
}

function sectionMarkup(markup: string, groupId: string): string {
  const start = markup.indexOf(`data-rail-group="${groupId}"`);
  assert.notEqual(start, -1, `${groupId} renders`);
  return markup.slice(start, markup.indexOf("</section>", start));
}

const flakeId = "3e8a6f51-4c7d-4f9e-b1a2-ad9e8f7a6152";
const fleet = [
  agent("term_1", "claude-cairn-orch", { role: "orchestrator" }),
  agent("term_6", "test-flake-ts", { assignment: "question", liveness: "unknown", cairnAgentId: flakeId }),
  agent("term_7", "scratch"),
];

void test("a collapsed group shows its count and a Needs You badge, and hides its rows", ceiling, () => {
  const unknownId = "12f1ecc8-391a-4334-86ca-bdd60fd78eb7";
  const unknown = agent("term_unknown", "unreadable", {
    assignment: "unknown", inputUnknownReason: "prompt-unrecognized", cairnAgentId: unknownId,
  });
  const markup = render([...fleet, unknown], withGroups([
    { id: "g-cg", name: "acme web", memberIds: [flakeId, unknownId], expanded: false },
  ]));
  const section = sectionMarkup(markup, "g-cg");
  assert.match(section, /aria-expanded="false"/);
  assert.match(section, /2 agents</);
  assert.match(section, /data-rail-group-needs-you="1"[^>]*>1 needs you</);
  assert.doesNotMatch(section, /data-agent-name="test-flake-ts"/);
  assert.equal(markup.match(/data-agent-name="test-flake-ts"/gu)?.length ?? 0, 0);
});

void test("a member not in the roster renders nothing and stays in the document, and an empty group still renders", ceiling, () => {
  const absentId = "4f9b7a62-5d8e-4a0f-82b3-be0f9a8b7263";
  const railGroups = withGroups([
    { id: "g-gone", name: "paused work", memberIds: [absentId], expanded: true },
    { id: "g-empty", name: "cairn", memberIds: [], expanded: true },
  ]);
  const markup = render(fleet, railGroups);
  const gone = sectionMarkup(markup, "g-gone");
  assert.match(gone, />paused work</);
  assert.doesNotMatch(gone, /data-agent-name=/);
  assert.match(sectionMarkup(markup, "g-empty"), />cairn</);
  assert.equal(markup.match(/data-agent-name="(claude-cairn-orch|test-flake-ts|scratch)"/gu)?.length, 3, "every live row still renders once");
  const read = railGroups.snapshot.read;
  assert.deepEqual(read.kind === "valid" ? read.document.groups[0]?.memberIds : undefined, [absentId]);
});

const director = agent("director", "release-director", { role: "director" });
const orchestrator = agent("orchestrator", "web-orch", { role: "orchestrator" });
const linkedOrchestrator = { ...orchestrator, parentRef: { kind: "name", node: "mac", name: director.name } } as const;
const lane = agent("lane", "web-lane", { parentRef: { kind: "name", node: "mac", name: orchestrator.name } });

// Test contract corrected because: CAI-7167 keeps the lane counts on an open card, and the card's word speaks only of itself.
void test("a card counts its lanes open or closed, and its own word speaks only of itself", ceiling, () => {
  const rows: AgentRow[] = [
    { ...orchestrator, agentKind: "claude", livePermissionMode: "bypass" },
    { ...lane, assignment: "working" },
  ];
  const collapsed = render(rows, undefined, { expandedGroupIds: [] });
  const expanded = render(rows);

  assert.doesNotMatch(collapsed, /data-agent-name="web-lane"/u);
  assert.match(expanded, /data-agent-name="web-lane"/u);
  for (const markup of [collapsed, expanded]) {
    assert.match(markup, />1 live</u);
    assert.match(markup, /title="idle">idle</u);
    assert.match(markup, /class="fleet-rail__bypass-mark" data-drop="0">Bypass</u);
    assert.doesNotMatch(markup, /lanes? working/u);
  }
});

void test("the rail nests an orchestrator and its lane under their director", ceiling, () => {
  const markup = render([lane, linkedOrchestrator, director]);
  assert.match(markup, /<section aria-label="release-director"[^>]*>(?:(?!<\/section>)[\s\S])*<section aria-label="web-orch"[^>]*>(?:(?!<\/section>)[\s\S])*data-agent-name="web-lane"/u);
  assert.equal(markup.match(/data-agent-name="web-orch"/gu)?.length, 1);
});

void test("an orchestrator without a director keeps its lane", ceiling, () => {
  assert.match(render([lane, orchestrator]), /<section aria-label="web-orch"[^>]*>(?:(?!<\/section>)[\s\S])*data-agent-name="web-lane"/u);
});

void test("a director without orchestrators has an empty group", ceiling, () => {
  assert.match(render([director]), /<section aria-label="release-director"[^>]*>(?:(?!<section|group-box__lanes)[\s\S])*>Director<(?:(?!<section|group-box__lanes)[\s\S])*<\/section>/u);
});

void test("a director and an orchestrator carry their symbol and word, a lane neither", ceiling, () => {
  // Written out by hand: the table must hold these pairs and no other.
  assert.deepEqual(Object.entries(ROLE_MARKS).map(([role, { word, Icon }]) => [role, word, Icon]), [["director", "Director", Crown], ["orchestrator", "Orchestrator", Shield]]);
  const markup = render([{ ...lane, role: "lane" }, linkedOrchestrator, director]);
  const marks = [...markup.matchAll(/<span class="role-mark" title="(\w+)"><svg[^>]*lucide-(\w+)[^>]*aria-hidden="true"[\s\S]*?<\/svg><span class="fleet-rail__hidden-text">(\w+)<\/span>/gu)];
  assert.deepEqual(marks.map((mark) => mark.slice(1)), [["Director", "crown", "Director"], ["Orchestrator", "shield", "Orchestrator"]]);
  // The name is read before the symbol's word.
  assert.match(markup, />release-director<\/span>(?:(?!<\/button>)[\s\S])*title="Director"/u);
  // The row's own hover says the word too: the symbol's hover is outside the button.
  assert.match(markup, /title="[^"]*\nDirector"/u);
  assert.match(markup, /title="[^"]*\nOrchestrator"/u);
  // A parent that is not there is drawn from its lane's word of it, so no role is known.
  const orphan = render([{ ...lane, parentRef: { kind: "name", node: "mac", name: "gone-orch" } }]);
  assert.match(orphan, /<section aria-label="gone-orch \(mac\)"/u);
  assert.doesNotMatch(orphan, /role-mark|title="[^"]*\nOrchestrator"/u);
});

void test("a card's dot is wholly inside its card, off the arrow's button, and every name keeps one column", ceiling, async () => {
  for (const hasTouch of [false, true]) {
    for (const zoom of [1, 1.5]) {
      const where = `${hasTouch ? "touch" : "mouse"} at ${zoom}`;
      const page = await openSizedRail(180, zoom, sizedRows, hasTouch);
      try {
        const cards = await page.locator(".fleet-rail__group-header:has(.fleet-rail__card-dot:not(.fleet-rail__card-dot--spare) .fleet-rail__state-dot)").evaluateAll((headers) => headers.map((header) => {
          const box = (selector: string) => header.querySelector(selector)?.getBoundingClientRect();
          return { id: header.querySelector("[data-agent-id]")!.getAttribute("data-agent-id"), left: header.getBoundingClientRect().left,
            arrow: box(".fleet-rail__group-toggle")!.right, row: box(".fleet-rail__group-row")!.left, dot: box(".fleet-rail__state-dot")!.left, dotEnd: box(".fleet-rail__state-dot")!.right,
            mark: box(".role-symbol")!.left, markEnd: box(".role-symbol")!.right, name: box(".fleet-rail__row-name")!.left };
        }));
        assert.deepEqual(cards.map((card) => card.id), ["boss", "deep", "unread"], where);
        for (const card of cards) {
          assert.ok(card.left <= card.dot && card.arrow <= card.dot + 0.1, `${where}, ${card.id}: dot at ${card.dot}, card at ${card.left}, arrow's button ends at ${card.arrow}`);
          assert.ok(card.dotEnd <= card.mark + 0.1 && card.markEnd <= card.name + 0.1, `${where}, ${card.id}: dot, symbol, name`);
        }
        // The selected card draws its 2 px bar at the row button's left edge.
        for (const card of cards) assert.ok(card.dot - card.row >= 1.95, `${where}, ${card.id}: dot at ${card.dot}, row button at ${card.row}`);
        const names = await Promise.all(["boss", "unread", "term_e"].map(async (agentId) =>
          Math.round((await page.locator(`[data-agent-id="${agentId}"] .fleet-rail__row-name:not(.fleet-rail__hidden-text)`).boundingBox())!.x)));
        assert.equal(new Set(names).size, 1, `${where}: names begin at ${names.join(", ")}`);
      } finally {
        await page.context().close();
      }
    }
  }
});

void test("the rail keeps legacy director roles flattened", ceiling, () => {
  const legacy = directorForLegacyPeer({ ...director, parentAgentId: null });
  const markup = render([lane, linkedOrchestrator, legacy]);
  assert.match(markup, /<section aria-label="release-director"[^>]*>(?:(?!<section|<\/section>)[\s\S])*data-agent-name="web-orch"/u);
  assert.doesNotMatch(markup, /<section aria-label="web-orch"|>Director</u);
});

void test("the shared grouping default retains the flat director group", ceiling, () => {
  const rows = [lane, linkedOrchestrator, director];
  assert.equal(JSON.stringify(groupFleetAgents(rows, assert.fail)), JSON.stringify([
    { id: "mac::name:release-director", orchestrator: director, lanes: [lane, linkedOrchestrator] },
  ]));
});

void test("a collapsed director shows nested question and stale alerts", ceiling, () => {
  const staleLane = { ...lane, feed: "dropped", assignment: "question", questionId: "open-question" } as const;
  // Test contract corrected because: CAI-7167 counts a lane once, by its row word, so a stale lane is not also a question.
  const asking = { ...lane, id: "term_asking", name: "asking-lane", assignment: "question", questionId: "live-question" } as const;
  const markup = render([staleLane, asking, linkedOrchestrator, director], undefined, { expandedGroupIds: [] });
  assert.match(markup, />1 question</u);
  assert.match(markup, />1 stale</u);
  // Test contract corrected because: CAI-7167 removes the frozen tag; the stale count says it.
  assert.doesNotMatch(markup, />frozen</u);
  assert.doesNotMatch(markup, /data-agent-name="web-lane"/u);
  const blocked = render([{ ...linkedOrchestrator, assignment: "blocked" }, director], undefined, { expandedGroupIds: [] });
  assert.match(blocked, />1 blocked</u);
});

void test("a collapsed director counts a lane two levels down once", ceiling, () => {
  const markup = render([lane, linkedOrchestrator, director], undefined, { expandedGroupIds: [] });
  assert.match(markup, />1 lane:</u);
});

let browser: Browser;
before(async () => { browser = await chromium.launch(); }, ceiling);
after(async () => { await browser.close(); }, ceiling);

declare global {
  interface Window {
    railGrace: { drop: () => Promise<void>; raceDrop: () => Promise<void>; reconnectEmpty: () => Promise<void>; reconnectGroup: () => Promise<void>; sent: () => number; refresh: () => Promise<void>; offscreenEmpty: () => Promise<void>; update: (expanded: boolean) => Promise<void> };
    nameFieldDrop: {
      drop: () => Promise<void>;
      reconnect: () => Promise<void>;
      reconnectAndDrop: () => Promise<void>;
      pending: () => Promise<void>;
      fresh: () => Promise<void>;
      sentCount: () => number;
    };
    railWire: {
      readonly sent: FleetRailGroupsRequestMessage[];
      readonly opened: string[];
      readonly reply: (frame: ServerMessage) => void;
      readonly show: (rows: readonly AgentRow[]) => void;
    };
  }
}

interface RailHarness {
  readonly act: (callback: () => void) => Promise<void>;
  readonly RailGroupsStore: typeof import("../src/features/fleet/state/railGroupsStore.ts").RailGroupsStore;
  readonly RailGroupsContext: { readonly Provider: unknown };
  readonly RailWithGroups: unknown;
  readonly FleetRail: unknown;
  readonly createElement: (type: unknown, props?: unknown, ...children: unknown[]) => unknown;
  readonly createRoot: (container: HTMLElement) => { readonly render: (children: unknown) => void };
}

const id = (digit: string) => `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`;
const [first, away, second, last] = [id("1"), id("2"), id("3"), id("4")];
const laneOf = (laneId: string, name: string) => agent(laneId, name, { parentRef: { kind: "name", node: "mac", name: "web-orch" } });
const orderedRows = [
  agent("term_a", "api-orch", { role: "orchestrator", cairnAgentId: first }),
  agent("term_b", "web-orch", { role: "orchestrator", cairnAgentId: second }),
  laneOf("term_c", "web-lane-one"),
  laneOf("term_d", "web-lane-two"),
  agent("term_e", "scratch", { cairnAgentId: last }),
];
/** A group that also holds a member the page does not show. */
const storedGroup = { id: "g", name: "example", memberIds: [first, away, second, last], expanded: true };

/** The rail with one named group, on a host the test answers by hand. */
async function openRail(context: BrowserContextOptions = {}, groups: FleetRailGroupsSnapshotMessage["groups"] = [storedGroup], rows: readonly AgentRow[] = orderedRows, railWidth?: number): Promise<Page> {
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 }, ...context })).newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  const origin = sharedWebTestServerUrl();
  await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  await page.goto(`${origin}/`);
  await page.evaluate(async ({ origin, rows, machineFeeds, groups, railWidth }) => {
    const harness = await import(`${origin}/rail-groups-browser-harness.js`) as RailHarness;
    const { RailRowMenu } = await import(`${origin}/src/features/fleet/components/RailRowMenu.tsx`) as
      typeof import("../src/features/fleet/components/RailRowMenu.tsx");
    const sent: FleetRailGroupsRequestMessage[] = [];
    const opened: string[] = [];
    const store = new harness.RailGroupsStore(
      (text: string) => sent.push(JSON.parse(text) as FleetRailGroupsRequestMessage) > 0,
      () => ({ getItem: () => null, removeItem: () => undefined }),
    );
    const root = harness.createRoot(document.getElementById("root")!);
    const show = (next: readonly AgentRow[]) => root.render(harness.createElement(harness.RailGroupsContext.Provider, { value: store },
      harness.createElement(railWidth === undefined ? harness.RailWithGroups : harness.FleetRail, {
        rows: next,
        machineFeeds,
        ...(railWidth === undefined ? {} : { railWidth }),
        renderRowShell: (row: AgentRow, rowElement: unknown, items: unknown) => row.name === "renaming"
          ? harness.createElement("div", { className: "fleet-rail__row" },
            harness.createElement("input", { defaultValue: row.name }))
          : harness.createElement(RailRowMenu, { items, children: rowElement }),
        onAgentSelect: (selection: { sessionId: string }) => opened.push(selection.sessionId),
      })));
    window.railWire = { sent, opened, show, reply: (frame) => { store.receive(frame); } };
    store.connect();
    store.receive({ type: "fleet.rail-groups.snapshot", requestId: sent[0]!.requestId, groups });
    show(rows);
  }, { origin, rows, machineFeeds: feeds, groups, railWidth });
  await page.locator('[data-agent-name="scratch"]').waitFor();
  return page;
}

void test("rail names align by depth and status sits below the name", ceiling, async () => {
  const check = async (width: number, height: number, hasTouch: boolean) => {
    const page = await openRail({ viewport: { width, height }, hasTouch }, undefined, [
      ...orderedRows,
      agent("term_extra", "standalone", { role: "director" }),
      agent("term_unparented", "unparented"),
      agent("term_parent", "top-orch", { role: "orchestrator" }),
      agent("term_child", "top-lane", { parentRef: { kind: "name", node: "mac", name: "top-orch" } }),
    ]);
    try {
      const box = async (selector: string) => {
        const result = await page.locator(selector).boundingBox();
        assert.ok(result, selector);
        return result;
      };
      const name = (agentName: string) => box(`[data-agent-name="${agentName}"] .fleet-rail__row-name`);
      const top = (await name("top-orch")).x;
      assert.equal((await name("standalone")).x, top);
      assert.equal((await box("[data-rail-group-header] .fleet-rail__row-name")).x, top);
      assert.equal((await name("web-orch")).x, (await name("scratch")).x);
      assert.ok((await name("web-orch")).x > top);
      const laneStart = (await name("web-lane-one")).x;
      assert.equal((await name("web-lane-two")).x, laneStart);
      // Test contract corrected because: CAI-7167 starts lane names in their orchestrator's name column.
      assert.equal(laneStart, (await name("web-orch")).x);
      assert.equal((await name("unparented")).x, top);
      for (const agentName of ["standalone", "top-orch", "web-orch", "scratch"]) {
        const label = await name(agentName);
        const status = await box(`[data-agent-name="${agentName}"] .fleet-rail__row-meta`);
        assert.ok(status.y >= label.y + label.height, agentName);
      }
    } finally {
      await page.context().close();
    }
  };
  await check(884, 1104, true);
  await check(1440, 900, false);
});

void test("rail chevron and menu are compact and take their own taps", ceiling, async () => {
  const page = await openRail({ viewport: { width: 884, height: 1104 }, hasTouch: true });
  try {
    const toggle = page.locator(".fleet-rail__group-toggle[aria-label$='web-orch']");
    const row = page.locator('[data-agent-name="web-orch"]');
    const menuButton = row.locator("..").getByRole("button", { name: "Row menu" });
    const menuBox = await menuButton.boundingBox();
    assert.deepEqual([menuBox?.width, menuBox?.height], [28, 28]);
    // Test contract corrected because: CAI-7167 gives the chevron the whole height of its card.
    const toggleBox = await toggle.boundingBox();
    const cardHeight = (await row.boundingBox())?.height ?? 0;
    assert.deepEqual([toggleBox?.width, toggleBox?.height], [28, cardHeight]);
    const expanded = await toggle.getAttribute("aria-expanded");
    await toggle.tap();
    await toggle.and(page.locator(`[aria-expanded="${expanded !== "true"}"]`)).waitFor();
    await menuButton.tap();
    await page.getByRole("menu").waitFor();
    const reading = await measureTouchTargets(page);
    assert.deepEqual(reading.undersized, []);
    assert.deepEqual(reading.badExemptions, []);
    assert.deepEqual(await page.locator("[data-touch-exempt]:not(.fleet-rail__group-toggle, .rail-row-menu__button)").count(), 0);
    await page.keyboard.press("Escape");
    await page.getByRole("menu").waitFor({ state: "detached" });
    await row.tap();
    assert.deepEqual(await page.evaluate(() => window.railWire.opened), ["session-term_b"]);
  } finally {
    await page.context().close();
  }
});

void test("a crowded collapsed rail row fits in two lines at the touch floor", ceiling, async () => {
  const page = await openRail({ viewport: { width: 884, height: 1104 }, hasTouch: true });
  try {
    const longName = "A long orchestrator name that exceeds the available rail width";
    const parentRef = { kind: "name", node: "mac", name: longName } as const;
    const lanes = (["working", "question", "blocked", "waiting", "waiting"] as const).map((assignment, index) => agent(`crowd-${index}`, `crowd-${index}`, { assignment, parentRef, ...(index === 4 ? { liveness: "pending" } : {}) }));
    await page.evaluate((rows) => window.railWire.show(rows), [
      ...orderedRows, agent("crowded", longName, { role: "orchestrator", quietSeconds: 720 }), ...lanes,
    ]);
    const row = page.locator('[data-agent-id="crowded"]');
    assert.equal((await row.boundingBox())?.height, 44);
    const clipped = (selector: string) => row.locator(selector).evaluate((element) =>
      element.scrollWidth > element.clientWidth && getComputedStyle(element).textOverflow === "ellipsis");
    assert.equal(await clipped(".fleet-rail__row-name"), true);
    // Test contract corrected because: CAI-7167 shortens the lane line by whole words; question and blocked stay.
    const shown = await row.locator(".fleet-rail__line-part:not(.fleet-rail__hidden-text)").allTextContents();
    assert.deepEqual(shown.slice(0, 2), ["1 question", "1 blocked"]);
    assert.ok(!shown.includes("5 lanes:") && !shown.includes("1 starting"), shown.join(" | "));
    assert.match(await row.locator(".fleet-rail__lane-line").getAttribute("title") ?? "", /5 lanes/u);
  } finally {
    await page.context().close();
  }
});

/** What is meant to be read on a row's lines but reaches past its line and is clipped. The name may end in dots. */
const clippedText = (page: Page) => page.locator(".fleet-rail__card-head, .fleet-rail__row-primary, .fleet-rail__row-meta").evaluateAll((lines) => lines.flatMap((line) => {
  const edge = line.getBoundingClientRect();
  const texts = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
  const clipped: string[] = [];
  for (let node = texts.nextNode(); node !== null; node = texts.nextNode()) {
    if (node.parentElement!.closest(".fleet-rail__hidden-text, .fleet-rail__row-name, .fleet-rail__card-dot, .fleet-rail__group-disclosure") !== null) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    if ([...range.getClientRects()].some((box) => box.width > 0 && (box.left < edge.left - 0.5 || box.right > edge.right + 0.5))) clipped.push(node.textContent!);
  }
  return clipped;
}));

/** The rail alone at one width and one text size of the settings page, every group open. */
async function openSizedRail(width: number, zoom: number, rows: readonly AgentRow[], hasTouch = true): Promise<Page> {
  const page = await openRail({ viewport: { width: 884, height: 1104 }, hasTouch, isMobile: hasTouch }, [], rows, width);
  await page.addStyleTag({ content: `:root { --ui-zoom: ${zoom} } #root { width: ${width}px }` });
  const closed = page.locator(".fleet-rail__group-toggle[aria-expanded=\"false\"]");
  while (await closed.count() > 0) await closed.first().click();
  // The new size reaches the lines through their observers, a frame later.
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  return page;
}

const under = (name: string) => ({ parentRef: { kind: "name", node: "mac", name } as const });
const sizedRows = [
  agent("boss", "boss", { role: "director", agentKind: "claude", livePermissionMode: "bypass" }),
  agent("deep", "deep-orch", { role: "orchestrator", paidKey: "work", ...under("boss") }),
  agent("asks", "asks", { assignment: "question", ...under("deep-orch") }),
  agent("stuck", "stuck", { assignment: "blocked", ...under("deep-orch") }),
  agent("reads", "reads", { assignment: "unknown", inputUnknownReason: "screen-pending", ...under("deep-orch") }),
  agent("unread", "release-orchestrator", { role: "orchestrator", agentKind: "claude", livePermissionMode: "bypass", assignment: "unknown", inputUnknownReason: "not-observed" }),
  agent("busy", "busy", { assignment: "working", quietSeconds: 20, ...under("release-orchestrator") }),
  // openRail waits for this row.
  agent("term_e", "scratch"),
];

void test("at the narrowest rail and large text, what needs the operator is all on screen", ceiling, async () => {
  const page = await openSizedRail(180, 1.5, sizedRows);
  try {
    assert.equal(await page.locator("aside.fleet-rail").getAttribute("data-rail-band"), "narrow");
    const card = page.locator('[data-agent-id="deep"]');
    assert.deepEqual(await clippedText(page), []);
    for (const part of ["paid", "question", "blocked", "checking the screen"]) {
      assert.equal(await card.locator(`[data-part="${part}"]:not(.fleet-rail__hidden-text)`).count(), 1, part);
    }
    // Test contract corrected because: CAI-7182 puts a symbol in the gap for the word, so no word has to give way.
    const [edge, dot, mark, name] = await Promise.all(["aside.fleet-rail", '[data-agent-id="boss"] .fleet-rail__state-dot', '[data-agent-id="boss"] .role-symbol', '[data-agent-id="boss"] .fleet-rail__row-name:not(.fleet-rail__hidden-text)']
      .map(async (selector) => (await page.locator(selector).first().boundingBox())!));
    assert.ok(edge!.x <= dot!.x && dot!.x + dot!.width <= mark!.x && mark!.x + mark!.width <= name!.x, "dot, symbol, name, in that order and none on another");
    // A screen reader hears the name before the dot's word, and why a screen is unread.
    const unread = page.locator('[data-agent-id="unread"]');
    assert.ok((await unread.locator(".fleet-rail__card-head").textContent())!.startsWith("release-orchestrator"), "the name is read first");
    for (const [row, mark] of [[unread, ".fleet-rail__card-dot"], [page.locator('[data-agent-id="reads"]'), ".state"]] as const) {
      const reason = (await row.locator(mark).getAttribute("title"))!;
      assert.ok((await row.textContent())!.includes(reason), reason);
    }
    // What the line has no room for, or says only in a hover, is in the button's name.
    assert.match(await page.locator('[data-agent-id="boss"]').textContent() ?? "", /Bypass/u);
    assert.match(await card.textContent() ?? "", /Paid key: work[^]*3 lanes:/u);
  } finally {
    await page.context().close();
  }
});

void test("on a card's first line the word gives way to a dot before the name is cut", ceiling, async () => {
  for (const zoom of [1, 1.5]) {
    const page = await openSizedRail(300, zoom, sizedRows);
    try {
      const card = page.locator('[data-agent-id="unread"]');
      assert.deepEqual(await clippedText(page), [], `text size ${zoom}`);
      assert.ok((await card.locator(".fleet-rail__row-name").boundingBox())!.width > 40, "the name keeps a readable part");
      assert.equal(await card.locator(".fleet-rail__card-head .state.fleet-rail__hidden-text").count(), 1);
      assert.ok(await card.locator(".fleet-rail__card-dot").isVisible());
      if (zoom === 1) assert.ok(!await page.locator('[data-agent-id="deep"] .fleet-rail__card-dot').isVisible(), "no dot beside a word with room");
    } finally {
      await page.context().close();
    }
  }
});

void test("a starting orchestrator reserves room beside its menu", ceiling, async () => {
  const page = await openRail({ viewport: { width: 884, height: 1104 }, hasTouch: true });
  try {
    const name = "Starting orchestrator with a long name that must end before its menu";
    await page.evaluate((rows) => window.railWire.show(rows), [...orderedRows,
      agent("starting-orch", name, { role: "orchestrator", sessionId: null, liveness: "starting" }),
    ]);
    const anchor = page.locator(".rail-row-menu__anchor").filter({ hasText: name });
    const label = await anchor.locator(".fleet-rail__row-name").boundingBox();
    const menu = await anchor.getByRole("button", { name: "Row menu" }).boundingBox();
    assert.ok(label && menu);
    assert.ok(label.x + label.width <= menu.x);
  } finally {
    await page.context().close();
  }
});

void test("long rail notes spare the status and clipped group names have a title", ceiling, async () => {
  const groupName = "A named group with a label too long for the available rail";
  const otherName = "A shared conversation peer with a name too long for the status line";
  const page = await openRail({ viewport: { width: 884, height: 1104 }, hasTouch: true }, [{ ...storedGroup, name: groupName }], [
    ...orderedRows, agent("shared", otherName, { sessionId: "session-term_e" }),
  ]);
  try {
    const row = page.locator('[data-agent-name="scratch"]');
    const status = row.locator(".fleet-rail__row-status");
    // Test contract corrected because: CAI-7167 shortens the shared-conversation note to "shared", with the names in the hover.
    const note = row.locator('[data-part="shared"]');
    assert.ok(await status.evaluate((element) => element.clientWidth > 0 && element.clientWidth >= element.scrollWidth));
    assert.ok(await note.evaluate((element) => element.scrollWidth <= element.clientWidth));
    const tooltip = await row.locator(".fleet-rail__row-meta").getAttribute("title");
    assert.ok(tooltip?.includes("idle") && tooltip.includes(otherName));
    const group = page.locator("[data-rail-group-header] .fleet-rail__row-name");
    assert.ok(await group.evaluate((element) => element.scrollWidth > element.clientWidth));
    assert.equal(await group.getAttribute("title"), groupName);
  } finally {
    await page.context().close();
  }
});

const unitRow = (page: Page, name: string) => page.locator("[data-rail-unit] button.fleet-rail__row", { hasText: name }).first();
/** The menu gives the focus back in a timer that runs after the menu has left the page. */
const rowFocused = (page: Page, name: string) => page.locator(`[data-agent-name="${name}"]:focus`).waitFor();
/** The order of the group's top-level rows, by the first agent name in each. */
const shownOrder = (page: Page) => page.locator("[data-rail-unit]").evaluateAll((units) =>
  units.map((unit) => unit.querySelector("[data-agent-name]")?.getAttribute("data-agent-name")));
const sentOrders = (page: Page) => page.evaluate(() => window.railWire.sent.flatMap(({ operation }) =>
  operation.action === "replace" ? [operation.groups[0]?.memberIds] : []));

/** Holds a unit's head over the top of the first unit, with the mouse still down. */
async function dragToTop(page: Page, name: string): Promise<void> {
  const from = (await unitRow(page, name).boundingBox())!;
  // The drop is on the first card's symbol. Playwright sends dragover only for a move inside the element it is in.
  const mark = (await unitRow(page, "api-orch").locator(".role-symbol").boundingBox())!;
  const [x, y] = [mark.x + mark.width / 2, mark.y + mark.height / 2];
  await page.mouse.move(from.x + 20, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(x, y, { steps: 4 });
  await page.mouse.move(x + 1, y);
  await page.mouse.move(x, y);
  await page.locator(`[data-rail-unit="${first}"][data-rail-drop="before"]`).waitFor();
}

void test("a mouse drag moves an orchestrator and its lanes to the top, through a render, and opens nothing", ceiling, async () => {
  const page = await openRail();
  await dragToTop(page, "web-orch");
  await page.evaluate((rows) => window.railWire.show(rows.map((row) => ({ ...row, quietSeconds: 95 }))), orderedRows);
  await unitRow(page, "scratch").filter({ hasText: "1m" }).waitFor();
  await page.mouse.up();
  await page.locator("[data-rail-drop]").waitFor({ state: "detached" });
  assert.deepEqual(await sentOrders(page), [[second, first, away, last]]);
  await page.evaluate(() => {
    const { requestId, operation } = window.railWire.sent.at(-1)!;
    window.railWire.reply({ type: "fleet.rail-groups.snapshot", requestId, groups: operation.action === "replace" ? operation.groups : [] });
  });
  await page.locator(`[data-rail-unit]:first-child [data-agent-name="web-lane-two"]`).waitFor();
  assert.deepEqual(await shownOrder(page), ["web-orch", "api-orch", "scratch"]);
  assert.deepEqual(await page.evaluate(() => window.railWire.opened), []);
  assert.equal(page.context().pages().length, 1);
  await unitRow(page, "scratch").click();
  assert.deepEqual(await page.evaluate(() => window.railWire.opened), ["session-term_e"], "a click still opens the agent");
  await page.context().close();
});

void test("Escape, or the dragged row leaving the group, ends a drag with nothing sent", ceiling, async () => {
  const page = await openRail();
  await dragToTop(page, "scratch");
  await page.keyboard.press("Escape");
  await page.locator("[data-rail-drop]").waitFor({ state: "detached" });
  await page.mouse.up();

  await dragToTop(page, "scratch");
  await page.evaluate((rows) => window.railWire.show(rows), orderedRows.filter((row) => row.name !== "scratch"));
  await unitRow(page, "scratch").waitFor({ state: "detached" });
  await page.evaluate((rows) => window.railWire.show(rows), orderedRows);
  await unitRow(page, "scratch").waitFor();
  const top = (await unitRow(page, "api-orch").boundingBox())!;
  await page.mouse.move(top.x + 30, top.y + 4, { steps: 2 });
  await page.mouse.up();
  // A later click is the positive event: by then the release above has been handled.
  await unitRow(page, "api-orch").click();
  await page.waitForFunction(() => window.railWire.opened.length === 1);
  assert.deepEqual(await sentOrders(page), []);
  await page.context().close();
});

void test("the keyboard menu moves a row, disables the move an end cannot make, and a refused save keeps the order", ceiling, async () => {
  const page = await openRail();
  const menuFor = async (name: string) => {
    await unitRow(page, name).focus();
    await page.keyboard.press("ContextMenu");
    await page.getByRole("menuitem", { name: "Move up" }).waitFor();
  };
  const disabled = async (name: string) => (await page.getByRole("menuitem", { name }).getAttribute("data-disabled")) !== null;
  await menuFor("api-orch");
  assert.deepEqual([await disabled("Move up"), await disabled("Move down")], [true, false]);
  await page.keyboard.press("Escape");
  await rowFocused(page, "api-orch");
  await menuFor("scratch");
  assert.deepEqual([await disabled("Move up"), await disabled("Move down")], [false, true]);
  await page.getByRole("menuitem", { name: "Move up" }).press("Enter");
  await page.waitForFunction(() => window.railWire.sent.length === 2);
  assert.deepEqual(await sentOrders(page), [[first, away, last, second]]);
  await page.evaluate(() => window.railWire.reply({
    type: "error", requestId: window.railWire.sent.at(-1)!.requestId, code: "internal", message: "refused",
  }));
  await page.getByText("Groups not saved").waitFor();
  assert.deepEqual(await shownOrder(page), ["api-orch", "web-orch", "scratch"]);
  await page.context().close();
});

void test("on a touch screen a long press opens the row menu and starts no drag", ceiling, async () => {
  const page = await openRail({ viewport: { width: 984, height: 1092 }, hasTouch: true, isMobile: true });
  const box = (await unitRow(page, "web-orch").boundingBox())!;
  const touch = await page.context().newCDPSession(page);
  await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x + 20, y: box.y + box.height / 2 }] });
  await page.getByRole("menuitem", { name: "Move up" }).waitFor();
  assert.equal(await page.locator("[data-rail-unit][draggable=true]").count(), 0);
  await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  assert.deepEqual(await sentOrders(page), []);
  await page.context().close();
});

void test("a row with no session can be dragged like any other", ceiling, async () => {
  const page = await openRail();
  const stuck = { liveness: "starting", quietSeconds: 4000 } as const;
  await page.evaluate((rows) => window.railWire.show(rows), orderedRows.map((row) =>
    row.name === "api-orch" ? { ...row, sessionId: null, ...stuck } : row.name.endsWith("orch") || row.name === "scratch" ? { ...row, sessionId: null } : row));
  await page.locator("[data-rail-unit] button:disabled", { hasText: "scratch" }).waitFor();
  for (const name of ["api-orch", "web-orch", "scratch"]) {
    const box = (await unitRow(page, name).boundingBox())!;
    await page.mouse.move(box.x + 20, box.y + 6);
    await page.mouse.down();
    assert.equal(await page.locator("[data-rail-unit][draggable=true]", { hasText: name }).count(), 1, name);
    await page.mouse.up();
  }
  await dragToTop(page, "scratch");
  await page.mouse.up();
  await page.waitForFunction(() => window.railWire.sent.length === 2);
  assert.deepEqual(await sentOrders(page), [[last, first, away, second]]);
  await page.context().close();
});

/** Drags something over the top of the first unit and drops it, with no mouse drag of a row. */
const dropAtTop = (page: Page) => page.locator("[data-rail-unit]").first().evaluate((unit) => {
  const dataTransfer = new DataTransfer();
  dataTransfer.setData("text/plain", "selected words");
  const at = { bubbles: true, cancelable: true, clientY: unit.getBoundingClientRect().top + 1, dataTransfer };
  unit.dispatchEvent(new DragEvent("dragover", at));
  unit.dispatchEvent(new DragEvent("drop", at));
});

void test("dragging selected text out of the rename field moves nothing", ceiling, async () => {
  const page = await openRail();
  await page.evaluate((rows) => window.railWire.show(rows), orderedRows.map((row) =>
    row.name === "scratch" ? { ...row, name: "renaming" } : row));
  // Headless Chromium starts no text drag, so the field is sent the event a browser would send it.
  await page.getByRole("textbox").dispatchEvent("dragstart", { dataTransfer: await page.evaluateHandle(() => new DataTransfer()) });
  await dropAtTop(page);
  assert.deepEqual(await sentOrders(page), []);
  await page.context().close();
});

void test("a row drawn anew during its drag leaves nothing for a later drag to move", ceiling, async () => {
  const page = await openRail();
  await dragToTop(page, "scratch");
  await page.evaluate((rows) => window.railWire.show(rows), orderedRows.map((row) =>
    row.name === "scratch" ? { ...row, id: "term_f", quietSeconds: 95 } : row));
  await unitRow(page, "scratch").filter({ hasText: "1m" }).waitFor();
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await unitRow(page, "api-orch").click();
  await page.waitForFunction(() => window.railWire.opened.length === 1);
  await dropAtTop(page);
  assert.deepEqual(await sentOrders(page), []);
  await page.context().close();
});

void test("focus stays on a row moved from its menu, so the next move needs no tabbing", ceiling, async () => {
  const page = await openRail();
  const move = async (name: "Move up" | "Move down", open = () => page.keyboard.press("ContextMenu")) => {
    await open();
    await page.getByRole("menuitem", { name }).press("Enter");
    await page.getByRole("menu").waitFor({ state: "detached" });
  };
  const accept = () => page.evaluate(() => {
    const { requestId, operation } = window.railWire.sent.at(-1)!;
    window.railWire.reply({ type: "fleet.rail-groups.snapshot", requestId, groups: operation.action === "replace" ? operation.groups : [] });
  });
  await unitRow(page, "api-orch").focus();
  await move("Move down");
  assert.deepEqual(await sentOrders(page), [[away, second, first, last]]);
  await accept();
  await page.locator(`[data-rail-unit]:first-child [data-agent-name="web-orch"]`).waitFor();
  await rowFocused(page, "api-orch");
  await move("Move up");
  await accept();
  await page.locator(`[data-rail-unit]:first-child [data-agent-name="api-orch"]`).waitFor();
  await rowFocused(page, "api-orch");
  assert.deepEqual(await sentOrders(page), [[away, second, first, last], [away, first, second, last]]);
  // A long press opens the menu with a contextmenu event alone, while the focus is on another row.
  await unitRow(page, "scratch").focus();
  await move("Move down", () => unitRow(page, "api-orch").dispatchEvent("contextmenu"));
  await rowFocused(page, "api-orch");
  await accept();
  await page.locator(`[data-rail-unit]:first-child [data-agent-name="web-orch"]`).waitFor();
  await unitRow(page, "scratch").focus();
  await move("Move up", () => unitRow(page, "api-orch").click({ button: "right" }));
  await rowFocused(page, "api-orch");
  await page.context().close();
});

const destination = { id: "destination", name: "Destination", memberIds: [], expanded: false };

async function holdOverGroup(page: Page, name: string, target = '[data-rail-group-header="destination"]'): Promise<void> {
  const row = page.locator(`[data-agent-name="${name}"]`);
  const header = page.locator(target);
  const from = (await row.boundingBox())!;
  const to = (await header.boundingBox())!;
  await page.mouse.move(from.x + 20, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + 20, to.y + to.height / 2, { steps: 4 });
  await page.mouse.move(to.x + 30, to.y + to.height / 2);
  await page.mouse.move(to.x + 40, to.y + to.height / 2);
}

async function checkGroupMove(testContext: TestContext, name: string, memberId: string, ungrouped: boolean): Promise<void> {
  const source = { ...storedGroup, memberIds: ungrouped ? [first, away, last] : [first, away, second] };
  const target = { ...destination, expanded: !ungrouped, memberIds: ungrouped ? [] : [last] };
  const page = await openRail({}, [source, target]);
  testContext.after(() => page.context().close());
  await holdOverGroup(page, name, ungrouped ? undefined : `[data-rail-unit="${last}"]`);
  assert.equal(await page.locator('[data-rail-drop="group"]:has([data-rail-group-header="destination"])').count(), 1);
  await page.mouse.up();
  const saved = await page.evaluate(() => {
    const { operation } = window.railWire.sent.at(-1)!;
    return operation.action === "replace" ? operation.groups : null;
  });
  assert.deepEqual(saved?.map((group) => group.memberIds), [
    source.memberIds.filter((id) => id !== memberId), [...target.memberIds, memberId],
  ]);
}

void test("drag moves an ungrouped orchestrator onto a folded group", ceiling, (testContext) =>
  checkGroupMove(testContext, "web-orch", second, true));

void test("drag moves a grouped orchestrator onto another group", ceiling, (testContext) =>
  checkGroupMove(testContext, "api-orch", first, false));

async function checkCancelledMove(testContext: TestContext, cancellation: "outside" | "Escape" | "group disappears"): Promise<void> {
  const page = await openRail({}, [storedGroup, destination]);
  testContext.after(() => page.context().close());
  const marker = page.locator('[data-rail-drop="group"]');
  const header = page.locator('[data-rail-group-header="destination"]');
  const snapshot = (groups: FleetRailGroupsSnapshotMessage["groups"]) => page.evaluate((groups) =>
    window.railWire.reply({ type: "fleet.rail-groups.snapshot", groups }), groups);
  await holdOverGroup(page, "scratch");
  assert.equal(await marker.count(), 1);
  if (cancellation === "outside") {
    const rail = (await page.getByRole("complementary", { name: "Fleet" }).boundingBox())!;
    await page.mouse.move(rail.x + 10, rail.y + rail.height - 4);
  } else if (cancellation === "Escape") {
    await page.keyboard.press("Escape");
  } else {
    await snapshot([storedGroup]);
    await header.waitFor({ state: "detached" });
    await snapshot([storedGroup, destination]);
    await header.waitFor();
    const box = (await header.boundingBox())!;
    await page.mouse.move(box.x + 35, box.y + 6, { steps: 2 });
  }
  assert.equal(await marker.count(), 0);
  await page.mouse.up();
  assert.deepEqual(await sentOrders(page), []);
}

void test("a group move is cancelled when dropped outside", ceiling, (testContext) =>
  checkCancelledMove(testContext, "outside"));

void test("a group move is cancelled when Escape is pressed", ceiling, (testContext) =>
  checkCancelledMove(testContext, "Escape"));

void test("a group move is cancelled when group disappears", ceiling, (testContext) =>
  checkCancelledMove(testContext, "group disappears"));

void test("a row with an ambiguous Cairn ID starts no drag", ceiling, async (testContext) => {
  const page = await openRail({}, [storedGroup, destination], [
    ...orderedRows,
    agent("term_duplicate", "other-scratch", { cairnAgentId: last }),
  ]);
  testContext.after(() => page.context().close());
  await page.locator('[data-agent-name="scratch"]').click({ button: "right" });
  assert.equal(await page.getByRole("menuitem", { name: "Move to group" }).isDisabled(), true);
  await page.keyboard.press("Escape");
  await holdOverGroup(page, "scratch");
  assert.equal(await page.locator('[draggable="true"]').count(), 0);
  await page.mouse.up();
  assert.deepEqual(await sentOrders(page), []);
});

void test("a stand-in orchestrator can reorder without moving across groups", ceiling, async (testContext) => {
  const page = await openRail({}, [storedGroup, destination], orderedRows.map((row) =>
    row.name === "web-orch" ? { ...row, isParentStub: true, identityRef: { kind: "id", node: "mac", id: second } as const } : row));
  testContext.after(() => page.context().close());
  await holdOverGroup(page, "web-orch");
  assert.equal(await page.locator('[data-rail-drop="group"]').count(), 0);
  await page.mouse.up();
  assert.deepEqual(await sentOrders(page), []);
  const source = (await unitRow(page, "web-orch").boundingBox())!;
  const target = (await unitRow(page, "api-orch").boundingBox())!;
  await page.mouse.move(source.x + 20, source.y + 6);
  await page.mouse.down();
  await page.mouse.move(target.x + 20, target.y + 6, { steps: 4 });
  await page.mouse.move(target.x + 20, target.y + 4);
  assert.equal(await page.locator(`[data-rail-unit="${first}"][data-rail-drop="before"]`).count(), 1);
  await page.mouse.up();
  assert.deepEqual(await sentOrders(page), [[second, first, away, last]]);
});

void test("an ungrouped row loses its drag handle when its ID becomes ambiguous", ceiling, async (testContext) => {
  const page = await openRail({}, [destination]);
  testContext.after(() => page.context().close());
  const row = page.locator('[data-agent-name="scratch"]');
  await row.hover();
  await page.mouse.down();
  await page.mouse.up();
  assert.equal(await row.getAttribute("draggable"), "true");
  await page.evaluate((rows) => window.railWire.show(rows), [
    ...orderedRows,
    agent("term_duplicate", "other-scratch", { cairnAgentId: last }),
  ]);
  await page.locator('[data-agent-name="other-scratch"]').waitFor();
  assert.equal(await row.evaluate((element: HTMLElement) => element.draggable), false);
});

void test("a cross-group drag cancels when the orchestrator becomes a stand-in", ceiling, async (testContext) => {
  const parentRef = { kind: "id", node: "mac", id: second } as const;
  const rows = orderedRows.map((row) => row.parentRef === undefined ? row : { ...row, parentRef, parentLabel: "web-orch" });
  const page = await openRail({}, [storedGroup, destination], rows);
  testContext.after(() => page.context().close());
  await holdOverGroup(page, "web-orch");
  const marker = page.locator('[data-rail-drop="group"]');
  assert.equal(await marker.count(), 1);
  await page.evaluate((next) => window.railWire.show(next), rows.filter((row) => row.name !== "web-orch"));
  await page.locator(`[data-rail-unit="${second}"] [data-agent-name="web-orch (mac)"]`).first().waitFor();
  await page.locator('[data-rail-group-header="destination"]').evaluate((header, memberId) => {
    const dataTransfer = new DataTransfer();
    dataTransfer.setData("application/x-cairn-rail-member", memberId);
    header.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer }));
  }, second);
  await page.mouse.up();
  assert.deepEqual(await sentOrders(page), []);
});

async function groupNameAfterDrop(mode: "rename" | "create"): Promise<void> {
  const page = await (await browser.newContext()).newPage();
  const origin = sharedWebTestServerUrl();
  await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  await page.goto(`${origin}/`);
  await page.evaluate(async ({ origin, rows, machineFeeds, group }) => {
    const harness = await import(`${origin}/rail-groups-browser-harness.js`) as RailHarness;
    const { LiveFleetSource } = await import(`${origin}/src/shared/fleet/liveSource.ts`) as typeof import("../src/shared/fleet/liveSource.ts");
    const { FleetSourceProvider } = await import(`${origin}/src/shared/fleet/source.ts`) as typeof import("../src/shared/fleet/source.ts");
    const source = new LiveFleetSource({ initialSnapshot: {
      agents: rows, feeds: machineFeeds, departures: [], transport: { state: "live", since: null, reason: null },
    } });
    const sent: FleetRailGroupsRequestMessage[] = [];
    const store = new harness.RailGroupsStore(
      (text) => sent.push(JSON.parse(text) as FleetRailGroupsRequestMessage) > 0,
      () => ({ getItem: () => null, removeItem: () => undefined }),
    );
    store.connect();
    store.receive({ type: "fleet.rail-groups.snapshot", requestId: sent[0]!.requestId, groups: [group] });
    const root = harness.createRoot(document.getElementById("root")!);
    await harness.act(() => root.render(harness.createElement(FleetSourceProvider, { source },
      harness.createElement(harness.RailGroupsContext.Provider, { value: store },
        harness.createElement(harness.RailWithGroups, { rows, machineFeeds })))));
    window.nameFieldDrop = {
      drop: () => harness.act(() => source.markTransportUnavailable()),
      reconnect: () => harness.act(() => {
        source.setTransportState("live");
        store.receive({ type: "fleet.rail-groups.snapshot", groups: [group] });
      }),
      reconnectAndDrop: () => harness.act(() => {
        source.setTransportState("live");
        store.receive({ type: "fleet.rail-groups.snapshot", groups: [group] });
        source.markTransportUnavailable();
      }),
      pending: () => harness.act(() => {
        store.disconnect();
        source.markTransportUnavailable();
        source.setTransportState("live");
        store.connect();
        const field = document.querySelector<HTMLInputElement>('[aria-label="Group name"]');
        if (field === null) throw new Error("Missing group name field");
        field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      }),
      fresh: () => harness.act(() => store.receive({
        type: "fleet.rail-groups.snapshot", requestId: sent.at(-1)!.requestId, groups: [group],
      })),
      sentCount: () => sent.length,
    };
  }, { origin, rows: orderedRows, machineFeeds: feeds, group: storedGroup });
  try {
    if (mode === "rename") {
      const group = page.locator('[data-rail-group="g"]');
      await group.locator('[data-rail-group-header="g"]').click({ button: "right" });
      await page.getByRole("menuitem", { name: "Rename" }).click();
    } else {
      await page.getByRole("button", { name: "Menu" }).click();
      await page.getByRole("menuitem", { name: "New group" }).click();
    }
    const field = page.getByRole("textbox", { name: "Group name" });
    const draft = mode === "rename" ? "Rename draft" : "New group draft";
    await field.fill(draft);
    await page.evaluate(() => window.nameFieldDrop.drop());
    await field.press("Enter");
    assert.equal(await field.count(), 1);
    assert.equal(await field.inputValue(), draft);
    assert.equal(await page.getByText("Not connected").count(), 1);
    assert.equal(await page.evaluate(() => window.nameFieldDrop.sentCount()), 1);
    await page.evaluate(() => window.nameFieldDrop.reconnect());
    assert.equal(await page.getByText("Not connected").count(), 0);
    await page.evaluate(() => window.nameFieldDrop.drop());
    assert.equal(await page.getByText("Not connected").count(), 0);
    await field.fill("");
    await field.press("Enter");
    assert.equal(await field.count(), 1);
    assert.equal(await page.getByText("Not connected").count(), 1);
    await page.evaluate(() => window.nameFieldDrop.reconnectAndDrop());
    assert.equal(await page.getByText("Not connected").count(), 0);
    await page.evaluate(() => window.nameFieldDrop.reconnect());
    await field.fill(draft);
    if (mode === "create") {
      await page.evaluate(() => window.nameFieldDrop.pending());
      assert.equal(await field.count(), 1);
      assert.equal(await field.inputValue(), draft);
      assert.equal(await page.getByText("Not connected").count(), 1);
      assert.equal(await page.evaluate(() => window.nameFieldDrop.sentCount()), 2);
      await page.evaluate(() => window.nameFieldDrop.fresh());
      assert.equal(await page.getByText("Not connected").count(), 0);
    }
    await field.press("Enter");
    assert.equal(await page.evaluate(() => window.nameFieldDrop.sentCount()), mode === "create" ? 3 : 2);
  } finally { await page.context().close(); }
}

void test("rename keeps its draft and explains a lost connection", ceiling, () => groupNameAfterDrop("rename"));
void test("new group keeps its draft and explains a lost connection", ceiling, () => groupNameAfterDrop("create"));

void test("groups stay visible but cannot change during a short browser drop", ceiling, async () => {
  const page = await (await browser.newContext()).newPage();
  await page.clock.install();
  const origin = sharedWebTestServerUrl();
  await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  await page.goto(`${origin}/`);
  await page.evaluate(async ({ origin, rows, feeds, group }) => {
    const harness = await import(`${origin}/rail-groups-browser-harness.js`) as RailHarness;
    const { LiveFleetSource } = await import(`${origin}/src/shared/fleet/liveSource.ts`) as typeof import("../src/shared/fleet/liveSource.ts");
    const { FleetSourceProvider } = await import(`${origin}/src/shared/fleet/source.ts`) as typeof import("../src/shared/fleet/source.ts");
    const source = new LiveFleetSource({ initialSnapshot: { agents: rows, feeds, departures: [], transport: { state: "live", since: null, reason: null } }, monotonicNow: () => Date.now() });
    const sent: FleetRailGroupsRequestMessage[] = [];
    const store = new harness.RailGroupsStore((text) => sent.push(JSON.parse(text) as FleetRailGroupsRequestMessage) > 0,
      () => ({ getItem: () => null, removeItem: () => undefined }));
    source.subscribe((snapshot) => store.display.update(snapshot.transport));
    store.connect();
    store.receive({ type: "fleet.rail-groups.snapshot", requestId: sent[0]!.requestId, groups: [group] });
    const root = harness.createRoot(document.getElementById("root")!);
    const show = (visible: boolean) => root.render(harness.createElement(FleetSourceProvider, { source },
      harness.createElement(harness.RailGroupsContext.Provider, { value: store }, visible ? harness.createElement(harness.RailWithGroups, { rows, machineFeeds: feeds }) : null)));
    await harness.act(() => show(true));
    window.railGrace = {
      drop: () => harness.act(() => { store.disconnect(); source.markTransportUnavailable(); }),
      raceDrop: () => harness.act(() => {
        const header = document.querySelector<HTMLButtonElement>('[data-rail-group-header="g"]');
        if (header === null) throw new Error("Missing group header");
        store.disconnect(); source.markTransportUnavailable(); header.click();
      }),
      reconnectEmpty: () => harness.act(() => {
        source.beginTransportRecovery(); source.setTransportState("live"); store.connect();
        store.receive({ type: "fleet.rail-groups.snapshot", requestId: sent.at(-1)!.requestId, groups: [] });
      }),
      sent: () => sent.length,
      refresh: () => harness.act(() => source.setTransportState("down", "still disconnected")),
      update: (expanded) => harness.act(() => store.receive({ type: "fleet.rail-groups.snapshot", groups: [{ ...group, expanded }] })),
      offscreenEmpty: async () => {
        await harness.act(() => show(false));
        await harness.act(() => { store.receive({ type: "fleet.rail-groups.snapshot", groups: [] }); store.disconnect(); source.markTransportUnavailable(); });
        await harness.act(() => show(true));
      },
      reconnectGroup: () => harness.act(() => { source.beginTransportRecovery(); source.setTransportState("live"); store.connect(); store.receive({ type: "fleet.rail-groups.snapshot", requestId: sent.at(-1)!.requestId, groups: [group] }); }),
    };
  }, { origin, rows: orderedRows, feeds, group: storedGroup });
  try {
    const group = page.locator('[data-rail-group="g"]');
    await group.waitFor();
    await page.evaluate(() => window.railGrace.offscreenEmpty());
    assert.equal(await group.count(), 0);
    await page.evaluate(() => window.railGrace.reconnectGroup());
    await group.waitFor();
    const header = group.locator('[data-rail-group-header="g"]');
    await page.evaluate(() => window.railGrace.raceDrop());
    assert.equal(await header.getAttribute("aria-expanded"), "false");
    assert.equal(await page.evaluate(() => window.railGrace.sent()), 2);
    await header.click({ button: "right" });
    assert.equal(await page.getByRole("menuitem", { name: "Rename" }).isDisabled(), true);
    await page.keyboard.press("Escape");
    await page.evaluate(() => window.railGrace.refresh());
    assert.equal(await header.getAttribute("aria-expanded"), "false");
    await page.evaluate(() => window.railGrace.reconnectGroup());
    assert.equal(await header.getAttribute("aria-expanded"), "false");
    await header.click();
    assert.equal(await header.getAttribute("aria-expanded"), "true");
    await header.click();
    await page.evaluate(() => window.railGrace.update(false));
    await page.evaluate(() => window.railGrace.update(true));
    assert.equal(await header.getAttribute("aria-expanded"), "true");
    await page.evaluate(() => window.railGrace.drop());
    await page.clock.runFor(1_000);
    await page.evaluate(() => window.railGrace.reconnectEmpty());
    assert.equal(await group.count(), 0);
    await page.evaluate(() => window.railGrace.drop());
    assert.equal(await page.evaluate(() => window.railGrace.sent()), 5);
    await page.clock.runFor(5_000);
    assert.equal(await page.getByText("Groups unavailable").count(), 1);
  } finally { await page.context().close(); }
});
