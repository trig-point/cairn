import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { inspect } from "node:util";
import { CHANGE_GITHUB_APP, PERSON_CHECK_PROOF_HEADER, PERSON_CHECK_UNCHANGED, CAIRN_SOURCE_REPOSITORY, GITHUB_APP_STATUS_PATH, GITHUB_APPS_PATH, GITHUB_WEB_ORIGIN, GITHUB_WORKFLOW_PUSH_CALLBACK_PATH, githubAppListSchema, githubWorkflowAppVaultSchema } from "@cairn/contract";
import { GITHUB_API_ORIGIN } from "@cairn/contract/config";
import { PRODUCT_NAME } from "@cairn/contract/config-values";
import { takeVaultWriteLock, type CredentialVault } from "../src/credential-vault.ts";
import { createRepositoryToken, GITHUB_APP_EXCHANGE_ATTEMPTS, GITHUB_APP_MARK_LIFETIME_MS, GitHubAppRoutes, installedCheckRepositories, storedCheckAppId } from "../src/github-app.ts";
import { softwareKey } from "./support/person-check-key.mts";
import { personDigest } from "../src/person-check-store.ts";
import { personCheckContentDigest } from "../src/person-check-http.ts";
import { openPersonChecks } from "../src/person-check.ts";
import { ALLOWED_ORIGIN, sidecarConfig, UNTRUSTED_ORIGIN, TEST_OPERATOR_ACCESS, VALID_TOKEN } from "./helpers.mts";

const directory = await mkdtemp(join(tmpdir(), "cairn-github-app-test-"));
after(() => rm(directory, { recursive: true, force: true }));

const { privateKey: pem, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" },
});
const CODE = "planted-code-4f1c9a";
const SHORT_KEY = "ghs_planted-short-lived-key";
const CLIENT_SECRET = "planted-client-secret-9b2e";
const WEBHOOK_SECRET = "planted-webhook-secret-7c3d";
const SECRETS = [CODE, SHORT_KEY, CLIENT_SECRET, WEBHOOK_SECRET, ...pem.split("\n").filter(line => line.length > 40)];
const CLIENT_ID = "Iv1.client";
const ACCOUNT = 4242;
const APP_PAGE = `${GITHUB_WEB_ORIGIN}/apps/made-up`;

const conversion = (owner = ACCOUNT) => ({ id: 77, name: `${PRODUCT_NAME} trig-point ab12`, client_id: CLIENT_ID, pem, owner: { id: owner }, webhook_secret: WEBHOOK_SECRET, client_secret: CLIENT_SECRET, html_url: APP_PAGE });

/** The fields of an answer that these tests read. */
type Body = { error?: string; action?: string; manifest?: unknown; app?: unknown; unreadable?: string[]; apps?: { appId?: number; kind?: string }[]; statuses?: { status: string }[] };

/** GitHub as these routes see it; each test changes what a call answers. */
function fakeGitHub() {
  const calls: { method: string; path: string; authorization: string | null; type: string | null; body: string }[] = [];
  const answers = {
    account: () => Response.json({ id: ACCOUNT, type: "Organization" }),
    conversion: ((): Response => Response.json(conversion(), { status: 201 })) as (signal: AbortSignal) => Response | Promise<Response>,
    installations: ((): Response => Response.json([])) as (page: string) => Response,
    app: (): Response => Response.json({}),
    repositories: ((): Response => Response.json({ repositories: [] })) as (page: string) => Response,
    token: () => Response.json({ token: SHORT_KEY, expires_at: "2030-01-01T00:00:00Z", repositories: [{ name: "cairn" }], permissions: { checks: "write", metadata: "read" } }, { status: 201 }),
  };
  const request: typeof fetch = async (input, options) => {
    const url = input as URL;
    calls.push({ method: options?.method ?? "GET", path: url.pathname, authorization: new Headers(options?.headers).get("authorization"), type: new Headers(options?.headers).get("content-type"), body: typeof options?.body === "string" ? options.body : "" });
    if (url.pathname.startsWith("/users/")) return answers.account();
    if (url.pathname.startsWith("/app-manifests/")) return answers.conversion(options!.signal!);
    if (url.pathname === "/app") return answers.app();
    if (url.pathname === "/app/installations") return answers.installations(url.searchParams.get("page")!);
    if (url.pathname === "/installation/repositories") return answers.repositories(url.searchParams.get("page")!);
    if (url.pathname.endsWith("/installation")) return Response.json({ id: 9 });
    return answers.token();
  };
  return { calls, answers, request };
}

const memoryVault = () => {
  const state = { value: undefined as string | undefined, writes: [] as string[], failures: 0 };
  const lockDirectory = join(directory, `lock-${Math.random().toString(36).slice(2)}`);
  const vault: CredentialVault = {
    label: "GitHub app",
    read: () => Promise.resolve(state.value),
    takeWriteLock: () => takeVaultWriteLock(lockDirectory, "GitHub app"),
    write: (value) => {
      if (state.failures > 0) { state.failures--; return Promise.reject(new Error(`refused ${value}`)); }
      state.writes.push(value);
      state.value = value === "[]" ? undefined : value;
      return Promise.resolve();
    },
  };
  return { state, vault };
};

async function harness(options: { verifier?: Parameters<GitHubAppRoutes["handleHttp"]>[2]; ownOrigin?: string; vault?: ReturnType<typeof memoryVault> } = {}) {
  const github = fakeGitHub();
  const saved = options.vault ?? memoryVault();
  const probe = memoryVault();
  const workflow = memoryVault(), workflowProbe = memoryVault();
  const clock = { now: 1_000_000 };
  const logged: string[] = [];
  const deadlines: AbortController[] = [];
  const config = { ...sidecarConfig({ authToken: VALID_TOKEN }), allowedOrigins: [ALLOWED_ORIGIN, UNTRUSTED_ORIGIN] };
  const routes = new GitHubAppRoutes(config, { checks: { vault: saved.vault, probe: probe.vault }, "workflow-push": { vault: workflow.vault, probe: workflowProbe.vault } }, {
    fetch: github.request, now: () => clock.now, diagnostics: (message) => logged.push(message),
    deadline: () => { const controller = new AbortController(); deadlines.push(controller); return controller.signal; },
  });
  const verifier = options.verifier ?? {
    verify: () => Promise.resolve({ kind: "identity" as const, email: TEST_OPERATOR_ACCESS.email, operatorAccess: TEST_OPERATOR_ACCESS }),
  };
  const closed: PromiseWithResolvers<void>[] = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const gone = Promise.withResolvers<void>();
    closed.push(gone);
    response.once("close", gone.resolve);
    assert.equal(routes.handleHttp(request, response, verifier), true);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const answers: string[] = [];
  const send = async (body: object | undefined, extra: { path?: string; origin?: string; signal?: AbortSignal; proof?: string } = {}) => {
    const response = await fetch(base + (extra.path ?? GITHUB_APPS_PATH), {
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
      headers: { ...(options.verifier === undefined || options.ownOrigin !== undefined ? {} : { authorization: `Bearer ${VALID_TOKEN}` }), origin: extra.origin ?? options.ownOrigin ?? ALLOWED_ORIGIN, "content-type": "application/json",
        ...(extra.proof === undefined ? {} : { [PERSON_CHECK_PROOF_HEADER]: extra.proof }) },
      ...(extra.signal === undefined ? {} : { signal: extra.signal }),
    });
    const text = await response.text();
    answers.push(text);
    return { status: response.status, body: (text === "" ? {} : JSON.parse(text)) as Body };
  };
  const begin = async (owner = "Trig-Point", kind = "checks") => {
    const answer = await send({ operation: "begin", kind, owner });
    assert.equal(answer.status, 200);
    return new URL(answer.body.action as string).searchParams.get("state")!;
  };
  const finish = (state: string, extra?: Parameters<typeof send>[1]) => send({ operation: "finish", state, code: CODE }, extra);
  const exchanges = () => github.calls.filter(call => call.path.startsWith("/app-manifests/")).length;
  const close = () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); });
  return { github, saved, probe, workflow, workflowProbe, clock, logged, deadlines, closed, answers, send, begin, finish, exchanges, close };
}

async function using(options: Parameters<typeof harness>[0], body: (use: Awaited<ReturnType<typeof harness>>) => Promise<void>) {
  const use = await harness(options);
  try { await body(use); } finally { await use.close(); }
}

void test("GitHub app begin answers GitHub's address and a private form with every right and no webhook", () => using({}, async ({ send, probe, saved }) => {
  const answer = await send({ operation: "begin", kind: "checks", owner: "Trig-Point" });
  const action = new URL(answer.body.action as string);
  assert.equal(action.origin + action.pathname, `${GITHUB_WEB_ORIGIN}/organizations/trig-point/settings/apps/new`);
  const manifest = answer.body.manifest as Record<string, unknown>;
  assert.match(manifest.name as string, new RegExp(`^${PRODUCT_NAME} trig-point [a-z0-9]{4}$`, "u"));
  assert.deepEqual({ ...manifest, name: "" }, {
    name: "", url: `${GITHUB_WEB_ORIGIN}/${CAIRN_SOURCE_REPOSITORY}`, public: false, redirect_url: `${ALLOWED_ORIGIN}/settings`, default_events: [], hook_attributes: { url: `${GITHUB_WEB_ORIGIN}/${CAIRN_SOURCE_REPOSITORY}`, active: false },
    default_permissions: { checks: "write", statuses: "write", metadata: "read", pull_requests: "read", contents: "read", actions: "read" },
  });
  assert.equal(probe.state.writes.length, 2);
  assert.equal(probe.state.writes[1], "[]");
  assert.deepEqual(saved.state.writes, []);
}));

void test("GitHub app begin uses a person's address and keeps the longest name within 34 characters", () => using({}, async ({ send, github }) => {
  github.answers.account = () => Response.json({ id: ACCOUNT, type: "User" });
  const answer = await send({ operation: "begin", kind: "checks", owner: "a".repeat(39) });
  assert.equal(new URL(answer.body.action as string).pathname, "/settings/apps/new");
  assert.equal((answer.body.manifest as { name: string }).name.length, 34);
}));

void test("local Settings registers the workflow callback and saves both kinds of GitHub app", async () => {
  const origin = "http://localhost:4319";
  const verifier = {
    localSignIn: true as const, localPersonCheck: true, personChecks: openPersonChecks(join(directory, "local-person.json"), Date.now, undefined, true), ownOrigin: () => origin, ownAddress: () => origin,
    verify: () => Promise.resolve({ kind: "identity" as const, email: TEST_OPERATOR_ACCESS.email, operatorAccess: { ...TEST_OPERATOR_ACCESS, localOwnerId: "owner" } }),
  };
  await using({ verifier, ownOrigin: origin }, async ({ send, begin, finish }) => {
    const pushed = await send({ operation: "begin", owner: "trig-point", kind: "workflow-push" });
    assert.equal(pushed.status, 200);
    const manifest = pushed.body.manifest as { redirect_url: string; callback_urls: string[] };
    assert.deepEqual([manifest.redirect_url, manifest.callback_urls], [`${origin}/settings`, [`${origin}${GITHUB_WORKFLOW_PUSH_CALLBACK_PATH}`]]);
    assert.equal((await finish(new URL(pushed.body.action!).searchParams.get("state")!)).status, 200);
    assert.equal((await finish(await begin())).status, 200);
    const listed = await send(undefined);
    assert.deepEqual(githubAppListSchema.parse(listed.body).apps.map(app => app.kind), ["checks", "workflow-push"]);
  });
});

function expiringLocalOperator() {
  const origin = "http://localhost:4319";
  const operatorAccess = { ...TEST_OPERATOR_ACCESS, localOwnerId: "owner" };
  const verifier = {
    localSignIn: true as const, localPersonCheck: true, personChecks: openPersonChecks(join(directory, "local-person.json"), Date.now, undefined, true), ownOrigin: () => origin, ownAddress: () => origin,
    verify: () => Promise.resolve({ kind: "identity" as const, email: operatorAccess.email, operatorAccess }),
  };
  return { options: { verifier, ownOrigin: origin }, end: () => { operatorAccess.expiresAt = 0; } };
}

void test("GitHub app removal stops when the sign-in ends during the vault reads", async () => {
  const signIn = expiringLocalOperator();
  const vault = memoryVault();
  await using({ ...signIn.options, vault }, async ({ begin, finish, send }) => {
    const saved = await finish(await begin());
    assert.equal(saved.status, 200);
    const writes = vault.state.writes.length;
    const read = vault.vault.read;
    Object.assign(vault.vault, { read: async () => {
      const rows = await read();
      signIn.end();
      return rows;
    } });
    assert.deepEqual(await send({ operation: "remove", appId: (saved.body.app as { appId: number }).appId }),
      { status: 403, body: { error: "Operator sign-in required" } });
    assert.equal(vault.state.writes.length, writes);
  });
});

void test("a fresh sign-in finishes a GitHub app without exchanging its code again", async () => {
  const signIn = expiringLocalOperator();
  const fresh = expiringLocalOperator();
  const firstVerifier = signIn.options.verifier.verify;
  let verify = firstVerifier;
  const verifier = { ...signIn.options.verifier, verify: () => verify() };
  await using({ ...signIn.options, verifier }, async ({ begin, finish, github, saved, exchanges }) => {
    const mark = await begin();
    const conversion = github.answers.conversion;
    github.answers.conversion = async (signal) => {
      const answer = await conversion(signal);
      signIn.end();
      return answer;
    };
    assert.deepEqual(await finish(mark), { status: 403, body: { error: "Operator sign-in required" } });
    assert.equal(saved.state.writes.length, 0);
    verify = fresh.options.verifier.verify;
    assert.equal((await finish(mark)).status, 200);
    assert.equal(saved.state.writes.length, 1);
    assert.equal(exchanges(), 1);
  });
});

void test("GitHub app begin without a kind is refused", () => using({}, async ({ send, github }) => {
  assert.equal((await send({ operation: "begin", owner: "trig-point" })).status, 400);
  assert.deepEqual(github.calls, []);
}));

void test("GitHub app finish saves only the app's number, name, client id and key in its vault", () => using({}, async ({ begin, finish, saved }) => {
  const answer = await finish(await begin());
  assert.deepEqual(answer.body, { app: { kind: "checks", appId: 77, name: `${PRODUCT_NAME} trig-point ab12`, owner: "trig-point" } });
  assert.deepEqual(JSON.parse(saved.state.value!), [{ kind: "checks", appId: 77, name: `${PRODUCT_NAME} trig-point ab12`, owner: "trig-point", accountId: ACCOUNT, clientId: "Iv1.client", privateKey: pem }]);
}));

void test("GitHub app finish refuses a wrong, old or used mark and another page's address", () => using({}, async ({ begin, finish, clock, exchanges }) => {
  const state = await begin();
  assert.equal((await finish("wrong")).status, 409);
  assert.equal((await finish(state, { origin: UNTRUSTED_ORIGIN })).status, 409);
  clock.now += GITHUB_APP_MARK_LIFETIME_MS;
  assert.equal((await finish(state)).status, 409);
  assert.equal(exchanges(), 0);
  const fresh = await begin();
  assert.equal((await finish(fresh)).status, 200);
  assert.equal((await finish(fresh)).status, 409);
  assert.equal(exchanges(), 1);
}));

void test("GitHub app finish saves nothing for another account's app", () => using({}, async ({ begin, finish, github, saved }) => {
  github.answers.conversion = () => Response.json(conversion(ACCOUNT + 1), { status: 201 });
  const answer = await finish(await begin());
  assert.deepEqual([answer.status, answer.body], [409, { error: "GitHub made this app for another account" }]);
  assert.deepEqual(saved.state.writes, []);
}));

void test("GitHub app routes refuse the host's token where a sign-in is set up", () => using(
  { verifier: { verify: () => Promise.resolve({ kind: "absent" }) } },
  async ({ send, github }) => {
    for (const body of [{ operation: "begin", kind: "checks", owner: "trig-point" }, { operation: "finish", state: "s", code: CODE }, { operation: "remove", appId: 1 }, undefined]) {
      assert.equal((await send(body)).status, 403);
    }
    assert.deepEqual(github.calls, []);
  }));

void test("GitHub app finish saves one app after the browser goes away during the exchange", () => using({}, async ({ begin, finish, github, saved, closed }) => {
  const state = await begin();
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), wrote = Promise.withResolvers<void>();
  github.answers.conversion = async (signal) => {
    entered.resolve();
    await release.promise;
    signal.throwIfAborted();
    return Response.json(conversion(), { status: 201 });
  };
  const write = saved.vault.write;
  Object.assign(saved.vault, { write: async (value: string) => { await write(value); wrote.resolve(); } });
  const client = new AbortController();
  const leaving = finish(state, { signal: client.signal });
  await entered.promise;
  client.abort();
  await assert.rejects(leaving);
  await closed.at(-1)!.promise;
  release.resolve();
  await wrote.promise;
  assert.equal((JSON.parse(saved.state.value!) as unknown[]).length, 1);
}));

void test("GitHub app finish tries the same code again after a 5xx or a time-out, a few times", () => using({}, async ({ begin, finish, github, deadlines, exchanges }) => {
  const state = await begin();
  github.answers.conversion = () => new Response("down", { status: 502 });
  assert.equal((await finish(state)).status, 503);
  github.answers.conversion = (signal) => {
    deadlines.at(-1)!.abort(new DOMException("late", "TimeoutError"));
    return Promise.reject(signal.reason as Error);
  };
  assert.equal((await finish(state)).status, 503);
  github.answers.conversion = () => Response.json(conversion(), { status: 201 });
  assert.equal((await finish(state)).status, 200);

  github.answers.account = () => Response.json({ id: ACCOUNT + 1, type: "User" });
  const second = await begin("other-owner");
  github.answers.conversion = () => new Response("down", { status: 500 });
  for (let attempt = 0; attempt < GITHUB_APP_EXCHANGE_ATTEMPTS; attempt++) await finish(second);
  assert.equal((await finish(second)).status, 409);
  assert.equal(exchanges(), 3 + GITHUB_APP_EXCHANGE_ATTEMPTS);
}));

void test("GitHub app finish says to start again on the last unanswered exchange", () => using({}, async ({ begin, finish, github }) => {
  const state = await begin();
  github.answers.conversion = () => new Response("down", { status: 502 });
  const said: (string | undefined)[] = [];
  for (let attempt = 0; attempt < GITHUB_APP_EXCHANGE_ATTEMPTS; attempt++) said.push((await finish(state)).body.error);
  assert.deepEqual([...new Set(said.slice(0, -1)), said.at(-1)], ["GitHub did not answer. Try again", "GitHub did not answer. Start again"]);
}));

void test("GitHub app finish uses up the mark on a 4xx from GitHub", () => using({}, async ({ begin, finish, github, exchanges }) => {
  const state = await begin();
  github.answers.conversion = () => new Response("{}", { status: 404 });
  assert.equal((await finish(state)).status, 409);
  github.answers.conversion = () => Response.json(conversion(), { status: 201 });
  assert.equal((await finish(state)).status, 409);
  assert.equal(exchanges(), 1);
}));

void test("GitHub app finish keeps the mark after a 403 or a 429, which can be the request limit", () => using({}, async ({ begin, finish, github }) => {
  const state = await begin();
  for (const status of [403, 429]) {
    github.answers.conversion = () => new Response("{}", { status });
    assert.equal((await finish(state)).status, 503);
  }
  github.answers.conversion = () => Response.json(conversion(), { status: 201 });
  assert.equal((await finish(state)).status, 200);
}));

void test("GitHub app finish saves the key it still holds after a failed save, with one exchange", () => using({}, async ({ begin, finish, saved, exchanges }) => {
  const state = await begin();
  saved.state.failures = 1;
  assert.equal((await finish(state)).status, 200);
  await using({}, async (use) => {
    const held = await use.begin();
    use.saved.state.failures = 3;
    assert.equal((await use.finish(held)).status, 503);
    assert.equal((await use.finish(held)).status, 200);
    assert.equal(use.exchanges(), 1);
  });
  assert.equal(exchanges(), 1);
}));

void test("GitHub app begin refuses a second app for a saved account and a store that cannot hold one more", () => using({}, async ({ begin, finish, send, probe, saved }) => {
  await finish(await begin());
  const before = saved.state.value;
  assert.deepEqual((await send({ operation: "begin", kind: "checks", owner: "trig-point" })).body, { error: "An app for this account is already saved" });
  await using({}, async (use) => {
    use.probe.state.failures = 1;
    assert.equal((await use.send({ operation: "begin", kind: "checks", owner: "trig-point" })).status, 503);
    assert.deepEqual(use.saved.state.writes, []);
  });
  assert.equal(saved.state.value, before);
  assert.equal(probe.state.value, undefined);
}));

void test("GitHub app remove deletes the named app's key only", () => using({}, async ({ begin, finish, send, github, saved }) => {
  await finish(await begin());
  github.answers.account = () => Response.json({ id: ACCOUNT + 1, type: "User" });
  github.answers.conversion = () => Response.json({ ...conversion(ACCOUNT + 1), id: 78 }, { status: 201 });
  await finish(await begin("other-owner"));
  assert.equal((await send({ operation: "remove", appId: 1 })).status, 409);
  assert.deepEqual((await send({ operation: "remove", appId: 77 })).body.apps!.map(app => app.appId), [78]);
  assert.deepEqual((JSON.parse(saved.state.value!) as { appId: number }[]).map(row => row.appId), [78]);
}));

void test("GitHub app list names saved apps without asking GitHub, and status reads each installation", () => using({}, async ({ begin, finish, send, github, deadlines }) => {
  await finish(await begin());
  const before = github.calls.length;
  assert.deepEqual(githubAppListSchema.parse((await send(undefined)).body).apps.map(app => app.appId), [77]);
  assert.equal(github.calls.length, before);
  assert.equal((await send(undefined)).body.apps![0]!.kind, "checks");

  const status = async () => (await send(undefined, { path: GITHUB_APP_STATUS_PATH })).body.statuses![0]!.status;
  const installation = (changes: object) => () => Response.json([{ account: { id: ACCOUNT }, repository_selection: "all", suspended_at: null, ...changes }]);
  const more = { headers: { link: `<${GITHUB_API_ORIGIN}/app/installations?page=2>; rel="next"` } };
  for (const [answer, expected] of [
    [() => Response.json([]), "not-installed"],
    [installation({}), "all"],
    [installation({ repository_selection: "selected" }), "selected"],
    [installation({ suspended_at: "2026-12-01T00:00:00Z" }), "suspended"],
    [installation({ account: { id: ACCOUNT + 1 } }), "not-installed"],
    [() => new Response("", { status: 500 }), "unverified"],
    [() => Response.json([], more), "unverified"],
    [() => { deadlines.at(-1)!.abort(); throw deadlines.at(-1)!.signal.reason; }, "unverified"],
  ] as const) {
    github.answers.installations = answer;
    assert.equal(await status(), expected);
  }
  github.answers.installations = (page) => page === "1" ? Response.json([], more) : installation({})();
  assert.equal(await status(), "all");

  const [header, payload, signature] = github.calls.at(-1)!.authorization!.slice("Bearer ".length).split(".") as [string, string, string];
  assert.equal(verify("RSA-SHA256", Buffer.from(`${header}.${payload}`), publicKey, Buffer.from(signature, "base64url")), true);
  assert.equal((JSON.parse(Buffer.from(payload, "base64url").toString()) as { iss: string }).iss, "Iv1.client");
}));

void test("coverage reads every repository page of active checks installations", () => using({}, async ({ begin, finish, github, saved }) => {
  await finish(await begin());
  const active = { id: 9, account: { id: ACCOUNT }, repository_selection: "selected", suspended_at: null };
  github.answers.installations = () => Response.json([active, { ...active, id: 10, suspended_at: "2026-12-01T00:00:00Z" }]);
  github.answers.repositories = (page) => page === "1"
    ? Response.json({ repositories: [{ id: 1, full_name: "Trig-Point/Cairn" }] }, { headers: { link: '<next>; rel="next"' } })
    : Response.json({ repositories: [{ id: 2, full_name: "trig-point/private" }] });
  const dependencies = { fetch: github.request, now: () => 1_000_000, deadline: () => new AbortController().signal, diagnostics: () => undefined };
  const installed = () => installedCheckRepositories(saved.vault, new AbortController().signal, dependencies);
  const expected = new Map([["trig-point/cairn", 77], ["trig-point/private", 77]]);
  assert.deepEqual(await installed(), { repositories: expected, incomplete: false });
  assert.equal(github.calls.some(({ path }) => path === "/app/installations/10/access_tokens"), false);
  github.answers.installations = () => Response.json([active, { ...active, id: 11 }]);
  const deadlines: AbortController[] = [];
  const partial = await installedCheckRepositories(saved.vault, new AbortController().signal, {
    ...dependencies,
    deadline: () => { const limit = new AbortController(); deadlines.push(limit); return limit.signal; },
    fetch: (input, init) => {
      if (input instanceof URL && input.pathname.includes("/9/access_tokens")) deadlines[0]!.abort();
      if (init?.signal?.aborted === true) return Promise.reject(new Error("Deadline elapsed"));
      return input instanceof URL && input.pathname.includes("/11/access_tokens")
        ? Promise.resolve(new Response("", { status: 503 })) : github.request(input, init);
    },
  });
  assert.deepEqual(partial, { repositories: expected, incomplete: true });
}));

void test("a short-lived key names one repository and its rights, and nothing is kept", () => using({}, async ({ begin, finish, github, saved }) => {
  await finish(await begin());
  const before = saved.state.writes.length;
  const dependencies = { fetch: github.request, now: () => 1_000_000, deadline: () => new AbortController().signal, diagnostics: () => undefined };
  assert.deepEqual(await createRepositoryToken(saved.vault, "Trig-Point/cairn", { checks: "write" }, dependencies),
    { kind: "token", token: SHORT_KEY, expiresAt: "2030-01-01T00:00:00Z" });
  const sent = github.calls.at(-1)!;
  assert.deepEqual([sent.method, sent.path], ["POST", "/app/installations/9/access_tokens"]);
  assert.deepEqual(JSON.parse(github.calls.at(-1)!.body), { repositories: ["cairn"], permissions: { checks: "write" } });
  github.answers.account = () => Response.json({ id: ACCOUNT + 1, type: "User" });
  assert.deepEqual(await createRepositoryToken(saved.vault, "someone/else", { checks: "write" }, dependencies), { kind: "no-app" });
  const unreadable = { ...saved.vault, read: () => Promise.reject(new Error("unreadable")) };
  assert.deepEqual(await createRepositoryToken(unreadable, "trig-point/cairn", { checks: "write" }, dependencies), { kind: "unverified" });
  assert.equal(saved.state.writes.length, before);
}));

const keyDependencies = (request: typeof fetch) => ({ fetch: request, now: () => 1_000_000, deadline: () => new AbortController().signal, diagnostics: () => undefined });

void test("a short-lived key request says its body is JSON", () => using({}, async ({ begin, finish, github, saved }) => {
  await finish(await begin());
  await createRepositoryToken(saved.vault, "trig-point/cairn", { checks: "write" }, keyDependencies(github.request));
  assert.equal(github.calls.at(-1)!.type, "application/json");
}));

void test("a short-lived key is refused when GitHub did not limit it to chosen repositories", () => using({}, async ({ begin, finish, github, saved }) => {
  await finish(await begin());
  const asked = { checks: "write" } as const;
  const one = [{ name: "cairn" }];
  for (const [repositories, permissions, request] of [
    [undefined, asked, asked],
    [[...one, { name: "other" }], asked, asked],
    [[{ name: "other" }], asked, asked],
    [one, { ...asked, contents: "write" }, asked],
    [one, { checks: "write", statuses: "write", contents: "read" }, {}],
  ] as const) {
    github.answers.token = () => Response.json({ token: SHORT_KEY, expires_at: "2030-01-01T00:00:00Z", repositories, permissions }, { status: 201 });
    assert.deepEqual(await createRepositoryToken(saved.vault, "trig-point/cairn", request, keyDependencies(github.request)), { kind: "unverified" });
  }
}));

void test("GitHub app begin says GitHub did not answer when the account lookup fails", () => using({}, async ({ send, github, logged, probe }) => {
  for (const account of [() => { throw new TypeError("offline"); }, () => Response.json({ unexpected: true })]) {
    github.answers.account = account;
    const answer = await send({ operation: "begin", kind: "checks", owner: "trig-point" });
    assert.deepEqual([answer.status, answer.body], [503, { error: "GitHub did not answer. Try again" }]);
  }
  assert.equal(logged.length, 2);
  assert.deepEqual(probe.state.writes, []);
}));

void test("a short-lived key finds the app of a renamed account by its number", () => using({}, async ({ begin, finish, github, saved }) => {
  await finish(await begin());
  const dependencies = keyDependencies(github.request);
  assert.equal(await storedCheckAppId(saved.vault, "new-name", ACCOUNT), conversion(ACCOUNT).id);
  assert.equal((await createRepositoryToken(saved.vault, "new-name/cairn", { checks: "write" }, dependencies)).kind, "token");
  assert.equal(github.calls.some(call => call.path === "/users/new-name"), true);

  github.answers.account = () => Response.json({ id: ACCOUNT + 1, type: "User" });
  github.answers.conversion = () => Response.json({ ...conversion(ACCOUNT + 1), id: 78, client_id: "Iv1.second" }, { status: 201 });
  await finish(await begin());
  assert.equal(await storedCheckAppId(saved.vault, "trig-point", ACCOUNT), 77);
  await createRepositoryToken(saved.vault, "trig-point/cairn", { checks: "write" }, dependencies);
  const payload = github.calls.at(-1)!.authorization!.split(".")[1]!;
  assert.equal((JSON.parse(Buffer.from(payload, "base64url").toString()) as { iss: string }).iss, "Iv1.second");
}));

void test("GitHub app status carries GitHub's own page address for the app, and no other address", () => using({}, async ({ begin, finish, send, github }) => {
  await finish(await begin());
  const url = async () => ((await send(undefined, { path: GITHUB_APP_STATUS_PATH })).body.statuses![0] as { url?: string }).url;
  for (const [answer, expected] of [
    [() => Response.json({ html_url: `${GITHUB_WEB_ORIGIN}/apps/renamed` }), `${GITHUB_WEB_ORIGIN}/apps/renamed`],
    [() => Response.json({ html_url: `https://${["elsewhere", "example"].join(".")}/apps/renamed` }), undefined],
    [() => Response.json({ html_url: `${GITHUB_WEB_ORIGIN}/settings` }), undefined],
    [() => new Response("", { status: 500 }), undefined],
  ] as const) {
    github.answers.app = answer;
    assert.equal(await url(), expected);
  }
  assert.ok(github.calls.find(call => call.path === "/app")!.authorization!.startsWith("Bearer "));
}));

void test("a planted key, code and short-lived key appear in no answer, log or error", () => using({}, async ({ begin, finish, send, github, saved, answers, logged }) => {
  const quoting = () => Promise.reject(new Error(`${CODE} ${SHORT_KEY} ${pem}`));
  const state = await begin();
  github.answers.conversion = quoting;
  await finish(state);
  github.answers.conversion = () => Response.json({ ...conversion(), id: "bad" }, { status: 201 });
  await finish(state);
  github.answers.conversion = () => Response.json(conversion(), { status: 201 });
  const next = await begin();
  saved.state.failures = 3;
  await finish(next);
  await finish(next);
  github.answers.installations = () => { throw new Error(pem); };
  await send(undefined);
  await send(undefined, { path: GITHUB_APP_STATUS_PATH });
  const dependencies = { fetch: quoting, now: () => 1_000_000, deadline: () => new AbortController().signal, diagnostics: (message: string) => logged.push(message) };
  const refused = await createRepositoryToken(saved.vault, "trig-point/cairn", {}, dependencies);
  await send({ operation: "remove", appId: 77 });
  const seen = inspect([answers, logged, refused], { depth: 10, maxStringLength: null, maxArrayLength: null });
  assert.ok(logged.length >= 4, "the failures were logged");
  assert.equal(SECRETS.some(secret => seen.includes(secret)), false);
}));

void test("GitHub app begin asks for the workflow-push app's three rights and one public callback", () => using({}, async ({ send, workflow, workflowProbe, probe }) => {
  const body = { operation: "begin", kind: "workflow-push", owner: "Trig-Point" };
  const manifest = (await send(body)).body.manifest as Record<string, unknown>;
  assert.match(manifest.name as string, new RegExp(`^${PRODUCT_NAME} push trig-point [a-z0-9]{4}$`, "u"));
  assert.deepEqual({ ...manifest, name: "" }, {
    name: "", url: `${GITHUB_WEB_ORIGIN}/${CAIRN_SOURCE_REPOSITORY}`, public: false, redirect_url: `${ALLOWED_ORIGIN}/settings`, default_events: [], hook_attributes: { url: `${GITHUB_WEB_ORIGIN}/${CAIRN_SOURCE_REPOSITORY}`, active: false },
    default_permissions: { contents: "write", workflows: "write", metadata: "read" },
    callback_urls: [`${ALLOWED_ORIGIN}${GITHUB_WORKFLOW_PUSH_CALLBACK_PATH}`],
  });
  assert.deepEqual([workflowProbe.state.writes.length, probe.state.writes, workflow.state.writes], [2, [], []]);
  assert.equal((await send(body, { origin: ALLOWED_ORIGIN.replace("https:", "http:") })).status, 403);
}));

void test("one account holds both kinds, each in its own vault, and each kind only once", () => using({}, async ({ begin, finish, send, github, saved, workflow }) => {
  await finish(await begin());
  const answer = await finish(await begin("Trig-Point", "workflow-push"));
  assert.deepEqual(answer.body, { app: { kind: "workflow-push", appId: 77, name: `${PRODUCT_NAME} trig-point ab12`, owner: "trig-point" } });
  assert.deepEqual(JSON.parse(workflow.state.value!), [{ kind: "workflow-push", appId: 77, name: `${PRODUCT_NAME} trig-point ab12`, owner: "trig-point", accountId: ACCOUNT, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, pageUrl: APP_PAGE }]);
  assert.equal((JSON.parse(saved.state.value!) as unknown[]).length, 1);
  assert.equal((await send({ operation: "begin", kind: "workflow-push", owner: "trig-point" })).status, 409);
  const before = github.calls.length;
  github.answers.installations = () => Response.json([]);
  assert.deepEqual((await send(undefined, { path: GITHUB_APP_STATUS_PATH })).body.statuses!.map(row => row.status), ["not-installed", "unverified"]);
  assert.equal(((await send(undefined, { path: GITHUB_APP_STATUS_PATH })).body.statuses![1] as { url?: string }).url, APP_PAGE);
  // All are the checks app's: the other app has no key to ask GitHub with.
  assert.deepEqual([...new Set(github.calls.slice(before).map(call => call.path))].sort(), ["/app", "/app/installations"]);
}));

void test("a mark of one kind cannot finish the other", () => using({}, async ({ begin, finish, send, saved, workflow }) => {
  const state = await begin("Trig-Point", "workflow-push");
  assert.equal((await send({ operation: "finish", state, code: CODE, kind: "checks" })).status, 400);
  assert.equal((await finish(state)).status, 200);
  assert.deepEqual(saved.state.writes, []);
  assert.equal(githubWorkflowAppVaultSchema.safeParse(JSON.parse(workflow.state.value!)).success, true);
}));

void test("a row holding the other kind's secret is refused", () => {
  const row = { appId: 1, name: "n", owner: "o", accountId: 2, clientId: "c", pageUrl: APP_PAGE };
  assert.equal(githubWorkflowAppVaultSchema.safeParse([{ ...row, kind: "workflow-push", clientSecret: "s", privateKey: "k" }]).success, false);
  assert.equal(githubWorkflowAppVaultSchema.safeParse([{ ...row, kind: "checks", clientSecret: "s" }]).success, false);
});

void test("a workflow-push app whose page is not an app page on GitHub is not saved", () => using({}, async ({ begin, finish, github, workflow, logged }) => {
  const state = await begin("Trig-Point", "workflow-push");
  github.answers.conversion = () => Response.json({ ...conversion(), html_url: `${GITHUB_WEB_ORIGIN}/settings` }, { status: 201 });
  assert.equal((await finish(state)).status, 503);
  assert.deepEqual(workflow.state.writes.filter(value => value.includes(CLIENT_SECRET)), []);
  assert.equal(logged.at(-1), "GitHub app answer unreadable: workflow-push");
}));

void test("the ledger's key function answers no-app with only a workflow-push app saved", () => using({}, async ({ begin, finish, github, saved }) => {
  await finish(await begin("Trig-Point", "workflow-push"));
  assert.deepEqual(await createRepositoryToken(saved.vault, "trig-point/cairn", { checks: "write" }, keyDependencies(github.request)), { kind: "no-app" });
}));

void test("one unreadable vault hides neither the other's apps nor its own absence", () => using({}, async ({ begin, finish, send, github, saved, workflow }) => {
  await finish(await begin());
  await finish(await begin("Trig-Point", "workflow-push"));
  const read = workflow.vault.read;
  Object.assign(workflow.vault, { read: () => Promise.reject(new Error("unreadable")) });
  const listed = githubAppListSchema.parse((await send(undefined)).body);
  assert.deepEqual([listed.apps.map(app => app.kind), listed.unreadable], [["checks"], ["workflow-push"]]);
  assert.equal((await createRepositoryToken(saved.vault, "trig-point/cairn", { checks: "write" }, keyDependencies(github.request))).kind, "token");
  Object.assign(workflow.vault, { read });
  Object.assign(saved.vault, { read: () => Promise.reject(new Error("unreadable")) });
  const other = githubAppListSchema.parse((await send(undefined)).body);
  assert.deepEqual([other.apps.map(app => app.kind), other.unreadable], [["workflow-push"], ["checks"]]);
  Object.assign(workflow.vault, { read: () => Promise.reject(new Error("unreadable")) });
  assert.equal((await send(undefined)).status, 503);
}));

void test("GitHub app remove deletes a workflow-push app and leaves the checks app", () => using({}, async ({ begin, finish, send, github, saved, workflow }) => {
  await finish(await begin());
  github.answers.conversion = () => Response.json({ ...conversion(), id: 78 }, { status: 201 });
  await finish(await begin("Trig-Point", "workflow-push"));
  assert.deepEqual((await send({ operation: "remove", appId: 78 })).body.apps!.map(app => app.kind), ["checks"]);
  assert.equal(workflow.state.value, undefined);
  assert.equal((JSON.parse(saved.state.value!) as unknown[]).length, 1);
}));

void test("the workflow-push app's secrets appear in no answer, log or error, and only its client secret is saved", () => using({}, async ({ begin, finish, send, github, saved, workflow, answers, logged }) => {
  const quoting = () => Promise.reject(new Error(`${CODE} ${CLIENT_SECRET} ${WEBHOOK_SECRET} ${pem}`));
  const state = await begin("Trig-Point", "workflow-push");
  github.answers.conversion = quoting;
  await finish(state);
  github.answers.conversion = () => Response.json({ ...conversion(), id: "bad" }, { status: 201 });
  await finish(state);
  github.answers.conversion = () => Response.json(conversion(), { status: 201 });
  const next = await begin("Trig-Point", "workflow-push");
  workflow.state.failures = 3;
  await finish(next);
  await finish(next);
  await send(undefined);
  await send(undefined, { path: GITHUB_APP_STATUS_PATH });
  await send({ operation: "remove", appId: 77 });
  const seen = inspect([answers, logged], { depth: 10, maxStringLength: null, maxArrayLength: null });
  assert.ok(logged.length >= 3, "the failures were logged");
  assert.equal(SECRETS.some(secret => seen.includes(secret)), false);
  const kept = [...workflow.state.writes, ...saved.state.writes].join("\n");
  assert.equal(kept.includes(CLIENT_SECRET), true);
  assert.equal([CODE, WEBHOOK_SECRET, "PRIVATE KEY"].some(secret => kept.includes(secret)), false);
}));

/** As a locked Keychain answers: nothing to read, while the entry is there. */
const lock = ({ state, vault }: ReturnType<typeof memoryVault>) => {
  state.value = undefined;
  Object.assign(vault, { entryExists: () => Promise.resolve(true) });
};

void test("a locked Keychain is named unreadable, and begin, finish and remove refuse", () => using({}, async ({ begin, finish, send, github, saved, workflow, logged, exchanges }) => {
  await finish(await begin());
  const held = await begin("Trig-Point", "workflow-push");
  lock(workflow);
  const listed = githubAppListSchema.parse((await send(undefined)).body);
  assert.deepEqual([listed.apps.map(app => app.kind), listed.unreadable], [["checks"], ["workflow-push"]]);
  assert.equal(logged.at(-1), "GitHub app vault unreadable: workflow-push: GitHub app credential store unreadable");
  const before = github.calls.length;
  assert.equal((await send({ operation: "begin", kind: "workflow-push", owner: "trig-point" })).status, 503);
  assert.equal((await finish(held)).status, 503);
  assert.deepEqual([github.calls.length, exchanges()], [before, 1]);
  const removed = await send({ operation: "remove", appId: 1 });
  assert.deepEqual([removed.status, removed.body], [503, { error: "GitHub app credential store unavailable" }]);
  lock(saved);
  assert.equal((await send(undefined)).status, 503);
}));

void test("GitHub app finish with an unreadable vault asks GitHub nothing and keeps the code good", () => using({}, async ({ begin, finish, github, workflow, exchanges }) => {
  const state = await begin("Trig-Point", "workflow-push");
  const read = workflow.vault.read;
  Object.assign(workflow.vault, { read: () => Promise.reject(new Error("unreadable")) });
  const before = github.calls.length;
  for (let attempt = 0; attempt < GITHUB_APP_EXCHANGE_ATTEMPTS; attempt++) assert.equal((await finish(state)).status, 503);
  assert.equal(github.calls.length, before);
  Object.assign(workflow.vault, { read });
  assert.equal((await finish(state)).status, 200);
  assert.equal(exchanges(), 1);
}));


void test("GitHub app begin and removal require the active key while finish uses its begin mark", async () => {
  const path = join(directory, "web-person.json");
  const access = { ...TEST_OPERATOR_ACCESS, assertion: "operator-sign-in" };
  const verifier = { personWebOrigin: ALLOWED_ORIGIN, personChecks: openPersonChecks(path, Date.now, undefined, false, ALLOWED_ORIGIN),
    verify: () => Promise.resolve({ kind: "identity" as const, email: access.email, operatorAccess: access }) };
  const authenticator = softwareKey(ALLOWED_ORIGIN);
  const empty = { version: 1, everActive: false, keys: [], events: [] };
  await writeFile(path, JSON.stringify({ ...empty, web: { [personDigest(authenticator.key.rpId)]: {
    ...empty, everActive: true, keys: [authenticator.key],
  } } }));
  await using({ verifier, ownOrigin: ALLOWED_ORIGIN }, async ({ send, finish, saved, exchanges }) => {
    const change = { operation: "begin", kind: "checks", owner: "trig-point" };
    const question = await verifier.personChecks.question({
      origin: ALLOWED_ORIGIN, signIn: createHash("sha256").update(access.assertion).digest("hex"), live: () => true,
    }, CHANGE_GITHUB_APP, personCheckContentDigest(change));
    assert.equal(question.outcome, "challenge");
    const proof = JSON.stringify({ id: question.id, response: authenticator.assertion(question.options.challenge) });
    const started = await send(change, { proof });
    assert.equal(started.status, 200);
    const mark = new URL(started.body.action!).searchParams.get("state")!;
    assert.equal((await finish("unknown")).status, 409);
    assert.equal(exchanges(), 0);
    assert.equal((await finish(mark)).status, 200);
    assert.equal(exchanges(), 1);
    const refused = { status: 403, body: { error: PERSON_CHECK_UNCHANGED } };
    assert.deepEqual(await send({ operation: "begin", kind: "checks", owner: "other" }), refused);
    assert.deepEqual(await send({ operation: "remove", appId: 77 }), refused);
    assert.equal(saved.state.writes.length, 1);
  });
});


void test("GitHub app removal rechecks the sign-in at the vault commit", async () => {
  const signIn = expiringLocalOperator();
  const stored = memoryVault();
  await using({ ...signIn.options, vault: stored }, async ({ begin, finish, send }) => {
    assert.equal((await finish(await begin())).status, 200);
    const before = stored.state.value;
    const write = stored.vault.write;
    Object.assign(stored.vault, { write: async (value: string, check?: () => void) => {
      await Promise.resolve();
      signIn.end();
      check?.();
      await write(value);
    } });
    assert.equal((await send({ operation: "remove", appId: 77 })).status, 403);
    assert.equal(stored.state.value, before);
  });
});


void test("GitHub finish does not persist a key when the begin mark expires inside the vault write", () => using({}, async ({ begin, finish, saved, clock, exchanges }) => {
  const mark = await begin();
  const write = saved.vault.write;
  Object.assign(saved.vault, { write: async (value: string, check?: () => void) => {
    await Promise.resolve();
    clock.now += GITHUB_APP_MARK_LIFETIME_MS;
    check?.();
    await write(value);
  } });
  assert.equal((await finish(mark)).status, 409);
  assert.equal(exchanges(), 1);
  assert.deepEqual(saved.state.writes, []);
}));
