import assert from "node:assert/strict";
import test from "node:test";

import {
  createOpaquePreHelloGate,
  createSignInExpiryGuard,
  probeSidecarReachability,
  type SidecarReachability,
} from "../src/features/transport/hello.ts";
import { createLiveFleetSocketBridge } from "../src/features/transport/useLiveFleetSource.ts";
import { LiveFleetSource } from "../src/shared/fleet/liveSource.ts";

const deployedHost = ["plane", "example", "test"].join(".");
const deployedOrigin = `https://${deployedHost}`;
const deployedSocket = `wss://${deployedHost}/ws`;
const devPageOrigin = "http://localhost:5173";
const devSocket = "ws://localhost:8420/ws";

type RecordedFetch = Readonly<{ url: string; init: RequestInit }>;

function answeringWith(response: Response | Error, calls: RecordedFetch[] = []) {
  return (url: string, init: RequestInit): Promise<Response> => {
    calls.push({ url, init });
    return response instanceof Error ? Promise.reject(response) : Promise.resolve(response);
  };
}

async function probeDeployed(response: Response, calls?: RecordedFetch[], accessSession = false) {
  return (await probeSidecarReachability(deployedSocket, deployedOrigin, answeringWith(response, calls), accessSession)).reading;
}

void test("deployed, sidecar up: the same-origin health path answers 200 with credentials", async () => {
  const calls: RecordedFetch[] = [];
  const reading = await probeDeployed(new Response('{"status":"ok"}'), calls);
  assert.equal(reading, "reachable");
  assert.equal(calls[0]?.url, `${deployedOrigin}/healthz`);
  assert.partialDeepStrictEqual(calls[0]?.init, { credentials: "same-origin", redirect: "manual" });
  assert.equal(calls[0]?.init.mode, undefined, "a same-origin probe must read the status, so never no-cors");
  assert.equal(await probeDeployed(Response.json({
    status: "error", accessVerification: "on", error: "Missing sidecar.access.operatorEmail",
  }, { status: 503 })), "reachable");
});

for (const status of [502, 530, 503]) {
  void test(`deployed, sidecar down: an edge or front ${String(status)} page is an outage`, async () => {
    assert.equal(await probeDeployed(new Response("<html>Bad gateway</html>", { status })), "unreachable");
  });
}

void test("a failed or timed-out fetch is an outage on either origin", async () => {
  for (const [socketUrl, pageOrigin] of [[deployedSocket, deployedOrigin], [devSocket, devPageOrigin]] as const) {
    assert.deepEqual(await probeSidecarReachability(socketUrl, pageOrigin, answeringWith(new TypeError("Failed to fetch"))), {
      reading: "unreachable", status: "no-answer",
    });
  }
});
void test("the health deadline includes a stalled body and preserves its HTTP status", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const readBody = Promise.withResolvers<unknown>();
  const enteredBody = Promise.withResolvers<void>();
  const reading = probeSidecarReachability(deployedSocket, deployedOrigin, () => Promise.resolve(
    Object.assign(new Response(null, { status: 503 }), { json: () => { enteredBody.resolve(); return readBody.promise; } })));
  await enteredBody.promise;
  context.mock.timers.tick(5_000);
  const pending = Symbol("pending");
  assert.deepEqual(await Promise.race([reading, new Promise(resolve => setImmediate(() => resolve(pending)))]), {
    reading: "unreachable", status: 503,
  });
  readBody.resolve({ status: "error", accessVerification: "on", error: "Missing sidecar.access.operatorEmail" });
});

function gateRun(signInExpiry?: ReturnType<typeof createSignInExpiryGuard>) {
  const refusals: number[] = [];
  const probes: Array<(reading: SidecarReachability) => void> = [];
  const gate = createOpaquePreHelloGate({
    probe: () => new Promise<SidecarReachability>((settle) => probes.push(settle)),
    onRefused: (failureCount) => refusals.push(failureCount),
    signInExpiry,
  });
  return { refusals, probes, gate };
}
const settled = (): Promise<void> => new Promise((wake) => setImmediate(wake));
const failures = (gate: ReturnType<typeof gateRun>["gate"], count: number) => Array.from({ length: count }, () => gate.recordOpaqueFailure());

void test("only Access expiry evidence reports sign-in expired after an opaque failure", async () => {
  const redirect = Object.defineProperty(Response.error(), "type", { value: "opaqueredirect" });
  assert.equal(await probeDeployed(redirect), "reachable");
  const expired: number[] = [];
  const calls: RecordedFetch[] = [];
  for (const [index, response] of [...[200, 403, 401].map((status) => new Response(null, { status })), redirect].entries()) {
    failures(createOpaquePreHelloGate({
      probe: () => probeDeployed(response, calls, true),
      onRefused: () => assert.fail("Access expiry is not a token refusal"),
      signInExpiry: createSignInExpiryGuard(() => expired.push(index)),
    }), 3);
    await settled();
  }
  assert.deepEqual(expired, [2, 3]);
  assert.ok(calls.every(({ init }) => new Headers(init.headers).get("X-Requested-With") === "XMLHttpRequest"));
});

void test("only the current connection generation can change the expiry notice", async (context) => {
  for (const event of ["dispose", "close then named failure", "later hello", "terminal close while fleet retries"] as const) {
    await context.test(event, async () => {
      let notice = event === "later hello" ? "expired" : "none";
      const owner = createSignInExpiryGuard((expired = true) => { notice = expired ? "expired" : "none"; });
      const pending = Promise.withResolvers<SidecarReachability>();
      const source = new LiveFleetSource({ onProtocolError: () => undefined });
      const { callbacks } = createLiveFleetSocketBridge(source, {
        sendRef: { current: () => true }, closeForReconnectRef: { current: () => undefined },
        probeReachabilityRef: { current: () => pending.promise }, signInExpiry: owner,
      });
      for (const error of [new Event("error"), new Event("error"), new Event("error")]) callbacks.onError(error);
      if (event === "close then named failure") {
        callbacks.onClose({} as CloseEvent);
        callbacks.onOpen(new Event("open"), () => true, () => callbacks.onClose({} as CloseEvent));
        callbacks.onMessage(new MessageEvent("message", { data: '{"type":"error","code":"validation-failed","message":"Hello timed out"}' }));
      } else if (event === "later hello") gateRun(owner).gate.authenticated();
      else if (event === "terminal close while fleet retries") gateRun(owner).gate.reset();
      else callbacks.onDispose();
      pending.resolve("sign-in-expired");
      await settled();
      if (event === "close then named failure") assert.match(source.snapshot().transport.reason ?? "", /validation-failed/u);
      assert.equal(notice, event === "terminal close while fleet retries" ? "expired" : "none");
    });
  }
});

void test("an outage clears the count, so a long outage never adds up to a refusal", async () => {
  const run = gateRun();
  for (let cycle = 0; cycle < 4; cycle += 1) {
    assert.deepEqual(failures(run.gate, 2), [false, false]);
    assert.equal(run.probes.length, cycle, "a fresh run of failures waits for its third");
    assert.equal(run.gate.recordOpaqueFailure(), false);
    run.probes.at(-1)?.("unreachable");
    await settled();
  }
  assert.equal(run.probes.length, 4, "each run of three asks again");
  assert.deepEqual(run.refusals, []);
});

void test("failures during a pending probe do not start a second one", async () => {
  const run = gateRun();
  assert.deepEqual(failures(run.gate, 6), Array<boolean>(6).fill(false));
  assert.equal(run.probes.length, 1);
  run.probes[0]?.("reachable");
  await settled();
  assert.deepEqual(run.refusals, []);
  assert.equal(run.gate.recordOpaqueFailure(), true);
  assert.deepEqual(run.refusals, [7]);
});
