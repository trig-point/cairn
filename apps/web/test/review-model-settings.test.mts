import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { chromium, type Browser, type Page, type Route } from "playwright";
import { GEMINI_HELIUM_MODELS, REVIEW_MODEL_SETTINGS_PATH, defaultReviewModelSettings, type LaunchModels, type ReviewModelSettings } from "@cairn/contract";
import { deepseekReviewModelId, glmReviewModelId, kimiReviewModelId, qwenReviewModelId } from "@cairn/contract/review-panel";
import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
const READ_AT = "2026-12-28T20:00:00.000Z";
const revisionOf = (counter: number): string => String(counter).padStart(64, "0");
type Write = Readonly<{ method: string; body: Record<string, unknown> }>;
const defaults = defaultReviewModelSettings();
const offers = { codex: ["gpt-6.2-sol", "gpt-6.1-terra", "gpt-6.3-astra", "gpt-custom-2", "gpt-custom-9"],
  claude: ["claude-sonnet-5-6", "claude-opus-5-6", "claude-sonnet-5-7"], gemini: ["gemini-4-neon"], muse: ["muse-ember-1.1"] };
interface Host { gateway?: ReadonlySet<string>; models: LaunchModels; advanceOnRefusal?: (() => void) | undefined; doc: ReviewModelSettings | null; previousDoc: ReviewModelSettings | null | undefined; revision: string; counter: number; writes: Write[]; refuseNext: string | undefined; offerMissing: boolean; readFails?: boolean }
const newHost = (models: LaunchModels = offers): Host => ({ models, doc: null, previousDoc: undefined, revision: "unset", counter: 0, writes: [], refuseNext: undefined, offerMissing: false });
type Row = ReviewModelSettings["full"][number];
function rows(document: ReviewModelSettings, list: keyof ReviewModelSettings): Row[] {
  return list === "conventions" ? [{ ...document.conventions, provider: "claude", on: true }] : document[list];
}
const listKeys = Object.keys(defaults) as (keyof ReviewModelSettings)[];
function offered(host: Host, { provider, model, effort }: Row): boolean | undefined {
  if (provider === "gateway") return defaults.full.some((row) => row.provider === provider && row.model === model) ? host.gateway?.has(model) : false;
  if (provider === "gemini" && GEMINI_HELIUM_MODELS.some((variant) => variant === model)) return true;
  return host.models[provider]?.some((entry) => entry === model || (provider === "gemini" && entry === `${model}-${effort}`));
}
function unavailable(host: Host, document: ReviewModelSettings) {
  for (const list of listKeys) for (const row of rows(document, list)) {
    const available = offered(host, row);
    const includes = (candidate: ReviewModelSettings | null | undefined) => candidate != null && rows(candidate, list).some(
      ({ provider, model, effort }) => provider === row.provider && model === row.model && effort === row.effort);
    if (available === true || (!row.on && includes(host.doc ?? defaults)) ||
      (available === undefined && [host.doc, defaults, host.previousDoc].some(includes))) continue;
    return { status: "refused", code: "validation", list, field: "model", error: `${row.provider} ${row.model} (${row.effort}) is not offered` };
  }
  return undefined;
}
function answer(host: Host): object {
  const previous = host.previousDoc === undefined ? null : { document: host.previousDoc, savedBy: "Operator", savedAt: READ_AT };
  if (host.doc === null) return { status: "not-set", revision: host.revision, readAt: READ_AT, previous };
  return { status: "fresh", document: host.doc, revision: host.revision, readAt: READ_AT, savedAt: READ_AT, savedBy: "Operator", previous,
    notOffered: [...(host.offerMissing ? [{ provider: "codex", model: "gpt-6.2-sol", effort: "xhigh" }, { provider: "claude", ...host.doc.conventions }] : []),
      ...host.doc.full.filter((row) => row.provider === "gateway" && offered(host, row) === false).map(({ provider, model, effort }) => ({ provider, model, effort }))] };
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
    if (code === "unconfirmed") host.advanceOnRefusal?.();
    return json(400, { status: "refused", code, error: "Write failed" });
  }
  if (body.undo === true) {
    if (host.previousDoc === undefined) return json(400, { status: "refused", code: "validation", error: "There are no previous review model settings" });
    const restore = host.previousDoc; host.previousDoc = host.doc; host.doc = restore;
  } else if (body.document === null) { host.previousDoc = host.doc; host.doc = null; }
  else {
    const document = body.document as ReviewModelSettings;
    const refusal = unavailable(host, document);
    if (refusal !== undefined) return json(400, refusal);
    host.previousDoc = host.doc; host.doc = document;
  }
  host.counter += 1;
  host.revision = revisionOf(host.counter);
  return json(200, answer(host));
}
let browser: Browser;
before(async () => { browser = await chromium.launch({ headless: true }); }, { timeout: WEB_TEST_HANG_CEILING_MS });
after(async () => { await browser.close(); });
async function openHostPage(host: Host, viewport = { width: 1200, height: 900 }): Promise<{ page: Page; close: () => Promise<void> }> {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  await page.route("**/api/**", async (route) => { if (route.request().url().includes(REVIEW_MODEL_SETTINGS_PATH)) return handle(route, host);
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ status: "not-set", revision: "unset", readAt: READ_AT, previous: null }) }); });
  await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
  await mount(page, host.models);
  return { page, close: () => context.close() };
}
async function mount(page: Page, models: LaunchModels): Promise<void> {
  await page.evaluate(async ({ origin, feeds }) => {
    const harness = await import(`${origin}/test/support/review-settings-harness.mts`) as typeof import("./support/review-settings-harness.mts");
    harness.mountReviewSettings(document.getElementById("root") ?? document.body, feeds);
  }, { origin: sharedWebTestServerUrl(), feeds: [{ machine: "box-1", feed: "live" as const, since: null, launchModels: models }] });
}
const review = (page: Page) => page.getByRole("region", { name: "Review models" });
const list = (page: Page, name: string) => review(page).getByRole("region", { name });
const showList = async (page: Page, name: string): Promise<void> => { await review(page).getByRole("tab", { name }).click(); };
const waitForWrite = (page: Page) => page.waitForResponse((entry) => entry.url().includes(REVIEW_MODEL_SETTINGS_PATH) && entry.request().method() !== "GET");
async function changeAndSaved(page: Page, action: () => Promise<unknown>): Promise<void> {
  const response = waitForWrite(page);
  await action(); assert.equal((await response).status(), 200);
  await review(page).getByRole("status").filter({ hasText: "Saved" }).waitFor();
}
void test("defaults, immediate saves, undo, conflict recovery and plain validation", async () => {
  const host = newHost();
  const { page, close } = await openHostPage(host);
  try {
    const full = list(page, "Full review");
    for (const name of ["Full review", "Cheap review", "Fast review", "Approach check", "Crucible", "Conventions"]) { await showList(page, name); await review(page).getByRole("heading", { name }).waitFor(); }
    assert.equal(await review(page).getByRole("combobox", { name: "Conventions model" }).inputValue(), "claude-sonnet-5-6");
    await showList(page, "Full review");
    assert.equal(await full.getByRole("combobox", { name: "Full review row 1 model" }).inputValue(), "gpt-6.2-sol");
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
    await showList(page, "Fast review");
    const fast = list(page, "Fast review");
    const addedFastRow = defaults.fast.length + 1;
    await fast.getByRole("button", { name: "Add row" }).click();
    await changeAndSaved(page, async () => {
      await fast.getByRole("combobox", { name: "New Fast review model" }).fill("gpt-custom-2");
      await fast.getByRole("button", { name: "Add", exact: true }).click();
    });
    assert.equal((host.writes.at(-1)?.body.document as ReviewModelSettings).fast.length, addedFastRow);
    await changeAndSaved(page, () => fast.getByRole("button", { name: `Remove Fast review row ${addedFastRow}` }).click());
    assert.equal((host.writes.at(-1)?.body.document as ReviewModelSettings).fast.length, defaults.fast.length);
    await changeAndSaved(page, () => review(page).getByRole("button", { name: "Undo" }).click());
    assert.equal(host.writes.at(-1)?.body.undo, true);
    assert.equal(await fast.getByRole("combobox", { name: `Fast review row ${addedFastRow} model` }).inputValue(), "gpt-custom-2");
    host.revision = revisionOf(++host.counter);
    host.offerMissing = true;
    const fastEffort = fast.getByRole("combobox", { name: "Fast review row 1 effort" });
    const refused = waitForWrite(page);
    await fastEffort.selectOption("medium");
    assert.equal((await refused).status(), 409);
    await review(page).getByRole("status").filter({ hasText: "changed elsewhere" }).waitFor();
    await showList(page, "Conventions");
    const missing = list(page, "Conventions").getByText("Not offered now");
    assert.equal(await missing.isVisible(), true);
    assert.equal(await review(page).getByRole("button", { name: "Undo" }).isVisible(), true);
    host.offerMissing = false;
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await missing.waitFor({ state: "hidden" });
    await showList(page, "Fast review");
    assert.equal(await fastEffort.inputValue(), "medium");
    await changeAndSaved(page, () => review(page).getByRole("button", { name: "Retry save" }).click());
    assert.equal(host.doc?.fast[0]?.effort, "medium");
    const writesBeforeFloor = host.writes.length;
    await showList(page, "Full review");
    const switchFor = (model: string) => {
      const index = (host.doc ?? defaults).full.findIndex((row) => row.provider === "gateway" && row.model === model);
      assert.notEqual(index, -1, model);
      return full.getByRole("switch", { name: `Full review row ${index + 1} on` });
    };
    for (const model of [glmReviewModelId, deepseekReviewModelId, kimiReviewModelId]) {
      const toggle = switchFor(model);
      assert.equal(await toggle.isChecked(), true, model);
      await changeAndSaved(page, () => toggle.click());
      assert.equal(host.doc?.full.find((row) => row.provider === "gateway" && row.model === model)?.on, false);
    }
    const qwen = switchFor(qwenReviewModelId);
    assert.equal(await qwen.isChecked(), true);
    await qwen.click();
    await review(page).getByRole("alert").filter({ hasText: "Full review needs at least 5 models" }).waitFor();
    assert.equal(await qwen.isChecked(), false);
    await showList(page, "Conventions");
    const conventions = review(page).getByRole("combobox", { name: "Conventions model" });
    await conventions.fill("claude-sonnet-latest");
    await conventions.press("Enter");
    const errors = await review(page).getByRole("alert").innerText();
    assert.match(errors, /Choose a versioned Claude model/u);
    assert.match(errors, /Full review needs at least 5 models/u);
    assert.doesNotMatch(errors, /\b(seat|roster|pin|pinned)\b/iu);
    assert.equal(host.writes.length, writesBeforeFloor + 3);
    await conventions.fill("bad model"); await conventions.press("Enter");
    assert.match(await review(page).getByRole("alert").innerText(), /^Enter a valid model name\nFull review needs at least 5 models$/u);
  } finally { await close(); }
});
void test("provider defaults, model availability and phone layout", async () => {
  const host = newHost();
  host.doc = defaultReviewModelSettings();
  host.revision = revisionOf(1); host.counter = 1; host.offerMissing = true;
  const { page, close } = await openHostPage(host, { width: 390, height: 844 });
  try {
    await list(page, "Full review").getByText("Not offered now").first().waitFor();
    await showList(page, "Conventions");
    await list(page, "Conventions").getByText("Not offered now").waitFor();
    await showList(page, "Full review");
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
      host.advanceOnRefusal = method === "DELETE" ? () => { host.revision = revisionOf(++host.counter); } : undefined;
      host.refuseNext = "unconfirmed";
      await review(page).getByRole("button", { name: button }).click();
      await review(page).getByRole("status").filter({ hasText: "Save unconfirmed" }).waitFor();
      const revision = host.revision; const retry = waitForWrite(page);
      await review(page).getByRole("button", { name: "Retry save" }).click();
      await retry;
      assert.deepEqual(host.writes.at(-1), { method, body: method === "PUT" ? { revision, undo: true } : { revision, document: null } });
      assert.equal(host.doc, null);
    }
    await changeAndSaved(page, () => effort.selectOption("high"));
    host.refuseNext = "unconfirmed";
    host.advanceOnRefusal = () => {
      host.revision = revisionOf(++host.counter);
      host.previousDoc = host.doc;
      host.doc = { ...defaults, full: defaults.full.map((row, index) => index === 0 ? { ...row, effort: "low" } : row) };
    };
    await review(page).getByRole("button", { name: "Undo" }).click();
    await review(page).getByRole("status").waitFor();
    assert.equal(await effort.inputValue(), "low");
    assert.equal(await review(page).getByRole("status").innerText(), "Review models changed elsewhere");
    assert.equal(await review(page).getByRole("button", { name: "Retry save" }).count(), 0);
  } finally { await close(); }
});
void test("provider switches skip missing offers and preserve a repair across lists", async () => {
  const host = newHost({ ...offers, codex: ["gpt-6.2-sol"] });
  host.doc = { ...defaults, full: defaults.full.map((row, index) => index === 1 ? { ...row, on: false } : row),
    crucible: defaults.crucible.map((row) => row.provider === "codex" ? { ...row, model: "gpt-6.2-sol" } : row) };
  host.revision = revisionOf(++host.counter);
  const { page, close } = await openHostPage(host);
  try {
    await showList(page, "Cheap review");
    const cheap = list(page, "Cheap review");
    await cheap.getByRole("combobox", { name: "Cheap review row 2 provider" }).selectOption("muse");
    assert.equal(await cheap.getByRole("combobox", { name: "Cheap review row 2 model" }).inputValue(), "muse-ember-1.1");
    const third = cheap.getByRole("combobox", { name: "Cheap review row 3 provider" });
    await third.selectOption("codex");
    assert.equal(await third.inputValue(), "gemini");
    assert.match(await review(page).getByRole("status").innerText(), /No available Codex model for Cheap review/u);
    const gone = { provider: "codex", model: "gpt-custom-9", effort: "high", on: true } as const;
    host.models = { ...offers, codex: offers.codex.filter((model) => model !== gone.model) };
    const saved = { ...defaults, full: [...defaults.full, gone], cheap: [...defaults.cheap, gone] };
    host.doc = saved;
    host.previousDoc = undefined;
    host.revision = revisionOf(++host.counter);
    await page.reload();
    await mount(page, host.models);
    await showList(page, "Full review");
    const fullSwitch = list(page, "Full review").getByRole("switch", { name: `Full review row ${saved.full.length} on` });
    await fullSwitch.click();
    await review(page).getByRole("status").waitFor();
    assert.equal(await fullSwitch.isChecked(), false);
    assert.equal(await review(page).getByRole("status").innerText(), "gpt-custom-9 not offered for Cheap review");
    host.previousDoc = saved;
    host.revision = revisionOf(++host.counter);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await review(page).getByRole("button", { name: "Undo" }).waitFor();
    assert.equal(await review(page).getByRole("status").innerText(), "Review models changed elsewhere");
    assert.equal(await fullSwitch.isChecked(), false);
    await showList(page, "Cheap review");
    await changeAndSaved(page, () => cheap.getByRole("switch", { name: `Cheap review row ${saved.cheap.length} on` }).click());
    assert.deepEqual([host.doc?.full.at(-1)?.on, host.doc?.cheap.at(-1)?.on], [false, false]);
  } finally { await close(); }
});


void test("Gateway switches skip a saved model the host says is unavailable", async () => {
  const host = newHost();
  const gatewayRows = defaults.full.filter(({ provider }) => provider === "gateway");
  const gone = gatewayRows.find(({ model }) => model === "ember-1");
  assert.ok(gone);
  host.gateway = new Set(gatewayRows.filter((row) => row !== gone).map(({ model }) => model));
  host.doc = { ...defaults, cheap: [...defaults.cheap, gone] };
  host.revision = revisionOf(++host.counter);
  const { page, close } = await openHostPage(host);
  try {
    await showList(page, "Cheap review");
    const cheap = list(page, "Cheap review");
    await cheap.getByRole("combobox", { name: "Cheap review row 2 provider" }).selectOption("gateway");
    assert.equal(await cheap.getByRole("combobox", { name: "Cheap review row 2 model" }).inputValue(), "glm-5.4");
    await review(page).getByRole("status").filter({ hasText: "Saved" }).waitFor();
    assert.equal(host.doc?.cheap[1]?.model, "glm-5.4");
  } finally { await close(); }
});
