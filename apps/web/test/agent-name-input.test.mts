import assert from "node:assert/strict";
import test from "node:test";
import { chromium, type Browser, type Locator, type Page } from "playwright";

import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import type { SpawnFormProps } from "../src/features/spawn/components/SpawnForm.tsx";

interface MountHarnessModule {
  readonly act: (callback: () => void) => void;
  readonly createElement: (component: unknown, props: unknown) => unknown;
  readonly createRoot: (container: Element) => { render(element: unknown): void };
  readonly SpawnForm: unknown;
  readonly Filled: { args: SpawnFormProps };
}


async function openPage(browser: Browser): Promise<Page> {
  const context = await browser.newContext({ permissions: ["clipboard-read", "clipboard-write"] });
  const page = await context.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
  return page;
}

async function mountSpawnForm(browser: Browser, oneCliPerMachine = false): Promise<Page> {
  const page = await openPage(browser);
  await page.evaluate(async ({ harnessOrigin, oneCliPerMachine }) => {
    const harness = await import(`${harnessOrigin}/spawn-name-browser-harness.js`) as unknown as MountHarnessModule;
    const container = document.createElement("div");
    document.body.append(container);
    const props = harness.Filled.args;
    const feeds = props.snapshot.feeds.filter((feed) => feed.machine === "orbit");
    const filteredProps: SpawnFormProps = oneCliPerMachine ? {
      ...props,
      snapshot: { ...props.snapshot, feeds: feeds.flatMap((feed) => [
        { ...feed, agentCliPresence: { claude: "present", codex: "missing" } },
        { ...feed, machine: "other", agentCliPresence: { claude: "missing", codex: "present" } },
      ]) },
    } : props;
    harness.act(() => harness.createRoot(container).render(harness.createElement(harness.SpawnForm, filteredProps)));
  }, { harnessOrigin: sharedWebTestServerUrl(), oneCliPerMachine });
  return page;
}


async function paste(page: Page, field: Locator, text: string): Promise<void> {
  await page.evaluate(async (clipboardText) => navigator.clipboard.writeText(clipboardText), text);
  await field.focus();
  await page.keyboard.press("ControlOrMeta+V");
}

async function expectNormalizedTyping(page: Page, field: Locator): Promise<void> {
  await field.clear();
  await field.pressSequentially("My Lane 2");
  assert.equal(await field.inputValue(), "my-lane-2");

  await field.clear();
  await field.pressSequentially("2-_lane");
  assert.equal(await field.inputValue(), "lane", "a leading digit, hyphen or underscore is dropped");

  await field.clear();
  await paste(page, field, "  My Agent  ");
  assert.equal(await field.inputValue(), "my-agent", "a paste is trimmed and hyphenated");

  await field.clear();
  await paste(page, field, "abcdefghij".repeat(4));
  assert.equal(await field.inputValue(), "abcdefghij".repeat(4).slice(0, 32), "a 40-character paste is cut at 32");

  await field.clear();
  await field.pressSequentially("mylane");
  await field.press("ArrowLeft");
  await field.press("ArrowLeft");
  await field.press("ArrowLeft");
  await field.press("ArrowLeft");
  await field.pressSequentially(" X");
  assert.equal(await field.inputValue(), "my-xlane");
  assert.equal(await field.evaluate((input: HTMLInputElement) => input.selectionStart), 4, "the caret stays after the typed letter");
}

void test("the spawn form's name field normalizes as the user types, and an empty name keeps Spawn disabled", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await mountSpawnForm(browser);
    const field = page.locator("#spawn-name");
    const spawn = page.getByRole("button", { name: "spawn agent" });
    await expectNormalizedTyping(page, field);
    assert.equal(await spawn.isDisabled(), false);

    await field.clear();
    await field.pressSequentially("123");
    assert.equal(await field.inputValue(), "");
    assert.equal(await spawn.isDisabled(), true, "nothing typed that herdr accepts, so Spawn stays disabled");
  } finally {
    await browser.close();
  }
});
