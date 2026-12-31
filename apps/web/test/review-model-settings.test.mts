import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { chromium, type Browser, type Page, type Route } from "playwright";
import { REVIEW_MODEL_SETTINGS_PATH, defaultReviewModelSettings, type ReviewModelSettings } from "@cairn/contract";
import type { MachineFeed } from "../src/shared/fleet/model.ts";
import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";

const READ_AT = "2026-12-28T20:00:00.000Z";
const revisionOf = (counter: number): string => String(counter).padStart(64, "0");
type Write = Readonly<{ method: string; body: Record<string, unknown> }>;
interface Host { doc: ReviewModelSettings | null; previousDoc: ReviewModelSettings | null | undefined; revision: string; counter: number; writes: Write[]; refuseNext: string | undefined; offerMissing: boolean; readFails?: boolean }
const newHost = (): Host => ({ doc: null, previousDoc: undefined, revision: "unset", counter: 0, writes: [], refuseNext: undefined, offerMissing: false });
function answer(host: Host): object {
  const previous = host.previousDoc === undefined ? null : { document: host.previousDoc, savedBy: "Operator", savedAt: READ_AT };
  if (host.doc === null) return { status: "not-set", revision: host.revision, readAt: READ_AT, previous };
  return { status: "fresh", document: host.doc, revision: host.revision, readAt: READ_AT, savedAt: READ_AT, savedBy: "Operator", previous,
    notOffered: host.offerMissing ? [{ provider: "codex", model: "gpt-6.2-sol", effort: "xhigh" }, { provider: "claude", ...host.doc.conventions }] : [] };
}
async function handle(route: Route, host: Host): Promise<void> {
  const request = route.request();
  const json = (status: number, body: object): Promise<void> =>
    route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
  if (request.method() === "GET") return host.readFails ? json(503, { status: "unreadable", error: "Read failed" }) : json(200, answer(host));
  const body = JSON.parse(request.postData() ?? "{}") as Record<string, unknown>;
  host.writes.push({ method: request.method(), body });
  if (request.method() !== (body.document === null ? "DELETE" : "PUT")) return json(405, { status: "refused", code: "validation", error: "Wrong method" });
  if (body.revision !== host.revision) return json(409, { status: "refused", code: "revision-conflict", error: "Review model settings changed" });
  if (host.refuseNext !== undefined) {
    const code = host.refuseNext;
    host.refuseNext = undefined;
    if (code === "unconfirmed" && !host.readFails) host.revision = revisionOf(++host.counter);
    return json(400, { status: "refused", code, error: "Write failed" });
  }
  if (body.undo === true) {
    if (host.previousDoc === undefined) return json(400, { status: "refused", code: "validation", error: "There are no previous review model settings" });
    const restore = host.previousDoc; host.previousDoc = host.doc; host.doc = restore;
  } else if (body.document === null) { host.previousDoc = host.doc; host.doc = null; }
  else { host.previousDoc = host.doc; host.doc = body.document as ReviewModelSettings; }
  host.counter += 1;
  host.revision = revisionOf(host.counter);
  return json(200, answer(host));
}
let browser: Browser;
before(async () => { browser = await chromium.launch({ headless: true }); }, { timeout: WEB_TEST_HANG_CEILING_MS });
after(async () => { await browser.close(); });
const FEEDS = [{ machine: "box-1", feed: "live", launchModels: { codex: ["gpt-6.2-sol"], claude: ["claude-sonnet-5-6", "claude-sonnet-5-7"], gemini: ["gemini-4-neon"], muse: ["muse-ember-1.1"] } }] as unknown as MachineFeed[];
async function openHostPage(host: Host, viewport = { width: 1200, height: 900 }): Promise<{ page: Page; close: () => Promise<void> }> {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  await page.route("**/api/**", async (route) => { if (route.request().url().includes(REVIEW_MODEL_SETTINGS_PATH)) return handle(route, host);
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ status: "not-set", revision: "unset", readAt: READ_AT, previous: null }) }); });
  await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
  await page.evaluate(async ({ origin, feeds }) => {
    const harness = await import(`${origin}/test/support/review-settings-harness.mts`) as typeof import("./support/review-settings-harness.mts");
    harness.mountReviewSettings(document.getElementById("root") ?? document.body, feeds);
  }, { origin: sharedWebTestServerUrl(), feeds: FEEDS });
  return { page, close: () => context.close() };
}
const review = (page: Page) => page.getByRole("region", { name: "Review models" });
const list = (page: Page, name: string) => review(page).getByRole("region", { name });

const waitForWrite = (page: Page) => page.waitForResponse((entry) => entry.url().includes(REVIEW_MODEL_SETTINGS_PATH) && entry.request().method() !== "GET");
async function changeAndSaved(page: Page, action: () => Promise<void>): Promise<void> {
  const response = waitForWrite(page);
  await action(); await response;
  await review(page).getByRole("status").filter({ hasText: "Saved" }).waitFor();
}

void test("defaults, immediate saves, undo, conflict recovery and plain validation", async () => {
  const host = newHost();
  const { page, close } = await openHostPage(host);
  try {
    const full = list(page, "Full review");
    for (const name of ["Full review", "Cheap review", "Fast review", "Approach check", "Crucible", "Conventions"]) await review(page).getByRole("heading", { name }).waitFor();
    assert.equal(await full.getByRole("combobox", { name: "Full review row 1 model" }).inputValue(), "gpt-6.2-sol");
    assert.equal(await review(page).getByRole("combobox", { name: "Conventions model" }).inputValue(), "claude-sonnet-5-6");
    assert.equal(host.writes.length, 0);
    await changeAndSaved(page, async () => { await full.getByRole("combobox", { name: "Full review row 1 effort" }).selectOption("high"); });
    assert.deepEqual([host.writes[0]?.method, host.writes[0]?.body.revision,
      (host.writes[0]?.body.document as ReviewModelSettings).full[0]?.effort], ["PUT", "unset", "high"]);
    const solSwitch = full.getByRole("switch", { name: "Full review row 1 on" });
    await changeAndSaved(page, () => solSwitch.click());
    assert.equal((host.writes.at(-1)?.body.document as ReviewModelSettings).full[0]?.on, false);
    await changeAndSaved(page, () => solSwitch.click());
    assert.equal((host.writes.at(-1)?.body.document as ReviewModelSettings).full[0]?.on, true);
    const rowTwoModel = full.getByRole("combobox", { name: "Full review row 2 model" });
    await changeAndSaved(page, async () => { await rowTwoModel.fill("gpt-custom-9"); await rowTwoModel.press("Enter"); });
    assert.equal((host.writes.at(-1)?.body.document as ReviewModelSettings).full[1]?.model, "gpt-custom-9");
    const fast = list(page, "Fast review");
    await fast.getByRole("button", { name: "Add row" }).click();
    await changeAndSaved(page, async () => {
      await fast.getByRole("combobox", { name: "New Fast review model" }).fill("gpt-custom-2");
      await fast.getByRole("button", { name: "Add", exact: true }).click();
    });
    assert.equal((host.writes.at(-1)?.body.document as ReviewModelSettings).fast.length, 3);
    await changeAndSaved(page, () => fast.getByRole("button", { name: "Remove Fast review row 3" }).click());
    assert.equal((host.writes.at(-1)?.body.document as ReviewModelSettings).fast.length, 2);
    await changeAndSaved(page, () => review(page).getByRole("button", { name: "Undo" }).click());
    assert.equal(host.writes.at(-1)?.body.undo, true);
    assert.equal(await fast.getByRole("combobox", { name: "Fast review row 3 model" }).inputValue(), "gpt-custom-2");
    host.revision = revisionOf(++host.counter);
    host.offerMissing = true;
    const fastEffort = fast.getByRole("combobox", { name: "Fast review row 1 effort" });
    const refused = waitForWrite(page);
    await fastEffort.selectOption("medium");
    assert.equal((await refused).status(), 409);
    await review(page).getByRole("status").filter({ hasText: "changed elsewhere" }).waitFor();
    const missing = list(page, "Conventions").getByText("Not offered now");
    assert.equal(await missing.isVisible(), true);
    assert.equal(await review(page).getByRole("button", { name: "Undo" }).isVisible(), true);
    host.offerMissing = false;
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await missing.waitFor({ state: "hidden" });
    assert.equal(await fastEffort.inputValue(), "medium");
    await changeAndSaved(page, () => review(page).getByRole("button", { name: "Retry save" }).click());
    assert.equal(host.doc?.fast[0]?.effort, "medium");
    const writesBeforeFloor = host.writes.length;
    for (const row of [4, 9, 10]) {
      await changeAndSaved(page, () => full.getByRole("switch", { name: `Full review row ${row} on` }).click()); }
    await full.getByRole("switch", { name: "Full review row 13 on" }).click();
    await review(page).getByRole("alert").filter({ hasText: "Full review needs at least 5 models" }).waitFor();
    const conventions = review(page).getByRole("combobox", { name: "Conventions model" });
    await conventions.fill("claude-sonnet-latest");
    await conventions.press("Enter");
    const errors = await review(page).getByRole("alert").innerText();
    assert.match(errors, /Choose a versioned Claude model/u);
    assert.match(errors, /Full review needs at least 5 models/u);
    assert.doesNotMatch(errors, /\b(seat|roster|pin|pinned)\b/iu);
    assert.equal(host.writes.length, writesBeforeFloor + 3);
    assert.equal(await full.getByRole("switch", { name: "Full review row 13 on" }).isChecked(), false);
    const model = full.getByRole("combobox", { name: "Full review row 2 model" });
    await model.fill("bad model"); await model.press("Enter");
    assert.doesNotMatch(await review(page).getByRole("alert").innerText(), /Shorten the model name/u);
  } finally { await close(); }
});

void test("provider defaults, model availability and phone layout", async () => {
  const host = newHost();
  host.doc = defaultReviewModelSettings();
  host.revision = revisionOf(1); host.counter = 1; host.offerMissing = true;
  const { page, close } = await openHostPage(host, { width: 390, height: 844 });
  try {
    await list(page, "Full review").getByText("Not offered now").first().waitFor();
    await list(page, "Conventions").getByText("Not offered now").waitFor();
    const provider = list(page, "Full review").getByRole("combobox", { name: "Full review row 2 provider" });
    await provider.selectOption("claude");
    assert.equal(await list(page, "Full review").getByRole("combobox", { name: "Full review row 2 model" }).inputValue(), "claude-sonnet-5-7");
    await review(page).getByRole("status").filter({ hasText: "Saved" }).waitFor();
    assert.equal(host.doc?.full[1]?.model, "claude-sonnet-5-7");
    assert.equal(await review(page).getByRole("heading", { name: "Review models" }).evaluate((element) => element.parentElement?.parentElement && getComputedStyle(element.parentElement.parentElement).position), "sticky");
    assert.equal(await page.locator("html").evaluate((root) => root.scrollWidth <= root.clientWidth + 1), true);
    assert.equal(await review(page).evaluate((root) => root.scrollWidth <= root.clientWidth + 1), true);
    assert.doesNotMatch(await page.locator("body").innerText(), /\b(seat|roster|pin|pinned)\b/iu);
  } finally { await close(); }
});

void test("refused history changes roll back and an unconfirmed edit stays visible", async () => {
  const host = newHost();
  const { page, close } = await openHostPage(host);
  try {
    const effort = list(page, "Full review").getByRole("combobox", { name: "Full review row 1 effort" });
    await changeAndSaved(page, () => effort.selectOption("high"));
    for (const name of ["Undo", "Reset to defaults"]) {
      host.refuseNext = "validation";
      await review(page).getByRole("button", { name }).click();
      await review(page).getByRole("status").filter({ hasText: "Not saved" }).waitFor();
      assert.equal(await effort.inputValue(), "high");
    }
    for (const [readFails, draft] of [[false, "medium"], [true, "low"]] as const) {
      host.readFails = readFails;
      host.refuseNext = "unconfirmed";
      await effort.selectOption(draft);
      await review(page).getByRole("status").filter({ hasText: "Save unconfirmed" }).waitFor();
      assert.equal(await effort.inputValue(), draft);
    }
    assert.equal(host.doc?.full[0]?.effort, "high");
    host.readFails = false;
    for (const [button, method] of [["Undo", "PUT"], ["Reset to defaults", "DELETE"]] as const) {
      if (host.doc === null) await changeAndSaved(page, () => effort.selectOption("high"));
      host.refuseNext = "unconfirmed";
      await review(page).getByRole("button", { name: button }).click();
      await review(page).getByRole("status").filter({ hasText: "Save unconfirmed" }).waitFor();
      const revision = host.revision;
      const retry = waitForWrite(page);
      await review(page).getByRole("button", { name: "Retry save" }).click();
      await retry;
      assert.deepEqual(host.writes.at(-1), { method, body: method === "PUT" ? { revision, undo: true } : { revision, document: null } });
      assert.equal(host.doc, null);
    }
  } finally { await close(); }
});
