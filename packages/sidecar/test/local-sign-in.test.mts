import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  LOCAL_SIGN_IN_CAPABILITY, LOCAL_SIGN_IN_CODE_PATH, LOCAL_SIGN_IN_END_PATH, LOCAL_SIGN_IN_HEADER, LOCAL_SIGN_IN_PATH, LOCAL_SIGN_IN_SUBPROTOCOL_PREFIX,
  LINEAR_TEAM_KEYS_PATH, PROTOCOL_VERSION_MAX, PROTOCOL_VERSION_MIN, SIDECAR_AUTH_SUBPROTOCOL, SIDECAR_HEALTHZ_PATH,
} from "@cairn/contract";
import { runClientHello } from "../src/handshake/hello.ts";
import { createOperatorList } from "../src/operator-list.ts";
import { LOCAL_SIGN_IN_CODE_MS, LOCAL_SIGN_IN_IDLE_MS, LOCAL_SIGN_IN_USE_SAVE_MS } from "../src/local-sign-in.ts";
import { closeWhenEnded, type SidecarConnection, type SidecarHandle } from "../src/sidecar.ts";
import { closeTestSidecar, openWebSocket, rawUpgrade, sidecarConfig, startHandshakeTestSidecar, VALID_TOKEN, withTestDeadline } from "./helpers.mts";

async function host(context: TestContext, extra: { access?: boolean; port?: number; bindHost?: string } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "cairn-sign-in-"));
  const path = join(directory, "local-sign-ins.json");
  // The host's operator checks read the real clock, so the stepped one starts beside it.
  const clock = { now: Date.now() };
  const timers = new Set<{ run: () => void; at: number }>();
  const connections: SidecarConnection[] = [];
  const diagnostics: string[] = [];
  const writes: string[] = [];
  const handles: SidecarHandle[] = [];
  const start = async (port = extra.port ?? 0) => {
    const handle = await startHandshakeTestSidecar({ ...sidecarConfig({ authToken: VALID_TOKEN, ...(extra.bindHost === undefined ? {} : { bindHost: extra.bindHost }), ...(extra.access === true ? { access: true } : {}) }), port }, {
      onConnection: connection => { connections.push(connection); },
      readTeamKeys: () => ({ teams: [], unread: false }),
      localSignIns: {
        path, now: () => clock.now, onDiagnostic: message => diagnostics.push(message),
        write: (target, text) => { writes.push(text); return writeFile(target, text, { mode: 0o600 }); },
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
  const advance = (milliseconds: number) => {
    clock.now += milliseconds;
    for (const entry of [...timers]) if (entry.at <= clock.now && timers.delete(entry)) entry.run();
  };
  return { handle, start, path, local, call, mint, redeem, signIn, check, advance, connections, diagnostics, writes, clock };
}

async function openPage(handle: SidecarHandle, token: string) {
  const socket = await openWebSocket(handle, [SIDECAR_AUTH_SUBPROTOCOL, `${LOCAL_SIGN_IN_SUBPROTOCOL_PREFIX}${token}`]);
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
  assert.equal((await world.redeem(first.code!, "http://evil.invalid")).status, 403);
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
  await world.check(used, "POST");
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
  const world = await host(context);
  const token = await world.signIn();
  const written = world.writes.length;
  for (let index = 0; index < 5; index += 1) {
    world.advance(1_000);
    await world.check(token, "POST");
  }
  assert.equal(world.writes.length, written);
  world.advance(LOCAL_SIGN_IN_USE_SAVE_MS);
  await world.check(token, "POST");
  const used = world.clock.now;
  await world.check(token, "POST");
  assert.equal(world.writes.length, written + 1);
  await closeTestSidecar(world.handle);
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
