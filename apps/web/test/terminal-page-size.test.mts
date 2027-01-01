import assert from "node:assert/strict";
import test from "node:test";
import type { Page } from "playwright";
import { FeedConsumer } from "../../../packages/sidecar/src/feed/consumer.ts";
import { agentList, ScriptedFeedSource } from "../../../packages/sidecar/test/feed-question-harness.mts";
import { machineCanStreamPanes } from "../src/features/terminal/machineReadiness.ts";

import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";
import { browser, launchBrowser } from "./support/launched-browser.mts";
import { answerAttach, answerResize, attachedPage, emit, mountTerminalPage, nthSent, ROW, sentOf, typedOf, typingPage, type Wire } from "./support/terminal-page.mts";

launchBrowser();

void test("a terminal opened while its connector reconnects waits and attaches by itself", async () => {
  const source = new ScriptedFeedSource("orbit");
  let offers: readonly "pane.input"[] = ["pane.input"];
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 10_000, actionCapabilitiesFor: () => offers });
  let page: Page | undefined;
  try {
    source.open();
    source.emit(agentList([]));
    offers = [];
    source.close("connector lost");
    const status = consumer.displayFeedStatuses()[0]!.message;
    assert.equal(machineCanStreamPanes(status), false);
    page = await mountTerminalPage(undefined, { path: "/agents/session-invoice-retry", agentFeed: {
      ...(status.actionCapabilities === undefined ? {} : { actionCapabilities: status.actionCapabilities }),
      ...(status.reason === undefined ? {} : { reason: status.reason }),
    } });
    await page.getByRole("tab", { name: "Terminal" }).click();
    await page.getByText("Waiting for this machine's connector to reconnect.").waitFor();
    assert.equal((await sentOf(page, "pane.attach")).length, 0);
    offers = ["pane.input"];
    source.open();
    source.emit(agentList([]));
    const recovered = consumer.displayFeedStatuses()[0]!.message;
    assert.ok(recovered.actionCapabilities);
    await page.evaluate((capabilities) => window.terminalPage.agentFleet({ actionCapabilities: capabilities }), recovered.actionCapabilities);
    const attach = await nthSent(page, "pane.attach", 1);
    await emit(page, { type: "pane.snapshot", requestId: attach.requestId, paneId: attach.paneId, epoch: 1, sequence: 0,
      truncated: false, full: true, epochReason: "resubscribe", geometry: attach.geometry, data: Buffer.from("ready").toString("base64") });
    await page.getByText("ready").first().waitFor();
    assert.equal((await sentOf(page, "pane.attach")).length, 1);
  } finally {
    if (page !== undefined) await page.close();
    consumer.close();
  }
});

void test("a file dropped on a plain terminal cannot replace the page", async () => {
  const page = await attachedPage();
  try {
    const before = await typedOf(page);
    const cancelled = await page.locator(".xterm").evaluate((terminal) => [terminal, document.body].map((target) => {
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(new File(["image"], "example.png", { type: "image/png" }));
      const events = ["dragover", "drop"].map((type) => new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer }));
      return events.map((event) => {
        target.dispatchEvent(event);
        return event.defaultPrevented;
      });
    }));
    assert.deepEqual(cancelled, [[true, true], [true, true]]);
    assert.deepEqual(await typedOf(page), before);
    assert.equal(await page.locator("[data-prompt-attachments]").count(), 0);
  } finally {
    await page.close();
  }
});

void test("a terminal page attaches by its ID with no size, then sends its size once", async () => {
  const page = await mountTerminalPage();
  await page.evaluate((row) => window.terminalPage.list(row), ROW);
  const attach = await answerAttach(page, 1);
  assert.deepEqual(attach, { type: "pane.attach", requestId: attach.requestId, operatorTerminalId: "one" });
  const first = await nthSent(page, "pane.resize", 1);
  assert.deepEqual(Object.keys(first).sort(), ["geometry", "operatorTerminalId", "requestId", "type"]);
  assert.equal((await sentOf(page, "pane.resize")).length, 1);
  assert.equal(await page.locator('a[href^="/agents/on/"], a[href*="view=terminal"]').count(), 0);
  assert.equal(await page.getByText(/control|lease/iu).count(), 0);
  await page.close();
});

/** A page whose size was applied and drawn, as the frame it saw last. */
async function sizedPage(): Promise<Readonly<{ page: Page; size: { width: number; height: number } }>> {
  const page = await attachedPage();
  const first = await nthSent(page, "pane.resize", 1);
  const size = first.geometry as { width: number; height: number };
  await answerResize(page, first);
  await emit(page, { type: "pane.output", operatorTerminalId: "one", epoch: 1, sequence: 2, full: true,
    epochReason: "resize", geometry: size, data: Buffer.from("sized").toString("base64") });
  await page.getByText("sized").first().waitFor();
  return { page, size };
}

void test("a re-attach at the size the page saw last sends nothing", async () => {
  const { page, size } = await sizedPage();
  await emit(page, { type: "error", code: "internal", message: "Old stream error" });
  const oldError = page.getByRole("button", { name: "The host reported a terminal error." });
  await oldError.waitFor();
  await emit(page, { type: "pane.resync-required", operatorTerminalId: "one", epoch: 1, sequence: 2,
    epochReason: "overflow", reason: "slow-consumer" });
  const reconnecting = page.getByText("Reconnecting to the terminal.", { exact: true });
  await nthSent(page, "pane.attach", 2);
  assert.equal(await reconnecting.count(), 1);
  assert.equal(await oldError.count(), 0);
  await answerAttach(page, 2, "quiet", size.width, size.height);
  await reconnecting.waitFor({ state: "detached" });
  await page.evaluate(() => window.terminalPage.drop());
  await nthSent(page, "pane.attach", 3);
  assert.equal(await reconnecting.count(), 1);
  await answerAttach(page, 3, "reconnected", size.width, size.height);
  await reconnecting.waitFor({ state: "detached" });
  assert.equal((await sentOf(page, "pane.resize")).length, 1);
  await page.close();
});

void test("a focused page after a sidecar restart sends its size once", async () => {
  const { page, size } = await sizedPage();
  await page.evaluate(() => window.terminalPage.drop());
  await answerAttach(page, 2, "restarted", 40, 10);
  assert.deepEqual((await nthSent(page, "pane.resize", 2)).geometry, size);
  assert.equal((await sentOf(page, "pane.resize")).length, 2);
  await page.close();
});

const unfocus = (page: Page) => page.evaluate(() => { document.hasFocus = () => false; window.dispatchEvent(new Event("blur")); });
const focus = (page: Page) => page.evaluate(() => { document.hasFocus = () => true; window.dispatchEvent(new Event("focus")); });

void test("a background page whose shell changed its size sends nothing", async () => {
  const { page } = await sizedPage();
  await unfocus(page);
  await page.evaluate(() => window.terminalPage.drop());
  await answerAttach(page, 2, "elsewhere", 40, 10);
  assert.equal((await sentOf(page, "pane.resize")).length, 1);
  await page.close();
});

void test("a focus that has ended by the time the page attaches puts no size on the wire", async () => {
  const { page, size } = await sizedPage();
  await unfocus(page);
  await page.evaluate(() => window.terminalPage.drop());
  await nthSent(page, "pane.attach", 2);
  await focus(page);
  await unfocus(page);
  await answerAttach(page, 2, "missed", size.width, size.height);
  assert.equal((await sentOf(page, "pane.resize")).length, 1);
  await focus(page);
  assert.deepEqual((await nthSent(page, "pane.resize", 2)).geometry, size);
  assert.equal((await sentOf(page, "pane.resize")).length, 2);
  await page.close();
});

void test("a page that gets the focus during its re-attach sends once, after the first frame", async () => {
  const { page, size } = await sizedPage();
  await unfocus(page);
  await page.evaluate(() => window.terminalPage.drop());
  await nthSent(page, "pane.attach", 2);
  await focus(page);
  assert.equal((await sentOf(page, "pane.resize")).length, 1);
  await answerAttach(page, 2, "unlocked", 200, 50);
  assert.deepEqual((await nthSent(page, "pane.resize", 2)).geometry, size);
  assert.equal((await sentOf(page, "pane.resize")).length, 2);
  await page.close();
});

void test("a reverted answer shows the pane's size and is not answered with another resize", async () => {
  const page = await attachedPage();
  const resize = await nthSent(page, "pane.resize", 1);
  await emit(page, { type: "pane.resized", requestId: resize.requestId, operatorTerminalId: "one", outcome: "reverted",
    geometry: { width: 50, height: 12 }, requested: resize.geometry });
  await answerAttach(page, 2, "held", 50, 12);
  await page.waitForFunction(() => document.querySelector(".xterm-rows")?.childElementCount === 12);
  assert.equal((await sentOf(page, "pane.resize")).length, 1);
  await page.close();
});

void test("a refused or unconfirmed size is not sent again by itself", async () => {
  for (const code of ["internal", "delivery-unconfirmed"]) {
    const page = await attachedPage();
    const first = await nthSent(page, "pane.resize", 1);
    await emit(page, { type: "error", requestId: first.requestId, code, message: "Terminal resize failed" });
    // Output after the refusal proves the page has taken it, with nothing to say about it.
    await emit(page, { type: "pane.output", operatorTerminalId: "one", epoch: 1, sequence: 2, full: false,
      epochReason: "resubscribe", geometry: { width: 80, height: 24 }, data: Buffer.from("still").toString("base64") });
    await page.getByText("still").first().waitFor();
    assert.equal(await page.getByRole("alert").count(), 0);
    await page.evaluate(() => window.terminalPage.drop());
    await answerAttach(page, 2, "again");
    assert.equal((await sentOf(page, "pane.resize")).length, 1);
    assert.equal(await page.getByRole("alert").count(), 0);
    await page.close();
  }
});

/** Ends the newest attach the way the sidecar does when its stream stops. */
const endStream = async (page: Page, code: string, message: string): Promise<void> => {
  const attach = (await sentOf(page, "pane.attach")).at(-1) as Wire;
  await emit(page, { type: "error", requestId: attach.requestId, code, message });
};

void test("a stream that ends after the attach stops the page and keeps the reason", async () => {
  const page = await attachedPage();
  await endStream(page, "feed-unavailable", "The terminal's pane is gone");
  const notice = page.getByRole("button", { name: "The host reported a terminal error." });
  const details = page.getByRole("dialog", { name: "Terminal error details" });
  await notice.click();
  assert.equal(await notice.getAttribute("aria-expanded"), "true");
  await details.getByText("Server error (feed-unavailable): The terminal's pane is gone", { exact: true }).waitFor();
  await notice.press("Escape");
  await page.waitForFunction(() => window.terminalPage.closed() > 0);
  await page.getByRole("button", { name: "Retry" }).waitFor();
  await page.evaluate(() => window.terminalPage.list());
  await page.getByRole("button", { name: "Retry" }).waitFor({ state: "detached" });
  const goneNotice = page.getByRole("button", { name: "Terminal is gone" });
  assert.equal(await goneNotice.count(), 1);
  await goneNotice.click();
  assert.equal(await goneNotice.getAttribute("aria-expanded"), "true");
  await details.getByText("Server error (feed-unavailable): The terminal's pane is gone", { exact: true }).waitFor();
  assert.equal((await sentOf(page, "pane.attach")).length, 1);
  await page.close();
  const signedOut = await attachedPage();
  await endStream(signedOut, "unauthorized", "Operator sign-in required");
  await signedOut.getByRole("alert").filter({ hasText: "Sign in again" }).waitFor();
  assert.equal(await signedOut.getByRole("button", { name: "Retry" }).count(), 0);
  await signedOut.close();
});

void test("a terminal that left the list says it is gone, never an older fault, with no Retry", async () => {
  const page = await attachedPage();
  await endStream(page, "feed-unavailable", "Machine mac has no connector connection");
  await page.evaluate(() => window.terminalPage.machine({ feed: "dropped", since: "2026-12-22T00:00:00.000Z" }));
  await page.getByRole("alert").filter({ hasText: "m1 is offline" }).waitFor();
  await page.evaluate(() => window.terminalPage.list());
  await page.getByRole("alert").filter({ hasText: "Terminal is gone" }).waitFor();
  await page.evaluate(() => window.terminalPage.reconnect());
  await page.getByRole("alert").filter({ hasText: "Terminal is gone" }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Retry" }).count(), 0);
  await page.close();
});

void test("a machine that goes away keeps the output, and the page attaches again when it is back", async () => {
  const page = await attachedPage();
  await endStream(page, "feed-unavailable", "Machine mac has no connector connection");
  await page.evaluate(() => window.terminalPage.machine({ feed: "dropped", since: "2026-12-22T00:00:00.000Z" }));
  await page.getByRole("alert").filter({ hasText: "m1 is offline" }).waitFor();
  await page.getByText("ready").first().waitFor();
  assert.equal(await page.getByRole("button", { name: "Retry" }).count(), 0);
  await page.evaluate(() => window.terminalPage.machine({}));
  await answerAttach(page, 2, "back");
  assert.equal(await page.getByRole("alert").count(), 0);
  await page.close();
});

void test("a page that gets the focus sends its size once, and one without it sends none", async () => {
  const { page, size } = await sizedPage();
  await unfocus(page);
  await emit(page, { type: "pane.resync-required", operatorTerminalId: "one", epoch: 1, sequence: 2,
    epochReason: "overflow", reason: "slow-consumer" });
  await answerAttach(page, 2, "quiet", size.width, size.height);
  assert.equal((await sentOf(page, "pane.resize")).length, 1);
  await focus(page);
  await nthSent(page, "pane.resize", 2);
  assert.equal((await sentOf(page, "pane.resize")).length, 2);
  await page.close();
});

void test("a terminal that cannot be attached says why, and loading says none of it", async () => {
  const reasons = /Terminal is gone|still opening|is offline|Update .+ on .+|Sign in again/u;
  assert.match("Update Cairn on m1", reasons);
  const gone = await mountTerminalPage();
  await gone.getByRole("status").filter({ hasText: "Loading" }).waitFor();
  assert.equal(await gone.getByText(reasons).count(), 0);
  await gone.evaluate(() => window.terminalPage.list());
  await gone.getByText("Terminal is gone").waitFor();
  await gone.evaluate(() => window.terminalPage.deny());
  await gone.getByText("Sign in again").waitFor();
  assert.equal((await sentOf(gone, "pane.attach")).length, 0);
  await gone.close();
  for (const [machine, row, shown] of [
    [{ terminals: true, actionCapabilities: ["pane.input"] }, { id: "one", nodeId: "mac", folder: "/w", label: "w", openedAt: 1, state: "pending" }, "Terminal is still opening"],
    [{ feed: "dropped", since: "2026-12-22T00:00:00.000Z" }, ROW, "m1 is offline"],
    [{ actionCapabilities: ["pane.input"] }, ROW, "Update Harborwall on m1"],
    [{ feed: "unreachable", unavailable: "version-mismatch", versionMismatch: { connector: { protocolVersion: 3, build: "a" }, plane: { protocolVersion: 4, build: "b" } } }, ROW, "Update Harborwall on m1"],
    [{ feed: "unreachable", unavailable: "version-mismatch", versionMismatch: { connector: { protocolVersion: 5, build: "a" }, plane: { protocolVersion: 4, build: "b" } } }, ROW, "Update Harborwall on the host"],
  ] as const) {
    const page = await mountTerminalPage(machine);
    await page.evaluate((listed) => window.terminalPage.list(listed), row);
    await page.getByText(shown).waitFor();
    assert.equal((await sentOf(page, "pane.attach")).length, 0);
    await page.close();
  }
});

void test("a click or a key takes the size when the shell has another one, and only then", async () => {
  for (const act of [(page: Page) => page.getByLabel("Terminal output").click(), (page: Page) => page.keyboard.press("q")]) {
    const page = await typingPage();
    const size = (await nthSent(page, "pane.resize", 1)).geometry as { width: number; height: number };
    const frame = async (sequence: number, geometry: { width: number; height: number }, text: string) => {
      await emit(page, { type: "pane.output", operatorTerminalId: "one", epoch: 1, sequence, full: true,
        epochReason: "resize", geometry, data: Buffer.from(text).toString("base64") });
      await page.getByText(text).first().waitFor();
    };
    await frame(2, { width: 40, height: 10 }, "phone");
    await act(page);
    const again = await nthSent(page, "pane.resize", 2);
    assert.deepEqual(again.geometry, size);
    await answerResize(page, again);
    await frame(3, size, "mine");
    await act(page);
    // A later frame and key prove the second act has been handled.
    await frame(4, size, "still");
    await page.locator(".xterm-helper-textarea").focus();
    await page.keyboard.press("e");
    await page.waitForFunction(() => window.terminalPage.sent.some((message) => message.type === "terminal.keys" && message.data === "e"));
    assert.equal((await sentOf(page, "pane.resize")).length, 2);
    await page.close();
  }
});

/** Draws a full frame of another size, as another page's or a desktop window's size arrives. */
async function drawAt(page: Page, sequence: number, width: number, height: number, text: string): Promise<void> {
  await emit(page, { type: "pane.output", operatorTerminalId: "one", epoch: 1, sequence, full: true,
    epochReason: "resize", geometry: { width, height }, data: Buffer.from(text).toString("base64") });
  await page.getByText(text).first().waitFor();
}

void test("several keys before the answer send one size, and every key goes out in order", async () => {
  const page = await typingPage();
  await drawAt(page, 2, 40, 10, "phone");
  await page.keyboard.type("abc");
  await nthSent(page, "terminal.keys", 3);
  assert.deepEqual(await typedOf(page), ["a", "b", "c"]);
  assert.equal((await sentOf(page, "pane.resize")).length, 2);
  await page.close();
});

void test("after a reverted answer clicks and keys send no size, and the next focus sends one", async () => {
  const page = await typingPage();
  await drawAt(page, 2, 40, 10, "phone");
  await page.keyboard.press("a");
  const asked = await nthSent(page, "pane.resize", 2);
  await emit(page, { type: "pane.resized", requestId: asked.requestId, operatorTerminalId: "one", outcome: "reverted",
    geometry: { width: 40, height: 10 }, requested: asked.geometry });
  await answerAttach(page, 2, "held", 40, 10);
  await page.getByLabel("Terminal output").click();
  await page.locator(".xterm-helper-textarea").focus();
  await page.keyboard.press("b");
  await nthSent(page, "terminal.keys", 2);
  assert.equal((await sentOf(page, "pane.resize")).length, 2);
  await unfocus(page);
  await focus(page);
  await nthSent(page, "pane.resize", 3);
  await page.close();
});
void test("a frame wider and taller than the page is drawn whole, and sends no size of its own", async () => {
  const page = await attachedPage();
  await nthSent(page, "pane.resize", 1);
  await emit(page, { type: "pane.output", operatorTerminalId: "one", epoch: 1, sequence: 2, full: true,
    epochReason: "resize", geometry: { width: 150, height: 50 }, data: Buffer.from("winner").toString("base64") });
  await page.getByText("winner").first().waitFor();
  const overflow = await page.getByLabel("Terminal output").evaluate((host) => {
    const screen = host.querySelector(".xterm-screen")!.getBoundingClientRect();
    return { width: screen.width - host.clientWidth, height: screen.height - host.clientHeight };
  });
  assert.ok(overflow.width <= 0 && overflow.height <= 0, JSON.stringify(overflow));
  assert.equal((await sentOf(page, "pane.resize")).length, 1);
  await page.close();
});

void test("a machine not yet back ends nothing, and saying so takes no rows from the shell", async () => {
  const { page } = await sizedPage();
  const height = () => page.getByLabel("Terminal output").evaluate((host) => host.getBoundingClientRect().height);
  const before = await height();
  await page.evaluate(() => window.terminalPage.drop());
  const attach = await nthSent(page, "pane.attach", 2);
  await emit(page, { type: "error", requestId: attach.requestId, code: "machine-not-connected", message: "Machine unavailable" });
  const retry = page.getByRole("button", { name: "Retry" });
  await retry.waitFor();
  assert.equal(await height(), before);
  await retry.click();
  await nthSent(page, "pane.attach", 3);
  await page.close();
});

void test("socket sign-in keeps a terminal display failure visible", async () => {
  const page = await mountTerminalPage(undefined, { failDisplay: true });
  await page.evaluate((row) => window.terminalPage.list(row), ROW);
  await page.waitForFunction(() => window.terminalPage.helloAcknowledged());
  assert.equal(await page.getByRole("button", { name: "Could not open the terminal display." }).count(), 1);
  assert.equal((await sentOf(page, "pane.attach")).length, 0);
  await page.close();
});

void test("another attach attempt clears the previous terminal error", async () => {
  const page = await attachedPage();
  await emit(page, { type: "pane.resync-required", operatorTerminalId: "one", epoch: 1, sequence: 2,
    epochReason: "frame-too-large", reason: "frame-too-large" });
  const failure = page.getByRole("button", { name: /Reload to reconnect/ });
  await failure.waitFor();
  await page.evaluate(() => {
    window.terminalPage.holdHello();
    window.terminalPage.drop();
  });
  await nthSent(page, "hello", 1);
  assert.equal(await failure.count(), 0);
  assert.equal(await page.getByText("Reconnecting to the terminal.", { exact: true }).count(), 1);
  await page.close();
});

void test("a pane change over a closed socket leaves its old detach failure hidden", async () => {
  const page = await browser.newPage();
  await page.route("**/src/main.tsx", (route) => route.fulfill({ body: "", contentType: "text/javascript" }));
  await page.goto(sharedWebTestServerUrl());
  const error = await page.evaluate(async () => {
    const load = (path: string) => import(/* @vite-ignore */ location.origin + path);
    const { act, createElement, createRoot, useTerminalPane } = await load("/terminal-resize-hook-harness.js") as
      Pick<typeof import("react"), "act" | "createElement"> & Pick<typeof import("react-dom/client"), "createRoot"> &
      Pick<typeof import("../src/features/terminal/index.ts"), "useTerminalPane">;
    const { installFakePaneSocket } = await load("/test/support/fake-pane-socket.mts") as typeof import("./support/fake-pane-socket.mts");
    const socket = installFakePaneSocket();
    socket.holdHello();
    let error: unknown;
    function Pane({ paneId }: { paneId: string }): null {
      error = useTerminalPane({ paneId, nodeId: "fixture-node", sessionId: "fixture-session", url: "/ws", token: "fixture-token" }).protocolError;
      return null;
    }
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    await Promise.resolve(act(() => root.render(createElement(Pane, { paneId: "left" }))));
    if (!socket.sent.some((message) => message.type === "hello")) throw new Error("No socket opened");
    socket.closeBeforeEvent();
    await Promise.resolve(act(() => root.render(createElement(Pane, { paneId: "right" }))));
    act(() => root.unmount());
    return error;
  });
  assert.equal(error, null);
  await page.close();
});

void test("opening an agent with a kept size sends nothing in the name of the pane being left", async () => {
  for (const leaseOwner of ["operator", "someone-else"]) {
    const page = await mountTerminalPage(undefined, { path: "/agents/session-invoice-retry", leaseOwner });
    await page.evaluate(() => window.terminalPage.agentRows({
      "session-invoice-retry": { paneSize: "off", nativeRows: 30, nativeColumns: 90 },
    }));
    await page.getByRole("tab", { name: "Terminal" }).click();
    // The agent page attaches again as the pane settles, so the screen goes to the attach at the pane's size.
    await page.waitForFunction(() => window.terminalPage.sent.some((message) => message.type === "pane.attach" && (message.geometry as { width: number }).width === 90));
    const { requestId, paneId, geometry } = (await sentOf(page, "pane.attach")).at(-1)!;
    await emit(page, { type: "pane.snapshot", requestId, paneId, epoch: 1, sequence: 0, truncated: false, full: true,
      epochReason: "resubscribe", geometry, data: Buffer.from("ready").toString("base64") });
    await page.getByText("ready").first().waitFor();
    const before = await page.evaluate(() => window.terminalPage.sent.length);
    await page.evaluate(() => window.terminalPage.agentRows({
      "session-billing-webhooks": { paneSize: "kept", nativeRows: 40, nativeColumns: 120 },
    }, "/agents/session-billing-webhooks?view=terminal"));
    await page.waitForFunction(({ before, left }) => window.terminalPage.sent.slice(before).some((message) => message.type === "pane.attach" && message.paneId !== left),
      { before, left: paneId });
    const late = await page.evaluate(({ before, left }) => window.terminalPage.sent.slice(before)
      .filter((message) => message.paneId === left && message.type !== "pane.detach").map((message) => `${message.type} ${JSON.stringify(message.geometry)}`),
      { before, left: paneId as string });
    assert.deepEqual(late, [], leaseOwner);
    await page.close();
  }
});
