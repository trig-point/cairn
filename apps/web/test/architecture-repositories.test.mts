import assert from "node:assert/strict";
import test from "node:test";
import { type Locator, type Page } from "playwright";
import { REPOSITORY_LAYOUT_PATH, REPOSITORY_LIST_PATH, REPOSITORY_MAP_PATH, type RepositoryMapResponse, type RepositoryRow } from "@cairn/contract";
import { CAIRN_SOURCE_REPOSITORY, GITHUB_WEB_ORIGIN } from "@cairn/contract/config-values";

import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import { browser, CLOCK_START, listed, onHost, PULL_REQUEST, repositoryRow, useBrowser } from "./support/architecture-repositories-page.mts";
import {
  askSentinel, atSearch, capture, type Host, layoutSelect, levelCrumbs, mount, NO_COPY, node, OLD, panel, search, SENTINEL, WINDOW,
} from "./support/architecture-page.mts";
import { BUNDLED_MAP_WAIT_MS, REFRESH_RECHECK_MS } from "../src/features/architecture/repositoryQueries.ts";

useBrowser();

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

const ROWS: RepositoryRow[] = [
  listed(CAIRN_SOURCE_REPOSITORY, { state: "onboarded" }, { state: "accepted" }, null),
  listed("octo/broken", { state: "not-onboarded" }, { state: "invalid", reason: "box \"a\" has no name" }, null),
  listed("octo/empty", { state: "not-onboarded" }, { state: "no-map" }, null),
  listed("octo/new-tool", { state: "onboarding", step: "Drafting the map", pullRequest: PULL_REQUEST }, { state: "unread" }, null),
  { ...listed(OLD, { state: "onboarded" }, { state: "could-not-check", reason: "rate limited" }, "2026-01-02T03:04:00Z"), outdatedLinks: 3 },
  listed("octo/quiet", { state: "unread" }, { state: "could-not-check", reason: "rate limited" }, null),
];

const mapAsk = (repository: string) => `${REPOSITORY_MAP_PATH} ${repository}`;

/** Moves a stopped clock in small steps until the page shows what is waited for; drawing and query updates need timers. */
async function stepUntil(page: Page, shown: Locator): Promise<void> {
  while (!(await shown.first().isVisible())) await page.clock.runFor(10);
}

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
      // The page sets its next timer only once it has worked through a reply, so the clock moves in steps until it asks.
      while (maps() < ask) await page.clock.runFor(10);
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

void test("a list that cannot be read shows only its line, and a map already named is still drawn", async () => {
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
    assert.equal(await page.locator("table").count(), 0);
    assert.equal(await page.getByRole("group", { name: "Status" }).count(), 0);
    assert.equal(await page.getByRole("heading", { level: 1 }).innerText(), "Repository maps");
  }, true);
});

void test("Cairn's address draws its bundled map when the host's list cannot be read", async () => {
  await onHost({ rows: undefined, maps: { [CAIRN_SOURCE_REPOSITORY]: NO_COPY } }, `/architecture?repo=${encodeURIComponent(CAIRN_SOURCE_REPOSITORY)}`, async (page, asked) => {
    await node(page, "cairn").waitFor();
    await page.getByRole("banner").getByTitle(CAIRN_SOURCE_REPOSITORY).waitFor();
    assert.equal(asked.filter((entry) => entry === mapAsk(CAIRN_SOURCE_REPOSITORY)).length, 1);
  });
});

void test("a failed reread keeps the rows read before, and does not call the record empty", async () => {
  for (const rows of [ROWS.slice(4, 5), []]) {
    const host: Host = { rows, maps: {}, refreshing: true };
    await onHost(host, "/architecture", async (page) => {
      await stepUntil(page, page.getByRole("heading", { level: 1, name: `Repository maps ${rows.length}` }));
      host.rows = undefined;
      await stepUntil(page, page.getByText("Repository list unavailable."));
      assert.deepEqual(await listedNames(page), rows.map((row) => row.repository));
      assert.equal(await page.getByRole("group", { name: "Status" }).count(), rows.length);
      assert.equal(await page.getByText("Start an agent in a repository to list it.").count(), 0);
      assert.equal(await page.getByRole("heading", { level: 1 }).innerText(), rows.length === 0 ? "Repository maps" : "Repository maps 1");
    }, true);
  }
});

void test("a list still loading shows only its line", async () => {
  await onHost({ rows: ROWS, maps: {} }, "/architecture?level=cairn", async (page) => {
    await page.route(`**${REPOSITORY_LIST_PATH}`, () => {});
    await page.getByRole("link", { name: "Repositories" }).click();
    await page.getByText("Loading repositories.").waitFor();
    assert.equal(await page.locator("table").count(), 0);
    assert.equal(await page.getByRole("group", { name: "Status" }).count(), 0);
  });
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

void test("a record without Cairn lists and counts only its own rows", async () => {
  await onHost({ rows: ROWS.slice(4, 5), maps: {} }, "/architecture", async (page) => {
    await repositoryRow(page, OLD).waitFor();
    assert.deepEqual(await listedNames(page), [OLD]);
    assert.equal(await page.getByRole("heading", { level: 1 }).innerText(), "Repository maps 1");
    assert.deepEqual(await page.getByRole("group", { name: "Status" }).getByRole("button").allInnerTexts(), ["All 1", "Onboarded 1", "Onboarding 0", "Not onboarded 0"]);
    await capture(page, "repository-list-own");
  });
});

void test("an empty record says how a repository gets there, with no filters or table", async () => {
  await onHost({ rows: [], maps: {} }, "/architecture", async (page) => {
    await page.getByText("Start an agent in a repository to list it.", { exact: true }).waitFor();
    assert.equal(await page.locator("table").count(), 0);
    assert.equal(await page.getByRole("group", { name: "Status" }).count(), 0);
    assert.equal(await page.getByText("Not listed:").count(), 0);
    await capture(page, "repository-list-empty");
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

void test("an unlisted repository shows one line and the way back, no map, and keeps the address", async () => {
  await onHost({ rows: ROWS, maps: {} }, "/architecture?repo=octo/gone&level=cairn", async (page, asked) => {
    await page.getByRole("main").getByText("Repository not listed.").waitFor();
    assert.deepEqual(search(page), { repo: "octo/gone", level: "cairn" });
    await askSentinel(page);
    assert.equal(await page.locator(".react-flow__node").count(), 0);
    assert.deepEqual(asked.filter((entry) => entry !== SENTINEL).sort(), [REPOSITORY_LIST_PATH, mapAsk("octo/gone")].sort());
    await capture(page, "repository-unlisted");
    await page.getByRole("link", { name: "Repositories" }).click();
    await repositoryRow(page, OLD).waitFor();
  });
});

void test("Cairn's address is unlisted for a record that does not hold it", async () => {
  // The host answers for its bundled map's name whether or not it is on record.
  const host: Host = { rows: ROWS.slice(4, 5), maps: { [CAIRN_SOURCE_REPOSITORY]: NO_COPY } };
  await onHost(host, `/architecture?repo=${encodeURIComponent(CAIRN_SOURCE_REPOSITORY)}`, async (page) => {
    await page.getByRole("main").getByText("Repository not listed.").waitFor();
    assert.equal(await page.locator(".react-flow__node").count(), 0);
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

void test("Cairn's next address draws the bundled map before its rename is recorded", async () => {
  const next = "tidewaiter/harborwall";
  await onHost({ rows: ROWS.slice(4, 5), maps: { [next]: NO_COPY } }, `/architecture?repo=${encodeURIComponent(next)}`, async (page) => {
    await node(page, "cairn").waitFor();
    assert.equal(await page.getByText("Repository not listed.").count(), 0);
  });
});

void test("Cairn's next address leads to the present one once the host has recorded the rename", async () => {
  const next = "tidewaiter/harborwall";
  const maps = { [next]: { ...NO_COPY, repository: CAIRN_SOURCE_REPOSITORY }, [CAIRN_SOURCE_REPOSITORY]: NO_COPY };
  await onHost({ rows: ROWS, maps }, `/architecture?repo=${encodeURIComponent(next)}`, async (page) => {
    await atSearch(page, { repo: CAIRN_SOURCE_REPOSITORY });
    assert.deepEqual(search(page), { repo: CAIRN_SOURCE_REPOSITORY });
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
