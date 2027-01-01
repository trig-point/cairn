import { LOCAL_SIGN_IN_HEADER } from "@cairn/contract";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { format, inspect } from "node:util";
import { LINEAR_CONNECTIONS_PATH, linearConnectionsResponseSchema, linearWebhookRowsSchema, type LinearVaultRows, type LinearWebhookRows } from "@cairn/contract";
import { GITHUB_HOST, LINEAR_GRAPHQL_ENDPOINT, type CairnConfig } from "@cairn/contract/config";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { ConfigPublicationError } from "@cairn/contract/config-writer";
import type { RouterHandlerContext } from "../src/router/router.ts";
import { CredentialVaultError, takeVaultWriteLock, type CredentialVault } from "../src/credential-vault.ts";
import type { OwnerAccess } from "../src/github-access.ts";
import { LinearConnectionRoutes } from "../src/linear-connections-route.ts";
import { linearWebhookRoute } from "../src/linear-webhook.ts";
import { GitHubMergeReader } from "../src/tracked-work-github.ts";
import { LinearQuota } from "../src/tracked-work-linear-quota.ts";
import { createTrackedWorkDispositions } from "../src/tracked-work-read.ts";
import { startTrackedWork } from "../src/tracked-work-refresh.ts";
import { TrackedWorkStore, trackedWorkStorePath } from "../src/tracked-work-store.ts";
import type { WebhookStore } from "../src/webhook-store.ts";
import { fakeLinear, issue, type Webhook } from "./tracked-work-linear-fake.mts";
import { ACCESS_AUDIENCE_TAG, ACCESS_TEAM_DOMAIN, localPageCredentials, TEST_OPERATOR_ACCESS, ALLOWED_ORIGIN, closeTestSidecar, sidecarConfig, startHandshakeTestSidecar, VALID_TOKEN } from "./helpers.mts";

const KEY = "lin_api_K+y/=9";
const NEW_KEY = "lin_api_N+w/=8";
const forms = (key: string) => [key, Buffer.from(key).toString("base64"), encodeURIComponent(key)];
const KEY_FORMS = [...forms(KEY), ...forms(NEW_KEY)];
const leaked = (text: string) => KEY_FORMS.filter((form) => text.includes(form));
const printedAs = (message: unknown) => format(message) + inspect(message, { showHidden: true, depth: null });
const ORGANIZATION = "6a1f0d2e-3b4c-4d5e-8f60-718293a4b5c6";
const PR = `https://${GITHUB_HOST}/trig-point/cairn/pull/7`;
const viewer = (urlKey: string) => Response.json({ data: { viewer: { organization: { id: ORGANIZATION, urlKey } } } });

void test("Settings adds, replaces and removes a Linear connection over a real listener, the reads follow each change without a restart, and no key leaves", async (context) => {
  const directory = mkdtempSync(join(tmpdir(), "linear-connections-route-"));
  const statePath = join(directory, "state.json");
  const seeded = TrackedWorkStore.open(trackedWorkStorePath(statePath));
  if (seeded.kind !== "opened") return assert.fail(seeded.kind);
  const itemOf = (externalId: string) => {
    const result = seeded.store.register({ projectRef: { connectionId: "work", externalId }, words: "Ship it", tier: "standard", doneCheck: { kind: "merged-prs" } });
    return result.kind === "registered" ? result.itemId : assert.fail(result.kind);
  };
  const [held, merged] = [itemOf("project-held"), itemOf("project-merged")];
  seeded.store.close();

  let saved: string | undefined;
  let vaultFailure: Error | undefined;
  const vault: CredentialVault = {
    label: "Linear",
    read: () => (vaultFailure === undefined ? Promise.resolve(saved) : Promise.reject(vaultFailure)),
    takeWriteLock: () => takeVaultWriteLock(directory, "Linear"),
    write(value) { saved = value; return Promise.resolve(); },
  };
  const outbound: { url: string; authorization: string | null; body: string }[] = [];
  let check: () => Promise<Response> = () => Promise.resolve(viewer("cairn"));
  let holdLinear = false;
  const linearHeld = Promise.withResolvers<void>();
  const linearAborted = Promise.withResolvers<void>();
  const source = fakeLinear({ issues: [issue("c", "completed", { completedAt: "2026-12-01T00:00:00.000Z" })], details: { c: { attachments: [PR] } } });
  const fetchRequest = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const body = typeof init?.body === "string" ? init.body : "";
    outbound.push({ url, authorization: new Headers(init?.headers).get("authorization"), body });
    if (url !== LINEAR_GRAPHQL_ENDPOINT) return Promise.reject(new Error("GitHub is not reached in this test"));
    if (body.includes("SettingsCheck")) return check();
    if (holdLinear && body.includes("project-held")) {
      linearHeld.resolve();
      return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => { linearAborted.resolve(); reject(new Error("aborted")); }));
    }
    return source.fetchRequest(url, init!);
  }) as typeof fetch;
  const lookupHeld = Promise.withResolvers<void>();
  const lookupAnswer = Promise.withResolvers<OwnerAccess>();
  const ownerAccess = () => { lookupHeld.resolve(); return lookupAnswer.promise; };

  const printed: string[] = [];
  const waiters: { prefix: string; settle: () => void }[] = [];
  const logged = (prefix: string) => new Promise<void>((settle) => { waiters.push({ prefix, settle }); });
  const diagnostics = (message: unknown) => {
    printed.push(printedAs(message));
    for (const waiter of waiters) if (String(message).startsWith(waiter.prefix)) waiter.settle();
  };
  const sidecar = { ...sidecarConfig({ authToken: VALID_TOKEN }), allowedOrigins: [ALLOWED_ORIGIN] };
  const quota = new LinearQuota(() => new Date());
  const started = await startTrackedWork({ config: { sidecar } as unknown as CairnConfig, statePath, diagnostics, quota, linearVault: vault,
    github: new GitHubMergeReader({ access: ownerAccess, refreshIntervalMs: 3_600_000, fetchRequest }),
    schedule: () => () => {}, fetchRequest });
  const routes = new LinearConnectionRoutes({ config: sidecar, vault, control: started.linear, quota, webhookHostname: undefined, diagnostics: () => {}, fetchRequest });
  const handle = await startHandshakeTestSidecar(sidecar, { localSignIns: { path: join(directory, "sign-ins.json") }, linearConnections: routes });
  const access = started.access!;
  context.after(async () => {
    await closeTestSidecar(handle);
    await started.stop();
    rmSync(directory, { recursive: true, force: true });
  });

  const replies: string[] = [];
  const { origin, signIn } = await localPageCredentials(handle.address.port, VALID_TOKEN);
  const send = async (body: string | object | undefined) => {
    const response = await fetch(origin + LINEAR_CONNECTIONS_PATH, body === undefined ? { headers: { [LOCAL_SIGN_IN_HEADER]: signIn } } : {
      method: "POST", headers: { [LOCAL_SIGN_IN_HEADER]: signIn, origin, "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
    const text = await response.text();
    replies.push(JSON.stringify([...response.headers]) + text);
    return { status: response.status, text };
  };
  const names = () => access.connections.map((connection) => connection.connectionId);
  const add = { operation: "add", name: "work", workspace: "cairn", key: KEY };

  assert.deepEqual(linearConnectionsResponseSchema.parse(JSON.parse((await send(undefined)).text)), { rows: [], writable: true });
  assert.deepEqual(outbound, [], "a listing sends nothing to Linear");
  assert.equal((await send(`{"operation":"add","key":"${KEY}"`)).status, 400, "malformed JSON");
  assert.equal((await send({ ...add, workspace: `bad ${KEY}` })).status, 400, "a schema failure");
  assert.equal((await send({ ...add, name: `work-${KEY}` })).status, 400, "a name holding the key");
  check = () => Promise.resolve(Response.json({ errors: [{ message: `bad key ${KEY_FORMS.join(" ")}`, extensions: { code: "AUTHENTICATION_ERROR" } }] }, { status: 401 }));
  assert.equal((await send(add)).status, 422, "Linear refused the key and its error body embeds it");
  check = () => Promise.reject(new Error(`connect failed ${KEY}`, { cause: { key: KEY } }));
  assert.equal((await send(add)).status, 502, "Linear did not answer and the failure embeds the key");
  check = () => Promise.resolve(viewer("elsewhere"));
  assert.equal((await send(add)).status, 422, "the key belongs to another workspace");
  vaultFailure = new Error(`Keychain refused ${KEY}`);
  assert.deepEqual([(await send(undefined)).status, (await send(add)).status], [503, 503], "a vault that does not answer");
  vaultFailure = undefined;
  assert.deepEqual([saved, names()], [undefined, []], "nothing is saved and nothing reads");

  check = () => Promise.resolve(viewer("cairn"));
  holdLinear = true;
  assert.equal((await send(add)).status, 200);
  assert.deepEqual(names(), ["work"], "the registry follows the add");
  access.refreshItem(held);
  access.refreshItem(merged);
  await Promise.all([linearHeld.promise, lookupHeld.promise]);
  const removing = send({ operation: "remove", name: "work" });
  await linearAborted.promise;
  assert.deepEqual(names(), ["work"], "the connection is held, not dropped, until the vault write");
  lookupAnswer.resolve({ kind: "no-access", reason: "missing" });
  assert.equal((await removing).status, 200);
  const store = access.store()!;
  const latest = (itemId: string, role: "project" | "membership") => {
    const row = store.readObservation(store.item(itemId)!.projectRef, { role });
    return "latest" in row ? row.latest.failure : undefined;
  };
  assert.deepEqual([held, merged].flatMap((itemId) => [latest(itemId, "project"), latest(itemId, "membership")]), Array(4).fill("connection-unknown"));
  assert.deepEqual(store.listObservations("merge", { connectionId: "github", externalId: "trig-point/cairn#7" }), [], "the held lookup's refusal writes nothing");

  holdLinear = false;
  const reread = logged("Tracked work: read work/project-held: read");
  assert.equal((await send(add)).status, 200, "a removed connection can be added again");
  await reread;
  assert.deepEqual(names(), ["work"]);
  check = () => Promise.resolve(viewer("other"));
  assert.equal((await send({ operation: "add", name: "spare", workspace: "other", key: NEW_KEY })).status, 200, "a second workspace");
  assert.equal((await send({ operation: "remove", name: "spare" })).status, 200);
  assert.equal((await send({ operation: "add", name: "work", workspace: "other", key: NEW_KEY })).status, 409, "the name is taken");

  for (let spent = 0; spent < 1_050; spent += 1) {
    const admission = quota.admit();
    if ("spend" in admission) quota.settle(admission.spend, 1);
  }
  const headroom = quota.headroom();
  check = () => Promise.resolve(viewer("cairn"));
  const replaced = logged("Tracked work: read work/project-held: read");
  assert.equal((await send({ operation: "replace", name: "work", key: NEW_KEY })).status, 200);
  await replaced;
  assert.deepEqual([quota.headroom(), headroom], ["hourly-request-budget", "hourly-request-budget"], "a key replace keeps the shared quota");
  assert.equal(outbound.at(-1)?.authorization, NEW_KEY, "reads after a replace use the new key");

  saved = JSON.stringify([{ name: `row-${KEY}`, workspace: "cairn", organizationId: ORGANIZATION, key: KEY, generation: ORGANIZATION, checkedAt: new Date().toISOString() }]);
  const exit = await send(undefined);
  assert.deepEqual([exit.status, exit.text], [500, ""], "a body that would carry a stored key leaves as an empty 500");

  const frames: unknown[] = [];
  const page = createTrackedWorkDispositions(access)["tracked-work.page.get"];
  if (page.kind === "handler") void page.handle({ type: "tracked-work.page.get", requestId: "r1", version: "1", request: JSON.stringify({ directors: { scope: "all" }, project: null }) },
    { operatorAccess: TEST_OPERATOR_ACCESS, send: (message: unknown) => frames.push(message) } as unknown as RouterHandlerContext);
  const rows = [held, merged].flatMap((itemId) => (["project", "membership", "links"] as const).map((role) => store.listObservations(role, store.item(itemId)!.projectRef)));
  assert.deepEqual(leaked([...replies, ...printed, JSON.stringify(rows), JSON.stringify(frames)].join("\n")), []);
  const strays = outbound.filter(({ url, body }: { url: string; body: string }) => url !== LINEAR_GRAPHQL_ENDPOINT || KEY_FORMS.some((form) => body.includes(form)));
  assert.deepEqual(strays, [], "only Linear is asked, with the key only in authorization");
});

void test("CAI-5821: Settings refuses a change with 503 until startup has read the vault, and saves and sends nothing", async (context) => {
  const directory = mkdtempSync(join(tmpdir(), "linear-connections-loading-"));
  const startupRead = Promise.withResolvers<string | undefined>();
  let reads = 0;
  const written: string[] = [];
  const vault: CredentialVault = {
    label: "Linear",
    read: () => (++reads === 1 ? startupRead.promise : Promise.resolve(undefined)),
    takeWriteLock: () => takeVaultWriteLock(directory, "Linear"),
    write(value) { written.push(value); return Promise.resolve(); },
  };
  const outbound: string[] = [];
  const fetchRequest = ((url: string) => { outbound.push(url); return Promise.resolve(viewer("cairn")); }) as typeof fetch;
  const sidecar = { ...sidecarConfig({ authToken: VALID_TOKEN }), allowedOrigins: [ALLOWED_ORIGIN] };
  const quota = new LinearQuota(() => new Date());
  const started = await startTrackedWork({ config: { sidecar } as unknown as CairnConfig, statePath: join(directory, "state.json"), diagnostics: () => {}, quota, linearVault: vault,
    schedule: () => () => {}, fetchRequest });
  const routes = new LinearConnectionRoutes({ config: sidecar, vault, control: started.linear, quota, webhookHostname: undefined, diagnostics: () => {}, fetchRequest });
  const handle = await startHandshakeTestSidecar(sidecar, { localSignIns: { path: join(directory, "sign-ins.json") }, linearConnections: routes });
  context.after(async () => {
    await closeTestSidecar(handle);
    startupRead.resolve(undefined);
    await started.stop();
    rmSync(directory, { recursive: true, force: true });
  });
  const { origin, signIn } = await localPageCredentials(handle.address.port, VALID_TOKEN);
  const response = await fetch(origin + LINEAR_CONNECTIONS_PATH, {
    method: "POST", headers: { [LOCAL_SIGN_IN_HEADER]: signIn, origin, "content-type": "application/json" },
    body: JSON.stringify({ operation: "add", name: "work", workspace: "cairn", key: KEY }),
  });
  assert.deepEqual([response.status, JSON.parse(await response.text()), written, outbound], [503, { error: "Linear connections are still loading" }, [], []]);
});

/** What a composed host with no tracked project answers the page's read, with the given key store. */
async function firstPageRead(context: test.TestContext, read: () => Promise<string | undefined>, waitFor: "read" | "failure" | "nothing"): Promise<string> {
  const directory = mkdtempSync(join(tmpdir(), "linear-connections-first-read-"));
  const vault: CredentialVault = { label: "Linear", read, takeWriteLock: () => takeVaultWriteLock(directory, "Linear"), write: () => Promise.resolve() };
  const sidecar = { ...sidecarConfig({ authToken: VALID_TOKEN }), allowedOrigins: [ALLOWED_ORIGIN] };
  const failed = Promise.withResolvers<void>();
  const started = await startTrackedWork({ config: { sidecar } as unknown as CairnConfig, statePath: join(directory, "state.json"), quota: new LinearQuota(() => new Date()), linearVault: vault,
    diagnostics: (message) => { if (String(message).startsWith("Linear connections from Settings are off")) failed.resolve(); }, schedule: () => () => {} });
  context.after(async () => {
    await started.stop();
    rmSync(directory, { recursive: true, force: true });
  });
  if (waitFor === "failure") await failed.promise;
  while (waitFor === "read" && started.linear!.loading()) await new Promise((resolve) => setImmediate(resolve));
  const route = createTrackedWorkDispositions(started.access)["tracked-work.page.get"];
  const sent: { type: string; code?: string }[] = [];
  if (route.kind === "handler") await route.handle({ type: "tracked-work.page.get", requestId: "r1", version: "1", request: JSON.stringify({ directors: { scope: "all" }, project: null }) },
    { operatorAccess: TEST_OPERATOR_ACCESS, send: (message: { type: string; code?: string }) => sent.push(message) } as unknown as Parameters<typeof route.handle>[1]);
  return sent[0]?.code ?? sent[0]?.type ?? "no answer";
}

void test("a host whose saved Linear keys cannot be read answers a failed read, not a missing key", async (context) => {
  const unreadable = () => Promise.reject(new CredentialVaultError("corrupt", "Linear credential store unreadable"));
  assert.equal(await firstPageRead(context, unreadable, "failure"), "internal");
});

void test("a host that has not read its saved Linear keys yet answers a failed read, not a missing key", async (context) => {
  const held = Promise.withResolvers<string | undefined>();
  context.after(() => held.resolve(undefined));
  assert.equal(await firstPageRead(context, () => held.promise, "nothing"), "internal");
});

void test("a host that read its key store and holds no Linear key answers not-configured", async (context) => {
  assert.equal(await firstPageRead(context, () => Promise.resolve(undefined), "read"), "not-configured");
});

void test("CAI-6149: a vault write that is refused or unconfirmed answers 503 with its own body", async (context) => {
  const sidecar = { ...sidecarConfig({ authToken: VALID_TOKEN }), allowedOrigins: [ALLOWED_ORIGIN] };
  const fetchRequest = (() => Promise.resolve(viewer("cairn"))) as typeof fetch;
  for (const outcome of ["confirmed-refused", "unconfirmed"] as const) {
    const directory = mkdtempSync(join(tmpdir(), "linear-connections-publication-"));
    const vault: CredentialVault = {
      label: "Linear",
      read: () => Promise.resolve(undefined),
      takeWriteLock: () => takeVaultWriteLock(directory, "Linear"),
      write: () => Promise.reject(new ConfigPublicationError(outcome, `${outcome}: vault move`)),
    };
    const quota = new LinearQuota(() => new Date());
    const started = await startTrackedWork({ config: { sidecar } as unknown as CairnConfig, statePath: join(directory, "state.json"), diagnostics: () => {}, quota, linearVault: vault,
      schedule: () => () => {}, fetchRequest });
    const handle = await startHandshakeTestSidecar(sidecar, { localSignIns: { path: join(directory, "sign-ins.json") }, linearConnections: new LinearConnectionRoutes({ config: sidecar, vault, control: started.linear, quota, webhookHostname: undefined, diagnostics: () => {}, fetchRequest }) });
    context.after(async () => {
      await closeTestSidecar(handle);
      await started.stop();
      rmSync(directory, { recursive: true, force: true });
    });
    const { origin, signIn } = await localPageCredentials(handle.address.port, VALID_TOKEN);
    const url = origin + LINEAR_CONNECTIONS_PATH;
    const response = await fetch(url, {
      method: "POST", headers: { [LOCAL_SIGN_IN_HEADER]: signIn, origin, "content-type": "application/json" },
      body: JSON.stringify({ operation: "add", name: "work", workspace: "cairn", key: KEY }),
    });
    assert.deepEqual([response.status, await response.json()],
      [503, { error: outcome === "confirmed-refused" ? "Linear connection not saved" : "Linear connection save unconfirmed" }]);
  }
});

type LinearRequest = Readonly<{ name: string; variables: Readonly<Record<string, unknown>> }>;
type HostOptions = Readonly<{
  /** Undefined answers as Linear does; "lost" drops the reply after Linear has acted. */
  answer?: (request: LinearRequest) => Response | "lost" | undefined;
  hooks?: Readonly<Record<string, Webhook>>; stored?: LinearWebhookRows; connections?: LinearVaultRows; admin?: boolean; urlKey?: string;
  configured?: Readonly<Record<string, object>>; webhooks?: object; hostname?: string | undefined; address?: "ours" | "another server" | "down"; webhookVault?: Partial<CredentialVault>;
}>;

const HOSTNAME = ["Webhooks", "example", "test"].join(".");
const ADDRESS = `https://${HOSTNAME.toLowerCase()}/linear`;
const SECRET = "5e".repeat(32);
const OLD_HOOK = "3f0d5c0e-7a51-4c0c-9c35-0f3a7f1c2d4e";
const connectionRow = { name: "work", workspace: "cairn", organizationId: ORGANIZATION, key: KEY, generation: ORGANIZATION, checkedAt: "2026-12-23T12:00:00.000Z" };
const activeRow = { organizationId: ORGANIZATION, workspace: "cairn", webhookId: OLD_HOOK, secret: SECRET, createdAt: "2026-12-23T12:00:00.000Z" };
const hookAt = (url: string, extra: Partial<Webhook> = {}): Webhook => ({ url, enabled: true, archivedAt: null, ...extra });
const setUp = { operation: "webhook", name: "work" };

/** A host with a real route, registry and receiver, both vaults in memory, and Linear and the public address played by one transport. */
async function webhookAccess() {
  const email = "operator@cairn.invalid";
  const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
  const keySet = createLocalJWKSet({ keys: [await exportJWK(publicKey)] });
  const assertion = await new SignJWT({ type: "app", email }).setProtectedHeader({ alg: "RS256" })
    .setIssuer(`https://${ACCESS_TEAM_DOMAIN}`).setAudience(ACCESS_AUDIENCE_TAG)
    .setIssuedAt().setExpirationTime("1h").sign(privateKey);
  return { email, keySet, assertion };
}

async function webhookHost(context: { after: (cleanup: () => Promise<void>) => void }, options: HostOptions & { local?: boolean } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "linear-webhook-setup-"));
  const saved = { connections: JSON.stringify(options.connections ?? [connectionRow]), webhooks: JSON.stringify(options.stored ?? []) };
  const hooks = new Map(Object.entries(options.hooks ?? {}));
  const events: string[] = [];
  const requests: LinearRequest[] = [];
  const printed: string[] = [];
  const replies: string[] = [];
  const vaultOf = (slot: keyof typeof saved, extra: Partial<CredentialVault> = {}): CredentialVault => ({
    label: slot === "webhooks" ? "Linear webhook" : "Linear", read: () => Promise.resolve(saved[slot]), takeWriteLock: () => takeVaultWriteLock(join(directory, slot), "Linear"),
    write(value) { saved[slot] = value; events.push(`save ${slot}`); return Promise.resolve(); }, ...extra,
  });
  const linear = fakeLinear({ issues: [], webhooks: { hooks, organization: { id: ORGANIZATION, urlKey: options.urlKey ?? "cairn" }, admin: options.admin ?? true } });
  const fetchRequest = ((url: string, init: RequestInit) => {
    if (url === ADDRESS) {
      if (options.address === "down") return Promise.reject(new Error("unreachable"));
      return Promise.resolve(new Response(null, { status: options.address === "another server" ? 401 : deliver(Object.fromEntries(new Headers(init.headers)), "") }));
    }
    const { query, variables } = JSON.parse(init.body as string) as { query: string; variables: Record<string, unknown> };
    const request = { name: /^(?:query|mutation) (\w+)/u.exec(query)![1]!, variables };
    requests.push(request);
    if (query.startsWith("mutation")) events.push(request.name);
    const answer = options.answer?.(request);
    if (answer instanceof Response) return Promise.resolve(answer);
    return linear.fetchRequest(url, init).then((reply) => (answer === "lost" ? Promise.reject(new Error(`lost ${init.body as string}`)) : reply));
  }) as typeof fetch;
  const sidecar = { ...sidecarConfig({ authToken: VALID_TOKEN, access: options.local !== true }), allowedOrigins: [ALLOWED_ORIGIN], webhooks: options.webhooks ?? { port: 18789 },
    ...(options.configured === undefined ? {} : { linear: { connections: options.configured } }) } as unknown as CairnConfig["sidecar"];
  const quota = new LinearQuota(() => new Date());
  const linearVault = vaultOf("connections");
  const diagnostics = (message: unknown) => { printed.push(printedAs(message)); };
  // With no port, tracked work opens no listener; the receiver below reads the same registry.
  const started = await startTrackedWork({ config: { sidecar: { ...sidecar, webhooks: {} } } as unknown as CairnConfig, statePath: join(directory, "state.json"),
    diagnostics, quota, linearVault, linearWebhookVault: vaultOf("webhooks", options.webhookVault), schedule: () => () => {}, fetchRequest });
  const registry = started.linear!.webhooks!;
  const receive = linearWebhookRoute({ signers: () => registry.signers(), tracked: () => [], store: {} as WebhookStore });
  const deliver = (headers: Record<string, string>, body: string) => {
    const { status } = receive(headers, Buffer.from(body));
    registry.observe(headers, status);
    return status;
  };
  while (started.linear!.loading() || (registry.loading && options.webhookVault === undefined)) await new Promise((resolve) => setImmediate(resolve));
  const routes = new LinearConnectionRoutes({ config: sidecar, vault: linearVault, control: started.linear, quota, diagnostics, fetchRequest, webhookHostname: "hostname" in options ? options.hostname : HOSTNAME });
  const access = options.local === true ? undefined : await webhookAccess();
  const config = access === undefined ? sidecar : { ...sidecar, access: { ...sidecar.access!, operatorEmail: access.email } };
  const handle = await startHandshakeTestSidecar(config, {
    ...(access === undefined ? { localSignIns: { path: join(directory, "sign-ins.json") } } : { accessKeySet: access.keySet }),
    linearConnections: routes,
  });
  context.after(async () => {
    await closeTestSidecar(handle);
    await started.stop();
    rmSync(directory, { recursive: true, force: true });
  });
  const credentials = access === undefined ? await localPageCredentials(handle.address.port, VALID_TOKEN) : undefined;
  const origin = credentials?.origin ?? ALLOWED_ORIGIN;
  const base = credentials?.origin ?? `http://127.0.0.1:${handle.address.port}`;
  const headers = new Headers({ origin, "content-type": "application/json" });
  if (credentials !== undefined) headers.set(LOCAL_SIGN_IN_HEADER, credentials.signIn);
  else headers.set("cf-access-jwt-assertion", access!.assertion);
  const send = async (body?: object) => {
    const response = await fetch(base + LINEAR_CONNECTIONS_PATH, { headers,
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }) });
    const text = await response.text();
    replies.push(text);
    const parsed = JSON.parse(text) as { error?: string; notice?: string; rows?: { webhook: string | null }[] };
    return [response.status, parsed.error ?? parsed.notice ?? parsed.rows?.map((row) => row.webhook).join()] as const;
  };
  return {
    send, events, requests, hooks, saved,
    rows: () => linearWebhookRowsSchema.parse(JSON.parse(saved.webhooks)),
    /** What the receiver answers to a delivery signed with this row's secret. */
    delivery: ({ webhookId, secret }: { webhookId: string; secret: string }) => {
      const body = JSON.stringify({ organizationId: ORGANIZATION, webhookId, type: "Issue", action: "update", createdAt: "2026-12-23T12:00:00.000Z", webhookTimestamp: Date.now(), data: { id: "issue-1" } });
      return deliver({ "linear-signature": createHmac("sha256", secret).update(body).digest("hex"), "linear-delivery": randomUUID() }, body);
    },
    printed: () => printed.join("\n"),
    leaks: () => {
      const secrets = requests.flatMap(({ variables }) => (variables.input as { secret?: string } | undefined)?.secret ?? []);
      const text = [...replies, ...printed].join("\n");
      return [...leaked(text), ...[...secrets, SECRET].flatMap(forms).filter((form) => text.includes(form))];
    },
  };
}

void test("a local sign-in cannot set up a Linear webhook even with a configured address", async context => {
  const host = await webhookHost(context, { local: true });
  const requests = host.requests.length;
  assert.deepEqual(await host.send(setUp), [403, "Needs a web address"]);
  assert.equal(host.requests.length, requests);
  assert.deepEqual(host.events, []);
});

void test("each reason not to set up a webhook has its own reply, and nothing is saved or written to Linear", async (context) => {
  const none = { connections: [] };
  const fileConnection = { tokenPath: "/absent", reviewStates: {}, refreshIntervalSeconds: 900, pullRequestConnectionId: "github" };
  const block = (extra: object) => ({ port: 18789, linear: { connectionId: "other", organizationId: ORGANIZATION, secretPath: "/absent", ...extra } });
  const rows: readonly (readonly [string, HostOptions, number, string])[] = [
    ["unknown connection", none, 409, "Reload Linear connections"],
    ["config connection without a workspace", { ...none, configured: { work: fileConnection } }, 409, "Set sidecar.linear.connections.work.workspace first"],
    ["unreadable key file", { ...none, configured: { work: { ...fileConnection, workspace: "cairn" } } }, 503, "Linear key file unreadable"],
    ["Settings row the config overrides", { configured: { main: { ...fileConnection, workspace: "cairn" } } }, 409, "This connection is set in the host config"],
    ["no port", { webhooks: {} }, 409, "Set sidecar.webhooks.port first"],
    ["no hostname", { hostname: undefined }, 409, "Set tunnel.webhookHostname first"],
    ["hostname with a port", { hostname: `${HOSTNAME}:8443` }, 409, "Set tunnel.webhookHostname first"],
    ["organization in the host config", { webhooks: block({}) }, 409, "This webhook is set in the host config"],
    ["malformed organization in the host config", { webhooks: block({ connectionId: "work", organizationId: "bad" }) }, 409, "This webhook is set in the host config"],
    ["not an admin", { admin: false }, 422, "Use a Linear admin's key"],
    ["another workspace", { urlKey: "elsewhere" }, 422, "This key is for another Linear workspace"],
    ["key refused", { answer: () => Response.json({ errors: [{ message: KEY }] }, { status: 401 }) }, 422, "Linear refused this key"],
    ["another server's 401", { address: "another server" }, 502, "Webhook address is not reachable"],
    ["address down", { address: "down" }, 502, "Webhook address is not reachable"],
    ["another webhook at the address", { hooks: { [OLD_HOOK]: hookAt(ADDRESS) } }, 409, `Linear already has webhook ${OLD_HOOK} at this address`],
    ["webhook vault unreadable", { webhookVault: { read: () => Promise.reject(new Error(SECRET)) } }, 503, "Linear webhook credential store unavailable"],
    ["webhook vault busy", { webhookVault: { takeWriteLock: () => Promise.resolve(undefined) } }, 503, "Another Linear save is in progress"],
    ["webhook vault refuses the write", { webhookVault: { write: (value) => Promise.reject(new Error(value)) } }, 503, "Linear webhook save unconfirmed"],
  ];
  for (const [name, options, status, error] of rows) {
    const host = await webhookHost(context, options);
    assert.deepEqual([await host.send(setUp), host.events, host.leaks()], [[status, error], [], []], name);
  }
});

void test("a webhook's secret is saved and checks deliveries before Linear is asked once to create it, and a second run changes nothing", async (context) => {
  let atSend: unknown;
  const host: Awaited<ReturnType<typeof webhookHost>> = await webhookHost(context, { answer: ({ name }) => {
    if (name === "SettingsWebhookCreate") atSend = host.rows().map((row) => "secret" in row && host.delivery(row));
    return undefined;
  } });
  assert.deepEqual(await host.send(), [200, "none"]);
  assert.deepEqual(await host.send(setUp), [200, "on"]);
  const [row] = host.rows();
  assert.ok(row !== undefined && "secret" in row);
  assert.deepEqual([atSend, host.events], [[200], ["save webhooks", "SettingsWebhookCreate"]]);
  assert.deepEqual(host.requests.find(({ name }) => name === "SettingsWebhookCreate")!.variables, { input: {
    id: row.webhookId, url: ADDRESS, allPublicTeams: true, resourceTypes: ["Issue", "IssueLabel", "Attachment", "Project"], secret: row.secret, label: "Harborwall" } });
  assert.deepEqual([await host.send(setUp), await host.send(), host.events.length, host.leaks()], [[200, "Already set up"], [200, "on"], 2, []]);
  host.hooks.get(row.webhookId)!.enabled = false;
  assert.deepEqual([await host.send(setUp), await host.send()], [[200, "Already set up"], [200, "paused"]]);
});

void test("a create with no usable reply is sent once and settled by reading the webhook, and only a webhook Linear lacks loses its secret", async (context) => {
  const echo = ({ variables }: LinearRequest) => Response.json({ errors: [{ message: `${KEY} ${JSON.stringify(variables)}` }], data: null });
  const down = () => Response.json({}, { status: 500 });
  const rows: readonly (readonly [string, NonNullable<HostOptions["answer"]>, readonly [number, string], string, readonly string[]])[] = [
    ["lost, and there", ({ name }) => (name === "SettingsWebhookCreate" ? "lost" : undefined), [200, "on"], "on", ["secret"]],
    ["failed, and not there", (request) => (request.name === "SettingsWebhookCreate" ? echo(request) : undefined), [502, "Linear did not create the webhook"], "none", ["cleanup"]],
    ["lost, and not readable", ({ name }) => (name === "SettingsWebhookCreate" ? "lost" : name === "SettingsWebhook" ? down() : undefined), [502, "Linear did not confirm the webhook"], "unknown", ["secret"]],
    ["rate limited", ({ name }) => (name === "SettingsWebhookCreate" ? Response.json({}, { status: 429 }) : undefined), [503, "Linear request limit reached"], "none", []],
  ];
  for (const [name, answer, reply, state, stored] of rows) {
    const host = await webhookHost(context, { answer });
    assert.deepEqual([await host.send(setUp), await host.send()], [reply, [200, state]], name);
    assert.deepEqual([host.events.filter((event) => event === "SettingsWebhookCreate").length, host.rows().map((row) => ("secret" in row ? "secret" : "cleanup")), host.leaks()], [1, stored, []], name);
  }
});

void test("a run after a stop, a deletion or an archive makes a new webhook with a new secret, and first deletes the ones Cairn recorded", async (context) => {
  const cleanup = { organizationId: ORGANIZATION, webhookId: OLD_HOOK };
  const rows: readonly (readonly [string, HostOptions, readonly string[]])[] = [
    ["saved but never sent, or deleted in Linear", { stored: [activeRow] }, []],
    ["archived", { stored: [activeRow], hooks: { [OLD_HOOK]: hookAt(ADDRESS, { archivedAt: "2026-12-23T13:00:00.000Z" }) } }, [OLD_HOOK]],
    ["a cleanup row still at the address", { stored: [cleanup], hooks: { [OLD_HOOK]: hookAt(ADDRESS) } }, [OLD_HOOK]],
  ];
  for (const [name, options, deleted] of rows) {
    const host = await webhookHost(context, options);
    assert.deepEqual(await host.send(setUp), [200, "on"], name);
    const [row, ...others] = host.rows();
    assert.ok(row !== undefined && "secret" in row && row.webhookId !== OLD_HOOK && row.secret !== SECRET, name);
    assert.deepEqual([others, [...host.hooks.keys()], host.requests.filter(({ name: sent }) => sent === "SettingsWebhookDelete").map(({ variables }) => variables.id)], [[], [row.webhookId], deleted], name);
    assert.deepEqual([host.delivery(row), host.delivery(activeRow)], [200, 401], name);
  }
});

void test("removing a connection drops its webhook's secret and asks Linear once to delete it, a refused delete keeps the ID, and a new key for the same workspace keeps the webhook", async (context) => {
  const kept = { local: true, stored: [activeRow], hooks: { [OLD_HOOK]: hookAt(ADDRESS) } };
  const remove = { operation: "remove", name: "work" };
  const accepted = await webhookHost(context, kept);
  assert.deepEqual([await accepted.send({ operation: "replace", name: "work", key: NEW_KEY }), accepted.delivery(activeRow), accepted.rows()], [[200, "unknown"], 200, [activeRow]]);
  accepted.events.length = 0;
  assert.deepEqual(await accepted.send(remove), [200, ""]);
  assert.deepEqual([accepted.delivery(activeRow), accepted.rows(), accepted.hooks.size, accepted.leaks()], [401, [], 0, []]);
  assert.deepEqual(accepted.events, ["save connections", "save webhooks", "SettingsWebhookDelete", "save webhooks"]);

  const refused = await webhookHost(context, { ...kept, answer: ({ name }) => (name === "SettingsWebhookDelete" ? Response.json({ errors: [{ message: `${KEY} ${SECRET}` }] }, { status: 500 }) : undefined) });
  assert.deepEqual(await refused.send(remove), [200, "Webhook not deleted in Linear"]);
  assert.deepEqual([refused.delivery(activeRow), refused.rows(), refused.leaks()], [401, [{ organizationId: ORGANIZATION, webhookId: OLD_HOOK }], []]);
  assert.match(refused.printed(), new RegExp(`Linear webhook ${OLD_HOOK} was not deleted in Linear: http-500\\.`, "u"));
});

void test("removing a connection while its stored webhook cannot be read or saved says what is left", async (context) => {
  const rows: readonly (readonly [string, Partial<CredentialVault>, string, readonly string[], RegExp])[] = [
    ["unread", { read: () => Promise.reject(new Error(SECRET)) }, "Webhook not deleted in Linear", [], /The Linear webhook of work, if it has one, was not deleted in Linear: Linear webhook credential store unavailable\./u],
    ["read but not saved", { write: (value) => Promise.reject(new Error(value)) }, "", [OLD_HOOK], new RegExp(`Linear webhook ${OLD_HOOK} is still in the credential store: Linear webhook save unconfirmed\\.`, "u")],
  ];
  for (const [name, webhookVault, reply, deleted, line] of rows) {
    const host = await webhookHost(context, { local: true, stored: [activeRow], hooks: { [OLD_HOOK]: hookAt(ADDRESS) }, webhookVault });
    if (name === "read but not saved") while ((await host.send())[1] !== "unknown" || host.delivery(activeRow) !== 200) await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(await host.send({ operation: "remove", name: "work" }), [200, reply], name);
    assert.deepEqual([host.requests.filter(({ name: sent }) => sent === "SettingsWebhookDelete").map(({ variables }) => variables.id), host.delivery(activeRow), host.leaks()], [deleted, 401, []], name);
    assert.match(host.printed(), line, name);
  }
});
