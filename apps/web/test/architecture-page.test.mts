import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { chromium, type Browser, type Page } from "playwright";
import { CAIRN_SOURCE_REPOSITORY, GITHUB_WEB_ORIGIN } from "@cairn/contract/config-values";

import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import { listed } from "./support/architecture-repositories-page.mts";
import {
  askSentinel, atSearch, capture, fitMarks, type Host, layoutSelect, levelCrumbs, mount, NO_COPY, node, OLD, openPrograms, panel, search, SENTINEL, serveHost, settled, WINDOW,
} from "./support/architecture-page.mts";

let browser: Browser;

before(async () => {
  browser = await chromium.launch({ headless: true });
}, { timeout: WEB_TEST_HANG_CEILING_MS });

after(async () => {
  await browser.close();
});

void test("the page opens Cairn and then the sidecar, selects a part, and restores the view after a reload", async () => {
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  try {
    await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    await serveHost(page, { rows: [listed(CAIRN_SOURCE_REPOSITORY, { state: "onboarded" }, { state: "accepted" }, null)], maps: { [CAIRN_SOURCE_REPOSITORY]: NO_COPY } });
    await page.goto(`${sharedWebTestServerUrl()}/architecture?repo=${encodeURIComponent(CAIRN_SOURCE_REPOSITORY)}`, { waitUntil: "load" });
    await mount(page);
    const details = page.getByRole("complementary", { name: "Details" });
    await node(page, "cairn").waitFor();
    assert.equal(await details.getByRole("heading", { level: 2 }).textContent(), "Harborwall");
    await capture(page, "system-level");

    await node(page, "cairn").click();
    await details.getByRole("button", { name: "View Harborwall parts" }).click();
    await node(page, "sidecar").waitFor();
    assert.deepEqual(search(page), { repo: CAIRN_SOURCE_REPOSITORY, level: "cairn" });
    await node(page, "sidecar").click();
    await details.getByRole("button", { name: "View Sidecar parts" }).click();
    await node(page, "sidecar-web-server").waitFor();
    assert.deepEqual(search(page), { repo: CAIRN_SOURCE_REPOSITORY, level: "sidecar" });
    assert.equal(await details.getByRole("heading", { level: 2 }).textContent(), "Sidecar");
    await capture(page, "sidecar-parts");

    await node(page, "sidecar-web-server").click();
    await page.waitForURL((url) => url.searchParams.get("box") === "sidecar-web-server");
    await details.getByRole("heading", { level: 2, name: "Web server" }).waitFor();
    for (const text of ["503 if unready or Access lacks an operator email", "WebAuthn verifies new browser sign-ins on single-computer local installs",
      "The operator authorizes starts", "App routes on the main port need dedicated Access and a scoped bearer key.",
      "The optional app-only HTTPS port needs only the scoped key."]) {
      assert.ok((await details.textContent())?.includes(text), text);
    }
    const codeLinks = await details.getByRole("region", { name: "Code" }).getByRole("link").evaluateAll(links => links.map(link => link.getAttribute("href")));
    assert.ok(codeLinks.some(href => href?.includes("/packages/sidecar/src/app-surface/app-listener.ts")));
    await details.getByRole("tab", { name: "Connections" }).click();
    const outLinks = await details.getByRole("region", { name: "Out" }).getByRole("link").evaluateAll((links) => links.map((link) => link.getAttribute("href")));
    const onMain = (path: string) => `${GITHUB_WEB_ORIGIN}/${CAIRN_SOURCE_REPOSITORY}/blob/main/${path}`;
    const inLinks = await details.getByRole("region", { name: "In" }).getByRole("link").evaluateAll((links) => links.map((link) => link.getAttribute("href")));
    assert.ok(inLinks.includes(onMain("apps/web/src/features/transport/localSignInPersonCheck.ts")));
    assert.deepEqual(outLinks, [onMain("packages/sidecar/src/auth.ts"), onMain("packages/sidecar/src/sidecar.ts"), onMain("packages/sidecar/src/host-move.ts"),
      onMain("packages/sidecar/src/sent-image-route.ts"), onMain("packages/sidecar/src/architecture-onboarding.ts"), onMain("packages/sidecar/src/proven-build.ts"), onMain("packages/sidecar/src/github-app.ts"), onMain("packages/sidecar/src/workflow-press.ts"), onMain("packages/sidecar/src/github-app.ts"), onMain("packages/sidecar/src/architecture-map-source.ts"),
      onMain("packages/sidecar/src/agent-config-head.ts"), onMain("packages/sidecar/src/review-model-settings-routes.ts")]);
    await capture(page, "part-details");

    await page.reload({ waitUntil: "load" });
    await mount(page);
    await node(page, "sidecar-web-server").waitFor();
    assert.deepEqual(search(page), { repo: CAIRN_SOURCE_REPOSITORY, level: "sidecar", box: "sidecar-web-server" });
    assert.equal(await details.getByRole("heading", { level: 2 }).textContent(), "Web server");
    assert.equal(await page.getByRole("navigation", { name: "Levels" }).locator('[aria-current="page"]').textContent(), "Sidecar");
  } finally {
    await context.close();
  }
});


void test("the layout select saves a repository's choice, and a save that fails puts the old one back and says so", async () => {
  const context = await browser.newContext({ viewport: WINDOW });
  const page = await context.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  try {
    await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    const host: Host = { rows: [listed(CAIRN_SOURCE_REPOSITORY, { state: "onboarded" }, { state: "accepted" }, null)], maps: { [CAIRN_SOURCE_REPOSITORY]: NO_COPY }, layouts: {} };
    await serveHost(page, host);
    const open = async () => {
      await mount(page);
      await node(page, "cairn").waitFor();
    };
    await page.goto(`${sharedWebTestServerUrl()}/architecture?box=cairn`, { waitUntil: "load" });
    await open();
    const saved = page.waitForResponse((response) => response.request().method() === "POST");
    await layoutSelect(page).selectOption("force");
    await saved;
    assert.deepEqual(host.layouts, { [CAIRN_SOURCE_REPOSITORY]: "force" });
    assert.deepEqual(search(page), { box: "cairn" });
    await page.reload({ waitUntil: "load" });
    await open();
    assert.equal(await layoutSelect(page).inputValue(), "force");
    host.refusesSaves = true;
    await layoutSelect(page).selectOption("layered");
    await page.getByRole("status").filter({ hasText: "Layout not saved" }).waitFor();
    assert.equal(await layoutSelect(page).inputValue(), "force");
    await capture(page, "layout-not-saved");
  } finally {
    await context.close();
  }
});

void test("the Architecture URL asks for a larger screen below 640 pixels", async () => {
  const page = await browser.newPage({ viewport: { width: 639, height: 900 } });
  try {
    await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    const asked = await serveHost(page, { rows: [], maps: {} });
    await page.goto(`${sharedWebTestServerUrl()}/architecture?repo=${encodeURIComponent(OLD)}`, { waitUntil: "load" });
    await mount(page);
    await page.getByText("Open this page on a larger screen.").waitFor({ timeout: WEB_TEST_HANG_CEILING_MS });
    assert.equal(await page.getByRole("main").textContent(), "Open this page on a larger screen.");
    await askSentinel(page);
    assert.deepEqual(asked, [SENTINEL]);
  } finally {
    await page.context().close();
  }
});

// The page draws the selected card's mark with a style rule, so the computed border is what shows it.
const borderOf = (page: Page, id: string) => node(page, id).locator(".diagram-card").evaluate((card) => getComputedStyle(card).borderTopColor);

/** The contrast of a card's selection ring against the canvas, with every opacity on the element that draws it applied. */
const ringContrast = (page: Page, id: string) => node(page, id).evaluate((card) => {
  const context = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  if (context === null) throw new Error("no 2d context");
  const rgb = (color: string) => {
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = color;
    context.fillRect(0, 0, 1, 1);
    return Array.from(context.getImageData(0, 0, 1, 1).data.slice(0, 3));
  };
  const luminance = (channels: readonly number[]) => channels
    .map((channel) => (channel / 255 <= 0.04045 ? channel / 255 / 12.92 : ((channel / 255 + 0.055) / 1.055) ** 2.4))
    .reduce((sum, channel, index) => sum + channel * ([0.2126, 0.7152, 0.0722][index] ?? 0), 0);
  const ring = [card, card.querySelector(".diagram-card")].find((element) => element !== null && getComputedStyle(element).boxShadow !== "none");
  if (ring === undefined || ring === null) return 0;
  const color = /^(.*?\))/u.exec(getComputedStyle(ring).boxShadow)?.[1] ?? "";
  let opacity = 1;
  for (let element: Element | null = ring; element !== null; element = element.parentElement) opacity *= Number(getComputedStyle(element).opacity);
  const pane = card.closest(".diagram");
  if (pane === null) throw new Error("no diagram");
  const behind = rgb(getComputedStyle(pane).getPropertyValue("--xy-background-color").trim());
  const seen = rgb(color).map((channel, index) => channel * opacity + (behind[index] ?? 0) * (1 - opacity));
  const [light = 0, dark = 0] = [luminance(seen), luminance(behind)].sort((first, second) => second - first);
  return (light + 0.05) / (dark + 0.05);
});

void test("choosing a box with parts selects and marks it without opening it or fitting any diagram again", async () => {
  const context = await browser.newContext({ viewport: WINDOW });
  const page = await context.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  try {
    await openPrograms(page);
    const marks = await fitMarks(page);
    const plain = await borderOf(page, "sidecar");
    await node(page, "sidecar").click();
    await atSearch(page, { level: "cairn", box: "sidecar" });
    await panel(page).getByRole("heading", { level: 2, name: "Sidecar" }).waitFor();
    assert.notEqual(await borderOf(page, "sidecar"), plain);
    await node(page, "connector").focus();
    await page.keyboard.press("Enter");
    await atSearch(page, { level: "cairn", box: "connector" });
    await panel(page).getByRole("heading", { level: 2, name: "Connector" }).waitFor();
    await settled(page);
    assert.equal(await borderOf(page, "sidecar"), plain);
    assert.deepEqual(await fitMarks(page), marks);
    await capture(page, "selected-connector");
    const describedBy = await node(page, "connector").getAttribute("aria-describedby") ?? "";
    assert.equal(await page.locator(`[id="${describedBy}"]`).first().textContent(), "Enter chooses the card. Escape returns to the diagram.");
    // The operator only stands in on this level, so its card is muted.
    await node(page, "operator").click();
    await atSearch(page, { level: "cairn", box: "operator" });
    await panel(page).getByRole("heading", { level: 2, name: "Operator" }).waitFor();
    await page.emulateMedia({ colorScheme: "light" });
    const light = await ringContrast(page, "operator");
    assert.ok(light >= 3, `the light ring on a muted card is ${light.toFixed(2)} to 1`);
    await capture(page, "selected-stand-in-light");
    await page.emulateMedia({ colorScheme: "dark" });
    const dark = await ringContrast(page, "operator");
    assert.ok(dark >= 3, `the dark ring on a muted card is ${dark.toFixed(2)} to 1`);
    await capture(page, "selected-stand-in-dark");
  } finally {
    await context.close();
  }
});

/** Presses the sidecar card's parts button, waits for its level, goes back, and returns where the page was each time. */
async function openSidecarFromCard(press: (page: Page, button: ReturnType<Page["getByRole"]>) => Promise<void>) {
  const context = await browser.newContext({ viewport: WINDOW });
  const page = await context.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  try {
    await openPrograms(page);
    await press(page, node(page, "sidecar").getByRole("button", { name: "View Sidecar parts" }));
    await node(page, "sidecar-web-server").waitFor();
    await atSearch(page, { level: "sidecar" });
    const opened = search(page);
    await page.goBack();
    await atSearch(page, { level: "cairn", box: "sidecar" });
    return { opened, back: search(page) };
  } finally {
    await context.close();
  }
}

const SIDECAR_THERE_AND_BACK = { opened: { level: "sidecar" }, back: { level: "cairn", box: "sidecar" } };

void test("the card's parts button opens the level on click, and Back returns with that box selected", async () => {
  assert.deepEqual(await openSidecarFromCard((_page, button) => button.click()), SIDECAR_THERE_AND_BACK);
});

void test("the card's parts button opens the level on Enter, and Back returns with that box selected", async () => {
  const pressEnter = async (page: Page, button: ReturnType<Page["getByRole"]>) => {
    await button.focus();
    await page.keyboard.press("Enter");
  };
  assert.deepEqual(await openSidecarFromCard(pressEnter), SIDECAR_THERE_AND_BACK);
});

void test("switching tabs keeps the summary where it is, and Details is shown first", async () => {
  const context = await browser.newContext({ viewport: WINDOW });
  const page = await context.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  try {
    await openPrograms(page, "/architecture?level=cairn&box=sidecar");
    const details = panel(page);
    const summary = async () => ({
      heading: await details.getByRole("heading", { level: 2 }).boundingBox(),
      action: await details.getByRole("button", { name: "View Sidecar parts" }).boundingBox(),
    });
    const before = await summary();
    await details.getByRole("tablist", { name: "Box information" }).waitFor();
    assert.equal(await details.getByRole("tab", { selected: true }).textContent(), "Details");
    await details.getByRole("region", { name: "Code" }).waitFor();
    assert.equal(await details.getByRole("region", { name: "Out" }).count(), 0);
    await capture(page, "sidecar-selected-details");
    await details.getByRole("tab", { name: "Connections" }).click();
    await details.getByRole("region", { name: "Out" }).waitFor();
    await details.getByRole("region", { name: "In" }).waitFor();
    assert.equal(await details.getByRole("region", { name: "Code" }).count(), 0);
    assert.deepEqual(await summary(), before);
    await capture(page, "sidecar-selected-connections");
  } finally {
    await context.close();
  }
});

void test("the breadcrumb returns to the originating level with the box selected", async () => {
  const context = await browser.newContext({ viewport: WINDOW });
  const page = await context.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  try {
    await openPrograms(page, "/architecture?level=cairn&box=sidecar");
    await panel(page).getByRole("button", { name: "View Sidecar parts" }).click();
    await node(page, "sidecar-web-server").waitFor();
    await capture(page, "sidecar-parts-level");
    await levelCrumbs(page).getByRole("button", { name: "Harborwall" }).click();
    await atSearch(page, { level: "cairn", box: "sidecar" });
    await panel(page).getByRole("heading", { level: 2, name: "Sidecar" }).waitFor();
    assert.deepEqual(search(page), { level: "cairn", box: "sidecar" });
    await settled(page);
    await capture(page, "back-on-programs");
  } finally {
    await context.close();
  }
});

void test("a program opened as a stand-in keeps its own crumbs, and Back returns to the level it was opened from", async () => {
  const context = await browser.newContext({ viewport: WINDOW });
  const page = await context.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  try {
    await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    await page.goto(`${sharedWebTestServerUrl()}/architecture?level=sidecar`, { waitUntil: "load" });
    await mount(page);
    await node(page, "connector").getByRole("button", { name: "View Connector parts" }).click();
    await atSearch(page, { level: "connector" });
    await levelCrumbs(page).locator('[aria-current="page"]').filter({ hasText: "Connector" }).waitFor();
    assert.deepEqual(await levelCrumbs(page).getByRole("button").allTextContents(), ["System", "Harborwall"]);
    await page.goBack();
    await atSearch(page, { level: "sidecar", box: "connector" });
    await panel(page).getByRole("heading", { level: 2, name: "Connector" }).waitFor();
  } finally {
    await context.close();
  }
});
