import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { PROTOCOL_VERSION_MIN, type AgentRolesRequestMessage, type ServerMessage } from "@cairn/contract";
import { chromium, type Browser, type Page } from "playwright";

import { createLiveFleetSocketBridge } from "../src/features/transport/useLiveFleetSource.ts";
import { roleAwaitsRestart, roleRestartHint, roleSetter, type AgentRoleEntry } from "../src/shared/fleet/agent-roles.ts";
import { LiveFleetSource } from "../src/shared/fleet/liveSource.ts";
import { closeDashboardPage, openDashboardPage, storyFleet } from "./support/fleet-dashboard-page.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";

const NAME = "claude-cairn-orch";
const STARTING = "claude-onboarding-orch";
const UPDATED_AT = "2026-12-22T00:00:00.000Z";

let browser: Browser;
before(async () => { browser = await chromium.launch(); }, { timeout: WEB_TEST_HANG_CEILING_MS });
after(async () => { await browser.close(); });

/** Answers the page's role requests in turn, as createAgentRolesDisposition does. */
function fakeSidecar(page: Page, entries: AgentRoleEntry[] = []) {
  let answered = 0;
  return async (refusal?: "unauthorized" | "internal"): Promise<AgentRolesRequestMessage["operation"]> => {
    await page.waitForFunction((count) => (window.storyRoles?.sent.length ?? 0) > count, answered);
    const { requestId, operation } = await page.evaluate((index) => window.storyRoles!.sent[index]!, answered++);
    if (operation.action !== "list" && refusal === undefined) {
      const { ref } = operation;
      entries = entries.filter((entry) => entry.ref.kind !== ref.kind || entry.ref.node !== ref.node || entry.ref.value !== ref.value);
      if (operation.action === "set") entries.push({ ref, role: operation.role, updatedAt: UPDATED_AT });
    }
    const reply: ServerMessage = refusal === undefined
      ? { type: "agent.roles.snapshot", requestId, entries }
      : { type: "error", requestId, code: refusal, message: "Agent roles unavailable" };
    await page.evaluate((frame) => window.storyRoles!.receive(frame), reply);
    return operation;
  };
}

const openMenu = async (page: Page, name: string) => {
  await page.locator("button.fleet-rail__row", { hasText: name }).first().click({ button: "right", force: true });
  return page.getByRole("menuitem", { name: /^Set role/ });
};
const openRoles = async (page: Page, name = NAME) => { await (await openMenu(page, name)).press("ArrowRight"); };
const choose = async (page: Page, role: string) => {
  await openRoles(page);
  await page.getByRole("menuitem", { name: role, exact: true }).click();
};
/** The role the open menu marks; closes the menu. */
const markedRole = async (page: Page): Promise<string> => {
  await openRoles(page);
  // The submenu is its own portal, outside the root menu element.
  const marked = await page.locator("[role=menu] [aria-current=true]").innerText();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await page.locator("[data-rail-row-menu]").first().waitFor({ state: "detached" });
  return marked.replace("✓", "").trim();
};

/** Every role's word begins at the same place, whichever entry is checked; closes the menu. */
const assertOneLabelColumn = async (page: Page): Promise<void> => {
  await openRoles(page);
  const starts = await Promise.all(["Director", "Orchestrator", "Lane", "Use name"].map((name) => page.getByRole("menuitem", { name, exact: true }).evaluate((item) => {
    const range = document.createRange();
    range.selectNodeContents([...item.childNodes].findLast((node) => node.nodeType === Node.TEXT_NODE)!);
    return Math.round(range.getBoundingClientRect().left);
  })));
  assert.equal(new Set(starts).size, 1, `words begin at ${starts.join(", ")}`);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await page.locator("[data-rail-row-menu]").first().waitFor({ state: "detached" });
};

void test("the Fleet page's cards put a role's symbol before the name, and read it after", { timeout: WEB_TEST_HANG_CEILING_MS }, async () => {
  const page = await openDashboardPage(browser, { width: 412, height: 915 });
  try {
    const head = page.locator("[data-dashboard-head]").first();
    const [mark, name, dot] = await Promise.all([".role-symbol", ".fleet-dashboard__name", ".fleet-dashboard__dot"]
      .map(async (selector) => (await head.locator(selector).first().boundingBox())!));
    assert.ok(dot!.x + dot!.width <= mark!.x && mark!.x + mark!.width <= name!.x, "dot, symbol, name");
    assert.ok(Math.abs((mark!.y + mark!.height / 2) - (name!.y + name!.height / 2)) < 2, "centred on the name's line");
    assert.match(await head.textContent() ?? "", /claude-cairn-orchOrchestrator/u);
  } finally {
    await closeDashboardPage(page);
  }
  const directed = await openDashboardPage(browser, { width: 412, height: 915 }, {
    snapshot: storyFleet((rows) => rows.map((row) => row.name === "claude-cairn-orch" ? { ...row, role: "director" as const } : row)),
  });
  try {
    const head = directed.locator('[data-dashboard-head][data-agent-name="claude-cairn-orch"]');
    await head.waitFor();
    assert.equal(await head.locator(".lucide-crown").count(), 1, "a director's head");
    assert.match(await head.textContent() ?? "", /claude-cairn-orchDirector/u);
  } finally {
    await closeDashboardPage(directed);
  }
  // An orchestrator under another has a plain card, and keeps its symbol.
  const nested = await openDashboardPage(browser, { width: 412, height: 915 }, {
    snapshot: storyFleet((rows) => rows.map((row) => row.name === "codex-cairn-orch" ? { ...row, role: "orchestrator" as const,
      parentRef: { kind: "name", node: row.machine, name: "claude-cairn-orch" } as const } : row)),
  });
  try {
    const card = nested.locator('[data-agent-name="codex-cairn-orch"]').first();
    await card.waitFor();
    assert.equal(await card.locator(".lucide-shield").count(), 1, "a nested orchestrator's card");
    for (const line of [card, nested.locator("[data-dashboard-head]").first()]) {
      const [mark, name] = await Promise.all([".role-symbol", ".fleet-dashboard__name"].map(async (selector) => (await line.locator(selector).first().boundingBox())!));
      assert.equal(Math.round(name!.x - mark!.x - mark!.width), 4, "symbol to name");
    }
  } finally {
    await closeDashboardPage(nested);
  }
  const orphaned = await openDashboardPage(browser, { width: 412, height: 915 }, {
    snapshot: storyFleet((rows) => rows.map((row) => row.name === "codex-cairn-orch"
      ? { ...row, parentRef: { kind: "name", node: row.machine, name: "gone-orch" } as const } : row)),
  });
  try {
    const head = orphaned.locator('[data-agent-name^="gone-orch ("]');
    await head.waitFor();
    assert.equal(await head.locator(".role-symbol").count(), 0, "a parent that is not there");
  } finally {
    await closeDashboardPage(orphaned);
  }
  const snapshot = storyFleet((rows) => rows.map((row) => row.name === "claude-cairn-orch" ? { ...row, role: "lane" as const } : row));
  const asLane = await openDashboardPage(browser, { width: 412, height: 915 }, { snapshot });
  try {
    const head = asLane.locator('[data-dashboard-head][data-agent-name="claude-cairn-orch"]');
    await head.waitFor();
    assert.equal(await head.locator(".role-symbol").count(), 0, "a head with lanes whose role is lane");
  } finally {
    await closeDashboardPage(asLane);
  }
});

void test("Set role stores the chosen role, keeps it on a refusal, and Use name clears every stored ref", async () => {
  const snapshot = storyFleet((rows) => rows.map((row) => row.name === NAME
    ? { ...row, cairnAgentId: "cairn-orch", cairnAgentIdStatus: "bound" } : row));
  const agent = snapshot.agents.find((row) => row.name === NAME)!;
  const cairn = { kind: "cairn", node: agent.machine, value: "cairn-orch" } as const;
  const session = { kind: "session", node: agent.machine, value: JSON.stringify([agent.agentKind, agent.sessionId]) } as const;
  const page = await openDashboardPage(browser, { width: 1280, height: 900 }, { route: "/agents/new", snapshot, roles: true });
  try {
    const sidecar = fakeSidecar(page, [{ ref: session, role: "lane", updatedAt: UPDATED_AT }]);
    assert.deepEqual(await sidecar(), { action: "list" });
    assert.equal(await markedRole(page), "Lane");

    // The menu is where a symbol is learned: each stands beside its word, and a lane has none.
    await openRoles(page);
    for (const [role, symbols] of [["Director", ".lucide-crown"], ["Orchestrator", ".lucide-shield"], ["Lane", "svg"]] as const) {
      assert.equal(await page.getByRole("menuitem", { name: role, exact: true }).locator(symbols).count(), role === "Lane" ? 0 : 1, role);
    }
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await page.locator("[data-rail-row-menu]").first().waitFor({ state: "detached" });
    await assertOneLabelColumn(page);

    await choose(page, "Director");
    assert.deepEqual(await sidecar(), { action: "set", ref: cairn, role: "director" });
    assert.equal(await markedRole(page), "Director");
    await assertOneLabelColumn(page);

    await choose(page, "Orchestrator");
    await sidecar("internal");
    await page.getByRole("button", { name: "Agent roles unavailable" }).click();
    assert.equal(await markedRole(page), "Director");

    await choose(page, "Use name");
    assert.deepEqual(await sidecar(), { action: "clear", ref: session });
    assert.deepEqual(await sidecar(), { action: "clear", ref: cairn });
    assert.equal(await markedRole(page), "Use name");
  } finally {
    await closeDashboardPage(page);
  }
});

void test("a role set by a director leaves the phone's row alone, and the menu names the director as it is called now", async () => {
  const setter = "codex-cairn-orch";
  const snapshot = storyFleet((rows) => rows.map((row) => {
    if (row.name === NAME) return { ...row, cairnAgentId: "cairn-orch", cairnAgentIdStatus: "bound", role: "orchestrator", startedRole: "lane" };
    return row.name === setter ? { ...row, cairnAgentId: "cairn-director", cairnAgentIdStatus: "bound" } : row;
  }));
  const node = snapshot.agents.find((row) => row.name === NAME)!.machine;
  const setterNode = snapshot.agents.find((row) => row.name === setter)!.machine;
  const entry = (value: string): AgentRoleEntry => ({ ref: { kind: "cairn", node, value: "cairn-orch" }, role: "orchestrator", updatedAt: UPDATED_AT,
    setByDirector: { ref: { kind: "cairn", node: setterNode, value }, name: "an-earlier-name" } });
  for (const [value, by] of [["cairn-director", `director ${setter}`], ["not-in-the-list", "the director"]] as const) {
    const page = await openDashboardPage(browser, { width: 884, height: 1000 }, { route: "/agents/new", snapshot, roles: true, context: { hasTouch: true, isMobile: true } });
    try {
      await fakeSidecar(page, [entry(value)])();
      const header = page.locator(".fleet-rail__group-header", { hasText: NAME }).first();
      const [box, arrow, row, note] = await Promise.all([header, header.locator(".fleet-rail__group-toggle"), header.locator(".rail-row-menu__anchor"), header.getByText("Restart to apply")]
        .map(async (part) => (await part.boundingBox())!));
      assert.ok(row!.x >= arrow!.x + arrow!.width - 1 && row!.y < arrow!.y + arrow!.height, "the arrow stands beside the row");
      assert.ok(note!.y >= row!.y + row!.height - 1, "the restart note stands under the row");
      assert.ok(box!.x + box!.width - row!.x - row!.width < 2, "the row and its menu button reach the right edge");
      await openRoles(page);
      await page.getByText(`Set by ${by}, `).waitFor();
      assert.equal(await page.getByText("Set by").count(), 1, "only the menu says who set the role");
    } finally {
      await closeDashboardPage(page);
    }
  }
});

void test("a role's setter is named from the only row that holds its ref", () => {
  const [row] = storyFleet((rows) => rows.filter(({ name }) => name === NAME)).agents;
  const director = { ...row!, cairnAgentId: "cairn-director", cairnAgentIdStatus: "bound" as const };
  const setByDirector = { ref: { kind: "cairn" as const, node: director.machine, value: "cairn-director" }, name: "an-earlier-name" };
  const cases = [
    ["a name Cairn restored", [{ ...director, agentName: null, publishedName: "claude", name: "cairn-director" }], "director cairn-director"],
    ["an agent without a name", [{ ...director, agentName: null }], "the director"],
    ["two rows with the ref", [director, { ...director, name: "copy" }], "the director"],
    ["a stand-in for a parent that is away", [{ ...director, isParentStub: true as const }], "the director"],
  ] as const;
  for (const [label, agents, setter] of cases) assert.equal(roleSetter({ setByDirector }, agents), setter, label);
  assert.equal(roleSetter({}, [director]), "you");
});

void test("Set role is disabled with its reason for a starting agent and a signed-out operator", async () => {
  const snapshot = storyFleet((rows) => rows.map((row) => row.name === STARTING ? { ...row, sessionId: null } : row));
  const page = await openDashboardPage(browser, { width: 1280, height: 900 }, { route: "/agents/new", snapshot, roles: true });
  try {
    await fakeSidecar(page)("unauthorized");
    for (const [name, reason] of [[STARTING, "Agent is starting"], [NAME, "Sign in first"]] as const) {
      const entry = await openMenu(page, name);
      assert.equal(await entry.getAttribute("aria-disabled"), "true", name);
      assert.equal(await entry.getAttribute("title"), reason);
      await page.keyboard.press("Escape");
      await entry.waitFor({ state: "detached" });
    }
  } finally {
    await closeDashboardPage(page);
  }
});

void test("the fleet connection lists roles once a menu needs them, and drops them on an expired sign-in or a close", async () => {
  const sent: Array<{ type: string; requestId: string; operation?: unknown }> = [];
  const bridge = createLiveFleetSocketBridge(new LiveFleetSource(), {
    sendRef: { current: (payload) => { sent.push(JSON.parse(payload) as (typeof sent)[number]); return true; } },
    closeForReconnectRef: { current: () => undefined },
  });
  const receive = (frame: object) => bridge.callbacks.onMessage(new MessageEvent("message", { data: JSON.stringify(frame) }));
  bridge.callbacks.onOpen(new Event("open"), () => true, () => undefined);
  receive({ type: "hello.ack", requestId: sent[0]!.requestId, nodeId: "mac", ownerId: "owner", capabilities: [],
    protocolVersion: PROTOCOL_VERSION_MIN, protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MIN } });
  const requests = () => sent.filter((frame) => frame.type === "agent.roles.request");
  assert.deepEqual(requests(), []);
  bridge.agentRoles.subscribe(() => undefined);
  bridge.agentRoles.subscribe(() => undefined);
  const [list, ...others] = requests();
  assert.deepEqual(list?.operation, { action: "list" });
  assert.deepEqual(others, []);
  assert.deepEqual(bridge.agentRoles.view(), { kind: "loading" });
  receive({ type: "agent.roles.snapshot", requestId: list.requestId, entries: [] });
  assert.deepEqual(bridge.agentRoles.view(), { kind: "ready", entries: [] });
  const change = bridge.agentRoles.change({ kind: "cairn", node: "mac", value: "cairn-orch" }, "director");
  receive({ type: "error", requestId: requests()[1]!.requestId, code: "unauthorized", message: "Agent roles unavailable" });
  await assert.rejects(change, /Agent roles unavailable/u);
  assert.deepEqual(bridge.agentRoles.view(), { kind: "signed-out" });
  bridge.callbacks.onClose({} as CloseEvent);
  assert.deepEqual(bridge.agentRoles.view(), { kind: "unavailable" });
});

void test("a restart is awaited only where the role differs from a known start role", () => {
  const rows = [
    ["differs", { role: "orchestrator", startedRole: "lane" }, true],
    ["agrees, as after a start with the new role", { role: "orchestrator", startedRole: "orchestrator" }, false],
    ["start role unknown", { role: "orchestrator" }, false],
    ["role unknown", { startedRole: "lane" }, false],
    ["feed unreachable", { role: "orchestrator", startedRole: "lane", feed: "unreachable" }, false],
    ["away for an account switch", { role: "orchestrator", startedRole: "lane", away: true }, false],
  ] as const;
  for (const [label, row, awaited] of rows) assert.equal(roleAwaitsRestart({ feed: "live", ...row }), awaited, label);
});

void test("the restart note says to resume only for kinds a resume gives the set role", () => {
  for (const agentKind of ["claude", "codex", "gemini"] as const) assert.equal(roleRestartHint({ agentKind }), "End the agent and resume its conversation");
  assert.equal(roleRestartHint({ agentKind: "muse" }), undefined);
});

void test("Restart to apply is a button with a confirm row for Claude and Codex, and a menu entry where the start role is unknown", { timeout: WEB_TEST_HANG_CEILING_MS }, async () => {
  const codex = "scratch-grok";
  const withRoles = (startedRole: "lane" | undefined) => storyFleet((rows) => rows.map((row) => row.name === NAME || row.name === codex
    ? { ...row, occurrenceId: `occurrence-${row.name}`, cairnAgentId: `id-${row.name}`, cairnAgentIdStatus: "bound" as const, role: "orchestrator" as const,
      ...(row.name === codex ? { agentKind: "codex" as const } : {}),
      ...(startedRole === undefined ? {} : { startedRole }) } : row));
  const view = { route: "/agents/new", roles: true } as const;
  const known = await openDashboardPage(browser, { width: 1280, height: 900 }, { ...view, snapshot: withRoles("lane") });
  try {
    const notes = known.getByRole("button", { name: "Restart to apply" });
    assert.equal(await notes.count(), 2);
    const note = notes.first();
    await note.click();
    const confirm = known.getByRole("group", { name: "Restart to apply" });
    await confirm.getByText("Restart with the new role?").waitFor();
    assert.equal(await confirm.getByRole("button", { name: "Restart", exact: true }).count(), 1);
    await confirm.getByRole("button", { name: "Cancel" }).click();
    await note.waitFor();
    await openMenu(known, codex);
    await known.getByRole("menuitem", { name: /^Permissions/u }).press("ArrowRight");
    const permissions = known.getByRole("menuitem", { name: "Switch to bypass permissions" });
    await permissions.waitFor();
    assert.equal(await permissions.getAttribute("aria-disabled"), "true");
  } finally {
    await closeDashboardPage(known);
  }
  const unknown = await openDashboardPage(browser, { width: 1280, height: 900 }, { ...view, snapshot: withRoles(undefined) });
  try {
    const agent = withRoles(undefined).agents.find((row) => row.name === NAME)!;
    await fakeSidecar(unknown, [{ ref: { kind: "cairn", node: agent.machine, value: `id-${NAME}` }, role: "orchestrator", updatedAt: UPDATED_AT }])();
    assert.equal(await unknown.getByText("Restart to apply").count(), 0, "no note");
    await openRoles(unknown);
    await unknown.getByRole("menuitem", { name: "Restart to apply", exact: true }).click();
    await unknown.getByText("Restart with the new role?").waitFor();
  } finally {
    await closeDashboardPage(unknown);
  }
});
