import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { MOVE_VIEW_API_PATH, MOVE_YES_API_PATH, type MovePlan, type MoveView, type MoveYesRefusal } from "@cairn/contract/host-move-view";
import type { Page } from "playwright";
import { browser, launchBrowser } from "./support/launched-browser.mts";
import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";

launchBrowser();

const AT = "2027-01-16T02:45:00.000Z";
const plan: MovePlan = {
  role: "host", from: { nodeId: "node-one", name: "Machine one" }, to: { nodeId: "node-two", name: "Machine two" },
  moves: ["Corpus", "Fleet state"], away: { minutes: 12, measuredAt: "2027-01-15T02:00:00.000Z" }, copyCheckedAt: "2027-01-16T02:42:00.000Z", modelCalls: "go-on",
  agents: [
    { name: "lane-one", machine: "Machine one", kind: "lane", ends: true, busy: true, unsavedFiles: 3 },
    { name: "lane-two-with-a-long-name-that-has-no-place-to-break-0123456789", machine: "Machine two", kind: "lane", ends: true, busy: false, unsavedFiles: null },
    { name: "crew-one", machine: "Machine one", kind: "orchestrator", ends: true, busy: true, unsavedFiles: 0 },
  ],
  leftovers: ["old-copy"], wayBack: "The same move, the other way", waitsForWindowsSignIn: true, madeAt: AT,
};
const ready: MoveView = { kind: "ready", plan, digest: "first", validForMilliseconds: 60_000 };
const given: MoveView = { kind: "given", plan, at: AT, programSilent: false };

type Answer = MoveView | "no-answer" | "bad-gateway" | "sign-in";

/** The screen on a phone-sized page, with the host played by `host.view`, `host.yes` and the digests it was sent. */
async function open(context: TestContext, view: Answer) {
  const page = await browser.newPage({ viewport: { width: 360, height: 740 }, hasTouch: true });
  context.after(() => page.close());
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  await page.clock.install();
  const host = { view, yes: given as MoveView | MoveYesRefusal, digests: [] as string[] };
  await page.route(`**${MOVE_VIEW_API_PATH}`, (route) => {
    if (host.view === "no-answer") return route.abort("connectionrefused");
    if (host.view === "bad-gateway") return route.fulfill({ status: 502, contentType: "text/html", body: "<h1>Bad gateway</h1>" });
    if (host.view === "sign-in") return route.fulfill({ status: 403, json: { error: "Operator sign-in required" } });
    return route.fulfill({ json: host.view });
  });
  await page.route(`**${MOVE_YES_API_PATH}`, (route) => {
    host.digests.push((route.request().postDataJSON() as { digest: string }).digest);
    host.view = "refused" in host.yes ? host.yes.view : host.yes;
    return route.fulfill({ status: "refused" in host.yes ? 409 : 200, json: host.yes });
  });
  await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
  await page.evaluate(async (origin) => {
    const harness = await import(`${origin}/move-browser-harness.js`) as { mountMove(container: Element): void };
    const container = document.createElement("div");
    document.body.replaceChildren(container);
    harness.mountMove(container);
  }, sharedWebTestServerUrl());
  return { page, host, lever: page.getByRole("slider", { name: "Pull to move the host" }) };
}

const HANDLE = "[data-lever-handle]";
async function handleBox(page: Page) {
  await page.locator(HANDLE).scrollIntoViewIfNeeded();
  const box = await page.locator(HANDLE).boundingBox();
  assert.ok(box);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}
async function drag(page: Page, distance: number): Promise<void> {
  const { x, y } = await handleBox(page);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + distance / 2, y);
  await page.mouse.move(x + distance, y);
  await page.mouse.up();
}

void test("the lever gives one yes when it is pulled all the way, and none when it is let go early or tapped", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { page, host, lever } = await open(context, ready);
  await lever.waitFor();
  await drag(page, 230);
  assert.equal(await lever.inputValue(), "0", "let go just before the end, it springs back");
  await page.locator(HANDLE).click();
  const { x, y } = await handleBox(page);
  await page.mouse.click(x + 240, y);
  assert.equal(await lever.inputValue(), "0", "a tap at the far end moves nothing");
  assert.deepEqual(host.digests, []);
  await drag(page, 400);
  await page.getByText("Yes given").waitFor();
  assert.deepEqual(host.digests, ["first"]);
});

void test("a finger can pull the lever all the way", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { page, host, lever } = await open(context, ready);
  await lever.waitFor();
  const { x, y } = await handleBox(page);
  const touch = await page.context().newCDPSession(page);
  const send = (type: "touchStart" | "touchMove" | "touchEnd", distance?: number) =>
    touch.send("Input.dispatchTouchEvent", { type, touchPoints: distance === undefined ? [] : [{ x: x + distance, y }] });
  await send("touchStart", 0);
  for (const distance of [40, 150, 300]) await send("touchMove", distance);
  await send("touchEnd");
  await page.getByText("Yes given").waitFor();
  assert.deepEqual(host.digests, ["first"]);
});

void test("by keyboard no single key press gives a yes, and the pulled lever is confirmed with Enter", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { page, host, lever } = await open(context, ready);
  await lever.focus();
  for (const key of ["Enter", "Space", "End", "PageUp", "ArrowRight"]) {
    await lever.press(key);
    await lever.press("Escape");
    assert.equal(await lever.inputValue(), "0", `${key}, then Escape`);
  }
  await lever.press("ArrowRight");
  assert.equal(await lever.getAttribute("aria-valuetext"), "10% pulled");
  await lever.press("Enter");
  assert.deepEqual(host.digests, []);
  await lever.press("End");
  assert.equal(await lever.getAttribute("aria-valuetext"), "Pulled, press Enter to confirm");
  assert.deepEqual(host.digests, []);
  await lever.press("Enter");
  await page.getByText("Yes given").waitFor();
  assert.deepEqual(host.digests, ["first"]);
});

void test("a changed plan is said and asked again, and only the plan on the screen gets the yes", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { page, host, lever } = await open(context, ready);
  await lever.waitFor();
  host.yes = { refused: "changed", view: { ...ready, digest: "second" } };
  await drag(page, 400);
  await page.getByText("New plan, look again").waitFor();
  assert.equal(await lever.inputValue(), "0");

  host.view = { kind: "waiting", plan, reason: "program-silent" };
  await page.clock.runFor(5_000);
  await page.getByText("Waiting for the move program").waitFor();
  assert.equal(await lever.count(), 0, "no lever while no program waits");
  host.view = { ...ready, digest: "third", lastRefusal: "Machine two is not connected." };
  await page.clock.runFor(5_000);
  await page.getByText("Not moved: Machine two is not connected.").waitFor();
  host.yes = given;
  await drag(page, 400);
  await page.getByText("Yes given").waitFor();
  assert.deepEqual(host.digests, ["first", "third"]);
});

void test("an answer from before the yes doesn't bring the lever back", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { page, lever } = await open(context, ready);
  await lever.waitFor();
  const [asked, saved, answered] = [Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  await page.route(`**${MOVE_YES_API_PATH}`, async (route) => { await saved.promise; await route.fulfill({ json: given }); });
  await page.route(`**${MOVE_VIEW_API_PATH}`, async (route) => { asked.resolve(); await answered.promise; await route.fulfill({ json: ready }); }, { times: 1 });
  await drag(page, 400);
  await page.clock.runFor(5_000);
  await asked.promise;
  const isRead = (request: { url: () => string }) => request.url().endsWith(MOVE_VIEW_API_PATH);
  const readEnded = Promise.any([page.waitForEvent("requestfinished", isRead), page.waitForEvent("requestfailed", isRead)]);
  saved.resolve();
  await page.getByText("Yes given").waitFor();
  answered.resolve();
  await readEnded;
  // Two frames, so an answer that arrived has been drawn.
  await page.evaluate(() => new Promise(resolve => { requestAnimationFrame(() => requestAnimationFrame(resolve)); }));
  assert.equal(await lever.count(), 0);
});

void test("the page stays through the switch and finds the new machine by itself", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const steps = [{ label: "Last copy", state: "done", detail: "38 MB" }, { label: "Switch", state: "now" }, { label: "Check", state: "waiting" }] as const;
  const { page, host } = await open(context, { ...given, progress: { steps: [...steps], end: null } });
  await page.getByRole("listitem").filter({ hasText: "Switch, now" }).waitFor();
  // The new machine answers "none" until it knows of the move.
  for (const outage of ["no-answer", "bad-gateway", { kind: "none" }] as const) {
    host.view = outage;
    await page.clock.runFor(2_000);
    await page.getByText("Waiting for the new machine").waitFor();
    assert.equal(await page.getByRole("listitem").count(), 3, `${JSON.stringify(outage)}: the steps stay`);
    host.view = { ...given, progress: { steps: [...steps], end: null } };
    await page.clock.runFor(2_000);
    await page.getByText("Waiting for the new machine").waitFor({ state: "detached" });
  }
  host.view = { ...given, progress: { steps: steps.map(step => ({ ...step, state: "done" as const })), end: "moved" } };
  await page.clock.runFor(2_000);
  await page.getByText("Machine two is the host now").waitFor();
});

void test("the plan fits a phone, names what ends and what is unsaved, and asks for a sign-in that ran out", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { page, host, lever } = await open(context, ready);
  await lever.waitFor();
  const row = (name: string) => page.locator("dl > div, details").filter({ has: page.getByText(name, { exact: true }) });
  for (const [name, text] of [["Away", "about 12 min"], ["Measured", "Jan 14, 9:00 PM ET"], ["Ends", "2 lanes, 1 orchestrator"], ["Busy", "1 lane, 1 orchestrator"],
    ["Unsaved work", "2 lanes"], ["Deletes", "1 leftover"], ["Way back", "The same move, the other way"], ["After a power cut", "waits for a Windows sign-in"]] as const) {
    assert.ok((await row(name).innerText()).includes(text), name);
  }
  await row("Unsaved work").getByText("2 lanes").click();
  assert.deepEqual(await row("Unsaved work").getByRole("listitem").allInnerTexts(), [`lane-one, Machine one, 3 files`, `${plan.agents[1]!.name}, Machine two, not known`]);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "no sideways scrolling");
  host.view = "sign-in";
  await page.clock.runFor(5_000);
  await page.getByRole("button", { name: "Sign in again" }).waitFor();
  assert.equal(await lever.count(), 0);
});
