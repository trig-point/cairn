import assert from "node:assert/strict";
import test from "node:test";
import type { OperatorAsk } from "@cairn/contract";
import type { Page } from "playwright";
import type { MachineFeed } from "../src/shared/fleet/model.ts";
import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";
import { storyFleet } from "./support/fleet-dashboard-page.mts";
import { launchBrowser } from "./support/launched-browser.mts";
import { nextFrame, sentFrames, storedAsk, withPage } from "./support/ask-page.mts";

launchBrowser();

const RUN_ASK = "ask_HOVER";
const RUN_ID = "11111111-1111-4111-8111-111111111111";
const TERMINAL = "22222222-2222-4222-8222-222222222222";
// Spaces in a row, a letter outside ASCII and one written right to left.
const COMMAND = "git   push  origin a\u18aa\u05d0b";
const commandAsk: OperatorAsk = { ...storedAsk, body: "Push it.", command: { nodeId: "mac", folder: "/work/a  folder", text: COMMAND } };
const ran = (state: NonNullable<OperatorAsk["run"]>["state"], rest: Partial<NonNullable<OperatorAsk["run"]>> = {}): OperatorAsk =>
  ({ ...commandAsk, run: { id: RUN_ID, state, terminalId: TERMINAL, ...rest } });

/** The story's fleet, whose machine for the command runs commands unless the change says otherwise. */
const commandFleet = (change: Partial<MachineFeed> = {}) => {
  const fleet = storyFleet(rows => rows);
  return { ...fleet, feeds: fleet.feeds.map(feed => feed.machine === "mac" ? { ...feed, actionCapabilities: ["terminal.run.read" as const], ...change } : feed) };
};
const withCommand = (ask: OperatorAsk, body: (page: Page) => Promise<void>, viewport?: { width: number; height: number }) =>
  withPage({ route: `/operator-asks/${RUN_ASK}`, askDetails: [ask], snapshot: commandFleet() }, async (page) => {
    await card(page).waitFor();
    await body(page);
  }, viewport);
const card = (page: Page) => page.getByRole("region", { name: "Command" });
const runButton = (page: Page) => card(page).getByRole("button", { name: "Run", exact: true });
const stored = (page: Page, ask: OperatorAsk) => page.evaluate((next) => window.storyAsks!.replace(next), ask);
const receive = (page: Page, frame: Record<string, unknown>) => page.evaluate((reply) => window.storyAsks!.receive(reply), frame);

void test("the card shows a command in full with its spaces, left to right, and marks each character outside ASCII", () =>
  withCommand(commandAsk, async (page) => {
    const field = (name: string) => card(page).locator(`[data-field="${name}"] bdo[dir="ltr"]`);
    assert.equal((await field("Command").innerText()).replaceAll(/U\+[0-9A-F]{4}/gu, ""), COMMAND);
    assert.deepEqual(await field("Command").locator("[data-marked]").allInnerTexts().then(marks => marks.map(mark => mark.replace(/\s/gu, ""))),
      ["\u18aaU+18AA", "\u05d0U+05D0"]);
    assert.equal(await field("Folder").innerText(), "/work/a  folder");
    assert.equal(await field("Machine").innerText(), "mac");
    assert.equal(await field("Posted from").innerText(), "mac");
  }));

void test("a card for a changed ask offers no Run until it was read again", () =>
  withCommand(ran("running"), async (page) => {
    await stored(page, { ...ran("exited", { exitCode: 7 }), updatedAt: "2026-12-22T12:05:00.000Z" });
    await card(page).getByText("Exited with code 7").waitFor();
    assert.equal(await runButton(page).count(), 0);
    await page.getByRole("button", { name: "Review updated ask" }).click();
    await runButton(page).waitFor();
  }));

void test("a click after an end names that run, a click without an end names none, and the answered run shows", () =>
  withCommand(commandAsk, async (page) => {
    await runButton(page).click();
    const first = await nextFrame(page, "operator.ask.run");
    assert.equal("endedRunId" in first, false);
    assert.equal((first as { updatedAt?: string }).updatedAt, commandAsk.updatedAt);
    await card(page).getByRole("button", { name: "Starting" }).waitFor();
    // The host answers with a run that already ended and starts nothing.
    await stored(page, ran("exited", { exitCode: 7 }));
    await receive(page, { type: "operator.ask.result", requestId: first.requestId,
      result: { kind: "run", askId: RUN_ASK, run: ran("exited", { exitCode: 7 }).run } });
    await card(page).getByText("Exited with code 7").waitFor();
    assert.equal((await sentFrames(page, "operator.ask.run")).length, 1);
    await runButton(page).click();
    const second = await nextFrame(page, "operator.ask.run", 1);
    assert.equal((second as { endedRunId?: string }).endedRunId, RUN_ID);
    assert.notEqual((second as { runId?: string }).runId, (first as { runId?: string }).runId);
    await receive(page, { type: "error", requestId: second.requestId, code: "unauthorized", message: "Operator sign-in required" });
    await card(page).getByText("Sign in again").waitFor();
    assert.equal((await sentFrames(page, "operator.ask.run")).length, 2);
  }));

void test("a refresh keeps a half-written answer and Send, and a failed one keeps the card", () =>
  withCommand(ran("running"), async (page) => {
    const reply = page.getByRole("textbox", { name: "Reply" });
    const send = page.getByRole("button", { name: "Send reply" });
    await reply.fill("Half an answer");
    await page.evaluate(() => window.storyAsks!.reads("hold"));
    await page.waitForFunction(() => window.storyAsks!.unanswered() > 0);
    assert.equal(await send.isDisabled(), false);
    await page.evaluate(() => window.storyAsks!.reads("fail"));
    // The held read fails now, and so does each one after it.
    await page.waitForFunction(() => window.storyAsks!.unanswered() > 1);
    // Counted first: a blanked page would leave the reads below waiting for elements that are gone.
    assert.equal(await card(page).getByText("No exit code yet").count(), 1);
    assert.equal(await send.isDisabled(), false);
    assert.equal(await reply.inputValue(), "Half an answer");
    const stale = page.getByRole("status").filter({ hasText: "Ask store unreadable" });
    assert.equal(await stale.count(), 1);
    await page.evaluate(() => window.storyAsks!.reads("answer"));
    await stale.waitFor({ state: "detached" });
  }));

void test("a going run links its terminal and Close closes that terminal", () =>
  withCommand(ran("running"), async (page) => {
    // Counted first: a read of a missing button waits for it.
    assert.equal(await runButton(page).count(), 1);
    assert.equal(await runButton(page).isDisabled(), true);
    assert.equal(await card(page).getByRole("link", { name: "Open terminal" }).getAttribute("href"), `/terminals/${TERMINAL}`);
    await card(page).getByRole("button", { name: "Close" }).click();
    const close = await nextFrame(page, "terminal.close");
    assert.equal((close as { id?: string }).id, TERMINAL);
    await card(page).getByRole("button", { name: "Closing" }).waitFor();
    await stored(page, ran("ended", { note: "Terminal closed" }));
    await receive(page, { type: "terminal.closed", requestId: close.requestId, id: TERMINAL });
    await card(page).getByText("Ended with no exit code").waitFor();
    await card(page).getByText("Terminal closed").waitFor();
    await runButton(page).waitFor();
  }));

void test("the output is folded plain text and the prepared answer is sent only by the operator", () =>
  withCommand(ran("exited", { exitCode: 0 }), async (page) => {
    const output = await nextFrame(page, "operator.ask.output");
    await receive(page, { type: "operator.ask.result", requestId: output.requestId,
      result: { kind: "output", askId: RUN_ASK, runId: RUN_ID, exitCode: 0, output: "**done**\n  two  spaces" } });
    assert.equal(await card(page).locator("pre").isVisible(), false);
    await card(page).getByText("Output", { exact: true }).click();
    assert.equal(await card(page).locator("pre").innerText(), "**done**\n  two  spaces");
    const prepared = page.getByRole("button", { name: "Ran on mac: exit 0" });
    const send = page.getByRole("button", { name: "Send reply" });
    assert.equal(await prepared.count(), 1);
    assert.equal(await prepared.getAttribute("aria-pressed"), "false");
    assert.equal(await send.isDisabled(), true);
    await prepared.click();
    assert.equal(await prepared.getAttribute("aria-pressed"), "true");
    assert.equal(await send.isDisabled(), false);
    await send.click();
    const answer = await nextFrame(page, "operator.ask.request");
    assert.equal((answer as unknown as { operation: { answer: string } }).operation.answer, "Ran on mac: exit 0");
  }));

void test("a settled ask shows how its command ended, with no Run and no output", () =>
  withCommand({ ...ran("exited", { exitCode: 7 }), status: "answered", answer: "Done", delivery: "delivered" }, async (page) => {
    await card(page).getByText("Exited with code 7").waitFor();
    assert.equal(await runButton(page).count(), 0);
    assert.equal(await card(page).getByText("Output", { exact: true }).count(), 0);
    assert.deepEqual(await sentFrames(page, "operator.ask.output"), []);
  }));

void test("a command for a machine that is away says so and cannot be run", () =>
  withPage({ route: `/operator-asks/${RUN_ASK}`, askDetails: [commandAsk], snapshot: commandFleet({ feed: "dropped" }) }, async (page) => {
    await card(page).getByText("mac is offline").waitFor();
    assert.equal(await runButton(page).isDisabled(), true);
  }));

void test("a command for a machine that runs none says so where Run stood, and neither a fence nor an empty list hides Run", async () => {
  for (const [actionCapabilities, says, buttons] of [[["pane.keys"], 1, 0], [["terminal.run.read"], 0, 1], [[], 0, 1]] as const) {
    await withPage({ route: `/operator-asks/${RUN_ASK}`, askDetails: [commandAsk], snapshot: commandFleet({ actionCapabilities: [...actionCapabilities] }) }, async (page) => {
      await card(page).getByText("Can't run commands").or(runButton(page)).waitFor();
      assert.deepEqual([await card(page).getByText("Can't run commands").count(), await runButton(page).count()], [says, buttons], actionCapabilities.join());
    });
  }
});

const goOffline = (page: Page) => page.evaluate(() => {
  Object.defineProperty(navigator, "onLine", { get: () => false, configurable: true });
  window.dispatchEvent(new Event("offline"));
});
const goOnline = (page: Page) => page.evaluate(() => {
  Object.defineProperty(navigator, "onLine", { get: () => true, configurable: true });
  window.dispatchEvent(new Event("online"));
});

void test("a click sends no run until a fresh read is answered, offline too, and a failed click never sends one", async () => {
  await withCommand(commandAsk, async (page) => {
    await goOffline(page);
    await page.evaluate(() => window.storyAsks!.reads("hold"));
    await runButton(page).click();
    // The read is on its way at once, though the browser says it is offline.
    await page.waitForFunction(() => window.storyAsks!.unanswered() > 0 || window.storyAsks!.sent.some(frame => frame.type === "operator.ask.run"));
    assert.equal((await sentFrames(page, "operator.ask.run")).length, 0);
    await page.evaluate(() => window.storyAsks!.reads("fail"));
    await card(page).getByRole("alert").filter({ hasText: "Ask store unreadable" }).waitFor();
    await page.evaluate(() => window.storyAsks!.reads("answer"));
    await goOnline(page);
    assert.equal((await sentFrames(page, "operator.ask.run")).length, 0);
    await runButton(page).click();
    const run = await nextFrame(page, "operator.ask.run");
    await stored(page, ran("exited", { exitCode: 7 }));
    await receive(page, { type: "operator.ask.result", requestId: run.requestId,
      result: { kind: "run", askId: RUN_ASK, run: ran("exited", { exitCode: 7 }).run } });
    await card(page).getByText("Exited with code 7").waitFor();
    assert.equal((await sentFrames(page, "operator.ask.run")).length, 1);
  });
  await withCommand(ran("running"), async (page) => {
    await goOffline(page);
    await card(page).getByRole("button", { name: "Close" }).click();
    await card(page).getByRole("button", { name: "Closing" }).waitFor();
    assert.equal((await sentFrames(page, "terminal.close")).length, 1);
    const close = await nextFrame(page, "terminal.close");
    await goOnline(page);
    await receive(page, { type: "terminal.closed", requestId: close.requestId, id: TERMINAL });
    await card(page).getByRole("button", { name: "Close", exact: true }).waitFor();
    assert.equal((await sentFrames(page, "terminal.close")).length, 1);
  });
});

void test("Run keeps its place while a run goes and after it ends", () =>
  withCommand(ran("running"), async (page) => {
    assert.equal(await runButton(page).count(), 1);
    assert.equal(await runButton(page).isDisabled(), true);
    const during = await runButton(page).boundingBox();
    await stored(page, ran("exited", { exitCode: 7, note: "Terminal closed" }));
    await card(page).getByText("Exited with code 7").waitFor();
    assert.equal(await runButton(page).isDisabled(), false);
    assert.deepEqual(await runButton(page).boundingBox(), during);
  }, { width: 390, height: 844 }));

const ROW = { id: TERMINAL, nodeId: "mac", folder: "/work/a  folder", label: "", openedAt: 1, state: "open", paneId: "p1", terminalId: "t1" };
const PHONE = { width: 412, height: 915 };

declare global {
  interface Window {
    pane: ReturnType<typeof import("./support/fake-pane-socket.mts").installFakePaneSocket>;
    scrolled: number;
    resized: boolean;
    goneShown: boolean;
    focusAtKeys: string[];
  }
}

const terminalFleet = (mac: "live" | "dropped" = "live") =>
  commandFleet({ feed: mac, machineName: "m1", terminals: true, actionCapabilities: ["pane.input", "terminal.run.read"] });

/** The ask's page with a pane socket that records, before any terminal is listed. */
const withPane = (ask: OperatorAsk, body: (page: Page) => Promise<void>, options: { touch?: boolean; viewport?: typeof PHONE } = {}) =>
  withPage({ route: `/operator-asks/${RUN_ASK}`, askDetails: [ask], snapshot: terminalFleet(),
    ...(options.touch === true ? { context: { hasTouch: true, isMobile: true } } : {}) }, async (page) => {
    await card(page).waitFor();
    await page.evaluate(async (origin) => {
      const module = await import(/* @vite-ignore */ `${origin}/test/support/fake-pane-socket.mts`) as typeof import("./support/fake-pane-socket.mts");
      window.pane = module.installFakePaneSocket();
    }, sharedWebTestServerUrl());
    await body(page);
  }, options.viewport);

const paneSent = (page: Page, type: string) => page.evaluate((wanted) => window.pane.sent.filter(frame => frame.type === wanted), type);
async function nthPane(page: Page, type: string, count = 1) {
  await page.waitForFunction(([wanted, needed]) => window.pane.sent.filter(frame => frame.type === wanted).length >= Number(needed), [type, count] as const);
  return (await paneSent(page, type))[count - 1]!;
}
const emitPane = (page: Page, message: Record<string, unknown>) => page.evaluate((reply) => window.pane.emit(reply), message);

async function list(page: Page, ...rows: unknown[]): Promise<void> {
  const { requestId } = await nextFrame(page, "terminal.list.subscribe");
  await receive(page, { type: "terminal.list", requestId, terminals: rows });
}

/** Answers the first attach and size as the host does, so the card ends with a drawn, sized terminal. */
async function attach(page: Page): Promise<void> {
  const { requestId } = await nthPane(page, "pane.attach");
  const answer = { operatorTerminalId: TERMINAL, epoch: 1, sequence: 1, geometry: { width: 80, height: 24 }, full: true };
  await emitPane(page, { type: "pane.attached", requestId, operatorTerminalId: TERMINAL, sequence: 1 });
  await emitPane(page, { ...answer, type: "pane.snapshot", requestId, truncated: false, epochReason: "resubscribe", data: Buffer.from("Password:").toString("base64") });
  await panel(page).getByText("Password:").waitFor();
  const resize = await nthPane(page, "pane.resize");
  await emitPane(page, { type: "pane.resized", requestId: resize.requestId, operatorTerminalId: TERMINAL, outcome: "applied", geometry: resize.geometry });
}

const panel = (page: Page) => card(page).locator("[data-ask-terminal]");
const shell = (page: Page) => panel(page).locator(".xterm-helper-textarea");
const running = async (page: Page): Promise<void> => {
  await list(page, ROW);
  await attach(page);
};
const endStream = async (page: Page, message: string): Promise<void> => {
  const { requestId } = await nthPane(page, "pane.attach");
  await emitPane(page, { type: "error", requestId, code: "feed-unavailable", message });
};
const holdReads = async (page: Page): Promise<void> => { await page.evaluate(() => window.storyAsks!.reads("hold")); };
const answerReads = async (page: Page): Promise<void> => { await page.evaluate(() => window.storyAsks!.reads("answer")); };
const heldRead = (page: Page, after = 0) => page.waitForFunction((count) => window.storyAsks!.unanswered() > count, after);
const watchForGone = (page: Page) => page.evaluate(() => {
  window.goneShown = false;
  new MutationObserver(() => { window.goneShown ||= document.body.textContent?.includes("Terminal is gone") === true; })
    .observe(document.body, { subtree: true, childList: true, characterData: true });
});
const boxHeight = async (page: Page): Promise<number> => Math.round((await panel(page).boundingBox())!.height);

void test("a sending run has no panel and sends no size, and once running the card sends one size with no tap", () =>
  withPane(ran("sending"), async (page) => {
    await card(page).getByText("Sending").waitFor();
    assert.equal(await card(page).getByRole("link", { name: "Open terminal" }).count(), 1);
    assert.equal(await card(page).getByRole("button", { name: "Close" }).count(), 1);
    assert.equal(await panel(page).count(), 0);
    assert.deepEqual(await sentFrames(page, "terminal.list.subscribe"), []);
    assert.deepEqual(await paneSent(page, "pane.attach"), []);
    await stored(page, ran("running"));
    await running(page);
    assert.equal((await paneSent(page, "pane.resize")).length, 1);
  }));

void test("an ended run replaces the terminal with no gone line, also when the first read still says running", () =>
  withPane(ran("running"), async (page) => {
    await running(page);
    const height = await boxHeight(page);
    await watchForGone(page);
    await holdReads(page);
    await list(page);
    await heldRead(page);
    await card(page).getByRole("link", { name: "Open terminal" }).waitFor({ state: "detached" });
    assert.equal(await card(page).getByRole("button", { name: "Close" }).count(), 0);
    assert.equal(await runButton(page).isDisabled(), true);
    const answered = await page.evaluate(() => window.storyAsks!.answered());
    await answerReads(page);
    // The next poll goes out only once the answer before it was handled.
    await page.waitForFunction((count) => window.storyAsks!.answered() > count + 1, answered);
    assert.equal(await panel(page).getByRole("alert").count(), 0);
    await stored(page, ran("exited", { exitCode: 7 }));
    await card(page).getByText("Exited with code 7").waitFor();
    assert.equal(await page.evaluate(() => window.goneShown), false);
    assert.equal(await shell(page).count(), 0);
    assert.equal(await boxHeight(page), height);
    assert.equal(await panel(page).getByText("Exited with code 7").count(), 1);
    const output = await nextFrame(page, "operator.ask.output");
    await receive(page, { type: "operator.ask.result", requestId: output.requestId,
      result: { kind: "output", askId: RUN_ASK, runId: RUN_ID, exitCode: 7, output: "denied" } });
    assert.equal(await panel(page).getByText("Output", { exact: true }).count(), 1);
  }));

void test("a gone terminal shows its held line when the read fails", () =>
  withPane(ran("running"), async (page) => {
    await running(page);
    await holdReads(page);
    await list(page);
    await heldRead(page);
    assert.equal(await panel(page).getByRole("alert").count(), 0);
    await page.evaluate(() => window.storyAsks!.reads("fail"));
    await panel(page).getByRole("alert").filter({ hasText: "Terminal is gone" }).waitFor();
  }));

void test("a stop while the run goes on says the machine is offline once, after the ask was read", () =>
  withPane(ran("running"), async (page) => {
    await running(page);
    await holdReads(page);
    await endStream(page, "Machine mac has no connector connection");
    await heldRead(page);
    assert.equal(await panel(page).getByRole("alert").count(), 0);
    await page.evaluate((next) => window.storyFleet!.push(next), terminalFleet("dropped"));
    await answerReads(page);
    await panel(page).getByRole("alert").filter({ hasText: "m1 is offline" }).waitFor();
    assert.equal(await card(page).getByText(/is offline/u).count(), 1);
    assert.equal(await panel(page).getByRole("button", { name: "Retry" }).count(), 0);
  }));

void test("the reply keeps its text and focus while the terminal mounts, polls and resizes, and its typing sends no terminal keys", () =>
  withPane(ran("sending"), async (page) => {
    const reply = page.getByRole("textbox", { name: "Reply" });
    await reply.fill("Half");
    await stored(page, ran("running"));
    await running(page);
    const answered = await page.evaluate(() => window.storyAsks!.answered());
    await page.waitForFunction((count) => window.storyAsks!.answered() > count, answered);
    await page.setViewportSize({ width: 1100, height: 700 });
    await page.keyboard.type(" an answer");
    assert.deepEqual(await reply.evaluate((field: HTMLTextAreaElement) => [field === document.activeElement, field.value]), [true, "Half an answer"]);
    assert.deepEqual(await paneSent(page, "terminal.keys"), []);
  }));

void test("a key bar tap with the reply focused moves the focus to the terminal before the key is sent", () =>
  withPane(ran("running"), async (page) => {
    await running(page);
    const reply = page.getByRole("textbox", { name: "Reply" });
    await reply.fill("Half");
    await reply.tap();
    await page.evaluate(() => {
      window.focusAtKeys = [];
      const record = window.pane.sent.push.bind(window.pane.sent);
      window.pane.sent.push = (...frames) => {
        if (frames[0]?.type === "terminal.keys") window.focusAtKeys.push(document.activeElement?.className ?? "");
        return record(...frames);
      };
    });
    await panel(page).getByRole("toolbar", { name: "Terminal keys" }).getByRole("button", { name: /esc/iu }).tap();
    await nthPane(page, "terminal.keys");
    assert.deepEqual(await page.evaluate(() => window.focusAtKeys), ["xterm-helper-textarea"]);
    await page.keyboard.type("hunter2");
    assert.equal(await reply.inputValue(), "Half");
  }, { touch: true, viewport: PHONE }));

void test("a key bar tap before the terminal has its input field takes the focus from the reply", () =>
  withPane(ran("running"), async (page) => {
    const reply = page.getByRole("textbox", { name: "Reply" });
    await reply.tap();
    assert.equal(await shell(page).count(), 0);
    await panel(page).getByRole("toolbar", { name: "Terminal keys" }).getByRole("button", { name: /esc/iu }).tap();
    await page.keyboard.type("hunter2");
    assert.equal(await reply.inputValue(), "");
  }, { touch: true, viewport: PHONE }));

const spyOnScroll = (page: Page) => page.evaluate(() => {
  window.scrolled = 0;
  const scroll: unknown = Reflect.get(Element.prototype, "scrollIntoView");
  Element.prototype.scrollIntoView = function (options) { window.scrolled += 1; (scroll as (this: Element, options?: boolean | ScrollIntoViewOptions) => void).call(this, options); };
});

void test("a terminal that mounts under an open reply keyboard sends its size and scrolls only once the focus is in it", () =>
  withPane(ran("sending"), async (page) => {
    await page.setViewportSize({ width: 412, height: 495 });
    const reply = page.getByRole("textbox", { name: "Reply" });
    await reply.tap();
    await spyOnScroll(page);
    await stored(page, ran("running"));
    await running(page);
    await page.evaluate(() => {
      window.resized = false;
      window.visualViewport!.addEventListener("resize", () => { window.resized = true; }, { once: true });
    });
    await page.setViewportSize({ width: 412, height: 480 });
    // The browser reports the new size a frame later. After the focus, each report would scroll once more.
    await page.waitForFunction(() => window.resized);
    assert.equal(await page.evaluate(() => window.scrolled), 0);
    await shell(page).focus();
    assert.equal(await page.evaluate(() => window.scrolled), 1);
    await page.setViewportSize({ width: 412, height: 495 });
    await page.waitForFunction(() => window.scrolled > 1);
    const box = (await panel(page).boundingBox())!;
    const appBar = await page.locator("[data-shell-center]").evaluate(center => center.getBoundingClientRect().top);
    assert.equal(Math.round(box.height), 360);
    assert.ok(box.y >= appBar - 1 && box.y + box.height <= 496, JSON.stringify({ box, appBar }));
  }, { touch: true, viewport: PHONE }));

void test("focus on a button in the terminal's box scrolls nothing, and focus on the terminal's field does", () =>
  withPane(ran("running"), async (page) => {
    await running(page);
    await endStream(page, "Another terminal holds this pane");
    const retry = panel(page).getByRole("button", { name: "Retry" });
    await retry.waitFor();
    await spyOnScroll(page);
    await retry.focus();
    await page.evaluate(() => window.visualViewport?.dispatchEvent(new Event("resize")));
    assert.equal(await page.evaluate(() => window.scrolled), 0);
    await shell(page).focus();
    assert.equal(await page.evaluate(() => window.scrolled), 1);
  }));

void test("the terminal stays mounted when its ask is answered during the run", () =>
  withPane(ran("running"), async (page) => {
    await running(page);
    await shell(page).evaluate(field => { field.dataset.kept = "yes"; });
    await stored(page, { ...ran("running"), status: "answered", answer: "Done", delivery: "delivered" });
    await page.getByRole("button", { name: "Send reply" }).waitFor({ state: "detached" });
    assert.equal(await shell(page).getAttribute("data-kept"), "yes");
    assert.equal((await paneSent(page, "pane.attach")).length, 1);
  }));

void test("an expanded history row links a running terminal and holds no panel", () => {
  const ask: OperatorAsk = { ...ran("running"), status: "answered", answer: "Done", delivery: "delivered" };
  return withPage({ route: "/operator-asks", asks: 1, askDetails: [ask], listedAsks: [ask] }, async (page) => {
    await page.getByText(ask.title).click();
    await card(page).getByRole("link", { name: "Open terminal" }).waitFor();
    assert.equal(await page.locator("[data-ask-terminal]").count(), 0);
  });
});
