import assert from "node:assert/strict";
import test from "node:test";
import { agentStateSchema, LOCAL_SIGN_IN_PATH, MODEL_SWITCH_NOTICES, PROTOCOL_VERSION_MAX, PROTOCOL_VERSION_MIN, type ServerMessage } from "@cairn/contract";
import { chromium, type JSHandle, type Locator, type Page } from "playwright";

import type { CompactNoticeStory } from "./agent-compact-notice-harness.mts";
import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";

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

void test("Fixed size words toggle the switch and a separate touch target opens help", async () => {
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
    await page.getByText("Fixed size", { exact: true }).last().tap();
    assert.deepEqual(await story.evaluate((mounted) => mounted.sent()), [false]);
    const help = page.getByRole("button", { name: "About fixed size" });
    const bounds = await help.boundingBox();
    assert.ok(bounds !== null && bounds.width >= 44 && bounds.height >= 44);
    await help.tap();
    await page.getByText("Keeps this terminal 120x40 on every device", { exact: true }).waitFor();
    assert.deepEqual(await story.evaluate((mounted) => mounted.sent()), [false]);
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
  });
});

void test("The last model pick settles when its answer matches the previous model", async () => {
  await withCommands(async ({ page, story }) => {
    const model = page.getByRole("combobox", { name: "Model" });
    await story.evaluate((mounted) => mounted.offerSonnet());
    await model.selectOption("opus");
    await story.evaluate((mounted) => mounted.deliver());
    await model.and(page.locator(":enabled")).waitFor();
    await story.evaluate((mounted) => mounted.reportModel("sonnet", "unconfirmed"));
    await model.selectOption("sonnet");
    await story.evaluate((mounted) => mounted.deliver());
    await model.and(page.locator(":enabled")).waitFor();
    await story.evaluate((mounted) => mounted.reportModel("sonnet", "live"));
    assert.equal(await model.inputValue(), "sonnet");
    assert.equal(await page.getByText("Changing model", { exact: true }).count(), 0);
    assert.deepEqual(await story.evaluate((mounted) => mounted.sent()), ["/session-model opus", "/session-model sonnet"]);
  });
});

void test("Model stays pending when a switch changes or cannot check the default", async () => {
  await withCommands(async ({ page, story }) => {
    const model = page.getByRole("combobox", { name: "Model" });
    for (const reason of [MODEL_SWITCH_NOTICES["default-changed"], MODEL_SWITCH_NOTICES["default-unchecked"]]) {
      await model.selectOption("opus");
      await story.evaluate((mounted, text) => mounted.refuse(text), reason);
      await page.getByText(reason, { exact: true }).waitFor();
      assert.equal(await model.inputValue(), "opus");
      assert.equal(await page.getByText("Changing model", { exact: true }).count(), 1);
      await story.evaluate((mounted) => { mounted.reportModel("sonnet", "unconfirmed"); mounted.reportModel("haiku", "live"); });
      assert.equal(await model.inputValue(), "haiku");
      await story.evaluate((mounted) => mounted.nextSession());
    }
  });
});

void test("A reopened page marks the reported model as changing when its feed is unconfirmed", async () => {
  await withCommands(async ({ page, story }) => {
    const model = page.getByRole("combobox", { name: "Model" });
    await story.evaluate((mounted) => { mounted.reportModel("sonnet", "unconfirmed"); mounted.reload(); });
    assert.equal(await model.inputValue(), "sonnet");
    assert.equal(await page.getByText("Changing model", { exact: true }).count(), 1);
    await story.evaluate((mounted) => mounted.reportModel("haiku", "live"));
    assert.equal(await model.inputValue(), "haiku");
    assert.equal(await page.getByText("Changing model", { exact: true }).count(), 0);
  });
});

void test("Model returns to the reported value after work when no unconfirmed reading arrives", async () => {
  await withCommands(async ({ page, story }) => {
    const model = page.getByRole("combobox", { name: "Model" });
    await model.selectOption("opus");
    await story.evaluate((mounted) => mounted.deliver());
    await model.and(page.locator(":enabled")).waitFor();
    await story.evaluate((mounted) => mounted.work());
    await story.evaluate((mounted) => mounted.rest());
    assert.equal(await model.inputValue(), "sonnet");
    assert.equal(await page.getByText("Model not changed", { exact: true }).count(), 1);
  });
});

void test("Model stays changing when work ends before the live model reading", async () => {
  await withCommands(async ({ page, story }) => {
    const model = page.getByRole("combobox", { name: "Model" });
    await model.selectOption("opus");
    await story.evaluate((mounted) => mounted.deliver());
    await model.and(page.locator(":enabled")).waitFor();
    await story.evaluate((mounted) => { mounted.reportModel("sonnet", "unconfirmed"); mounted.work(); mounted.rest(); });
    assert.equal(await model.inputValue(), "opus");
    assert.equal(await page.getByText("Changing model", { exact: true }).count(), 1);
    assert.equal(await page.getByText("Model not changed", { exact: true }).count(), 0);
    await story.evaluate((mounted) => mounted.reportModel("opus", "live"));
    assert.equal(await model.inputValue(), "opus");
    assert.equal(await page.getByText("Changing model", { exact: true }).count(), 0);
    assert.equal(await page.getByText("Model not changed", { exact: true }).count(), 0);
  });
});

void test("Model waits for a live feed after work already underway at delivery", async () => {
  await withCommands(async ({ page, story }) => {
    const model = page.getByRole("combobox", { name: "Model" });
    await model.selectOption("opus");
    await story.evaluate((mounted) => mounted.work());
    await story.evaluate((mounted) => mounted.deliver());
    await page.getByText("Changing model", { exact: true }).waitFor();
    await story.evaluate((mounted) => { mounted.disconnect(); mounted.restOffline(); });
    assert.equal(await model.inputValue(), "opus");
    await story.evaluate((mounted) => mounted.connect());
    assert.equal(await model.inputValue(), "sonnet");
    assert.equal(await page.getByText("Model not changed", { exact: true }).count(), 1);
  });
});

void test("A model alias matches the reported version after work", async () => {
  await withCommands(async ({ page, story }) => {
    const model = page.getByRole("combobox", { name: "Model" });
    await story.evaluate((mounted) => mounted.reportModel("claude-opus-5-6", "live"));
    await model.selectOption("opus");
    await story.evaluate((mounted) => mounted.deliver());
    await model.and(page.locator(":enabled")).waitFor();
    await story.evaluate((mounted) => { mounted.work(); mounted.rest(); });
    assert.equal(await model.inputValue(), "claude-opus-5-6");
    assert.equal(await page.getByText("Model not changed", { exact: true }).count(), 0);
    assert.equal(await page.getByText("Changing model", { exact: true }).count(), 0);
  });
});

void test("Model keeps changing without work, including background work alone", async () => {
  await withCommands(async ({ page, story }) => {
    const model = page.getByRole("combobox", { name: "Model" });
    await model.selectOption("opus");
    await story.evaluate((mounted) => { mounted.work(); mounted.rest(); });
    await story.evaluate((mounted) => mounted.deliver());
    await model.and(page.locator(":enabled")).waitFor();
    await story.evaluate((mounted) => { mounted.background(); mounted.rest(); });
    assert.equal(await model.inputValue(), "opus");
    assert.equal(await page.getByText("Changing model", { exact: true }).count(), 1);
    assert.equal(await page.getByText("Model not changed", { exact: true }).count(), 0);
    await story.evaluate((mounted) => mounted.reload());
    assert.equal(await model.inputValue(), "sonnet");
    assert.equal(await page.getByText("Changing model", { exact: true }).count(), 0);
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
    await compact.click();
    await page.getByText("Updating handoff", { exact: true }).waitFor();
  } finally {
    await browser.close();
  }
});
