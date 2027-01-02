import assert from "node:assert/strict";
import test, { before } from "node:test";
import type { Page } from "playwright";
import type { seeAsks as SeeAsks } from "../src/app/ask-notifications.tsx";
import type { ListedAsk } from "../src/app/operator-asks.tsx";
import { closeDashboardPage, openDashboardPage, routerPath, storyFleet } from "./support/fleet-dashboard-page.mts";
import { browser, launchBrowser } from "./support/launched-browser.mts";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";

interface ShownNotice { readonly title: string; readonly body: string; readonly tag: string; readonly click: () => void }
declare global {
  interface Window { shownNotices: ShownNotice[] }
}

launchBrowser();

let seeAsks: typeof SeeAsks;
let pollMilliseconds: number;
before(async () => {
  const [notifications, asks] = await loadWebSsrModules(["/src/app/ask-notifications.tsx", "/src/app/operator-asks.tsx"]);
  ({ seeAsks } = notifications as { seeAsks: typeof SeeAsks });
  pollMilliseconds = (asks as { ASK_POLL_MILLISECONDS: number }).ASK_POLL_MILLISECONDS;
});

const ask = (id: string, minute: number, status: ListedAsk["status"] = "open"): ListedAsk => ({
  id, title: `Question ${id}`, crew: "web", machine: "mac", status, createdAt: `2027-01-01T18:${String(minute).padStart(2, "0")}:00.000Z`,
});

/** Stands in for the browser's notifications; the permission starts unasked and the person allows it. */
function fakeNotifications(): void {
  window.shownNotices = [];
  let permission = "default";
  class FakeNotification {
    static get permission() { return permission; }
    static requestPermission() { permission = "granted"; return Promise.resolve(permission); }
    onclick: (() => void) | null = null;
    constructor(title: string, { body, tag }: { body: string; tag: string }) {
      window.shownNotices.push({ title, body, tag, click: () => { this.onclick?.(); } });
    }
    close() { /* nothing is on a desktop here */ }
  }
  window.Notification = FakeNotification as unknown as typeof Notification;
}

const notices = (page: Page) => page.evaluate(() => window.shownNotices.map(({ title, body, tag }) => ({ title, body, tag })));

async function setVisibility(page: Page, state: DocumentVisibilityState): Promise<void> {
  await page.evaluate((value) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value });
    document.dispatchEvent(new Event("visibilitychange"));
  }, state);
}

/** Serves this list and steps the page to the poll that reads it. */
async function poll(page: Page, asks: ListedAsk[]): Promise<void> {
  const answered = await page.evaluate((next) => {
    window.storyAsks!.list(next);
    window.storyAsks!.set(next.filter(({ status }) => status === "open").length);
    return window.storyAsks!.answered();
  }, asks);
  await page.clock.runFor(pollMilliseconds);
  await page.waitForFunction((before) => window.storyAsks!.answered() > before, answered);
  await page.clock.runFor(1);
}

void test("a new ask shows one desktop notification while the window is hidden, and a click opens the ask", async () => {
  const old = ask("old", 1);
  const page = await openDashboardPage(browser, { width: 1280, height: 800 }, {
    route: "/settings", snapshot: storyFleet((rows) => rows), asks: 1, listedAsks: [old],
    prepare: async (context) => {
      await context.clock.install();
      await context.addInitScript(fakeNotifications);
    },
  });
  try {
    await page.getByRole("button", { name: "Display & Chat", exact: true }).click();
    const setting = page.getByRole("switch", { name: "Notify me here about new asks" });
    await poll(page, [ask("before", 2), old]);
    assert.deepEqual(await notices(page), [], "nothing shows before the switch is on");

    await setVisibility(page, "hidden");
    const answered = await page.evaluate(() => window.storyAsks!.answered());
    await page.clock.runFor(pollMilliseconds);
    assert.equal(await page.evaluate(() => window.storyAsks!.answered()), answered, "a hidden window does not poll before the switch is on");
    await setVisibility(page, "visible");

    await setting.click();
    await page.waitForFunction(() => window.shownNotices.length === 1);
    assert.equal(await setting.isChecked(), true);

    await setVisibility(page, "hidden");
    const one = [ask("one", 3), ask("before", 2), old];
    await poll(page, one);
    await poll(page, one);
    assert.deepEqual((await notices(page)).slice(1), [{ title: "Question one", body: "New ask from web", tag: "ask-one" }]);

    await poll(page, [ask("three", 5), ask("two", 4), ...one]);
    assert.deepEqual((await notices(page)).slice(2), [{ title: "2 new asks", body: "Question three\nQuestion two", tag: "asks" }]);

    await page.evaluate(() => { window.shownNotices[1]!.click(); });
    await page.waitForFunction(() => window.dashboardHistory!.location.pathname === "/operator-asks/one");
    assert.equal(await routerPath(page), "/operator-asks/one");

    await setVisibility(page, "visible");
    await page.evaluate(() => { document.hasFocus = () => true; });
    await poll(page, [ask("four", 6), ...one]);
    assert.equal((await notices(page)).length, 3, "nothing shows while the operator is on an ask page");

    await page.evaluate(() => { document.hasFocus = () => false; });
    await poll(page, [ask("five", 7), ask("four", 6), ...one]);
    assert.deepEqual((await notices(page)).slice(3).map(({ tag }) => tag), ["ask-five"], "an ask page behind another window still notifies");
  } finally {
    await closeDashboardPage(page);
  }
});

void test("a browser that refuses to show a notification keeps the switch off after a reload", async () => {
  const page = await openDashboardPage(browser, { width: 1280, height: 800 }, {
    route: "/settings", snapshot: storyFleet((rows) => rows), asks: 0,
    prepare: async (context) => { await context.addInitScript(() => {
      class RefusingNotification {
        static permission = "granted";
        static requestPermission() { return Promise.resolve("granted"); }
        constructor() { throw new TypeError("Illegal constructor"); }
      }
      window.Notification = RefusingNotification as unknown as typeof Notification;
    }); },
  });
  try {
    await page.getByRole("button", { name: "Display & Chat", exact: true }).click();
    await page.getByRole("switch", { name: "Notify me here about new asks" }).click();
    await page.getByText("This browser can't show them.").waitFor();
    assert.notEqual(await page.evaluate(() => window.localStorage.getItem("cairn.asks.desktop-notifications")), "on");
  } finally {
    await closeDashboardPage(page);
  }
});

void test("an ask counts as new only when it is open, unseen and newer than the last list", () => {
  const first = seeAsks(undefined, [ask("b", 5), ask("a", 4)]);
  assert.deepEqual(first.added, [], "asks that were open before the app started");

  const next = seeAsks(first.seen, [ask("d", 7), ask("c", 6, "answered"), ask("b", 5), ask("older", 1)]);
  assert.deepEqual(next.added.map(({ id }) => id), ["d"], "not the answered one, nor an older one that moved up a page");

  assert.deepEqual(seeAsks(next.seen, [ask("d", 7)]).added, [], "the same ask after a reconnect");
  assert.deepEqual(seeAsks(seeAsks(undefined, []).seen, [ask("a", 4)]).added.map(({ id }) => id), ["a"], "the first ask after an empty list");
});
