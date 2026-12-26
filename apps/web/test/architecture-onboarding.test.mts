import assert from "node:assert/strict";
import test from "node:test";
import { type Page } from "playwright";
import { ONBOARDING_ANSWER_WAIT_MS, REPOSITORY_LIST_PATH, REPOSITORY_ONBOARDING_PATH, REPOSITORY_ONBOARDING_RELEASE_PATH, SPAWN_ACTION_CAPABILITIES, type RepositoryRow } from "@cairn/contract";
import { CAIRN_SOURCE_REPOSITORY } from "@cairn/contract/config-values";

import type { MachineFeed } from "../src/shared/fleet/model.ts";
import { askSentinel, capture, changeFeeds, type Host, mount, SENTINEL } from "./support/architecture-page.mts";
import { listed, onHost, PULL_REQUEST, repositoryRow, useBrowser } from "./support/architecture-repositories-page.mts";
import { CONFIRM_AFTER_MS } from "../src/features/spawn/bypass.ts";
import { REFRESH_RECHECK_MS } from "../src/features/architecture/repositoryQueries.ts";

useBrowser();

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
