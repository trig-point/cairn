import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PERSON_CHECK_PATH, PERSON_CHECK_UNCHANGED, PERSON_CHECK_WEB_KEY_MISSING, GITHUB_APP_STATUS_PATH, GITHUB_APPS_PATH, GITHUB_WEB_ORIGIN, type GitHubApp,
  GITHUB_ACCESS_PATH, GITHUB_ACCESS_REVISION_HEADER, GITHUB_ACCESS_SECTION_ID, LINEAR_ACCESS_SECTION_ID, LINEAR_CONNECTIONS_PATH,
  LOCAL_SIGN_IN_HEADER, LOCAL_SIGN_IN_PATH, PROVIDER_ACCOUNTS_PATH, PROVIDER_ENDPOINTS_PATH, PROVIDER_KEYS_PATH, type SignInReading } from "@cairn/contract";
import { LIFTED_STOPS_API_PATH, LIFT_PULL_REQUEST_API_PATH, LIFT_STOP_API_PATH, LIFT_TICKET_API_PATH, START_STOPS_SWITCH_API_PATH } from "@cairn/contract/lifted-stops";
import { formatEastern } from "../src/shared/easternTime.ts";
import { WEB_CONTENT_SECURITY_POLICY, WEB_REFERRER_POLICY } from "@cairn/contract/web-content-policy";
import { chromium, type Route, type WebSocketRoute } from "playwright";
import { PRODUCT_NAME } from "@cairn/contract/config-values";
import { LOCAL_SIGN_IN_STORAGE_KEY } from "../src/features/transport/localSignIn.ts";
import { webConfig } from "../src/app/config.ts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";

const ORIGIN = `https://${["cairn", "test"].join(".")}`;
const LOCAL = "http://localhost:4319";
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
async function open(context: TestContext, host: { apps: GitHubApp[]; action?: string; finishes?: Answer[]; statusFails?: boolean; holdsFirstList?: boolean; unreadable?: GitHubApp["kind"][]; githubStays?: boolean; missingPersonKey?: boolean; local?: "person" | "passphrase" | "refused"; hostMode?: SignInReading["hostMode"] }) {
  const browser = await chromium.launch();
  context.after(() => browser.close());
  const tab = await browser.newPage();
  const origin = host.local === undefined ? ORIGIN : LOCAL;
  const signIn = randomUUID();
  if (host.local !== undefined) await tab.addInitScript(({ signIn, signInKey, tokenKey, passphrase }) => {
    if (passphrase) sessionStorage.setItem(tokenKey, signIn);
    else localStorage.setItem(signInKey, signIn);
  }, { signIn, signInKey: LOCAL_SIGN_IN_STORAGE_KEY, tokenKey: webConfig.authTokenStorageKey, passphrase: host.local === "passphrase" });
  const reads: string[] = [];
  const tokenWrites: { signed: boolean; authorization: boolean; origin: string | undefined }[] = [];

  const posts: { origin: string | undefined; authorization: string | undefined; body: Record<string, unknown> }[] = [];
  const forms: { url: string; method: string; body: string }[] = [];
  const violations: string[] = [];
  const logs: string[] = [];
  let socket: WebSocketRoute | undefined;
  let answerFirstList: (() => Promise<void>) | undefined;
  const firstListReleased = Promise.withResolvers<void>();
  tab.on("console", (message) => { if (message.text().includes("form-action")) violations.push(message.text()); else logs.push(message.text()); });
  function serveLocal(route: Route, path: string, mode: NonNullable<typeof host.local>): Promise<void> | undefined {
    const request = route.request();
    const json = (status: number, body: object) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (path === LOCAL_SIGN_IN_PATH) {
      return json(200, mode === "passphrase"
        ? { mode: "passphrase", person: false }
        : { mode: "local", person: true, hostMode: host.hostMode ?? "web-address" });
    }
    if ([GITHUB_ACCESS_PATH, GITHUB_APPS_PATH, LINEAR_CONNECTIONS_PATH,
      PROVIDER_ACCOUNTS_PATH, PROVIDER_KEYS_PATH, PROVIDER_ENDPOINTS_PATH].includes(path)) {
      reads.push(path);
      if (mode === "refused") return json(403, { error: "Operator sign-in required" });
      if (path === GITHUB_ACCESS_PATH) {
        const writing = request.method() === "POST";
        if (writing) {
          return request.allHeaders().then(headers => {
            tokenWrites.push({ signed: headers[LOCAL_SIGN_IN_HEADER] === signIn, authorization: headers.authorization !== undefined, origin: headers.origin });
            return route.fulfill({ json: { rows: [{ owner: "example", expiresAt: null, status: "readable" }] },
              headers: { [GITHUB_ACCESS_REVISION_HEADER]: "revision" } });
          });
        }
        return route.fulfill({ json: { rows: [] },
          headers: { [GITHUB_ACCESS_REVISION_HEADER]: "revision" } });
      }
      if (path === LINEAR_CONNECTIONS_PATH) return json(200, {
        rows: [{ name: "work", workspace: "example", source: "settings", checkedAt: null, webhook: "none" }], writable: true,
      });
      if (path === PROVIDER_ACCOUNTS_PATH) return json(200, {
        status: "available", observedAt: "2026-01-01T00:00:00.000Z", accounts: [],
      });
      if (path === PROVIDER_KEYS_PATH) return json(200, { status: "paid", names: ["work"] });
      if (path === PROVIDER_ENDPOINTS_PATH) return json(200, { status: "available", endpoints: [] });
    }
    return undefined;
  }
  await tab.routeWebSocket(/./u, (route) => { socket = route; });
  await tab.route(`${GITHUB_WEB_ORIGIN}/**`, async (route) => {
    forms.push({ url: route.request().url(), method: route.request().method(), body: route.request().postData() ?? "" });
    // No content leaves the page where it is, as while GitHub loads.
    if (host.githubStays === true) return route.fulfill({ status: 204 });
    await route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Create GitHub App</title>" });
  });
  await tab.route(`${origin}/**`, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const json = (status: number, body: object) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    const local = host.local === undefined ? undefined : serveLocal(route, path, host.local);
    if (local !== undefined) return local;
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
      // A read the page gave up on can refuse the late answer.
      await tab.getByText(saved.name, { exact: true }).waitFor();
      await answerFirstList().catch((error: unknown) => context.diagnostic(`first list read was given up: ${String(error)}`));
      firstListReleased.resolve();
      return;
    }
    return servePage(route, path);
  });
  await tab.route(origin + PERSON_CHECK_PATH, route =>
    route.fulfill({ json: { outcome: host.missingPersonKey ? "no-web-key" : "not-local" } }));
  const section = tab.locator("#github-apps");
  const form = (kind: string) => section.getByRole("form", { name: kind });
  const create = async (kind = CHECKS) => {
    await section.getByRole("button", { name: kind === PUSH ? "Create workflow app" : "Create checks app" }).click();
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
  return { tab, section, create, form, row, posts, forms, violations, logs, signInAgain, remove, finishes, reads, tokenWrites, firstListReleased: firstListReleased.promise };
}

const back = `${ORIGIN}/settings?code=made-up&state=mark`;

void test("localhost Settings shows credential controls and saves with the sign-in header", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { tab, form, section, tokenWrites, remove } = await open(context, { apps: [pushApp], local: "person" });
  await tab.goto(`${LOCAL}/settings#github-apps`);
  const access = tab.locator(`#${GITHUB_ACCESS_SECTION_ID}`);
  await access.getByRole("button", { name: "Add organization" }).click();
  await access.getByLabel("GitHub owner").fill("example");
  await access.getByLabel("Fine-grained token").fill(randomUUID());
  await access.getByRole("button", { name: "Save", exact: true }).click();
  await access.getByText("Saved", { exact: true }).waitFor();
  assert.deepEqual(tokenWrites, [{ signed: true, authorization: false, origin: LOCAL }]);

  await section.getByText(pushApp.name, { exact: true }).waitFor();
  assert.equal(await section.getByRole("button", { name: "Create checks app" }).isEnabled(), true);
  assert.equal(await section.getByRole("button", { name: "Create workflow app" }).isEnabled(), true);
  assert.equal(await form(CHECKS).count(), 0);
  await remove();
  const linear = tab.locator(`#${LINEAR_ACCESS_SECTION_ID}`);
  await linear.getByRole("button", { name: "Add workspace" }).waitFor();
  await linear.getByText("Linear updates not set up", { exact: true }).waitFor();
  assert.equal(await linear.getByRole("button", { name: "Set up Linear updates for work" }).count(), 0);
  assert.equal(await linear.getByText("Needs a web address", { exact: true }).count(), 0);
  await tab.getByRole("button", { name: "Providers", exact: true }).click();
  const providers = tab.getByRole("region", { name: "Providers", exact: true });
  await providers.getByRole("button", { name: "Add account", exact: true }).first().waitFor();
  await providers.getByText("No endpoints", { exact: true }).waitFor();
  await providers.getByRole("region", { name: "Gemini accounts", exact: true }).waitFor();
  await providers.getByRole("region", { name: "Paid key", exact: true }).first().waitFor();
});

void test("local install Settings shows the Linear notice and keeps key setup available", { timeout: WEB_TEST_HANG_CEILING_MS }, async context => {
  const { tab } = await open(context, { apps: [], local: "person", hostMode: "local" });
  await tab.goto(`${LOCAL}/settings#linear-access`);
  const linear = tab.locator(`#${LINEAR_ACCESS_SECTION_ID}`);
  await linear.getByText("Needs a web address", { exact: true }).waitFor();
  await linear.getByRole("button", { name: "Add workspace" }).click();
  assert.ok(await linear.getByLabel("API key", { exact: true }).isEditable());
  assert.equal(await linear.getByRole("button", { name: "Set up Linear updates for work" }).count(), 0);
});

void test("Settings asks for a person with only the passphrase", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { tab, reads } = await open(context, { apps: [], local: "passphrase" });
  await tab.goto(`${LOCAL}/settings#github-apps`);
  for (const name of ["GitHub access", "GitHub apps", "Linear access"]) {
    await tab.getByRole("region", { name, exact: true }).getByText("Open this page at its public address", { exact: true }).waitFor();
  }
  await tab.getByRole("button", { name: "Providers", exact: true }).click();
  await tab.getByRole("region", { name: "Providers", exact: true }).getByText("Open this page at its public address", { exact: true }).waitFor();
  assert.deepEqual(reads, []);
});

void test("a localhost person sees refused Settings lists", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { tab, section } = await open(context, { apps: [], local: "refused" });
  await tab.goto(`${LOCAL}/settings#github-apps`);
  for (const name of ["GitHub access", "GitHub apps", "Linear access"]) {
    await tab.getByRole("region", { name, exact: true }).getByText("Operator sign-in required", { exact: true }).waitFor();
  }
  assert.equal(await section.getByRole("button", { name: "Create checks app" }).isDisabled(), true);
  await tab.getByRole("button", { name: "Providers", exact: true }).click();
  await tab.getByRole("region", { name: "Endpoints", exact: true }).getByText("Request refused", { exact: true }).waitFor();
  await tab.getByRole("region", { name: "Gemini accounts", exact: true }).getByText(/request refused/u).waitFor();
  for (const kind of ["claude", "codex", "gemini"]) {
    await tab.locator(`section[aria-labelledby="${kind}-keys-heading"]`).getByText("request refused", { exact: true }).waitFor();
  }
});

void test("a failed credential reload shows the save notice first", { timeout: WEB_TEST_HANG_CEILING_MS }, async context => {
  const { tab } = await open(context, { apps: [app], local: "person" });
  const cases = [
    { title: "GitHub access", path: GITHUB_ACCESS_PATH, error: "GitHub access save unconfirmed", notice: "Save unconfirmed" },
    { title: "GitHub apps", path: GITHUB_APPS_PATH, error: "GitHub app not removed", notice: "GitHub app not removed" },
    { title: "Linear access", path: LINEAR_CONNECTIONS_PATH, error: "Linear connection save unconfirmed", notice: "Save unconfirmed" },
  ];
  for (const { path, error } of cases) {
    let sent = false;
    await tab.route(LOCAL + path, async route => {
      if (route.request().method() === "POST") {
        sent = true;
        return route.fulfill({ status: 503, json: { error } });
      }
      if (sent) return route.fulfill({ status: 403, json: { error: "Operator sign-in required" } });
      if (path !== GITHUB_ACCESS_PATH) return route.fallback();
      return route.fulfill({ headers: { [GITHUB_ACCESS_REVISION_HEADER]: "revision" },
        json: { rows: [{ owner: "example", expiresAt: null, status: "readable" }] } });
    });
  }
  await tab.goto(`${LOCAL}/settings#github-apps`);
  for (const { title, notice } of cases) {
    const section = tab.getByRole("region", { name: title, exact: true });
    await section.getByRole("button", { name: "Remove", exact: true }).click();
    await section.getByRole("button", { name: "Confirm removal" }).click();
    await section.getByText(notice, { exact: true }).waitFor();
    await section.getByRole("button", { name: "Reload" }).click();
    await section.getByText("Operator sign-in required", { exact: true }).waitFor();
    const notices = section.getByRole("status").filter({ hasText: /^(Save unconfirmed|GitHub app not removed|Operator sign-in required)$/u });
    assert.deepEqual(await notices.allTextContents(), [notice, "Operator sign-in required"], title);
  }
});

void test("a fresh install without a token offers a new GitHub app", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { tab, section, create, posts, forms } = await open(context, { apps: [] });
  await tab.goto(`${ORIGIN}/settings#github-apps`);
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
    await tab.getByRole("button", { name: "GitHub & Linear", exact: true }).click();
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
  const { tab, section, form, posts } = await open(context, { apps: [] });
  await tab.goto(`${ORIGIN}/settings#github-apps`);
  await section.getByText("No GitHub apps").waitFor();
  assert.equal(await form(PUSH).count(), 0);
  await section.getByRole("button", { name: "Create workflow app" }).click();
  await form(PUSH).getByText(HINT).waitFor();
  assert.equal(await form(CHECKS).count(), 0);
  await form(PUSH).getByLabel("Owner").fill("Trig-Point");
  await form(PUSH).getByRole("button", { name: "Create GitHub app" }).click();
  await tab.waitForURL(`${GITHUB_WEB_ORIGIN}/**`);
  assert.deepEqual(posts.map(({ body }) => body), [{ operation: "begin", kind: "workflow-push", owner: "Trig-Point" }]);
});

void test("the workflow app links its install page, shows no status the host cannot know, and its removal warns only that it stays", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { tab, section, row } = await open(context, { apps: [pushApp] });
  const answered = tab.waitForResponse((response) => response.url().endsWith(GITHUB_APP_STATUS_PATH));
  await tab.goto(`${ORIGIN}/settings#github-apps`);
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
  await tab.goto(`${ORIGIN}/settings#github-apps`);
  await row(app).getByText("Installed on chosen repositories").waitFor();
  await row(app).getByText(CHECKS).waitFor();
  await row(pushApp).getByText(PUSH).waitFor();
  assert.equal(await row(pushApp).getByText("Installed on chosen repositories").count(), 0);
});

void test("a failed workflow return is not taken for the same owner's checks app, and removing that one keeps the note", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { tab, section, create, row } = await open(context, { apps: [app], finishes: [{ status: 503, body: { error: "GitHub did not answer. Try again" } }] });
  await tab.goto(`${ORIGIN}/settings#github-apps`);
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
  await tab.goto(`${ORIGIN}/settings#github-apps`);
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
  await tab.goto(`${ORIGIN}/settings#github-apps`);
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
  await tab.goto(`${ORIGIN}/settings#github-apps`);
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
  await tab.goto(`${ORIGIN}/settings#github-apps`);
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
  await tab.goto(`${ORIGIN}/settings#github-apps`);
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
  const { tab, section, firstListReleased } = await open(context, { apps: [], finishes: [{ status: 200, body: { app } }], holdsFirstList: true, local: "person" });
  await tab.goto(back.replace(ORIGIN, LOCAL));
  await section.getByText("GitHub app saved").waitFor();
  await firstListReleased;
  assert.equal(await section.getByText(app.name).count(), 1);
  assert.equal(await section.getByText("No GitHub apps").count(), 0);
});

void test("a list with an unreadable vault says so instead of having no apps", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { tab, section } = await open(context, { apps: [], unreadable: ["checks"] });
  await tab.goto(`${ORIGIN}/settings#github-apps`);
  const said = section.getByRole("status").filter({ hasText: "GitHub app credential store unavailable" });
  await said.getByText(CHECKS).waitFor();
  assert.equal(await said.getByText(PUSH).count(), 0);
  assert.equal(await section.getByText("No GitHub apps").count(), 0);
  assert.equal(await section.getByRole("button", { name: "Create checks app" }).isDisabled(), true);
  assert.equal(await section.getByRole("button", { name: "Create workflow app" }).isEnabled(), true);
});


void test("cancelling GitHub app confirmation keeps the app and shows what happened", { timeout: WEB_TEST_HANG_CEILING_MS }, async context => {
  const { tab, row, section, posts } = await open(context, { apps: [app], missingPersonKey: true });
  await tab.goto(`${ORIGIN}/settings#github-apps`);
  await row(app).getByRole("button", { name: "Remove" }).click();
  const confirm = row(app).getByRole("button", { name: "Confirm removal" });
  await confirm.click();
  const dialog = tab.getByRole("dialog", { name: "Confirm removing this GitHub app." });
  assert.equal(await dialog.getByRole("status").textContent(), PERSON_CHECK_WEB_KEY_MISSING);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  const notice = section.getByText(PERSON_CHECK_UNCHANGED, { exact: true }).or(section.getByText("Removed", { exact: true }));
  assert.equal(await notice.textContent(), PERSON_CHECK_UNCHANGED);
  assert.deepEqual(posts, []);
  assert.equal(await row(app).count(), 1);
  await tab.waitForFunction(() => document.activeElement?.textContent === "Confirm removal");
});

void test("stop confirmation works inside both lift dialogs and the start switch can save", { timeout: WEB_TEST_HANG_CEILING_MS }, async context => {
  const { tab } = await open(context, { apps: [], missingPersonKey: true });
  const startStops = { state: "off", at: null, by: null };
  const holds = { holds: [{ text: "Needs review", liftable: true }], unread: [], lifted: [], digest: "digest" };
  const routeJson = (path: string, body: object) => tab.route(url => url.pathname === path, route => route.fulfill({ json: body }));
  const refetch = Promise.withResolvers<void>();
  const reading = { startStops, starts: "read", liftsState: "read", waiting: [], waitingPullRequests: [], lifts: [] };
  let held = false;
  await tab.route(url => url.pathname === LIFTED_STOPS_API_PATH, async route => {
    if (held) await refetch.promise;
    await route.fulfill({ json: reading });
  });
  context.after(() => refetch.resolve());
  await routeJson(LIFT_TICKET_API_PATH, { ...holds, ticket: "CAI-1", subject: { kind: "start", connectionId: "work", issueId: "issue" } });
  await routeJson(LIFT_PULL_REQUEST_API_PATH, { ...holds, repository: "owner/repo", number: 7,
    subject: { kind: "merge", repository: "owner/repo", number: 7, targetBranch: "main", commit: "a".repeat(40) } });
  let lifts = 0;
  let posted = Promise.withResolvers<void>();
  let releaseLift = Promise.withResolvers<void>();
  await tab.route(url => url.pathname === LIFT_STOP_API_PATH, async route => {
    lifts++;
    posted.resolve();
    await releaseLift.promise;
    await route.fulfill({ json: {} });
  });
  await tab.route(url => url.pathname === START_STOPS_SWITCH_API_PATH, route => {
    reading.startStops = { ...startStops, state: "on" };
    return route.fulfill({ json: { startStops: reading.startStops } });
  });
  await tab.goto(`${ORIGIN}/settings#github-apps`);
  await tab.getByRole("button", { name: "Safety & Access", exact: true }).click();
  const toggle = tab.getByRole("switch", { name: "Refuse starts that have to wait" });
  await tab.route(ORIGIN + PERSON_CHECK_PATH, route => route.fulfill({ status: 302, headers: { location: ORIGIN + "/login" } }), { times: 1 });
  await toggle.click();
  await tab.getByText("Sign in again", { exact: true }).waitFor();
  await tab.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Refuse starts that have to wait");
  await toggle.click();
  const startPrompt = tab.getByRole("dialog", { name: "Confirm turning start stops on." });
  await startPrompt.getByRole("button", { name: "Cancel" }).waitFor();
  held = true;
  await startPrompt.getByRole("button", { name: "Cancel" }).click();
  await tab.getByText(PERSON_CHECK_UNCHANGED).waitFor();
  assert.equal(await toggle.isDisabled(), true);
  refetch.resolve();
  await tab.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Refuse starts that have to wait");
  await toggle.click();
  await startPrompt.getByRole("button", { name: "Continue" }).click();
  await tab.waitForFunction(() => document.activeElement?.matches('input[role="switch"]:checked') === true);

  await tab.goto(`${ORIGIN}/operator-asks`);
  for (const [name, value, index] of [["Ticket key", "CAI-1", 0], ["Pull request", "owner/repo#7", 1]] as const) {
    await tab.getByLabel(name, { exact: true }).fill(value);
    await tab.getByRole("button", { name: "Check", exact: true }).nth(index).click();
    const outer = tab.getByRole("dialog", { name: `Lift stops on ${value}` });
    await outer.getByLabel("Reason").fill("Confirmed");
    await outer.getByRole("button", { name: "Lift" }).click();
    const prompt = tab.getByRole("dialog", { name: /^Confirm lifting/u });
    await prompt.getByRole("button", { name: "Continue" }).waitFor();
    await tab.mouse.click(5, 5);
    assert.equal(await prompt.isVisible(), true);
    await tab.keyboard.press("Escape");
    assert.equal(await outer.getByLabel("Reason").inputValue(), "Confirmed");
    await outer.getByText(PERSON_CHECK_UNCHANGED).waitFor();
    await outer.getByRole("button", { name: "Lift" }).click();
    const finished = tab.waitForEvent("requestfinished", request => new URL(request.url()).pathname === LIFT_STOP_API_PATH);
    await prompt.getByRole("button", { name: "Continue" }).click();
    await posted.promise;
    await tab.keyboard.press("Escape");
    try { await outer.waitFor({ state: "hidden" }); }
    finally { releaseLift.resolve(); }
    await finished;
    posted = Promise.withResolvers<void>();
    releaseLift = Promise.withResolvers<void>();
  }
  assert.equal(lifts, 2);
});

void test("closing either lift form while confirmation loads leaves no prompt or write", { timeout: WEB_TEST_HANG_CEILING_MS }, async context => {
  const { tab } = await open(context, { apps: [] });
  const holds = { holds: [{ text: "Needs review", liftable: true }], unread: [], lifted: [], digest: "digest" };
  const routeJson = (path: string, body: object) => tab.route(url => url.pathname === path, route => route.fulfill({ json: body }));
  await routeJson(LIFTED_STOPS_API_PATH, { startStops: { state: "off", at: null, by: null }, starts: "read", liftsState: "read",
    waiting: [], waitingPullRequests: [], lifts: [] });
  await routeJson(LIFT_TICKET_API_PATH, { ...holds, ticket: "CAI-1", subject: { kind: "start", connectionId: "work", issueId: "issue" } });
  await routeJson(LIFT_PULL_REQUEST_API_PATH, { ...holds, repository: "owner/repo", number: 7,
    subject: { kind: "merge", repository: "owner/repo", number: 7, targetBranch: "main", commit: "a".repeat(40) } });
  let writes = 0;
  await tab.route(url => url.pathname === LIFT_STOP_API_PATH, route => { writes++; return route.fulfill({ json: {} }); });
  await tab.goto(`${ORIGIN}/operator-asks`);
  for (const [name, value, index] of [["Ticket key", "CAI-1", 0], ["Pull request", "owner/repo#7", 1]] as const) {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await tab.route(url => url.pathname === PERSON_CHECK_PATH, async route => {
      started.resolve();
      await release.promise;
      await route.fulfill({ json: { outcome: "no-web-key" } });
    }, { times: 1 });
    const isQuestion = (request: import("playwright").Request) => new URL(request.url()).pathname === PERSON_CHECK_PATH;
    const settled = Promise.race([
      tab.waitForEvent("requestfailed", isQuestion).then(() => "aborted"),
      tab.waitForEvent("requestfinished", isQuestion).then(() => "finished"),
    ]);
    await tab.getByLabel(name, { exact: true }).fill(value);
    await tab.getByRole("button", { name: "Check", exact: true }).nth(index).click();
    const outer = tab.getByRole("dialog", { name: `Lift stops on ${value}` });
    await outer.getByLabel("Reason").fill("Confirmed");
    await outer.getByRole("button", { name: "Lift" }).click();
    await started.promise;
    await tab.keyboard.press("Escape");
    release.resolve();
    assert.equal(await settled, "aborted");
    assert.equal(await tab.getByRole("dialog").count(), 0);
  }
  assert.equal(writes, 0);
});

void test("GitHub app confirmation shows the pending activation time and asks to sign in after a redirect", { timeout: WEB_TEST_HANG_CEILING_MS }, async context => {
  const { tab, section, row, posts } = await open(context, { apps: [app] });
  const activatesAt = Date.parse("2026-12-31T18:00:00Z");
  await tab.route(ORIGIN + PERSON_CHECK_PATH, route => route.fulfill({ json: { outcome: "no-web-key", pending: { activatesAt } } }), { times: 1 });
  await tab.goto(`${ORIGIN}/settings#github-apps`);
  await row(app).getByRole("button", { name: "Remove" }).click();
  const confirm = row(app).getByRole("button", { name: "Confirm removal" });
  await confirm.click();
  const dialog = tab.getByRole("dialog", { name: "Confirm removing this GitHub app." });
  assert.equal(await dialog.getByRole("status").textContent(), `A device key is waiting to take effect at ${formatEastern(new Date(activatesAt).toISOString())}.`);
  assert.equal(await dialog.getByRole("button", { name: "Set up device key" }).count(), 0);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await tab.route(ORIGIN + PERSON_CHECK_PATH, route => route.fulfill({ status: 302, headers: { location: ORIGIN + "/login" } }), { times: 1 });
  await confirm.click();
  assert.equal(await section.getByText("Sign in again", { exact: true }).textContent(), "Sign in again");
  assert.deepEqual(posts, []);
});

void test("a malformed GitHub return reaches the host and clears its unusable code", { timeout: WEB_TEST_HANG_CEILING_MS }, async context => {
  const { tab, section, posts } = await open(context, { apps: [], finishes: [{ status: 400, body: { error: "Invalid GitHub app request" } }] });
  await tab.goto(`${ORIGIN}/settings?code=made-up`);
  assert.equal(await section.getByText("Invalid GitHub app request", { exact: true }).textContent(), "Invalid GitHub app request");
  assert.equal(await section.getByRole("button", { name: "Try again" }).count(), 0);
  assert.deepEqual(posts.map(({ body }) => body), [{ operation: "finish", state: "", code: "made-up" }]);
});
