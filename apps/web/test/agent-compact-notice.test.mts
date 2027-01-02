import assert from "node:assert/strict";
import test, { before } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { agentStateSchema, LOCAL_SIGN_IN_PATH, MODEL_SWITCH_NOTICES, PROTOCOL_VERSION_MAX, PROTOCOL_VERSION_MIN, UNRECORDED_LAUNCH_VALUE, type ServerMessage } from "@cairn/contract";
import { chromium, type JSHandle, type Locator, type Page } from "playwright";

import { modelChangeReducer as reduceModel } from "../src/features/agent/components/modelChange.ts";
import type { CompactNoticeStory } from "./agent-compact-notice-harness.mts";
import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";

type ModelMemory = Parameters<typeof reduceModel>[0];
type ModelEvent = Parameters<typeof reduceModel>[1];
let ModelControl: typeof import("../src/features/agent/components/AgentModelControl.tsx").AgentModelControl;
before(async () => {
  const [loaded] = await loadWebSsrModules(["/src/features/agent/components/AgentModelControl.tsx"]);
  ({ AgentModelControl: ModelControl } = loaded as typeof import("../src/features/agent/components/AgentModelControl.tsx"));
}, { timeout: WEB_TEST_HANG_CEILING_MS });

const initialModel = (): ModelMemory => ({ lastId: 0, pending: { kind: "none" }, sending: { kind: "idle" },
  notice: null, reported: "sonnet", source: "live", agentKind: "claude" });
const applyModel = (state: ModelMemory, ...events: ModelEvent[]): ModelMemory => events.reduce(reduceModel, state);
const picked = (id: number, model: string, source: "live" | "unconfirmed" = "live"): ModelEvent => ({ kind: "picked", id, model, previous: "sonnet", source });
const delivered = (id: number): ModelEvent => ({ kind: "answer", id, reply: { outcome: "delivered" }, working: false });
const reading = (id: number, model: string, source: "live" | "unconfirmed"): ModelEvent => ({ kind: "reading", id, model, source, agentKind: "claude" });
const working = (id: number, background = false): ModelEvent => ({ kind: "work", id, background, feed: "live" });
const resting = (id: number, model: string, source: "live" | "unconfirmed"): ModelEvent => ({ kind: "idle", id, model, source, agentKind: "claude", feed: "live" });
void test("A live reading before delivery confirms the delivered pick", () => {
  const state = applyModel(initialModel(), picked(1, "opus"), reading(1, "claude-opus-5-6", "live"), delivered(1));
  assert.equal(state.pending.kind, "none");
  assert.equal(state.notice, null);
  for (const [model, source, choice] of [["opus", "unconfirmed", "opus"], [UNRECORDED_LAUNCH_VALUE, "live", "opus"],
    ["sonnet", "live", "sonnet"], ["haiku", "live", "opus"]] as const) {
    assert.equal(applyModel(initialModel(), picked(1, choice), reading(1, model, source), delivered(1)).pending.kind, "pending");
  }
});
void test("A live reading before a refusal confirms the earlier pick", () => {
  const state = applyModel(initialModel(), picked(1, "opus"), delivered(1), picked(2, "sonnet"), reading(2, "opus", "live"),
    { kind: "answer", id: 2, reply: { outcome: "refused", reason: "Not in the model menu" }, working: false });
  assert.equal(state.pending.kind, "none");
  assert.equal(state.notice, "Not in the model menu");
});
void test("A refused later pick preserves the delivered pick and its refusal", () => {
  const state = applyModel(initialModel(), picked(1, "opus"), delivered(1), picked(2, "haiku", "unconfirmed"),
    { kind: "answer", id: 2, reply: { outcome: "refused", reason: "Not in the model menu" }, working: false });
  assert.equal(state.pending.kind, "pending");
  if (state.pending.kind === "pending") assert.equal(state.pending.model, "opus");
  assert.equal(state.notice, "Not in the model menu");
  assert.equal(state.sending.kind, "idle");
});
void test("A reading during a later send cannot settle that pick", () => {
  const state = applyModel(initialModel(), picked(1, "opus"), delivered(1), picked(2, "haiku", "unconfirmed"), reading(2, "haiku", "live"));
  assert.equal(state.sending.kind, "sending");
  assert.equal(state.pending.kind, "pending");
  if (state.pending.kind === "pending") assert.equal(state.pending.model, "opus");
  assert.equal(applyModel(state, delivered(2)).pending.kind, "none");
});
void test("Default model notices survive the answer until the next pick", () => {
  for (const reason of [MODEL_SWITCH_NOTICES["default-changed"], MODEL_SWITCH_NOTICES["default-unchecked"]]) {
    const switched = applyModel(initialModel(), picked(1, "opus"), { kind: "answer", id: 1, reply: { outcome: "refused", reason }, working: false });
    assert.equal(switched.pending.kind, "pending");
    const answered = applyModel(switched, reading(1, "opus", "live"));
    assert.equal(answered.pending.kind, "none");
    assert.equal(answered.notice, reason);
    assert.equal(applyModel(answered, picked(2, "haiku")).notice, null);
  }
});
void test("An unknown reported model uses the placeholder", () => {
  const state = applyModel(initialModel(), reading(0, UNRECORDED_LAUNCH_VALUE, "live"));
  assert.equal(state.reported, undefined);
  const markup = renderToStaticMarkup(createElement(ModelControl, {
    offer: { send: () => Promise.resolve({ outcome: "delivered" as const }), models: ["opus"] }, reason: undefined,
    model: UNRECORDED_LAUNCH_VALUE, modelSource: "live", noticeTarget: null,
    agent: { agentKind: "claude", assignment: "waiting", liveness: "idle", questionId: null, feed: "live" },
  }));
  assert.match(markup, /value=""[^>]*selected=""[^>]*>Model unknown/u);
});
void test("A live answer after the last pick settles it", () => {
  const state = applyModel(initialModel(), picked(1, "opus"), delivered(1), reading(1, "sonnet", "unconfirmed"),
    picked(2, "sonnet", "unconfirmed"), delivered(2), reading(2, "sonnet", "live"));
  assert.equal(state.pending.kind, "none");
  assert.equal(state.notice, null);
});
void test("Live idle after foreground work settles the reported model", () => {
  const state = applyModel(initialModel(), picked(1, "opus"), delivered(1), working(1), resting(1, "sonnet", "live"));
  assert.equal(state.pending.kind, "none");
  assert.equal(state.notice, "Model not changed");
  assert.equal(applyModel(initialModel(), picked(1, "opus"), delivered(1), working(1), resting(1, "", "live")).notice, null);
  const underway = applyModel(initialModel(), picked(1, "opus"), { kind: "answer", id: 1, reply: { outcome: "delivered" }, working: true });
  const disconnected = applyModel(underway, { kind: "idle", id: 1, model: "sonnet", source: "live", agentKind: "claude", feed: "dropped" });
  assert.equal(disconnected.pending.kind, "pending");
  assert.equal(applyModel(disconnected, resting(1, "sonnet", "live")).notice, "Model not changed");
});
void test("Background work alone does not settle a model pick", () => {
  const state = applyModel(initialModel(), picked(1, "opus"), working(1), delivered(1), resting(1, "sonnet", "live"),
    working(1, true), resting(1, "sonnet", "live"));
  assert.equal(state.pending.kind, "pending");
  assert.equal(state.notice, null);
});
void test("Unconfirmed idle does not settle a model pick", () => {
  const state = applyModel(initialModel(), picked(1, "opus"), delivered(1), reading(1, "sonnet", "unconfirmed"), working(1), resting(1, "sonnet", "unconfirmed"));
  assert.equal(state.pending.kind, "pending");
  const answered = applyModel(state, reading(1, "opus", "live"));
  assert.equal(answered.pending.kind, "none");
  assert.equal(answered.notice, null);
});
void test("A model alias matches the reported version", () => {
  const state = applyModel(initialModel(), picked(1, "opus"), delivered(1), working(1), resting(1, "claude-opus-5-6", "live"));
  assert.equal(state.pending.kind, "none");
  assert.equal(state.notice, null);
});
void test("A stale reply or reading cannot change a later pick", () => {
  const state = applyModel(initialModel(), picked(1, "opus"), picked(2, "haiku"), delivered(1), reading(1, "opus", "live"));
  assert.equal(state.sending.kind, "sending");
  if (state.sending.kind === "sending") assert.equal(state.sending.model, "haiku");
  assert.equal(state.pending.kind, "none");
  assert.equal(state.reported, "sonnet");
});

void test("New conversation sends /clear only after its confirmation", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
    await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
    const story = await page.evaluateHandle(async (origin) => {
      const harness = await import(`${origin}/test/agent-compact-notice-harness.mts`) as typeof import("./agent-compact-notice-harness.mts");
      return harness.mountCompactNotice();
    }, sharedWebTestServerUrl());
    const button = page.getByRole("button", { name: "New conversation" });
    const dialog = page.getByRole("alertdialog", { name: "New conversation confirmation" });
    await button.click();
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await dialog.waitFor({ state: "detached" });
    assert.deepEqual(await story.evaluate((mounted) => mounted.sent()), []);
    await button.click();
    await dialog.getByRole("button", { name: "Start" }).click();
    await page.getByText("Starting", { exact: true }).waitFor();
    assert.deepEqual(await story.evaluate((mounted) => mounted.sent()), ["/clear"]);
    assert.equal(await button.isDisabled(), true);
  } finally {
    await browser.close();
  }
});

void test("picking a model sends it for this session and shows why it was refused", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
    await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
    const story = await page.evaluateHandle(async (origin) => {
      const harness = await import(`${origin}/test/agent-compact-notice-harness.mts`) as typeof import("./agent-compact-notice-harness.mts");
      return harness.mountCompactNotice();
    }, sharedWebTestServerUrl());
    await page.getByRole("combobox", { name: "Model" }).selectOption("opus");
    assert.deepEqual(await story.evaluate((mounted) => mounted.sent()), ["/session-model opus"]);
    await page.getByText("Changing model", { exact: true }).waitFor();
    await story.evaluate((mounted) => mounted.refuse("Not in the model menu"));
    await page.getByText("Not in the model menu", { exact: true }).waitFor();
  } finally {
    await browser.close();
  }
});

/** The header's commands on an idle Claude agent, with a clock the test can step. */
async function withCommands(body: (parts: {
  page: Page; story: JSHandle<CompactNoticeStory>; button: Locator; dialog: Locator; start: Locator; cancel: Locator; rowFocused: () => Promise<unknown>;
}) => Promise<void>): Promise<void> {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ hasTouch: true });
    page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
    await page.clock.install();
    await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
    const story = await page.evaluateHandle(async (origin) => {
      const harness = await import(`${origin}/test/agent-compact-notice-harness.mts`) as typeof import("./agent-compact-notice-harness.mts");
      return harness.mountCompactNotice();
    }, sharedWebTestServerUrl());
    const button = page.getByRole("button", { name: "New conversation" });
    const dialog = page.getByRole("alertdialog", { name: "New conversation confirmation" });
    await body({
      page, story, button, dialog,
      start: dialog.getByRole("button", { name: "Start" }),
      cancel: dialog.getByRole("button", { name: "Cancel" }),
      rowFocused: () => page.waitForFunction(() => document.activeElement?.getAttribute("tabindex") === "-1"
        && document.activeElement.textContent?.includes("New conversation") === true),
    });
  } finally {
    await browser.close();
  }
}

void test("Header controls explain why they are off and keep their existing availability", async () => {
  await withCommands(async ({ page, story }) => {
    const controls = [page.getByRole("combobox", { name: "Model" }), page.getByRole("button", { name: "Compact", exact: true }),
      page.getByRole("button", { name: "New conversation", exact: true })];
    const labels = ["Model", "Compact", "New conversation"];
    const rows = [
      ["rest", false, undefined], ["work", true, "Agent is working"], ["background", true, "Background work running"],
      ["ask", true, "Question open"], ["disconnect", true, "feed dropped"],
    ] as const;
    for (const [change, disabled, reason] of rows) {
      await story.evaluate((mounted) => mounted.rest());
      await story.evaluate((mounted, method) => mounted[method](), change);
      for (const [index, control] of controls.entries()) {
        if (disabled) await control.and(page.locator(":disabled")).waitFor();
        else await control.and(page.locator(":enabled")).waitFor();
        assert.equal(await control.isDisabled(), disabled, `${change}: ${labels[index]}`);
        if (reason === undefined) continue;
        await control.and(page.locator(`[aria-description="${reason}"]`)).waitFor();
        assert.equal(await control.getAttribute("aria-description"), reason);
        const explanation = page.getByRole("button", { name: "Why unavailable" }).nth(index);
        if (index === 0) await explanation.press("Enter");
        else if (index === 1) await explanation.tap();
        else await explanation.click();
        const details = page.getByRole("dialog");
        await details.waitFor();
        assert.equal(await details.textContent(), reason);
        await page.keyboard.press("Escape");
      }
    }
    assert.deepEqual(await story.evaluate((mounted) => mounted.sent()), []);
    await story.evaluate((mounted) => { mounted.rest(); mounted.emptyModels(); });
    await controls[0]!.and(page.locator('[aria-description="Feature unavailable"]')).waitFor();
    assert.equal(await controls[0]!.getAttribute("aria-description"), "Feature unavailable");
  });
});
void test("A message box draft leaves the header controls on", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
    await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
    const story = await page.evaluateHandle(async (origin) => {
      const harness = await import(`${origin}/test/agent-compact-notice-harness.mts`) as typeof import("./agent-compact-notice-harness.mts");
      return harness.mountDraftSurface();
    }, sharedWebTestServerUrl());
    await page.locator("#agent-send-prompt").fill("A draft");
    await story.evaluate((mounted) => mounted.refresh());
    for (const control of [page.getByRole("combobox", { name: "Model" }), page.getByRole("button", { name: "Compact", exact: true }),
      page.getByRole("button", { name: "New conversation", exact: true })]) assert.equal(await control.isEnabled(), true);
  } finally {
    await browser.close();
  }
});
void test("Fixed size explains its dimensions at the switch", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
    await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
    await page.evaluate(async (origin) => {
      const harness = await import(`${origin}/test/agent-compact-notice-harness.mts`) as typeof import("./agent-compact-notice-harness.mts");
      harness.mountFixedSize();
    }, sharedWebTestServerUrl());
    const description = "Keeps this terminal 120x40 on every device";
    assert.equal(await page.getByRole("checkbox", { name: "Fixed size" }).getAttribute("aria-description"), description);
    await page.getByRole("button", { name: "About fixed size" }).press("Enter");
    await page.getByText(description, { exact: true }).waitFor();
  } finally {
    await browser.close();
  }
});
void test("Fixed size words open help on a phone and the checkbox remains separate", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
    await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
    await page.addStyleTag({ url: `${sharedWebTestServerUrl()}/src/styles.css` });
    const story = await page.evaluateHandle(async (origin) => {
      const harness = await import(`${origin}/test/agent-compact-notice-harness.mts`) as typeof import("./agent-compact-notice-harness.mts");
      return harness.mountFixedSize();
    }, sharedWebTestServerUrl());
    const checkbox = page.getByRole("checkbox", { name: "Fixed size" });
    await page.locator("label").filter({ has: checkbox }).tap();
    assert.deepEqual(await story.evaluate((mounted) => mounted.sent()), [false]);
    await page.evaluate(() => { document.documentElement.dataset.agentSurfaceLayout = "phone"; });
    const help = page.getByRole("button", { name: "About fixed size" });
    assert.equal((await help.innerText()).trim(), "Fixed size");
    const bounds = await help.boundingBox();
    assert.ok(bounds !== null && bounds.width >= 44 && bounds.height >= 44);
    assert.ok((await checkbox.boundingBox())!.x + (await checkbox.boundingBox())!.width <= bounds.x);
    await help.tap();
    await page.getByText("Keeps this terminal 120x40 on every device", { exact: true }).waitFor();
    assert.deepEqual(await story.evaluate((mounted) => mounted.sent()), [false]);
    await page.keyboard.press("Escape"); await checkbox.tap();
    assert.deepEqual(await story.evaluate((mounted) => mounted.sent()), [false, false]);
  } finally {
    await browser.close();
  }
});
void test("Model shows the reported value through a switch and a refusal", async () => {
  await withCommands(async ({ page, story }) => {
    const model = page.getByRole("combobox", { name: "Model" });
    assert.equal(await model.inputValue(), "sonnet");
    assert.deepEqual(await model.locator("option").allTextContents(), ["Model unknown", "sonnet", "opus", "haiku"]);
    await model.selectOption("opus");
    assert.deepEqual(await story.evaluate((mounted) => mounted.sent()), ["/session-model opus"]);
    assert.equal(await model.inputValue(), "opus");
    await story.evaluate((mounted) => mounted.deliver());
    await model.and(page.locator(":enabled")).waitFor();
    assert.equal(await page.getByText("Changing model", { exact: true }).count(), 1);
    await story.evaluate((mounted) => mounted.reportModel("sonnet", "unconfirmed"));
    assert.equal(await model.inputValue(), "opus");
    await page.getByText("Changing model", { exact: true }).waitFor();
    await story.evaluate((mounted) => mounted.reportModel("haiku", "live"));
    await page.getByText("Changing model", { exact: true }).waitFor({ state: "detached" });
    assert.equal(await model.inputValue(), "haiku");
    await model.selectOption("opus");
    await story.evaluate((mounted) => mounted.refuse("Not in the model menu"));
    await page.getByText("Not in the model menu", { exact: true }).waitFor();
    assert.equal(await model.inputValue(), "haiku");
    await story.evaluate((mounted) => mounted.nextSession());
    await model.selectOption("opus");
    await story.evaluate((mounted) => mounted.deliver());
    await model.and(page.locator(":enabled")).waitFor();
    await story.evaluate((mounted) => mounted.reportModel("sonnet", "unconfirmed"));
    await model.selectOption("haiku");
    await story.evaluate((mounted) => mounted.refuse("Not in the model menu"));
    await page.getByText("Not in the model menu", { exact: true }).waitFor();
    assert.equal(await model.inputValue(), "opus");
    assert.equal(await page.getByText("Changing model", { exact: true }).count(), 1);
  });
});
void test("A reopened page marks the reported model as changing when its feed is unconfirmed", async () => {
  await withCommands(async ({ page, story }) => {
    const model = page.getByRole("combobox", { name: "Model" });
    await story.evaluate((mounted) => { mounted.reportModel("sonnet", "unconfirmed"); mounted.reload(); });
    assert.equal(await model.inputValue(), "sonnet");
    assert.equal(await page.getByText("Changing model", { exact: true }).count(), 1);
    await model.selectOption("opus");
    await story.evaluate((mounted) => mounted.refuse("Not in the model menu"));
    await page.getByText("Not in the model menu", { exact: true }).waitFor();
    assert.equal(await page.getByText("Changing model", { exact: true }).count(), 1);
    assert.equal(await model.inputValue(), "sonnet");
    await story.evaluate((mounted) => mounted.reportModel("haiku", "live"));
    assert.equal(await model.inputValue(), "haiku");
    assert.equal(await page.getByText("Changing model", { exact: true }).count(), 0);
    await story.evaluate((mounted) => mounted.reload());
    assert.equal(await model.inputValue(), "haiku");
    assert.equal(await page.getByText("Changing model", { exact: true }).count(), 0);
    await story.evaluate((mounted, unknown) => mounted.reportModel(unknown, "live"), UNRECORDED_LAUNCH_VALUE);
    assert.equal(await model.inputValue(), "");
    assert.equal(await model.locator("option:checked").textContent(), "Model unknown");
    await story.evaluate((mounted) => mounted.reload());
    assert.equal(await model.inputValue(), "");
    assert.equal(await model.locator("option:checked").textContent(), "Model unknown");
  });
});

void test("The New conversation question does not come back with the commands", async () => {
  await withCommands(async ({ story, button, dialog }) => {
    await button.click();
    await dialog.waitFor();
    await story.evaluate((mounted) => mounted.withdraw());
    await dialog.waitFor({ state: "detached" });
    await story.evaluate((mounted) => mounted.offer());
    await button.waitFor();
    assert.equal(await dialog.count(), 0);
    assert.deepEqual(await story.evaluate((mounted) => mounted.sent()), []);
  });
});

void test("Start is off while the agent works or asks, and the question stays", async () => {
  await withCommands(async ({ page, story, button, dialog, start }) => {
    await button.click();
    for (const busy of ["work", "ask"] as const) {
      await story.evaluate((mounted, name) => mounted[name](), busy);
      await start.and(page.locator(":disabled")).waitFor();
      await story.evaluate((mounted) => mounted.rest());
      await start.and(page.locator(":enabled")).waitFor();
    }
    assert.equal(await dialog.count(), 1);
    assert.deepEqual(await story.evaluate((mounted) => mounted.sent()), []);
  });
});

void test("Another session ends the New conversation question and its wait", async () => {
  await withCommands(async ({ page, story, button, dialog, start }) => {
    await button.click();
    await dialog.waitFor();
    await story.evaluate((mounted) => mounted.nextSession());
    await dialog.waitFor({ state: "detached" });
    await button.click();
    await start.click();
    await story.evaluate((mounted) => mounted.deliver());
    await page.getByText("Starting", { exact: true }).waitFor();
    await story.evaluate((mounted) => mounted.nextSession());
    await page.getByText("Starting", { exact: true }).waitFor({ state: "detached" });
    await page.clock.runFor(10_000);
    assert.equal(await page.getByText("New conversation not confirmed").count(), 0);
    assert.equal(await button.isEnabled(), true);
  });
});

void test("The focus lands on the button row when New conversation cannot take it", async () => {
  await withCommands(async ({ page, story, button, dialog, start, cancel, rowFocused }) => {
    await button.click();
    await cancel.click();
    await dialog.waitFor({ state: "detached" });
    await page.waitForFunction(() => document.activeElement?.textContent === "New conversation");
    await button.click();
    await story.evaluate((mounted) => mounted.work());
    await cancel.click();
    await rowFocused();
    await story.evaluate((mounted) => mounted.rest());
    await button.click();
    await start.click();
    await rowFocused();
    assert.deepEqual(await story.evaluate((mounted) => mounted.sent()), ["/clear"]);
  });
});

void test("Compact requests a handoff and cancels through the host even after a reload", async () => {
  await withCommands(async ({ page, story }) => {
    const compact = page.getByRole("button", { name: "Compact", exact: true });
    const cancel = page.getByRole("button", { name: "Cancel Compact" });
    await compact.click();
    assert.deepEqual(await story.evaluate((mounted) => mounted.sent()), ["start"]);
    await story.evaluate((mounted) => { mounted.readPress({ step: "handoff" }); mounted.work(); mounted.reload(); });
    await page.getByText("Updating handoff", { exact: true }).waitFor();
    await cancel.click();
    await story.evaluate((mounted) => mounted.readPress({ step: "compacting" }));
    await page.getByText("Compacting", { exact: true }).waitFor();
    await story.evaluate((mounted) => mounted.setCompactReply("refused", "Already sent"));
    await cancel.click();
    await page.getByText("Compacting · Already sent", { exact: true }).waitFor();
    assert.deepEqual(await story.evaluate((mounted) => mounted.sent()), ["start", "cancel", "cancel"]);
  });
});

void test("Compact names every ending and offers Compact anyway only after a known failure", async () => {
  await withCommands(async ({ page, story }) => {
    const anyway = page.getByRole("button", { name: "Compact anyway" });
    const endings = [
      ["compacted", "Compacted", false],
      ["already-compacted", "Already compacted", false],
      ["not-confirmed", "Handoff not confirmed", true],
      ["out-of-date", "Handoff out of date", true],
      ["send-refused", "Compact refused", true],
      ["agent-changed", "Agent session changed", true],
      ["cancelled", "Compact cancelled", true],
      ["compaction-unconfirmed", "Compaction not confirmed", false],
      ["compact-sent", "Compact already sent", false],
      ["host-restarted", "Host restarted", true],
      [undefined, "Compact result unknown", false],
    ] as const;
    const reasonSchema = agentStateSchema.shape.compactPress.unwrap().shape.reason.unwrap();
    assert.deepEqual(endings.flatMap(([reason]) => reason === undefined ? [] : [reason]).toSorted(), [...reasonSchema.options].toSorted());
    for (const [reason, text, allowAnyway] of endings) {
      await story.evaluate((mounted, reason) => mounted.readPress({ step: "ended", reason }), reason);
      await page.getByText(text, { exact: true }).waitFor();
      assert.equal(await anyway.count(), Number(allowAnyway), text);
    }
    await story.evaluate((mounted) => {
      mounted.setCompactReply("unknown");
      mounted.readPress({ step: "ended", reason: "send-refused", detail: "Input line has text" });
    });
    await page.getByText("Input line has text", { exact: true }).waitFor();
    await anyway.click();
    await page.getByText("Compact request unconfirmed").waitFor();
    assert.deepEqual(await story.evaluate((mounted) => mounted.sent()), ["anyway"]);
    assert.equal(await anyway.count(), 0);
    await story.evaluate((mounted) => mounted.readPress({ step: "compacting" }));
    const compacting = page.getByRole("status").filter({ hasText: /^Compacting/u });
    await compacting.waitFor();
    assert.equal(await compacting.textContent(), "Compacting");
    await story.evaluate((mounted) => mounted.readPress({ step: "ended", reason: "compacted" }));
    const notice = page.getByRole("status").filter({ hasText: /^Compacted$/u });
    await notice.waitFor();
    assert.equal(await notice.getAttribute("title"), "Compacted");
    assert.equal(await anyway.count(), 0);
  });
});

void test("Compact shows a refused start and disables itself on a machine without proof", async () => {
  await withCommands(async ({ page, story }) => {
    const compact = page.getByRole("button", { name: "Compact", exact: true });
    await story.evaluate((mounted) => mounted.setCompactReply("refused", "Agent is busy"));
    await compact.click();
    await page.getByText("Agent is busy", { exact: true }).waitFor();
    assert.equal(await page.getByRole("button", { name: "Compact anyway" }).count(), 0);
    await story.evaluate((mounted) => mounted.withdrawCompact());
    await compact.and(page.locator(":disabled")).waitFor();
    assert.equal(await compact.getAttribute("title"), "Update Cairn on that machine");
    assert.equal(await compact.getAttribute("aria-description"), "Update Cairn on that machine");
    assert.equal(await page.getByRole("status").filter({ hasText: "Update Cairn on that machine" }).count(), 0);
    assert.deepEqual(await story.evaluate((mounted) => mounted.sent()), ["start"]);
  });
});

void test("The live agent page passes Compact from the host to the button", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    const feedSender = Promise.withResolvers<(message: ServerMessage) => void>();
    page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
    const nodeId = "machine-a";
    const sessionId = "session-a";
    await page.route(`**${LOCAL_SIGN_IN_PATH}`, (route) => route.fulfill({ json: { mode: "access", person: true } }));
    await page.routeWebSocket("**/ws", (socket) => {
      const send = (message: ServerMessage): void => socket.send(JSON.stringify(message));
      const agent = { type: "agent.state", nodeId, sessionId, agentId: "agent-a", occurrenceId: "occurrence-a",
        paneId: "pane-a", name: "Compact test agent", agentKind: "claude", state: "waiting", parentAgentId: null, questionId: null } as const;
      socket.onMessage((raw) => {
        const request = JSON.parse(String(raw)) as { type: string; requestId: string; step?: string };
        if (request.type === "hello") send({ type: "hello.ack", nodeId, ownerId: "operator", requestId: request.requestId,
          protocolVersion: PROTOCOL_VERSION_MAX, protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
          capabilities: ["agent.compact"] });
        if (request.type === "agent.feed.subscribe") {
          feedSender.resolve(send);
          send(agent);
          send({ type: "agent.feed.status", nodeId, status: "feed-available", actionCapabilities: ["agent.compact.proof"] });
        }
        if (request.type === "agent.compact.request" && request.step === "start") {
          send({ type: "agent.compact.result", requestId: request.requestId, outcome: "accepted" });
          send({ ...agent, compactPress: { step: "handoff" } });
        }
      });
    });
    await page.goto(`${sharedWebTestServerUrl()}/agents/${sessionId}?node=${nodeId}&occurrence=occurrence-a`);
    const compact = page.getByRole("button", { name: "Compact", exact: true });
    await page.getByRole("heading", { name: "Compact test agent" }).waitFor();
    assert.equal(await compact.count(), 1);
    assert.equal(await compact.isEnabled(), true);
    const send = await feedSender.promise;
    send({ type: "agent.feed.status", nodeId, status: "feed-available", actionCapabilities: [], reason: "Reconnecting to machine-a." });
    await page.waitForFunction(() => [...document.querySelectorAll("button")].some(button =>
      button.title.startsWith("Update ") || button.title === "Reconnecting to machine-a."));
    assert.equal(await compact.getAttribute("title"), "Reconnecting to machine-a.");
    send({ type: "agent.feed.status", nodeId, status: "feed-available", actionCapabilities: ["agent.compact.proof"] });
    await page.waitForFunction(() => [...document.querySelectorAll("button")].some(button => button.textContent === "Compact" && !button.disabled));
    await compact.click();
    await page.getByText("Updating handoff", { exact: true }).waitFor();
    assert.equal(await page.locator("[data-agent-controls]").evaluate((el) => getComputedStyle(el).flexWrap), "nowrap");
  } finally {
    await browser.close();
  }
});

void test("The live Gemini agent page switches models via restart, shows route errors, changing state, and switch outcomes", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const feedSender = Promise.withResolvers<(message: ServerMessage) => void>();
    const acted: Array<Record<string, unknown>> = [];
    const thirdActed = Promise.withResolvers<void>();
    const secondPick = Promise.withResolvers<string>();
    page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
    const sent: Array<Record<string, unknown>> = [];
    const baseAgent = {
      type: "agent.state" as const, nodeId: "machine-a", sessionId: "session-gem", agentId: "agent-gem", occurrenceId: "occ-gem",
      paneId: "pane-gem", name: "Gemini test agent", agentKind: "gemini" as const, geminiRoute: "gateway" as const,
      model: "gemini-3.8-flash", modelObservation: { value: "gemini-3.8-flash", source: "live" as const },
      state: "waiting" as const, parentAgentId: null, questionId: null, idleSeconds: 1,
      lastMeaningfulOutputAt: null, sidecarNow: "2027-01-02T05:00:00.000Z",
    };
    const { nodeId, sessionId } = baseAgent;
    const launch = { to: { model: "gemini-4-neon", effort: "high" as const }, from: { model: "gemini-3.8-flash", effort: null } };
    await page.route(`**${LOCAL_SIGN_IN_PATH}`, (route) => route.fulfill({ json: { mode: "access", person: true } }));
    await page.routeWebSocket("**/ws", (socket) => {
      const send = (message: ServerMessage): void => socket.send(JSON.stringify(message));
      socket.onMessage((raw) => {
        const request = JSON.parse(String(raw)) as Record<string, unknown>;
        sent.push(request);
        if (request.type === "hello") {
          send({ type: "hello.ack", nodeId, ownerId: "operator", requestId: String(request.requestId),
            protocolVersion: PROTOCOL_VERSION_MAX, protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
            capabilities: ["agent.compact"] });
        }
        if (request.type === "agent.feed.subscribe") {
          feedSender.resolve(send);
          send({ ...baseAgent, geminiRoute: undefined });
          send({ type: "agent.feed.status", nodeId, status: "feed-available", actionCapabilities: [],
            geminiRouteModels: { gateway: ["gemini-helium", "gemini-4-neon-high"], "own-login": ["gemini-4-carbon-high"] } });
        }
        if (request.type === "agent.restarts.request" && request.switchStep === "start") {
          acted.push(request);
          if (acted.length === 3) thirdActed.resolve();
          send({ type: "agent.restarts.result", requestId: String(request.requestId), machines: [{ nodeId, state: "listed", entries: [] }] });
        }
        if (request.type === "lease.claim") {
          send({ type: "lease.granted", nodeId, sessionId, requestId: String(request.requestId), ownerId: "operator",
            epoch: 1, expiresAt: new Date(Date.now() + 60_000).toISOString(), expiresInMilliseconds: 60_000 });
        }
        if (request.type === "agent.model.restart") {
          if (sent.filter((m) => m.type === "agent.model.restart").length === 2) {
            secondPick.resolve(String(request.requestId));
            return;
          }
          send({ type: "agent.model.restart.result", requestId: String(request.requestId), nodeId,
            agentId: "agent-gem", occurrenceId: "occ-gem", model: String(request.model),
            effort: request.effort as "high" | null, outcome: "switching", sessionId, switchId: "sw-1" });
          send({ ...baseAgent, modelObservation: { value: "gemini-3.8-flash", source: "unconfirmed" },
            agentSwitch: { id: "sw-1", permissionMode: "default", state: "waiting", launch } });
        }
      });
    });
    await page.goto(`${sharedWebTestServerUrl()}/agents/${sessionId}?node=${nodeId}&occurrence=occ-gem`);
    await page.getByRole("heading", { name: "Gemini test agent" }).waitFor();
    const select = page.getByRole("combobox", { name: "Model" });
    const notices = page.locator("[data-agent-notices]");
    assert.equal(await select.isDisabled(), true);
    assert.equal(await select.getAttribute("title"), "Route unknown");
    assert.deepEqual(await select.locator("option").allTextContents(), ["Route unknown", "gemini-3.8-flash"]);
    const send = await feedSender.promise;
    send(baseAgent);
    await page.waitForFunction(() => document.querySelector<HTMLSelectElement>("select[aria-label=\"Model\"]")?.disabled === false);
    assert.equal(await page.getByText("Restarts in the same conversation").isVisible(), true);
    assert.deepEqual(await select.locator("option").allTextContents(),
      ["Model unknown", "gemini-3.8-flash", "gemini-helium", "gemini-4-neon-high"]);
    assert.equal(await select.locator("option[value=\"gemini-3.8-flash\"]").isDisabled(), true);
    send({ ...baseAgent, agentSwitch: { id: "sw-perm", permissionMode: "bypass", state: "waiting" } });
    await notices.getByText("Switching to bypass").waitFor();
    assert.equal(await notices.getByText("gemini-3.8-flash, changing").count(), 0);
    send(baseAgent);
    await notices.getByText("Switching to bypass").waitFor({ state: "detached" });
    await select.selectOption("gemini-4-neon-high");
    await notices.getByText("gemini-3.8-flash, changing").waitFor();
    assert.equal(await select.isDisabled(), true);
    assert.equal(await notices.getByText("Switching to gemini-4-neon").isVisible(), true);
    const restart = sent.find((message) => message.type === "agent.model.restart");
    assert.equal(restart?.model, "gemini-4-neon");
    assert.equal(restart?.effort, "high");
    send({ ...baseAgent, agentSwitch: undefined, modelObservation: { value: "gemini-3.8-flash", source: "unconfirmed" } });
    await notices.getByText("Switching to gemini-4-neon").waitFor({ state: "detached" });
    assert.equal(await notices.getByText("gemini-3.8-flash, changing").isVisible(), true);
    assert.equal(await notices.getByText("Restart outcome unknown").count(), 0);
    assert.equal(await notices.getByText("Model not switched").count(), 0);
    send({ ...baseAgent, model: "gemini-4-neon", effort: "high", modelObservation: { value: "gemini-4-neon", source: "live" } });
    await page.waitForFunction(() => document.querySelector<HTMLSelectElement>("select[aria-label=\"Model\"]")?.value === "gemini-4-neon-high");
    assert.equal(await select.isDisabled(), false);
    assert.equal(await select.locator("option[value=\"gemini-4-neon\"]").count(), 0);
    await select.selectOption("gemini-helium");
    const req2 = await secondPick.promise;
    const swOpen = { id: "sw-open", permissionMode: "default" as const, state: "waiting" as const, launch };
    send({ ...baseAgent, agentSwitch: swOpen });
    await notices.getByRole("button", { name: "Cancel", exact: true }).waitFor();
    send({ type: "error", requestId: req2, code: "spawn-failed", message: "Machine disconnected" });
    await page.evaluate(() => new Promise<void>((resolve) => { requestAnimationFrame(() => requestAnimationFrame(() => resolve())); }));
    assert.equal(await notices.getByRole("button", { name: "Cancel", exact: true }).isVisible(), true);
    send({ ...baseAgent, agentSwitch: { ...swOpen, state: "closed", reason: "cancelled" } });
    await notices.getByText("Machine disconnected").waitFor();
    const checkStop = async (id: string, width: number, height: number): Promise<void> => {
      await page.setViewportSize({ width, height });
      send({ ...baseAgent, away: true, agentSwitch: { id, permissionMode: "default", state: "stopped", launch } });
      await notices.getByText("Did not come back").waitFor();
      assert.equal(await notices.evaluate((el) => el.scrollWidth <= el.clientWidth), true);
      await notices.getByRole("button", { name: "Start with gemini-3.8-flash", exact: true }).click();
    };
    await checkStop("sw-2", 768, 1024);
    await checkStop("sw-3", 680, 800);
    await checkStop("sw-4", 390, 844);
    await thirdActed.promise;
    assert.deepEqual(acted.map((request) => request.next), ["from", "from", "from"]);
  } finally {
    await browser.close();
  }
});
