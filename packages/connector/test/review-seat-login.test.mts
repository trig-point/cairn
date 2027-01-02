import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { defaultReviewModelSettings } from "@cairn/contract";
import type { CairnConfig } from "@cairn/contract/config";
import type { RetryClock } from "@cairn/contract/connect-retry";
import { resolveReviewRoster } from "@cairn/critic-harness";
import { openSeatLogins, reviewersSetUp, type SeatLogin } from "../src/review-seat-login.ts";
import { preProcessFile } from "typescript";

void test("The shared seat module imports only connector, contract, harness and Node modules", () => {
  const source = new URL("../src/review-seat-login.ts", import.meta.url);
  const imports = preProcessFile(readFileSync(source, "utf8"), true, true).importedFiles;
  assert.ok(imports.length > 0, "The parser must see the seat module's imports");
  for (const { fileName } of imports) {
    assert.ok(/^node:|^@cairn\/(?:contract|critic-harness)(?:\/|$)/u.test(fileName)
      || (fileName.startsWith("./") && new URL(fileName, source).href.startsWith(new URL("./", source).href)),
    `Disallowed seat module import: ${fileName}`);
  }
});

void test("a Gemini model on the generic gateway has neither a route nor a setup company", () => {
  const roster = resolveReviewRoster(
    [{ provider: "gateway", model: "gemini-helium", effort: "high", on: true }], defaultReviewModelSettings().conventions);
  const [row] = roster;
  assert.ok(row);
  assert.match(row.seat.unavailableReason ?? "", /No review gateway route/u);
  assert.equal(row.company, undefined);
  assert.deepEqual(reviewersSetUp([row.seat], {}, undefined, { CAIRN_REVIEW_GATEWAY_BASE_URL: "http://localhost" }),
    [{ seatId: row.seat.id, state: "not-set-up" }]);
});

void test("an unroutable reviewer stays not set up even when the config is unreadable", () => {
  const roster = resolveReviewRoster(
    [{ provider: "gateway", model: "fixture-unknown-model", effort: "high", on: true }], defaultReviewModelSettings().conventions);
  const seat = roster[0]?.seat;
  assert.ok(seat?.unavailableReason);
  assert.deepEqual(reviewersSetUp([seat], { unreadable: "Unreadable config" }), [{ seatId: seat.id, state: "not-set-up" }]);
});

function createSteppedRetryClock() {
  let instant = 0, nextId = 0, silentReady = 0, wake = Promise.withResolvers<void>();
  const ping = (): void => { wake.resolve(); wake = Promise.withResolvers<void>(); };
  const timers = new Map<number, Readonly<{ at: number; duration: number; fire: () => void }>>();
  const clock: RetryClock = { now: () => instant, wait: (milliseconds, signal) => signal.aborted ? Promise.resolve() : new Promise((resolve) => {
    const timerId = ++nextId;
    const fire = (): void => { timers.delete(timerId); signal.removeEventListener("abort", fire); resolve(); };
    signal.addEventListener("abort", fire, { once: true }); timers.set(timerId, { at: instant + milliseconds, duration: milliseconds, fire }); ping();
  }) };
  const stepUntil = async (done: () => boolean): Promise<void> => {
    while (!done()) {
      let earliest: Readonly<{ at: number; duration: number; fire: () => void }> | undefined;
      for (const entry of timers.values()) {
        if (entry.duration >= 5_000 && silentReady === 0) continue;
        if (earliest === undefined || entry.at < earliest.at) earliest = entry;
      }
      if (earliest === undefined) { await wake.promise; continue; }
      if (earliest.duration >= 5_000) silentReady -= 1;
      instant = earliest.at; earliest.fire(); await new Promise((resolve) => setImmediate(resolve));
    }
  };
  return { clock, onSilent: () => { silentReady += 1; ping(); }, stepUntil, now: () => instant, pending: () => timers.size, wake: ping };
}

async function startScriptedPort(context: TestContext, handler: (socket: Socket, attempt: number) => void) {
  let attempts = 0;
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket); socket.on("error", () => undefined).once("close", () => sockets.delete(socket)); handler(socket, ++attempts);
  });
  context.after(() => { for (const socket of sockets) socket.destroy(); server.close(); });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  return { port: (server.address() as AddressInfo).port, attempts: () => attempts, reset: () => { attempts = 0; } };
}

void test("openSeatLogins retries no-answer for about three minutes across Claude, Codex and Gemini, skips 4xx refusals, and stops on abort",
  { skip: process.platform === "win32" ? "POSIX key mode" : false }, async (context) => {
  const scratch = mkdtempSync(join(tmpdir(), "cairn-seat-retry-"));
  context.after(() => rmSync(scratch, { recursive: true, force: true }));
  const keyPath = join(scratch, "client-key"), caPath = join(scratch, "ca.pem");
  writeFileSync(keyPath, "fixture-key\n", { mode: 0o600 }); writeFileSync(caPath, "-----BEGIN CERTIFICATE-----\n", { mode: 0o644 });
  let mode: "recover" | "silent" | "refuse-4xx" = "recover";
  let noteSilent = (): void => {};
  const respond = (status4xx: string, status200: string, resetWhenDown = false) => (socket: Socket, attempt: number) => socket.once("data", () => {
    if (mode === "refuse-4xx") socket.end(`HTTP/1.1 ${status4xx}\r\nContent-Length: 0\r\n\r\n`);
    else if (mode === "recover" && attempt >= 4) socket.write(`HTTP/1.1 ${status200}\r\n\r\n`);
    else if (resetWhenDown) socket.resetAndDestroy();
    else noteSilent();
  });
  const claudeServer = await startScriptedPort(context, respond("407 Proxy Authentication Required", "200 Connection Established"));
  const codexServer = await startScriptedPort(context, respond("403 Forbidden", "200 OK\r\nContent-Length: 0", true));
  const geminiServer = await startScriptedPort(context, respond("404 Not Found", "200 OK\r\nContent-Length: 0"));
  const connector = { paths: { stateRoot: join(scratch, "state") }, uplink: { credentialPath: join(scratch, "missing-credential.json") },
    modelGateway: { mode: "client" as const, relayUrl: "wss://127.0.0.1", clientKeyPath: keyPath,
      claude: { port: claudeServer.port, caCertPath: caPath }, codex: { port: codexServer.port }, gemini: { port: geminiServer.port } } } as unknown as NonNullable<CairnConfig["connector"]>;
  const login: SeatLogin = { kind: "pool", connector, gemini: connector }, seats = [{ kind: "sonnet" }, { kind: "codex" }, { kind: "neon" }];
  for (const [gateway, seat, server, key] of [
    ["Claude", seats[0]!, claudeServer, "claudeRoute"], ["Codex", seats[1]!, codexServer, "codexRoute"], ["Gemini", seats[2]!, geminiServer, "geminiRoute"],
  ] as const) {
    const stepped = createSteppedRetryClock(), waits: number[] = []; noteSilent = stepped.onSilent;
    const opening = openSeatLogins(login, [seat], context.signal, { clock: stepped.clock, onWait: (event) => { if (event.gateway === gateway) waits.push(event.elapsedMs); } });
    let done = false; const resultPromise = opening.for(seat).finally(() => { done = true; stepped.wake(); });
    await stepped.stepUntil(() => done);
    assert.ok((await resultPromise)[key], gateway); await opening.release();
    assert.deepEqual([server.attempts(), waits.length >= 3], [4, true], gateway);
  }
  mode = "refuse-4xx"; claudeServer.reset(); codexServer.reset(); geminiServer.reset();
  const refusalClock = createSteppedRetryClock(), refusing = openSeatLogins(login, seats, context.signal, { clock: refusalClock.clock });
  const refused = await Promise.all(seats.map((seat) => refusing.for(seat))); await refusing.release();
  assert.deepEqual([claudeServer.attempts(), codexServer.attempts(), geminiServer.attempts(), refusalClock.now()], [1, 1, 1, 0]);
  assert.deepEqual(refused.map((entry) => entry.refusal), ["The gateway answered HTTP 407", "The Codex gateway answered HTTP 403", "The Gemini gateway answered HTTP 404"]);
  mode = "silent";
  const dead = createServer(); dead.listen(0, "127.0.0.1"); await once(dead, "listening");
  const deadPort = (dead.address() as AddressInfo).port; dead.close(); await once(dead, "close");
  for (const [targetLogin, expectedRefusal] of [
    [login, "The gateway gave no answer in time"],
    [{ kind: "pool", connector: { ...connector, modelGateway: { ...connector.modelGateway!, claude: { port: deadPort, caCertPath: caPath } } } } as SeatLogin,
      "This machine's gateway listener is not reachable"],
  ] as const) {
    const budgetClock = createSteppedRetryClock(); noteSilent = budgetClock.onSilent;
    const permanent = openSeatLogins(targetLogin, [{ kind: "sonnet" }], context.signal, { clock: budgetClock.clock });
    let permanentDone = false; const permanentPromise = permanent.for({ kind: "sonnet" }).finally(() => { permanentDone = true; budgetClock.wake(); });
    await budgetClock.stepUntil(() => permanentDone);
    assert.equal((await permanentPromise).refusal, expectedRefusal); await permanent.release();
    assert.ok(budgetClock.now() >= 180_000 && budgetClock.now() <= 190_000);
  }
  const abort = new AbortController(), abortClock = createSteppedRetryClock(); noteSilent = abortClock.onSilent;
  const aborting = openSeatLogins(login, [{ kind: "sonnet" }], abort.signal, { clock: abortClock.clock });
  let abortedDone = false; const abortPromise = aborting.for({ kind: "sonnet" }).finally(() => { abortedDone = true; abortClock.wake(); });
  await abortClock.stepUntil(() => abortClock.now() >= 5_000);
  assert.equal(abortedDone, false); abort.abort();
  assert.equal((await abortPromise).refusal, "The round stopped before the gateway answered");
  await aborting.release(); assert.equal(abortClock.pending(), 0);
});
