import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { LANE_TEMPLATES_PATH, LOCAL_SIGN_IN_END_PATH, LOCAL_SIGN_IN_HEADER, LOCAL_SIGN_IN_PATH, LOCAL_SIGN_IN_SUBPROTOCOL_PREFIX, LOCAL_SIGN_IN_USE_PATH, SIDECAR_HEALTHZ_PATH } from "@cairn/contract";
import { chromium, type Page } from "playwright";
import { startSignIn } from "../src/app/startSignIn.ts";
import { USE_REPORT_INTERVAL_MS, endLocalSignIn, readLocalSignIn, redeemSignInCode, reportSignInUse, signedFetch, takeSignInCode } from "../src/features/transport/localSignIn.ts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";

const ORIGIN = "http://localhost:4319";
const SIGN_IN = "the-sign-in";
const USED = "Code used or expired. Run cairn open.";

function memory(...held: string[]) {
  const values = new Map(held.map((signIn) => ["cairn.sign-in", signIn]));
  return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } };
}
type Answer = () => Response | Promise<Response>;
/** A host that gives these answers in turn, and the last one from then on. */
function host(...answers: Answer[]) {
  const asked: [string, string | null][] = [];
  const send: typeof fetch = (input, init) => {
    asked.push([`${init?.method ?? "GET"} ${input as string}`, new Headers(init?.headers).get(LOCAL_SIGN_IN_HEADER)]);
    return Promise.resolve((answers.length > 1 ? answers.shift()! : answers[0]!)());
  };
  return { asked, send };
}
const json = (body: object, status = 200): Answer => () => Response.json(body, { status });
const gone: Answer = () => Promise.reject(new TypeError("Failed to fetch"));

void test("the address gives up its code before anything else, and only the sign-in address does", () => {
  const replaced: string[] = [];
  const take = (pathname: string, hash: string) => takeSignInCode({ pathname, hash, search: "" }, (path) => replaced.push(path));
  assert.deepEqual([take("/signin", "#code=one-time"), take("/signin", ""), take("/corpus", "#code=heading")], ["one-time", undefined, undefined]);
  assert.deepEqual(replaced, ["/", "/"]);
});

void test("a code is traded once; a refused one, a silent host and a browser that keeps nothing each say why", async () => {
  const storage = memory();
  const { asked, send } = host(json({ signIn: SIGN_IN }), json({ error: USED }, 401), gone);
  assert.deepEqual(await redeemSignInCode("one-time", send, storage), { signIn: SIGN_IN });
  assert.equal(readLocalSignIn(storage), SIGN_IN);
  assert.deepEqual(await redeemSignInCode("one-time", send, storage), { problem: USED });
  assert.deepEqual(await redeemSignInCode("late", send, storage), { problem: "No answer. Run cairn open." });
  assert.equal(readLocalSignIn(storage), SIGN_IN, "a refused code leaves the sign-in that this browser has");
  const full = { ...memory(), setItem: () => { throw new DOMException("full", "QuotaExceededError"); } };
  assert.deepEqual(await redeemSignInCode("unspent", send, full), { problem: "This browser can't keep the sign-in" });
  assert.equal(asked.length, 3, "a browser that keeps nothing uses up no code");
});

void test("the sign-in goes to the page's own address only, and never beside the passphrase", async () => {
  const seen: (string | null)[][] = [];
  const send: typeof fetch = (_input, init) => {
    const headers = new Headers(init?.headers);
    seen.push([headers.get(LOCAL_SIGN_IN_HEADER), headers.get("authorization")]);
    return Promise.resolve(new Response());
  };
  const signed = signedFetch(send, ORIGIN, () => SIGN_IN);
  const authorization = "Bearer passphrase";
  await signed("/api/linear/team-keys", { headers: { authorization } });
  await signed("http://localhost:4320/api", { headers: { authorization } });
  await signed(LOCAL_SIGN_IN_END_PATH, { headers: { [LOCAL_SIGN_IN_HEADER]: "an-older-one" } });
  assert.deepEqual(seen, [[SIGN_IN, null], [null, authorization], ["an-older-one", null]]);
});

void test("the page takes from the host how it signs people in, and only the host's 401 ends a sign-in", async () => {
  const edge: Answer = () => new Response("<h1>Bad gateway</h1>", { status: 503, headers: { "content-type": "text/html" } });
  const start = async (tunnelServed: boolean, held: string[], ...answers: Answer[]) => {
    const storage = memory(...held);
    const said: string[] = [];
    const auth = await startSignIn({ code: undefined, tunnelServed, developing: false, onWaiting: (text) => said.push(text), send: host(...answers).send, storage, wait: () => Promise.resolve() });
    return { auth, said, kept: readLocalSignIn(storage) };
  };
  const local = json({ mode: "local", person: true });
  assert.deepEqual(await start(false, [SIGN_IN], local), { auth: { signInMode: "local", localSignIn: SIGN_IN }, said: [], kept: SIGN_IN });
  assert.deepEqual(await start(false, [SIGN_IN], json({ error: "Signed out" }, 401), json({ mode: "local", person: false })),
    { auth: { signInMode: "local", signInNotice: "Signed out. Run cairn open." }, said: [], kept: undefined });
  assert.deepEqual(await start(false, [SIGN_IN], gone, edge, json({ error: "not valid" }, 503), local),
    { auth: { signInMode: "local", localSignIn: SIGN_IN }, said: ["No answer from the host", "No answer from the host", "The host can't read its sign-ins"], kept: SIGN_IN });
  // With a domain: as before when the host says so, and also while it says nothing.
  assert.deepEqual((await start(true, [], json({ mode: "access", person: true }))).auth, { signInMode: "access", accessSession: true });
  assert.deepEqual((await start(true, [], gone)).auth, { accessSession: true });
  // HTTPS alone is no Cloudflare, and Cloudflare's host at its local address knows no person.
  assert.deepEqual((await start(true, [SIGN_IN], json({ mode: "passphrase", person: false }))), { auth: { signInMode: "passphrase" }, said: [], kept: undefined });
  assert.deepEqual((await start(false, [], json({ mode: "access", person: false }))).auth, { signInMode: "access" });
});

void test("a real click or key press reports use once an hour; nothing else does, and a lost report is sent again", async () => {
  const page = new EventTarget();
  let now = 0;
  const { asked, send } = host(gone, json({}));
  // Only the browser itself can make a trusted event.
  const act = async (name: string, isTrusted = true) => {
    page.dispatchEvent(Object.defineProperty(new Event(name), "isTrusted", { value: isTrusted }));
    await new Promise((done) => { setImmediate(done); });
  };
  const stop = reportSignInUse(page as never, SIGN_IN, send, () => now);
  for (const name of ["online", "visibilitychange", "message"]) await act(name);
  await act("pointerdown", false);
  assert.deepEqual(asked, []);
  await act("pointerdown");
  await act("keydown");
  await act("keydown");
  assert.deepEqual(asked, [[`POST ${LOCAL_SIGN_IN_USE_PATH}`, SIGN_IN], [`POST ${LOCAL_SIGN_IN_USE_PATH}`, SIGN_IN]]);
  now += USE_REPORT_INTERVAL_MS;
  await act("pointerdown");
  assert.equal(asked.length, 3);
  stop();
  now += USE_REPORT_INTERVAL_MS;
  await act("pointerdown");
  assert.equal(asked.length, 3);
});

void test("signing out says when the host did not save it", async () => {
  const lines = await Promise.all([json({}), json({ error: "Signed out" }, 401), json({ error: "not saved" }, 503), gone].map((answer) => endLocalSignIn(SIGN_IN, host(answer).send)));
  const unsaved = "Signed out here. The host didn't save it.";
  assert.deepEqual(lines, ["Signed out. Run cairn open.", "Signed out. Run cairn open.", unsaved, unsaved]);
});

const dist = fileURLToPath(new URL("../dist/", import.meta.url));
const TYPES = new Map([[".js", "text/javascript"], [".css", "text/css"], [".svg", "image/svg+xml"]]);

/** The built page in one browser, with a played host that signs browsers in itself. */
async function browserAtHost(context: TestContext) {
  const browser = await chromium.launch();
  context.after(() => browser.close());
  const session = await browser.newContext();
  session.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  const codes = new Set(["one-time", "second"]);
  let live = false;
  let silent = false;
  let versionHeld = false;
  const requests: { path: string; signIn: string | undefined; authorization: string | undefined }[] = [];
  const sockets: string[][] = [];
  await session.routeWebSocket(/./u, (socket) => { sockets.push(socket.protocols()); });
  await session.route(`${ORIGIN}/**`, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (extname(path) !== "") return route.fulfill({ contentType: TYPES.get(extname(path)) ?? "application/octet-stream", body: await readFile(join(dist, path)) });
    if (request.isNavigationRequest()) return route.fulfill({ contentType: "text/html", body: await readFile(join(dist, "index.html")) });
    if (silent) return route.abort("connectionrefused");
    const headers = await request.allHeaders();
    const signIn = headers[LOCAL_SIGN_IN_HEADER];
    const at = `${request.method()} ${path}`;
    requests.push({ path: at, signIn, authorization: headers.authorization });
    if (at === `POST ${LOCAL_SIGN_IN_PATH}`) {
      if (!codes.delete((request.postDataJSON() as { code: string }).code)) return route.fulfill({ status: 401, json: { error: USED } });
      live = true;
      return route.fulfill({ json: { signIn: SIGN_IN } });
    }
    if (signIn !== undefined && !live) return route.fulfill({ status: 401, json: { error: "Signed out" } });
    if (at === `GET ${LOCAL_SIGN_IN_PATH}`) return route.fulfill({ json: { mode: "local", person: signIn !== undefined } });
    if (at === `POST ${LOCAL_SIGN_IN_END_PATH}`) live = false;
    if (path === SIDECAR_HEALTHZ_PATH) return versionHeld ? undefined : route.fulfill({ json: { version: "1.2.3" } });
    return route.fulfill({ json: {} });
  });
  /** The host stops answering, or answers again without the sign-in. */
  const change = (to: "silent" | "ended") => {
    silent = to === "silent";
    live = false;
  };
  return { tab: () => session.newPage(), change, holdVersion: () => { versionHeld = true; }, requests, sockets, sent: (path: string) => requests.filter((request) => request.path === path).length };
}
/** A refused socket: a played one can't send the error event that the browser sends then. */
const REFUSED_SOCKET = { content: `window.WebSocket = class {
  constructor() { queueMicrotask(() => { this.onerror(new Event("error")); this.onclose(new CloseEvent("close")); }); }
  close() {}
};` };
const signedOut = (tab: Page) => tab.getByRole("alert").getByText("Signed out. Run cairn open.");
const menu = (tab: Page) => tab.getByRole("button", { name: "Menu" });

void test("the code signs this browser in, every sender carries the sign-in, and Sign out ends it in every tab", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { tab: newTab, requests, sockets, sent } = await browserAtHost(context);
  const tab = await newTab();
  await tab.goto(`${ORIGIN}/signin#code=one-time`);
  await menu(tab).waitFor();
  assert.deepEqual([tab.url(), await tab.evaluate(() => history.length)], [`${ORIGIN}/`, 2], "about:blank and the cleared address");
  const other = await newTab();
  // It holds the passphrase too, and its page asks through the shared request helpers.
  await other.addInitScript(() => sessionStorage.setItem("cairn.auth.token", "passphrase"));
  const listed = other.waitForRequest(`**${LANE_TEMPLATES_PATH}`);
  await other.goto(`${ORIGIN}/agents/new`);
  await listed;
  assert.equal(sent(`POST ${LOCAL_SIGN_IN_USE_PATH}`), 0, "loading the page is no use");
  const reported = tab.waitForResponse(`**${LOCAL_SIGN_IN_USE_PATH}`);
  await menu(tab).click();
  await reported;
  const before = requests.findIndex(({ path }) => path === `POST ${LOCAL_SIGN_IN_PATH}`);
  assert.deepEqual(requests.slice(before + 1).filter(({ signIn, authorization }) => signIn !== SIGN_IN || authorization !== undefined), []);
  assert.deepEqual(sockets.map((protocols) => protocols.filter((name) => name.startsWith(LOCAL_SIGN_IN_SUBPROTOCOL_PREFIX))), sockets.map(() => [`${LOCAL_SIGN_IN_SUBPROTOCOL_PREFIX}${SIGN_IN}`]));
  assert.ok(sockets.length >= 2);

  await tab.getByRole("menuitem", { name: "Sign out" }).click();
  for (const page of [tab, other]) {
    await signedOut(page).waitFor();
    assert.equal(await page.evaluate(() => localStorage.length === 0 || localStorage.getItem("cairn.sign-in") === null), true);
  }
  assert.equal(sent(`POST ${LOCAL_SIGN_IN_END_PATH}`), 1);
  await tab.getByLabel("Code").fill("one-time");
  await tab.getByRole("button", { name: "Sign in", exact: true }).first().click();
  await tab.getByText(USED).waitFor();
  assert.doesNotMatch(await tab.locator("main").innerText(), /Cloudflare/u);
});

void test("an outage signs nobody out; the host's 401 does, and says how to come back", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { tab: newTab, change, requests, sent } = await browserAtHost(context);
  const tab = await newTab();
  await tab.clock.install();
  await tab.addInitScript(REFUSED_SOCKET);
  await tab.goto(`${ORIGIN}/signin#code=one-time`);
  await menu(tab).waitFor();
  let unanswered = 0;
  tab.on("requestfailed", (request) => { if (new URL(request.url()).pathname === LOCAL_SIGN_IN_PATH) unanswered += 1; });
  change("silent");
  while (unanswered < 2) await tab.clock.runFor(1_000);
  assert.deepEqual([await menu(tab).isVisible(), await tab.evaluate(() => localStorage.getItem("cairn.sign-in"))], [true, SIGN_IN]);
  change("ended");
  while (!await signedOut(tab).isVisible()) await tab.clock.runFor(1_000);
  assert.equal(await tab.evaluate(() => localStorage.getItem("cairn.sign-in")), null);
  assert.equal(sent(`POST ${LOCAL_SIGN_IN_END_PATH}`), 0, "the page only learned it");
  assert.equal(requests.some(({ authorization }) => authorization !== undefined), false);
});

/** Reads the host's version in Settings, lets `end` end the sign-in, and signs in again without a reload. Returns how often Settings still shows the version, which the host now keeps back. */
async function versionsKept(context: TestContext, end: (host: Awaited<ReturnType<typeof browserAtHost>>, tab: Page) => Promise<void>, socket?: typeof REFUSED_SOCKET): Promise<number> {
  const played = await browserAtHost(context);
  const tab = await played.tab();
  await tab.clock.install();
  if (socket !== undefined) await tab.addInitScript(socket);
  const openSettings = async () => {
    await menu(tab).click();
    await tab.getByRole("menuitem", { name: "Settings" }).click();
    await tab.getByRole("heading", { name: "GitHub access" }).waitFor();
  };
  await tab.goto(`${ORIGIN}/signin#code=one-time`);
  await openSettings();
  const version = tab.getByText("v1.2.3");
  await version.waitFor();
  played.holdVersion();
  await end(played, tab);
  await signedOut(tab).waitFor();
  await tab.getByLabel("Code").fill("second");
  await tab.getByRole("button", { name: "Sign in", exact: true }).first().click();
  await openSettings();
  return version.count();
}

void test("a sign-in that the host ended takes along what the page had read", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const end: Parameters<typeof versionsKept>[1] = async ({ change }, tab) => {
    change("ended");
    while (!await signedOut(tab).isVisible()) await tab.clock.runFor(1_000);
  };
  assert.equal(await versionsKept(context, end, REFUSED_SOCKET), 0);
});

void test("a sign-out in another tab takes along what this page had read", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  assert.equal(await versionsKept(context, async ({ tab: newTab }) => {
    const other = await newTab();
    await other.goto(`${ORIGIN}/`);
    await menu(other).click();
    await other.getByRole("menuitem", { name: "Sign out" }).click();
  }), 0);
});
