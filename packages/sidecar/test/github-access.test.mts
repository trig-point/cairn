import { LOCAL_SIGN_IN_HEADER } from "@cairn/contract";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GITHUB_API_ORIGIN, GITHUB_FINE_GRAINED_TOKEN_PREFIX } from "@cairn/contract/config";
import { GITHUB_ACCESS_PATH, GITHUB_ACCESS_REVISION_HEADER, githubAccessResponseSchema } from "@cairn/contract";
import { CONNECTOR_PROTOCOL_VERSION, type GitHubTokenResult } from "@cairn/contract/fleet";
import { GitHubAccessRoutes, readReadyOwners } from "../src/github-access.ts";
import { FleetConnector } from "@cairn/connector";
import { StaticMachineRegistry } from "../src/connector-uplink/registry.ts";
import { scriptedFeedSource, startUplink, uplinkUrlFor } from "./connector-uplink-harness.mts";
import { memoryUplink } from "./connector-uplink-memory-transport.mts";
import { waitForUplinkCondition, withBoundedUplinkFixture } from "./connector-uplink-test-deadline.mts";
import { ConfigPublicationError } from "@cairn/contract/config-writer";
import { takeVaultWriteLock } from "../src/credential-vault.ts";
import { localPageCredentials, ACCESS_AUDIENCE_TAG, ACCESS_TEAM_DOMAIN, ALLOWED_ORIGIN, UNTRUSTED_ORIGIN, closeTestSidecar, sidecarConfig, startHandshakeTestSidecar, VALID_TOKEN } from "./helpers.mts";

void test("GitHub access only reads repositories and exposes public owner metadata", async () => {
  const insecureOrigin = ALLOWED_ORIGIN.replace("https:", "http:");
  const options = sidecarConfig({ authToken: VALID_TOKEN, access: true });
  const operatorEmail = "operator@example.invalid";
  const config = { ...options, access: { ...options.access!, operatorEmail }, allowedOrigins: [ALLOWED_ORIGIN + "/", insecureOrigin] };
  const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
  const accessKeySet = createLocalJWKSet({ keys: [{ ...await exportJWK(publicKey), alg: "RS256", kid: "test" }] });
  const assertion = await new SignJWT({ type: "app", email: operatorEmail }).setProtectedHeader({ alg: "RS256", kid: "test" })
    .setIssuer(`https://${ACCESS_TEAM_DOMAIN}`).setAudience(ACCESS_AUDIENCE_TAG).setIssuedAt().setExpirationTime("1h").sign(privateKey);
  const token = GITHUB_FINE_GRAINED_TOKEN_PREFIX + "Fixture".repeat(5);
  const replacement = token + "Replaced";
  const directory = await mkdtemp(join(tmpdir(), "cairn-github-access-test-"));
  let saved: string | undefined;
  let requests = 0;
  let lastAuthorization: string | null = null;
  const entered = Promise.withResolvers<void>();
  const allowResponse = Promise.withResolvers<void>();
  let heldRequest: number | undefined;
  const vault = {
    label: "GitHub",
    read: () => Promise.resolve(saved),
    takeWriteLock: () => takeVaultWriteLock(directory, "GitHub"),
    write(value: string) { saved = value; return Promise.resolve(); },
  };
  const requestGitHub: typeof fetch = async (input, options) => {
    requests++;
    assert.ok(input instanceof URL);
    assert.equal(input.origin + input.pathname, GITHUB_API_ORIGIN + "/user/repos");
    if (requests === heldRequest) {
      entered.resolve();
      await allowResponse.promise;
    }
    assert.equal(options?.method, "GET");
    lastAuthorization = new Headers(options?.headers).get("authorization");
    assert.equal(lastAuthorization === `Bearer ${token}` || lastAuthorization === `Bearer ${replacement}`, true);
    const headers = new Headers([["github-authentication-token-expiration", "2030-01-01 00:00:00 UTC"]]);
    return Response.json([{ owner: { login: "one" } }, { owner: { login: "two" } }], { headers });
  };

  const route = new GitHubAccessRoutes(config, vault, requestGitHub);
  const handle = await startHandshakeTestSidecar(config, { accessKeySet, githubAccess: route });
  const peer = await startHandshakeTestSidecar(config, { accessKeySet, githubAccess: new GitHubAccessRoutes(config, vault, requestGitHub) });
  const origin = ALLOWED_ORIGIN;
  const url = `http://127.0.0.1:${handle.address.port}${GITHUB_ACCESS_PATH}`;
  const peerUrl = `http://127.0.0.1:${peer.address.port}${GITHUB_ACCESS_PATH}`;
  const authorization = { "cf-access-jwt-assertion": assertion };
  const change = (revision: string, body: object, requestOrigin = origin, address = url) => fetch(address, {
    method: "POST", headers: { ...authorization, origin: requestOrigin, [GITHUB_ACCESS_REVISION_HEADER]: revision, "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  try {
    assert.equal((await fetch(url)).status, 403);
    const empty = await fetch(url, { headers: authorization });
    const initialRevision = empty.headers.get(GITHUB_ACCESS_REVISION_HEADER);
    assert.ok(initialRevision);
    assert.deepEqual(await empty.json(), { rows: [] });
    const add = { operation: "add", owner: "One", token };
    assert.equal((await change(initialRevision, add, insecureOrigin)).status, 403);
    assert.equal((await change(initialRevision, add, UNTRUSTED_ORIGIN)).status, 403);
    assert.equal((await change(initialRevision, { ...add, token: "" })).status, 400);
    assert.equal(requests, 0);

    heldRequest = requests + 1;
    const saving = change(initialRevision, add);
    await entered.promise;
    try {
      assert.equal((await change(initialRevision, { ...add, owner: "two" }, origin)).status, 409);
      assert.equal((await change(initialRevision, { ...add, owner: "two" }, origin, peerUrl)).status, 409);
    } finally {
      allowResponse.resolve();
    }
    const first = await saving;
    const firstRevision = first.headers.get(GITHUB_ACCESS_REVISION_HEADER);
    assert.ok(firstRevision);
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), { rows: [{ owner: "one", expiresAt: "2030-01-01T00:00:00.000Z", status: "readable" }] });
    assert.equal(saved?.includes(token), true);
    assert.equal((await change(firstRevision, { ...add, owner: "ONE" })).status, 409);
    assert.equal((await change(initialRevision, { operation: "remove", owner: "one" })).status, 409);

    const second = await change(firstRevision, { ...add, owner: "two" });
    const secondRevision = second.headers.get(GITHUB_ACCESS_REVISION_HEADER);
    assert.ok(secondRevision);
    assert.equal(second.status, 200);
    const secondBody = await second.json() as { rows: unknown };
    assert.deepEqual(githubAccessResponseSchema.parse(secondBody).rows.map(row => row.owner), ["one", "two"]);

    const replaced = await change(secondRevision, { operation: "replace", owner: "one", token: replacement });
    assert.equal(replaced.status, 200);
    assert.equal(saved?.includes(replacement), true);
    assert.equal(lastAuthorization === `Bearer ${replacement}`, true);
    const replacedRevision = replaced.headers.get(GITHUB_ACCESS_REVISION_HEADER);
    assert.ok(replacedRevision);
    assert.notEqual(replacedRevision, secondRevision);
    assert.equal((await change(replacedRevision, { operation: "remove", owner: "one" })).status, 200);
    const final = await fetch(url, { headers: authorization });
    assert.equal(final.headers.get("cache-control"), "no-store");
    assert.deepEqual(await final.json(), { rows: [{ owner: "two", expiresAt: "2030-01-01T00:00:00.000Z", status: "readable" }] });
    assert.equal(saved?.includes(replacement), false);
    assert.equal(requests, 3);
  } finally {
    allowResponse.resolve();
    await closeTestSidecar(peer);
    await closeTestSidecar(handle);
    await rm(directory, { recursive: true, force: true });
  }
});

const CONNECTOR_TOKEN_KEYS = ["action", "elapsedMs", "kind", "owner", "requestId"];
const SIDECAR_TOKEN_KEYS = [...CONNECTOR_TOKEN_KEYS, "at", "nodeId", "sent"];

/** Token lines with one action, each checked to be a single string of primitive fields with exactly these keys. */
function tokenLines(diagnostics: readonly (readonly unknown[])[], action: string, keys: readonly string[]): Record<string, unknown>[] {
  return diagnostics.flatMap(fields => {
    const line = typeof fields[0] === "string" && fields[0].startsWith("{") ? JSON.parse(fields[0]) as Record<string, unknown> : undefined;
    if (line?.action !== action) return [];
    assert.deepEqual(fields.slice(1).filter(field => field !== undefined), [], "a token line carries no second argument");
    assert.deepEqual(Object.keys(line).sort(), [...keys].sort());
    assert.ok(Object.values(line).every(value => ["string", "number", "boolean"].includes(typeof value)), fields[0] as string);
    assert.ok(Number.isInteger(line.elapsedMs));
    return [line];
  });
}

const rendered = (diagnostics: readonly (readonly unknown[])[]) => diagnostics.flat().map(value =>
  value instanceof Error ? `${value.message} ${value.stack ?? ""}` : typeof value === "string" ? value : JSON.stringify(value)).join("\n");

void test("CAI-6149: a vault write that is refused or unconfirmed answers 503 with its own body", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-github-publication-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const token = GITHUB_FINE_GRAINED_TOKEN_PREFIX + "Fixture".repeat(5);
  const saved = JSON.stringify([{ owner: "one", token, expiresAt: null, status: "readable", generation: randomUUID() }]);
  const config = sidecarConfig({ authToken: VALID_TOKEN });
  for (const outcome of ["confirmed-refused", "unconfirmed"] as const) {
    const vault = {
      label: "GitHub",
      read: () => Promise.resolve(saved),
      takeWriteLock: () => takeVaultWriteLock(directory, "GitHub"),
      write: () => Promise.reject(new ConfigPublicationError(outcome, `${outcome}: vault move`)),
    };
    const handle = await startHandshakeTestSidecar(config, { localSignIns: { path: join(directory, "sign-ins.json") }, githubAccess: new GitHubAccessRoutes(config, vault) });
    context.after(() => closeTestSidecar(handle));
    const { origin, signIn } = await localPageCredentials(handle.address.port, VALID_TOKEN);
    const url = origin + GITHUB_ACCESS_PATH;
    const authorization = { [LOCAL_SIGN_IN_HEADER]: signIn };
    const revision = (await fetch(url, { headers: authorization })).headers.get(GITHUB_ACCESS_REVISION_HEADER) ?? "";
    const response = await fetch(url, {
      method: "POST", headers: { ...authorization, origin, [GITHUB_ACCESS_REVISION_HEADER]: revision, "content-type": "application/json" },
      body: JSON.stringify({ operation: "remove", owner: "one" }),
    });
    assert.deepEqual([response.status, await response.json()],
      [503, { error: outcome === "confirmed-refused" ? "GitHub access not saved" : "GitHub access save unconfirmed" }]);
  }
});

void test("the admitted control link reads only the requested GitHub owner's token", async () => {
  const member = { nodeId: "member", secret: "fixture-machine-credential" };
  const token = GITHUB_FINE_GRAINED_TOKEN_PREFIX + "Fixture".repeat(5);
  const rows = ["first", "second"].map((owner, index) => ({
    owner, token: token + String(index), expiresAt: null, status: "unknown", generation: randomUUID(),
  }));
  const saved = JSON.stringify(rows);
  let vaultError: Error | undefined;
  let generation: number | undefined = 0;
  let reads = 0;
  const held = Promise.withResolvers<GitHubTokenResult>();
  let heldReads = 0;
  const connectorDiagnostics: unknown[][] = [];
  const sidecarDiagnostics: unknown[][] = [];
  const access = new GitHubAccessRoutes(sidecarConfig({ authToken: VALID_TOKEN }), {
    label: "GitHub",
    read: () => { reads++; return vaultError === undefined ? Promise.resolve(saved) : Promise.reject(vaultError); },
    takeWriteLock: () => Promise.reject(new Error("Read attempted a lock")),
    write: () => Promise.reject(new Error("Read attempted a write")),
  }, fetch, "https://cairn-host");
  await withBoundedUplinkFixture(async register => {
    const server = await startUplink(register, { bindHost: "127.0.0.1", port: 0,
      verifier: new StaticMachineRegistry([member]), helloTimeoutMs: 2_000,
      onDiagnostic: (...fields) => sidecarDiagnostics.push(fields) });
    server.useGitHubAccess((owner, nodeId) => {
      assert.equal(nodeId, member.nodeId);
      if (owner !== "held") return access.readToken(owner);
      heldReads++;
      return held.promise;
    }, () => generation);
    let admitted = false;
    const connector = new FleetConnector({
      uplinkUrl: uplinkUrlFor(server.address().port), credential: member,
      daemon: { clientSocketPath: "/unused", protocolVersion: 20, forkCommit: "test", helloTimeoutMs: 1_000, maxFrameBytes: 4_194_304 },
      session: { defaultGeometry: { width: 120, height: 40 }, maxPendingFrames: 8, maxPendingBytes: 1_024,
        reobserveBudget: 2, reobserveWindowMs: 60_000, baselineTimeoutMs: 1_000 },
      feedSource: scriptedFeedSource(member.nodeId).source, reconnectInitialDelayMs: 60_000, reconnectMaxDelayMs: 60_000,
      onDiagnostic: (...fields) => { connectorDiagnostics.push(fields); if (fields[0] === `connector admitted as node ${member.nodeId}`) admitted = true; },
    });
    register(() => connector.stop());
    assert.deepEqual(await connector.requestGitHubToken(`-${token}`, new AbortController().signal), { kind: "unavailable" });
    connector.start();
    await waitForUplinkCondition(() => admitted && server.hasControlLeg(member.nodeId), "member and host registered their control leg");
    return connector;
  }, async connector => {
    const request = (owner: string, signal = new AbortController().signal) => connector.requestGitHubToken(owner, signal);
    for (const row of rows) {
      const reading = await request(row.owner.toUpperCase());
      assert.equal(reading.kind === "available" && reading.token === row.token, true);
    }
    assert.deepEqual(await request("third"), { kind: "missing", browserOrigin: "https://cairn-host" });
    vaultError = new Error(`vault rejected ${token} ${Buffer.from(token).toString("base64")}`);
    assert.deepEqual(await request("first"), { kind: "unavailable" });
    generation = undefined;
    assert.deepEqual(await request("first"), { kind: "unavailable" });
    assert.equal(reads, 4);
    assert.deepEqual(await request("first", AbortSignal.abort()), { kind: "unavailable" });
    generation = 0;
    const abandoned = new AbortController();
    const timedOut = request("held", abandoned.signal);
    await waitForUplinkCondition(() => heldReads === 1, "the host started the held read");
    abandoned.abort();
    assert.deepEqual(await timedOut, { kind: "unavailable" });
    const stopping = request("held");
    await waitForUplinkCondition(() => heldReads === 2, "the host started the second held read");
    void connector.stop();
    assert.deepEqual(await stopping, { kind: "unavailable" });
    held.resolve({ kind: "missing" });
    await waitForUplinkCondition(() => tokenLines(sidecarDiagnostics, "github-token-reply", SIDECAR_TOKEN_KEYS).length === 7,
      "the host logged every token reply");
    const connectorLines = tokenLines(connectorDiagnostics, "github-token-request", CONNECTOR_TOKEN_KEYS);
    const sidecarLines = tokenLines(sidecarDiagnostics, "github-token-reply", SIDECAR_TOKEN_KEYS);
    assert.deepEqual(connectorLines.map(line => [line.owner, line.kind]), [["invalid-owner", "not-sent"], ["first", "available"], ["second", "available"],
      ["third", "missing"], ["first", "unavailable"], ["first", "unavailable"], ["first", "timeout"], ["held", "timeout"], ["held", "stopped"]]);
    const replies = new Map(sidecarLines.map(line => [line.requestId, line]));
    assert.deepEqual(connectorLines.slice(1, 6).map(line => {
      const reply = replies.get(line.requestId);
      return [reply?.nodeId, reply?.owner, reply?.kind, reply?.sent];
    }), [[member.nodeId, "first", "available", true], [member.nodeId, "second", "available", true], [member.nodeId, "third", "missing", true],
      [member.nodeId, "first", "error", true], [member.nodeId, "first", "stale-leg", true]]);
    const secrets = [token, Buffer.from(token).toString("base64"), ...rows.map(row => row.token)];
    const text = rendered([...connectorDiagnostics, ...sidecarDiagnostics]);
    assert.deepEqual(secrets.filter(secret => text.includes(secret)), []);
  }, "GitHub owner token delivery");
});

// Test contract corrected because: a dropped control link leaves an in-flight token request pending until its caller's deadline.
void test("a refused token send logs not-sent, and a token deadline while disconnected logs link-down", async () => {
  const member = { nodeId: "member", secret: "fixture-machine-credential" };
  const diagnostics: unknown[][] = [];
  let refuseTokenRequest = false;
  let heldReads = 0;
  await withBoundedUplinkFixture(async register => {
    const memory = memoryUplink(secret => secret === member.secret ? member.nodeId : undefined);
    const server = await startUplink(register, { bindHost: "127.0.0.1", port: 0, verifier: new StaticMachineRegistry([member]),
      helloTimeoutMs: 2_000, transportFactory: memory.transportFactory });
    server.useGitHubAccess(() => { heldReads++; return new Promise<GitHubTokenResult>(() => undefined); }, () => 0);
    let admitted = false;
    const connector = new FleetConnector({
      uplinkUrl: uplinkUrlFor(server.address().port), credential: member,
      daemon: { clientSocketPath: "/unused", protocolVersion: 20, forkCommit: "test", helloTimeoutMs: 1_000, maxFrameBytes: 4_194_304 },
      session: { defaultGeometry: { width: 120, height: 40 }, maxPendingFrames: 8, maxPendingBytes: 1_024,
        reobserveBudget: 2, reobserveWindowMs: 60_000, baselineTimeoutMs: 1_000 },
      feedSource: scriptedFeedSource(member.nodeId).source, reconnectInitialDelayMs: 60_000, reconnectMaxDelayMs: 60_000,
      socketFactory: (url, subprotocols) => {
        const socket = memory.connectorSocketFactory(url, subprotocols);
        const send = socket.send.bind(socket);
        return { ...socket, send: text => {
          if (refuseTokenRequest && text.includes("connector.github-token.request")) throw new Error("this socket refuses the token request");
          send(text);
        } };
      },
      onDiagnostic: (...fields) => { diagnostics.push(fields); if (fields[0] === `connector admitted as node ${member.nodeId}`) admitted = true; },
    });
    register(() => connector.stop());
    connector.start();
    await waitForUplinkCondition(() => admitted && server.hasControlLeg(member.nodeId), "member and host registered their control leg");
    return { connector, memory };
  }, async ({ connector, memory }) => {
    refuseTokenRequest = true;
    assert.deepEqual(await connector.requestGitHubToken("first", new AbortController().signal), { kind: "unavailable" });
    refuseTokenRequest = false;
    const deadline = new AbortController();
    const linkDown = Promise.withResolvers<void>();
    const pending = connector.requestGitHubToken("first", deadline.signal, down => {
      if (down) linkDown.resolve();
    });
    await waitForUplinkCondition(() => heldReads === 1, "the host started the held read");
    assert.equal(memory.dropControlLink(), true);
    await linkDown.promise;
    deadline.abort();
    assert.deepEqual(await pending, { kind: "unavailable" });
    assert.deepEqual(tokenLines(diagnostics, "github-token-request", CONNECTOR_TOKEN_KEYS).map(line => line.kind), ["not-sent", "link-down"]);
  }, "GitHub token request link outcomes");
});

void test("the host logs one line for each GitHub token request, whether or not it answered", async () => {
  const member = { nodeId: "member", secret: "fixture-machine-credential" };
  const token = GITHUB_FINE_GRAINED_TOKEN_PREFIX + "Fixture".repeat(5);
  const diagnostics: unknown[][] = [];
  await withBoundedUplinkFixture(async register => {
    const memory = memoryUplink(secret => secret === member.secret ? member.nodeId : undefined);
    const server = await startUplink(register, { bindHost: "127.0.0.1", port: 0, verifier: new StaticMachineRegistry([member]),
      helloTimeoutMs: 2_000, transportFactory: memory.transportFactory, onDiagnostic: (...fields) => diagnostics.push(fields) });
    return { memory, server };
  }, async ({ memory, server }) => {
    const lines = () => tokenLines(diagnostics, "github-token-reply", SIDECAR_TOKEN_KEYS);
    const dial = (protocolVersion: number) => {
      const socket = memory.dialRawLeg(member.secret);
      assert.ok(socket);
      const replies: string[] = [];
      socket.onMessage(text => { if (text.includes("connector.github-token.reply")) replies.push(text); });
      const send = (frame: object) => socket.send(JSON.stringify(frame));
      send({ type: "connector.hello", protocolVersion, forkCommit: "8504e5cf", daemonProtocolVersion: 20 });
      send({ type: "connector.feed.status", status: "feed-available" });
      return { replies, ask: async (owner: string) => {
        const count = lines().length;
        send({ type: "connector.github-token.request", owner, requestId: randomUUID() });
        await waitForUplinkCondition(() => lines().length > count, `the host logged the request for ${owner}`);
      } };
    };
    const leg = dial(CONNECTOR_PROTOCOL_VERSION);
    await waitForUplinkCondition(() => server.hasControlLeg(member.nodeId), "the raw leg became the control leg");
    await leg.ask("first");
    let generation: number | undefined;
    let read = (): Promise<GitHubTokenResult> => Promise.resolve({ kind: "available", token });
    server.useGitHubAccess(() => read(), () => generation);
    await leg.ask("first");
    generation = 0;
    const held = Promise.withResolvers<GitHubTokenResult>();
    let holding = false;
    read = () => { holding = true; return held.promise; };
    const staleAfterRead = leg.ask("first");
    await waitForUplinkCondition(() => holding, "the read is held");
    generation = undefined;
    held.resolve({ kind: "available", token });
    await staleAfterRead;
    generation = 0;
    read = () => Promise.reject(new Error(`vault rejected ${token} ${Buffer.from(token).toString("base64")}`));
    await leg.ask("first");
    read = () => Promise.resolve({ kind: "available", token });
    memory.throwOnNextUplinkSend();
    await leg.ask("first");
    await leg.ask("first");
    assert.deepEqual(lines().map(line => [line.kind, line.sent]), [["no-reader", true], ["stale-leg", true],
      ["stale-leg", false], ["error", true], ["available", false], ["available", true]]);
    assert.equal(leg.replies.length, 4);
    const text = rendered(diagnostics);
    assert.deepEqual([token, Buffer.from(token).toString("base64")].filter(secret => text.includes(secret)), []);
  }, "GitHub token reply lines");
});

void test("an owner's access reads its status and generation from the same row, and an unreadable vault or an unchecked row stays distinct from a ready one", async () => {
  const token = GITHUB_FINE_GRAINED_TOKEN_PREFIX + "Fixture".repeat(5);
  const unchecked = randomUUID();
  const row = (owner: string, status: string, generation: string) => ({ owner, expiresAt: null, status, generation, token });
  let saved: string | undefined = JSON.stringify([
    row("trig-point", "readable", randomUUID()), row("contoso", "denied", randomUUID()), row("unchecked", "unknown", unchecked),
  ]);
  const vault = { label: "GitHub", read: () => (saved === undefined ? Promise.reject(new Error("keychain locked")) : Promise.resolve(saved)), takeWriteLock: () => Promise.resolve(undefined), write: () => Promise.resolve() };
  const routes = new GitHubAccessRoutes(sidecarConfig({ authToken: VALID_TOKEN }), vault);
  const ready = await routes.readOwnerAccess("trig-point");
  assert.equal(ready.kind === "ready" && ready.token === token, true);
  assert.deepEqual(await routes.readOwnerAccess("contoso"), { kind: "no-access", reason: "denied" });
  assert.deepEqual(await routes.readOwnerAccess("acme"), { kind: "no-access", reason: "missing" });
  assert.deepEqual(await routes.readOwnerAccess("unchecked"), { kind: "unchecked" });
  saved = undefined;
  assert.deepEqual(await routes.readOwnerAccess("trig-point"), { kind: "unreadable" });
});

void test("CAI-6013: the ready owners are the vault rows that are neither denied nor unchecked, and an unreadable or empty vault has none", async () => {
  const token = GITHUB_FINE_GRAINED_TOKEN_PREFIX + "Fixture".repeat(5);
  const row = (owner: string, status: string) => ({ owner, expiresAt: null, status, generation: randomUUID(), token });
  let saved: string | undefined = JSON.stringify([row("trig-point", "readable"), row("contoso", "denied"), row("unchecked", "unknown"), row("old-owner", "readable")]);
  const vault = { label: "GitHub", read: () => (saved === undefined ? Promise.reject(new Error("keychain locked")) : Promise.resolve(saved)), takeWriteLock: () => Promise.resolve(undefined), write: () => Promise.resolve() };
  assert.deepEqual(await readReadyOwners(vault), ["trig-point", "old-owner"]);
  saved = "[]";
  assert.deepEqual(await readReadyOwners(vault), []);
  saved = undefined;
  assert.deepEqual(await readReadyOwners(vault), []);
});
