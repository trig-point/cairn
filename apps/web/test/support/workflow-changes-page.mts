import { GITHUB_WORKFLOW_PUSH_CALLBACK_PATH, LOCAL_SIGN_IN_PATH, PERSON_CHECK_PATH } from "@cairn/contract";
import {
  WORKFLOW_CHANGE_DISCARD_API_PATH, WORKFLOW_CHANGE_PRESS_API_PATH, WORKFLOW_CHANGE_REMOVED_API_PATH, WORKFLOW_CHANGE_VIEW_API_PATH, WORKFLOW_CHANGES_API_PATH,
  WORKFLOW_CHANGES_PAGE_PATH, type WorkflowChangeList, type WorkflowChangeViewResponse,
} from "@cairn/contract/workflow-change-view";
import type { BrowserContextOptions } from "playwright";

import { browser } from "./launched-browser.mts";
import { sharedWebTestServerUrl } from "./shared-web-test-server.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./smoke-runtime.mts";
import { LOCAL_SIGN_IN_STORAGE_KEY } from "../../src/features/transport/localSignIn.ts";

type Answers = Readonly<{ list: WorkflowChangeList; view: WorkflowChangeViewResponse }>;

/** The app's workflow change pages with the host played by these answers; `posts` holds every body it was sent but view reads. */
export async function openWorkflowChanges(answers: Answers, path = "", context: BrowserContextOptions = {}, localSignIn?: string) {
  const session = await browser.newContext(context);
  const page = await session.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  const posts: { path: string; body: unknown }[] = [];
  // Playwright answers a routed request even offline, so the played host drops it itself.
  let offline = false;
  const setOffline = async (value: boolean): Promise<void> => { offline = value; await session.setOffline(value); };
  await page.clock.install();
  await page.route(`**${WORKFLOW_CHANGES_API_PATH}`, (route) => offline ? route.abort("internetdisconnected") : route.fulfill({ json: answers.list }));
  await page.route(`**${PERSON_CHECK_PATH}`, (route) => offline ? route.abort("internetdisconnected") : route.fulfill({ json: { outcome: "not-local" } }));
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
  if (localSignIn === undefined) {
    await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  } else {
    await page.addInitScript(({ key, value }) => window.localStorage.setItem(key, value), { key: LOCAL_SIGN_IN_STORAGE_KEY, value: localSignIn });
    await page.route(`**${LOCAL_SIGN_IN_PATH}`, (route) => route.fulfill({ json: { mode: "local", person: true } }));
    await page.routeWebSocket(/./u, () => {});
  }
  /** Loads the page afresh, as a reload does. */
  const load = async (): Promise<void> => {
    const origin = sharedWebTestServerUrl();
    if (localSignIn !== undefined) {
      await page.goto(`${origin}${WORKFLOW_CHANGES_PAGE_PATH}${path}`);
      return;
    }
    await page.goto(`${origin}/`, { waitUntil: "load" });
    await page.evaluate(async ({ origin, path }) => {
      const harness = await import(`${origin}/workflow-changes-browser-harness.js`) as { mountWorkflowChanges(container: Element, path: string): void };
      const container = document.createElement("div");
      document.body.replaceChildren(container);
      harness.mountWorkflowChanges(container, path);
    }, { origin, path: `${WORKFLOW_CHANGES_PAGE_PATH}${path}` });
  };
  await load();
  return { page, posts, load, holdViews, setOffline, close: () => session.close(),
    callback: new URL(GITHUB_WORKFLOW_PUSH_CALLBACK_PATH, sharedWebTestServerUrl()) };
}
