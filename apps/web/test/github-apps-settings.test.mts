import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { GITHUB_APP_STATUS_PATH, GITHUB_APPS_PATH, GITHUB_WEB_ORIGIN, type GitHubApp } from "@cairn/contract";
import { WEB_CONTENT_SECURITY_POLICY, WEB_REFERRER_POLICY } from "@cairn/contract/web-content-policy";
import { chromium, type Route, type WebSocketRoute } from "playwright";
import { PRODUCT_NAME } from "@cairn/contract/config-values";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";

const ORIGIN = `https://${["cairn", "test"].join(".")}`;
const ELSEWHERE = `https://${["elsewhere", "test"].join(".")}/new`;
const dist = fileURLToPath(new URL("../dist/", import.meta.url));
const TYPES = new Map([[".js", "text/javascript"], [".css", "text/css"], [".svg", "image/svg+xml"], [".png", "image/png"]]);
const app: GitHubApp = { kind: "checks", appId: 77, name: `${PRODUCT_NAME} trig-point ab12`, owner: "trig-point" };
const pushApp: GitHubApp = { kind: "workflow-push", appId: 88, name: `${PRODUCT_NAME} push trig-point cd34`, owner: "trig-point" };
const page = `${GITHUB_WEB_ORIGIN}/apps/renamed-on-github`;
const pushPage = `${GITHUB_WEB_ORIGIN}/apps/push-renamed-on-github`;
const CHECKS = "Sends checks that a GitHub rule can require";
const PUSH = "Sends changes to workflow files";
const HINT = "Install it on GitHub, only on the repositories it is for";

/** `saves` is a host that saved the app although its answer says otherwise. */
type Answer = Readonly<{ status: number; body: object; saves?: boolean }>;

/** The built web app, with the host's own headers on its page. */
async function servePage(route: Route, path: string): Promise<void> {
  if (extname(path) !== "") {
    return route.fulfill({ contentType: TYPES.get(extname(path)) ?? "application/octet-stream", body: await readFile(join(dist, path)) });
  }
  return route.fulfill({
    contentType: "text/html",
    headers: { "content-security-policy": WEB_CONTENT_SECURITY_POLICY, "referrer-policy": WEB_REFERRER_POLICY },
    body: await readFile(join(dist, "index.html")),
  });
}

/** The built app over HTTPS with the host's own page headers, a scripted host and a GitHub that only records. */
async function open(context: TestContext, host: { apps: GitHubApp[]; action?: string; finishes?: Answer[]; statusFails?: boolean; holdsFirstList?: boolean; unreadable?: GitHubApp["kind"][]; githubStays?: boolean }) {
  const browser = await chromium.launch();
  context.after(() => browser.close());
  const tab = await browser.newPage();
  const posts: { origin: string | undefined; authorization: string | undefined; body: Record<string, unknown> }[] = [];
  const forms: { url: string; method: string; body: string }[] = [];
  const violations: string[] = [];
  const logs: string[] = [];
  let socket: WebSocketRoute | undefined;
  let answerFirstList: (() => Promise<void>) | undefined;
  tab.on("console", (message) => { if (message.text().includes("form-action")) violations.push(message.text()); else logs.push(message.text()); });
  await tab.routeWebSocket(/./u, (route) => { socket = route; });
  await tab.route(`${GITHUB_WEB_ORIGIN}/**`, async (route) => {
    forms.push({ url: route.request().url(), method: route.request().method(), body: route.request().postData() ?? "" });
    // No content leaves the page where it is, as while GitHub loads.
    if (host.githubStays === true) return route.fulfill({ status: 204 });
    await route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Create GitHub App</title>" });
  });
  await tab.route(`${ORIGIN}/**`, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const json = (status: number, body: object) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (path === GITHUB_APP_STATUS_PATH) {
      // As the real host: it has no key to ask GitHub about the workflow app.
      const statuses = host.apps.map(({ kind, appId }) => kind === "checks" ? { appId, status: "selected", url: page } : { appId, status: "unverified", url: pushPage });
      return host.statusFails ? json(503, {}) : json(200, { statuses });
    }
    if (path === GITHUB_APPS_PATH) {
      if (request.method() === "GET") {
        if (host.holdsFirstList !== true) return json(200, { apps: host.apps, unreadable: host.unreadable });
        const before = { apps: [...host.apps] };
        host.holdsFirstList = false;
        answerFirstList = () => json(200, before);
        return;
      }
      const headers = await request.allHeaders();
      const body = request.postDataJSON() as Record<string, unknown>;
      posts.push({ origin: headers.origin, authorization: headers.authorization, body });
      if (body.operation === "begin") return json(200, { action: host.action ?? `${GITHUB_WEB_ORIGIN}/organizations/trig-point/settings/apps/new?state=mark`, manifest: { name: app.name } });
      if (body.operation === "remove") { host.apps = host.apps.filter(({ appId }) => appId !== body.appId); return json(200, { apps: host.apps }); }
      const answer = host.finishes!.shift()!;
      const saved = (answer.body as { app?: GitHubApp }).app ?? app;
      if (answer.status === 200 || answer.saves === true) host.apps = [...host.apps.filter(({ appId }) => appId !== saved.appId), saved];
      await json(answer.status, answer.body);
      if (answerFirstList === undefined) return;
      // Two frames, so the page has acted on the save's answer. A read it gave up on refuses a late one.
      await tab.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
      return answerFirstList().catch((error: unknown) => context.diagnostic(`first list read was given up: ${String(error)}`));
    }
    return servePage(route, path);
  });
  const section = tab.locator("#github-apps");
  const form = (kind: string) => section.getByRole("form", { name: kind });
  const create = async (kind = CHECKS) => {
    await form(kind).getByLabel("Owner").fill("Trig-Point");
    await form(kind).getByRole("button", { name: "Create GitHub app" }).click();
  };
  const row = ({ name }: GitHubApp) => section.getByRole("listitem").filter({ hasText: name });
  /** The page's own way to clear what it has loaded: a refused sign-in, "Sign in again", and back without a load. */
  const signInAgain = async () => {
    socket!.send(JSON.stringify({ type: "error", code: "access-assertion-invalid", message: "refused" }));
    await tab.getByRole("button", { name: "Sign in again" }).click();
    await tab.waitForURL(`${ORIGIN}/login**`);
    await tab.evaluate(() => history.pushState({}, "", "/settings"));
  };
  const remove = async () => {
    await section.getByRole("button", { name: "Remove" }).click();
    await section.getByRole("button", { name: "Confirm removal" }).click();
    await section.getByText("No GitHub apps").waitFor();
  };
  const finishes = () => posts.filter(({ body }) => body.operation === "finish").length;
  return { tab, section, create, form, row, posts, forms, violations, logs, signInAgain, remove, finishes };
}

const back = `${ORIGIN}/settings?code=made-up&state=mark`;

void test("a fresh install without a token offers a new GitHub app", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { tab, section, create, posts, forms } = await open(context, { apps: [] });
  await tab.goto(`${ORIGIN}/settings`);
  await section.getByText("No GitHub apps").waitFor();
  await create();
  await tab.waitForURL(`${GITHUB_WEB_ORIGIN}/**`);
  assert.deepEqual(posts.map(({ authorization, body }) => ({ authorization, body })), [{ authorization: undefined, body: { operation: "begin", kind: "checks", owner: "Trig-Point" } }]);
  assert.equal(forms.length, 1);
});

void test("the page sends GitHub's form to GitHub only, also after coming to Settings from Home", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const host: Parameters<typeof open>[1] = { apps: [] };
  const { tab, section, create, forms, violations } = await open(context, host);
  const settingsFromHome = async () => {
    await tab.goto(ORIGIN);
    await tab.getByRole("button", { name: "Menu" }).click();
    await tab.getByRole("menuitem", { name: "Settings" }).click();
    await section.getByText("No GitHub apps").waitFor();
  };
  const sent = [{
    url: `${GITHUB_WEB_ORIGIN}/organizations/trig-point/settings/apps/new?state=mark`, method: "POST",
    body: new URLSearchParams({ manifest: JSON.stringify({ name: app.name }) }).toString(),
  }];
  await settingsFromHome();
  await create();
  await tab.waitForURL(`${GITHUB_WEB_ORIGIN}/**`);
  assert.deepEqual(forms, sent);
  assert.deepEqual(violations, []);
  host.action = ELSEWHERE;
  await settingsFromHome();
  await create();
  await section.getByText("Could not start the GitHub app").waitFor();
  const refused = tab.waitForEvent("console", (message) => message.text().includes("form-action"));
  await tab.evaluate((address) => {
    const form = document.body.appendChild(document.createElement("form"));
    form.method = "post";
    form.action = address;
    form.submit();
  }, ELSEWHERE);
  await refused;
  assert.deepEqual(forms, sent);
});

void test("GitHub's way back leaves the address before the router starts, and its request names the page's origin", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { tab, section, posts } = await open(context, { apps: [], finishes: [{ status: 200, body: { app } }] });
  // The router writes history when it is created, so no write may leave the code in the address.
  await tab.addInitScript(() => {
    const replace = history.replaceState.bind(history);
    history.replaceState = (...args: Parameters<History["replaceState"]>) => {
      replace(...args);
      document.documentElement.dataset.writes = `${document.documentElement.dataset.writes ?? ""} ${location.search || "clean"}`;
    };
  });
  await tab.goto(`${ORIGIN}/settings?code=made-up&state=mark`);
  await section.getByText("GitHub app saved").waitFor();
  await section.getByText(app.name).waitFor();
  await section.getByText("Installed on chosen repositories").waitFor();
  assert.equal(tab.url(), `${ORIGIN}/settings`);
  const writes = (await tab.locator("html").getAttribute("data-writes"))!.trim().split(" ");
  assert.ok(writes.length > 1 && writes.every(write => write === "clean"), writes.join(" "));
  assert.deepEqual(posts.map(({ origin, body }) => ({ origin, body })), [{ origin: ORIGIN, body: { operation: "finish", state: "mark", code: "made-up" } }]);
});

void test("with no app saved, each kind is offered with what it is for, and the workflow app's form starts its own kind", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { tab, section, create, form, posts } = await open(context, { apps: [] });
  await tab.goto(`${ORIGIN}/settings`);
  await section.getByText("No GitHub apps").waitFor();
  await form(PUSH).getByText(HINT).waitFor();
  assert.equal(await form(CHECKS).getByRole("button", { name: "Create GitHub app" }).count(), 1);
  assert.equal(await form(CHECKS).getByText(HINT).count(), 0);
  await create(PUSH);
  await tab.waitForURL(`${GITHUB_WEB_ORIGIN}/**`);
  assert.deepEqual(posts.map(({ body }) => body), [{ operation: "begin", kind: "workflow-push", owner: "Trig-Point" }]);
});

void test("the workflow app links its install page, shows no status the host cannot know, and its removal warns only that it stays", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { tab, section, row } = await open(context, { apps: [pushApp] });
  const answered = tab.waitForResponse((response) => response.url().endsWith(GITHUB_APP_STATUS_PATH));
  await tab.goto(`${ORIGIN}/settings`);
  await answered;
  await row(pushApp).getByText(HINT).waitFor();
  assert.equal(await row(pushApp).getByRole("link", { name: "Install on GitHub" }).getAttribute("href"), `${pushPage}/installations/new`);
  assert.equal(await row(pushApp).getByText(/Status|Installed|Not installed/u).count(), 0);
  assert.equal(await row(pushApp).getByRole("button", { name: "Check again" }).count(), 0);
  await row(pushApp).getByRole("button", { name: "Remove" }).click();
  await row(pushApp).getByText("The app stays on GitHub").waitFor();
  assert.equal(await section.getByText("New commits wait where a rule requires its check").count(), 0);
});

void test("one owner's two apps each show their own row", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { tab, row } = await open(context, { apps: [app, pushApp] });
  await tab.goto(`${ORIGIN}/settings`);
  await row(app).getByText("Installed on chosen repositories").waitFor();
  await row(app).getByText(CHECKS).waitFor();
  await row(pushApp).getByText(PUSH).waitFor();
  assert.equal(await row(pushApp).getByText("Installed on chosen repositories").count(), 0);
});

void test("a failed workflow return is not taken for the same owner's checks app, and removing that one keeps the note", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { tab, section, create, row } = await open(context, { apps: [app], finishes: [{ status: 503, body: { error: "GitHub did not answer. Try again" } }] });
  await tab.goto(`${ORIGIN}/settings`);
  await create(PUSH);
  await tab.waitForURL(`${GITHUB_WEB_ORIGIN}/**`);
  await tab.goto(back);
  await row(app).getByText("Installed on chosen repositories").waitFor();
  await section.getByRole("button", { name: "Try again" }).waitFor();
  assert.equal(await section.getByRole("link", { name: "Open the app on GitHub" }).count(), 0);
  await row(app).getByRole("button", { name: "Remove" }).click();
  await section.getByRole("button", { name: "Confirm removal" }).click();
  await section.getByText("No GitHub apps").waitFor();
  assert.equal(await section.getByRole("alert").count(), 1);
  assert.equal(await section.getByRole("button", { name: "Try again" }).count(), 1);
});

void test("a later Create GitHub app does not turn a failed return's note into one about its own app", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const host: Parameters<typeof open>[1] = { apps: [app], finishes: [{ status: 503, body: { error: "GitHub did not answer. Try again" } }] };
  const { tab, section, create } = await open(context, host);
  await tab.goto(`${ORIGIN}/settings`);
  await create(PUSH);
  await tab.waitForURL(`${GITHUB_WEB_ORIGIN}/**`);
  await tab.goto(back);
  await section.getByRole("button", { name: "Try again" }).waitFor();
  host.githubStays = true;
  const sent = tab.waitForResponse((response) => response.url().startsWith(GITHUB_WEB_ORIGIN));
  await create(CHECKS);
  await sent;
  assert.equal(await section.getByRole("link", { name: "Open the app on GitHub" }).count(), 0);
  assert.equal(await section.getByRole("button", { name: "Try again" }).count(), 1);
});

void test("a note that names no app stays when an app is removed", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { tab, section, remove } = await open(context, { apps: [app], finishes: [{ status: 503, body: { error: "GitHub did not answer. Try again" } }] });
  // Nothing was started in this tab, so the return has no app to name.
  await tab.goto(back);
  await section.getByRole("button", { name: "Try again" }).waitFor();
  await remove();
  assert.equal(await section.getByRole("alert").count(), 1);
});

void test("a failed return links the owner's app settings and saves on Try again", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const host: Parameters<typeof open>[1] = { apps: [], finishes: [
    { status: 503, body: { error: "GitHub did not answer. Try again" } }, { status: 200, body: { app } },
    { status: 409, body: { error: "Start the GitHub app again" } },
  ] };
  const { tab, section, create, posts } = await open(context, host);
  await tab.goto(`${ORIGIN}/settings`);
  await create();
  await tab.waitForURL(`${GITHUB_WEB_ORIGIN}/**`);
  await tab.goto(`${ORIGIN}/settings?code=made-up&state=mark`);
  await section.getByRole("alert").filter({ hasText: "The app may already exist on GitHub" }).waitFor();
  assert.equal(await section.getByRole("link", { name: "Open GitHub app settings" }).getAttribute("href"), `${GITHUB_WEB_ORIGIN}/organizations/trig-point/settings/apps`);
  await section.getByRole("button", { name: "Try again" }).click();
  await section.getByText("GitHub app saved").waitFor();
  assert.equal(posts.length, 3);
  // A repeated answer: the code is used up and the app is saved, so the link is the app's own page.
  await tab.goto(`${ORIGIN}/settings?code=made-up&state=mark`);
  await section.getByRole("link", { name: "Open the app on GitHub" }).waitFor();
  assert.equal(await section.getByRole("link", { name: "Open the app on GitHub" }).getAttribute("href"), page);
  assert.equal(await section.getByRole("button", { name: "Try again" }).count(), 0);
  await section.getByRole("button", { name: "Remove" }).click();
  await section.getByRole("button", { name: "Confirm removal" }).click();
  await section.getByText("No GitHub apps").waitFor();
  host.finishes!.push({ status: 409, body: { error: "GitHub refused the code. Start again" } });
  await tab.goto(`${ORIGIN}/settings?code=made-up&state=mark`);
  await section.getByText("GitHub refused the code. Start again").waitFor();
  assert.equal(await section.getByRole("button", { name: "Try again" }).count(), 0);
});

void test("a saved app installs from GitHub's address, shows its reach and is removed after a warning", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { tab, section, row, posts } = await open(context, { apps: [app] });
  await tab.goto(`${ORIGIN}/settings`);
  await section.getByText("Installed on chosen repositories").waitFor();
  await row(app).getByText(CHECKS).waitFor();
  assert.equal(await section.getByRole("link", { name: "Install on GitHub" }).getAttribute("href"), `${page}/installations/new`);
  await section.getByRole("button", { name: "Check again" }).click();
  await section.getByRole("button", { name: "Remove" }).click();
  await section.getByText("The app stays on GitHub").waitFor();
  await section.getByText("New commits wait where a rule requires its check").waitFor();
  await section.getByRole("button", { name: "Confirm removal" }).click();
  await section.getByText("No GitHub apps").waitFor();
  assert.deepEqual(posts.map(({ body }) => body), [{ operation: "remove", appId: 77 }]);
});

void test("a cleared cache after a save sends the code no second time", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { tab, section, signInAgain, finishes } = await open(context, { apps: [], finishes: [{ status: 200, body: { app } }] });
  await tab.goto(back);
  await section.getByText("GitHub app saved").waitFor();
  await signInAgain();
  await section.getByText("Installed on chosen repositories").waitFor();
  assert.equal(finishes(), 1);
  assert.equal(await section.getByRole("alert").count(), 0);
});

void test("a cleared cache after a repeatable failure sends nothing until Try again", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const unanswered = { status: 503, body: { error: "GitHub did not answer. Try again" } };
  const { tab, section, signInAgain, finishes } = await open(context, { apps: [], finishes: [unanswered, { status: 200, body: { app } }] });
  await tab.goto(back);
  await section.getByRole("button", { name: "Try again" }).waitFor();
  await signInAgain();
  await section.getByText("No GitHub apps").waitFor();
  await section.getByRole("button", { name: "Try again" }).waitFor();
  assert.equal(finishes(), 1);
  await section.getByRole("button", { name: "Try again" }).click();
  await section.getByText("GitHub app saved").waitFor();
  assert.equal(finishes(), 2);
});

void test("a failed return says why, and logs it without the code", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { tab, section, logs } = await open(context, { apps: [], finishes: [{ status: 503, body: { error: "GitHub app not saved. Try again" } }] });
  await tab.goto(back);
  await section.getByRole("alert").filter({ hasText: "The app may already exist on GitHub" }).waitFor();
  assert.equal(await section.getByText("GitHub app not saved. Try again").count(), 1);
  assert.ok(logs.some(line => line.startsWith("GitHub app not saved")), logs.join("\n"));
  assert.ok(!logs.some(line => line.includes("made-up")), logs.join("\n"));
});

void test("a failed check shows the status as not confirmed", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const host: Parameters<typeof open>[1] = { apps: [app] };
  const { tab, section } = await open(context, host);
  await tab.goto(`${ORIGIN}/settings`);
  await section.getByText("Installed on chosen repositories").waitFor();
  host.statusFails = true;
  const failed = tab.waitForResponse((response) => response.url().endsWith(GITHUB_APP_STATUS_PATH) && response.status() === 503);
  await section.getByRole("button", { name: "Check again" }).click();
  await failed;
  await section.getByText("Status not confirmed").waitFor();
  assert.equal(await section.getByText("Installed on chosen repositories").count(), 0);
});

async function removedAppEndsNote(context: TestContext, answer: Answer, shown: string): Promise<void> {
  const { tab, section, create, remove } = await open(context, { apps: [], finishes: [answer] });
  await tab.goto(`${ORIGIN}/settings`);
  await create();
  await tab.waitForURL(`${GITHUB_WEB_ORIGIN}/**`);
  await tab.goto(back);
  await section.getByText(shown).waitFor();
  await remove();
  assert.equal(await section.getByText("GitHub app saved").count(), 0);
  assert.equal(await section.getByRole("alert").count(), 0);
  assert.equal(await section.getByRole("button", { name: "Try again" }).count(), 0);
}

void test("the saved note ends with its removed app", { timeout: WEB_TEST_HANG_CEILING_MS }, (context) =>
  removedAppEndsNote(context, { status: 200, body: { app } }, "GitHub app saved"));

void test("a lost answer's note ends with its removed app", { timeout: WEB_TEST_HANG_CEILING_MS }, (context) =>
  removedAppEndsNote(context, { status: 500, body: {}, saves: true }, "The app may already exist on GitHub"));

void test("a list read that started before the save does not hide the saved app", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { tab, section } = await open(context, { apps: [], finishes: [{ status: 200, body: { app } }], holdsFirstList: true });
  await tab.goto(back);
  await section.getByText("GitHub app saved").waitFor();
  await section.getByText(app.name).waitFor();
  assert.equal(await section.getByText(app.name).count(), 1);
  assert.equal(await section.getByText("No GitHub apps").count(), 0);
});

void test("a list with an unreadable vault says so instead of having no apps", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { tab, section } = await open(context, { apps: [], unreadable: ["checks"] });
  await tab.goto(`${ORIGIN}/settings`);
  const said = section.getByRole("status").filter({ hasText: "GitHub app credential store unavailable" });
  await said.getByText(CHECKS).waitFor();
  assert.equal(await said.getByText(PUSH).count(), 0);
  assert.equal(await section.getByText("No GitHub apps").count(), 0);
});
