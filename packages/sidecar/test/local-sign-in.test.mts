import { MERGE_STOPS_SWITCH_API_PATH } from "@cairn/contract/lifted-stops";
import { LiftedStopStore } from "../src/lifted-stops.ts";
import { createLiftedStopsRoute } from "../src/lifted-stops-route.ts";
import { personCheckContentDigest } from "../src/person-check-http.ts";
import { softwareKey } from "./support/person-check-key.mts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter, getEventListeners } from "node:events";
import { createServer, request as httpRequest, type Server } from "node:http";
import { isLiveOperator } from "../src/access/index.ts";
import type { AddressInfo } from "node:net";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { WebSocket } from "ws";
import {
  LOCAL_SIGN_IN_CAPABILITY, LOCAL_SIGN_IN_LIST_CAPABILITY, LOCAL_SIGN_IN_CODE_PATH, LOCAL_SIGN_IN_LIST_PATH, LOCAL_SIGN_IN_END_OTHER_PATH, type LocalSignInList, LOCAL_SIGN_IN_END_PATH, LOCAL_SIGN_IN_HEADER, LOCAL_SIGN_IN_PATH, LOCAL_SIGN_IN_REPAIR, LOCAL_SIGN_IN_UNAVAILABLE, LOCAL_SIGN_IN_SUBPROTOCOL_PREFIX, LOCAL_SIGN_IN_USE_PATH,
  LANE_TEMPLATES_PATH, LINEAR_TEAM_KEYS_PATH, LINEAR_TICKET_PATH, REPOSITORY_LAYOUT_PATH, REPOSITORY_ONBOARDING_PATH, PROTOCOL_VERSION_MAX, PROTOCOL_VERSION_MIN, SIDECAR_AUTH_SUBPROTOCOL, SIDECAR_HEALTHZ_PATH,
  PROVIDER_ACCOUNTS_PATH, PROVIDER_ENDPOINTS_PATH, PROVIDER_KEYS_PATH, LOCAL_SIGN_IN_CODE_MS, PROFILE_CONTROL_PATH, PROFILE_REVIEW_API_PATH,
  PERSON_CHECK_PROOF_HEADER, SWITCH_MERGE_STOPS, UPDATE_NOTICE_CAPABILITY, PERSON_CHECK_CHALLENGE_MS, PERSON_CHECK_FILE_NAME, PERSON_CHECK_PATH, SAVE_PROVIDER_KEY, PERSON_CHECK_RECOVERY_FLAG, PERSON_CHECK_REPAIR,
} from "@cairn/contract";
import { SecretValue, type CairnConfig } from "@cairn/contract/config";
import { machineSubprotocols } from "@cairn/contract/fleet";
import { movePlanDigest, readMoveYes, writeHostMove } from "@cairn/contract/host-move";
import { MOVE_STOP_API_PATH, MOVE_VIEW_API_PATH, MOVE_YES_API_PATH, type MovePlan } from "@cairn/contract/host-move-view";
import { hostInstallMode } from "@cairn/contract/install-config";
import { openProgramRun, readRoleMoveDecision, ROLE_MOVE_RUN } from "@cairn/contract/program-run";
import { WORKFLOW_CHANGE_HAND_BACK_API_PATH, WORKFLOW_CHANGE_PRESS_API_PATH, WORKFLOW_CHANGE_VIEW_API_PATH } from "@cairn/contract/workflow-change-view";
import { AgentProfileRoutes } from "../src/agent-profile.ts";
import { credentialSubprotocol } from "../src/auth.ts";
import { FeedConsumer } from "../src/feed/index.ts";
import { CorpusApprovalHandler } from "../src/corpus-approval/index.ts";
import { MachineAuthorityRegistry } from "../src/connector-uplink/machine-authority.ts";
import { StaticMachineRegistry } from "../src/connector-uplink/registry.ts";
import { dialOutcome, startUplink } from "./connector-uplink-harness.mts";
import { runClientHello } from "../src/handshake/hello.ts";
import { createHostMoveRoute } from "../src/host-move.ts";
import { LeaseRegistry } from "../src/lease/index.ts";
import { createOperatorList } from "../src/operator-list.ts";
import { LOCAL_SIGN_IN_IDLE_MS, LOCAL_SIGN_IN_SAVE_RETRY_MS, LOCAL_SIGN_IN_USE_SAVE_MS } from "../src/local-sign-in.ts";
import { savePersonRecoveryPermit } from "../src/person-check-store.ts";
import { openLocalSignIns } from "../src/local-sign-in.ts";
import { FeedLeaseRouterController, MessageRouter } from "../src/router/index.ts";
import { savesCredentialsFromPage, savesFromPage, serveSettingsRoute } from "../src/settings-http.ts";
import { closeWhenEnded, type SidecarConnection, type SidecarHandle, type StartSidecarOptions } from "../src/sidecar.ts";
import { createWorkflowChangeRoute } from "../src/workflow-change-route.ts";
import { TEST_OPERATOR_ACCESS, ALLOWED_ORIGIN, closeTestSidecar, rawUpgrade, sidecarConfig, startHandshakeTestSidecar, TEST_HANG_CEILING_MILLISECONDS, UNTRUSTED_ORIGIN, VALID_TOKEN, waitForTestCondition, withTestDeadline } from "./helpers.mts";

const SETTINGS = "/test/settings";

// These cases delete and overwrite files, so no folder here may be a real one, with a rule taken out too.
const madeUpHome = mkdtempSync(join(tmpdir(), "cairn-sign-in-home-"));
for (const name of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_DATA_HOME", "GH_CONFIG_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME"]) {
  process.env[name] = join(madeUpHome, name);
}
test.after(() => { rmSync(madeUpHome, { recursive: true, force: true }); });

async function host(context: TestContext, extra: { personCheck?: "local" | "public" | "missing"; withoutAuthenticator?: true; access?: boolean; port?: number; bindHost?: string; passphrase?: false; storage?: true; listsItself?: true; profileReview?: true; providers?: Pick<StartSidecarOptions, "providerAccounts" | "providerEndpoints" | "providerKeys" | "liftedStops"> } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "cairn-sign-in-"));
  const path = join(directory, "local-sign-ins.json");
  const personCheckPath = join(directory, PERSON_CHECK_FILE_NAME);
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
  const head = { hostId: "host", epoch: "epoch", revision: null };
  const profile = extra.profileReview === true ? {
    readProposal: () => Promise.resolve({ base: head, digest: "draft" }),
    history: () => Promise.resolve({ head, revisions: [] }),
    publish: () => Promise.resolve(head),
  } : { readProposal: () => Promise.resolve({}) };
  const start = async (port = extra.port ?? 0, hold: Pick<StartSidecarOptions, "readUpdateHold" | "afterOpen"> = {}, upgraded = false) => {
    const config = { ...sidecarConfig({ ...(extra.passphrase === false ? {} : { authToken: VALID_TOKEN }), ...(extra.bindHost === undefined ? {} : { bindHost: extra.bindHost }), ...(extra.access === true ? { access: true } : {}) }), port,
      ...(extra.personCheck === "local" || extra.personCheck === "missing" ? { hostMode: "local" as const } : {}),
      ...(extra.withoutAuthenticator === true ? { localPersonCheckWithoutAuthenticator: true } : {}),
      ...(extra.listsItself === true ? { allowedOrigins: [ALLOWED_ORIGIN, `http://localhost:${String(port)}`] } : {}) };
    if (upgraded) {
      delete config.hostMode;
      config.access = { ...sidecarConfig({ access: true }).access!, operatorEmail: `operator@${["example", "test"].join(".")}` };
    }
    const handle = await startHandshakeTestSidecar(config, {
      agentProfile: new AgentProfileRoutes({ sidecar: config, tunnel: {} } as CairnConfig,
        profile as never, () => Promise.resolve("isolated")),
      onConnection: connection => { connections.push(connection); },
      readTeamKeys: () => ({ teams: [], unread: false }),
      ...extra.providers, ...hold, ...(upgraded ? { personWebOrigin: ALLOWED_ORIGIN } : {}),
      laneTemplatesPath: join(directory, "lane-templates.json"),
      saveRepositoryLayout: () => Promise.resolve("saved"),
      linearTickets: {} as never,
      hostMove: createHostMoveRoute({ hostMode: hostInstallMode({ sidecar: config }), origin: undefined, environment: { HOME: directory }, onDiagnostic: message => diagnostics.push(message) }),
      workflowChanges: createWorkflowChangeRoute({ origin: undefined, changes: {} as never, lookUp: assert.fail, diagnostics: () => undefined }),
      // Stands in for the three Settings routes, which all go through this one function.
      linearConnections: { handleHttp: (request, response, verifier) => {
        if (request.url !== SETTINGS) return false;
        serveSettingsRoute(request, response, verifier, {
          label: "Test", config, vault: { takeWriteLock: () => Promise.resolve({ release: () => undefined }) } as never, state: { saving: false },
          invalidChange: "Invalid", parse: body => (body as { save?: true } | undefined)?.save, list: () => Promise.resolve(),
          change: (_change, asked) => { asked.response.writeHead(200).end(); return Promise.resolve(); },
        });
        return true;
      } } as StartSidecarOptions["linearConnections"],
      localSignIns: {
        path, now: () => clock.now, onDiagnostic: message => diagnostics.push(message),
        ...(extra.personCheck === "local" || extra.personCheck === "public" ? { personCheckPath } : {}),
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
  const numeric = `http://127.0.0.1:${String(handle.address.port)}`;
  const call = (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    return fetch((headers.get("origin") === local || headers.has(LOCAL_SIGN_IN_HEADER) ? local : numeric) + path, init);
  };
  const mint = async (token = VALID_TOKEN) => {
    const response = await call(LOCAL_SIGN_IN_CODE_PATH, { method: "POST", headers: { authorization: `Bearer ${token}` } });
    return { status: response.status, body: await response.json() as { code?: string; origin?: string } };
  };
  const redeem = async (code: string, origin = local, userAgent = "test-browser") => {
    const response = await call(LOCAL_SIGN_IN_PATH, { method: "POST", headers: { origin, "content-type": "application/json", "user-agent": userAgent }, body: JSON.stringify({ code }) });
    return { status: response.status, body: await response.json() as { signIn?: string; error?: string } };
  };
  const signIn = async () => (await redeem((await mint()).body.code!)).body.signIn!;
  const check = async (token: string, method = "GET", target = LOCAL_SIGN_IN_PATH) => {
    const response = await call(target, { method, headers: { [LOCAL_SIGN_IN_HEADER]: token } });
    return { status: response.status, body: await response.json() as { error?: string } };
  };
  const save = async (path: string, headers: Record<string, string>, body: object = {}) => {
    const answer = await call(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    await answer.arrayBuffer();
    return answer.status;
  };
  const use = (token: string, origin = local) => save(LOCAL_SIGN_IN_USE_PATH, { origin, [LOCAL_SIGN_IN_HEADER]: token });
  const advance = (milliseconds: number) => {
    clock.now += milliseconds;
    for (const entry of [...timers]) if (entry.at <= clock.now && timers.delete(entry)) entry.run();
  };
  const activateKey = (recoveryAt?: number) => writeFile(personCheckPath, JSON.stringify({
    version: 1, everActive: true, keys: [{ id: "test", rpId: "localhost", publicKey: "unused", counter: 0 }], events: [], recoveryAt,
  }));
  return { handle, start, path, local, numeric, call, mint, redeem, signIn, check, advance, connections, diagnostics, writes, clock, broken, held, save, use, directory, activateKey };
}

async function openPage(handle: SidecarHandle, token: string) {
  const socket = new WebSocket(`ws://localhost:${String(handle.address.port)}/ws`,
    [SIDECAR_AUTH_SUBPROTOCOL, `${LOCAL_SIGN_IN_SUBPROTOCOL_PREFIX}${token}`], { origin: `http://localhost:${String(handle.address.port)}` });
  await withTestDeadline(new Promise((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); }), "the page connects");
  const closed = new Promise<number>(resolve => socket.once("close", code => resolve(code)));
  const hello = await withTestDeadline(runClientHello(socket, {
    requestId: "page-hello", protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX }, capabilities: [LOCAL_SIGN_IN_CAPABILITY, LOCAL_SIGN_IN_LIST_CAPABILITY, UPDATE_NOTICE_CAPABILITY], timeoutMilliseconds: 1_000,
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

void test("a local code with an active key gives a question before it gives a sign-in", async context => {
  const world = await host(context, { personCheck: "local" });
  await world.activateKey();
  const code = (await world.mint()).body.code!;
  const asked = await world.redeem(code);
  assert.equal(asked.status, 200);
  assert.ok("outcome" in asked.body && asked.body.outcome === "challenge");
  assert.equal(asked.body.signIn, undefined);
  await assert.rejects(readFile(world.path), { code: "ENOENT" });
});

void test("a local code during recovery gives one sentence and no sign-in", async context => {
  const world = await host(context, { personCheck: "local" });
  await world.activateKey(world.clock.now);
  assert.deepEqual(await world.redeem((await world.mint()).body.code!), {
    status: 200, body: { recovery: false, error: `Run cairn open ${PERSON_CHECK_RECOVERY_FLAG} to replace your key.` },
  });
  await assert.rejects(readFile(world.path), { code: "ENOENT" });
  const worldWithBrowser = await host(context, { personCheck: "local" });
  const held = await worldWithBrowser.signIn();
  await worldWithBrowser.activateKey(worldWithBrowser.clock.now);
  const headers = { origin: worldWithBrowser.local, [LOCAL_SIGN_IN_HEADER]: held, "content-type": "application/json" };
  const list = await worldWithBrowser.call(LOCAL_SIGN_IN_LIST_PATH, { method: "POST", headers });
  assert.equal((await list.json() as LocalSignInList).recoveryAt, worldWithBrowser.clock.now);
  const cancel = await worldWithBrowser.call(LOCAL_SIGN_IN_PATH, { method: "POST", headers, body: JSON.stringify({ cancelRecovery: true }) });
  assert.equal((await cancel.json() as { outcome?: string }).outcome, "challenge");
});

void test("a browser sign-in survives a host restart with an active key", async context => {
  const world = await host(context, { personCheck: "local" });
  const signIn = await world.signIn();
  await world.activateKey();
  await closeTestSidecar(world.handle);
  await world.start(world.handle.address.port);
  assert.deepEqual(await world.check(signIn), { status: 200, body: { mode: "local", person: true, hostMode: "local" } });
  const { code } = (await world.mint()).body;
  const reOpened = await world.call(LOCAL_SIGN_IN_PATH, { method: "POST", headers: {
    origin: world.local, "content-type": "application/json", [LOCAL_SIGN_IN_HEADER]: signIn,
  }, body: JSON.stringify({ code }) });
  assert.deepEqual(await reOpened.json(), { signIn });
});

void test("a local code signs in without a question when no key was set up", async context => {
  const world = await host(context, { personCheck: "local" });
  assert.equal(typeof await world.signIn(), "string");
});

void test("a host with a web address keeps its existing sign-in flow", async context => {
  const world = await host(context, { personCheck: "public" });
  await world.activateKey();
  assert.equal(typeof await world.signIn(), "string");
});

void test("a sign-in code alone cannot start key replacement", async context => {
  const world = await host(context, { personCheck: "local" });
  await world.activateKey();
  const { code } = (await world.mint()).body;
  assert.equal(await world.save(LOCAL_SIGN_IN_PATH, { origin: world.local }, { code, recovery: true }), 403);
  const ordinary = await world.redeem(code!);
  assert.ok("outcome" in ordinary.body && ordinary.body.outcome === "challenge");
});

void test("a sign-in save failure names the sign-in file", async context => {
  const world = await host(context, { personCheck: "local", storage: true });
  world.broken.write = true;
  assert.deepEqual(await world.redeem((await world.mint()).body.code!), { status: 503, body: { error: LOCAL_SIGN_IN_REPAIR } });
});

void test("a local host without person-check storage refuses a new sign-in", async context => {
  const world = await host(context, { personCheck: "missing" });
  assert.deepEqual(await world.redeem((await world.mint()).body.code!), { status: 503, body: { error: PERSON_CHECK_REPAIR } });
});

void test("a host outside local mode refuses recovery without spending the code", async context => {
  const world = await host(context, { personCheck: "public" });
  const { code } = (await world.mint()).body;
  assert.equal(await world.save(LOCAL_SIGN_IN_PATH, { origin: world.local }, { code, recovery: true }), 403);
  assert.equal(typeof (await world.redeem(code!)).body.signIn, "string");
});

void test("cairn open refreshes a held sign-in if no key was set up", async context => {
  const world = await host(context, { personCheck: "local" });
  const previous = await world.signIn();
  const { code } = (await world.mint()).body;
  const response = await world.call(LOCAL_SIGN_IN_PATH, { method: "POST", headers: {
    origin: world.local, "content-type": "application/json", [LOCAL_SIGN_IN_HEADER]: previous,
  }, body: JSON.stringify({ code }) });
  const { signIn } = await response.json() as { signIn: string };
  assert.equal(typeof signIn, "string");
  assert.notEqual(signIn, previous);
});

void test("repeated key questions cannot keep a sign-in code past its mint deadline", async context => {
  const world = await host(context, { personCheck: "local" });
  await world.activateKey();
  const { code } = (await world.mint()).body;
  world.advance(LOCAL_SIGN_IN_CODE_MS - 1);
  assert.equal((await world.redeem(code!)).status, 200);
  world.advance(PERSON_CHECK_CHALLENGE_MS - 1);
  assert.equal((await world.redeem(code!)).status, 200);
  world.advance(2);
  assert.equal((await world.redeem(code!)).status, 401);
});

void test("numeric loopback redemption accepts the pinned localhost origin", async context => {
  const world = await host(context, { personCheck: "local" });
  const { code } = (await world.mint()).body;
  const response = await fetch(world.numeric + LOCAL_SIGN_IN_PATH, {
    method: "POST", headers: { origin: world.local, "content-type": "application/json" }, body: JSON.stringify({ code }),
  });
  assert.equal(response.status, 200);
  assert.equal(typeof (await response.json() as { signIn?: string }).signIn, "string");
});

void test("a terminal permit offers first-key setup before any key exists", async context => {
  const world = await host(context, { personCheck: "local" });
  const { code } = (await world.mint()).body;
  await savePersonRecoveryPermit(world.directory, code!);
  assert.deepEqual(await world.redeem(code!), { status: 200, body: { recovery: true, firstKey: true } });
});

void test("ending a sign-in closes its open page at once and leaves the others", async context => {
  const world = await host(context);
  const [mine, other] = [await world.signIn(), await world.signIn()];
  const page = await openPage(world.handle, mine);
  const beside = await openPage(world.handle, other);
  assert.ok(page.hello.peerCapabilities.includes(LOCAL_SIGN_IN_CAPABILITY));
  assert.notEqual(page.hello.ownerId, beside.hello.ownerId);
  for (const connection of world.connections) {
    assert.equal(connection.operatorAccess?.email, "local operator");
  }
  const leases = new LeaseRegistry({ ttlMs: TEST_HANG_CEILING_MILLISECONDS });
  const key = { nodeId: "host", sessionId: "held" };
  const claimed = leases.claim(key, page.hello.ownerId, "claim");
  assert.equal(claimed.type, "lease.granted");
  assert.equal(leases.renew(key, beside.hello.ownerId, claimed.epoch, "renew").type, "lease.rejected");
  assert.equal(leases.release(key, beside.hello.ownerId, claimed.epoch, "release").type, "lease.rejected");
  assert.equal(leases.renew(key, page.hello.ownerId, claimed.epoch, "renew").type, "lease.granted");
  leases.disconnect(page.hello.ownerId);
  assert.equal(world.connections[0]!.browserSocket, true, "a signed-in page was not counted as a page");
  const upgrade = (origin: string) => rawUpgrade(world.handle, { authority: new URL(world.local).host,
    headers: [`Origin: ${origin}`, `Sec-WebSocket-Protocol: ${SIDECAR_AUTH_SUBPROTOCOL}, ${LOCAL_SIGN_IN_SUBPROTOCOL_PREFIX}${mine}`] });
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

void test("only a live local sign-in can list and end another sign-in, and the old file reader sees only the survivor", async context => {
  const world = await host(context);
  const operator = await world.signIn();
  const operatorPage = await openPage(world.handle, operator);
  context.after(() => { operatorPage.socket.terminate(); });
  assert.ok(operatorPage.hello.peerCapabilities.includes(LOCAL_SIGN_IN_LIST_CAPABILITY));
  const nextMessage = new Promise<string>(resolve => operatorPage.socket.once("message", data => resolve(Buffer.isBuffer(data) ? data.toString("utf8") : "")));
  const target = (await world.redeem((await world.mint()).body.code!, world.local,
    "Mozilla/5 (Windows NT 10) Chrome/140 Safari/537")).body.signIn!;
  assert.deepEqual(JSON.parse(await withTestDeadline(nextMessage, "the list changes on the open page")), { type: "local-sign-ins-changed" });
  const targetPage = await openPage(world.handle, target);
  context.after(() => { targetPage.socket.terminate(); });
  const passphrase = { origin: world.local, authorization: `Bearer ${VALID_TOKEN}` };
  const ownerId = targetPage.hello.ownerId;
  assert.equal(await world.save(LOCAL_SIGN_IN_LIST_PATH, passphrase), 401);
  assert.equal(await world.save(LOCAL_SIGN_IN_END_OTHER_PATH, passphrase, { ownerId }), 401);
  const credentials = { origin: world.local, [LOCAL_SIGN_IN_HEADER]: operator };
  const list = async () => {
    const response = await world.call(LOCAL_SIGN_IN_LIST_PATH, { method: "POST", headers: credentials });
    assert.equal(response.status, 200);
    return await response.json() as LocalSignInList;
  };
  assert.equal((await list()).currentOwnerId, operatorPage.hello.ownerId);
  assert.equal(await world.save(LOCAL_SIGN_IN_END_OTHER_PATH, credentials, { ownerId }), 200);
  assert.equal((await world.check(operator)).status, 200);
  assert.equal(await withTestDeadline(targetPage.closed, "the targeted page closes"), 1008);
  assert.equal(operatorPage.socket.readyState, WebSocket.OPEN);
  const history = (await list()).signIns.find(row => row.ownerId === ownerId);
  assert.equal(history?.endedAt, world.clock.now);
  assert.equal(history?.browser, "Chrome on Windows");
  const stored = JSON.parse(await readFile(world.path, "utf8")) as {
    signIns: Array<Record<string, unknown>>;
    ended: Array<Record<string, unknown>>;
  };
  const oldReader = stored.signIns.filter(row => typeof row.ownerId === "string" && row.ownerId !== ""
    && typeof row.tokenHash === "string" && typeof row.createdAt === "number" && typeof row.usedAt === "number");
  assert.deepEqual(oldReader.map(row => row.ownerId), [operatorPage.hello.ownerId]);
  assert.deepEqual(stored.ended, [history]);
  assert.equal(await world.save(LOCAL_SIGN_IN_END_OTHER_PATH, credentials, { ownerId }), 200);
  world.advance(LOCAL_SIGN_IN_IDLE_MS - 1);
  assert.equal(await world.use(operator), 200);
  assert.ok((await list()).signIns.some(row => row.ownerId === ownerId));
  world.advance(1);
  assert.ok(!(await list()).signIns.some(row => row.ownerId === ownerId));
  operatorPage.socket.close();
});

void test("ending a listed sign-in again retries an unsaved end and then succeeds", async context => {
  const world = await host(context, { storage: true });
  const [operator, target] = [await world.signIn(), await world.signIn()];
  const page = await openPage(world.handle, target);
  context.after(() => { page.socket.terminate(); });
  const end = () => world.save(LOCAL_SIGN_IN_END_OTHER_PATH,
    { origin: world.local, [LOCAL_SIGN_IN_HEADER]: operator }, { ownerId: page.hello.ownerId });
  Object.assign(world.broken, { write: true, remove: true });
  assert.equal(await end(), 503);
  world.broken.write = false;
  assert.equal(await end(), 200);
  assert.equal(await fileHolds(world.path), 1);
  assert.equal(await end(), 200);
});

void test("accepting a sign-in updates last use without extending its idle deadline", async context => {
  const world = await host(context, { storage: true });
  const [operator, target] = [await world.signIn(), await world.signIn()];
  const began = world.clock.now;
  const written = world.writes.length;
  world.advance(LOCAL_SIGN_IN_USE_SAVE_MS);
  const page = await openPage(world.handle, target);
  context.after(() => { page.socket.terminate(); });
  const response = await world.call(LOCAL_SIGN_IN_LIST_PATH, {
    method: "POST", headers: { origin: world.local, [LOCAL_SIGN_IN_HEADER]: operator },
  });
  const list = await response.json() as LocalSignInList;
  assert.equal(list.signIns.find(row => row.ownerId === page.hello.ownerId)?.usedAt, world.clock.now);
  // Accepting saves in the background. Read the file only once both writes have landed, or the read can race a write in flight and see it truncated.
  await waitForTestCondition(() => world.writes.length >= written + 2 && world.held.entered === world.writes.length, "the acceptances are written");
  const before = await readFile(world.path, "utf8");
  world.advance(began + LOCAL_SIGN_IN_IDLE_MS - world.clock.now);
  assert.equal(await withTestDeadline(page.closed, "idle sign-in ends on its original deadline"), 1008);
  await closeTestSidecar(world.handle);
  await writeFile(world.path, before, { mode: 0o600 });
  const pending: (() => void)[] = [], writes = world.held.entered;
  await world.start(0, { readUpdateHold: () => ({}), afterOpen: start => pending.push(start) });
  world.advance(0);
  assert.deepEqual([await readFile(world.path, "utf8"), world.held.entered], [before, writes]);
  pending.forEach(start => start()); world.advance(0);
  await waitForTestCondition(() => world.writes.at(-1) !== undefined && world.writes.at(-1) !== before && world.held.entered > writes, "expired sign-ins are saved after open");
});

void test("a sign-in ends after 30 days without use, and only the page's report is use", async context => {
  const world = await host(context);
  const [used, idle] = [await world.signIn(), await world.signIn()];
  world.advance(LOCAL_SIGN_IN_IDLE_MS - 1);
  assert.equal((await world.check(idle)).status, 200);
  assert.equal(await world.use(used), 200);
  // A reconnect, a save and a refused report leave the end where it is.
  const page = await openPage(world.handle, idle);
  assert.equal(await world.save(SETTINGS, { origin: world.local, [LOCAL_SIGN_IN_HEADER]: idle }, { save: true }), 200);
  assert.equal(await world.use(idle, UNTRUSTED_ORIGIN), 403);
  assert.equal(await world.save(LOCAL_SIGN_IN_USE_PATH, { [LOCAL_SIGN_IN_HEADER]: idle }), 403);
  assert.equal(await world.save(LOCAL_SIGN_IN_USE_PATH, { origin: world.local, authorization: `Bearer ${VALID_TOKEN}` }), 401);
  world.advance(1);
  assert.equal(await withTestDeadline(page.closed, "the idle page is closed"), 1008);
  assert.equal((await world.check(idle)).status, 401);
  assert.equal((await world.check(used)).status, 200);
  const history = await world.call(LOCAL_SIGN_IN_LIST_PATH, {
    method: "POST", headers: { origin: world.local, [LOCAL_SIGN_IN_HEADER]: used },
  });
  const list = await history.json() as LocalSignInList;
  assert.equal(list.signIns.find(row => row.ownerId === page.hello.ownerId)?.endedAt, world.clock.now);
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
  assert.deepEqual(await world.check(token), { status: 503, body: { error: "The sign-in file could not be read (not valid)" } });
  assert.equal((await world.check(await world.signIn())).status, 200);
  assert.equal((await world.check(token)).status, 401);
});

void test("no code is given while another program listens on [::1] at the port, and one is once it is gone", async context => {
  const beside = async (tries = 5): Promise<{ other: Server; world: Awaited<ReturnType<typeof host>> }> => {
    const other = createServer();
    await new Promise<void>(resolve => other.listen(0, "::1", resolve));
    context.after(() => { other.close(); });
    try {
      return { other, world: await host(context, { port: (other.address() as AddressInfo).port }) };
    } catch (error) {
      // A port that is free on [::1] may be taken on 127.0.0.1.
      if (tries <= 1 || (error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
      return beside(tries - 1);
    }
  };
  const { other, world } = await beside();
  const profileReview = () => world.call("/cairn/profile/control?action=review&value=x", {
    method: "POST", headers: { authorization: `Bearer ${VALID_TOKEN}` },
  });
  const refused = await profileReview();
  const blocked = await world.mint();
  assert.equal(blocked.status, 409);
  assert.deepEqual(blocked.body, { error: "Another program answers on this port at localhost" });
  assert.deepEqual([refused.status, await refused.json()], [409, blocked.body]);
  assert.equal((await world.mint()).status, 409);
  const localhost = `Origin: http://localhost:${String(world.handle.address.port)}`;
  const credential = `Sec-WebSocket-Protocol: ${SIDECAR_AUTH_SUBPROTOCOL}, ${credentialSubprotocol(new SecretValue(VALID_TOKEN))}`;
  assert.match(await rawUpgrade(world.handle, { headers: [localhost, credential] }), /^HTTP\/1\.1 403/u, "localhost was accepted while another program holds it");
  assert.match(await rawUpgrade(world.handle, { headers: [`Origin: ${ALLOWED_ORIGIN}`, credential] }), /^HTTP\/1\.1 101/u);
  assert.equal(world.diagnostics.filter(message => message.startsWith("Local sign-in is off")).length, 1);
  await new Promise(resolve => other.close(resolve));
  const ready = await profileReview();
  assert.deepEqual([ready.status, await ready.json()], [200, { url: world.local + "/cairn/profile/proposal?digest=x" }]);
  assert.equal((await world.mint()).status, 200);
});

void test("a host bound to ::1 signs in too, and one bound elsewhere says why not", async context => {
  const onSix = await host(context, { bindHost: "::1" });
  assert.equal((await onSix.mint()).body.origin, onSix.local);
  assert.equal((await fetch(`http://[::1]:${onSix.handle.address.port}${SIDECAR_HEALTHZ_PATH}`)).status, 200);
  const page = await new Promise<{ status: number | undefined; location: string | undefined }>((resolve, reject) => {
    const navigation = httpRequest(`http://[::1]:${onSix.handle.address.port}/`, { headers: {
      "sec-fetch-mode": "navigate", "sec-fetch-dest": "document",
    } }, response => {
      response.resume();
      resolve({ status: response.statusCode, location: response.headers.location });
    });
    navigation.once("error", reject);
    navigation.end();
  });
  assert.deepEqual(page, { status: 307, location: onSix.local + "/" });
  assert.ok(await onSix.signIn());
  const everywhere = await host(context, { bindHost: "0.0.0.0" });
  assert.deepEqual(await everywhere.mint(), { status: 409, body: { error: "Sign-in needs the host on 127.0.0.1 or ::1" } });
});

void test("acceptance and page use each save once per hour and survive restart", async context => {
  const world = await host(context, { storage: true });
  const token = await world.signIn();
  const written = world.writes.length;
  const began = world.clock.now;
  for (let index = 0; index < 5; index += 1) {
    world.advance(1_000);
    await world.use(token);
  }
  assert.equal(world.writes.length, written);
  world.advance(2 * LOCAL_SIGN_IN_USE_SAVE_MS);
  assert.equal((await world.check(token)).status, 200);
  const accepted = world.clock.now;
  await waitForTestCondition(() => world.writes.length === written + 1, "the acceptance is written");
  world.advance(1_000);
  await world.use(token);
  const used = world.clock.now;
  for (let index = 0; index < 5; index += 1) {
    world.advance(1_000);
    assert.equal((await world.check(token)).status, 200);
    await world.use(token);
  }
  await closeTestSidecar(world.handle);
  const [stored] = (JSON.parse(await readFile(world.path, "utf8")) as {
    signIns: Array<{ createdAt: number; usedAt: number; acceptedAt: number }>;
  }).signIns;
  assert.deepEqual([stored!.createdAt, stored!.usedAt, stored!.acceptedAt], [began, used, used]);
  assert.equal(world.writes.length, written + 2);
  assert.ok(used > accepted);
  await world.start(world.handle.address.port);
  assert.equal((await world.check(token)).status, 200);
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
  assert.equal(await world.save(LOCAL_SIGN_IN_LIST_PATH, { origin: world.local }), 404);
  assert.equal(await world.save(LOCAL_SIGN_IN_END_OTHER_PATH, { origin: world.local }, { ownerId: "local-browser" }), 404);
  const ordinary = await world.call(SIDECAR_HEALTHZ_PATH);
  const health = await ordinary.json() as { accessVerification: string };
  assert.equal(health.accessVerification, "on");
  const throughProxy = await world.call(SIDECAR_HEALTHZ_PATH, { headers: { "x-forwarded-proto": "https", "sec-fetch-site": "cross-site" } });
  assert.equal(throughProxy.status, ordinary.status);
  assert.equal((await throughProxy.json() as { accessVerification: string }).accessVerification, health.accessVerification);
});

void test("Access rejects credentials from the local browser and accepts the machine on its uplink", async context => {
  const local = await host(context, { personCheck: "local" });
  const signIn = await local.signIn();
  const { code } = (await local.mint()).body;
  assert.ok(code);
  assert.equal((await local.check(signIn)).status, 200);
  await closeTestSidecar(local.handle);
  const upgraded = await local.start(0, {}, true);
  const call = (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${upgraded.address.port}${path}`, init);
  assert.equal((await (await call(SIDECAR_HEALTHZ_PATH)).json() as { accessVerification: string }).accessVerification, "on");
  assert.equal((await call(LINEAR_TEAM_KEYS_PATH, { headers: { [LOCAL_SIGN_IN_HEADER]: signIn } })).status, 403);
  assert.match(await rawUpgrade(upgraded, { headers: [`Origin: ${ALLOWED_ORIGIN}`,
    `Sec-WebSocket-Protocol: ${SIDECAR_AUTH_SUBPROTOCOL}, ${LOCAL_SIGN_IN_SUBPROTOCOL_PREFIX}${signIn}`] }), /^HTTP\/1\.1 403/u);
  const post = (path: string, body: object, headers?: Record<string, string>) => call(path, { method: "POST",
    headers: { origin: ALLOWED_ORIGIN, "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  assert.equal((await post(LOCAL_SIGN_IN_PATH, { code })).status, 404);
  assert.equal((await post(PERSON_CHECK_PATH, {}, { authorization: `Bearer ${VALID_TOKEN}` })).status, 403);
  const machine = { nodeId: "host", secret: randomUUID() };
  const uplink = await startUplink(close => context.after(close), { bindHost: upgraded.address.host, port: 0,
    verifier: new StaticMachineRegistry([machine]), helloTimeoutMs: TEST_HANG_CEILING_MILLISECONDS });
  assert.equal(await dialOutcome(uplink.address().port, machineSubprotocols(machine.secret)), "opened");
});

void test("a settings route takes a sign-in and refuses passphrases or a missing credential", async context => {
  const world = await host(context);
  const asked = async (headers: Record<string, string>) => (await world.call(LINEAR_TEAM_KEYS_PATH, { headers })).status;
  assert.equal(await asked({ [LOCAL_SIGN_IN_HEADER]: await world.signIn() }), 200);
  assert.equal(await asked({ authorization: `Bearer ${VALID_TOKEN}` }), 403);
  assert.equal(await asked({ authorization: "Bearer " }), 403);
  assert.equal(await asked({}), 403);
  assert.equal(await asked({ [LOCAL_SIGN_IN_HEADER]: "not-a-sign-in" }), 403);
});

void test("a local socket signs in the person by code only", async context => {
  for (const passphrase of [false, undefined] as const) {
    const world = await host(context, passphrase === false ? { passphrase } : {});
    const protocols = [SIDECAR_AUTH_SUBPROTOCOL, ...(passphrase === false ? [] : [credentialSubprotocol(new SecretValue(VALID_TOKEN))])];
    const socket = new WebSocket(`ws://127.0.0.1:${world.handle.address.port}/ws`, protocols, { origin: ALLOWED_ORIGIN });
    context.after(() => socket.terminate());
    await withTestDeadline(new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    }), "program connects");
    const hello = await runClientHello(socket, {
      requestId: "program-hello", protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX }, capabilities: [UPDATE_NOTICE_CAPABILITY], timeoutMilliseconds: TEST_HANG_CEILING_MILLISECONDS,
    });
    assert.ok(hello.ownerId);
    assert.equal(hello.peerCapabilities.includes(UPDATE_NOTICE_CAPABILITY), false);
    await waitForTestCondition(() => world.connections.length === 1, "program hello");
    assert.equal(isLiveOperator(world.connections[0]!), false);
    assert.equal(world.connections[0]!.inputOrigin, "automation");
  }
  const signedIn = await host(context);
  const page = await openPage(signedIn.handle, await signedIn.signIn());
  context.after(() => page.socket.terminate());
  await waitForTestCondition(() => signedIn.connections.length === 1, "person hello");
  assert.equal(isLiveOperator(signedIn.connections[0]!), true);
  assert.ok(page.hello.peerCapabilities.includes(UPDATE_NOTICE_CAPABILITY));
});

void test("local routes and sockets require a direct request at a loopback name", async context => {
  const world = await host(context);
  const port = world.handle.address.port;
  for (const site of ["same-site", "cross-site"]) {
    const page = await new Promise<{ status: number | undefined; location: string | undefined }>((resolve, reject) => {
      const navigation = httpRequest(`http://127.0.0.1:${port}/`, { headers: {
        "sec-fetch-mode": "navigate", "sec-fetch-dest": "document", "sec-fetch-site": site,
      } }, (response) => {
        response.resume();
        resolve({ status: response.statusCode, location: response.headers.location });
      });
      navigation.once("error", reject);
      navigation.end();
    });
    assert.deepEqual(page, { status: 307, location: world.local + "/" });
  }
  assert.equal((await world.call(SIDECAR_HEALTHZ_PATH)).status, 200);
  const signIn = await world.signIn();
  for (const authority of [`127.0.0.1:${port}`, `[::1]:${port}`]) {
    const reading = await fetch(`http://${authority}${LOCAL_SIGN_IN_PATH}`, { headers: { [LOCAL_SIGN_IN_HEADER]: signIn } });
    assert.deepEqual([reading.status, await reading.json()], [403, { error: "Use the host's own page" }], authority);
    assert.match(await rawUpgrade(world.handle, { authority, headers: [
      `Origin: ${world.local}`, `Sec-WebSocket-Protocol: ${SIDECAR_AUTH_SUBPROTOCOL}, ${LOCAL_SIGN_IN_SUBPROTOCOL_PREFIX}${signIn}`,
    ] }), /^HTTP\/1\.1 403/u, authority);
  }
  for (const [name, value] of [["x-forwarded-host", "localhost"], ["sec-fetch-site", "cross-site"], ["sec-fetch-site", "same-site"]] as const) {
    assert.equal((await world.call(LOCAL_SIGN_IN_PATH, { headers: { [name]: value } })).status, 403, name);
    assert.equal((await world.call("/", { headers: { [name]: value } })).status, 403, name);
    assert.match(await rawUpgrade(world.handle, { headers: [`Origin: ${ALLOWED_ORIGIN}`, `${name}: ${value}`] }), /^HTTP\/1\.1 403/u);
  }
  const wrongHost = await new Promise<number | undefined>((resolve, reject) => {
    const request = httpRequest(`http://127.0.0.1:${port}${SIDECAR_HEALTHZ_PATH}`, { headers: { host: `elsewhere:${port}` } }, response => {
      response.resume();
      resolve(response.statusCode);
    });
    request.once("error", reject);
    request.end();
  });
  assert.equal(wrongHost, 403);
  assert.match(await rawUpgrade(world.handle, { authority: `elsewhere:${port}`, headers: [`Origin: ${ALLOWED_ORIGIN}`] }), /^HTTP\/1\.1 403/u);
  assert.match(await rawUpgrade(world.handle, { headers: [`Host: localhost:${port}`, `Origin: ${ALLOWED_ORIGIN}`] }), /^HTTP\/1\.1 403/u);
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
  assert.ok(world.diagnostics.some(message => message.includes("EACCES")));
  const repair = { status: 503, body: { error: LOCAL_SIGN_IN_REPAIR } };
  const manageHeaders = { origin: world.local, [LOCAL_SIGN_IN_HEADER]: token };
  assert.equal(await world.save(LOCAL_SIGN_IN_LIST_PATH, manageHeaders), 503);
  assert.equal(await world.save(LOCAL_SIGN_IN_END_OTHER_PATH, manageHeaders, { ownerId: "missing" }), 503);
  assert.deepEqual(await world.check(token), repair);
  assert.deepEqual(await world.mint(), repair);
  const freshPage = await world.call(LOCAL_SIGN_IN_PATH);
  assert.deepEqual([freshPage.status, await freshPage.json()], [repair.status, repair.body]);
  await chmod(world.path, 0o600);
  const file = await stat(world.path, { bigint: true });
  assert.equal(await world.save(LOCAL_SIGN_IN_LIST_PATH, manageHeaders), 200);
  const unsigned = await world.call(LOCAL_SIGN_IN_PATH);
  assert.deepEqual([unsigned.status, await unsigned.json()], [200, { mode: "local", person: false, hostMode: "web-address" }]);
  assert.deepEqual(await world.check(token), { status: 200, body: { mode: "local", person: true, hostMode: "web-address" } });
  assert.equal((await stat(world.path, { bigint: true })).mtimeNs, file.mtimeNs, "recovery wrote the store");
  const added = await world.signIn();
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
  const response = await world.call(LOCAL_SIGN_IN_LIST_PATH, {
    method: "POST", headers: { origin: world.local, [LOCAL_SIGN_IN_HEADER]: token },
  });
  assert.equal(response.status, 200);
  const list = await response.json() as LocalSignInList;
  assert.equal(list.signIns.find(row => row.ownerId === list.currentOwnerId)?.usedAt, world.clock.now);
  world.advance(LOCAL_SIGN_IN_IDLE_MS);
  assert.equal((await world.check(token)).status, 401);
});

void test("the host's own page saves with a live sign-in, and only from its exact address", async context => {
  const world = await host(context);
  const token = await world.signIn();
  const anotherSignIn = await world.signIn();
  const port = String(world.handle.address.port);
  const routes = [
    SETTINGS, LANE_TEMPLATES_PATH, REPOSITORY_LAYOUT_PATH, REPOSITORY_ONBOARDING_PATH, LINEAR_TICKET_PATH, MOVE_YES_API_PATH, MOVE_STOP_API_PATH,
    WORKFLOW_CHANGE_VIEW_API_PATH, WORKFLOW_CHANGE_PRESS_API_PATH, WORKFLOW_CHANGE_HAND_BACK_API_PATH,
  ];
  const elsewhere = [UNTRUSTED_ORIGIN, `https://localhost:${port}`, `http://127.0.0.1:${port}`, `http://localhost:${String(world.handle.address.port + 1)}`, "http://localhost", "null"];
  const passphrase = { authorization: `Bearer ${VALID_TOKEN}` };
  for (const path of routes) {
    // The empty body is refused only after the page was accepted.
    assert.equal(await world.save(path, { origin: world.local, [LOCAL_SIGN_IN_HEADER]: token }), 400, path);
    for (const origin of elsewhere) assert.equal(await world.save(path, { origin, [LOCAL_SIGN_IN_HEADER]: token }), 403, `${path} from ${origin}`);
    assert.equal(await world.save(path, { [LOCAL_SIGN_IN_HEADER]: token }), 403, `${path} without an address`);
    assert.equal(await world.save(path, { origin: world.local, ...passphrase }), 403, `${path} with the passphrase`);
    assert.equal(await world.save(path, { origin: world.local, ...passphrase, [LOCAL_SIGN_IN_HEADER]: token }), 403, `${path} with both`);
  }
  for (const path of [WORKFLOW_CHANGE_PRESS_API_PATH, WORKFLOW_CHANGE_HAND_BACK_API_PATH]) {
    assert.equal(await world.save(path, { origin: world.local, [LOCAL_SIGN_IN_HEADER]: anotherSignIn }), 400, `${path} with another live sign-in`);
  }
  assert.equal(await world.save(LANE_TEMPLATES_PATH, { origin: world.local, [LOCAL_SIGN_IN_HEADER]: token }, { id: "mine", kind: "claude", folder: "/work" }), 200);
  assert.deepEqual(JSON.parse(await readFile(join(world.directory, "lane-templates.json"), "utf8")), { mine: { kind: "claude", folder: "/work" } });
  assert.equal((await world.check(token, "POST", LOCAL_SIGN_IN_END_PATH)).status, 200);
  for (const path of routes) assert.equal(await world.save(path, { origin: world.local, [LOCAL_SIGN_IN_HEADER]: token }), 403, `${path} after the end`);
});

void test("the host's own page needs a sign-in even when the config lists its address", async context => {
  const world = await host(context, { listsItself: true });
  // The port is known only now.
  await closeTestSidecar(world.handle);
  await world.start(world.handle.address.port);
  const token = await world.signIn();
  const passphrase = { authorization: `Bearer ${VALID_TOKEN}` };
  for (const path of [LANE_TEMPLATES_PATH, REPOSITORY_LAYOUT_PATH, REPOSITORY_ONBOARDING_PATH, LINEAR_TICKET_PATH]) {
    assert.equal(await world.save(path, { origin: world.local, ...passphrase }), 403, `${path} with the passphrase`);
    assert.equal(await world.save(path, { origin: world.local, [LOCAL_SIGN_IN_HEADER]: token }), 400, path);
    assert.equal(await world.save(path, { origin: ALLOWED_ORIGIN, ...passphrase }), 403, `${path} from the other listed address`);
  }
  // Another program holds the address, so not even a live sign-in counts there.
  const live = { kind: "identity" as const, email: "", operatorAccess: { email: "", expiresAt: Date.now() + LOCAL_SIGN_IN_IDLE_MS } };
  const verifier = (held: boolean) => ({ ownAddress: () => world.local, ownOrigin: () => held ? world.local : undefined, verify: () => Promise.resolve(live) });
  const asked = { headers: { origin: world.local } } as never;
  assert.deepEqual([await savesFromPage(asked, [world.local], verifier(true) as never), await savesFromPage(asked, [world.local], verifier(false) as never)], [true, false]);
});

void test("the host says how it signs people in and whether the request is the person's, and nothing else", async context => {
  const world = await host(context);
  const token = await world.signIn();
  const ask = async (headers: Record<string, string> = {}) => {
    const answer = await world.call(LOCAL_SIGN_IN_PATH, { headers });
    return [answer.status, await answer.json() as unknown];
  };
  assert.deepEqual(await ask(), [200, { mode: "local", person: false, hostMode: "web-address" }]);
  assert.deepEqual(await ask({ authorization: `Bearer ${VALID_TOKEN}` }), [200, { mode: "local", person: false, hostMode: "web-address" }]);
  assert.deepEqual(await ask({ [LOCAL_SIGN_IN_HEADER]: token }), [200, { mode: "local", person: true, hostMode: "web-address" }]);
  await world.check(token, "POST", LOCAL_SIGN_IN_END_PATH);
  assert.deepEqual(await ask({ [LOCAL_SIGN_IN_HEADER]: token }), [401, { error: "Signed out" }]);
});

void test("sign-in reports the install mode even without Cloudflare Access", async context => {
  const local = await host(context, { personCheck: "local" });
  const web = await host(context);
  for (const [world, hostMode] of [[local, "local"], [web, "web-address"]] as const) {
    const response = await world.call(LOCAL_SIGN_IN_PATH);
    assert.deepEqual([response.status, await response.json()], [200, { mode: "local", person: false, hostMode }]);
  }
});

void test("local hosts refuse move approval but allow viewing and stopping a move", async context => {
  const world = await host(context, { personCheck: "local" });
  const token = await world.signIn();
  const environment = { HOME: world.directory };
  const run = await openProgramRun({ run: ROLE_MOVE_RUN, id: "host-1", steps: ["wait-for-yes"] }, environment);
  const move = { id: run.id, startedAt: run.startedAt };
  const plan: MovePlan = {
    role: "host", from: { nodeId: "old", name: "Old host" }, to: { nodeId: "new", name: "New host" },
    moves: ["Corpus"], away: { minutes: 5, measuredAt: run.startedAt }, copyCheckedAt: run.startedAt, modelCalls: "go-on",
    agents: [], leftovers: [], notReported: [], wayBack: "Move back", waitsForWindowsSignIn: false, madeAt: run.startedAt,
  };
  await writeHostMove({ plan, seenAt: run.startedAt }, environment);
  const digest = movePlanDigest(plan);
  const headers = { origin: world.local, [LOCAL_SIGN_IN_HEADER]: token, "content-type": "application/json" };
  assert.partialDeepStrictEqual(await world.check(token, "GET", MOVE_VIEW_API_PATH), { status: 200, body: { kind: "ready", digest, stop: move } });
  const approval = await world.call(MOVE_YES_API_PATH, { method: "POST", headers, body: JSON.stringify({ digest }) });
  assert.deepEqual([approval.status, await approval.json()], [403, { error: "Needs a web address" }]);
  assert.equal(await readMoveYes(environment), undefined);
  assert.equal(await world.save(MOVE_STOP_API_PATH, headers, move), 200);
  assert.equal(await readRoleMoveDecision(run, environment), "go-back");
});

void test("a closed page stops listening for the end of its sign-in", context => {
  const signIn = new AbortController();
  const consumer = new FeedConsumer([], { heartbeatSilenceMs: TEST_HANG_CEILING_MILLISECONDS });
  const leases = new FeedLeaseRouterController(consumer, new LeaseRegistry({ ttlMs: TEST_HANG_CEILING_MILLISECONDS }), assert.ifError);
  context.after(() => { leases.close(); consumer.close(); });
  const router = new MessageRouter({
    dispositions: {} as never, nodeIdDefault: "node", diagnostics: assert.ifError,
    onConnectionOpen: page => leases.openConnection(page), onConnectionClose: page => leases.closeConnection(page),
  });
  const open = () => {
    const socket = Object.assign(new EventEmitter(), { readyState: WebSocket.OPEN, send: () => undefined });
    router.onConnection({ socket: socket as never, version: PROTOCOL_VERSION_MAX, peerCapabilities: [], ownerId: "local-one", inputOrigin: "operator", operatorAccess: TEST_OPERATOR_ACCESS, revoked: signIn.signal });
    return socket;
  };
  const listening = () => getEventListeners(signIn.signal, "abort").length;
  const page = open();
  const whileOpen = listening();
  assert.ok(whileOpen > 0, "an open page does not hear the end");
  page.emit("close");
  assert.equal(listening(), 0);
  open();
  assert.equal(listening(), whileOpen);
});

void test("only the host's own signed-in page or a configured HTTPS page may save credentials", async () => {
  const own = "http://localhost:4319";
  const configuredHttp = ALLOWED_ORIGIN.replace("https:", "http:");
  const live = { email: "", expiresAt: Date.now() + LOCAL_SIGN_IN_IDLE_MS };
  const cases: ReadonlyArray<{ name: string; origin?: string; local?: boolean; held?: boolean; ended?: boolean; absent?: boolean; allowed?: boolean }> = [
    { name: "another port", origin: "http://localhost:4320", local: true },
    { name: "foreign origin", origin: UNTRUSTED_ORIGIN },
    { name: "missing origin" },
    { name: "own address held by another program", origin: own, local: true, held: false },
    { name: "configured HTTPS on a local host", origin: ALLOWED_ORIGIN, local: true },
    { name: "configured HTTP on a public host", origin: configuredHttp },
    { name: "own address without a sign-in", origin: own, local: true, absent: true },
    { name: "ended sign-in", origin: own, local: true, ended: true },
    { name: "own address with a live sign-in", origin: own, local: true, allowed: true },
    { name: "configured HTTPS on a public host", origin: ALLOWED_ORIGIN, allowed: true },
  ];
  const actual = new Map<string, boolean>();
  const expected = new Map<string, boolean>();
  for (const { name, origin, local = false, held = true, ended = false, absent = false, allowed = false } of cases) {
    const verifier = {
      ...(local ? { localSignIn: true, ownAddress: () => own, ownOrigin: () => held ? own : undefined } : {}),
      verify: () => Promise.resolve(absent ? { kind: "absent" as const } : { kind: "identity" as const, email: live.email, operatorAccess: ended ? { ...live, expiresAt: 0 } : live }),
    };
    actual.set(name, await savesCredentialsFromPage({ headers: { origin } } as never, [own, ALLOWED_ORIGIN, configuredHttp], verifier));
    expected.set(name, allowed);
  }
  assert.deepEqual(actual, expected);
});

void test("provider saves reach dispatch only from the signed-in localhost page", async context => {
  const sent: string[] = [];
  const log: string[] = [];
  const key = randomUUID();
  let fail = false;
  const onDiagnostic = (message: string) => { log.push(message); };
  const world = await host(context, { providers: {
    providerAccounts: { dispatch: (_request, live) => {
      assert.ok(live()); sent.push(PROVIDER_ACCOUNTS_PATH); return Promise.resolve({ status: "done" });
    }, onDiagnostic },
    providerEndpoints: { dispatch: (_request, live) => {
      assert.ok(live()); sent.push(PROVIDER_ENDPOINTS_PATH); return Promise.resolve({ status: "changed" });
    }, onDiagnostic },
    providerKeys: { dispatch: (request, live) => {
      assert.ok(live()); sent.push(PROVIDER_KEYS_PATH);
      assert.ok(request.op === "add" && request.key === key, "dispatch receives the submitted key");
      return fail ? Promise.reject(new Error(key)) : Promise.resolve({ status: "unconfirmed" });
    }, onDiagnostic },
  } });
  const signedIn = { [LOCAL_SIGN_IN_HEADER]: await world.signIn() };
  const authorization = { authorization: `Bearer ${VALID_TOKEN}` };
  const cases = [
    { path: PROVIDER_ACCOUNTS_PATH, body: { op: "add", balancer: "claude" }, status: "done" },
    { path: PROVIDER_ENDPOINTS_PATH, body: { op: "on", balancer: "endpoints", name: "example", revision: "r".repeat(43) }, status: "changed" },
    { path: PROVIDER_KEYS_PATH, body: { op: "add", balancer: "gemini", key }, status: "unconfirmed" },
  ];
  const post = (path: string, body: object, headers: Record<string, string>, address = world.local) => fetch(address + path, {
    method: "POST", headers: { origin: world.local, "content-type": "application/json", ...headers }, body: JSON.stringify(body),
  });
  for (const { path, body, status } of cases) {
    for (const [headers, address] of [
      [authorization, world.local],
      [{ ...signedIn, ...authorization }, world.local],
      [signedIn, world.local.replace("localhost", "127.0.0.1")],
      [{ ...signedIn, origin: ALLOWED_ORIGIN }, world.local],
    ] as const) {
      const refused = await post(path, body, headers, address);
      assert.equal(refused.status, 403, path);
      await refused.arrayBuffer();
    }
    const saved = await post(path, body, signedIn);
    const answer = await saved.text();
    assert.equal(saved.status, 200, path);
    assert.equal(answer.includes(key), false, "the successful answer contains no key");
    assert.deepEqual(JSON.parse(answer), { status });
  }
  assert.deepEqual(sent, cases.map(({ path }) => path));
  assert.equal(log.some(message => message.includes(key)), false, "the successful saves log no key");

  fail = true;
  log.length = 0;
  const failed = await post(PROVIDER_KEYS_PATH, cases[2]!.body, signedIn);
  assert.equal(failed.status, 503);
  assert.equal((await failed.text()).includes(key), false, "the failed answer contains no key");
  assert.ok(log.some(message => message.endsWith("answered: failed")), "the failure reaches diagnostics");
  assert.equal(log.some(message => message.includes(key)), false, "the failed save logs no key");
});

void test("a code-only local sign-in cannot save a provider key", async context => {
  let writes = 0;
  const world = await host(context, { personCheck: "local", providers: { providerKeys: {
    dispatch: () => { writes += 1; return Promise.resolve({ status: "unconfirmed" }); },
    onDiagnostic: () => undefined,
  } } });
  const headers = { origin: world.local, [LOCAL_SIGN_IN_HEADER]: await world.signIn() };
  const status = await world.save(PROVIDER_KEYS_PATH, headers, { balancer: "gemini", op: "add", key: randomUUID() });
  assert.deepEqual({ status, writes }, { status: 403, writes: 0 });
});

void test("a code-only local sign-in cannot change corpus approval", async context => {
  const world = await host(context, { personCheck: "local" });
  const page = await openPage(world.handle, await world.signIn());
  context.after(() => page.socket.terminate());
  const connection = world.connections[0]!;
  let approvalRequired = true;
  const rootId = "a".repeat(64);
  const route = new CorpusApprovalHandler({
    authority: new MachineAuthorityRegistry({ sendOnControlLeg: () => assert.fail("unexpected dispatch") }),
    canonicalNodeId: "host", epochFor: () => "active", callDeadlineMs: 1_000, onRefusal: () => undefined,
    local: { requirePerson: true, onDiagnostic: assert.fail, writer: {
      read: () => Promise.resolve({ outcome: "state", rootId, approvalRequired }),
      save: request => { approvalRequired = request.approvalRequired; return Promise.resolve({ outcome: "state", rootId, approvalRequired }); },
    } },
  });
  const reply = await route.handle({ type: "corpus.approval", requestId: "save", nodeId: "host", controlEpoch: "active",
    request: { op: "save", saveId: randomUUID(), rootId, approvalRequired: false },
  }, { ...connection, ownerId: connection.ownerId!, signal: new AbortController().signal });
  assert.deepEqual([reply.result.outcome, approvalRequired], ["refused", true]);
});

void test("a host without an authenticator can opt in to sign-in alone until a key is active", async context => {
  let writes = 0;
  const world = await host(context, { personCheck: "local", withoutAuthenticator: true, providers: { providerKeys: {
    dispatch: () => { writes += 1; return Promise.resolve({ status: "unconfirmed" }); },
    onDiagnostic: () => undefined,
  } } });
  const headers = { origin: world.local, [LOCAL_SIGN_IN_HEADER]: await world.signIn(), "content-type": "application/json" };
  const question = () => world.call(PERSON_CHECK_PATH, { method: "POST", headers,
    body: JSON.stringify({ action: SAVE_PROVIDER_KEY, content: "a".repeat(64) }) });
  const key = { balancer: "gemini", op: "add", key: randomUUID() };
  assert.equal((await (await question()).json() as { outcome: string }).outcome, "no-authenticator");
  assert.equal(await world.save(PROVIDER_KEYS_PATH, headers, key), 200);
  await world.activateKey();
  assert.equal((await (await question()).json() as { outcome: string }).outcome, "challenge");
  assert.equal(await world.save(PROVIDER_KEYS_PATH, headers, key), 403);
  assert.equal(writes, 1);
});

void test("the profile program can request a local review link", async () => {
  const sidecar = sidecarConfig({ authToken: VALID_TOKEN, port: 4319 });
  const config = { sidecar, tunnel: { browserHostname: new URL(ALLOWED_ORIGIN).hostname } } as unknown as CairnConfig;
  const profile = new AgentProfileRoutes(config, { readProposal: () => Promise.resolve({}) } as never);
  for (const own of [undefined, "http://localhost:4320", "http://localhost:4319"]) {
    const good = own === "http://localhost:4319";
    for (const action of good ? ["review"] : ["review", "publish", "rollback", "restore"]) {
      const answered = Promise.withResolvers<string>();
      const response = { writeHead: () => response, setHeader: () => undefined, end: (body: string) => { answered.resolve(body); }, destroyed: false, headersSent: false };
      const request = { url: `/cairn/profile/control?action=${action}&value=x`, method: "POST", headers: { authorization: `Bearer ${VALID_TOKEN}` }, socket: { remoteAddress: "127.0.0.1" } };
      assert.ok(profile.handleHttp(request as never, response as never, {
        localSignIn: true, ownOrigin: () => own, verify: () => Promise.resolve({ kind: "absent" }),
      }));
      assert.deepEqual(JSON.parse(await withTestDeadline(answered.promise, "the profile answers")), good
        ? { url: "http://localhost:4319/cairn/profile/proposal?digest=x" }
        : { error: LOCAL_SIGN_IN_UNAVAILABLE }, action);
    }
  }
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
  const signIns = await openLocalSignIns({ hostMode: "local", path: join(directory, "local-sign-ins.json"), authToken: new SecretValue(VALID_TOKEN),
    origin: () => "http://localhost:1", address: () => "http://localhost:1", claim: () => Promise.resolve("The host is stopping") });
  context.after(() => signIns.close());
  const answered = Promise.withResolvers<[number, string]>();
  let status = 0;
  const response = { writeHead: (code: number) => { status = code; return response; }, setHeader: () => undefined, end: (body: string) => { answered.resolve([status, body]); }, destroyed: false, headersSent: false };
  const request = { url: LOCAL_SIGN_IN_CODE_PATH, method: "POST", headers: { authorization: `Bearer ${VALID_TOKEN}` }, headersDistinct: { host: ["127.0.0.1:1"] }, socket: { remoteAddress: "127.0.0.1", localPort: 1 } };
  assert.ok(signIns.handleHttp(request as never, response as never));
  const [refused, body] = await withTestDeadline(answered.promise, "the code route answers");
  assert.equal(refused, 409, body);
});

void test("profile review requires a sign-in from the local code route", async context => {
  const world = await host(context);
  const path = "/cairn/profile/review/proposal?digest=x";
  const refusals = [{}, { authorization: `Bearer ${VALID_TOKEN}` }];
  for (const headers of refusals) assert.equal((await world.call(path, { headers })).status, 403);
  const accepted = await world.call(path, { headers: { [LOCAL_SIGN_IN_HEADER]: await world.signIn() } });
  assert.equal(accepted.status, 200);
  assert.deepEqual(await accepted.json(), { preview: {} });
});

void test("a local profile confirmation refuses a second live sign-in over HTTP", async context => {
  const listener = createServer();
  await new Promise<void>(resolve => listener.listen(0, "127.0.0.1", resolve));
  const port = (listener.address() as AddressInfo).port;
  await new Promise<void>((resolve, reject) => listener.close(error => error === undefined ? resolve() : reject(error)));
  const world = await host(context, { port, profileReview: true });
  const [first, second] = [await world.signIn(), await world.signIn()];
  const stage = await world.call(`${PROFILE_CONTROL_PATH}?action=publish&value=draft`, {
    method: "POST", headers: { authorization: `Bearer ${VALID_TOKEN}` },
  });
  assert.equal(stage.status, 200);
  const { id } = await stage.json() as { id: string };
  const path = `${PROFILE_REVIEW_API_PATH}/${id}`;
  const review = await world.call(path, { headers: { [LOCAL_SIGN_IN_HEADER]: first } });
  assert.equal(review.status, 200);
  const { confirmation } = await review.json() as { confirmation: string };
  assert.equal(typeof confirmation, "string");
  const confirm = (signIn: string) => world.call(path, {
    method: "POST", headers: { origin: world.local, "content-type": "application/json", [LOCAL_SIGN_IN_HEADER]: signIn },
    body: JSON.stringify({ confirmation }),
  });
  const refused = await confirm(second);
  assert.deepEqual([refused.status, await refused.json()], [409, { error: "Profile confirmation refused." }]);
  assert.equal((await confirm(first)).status, 200);
});

void test("an idle expiry that cannot be saved costs none of the others", async context => {
  const world = await host(context, { storage: true });
  const [used, idle] = [await world.signIn(), await world.signIn()];
  world.advance(LOCAL_SIGN_IN_USE_SAVE_MS);
  const written = world.writes.length;
  await world.use(used);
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


void test("fleet local sign-in leaves person confirmation off for both HTTP and sockets", async context => {
  const world = await host(context, { personCheck: "public" });
  const signIn = await world.signIn();
  const page = await openPage(world.handle, signIn);
  context.after(() => page.socket.terminate());
  await waitForTestCondition(() => world.connections.length === 1, "person hello");
  assert.equal(world.connections[0]?.personWriteCheck, undefined);
  const reply = await world.call(PERSON_CHECK_PATH, { method: "POST", headers: {
    origin: world.local, [LOCAL_SIGN_IN_HEADER]: signIn, "content-type": "application/json",
  }, body: "{}" });
  assert.deepEqual(await reply.json(), { outcome: "not-local" });
});

void test("only a local operator can confirm merge stops for the same repository ID and switch value", async (context) => {
  const folder = await mkdtemp(join(tmpdir(), "cairn-merge-switch-")), store = new LiftedStopStore(join(folder, "stops.sqlite"));
  context.after(async () => { store.close(); await rm(folder, { recursive: true, force: true }); });
  const liftedStops = createLiftedStopsRoute({ origin: undefined, store, reasons: () => undefined,
    starts: { waitingTickets: () => ({ state: "read", rows: [] }), liftsStarted: () => new Map() },
    mergeSwitchTarget: (repository) => Promise.resolve({ repository, repositoryId: 42, isPrivate: true }), onDiagnostic: (message) => context.diagnostic(message) });
  const world = await host(context, { personCheck: "local", providers: { liftedStops } });
  const localSignIn = await world.signIn(), key = softwareKey(world.local);
  await writeFile(join(world.directory, PERSON_CHECK_FILE_NAME), JSON.stringify({ version: 1, everActive: true, keys: [key.key], events: [] }));
  const headers = { origin: world.local, [LOCAL_SIGN_IN_HEADER]: localSignIn, "content-type": "application/json" };
  const set = (repository: string, enabled: boolean, extra: Record<string, string> = {}) =>
    world.save(MERGE_STOPS_SWITCH_API_PATH, { ...headers, ...extra }, { repository, enabled });
  const ask = async (enabled: boolean) => {
    const reply = await world.call(PERSON_CHECK_PATH, { method: "POST", headers, body: JSON.stringify({
      action: SWITCH_MERGE_STOPS, content: personCheckContentDigest({ repositoryId: 42, enabled }),
    }) });
    const question = await reply.json() as { outcome: string; id: string; options: { challenge: string } };
    assert.equal(question.outcome, "challenge");
    return { [PERSON_CHECK_PROOF_HEADER]: JSON.stringify({ id: question.id, response: key.assertion(question.options.challenge) }) };
  };
  assert.deepEqual([await set("owner/first", true, { authorization: `Bearer ${VALID_TOKEN}` }),
    await set("owner/first", true), await set("owner/first", true, await ask(false))], [403, 403, 403]);
  assert.equal(await set("owner/first", true, await ask(true)), 200);
  assert.equal(await set("owner/second", false, { authorization: `Bearer ${VALID_TOKEN}` }), 403);
  assert.deepEqual([store.mergeStops(42), await set("owner/second", false, await ask(false))], [true, 200]);
  assert.deepEqual([store.mergeStops(42), store.hasMergeStops("owner/second", 42), store.hasMergeStops("owner/second", 43)], [false, true, false]);
});
