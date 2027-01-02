import assert from "node:assert/strict";
import test from "node:test";
import { createElement, useContext, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  groupAgents,
  prefetchedOrchestrators,
  workingLanesStatus,
} from "../src/features/fleet/rollup.ts";
import { agentWord, asksAbove, fitParts, laneLineParts, ownWord, railWord, type LinePart } from "../src/features/fleet/railCardWords.ts";
import { lineageLabel } from "../src/features/agent/identityText.ts";
import type { AgentSurfaceProps } from "../src/features/agent/components/AgentSurface.tsx";
import type { AgentRow } from "../src/features/fleet/types.ts";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";

/**
 * Test contract corrected because: the sidecar now stamps a machine-qualified reference on every
 * parented row, so a fixture naming only a parent id describes a row the feed cannot produce.
 */
function under(parentName: string, parentMachine = "atlas"): Pick<AgentRow, "parentId" | "parentRef"> {
  return {
    parentId: `name:${parentName}`,
    parentRef: { kind: "name", node: parentMachine, name: parentName },
  };
}

function createRow(
  id: string,
  name: string,
  overrides: Partial<AgentRow> = {},
): AgentRow {
  return {
    id,
    name,
    machine: "atlas",
    parentId: null,
    sessionId: `session-${id}`,
    paneId: `pane-${id}`,
    questionId: null,
    liveness: "live",
    assignment: "waiting",
    quietSeconds: 12,
    asOf: null,
    feed: "live",
    ...overrides,
  };
}

/** What the fitting needs of an element: its rank, and the class that takes it off the screen. */
function fakeElement(part: LinePart) {
  const element = {
    gone: false,
    text: part.text,
    dataset: { drop: part.drop === undefined ? undefined : String(part.drop) } as { drop?: string | undefined; fitHidden?: string },
    classList: { add: () => { element.gone = true; }, remove: () => { element.gone = false; } },
  };
  return element;
}

/** The line as a rail `width` characters wide shows it. */
function shown(parts: readonly LinePart[], width: number): string {
  const elements = parts.map(fakeElement);
  const read = (): string => elements.filter((element) => !element.gone).map((element) => element.text).join(" ");
  fitParts(elements, () => read().length > width);
  return read();
}

// Test contract corrected because: CAI-7167 replaces the rail's collapsed rollup with one line that counts each lane once, by its row's word.
void test("a card's second line counts each lane once and sheds words from the end", () => {
  const lane = (id: string, overrides: Partial<AgentRow> = {}): AgentRow => createRow(id, id, { assignment: "working", ...overrides });
  const resting = { assignment: "waiting", liveness: "idle" } as const;
  const plain = [lane("a"), lane("b", { background: true }), lane("c", resting), lane("d", { ...resting, reviewPullRequest: 12 })];
  const urgent = [
    ...plain,
    lane("e", { assignment: "question" }),
    lane("f", { assignment: "blocked" }),
    lane("g", { feed: "dropped" }),
    lane("h", { assignment: "waiting", liveness: "pending" }),
  ];
  const uncounted = [
    lane("stub", { isParentStub: true, feed: "unreachable" }),
    lane("director", { role: "director" }),
  ];
  // Of these, the idle one and the one whose screen is still being checked can wait.
  const above = [
    lane("o", { role: "orchestrator", assignment: "question" }),
    lane("p", { role: "orchestrator", ...resting }),
    lane("q", { role: "orchestrator", feed: "dropped" }),
    lane("r", { role: "orchestrator", assignment: "unknown", inputUnknownReason: "screen-pending" }),
    lane("s", { role: "orchestrator", assignment: "unknown" }),
  ];
  const mark: LinePart = { key: "paid", text: "paid" };
  const stuck: LinePart = { key: "stuck", text: "Stuck starting" };
  const table: ReadonlyArray<readonly [string, readonly LinePart[], number, string]> = [
    ["whole", laneLineParts(plain), 99, "4 lanes: 2 live 1 idle 1 in PR"],
    ["the lane total leaves first", laneLineParts(plain), 25, "2 live 1 idle 1 in PR"],
    ["then words from the end", laneLineParts(plain), 14, "2 live 1 idle"],
    ["question, blocked and stale lead", laneLineParts(urgent), 99, "8 lanes: 1 question 1 blocked 1 stale 2 live 1 idle 1 in PR 1 starting"],
    ["and are never cut", laneLineParts(urgent), 1, "1 question 1 blocked 1 stale"],
    ["what is not about the lanes leads", laneLineParts(urgent, [mark], stuck), 1, "paid Stuck starting 1 question 1 blocked 1 stale"],
    ["orchestrators below that ask stand before the lane total", laneLineParts([plain[0]!], [], undefined, above.filter(asksAbove)), 99, "1 question 1 stale 1 input unknown 1 lane: 1 live"],
    ["a run goes on by itself, and an unconfirmed lane counts by its word", laneLineParts([lane("r", { ...resting, activeRun: { label: "build", elapsedSeconds: null } }), lane("s", { rosterPending: true })]), 99, "2 lanes: 2 live"],
    ["no unread screen leaves, whatever it is called", laneLineParts([plain[0]!, ...(["screen-pending", "not-observed", "background-unread"] as const).map((inputUnknownReason) => lane(inputUnknownReason, { assignment: "unknown", inputUnknownReason }))]), 1, "1 checking the screen 1 input unknown, screen not read 1 activity unknown"],
    ["the lane total stays between an orchestrator's count and the lanes' own", laneLineParts([lane("t", { assignment: "question" })], [], undefined, [above[0]!]), 1, "1 question 1 lane: 1 question"],
    ["one lane", laneLineParts([plain[0]!]), 99, "1 lane: 1 live"],
    ["stubs and directors are no lanes", laneLineParts([...uncounted, plain[0]!]), 99, "1 lane: 1 live"],
    ["no lanes", laneLineParts([]), 99, ""],
    // A lane's own line beside "paid": the permission leaves first, then the time, each whole.
    ["a marked row sheds its time", [mark, { key: "word", text: "working" }, { key: "time", text: "· 20s", drop: 1 }, { key: "permission", text: "Bypass", drop: 0 }], 14, "paid working"],
    // The deepest lane on a narrow rail has no mark: its time still leaves whole.
    ["an unmarked deep lane sheds its time whole", [{ key: "word", text: "working" }, { key: "time", text: "· 20s", drop: 1 }], 10, "working"],
  ];
  for (const [name, parts, width, expected] of table) assert.equal(shown(parts, width), expected, name);
  // An unknown that needs the person has its row's colour.
  assert.equal(laneLineParts([lane("v", { assignment: "unknown", inputUnknownReason: "background-unread" })])[1]?.tone, "needs-human");
});

void test("a card's own word speaks of the orchestrator, and a row's word is the short one", () => {
  const word = (overrides: Partial<AgentRow>): readonly [string, string] => {
    const row = createRow("orch", "orch", overrides);
    return [ownWord(row).word, railWord(row).word];
  };
  assert.deepEqual(word({ assignment: "working" }), ["working", "working"]);
  assert.deepEqual(word({ assignment: "working", background: true }), ["working", "background"]);
  assert.deepEqual(word({ liveness: "idle" }), ["idle", "idle"]);
  assert.deepEqual(word({ liveness: "idle", reviewPullRequest: 7 }), ["idle", "in PR"]);
  assert.deepEqual(word({ liveness: "idle", reviewPullRequest: 7, reviewQueueWaiting: true }), ["idle", "waiting for batch"]);
  assert.deepEqual(word({ assignment: "question" }), ["question", "question"]);
  assert.deepEqual(word({ assignment: "working", feed: "dropped" }), ["stale", "stale"]);
});

void test("a card counts waiting batches among its pull requests", () => {
  const rows = [createRow("first", "first", { liveness: "idle", reviewPullRequest: 42, reviewQueueWaiting: true }),
    createRow("second", "second", { liveness: "idle", reviewPullRequest: 43 }), createRow("third", "third", { liveness: "idle" })];
  assert.equal(shown(laneLineParts(rows), 99), "3 lanes: 1 idle 2 in PR 1 waiting for batch");
});

void test("groupAgents preserves orchestrator order and creates missing parent groups", () => {
  const rows = [
    createRow("second-orch", "second-orch"),
    createRow("orphan", "orphan", under("missing-orch")),
    createRow("first-orch", "first-orch"),
    createRow("second-lane", "second-lane", under("second-orch")),
    createRow("first-lane", "first-lane", under("first-orch")),
    createRow("unparented-lane", "unparented-lane"),
  ];

  const groups = groupAgents(rows);

  assert.deepEqual(
    groups.map((group) => group.orchestrator?.name ?? group.id),
    ["missing-orch (atlas)", "second-orch", "first-orch", "unparented"],
  );
  assert.deepEqual(
    groups[1]?.lanes.map((lane) => lane.id),
    ["second-lane"],
  );
  assert.deepEqual(
    groups[0]?.lanes.map((lane) => lane.id),
    ["orphan"],
  );
  assert.deepEqual(
    groups[3]?.lanes.map((lane) => lane.id),
    ["unparented-lane"],
  );
});

void test("an orchestrator role opens an empty group without a roster parent or child", () => {
  const groups = groupAgents([
    createRow("term-orch", "fable-cairn-orch", { role: "orchestrator" }),
  ]);

  assert.equal(groups.length, 1);
  assert.equal(groups[0]?.orchestrator?.id, "term-orch");
  assert.deepEqual(groups[0]?.lanes, []);
});

void test("a parented director leads a group without adding to lane counts", () => {
  const orchestrator = createRow("orch", "orch", { role: "orchestrator" });
  const director = createRow("director", "director", { role: "director", ...under("orch") });
  const lane = createRow("lane", "lane", { role: "lane", ...under("director") });
  assert.deepEqual(groupAgents([orchestrator, director, lane]).map(group =>
    [group.orchestrator?.id, group.lanes.map(row => row.id)]), [["orch", []], ["director", ["lane"]]]);
  assert.equal(laneLineParts([director, lane])[0]?.text, "1 lane:");
  // Test contract corrected because: CAI-7182 shows a director's role as a symbol, so nothing is written for it.
  assert.equal(lineageLabel(director), "");
});

void test("same-named parents on two machines produce independent groups", () => {
  const groups = groupAgents([
    createRow("first-lane", "first-lane", {
      machine: "first-machine",
      ...under("shared-parent", "first-machine"),
    }),
    createRow("second-lane", "second-lane", {
      machine: "second-machine",
      ...under("shared-parent", "second-machine"),
    }),
  ]);

  assert.equal(groups.length, 2);
  assert.notEqual(groups[0]?.id, groups[1]?.id);
  assert.deepEqual(groups.map((group) => ({
    machine: group.orchestrator?.machine,
    lanes: group.lanes.map((lane) => lane.id),
  })), [
    { machine: "first-machine", lanes: ["first-lane"] },
    { machine: "second-machine", lanes: ["second-lane"] },
  ]);
});

void test("a lane that has a child of its own stays a lane instead of opening a group", () => {
  // Red: rollup.ts:33, the parentId check dropped from the orchestrator filter, and any row
  // with children opens its own group, so the tree grows a second level.
  const rows = [
    createRow("orch", "orch"),
    createRow("lane-with-child", "lane-with-child", under("orch")),
    createRow("grandchild", "grandchild", under("lane-with-child")),
  ];

  const groups = groupAgents(rows);

  assert.deepEqual(
    groups.map((group) => group.orchestrator?.id ?? group.id),
    ["orch"],
  );
  assert.deepEqual(groups[0]?.lanes.map((lane) => lane.id), ["lane-with-child", "grandchild"]);
});

void test("an idle orchestrator counts a lane running a background shell as working", () => {
  const orchestrator = createRow("orch", "orch");
  const backgroundLane = createRow("background-lane", "background-lane", { ...under("orch"), assignment: "working", background: true });
  const workingLane = createRow("working-lane", "working-lane", { ...under("orch"), assignment: "working" });
  const idleLane = createRow("idle-lane", "idle-lane", under("orch"));

  assert.deepEqual(workingLanesStatus(orchestrator, [backgroundLane, idleLane]), {
    word: "1 lane working",
    tone: "ok",
    title: "1 lane working",
  });
  assert.equal(workingLanesStatus(orchestrator, [backgroundLane, workingLane])?.word, "2 lanes working");
  assert.equal(workingLanesStatus(orchestrator, [idleLane]), null);
  assert.equal(workingLanesStatus(orchestrator, []), null);
  // A background lane on a dropped feed is not known to be running.
  assert.equal(workingLanesStatus(orchestrator, [{ ...backgroundLane, feed: "dropped" }]), null);
});

void test("a lane only waiting on its run is not a lane working, so an orchestrator keeps its own waiting on run", () => {
  const activeRun = { label: "web tests", elapsedSeconds: 60 };
  const orchestrator = createRow("orch", "orch", { activeRun });
  const lane = createRow("run-lane", "run-lane", { ...under("orch"), activeRun });

  assert.equal(workingLanesStatus(orchestrator, [lane]), null);
});

void test("the director role keeps orchestrators and their lanes in separate levels", () => {
  const director = createRow("director", "cairn-director", { role: "director" });
  const orchestrator = createRow("orch", "v1-fleet-orch", { role: "orchestrator", ...under("cairn-director") });
  const firstLane = createRow("first", "first-lane", { role: "lane", ...under("v1-fleet-orch") });
  const secondLane = createRow("second", "second-lane", { role: "lane", ...under("v1-fleet-orch") });
  const summarize = (head: AgentRow) => groupAgents([head, orchestrator, firstLane, secondLane], true).map((group) => ({
    head: group.orchestrator?.name,
    lanes: group.lanes.map((lane) => lane.name),
    children: group.childGroups?.map((child) => [child.orchestrator?.name, child.lanes.map((lane) => lane.name)]),
  }));
  assert.deepEqual(summarize(director), [{
    head: "cairn-director", lanes: [], children: [["v1-fleet-orch", ["first-lane", "second-lane"]]],
  }]);
  assert.deepEqual(summarize({ ...director, role: "lane" }), [{
    head: "cairn-director", lanes: ["v1-fleet-orch", "first-lane", "second-lane"], children: undefined,
  }]);
});

void test("a fit gives back what an earlier one hid, after the part lost its rank", () => {
  const element = fakeElement({ key: "time", text: "· 20s", drop: 1 });
  fitParts([element], () => true);
  assert.equal(element.gone, true);
  element.dataset.drop = undefined;
  fitParts([element], () => false);
  assert.equal(element.gone, false);
});

void test("a run is the word of the row and of its orchestrator's card", () => {
  const waiting = createRow("orch", "orch", { assignment: "waiting", liveness: "idle", activeRun: { label: "build", elapsedSeconds: null } });
  assert.deepEqual([railWord(waiting).word, ownWord(waiting).word], ["waiting on run", "waiting on run"]);
});

// Rows on which the pages' old words differ from the rail's: a head at rest with a pull request, a
// head with its own shell, and lanes in review, on a stopped feed and waiting on a run.
const worded: readonly AgentRow[] = [
  createRow("orch-1", "orch-1", { role: "orchestrator", liveness: "idle", reviewPullRequest: 5 }),
  createRow("busy-1", "busy-1", { ...under("orch-1"), assignment: "working" }),
  createRow("review-1", "review-1", { ...under("orch-1"), liveness: "idle", reviewPullRequest: 12 }),
  createRow("frozen-1", "frozen-1", { ...under("orch-1"), assignment: "question", feed: "dropped" }),
  createRow("run-1", "run-1", { ...under("orch-1"), liveness: "idle", activeRun: { label: "web tests", elapsedSeconds: 720 } }),
  createRow("orch-2", "orch-2", { role: "orchestrator", assignment: "working", background: true }),
];
const wordOf = (row: AgentRow): string => agentWord(row, row.role === "orchestrator").word;
const feeds = [{ machine: "atlas", feed: "live", since: null }];
const noGroups = { read: { kind: "missing" }, writable: true, notSaved: false };
const pageProps = { rows: worded, machineFeeds: feeds, fragment: "", onAgentSelect: () => undefined, onPreSessionSelect: () => undefined };
const ceiling = { timeout: WEB_TEST_HANG_CEILING_MS };

/** The word a page's card prints after the agent's name. */
function printed(markup: string, name: string, attribute: string): string | undefined {
  return new RegExp(`title="${name}">${name}</span>[\\s\\S]*?${attribute}=""[^>]*>([^<]*)`, "u").exec(markup)?.[1];
}

async function component<Props>(path: string, name: string): Promise<ComponentType<Props>> {
  const [loaded] = await loadWebSsrModules([path]) as [Record<string, ComponentType<Props>>];
  return loaded[name]!;
}

void test("the wide Fleet page words each agent as the rail's word function does", ceiling, async () => {
  const page = await component<Record<string, unknown>>("/src/features/fleet/overview/FleetOverview.tsx", "FleetOverview");
  const markup = renderToStaticMarkup(createElement(page, { ...pageProps, railGroups: noGroups }));
  assert.deepEqual(worded.map((row) => printed(markup, row.name, "data-status-word")?.trim()), worded.map(wordOf));
  assert.match(markup, /title="stale: the feed stopped, last seen: question">stale<span class="sr-only">: the feed stopped, last seen: question</u);
  assert.match(markup, /class="sr-only">: pull request #12</u);
  assert.match(markup, />waiting on run<span class="sr-only">: web tests<\/span>/u);
  assert.match(markup, />idle<[\s\S]*?data-lanes-working="">1 lane working</u);
});

void test("the phone and tablet Fleet page words each agent as the rail's word function does", ceiling, async () => {
  const page = await component<Record<string, unknown>>("/src/features/fleet/dashboard/FleetDashboard.tsx", "FleetDashboard");
  const markup = renderToStaticMarkup(createElement(page, {
    ...pageProps, variant: "list", creatingGroup: false, onCreatingGroupChange: () => undefined, railGroups: { snapshot: noGroups },
  }));
  assert.deepEqual(worded.map((row) => printed(markup, row.name, "data-card-status")?.trim()), worded.map(wordOf));
  assert.match(markup, /data-lanes-working="">1 lane working</u);
  assert.equal(/title="(waiting on run: web tests[^"]*)"/u.exec(markup)?.[1], "waiting on run: web tests, 12m");
  assert.match(markup, />waiting on run<span class="sr-only">: web tests<\/span> <span[^>]*>12m</u);
});

void test("the agent page words its agent as the rail's word function does", ceiling, async () => {
  const [surface, stories] = await loadWebSsrModules([
    "/src/features/agent/components/AgentSurface.tsx",
    "/src/features/agent/components/AgentSurface.stories.tsx",
  ]) as [
    { AgentSurface: ComponentType<AgentSurfaceProps>; OwnCardContext: import("react").Context<boolean> },
    { LeaseYours: { args: AgentSurfaceProps } },
  ];
  const shown = worded.map((row) => renderToStaticMarkup(createElement(surface.OwnCardContext, { value: row.role === "orchestrator" },
    createElement(surface.AgentSurface, { ...stories.LeaseYours.args, agent: row }))));
  assert.deepEqual(shown.map((markup) => /data-agent-status="([^"]*)"/u.exec(markup)?.[1]), worded.map(wordOf));
  // A run shows its own age there, not how long the terminal has been quiet.
  assert.match(shown[4]!, /data-agent-feed="live">12m</u);
  assert.match(shown[4]!, />waiting on run<span class="sr-only">: web tests<\/span>/u);
});

void test("the hover on an agent's name words it as the rail's word function does", ceiling, async () => {
  const [page, hover] = await loadWebSsrModules(["/src/app/LiveAgents.tsx", "@cairn/chat-view/agentHover"]) as [
    { LiveAgents: ComponentType<{ snapshot: object; children?: import("react").ReactNode }> },
    { LinkableAgentsContext: import("react").Context<ReadonlyMap<string, { state: string; doing: string }>> },
  ];
  let linked: ReadonlyMap<string, { state: string; doing: string }> = new Map();
  const Read = (): null => {
    linked = useContext(hover.LinkableAgentsContext);
    return null;
  };
  renderToStaticMarkup(createElement(page.LiveAgents, { snapshot: { agents: worded, feeds } }, createElement(Read)));
  assert.deepEqual(worded.map((row) => linked.get(row.name)?.state), worded.map(wordOf));
  assert.equal(linked.get("orch-1")?.doing, "idle · 1 lane working");
  assert.equal(linked.get("run-1")?.doing, "web tests, 12m");

  const runningHead = createRow("orch-1", "orch-1", {
    role: "orchestrator", liveness: "idle", activeRun: { label: "web tests", elapsedSeconds: 720 },
  });
  const workingLanes = ["busy-1", "busy-2"].map((name) => createRow(name, name, { ...under("orch-1"), assignment: "working" }));
  renderToStaticMarkup(createElement(page.LiveAgents, {
    snapshot: { agents: [runningHead, ...workingLanes], feeds },
  }, createElement(Read)));
  assert.equal(linked.get("orch-1")?.state, "waiting on run");
  assert.equal(linked.get("orch-1")?.doing, "web tests, 12m · 2 lanes working");
});

void test("an empty group on the wide page says No agents under its name", ceiling, async () => {
  const page = await component<Record<string, unknown>>("/src/features/fleet/overview/FleetOverview.tsx", "FleetOverview");
  const document = { version: 2, revision: 1, groups: [{ id: "away", name: "All away", memberIds: [], expanded: true }] };
  const markup = renderToStaticMarkup(createElement(page, { ...pageProps, railGroups: { ...noGroups, read: { kind: "valid", document } } }));
  assert.match(markup, />All away<\/h2><p class="fleet-overview__group-empty">No agents<\/p><\/section>/u);
});

void test("the rail's card head says what a stopped feed last saw, as a word and as a dot", ceiling, async () => {
  const rail = await component<Record<string, unknown>>("/src/features/fleet/components/FleetRail.tsx", "FleetRail");
  const rows = [
    createRow("orch-3", "orch-3", { role: "orchestrator", assignment: "question", feed: "dropped" }),
    createRow("lane-3", "lane-3", under("orch-3")),
  ];
  const [wide, narrow] = [560, 180].map((railWidth) =>
    renderToStaticMarkup(createElement(rail, { rows, machineFeeds: feeds, railWidth })));
  assert.match(wide!, />stale<span class="fleet-rail__hidden-text">: the feed stopped, last seen: question</u);
  assert.match(narrow!, /class="fleet-rail__hidden-text">stale: the feed stopped, last seen: question</u);
});

// Test contract corrected because: an agent without a stored role that heads a group (for example after a restart lost its name) must stay prefetched as on main; role: "lane" stays excluded even with children.
void test("chat prefetch follows agent role, keeps roleless group heads, and omits lanes and missing-parent stubs", () => {
  const rows = [
    createRow("director", "director", { role: "director" }),
    createRow("nested-orch", "nested-orch", { role: "orchestrator", ...under("director") }),
    createRow("nested-lane", "nested-lane", { role: "lane", ...under("nested-orch") }),
    createRow("orch-under-orch", "orch-under-orch", { role: "orchestrator", ...under("nested-orch") }),
    createRow("missing-parent-orch", "missing-parent-orch", { role: "orchestrator", ...under("missing-parent") }),
    createRow("solo-orch", "solo-orch", { role: "orchestrator" }),
    createRow("orphan-lane", "orphan-lane", { role: "lane", ...under("missing-parent") }),
    createRow("lane-with-child", "lane-with-child", { role: "lane" }),
    createRow("lane-child", "lane-child", { role: "lane", ...under("lane-with-child") }),
    createRow("legacy-head", "legacy-head"),
    createRow("legacy-child", "legacy-child", under("legacy-head")),
    createRow("parent-stub", "missing-parent (atlas)", { role: "orchestrator", isParentStub: true }),
  ];
  assert.deepEqual(
    prefetchedOrchestrators(rows).map((row) => row.id),
    ["director", "nested-orch", "orch-under-orch", "missing-parent-orch", "solo-orch", "legacy-head"],
  );
});
