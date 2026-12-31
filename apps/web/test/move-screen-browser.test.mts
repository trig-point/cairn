import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { MOVE_STOP_API_PATH, MOVE_VIEW_API_PATH, MOVE_YES_API_PATH, type MovePlan, type MoveView, type MoveYesRefusal } from "@cairn/contract/host-move-view";
import type { SignInReading } from "@cairn/contract";
import type { Page, Route } from "playwright";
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
  leftovers: ["old-copy"], notReported: [{ nodeId: "three", name: "Machine three" }], wayBack: "The same move, the other way", waitsForWindowsSignIn: true, madeAt: AT,
};
const ready: MoveView = { kind: "ready", plan, digest: "first", validForMilliseconds: 60_000 };
const given: MoveView = { kind: "given", plan, at: AT, programSilent: false };

const moving = (switchBegun: boolean, end: "moved" | null = null, detail = "Checked"): MoveView => ({ ...given, progress: { switchBegun, end,
  steps: [{ label: "Check installs", state: "done", detail }, { label: "Switch", state: end === null ? "now" : "done" }, { label: "Done", state: end === null ? "waiting" : "done" }] } });

type Outage = "no-answer" | "bad-gateway" | "unreadable" | "unreadable-journal" | "missing-details" | "sign-in" | "redirect";

function answer(route: Route, reply: MoveView | MoveYesRefusal | Outage): Promise<void> {
  switch (reply) {
    case "no-answer": return route.abort("connectionrefused");
    case "bad-gateway": return route.fulfill({ status: 502, contentType: "text/html", body: "<h1>Bad gateway</h1>" });
    case "unreadable": return route.fulfill({ status: 503, json: { error: "The move plan can't be read" } });
    case "unreadable-journal": return route.fulfill({ status: 503, json: { error: "The move journal can't be read" } });
    case "missing-details": return route.fulfill({ status: 503, json: { error: "The move details can't be read" } });
    case "sign-in": return route.fulfill({ status: 403, json: { error: "Operator sign-in required" } });
    case "redirect": return route.fulfill({ status: 302, headers: { location: "/sign-in-page" } });
    default: return route.fulfill({ status: "refused" in reply ? 409 : 200, json: reply });
  }
}

/** The screen on a phone-sized page, with the host played by `host.view`, `host.yes` and the digests it was sent. */
async function open(context: TestContext, view: MoveView | Outage, accessSession = true, desktop = false, hostMode?: SignInReading["hostMode"]) {
  const page = await browser.newPage({ viewport: desktop ? { width: 1280, height: 900 } : { width: 360, height: 740 }, hasTouch: !desktop });
  context.after(() => page.close());
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  await page.clock.install();
  const host = { view, yes: given as MoveView | MoveYesRefusal | Outage, digests: [] as string[], reads: 0 };
  await page.route(`**${MOVE_VIEW_API_PATH}`, (route) => { host.reads += 1; return answer(route, host.view); });
  await page.route(`**${MOVE_YES_API_PATH}`, (route) => {
    host.digests.push((route.request().postDataJSON() as { digest: string }).digest);
    if (typeof host.yes === "object") host.view = "refused" in host.yes ? host.yes.view : host.yes;
    return answer(route, host.yes);
  });
  await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
  await page.evaluate(async ({ origin, accessSession, hostMode }) => {
    const harness = await import(`${origin}/move-browser-harness.js`) as { mountMove(container: Element, accessSession: boolean, hostMode?: SignInReading["hostMode"]): void };
    const container = document.createElement("div");
    document.body.replaceChildren(container);
    harness.mountMove(container, accessSession, hostMode);
  }, { origin: sharedWebTestServerUrl(), accessSession, hostMode });
  /** Changes what the host answers and lets the page ask once more. */
  const next = async (reply: MoveView | Outage): Promise<void> => { host.view = reply; await page.clock.runFor(5_000); };
  return { page, host, next, lever: page.getByRole("slider", { name: "Pull to move the host" }), given: page.locator("dt", { hasText: "Yes given" }) };
}

const stop = { id: "host-1", startedAt: AT };
const beforeSwitch: MoveView = { ...given, stop, progress: { switchBegun: false, end: null,
  steps: [{ label: "Copying state", state: "now" }] } };
const afterSwitch: MoveView = { ...given, run: stop, progress: { switchBegun: false, started: true, end: null,
  steps: [{ label: "Starting the new host", state: "now" }] } };

void test("local move plans show the web address requirement and still let the operator stop", async context => {
  const { page, host, lever } = await open(context, { ...ready, stop }, false, false, "local");
  await page.getByRole("heading", { name: "Ready to move the host" }).waitFor();
  assert.ok(await page.getByText("Needs a web address", { exact: true }).isVisible());
  assert.equal(await lever.count(), 0);
  await page.route(`**${MOVE_STOP_API_PATH}`, async route => {
    assert.deepEqual(route.request().postDataJSON(), stop);
    return route.fulfill({ json: { result: "accepted" } });
  });
  await page.getByRole("button", { name: "Stop and go back" }).tap();
  await page.getByText("Stop requested", { exact: true }).waitFor();
  assert.ok(host.reads > 0);
  assert.deepEqual(host.digests, []);
});

async function buttonFollowsSwitch(context: TestContext, desktop: boolean) {
  const { page, next } = await open(context, beforeSwitch, true, desktop);
  const button = page.getByRole("button", { name: "Stop and go back" });
  await page.getByRole("heading", { name: "Moving the host" }).waitFor();
  assert.equal(await button.isVisible(), true);
  await next(afterSwitch);
  await page.getByText("Starting the new host").waitFor();
  assert.equal(await button.count(), 0);
}

void test("the phone move page shows Stop and go back only before the switch", context => buttonFollowsSwitch(context, false));
void test("the desktop move page shows Stop and go back only before the switch", context => buttonFollowsSwitch(context, true));

void test("the move page tells the operator when the switch wins the stop race", async (context) => {
  const { page, host } = await open(context, beforeSwitch);
  await page.route(`**${MOVE_STOP_API_PATH}`, async (route) => {
    assert.deepEqual(route.request().postDataJSON(), stop);
    host.view = afterSwitch;
    await route.fulfill({ status: 409, json: { result: "too-late" } });
  });
  const button = page.getByRole("button", { name: "Stop and go back" });
  await page.getByRole("heading", { name: "Moving the host" }).waitFor();
  assert.equal(await button.isVisible(), true);
  await button.tap();
  await page.getByText("Starting the new host").waitFor();
  assert.match(await page.getByRole("status").innerText(), /The move already switched and will continue\./u);
  assert.equal(await button.count(), 0);
});

void test("the move page clears the stop notice once the move has gone back", async (context) => {
  const { page, next } = await open(context, beforeSwitch);
  await page.route(`**${MOVE_STOP_API_PATH}`, route => route.fulfill({ json: { result: "accepted" } }));
  await page.getByRole("button", { name: "Stop and go back" }).tap();
  const notice = page.getByRole("status").getByText("Stop requested");
  await notice.waitFor();
  await next({ ...given, run: stop, progress: { switchBegun: false, end: "stayed", steps: [] } });
  await page.getByRole("heading", { name: "Host not moved" }).waitFor();
  assert.equal(await notice.count(), 0);
});

void test("the move page clears a stop notice when a different run takes over", async (context) => {
  const { page, next } = await open(context, beforeSwitch);
  await page.route(`**${MOVE_STOP_API_PATH}`, route => route.fulfill({ json: { result: "accepted" } }));
  await page.getByRole("button", { name: "Stop and go back" }).tap();
  const notice = page.getByRole("status").getByText("Stop requested");
  await notice.waitFor();
  await next({ kind: "journal", role: "gateways", run: { ...stop, id: "gateways-1" },
    progress: { switchBegun: false, end: null, steps: [] } });
  await page.getByRole("heading", { name: "Preparing the gateways" }).waitFor();
  assert.equal(await notice.count(), 0);
});

void test("a changed stop request leaves the approval lever usable", async (context) => {
  const { page, lever } = await open(context, { ...ready, stop });
  await page.route(`**${MOVE_STOP_API_PATH}`, route => route.fulfill({ status: 409, json: { result: "changed" } }));
  await page.getByRole("button", { name: "Stop and go back" }).tap();
  await page.getByRole("status").getByText("The move changed. Check its progress.").waitFor();
  assert.equal(await lever.isEnabled(), true);
});

function readEnded(page: Page): Promise<unknown> {
  const isRead = (request: { url: () => string }) => request.url().endsWith(MOVE_VIEW_API_PATH);
  return Promise.any([page.waitForEvent("requestfinished", isRead), page.waitForEvent("requestfailed", isRead)]);
}

void test("the interrupted host move page warns about giving up a lost destination", async (context) => {
  const { page, next } = await open(context, { kind: "handoff", from: "node-one", to: "node-two", at: AT, pending: true });
  const hint = page.getByText(/only if the new machine is lost for good/iu);
  await page.getByText("Finishing the move").waitFor();
  assert.equal(await hint.count(), 0);
  await next("no-answer");
  await hint.waitFor();
  assert.match(await page.getByRole("main").innerText(), /starts or restarts.*already running.*before reconnecting/us);
});

void test("the open Move page keeps the lost-machine hint through a handoff outage", async (context) => {
  const { page, next } = await open(context, { ...given, progress: { started: true, switchBegun: true, end: null,
    steps: [{ label: "Switch", state: "now" }] } });
  await page.getByText("Switch").waitFor();
  await next({ kind: "handoff", from: plan.from.nodeId, to: plan.to.nodeId, at: AT, pending: true,
    progress: { started: true, switchBegun: true, end: null, steps: [{ label: "Waiting for final record", state: "now" }] } });
  await page.getByText("Waiting for final record").waitFor();
  await next("no-answer");
  await page.getByText("Waiting for the new machine").waitFor();
  assert.equal(await page.getByText(/only if the new machine is lost for good/iu).count(), 1);
});

void test("the Move page keeps recovery guidance when a started journal becomes unreadable", async (context) => {
  const { page, next } = await open(context, { ...given, progress: { started: true, switchBegun: true, end: null,
    steps: [{ label: "Switch", state: "now" }] } });
  const hint = page.getByText(/only if the new machine is lost for good/iu);
  await page.getByText("Switch").waitFor();
  assert.equal(await hint.count(), 0);
  await next("unreadable-journal");
  await page.getByText("The move journal can't be read").waitFor();
  assert.equal(await hint.count(), 1);
  assert.match(await hint.innerText(), /After recovery, the newer record/u);
});

void test("a silent journal offers lost-machine recovery only after the move started", async (context) => {
  const progress = { end: null, switchBegun: false, steps: [] };
  const journal: MoveView = { kind: "journal", role: "gateways", progress, programSilent: true };
  const { page, next } = await open(context, journal);
  const hint = page.getByText(/only if the new machine is lost for good/iu);
  await page.getByText("Waiting for the move program").waitFor();
  assert.equal(await hint.count(), 0);
  const started: typeof journal.progress = { ...progress, started: true, steps: [{ label: "Started", state: "done" }] };
  await next({ ...journal, progress: started });
  await hint.waitFor();
});

/** Notes every status line and every lever that the page shows from now on, however briefly. */
async function recordShown(page: Page): Promise<() => Promise<string>> {
  await page.evaluate(() => {
    const note = () => {
      const line = document.querySelector("[role=status]")?.textContent ?? "";
      document.body.dataset.shown = `${document.body.dataset.shown ?? ""}${line}${document.querySelector("input[type=range]") === null ? "" : "lever"}`;
    };
    new MutationObserver(note).observe(document.body, { childList: true, characterData: true, subtree: true });
  });
  return () => page.evaluate(() => document.body.dataset.shown ?? "");
}

const HANDLE = "[data-lever-handle]";
async function handleBox(page: Page) {
  // A trial click waits until the handle has glided back to rest.
  await page.locator(HANDLE).click({ trial: true });
  const box = await page.locator(HANDLE).boundingBox();
  assert.ok(box);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}
async function drag(page: Page, distance: number, drift = 0): Promise<void> {
  const { x, y } = await handleBox(page);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + distance / 2, y);
  await page.mouse.move(x + distance, y + drift);
  await page.mouse.up();
}

void test("the lever gives one yes when it is pulled all the way, and none when it is let go early or tapped", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { page, host, lever, given: yes } = await open(context, ready);
  await lever.waitFor();
  await drag(page, 230);
  assert.equal(await lever.inputValue(), "0", "let go just before the end, it springs back");
  await page.locator(HANDLE).click();
  const { x, y } = await handleBox(page);
  await page.mouse.click(x + 240, y);
  assert.equal(await lever.inputValue(), "0", "a tap at the far end moves nothing");
  // The lever is 80 px high, so 130 px from its middle is more than its own height away.
  for (const drift of [-130, 130]) await drag(page, 400, drift);
  assert.equal(await lever.inputValue(), "0", "let go far above or below, it springs back");
  assert.deepEqual(host.digests, []);
  const saved = Promise.withResolvers<void>();
  await page.route(`**${MOVE_YES_API_PATH}`, async (route) => { await saved.promise; await route.fallback(); });
  await drag(page, 400, 100);
  await page.locator("input[type=range]:disabled").waitFor({ state: "attached" });
  assert.equal(await page.getByRole("button", { name: "Confirm" }).count(), 0, "a full pull needs no button");
  saved.resolve();
  await yes.waitFor();
  assert.deepEqual(host.digests, ["first"], "a finger that drifts a little counts");
});

void test("one finger pulls the lever all the way, and a second finger or a lost touch gives nothing", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { page, host, lever, given: yes } = await open(context, ready);
  await lever.waitFor();
  let handle = await handleBox(page);
  const touch = await page.context().newCDPSession(page);
  await page.evaluate(() => {
    document.addEventListener("lostpointercapture", () => { document.body.dataset.released = String(Number(document.body.dataset.released ?? 0) + 1); });
  });
  /** The browser has let go of that many fingers in all, and the lever is at rest. */
  const atRest = async (released: number): Promise<void> => {
    await page.locator(`body[data-released="${String(released)}"]`).waitFor();
    await page.locator('input[aria-valuetext="Not pulled"]').waitFor({ state: "attached" });
  };
  const send = (type: "touchStart" | "touchMove" | "touchEnd" | "touchCancel", fingers: Record<number, number> = {}, firstAway = 0) =>
    touch.send("Input.dispatchTouchEvent", { type, touchPoints: Object.entries(fingers).map(([id, distance]) => ({ x: handle.x + distance, y: handle.y + (id === "0" ? firstAway : 0), id: Number(id) })) });
  // Fingers lift in the order of their numbers, so the second one, at the far end, lifts first.
  await send("touchStart", { 1: 0 });
  await send("touchStart", { 0: 10, 1: 0 });
  for (const second of [150, 300]) await send("touchMove", { 0: second, 1: 0 });
  await send("touchEnd");
  await atRest(2);
  assert.deepEqual(host.digests, [], "a second finger pulls nothing");
  handle = await handleBox(page);
  await send("touchStart", { 0: 0 });
  for (const distance of [40, 150, 300]) await send("touchMove", { 0: distance });
  await send("touchCancel");
  await atRest(3);
  handle = await handleBox(page);
  // The first finger rests on the plan, the second one pulls.
  await send("touchStart", { 0: 0 }, -400);
  await send("touchStart", { 0: 0, 1: 0 }, -400);
  for (const distance of [150, 300]) await send("touchMove", { 0: 0, 1: distance }, -400);
  await send("touchEnd");
  await atRest(5);
  assert.deepEqual(host.digests, [], "only the first finger on the page can pull");
  handle = await handleBox(page);
  await send("touchStart", { 0: 0 });
  for (const distance of [40, 150, 300]) await send("touchMove", { 0: distance });
  await send("touchEnd");
  await yes.waitFor();
  assert.deepEqual(host.digests, ["first"]);
});

void test("by keyboard no single key press gives a yes, and the pulled lever is confirmed with Enter", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { page, host, lever, given: yes } = await open(context, ready);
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
  // The second "down" of a key that is already down is a repeat.
  await page.keyboard.down("Enter");
  await lever.press("End");
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  assert.deepEqual(host.digests, [], "a held Enter doesn't confirm");
  await lever.press("Escape");
  const { x, y } = await handleBox(page);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 400, y);
  await page.keyboard.press("Enter");
  assert.deepEqual(host.digests, [], "Enter doesn't confirm a handle that is still held");
  await page.mouse.move(x, y);
  await page.mouse.up();
  await lever.press("End");
  assert.equal(await lever.getAttribute("aria-valuetext"), "Pulled, now confirm");
  assert.deepEqual(host.digests, []);
  await lever.press("Enter");
  await yes.waitFor();
  assert.deepEqual(host.digests, ["first"]);
});

void test("a slider that a screen reader set to the end is confirmed with a button", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { page, host, lever, given: yes } = await open(context, ready);
  const confirm = page.getByRole("button", { name: "Confirm" });
  await lever.waitFor();
  assert.equal(await confirm.count(), 0);
  // Sets the value without a key press, as a screen reader does.
  await lever.fill("100");
  await confirm.waitFor();
  await page.getByRole("link", { name: "Not now" }).focus();
  await confirm.waitFor({ state: "detached" });
  assert.equal(await lever.inputValue(), "0", "left alone, it springs back");
  await lever.fill("100");
  assert.deepEqual(host.digests, []);
  assert.notEqual(await confirm.evaluate((button) => getComputedStyle(button).backgroundColor), "rgba(0, 0, 0, 0)", "it is filled, unlike the link below it");
  await lever.press("Escape");
  await page.keyboard.down("Enter");
  await lever.fill("100");
  await confirm.focus();
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  assert.deepEqual(host.digests, [], "a held Enter doesn't press the button");
  const saved = Promise.withResolvers<void>();
  await page.route(`**${MOVE_YES_API_PATH}`, async (route) => { await saved.promise; await route.fallback(); });
  const box = await confirm.boundingBox();
  assert.ok(box);
  await confirm.tap();
  await page.locator("input[type=range]:disabled").waitFor({ state: "attached" });
  const under = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest("a")?.textContent, { x: box.x + box.width / 2, y: box.y + box.height / 2 });
  assert.equal(under, undefined, "a second tap doesn't land on the link below");
  assert.equal(await confirm.isDisabled(), true);
  saved.resolve();
  await yes.waitFor();
  assert.deepEqual(host.digests, ["first"]);
});

void test("a changed plan is said and asked again, and only the plan on the screen gets the yes", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { page, host, next, lever, given: yes } = await open(context, ready);
  await lever.waitFor();
  const { x, y } = await handleBox(page);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 150, y);
  await next({ ...ready, digest: "second" });
  await page.getByText("New plan, look again").waitFor();
  await page.mouse.move(x + 400, y);
  await page.mouse.up();
  await lever.press("End");
  await next({ ...ready, digest: "third" });
  await page.getByRole("button", { name: "Confirm" }).waitFor({ state: "detached" });
  await page.keyboard.press("Enter");
  assert.equal(await lever.inputValue(), "0");
  assert.deepEqual(host.digests, [], "a pull on one plan gives no yes to the next");

  host.yes = { refused: "time-over", view: { kind: "waiting", plan, reason: "time-over" } };
  await drag(page, 400);
  await page.getByText("Checking the plan again").waitFor();
  assert.equal(await lever.count(), 0, "no lever without a valid plan");
  await next({ kind: "waiting", plan, reason: "check-failed", because: "Machine two has not reported." });
  await page.getByText("Not ready: Machine two has not reported.", { exact: true }).waitFor();
  assert.equal(await lever.count(), 0);
  await next({ ...ready, digest: "fourth", lastRefusal: "Machine two is not connected." });
  await page.getByText("Not moved: Machine two is not connected.").waitFor();
  assert.equal(await page.getByRole("status").innerText(), "New plan, look again\n\nNot moved: Machine two is not connected.", "the refusal of an earlier plan is gone");
  host.yes = given;
  await drag(page, 400);
  await yes.waitFor();
  assert.deepEqual(host.digests, ["third", "fourth"]);
});

void test("an answer from before the yes doesn't bring the lever back", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { page, host, lever, given: yes } = await open(context, ready);
  await lever.waitFor();
  const [asked, saved, answered] = [Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  await page.route(`**${MOVE_YES_API_PATH}`, async (route) => { await saved.promise; await route.fulfill({ json: given }); });
  await page.route(`**${MOVE_VIEW_API_PATH}`, async (route) => { asked.resolve(); await answered.promise; await route.fulfill({ json: ready }); }, { times: 1 });
  await drag(page, 400);
  await page.clock.runFor(5_000);
  await asked.promise;
  const read = readEnded(page);
  saved.resolve();
  await yes.waitFor();
  const shown = await recordShown(page);
  host.view = moving(false);
  answered.resolve();
  await read;
  while (!await page.getByText("Checked", { exact: true }).isVisible()) await page.clock.runFor(5_000);
  assert.doesNotMatch(await shown(), /lever/u);
});

void test("the page stays through the switch and finds the new machine by itself", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { page, host, next } = await open(context, moving(true));
  await page.getByRole("listitem").filter({ hasText: "Switch, now" }).waitFor();
  // The new machine answers "none" until it knows of the move.
  for (const outage of ["no-answer", "bad-gateway", { kind: "none" }] as const) {
    await next(outage);
    await page.getByText("Waiting for the new machine").waitFor();
    assert.equal(await page.getByRole("listitem").count(), 3, `${JSON.stringify(outage)}: the steps stay`);
    await next(moving(true));
    await page.getByText("Waiting for the new machine").waitFor({ state: "detached" });
  }
  await next(moving(true, "moved"));
  await page.getByText("Machine two is the host now").waitFor();
  const shown = await recordShown(page);
  const look = () => page.evaluate(() => { document.dispatchEvent(new Event("visibilitychange", { bubbles: true })); });
  for (const later of [{ kind: "none" }, "no-answer"] as const) {
    const name = JSON.stringify(later);
    host.view = later;
    const read = readEnded(page);
    await look();
    await read;
    host.view = moving(true, "moved", name);
    while (!await page.getByText(name).isVisible()) await look();
    assert.equal(await shown(), "", `${name}: nothing is awaited after the end`);
    assert.equal(await page.getByText("Machine two is the host now").count(), 1);
  }
});

void test("a finished move stays until a new plan arrives", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { page, next } = await open(context, moving(true, "moved"));
  await page.getByText("Machine two is the host now").waitFor();
  const firstRead = page.waitForEvent("requestfinished", request => request.url().endsWith(MOVE_VIEW_API_PATH));
  await next({ kind: "none" });
  await firstRead;
  assert.equal(await page.getByText("Machine two is the host now").count(), 1);
  await next({ kind: "none", recordUnreadable: true });
  await page.getByText("The host record can't be read").waitFor();
  assert.equal(await page.getByText("Machine two is the host now").count(), 1);
  const nextPlan = { ...ready, digest: "next", plan: { ...plan, madeAt: "2027-01-16T03:00:00.000Z" } };
  const secondRead = page.waitForEvent("requestfinished", request => request.url().endsWith(MOVE_VIEW_API_PATH));
  await next(nextPlan);
  await secondRead;
  await page.getByRole("heading", { name: "Ready to move the host" }).waitFor();
  const journal = await open(context, { kind: "journal", role: "host", progress: { end: "stayed", switchBegun: false,
    reason: "The copy failed", steps: [{ label: "Copy data", state: "undone" }] } });
  await journal.page.getByText("The copy failed").waitFor();
  const journalRead = readEnded(journal.page);
  await journal.next({ kind: "none" });
  await journalRead;
  assert.equal(await journal.page.getByText("The copy failed").count(), 1);
});

void test("a fresh page shows the new host's record until its journal arrives", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const handoff: MoveView = { kind: "handoff", from: "node-one", to: "node-two", at: AT, pending: true };
  const { page, next } = await open(context, handoff);
  await page.getByRole("heading", { name: "Moving the host" }).waitFor();
  assert.equal(await page.getByText("Finishing the move").count(), 1);
  assert.equal(await page.getByText("Waiting for the move program").count(), 0);
  assert.equal(await page.getByText("No move is ready").count(), 0);
  await next({ ...handoff, pending: false, progress: { end: "moved", switchBegun: true, steps: [{ label: "Done", state: "done" }],
    agentsWithoutHandoff: [{ name: "lane-one", machine: "node-one" }], summary: { awayMilliseconds: 15_000, connectedMachines: 3, oldCopyKept: true } } });
  await page.getByText("node-two is the host now").waitFor();
  assert.equal(await page.getByText("lane-one, node-one", { exact: true }).count(), 1);
  for (const text of ["15 s", "3 machines", "kept"]) assert.equal(await page.getByText(text, { exact: true }).count(), 1);
  const read = readEnded(page);
  await next("no-answer");
  await read;
  assert.equal(await page.getByRole("status").innerText(), "");
  assert.equal(await page.getByText("node-two is the host now").count(), 1);
});

void test("a move that went back shows where it stopped and why", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const view: MoveView = { ...given, progress: { end: "stayed", switchBegun: false, reason: "The copy failed",
    steps: [{ label: "Copy data", state: "undone" }], summary: { stoppedAtStep: "Copy data", awayMilliseconds: 4_000 } } };
  const { page } = await open(context, view);
  await page.getByText("Machine one is still the host").waitFor();
  await page.getByText("The copy failed").waitFor();
  assert.equal(await page.getByText("4 s", { exact: true }).count(), 1);
  assert.equal(await page.getByText("Stopped at", { exact: true }).count(), 1);
  assert.equal(await page.getByText("Connected", { exact: true }).count(), 0);
});

void test("a rollback without a plan shows its journal and a damaged record", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const view: MoveView = { kind: "journal", role: "host", recordUnreadable: true, progress: { end: "stayed", switchBegun: false,
    reason: "The host check failed", steps: [{ label: "Check host installs", state: "failed" }] } };
  const { page, given: yes } = await open(context, view);
  await page.getByText("The host check failed").waitFor();
  assert.equal(await page.getByRole("heading", { name: "Host not moved" }).count(), 1);
  assert.equal(await page.getByText("The host record can't be read").count(), 1);
  assert.equal(await page.getByText("Check host installs").count(), 1);
  assert.equal(await yes.count(), 0);
});

void test("an open journal shows preparation, reports silence and clears when ended", { timeout: WEB_TEST_HANG_CEILING_MS }, async context => {
  const view: MoveView = { kind: "journal", role: "host", progress: { end: null, switchBegun: false,
    steps: [{ label: "Check host installs", state: "now" }] } };
  const { page, next } = await open(context, view);
  await page.getByText("Check host installs").waitFor();
  assert.equal(await page.getByRole("heading", { name: "Preparing the host" }).count(), 1);
  await next({ ...view, yesAccepted: true });
  await page.getByRole("heading", { name: "Moving the host" }).waitFor();
  await next({ ...view, programSilent: true, progress: { ...view.progress, steps: [{ label: "Checking again", state: "now" }] } });
  await page.getByText("Checking again").waitFor();
  assert.equal(await page.getByRole("status").innerText(), "Waiting for the move program");
  await next({ ...view, programSilent: false });
  await page.getByText("Check host installs").waitFor();
  await next({ kind: "none" });
  await page.getByRole("status").getByText(/No move is ready|Waiting for the move program/u).waitFor();
  assert.equal(await page.getByRole("status").innerText(), "No move is ready");
  assert.equal(await page.getByText("Check host installs").count(), 0);
});

void test("a pending host handoff waits for the new machine during an outage", { timeout: WEB_TEST_HANG_CEILING_MS }, async context => {
  const { page, next } = await open(context, { kind: "handoff", from: "node-one", to: "node-two", at: AT, pending: true });
  await page.getByText("Finishing the move").waitFor();
  const read = readEnded(page);
  await next("no-answer");
  await read;
  await page.getByText("Waiting for the new machine").waitFor();
  assert.equal(await page.getByRole("status").innerText(), "Waiting for the new machine");
});

void test("the open page keeps the steps while the new host receives the journal", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { page, next } = await open(context, moving(true));
  await page.getByRole("listitem").filter({ hasText: "Switch, now" }).waitFor();
  const shown = await recordShown(page);
  const read = page.waitForEvent("requestfinished", request => request.url().endsWith(MOVE_VIEW_API_PATH));
  await next({ kind: "handoff", from: plan.from.nodeId, to: plan.to.nodeId, at: AT, pending: true });
  await read;
  assert.equal(await page.getByRole("listitem").filter({ hasText: "Switch, now" }).count(), 1);
  assert.equal(await page.getByRole("listitem").count(), 3);
  await next(moving(true, "moved"));
  await page.getByText("Machine two is the host now").waitFor();
  assert.doesNotMatch(await shown(), /Finishing the move|Waiting for the move program/u);
});

void test("during an outage the page says only what it knows", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { page, next } = await open(context, { kind: "none" });
  await page.getByText("No move is ready").waitFor();
  const gateways = { ...moving(true), plan: { ...plan, role: "gateways" } } as MoveView;
  for (const [name, view, title, outage, line] of [
    ["no plan", { kind: "none" }, "Move", "no-answer", "Can't reach the host"],
    ["a plan", ready, "Ready to move the host", "bad-gateway", "Can't reach the host"],
    ["a damaged plan", ready, "Ready to move the host", "unreadable", "The move plan can't be read"],
    ["a yes, no step yet", given, "Yes given", "no-answer", "Can't reach the host"],
    ["a yes, the host lost the plan", given, "Yes given", { kind: "none" }, "Waiting for the move program"],
    ["before the switch", moving(false), "Moving the host", "no-answer", "Can't reach the host"],
    ["a damaged journal during the switch", moving(true), "Moving the host", "unreadable-journal", "The move journal can't be read"],
    ["a damaged journal after the move", moving(true, "moved"), "Host moved", "unreadable-journal", "The move journal can't be read"],
    ["a missing plan after the move", moving(true, "moved"), "Host moved", "missing-details", "The move details can't be read"],
    ["the gateways' move", gateways, "Moving the gateways", "no-answer", "Can't reach the host"],
  ] as const) {
    await next(view);
    await page.getByRole("heading", { name: title, exact: true }).waitFor();
    await next(outage);
    await page.getByText(line).waitFor();
    assert.equal(await page.getByRole("status").innerText(), line, name);
    assert.equal(await page.getByRole("heading").innerText(), title, `${name}: the title stays`);
  }
});

void test("a refused sign-in says whether the yes was saved, and is forgotten once a read works", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { page, host, next, lever } = await open(context, ready);
  const signIn = page.getByRole("button", { name: "Sign in again" });
  await lever.waitFor();
  assert.equal(await page.getByRole("status").count(), 1, "the live region is there before its first line");
  for (const refusal of ["sign-in", "redirect"] as const) {
    await next(refusal);
    await signIn.waitFor();
    assert.equal(await page.getByRole("status").innerText(), "Your sign-in ended", refusal);
    assert.equal(await lever.count(), 0);
    await next(ready);
    await signIn.waitFor({ state: "detached" });
    host.yes = refusal;
    host.view = refusal;
    await drag(page, 400);
    await page.getByText("Yes not saved").waitFor();
    assert.equal(await page.getByRole("status").innerText(), "Your sign-in ended\n\nYes not saved", refusal);
    await next(ready);
    await signIn.waitFor({ state: "detached" });
    await lever.waitFor();
    await next({ ...ready, digest: `after ${refusal}` });
    await page.getByText("Yes not saved").waitFor({ state: "detached" });
  }
});

void test("only the public address shows the move", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { page, host, lever } = await open(context, ready, false);
  await page.getByText("Open this page at its public address").waitFor();
  assert.deepEqual([await lever.count(), host.reads], [0, 0]);
});

void test("the plan fits a phone, names what ends and what is unsaved, and counts what is not known apart", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { page, lever } = await open(context, ready);
  await lever.waitFor();
  const row = (name: string) => page.locator("dl > div, details").filter({ has: page.getByText(name, { exact: true }) });
  for (const [name, text] of [["Away", "about 12 min"], ["Measured", "Jan 14, 9:00 PM ET"], ["Ends", "2 lanes, 1 orchestrator"], ["Busy", "1 lane, 1 orchestrator"],
    ["Unsaved work", "1 lane, 1 not known"], ["Deletes", "1 leftover"], ["Not heard from", "1 machine"], ["Way back", "The same move, the other way"], ["After a power cut", "waits for a Windows sign-in"]] as const) {
    assert.ok((await row(name).innerText()).includes(text), name);
  }
  // Open without a tap, with the risk and what to do.
  assert.ok(await row("Not heard from").getByText("Machine three", { exact: true }).isVisible());
  assert.ok(await row("Not heard from").getByText("May already be the host. Turn it on first.", { exact: true }).isVisible());
  assert.equal(await row("Deletes").getByText("old-copy").isVisible(), false);
  await row("Unsaved work").getByText("1 lane, 1 not known").click();
  assert.deepEqual(await row("Unsaved work").getByRole("listitem").allInnerTexts(), [`lane-one, Machine one, 3 files`, `${plan.agents[1]!.name}, Machine two, not known`]);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "no sideways scrolling");
});
