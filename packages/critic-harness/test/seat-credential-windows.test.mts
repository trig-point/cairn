import { LISTENER_CLOSED_EXIT } from "../src/seat-listener-owner.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync, realpathSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { runWindowsServiceTool } from "@cairn/host-service";
import { windowsChildVariables } from "@cairn/host-service/windows-child-environment";
import { createCredentialDirectory, credentialOwnerRoot, sweepOwnerCredentials, writeOwnerCredential } from "../src/credential-owner-files.ts";
import { verifyJudgeCredentialHandoff } from "../src/judge-credential.ts";
import { executeRecordedJudgeRound } from "../src/judge-execution.ts";
import { resolveJudgeScorer } from "../src/judge-scorer.ts";
import type { SeatProcessGate } from "../src/seat-cli-process.ts";
import { credentialEndpoint, HEADER_NAME, openCredentialHeader, PANEL_HANDOFF_LIFETIME_MS, readCredentialReceipt, RECEIPT_NAME, reviewSetUpVariables } from "../src/seat-credential.ts";
import { readTestTimeout } from "../../../scripts/run-package-tests.mts";
import { windowsReceiptCurrent } from "../src/seat-listener-owner-windows.ts";
import { openSeatTransport, readGatewayModels, SeatListenerUnconfirmed, SeatReceiptLost, SeatRequestNotSent, windowsCurlDirectory } from "../src/seat-transport.ts";
// The product reports a path's long spelling; a Windows runner's temp folder is an 8.3 short spelling.
const scratchBase = process.platform === "win32" ? realpathSync.native(os.tmpdir()) : os.tmpdir();

const windows = { skip: process.platform !== "win32" };
const provider = new URL("/v1beta/openai", "https://" + ["generativelanguage", "googleapis", "com"].join("."));
const baseUrl = provider.href;
const endpoint = credentialEndpoint("direct", provider.href);
const owner = fileURLToPath(new URL("../src/credential-owner.mts", import.meta.url));
const token = "fixture-only-token-for-windows";

function isolatedHome(context: TestContext) {
  const home = mkdtempSync(join(scratchBase, "cairn-credential-"));
  context.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function ownerFiles(context: TestContext) {
  const home = isolatedHome(context);
  const account = os.userInfo();
  const original = context.mock.method(os, "userInfo", () => ({ ...account, homedir: home }));
  syncBuiltinESMExports();
  context.after(() => { original.mock.restore(); syncBuiltinESMExports(); });
  const root = credentialOwnerRoot();
  assert.equal(root, join(home, ".local", "state", "cairn", "review-credentials"));
  return root;
}

void test("Windows owner publishes a header and its verified stamp survives close", windows, context => {
  const root = ownerFiles(context);
  const directory = createCredentialDirectory(root);
  const header = writeOwnerCredential(directory, "direct", endpoint, token);
  const opened = openCredentialHeader(header, "direct", endpoint.href);
  assert.deepEqual(opened, { kind: "path", path: header, identity: JSON.stringify(readCredentialReceipt(directory)) });
  const alias = join(root, "junction");
  symlinkSync(directory, alias, "junction");
  assert.throws(() => openCredentialHeader(join(alias, HEADER_NAME), "direct", endpoint.href), /inaccessible|ownership/u);
});

void test("Windows owner sweeps expired credentials and retains live ones", windows, context => {
  const root = ownerFiles(context);
  const old = createCredentialDirectory(root);
  const live = createCredentialDirectory(root);
  writeOwnerCredential(old, "direct", endpoint, token, Date.now() - PANEL_HANDOFF_LIFETIME_MS - 60_000);
  writeOwnerCredential(live, "direct", endpoint, token);
  sweepOwnerCredentials(root);
  assert.deepEqual(readdirSync(root), [live.slice(root.length + 1)]);
});

void test("Credential receipts reject the other platform's boot pattern", { skip: !["win32", "linux", "darwin"].includes(process.platform) }, context => {
  const directory = isolatedHome(context);
  const file = join(directory, RECEIPT_NAME);
  const uuid = "b7d08a9a-d794-4bd8-9146-70c296e60a33";
  const windowsBoot = "19934/2026-12-09T18:58:16.0318658Z";
  const [accepted, refused] = process.platform === "win32" ? [windowsBoot, uuid] : [uuid, windowsBoot];
  const receipt = { version: 1, kind: "direct", endpoint: endpoint.href, issuedAt: 1, expiresAt: 2, header: "fixture", directory: "fixture" };
  writeFileSync(file, JSON.stringify({ ...receipt, boot: accepted }), { mode: 0o600 });
  assert.equal(readCredentialReceipt(directory).boot, accepted);
  writeFileSync(file, JSON.stringify({ ...receipt, boot: refused }));
  assert.throws(() => readCredentialReceipt(directory), /credential metadata is invalid/u);
});

function invokeOwner(context: TestContext, options: string[], env: NodeJS.ProcessEnv, child?: string, scriptName = "consumer.mjs") {
  const home = isolatedHome(context);
  const script = join(home, scriptName);
  writeFileSync(script, "console.log(JSON.stringify(Object.keys(process.env).sort()));");
  const shim = "import os from 'node:os'; import { syncBuiltinESMExports } from 'node:module'; const account = os.userInfo(); os.userInfo = () => ({ ...account, homedir: " + JSON.stringify(home) + " }); syncBuiltinESMExports();";
  return runWindowsServiceTool(process.execPath,
    ["--disable-warning=ExperimentalWarning", "--import", "data:text/javascript," + encodeURIComponent(shim),
      owner, ...options, "--", child ?? process.execPath, script],
    env);
}

const environmentKeys = ["APPDATA", "ComSpec", "HOMEDRIVE", "HOMEPATH", "LOCALAPPDATA", "LOGONSERVER", "PATH", "PATHEXT",
  "ProgramData", "ProgramFiles", "PSModuleAnalysisCachePath", "SystemDrive", "SystemRoot", "TEMP", "TMP", "USERDOMAIN", "USERNAME", "USERPROFILE", "WINDIR",
  "CAIRN_REVIEW_GOOGLE_BASE_URL", ...reviewSetUpVariables];

void test("Windows owner refuses a token inherited through PATH before spawning the consumer", windows, async context => {
  const result = await invokeOwner(context, ["--google", baseUrl], { ...process.env, GEMINI_API_KEY: token, PATH: token });
  assert.equal(result.exitCode, 1);
  assert.equal(result.stderr.trim(), "Windows consumer environment contains a credential");
  assert.equal(result.stdout, "");
});

void test("Windows consumer receives exactly the documented environment keys", windows, async context => {
  const env = Object.fromEntries(environmentKeys.map(key => [key, process.env[key] ?? "fixture"]));
  // The owner's boot probe starts PowerShell, which rescans every module without the image's prebuilt cache path.
  const result = await invokeOwner(context, ["--google", baseUrl], { ...env, ...windowsChildVariables(process.env), TMPDIR: "forbidden", UNRELATED: "forbidden" });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), environmentKeys.toSorted());
});

void test("Windows owner failure names its step and error instead of a generic line", windows, async context => {
  const result = await invokeOwner(context, ["--google", baseUrl], { ...process.env, GEMINI_API_KEY: token }, join(scratchBase, "absent", "node" + ".exe"));
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr.trim(), /^Review credential owner failed at run consumer: Error ENOENT: spawn .*node\.exe ENOENT$/u);
  assert.equal(result.stderr.includes(token), false);
});

void test("Windows owner failure names the launch check when the consumer path holds a credential", windows, async context => {
  const result = await invokeOwner(context, ["--google", baseUrl], { ...process.env, GEMINI_API_KEY: token }, undefined, token + ".mjs");
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr.trim(), /^Review credential owner failed at check launch data: /u);
  assert.equal(result.stderr.includes(token), false);
});

void test("Windows owner refuses unsupported routes and shell consumers by name", windows, async context => {
  for (const [flags, child, reason] of [
    [["--judge-handoff", "--google", baseUrl], undefined, /--judge-handoff is unavailable on Windows/u],
    [["--openrouter", baseUrl], undefined, /--openrouter is unavailable on Windows/u],
    [["--google", baseUrl], "node", /Windows consumer requires an absolute node.exe and JavaScript entry/u],
    [["--google", baseUrl], join(scratchBase, "consumer" + ".cmd"), /Windows consumer requires an absolute node.exe and JavaScript entry/u],
  ] as const) {
    const result = await invokeOwner(context, [...flags], process.env, child);
    assert.equal(result.exitCode, 1);
    assert.match(result.stderr.trim(), reason);
    assert.equal(result.stdout, "");
  }
});

void test("Windows judge refuses credential, scoring and execution entry points", windows, async context => {
  const home = isolatedHome(context);
  assert.throws(() => verifyJudgeCredentialHandoff(home, "seat-fixture"), /Judge credentials are unavailable on Windows/u);
  assert.throws(() => resolveJudgeScorer({ signal: context.signal, environment: {} }), /Judge scoring is unavailable on Windows/u);
  const round = { targetRef: "fixture", findings: [] } as unknown as Parameters<typeof executeRecordedJudgeRound>[0];
  const tier = {} as Parameters<typeof executeRecordedJudgeRound>[2];
  const result = await executeRecordedJudgeRound(round, home, tier, {}, () => "", undefined);
  assert.match(result.ok ? "" : result.message, /Judge execution is unavailable on Windows/u);
});

void test("Windows transport requires admission and a validated job target before opening credentials", windows, context => {
  const route = { kind: "direct" as const, baseUrl, credentialHeaderFile: "" };
  const gate: Parameters<typeof openSeatTransport>[3] = () => assert.fail("Seat transport entered admission");
  const options = { cwd: windowsCurlDirectory(), deadline: Date.now() + 30_000 };
  for (const [admission, job] of [[undefined, options], [gate, undefined],
    [gate, { ...options, cwd: process.cwd() }], [gate, { ...options, deadline: NaN }]] as const) {
    assert.throws(() => openSeatTransport(route, endpoint, context.signal, admission, undefined, false, undefined, job),
      /requires admission, a deadline and the system curl directory/u);
  }
  assert.throws(() => openSeatTransport({ ...route, kind: "gateway" }, endpoint, context.signal),
    /requires admission, a deadline and the system curl directory/u);
});

void test("Windows transport stops its job at the stream's [DONE]", { ...windows, timeout: readTestTimeout(undefined, "hangCeilingMs") }, async context => {
  const header = writeOwnerCredential(createCredentialDirectory(ownerFiles(context)), "direct", endpoint, token);
  const body = "data: [DONE]\n\n";
  let excess = 0;
  const gate: SeatProcessGate = async <Result,>(action: (record: (pid: number | undefined) => void) => Result): Promise<Awaited<Result>> =>
    await action(() => {});
  const send = openSeatTransport({ kind: "direct", baseUrl, credentialHeaderFile: header }, endpoint, context.signal,
    gate, () => assert.fail("undrained job"), false, undefined, {
      cwd: windowsCurlDirectory(), deadline: Date.now() + 30_000,
      start(options) {
        const stdout = new PassThrough(), stderr = new PassThrough();
        const identity = { runId: "fixture", worker: { pid: 42, birth: 1n, cutoff: 600 }, holder: { pid: 43, birth: 2n } };
        const resumed = Promise.resolve().then(async () => {
          await options.beforeResume?.(identity, context.signal);
          stdout.write("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n" + body);
          if (excess) stdout.write(Buffer.alloc(excess));
          return identity;
        });
        const exited = once(options.signal, "abort").then(() => {
          stdout.end(); stderr.end();
          return { workerExit: undefined, cleanup: true, failure: new Error("stopped"), receipt: undefined };
        });
        return { started: resumed, exited, stdout, stderr, stdin: new PassThrough(), channel: undefined, stop() {} };
      },
    });
  assert.equal(await (await send(endpoint.href, { method: "POST", body: "{}" })).text(), body);
  excess = 32 * 1024 * 1024;
  await assert.rejects(send(endpoint.href, { method: "POST", body: "{}" }), /could not be reached/u);
});

void test("Windows transport sends nothing more after a request's job lost its receipt", { ...windows, timeout: readTestTimeout(undefined, "hangCeilingMs") }, async context => {
  const { route, endpoint } = gatewayRoute(context, "http://127.0.0.1:4141/v1");
  context.mock.method(process.stderr, "write", () => true);
  let jobs = 0;
  const send = openSeatTransport(route, endpoint, context.signal,
    gatewayGate, () => assert.fail("undrained job"), false, undefined, {
      cwd: windowsCurlDirectory(), deadline: Date.now() + 30_000,
      start(options) {
        jobs += 1;
        const stdout = new PassThrough(), stderr = new PassThrough();
        const identity = { runId: "fixture", worker: { pid: 42, birth: 1n, cutoff: 600 }, holder: { pid: 43, birth: 2n } };
        const resumed = Promise.resolve().then(async () => { await options.beforeResume?.(identity, context.signal); return identity; });
        const exited = resumed.then(() => {
          stdout.end(); stderr.end();
          return { workerExit: LISTENER_CLOSED_EXIT, cleanup: false, gone: true, failure: new Error("lost"), receipt: undefined };
        });
        return { started: resumed, exited, stdout, stderr, stdin: new PassThrough(), channel: undefined, stop() {} };
      },
    });
  for (const attempt of [1, 2]) {
    await assert.rejects(send(endpoint.href, { method: "POST", body: "{}" }), SeatReceiptLost, String(attempt));
  }
  assert.equal(jobs, 1);
});

void test("Windows transport reads a lost receipt as of the session's end, not after the look", { ...windows, timeout: readTestTimeout(undefined, "hangCeilingMs") }, async context => {
  const header = writeOwnerCredential(createCredentialDirectory(ownerFiles(context)), "direct", endpoint, token);
  context.mock.method(process.stderr, "write", () => true);
  const seat = new AbortController();
  const send = openSeatTransport({ kind: "direct", baseUrl, credentialHeaderFile: header }, endpoint, seat.signal,
    gatewayGate, () => assert.fail("undrained job"), false, undefined, {
      cwd: windowsCurlDirectory(), deadline: Date.now() + 30_000,
      start(options) {
        const stdout = new PassThrough(), stderr = new PassThrough();
        const identity = { runId: "fixture", worker: { pid: 42, birth: 1n, cutoff: 600 }, holder: { pid: 43, birth: 2n } };
        const resumed = Promise.resolve().then(async () => { await options.beforeResume?.(identity, context.signal); return identity; });
        const exited = resumed.then(() => {
          stdout.end(); stderr.end();
          options.ended?.();
          // The stall timer fires while the job's processes are being looked for.
          seat.abort();
          return { workerExit: undefined, cleanup: false, gone: true, failure: new Error("lost"), receipt: undefined };
        });
        return { started: resumed, exited, stdout, stderr, stdin: new PassThrough(), channel: undefined, stop() {} };
      },
    });
  await assert.rejects(send(endpoint.href, { method: "POST", body: "{}" }), SeatReceiptLost);
});

void test("Windows transport refuses a swapped header before job creation and before resume", windows, async context => {
  const root = ownerFiles(context);
  const cwd = windowsCurlDirectory();
  for (const atResume of [false, true]) {
    const directory = createCredentialDirectory(root);
    const header = writeOwnerCredential(directory, "direct", endpoint, token);
    const swap = () => {
      const saved = join(dirname(header), "saved");
      renameSync(header, saved);
      writeFileSync(header, readFileSync(saved));
    };
    const records: Array<number | undefined> = [];
    let started = false;
    const gate: SeatProcessGate = async <Result,>(action: (record: (pid: number | undefined) => void) => Result): Promise<Awaited<Result>> => {
      if (!atResume) swap();
      return await action(pid => records.push(pid));
    };
    const request = openSeatTransport({ kind: "direct", baseUrl, credentialHeaderFile: header }, endpoint, context.signal,
      gate, () => assert.fail("drained refusal"), false, undefined, {
        cwd, deadline: Date.now() + 30_000,
        start(options) {
          started = true;
          assert.ok(atResume);
          assert.equal(options.cwd, cwd);
          assert.ok(options.args.includes("@" + header));
          swap();
          const stdout = new PassThrough(), stderr = new PassThrough();
          const identity = { runId: "fixture", worker: { pid: 42, birth: 1n, cutoff: 600 }, holder: { pid: 43, birth: 2n } };
          const resumed = Promise.resolve().then(async () => { await options.beforeResume?.(identity, context.signal); return identity; });
          const exited = resumed.then(() => assert.fail("Swapped header was permitted"), (failure: unknown) => {
            stdout.end(); stderr.end();
            return { workerExit: undefined, cleanup: true, failure, receipt: undefined };
          });
          return { started: resumed, exited, stdout, stderr, stdin: new PassThrough(), channel: undefined, stop() {} };
        },
      });
    await assert.rejects(request(endpoint.href, { method: "POST", body: "{}" }), SeatRequestNotSent);
    assert.equal(started, atResume);
    assert.deepEqual(records, atResume ? [42] : [undefined]);
  }
});

const gatewayToken = "fixture-fleet-token";
const gatewayGate: SeatProcessGate = async <Result,>(action: (record: (pid: number | undefined) => void) => Result): Promise<Awaited<Result>> =>
  await action(() => {});
const seatJob = () => ({ cwd: windowsCurlDirectory(), deadline: Date.now() + readTestTimeout(undefined, "hangCeilingMs") });
const hang = { ...windows, timeout: readTestTimeout(undefined, "hangCeilingMs") };

async function standInGateway(context: TestContext, answer: (request: IncomingMessage, response: ServerResponse) => void) {
  const server = createServer(answer);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(() => { server.closeAllConnections(); server.close(); });
  return { server, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` };
}

function answerAfterBody(request: IncomingMessage, response: ServerResponse) {
  let bytes = 0;
  request.on("data", (chunk: Buffer) => { bytes += chunk.length; });
  request.on("end", () => response.end(JSON.stringify({ bytes, authorized: request.headers.authorization === "Bearer " + gatewayToken,
    data: [{ id: "glm-fixture" }] })));
}

function gatewayRoute(context: TestContext, baseUrl: string) {
  const directory = createCredentialDirectory(ownerFiles(context));
  const header = writeOwnerCredential(directory, "gateway", credentialEndpoint("gateway", baseUrl), gatewayToken);
  return { directory, header, route: { kind: "gateway" as const, baseUrl, credentialHeaderFile: header },
    endpoint: credentialEndpoint("gateway", baseUrl) };
}

void test("Windows fleet owner hands a gateway seat its key and the seat parses a real curl answer", hang, async context => {
  const { baseUrl } = await standInGateway(context, answerAfterBody);
  const home = isolatedHome(context);
  const admission = join(home, ".local", "state", "cairn", "review-admission");
  mkdirSync(admission, { recursive: true });
  writeFileSync(join(admission, "fleet-review-token"), gatewayToken + "\r\n");
  const shim = "import os from 'node:os'; import { syncBuiltinESMExports } from 'node:module'; const account = os.userInfo(); " +
    "os.userInfo = () => ({ ...account, homedir: " + JSON.stringify(home) + " }); syncBuiltinESMExports();";
  const consumer = fileURLToPath(new URL("./fixtures/windows-gateway-consumer.mjs", import.meta.url));
  const result = await runWindowsServiceTool(process.execPath, ["--disable-warning=ExperimentalWarning",
    "--import", "data:text/javascript," + encodeURIComponent(shim), owner, "--fleet-gateway", baseUrl, "--", process.execPath, consumer, home,
    String(readTestTimeout(undefined, "hangCeilingMs"))],
  { ...process.env });
  assert.equal(result.exitCode, 0, result.stderr);
  const printed = JSON.parse(result.stdout) as { status: number; authorized: boolean; bytes: number };
  assert.deepEqual([printed.status, printed.authorized, printed.bytes], [200, true, 2]);
  assert.equal((result.stdout + result.stderr).includes(gatewayToken), false);
});

void test("Windows gateway seat reads the model list and sends a body over 64 KiB through the guard", hang, async context => {
  const { server, baseUrl } = await standInGateway(context, answerAfterBody);
  // The product gateway refuses a request that announces "Expect: 100-continue".
  server.on("checkContinue", (_request, response: ServerResponse) => { response.writeHead(400); response.end(); });
  const { route, endpoint } = gatewayRoute(context, baseUrl);
  assert.deepEqual(await readGatewayModels(route, context.signal, gatewayGate), new Set(["glm-fixture"]));
  const send = openSeatTransport(route, endpoint, context.signal, gatewayGate, () => assert.fail("undrained job"), false, undefined, seatJob());
  const body = JSON.stringify({ filler: "x".repeat(1024 * 1024) });
  assert.equal((await (await send(endpoint.href, { method: "POST", body })).json() as { bytes: number }).bytes, body.length);
});

void test("Windows gateway seat keeps an early answer to a large body", hang, async context => {
  const { baseUrl } = await standInGateway(context, (_request, response) => {
    response.writeHead(429, { "retry-after": "7" });
    response.end();
  });
  const { route, endpoint } = gatewayRoute(context, baseUrl);
  const send = openSeatTransport(route, endpoint, context.signal, gatewayGate, () => assert.fail("undrained job"), false, undefined, seatJob());
  const response = await send(endpoint.href, { method: "POST", body: "x".repeat(4 * 1024 * 1024) });
  assert.deepEqual([response.status, response.headers.get("retry-after")?.trim()], [429, "7"]);
});

void test("Windows guard ownership refusal and exit code 121 reach the seat although its large body was never sent", hang, async context => {
  let requests = 0;
  const { server, baseUrl } = await standInGateway(context, () => { requests += 1; });
  const { route, endpoint, directory } = gatewayRoute(context, baseUrl);
  const body = "x".repeat(4 * 1024 * 1024);
  const open = (ownerCeilingMs?: number) => openSeatTransport(route, endpoint, context.signal, gatewayGate,
    () => assert.fail("undrained job"), false, undefined, seatJob(), { ownerCeilingMs });
  // One millisecond is too short for the guard to read its own account.
  await assert.rejects(open(1)(endpoint.href, { method: "POST", body }), SeatListenerUnconfirmed);
  const send = open();
  // The guard connects before it checks the owner, so the receipt changes under a running guard.
  server.once("connection", () => {
    const path = join(directory, RECEIPT_NAME);
    const receipt = readCredentialReceipt(directory);
    writeFileSync(path, JSON.stringify({ ...receipt, expiresAt: receipt.issuedAt + 1 }));
  });
  await assert.rejects(send(endpoint.href, { method: "POST", body }), error =>
    error instanceof SeatRequestNotSent && !(error instanceof SeatListenerUnconfirmed));
  assert.equal(requests, 0);
});

void test("Windows credential receipt that expires during the owner check is refused at the launch of curl", windows, context => {
  const { directory, header } = gatewayRoute(context, "http://127.0.0.1:4141/v1");
  const receipt = readCredentialReceipt(directory);
  const identity = JSON.stringify(receipt);
  assert.equal(windowsReceiptCurrent(header, identity, receipt.expiresAt - 1), true);
  assert.equal(windowsReceiptCurrent(header, identity, receipt.expiresAt), false);
});
