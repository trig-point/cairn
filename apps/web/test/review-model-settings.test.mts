import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { chromium, type Browser, type Page, type Route } from "playwright";
import {
  REVIEW_MODEL_SETTINGS_PATH, defaultReviewModelSettings, type ReviewModelSettings,
} from "@cairn/contract";
import type { MachineFeed } from "../src/shared/fleet/model.ts";
import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";

const READ_AT = "2026-12-28T20:00:00.000Z";
const revisionOf = (counter: number): string => String(counter).padStart(64, "0");
type Write = Readonly<{ method: string; body: Record<string, unknown> }>;
interface Host { doc: ReviewModelSettings | null; previousDoc: ReviewModelSettings | null | undefined; revision: string; counter: number; writes: Write[]; refuseNext: string | undefined; offerMissing: boolean }
const newHost = (): Host => ({ doc: null, previousDoc: undefined, revision: "unset", counter: 0, writes: [], refuseNext: undefined, offerMissing: false });

function answer(host: Host): object {
  const previous = host.previousDoc === undefined ? null : { document: host.previousDoc, savedBy: "Operator", savedAt: READ_AT };
  if (host.doc === null) return { status: "not-set", revision: host.revision, readAt: READ_AT, previous };
  return { status: "fresh", document: host.doc, revision: host.revision, readAt: READ_AT, savedAt: READ_AT, savedBy: "Operator", previous,
    notOffered: host.offerMissing ? [{ provider: "codex", model: "gpt-6.2-sol", effort: "xhigh" }] : [] };
}

async function handle(route: Route, host: Host): Promise<void> {
  const request = route.request();
  const json = (status: number, body: object): Promise<void> =>
    route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
  if (request.method() === "GET") return json(200, answer(host));
  const body = JSON.parse(request.postData() ?? "{}") as Record<string, unknown>;
  host.writes.push({ method: request.method(), body });
  if (host.refuseNext !== undefined) {
    const code = host.refuseNext;
    host.refuseNext = undefined;
    return json(code === "revision-conflict" ? 409 : 400, { status: "refused", code,
      error: code === "revision-conflict" ? "Review model settings changed elsewhere" : "full needs 5 models (has 4)" });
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

const FEEDS = [{ machine: "box-1", feed: "live", launchModels: { codex: ["gpt-6.2-sol"], claude: ["claude-sonnet-5-6"], gemini: ["gemini-4-neon"], muse: ["muse-ember-1.1"] } }] as unknown as MachineFeed[];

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

async function changeAndSaved(page: Page, action: () => Promise<void>): Promise<void> {
  const response = page.waitForResponse((entry) => entry.url().includes(REVIEW_MODEL_SETTINGS_PATH) && entry.request().method() !== "GET");
  await action(); await response;
  await review(page).getByRole("status").filter({ hasText: "Saved" }).waitFor();
}

void test("not-set shows the running defaults, edits save at once, undo restores, and refusals keep edits", async () => {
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

    const solSwitch = full.getByRole("switch", { name: "On for gpt-6.2-sol" });
    await changeAndSaved(page, () => solSwitch.click());
    assert.equal((host.writes.at(-1)?.body.document as ReviewModelSettings).full[0]?.on, false);
    await changeAndSaved(page, () => solSwitch.click());
    assert.equal((host.writes.at(-1)?.body.document as ReviewModelSettings).full[0]?.on, true);

    const row2Model = full.getByRole("combobox", { name: "Full review row 2 model" });
    await changeAndSaved(page, async () => { await row2Model.fill("gpt-custom-9"); await row2Model.press("Enter"); });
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

    host.refuseNext = "revision-conflict";
    const fastEffort = fast.getByRole("combobox", { name: "Fast review row 1 effort" });
    const refused = page.waitForResponse((entry) => entry.url().includes(REVIEW_MODEL_SETTINGS_PATH) && entry.request().method() !== "GET");
    await fastEffort.selectOption("medium");
    await refused;
    await review(page).getByRole("status").filter({ hasText: "changed elsewhere" }).waitFor();
    assert.equal(await fastEffort.inputValue(), "medium");

    const writesBeforeFloor = host.writes.length;
    for (const model of ["glm-5.4", "deepseek-v4.1-flash-1214", "kimi-k3.1-pro"]) {
      await changeAndSaved(page, () => full.getByRole("switch", { name: `On for ${model}` }).click()); }
    await full.getByRole("switch", { name: "On for qwen3.8-2.4t-a95b" }).click();
    await full.getByRole("alert").filter({ hasText: "needs 5 models (has 4)" }).waitFor();
    assert.equal(host.writes.length, writesBeforeFloor + 3);
    assert.equal(await full.getByRole("switch", { name: "On for qwen3.8-2.4t-a95b" }).isChecked(), false);
  } finally { await close(); }
});

void test("a model machines no longer offer is flagged, and phone width has no overflow or banned words", async () => {
  const host = newHost();
  host.doc = defaultReviewModelSettings();
  host.revision = revisionOf(1); host.counter = 1; host.offerMissing = true;
  const { page, close } = await openHostPage(host, { width: 390, height: 844 });
  try {
    await list(page, "Full review").getByText("Not offered now").first().waitFor();
    const overflow = await page.evaluate(() => {
      const section = document.querySelector('section[aria-labelledby="review-models-heading"]');
      return { page: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
        section: section !== null && section.scrollWidth > section.clientWidth + 1 };
    });
    assert.deepEqual(overflow, { page: false, section: false });
    const copy = await page.evaluate(() => document.body.innerText);
    assert.equal(/\b(seat|roster|pin)\b/iu.test(copy), false);
  } finally { await close(); }
});
