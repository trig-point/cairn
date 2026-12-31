import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import WebSocket from "ws";
import { LOCAL_SIGN_IN_HEADER, PERSON_CHECK_PROOF_HEADER, SIDECAR_AUTH_SUBPROTOCOL } from "@cairn/contract";
import { APP_KEY_PREFIX, APP_SURFACE_SCHEMAS } from "@cairn/contract/app-surface";
import { APP_SETTINGS_SCHEMAS } from "@cairn/contract/config";
import { withSharedPowerShell } from "@cairn/host-service";
import { mintAppKey } from "../src/app-surface/auth.ts";
import { openAppSurfaceStore } from "../src/app-surface/store.ts";
import { mountAppSurface } from "../src/app-surface/http.ts";
import { CorpusReadRouter } from "../src/corpus-read/index.ts";
import { ACCESS_AUDIENCE_TAG, ACCESS_TEAM_DOMAIN, ALLOWED_ORIGIN, closeTestSidecar, localPageCredentials, rawUpgrade,
  sidecarConfig, startHandshakeTestSidecar, TEST_HANG_CEILING_MILLISECONDS, VALID_TOKEN, withTestDeadline } from "./helpers.mts";
import type { SidecarConfig, StartSidecarOptions } from "../src/sidecar.ts";
const settings = "/api/settings/app-surface";
const capabilities = "/api/app/v1/capabilities";
const corpus = "/api/app/v1/corpus";
const operator = `operator@${ACCESS_TEAM_DOMAIN}`;
const appAudience = "abcd".repeat(16);
const assertion = "cf-access-jwt-assertion";
const signedAt = new Date("2026-01-01T00:00:00Z"), at = signedAt.toISOString();
const section = { name: "Public", allowedPrefixes: ["public"] };
const definition = (appId: string, corpusGrants: object[] = []) => ({ appId, name: appId, definitionVersion: 1,
  kind: "claude", model: "sonnet", effort: "low", systemPrompt: "Help", tools: [], corpusGrants,
  limits: { maxBodyBytes: APP_SETTINGS_SCHEMAS.maxBodyBytes * 2, maxContextNoteBytes: 1024, maxConcurrentTurns: 1,
    maxToolCalls: 3, turnTimeoutMs: 1000, questionTimeoutMs: 1000, idleStopMs: 1000 } });
async function fixture(context: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "cairn-app-http-"));
  const store = await openAppSurfaceStore(join(directory, "private", "fleet"));
  const handles: Awaited<ReturnType<typeof startHandshakeTestSidecar>>[] = [];
  context.after(async () => {
    try { for (const handle of handles) await closeTestSidecar(handle); }
    finally { store.close(); await rm(directory, { recursive: true, force: true }); }
  });
  await writeFile(join(directory, "index.html"), "<!doctype html><title>Static fallback</title>");
  const pair = await generateKeyPair("RS256", { extractable: true });
  const sign = (audience: string, service: boolean) => new SignJWT(service ? { type: "app", common_name: "test" } : { type: "app", email: operator })
    .setIssuer(`https://${ACCESS_TEAM_DOMAIN}`).setAudience(audience).setExpirationTime("5m").setProtectedHeader({ alg: "RS256" }).sign(pair.privateKey);
  const access = { teamDomain: ACCESS_TEAM_DOMAIN, audienceTag: ACCESS_AUDIENCE_TAG, operatorEmail: operator };
  const config = { ...sidecarConfig(), access, appAccess: { teamDomain: ACCESS_TEAM_DOMAIN, audienceTag: appAudience } };
  const start = async (override: StartSidecarOptions = {}, settingsConfig: SidecarConfig = config) => {
    const handle = await startHandshakeTestSidecar({ ...settingsConfig, webBuildDirectory: directory }, {
      accessKeySet: createLocalJWKSet({ keys: [await exportJWK(pair.publicKey)] }), appSurface: mountAppSurface({ loadStore: () => store }), ...override });
    handles.push(handle);
    return handle;
  };
  return { directory, store, start, operatorHeaders: { [assertion]: await sign(ACCESS_AUDIENCE_TAG, false), origin: ALLOWED_ORIGIN },
    appHeaders: { [assertion]: await sign(appAudience, true) }, mainService: await sign(ACCESS_AUDIENCE_TAG, true) };
}
function http(port: number, defaultHeaders: Record<string, string> = {}, origin = `http://127.0.0.1:${port}`) {
  return (path: string, method = "GET", body?: object, headers: Record<string, string> = {}) =>
    fetch(origin + path, { method, signal: AbortSignal.timeout(TEST_HANG_CEILING_MILLISECONDS),
      headers: { ...defaultHeaders, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
function seed(store: Awaited<ReturnType<typeof openAppSurfaceStore>>, appId: string, grants: object[] = []) {
  assert.ok(store.addDefinition({ appId, definitionVersion: 1, grantVersion: 1, definitionJson: JSON.stringify(definition(appId, grants)), createdAt: at, updatedAt: at }));
  const minted = mintAppKey(store, appId, "test", signedAt);
  assert.ok(minted); return minted.key;
}
await withSharedPowerShell(async () => {
  await test("app transport separates credentials and refuses noncanonical and unmounted paths", async context => {
    const world = await fixture(context), handle = await world.start({
      appSurface: mountAppSurface({ loadStore: () => world.store, mountConversationRoutes: false }),
    }), call = http(handle.address.port);
    const key = seed(world.store, "app");
    assert.equal((await call("/assets-missing")).status, 200);
    for (const path of ["/api/app/unknown", "/api/app/v1/conversations", "/API/App/v1/capabilities", "/api%2fapp/v1/capabilities", settings + "/Apps/"]) {
      const answer = await call(path, "GET", undefined, { ...world.appHeaders, ...bearer(key) });
      assert.equal(answer.status, 404, path);
      assert.equal(answer.headers.get("content-security-policy"), "frame-ancestors 'none'");
      assert.equal(answer.headers.get("cache-control"), "no-store");
      assert.equal(answer.headers.get("x-content-type-options"), "nosniff");
      assert.equal([...answer.headers.keys()].some(name => name.startsWith("access-control-")), false);
      assert.equal((await answer.json() as {error: {code: string}}).error.code, "not_found");
    }
    assert.equal((await call(capabilities, "OPTIONS", undefined, { origin: ALLOWED_ORIGIN, ...world.appHeaders })).status, 405);
    assert.equal((await call(capabilities, "GET", undefined, { ...bearer(key), [assertion]: world.mainService })).status, 404);
    assert.equal((await call(capabilities, "GET", undefined, world.operatorHeaders)).status, 404);
    for (const [path, header] of [["/api/app/v2/capabilities", "1"], [capabilities, "2"]] as const) {
      const answer = await call(path, "GET", undefined, { ...world.appHeaders, "x-harborwall-contract-version": header });
      assert.equal(answer.status, 400);
      assert.equal((await answer.json() as {error: {code: string}}).error.code, "unsupported_contract_version");
    }
    assert.equal((await call(capabilities, "GET", undefined, world.appHeaders)).status, 401);
    assert.equal((await call(settings + "/apps", "GET", undefined, { ...world.operatorHeaders, ...bearer(key) })).status, 401);
    assert.equal((await call(settings + "/apps", "GET", undefined, world.appHeaders)).status, 403);
    for (const path of ["/api%2Fsettings/app-surface/apps", "/api%5Csettings/app-surface/apps", "/api/app/%2e%2e/settings/app-surface/apps", "/%2Fws", "/%5cws", "/api/../ws", "/WS"]) {
      const raw = await rawUpgrade(handle, { path, headers: [`Authorization: Bearer ${key}`, `${assertion}: ${world.appHeaders[assertion]}`] });
      assert.match(raw, /^HTTP\/1\.1 404 /u, path);
    }
    assert.match(await rawUpgrade(handle, { headers: [`Origin: ${ALLOWED_ORIGIN}`, `Authorization: Bearer ${key}`] }), /^HTTP\/1\.1 400 /u);
    const socket = new WebSocket(`ws://127.0.0.1:${handle.address.port}/ws`, [SIDECAR_AUTH_SUBPROTOCOL], { origin: ALLOWED_ORIGIN, headers: world.appHeaders });
    try {
      const message = await withTestDeadline(new Promise<string>((resolve, reject) => {
        socket.once("error", reject);
        socket.once("message", payload => resolve(Buffer.isBuffer(payload) ? payload.toString("utf8") : ""));
      }), "Access refusal");
      assert.match(message, /access-assertion-invalid/u);
    } finally { socket.terminate(); }
  });
  await test("app settings lock writes behind sign-in, origin and person-check and scope key IDs", async context => {
    const world = await fixture(context), handle = await world.start(), save = http(handle.address.port, world.operatorHeaders);
    assert.equal((await save(settings + "/sections/public", "PUT", section, { origin: "null" })).status, 403);
    assert.equal((await save(settings + "/sections/public", "PUT", section)).status, 200);
    assert.deepEqual(await (await save(settings + "/sections/public")).json(), { sectionId: "public", ...section, includedPaths: [], excludedPrefixes: [] });
    assert.equal((await save(settings + "/sections/public", "DELETE")).status, 200);
    assert.equal((await save(settings + "/apps/import", "POST", { ...definition("first"), modelBaseUrl: ALLOWED_ORIGIN })).status, 400);
    assert.equal((await save(settings + "/apps/import", "POST", definition("first", [{ sectionId: "public", access: "read" }]))).status, 200);
    assert.equal((await save(settings + "/apps/second", "PUT", definition("second"))).status, 200);
    const minted = await save(settings + "/apps/first/keys", "POST", { label: "operator" });
    assert.equal(minted.status, 201);
    const { key, keyId } = await minted.json() as { key: string; keyId: string };
    assert.ok(key.startsWith(APP_KEY_PREFIX));
    for (const method of ["GET", "DELETE"]) assert.equal((await save(settings + "/apps/second/keys/" + keyId, method)).status, 404);
    const listing = await (await save(settings + "/apps/first/keys")).text();
    assert.ok(listing.includes(keyId));
    assert.ok(!listing.includes(APP_KEY_PREFIX) && !listing.includes("secretSha256"));
    assert.equal((await save(settings + "/apps/first/keys/" + keyId, "DELETE")).status, 200);
    assert.equal((await http(handle.address.port, { ...world.appHeaders, ...bearer(key) })(capabilities)).status, 401);
    assert.equal((await save(settings + "/apps/first", "PUT", { ...definition("first"), definitionVersion: 2 })).status, 200);
    assert.equal((await save(settings + "/apps/first", "DELETE")).status, 200);
    assert.equal((await save(settings + "/apps/import", "POST", { ...definition("first"), definitionVersion: 3 })).status, 200);
    assert.equal(world.store.getDefinition("first")?.grantVersion, 2);
    const misconfigured = await world.start({ personWebOrigin: ALLOWED_ORIGIN });
    assert.equal((await http(misconfigured.address.port, world.operatorHeaders)(settings + "/sections/no", "PUT", section)).status, 403);
    const local = await world.start({ localSignIns: { path: join(world.directory, "sign-ins.json"), personCheckPath: join(world.directory, "person.json") } },
      { ...sidecarConfig({ authToken: VALID_TOKEN }), hostMode: "local", localPersonCheckWithoutAuthenticator: true });
    const { origin, signIn } = await localPageCredentials(local.address.port, VALID_TOKEN);
    const localSave = http(local.address.port, { origin, [LOCAL_SIGN_IN_HEADER]: signIn }, origin);
    assert.equal((await localSave(capabilities)).status, 404);
    assert.equal((await localSave(settings + "/sections/local", "PUT", section, { [PERSON_CHECK_PROOF_HEADER]: "malformed" })).status, 403);
    assert.equal((await localSave(settings + "/sections/local", "PUT", section)).status, 200);
  });
  await test("capabilities and corpus reads share an app budget and relay only saved sections", async context => {
    const world = await fixture(context), sectionIds = ["public", "second"];
    const key = seed(world.store, "app", sectionIds.map(sectionId => ({ sectionId, access: "read" })));
    const other = mintAppKey(world.store, "app", "second", signedAt), third = mintAppKey(world.store, "app", "third", signedAt);
    assert.ok(other && third);
    const noGrants = seed(world.store, "empty");
    for (const sectionId of sectionIds) world.store.putSection({ sectionId, name: sectionId, allowedPrefixesJson: JSON.stringify([sectionId]),
      includedPathsJson: "[]", excludedPrefixesJson: JSON.stringify([`${sectionId}/private`]), createdAt: at, updatedAt: at });
    const canonicalNodeId = "host", leg = {}, router = new CorpusReadRouter({ canonicalNodeId });
    const doc = { path: "public/note.md", h1: "Note", mtimeMs: 0 };
    let visits = 0, connected = true, revoke = false;
    const handle = await world.start({ appSurface: mountAppSurface({ loadStore: () => world.store, canonicalNodeId,
      rateLimits: { failures: { max: 30, milliseconds: 1_000_000_000 }, requests: { max: 9, milliseconds: 1_000_000_000 } },
      readCorpusSection: (appId, scope, request) => router.relaySection(appId, scope, request, () => connected ? ({ leg, corpusSectionRead: true, send(frame) {
        assert.ok("scope" in frame);
        const sectionId = scope.allowedPrefixes[0]!;
        assert.ok(sectionIds.includes(sectionId));
        assert.deepEqual(frame.scope, { canonicalNodeId, allowedPrefixes: [sectionId], includedPaths: [], excludedPrefixes: [`${sectionId}/private`] });
        assert.equal(Object.hasOwn(frame.arguments, "scope"), false);
        visits++;
        if (revoke && sectionId === "public") assert.ok(world.store.revokeKey(appId, other.keyId, at));
        const body = frame.type === "corpus.section.search" ? { hits: [], searchMode: "keyword-only" }
          : frame.type === "corpus.section.list" ? { docs: [{ ...doc, path: `${sectionId}/note.md` }, { ...doc, path: `${sectionId}/other.md` }].slice(0, frame.arguments.limit) }
            : { ...doc, content: APP_KEY_PREFIX + "test", redactions: 0 };
        router.replyReceived(leg, { type: "connector.corpus.serve.reply", requestId: frame.requestId,
          result: { outcome: "answered", isError: false, text: JSON.stringify(body) } });
        return true;
      } }) : undefined),
    }) });
    const app = http(handle.address.port, { ...world.appHeaders, ...bearer(key) });
    const read = APP_SURFACE_SCHEMAS.capabilities.parse(await (await app(capabilities)).json());
    assert.equal(read.limits.maxBodyBytes, APP_SETTINGS_SCHEMAS.maxBodyBytes);
    assert.deepEqual(read.capabilities, { agent: true, questions: true, toolCallbacks: true, stop: true, resume: true, images: false, corpus: true });
    assert.equal((await app(corpus + "/search", "POST", { query: "note", scope: { allowedPrefixes: ["private"] } },
      { "content-type": "application/json; charset=utf-8" })).status, 200);
    assert.deepEqual(await (await app(corpus + "/list?limit=1")).json(), { docs: [doc] });
    assert.deepEqual(await (await app(corpus + "/list?limit=2")).json(), { docs: [doc, { ...doc, path: "second/note.md" }] });
    const secret = await app(corpus + "/doc?path=public/note.md");
    assert.deepEqual([secret.status, await secret.text()], [500, ""]);
    assert.equal((await app(corpus + "/search", "POST", { query: "note", regex: true })).status, 400);
    const stream = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(APP_SETTINGS_SCHEMAS.maxBodyBytes + 1)); controller.close(); } });
    assert.equal((await fetch(`http://127.0.0.1:${handle.address.port}${corpus}/search`, {
      method: "POST", headers: { ...world.appHeaders, ...bearer(key), "content-type": "application/json" },
      body: stream, duplex: "half", signal: AbortSignal.timeout(TEST_HANG_CEILING_MILLISECONDS),
    } as RequestInit)).status, 413);
    connected = false;
    assert.equal((await app(corpus + "/list")).status, 503);
    connected = true; revoke = true;
    assert.equal((await app(corpus + "/list", "GET", undefined, bearer(other.key))).status, 401);
    assert.equal((await app(capabilities, "GET", undefined, bearer(third.key))).status, 429);
    assert.equal((await app(corpus + "/list", "GET", undefined, bearer(noGrants))).status, 403);
    assert.equal(visits, 9);
  });
});
