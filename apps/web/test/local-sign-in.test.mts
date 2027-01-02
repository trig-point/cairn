import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer, type RequestListener } from "node:http";
import { extname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { PERSON_CHECK_FIRST_KEY_SAVED, PERSON_CHECK_RECOVERY_SAVED, LANE_TEMPLATES_PATH, LOCAL_SIGN_IN_END_OTHER_PATH, LOCAL_SIGN_IN_END_PATH, LOCAL_SIGN_IN_LIST_CAPABILITY, LOCAL_SIGN_IN_LIST_PATH, PROTOCOL_VERSION_MAX, PROTOCOL_VERSION_MIN, type LocalSignInRow, LOCAL_SIGN_IN_HEADER, LOCAL_SIGN_IN_PATH, LOCAL_SIGN_IN_REPAIR, LOCAL_SIGN_IN_SUBPROTOCOL_PREFIX, LOCAL_SIGN_IN_USE_PATH, SIDECAR_HEALTHZ_PATH } from "@cairn/contract";
import { GITHUB_ACCESS_PATH, GITHUB_ACCESS_REVISION_HEADER, LANE_MODEL_SETTINGS_PATH, LANE_MODEL_SETTINGS_UNSET,
  LINEAR_CONNECTIONS_PATH, type LinearConnectionsResponse, type SignInReading } from "@cairn/contract";
import { chromium, type Page, type Route, type WebSocketRoute } from "playwright";
import { webConfig } from "../src/app/config.ts";
import { signOut } from "../src/app/signOut.ts";
import { signedInAs, startSignIn } from "../src/app/startSignIn.ts";
import { USE_REPORT_INTERVAL_MS, endLocalSignIn, readHostSignIn, readLocalSignIn, redeemSignInCode, reportSignInUse, retryPendingSignOuts, signedFetch, takeSignInCode } from "../src/features/transport/localSignIn.ts";
import { WEB_TEST_HANG_CEILING_MS, closeStaticServer, listeningPort } from "./support/smoke-runtime.mts";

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

void test("an already signed-in browser keeps the replacement saved notice", async () => {
  for (const answer of [json({ error: PERSON_CHECK_RECOVERY_SAVED }), json({ error: PERSON_CHECK_FIRST_KEY_SAVED }),
    json({ error: USED }, 401), json({ error: "Key answer refused" }, 403)]) {
    const storage = memory(SIGN_IN);
    const expected = await (await answer()).json() as { error: string };
    const { send } = host(answer, json({ mode: "local", person: true }));
    const auth = await startSignIn({ code: "recovery-code", tunnelServed: false, developing: false, onWaiting: () => undefined, send, storage });
    assert.equal(auth.localSignIn, SIGN_IN);
    assert.equal(auth.signInNotice, expected.error);
  }
});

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

void test("a new code stores its sign-in before ending the previous one", async () => {
  const storage = memory(SIGN_IN);
  const replacement = "new-sign-in";
  let ended = false;
  const send: typeof fetch = (input, init) => {
    if (input === LOCAL_SIGN_IN_PATH) return Promise.resolve(Response.json({ signIn: replacement }));
    assert.equal(new Headers(init?.headers).get(LOCAL_SIGN_IN_HEADER), SIGN_IN);
    assert.equal(readLocalSignIn(storage), replacement);
    ended = true;
    return Promise.resolve(Response.json({}));
  };
  assert.deepEqual(await redeemSignInCode("new-code", send, storage), { signIn: replacement });
  assert.equal(readLocalSignIn(storage), replacement);
  assert.ok(ended);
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

void test("requests with sign-in material stop at a redirect and preserve manual mode", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const listen = async (handle: RequestListener): Promise<string> => {
    const server = createServer(handle);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    context.after(() => closeStaticServer(server));
    return `http://127.0.0.1:${listeningPort(server)}`;
  };
  const received: string[] = [];
  const target = await listen((request, response) => {
    received.push(request.url ?? "/");
    response.setHeader("content-type", "application/json");
    response.end("{}");
  });
  const origin = await listen((request, response) => {
    response.writeHead(307, { location: `${target}${request.url}` }).end();
  });
  const send: typeof fetch = (input, init) => fetch(typeof input === "string" ? new URL(input, origin) : input, init);
  const signed = signedFetch(send, origin, () => SIGN_IN);
  const ordinary = signed("/settings");
  const manual = signed(new Request(`${origin}/settings`, { redirect: "manual" }));
  const code = redeemSignInCode("test-code", send, memory());
  const end = endLocalSignIn(SIGN_IN, send, memory(SIGN_IN));
  const page = new EventTarget();
  const reported = Promise.withResolvers<unknown>();
  const stop = reportSignInUse(page as never, SIGN_IN, (input, init) => {
    const request = send(input, init);
    void request.then(reported.resolve, reported.resolve);
    return request;
  });
  page.dispatchEvent(Object.defineProperty(new Event("keydown"), "isTrusted", { value: true }));
  const [settings, redirected] = await Promise.all([Promise.allSettled([ordinary]), manual, code, end, reported.promise]);
  stop();
  assert.deepEqual(received, []);
  assert.equal(settings[0]?.status, "rejected");
  assert.equal(redirected.status, 307);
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
  assert.deepEqual(await start(false, [SIGN_IN], local), { auth: { signInMode: "local", localSignIn: SIGN_IN }, said: ["Checking sign-in..."], kept: SIGN_IN });
  assert.deepEqual(await start(false, [SIGN_IN], json({ error: "Signed out" }, 401), json({ mode: "local", person: false })),
    { auth: { signInMode: "local", signInNotice: "Signed out. Run cairn open." }, said: ["Checking sign-in..."], kept: undefined });
  assert.deepEqual(await start(false, [SIGN_IN], gone, edge, json({ error: "not valid" }, 503), local),
    { auth: { signInMode: "local-unavailable", signInNotice: "The host can't read its sign-ins" }, said: ["Checking sign-in...", "No answer from the host. Check that Harborwall is running.", "No answer from the host. Check that Harborwall is running."], kept: SIGN_IN });
  // With a domain: as before when the host says so, and also while it says nothing.
  assert.deepEqual((await start(true, [], json({ mode: "access", person: true }))).auth, { signInMode: "access", accessSession: true });
  assert.deepEqual(await start(true, [], gone), { auth: { accessSession: true }, said: ["Checking sign-in..."], kept: undefined });
  // HTTPS alone is no Cloudflare, and Cloudflare's host at its local address knows no person.
  assert.deepEqual((await start(true, [SIGN_IN], json({ mode: "passphrase", person: false }))), { auth: { signInMode: "passphrase" }, said: ["Checking sign-in..."], kept: undefined });
  assert.deepEqual((await start(false, [], json({ mode: "access", person: false }))).auth, { signInMode: "access" });
});

void test("startup and reconnect use the same sign-in decision for every host answer", () => {
  const access = { mode: "access", person: false } as const;
  const accessPerson = { mode: "access", person: true } as const;
  const local = { mode: "local", person: true } as const;
  const passphrase = { mode: "passphrase", person: false } as const;
  const cases = [
    [access, false, undefined, { auth: { signInMode: "access" }, discard: false }],
    [access, false, SIGN_IN, { auth: { signInMode: "access" }, discard: true }],
    [access, true, undefined, { auth: { signInMode: "access", accessSession: true }, discard: false }],
    [access, true, SIGN_IN, { auth: { signInMode: "access", accessSession: true }, discard: true }],
    [accessPerson, false, undefined, { auth: { signInMode: "access", accessSession: true }, discard: false }],
    [accessPerson, false, SIGN_IN, { auth: { signInMode: "access", accessSession: true }, discard: true }],
    [accessPerson, true, undefined, { auth: { signInMode: "access", accessSession: true }, discard: false }],
    [accessPerson, true, SIGN_IN, { auth: { signInMode: "access", accessSession: true }, discard: true }],
    [local, false, undefined, { auth: { signInMode: "local", signInNotice: undefined }, discard: false }],
    [local, false, SIGN_IN, { auth: { signInMode: "local", localSignIn: SIGN_IN }, discard: false }],
    [local, true, undefined, { auth: { signInMode: "local", signInNotice: undefined }, discard: false }],
    [local, true, SIGN_IN, { auth: { signInMode: "local", localSignIn: SIGN_IN }, discard: false }],
    [passphrase, false, undefined, { auth: { signInMode: "passphrase" }, discard: false }],
    [passphrase, false, SIGN_IN, { auth: { signInMode: "passphrase" }, discard: true }],
    [passphrase, true, undefined, { auth: { signInMode: "passphrase" }, discard: false }],
    [passphrase, true, SIGN_IN, { auth: { signInMode: "passphrase" }, discard: true }],
    ["ended", false, undefined, { auth: { signInMode: "local", signInNotice: "Signed out. Run cairn open." }, discard: false }],
    ["ended", false, SIGN_IN, { auth: { signInMode: "local", signInNotice: "Signed out. Run cairn open." }, discard: true }],
    ["ended", true, undefined, { auth: { signInMode: "local", signInNotice: "Signed out. Run cairn open." }, discard: false }],
    ["ended", true, SIGN_IN, { auth: { signInMode: "local", signInNotice: "Signed out. Run cairn open." }, discard: true }],
    ["unreadable", false, undefined, { auth: { signInMode: "local-unavailable", signInNotice: "The host can't read its sign-ins" }, discard: false }],
    ["unreadable", false, SIGN_IN, { auth: { signInMode: "local-unavailable", signInNotice: "The host can't read its sign-ins" }, discard: false }],
    ["unreadable", true, undefined, { auth: { accessSession: true }, discard: false }],
    ["unreadable", true, SIGN_IN, { auth: { accessSession: true }, discard: false }],
    ["no-answer", false, undefined, undefined],
    ["no-answer", false, SIGN_IN, undefined],
    ["no-answer", true, undefined, { auth: { accessSession: true }, discard: false }],
    ["no-answer", true, SIGN_IN, { auth: { accessSession: true }, discard: false }],
  ] as const;
  for (const [answer, publicAddress, held, expected] of cases) {
    assert.deepEqual(signedInAs(answer, publicAddress, held), expected, JSON.stringify({ answer, publicAddress, held }));
  }
});

void test("an unreadable response at a public address leaves startup on the Access path", async () => {
  const storage = memory(SIGN_IN);
  const auth = await startSignIn({ code: undefined, tunnelServed: true, developing: false, onWaiting: () => undefined, send: host(json({ error: "Sign-in unavailable" }, 503)).send, storage });
  assert.deepEqual(auth, { accessSession: true });
  assert.equal(readLocalSignIn(storage), SIGN_IN);
});

void test("sign-out ends the browser credential in every page state", async () => {
  const states = [
    { signInMode: "local", localSignIn: SIGN_IN },
    { signInMode: "local" },
    { signInMode: "local-unavailable", token: "passphrase" },
    { signInMode: "local-unavailable" },
    { signInMode: "passphrase", token: "passphrase" },
    { signInMode: "access", accessSession: true },
    { accessSession: true },
    {},
  ] as const;
  for (const state of states) {
    const storage = memory(SIGN_IN);
    const { asked, send } = host(json({}));
    const ending = Promise.withResolvers<string>();
    signOut({ ...state, endLocalSession: () => {
      void endLocalSignIn(SIGN_IN, send, storage).then(ending.resolve, ending.reject);
      return true;
    } }, undefined, () => undefined);
    assert.deepEqual(asked, [[`POST ${LOCAL_SIGN_IN_END_PATH}`, SIGN_IN]], JSON.stringify(state));
    assert.equal(await ending.promise, "Signed out. Run cairn open.");
    const fresh = await startSignIn({ code: undefined, tunnelServed: false, developing: false, onWaiting: () => undefined, send: host(json({ mode: "local", person: false })).send, storage });
    assert.equal(fresh.localSignIn, undefined);
  }
});

void test("only the host's exact refusal ends a sign-in reading", async () => {
  const { send } = host(json({ error: "Other refusal" }, 401), json({ error: "Signed out", extra: true }, 401), json({ error: "Signed out" }, 401));
  assert.deepEqual([await readHostSignIn(SIGN_IN, send), await readHostSignIn(SIGN_IN, send), await readHostSignIn(SIGN_IN, send)], ["no-answer", "no-answer", "ended"]);
});

void test("startup rechecks a browser sign-out that happened during the host reading", async () => {
  const storage = memory(SIGN_IN);
  const { asked, send } = host(() => {
    storage.removeItem("cairn.sign-in");
    return Response.json({ mode: "local", person: true });
  }, json({ mode: "local", person: false }));
  const auth = await startSignIn({ code: undefined, tunnelServed: false, developing: false, onWaiting: () => undefined, send, storage });
  assert.equal(auth.localSignIn, undefined);
  assert.deepEqual(asked.map(([, credential]) => credential), [SIGN_IN, null]);
});

void test("sign-out still asks the host when the pending sign-out cannot be saved", async () => {
  const storage = { ...memory(SIGN_IN), setItem: () => { throw new DOMException("full", "QuotaExceededError"); } };
  const { asked, send } = host(gone, json({}));
  assert.equal(await endLocalSignIn(SIGN_IN, send, storage), "Could not end or save the sign-out.");
  assert.equal(readLocalSignIn(storage), undefined);
  assert.equal(await endLocalSignIn(SIGN_IN, send, storage), "Signed out. Run cairn open.");
  assert.deepEqual(asked, Array.from({ length: 2 }, () => [`POST ${LOCAL_SIGN_IN_END_PATH}`, SIGN_IN]));
});

void test("a removed sign-out endpoint stops pending retries", async () => {
  const storage = memory(SIGN_IN);
  const { asked, send } = host(gone, json({}, 404));
  assert.match(await endLocalSignIn(SIGN_IN, send, storage), /Host unavailable/u);
  assert.equal(await retryPendingSignOuts(send, storage), true);
  assert.equal(await retryPendingSignOuts(send, storage), true);
  assert.equal(asked.length, 2);
});

void test("the page shows a status while it waits for the first answer at a public address", async () => {
  const answer = Promise.withResolvers<Response>();
  const said: string[] = [];
  const starting = startSignIn({ code: undefined, tunnelServed: true, developing: false, onWaiting: (line) => said.push(line), send: () => answer.promise, storage: memory() });
  const beforeAnswer = [...said];
  answer.resolve(Response.json({ mode: "access", person: true }));
  await starting;
  assert.deepEqual(beforeAnswer, ["Checking sign-in..."]);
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
  const lines = await Promise.all([json({}), json({ error: "Signed out" }, 401), json({ error: "not saved" }, 503), gone].map((answer) => endLocalSignIn(SIGN_IN, host(answer).send, memory(SIGN_IN))));
  const unsaved = "Host unavailable. Sign-out finishes when it’s back.";
  assert.deepEqual(lines, ["Signed out. Run cairn open.", "Signed out. Run cairn open.", unsaved, unsaved]);
});

void test("pending sign-outs survive outages and only a host confirmation removes them", async () => {
  const storage = memory(SIGN_IN);
  const { asked, send } = host(gone, json({}, 503), () => new Response("Proxy", { status: 401 }), json({ error: "Other refusal" }, 401), json({ mode: "access" }), json({ error: "Signed out" }, 401));
  assert.equal(await endLocalSignIn(SIGN_IN, send, storage), "Host unavailable. Sign-out finishes when it’s back.");
  assert.equal(readLocalSignIn(storage), undefined);
  assert.equal(await retryPendingSignOuts(send, storage), false);
  assert.equal(await retryPendingSignOuts(send, storage), false);
  assert.equal(await retryPendingSignOuts(send, storage), false);
  assert.equal(await retryPendingSignOuts(send, storage), false);
  assert.equal(await retryPendingSignOuts(send, storage), true);
  assert.equal(await retryPendingSignOuts(send, storage), true);
  assert.deepEqual(asked, Array.from({ length: 6 }, () => [`POST ${LOCAL_SIGN_IN_END_PATH}`, SIGN_IN]));
});

void test("the architecture map shows how the page signs in and where it keeps sign-outs", async () => {
  const model = JSON.parse(await readFile(new URL("../src/features/architecture/cairn-architecture.json", import.meta.url), "utf8")) as {
    boxes: { id: string; details?: string }[];
    connections: { from: string; to: string; kind: string; pointers: { symbol: string }[] }[];
  };
  assert.match(model.boxes.find(({ id }) => id === "web")?.details ?? "", /local storage.*pending sign-outs/u);
  const requests = model.connections.filter(({ from, to, kind }) => from === "web" && to === "sidecar-web-server" && kind === "http");
  for (const symbol of ["readHostSignIn", "redeemSignInCode", "reportSignInUse", "confirmSignOut"]) {
    assert.ok(requests.some(({ pointers }) => pointers.some((pointer) => pointer.symbol.includes(symbol))), symbol);
  }
});

const dist = fileURLToPath(new URL("../dist/", import.meta.url));
const TYPES = new Map([[".js", "text/javascript"], [".css", "text/css"], [".svg", "image/svg+xml"]]);

function managePlayedSignIns(route: Route, at: string, list: LocalSignInRow[] | undefined, currentOwnerId: string, endStatus = 200): Promise<void> | undefined {
  if (at === `POST ${LOCAL_SIGN_IN_LIST_PATH}`) {
    return list === undefined ? route.fulfill({ status: 404, json: {} })
      : route.fulfill({ json: { currentOwnerId, signIns: list } });
  }
  if (at !== `POST ${LOCAL_SIGN_IN_END_OTHER_PATH}` || list === undefined) return undefined;
  const { ownerId } = route.request().postDataJSON() as { ownerId: string };
  const index = list.findIndex(row => row.ownerId === ownerId);
  if (index === -1) return route.fulfill({ status: 404, json: {} });
  list[index] = { ...list[index]!, endedAt: 3_000 };
  return route.fulfill({ status: endStatus, json: {} });
}

/** The built page in one browser, with a played host that signs browsers in itself. */
async function browserAtHost(context: TestContext, options: {
  list?: LocalSignInRow[]; replacement?: string; endStatus?: number; hostMode?: SignInReading["hostMode"];
} = {}) {
  const browser = await chromium.launch();
  const opened: { session?: Awaited<ReturnType<typeof browser.newContext>> } = {};
  context.after(async () => {
    await opened.session?.unrouteAll({ behavior: "ignoreErrors" });
    await browser.close();
  });
  const session = await browser.newContext();
  opened.session = session;
  session.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  const codes = new Set(["one-time", "second"]);
  let live = false;
  let silent = false;
  let versionHeld = false;
  let mode: SignInReading["mode"] | "unreadable" = "local";
  let heldReading: { seen: () => void; release: Promise<void> } | undefined;
  const requests: { path: string; signIn: string | undefined; authorization: string | undefined }[] = [];
  const sockets: string[][] = [];
  let activeSocket: WebSocketRoute | undefined;
  await session.routeWebSocket(/./u, (socket) => {
    sockets.push(socket.protocols());
    if (options.list === undefined) return;
    socket.onMessage((frame) => {
      if (typeof frame !== "string") return;
      const hello = JSON.parse(frame) as { type: string; requestId: string };
      if (hello.type !== "hello") return;
      socket.send(JSON.stringify({
        type: "hello.ack", requestId: hello.requestId, protocolVersion: PROTOCOL_VERSION_MAX,
        protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
        capabilities: [LOCAL_SIGN_IN_LIST_CAPABILITY], ownerId: "own",
      }));
      activeSocket = socket;
    });
  });
  async function readPlayedSignIn(route: Route, signIn: string | undefined): Promise<void> {
    if (heldReading !== undefined && signIn === SIGN_IN) {
      const held = heldReading;
      heldReading = undefined;
      held.seen();
      await held.release;
      return route.fulfill({ status: 401, json: { error: "Signed out" } });
    }
    if (mode === "unreadable") return route.fulfill({ status: 503, json: { error: LOCAL_SIGN_IN_REPAIR } });
    return route.fulfill({ json: { mode, person: mode === "local" && signIn !== undefined, hostMode: options.hostMode } });
  }
  function endPlayedSignIn(route: Route): Promise<void> {
    if (mode === "unreadable") return route.fulfill({ status: 503, json: { error: LOCAL_SIGN_IN_REPAIR } });
    if (options.replacement === undefined) live = false;
    return route.fulfill({ json: {} });
  }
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
      const { code } = request.postDataJSON() as { code: string };
      if (!codes.delete(code)) return route.fulfill({ status: 401, json: { error: USED } });
      live = true;
      return route.fulfill({ json: { signIn: code === "second" ? options.replacement ?? SIGN_IN : SIGN_IN } });
    }
    if (signIn !== undefined && !live) return route.fulfill({ status: 401, json: { error: "Signed out" } });
    if (at === `GET ${LOCAL_SIGN_IN_PATH}`) return readPlayedSignIn(route, signIn);
    const managed = managePlayedSignIns(route, at, options.list, signIn === options.replacement ? "replacement" : "own", options.endStatus);
    if (managed !== undefined) return managed;
    if (at === `POST ${LOCAL_SIGN_IN_END_PATH}`) return endPlayedSignIn(route);
    if (path === SIDECAR_HEALTHZ_PATH) return versionHeld ? undefined : route.fulfill({ json: { version: "1.2.3" } });
    return route.fulfill({ json: {} });
  });
  /** The host stops answering, or answers again without the sign-in. */
  const change = (to: "silent" | "ended" | "online") => {
    silent = to === "silent";
    if (to === "ended") live = false;
  };
  const holdReading = () => {
    const seen = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    heldReading = { seen: seen.resolve, release: released.promise };
    return { seen: seen.promise, release: released.resolve };
  };
  return { tab: () => session.newPage(), closeSignedOut: async () => {
    assert.ok(activeSocket, "the fleet socket completed its hello");
    live = false;
    await activeSocket.close({ code: 1008, reason: "signed-out" });
  }, listChanged: () => {
    assert.ok(activeSocket, "the fleet socket completed its hello");
    activeSocket.send(JSON.stringify({ type: "local-sign-ins-changed" }));
  }, change, holdReading, setMode: (next: typeof mode) => { mode = next; }, holdVersion: () => { versionHeld = true; }, requests, sockets, sent: (path: string) => requests.filter((request) => request.path === path).length };
}
/** A refused socket: a played one can't send the error event that the browser sends then. */
const REFUSED_SOCKET = { content: `window.WebSocket = class {
  constructor() { queueMicrotask(() => { this.onerror(new Event("error")); this.onclose(new CloseEvent("close")); }); }
  close() {}
};` };
const signedOut = (tab: Page) => tab.getByRole("alert").getByText("Signed out. Run cairn open.");
const menu = (tab: Page) => tab.getByRole("button", { name: "Menu" });
const recoveryPage = (tab: Page) => tab.getByRole("heading", { name: /Sign in to/u });
const webAddressNotice = (tab: Page) => tab.getByText("Needs a web address", { exact: true });

void test("local settings show web address requirements and keep model and credential setup usable", { timeout: WEB_TEST_HANG_CEILING_MS }, async context => {
  const host = await browserAtHost(context, { hostMode: "local", list: [] });
  const tab = await host.tab();
  let linear: LinearConnectionsResponse = { rows: [], writable: true };
  await tab.route(`**${LINEAR_CONNECTIONS_PATH}`, route => route.fulfill({ json: linear }));
  await tab.route(`**${GITHUB_ACCESS_PATH}`, route => route.fulfill({ headers: { [GITHUB_ACCESS_REVISION_HEADER]: "first" }, json: { rows: [] } }));
  await tab.route(`**${LANE_MODEL_SETTINGS_PATH}`, route => route.fulfill({ json: {
    status: "not-set", revision: LANE_MODEL_SETTINGS_UNSET, readAt: "2026-12-31T12:00:00.000Z",
  } }));
  await tab.goto(`${ORIGIN}/signin#code=one-time`);
  await menu(tab).waitFor();
  await tab.goto(`${ORIGIN}/settings`);
  await tab.getByRole("heading", { name: "Settings", exact: true }).waitFor();
  for (const [category, name] of [["Machines & Fleet", "Phone"], ["Machines & Fleet", "Fleet settings"], ["Providers", "Providers"], ["GitHub & Linear", "Linear access"], ["GitHub & Linear", "GitHub access"]] as const) {
    await tab.getByRole("button", { name: category, exact: true }).click();
    const section = tab.getByRole("region", { name, exact: true });
    assert.ok(await section.getByText("Needs a web address", { exact: true }).isVisible(), name);
    assert.ok(await section.getByText("cairn setup connect", { exact: true }).isVisible(), name);
    assert.match((await section.getByRole("link", { name: "Add a web address" }).getAttribute("href")) ?? "",
      /docs\/wiki\/install\/day-two\.md#add-a-web-address$/u, name);
  }
  await tab.getByRole("button", { name: "Providers", exact: true }).click();
  const providers = tab.getByRole("region", { name: "Providers", exact: true });
  assert.equal(await providers.getByText("Claude", { exact: true }).count(), 0);
  assert.equal(await providers.getByText("Gemini accounts", { exact: true }).count(), 0);
  await tab.getByRole("button", { name: "Models", exact: true }).click();
  const model = tab.getByRole("region", { name: "Models", exact: true }).getByRole("checkbox", { name: "Codex", exact: true });
  await model.waitFor();
  assert.ok(await model.isEnabled());
  await tab.getByRole("button", { name: "GitHub & Linear", exact: true }).click();
  await tab.getByText("No Linear workspaces").waitFor();
  await tab.getByRole("button", { name: "Add workspace" }).click();
  assert.ok(await tab.getByLabel("API key", { exact: true }).isEditable());
  await tab.getByRole("button", { name: "Add organization" }).click();
  assert.ok(await tab.getByLabel("Fine-grained token").isEditable());

  linear = { rows: [{ name: "work", source: "config", workspace: "work", checkedAt: null, webhook: null }], writable: false };
  await tab.reload();
  await tab.getByRole("button", { name: "GitHub & Linear", exact: true }).click();
  const section = tab.getByRole("region", { name: "Linear access" });
  await section.getByText("Read-only on this host").waitFor();
  assert.ok(await section.getByText("Needs a web address").isVisible());
  assert.equal(await section.getByRole("button", { name: "Add workspace" }).count(), 0);
  for (const [path, heading] of [["/fleet/health", "Fleet Health"], ["/usage", "Usage"]] as const) {
    await tab.goto(ORIGIN + path);
    await tab.getByRole("heading", { name: heading, exact: true }).waitFor();
    assert.ok(await webAddressNotice(tab).isVisible(), heading);
  }
});

void test("web address notices stay hidden without a confirmed local install", { timeout: WEB_TEST_HANG_CEILING_MS }, async context => {
  for (const { mode, hostMode } of [
    { mode: "access", hostMode: "web-address" },
    { mode: "local", hostMode: "web-address" },
    { mode: "local", hostMode: undefined },
    { mode: "passphrase", hostMode: undefined },
    { mode: "unreadable", hostMode: undefined },
  ] as const) {
    const host = await browserAtHost(context, { hostMode, list: [] });
    host.setMode(mode);
    const tab = await host.tab();
    if (mode === "passphrase" || mode === "access") {
      await tab.addInitScript(key => sessionStorage.setItem(key, "fixture"), webConfig.authTokenStorageKey);
    }
    if (mode === "local") {
      await tab.goto(`${ORIGIN}/signin#code=one-time`);
      await menu(tab).waitFor();
    }
    if (mode === "unreadable") {
      await tab.goto(`${ORIGIN}/settings`);
      await recoveryPage(tab).waitFor();
      if (await webAddressNotice(tab).count() !== 0) throw new Error("The sign-in recovery page showed a web address notice");
    } else {
      for (const [path, heading] of [["/settings", "Settings"], ["/fleet/health", "Fleet Health"], ["/usage", "Usage"]] as const) {
        await tab.goto(ORIGIN + path);
        await tab.getByRole("heading", { name: heading, exact: true }).waitFor();
        const notices = await webAddressNotice(tab).count();
        if (notices !== 0) throw new Error(`Found ${String(notices)} web address notices for ${mode} at ${path}`);
      }
    }
    await tab.close();
  }
});

async function advanceUntil(tab: Page, observed: () => boolean | Promise<boolean>, failure: string): Promise<void> {
  const stepMs = 1_000;
  for (let elapsed = 0; elapsed < WEB_TEST_HANG_CEILING_MS; elapsed += stepMs) {
    if (await observed()) return;
    await tab.clock.runFor(stepMs);
  }
  assert.ok(await observed(), failure);
}

void test("signing in again after expiry restores the local web address notice", { timeout: WEB_TEST_HANG_CEILING_MS }, async context => {
  const played = await browserAtHost(context, { hostMode: "local", replacement: "fresh-sign-in" });
  const tab = await played.tab();
  await tab.clock.install();
  await tab.addInitScript(REFUSED_SOCKET);
  await tab.goto(`${ORIGIN}/signin#code=one-time`);
  await menu(tab).click();
  await tab.getByRole("menuitem", { name: "Settings" }).click();
  await tab.getByRole("button", { name: "Machines & Fleet", exact: true }).click();
  const phone = tab.getByRole("region", { name: "Phone", exact: true });
  await phone.getByText("Needs a web address", { exact: true }).waitFor();
  played.change("ended");
  await advanceUntil(tab, () => signedOut(tab).isVisible(), "the page never showed the end of its sign-in");
  await tab.getByLabel("Code").fill("second");
  await tab.getByRole("button", { name: "Sign in", exact: true }).first().click();
  await menu(tab).click();
  await tab.getByRole("menuitem", { name: "Settings" }).click();
  await tab.getByRole("heading", { name: "Settings", exact: true }).waitFor();
  await tab.getByRole("button", { name: "Machines & Fleet", exact: true }).click();
  assert.ok(await phone.getByText("Needs a web address", { exact: true }).isVisible());
  assert.ok(played.requests.some(({ path, signIn }) => path === `GET ${LOCAL_SIGN_IN_PATH}` && signIn === "fresh-sign-in"));
});

void test("an open page shows a newer local sign-in and keeps an ended row in Settings", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const list: LocalSignInRow[] = [{ ownerId: "own", browser: "Safari on macOS", createdAt: 1_000, usedAt: 1_000 }];
  const played = await browserAtHost(context, { list });
  const tab = await played.tab();
  await tab.goto(`${ORIGIN}/signin#code=one-time`);
  await menu(tab).click();
  await tab.getByRole("menuitem", { name: "Settings" }).click();
  await tab.getByRole("button", { name: "Safety & Access", exact: true }).click();
  const section = tab.getByRole("region", { name: "Local sign-ins" });
  await section.getByText("This browser").waitFor();
  const notice = tab.getByRole("complementary", { name: "New local sign-ins" });
  assert.equal(await notice.count(), 0);
  list.push({ ownerId: "other", browser: "Chrome on Windows", createdAt: 2_000, usedAt: 2_000 });
  played.listChanged();
  await notice.getByText("New sign-in · Chrome on Windows").waitFor();
  await tab.reload();
  await tab.getByRole("button", { name: "Safety & Access", exact: true }).click();
  await notice.getByText("New sign-in · Chrome on Windows").waitFor();
  await notice.getByRole("button", { name: "End it" }).click();
  await section.getByText(/^Ended /u).waitFor();
  await tab.reload();
  await tab.getByRole("button", { name: "Safety & Access", exact: true }).click();
  await section.getByText(/^Ended /u).waitFor();
  assert.equal(await notice.count(), 0);
  list.push({ ownerId: "third", browser: "Firefox on Linux", createdAt: 4_000, usedAt: 4_000 });
  await tab.reload();
  await notice.getByRole("button", { name: "Dismiss" }).click();
  await tab.reload();
  await tab.getByRole("button", { name: "Safety & Access", exact: true }).click();
  await section.getByText("Firefox on Linux").waitFor();
  assert.equal(await notice.count(), 0);
});

void test("the first list announces another live sign-in and a failed end stays visible", { timeout: WEB_TEST_HANG_CEILING_MS }, async context => {
  const list: LocalSignInRow[] = [
    { ownerId: "own", browser: "Safari on macOS", createdAt: 2_000, usedAt: 2_000 },
    { ownerId: "other", browser: "Chrome on Windows", createdAt: 1_000, usedAt: 1_000 },
  ];
  const played = await browserAtHost(context, { list, endStatus: 503 });
  const tab = await played.tab();
  await tab.goto(`${ORIGIN}/signin#code=one-time`);
  await menu(tab).click();
  await tab.getByRole("menuitem", { name: "Settings" }).click();
  await tab.getByRole("button", { name: "Safety & Access", exact: true }).click();
  const notice = tab.getByRole("complementary", { name: "New local sign-ins" });
  await notice.getByText("New sign-in · Chrome on Windows").waitFor({ timeout: 5_000 });
  await notice.getByRole("button", { name: "End it" }).click();
  await tab.getByRole("region", { name: "Local sign-ins" }).getByText(/^Ended /u).waitFor();
  assert.equal(await notice.getByText("Could not confirm sign-in ended").isVisible(), true);
  const retried = tab.waitForRequest(request => new URL(request.url()).pathname === LOCAL_SIGN_IN_END_OTHER_PATH);
  await notice.getByRole("button", { name: "Try again" }).click();
  assert.deepEqual((await retried).postDataJSON(), { ownerId: "other" });
});

void test("Corpus shows one local sign-in notice within the phone viewport", { timeout: WEB_TEST_HANG_CEILING_MS }, async context => {
  const list: LocalSignInRow[] = [
    { ownerId: "own", browser: "Safari on macOS", createdAt: 1_000, usedAt: 1_000 },
    { ownerId: "other", browser: "Chrome on Windows", createdAt: 2_000, usedAt: 2_000 },
  ];
  const played = await browserAtHost(context, { list });
  const tab = await played.tab();
  await tab.setViewportSize({ width: 390, height: 844 });
  await tab.goto(`${ORIGIN}/signin#code=one-time`);
  await menu(tab).waitFor();
  await tab.goto(`${ORIGIN}/corpus`);
  const corpus = tab.locator(".corpus-desktop");
  await corpus.first().waitFor();
  const notice = tab.getByRole("complementary", { name: "New local sign-ins" });
  await notice.getByRole("button", { name: "End it" }).waitFor({ timeout: 5_000 });
  assert.equal(await notice.count(), 1);
  const bounds = await corpus.first().boundingBox();
  assert.ok(bounds !== null && bounds.y > 0 && bounds.y + bounds.height <= tab.viewportSize()!.height + 1);
});

void test("Corpus and an empty fleet fill the viewport without a sign-in notice", { timeout: WEB_TEST_HANG_CEILING_MS }, async context => {
  const played = await browserAtHost(context, {
    list: [{ ownerId: "own", browser: "Safari on macOS", createdAt: 1_000, usedAt: 1_000 }],
  });
  const tab = await played.tab();
  await tab.goto(`${ORIGIN}/signin#code=one-time`);
  await menu(tab).waitFor();
  const checkHeight = async (path: string, selector: string, height: number): Promise<void> => {
    await tab.goto(ORIGIN + path);
    const page = tab.locator(selector).first();
    await page.waitFor();
    assert.equal(await tab.getByRole("complementary", { name: "New local sign-ins" }).count(), 0);
    const bounds = await page.boundingBox();
    assert.ok(bounds !== null && Math.abs(bounds.height - height) <= 1,
      `${path} at viewport height ${height} has height ${bounds?.height ?? "unreadable"}`);
  };
  const checkPages = async (viewport: { width: number; height: number }): Promise<void> => {
    await tab.setViewportSize(viewport);
    await checkHeight("/corpus", ".corpus-desktop", viewport.height);
    await checkHeight("/", "[data-layout-range]", viewport.height);
  };
  await checkPages({ width: 390, height: 844 });
  await checkPages({ width: 1280, height: 900 });
});

void test("a signed-out socket close sends the page to sign-in", { timeout: WEB_TEST_HANG_CEILING_MS }, async context => {
  const list: LocalSignInRow[] = [{ ownerId: "own", browser: "Safari on macOS", createdAt: 1_000, usedAt: 1_000 }];
  const played = await browserAtHost(context, { list });
  const tab = await played.tab();
  await tab.clock.install();
  await tab.goto(`${ORIGIN}/signin#code=one-time`);
  await menu(tab).waitFor();
  await tab.waitForFunction(() => Boolean(document.querySelector('[data-layout-range]')));
  await played.closeSignedOut();
  await signedOut(tab).waitFor({ timeout: 5_000 });
});

void test("dismissing the newer sign-in leaves the older notice visible", { timeout: WEB_TEST_HANG_CEILING_MS }, async context => {
  const list: LocalSignInRow[] = [{ ownerId: "own", browser: "Safari on macOS", createdAt: 1_000, usedAt: 1_000 }];
  const played = await browserAtHost(context, { list });
  const tab = await played.tab();
  await tab.goto(`${ORIGIN}/signin#code=one-time`);
  await menu(tab).click();
  await tab.getByRole("menuitem", { name: "Settings" }).click();
  await tab.getByRole("button", { name: "Safety & Access", exact: true }).click();
  await tab.getByRole("region", { name: "Local sign-ins" }).getByText("This browser").waitFor();
  list.push(
    { ownerId: "older", browser: "Firefox on Linux", createdAt: 2_000, usedAt: 2_000 },
    { ownerId: "newer", browser: "Chrome on Windows", createdAt: 3_000, usedAt: 3_000 },
  );
  played.listChanged();
  const notice = tab.getByRole("complementary", { name: "New local sign-ins" });
  await notice.getByText("New sign-in · Firefox on Linux").waitFor();
  const newer = notice.getByText("New sign-in · Chrome on Windows");
  await newer.locator("..").getByRole("button", { name: "Dismiss" }).click();
  await newer.waitFor({ state: "hidden" });
  assert.equal(await notice.getByText("New sign-in · Firefox on Linux").isVisible(), true);
});

void test("a sign-in created while the page was closed survives a newer cairn open", { timeout: WEB_TEST_HANG_CEILING_MS }, async context => {
  const list: LocalSignInRow[] = [{ ownerId: "own", browser: "Safari on macOS", createdAt: 1_000, usedAt: 1_000 }];
  const played = await browserAtHost(context, { list, replacement: "replacement-sign-in" });
  const first = await played.tab();
  await first.goto(`${ORIGIN}/signin#code=one-time`);
  await menu(first).click();
  await first.getByRole("menuitem", { name: "Settings" }).click();
  await first.getByRole("button", { name: "Safety & Access", exact: true }).click();
  await first.getByRole("region", { name: "Local sign-ins" }).getByText("This browser").waitFor();
  await first.close();
  list.push(
    { ownerId: "unseen", browser: "Firefox on Linux", createdAt: 2_000, usedAt: 2_000 },
    { ownerId: "replacement", browser: "Safari on macOS", createdAt: 3_000, usedAt: 3_000 },
  );
  const reopened = await played.tab();
  await reopened.goto(`${ORIGIN}/signin#code=second`);
  await menu(reopened).click();
  await reopened.getByRole("menuitem", { name: "Settings" }).click();
  await reopened.getByRole("button", { name: "Safety & Access", exact: true }).click();
  await reopened.getByRole("region", { name: "Local sign-ins" }).getByText("This browser").waitFor();
  assert.equal(await reopened.getByRole("complementary", { name: "New local sign-ins" }).getByText("New sign-in · Firefox on Linux").isVisible(), true);
});

void test("a second cairn open replaces the sign-in across tabs without signing them out", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const played = await browserAtHost(context, { replacement: "replacement-sign-in" });
  const tab = await played.tab();
  const other = await played.tab();
  await tab.goto(`${ORIGIN}/signin#code=one-time`);
  await menu(tab).waitFor();
  await other.goto(ORIGIN);
  await menu(other).waitFor();
  const followed = other.waitForRequest(async (request) => request.method() === "GET"
    && new URL(request.url()).pathname === LOCAL_SIGN_IN_PATH && await request.headerValue(LOCAL_SIGN_IN_HEADER) === "replacement-sign-in");
  const ended = tab.waitForRequest(`**${LOCAL_SIGN_IN_END_PATH}`);
  await tab.goto(`${ORIGIN}/signin#code=second`);
  assert.equal(await (await ended).headerValue(LOCAL_SIGN_IN_HEADER), SIGN_IN);
  await followed;
  assert.equal(await menu(other).isVisible(), true);
  assert.equal(await signedOut(other).count(), 0);
});

void test("a sign-out resumes after a reload and sends the old sign-in only to end it", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { tab: newTab, change, requests } = await browserAtHost(context);
  const tab = await newTab();
  await tab.clock.install();
  await tab.goto(`${ORIGIN}/signin#code=one-time`);
  await menu(tab).click();
  change("silent");
  await tab.getByRole("menuitem", { name: "Sign out" }).click();
  const notice = tab.getByRole("alert").filter({ hasText: /Host unavailable|The host didn't save it/u });
  await notice.waitFor();
  assert.equal(await notice.innerText(), "Host unavailable. Sign-out finishes when it’s back.");
  assert.equal(await tab.evaluate(() => localStorage.getItem("cairn.sign-in")), null);
  const before = requests.length;
  change("online");
  const ended = tab.waitForResponse(`**${LOCAL_SIGN_IN_END_PATH}`);
  await tab.reload();
  await ended;
  await signedOut(tab).waitFor();
  assert.deepEqual(requests.slice(before).filter(({ signIn }) => signIn === SIGN_IN).map(({ path }) => path), [`POST ${LOCAL_SIGN_IN_END_PATH}`]);
  assert.equal(await tab.evaluate(() => localStorage.getItem("cairn.pending-sign-outs")), null);
});

void test("the first unreadable sign-in response shows recovery and keeps the sign-in", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const played = await browserAtHost(context);
  const tab = await played.tab();
  await tab.goto(`${ORIGIN}/signin#code=one-time`);
  await menu(tab).waitFor();
  played.setMode("unreadable");
  await tab.reload();
  await recoveryPage(tab).waitFor();
  assert.equal(await tab.getByRole("alert").textContent(), LOCAL_SIGN_IN_REPAIR);
  assert.equal(await tab.getByLabel("Passphrase").count(), 0);
  assert.equal(await tab.evaluate(() => localStorage.getItem("cairn.sign-in")), SIGN_IN);
});

void test("an open page shows recovery when the host cannot read its sign-ins", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const played = await browserAtHost(context);
  const tab = await played.tab();
  await tab.clock.install();
  await tab.addInitScript(REFUSED_SOCKET);
  await tab.goto(`${ORIGIN}/signin#code=one-time`);
  await menu(tab).waitFor();
  const previouslyRead = played.sent(`GET ${LOCAL_SIGN_IN_PATH}`);
  played.setMode("unreadable");
  await advanceUntil(tab, () => recoveryPage(tab).isVisible(), "the page never showed recovery");
  assert.equal(await tab.getByRole("alert").textContent(), LOCAL_SIGN_IN_REPAIR);
  assert.ok(played.sent(`GET ${LOCAL_SIGN_IN_PATH}`) > previouslyRead);
  assert.equal(await tab.getByLabel("Passphrase").count(), 0);
  assert.equal(await tab.evaluate(() => localStorage.getItem("cairn.sign-in")), SIGN_IN);
});

void test("the recovery page can sign out a local sign-in the host cannot read", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const played = await browserAtHost(context);
  const tab = await played.tab();
  await tab.clock.install();
  await tab.goto(`${ORIGIN}/signin#code=one-time`);
  await menu(tab).waitFor();
  played.setMode("unreadable");
  await tab.reload();
  await recoveryPage(tab).waitFor();
  assert.equal(await tab.getByRole("alert").textContent(), LOCAL_SIGN_IN_REPAIR);
  const signOutButton = tab.getByRole("button", { name: "Sign out" });
  assert.equal(await signOutButton.count(), 1);
  const ended = tab.waitForResponse(`**${LOCAL_SIGN_IN_END_PATH}`);
  await signOutButton.click();
  assert.equal((await ended).status(), 503);
  await tab.getByText("Host unavailable. Sign-out finishes when it’s back.").waitFor();
  assert.equal(await tab.evaluate(() => localStorage.getItem("cairn.sign-in")), null);
  assert.deepEqual(await tab.evaluate(() => JSON.parse(localStorage.getItem("cairn.pending-sign-outs") ?? "[]") as string[]), [SIGN_IN]);
  played.setMode("local");
  await advanceUntil(tab, () => tab.evaluate(() => localStorage.getItem("cairn.pending-sign-outs") === null), "the pending sign-out never finished");
  await tab.reload();
  await tab.getByLabel("Code").waitFor();
  assert.equal(await menu(tab).isVisible(), false);
});

void test("an unreadable local sign-in recovers in the open page", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const played = await browserAtHost(context);
  const tab = await played.tab();
  await tab.clock.install();
  await tab.goto(`${ORIGIN}/signin#code=one-time`);
  await menu(tab).waitFor();
  played.setMode("unreadable");
  await tab.reload();
  await tab.getByText(LOCAL_SIGN_IN_REPAIR).waitFor();
  played.setMode("local");
  await advanceUntil(tab, () => menu(tab).isVisible(), "the open page never recovered its sign-in");
  assert.equal(await tab.evaluate(() => localStorage.getItem("cairn.sign-in")), SIGN_IN);
});

void test("a tab drops the sign-in removed before its storage listener starts", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const played = await browserAtHost(context);
  const tab = await played.tab();
  await tab.addInitScript(() => {
    const add = window.addEventListener.bind(window);
    window.addEventListener = (name: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions): void => {
      if (name === "storage" && localStorage.getItem("cairn.sign-in") !== null) {
        localStorage.removeItem("cairn.sign-in");
      }
      add(name, listener, options);
    };
  });
  await tab.goto(`${ORIGIN}/signin#code=one-time`);
  await menu(tab).or(signedOut(tab)).waitFor();
  await tab.waitForFunction(() => localStorage.getItem("cairn.sign-in") === null);
  await tab.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  assert.equal(await signedOut(tab).isVisible(), true);
});

void test("an open page drops its local sign-in when the host changes to Access", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const played = await browserAtHost(context);
  const tab = await played.tab();
  await tab.clock.install();
  await tab.addInitScript(REFUSED_SOCKET);
  await tab.goto(`${ORIGIN}/signin#code=one-time`);
  await menu(tab).waitFor();
  played.setMode("access");
  const previouslyRead = played.sent(`GET ${LOCAL_SIGN_IN_PATH}`);
  await advanceUntil(tab, async () => await tab.getByLabel("Passphrase").isVisible() || played.sent(`GET ${LOCAL_SIGN_IN_PATH}`) > previouslyRead + 1, "the page never rechecked the host");
  assert.equal(await tab.getByLabel("Passphrase").isVisible(), true);
  assert.equal(await tab.evaluate(() => localStorage.getItem("cairn.sign-in")), null);
});

void test("an old ended response leaves a newer local sign-in in use", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const played = await browserAtHost(context);
  const tab = await played.tab();
  await tab.clock.install();
  await tab.addInitScript(REFUSED_SOCKET);
  await tab.goto(`${ORIGIN}/signin#code=one-time`);
  await menu(tab).waitFor();
  const old = played.holdReading();
  let waiting = false;
  void old.seen.then(() => { waiting = true; });
  await advanceUntil(tab, () => waiting, "the old sign-in was never checked");
  const other = await played.tab();
  await other.goto(ORIGIN);
  await other.evaluate(() => localStorage.setItem("cairn.sign-in", "newer"));
  const oldResponse = tab.waitForResponse((response) => response.status() === 401 && new URL(response.url()).pathname === LOCAL_SIGN_IN_PATH);
  old.release();
  await oldResponse;
  await advanceUntil(tab, async () => await signedOut(tab).isVisible() || played.requests.some(({ path, signIn }) => path === `GET ${LOCAL_SIGN_IN_PATH}` && signIn === "newer"), "the page never checked its newer sign-in");
  assert.equal(await menu(tab).isVisible(), true);
});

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
  await advanceUntil(tab, () => unanswered >= 2, "the page never retried the unreachable host");
  assert.deepEqual([await menu(tab).isVisible(), await tab.evaluate(() => localStorage.getItem("cairn.sign-in"))], [true, SIGN_IN]);
  change("ended");
  await advanceUntil(tab, () => signedOut(tab).isVisible(), "the page never showed the end of its sign-in");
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
    await tab.getByRole("heading", { name: "Settings", exact: true }).waitFor();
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
    await advanceUntil(tab, () => signedOut(tab).isVisible(), "the page never showed the end of its sign-in");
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
