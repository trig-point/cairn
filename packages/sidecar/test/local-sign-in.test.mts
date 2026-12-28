import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { WebSocket } from "ws";
import {
  LOCAL_SIGN_IN_CAPABILITY, LOCAL_SIGN_IN_CODE_PATH, LOCAL_SIGN_IN_END_PATH, LOCAL_SIGN_IN_HEADER, LOCAL_SIGN_IN_PATH, LOCAL_SIGN_IN_SUBPROTOCOL_PREFIX,
  LINEAR_TEAM_KEYS_PATH, PROTOCOL_VERSION_MAX, PROTOCOL_VERSION_MIN, SIDECAR_AUTH_SUBPROTOCOL, SIDECAR_HEALTHZ_PATH,
  PROVIDER_ACCOUNTS_PATH, LOCAL_SIGN_IN_CODE_MS,
} from "@cairn/contract";
import { SecretValue, type CairnConfig } from "@cairn/contract/config";
import { AgentProfileRoutes } from "../src/agent-profile.ts";
import { credentialSubprotocol } from "../src/auth.ts";
import { runClientHello } from "../src/handshake/hello.ts";
import { createOperatorList } from "../src/operator-list.ts";
import { LOCAL_SIGN_IN_IDLE_MS, LOCAL_SIGN_IN_SAVE_RETRY_MS, LOCAL_SIGN_IN_USE_SAVE_MS } from "../src/local-sign-in.ts";
import { openLocalSignIns } from "../src/local-sign-in.ts";
import { closeWhenEnded, type SidecarConnection, type SidecarHandle } from "../src/sidecar.ts";
import { ALLOWED_ORIGIN, closeTestSidecar, rawUpgrade, sidecarConfig, startHandshakeTestSidecar, VALID_TOKEN, waitForTestCondition, withTestDeadline } from "./helpers.mts";

const CHANGE = "/test/change";

// These cases delete and overwrite files, so no folder here may be a real one, with a rule taken out too.
const madeUpHome = mkdtempSync(join(tmpdir(), "cairn-sign-in-home-"));
for (const name of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_DATA_HOME", "GH_CONFIG_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME"]) {
  process.env[name] = join(madeUpHome, name);
}
test.after(() => { rmSync(madeUpHome, { recursive: true, force: true }); });

async function host(context: TestContext, extra: { access?: boolean; port?: number; bindHost?: string; passphrase?: false; storage?: true } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "cairn-sign-in-"));
  const path = join(directory, "local-sign-ins.json");
  // The host's operator checks read the real clock, so the stepped one starts beside it.
  const clock = { now: Date.now() };
  const timers = new Set<{ run: () => void; at: number }>();
  const connections: SidecarConnection[] = [];
  const diagnostics: string[] = [];
  const writes: string[] = [];
  // Stands in for a full disk or a file another program holds.
  const broken = { write: false, remove: false };
  // Holds writes back, and notes whether the file stood at each one that failed.
  const held: { gate?: Promise<void>; entered: number; stood: boolean[] } = { entered: 0, stood: [] };
  const handles: SidecarHandle[] = [];
  const start = async (port = extra.port ?? 0) => {
    const handle = await startHandshakeTestSidecar({ ...sidecarConfig({ ...(extra.passphrase === false ? {} : { authToken: VALID_TOKEN }), ...(extra.bindHost === undefined ? {} : { bindHost: extra.bindHost }), ...(extra.access === true ? { access: true } : {}) }), port }, {
      onConnection: connection => { connections.push(connection); },
      readTeamKeys: () => ({ teams: [], unread: false }),
      providerAccounts: { dispatch: () => Promise.resolve(undefined), onDiagnostic: () => undefined },
      // A change a signed-in page makes; only an accepted one is use.
      linearConnections: { handleHttp: (request: { url?: string }, response: { writeHead(code: number): { end(): void } }) => {
        if (request.url !== CHANGE) return false;
        response.writeHead(200).end();
        return true;
      } } as never,
      localSignIns: {
        path, now: () => clock.now, onDiagnostic: message => diagnostics.push(message),
        ...(extra.storage === undefined ? {} : {
          write: async (target: string, text: string) => {
            held.entered += 1;
            await held.gate;
            if (broken.write) {
              held.stood.push(existsSync(target));
              throw new Error("disk full");
            }
            await writeFile(target, text, { mode: 0o600 });
            writes.push(text);
          },
          remove: async (target: string) => {
            if (broken.remove) throw new Error("file held");
            await rm(target, { force: true });
          },
        }),
        timer: (run, delayMs) => { const entry = { run, at: clock.now + delayMs }; timers.add(entry); return () => timers.delete(entry); },
      },
    });
    handles.push(handle);
    return handle;
  };
  context.after(async () => {
    for (const handle of handles) await closeTestSidecar(handle);
    await rm(directory, { recursive: true, force: true });
  });
  const handle = await start();
  const local = `http://localhost:${String(handle.address.port)}`;
  const call = (path: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${String(handle.address.port)}${path}`, init);
  const mint = async (token = VALID_TOKEN) => {
    const response = await call(LOCAL_SIGN_IN_CODE_PATH, { method: "POST", headers: { authorization: `Bearer ${token}` } });
    return { status: response.status, body: await response.json() as { code?: string; origin?: string } };
  };
  const redeem = async (code: string, origin = local) => {
    const response = await call(LOCAL_SIGN_IN_PATH, { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ code }) });
    return { status: response.status, body: await response.json() as { signIn?: string; error?: string } };
  };
  const signIn = async () => (await redeem((await mint()).body.code!)).body.signIn!;
  const check = async (token: string, method = "GET", target = LOCAL_SIGN_IN_PATH) => {
    const response = await call(target, { method, headers: { [LOCAL_SIGN_IN_HEADER]: token } });
    return { status: response.status, body: await response.json() as { error?: string } };
  };
  const change = async (token: string, path = CHANGE) => {
    const answer = await call(path, { method: "POST", headers: { [LOCAL_SIGN_IN_HEADER]: token } });
    await answer.arrayBuffer();
    await new Promise(resolve => setImmediate(resolve));
    return answer.status;
  };
  const advance = (milliseconds: number) => {
    clock.now += milliseconds;
    for (const entry of [...timers]) if (entry.at <= clock.now && timers.delete(entry)) entry.run();
  };
  return { handle, start, path, local, call, mint, redeem, signIn, check, advance, connections, diagnostics, writes, clock, broken, held, change };
}

async function openPage(handle: SidecarHandle, token: string) {
  const socket = new WebSocket(`ws://127.0.0.1:${String(handle.address.port)}/ws`,
    [SIDECAR_AUTH_SUBPROTOCOL, `${LOCAL_SIGN_IN_SUBPROTOCOL_PREFIX}${token}`], { origin: `http://localhost:${String(handle.address.port)}` });
  await withTestDeadline(new Promise((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); }), "the page connects");
  const closed = new Promise<number>(resolve => socket.once("close", code => resolve(code)));
  const hello = await withTestDeadline(runClientHello(socket, {
    requestId: "page-hello", protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX }, capabilities: [LOCAL_SIGN_IN_CAPABILITY], timeoutMilliseconds: 1_000,
  }), "hello");
  return { socket, hello, closed };
}

void test("cairn open's code signs in once, within 60 seconds, from the page's own origin only", async context => {
  const world = await host(context);
  assert.equal((await world.mint("wrong")).status, 403);
  const first = (await world.mint()).body;
  assert.equal(first.origin, world.local);
  assert.equal((await world.redeem(first.code!, ALLOWED_ORIGIN)).status, 403);
  assert.equal((await world.redeem(first.code!)).status, 200, "a foreign page burned the code");
  assert.equal((await world.redeem(first.code!)).status, 401, "the code worked twice");
  const late = (await world.mint()).body.code!;
  world.advance(LOCAL_SIGN_IN_CODE_MS);
  assert.equal((await world.redeem(late)).status, 401, "the code outlived 60 seconds");
  const health = await (await world.call(SIDECAR_HEALTHZ_PATH)).json() as { accessVerification: string };
  assert.equal(health.accessVerification, "local");
});

void test("ending a sign-in closes its open page at once and leaves the others", async context => {
  const world = await host(context);
  const [mine, other] = [await world.signIn(), await world.signIn()];
  const page = await openPage(world.handle, mine);
  const beside = await openPage(world.handle, other);
  assert.ok(page.hello.peerCapabilities.includes(LOCAL_SIGN_IN_CAPABILITY));
  assert.notEqual(page.hello.ownerId, beside.hello.ownerId);
  assert.equal(world.connections[0]!.operatorAccess?.email, "local operator");
  assert.equal(world.connections[0]!.browserSocket, true, "a signed-in page was not counted as a page");
  const upgrade = (origin: string) => rawUpgrade(world.handle, { headers: [`Origin: ${origin}`, `Sec-WebSocket-Protocol: ${SIDECAR_AUTH_SUBPROTOCOL}, ${LOCAL_SIGN_IN_SUBPROTOCOL_PREFIX}${mine}`] });
  assert.match(await upgrade(world.local), /^HTTP\/1\.1 101/u, "the page's localhost origin was refused");
  assert.match(await upgrade(ALLOWED_ORIGIN), /^HTTP\/1\.1 403/u, "a sign-in was taken from another configured origin");
  assert.equal((await world.check(mine, "POST", LOCAL_SIGN_IN_END_PATH)).status, 200);
  assert.equal(await withTestDeadline(page.closed, "the page is closed"), 1008);
  assert.equal(world.connections[0]!.revoked?.aborted, true, "waiting writes were not stopped");
  assert.equal(world.connections[1]!.revoked?.aborted, false);
  assert.equal((await world.check(mine)).status, 401);
  assert.equal((await world.check(other)).status, 200);
  assert.match(await upgrade(world.local), /^HTTP\/1\.1 403/u);
  beside.socket.close();
});

void test("a sign-in ends after 30 days without use, and reading is not use", async context => {
  const world = await host(context);
  const [used, idle] = [await world.signIn(), await world.signIn()];
  const page = await openPage(world.handle, idle);
  world.advance(LOCAL_SIGN_IN_IDLE_MS - 1);
  assert.equal((await world.check(idle)).status, 200);
  await world.change(used);
  // Refused, so it is no use.
  assert.equal(await world.change(idle, LOCAL_SIGN_IN_PATH), 403);
  world.advance(1);
  assert.equal(await withTestDeadline(page.closed, "the idle page is closed"), 1008);
  assert.equal((await world.check(idle)).status, 401);
  assert.equal((await world.check(used)).status, 200);
});

void test("sign-ins are kept owner-only across a restart, without the token, and an unreadable file signs out by name", async context => {
  // A strict umask would hide a write that asks for no mode.
  const umask = process.umask(0o022);
  context.after(() => { process.umask(umask); });
  const world = await host(context);
  const token = await world.signIn();
  if (process.platform !== "win32") assert.equal((await stat(world.path)).mode & 0o777, 0o600);
  assert.ok(!(await readFile(world.path, "utf8")).includes(token));
  await closeTestSidecar(world.handle);
  const port = world.handle.address.port;
  const restarted = await world.start(port);
  assert.equal((await world.check(token)).status, 200);
  await closeTestSidecar(restarted);
  await writeFile(world.path, "{");
  await world.start(port);
  assert.deepEqual(await world.check(token), { status: 401, body: { error: "The sign-in file could not be read (not valid)" } });
});

void test("no code is given while another program listens on [::1] at the port, and one is once it is gone", async context => {
  const other = createServer();
  await new Promise<void>(resolve => other.listen(0, "::1", resolve));
  context.after(() => { other.close(); });
  const address = other.address();
  assert.ok(address !== null && typeof address !== "string");
  const world = await host(context, { port: address.port });
  assert.equal((await world.mint()).status, 409);
  assert.equal((await world.mint()).status, 409);
  const localhost = `Origin: http://localhost:${String(world.handle.address.port)}`;
  const credential = `Sec-WebSocket-Protocol: ${SIDECAR_AUTH_SUBPROTOCOL}, ${credentialSubprotocol(new SecretValue(VALID_TOKEN))}`;
  assert.match(await rawUpgrade(world.handle, { headers: [localhost, credential] }), /^HTTP\/1\.1 403/u, "localhost was accepted while another program holds it");
  assert.match(await rawUpgrade(world.handle, { headers: [`Origin: ${ALLOWED_ORIGIN}`, credential] }), /^HTTP\/1\.1 101/u);
  assert.equal(world.diagnostics.filter(message => message.startsWith("Local sign-in is off")).length, 1);
  await new Promise(resolve => other.close(resolve));
  assert.equal((await world.mint()).status, 200);
});

void test("a host bound to ::1 signs in too, and one bound elsewhere says why not", async context => {
  const onSix = await host(context, { bindHost: "::1" });
  assert.equal((await onSix.mint()).body.origin, onSix.local);
  assert.ok(await onSix.signIn());
  const everywhere = await host(context, { bindHost: "0.0.0.0" });
  assert.deepEqual(await everywhere.mint(), { status: 409, body: { error: "Sign-in needs the host on 127.0.0.1 or ::1" } });
});

void test("uses inside an hour write nothing, a later one writes once, and a restart keeps that time", async context => {
  const world = await host(context, { storage: true });
  const token = await world.signIn();
  const written = world.writes.length;
  for (let index = 0; index < 5; index += 1) {
    world.advance(1_000);
    await world.change(token);
  }
  assert.equal(world.writes.length, written);
  world.advance(LOCAL_SIGN_IN_USE_SAVE_MS);
  await world.change(token);
  const used = world.clock.now;
  await world.change(token);
  await waitForTestCondition(() => world.writes.length > written, "the use is written");
  await closeTestSidecar(world.handle);
  assert.equal(world.writes.length, written + 1);
  assert.equal((JSON.parse(await readFile(world.path, "utf8")) as { signIns: Array<{ usedAt: number }> }).signIns[0]!.usedAt, used);
});

void test("a sign-in that already ended closes the socket that still arrives", () => {
  const ended = new AbortController();
  ended.abort();
  const closed: number[] = [];
  closeWhenEnded({ close: (code: number) => { closed.push(code); }, once: () => undefined } as never, ended.signal);
  assert.deepEqual(closed, [1008]);
});

void test("with Cloudflare Access there is no local sign-in", async context => {
  const world = await host(context, { access: true });
  assert.equal((await world.mint()).status, 404);
  const health = await (await world.call(SIDECAR_HEALTHZ_PATH)).json() as { accessVerification: string };
  assert.equal(health.accessVerification, "on");
});

void test("a settings route takes the sign-in, and still the passphrase", async context => {
  const world = await host(context);
  const asked = async (headers: Record<string, string>) => (await world.call(LINEAR_TEAM_KEYS_PATH, { headers })).status;
  assert.equal(await asked({ [LOCAL_SIGN_IN_HEADER]: await world.signIn() }), 200);
  assert.equal(await asked({ authorization: `Bearer ${VALID_TOKEN}` }), 200);
  assert.equal(await asked({ [LOCAL_SIGN_IN_HEADER]: "not-a-sign-in" }), 403);
});

void test("an operator list waits again, not in a loop, when use moved the sign-in's end", () => {
  let expiresAt = Date.now() + 1_000;
  const waits: Array<{ run: () => void; delayMs: number }> = [];
  const list = createOperatorList({
    live: () => Date.now() < expiresAt, message: () => ({ type: "error" }) as never, signedOut: () => ({ type: "error" }) as never,
    onChange: () => () => undefined, timer: (run, delayMs) => { waits.push({ run, delayMs }); return () => undefined; },
  });
  list.subscribe("request", { operatorAccess: { email: "local operator", get expiresAt() { return expiresAt; } }, send: () => undefined } as never);
  expiresAt += 60_000;
  waits[0]!.run();
  assert.ok(waits[1]!.delayMs > 30_000, "the list armed for the old end time");
});

const fileHolds = async (path: string): Promise<number> => (JSON.parse(await readFile(path, "utf8")) as { signIns: unknown[] }).signIns.length;

void test("an end that cannot be saved is never answered as done, and the sign-in stays refused", async context => {
  const world = await host(context, { storage: true });
  const token = await world.signIn();
  Object.assign(world.broken, { write: true, remove: true });
  for (let index = 0; index < 2; index += 1) {
    assert.equal((await world.check(token, "POST", LOCAL_SIGN_IN_END_PATH)).status, 503);
    assert.equal((await world.check(token)).status, 401);
  }
  assert.equal(await fileHolds(world.path), 1);
  world.broken.write = false;
  const written = world.writes.length;
  world.advance(LOCAL_SIGN_IN_SAVE_RETRY_MS);
  await waitForTestCondition(() => world.writes.length > written, "the retry writes");
  assert.equal(await fileHolds(world.path), 0);
  await closeTestSidecar(world.handle);
  await world.start(world.handle.address.port);
  assert.equal((await world.check(token)).status, 401);
});

void test("a file that cannot be replaced is removed, and the live sign-ins are written back", async context => {
  const world = await host(context, { storage: true });
  const [ended, kept] = [await world.signIn(), await world.signIn()];
  world.broken.write = true;
  assert.equal((await world.check(ended, "POST", LOCAL_SIGN_IN_END_PATH)).status, 200);
  await assert.rejects(stat(world.path), { code: "ENOENT" });
  world.broken.write = false;
  await closeTestSidecar(world.handle);
  await world.start(world.handle.address.port);
  assert.equal((await world.check(ended)).status, 401);
  assert.equal((await world.check(kept)).status, 200);
});

void test("a sign-in that could not be saved gives the page no secret and is never saved later", async context => {
  const world = await host(context, { storage: true });
  const code = (await world.mint()).body.code!;
  world.broken.write = true;
  const refused = await world.redeem(code);
  assert.equal(refused.status, 503);
  assert.equal(refused.body.signIn, undefined);
  world.broken.write = false;
  await closeTestSidecar(world.handle);
  assert.ok(world.writes.every(text => (JSON.parse(text) as { signIns: unknown[] }).signIns.length === 0), "the refused sign-in was written");
});

void test("closing the host saves an end that is still unsaved", async context => {
  const world = await host(context, { storage: true });
  const token = await world.signIn();
  Object.assign(world.broken, { write: true, remove: true });
  assert.equal((await world.check(token, "POST", LOCAL_SIGN_IN_END_PATH)).status, 503);
  world.broken.write = false;
  await closeTestSidecar(world.handle);
  assert.equal(await fileHolds(world.path), 0);
});

void test("without a passphrase in the config no code is given", async context => {
  const world = await host(context, { passphrase: false });
  const response = await world.call(LOCAL_SIGN_IN_CODE_PATH, { method: "POST" });
  assert.deepEqual([response.status, await response.json()], [409, { error: "Set sidecar.authToken in the config" }]);
});

void test("a file that could not be read at the start is read again before it is replaced", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async context => {
  const world = await host(context);
  const token = await world.signIn();
  await closeTestSidecar(world.handle);
  await chmod(world.path, 0o000);
  await world.start(world.handle.address.port);
  assert.match((await world.check(token)).body.error!, /could not be read \(EACCES\)/u);
  assert.equal((await world.redeem((await world.mint()).body.code!)).status, 503);
  await chmod(world.path, 0o600);
  const added = await world.signIn();
  assert.equal((await world.check(token)).status, 200, "the old sign-in was replaced");
  assert.equal((await world.check(added)).status, 200);
  assert.equal((await world.check("unknown")).body.error, "Signed out");
});

void test("a stored time in the future counts as now", async context => {
  const world = await host(context);
  const token = await world.signIn();
  await closeTestSidecar(world.handle);
  const file = JSON.parse(await readFile(world.path, "utf8")) as { signIns: Array<{ usedAt: number }> };
  file.signIns[0]!.usedAt += 2 * LOCAL_SIGN_IN_IDLE_MS;
  await writeFile(world.path, JSON.stringify(file));
  await world.start(world.handle.address.port);
  world.advance(LOCAL_SIGN_IN_IDLE_MS);
  assert.equal((await world.check(token)).status, 401);
});

void test("provider accounts stay refused to a local sign-in", async context => {
  const world = await host(context);
  const response = await world.call(PROVIDER_ACCOUNTS_PATH, { method: "POST", headers: { [LOCAL_SIGN_IN_HEADER]: await world.signIn() } });
  assert.deepEqual([response.status, await response.json()], [403, { error: "Operator sign-in required" }]);
});

void test("the agent profile cannot be reviewed on a host that signs browsers in itself", async () => {
  const config = { sidecar: { authToken: new SecretValue(VALID_TOKEN), allowedOrigins: [ALLOWED_ORIGIN] },
    tunnel: { browserHostname: new URL(ALLOWED_ORIGIN).hostname } } as unknown as CairnConfig;
  const profile = new AgentProfileRoutes(config, {} as never);
  const answered = Promise.withResolvers<string>();
  const response = { writeHead: () => response, setHeader: () => undefined, end: (body: string) => { answered.resolve(body); }, destroyed: false, headersSent: false };
  const request = { url: "/cairn/profile/control?action=review&value=x", method: "POST", headers: { authorization: `Bearer ${VALID_TOKEN}` }, socket: { remoteAddress: "127.0.0.1" } };
  assert.ok(profile.handleHttp(request as never, response as never, { acceptsPassphrase: true, verify: () => Promise.resolve({ kind: "absent" }) }));
  assert.match(await withTestDeadline(answered.promise, "the profile answers"), /requires Access/u);
});

void test("a sign-in that fails to save twice costs none of the others", async context => {
  const world = await host(context, { storage: true });
  const kept = await world.signIn();
  const code = (await world.mint()).body.code!;
  world.broken.write = true;
  assert.equal((await world.redeem(code)).status, 503);
  const retried = world.diagnostics.length;
  world.advance(LOCAL_SIGN_IN_SAVE_RETRY_MS);
  await waitForTestCondition(() => world.diagnostics.length >= retried + 2, "the retry fails too");
  assert.equal(await fileHolds(world.path), 1);
  assert.equal((await world.check(kept)).status, 200);
});

void test("no code is given while the host says why not, even once localhost is claimed", async context => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-sign-in-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const signIns = await openLocalSignIns({ path: join(directory, "local-sign-ins.json"), authToken: new SecretValue(VALID_TOKEN),
    origin: () => "http://localhost:1", claim: () => Promise.resolve("The host is stopping") });
  context.after(() => signIns.close());
  const answered = Promise.withResolvers<[number, string]>();
  let status = 0;
  const response = { writeHead: (code: number) => { status = code; return response; }, setHeader: () => undefined, end: (body: string) => { answered.resolve([status, body]); }, destroyed: false, headersSent: false };
  const request = { url: LOCAL_SIGN_IN_CODE_PATH, method: "POST", headers: { authorization: `Bearer ${VALID_TOKEN}` }, headersDistinct: { host: ["127.0.0.1:1"] }, socket: { remoteAddress: "127.0.0.1", localPort: 1 } };
  assert.ok(signIns.handleHttp(request as never, response as never));
  const [refused, body] = await withTestDeadline(answered.promise, "the code route answers");
  assert.equal(refused, 409, body);
});

void test("the profile's own pages refuse a local sign-in", async () => {
  const config = { sidecar: { authToken: new SecretValue(VALID_TOKEN), allowedOrigins: [ALLOWED_ORIGIN] },
    tunnel: { browserHostname: new URL(ALLOWED_ORIGIN).hostname } } as unknown as CairnConfig;
  const profile = new AgentProfileRoutes(config, { readProposal: () => Promise.resolve({}) } as never);
  const answered = Promise.withResolvers<[number, string]>();
  let status = 0;
  const response = { writeHead: (code: number) => { status = code; return response; }, setHeader: () => undefined, end: (body: string) => { answered.resolve([status, body]); }, destroyed: false, headersSent: false };
  const request = { url: "/cairn/profile/proposal?digest=x", method: "GET", headers: {}, socket: { remoteAddress: "127.0.0.1" } };
  const operatorAccess = { email: "local operator", expiresAt: Date.now() + 60_000 };
  assert.ok(profile.handleHttp(request as never, response as never, { acceptsPassphrase: true, verify: () => Promise.resolve({ kind: "identity", email: operatorAccess.email, operatorAccess }) }));
  const [refused, body] = await withTestDeadline(answered.promise, "the profile answers");
  assert.equal(refused, 403, body);
  assert.match(body, /Operator sign-in required/u);
});

void test("an idle expiry that cannot be saved costs none of the others", async context => {
  const world = await host(context, { storage: true });
  const [used, idle] = [await world.signIn(), await world.signIn()];
  world.advance(LOCAL_SIGN_IN_USE_SAVE_MS);
  const written = world.writes.length;
  await world.change(used);
  await waitForTestCondition(() => world.writes.length > written, "the use is written");
  world.broken.write = true;
  const reported = world.diagnostics.length;
  world.advance(LOCAL_SIGN_IN_IDLE_MS - LOCAL_SIGN_IN_USE_SAVE_MS);
  await waitForTestCondition(() => world.diagnostics.length > reported, "the write fails");
  assert.equal((await world.check(idle)).status, 401);
  assert.equal(await fileHolds(world.path), 2);
});

void test("an end that arrives while another write fails keeps the file until its own save has failed", async context => {
  const world = await host(context, { storage: true });
  const token = await world.signIn();
  const page = await openPage(world.handle, token);
  const code = (await world.mint()).body.code!;
  const gate = Promise.withResolvers<void>();
  const entered = world.held.entered;
  world.held.gate = gate.promise;
  world.broken.write = true;
  const exchange = world.redeem(code);
  await waitForTestCondition(() => world.held.entered > entered, "the exchange is being written");
  const ended = world.check(token, "POST", LOCAL_SIGN_IN_END_PATH);
  await withTestDeadline(page.closed, "the end arrived");
  gate.resolve();
  assert.equal((await exchange).status, 503);
  assert.equal((await ended).status, 200);
  assert.deepEqual(world.held.stood, [true, true], "the file was removed before the end was tried");
  await assert.rejects(stat(world.path), { code: "ENOENT" });
});
