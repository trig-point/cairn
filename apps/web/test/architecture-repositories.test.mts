import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { chromium, type Browser, type Locator, type Page } from "playwright";
import { ONBOARDING_ANSWER_WAIT_MS, REPOSITORY_LAYOUT_PATH, REPOSITORY_LIST_PATH, REPOSITORY_MAP_PATH, REPOSITORY_ONBOARDING_PATH, REPOSITORY_ONBOARDING_RELEASE_PATH, SPAWN_ACTION_CAPABILITIES, type RepositoryMapResponse, type RepositoryRow } from "@cairn/contract";
import { CAIRN_SOURCE_REPOSITORY, GITHUB_WEB_ORIGIN } from "@cairn/contract/config-values";

import type { MachineFeed } from "../src/shared/fleet/model.ts";
import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import {
  askSentinel, atSearch, capture, changeFeeds, type Host, layoutSelect, levelCrumbs, mount, NO_COPY, node, OLD, panel, search, SENTINEL, serveHost, settled, WINDOW,
} from "./support/architecture-page.mts";
import { CONFIRM_AFTER_MS } from "../src/features/spawn/bypass.ts";
import { BUNDLED_MAP_WAIT_MS, REFRESH_RECHECK_MS } from "../src/features/architecture/repositoryQueries.ts";

let browser: Browser;

before(async () => {
  browser = await chromium.launch({ headless: true });
}, { timeout: WEB_TEST_HANG_CEILING_MS });

after(async () => {
  await browser.close();
});

const COMMIT = "a1".repeat(20);

const storedPointers = [{ path: "src dir/a#b.ts", symbol: "start(" }];
const storedBox = (id: string, kind: "system" | "program", parent: string | null, name: string) =>
  ({ id, kind, name, technology: "TypeScript", description: "A stored box.", details: "A stored box.", parent, pointers: storedPointers });
const STORED: NonNullable<RepositoryMapResponse["model"]> = {
  boxes: [storedBox("widget", "system", null, "Widget"), storedBox("server", "program", "widget", "Server")],
  connections: [],
  levels: [{ level: null, groups: [{ name: "All", boxes: ["widget"] }] }, { level: "widget", groups: [{ name: "All", boxes: ["server"] }] }],
};
const DRAWABLE: RepositoryMapResponse = { model: STORED, commit: COMMIT, refreshing: false, layout: "layered" };

const listed = (repository: string, onboarding: RepositoryRow["onboarding"], map: RepositoryRow["map"], lastReadAt: string | null): RepositoryRow =>
  ({ repository, onboarding, map, lastReadAt, lastSeenAt: "2026-03-04T20:30:00Z" });
const PULL_REQUEST = `${GITHUB_WEB_ORIGIN}/octo/new-tool/pull/12`;
const ROWS: RepositoryRow[] = [
  listed(CAIRN_SOURCE_REPOSITORY, { state: "onboarded" }, { state: "accepted" }, null),
  listed("octo/broken", { state: "not-onboarded" }, { state: "invalid", reason: "box \"a\" has no name" }, null),
  listed("octo/empty", { state: "not-onboarded" }, { state: "no-map" }, null),
  listed("octo/new-tool", { state: "onboarding", step: "Drafting the map", pullRequest: PULL_REQUEST }, { state: "unread" }, null),
  { ...listed(OLD, { state: "onboarded" }, { state: "could-not-check", reason: "rate limited" }, "2026-01-02T03:04:00Z"), outdatedLinks: 3 },
  listed("octo/quiet", { state: "unread" }, { state: "could-not-check", reason: "rate limited" }, null),
];

const mapAsk = (repository: string) => `${REPOSITORY_MAP_PATH} ${repository}`;

async function onHost(host: Host, path: string, check: (page: Page, asked: string[]) => Promise<void>, clock = false, feeds: MachineFeed[] = [], hasTouch = false): Promise<void> {
  const context = await browser.newContext({ viewport: WINDOW, hasTouch });
  const page = await context.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  try {
    if (clock) {
      await page.clock.install({ time: CLOCK_START });
      // Real time passes until the pause lands, so the margin is the longest a case may take.
      await page.clock.pauseAt(CLOCK_START + WEB_TEST_HANG_CEILING_MS);
    }
    await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    const asked = await serveHost(page, host);
    await page.goto(`${sharedWebTestServerUrl()}${path}`, { waitUntil: "load" });
    await mount(page, feeds);
    await check(page, asked);
  } finally {
    await context.close();
  }
}

const CLOCK_START = Date.parse("2026-03-05T12:00:00Z");

/** Moves a stopped clock in small steps until the page shows what is waited for; drawing and query updates need timers. */
async function stepUntil(page: Page, shown: Locator): Promise<void> {
  while (!(await shown.first().isVisible())) await page.clock.runFor(10);
}

const repositoryRow = (page: Page, repository: string) => page.locator(`tr[data-repository="${repository}"]`);
const openMap = (page: Page, repository: string) => page.getByRole("link", { name: `Open map of ${repository}` }).click();
const listedNames = (page: Page) => page.locator("tr[data-repository]").evaluateAll((rows) => rows.map((row) => row.getAttribute("data-repository")));

void test("the address with nothing in it lists every repository in the host's order with its status and times", async () => {
  await onHost({ rows: ROWS, maps: {} }, "/architecture", async (page, asked) => {
    await repositoryRow(page, OLD).waitFor();
    assert.deepEqual(await listedNames(page), ROWS.map((entry) => entry.repository));
    const text = async (repository: string) => await repositoryRow(page, repository).innerText();
    assert.match(await text(OLD), /octo\s+old-tool\s+Last used Mar 4, 3:30 PM ET[\s\S]*Onboarded[\s\S]*Read Jan 1, 10:04 PM ET[\s\S]*Could not check the map/u);
    assert.match(await text("octo/new-tool"), /Onboarding\s+Drafting the map #12/u);
    assert.doesNotMatch(await text("octo/new-tool"), /Never read|Updated|Read [A-Z]/u);
    assert.equal(await repositoryRow(page, "octo/new-tool").getByRole("link", { name: "#12" }).getAttribute("href"), PULL_REQUEST);
    assert.match(await text("octo/empty"), /Not onboarded/u);
    assert.match(await text("octo/quiet"), /Not read yet[\s\S]*Could not check the map/u);
    assert.match(await text(OLD), /3 links out of date/u);
    assert.doesNotMatch(await text("octo/empty"), /out of date/u);
    await capture(page, "repository-list-links");
    await repositoryRow(page, "octo/broken").getByText("Map invalid").click();
    await repositoryRow(page, "octo/broken").getByText('box "a" has no name').waitFor();
    await page.getByText("Not listed: older work outside Tracked Work, starts without a checked repository.").waitFor();
    const filters = page.getByRole("group", { name: "Status" }).getByRole("button");
    assert.deepEqual(await filters.allInnerTexts(), ["All 6", "Onboarded 2", "Onboarding 1", "Not onboarded 2"]);
    await filters.filter({ hasText: "Not onboarded" }).click();
    assert.deepEqual(await listedNames(page), ["octo/broken", "octo/empty"]);
    await capture(page, "repository-list");
    assert.deepEqual(asked, [REPOSITORY_LIST_PATH]);
  });
});

void test("a repository from before opens its stored copy with the time it was read and links its files at that commit", async () => {
  await onHost({ rows: ROWS, maps: { [OLD]: DRAWABLE } }, "/architecture", async (page, asked) => {
    await openMap(page, OLD);
    await node(page, "widget").waitFor();
    assert.deepEqual(search(page), { repo: OLD });
    await page.getByText("Read Jan 1, 10:04 PM ET. Latest check failed", { exact: true }).waitFor();
    const code = panel(page).getByRole("region", { name: "Code" }).getByRole("link");
    assert.equal(await code.getAttribute("href"), `${GITHUB_WEB_ORIGIN}/${OLD}/blob/${COMMIT}/src%20dir/a%23b.ts`);
    await askSentinel(page);
    assert.deepEqual(asked, [REPOSITORY_LIST_PATH, mapAsk(OLD), REPOSITORY_LIST_PATH, SENTINEL]);
  });
});

void test("a refresh, back and forward restore the chosen repository and level, and another repository starts at its system level", async () => {
  await onHost({ rows: ROWS, maps: { [OLD]: DRAWABLE, "octo/new-tool": DRAWABLE } }, "/architecture", async (page) => {
    await openMap(page, OLD);
    await node(page, "widget").getByRole("button", { name: "View Widget parts" }).click();
    await atSearch(page, { repo: OLD, level: "widget" });
    await levelCrumbs(page).getByRole("button", { name: "System" }).click();
    await atSearch(page, { repo: OLD, box: "widget" });
    await panel(page).getByRole("button", { name: "View Widget parts" }).click();
    await node(page, "server").click();
    await atSearch(page, { repo: OLD, level: "widget", box: "server" });
    await page.reload({ waitUntil: "load" });
    await mount(page);
    await panel(page).getByRole("heading", { level: 2, name: "Server" }).waitFor();
    assert.deepEqual(search(page), { repo: OLD, level: "widget", box: "server" });
    await page.getByRole("link", { name: "Repositories" }).click();
    await openMap(page, "octo/new-tool");
    await node(page, "widget").waitFor();
    assert.deepEqual(search(page), { repo: "octo/new-tool" });
    const reread = page.waitForRequest((request) => new URL(request.url()).pathname === REPOSITORY_LIST_PATH);
    await page.goBack();
    await reread;
    await repositoryRow(page, OLD).waitFor();
    await page.goBack();
    await panel(page).getByRole("heading", { level: 2, name: "Server" }).waitFor();
    assert.deepEqual(search(page), { repo: OLD, level: "widget", box: "server" });
    await page.goForward();
    await repositoryRow(page, OLD).waitFor();
  });
});

void test("a repository with no map to draw says why in one line and draws nothing", async () => {
  const cases = [
    { repository: "octo/broken", line: "This map has a fault.", reason: 'box "a" has no name' },
    { repository: "octo/empty", line: "This repository has no map.", reason: undefined },
    { repository: "octo/quiet", line: "GitHub could not be read.", reason: "rate limited" },
    { repository: "octo/new-tool", line: "The map is not read yet.", reason: undefined },
  ];
  await onHost({ rows: ROWS, maps: Object.fromEntries(cases.map((entry) => [entry.repository, NO_COPY])) }, "/architecture", async (page) => {
    for (const { repository, line, reason } of cases) {
      await openMap(page, repository);
      await page.getByRole("main").getByText(line, { exact: true }).waitFor();
      assert.equal(await page.locator(".react-flow__node").count(), 0, repository);
      if (reason !== undefined) {
        await page.locator("details > summary").click();
        await page.getByRole("main").getByText(reason).waitFor();
        await capture(page, repository === "octo/broken" ? "invalid-map" : "read-failed");
      } else {
        assert.equal(await page.locator("details").count(), 0, repository);
      }
      await page.getByRole("link", { name: "Repositories" }).click();
    }
  });
});

void test("a map still being read is asked for until it is drawn, and not after", async () => {
  const reading: RepositoryMapResponse = { ...NO_COPY, refreshing: true };
  await onHost({ rows: ROWS, maps: { "octo/new-tool": [reading, reading, reading, DRAWABLE] } }, "/architecture?repo=octo/new-tool", async (page, asked) => {
    const maps = () => asked.filter((entry) => entry === mapAsk("octo/new-tool")).length;
    await stepUntil(page, page.getByText("Reading the map."));
    for (const ask of [2, 3, 4]) {
      const next = page.waitForResponse((response) => response.url().includes(REPOSITORY_MAP_PATH));
      await page.clock.runFor(REFRESH_RECHECK_MS);
      await next;
      assert.equal(maps(), ask);
    }
    await stepUntil(page, node(page, "widget"));
    await page.clock.runFor(REFRESH_RECHECK_MS * 3);
    await askSentinel(page);
    assert.equal(maps(), 4);
  }, true);
});

void test("a repeat that fails ends the asking and says the map is unavailable", async () => {
  const reading: RepositoryMapResponse = { ...NO_COPY, refreshing: true };
  await onHost({ rows: ROWS, maps: { "octo/new-tool": reading } }, "/architecture?repo=octo/new-tool", async (page) => {
    await stepUntil(page, page.getByText("Reading the map."));
    let repeats = 0;
    await page.route("**/api/architecture/map?*", (route) => {
      repeats += 1;
      return route.abort();
    });
    const failed = page.waitForEvent("requestfailed");
    await page.clock.runFor(REFRESH_RECHECK_MS);
    await failed;
    await stepUntil(page, page.getByText("Map unavailable.", { exact: true }));
    await page.clock.runFor(REFRESH_RECHECK_MS * 3);
    await askSentinel(page);
    assert.equal(repeats, 1);
  }, true);
});

void test("a repeat that fails keeps the drawn map and says the latest check failed", async () => {
  const rows = [listed("octo/fresh", { state: "onboarded" }, { state: "accepted" }, "2026-01-02T03:04:00Z")];
  await onHost({ rows, maps: { "octo/fresh": { ...DRAWABLE, refreshing: true } } }, "/architecture?repo=octo/fresh", async (page) => {
    await stepUntil(page, node(page, "widget"));
    await page.route("**/api/architecture/map?*", (route) => route.abort());
    const failed = page.waitForEvent("requestfailed");
    await page.clock.runFor(REFRESH_RECHECK_MS);
    await failed;
    await stepUntil(page, page.getByText("Read Jan 1, 10:04 PM ET. Latest check failed", { exact: true }));
    assert.equal(await node(page, "widget").count(), 1);
  }, true);
});

void test("a map with an outdated link says so at that link", async () => {
  const good = { path: "src/good.ts", symbol: "stop(" };
  const model = { ...STORED, boxes: STORED.boxes.map((box) => ({ ...box, pointers: [...box.pointers, good] })) };
  await onHost({ rows: ROWS, maps: { [OLD]: { ...DRAWABLE, model, commit: COMMIT, outdated: storedPointers } } }, `/architecture?repo=${encodeURIComponent(OLD)}`, async (page) => {
    const code = panel(page).getByRole("region", { name: "Code" });
    await code.getByText("Link out of date", { exact: true }).waitFor();
    const items = code.getByRole("listitem");
    assert.deepEqual(await items.allInnerTexts().then((texts) => texts.map((text) => text.includes("Link out of date"))), [true, false]);
    assert.equal(await items.first().getByRole("link").getAttribute("href"), `${GITHUB_WEB_ORIGIN}/${OLD}/blob/${COMMIT}/src%20dir/a%23b.ts`);
    await node(page, "widget").waitFor();
    await capture(page, "outdated-link");
  });
});

void test("an address under a repository's old name shows the map of the present one", async () => {
  await onHost({ rows: ROWS, maps: { "octo/before": { ...DRAWABLE, model: STORED, commit: COMMIT, repository: OLD }, [OLD]: DRAWABLE } }, "/architecture?repo=octo/before&level=widget", async (page) => {
    await atSearch(page, { repo: OLD, level: "widget" });
    await node(page, "server").waitFor();
    assert.equal(await page.getByText("Repository not listed.").count(), 0);
  });
});

void test("Cairn is listed and draws its bundled map when the host's list cannot be read", async () => {
  const reading: RepositoryMapResponse = { ...DRAWABLE, refreshing: true };
  await onHost({ rows: undefined, maps: { [OLD]: reading } }, `/architecture?repo=${encodeURIComponent(OLD)}`, async (page, asked) => {
    await stepUntil(page, node(page, "widget"));
    // A map that is taken down and drawn again would lose this mark.
    await page.locator("[data-architecture-map]").evaluate((drawn) => drawn.setAttribute("data-first-drawing", ""));
    // The recheck may already have run, so this waits for what was asked. The third list read follows the second map reply.
    while (asked.filter((entry) => entry === REPOSITORY_LIST_PATH).length < 3) await page.clock.runFor(10);
    await askSentinel(page);
    await page.clock.runFor(100);
    assert.equal(await page.locator("[data-first-drawing]").count(), 1);
    assert.equal(asked.filter((entry) => entry === mapAsk(OLD)).length, 2);
    await page.getByRole("link", { name: "Repositories" }).click();
    await stepUntil(page, page.getByText("Repository list unavailable."));
    assert.deepEqual(await listedNames(page), [CAIRN_SOURCE_REPOSITORY]);
    await openMap(page, CAIRN_SOURCE_REPOSITORY);
    await stepUntil(page, node(page, "cairn"));
    assert.deepEqual(search(page), { repo: CAIRN_SOURCE_REPOSITORY });
  }, true);
});

const NEVER_READ = listed("octo/fresh", { state: "unread" }, { state: "unread" }, null);

async function listAskedWhileUnderWay(first: Pick<Host, "rows" | "refreshing">, trigger: (page: Page) => Promise<unknown>): Promise<void> {
  const host: Host = { ...first, maps: {} };
  await onHost(host, "/architecture", async (page, asked) => {
    const asks = () => asked.filter((entry) => entry === REPOSITORY_LIST_PATH).length;
    await stepUntil(page, repositoryRow(page, "octo/fresh"));
    for (const ask of [2, 3]) {
      if (ask === 3) Object.assign(host, { refreshing: false, rows: [{ ...NEVER_READ, onboarding: { state: "not-onboarded" }, closedPullRequest: PULL_REQUEST }] });
      const next = page.waitForResponse((response) => response.url().includes(REPOSITORY_LIST_PATH));
      await trigger(page);
      await next;
      assert.equal(asks(), ask);
      // Let the page take the reply first: a new request is not sent while one is running.
      await page.clock.runFor(100);
    }
    await stepUntil(page, repositoryRow(page, "octo/fresh").getByText("Closed without merging"));
    assert.equal(await repositoryRow(page, "octo/fresh").getByRole("link", { name: "#12" }).getAttribute("href"), PULL_REQUEST);
    await page.clock.runFor(REFRESH_RECHECK_MS * 3);
    await askSentinel(page);
    assert.equal(asks(), 3);
  }, true);
}

void test("a list is asked for again while its lookup runs or a repository is onboarding, and not after", async () => {
  const wait = (page: Page) => page.clock.runFor(REFRESH_RECHECK_MS);
  await listAskedWhileUnderWay({ rows: [NEVER_READ], refreshing: true }, wait);
  await listAskedWhileUnderWay({ rows: [{ ...NEVER_READ, onboarding: { state: "onboarding", step: "Drafting map" } }] }, wait);
});

void test("a list with something under way is asked for again on window focus", () =>
  listAskedWhileUnderWay({ rows: [NEVER_READ], refreshing: true }, (page) => page.evaluate(() => window.dispatchEvent(new Event("focus")))));

const EMPTY = "octo/empty";
const FOLDER = "/work/empty";
const emptyRow = (change: Partial<RepositoryRow>): RepositoryRow => ({ ...listed(EMPTY, { state: "not-onboarded" }, { state: "no-map" }, null), ...change });
const machineFeed = (machine: string, change: Partial<MachineFeed> = {}): MachineFeed => ({
  machine, feed: "live", since: null, bypass: "allowed", actionCapabilities: [...SPAWN_ACTION_CAPABILITIES, "directory.list"],
  agentCliPresence: { claude: "present", codex: "present" }, ...change,
});
const FEEDS = [machineFeed("alpha"), machineFeed("strict", { bypass: "not-allowed" }), machineFeed("away", { feed: "unreachable" })];

const dialog = (page: Page) => page.getByRole("dialog", { name: "Onboard" });
const bypassBox = (page: Page) => dialog(page).getByRole("checkbox", { name: "Bypass permissions" });

async function fillOnboard(page: Page, machine: string): Promise<void> {
  await repositoryRow(page, EMPTY).getByRole("button", { name: `Onboard ${EMPTY}` }).click();
  await dialog(page).getByRole("combobox", { name: "machine" }).selectOption(machine);
  await dialog(page).getByLabel("working directory").fill(FOLDER);
}

const startButton = (page: Page) => dialog(page).getByRole("button", { name: "Start lane" });
const confirmButton = (page: Page) => dialog(page).getByRole("button", { name: "Start in bypass" });

/** The question goes with the press that answers it; one that comes too early leaves it. */
async function confirmStart(page: Page, press = () => confirmButton(page).click()): Promise<void> {
  do await press(); while (await confirmButton(page).isVisible());
}

async function startInBypass(page: Page): Promise<void> {
  await startButton(page).click();
  await confirmStart(page);
}

/** Holds the page's requests to a path until the returned function is called. */
async function holdAnswers(page: Page, path: string): Promise<() => void> {
  let answer = () => {};
  const held = new Promise<void>((resolve) => { answer = resolve; });
  await page.route(`**${path}`, async (route) => {
    await held;
    await route.fallback();
  });
  return answer;
}

void test("Onboard starts one lane, and the row follows it to its pull request and stays so after a reload", async () => {
  const sent: unknown[] = [];
  const host: Host = {
    rows: [emptyRow({})], maps: {},
    onboarding: (path, body) => {
      sent.push([path, body]);
      host.rows = [emptyRow({ onboarding: { state: "onboarding", step: "Starting lane" } })];
      return { status: 202, json: { started: true } };
    },
  };
  await onHost(host, "/architecture", async (page) => {
    await fillOnboard(page, "alpha");
    await dialog(page).getByText(`A checkout of ${EMPTY} on this machine`).waitFor();
    await dialog(page).getByRole("combobox", { name: "agent type" }).selectOption("codex");
    await dialog(page).getByLabel("effort (optional)").selectOption("high");
    await capture(page, "onboard-dialog");
    await startInBypass(page);
    await dialog(page).waitFor({ state: "detached" });
    await repositoryRow(page, EMPTY).getByText("Starting lane").waitFor();
    assert.equal(await repositoryRow(page, EMPTY).getByRole("button", { name: `Onboard ${EMPTY}` }).count(), 0);
    host.rows = [emptyRow({ onboarding: { state: "onboarding", step: "Pull request open", pullRequest: PULL_REQUEST } })];
    const link = repositoryRow(page, EMPTY).getByRole("link", { name: "#12" });
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await link.waitFor();
    assert.equal(await repositoryRow(page, EMPTY).getByRole("button").count(), 0);
    await page.reload({ waitUntil: "load" });
    await mount(page, FEEDS);
    await link.waitFor();
    assert.deepEqual(sent, [[REPOSITORY_ONBOARDING_PATH, { repository: EMPTY, machine: "alpha", folder: FOLDER, kind: "codex", effort: "high", permissionMode: "bypass" }]]);
  }, false, FEEDS);
});

void test("a second Onboard while one runs is refused in the dialog, which keeps what was filled in", async () => {
  const host: Host = { rows: [emptyRow({})], maps: {}, onboarding: () => ({ status: 409, json: { code: "onboarding-started", error: "Onboarding already started" } }) };
  await onHost(host, "/architecture", async (page) => {
    await fillOnboard(page, "alpha");
    await dialog(page).getByLabel("model (optional)").fill("a-model");
    // The list learns of the other start while the dialog is open, so the row loses its Onboard button.
    host.rows = [emptyRow({ onboarding: { state: "onboarding", step: "Drafting map" } })];
    await startInBypass(page);
    await dialog(page).getByRole("alert").getByText("Onboarding already started", { exact: true }).waitFor();
    await repositoryRow(page, EMPTY).getByText("Drafting map").waitFor();
    await capture(page, "onboard-refused");
    assert.equal(await dialog(page).getByRole("combobox", { name: "machine" }).inputValue(), "alpha");
    assert.equal(await dialog(page).getByLabel("working directory").inputValue(), FOLDER);
    assert.equal(await dialog(page).getByLabel("model (optional)").inputValue(), "a-model");
  }, false, FEEDS);
});

void test("a start whose answer is lost says so, reads the list again and is not sent again", async () => {
  await onHost({ rows: [emptyRow({})], maps: {} }, "/architecture", async (page, asked) => {
    await fillOnboard(page, "alpha");
    // Installed only here: a stopped clock would block the actions in the dialog.
    await page.clock.install();
    await dialog(page).getByRole("button", { name: "Start lane" }).click();
    const reread = page.waitForResponse((response) => response.url().includes(REPOSITORY_LIST_PATH));
    await confirmStart(page);
    await dialog(page).getByText("No answer. The lane may have started.", { exact: true }).waitFor();
    await reread;
    await page.clock.runFor(REFRESH_RECHECK_MS * 3);
    await askSentinel(page);
    assert.deepEqual(asked, [REPOSITORY_LIST_PATH, REPOSITORY_ONBOARDING_PATH, REPOSITORY_LIST_PATH, SENTINEL]);
  }, false, FEEDS);
});

void test("Onboard is offered for a missing, invalid, failed or closed map only, and never for Cairn", async () => {
  const none = { state: "not-onboarded" } as const;
  const rows: RepositoryRow[] = [
    listed(CAIRN_SOURCE_REPOSITORY, none, { state: "no-map" }, null),
    listed("octo/none", none, { state: "no-map" }, null),
    listed("octo/invalid", none, { state: "invalid", reason: "no name" }, null),
    { ...listed("octo/failed", none, { state: "no-map" }, null), startFailure: { code: "start-failed", message: "The lane did not start" } },
    { ...listed("octo/closed", none, { state: "no-map" }, null), closedPullRequest: PULL_REQUEST },
    listed("octo/unread", { state: "unread" }, { state: "unread" }, null),
    listed("octo/running", { state: "onboarding", step: "Drafting map" }, { state: "no-map" }, null),
    listed("octo/done", { state: "onboarded" }, { state: "accepted" }, null),
  ];
  await onHost({ rows, maps: {} }, "/architecture", async (page) => {
    await repositoryRow(page, "octo/done").waitFor();
    const offered = await page.getByRole("button", { name: /^Onboard octo|^Onboard trig/u }).evaluateAll((buttons) => buttons.map((button) => button.closest("tr")?.dataset.repository));
    assert.deepEqual(offered, ["octo/none", "octo/invalid", "octo/failed", "octo/closed"]);
    await repositoryRow(page, "octo/failed").getByText("The lane did not start", { exact: true }).waitFor();
    await capture(page, "onboard-list");
  });
});

void test("Bypass starts on where the machine allows it, is confirmed once, and is not sent when it is off", async () => {
  const sent: unknown[] = [];
  const host: Host = { rows: [emptyRow({})], maps: {}, onboarding: (_path, body) => { sent.push(body); return { status: 503, json: { error: "Onboarding is not available" } }; } };
  await onHost(host, "/architecture", async (page) => {
    await fillOnboard(page, "strict");
    assert.deepEqual([await bypassBox(page).isChecked(), await bypassBox(page).isDisabled()], [false, true]);
    await dialog(page).getByText("(Not allowed on this machine)").waitFor();
    // isDisabled would follow the label to the select.
    assert.equal(await dialog(page).getByRole("option", { name: /^away/u }).evaluate((option) => (option as HTMLOptionElement).disabled), true);
    await dialog(page).getByRole("combobox", { name: "machine" }).selectOption("alpha");
    assert.equal(await bypassBox(page).isChecked(), true);
    await dialog(page).getByLabel("working directory").fill(FOLDER);
    await dialog(page).getByRole("button", { name: "Start lane" }).click();
    const confirmation = dialog(page).getByRole("alertdialog", { name: "Start a lane on alpha with no permission prompts?" });
    await capture(page, "onboard-confirm");
    await confirmation.getByRole("button", { name: "Cancel" }).click();
    await bypassBox(page).uncheck();
    await dialog(page).getByRole("button", { name: "Start lane" }).click();
    await dialog(page).getByText("Onboarding is not available").waitFor();
    assert.deepEqual(sent, [{ repository: EMPTY, machine: "alpha", folder: FOLDER, kind: "claude" }]);
  }, false, FEEDS);
});

void test("a start on its way keeps the dialog open, and one minute without an answer ends the wait", async () => {
  await onHost({ rows: [emptyRow({})], maps: {} }, "/architecture", async (page) => {
    await holdAnswers(page, REPOSITORY_ONBOARDING_PATH);
    await fillOnboard(page, "alpha");
    await page.clock.install();
    await startInBypass(page);
    await dialog(page).getByRole("button", { name: "Starting" }).waitFor();
    assert.equal(await dialog(page).getByRole("button", { name: "Cancel" }).isDisabled(), true);
    await dialog(page).getByRole("button", { name: "Close" }).click();
    await page.keyboard.press("Escape");
    await askSentinel(page);
    assert.equal(await dialog(page).getByRole("button", { name: "Starting" }).count(), 1);
    await page.clock.runFor(ONBOARDING_ANSWER_WAIT_MS);
    await dialog(page).getByText("No answer. The lane may have started.", { exact: true }).waitFor();
    await dialog(page).getByRole("button", { name: "Cancel" }).click();
    await dialog(page).waitFor({ state: "detached" });
  }, false, FEEDS);
});

async function gestureOnlyAsks(hasTouch: boolean): Promise<void> {
  const sent: unknown[] = [];
  await onHost({ rows: [emptyRow({})], maps: {}, onboarding: (path) => { sent.push(path); return { status: 202, json: { started: true } }; } }, "/architecture", async (page) => {
    await fillOnboard(page, "alpha");
    // One place on both buttons, so that the second press lands on the question's.
    const before = (await startButton(page).boundingBox())!;
    await startButton(page).click();
    const after = (await confirmButton(page).boundingBox())!;
    await dialog(page).getByRole("alertdialog").getByRole("button", { name: "Cancel" }).click();
    const [left, top] = [Math.max(before.x, after.x) + 5, Math.max(before.y, after.y) + 5];
    if (hasTouch) await Promise.all([page.touchscreen.tap(left, top), page.touchscreen.tap(left, top)]);
    else await page.mouse.dblclick(left, top);
    await dialog(page).getByRole("alertdialog").waitFor();
    await askSentinel(page);
    assert.deepEqual(sent, []);
    await confirmStart(page, () => hasTouch ? confirmButton(page).tap() : confirmButton(page).click());
    await dialog(page).waitFor({ state: "detached" });
    assert.deepEqual(sent, [REPOSITORY_ONBOARDING_PATH]);
  }, false, FEEDS, hasTouch);
}

void test("a double-click on Start lane only asks, and a press of its own then starts one lane", () => gestureOnlyAsks(false));

void test("a double tap on Start lane only asks, and a press of its own then starts one lane", () => gestureOnlyAsks(true));

void test("the question about a start opens on Cancel, and Enter on Start in bypass starts one lane", async () => {
  const sent: unknown[] = [];
  await onHost({ rows: [emptyRow({})], maps: {}, onboarding: (path) => { sent.push(path); return { status: 202, json: { started: true } }; } }, "/architecture", async (page) => {
    await fillOnboard(page, "alpha");
    await startButton(page).press("Enter");
    await confirmButton(page).waitFor();
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), "Cancel");
    await page.keyboard.press("Shift+Tab");
    await confirmStart(page, () => page.keyboard.press("Enter"));
    await dialog(page).waitFor({ state: "detached" });
    assert.deepEqual(sent, [REPOSITORY_ONBOARDING_PATH]);
  }, false, FEEDS);
});

void test("a window made narrow while a start is on its way still shows the refusal", async () => {
  await onHost({ rows: [emptyRow({})], maps: {}, onboarding: () => ({ status: 409, json: { error: "Onboarding already started" } }) }, "/architecture", async (page) => {
    const answer = await holdAnswers(page, REPOSITORY_ONBOARDING_PATH);
    await fillOnboard(page, "alpha");
    await startInBypass(page);
    await page.setViewportSize({ width: 500, height: 900 });
    await page.getByText("Open this page on a larger screen.").waitFor();
    assert.equal(await page.getByText("Repository maps").isVisible(), false);
    answer();
    await dialog(page).getByText("Onboarding already started", { exact: true }).waitFor();
  }, false, FEEDS);
});

void test("a question about a start goes away for good when the machine's change would alter that start", async () => {
  await onHost({ rows: [emptyRow({})], maps: {} }, "/architecture", async (page, asked) => {
    await fillOnboard(page, "alpha");
    const kind = dialog(page).getByRole("combobox", { name: "agent type" });
    const question = dialog(page).getByRole("alertdialog");
    await dialog(page).getByRole("button", { name: "Start lane" }).click();
    await question.waitFor();
    await changeFeeds(page, [machineFeed("alpha", { agentCliPresence: { claude: "missing", codex: "present" } })]);
    await question.waitFor({ state: "detached" });
    assert.equal(await kind.inputValue(), "codex");
    await changeFeeds(page, FEEDS);
    await kind.locator('option[value="claude"]').waitFor({ state: "attached" });
    assert.equal(await kind.inputValue(), "claude");
    assert.equal(await question.count(), 0);
    assert.deepEqual(asked, [REPOSITORY_LIST_PATH]);
  }, false, FEEDS);
});

void test("Escape in the dialog closes the folder list, the confirmation, then the dialog, and focus returns to Onboard", async () => {
  const host: Host = {
    rows: [emptyRow({})], maps: {},
    onboarding: () => {
      host.rows = [emptyRow({ onboarding: { state: "onboarding", step: "Starting lane" } })];
      return { status: 202, json: { started: true } };
    },
  };
  await onHost(host, "/architecture", async (page, asked) => {
    await fillOnboard(page, "alpha");
    await dialog(page).getByRole("button", { name: "browse" }).click();
    const folders = dialog(page).getByRole("region", { name: "Choose working directory" });
    await folders.waitFor();
    await dialog(page).getByRole("button", { name: "Start lane" }).click();
    await dialog(page).getByRole("alertdialog").waitFor();
    await page.keyboard.press("Escape");
    await dialog(page).getByRole("alertdialog").waitFor({ state: "detached" });
    assert.equal(await folders.count(), 1);
    await page.keyboard.press("Escape");
    await folders.waitFor({ state: "detached" });
    await dialog(page).getByLabel("working directory").press("Enter");
    await dialog(page).getByRole("alertdialog").waitFor();
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), "Cancel");
    await page.keyboard.press("Escape");
    await dialog(page).getByRole("alertdialog").waitFor({ state: "detached" });
    assert.equal(await dialog(page).getByLabel("working directory").inputValue(), FOLDER);
    await page.keyboard.press("Escape");
    await dialog(page).waitFor({ state: "detached" });
    await page.waitForFunction((name) => document.activeElement?.getAttribute("aria-label") === name, `Onboard ${EMPTY}`);
    assert.deepEqual(asked, [REPOSITORY_LIST_PATH]);
    // After a successful start, the button goes away with the row's new state.
    await fillOnboard(page, "alpha");
    await startInBypass(page);
    await repositoryRow(page, EMPTY).getByText("Starting lane").waitFor();
    await page.waitForFunction(() => document.activeElement?.tagName === "H1");
  }, false, FEEDS);
});

void test("Allow a new start asks once, says when nothing was held, and then offers Onboard", async () => {
  const sent: unknown[] = [];
  const host: Host = {
    rows: [emptyRow({ onboarding: { state: "onboarding", step: "Machine offline" } })], maps: {},
    onboarding: (path, body) => {
      sent.push([path, body]);
      if (sent.length === 1) return { status: 200, json: { released: false } };
      host.rows = [emptyRow({})];
      return { status: 200, json: { released: true } };
    },
  };
  await onHost(host, "/architecture", async (page) => {
    await page.clock.install();
    const opener = repositoryRow(page, EMPTY).getByRole("button", { name: `Allow a new start for ${EMPTY}` });
    await opener.click();
    const confirmation = page.getByRole("dialog", { name: "Allow a new start?" });
    await confirmation.getByText("A lane that still runs is not stopped.", { exact: true }).waitFor();
    await capture(page, "allow-new-start");
    await confirmation.getByRole("button", { name: "Cancel" }).click();
    // The rest of a double tap: a press as soon as the question is there.
    await opener.evaluate(async (button) => {
      const allow = () => [...document.querySelectorAll("button")].find(({ textContent }) => textContent === "Allow");
      (button as HTMLElement).click();
      while (allow() === undefined) await new Promise(requestAnimationFrame);
      allow()!.click();
    });
    await askSentinel(page);
    assert.deepEqual(sent, []);
    await page.clock.runFor(CONFIRM_AFTER_MS);
    await confirmation.getByRole("button", { name: "Allow" }).click();
    await confirmation.getByText("No start to clear", { exact: true }).waitFor();
    await confirmation.getByRole("button", { name: "Allow" }).click();
    await repositoryRow(page, EMPTY).getByRole("button", { name: `Onboard ${EMPTY}` }).waitFor();
    await confirmation.waitFor({ state: "detached" });
    await page.waitForFunction(() => document.activeElement?.tagName === "H1");
    assert.deepEqual(sent, Array(2).fill([REPOSITORY_ONBOARDING_RELEASE_PATH, { repository: EMPTY }]));
    // Cancelled before the answer, the question gives the focus back to a button that then goes away.
    host.rows = [emptyRow({ onboarding: { state: "onboarding", step: "Machine offline" } })];
    await page.reload({ waitUntil: "load" });
    await mount(page);
    const answer = await holdAnswers(page, REPOSITORY_ONBOARDING_RELEASE_PATH);
    await opener.click();
    await page.clock.runFor(CONFIRM_AFTER_MS);
    await confirmation.getByRole("button", { name: "Allow" }).click();
    await confirmation.getByRole("button", { name: "Cancel" }).click();
    await page.waitForFunction((name) => document.activeElement?.getAttribute("aria-label") === name, `Allow a new start for ${EMPTY}`);
    answer();
    await opener.waitFor({ state: "detached" });
    assert.equal(await page.evaluate(() => document.activeElement?.tagName), "H1");
  });
});

void test("a map reply newer than the list is shown with the time the list then gives it", async () => {
  const later = [listed("octo/fresh", { state: "onboarded" }, { state: "accepted" }, "2026-01-02T03:04:00Z")];
  await onHost({ rows: [NEVER_READ], later, maps: { "octo/fresh": DRAWABLE } }, "/architecture?repo=octo/fresh", async (page) => {
    await page.getByText("Read Jan 1, 10:04 PM ET", { exact: true }).waitFor();
    assert.equal(await page.locator("[data-architecture-map]").count(), 1);
  });
});

void test("a first map that turned out invalid says so though the list was older", async () => {
  const later = [listed("octo/fresh", { state: "not-onboarded" }, { state: "invalid", reason: "box \"b\" has no name" }, null)];
  await onHost({ rows: [NEVER_READ], later, maps: { "octo/fresh": NO_COPY } }, "/architecture?repo=octo/fresh", async (page) => {
    await page.getByText("This map has a fault.", { exact: true }).waitFor();
    await page.locator("details > summary").click();
    await page.getByText('box "b" has no name').waitFor();
    assert.equal(await page.locator(".react-flow__node").count(), 0);
  });
});

void test("Cairn is listed first when the host's list does not have it", async () => {
  await onHost({ rows: ROWS.slice(4, 5), maps: {} }, "/architecture", async (page) => {
    await repositoryRow(page, OLD).waitFor();
    assert.deepEqual(await listedNames(page), [CAIRN_SOURCE_REPOSITORY, OLD]);
  });
});

void test("a present name that the held list lacks has the list read again", async () => {
  const held = ROWS.filter((entry) => entry.repository !== OLD);
  await onHost({ rows: held, later: ROWS, maps: { "octo/before": { ...DRAWABLE, repository: OLD }, [OLD]: DRAWABLE } }, "/architecture?repo=octo/before", async (page) => {
    await atSearch(page, { repo: OLD });
    await page.getByText("Read Jan 1, 10:04 PM ET. Latest check failed", { exact: true }).waitFor();
    assert.equal(await page.getByText("Repository not listed.").count(), 0);
  });
});

void test("a lookup of an unlisted name that fails says so and does not call the name unlisted", async () => {
  await onHost({ rows: ROWS, maps: {}, failing: "octo/gone" }, "/architecture?repo=octo/gone", async (page) => {
    await page.getByRole("main").getByText("Map unavailable.", { exact: true }).waitFor();
    assert.equal(await page.getByText("Repository not listed.").count(), 0);
    assert.equal(await page.locator(".react-flow__node").count(), 0);
  });
});

void test("an unlisted repository shows Cairn's map with one line and keeps the address", async () => {
  await onHost({ rows: ROWS, maps: {} }, "/architecture?repo=octo/gone&level=cairn", async (page, asked) => {
    await page.getByText("Repository not listed.").waitFor();
    await settled(page);
    assert.deepEqual(search(page), { repo: "octo/gone", level: "cairn" });
    await askSentinel(page);
    assert.deepEqual(asked.filter((entry) => entry !== SENTINEL).sort(), [REPOSITORY_LIST_PATH, mapAsk("octo/gone"), mapAsk(CAIRN_SOURCE_REPOSITORY)].sort());
  });
});

void test("a link with a level and no repository shows Cairn's map and asks the host only for Cairn's map", async () => {
  await onHost({ rows: ROWS, maps: {} }, "/architecture?level=sidecar", async (page, asked) => {
    await node(page, "sidecar-web-server").waitFor();
    await levelCrumbs(page).getByRole("button", { name: "Cairn" }).click();
    await atSearch(page, { level: "cairn", box: "sidecar" });
    await askSentinel(page);
    assert.deepEqual(asked, [mapAsk(CAIRN_SOURCE_REPOSITORY), SENTINEL]);
  });
});

void test("each repository keeps its own layout, and Cairn's map is not drawn before the host has said which", async () => {
  const host: Host = { rows: ROWS, maps: { [CAIRN_SOURCE_REPOSITORY]: NO_COPY, [OLD]: DRAWABLE }, layouts: { [CAIRN_SOURCE_REPOSITORY]: "force" } };
  await onHost(host, "/architecture", async (page) => {
    await stepUntil(page, repositoryRow(page, OLD));
    await openMap(page, OLD);
    await stepUntil(page, node(page, "widget"));
    assert.equal(await layoutSelect(page).inputValue(), "layered");
    let answer = () => {};
    const held = new Promise<void>((resolve) => { answer = resolve; });
    await page.route("**/api/architecture/map?*", async (route) => {
      await held;
      await route.fallback();
    });
    await page.getByRole("link", { name: "Repositories" }).click();
    await stepUntil(page, repositoryRow(page, OLD));
    const asked = page.waitForRequest((request) => request.url().includes(REPOSITORY_MAP_PATH));
    await openMap(page, CAIRN_SOURCE_REPOSITORY);
    await asked;
    await stepUntil(page, page.getByText("Loading the map."));
    assert.equal(await page.locator(".react-flow__node").count(), 0);
    const answered = page.waitForResponse((response) => response.url().includes(REPOSITORY_MAP_PATH));
    answer();
    await answered;
    await stepUntil(page, node(page, "cairn"));
    assert.equal(await layoutSelect(page).inputValue(), "force");
  }, true);
});

void test("Cairn's map is drawn Layered when the request for its layout gets no answer", async () => {
  const context = await browser.newContext({ viewport: WINDOW });
  const page = await context.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  try {
    await page.clock.install({ time: CLOCK_START });
    await page.clock.pauseAt(CLOCK_START + WEB_TEST_HANG_CEILING_MS);
    await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    // Never answered.
    await page.route("**/api/architecture/**", () => {});
    await page.goto(`${sharedWebTestServerUrl()}/architecture?box=cairn`, { waitUntil: "load" });
    const asked = page.waitForRequest((request) => request.url().includes(REPOSITORY_MAP_PATH));
    await mount(page);
    await stepUntil(page, page.getByText("Loading the map."));
    await asked;
    await page.clock.runFor(BUNDLED_MAP_WAIT_MS);
    await stepUntil(page, node(page, "cairn"));
    assert.equal(await layoutSelect(page).inputValue(), "layered");
  } finally {
    await context.close();
  }
});

void test("a map opened again while or after its layout is saved shows the new layout, and a later one from the host", async () => {
  const host: Host = { rows: ROWS, maps: { [OLD]: DRAWABLE }, layouts: {} };
  await onHost(host, `/architecture?repo=${encodeURIComponent(OLD)}`, async (page) => {
    await node(page, "widget").waitFor();
    let answer = () => {};
    const held = new Promise<void>((resolve) => { answer = resolve; });
    await page.route(`**${REPOSITORY_LAYOUT_PATH}`, async (route) => {
      await held;
      await route.fallback();
    });
    const reopen = async () => {
      await page.getByRole("link", { name: "Repositories" }).click();
      const map = page.waitForResponse((response) => response.url().includes(REPOSITORY_MAP_PATH));
      await openMap(page, OLD);
      await map;
      await node(page, "widget").waitFor();
      return layoutSelect(page).inputValue();
    };
    await layoutSelect(page).selectOption("force");
    assert.equal(await reopen(), "force", "while the save is pending the host still answers the old layout");
    const saved = page.waitForResponse((response) => response.url().endsWith(REPOSITORY_LAYOUT_PATH));
    answer();
    await saved;
    assert.equal(await reopen(), "force");
    // Changed from somewhere else: a reply asked for after the save is the one to believe.
    host.layouts![OLD] = "layered";
    await page.getByRole("link", { name: "Repositories" }).click();
    await openMap(page, OLD);
    await page.waitForFunction(() => document.querySelector<HTMLSelectElement>('select[aria-label="Repository layout"]')?.value === "layered");
  });
});

void test("with the browser offline Cairn's map is still drawn, Layered", async () => {
  await onHost({ rows: ROWS, maps: { [CAIRN_SOURCE_REPOSITORY]: NO_COPY } }, "/architecture?repo=" + encodeURIComponent(CAIRN_SOURCE_REPOSITORY), async (page) => {
    // Loaded once online, so the diagram's code is in the page.
    await node(page, "cairn").waitFor();
    await page.getByRole("link", { name: "Repositories" }).click();
    await repositoryRow(page, OLD).waitFor();
    await page.route("**/api/architecture/**", (route) => route.abort("internetdisconnected"));
    await page.context().setOffline(true);
    await openMap(page, CAIRN_SOURCE_REPOSITORY);
    await node(page, "cairn").waitFor();
    assert.equal(await layoutSelect(page).inputValue(), "layered");
  });
});
