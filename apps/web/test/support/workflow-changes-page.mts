import {
  WORKFLOW_CHANGE_DISCARD_API_PATH, WORKFLOW_CHANGE_PRESS_API_PATH, WORKFLOW_CHANGE_REMOVED_API_PATH, WORKFLOW_CHANGE_VIEW_API_PATH, WORKFLOW_CHANGES_API_PATH,
  WORKFLOW_CHANGES_PAGE_PATH, type WorkflowChangeList, type WorkflowChangeViewResponse,
} from "@cairn/contract/workflow-change-view";
import type { BrowserContextOptions } from "playwright";

import { browser } from "./launched-browser.mts";
import { sharedWebTestServerUrl } from "./shared-web-test-server.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./smoke-runtime.mts";

type Answers = Readonly<{ list: WorkflowChangeList; view: WorkflowChangeViewResponse }>;

/** The app's workflow change pages with the host played by these answers; `posts` holds every body it was sent but view reads. */
export async function openWorkflowChanges(answers: Answers, path = "", context: BrowserContextOptions = {}) {
  const session = await browser.newContext(context);
  const page = await session.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  const posts: { path: string; body: unknown }[] = [];
  // Playwright answers a routed request even offline, so the played host drops it itself.
  let offline = false;
  const setOffline = async (value: boolean): Promise<void> => { offline = value; await session.setOffline(value); };
  await page.clock.install();
  await page.route(`**${WORKFLOW_CHANGES_API_PATH}`, (route) => offline ? route.abort("internetdisconnected") : route.fulfill({ json: answers.list }));
  let viewsHeld = Promise.resolve();
  /** Keeps view reads unanswered until the returned function runs. */
  const holdViews = (): (() => void) => {
    const gate = Promise.withResolvers<void>();
    viewsHeld = gate.promise;
    return () => gate.resolve();
  };
  await page.route(`**${WORKFLOW_CHANGE_VIEW_API_PATH}`, async (route) => { await viewsHeld; await route.fulfill({ json: answers.view }); });
  for (const [posted, reply] of [
    [WORKFLOW_CHANGE_PRESS_API_PATH, { outcome: "refused", reason: "The branch has moved." }],
    [WORKFLOW_CHANGE_DISCARD_API_PATH, { outcome: "discarded" }],
    [WORKFLOW_CHANGE_REMOVED_API_PATH, { outcome: "refused", reason: "Reload the page." }],
  ] as const) {
    await page.route(`**${posted}`, (route) => {
      if (offline) return route.abort("internetdisconnected");
      posts.push({ path: posted, body: route.request().postDataJSON() as unknown });
      return route.fulfill({ json: reply });
    });
  }
  await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  /** Loads the page afresh, as a reload does. */
  const load = async (): Promise<void> => {
    const origin = sharedWebTestServerUrl();
    await page.goto(`${origin}/`, { waitUntil: "load" });
    await page.evaluate(async ({ origin, path }) => {
      const harness = await import(`${origin}/workflow-changes-browser-harness.js`) as { mountWorkflowChanges(container: Element, path: string): void };
      const container = document.createElement("div");
      document.body.replaceChildren(container);
      harness.mountWorkflowChanges(container, path);
    }, { origin, path: `${WORKFLOW_CHANGES_PAGE_PATH}${path}` });
  };
  await load();
  return { page, posts, load, holdViews, setOffline, close: () => session.close() };
}
