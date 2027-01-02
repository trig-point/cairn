import type { DaemonFeedSource } from "@cairn/contract/fleet";
import type { HerdrDaemonClient } from "@cairn/herdr-client";
import type { MuseSessions } from "../src/muse-sessions.ts";
import { fakeHerdr, museRow } from "./support/fake-herdr.mts";
import type { MachineDisks } from "@cairn/contract";
import { readRecordEntries, recordOpenMove, resolveHostRecordPaths, saveRecordCopy } from "@cairn/contract/host-record";
import type { EndedMove } from "@cairn/contract/fleet";
import assert from "node:assert/strict";
import { once } from "node:events";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import fs, { existsSync, readFileSync, realpathSync, writeFileSync, type Mode, type PathLike } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer as createUnixServer, type Server as UnixServer, type Socket } from "node:net";
import os, { homedir, tmpdir } from "node:os";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { writeHostFault } from "@cairn/contract/host-record";
import test, { type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { configSchema, resolveConfigFilePath, resolveFleetStatePath, type CairnConfigInput } from "@cairn/contract/config";
import { HOST_UPDATE_HOLD_FILE_NAME, hostUpdateDecisionPath } from "@cairn/contract/host-state-list";
import { resolveSetupAnswersPath } from "@cairn/contract/install-config";
import { receiptPath } from "@cairn/contract/install-receipt";
import { AGY_PATH_KEY, LAUNCHD_SYSTEM_PATH, createWindowsTaskServiceManager, parseWindowsTaskName, quote, runScript, withSharedPowerShell, stopTaskJobLines, windowsTaskHostAsset, windowsTaskHostPath, windowsTaskXml } from "@cairn/host-service";
import { resolveRoleMoveLockPath, tryTakeRunLock } from "@cairn/host-service";
import {
  CONNECTOR_PROTOCOL_VERSION,
  CONNECTOR_REVOKED_EXIT_CODE,
  FLEET_REFUSAL_HEADER,
  FLEET_REFUSAL_REVOKED,
  MANAGED_CODEX_VERSION,
  serializeFrame,
} from "@cairn/contract/fleet";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import { acquireNodeLock, nodeLockPath, type NodeLock } from "../src/actions/node-lock.ts";
import { withEmptyPath } from "../../../test-support/empty-path.mts";
import {
  ConnectorStartupError,
  installedAgentKinds,
  buildConnector,
  gatewayOptions,
  createConnectorDirectoryListing,
  createModelGateway,
  createTrustSeeder,
  requireConnectorConfig,
  closeOperationStore,
  canonicalApprovalOptions,
  connectorHostUpdateHeld,
} from "../src/bin.ts";
import { corpusApprovalHello } from "../src/connector.ts";
import type { createCodexJudge } from "../src/subscription-judge.ts";
import { createGeminiAcpClient } from "../src/agent-session-clients.ts";
import { readAgyAcpHelp, prepareGeminiAcpFolder } from "../src/gemini-acp-folder.ts";
import {
  connectorRestartInvocation,
  recordConnectorProcess,
  restartConnector,
  stopUnsupervisedConnector,
  type ConnectorRestartInvocation,
} from "../src/restart.ts";
import { awaitWithDeadline, CONNECTOR_TEST_HANG_CEILING_MILLISECONDS } from "./support/await-with-deadline.mts";
import { socketFixtureAddress } from "../../../test-support/socket-address.mts";
import { fixtureAgentResolution } from "../../../test-support/agent-cli.mts";
import { linkDirectory } from "../../../test-support/symlink.mts";
import { canonicalCorpus } from "./support/canonical-corpus.mts";
import { ManualTimer } from "./support/manual-timer.mts";
import { GATEWAY_PREPARE_CANCEL_LIMIT_MILLISECONDS, runGatewayPrepareChild, runGatewayTransferChild } from "../src/gateway-prepare-child.ts";
import { FakeBalancers, SteppedClock } from "./support/gateway-balancers.mts";
import { ShutdownBudget } from "../src/shutdown.ts";
import { recordAgentIdentity, resolveAgentIdentitiesPath } from "../src/agent-identities.ts";
import { UplinkTestGuard } from "./support/uplink-test-guard.mts";
import { geminiChildEnvironment } from "../src/gemini-launch-env.ts";
import type { CodexCatalogRun } from "../src/launch-models.ts";

const runFile = promisify(execFile);
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOOPBACK_HOST = "127.0.0.1";
// Written out here rather than taken from the product, so a wrong resolver cannot also fix the expectation.
const SYSTEM_POWERSHELL = process.platform === "win32" ? join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : "powershell.exe";
const RESTART_PROCESS_PROBE = fileURLToPath(new URL("./restart-process-probe.mts", import.meta.url));

void test("prepare cancellation waits for CLI cleanup and sends no facts in arguments", async context => {
  const root = await mkdtemp(join(tmpdir(), "gateway-prepare-child-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const cli = join(root, "prepare.cjs");
  const reached = Promise.withResolvers<void>();
  const server = createServer((_request, response) => { reached.resolve(); response.end(); });
  await new Promise<void>(resolve => server.listen(0, LOOPBACK_HOST, resolve));
  context.after(() => server.close());
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  const cleaned = join(root, "cleaned");
  await writeFile(cli, `
    const assert = require("node:assert/strict");
    process.once("message", request => {
      process.once("message", action => {
        assert.equal(action, "cancel");
        process.once("exit", () => require("node:fs").writeFileSync(${JSON.stringify(cleaned)}, "done"));
        process.send({ refused: "The prepare was stopped. One helper remains." }, () => process.disconnect());
      });
      assert.deepEqual(process.argv.slice(2), ["gateway-move-prepare"]);
      assert.equal(request.step, "prepare-source");
      require("node:http").get("http://127.0.0.1:${address.port}", response => response.resume());
    });
  `);
  const stop = new AbortController();
  context.after(() => stop.abort());
  const at = "2026-12-31T10:00:00.000Z";
  const request = { step: "prepare-source", phase: "pre-open", attempt: 1, number: 1,
    old: "old", destination: "new", runStartedAt: at, recordAt: at } as const;
  const result = runGatewayPrepareChild(cli, request, stop.signal);
  const failed = assert.rejects(result, /The prepare was stopped. One helper remains./u);
  await awaitWithDeadline(Promise.race([reached.promise, result]), "prepare child started");
  stop.abort();
  await awaitWithDeadline(failed, "prepare child exited");
  assert.equal(await readFile(cleaned, "utf8"), "done");

  const replied = Promise.withResolvers<void>();
  server.once("request", () => replied.resolve());
  await writeFile(cli, `
    process.once("message", () => {
      process.once("message", () => process.disconnect());
      process.send({ step: "prepare-source", engineId: "engine", engineFreeBytes: 1, containers: [{
        kind: "codex", name: "codex-lb", volume: "codex-lb-data", id: "a".repeat(64),
        ports: [], imageBytes: 1, volumeBytes: 1, customImageId: "sha256:" + "a".repeat(64),
        architecture: "arm64", createdByCairn: true
      }] }, () => require("node:http").get("http://127.0.0.1:${address.port}", response => response.resume()));
    });
  `);
  const lateStop = new AbortController();
  context.after(() => lateStop.abort());
  const stopped = assert.rejects(runGatewayPrepareChild(cli, request, lateStop.signal), /prepare was stopped/u);
  await awaitWithDeadline(replied.promise, "prepare replied");
  lateStop.abort();
  await awaitWithDeadline(stopped, "late prepare cancel finished");

  await writeFile(cli, 'process.once("message", () => process.disconnect());');
  const earlyStop = new AbortController();
  const early = assert.rejects(runGatewayPrepareChild(cli, request, earlyStop.signal), /prepare was stopped/u);
  earlyStop.abort();
  await awaitWithDeadline(early, "prepare stopped before a reply");

  const hung = new AbortController();
  const deadline = Promise.withResolvers<void>();
  const scheduled = Promise.withResolvers<number>();
  await writeFile(cli, 'process.on("message", () => undefined);');
  const timedOut = assert.rejects(runGatewayPrepareChild(cli, request, hung.signal, {
    now: () => 0, wait: milliseconds => { scheduled.resolve(milliseconds); return deadline.promise; },
  }), /did not stop in time.*helper may remain/u);
  hung.abort();
  try { assert.equal(await awaitWithDeadline(scheduled.promise, "cancel limit scheduled"), GATEWAY_PREPARE_CANCEL_LIMIT_MILLISECONDS); }
  finally { deadline.resolve(); }
  await awaitWithDeadline(timedOut, "hung prepare child killed");
});

void test("gateway transfer uses only stdin for private data and waits for cancellation cleanup", async context => {
  const { Readable } = await import("node:stream");
  const root = await mkdtemp(join(tmpdir(), "gateway-transfer-child-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const cli = join(root, "transfer.cjs"), cleaned = join(root, "cleaned");
  const at = "2026-12-31T10:00:00.000Z";
  const request = { phase: "open", attempt: 1, number: 1, old: "old", destination: "new",
    runStartedAt: at, recordAt: at, receiverKey: "a".repeat(64) } as const;
  const secret = "OWNER_KEY=transfer-fixture-only";
  await writeFile(cli, `
    const assert = require("node:assert/strict");
    process.once("message", request => {
      assert.equal(JSON.stringify(request).includes(${JSON.stringify(secret)}), false);
      assert.deepEqual(process.argv.slice(2), ["gateway-move-prepare"]);
      let bytes = "";
      process.stdin.setEncoding("utf8").on("data", part => { bytes += part; });
      process.stdin.once("end", () => process.send(bytes === ${JSON.stringify(secret)}
        ? { step: "unpack" } : { refused: "The gateway data was cut off.", errorClass: "SyntaxError" }, () => process.disconnect()));
    });
  `);
  const signal = new AbortController().signal;
  await context.test("verified bytes reach the child only on stdin", async () => {
    assert.equal(await runGatewayPrepareChild(cli, { ...request, step: "unpack" }, signal, undefined, { input: Readable.from([secret]) }), undefined);
  });
  await context.test("cut data cannot produce a successful unpack reply", async () => {
    await assert.rejects(runGatewayPrepareChild(cli, { ...request, step: "unpack" }, signal, undefined, { input: Readable.from([secret.slice(0, -1)]) }),
      { message: /data was cut off/u, cause: "SyntaxError" });
  });
  await writeFile(cli, `
    process.once("message", request => {
      process.once("message", action => {
        require("node:assert/strict").equal(action, "cancel");
        process.once("exit", () => require("node:fs").writeFileSync(${JSON.stringify(cleaned)}, request.step));
        process.disconnect();
      });
      process.send("gateway-transfer-progress");
    });
  `);
  for (const step of ["pack", "unpack"] as const) {
    await context.test(`cancelling ${step} waits for child cleanup`, async () => {
      const stop = new AbortController();
      const child = runGatewayPrepareChild(cli, { ...request, step }, stop.signal, undefined,
        { ...(step === "unpack" ? { input: Readable.from([secret]) } : {}), progress: () => stop.abort() });
      await awaitWithDeadline(assert.rejects(child, /transfer was stopped/u), `cancel ${step} child`);
      assert.equal(await readFile(cleaned, "utf8"), step);
    });
  }
  await context.test("cancelling a settled image trial starts its cleanup child", async () => {
    const { gatewayStepParticipant } = await import("../src/move-record-reporter.ts");
    // The file stands for the artifact named in the trial record.
    await writeFile(cli, `process.once("message", request => {
      require("node:assert/strict").equal(process.argv[3], "--cleanup-image-trial");
      require("node:fs").unlinkSync(${JSON.stringify(cleaned)});
      process.send({ step: request.step }, () => process.disconnect());
    });`);
    const environment = { HOME: root, USERPROFILE: root }, finished = Promise.withResolvers<void>();
    let dispatched = false;
    const dispatcher = gatewayStepParticipant(environment, "new", signal, async (request, signal, cleanup) => {
      if (!dispatched) { dispatched = true; return; }
      await runGatewayTransferChild({ cli, request, signal, environment, privateRoot: root, nodeId: "new", ...(cleanup === undefined ? {} : { cleanup }),
        receiverKey: () => assert.fail("Cleanup does not receive the image again.") }).then(() => finished.resolve(), finished.reject);
    }, undefined, () => true);
    const stepCall = { action: "cancel", request: { ...request, step: "try-image", phase: "pre-open", receiverKey: undefined,
      image: { imageId: `sha256:${"b".repeat(64)}`, planDigest: "a".repeat(64), receiverKey: "a".repeat(64) } } } as const;
    await dispatcher.start({ ...stepCall, action: "dispatch" });
    assert.equal((await dispatcher.answer({ question: 1, save: null, stepCall: { ...stepCall, action: "poll" } })).stepResult?.status, "done");
    assert.equal((await dispatcher.answer({ question: 2, save: null, stepCall })).stepResult?.status, "ready");
    await dispatcher.start(stepCall);
    await awaitWithDeadline(finished.promise, "image cleanup child");
    assert.equal(existsSync(cleaned), false);
  });
});

void test("unpack starts its CLI child only after verifying the receipt", async context => {
  const { PassThrough, Readable } = await import("node:stream");
  const { GATEWAY_PACK_ITEM, preOpenImageFor, preOpenImageItem } = await import("@cairn/contract/host-move");
  const { createMoveReceiver, sendMoveItems } = await import("@cairn/host-service/move-transfer");
  const root = await realpath(await mkdtemp(join(tmpdir(), "gateway-receipt-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const cli = join(root, "unpack.cjs"), started = join(root, "started");
  await writeFile(cli, `
    require("node:fs").writeFileSync(${JSON.stringify(started)}, "started");
    process.once("message", request => {
      process.stdin.resume();
      process.stdin.once("end", () => process.send({ step: request.step }, () => process.disconnect()));
    });
  `);
  const environment = { HOME: root };
  const at = "2026-12-31T10:00:00.000Z";
  const entry = { role: "gateways", number: 1, machine: "new", previousMachine: "old", outcome: "open", at, by: "operator", how: "terminal" } as const;
  for (const [title, mode] of [["image trial starts only after bounded receipt", "image"], ["verified receipt starts the unpack child", "verified"], ["damaged receipt starts no unpack child", "damaged"],
    ["missing receiver starts no unpack child", "missing"]] as const) await context.test(title, async () => {
    await rm(started, { force: true });
    const receiver = await createMoveReceiver();
    const record = { ...entry, receiverKey: receiver.fingerprint };
    if (mode !== "image") await saveRecordCopy([record], record, environment);
    const openRequest = { step: "unpack", phase: "open", attempt: 1, number: 1, old: "old", destination: "new",
      runStartedAt: at, recordAt: at, receiverKey: receiver.fingerprint } as const;
    const request = mode === "image" ? { ...openRequest, step: "try-image", phase: "pre-open", receiverKey: undefined,
      image: { imageId: `sha256:${"b".repeat(64)}`, planDigest: "a".repeat(64), receiverKey: receiver.fingerprint } } as const : openRequest;
    const image = preOpenImageFor(request);
    const stop = new AbortController(), sender = new PassThrough(), recipient = new PassThrough();
    const close = () => { sender.end(); recipient.end(); };
    const unpack = runGatewayTransferChild({ cli, request, signal: stop.signal, environment, privateRoot: root, nodeId: "new",
      receiverKey: () => Promise.resolve(mode === "missing" ? undefined : { ...receiver, receive(options, names, directory, use) {
        if (mode === "image") assert.equal(options.maxStagingBytes, 8 * 1024 ** 3);
        return receiver.receive(options, names, directory, use);
      } }),
      dial: () => Promise.resolve({ received: recipient, close, send: bytes => { sender.write(bytes); return Promise.resolve(); } }),
    });
    if (mode === "missing") {
      await assert.rejects(unpack, { code: "MOVE_RECEIVER" });
      assert.equal(existsSync(started), false);
      return;
    }
    const confirm = Promise.withResolvers<void>(), confirming = Promise.withResolvers<void>();
    let frame = 0;
    const sending = sendMoveItems({ record: image ?? record, signal: stop.signal, dial: () => Promise.resolve({
      received: sender, close, async send(bytes) {
        const position = frame++;
        if (mode === "damaged" && position === 1) {
          bytes = Buffer.from(bytes);
          bytes[0] = bytes[0]! ^ 1;
        }
        if (position === 4) { confirming.resolve(); await confirm.promise; }
        recipient.write(bytes);
      },
    }) }, [{ name: image === undefined ? GATEWAY_PACK_ITEM : preOpenImageItem(image), chunks: Readable.from([Buffer.from("packed gateway fixture")]) }]);
    const senderDone = Promise.allSettled([sending]);
    try {
      if (mode === "verified" || mode === "image") {
        await awaitWithDeadline(Promise.race([confirming.promise, unpack]), "send final receipt confirmation");
        assert.equal(existsSync(started), false);
        confirm.resolve();
        await awaitWithDeadline(unpack, "unpack child completion");
        assert.equal(await readFile(started, "utf8"), "started");
        assert.equal((await senderDone)[0]?.status, "fulfilled");
      } else {
        await awaitWithDeadline(assert.rejects(unpack, { code: "MOVE_DAMAGED" }), "damaged receipt refusal");
        assert.equal(existsSync(started), false);
      }
    } finally {
      confirm.resolve();
      stop.abort();
      close();
      await senderDone;
    }
  });
});

void test("connector host hold reads the decision without deleting the pointer", async context => {
  const root = await mkdtemp(join(tmpdir(), "connector-host-hold-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { XDG_STATE_HOME: root }, state = dirname(resolveFleetStatePath(undefined, environment));
  await mkdir(state, { recursive: true });
  const digest = "a".repeat(64), build = "b".repeat(40), journalPath = join(root, "journal.json");
  const pointerPath = join(state, HOST_UPDATE_HOLD_FILE_NAME);
  await writeFile(pointerPath, JSON.stringify({ digest, journalPath, targetSha: build, nodeId: "host" }));
  await writeFile(journalPath, JSON.stringify({ version: 1, run: "host-update", id: digest, startedAt: "2026-12-30T00:00:00.000Z", reason: null, direction: "forward",
    steps: [{ name: "start", state: "waiting", at: null, reason: null }], end: null }));
  const read = () => connectorHostUpdateHeld("host", build, environment, () => {});
  assert.equal(await read(), true);
  await writeFile(hostUpdateDecisionPath(journalPath), JSON.stringify({ word: "open" }));
  assert.equal(await read(), false);
  assert.equal(existsSync(pointerPath), true);
  await writeFile(pointerPath, "{");
  const diagnostics: unknown[] = [];
  assert.equal(await connectorHostUpdateHeld("host", build, environment, error => diagnostics.push(error)), true);
  assert.ok(diagnostics.some(error => String(error).includes("Cannot read the host update pointer")));
  context.mock.method(os, "homedir", () => root);
  syncBuiltinESMExports();
  try { assert.equal(await connectorHostUpdateHeld("host", build, {}, () => {}), false); }
  finally { context.mock.restoreAll(); syncBuiltinESMExports(); }
});
// Windows ends a process signalled with SIGTERM without running its handler, with exit code 1.
const STOPPED_BY_SIGTERM = process.platform === "win32" ? { code: 1, signal: null } : { code: 0, signal: null };

void test("installed entry checks recognize linked launch paths", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-linked-entry-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const target = join(directory, "real");
  const linked = join(directory, "linked");
  await mkdir(target);
  await writeFile(join(target, "main.mjs"), "");
  await writeFile(join(target, "importer.mjs"), "");
  await linkDirectory(target, linked);
  for (const entryPath of [
    "connector/src/bin.ts", "cli/src/setup-plane-check.ts",
    "notify/deploy/standalone-install.mts", "cli/src/bin.ts",
  ]) {
    await context.test(entryPath, async () => {
      const path = join(packageRoot, "..", entryPath);
      const source = ts.createSourceFile(path, await readFile(path, "utf8"), ts.ScriptTarget.Latest, true);
      const declarations = new Map(source.statements.filter(ts.isVariableStatement).flatMap(statement =>
        statement.declarationList.declarations.flatMap(declaration => ts.isIdentifier(declaration.name) && declaration.initializer
          ? [[declaration.name.text, declaration.initializer] as const] : [])));
      const containsModuleUrl = (node: ts.Node): boolean =>
        ts.isPropertyAccessExpression(node) && ts.isMetaProperty(node.expression) && node.name.text === "url"
        || ts.forEachChild(node, containsModuleUrl) === true;
      const guards = source.statements.filter(ts.isIfStatement).map(statement =>
        ts.isIdentifier(statement.expression) ? declarations.get(statement.expression.text) : statement.expression)
        .filter((expression): expression is ts.Expression => expression !== undefined && containsModuleUrl(expression));
      assert.equal(guards.length, 1, entryPath);
      const transformed = ts.transform(guards[0]!, [transformation => {
        const visit = (node: ts.Node): ts.VisitResult<ts.Node> =>
          ts.isPropertyAccessExpression(node) && ts.isMetaProperty(node.expression) && node.name.text === "url"
            ? ts.factory.createIdentifier("moduleUrl") : ts.visitEachChild(node, visit, transformation);
        return expression => ts.visitNode(expression, visit) as ts.Expression;
      }]);
      try {
        const expression = ts.createPrinter().printNode(ts.EmitHint.Expression, transformed.transformed[0]!, source);
        const check = (argument: string | undefined) => Boolean(runInNewContext(expression, {
          process: { argv: [process.execPath, argument] }, moduleUrl: pathToFileURL(join(target, "main.mjs")).href,
          fileURLToPath, resolve, realpathSync,
        }));
        assert.equal(check(join(linked, "main.mjs")), true, entryPath);
        assert.equal(check(join(target, "main.mjs")), true);
        assert.equal(check(join(target, "importer.mjs")), false);
        assert.equal(check(undefined), false);
        assert.throws(() => check(join(directory, "missing.mjs")), { code: "ENOENT" });
      } finally { transformed.dispose(); }
    });
  }
});

type DaemonRequest = Readonly<{
  id: string;
  method: string;
  params: Readonly<Record<string, unknown>>;
}>;

type UnixServerFixture = Readonly<{
  server: UnixServer;
  sockets: Set<Socket>;
}>;

function daemonResponse(
  request: DaemonRequest,
  agents: readonly Readonly<Record<string, unknown>>[],
): Readonly<Record<string, unknown>> | undefined {
  switch (request.method) {
    case "agent.list":
      return { id: request.id, result: { type: "agent_list", agents } };
    case "pane.list":
      return { id: request.id, result: { type: "pane_list", panes: [] } };
    case "events.subscribe":
      return { id: request.id, result: { type: "subscription_started" } };
    case "ping":
      return { id: request.id, result: { type: "pong", protocol: 22 } };
    case "workspace.create":
      return {
        id: request.id,
        result: {
          type: "workspace_created",
          workspace: { workspace_id: "workspace-routing" },
          root_pane: { pane_id: "w-routing:p1", terminal_id: "terminal-routing" },
        },
      };
    default:
      return undefined;
  }
}

function daemonServer(
  requests: DaemonRequest[],
  agents: readonly Readonly<Record<string, unknown>>[] = [],
): UnixServerFixture {
  const sockets = new Set<Socket>();
  const server = createUnixServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    // A Windows pipe whose peer already closed fails a late reply write with EPIPE.
    socket.on("error", () => undefined);
    socket.setEncoding("utf8");
    let responseBuffer = "";
    socket.on("data", (chunk: string) => {
      responseBuffer += chunk;
      let newlineIndex = responseBuffer.indexOf("\n");
      while (newlineIndex >= 0) {
        const line = responseBuffer.slice(0, newlineIndex).trim();
        responseBuffer = responseBuffer.slice(newlineIndex + 1);
        newlineIndex = responseBuffer.indexOf("\n");
        if (line.length === 0) {
          continue;
        }
        const request = JSON.parse(line) as DaemonRequest;
        requests.push(request);
        const response = daemonResponse(request, agents);
        if (response !== undefined) {
          socket.write(`${JSON.stringify(response)}\n`);
        }
      }
    });
  });
  return { server, sockets };
}

function captureServer(chunks: string[]): UnixServerFixture {
  const sockets = new Set<Socket>();
  const server = createUnixServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => chunks.push(chunk));
  });
  return { server, sockets };
}

function rawDataText(rawData: RawData): string {
  if (Array.isArray(rawData)) {
    return Buffer.concat(rawData).toString("utf8");
  }
  if (rawData instanceof ArrayBuffer) {
    return Buffer.from(rawData).toString("utf8");
  }
  return rawData.toString("utf8");
}

async function listenUnixServer(server: UnixServer, socketPath: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
}

async function closeUnixServer(fixture: UnixServerFixture): Promise<void> {
  for (const socket of [...fixture.sockets]) {
    socket.destroy();
  }
  if (!fixture.server.listening) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    fixture.server.close((error) => {
      if (error === undefined) {
        resolve();
        return;
      }
      reject(error);
    });
  });
}

async function listenWebSocketServer(server: WebSocketServer): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.once("listening", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("the connector routing WebSocket server is not listening on a TCP address");
  }
  return address.port;
}

async function closeWebSocketServer(server: WebSocketServer): Promise<void> {
  for (const socket of server.clients) {
    socket.terminate();
  }
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error === undefined) {
        resolve();
        return;
      }
      reject(error);
    });
  });
}

function baseConfigInput(): CairnConfigInput {
  return {
    sidecar: {
      bindHost: "127.0.0.1",
      port: 0,
      helloTimeoutMilliseconds: 2_000,
      allowedOrigins: ["https://127.0.0.1"],
      authToken: null,
    },
    daemon: {
      baseUrl: "http://127.0.0.1:4000",
      stateFeedUrl: "unix:///daemon-socket",
      nodeId: "node-1",
    },
    lease: { ttlMilliseconds: 30_000 },
    attach: {
      maxQueueBytes: 262_144,
      stalledSendTimeoutMilliseconds: 15_000,
      maxFrameRingBytes: 524_288,
      rebaselineTimeoutMilliseconds: 5_000,
    },
    input: {
      daemonCallDeadlineMilliseconds: 2_000,
      maxReplyFrameBytes: 1_048_576,
      deliveryTimeoutMilliseconds: 30_000,
      pollIntervalMilliseconds: 250,
      observationLines: 40,
    },
    spawn: {
      startTimeoutMilliseconds: 60_000,
      readinessTimeoutMilliseconds: 30_000,
      daemonCallTimeoutMilliseconds: 10_000,
    },
    kill: { deadlineMilliseconds: 10_000, daemonCallTimeoutMilliseconds: 5_000 },
    feed: {
      heartbeatSilenceMilliseconds: 15_000,
      heartbeatIntervalMilliseconds: 5_000,
    },
    paths: { sessionRoot: "/sessions", corpusRoot: "/corpus" },
    tunnel: { name: "cairn" },
  };
}

void test("an absent connector section is refused by name, never defaulted", () => {
  const config = configSchema.parse(baseConfigInput());
  assert.throws(
    () => requireConnectorConfig(config),
    (error: unknown) => {
      assert.ok(error instanceof ConnectorStartupError);
      assert.match(error.message, /config key "connector" is absent/u);
      assert.match(error.message, /connector\.uplink/u);
      return true;
    },
  );
});

void test("the connector starts for every agent setup can install and refuses an unknown one by name", () => {
  for (const kinds of ["claude", "codex", "gemini", "claude,codex,gemini"]) {
    assert.deepEqual(installedAgentKinds({ CAIRN_INSTALLED_AGENT_KINDS: kinds }), kinds.split(","));
  }
  assert.equal(installedAgentKinds({}), undefined);
  assert.throws(() => installedAgentKinds({ CAIRN_INSTALLED_AGENT_KINDS: "claude,muse" }),
    new ConnectorStartupError("CAIRN_INSTALLED_AGENT_KINDS can only list claude, codex, gemini"));
});

function restartConfig(supervisor: NonNullable<CairnConfigInput["connector"]>["supervisor"]): Parameters<typeof restartConnector>[0] {
  const input = connectorConfigInput(0, "/credentials/machine.json");
  return configSchema.parse({ ...input, connector: { ...input.connector!, supervisor } });
}

void test("the restart command routes a configured Mac supervisor through launchd", async () => {
  const config = restartConfig({ kind: "launchd", label: "net.example.cairn-connector" });
  const invocations: Array<Readonly<{ executable: string; arguments: readonly string[] }>> = [];

  const outcome = await restartConnector(config, {
    platform: "darwin",
    userId: 501,
    nodeId: "configured-mac-supervisor",
    isSupervisorAvailable: () => Promise.resolve(true),
    runSupervisor: (invocation) => {
      invocations.push(invocation);
      return Promise.resolve();
    },
    readCurrentProcessRecord: replacementOwnerAfterSupervisor(),
    isProcessAlive: () => Promise.resolve(true),
    startConnector: () => assert.fail("the configured Mac supervisor must receive the restart"),
  });

  assert.equal(outcome, "supervisor");
  assert.deepEqual(invocations, [
    {
      executable: "launchctl",
      arguments: ["kickstart", "-k", "gui/501/net.example.cairn-connector"],
    },
  ]);
});

void test("the restart command starts the connector directly when no supervisor is configured", async () => {
  const config = restartConfig(null);
  const invocations: Array<Readonly<{ executable: string; arguments: readonly string[] }>> = [];
  let startCount = 0;

  const outcome = await restartConnector(config, {
    platform: "darwin",
    userId: 501,
    nodeId: "no-supervisor-configured",
    runSupervisor: (invocation) => {
      invocations.push(invocation);
      return Promise.resolve();
    },
    startConnector: () => {
      startCount += 1;
      return Promise.resolve();
    },
  });

  assert.equal(outcome, "foreground");
  assert.equal(startCount, 1);
  assert.deepEqual(invocations, []);
});

void test("the default Windows restart uses its contract scheduled task through PowerShell 5.1", async () => {
  const config = configSchema.parse(connectorConfigInput(0, "/credentials/machine.json"));
  const invocations: Array<Readonly<{ executable: string; arguments: readonly string[] }>> = [];

  const outcome = await restartConnector(config, {
    platform: "win32",
    nodeId: "default-windows-supervisor",
    isSupervisorAvailable: () => Promise.resolve(true),
    runSupervisor: (invocation) => {
      invocations.push(invocation);
      return Promise.resolve();
    },
    readCurrentProcessRecord: replacementOwnerAfterSupervisor(),
    isProcessAlive: () => Promise.resolve(true),
    startConnector: () => {
      assert.fail("the default Windows supervisor must receive the restart");
    },
  });

  assert.equal(outcome, "supervisor");
  const invocation = invocations[0];
  assert.ok(invocation !== undefined);
  assert.equal(invocation.executable, SYSTEM_POWERSHELL);
  assert.deepEqual(invocation.arguments.slice(0, 3), ["-NoProfile", "-NonInteractive", "-Command"]);
  const restartScript = invocation.arguments[3];
  assert.ok(restartScript !== undefined);
  assert.match(restartScript, /Get-ScheduledTask -TaskName 'cairn-connector' -ErrorAction Stop/u);
  assert.match(restartScript, /Start-ScheduledTask -InputObject \$task -ErrorAction Stop/u);
});

async function cleanupRestartTask<TResult>(registration: Promise<unknown> | undefined, cleanup: () => Promise<TResult>): Promise<TResult> {
  // Readiness can abort before the scheduler creates the task.
  await Promise.allSettled([registration]);
  return cleanup();
}

void test("an aborted readiness wait still removes a task registered during cleanup", async () => {
  const pending = Promise.withResolvers<void>();
  const registeredTasks = new Set<string>();
  const registration = pending.promise.then(() => registeredTasks.add("restart-fixture"));
  const readiness = new AbortController();
  const result = once(new EventTarget(), "waiting", { signal: readiness.signal }).finally(() => {
    pending.resolve();
    return cleanupRestartTask(registration, () => Promise.resolve(registeredTasks.delete("restart-fixture")));
  });
  readiness.abort();
  await assert.rejects(result, { name: "AbortError" });
  assert.equal(registeredTasks.size, 0, "cleanup left the scheduled task registered");
});

void test("a Windows restart ends the previous connector before its replacement takes the node lock", {
  skip: process.platform !== "win32",
  timeout: CONNECTOR_TEST_HANG_CEILING_MILLISECONDS,
}, async (context) => withSharedPowerShell(async () => {
  const probe = await runScript(undefined, "session-probe", "Emit @{ session = (Get-Process -Id $PID).SessionId }"); if ("answer" in probe && probe.answer.session === 0) return context.skip("session 0 (the cairn-ci runner service) has no desktop session, so the fixture's InteractiveToken task never starts");
  const directory = await mkdtemp(join(tmpdir(), "cairn-restart-job-"));
  // A real connector task's name ending, which gives it the same task priority.
  const taskName = parseWindowsTaskName(`${basename(directory).toLowerCase()}.connector`);
  if (typeof taskName !== "string") throw new Error(taskName.message);
  const target = { kind: "windows-task", taskName } as const;
  const manager = createWindowsTaskServiceManager({ launcherDirectory: join(directory, "launchers") });
  const asset = await windowsTaskHostAsset();
  const hostPath = windowsTaskHostPath(asset.metadata.sha256, join(directory, "launchers"));
  let registration: Promise<void> | undefined;
  try {
    const stateRoot = join(directory, "state");
    const input = connectorConfigInput(0, join(directory, "machine.json"), 22, directory, stateRoot);
    const config = { ...input, daemon: { ...input.daemon, stateFeedUrl: socketFixtureAddress("win32").socketUrl },
      fleet: { dispatchRosterPath: join(directory, "roster.json") },
      connector: { ...input.connector!, supervisor: target,
        daemon: { ...input.connector!.daemon, clientSocketUrl: socketFixtureAddress("win32").socketUrl } } };
    const ownerPath = `${nodeLockPath(stateRoot, taskName)}.connector-owner.json`;
    const pipeName = `${taskName}-ready`;
    const pipePath = `//./pipe/${pipeName}`;
    const sockets = new Set<Socket>();
    const reported = { waiting: 0, ready: 0 };
    const readiness = createUnixServer((socket) => {
      let message = ""; sockets.add(socket); socket.once("close", () => sockets.delete(socket)); socket.on("error", () => undefined);
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => {
        message += chunk;
        if (message !== "ready\n" && message !== "waiting\n") return;
        reported[message === "ready\n" ? "ready" : "waiting"] += 1;
        readiness.emit(message.trimEnd(), socket);
      });
    });
    context.after(() => closeUnixServer({ server: readiness, sockets }));
    await listenUnixServer(readiness, pipePath);
    const spec = { target, program: process.execPath,
      arguments: [RESTART_PROCESS_PROBE, stateRoot, taskName, pipePath], workingDirectory: directory,
      environment: { HOME: directory },
      agentCommands: [], run: { kind: "always" } as const, logPath: join(directory, "connector.log") };
    const rendered = await manager.render(spec);
    if (rendered.status !== "rendered") throw new Error(rendered.message);
    const launcher = rendered.definitions.find(definition => definition.path.endsWith(".ps1"));
    assert.ok(launcher);
    await mkdir(dirname(launcher.path), { recursive: true });
    const previousLauncherPath = join(directory, "previous.ps1");
    await writeFile(previousLauncherPath, "\uFEFF" + launcher.text);
    const ready = once(readiness, "ready", { signal: context.signal });
    const previousLauncher = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", previousLauncherPath], { stdio: "ignore", windowsHide: true });
    const previousClosed = once(previousLauncher, "close");
    context.after(() => { if (previousLauncher.exitCode === null) previousLauncher.kill(); });
    const [previousProbe] = await ready as [Socket];
    const previous = JSON.parse(await readFile(ownerPath, "utf8")) as { pid: number; ownerId: string };
    await writeFile(launcher.path, "\uFEFF" + launcher.text.replace("  $cairnJob =", `  $notice = New-Object IO.Pipes.NamedPipeClientStream('.', ${quote(pipeName)}, [IO.Pipes.PipeDirection]::Out)
    $notice.Connect(); $bytes = [Text.Encoding]::ASCII.GetBytes('waiting' + [char]10); $notice.Write($bytes, 0, $bytes.Length)
    $cairnJob =`));
    await writeFile(hostPath, asset.bytes);
    const xml = windowsTaskXml(taskName, launcher.path, spec.run, undefined, hostPath);
    const waiting = once(readiness, "waiting", { signal: context.signal }) as Promise<[Socket]>;
    registration = runScript(undefined, "register-waiting-fixture", `$xml = ${quote(xml)}.Replace('{{SID}}', [Security.Principal.WindowsIdentity]::GetCurrent().User.Value)
Register-ScheduledTask -TaskName ${quote(taskName)} -Xml $xml | Out-Null
Start-ScheduledTask -TaskName ${quote(taskName)}
Emit @{ status = 'registered' }`).then((result) => assert.ok(!("failure" in result), JSON.stringify(result)));
    const [[waitingLauncher]] = await Promise.all([waiting, registration]);
    assert.ok(!previousProbe.destroyed && !waitingLauncher.destroyed, "both original processes must be connected before restart");
    const before = { ...reported };
    // Tells "nothing started" from "started but recorded no owner", which the restart's own message cannot.
    const explain = async (error: Error): Promise<never> => {
      const task = await runScript(undefined, "restart-failure-facts", `$task = Get-ScheduledTask -TaskName ${quote(taskName)}; $info = $task | Get-ScheduledTaskInfo
Emit @{ state = [string]$task.State; lastRun = $info.LastRunTime.ToString('o'); result = $info.LastTaskResult }`);
      const log = await readFile(join(directory, "connector.log"), "utf8").catch((failure: Error) => `unreadable: ${failure.message}`);
      throw new Error(`${error.message}; after the restart began: ${reported.waiting - before.waiting} launchers and ${reported.ready - before.ready} probes reported; `
        + `task ${JSON.stringify("answer" in task ? task.answer : task)}; connector.log: ${log.slice(-2000)}`, { cause: error });
    };
    assert.equal(await restartConnector(configSchema.parse(config), {
      platform: "win32", nodeId: taskName, isSupervisorAvailable: () => Promise.resolve(true),
      isProcessAlive: (owner) => { try { process.kill(owner.pid, 0); return Promise.resolve(true); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return Promise.resolve(false); throw error; } }, startConnector: () => { assert.fail("the installed task must restart"); },
    }).catch(explain), "supervisor");
    const replacement = JSON.parse(await readFile(ownerPath, "utf8")) as { pid: number; ownerId: string };
    assert.notEqual(replacement.pid, previous.pid);
    assert.notEqual(replacement.ownerId, previous.ownerId);
    // The original connections identify their processes even if Windows reuses a PID.
    await Promise.all([previousClosed, ...[previousProbe, waitingLauncher]
      .filter((socket) => !socket.closed)
      .map((socket) => once(socket, "close", { signal: context.signal }))]);
  } finally {
    const cleanup = await cleanupRestartTask(registration, () => runScript(undefined, "cleanup-restart-fixture", `try {
$ownedProcesses = @(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.Contains(${quote(directory)}) } | ForEach-Object { try { [Diagnostics.Process]::GetProcessById($_.ProcessId) } catch [ArgumentException] {} }); foreach ($ownedProcess in $ownedProcesses) { $null = $ownedProcess.Handle }
${stopTaskJobLines(taskName, `$task = Find-Task ${quote(taskName)}
if ($null -ne $task -and ([string]$task.State) -eq 'Running') { Stop-ScheduledTask -TaskPath '\\' -TaskName ${quote(taskName)} -ErrorAction Stop }`)}
if ($null -ne $task) { Unregister-ScheduledTask -TaskPath '\\' -TaskName ${quote(taskName)} -Confirm:$false -ErrorAction Stop }
foreach ($ownedProcess in $ownedProcesses) { try { $ownedProcess.WaitForExit() } finally { $ownedProcess.Dispose() } }
Emit @{ status = 'cleaned' }
} catch { Emit @{ status = 'failed'; step = $step; message = $_.Exception.Message }; exit 1 }`));
    await rm(directory, { recursive: true, force: true });
    context.after(() => { assert.ok(!("failure" in cleanup), JSON.stringify(cleanup)); });
  }
}, { report: (report) => context.diagnostic(`PowerShell helper: ${JSON.stringify(report)}`) }));

function systemdSupervisedConfig(): Parameters<typeof restartConnector>[0] {
  return restartConfig({ kind: "systemd-user", unitName: "cairn.connector" });
}

type UnitReading = Readonly<{ activeState: string; mainPid: number; invocationId: string }>;

/** The unit's state before the restart, then after it; the last reading repeats once the list runs out. */
function unitReadings(...readings: UnitReading[]): () => Promise<UnitReading> {
  let index = 0;
  return () => Promise.resolve(readings[Math.min(index++, readings.length - 1)]!);
}

function steppedRestartClock(startAt = 0): { clock: { now: () => number; sleep: (milliseconds: number) => Promise<void> }; elapsed: () => number } {
  let instant = startAt;
  return {
    clock: { now: () => instant, sleep: (milliseconds: number) => { instant += milliseconds; return Promise.resolve(); } },
    elapsed: () => instant - startAt,
  };
}

function steppedToolClock() {
  const timers = new Set<() => void>();
  return {
    schedule(callback: () => void, milliseconds: number) {
      assert.equal(milliseconds, 15_000);
      timers.add(callback);
      return () => { timers.delete(callback); };
    },
    expire() { for (const callback of [...timers]) callback(); },
    pending() { return timers.size; },
  };
}

function healthySystemdRestartOptions(): Parameters<typeof restartConnector>[1] {
  return {
    platform: "linux", userId: 1000, nodeId: "linux-deadline-member",
    isSupervisorAvailable: () => Promise.resolve(true),
    runSupervisor: () => Promise.resolve(),
    readSystemdUnit: unitReadings(
      { activeState: "active", mainPid: 4100, invocationId: "before" },
      { activeState: "active", mainPid: 4200, invocationId: "after" },
    ),
    readCurrentProcessRecord: () => Promise.resolve({ pid: 4200, entrypoint: "/release/connector.js", ownerId: "new-owner", cwd: "/" }),
    isProcessAlive: () => Promise.resolve(true),
    clock: steppedRestartClock().clock,
    startConnector: () => assert.fail("a failed systemctl call must refuse restart"),
  };
}

for (const stage of ["availability", "restart", "replacement"] as const) void test(
  `a never-answering systemctl ${stage} call refuses at the stepped tool deadline`,
  { timeout: CONNECTOR_TEST_HANG_CEILING_MILLISECONDS },
  async () => {
    const toolClock = steppedToolClock();
    let announce: () => void = () => undefined;
    const called = new Promise<void>((resolveCalled) => { announce = resolveCalled; });
    const hang = <Value,>(): Promise<Value> => { announce(); return new Promise<Value>(() => undefined); };
    const options = healthySystemdRestartOptions();
    let reads = 0;
    const restarting = restartConnector(systemdSupervisedConfig(), {
      ...options,
      toolClock,
      ...(stage === "availability" ? { isSupervisorAvailable: () => hang<boolean>() } : {}),
      ...(stage === "restart" ? { runSupervisor: () => hang<void>() } : {}),
      ...(stage === "replacement" ? { readSystemdUnit: () => reads++ === 0
        ? Promise.resolve({ activeState: "active", mainPid: 4100, invocationId: "before" })
        : hang<UnitReading>() } : {}),
    });
    const refused = assert.rejects(restarting, { message: `systemctl ${stage === "restart" ? "restart" : "show"} timed out` });
    await called;
    toolClock.expire();
    await refused;
    assert.equal(toolClock.pending(), 0);
  },
);

void test("the real systemctl runner kills a never-answering child and its descendant at the stepped deadline", {
  skip: process.platform === "win32",
  timeout: CONNECTOR_TEST_HANG_CEILING_MILLISECONDS,
}, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-restart-systemctl-deadline-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const readyPath = join(directory, "ready.json");
  const program = [
    `#!${process.execPath}`,
    'const { spawn } = require("node:child_process");',
    'const { writeFileSync, renameSync } = require("node:fs");',
    'const descendant = spawn(process.execPath, ["-e", "process.send(process.pid); setInterval(() => {}, 60000)"], { stdio: ["ignore", "inherit", "inherit", "ipc"] });',
    `descendant.once("message", (grandchild) => { writeFileSync(${JSON.stringify(readyPath + ".tmp")}, JSON.stringify({ parent: process.pid, grandchild })); renameSync(${JSON.stringify(readyPath + ".tmp")}, ${JSON.stringify(readyPath)}); });`,
  ].join("\n");
  await writeFile(join(directory, "systemctl"), program, { mode: 0o700 });
  const toolClock = steppedToolClock();
  const previousPath = process.env.PATH;
  process.env.PATH = `${directory}:${previousPath ?? ""}`;
  context.after(() => { if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath; });
  const restarting = restartConnector(systemdSupervisedConfig(), {
    platform: "linux", userId: 1000, nodeId: "linux-real-deadline-member", toolClock,
    startConnector: () => assert.fail("a stalled systemctl must refuse restart"),
  });
  const refused = assert.rejects(restarting, { message: "systemctl show timed out" });
  context.after(() => toolClock.expire());
  while (!existsSync(readyPath)) {
    context.signal.throwIfAborted();
    await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));
  }
  if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
  const processes = JSON.parse(await readFile(readyPath, "utf8")) as { parent: number; grandchild: number };
  const alive = (identity: number): boolean => {
    try { process.kill(identity, 0); return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; throw error; }
  };
  assert.ok(alive(processes.parent));
  assert.ok(alive(processes.grandchild));
  context.after(() => { for (const identity of [processes.parent, processes.grandchild]) if (alive(identity)) process.kill(identity, "SIGKILL"); });
  toolClock.expire();
  await refused;
  while (alive(processes.parent) || alive(processes.grandchild)) await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));
  assert.equal(toolClock.pending(), 0);
  context.diagnostic(JSON.stringify({ tool: "systemctl", ...processes, parentAlive: alive(processes.parent), grandchildAlive: alive(processes.grandchild) }));
});

void test("a systemd user supervisor restarts its unit through systemctl --user and accepts the new activation's connector", async () => {
  const invocations: Array<Readonly<{ executable: string; arguments: readonly string[] }>> = [];
  const availabilityChecks: Array<Readonly<{ executable: string; arguments: readonly string[] }>> = [];
  const unitReads: string[] = [];
  const before = { activeState: "active", mainPid: 4100, invocationId: "a1" };
  const after = { activeState: "active", mainPid: 4200, invocationId: "b2" };
  const readings = unitReadings(before, after);

  const outcome = await restartConnector(systemdSupervisedConfig(), {
    platform: "linux",
    userId: 1000,
    nodeId: "linux-member",
    isSupervisorAvailable: (invocation) => {
      availabilityChecks.push(invocation);
      return Promise.resolve(true);
    },
    runSupervisor: (invocation) => {
      invocations.push(invocation);
      return Promise.resolve();
    },
    readSystemdUnit: (unit) => {
      unitReads.push(unit);
      return readings();
    },
    readCurrentProcessRecord: () => Promise.resolve({ pid: 4200, entrypoint: "/release/connector.js", ownerId: "new-owner", cwd: "/" }),
    isProcessAlive: () => Promise.resolve(true),
    clock: steppedRestartClock().clock,
    startConnector: () => {
      assert.fail("a configured systemd supervisor must receive the restart");
    },
  });

  assert.equal(outcome, "supervisor");
  const expected = { executable: "systemctl", arguments: ["--user", "restart", "--", "cairn.connector.service"] };
  assert.deepEqual(invocations, [expected]);
  assert.deepEqual(availabilityChecks, [expected]);
  assert.deepEqual(unitReads, ["cairn.connector.service", "cairn.connector.service"]);
});

// ps reports start times to the whole second, so a stopped connector restarted within one second must not read as stale.
void test("a stopped systemd connector restarted within the same second as the request is accepted", async () => {
  const { clock } = steppedRestartClock(Date.parse("2026-10-10T14:00:00.500Z"));
  const outcome = await restartConnector(systemdSupervisedConfig(), {
    platform: "linux",
    userId: 1000,
    nodeId: "linux-member-stopped",
    isSupervisorAvailable: () => Promise.resolve(true),
    runSupervisor: () => Promise.resolve(),
    readSystemdUnit: unitReadings(
      { activeState: "inactive", mainPid: 0, invocationId: "" },
      { activeState: "active", mainPid: 4300, invocationId: "c3" },
    ),
    readCurrentProcessRecord: (() => {
      let reads = 0;
      // Stopped before the restart, so the first read finds no owner record.
      return () => Promise.resolve(reads++ === 0 ? undefined : {
        pid: 4300, entrypoint: "/release/connector.js", ownerId: "fresh-owner", cwd: "/", startTime: "Sat Oct 10 14:00:00 2026",
      });
    })(),
    isProcessAlive: () => Promise.resolve(true),
    clock,
    startConnector: () => assert.fail("the systemd supervisor must receive the restart"),
  });

  assert.equal(outcome, "supervisor");
});

for (const [label, afterRestart, owner, lastSeen] of [
  ["the unit keeps its previous activation", { activeState: "active", mainPid: 4100, invocationId: "a1" }, { pid: 4100, ownerId: "old-owner" }, /cairn\.connector\.service still runs its previous activation \(pid 4100\)/u],
  ["the unit stays inactive", { activeState: "inactive", mainPid: 0, invocationId: "" }, undefined, /cairn\.connector\.service is inactive with no main process/u],
  ["the new main process never records itself as the connector", { activeState: "active", mainPid: 4200, invocationId: "b2" }, { pid: 4100, ownerId: "old-owner" }, /main process 4200 has not recorded itself as the connector owner/u],
] as const) void test(`an exit-zero systemctl restart fails when ${label}`, async () => {
  const { clock, elapsed } = steppedRestartClock();
  const baseConfig = systemdSupervisedConfig();
  const config = Object.assign(baseConfig, {
    connector: Object.assign(baseConfig.connector!, { restartTimeoutMilliseconds: 1_000 }),
  }) as Parameters<typeof restartConnector>[0];

  await assert.rejects(
    restartConnector(config, {
      platform: "linux",
      userId: 1000,
      nodeId: "linux-member-nothing-restarted",
      isSupervisorAvailable: () => Promise.resolve(true),
      runSupervisor: () => Promise.resolve(),
      readSystemdUnit: unitReadings({ activeState: "active", mainPid: 4100, invocationId: "a1" }, afterRestart),
      readCurrentProcessRecord: () => Promise.resolve(owner === undefined ? undefined : { ...owner, entrypoint: "/release/connector.js", cwd: "/" }),
      readChildProcesses: () => Promise.resolve([]),
      isProcessAlive: () => Promise.resolve(true),
      clock,
      startConnector: () => assert.fail("a failed systemd restart must not start a connector directly"),
    }),
    (error: unknown) => error instanceof Error
      && /systemctl restarted cairn\.connector\.service but no live replacement connector appeared within 1000 ms; last seen: /u.test(error.message)
      && lastSeen.test(error.message),
  );
  assert.ok(elapsed() >= 1_000);
});

// The unit starts the log runner, so MainPID is the runner and the connector is its only child.
void test("a systemd unit run through the log runner accepts the runner's only child as the replacement connector", async () => {
  const childReads: number[] = [];
  const outcome = await restartConnector(systemdSupervisedConfig(), {
    ...healthySystemdRestartOptions(),
    readCurrentProcessRecord: () => Promise.resolve({ pid: 4201, entrypoint: "/release/connector.js", ownerId: "new-owner", cwd: "/" }),
    readChildProcesses: (pid) => { childReads.push(pid); return Promise.resolve([4201]); },
  });
  assert.equal(outcome, "supervisor");
  assert.deepEqual(childReads, [4200]);
});

for (const [label, children, lastSeen] of [
  ["the runner has no child yet", () => Promise.resolve([]), /main process 4200 has not recorded itself as the connector owner, and its children are \[\]/u],
  ["the runner has two children", () => Promise.resolve([4201, 4202]), /main process 4200 has not recorded itself as the connector owner, and its children are \[4201, 4202\]/u],
  ["the runner's only child is another process", () => Promise.resolve([4202]), /main process 4200 has not recorded itself as the connector owner, and its children are \[4202\]/u],
  ["the runner's children are unreadable", () => Promise.reject(new Error("no /proc")), /the children of main process 4200 are unreadable: no \/proc/u],
] as const) void test(`a systemd unit run through the log runner refuses the owner when ${label}`, async () => {
  const { clock, elapsed } = steppedRestartClock();
  const baseConfig = systemdSupervisedConfig();
  const config = Object.assign(baseConfig, {
    connector: Object.assign(baseConfig.connector!, { restartTimeoutMilliseconds: 1_000 }),
  }) as Parameters<typeof restartConnector>[0];
  await assert.rejects(
    restartConnector(config, {
      ...healthySystemdRestartOptions(),
      readCurrentProcessRecord: () => Promise.resolve({ pid: 4201, entrypoint: "/release/connector.js", ownerId: "new-owner", cwd: "/" }),
      readChildProcesses: children,
      clock,
    }),
    (error: unknown) => error instanceof Error
      && /systemctl restarted cairn\.connector\.service but no live replacement connector appeared within 1000 ms; last seen: /u.test(error.message)
      && lastSeen.test(error.message),
  );
  assert.ok(elapsed() >= 1_000);
});

void test("a missing systemd user unit fails the restart and starts nothing", async () => {
  let ranSupervisor = false;
  let startedDirectly = false;

  await assert.rejects(
    restartConnector(systemdSupervisedConfig(), {
      platform: "linux",
      userId: 1000,
      nodeId: "linux-member-no-unit",
      isSupervisorAvailable: () => Promise.resolve(false),
      runSupervisor: () => {
        ranSupervisor = true;
        return Promise.resolve();
      },
      startConnector: () => {
        startedDirectly = true;
        return Promise.resolve();
      },
    }),
    /systemd user unit cairn\.connector\.service is not loaded; nothing was restarted/u,
  );
  assert.equal(ranSupervisor, false);
  assert.equal(startedDirectly, false);
});

void test("an exit-zero supervisor without a replacement fails restart", async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), "cairn-connector-restart-supervisor-"));
  const nodeId = "supervisor-no-replacement";
  const baseConfig = configSchema.parse(connectorConfigInput(0, "/credentials/machine.json"));
  const config = Object.assign(baseConfig, {
    connector: Object.assign(baseConfig.connector!, {
      paths: { ...baseConfig.connector?.paths, stateRoot },
      restartTimeoutMilliseconds: 1,
    }),
  }) as Parameters<typeof restartConnector>[0];
  const ownerPath = `${nodeLockPath(stateRoot, nodeId)}.connector-owner.json`;
  let elapsedMilliseconds = 0;
  await writeFile(ownerPath, `${JSON.stringify({
    pid: process.pid,
    entrypoint: resolve(RESTART_PROCESS_PROBE),
    ownerId: "old-owner",
    startTime: "old-start-time",
    commandLine: `${process.execPath} ${RESTART_PROCESS_PROBE}`,
  })}\n`);

  try {
    const restartOptions = Object.assign({
      platform: "darwin" as const,
      userId: 501,
      nodeId,
      isSupervisorAvailable: () => Promise.resolve(true),
      runSupervisor: () => Promise.resolve(),
      clock: {
        now: () => elapsedMilliseconds,
        sleep: (milliseconds: number) => {
          elapsedMilliseconds += milliseconds;
          return Promise.resolve();
        },
      },
      startConnector: () => Promise.resolve(),
    }) as Parameters<typeof restartConnector>[1];
    await assert.rejects(
      restartConnector(config, restartOptions),
      /did not produce a live replacement connector within 1 ms; last seen: the old owner remains \(pid \d+, owner old-owner\)/u,
    );
  } finally {
    await rm(stateRoot, { force: true, recursive: true });
  }
});

void test("a live owner recorded before restart is not accepted without a previous owner", async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), "cairn-connector-restart-stale-owner-"));
  const nodeId = "stale-owner-without-previous-record";
  const baseConfig = configSchema.parse(connectorConfigInput(0, "/credentials/machine.json"));
  const config = Object.assign(baseConfig, {
    connector: Object.assign(baseConfig.connector!, {
      paths: { ...baseConfig.connector?.paths, stateRoot },
      restartTimeoutMilliseconds: 1,
    }),
  }) as Parameters<typeof restartConnector>[0];
  let ownerReadCount = 0;
  let elapsedMilliseconds = 0;
  const staleOwner = {
    pid: process.pid,
    entrypoint: resolve(RESTART_PROCESS_PROBE),
    ownerId: "stale-owner",
    cwd: process.cwd(),
    startTime: new Date(Date.now() - 60_000).toISOString(),
  };

  try {
    await assert.rejects(
      restartConnector(config, {
        platform: "darwin",
        userId: 501,
        nodeId,
        isSupervisorAvailable: () => Promise.resolve(true),
        runSupervisor: () => Promise.resolve(),
        readCurrentProcessRecord: () => {
          ownerReadCount += 1;
          return Promise.resolve(ownerReadCount === 1 ? undefined : staleOwner);
        },
        isProcessAlive: () => Promise.resolve(true),
        clock: {
          now: () => elapsedMilliseconds,
          sleep: (milliseconds: number) => {
            elapsedMilliseconds += milliseconds;
            return Promise.resolve();
          },
        },
        startConnector: () => Promise.resolve(),
      }),
      /started before the restart began/u,
    );
  } finally {
    await rm(stateRoot, { force: true, recursive: true });
  }
});

void test("an omitted supervisor falls back when its inferred launchd job is absent", async () => {
  const config = configSchema.parse(connectorConfigInput(0, "/credentials/machine.json"));
  let startCount = 0;
  let supervisorCount = 0;
  const restartOptions = Object.assign({
    platform: "darwin" as const,
    userId: 501,
    nodeId: "inferred-supervisor-absent",
    isSupervisorAvailable: () => Promise.resolve(false),
    listLaunchdLabels: () => Promise.resolve(["com.apple.progressd", "cairn.connector", "example.cairn-connector"]),
    runSupervisor: () => {
      supervisorCount += 1;
      return Promise.resolve();
    },
    startConnector: () => {
      startCount += 1;
      return Promise.resolve();
    },
  }) as Parameters<typeof restartConnector>[1];

  const outcome = await restartConnector(config, restartOptions);

  assert.equal(outcome, "foreground");
  assert.equal(startCount, 1);
  assert.equal(supervisorCount, 0);
});

// CAI-2830: before CAI-2830 the Mac connector job was `<reverse domain>.cairn-connector`.
/** A program, entrypoint and config home on disk, as an installed connector job names them. */
async function connectorLaunchFixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-connector-older-job-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const program = join(root, "node");
  const entrypoint = join(root, "bin.js");
  const otherEntrypoint = join(root, "other-bin.js");
  for (const path of [program, entrypoint, otherEntrypoint]) await writeFile(path, "");
  const environment = { HOME: root, XDG_CONFIG_HOME: join(root, ".config") };
  const own = { program, entrypoint, configPath: resolveConfigFilePath(environment) };
  return { own, otherEntrypoint, reading: { programArguments: [program, entrypoint], environment } };
}

function olderJobRestart(config: ReturnType<typeof configSchema.parse>, overrides: Partial<Parameters<typeof restartConnector>[1]>) {
  const invocations: ConnectorRestartInvocation[] = [];
  const checked: ConnectorRestartInvocation[] = [];
  const outcome = restartConnector(config, {
    platform: "darwin",
    userId: 501,
    nodeId: "older-mac-supervisor",
    isSupervisorAvailable: (invocation) => {
      checked.push(invocation);
      return Promise.resolve(false);
    },
    listLaunchdLabels: () => Promise.resolve(["com.apple.progressd", "net.example.cairn-connector"]),
    runSupervisor: (invocation) => {
      invocations.push(invocation);
      return Promise.resolve();
    },
    readCurrentProcessRecord: replacementOwnerAfterSupervisor(),
    isProcessAlive: () => Promise.resolve(true),
    startConnector: () => assert.fail("a loaded older connector job must never get a second connector beside it"),
    ...overrides,
  });
  return { outcome, invocations, checked };
}

void test("an omitted supervisor restarts a loaded older Mac connector job that runs this install's connector", async (t) => {
  const config = configSchema.parse(connectorConfigInput(0, "/credentials/machine.json"));
  const launch = await connectorLaunchFixture(t);
  const run = olderJobRestart(config, { ownLaunch: launch.own, readLaunchdJob: () => Promise.resolve(launch.reading) });
  assert.equal(await run.outcome, "supervisor");
  assert.deepEqual(run.checked.map((invocation) => invocation.arguments), [["kickstart", "-k", "gui/501/cairn.connector"]]);
  assert.deepEqual(run.invocations, [{ executable: "launchctl", arguments: ["kickstart", "-k", "gui/501/net.example.cairn-connector"] }]);
});

for (const [name, change] of [
  ["another entrypoint", (launch: Awaited<ReturnType<typeof connectorLaunchFixture>>) => ({ ...launch.reading, programArguments: [launch.own.program, launch.otherEntrypoint] })],
  ["another config home", (launch: Awaited<ReturnType<typeof connectorLaunchFixture>>) => ({ ...launch.reading, environment: { ...launch.reading.environment, XDG_CONFIG_HOME: "/elsewhere/.config" } })],
  ["an extra argument", (launch: Awaited<ReturnType<typeof connectorLaunchFixture>>) => ({ ...launch.reading, programArguments: [...launch.reading.programArguments, "--other"] })],
  ["a missing program", (launch: Awaited<ReturnType<typeof connectorLaunchFixture>>) => ({ ...launch.reading, programArguments: ["/missing/node", launch.own.entrypoint] })],
  ["a Program override", (launch: Awaited<ReturnType<typeof connectorLaunchFixture>>) => ({ ...launch.reading, program: "/bin/cat" })],
] as const) void test(`an older Mac connector job with ${name} is refused and nothing is restarted`, async (t) => {
  const config = configSchema.parse(connectorConfigInput(0, "/credentials/machine.json"));
  const launch = await connectorLaunchFixture(t);
  const run = olderJobRestart(config, { ownLaunch: launch.own, readLaunchdJob: () => Promise.resolve(change(launch)) });
  await assert.rejects(run.outcome, /net\.example\.cairn-connector is loaded but does not run this install's connector; set connector\.supervisor/u);
  assert.deepEqual(run.invocations, []);
});

void test("a configured Mac supervisor that is absent never looks for an older connector job", async () => {
  const config = configSchema.parse({
    ...connectorConfigInput(0, "/credentials/machine.json"),
    connector: { ...connectorConfigInput(0, "/credentials/machine.json").connector, supervisor: { kind: "launchd", label: "cairn.connector" } },
  });
  let started = 0;
  const outcome = await restartConnector(config, {
    platform: "darwin",
    userId: 501,
    nodeId: "configured-mac-supervisor-absent",
    isSupervisorAvailable: () => Promise.resolve(false),
    listLaunchdLabels: () => assert.fail("a configured supervisor is used as written"),
    runSupervisor: () => assert.fail("an absent configured supervisor receives no restart"),
    startConnector: () => { started += 1; return Promise.resolve(); },
  });
  assert.equal(outcome, "foreground");
  assert.equal(started, 1);
});

void test("a supervisor lookup error does not fall back to a second connector", async () => {
  const config = configSchema.parse(connectorConfigInput(0, "/credentials/machine.json"));
  let startCount = 0;
  const restartOptions = Object.assign({
    platform: "darwin" as const,
    userId: 501,
    nodeId: "supervisor-lookup-error",
    isSupervisorAvailable: () => Promise.reject(new Error("launchctl permission denied")),
    runSupervisor: () => Promise.resolve(),
    startConnector: () => {
      startCount += 1;
      return Promise.resolve();
    },
  }) as Parameters<typeof restartConnector>[1];

  await assert.rejects(restartConnector(config, restartOptions), /launchctl permission denied/u);
  assert.equal(startCount, 0);
});

void test("the no-supervisor path stops the recorded process before starting its replacement", async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), "cairn-connector-restart-owner-"));
  const nodeId = "restart-owner-node";
  const child = spawn(process.execPath, [RESTART_PROCESS_PROBE, stateRoot, nodeId], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  let outputBuffer = "";
  let errorBuffer = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    outputBuffer += chunk;
  });
  child.stderr.on("data", (chunk: string) => {
    errorBuffer += chunk;
  });
  const childClosed = new Promise<Readonly<{ code: number | null; signal: NodeJS.Signals | null }>>(
    (resolveClosed, rejectClosed) => {
      child.once("error", rejectClosed);
      child.once("close", (code, signal) => resolveClosed({ code, signal }));
    },
  );

  let releaseReplacementLock: (() => Promise<void>) | undefined;
  try {
    await waitForOutput(child, () => outputBuffer.includes("ready\n"), () => errorBuffer);
    const acquiredReplacementLock = await stopUnsupervisedConnector({
      stateRoot,
      nodeId,
      entrypoint: RESTART_PROCESS_PROBE,
      platform: process.platform,
      onCompromised: (error) => assert.fail(error.message),
      waitForExit: async () => {
        await childClosed;
      },
    });
    assert.deepEqual(await childClosed, STOPPED_BY_SIGTERM);
    if (process.platform !== "win32") assert.match(outputBuffer, /stopped\n/u);
    const replacementLock = await recordConnectorProcess(
      acquiredReplacementLock,
      fileURLToPath(import.meta.url),
    );
    releaseReplacementLock = replacementLock.release;
    await assert.rejects(
      acquireNodeLock({
        stateRoot,
        nodeId,
        onCompromised: (error) => assert.fail(error.message),
      }),
      /another cairn connector already holds the single-writer lock/u,
    );
    const ownerPath = `${replacementLock.path}.connector-owner.json`;
    const ownerRecord = JSON.parse(await readFile(ownerPath, "utf8")) as Readonly<{
      pid: number;
      entrypoint: string;
      ownerId: string;
    }>;
    assert.equal(ownerRecord.pid, process.pid);
    assert.equal(ownerRecord.entrypoint, resolve(fileURLToPath(import.meta.url)));
    assert.match(ownerRecord.ownerId, /^[0-9a-f-]{36}$/u);
    await replacementLock.release();
    releaseReplacementLock = undefined;
    await assert.rejects(stat(ownerPath), { code: "ENOENT" });
  } finally {
    if (releaseReplacementLock !== undefined) {
      await releaseReplacementLock();
    }
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await childClosed.catch(() => undefined);
    }
    await rm(stateRoot, { force: true, recursive: true });
  }
});

void test("Windows restart waits for stop and traps PowerShell errors", () => {
  const invocation = connectorRestartInvocation(
    { kind: "windows-task", taskName: "cairn-connector" },
    "win32",
  );
  const restartScript = invocation.arguments[3];

  assert.equal(invocation.executable, SYSTEM_POWERSHELL);
  assert.deepEqual(invocation.arguments.slice(0, 3), ["-NoProfile", "-NonInteractive", "-Command"]);
  assert.ok(restartScript !== undefined);
  assert.match(restartScript, /\$ErrorActionPreference = 'Stop'\ntry \{/u);
  assert.match(restartScript, /Stop-ScheduledTask -InputObject \$task -ErrorAction Stop\n/u);
  assert.match(restartScript, /\[DateTime\]::UtcNow\.AddMilliseconds\(15000\)/u);
  assert.match(restartScript, /Get-ScheduledTask -TaskName 'cairn-connector' -ErrorAction Stop\n\s+if \(\$task\.State -ne 'Running'\)/u);
  assert.match(restartScript, /scheduled task did not leave Running before the restart deadline/u);
  assert.match(restartScript, /\} catch \{ \[Console\]::Error\.WriteLine\(\$_\.Exception\.Message\); exit 1 \}/u);
});

void test("the Windows kill path accepts node.exe for the Node executable", async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), "cairn-connector-restart-windows-exe-"));
  const nodeId = "windows-exe-entrypoint";
  const recordedEntrypoint = join(stateRoot, "connector.js");
  const child = spawn(process.execPath, ["-e", "setInterval(() => undefined, 1000);"], {
    stdio: "ignore",
    windowsHide: true,
  });
  const childClosed = new Promise<void>((resolveClosed, rejectClosed) => {
    child.once("error", rejectClosed);
    child.once("close", () => resolveClosed());
  });

  try {
    await waitForChildSpawn(child);
    const childPid = child.pid;
    assert.ok(childPid !== undefined);
    await writeFile(`${nodeLockPath(stateRoot, nodeId)}.connector-owner.json`, `${JSON.stringify({
      pid: childPid,
      entrypoint: recordedEntrypoint,
      ownerId: "windows-exe-owner",
      cwd: stateRoot,
      startTime: "windows-exe-start",
    })}\n`);

    const restartLock = await stopUnsupervisedConnector({
      stateRoot,
      nodeId,
      entrypoint: recordedEntrypoint,
      platform: "win32",
      onCompromised: (error) => assert.fail(error.message),
      waitForExit: () => childClosed,
      readProcessIdentity: () => Promise.resolve({
        startTime: "windows-exe-start",
        commandLine: `node.exe ${recordedEntrypoint}`,
      }),
    });
    await restartLock.release();
    await childClosed;
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await childClosed.catch(() => undefined);
    }
    await rm(stateRoot, { force: true, recursive: true });
  }
});

for (const impostor of [
  { label: "vim carries the entrypoint as a file argument", arguments: ["vim", "/x/dist/bin.js"] },
  { label: "a backup path carries the entrypoint as a substring", arguments: ["node", "/x/dist/bin.js.backup"] },
  { label: "a wrapper argument carries the entrypoint path", arguments: ["wrapper", "/x/dist/bin.js"] },
]) {
  void test(`refuses an impostor command line when ${impostor.label}`, async () => {
    const stateRoot = await mkdtemp(join(tmpdir(), "cairn-connector-restart-impostor-"));
    const nodeId = `impostor-${impostor.label.replace(/[^a-z0-9]+/giu, "-")}`;
    const entrypoint = "/x/dist/bin.js";
    const child = spawn(process.execPath, [
      "-e",
      "console.log('ready'); setInterval(() => undefined, 1000);",
      ...impostor.arguments,
    ], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let outputBuffer = "";
    let errorBuffer = "";
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => { outputBuffer += chunk; });
    child.stderr?.on("data", (chunk: string) => { errorBuffer += chunk; });
    const childClosed = new Promise<void>((resolveClosed, rejectClosed) => {
      child.once("error", rejectClosed);
      child.once("close", () => resolveClosed());
    });
    try {
      await waitForOutput(child, () => outputBuffer.includes("ready\n"), () => errorBuffer);
      const childPid = child.pid;
      assert.ok(childPid !== undefined);
      await writeFile(`${nodeLockPath(stateRoot, nodeId)}.connector-owner.json`, `${JSON.stringify({
        pid: childPid,
        entrypoint,
        ownerId: "impostor-owner",
        cwd: process.cwd(),
        startTime: "impostor-start-time",
        commandLine: impostorCommandLine(impostor.arguments, entrypoint),
      })}\n`);
      await assertRestartRefused(
        stopUnsupervisedConnector({
          stateRoot,
          nodeId,
          entrypoint,
          platform: process.platform,
          onCompromised: (error) => assert.fail(error.message),
          readProcessIdentity: () => Promise.resolve({
            startTime: "impostor-start-time",
            commandLine: impostorCommandLine(impostor.arguments, entrypoint),
          }),
        }),
        /does not match|refusing to/u,
      );
      assert.equal(child.exitCode, null);
      assert.equal(child.signalCode, null);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
      await childClosed.catch(() => undefined);
      await rm(stateRoot, { force: true, recursive: true });
    }
  });
}

void test("refuses a connector record when the process start time changed", async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), "cairn-connector-restart-start-time-"));
  const nodeId = "start-time-mismatch";
  const child = spawn(process.execPath, [RESTART_PROCESS_PROBE, stateRoot, nodeId], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  let outputBuffer = "";
  let errorBuffer = "";
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => { outputBuffer += chunk; });
  child.stderr?.on("data", (chunk: string) => { errorBuffer += chunk; });
  const childClosed = new Promise<void>((resolveClosed, rejectClosed) => {
    child.once("error", rejectClosed);
    child.once("close", () => resolveClosed());
  });
  try {
    await waitForOutput(child, () => outputBuffer.includes("ready\n"), () => errorBuffer);
    const ownerPath = `${nodeLockPath(stateRoot, nodeId)}.connector-owner.json`;
    const ownerRecord = JSON.parse(await readFile(ownerPath, "utf8")) as Record<string, unknown>;
    ownerRecord.startTime = "a-different-process-start-time";
    await writeFile(ownerPath, `${JSON.stringify(ownerRecord)}\n`);
    await assertRestartRefused(
      stopUnsupervisedConnector({
        stateRoot,
        nodeId,
        entrypoint: RESTART_PROCESS_PROBE,
        platform: process.platform,
        onCompromised: (error) => assert.fail(error.message),
      }),
      /start time changed|identity changed|refusing to/u,
    );
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
    await childClosed.catch(() => undefined);
    await rm(stateRoot, { force: true, recursive: true });
  }
});

void test("rechecks process start time immediately before sending SIGTERM", async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), "cairn-connector-restart-last-check-"));
  const nodeId = "last-process-identity-check";
  const child = spawn(process.execPath, [RESTART_PROCESS_PROBE, stateRoot, nodeId], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  let outputBuffer = "";
  let errorBuffer = "";
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => { outputBuffer += chunk; });
  child.stderr?.on("data", (chunk: string) => { errorBuffer += chunk; });
  const childClosed = new Promise<void>((resolveClosed, rejectClosed) => {
    child.once("error", rejectClosed);
    child.once("close", () => resolveClosed());
  });
  try {
    await waitForOutput(child, () => outputBuffer.includes("ready\n"), () => errorBuffer);
    const ownerPath = `${nodeLockPath(stateRoot, nodeId)}.connector-owner.json`;
    const ownerRecord = JSON.parse(await readFile(ownerPath, "utf8")) as Record<string, unknown>;
    const commandLine = `${process.execPath} ${RESTART_PROCESS_PROBE} ${stateRoot} ${nodeId}`;
    let identityReadCount = 0;
    await assertRestartRefused(
      stopUnsupervisedConnector({
        stateRoot,
        nodeId,
        entrypoint: RESTART_PROCESS_PROBE,
        platform: process.platform,
        onCompromised: (error) => assert.fail(error.message),
        readProcessIdentity: () => {
          identityReadCount += 1;
          const changedStartTime = identityReadCount === 1
            ? ownerRecord.startTime
            : "start-time-changed-after-first-read";
          return Promise.resolve({
            startTime: String(changedStartTime),
            commandLine,
          });
        },
      }),
      /identity changed before signal/u,
    );
    assert.equal(identityReadCount, 2);
    assert.equal(child.exitCode, null);
    assert.equal(child.signalCode, null);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
    await childClosed.catch(() => undefined);
    await rm(stateRoot, { force: true, recursive: true });
  }
});

void test("a configured canonical connector opens its durable store and recovers reservations before startup", async () => {
  const corpus = await canonicalCorpus();
  const stateRoot = join(corpus.scratch, "state");
  const credentialPath = join(corpus.scratch, "machine.json");
  const { SqliteRoutedWriteResults } = await import("../src/corpus/sqlite-operation-records.ts");
  const seeded = new SqliteRoutedWriteResults(stateRoot);
  const previousPath = process.env.PATH;
  const previousAgyPath = process.env[AGY_PATH_KEY];
  let connector: Awaited<ReturnType<typeof buildConnector>> | undefined;
  try {
    await seeded.begin("operation:startup", "startup", "startup-test");
    seeded.close();
    await writeFile(credentialPath, JSON.stringify({ nodeId: "canonical-startup", secret: "startup-test-secret-16" }));
    const input = connectorConfigInput(0, credentialPath, 22, undefined, stateRoot);
    const config = configSchema.parse({
      ...input,
      corpus: { canonicalNodeId: "canonical-startup", authoringRoot: corpus.root },
      connector: {
        ...input.connector,
        corpusPublisher: { nodePath: process.execPath, serverPath: RESTART_PROCESS_PROBE },
      },
    });
    // On macOS, keep background version probes out of the SQLite fixture's temporary home.
    const isolateAgentClis = process.platform === "darwin";
    if (isolateAgentClis) {
      process.env.PATH = LAUNCHD_SYSTEM_PATH.join(":");
      delete process.env[AGY_PATH_KEY];
    }
    connector = await buildConnector(config, () => undefined,
      () => Promise.resolve({ kind: "failed", reason: "no codex in this test" }),
      undefined, undefined, isolateAgentClis ? { ...process.env, CAIRN_INSTALLED_AGENT_KINDS: "codex" } : process.env);
    const { DatabaseSync } = await import("node:sqlite");
    const database = new DatabaseSync(join(stateRoot, "corpus-operations.db"));
    try {
      const row = database.prepare("SELECT settlement FROM corpus_operations WHERE operation_id = ?").get("operation:startup");
      assert.ok(row);
      assert.equal(typeof row.settlement, "string");
      const settlement = JSON.parse(row.settlement as string) as { outcome: string; result: { outcome: string } };
      assert.equal(settlement.outcome, "ok");
      assert.equal(settlement.result.outcome, "delivery-unconfirmed");
    } finally {
      database.close();
    }
  } finally {
    try {
      await connector?.stop();
      if (connector !== undefined) closeOperationStore(connector);
      await corpus.dispose();
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      if (previousAgyPath === undefined) delete process.env[AGY_PATH_KEY];
      else process.env[AGY_PATH_KEY] = previousAgyPath;
    }
  }
});

// One connector also shows the live tool report: another one passes this file's PowerShell start allowance.
void test("the connector finishes an unfinished move at start, follows the host's next one, answers why it refused another and takes the end of one it was left out of, and each heartbeat names Claude's tool as the file holds it now", async (context) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-follow-gateways-")));
  // Gemini's tool registration uses the home directory, so keep it inside the fixture.
  context.mock.method(os, "homedir", () => root);
  syncBuiltinESMExports();
  context.after(() => { context.mock.restoreAll(); syncBuiltinESMExports(); });
  const nodeId = "following-member";
  const credentialPath = join(root, "machine.json");
  await writeFile(credentialPath, JSON.stringify({ nodeId, secret: "following-member-test-secret" }));
  const environment = { HOME: root, CLAUDE_CONFIG_DIR: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state"), CAIRN_INSTALLED_AGENT_KINDS: "codex", PATH: root };
  const certificate = (name: string) => readFile(new URL(`./fixtures/${name}.pem`, import.meta.url), "utf8");
  const caA = await certificate("gateway-ca"), caB = await certificate("gateway-ca-b");
  const relayUrl = "ws://127.0.0.1:18454", caPath = join(root, "fleet-ca"), stateRoot = join(root, "connector"), answersPath = resolveSetupAnswersPath(environment);
  const record = (machine: string, number: number) => ({ mode: "gateway", gatewayNodeId: machine, relayUrl, recorded: [{ role: "gateways", number, machine }] });
  const choice = (machine: string, number: number, claudeCa: string) => ({ mode: "gateway", relayUrl, gatewayNodeId: machine, claudeCa, recorded: { role: "gateways", number } }) as const;
  await Promise.all([mkdir(stateRoot), mkdir(dirname(answersPath), { recursive: true })]);
  await Promise.all([writeFile(join(stateRoot, "fleet-mode.json"), JSON.stringify(record("gateway-a", 2))), writeFile(caPath, `# cairn-gateway-node: gateway-a\n${caA}`),
    writeFile(join(stateRoot, "fleet-gateway-change.json"), JSON.stringify({ record: record("gateway-b", 3), claudeCa: caB })),
    writeFile(answersPath, JSON.stringify({ destination: { modelGatewayMachine: "gateway-a" } }))]);
  const parts = async () => [JSON.parse(await readFile(join(stateRoot, "fleet-mode.json"), "utf8")) as unknown,
    (await readFile(caPath, "utf8")).split("\n")[0], (JSON.parse(await readFile(answersPath, "utf8")) as { destination: { modelGatewayMachine: string } }).destination.modelGatewayMachine];
  const whole = (machine: string, number: number) => [record(machine, number), `# cairn-gateway-node: ${machine}`, machine];
  const server = new WebSocketServer({ host: LOOPBACK_HOST, port: 0 });
  const port = await listenWebSocketServer(server);
  const hello = Promise.withResolvers<Readonly<Record<string, unknown>>>(), heartbeat = Promise.withResolvers<Readonly<Record<string, unknown>>>();
  let greet: ((gateway: ReturnType<typeof choice>) => void) | undefined, answered: (() => Promise<unknown>) | undefined;
  let socketSend: (modelGateway: ReturnType<typeof choice> & { gatewaysMoving?: true }) => void = () => undefined;
  const heartbeats: Readonly<Record<string, unknown>>[] = [];
  let echo: (moving: boolean, endedMove?: EndedMove) => void = () => undefined;
  server.on("connection", (socket) => socket.on("message", (data) => {
    const frame = JSON.parse(rawDataText(data)) as Readonly<Record<string, unknown>>;
    greet = (modelGateway) => { socket.send(serializeFrame({ type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId, fence: 0, modelGateway })); };
    socketSend = ({ gatewaysMoving, ...modelGateway }) => { socket.send(serializeFrame({ type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId, fence: 0, modelGateway,
      ...(gatewaysMoving === true ? { gatewaysMoving } : {}) })); };
    answered = () => { socket.ping(); return once(socket, "pong"); };
    echo = (moving, endedMove) => { socket.send(serializeFrame({ type: "connector.heartbeat.ack", nonce: String(heartbeats.at(-1)!.nonce),
      ...(moving ? { gatewaysMoving: true as const } : {}), ...(endedMove === undefined ? {} : { endedMove }) })); };
    if (frame.type === "connector.hello") hello.resolve(frame);
    if (frame.type === "connector.heartbeat") { heartbeat.resolve(frame); heartbeats.push(frame); }
  }));
  const input = connectorConfigInput(port, credentialPath, 22, undefined, stateRoot);
  const config = configSchema.parse({ ...input, corpus: { canonicalNodeId: "another-node" },
    daemon: { ...input.daemon, nodeId, stateFeedUrl: socketFixtureAddress(process.platform).socketUrl },
    connector: { ...input.connector, modelGateway: { mode: "client", relayUrl, clientKeyPath: join(root, "key"), claude: { port: 18455, caCertPath: caPath } } } });
  const timer = new ManualTimer(), uplink = new UplinkTestGuard(context.signal), shutdown = new ShutdownBudget();
  const connector = await buildConnector(config, () => undefined, () => Promise.resolve({ kind: "failed", reason: "no codex in this test" }),
    undefined, undefined, environment, undefined, shutdown, { onDiagnostic: uplink.onDiagnostic, keepaliveTimer: timer });
  const release = Promise.withResolvers<void>();
  context.after(() => release.resolve());
  context.after(async () => {
    await connector.stop();
    closeOperationStore(connector);
    await closeWebSocketServer(server);
    await rm(root, { recursive: true, force: true });
  });
  assert.deepEqual(await parts(), whole("gateway-b", 3));
  connector.start();
  assert.deepEqual((await uplink.waitFor(hello.promise)).roles, [{ role: "gateways", number: 3, machine: "gateway-b" }]);
  assert.deepEqual((await hello.promise).corpusTools, { claude: "missing", codex: "missing", gemini: "missing" });
  greet!(choice("gateway-a", 4, caA));
  await uplink.until(() => !existsSync(join(stateRoot, "fleet-gateway-change.json")) && readFileSync(join(stateRoot, "fleet-mode.json"), "utf8").includes("gateway-a"));
  assert.deepEqual(await parts(), whole("gateway-a", 4));
  greet!(choice("gateway-b", 3, caB));
  // Frames are answered in order, so the pong means that greeting was read.
  await uplink.waitFor(answered!());
  timer.runDelay(config.connector!.uplink.keepaliveIntervalMilliseconds);
  const [answer] = (await uplink.waitFor(heartbeat.promise)).roles as [{ refused?: unknown }];
  assert.deepEqual(answer, { role: "gateways", number: 4, machine: "gateway-a", refused: { number: 3, machine: "gateway-b", reason: "older" } });
  // The host's word on a move under way reaches the connector, which says it heard on its next heartbeat.
  const heard = async (moving: object) => {
    socketSend({ ...choice("gateway-a", 4, caA), ...moving });
    await uplink.waitFor(answered!());
    const before = heartbeats.length;
    timer.runDelay(config.connector!.uplink.keepaliveIntervalMilliseconds);
    await uplink.until(() => heartbeats.length > before);
    return [connector.gatewaysMoving(), heartbeats.at(-1)!.gatewaysMovingHeard];
  };
  assert.deepEqual(await heard({ gatewaysMoving: true as const }), [true, true]);
  assert.deepEqual(await heard({}), [false, undefined]);
  const { disks } = heartbeats.at(-1)!.machineLoad as { disks?: MachineDisks };
  assert.ok(disks?.state !== undefined && disks.state !== null && disks.state.freeBytes <= disks.state.totalBytes, "the program reads the disk that holds its state");
  // A machine connected before the move hears it on a heartbeat's echo, and starts again after it.
  for (const moving of [true, false]) {
    echo(moving);
    await uplink.waitFor(answered!());
    assert.deepEqual([connector.gatewaysMoving(), connector.hostSaysMoving()], [moving, moving]);
  }
  for (const [content, expected] of [
    [JSON.stringify({ mcpServers: { "cairn-corpus": {} } }), { claude: "registered", codex: "missing", gemini: "missing" }],
    [JSON.stringify({ mcpServers: {} }), { claude: "missing", codex: "missing", gemini: "missing" }],
    ["{", { codex: "missing", gemini: "missing" }],
  ] as const) {
    await writeFile(join(root, ".claude.json"), content);
    const before = heartbeats.length;
    timer.runDelay(config.connector!.uplink.keepaliveIntervalMilliseconds);
    await uplink.until(() => heartbeats.length > before);
    assert.deepEqual(heartbeats.at(-1)!.corpusTools, expected, content);
    echo(false);
    await uplink.waitFor(answered!());
  }
  // Left out of a move's last steps, this machine asks for its end at every heartbeat until the host reports it.
  await mkdir(dirname(resolveHostRecordPaths(environment).recordPath), { recursive: true, mode: 0o700 });
  const move = await recordOpenMove({ role: "gateways", machine: "gateway-b", previousMachine: "gateway-a", by: "test", how: "terminal" }, environment);
  const openMove = async () => {
    const before = heartbeats.length;
    timer.runDelay(config.connector!.uplink.keepaliveIntervalMilliseconds);
    await uplink.until(() => heartbeats.length > before);
    return heartbeats.at(-1)!.openMove;
  };
  assert.deepEqual(await openMove(), { role: "gateways", number: move.number });
  echo(false);
  await uplink.waitFor(answered!());
  assert.deepEqual(await openMove(), { role: "gateways", number: move.number });
  echo(false, { role: "gateways", number: move.number, machine: "gateway-b", at: move.at, outcome: "went-back" });
  await uplink.until(() => readFileSync(resolveHostRecordPaths(environment).recordPath, "utf8").includes("went-back"));
  assert.equal(await openMove(), undefined);
  const lockPath = resolveRoleMoveLockPath(environment);
  for (;;) {
    context.signal.throwIfAborted();
    const attempt = await tryTakeRunLock(lockPath);
    if (attempt.kind === "held") { attempt.lock.release(); break; }
    assert.equal(attempt.kind, "busy");
    await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));
  }
  const nextMove = await recordOpenMove({ role: "gateways", machine: "gateway-a", previousMachine: "gateway-b", by: "test", how: "terminal" }, environment);
  const entered = Promise.withResolvers<void>();
  const chmod = fs.promises.chmod.bind(fs.promises);
  context.mock.method(fs.promises, "chmod", async (path: PathLike, mode: Mode) => {
    await chmod(path, mode);
    if (String(path) === lockPath) { entered.resolve(); await release.promise; }
  });
  syncBuiltinESMExports();
  echo(false, { role: "gateways", number: nextMove.number, machine: "gateway-a", at: nextMove.at, outcome: "went-back" });
  await uplink.waitFor(entered.promise);
  // Without the host its last word still holds back a start, but no longer an install that repairs this machine.
  echo(true);
  await uplink.waitFor(answered!());
  for (const socket of server.clients) socket.terminate();
  // The guard ends a wait at a closed connection, which is what this one waits for.
  await assert.rejects(uplink.waitFor(Promise.withResolvers<never>().promise), /^Error: connector uplink closed/u);
  assert.deepEqual([connector.gatewaysMoving(), connector.hostSaysMoving()], [true, false]);
  let stopped = false;
  const stopping = connector.stop().finally(() => { stopped = true; });
  try {
    while (!stopped && !(shutdown.pending as ReadonlySet<string>).has("move drain")) {
      context.signal.throwIfAborted();
      await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));
    }
    assert.equal(stopped, false, "stop waits for the move lock to be released");
    assert.equal((await tryTakeRunLock(lockPath)).kind, "busy");
  } finally {
    release.resolve();
    await stopping;
    context.mock.restoreAll();
    syncBuiltinESMExports();
  }
  const released = await tryTakeRunLock(lockPath);
  assert.equal(released.kind, "held");
  if (released.kind === "held") released.lock.release();
  assert.partialDeepStrictEqual((await readRecordEntries(environment)).find(entry => entry.number === nextMove.number), { outcome: "went-back" });
});

void test("buildConnector reads agy's conversations from the configured Gemini folder", {
  skip: process.platform === "win32",
}, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "cairn-gemini-home-"));
  const credentialPath = join(root, "machine.json");
  await writeFile(credentialPath, JSON.stringify({ nodeId: "gemini-home", secret: "gemini-home-test-secret" }));
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(join(root, "conversation_summaries.db"));
  database.exec("CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, step_count integer)");
  database.exec("INSERT INTO conversation_summaries VALUES ('02c4728f-ed12-48d3-a594-12a7e4beaf48', 1)");
  database.close();
  const input = connectorConfigInput(0, credentialPath, 22, undefined, join(root, "state"));
  const config = configSchema.parse({ ...input, daemon: { ...input.daemon, nodeId: "gemini-home" },
    connector: { ...input.connector, transcript: { geminiHome: root } } });
  const connector = await buildConnector(config, () => undefined,
    () => Promise.resolve({ kind: "failed", reason: "no codex in this test" }),
    undefined, undefined, { ...process.env, PATH: LAUNCHD_SYSTEM_PATH.join(":"), CAIRN_INSTALLED_AGENT_KINDS: "codex" });
  context.after(async () => {
    await connector.stop();
    closeOperationStore(connector);
    await rm(root, { recursive: true, force: true });
  });
  const { saved } = (connector as unknown as { geminiSessions: { options: { saved: () => ReadonlySet<string> | undefined } } }).geminiSessions.options;
  assert.deepEqual([...saved() ?? []], ["02c4728f-ed12-48d3-a594-12a7e4beaf48"]);
});

void test("buildConnector adds a Muse row's conversation to the feed and to the client, until Herdr is another one", {
  skip: process.platform !== "darwin",
}, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "cm-"));
  const credentialPath = join(root, "machine.json");
  await writeFile(credentialPath, JSON.stringify({ nodeId: "muse-wiring", secret: "muse-wiring-test-secret" }));
  const address = socketFixtureAddress(process.platform);
  let herdr = await fakeHerdr(address.socketPath);
  const input = connectorConfigInput(0, credentialPath, 22, undefined, join(root, "state"));
  const config = configSchema.parse({ ...input, daemon: { ...input.daemon, nodeId: "muse-wiring", stateFeedUrl: address.socketUrl } });
  // The connector's map is made with the data folder of this process.
  const dataHome = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = join(root, "data");
  context.after(() => { if (dataHome === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = dataHome; });
  const connector = await buildConnector(config, () => undefined,
    () => Promise.resolve({ kind: "failed", reason: "no codex in this test" }),
    undefined, undefined, { ...process.env, PATH: LAUNCHD_SYSTEM_PATH.join(":"), CAIRN_INSTALLED_AGENT_KINDS: "codex" });
  const { options } = connector as unknown as { options: { feedSource: DaemonFeedSource; daemonClient: HerdrDaemonClient; museSessions: MuseSessions } };
  const row = museRow();
  const conversation = "01a2b7ab-ba3f-7e12-a717-10302d75fe46";
  options.museSessions.front(row.pane_id, row.terminal_id, process.pid, 1);
  options.museSessions.report(row.pane_id, conversation);
  let listed: (value: string | undefined) => void = () => undefined;
  const fed = new Promise<string | undefined>((resolve) => { listed = resolve; });
  const unsubscribe = options.feedSource.subscribe((event) => {
    if (event.event === "agent.list") listed(event.agents[0]?.agent_session?.value);
  }, { open: () => undefined, closed: () => undefined, error: () => undefined });
  context.after(async () => {
    unsubscribe();
    await connector.stop();
    closeOperationStore(connector);
    await herdr.close();
    await rm(root, { recursive: true, force: true });
  });
  assert.equal(await fed, conversation, "through the feed");
  const answer = async () => ((await options.daemonClient.request("muse-wiring", "agent.list", {}, "agent_list")).agents as
    { agent_session?: { value: string } }[])[0]?.agent_session?.value;
  assert.equal(await answer(), undefined, "the client is not told what Muse's file does not say now");
  const folder = join(root, "data", "muse", "runtime", "muse", "sessions");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, `${conversation}.json`), JSON.stringify({ process_generation_hint: `pid=${process.pid}` }));
  assert.equal(await answer(), conversation, "through the client");
  connector.daemonGenerationChanged(undefined);
  connector.daemonGenerationChanged(2);
  assert.equal(options.museSessions.conversation(row.terminal_id), conversation, "a gap keeps it");
  await herdr.close();
  herdr = await fakeHerdr(address.socketPath);
  connector.daemonGenerationChanged(3);
  assert.equal(options.museSessions.conversation(row.terminal_id), undefined, "another Herdr does not");
});

async function startupProbeFixture(context: TestContext, port = 0, presenceError?: Error, admissionAsked?: string[]) {
  const root = await mkdtemp(join(tmpdir(), "cairn-startup-probes-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const stateRoot = join(root, "state");
  const credentialPath = join(root, "machine.json");
  const nodeId = "startup-probes";
  await writeFile(credentialPath, JSON.stringify({ nodeId, secret: "startup-probe-test-secret" }));
  const input = connectorConfigInput(port, credentialPath, 22, undefined, stateRoot);
  const config = configSchema.parse({
    ...input,
    daemon: { ...input.daemon, nodeId, stateFeedUrl: socketFixtureAddress(process.platform).socketUrl },
    ...(admissionAsked && { reviewHistory: { dataHostNodeId: "review-data-host",
      codexJudge: { command: join(root, "codex"), registryPath: join(root, "models.env") } } }),
  });
  const ownerPath = `${nodeLockPath(stateRoot, nodeId)}.connector-owner.json`;
  const catalog = Promise.withResolvers<CodexCatalogRun>();
  const presence = Promise.withResolvers<{ kind: "exited"; code: number; stdout: string }>();
  const presenceStarted = Promise.withResolvers<void>();
  const catalogStarted = Promise.withResolvers<void>();
  const uplink = new UplinkTestGuard(context.signal);
  let heldLock: NodeLock | undefined;
  let catalogReleased = false;
  let presenceReleased = false;
  const startupContinued = Promise.withResolvers<{ catalogReleased: boolean; presenceReleased: boolean }>();
  Object.defineProperty(config.connector!.paths, "stateRoot", {
    get: () => {
      if (heldLock !== undefined) startupContinued.resolve({ catalogReleased, presenceReleased });
      return stateRoot;
    },
  });
  const build = buildConnector(config, () => undefined, () => {
    catalogStarted.resolve();
    return catalog.promise;
  }, async (onCompromised) => {
    heldLock = await acquireNodeLock({ stateRoot, nodeId, onCompromised });
    return heldLock;
  }, undefined, { HOME: root, CAIRN_INSTALLED_AGENT_KINDS: "codex", PATH: root }, undefined, undefined, {
    onDiagnostic: uplink.onDiagnostic,
    // A service owned by another user settles nothing, so an answer that asks its owner came from review admission.
    ...(admissionAsked && { reviewAdmissionService: (node: string) =>
      ({ directory: join(root, "admission"), nodeId: node, get uid() { admissionAsked.push(node); return -1; } }) }),
    agentCli: {
      platform: "darwin",
      resolveCli: fixtureAgentResolution,
      run: (program) => {
        if (program === "muse") {
          presenceStarted.resolve();
          if (presenceError !== undefined) throw presenceError;
          return presence.promise;
        }
        return Promise.resolve({ kind: "spawn-error", code: "ENOENT", message: "missing" });
      },
    },
  });
  void build.catch(() => undefined);
  const releaseCatalog = () => {
    catalogReleased = true;
    catalog.resolve({
      kind: "output",
      stdout: JSON.stringify({ models: [{ slug: "startup-test-model", priority: 1, visibility: "list" }] }),
    });
  };
  const releasePresence = () => {
    presenceReleased = true;
    presence.resolve({ kind: "exited", code: 0, stdout: "1.2.3" });
  };
  const waitForOwner = async () => {
    const polling = new AbortController();
    const owner = async () => {
      while (!existsSync(ownerPath)) {
        polling.signal.throwIfAborted();
        await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));
      }
      return JSON.parse(await readFile(ownerPath, "utf8")) as { pid: number };
    };
    try {
      return await awaitWithDeadline(Promise.race([owner(), build.then(() => {
        assert.fail("connector built before recording its owner");
      })]), "connector owner record");
    } finally {
      polling.abort();
    }
  };
  const finish = async () => {
    releaseCatalog();
    releasePresence();
    const [result] = await Promise.allSettled([build]);
    if (result.status === "fulfilled") await result.value.stop();
    await heldLock?.release();
  };
  return { build, releaseCatalog, releasePresence, catalog, catalogStarted, presenceStarted,
    startupContinued: startupContinued.promise, waitForOwner, finish, uplink, ownerPath, stateRoot, nodeId };
}

void test("buildConnector records its owner while both startup probes are held", {
  timeout: CONNECTOR_TEST_HANG_CEILING_MILLISECONDS,
}, async (context) => {
  const fixture = await startupProbeFixture(context);
  try {
    await fixture.catalogStarted.promise;
    assert.equal((await fixture.waitForOwner()).pid, process.pid);
    await awaitWithDeadline(fixture.presenceStarted.promise, "presence probe start");
  } finally {
    await fixture.finish();
  }
});

void test("buildConnector waits for both startup probes and sends the released catalog", {
  timeout: CONNECTOR_TEST_HANG_CEILING_MILLISECONDS,
}, async (context) => {
  const server = new WebSocketServer({ host: LOOPBACK_HOST, port: 0 });
  context.after(() => closeWebSocketServer(server));
  const asked: string[] = [];
  const hello = Promise.withResolvers<Readonly<Record<string, unknown>>>();
  server.on("connection", (socket) => socket.once("message", (data) => hello.resolve(
    JSON.parse(rawDataText(data)) as Readonly<Record<string, unknown>>,
  )));
  const fixture = await startupProbeFixture(context, await listenWebSocketServer(server), undefined, asked);
  try {
    await fixture.waitForOwner();
    await fixture.presenceStarted.promise;
    fixture.releaseCatalog();
    await new Promise<void>((resolveTurn) => setImmediate(() => {
      fixture.releasePresence();
      resolveTurn();
    }));
    const connector = await fixture.build;
    assert.deepEqual(await awaitWithDeadline(fixture.startupContinued, "GitHub lane setup"),
      { catalogReleased: true, presenceReleased: true });
    const { judgeReservationSettled } = Reflect.get(connector, "options") as { judgeReservationSettled?: (id: string) => Promise<boolean> };
    assert.ok(judgeReservationSettled, "a member would never settle an interrupted run");
    const before = asked.length;
    assert.equal(await judgeReservationSettled("run"), false);
    assert.ok(asked.length > before);
    const { subscriptionJudge } = Reflect.get(connector, "options") as { subscriptionJudge?: ReturnType<typeof createCodexJudge> };
    assert.ok(subscriptionJudge, "the configured Codex judge reaches the connector");
    const admission = subscriptionJudge(context.signal, {} as Parameters<typeof subscriptionJudge>[1]);
    assert.equal(admission.identity.role, "JUDGE_CODEX");
    connector.start();
    const frame = await fixture.uplink.waitFor(hello.promise);
    assert.equal(frame.type, "connector.hello");
    assert.deepEqual((frame.launchModels as { codex: unknown }).codex, ["startup-test-model"]);
    assert.deepEqual(frame.agentCliPresence, { codex: "missing", muse: "present" });
  } finally {
    await fixture.finish();
  }
});

void test("buildConnector releases its recorded lock when the catalog probe rejects", {
  timeout: CONNECTOR_TEST_HANG_CEILING_MILLISECONDS,
}, async (context) => {
  const fixture = await startupProbeFixture(context);
  const error = new Error("catalog probe failed");
  try {
    assert.equal((await fixture.waitForOwner()).pid, process.pid);
    await fixture.presenceStarted.promise;
    fixture.catalog.reject(error);
    fixture.releaseCatalog();
    fixture.releasePresence();
    await assert.rejects(fixture.build, (actual) => actual === error);
    await assert.rejects(readFile(fixture.ownerPath), { code: "ENOENT" });
    const lock = await acquireNodeLock({ stateRoot: fixture.stateRoot, nodeId: fixture.nodeId, onCompromised: () => undefined });
    await lock.release();
  } finally {
    await fixture.finish();
  }
});

void test("buildConnector starts and leaves Muse unreported when its CLI throws", {
  timeout: CONNECTOR_TEST_HANG_CEILING_MILLISECONDS,
}, async (context) => {
  const server = new WebSocketServer({ host: LOOPBACK_HOST, port: 0 });
  context.after(() => closeWebSocketServer(server));
  const hello = Promise.withResolvers<Readonly<Record<string, unknown>>>();
  server.on("connection", (socket) => socket.once("message", (data) => hello.resolve(
    JSON.parse(rawDataText(data)) as Readonly<Record<string, unknown>>,
  )));
  const fixture = await startupProbeFixture(context, await listenWebSocketServer(server), new Error("cannot start muse"));
  try {
    const owner = await fixture.waitForOwner();
    assert.equal(owner.pid, process.pid);
    await awaitWithDeadline(fixture.presenceStarted.promise, "presence probe start");
    fixture.releaseCatalog();
    const connector = await fixture.build;
    connector.start();
    const frame = await fixture.uplink.waitFor(hello.promise);
    assert.equal(frame.type, "connector.hello");
    assert.deepEqual(frame.agentCliPresence, { codex: "missing" });
    assert.deepEqual(JSON.parse(await readFile(fixture.ownerPath, "utf8")), owner);
  } finally {
    await fixture.finish();
  }
});

// One connector carries the gateway too: another one passes this file's PowerShell start allowance.
for (const [startupFailure, paidGateway, also] of [["timeout", false, ""], ["permission", true, ", and answers the paid model question over the uplink"]] as const) {
  void test(`a non-canonical connector recovers CLI presence after ${startupFailure} in heartbeat and re-probes unreported Muse${also}`, {
    timeout: CONNECTOR_TEST_HANG_CEILING_MILLISECONDS,
  }, async (context) => {
    await nonCanonicalConnector(context, startupFailure, false, false, paidGateway);
  });
}

void test("a Windows connector reports unavailable GitHub setup and keeps its uplink healthy", {
  skip: process.platform !== "win32", timeout: CONNECTOR_TEST_HANG_CEILING_MILLISECONDS,
}, async context => await nonCanonicalConnector(context, "permission", false, true));

async function nonCanonicalConnector(context: TestContext, startupFailure: "timeout" | "permission", refuseDial = false, missingGitHub = false,
  paidGateway = false): Promise<void> {
  const fixtureRoot = await mkdtemp(join(tmpdir(), "cairn-noncanonical-sync-"));
  const address = socketFixtureAddress(process.platform);
  const daemon = daemonServer([]);
  const credentialPath = join(fixtureRoot, "machine.json");
  const stateRoot = join(fixtureRoot, "state");
  const nodeId = "noncanonical-node";
  const resources: { server?: WebSocketServer; connector?: Awaited<ReturnType<typeof buildConnector>> } = {};
  let tearingDown = false;
  // Linux can reset the fake daemon peer while connector shutdown drains queued reads.
  daemon.server.on("connection", (socket) => socket.on("error", (error: NodeJS.ErrnoException) => {
    assert.equal(tearingDown, true);
    assert.equal(error.code, "ECONNRESET");
  }));
  context.after(async () => {
    tearingDown = true;
    await resources.connector?.stop();
    const server = resources.server;
    if (server !== undefined) {
      for (const socket of server.clients) socket.terminate();
      await new Promise<void>((resolve) => server?.close(() => resolve()));
    }
    for (const socket of daemon.sockets) socket.destroy();
    await new Promise<void>((resolve) => daemon.server.close(() => resolve()));
    await rm(fixtureRoot, { recursive: true, force: true });
  });
  await writeFile(credentialPath, JSON.stringify({ nodeId, secret: "test-test-test-test" }));
  await listenUnixServer(daemon.server, address.socketPath);
  const server = new WebSocketServer({ host: LOOPBACK_HOST, port: 0 });
  resources.server = server;
  const listening = listenWebSocketServer(server);
  const hello = Promise.withResolvers<Readonly<Record<string, unknown>>>();
  const reply = Promise.withResolvers<Readonly<Record<string, unknown>>>();
  const paidReply = Promise.withResolvers<Readonly<Record<string, unknown>>>();
  let control: WebSocket | undefined;
  const heartbeat = Promise.withResolvers<Readonly<Record<string, unknown>>>();
  server.on("connection", (socket) => socket.on("message", (data) => {
    const frame = JSON.parse(rawDataText(data)) as Readonly<Record<string, unknown>>;
    control = socket;
    if (frame.type === "connector.action.reply") (frame.requestId === "paid-model" ? paidReply : reply).resolve(frame);
    if (frame.type === "connector.hello") {
      socket.send(serializeFrame({ type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION,
        nodeId, fence: 0 }));
      hello.resolve(frame);
    }
    if (frame.type === "connector.heartbeat") heartbeat.resolve(frame);
  }));
  const port = await listening;
  if (refuseDial) await closeWebSocketServer(server);
  const input = connectorConfigInput(port, credentialPath, 22, undefined, stateRoot);
  const modelGateway = { mode: "client" as const, relayUrl: "ws://127.0.0.1:18454", clientKeyPath: join(fixtureRoot, "key"), codex: { port: 18455 } };
  const config = configSchema.parse({
    ...input,
    corpus: { canonicalNodeId: "another-node" },
    daemon: { ...input.daemon, nodeId, stateFeedUrl: address.socketUrl },
    ...(paidGateway ? { connector: { ...input.connector, modelGateway } } : {}),
  });
  assert.ok(config.connector);
  const gateway = createModelGateway(config, "fixture-secret", nodeId);
  const served = { answer: "served" as const, route: { label: "paid-work", revision: "a".repeat(64) } };
  if (gateway !== undefined) context.mock.method(gateway, "readPaidModel", () => Promise.resolve(served));
  const claude = join(fixtureRoot, "claude");
  await writeFile(claude, "", { mode: 0o700 });
  const environment = { HOME: fixtureRoot, XDG_CONFIG_HOME: join(fixtureRoot, "config"),
    XDG_STATE_HOME: join(fixtureRoot, "state"), CAIRN_INSTALLED_AGENT_KINDS: "claude", PATH: fixtureRoot };
  const commands: string[] = [];
  const diagnostics: string[] = [];
  const timer = new ManualTimer();
  const uplink = new UplinkTestGuard(context.signal);
  const connector = await buildConnector(config, () => undefined,
    () => Promise.resolve({ kind: "failed", reason: "no codex in this test" }), undefined, undefined, environment, gateway, undefined, {
      ...(missingGitHub ? { windowsGitHubReady: () => true } : {}),
      onDiagnostic: (message, error) => { diagnostics.push(message); uplink.onDiagnostic(message, error); },
      keepaliveTimer: timer,
      agentCli: {
        platform: "darwin",
        ...(process.platform === "win32" ? { resolveCli: fixtureAgentResolution } : {}),
        run: (program, args) => {
          const command = basename(program);
          if (command === "claude" && process.platform !== "win32") assert.equal(program, claude);
          // The count stands for presence checks; the skills list start is not one.
          if (!(command === "muse" && args[0] === "skills" && args[1] === "list")) commands.push(command);
          return Promise.resolve(command === "claude"
            ? commands.filter((item) => item === "claude").length === 1
              ? startupFailure === "timeout" ? { kind: "expired" } : { kind: "spawn-error", code: "EACCES", message: "permission denied" }
              : { kind: "exited", code: 0, stdout: "1.2.3" }
            : { kind: "spawn-error", code: "ENOENT", message: "missing" });
        },
      },
    });
  resources.connector = connector;
  assert.equal(commands.includes("claude"), true, "the first presence check must use the rendered PATH");
  connector.start();
  const controlHello = await uplink.waitFor(hello.promise);
  assert.equal(diagnostics.includes("Windows GitHub lane commands unavailable"), missingGitHub);
  const owner = JSON.parse(await readFile(`${nodeLockPath(stateRoot, nodeId)}.connector-owner.json`, "utf8")) as { ownerId: string };
  assert.ok(owner.ownerId);
  assert.equal(controlHello.memberLaunchId, owner.ownerId);
  assert.equal(Object.hasOwn(controlHello, "agentCliPresence"), false);
  await uplink.until(() => commands.filter((command) => command === "claude").length === 2);
  await uplink.until(() => connector.executionFence.announcedFence === 0);
  control!.send(serializeFrame({ type: "connector.fence", nodeId, fence: 1 }));
  await uplink.until(() => connector.executionFence.highestAcknowledgedFence === 1);
  timer.runDelay(config.connector.uplink.keepaliveIntervalMilliseconds);
  const frame = await uplink.waitFor(heartbeat.promise);
  assert.deepEqual(frame.agentCliPresence, { claude: "present" });
  assert.equal(commands.includes("codex"), false);
  control!.send(serializeFrame({ type: "connector.action.request", requestId: "missing-muse", nodeId, fence: 1, daemonGeneration: 1, budgetMs: 400, action: "agent.start",
    payload: { paneId: "pane-a", name: "agent-a", kind: "muse", args: [] } }));
  assert.deepEqual((await uplink.waitFor(reply.promise)).reason, { code: missingGitHub ? "daemon-refused" : "muse-cli-missing" });
  assert.equal(commands.filter((command) => command === "muse").length, missingGitHub ? 1 : 2);
  if (!paidGateway) return;
  assert.ok((controlHello.capabilities as readonly string[]).includes("agent.paid-model.read"));
  control!.send(serializeFrame({ type: "connector.action.request", requestId: "paid-model", nodeId, fence: 1, daemonGeneration: 1,
    budgetMs: 5_000, action: "agent.paid-model.read", payload: { name: "work", model: "gpt-5.5" } }));
  assert.deepEqual((await uplink.waitFor(paidReply.promise)).result, served);
}

/**
 * A Windows lane starts on the repository's pinned Node and refuses without it. The directory pins the Node
 * running the test and the profile exposes that install where the lookup expects it.
 */
async function pinWindowsLaneNode(context: TestContext, workingDirectory: string): Promise<void> {
  if (process.platform !== "win32") return;
  const version = process.versions.node;
  await writeFile(join(workingDirectory, ".nvmrc"), `${version}\n`);
  const profile = join(workingDirectory, "profile");
  await mkdir(join(profile, ".local"), { recursive: true });
  await linkDirectory(dirname(process.execPath), join(profile, ".local", `node-v${version}-win-x64`));
  const previous = process.env["USERPROFILE"];
  process.env["USERPROFILE"] = profile;
  context.after(() => {
    if (previous === undefined) delete process.env["USERPROFILE"];
    else process.env["USERPROFILE"] = previous;
  });
}

void test("buildConnector sends daemon actions to stateFeedUrl, not clientSocketUrl", {
  timeout: CONNECTOR_TEST_HANG_CEILING_MILLISECONDS,
}, async (context) => {
  for (const releaseOutcome of ["released", "timed out"] as const) {
    await context.test(releaseOutcome, async (context) => {
      const fixtureRoot = await mkdtemp(join(tmpdir(), "cairn-connector-socket-routing-"));
      const apiSocketAddress = socketFixtureAddress(process.platform);
      const clientSocketAddress = socketFixtureAddress(process.platform);
      const apiSocketPath = apiSocketAddress.socketPath;
      const clientSocketPath = clientSocketAddress.socketPath;
      const credentialPath = join(fixtureRoot, "machine.json");
      const stateRoot = join(fixtureRoot, "state");
      const nodeId = "socket-routing-node";
      const daemonRequests: DaemonRequest[] = [];
      const clientSocketChunks: string[] = [];
      const apiServer = daemonServer(daemonRequests);
      const clientServer = captureServer(clientSocketChunks);
      let uplinkServer: WebSocketServer | undefined;
      let controlSocket: WebSocket | undefined;
      const uplinkFrames: Array<Readonly<Record<string, unknown>>> = [];
      let connector: Awaited<ReturnType<typeof buildConnector>> | undefined;
      // A routing test waits for lock release; disk latency must not decide its result.
      const clock = new SteppedClock();
      const closeFixtures = async (): Promise<void> => {
        if (uplinkServer !== undefined) await closeWebSocketServer(uplinkServer);
        await Promise.all([closeUnixServer(apiServer), closeUnixServer(clientServer)]);
        await rm(fixtureRoot, { force: true, recursive: true });
      };
      context.after(async () => { if (existsSync(fixtureRoot)) await closeFixtures(); });

      try {
        await pinWindowsLaneNode(context, fixtureRoot);
        await writeFile(
          credentialPath,
          JSON.stringify({ nodeId, secret: "route-test-secret-16" }),
          "utf8",
        );
        await listenUnixServer(apiServer.server, apiSocketPath);
        await listenUnixServer(clientServer.server, clientSocketPath);
        uplinkServer = new WebSocketServer({ host: LOOPBACK_HOST, port: 0 });
        uplinkServer.on("connection", (socket) => {
          controlSocket = socket;
          socket.on("message", (message) => {
            const frame = JSON.parse(rawDataText(message)) as Readonly<Record<string, unknown>>;
            uplinkFrames.push(frame);
            if (frame.type === "connector.hello") {
              socket.send(serializeFrame({
                type: "connector.hello.ack",
                protocolVersion: CONNECTOR_PROTOCOL_VERSION,
                nodeId,
                fence: 0,
              }));
            }
          });
        });
        const uplinkPort = await listenWebSocketServer(uplinkServer);
        const parsedConfig = configSchema.parse(
          connectorConfigInput(0, credentialPath, 22, undefined, stateRoot),
        );
        assert.ok(parsedConfig.connector);
        const config = {
          ...parsedConfig,
          daemon: {
            ...parsedConfig.daemon,
            stateFeedUrl: apiSocketAddress.socketUrl,
            nodeId,
          },
          connector: {
            ...parsedConfig.connector,
            uplink: {
              ...parsedConfig.connector.uplink,
              url: `ws://${LOOPBACK_HOST}:${String(uplinkPort)}/connector`,
              port: uplinkPort,
              maxBudgetMilliseconds: CONNECTOR_TEST_HANG_CEILING_MILLISECONDS,
            },
            daemon: {
              ...parsedConfig.connector.daemon,
              clientSocketUrl: clientSocketAddress.socketUrl,
            },
          },
        };
        const uplink = new UplinkTestGuard(context.signal);
        connector = await buildConnector(
          config,
          () => undefined,
          () => Promise.resolve({ kind: "failed", reason: "no codex in this test" }),
          async (onCompromised) => {
            const lock = await acquireNodeLock({ stateRoot, nodeId, onCompromised });
            return { path: lock.path, release: () => {
              if (releaseOutcome === "timed out") assert.equal(clock.fireNext(), true);
              return lock.release();
            } };
          },
          undefined, undefined, undefined, new ShutdownBudget(clock), { onDiagnostic: uplink.onDiagnostic },
        );
        connector.start();

        await uplink.until(
          () => daemonRequests.some((request) => request.method === "agent.list")
            && uplinkFrames.some(
              (frame) => frame.type === "connector.feed.status" && frame.status === "feed-available",
            ),
        );
        const activeControlSocket = controlSocket;
        assert.ok(activeControlSocket);
        activeControlSocket.send(serializeFrame({
          type: "connector.fence",
          nodeId,
          fence: 1,
        }));
        await uplink.until(() => uplinkFrames.some((frame) => frame.type === "connector.fence.ack"));
        activeControlSocket.send(serializeFrame({
          type: "connector.action.request",
          requestId: "socket-routing-action",
          nodeId,
          budgetMs: CONNECTOR_TEST_HANG_CEILING_MILLISECONDS,
          fence: 1,
          daemonGeneration: 1,
          action: "workspace.create",
          payload: { workingDirectory: fixtureRoot, label: "socket-routing", profile: null },
        }));

        await uplink.until(
          () => daemonRequests.some((request) => request.method === "workspace.create" && request.params.label === "socket-routing")
            || clientSocketChunks.join("").includes("{"),
        );
        assert.equal(
          daemonRequests.filter((request) =>
            request.method === "workspace.create" && request.params.label === "socket-routing").length,
          1,
          `expected workspace.create on the API socket, client bytes were ${clientSocketChunks.join("")}`,
        );
        assert.equal(clientSocketChunks.join(""), "", "the observer socket received no JSON action");
      } finally {
        const failure = await (async () => {
          try { await connector?.stop(); }
          finally { await closeFixtures(); }
        })().then(() => undefined, (error: unknown) => error);
        assert.equal(apiServer.server.listening, false, "API server closed after stop");
        assert.equal(existsSync(fixtureRoot), false, "fixture removed after stop");
        if (connector !== undefined && releaseOutcome === "timed out") {
          assert.ok(failure instanceof Error);
          assert.equal(failure.message, "lock release timed out");
        } else assert.equal(failure, undefined);
      }
    });
  }
});

void test("a configured herdr session carries the connector's feed and a web spawn, and another session's agent never reaches the sidecar", {
  timeout: CONNECTOR_TEST_HANG_CEILING_MILLISECONDS,
  skip: process.platform === "win32" ? "Windows named pipes have no session directories" : false,
}, async (context) => {
  // Short names: the deepest socket path must fit the 104-byte macOS sun_path limit.
  const herdrDirectory = await mkdtemp(join(tmpdir(), "cairn-hs-"));
  const sessionDirectory = join(herdrDirectory, "sessions", "hl");
  await mkdir(sessionDirectory, { recursive: true });
  const socketUrl = (socketPath: string): string => `unix://${socketPath}`;
  const headlessApiPath = join(sessionDirectory, "herdr.sock");
  const headlessClientPath = join(sessionDirectory, "herdr-client.sock");
  const operatorApiPath = join(herdrDirectory, "herdr.sock");
  const operatorClientPath = join(herdrDirectory, "herdr-client.sock");
  const credentialPath = join(herdrDirectory, "machine.json");
  const stateRoot = join(herdrDirectory, "state");
  const nodeId = "session-node";
  const headlessRequests: DaemonRequest[] = [];
  const operatorRequests: DaemonRequest[] = [];
  const headlessClientChunks: string[] = [];
  const operatorClientChunks: string[] = [];
  const agentRecord = (name: string, paneId: string): Readonly<Record<string, unknown>> => ({
    terminal_id: `term-${name}`,
    agent_status: "idle",
    name,
    pane_id: paneId,
    workspace_id: paneId.split(":")[0],
  });
  // Both sessions use the same pane id, because herdr numbers panes per session.
  const headlessApi = daemonServer(headlessRequests, [agentRecord("headless-lane", "w1:p1")]);
  const operatorApi = daemonServer(operatorRequests, [agentRecord("operator-lane", "w1:p1")]);
  const headlessClient = captureServer(headlessClientChunks);
  const operatorClient = captureServer(operatorClientChunks);
  let uplinkServer: WebSocketServer | undefined;
  let controlSocket: WebSocket | undefined;
  const uplinkFrames: Array<Readonly<Record<string, unknown>>> = [];
  let connector: Awaited<ReturnType<typeof buildConnector>> | undefined;

  try {
    await writeFile(credentialPath, JSON.stringify({ nodeId, secret: "session-test-secret-16" }), "utf8");
    await listenUnixServer(headlessApi.server, headlessApiPath);
    await listenUnixServer(operatorApi.server, operatorApiPath);
    await listenUnixServer(headlessClient.server, headlessClientPath);
    await listenUnixServer(operatorClient.server, operatorClientPath);
    uplinkServer = new WebSocketServer({ host: LOOPBACK_HOST, port: 0 });
    uplinkServer.on("connection", (socket) => {
      controlSocket = socket;
      socket.on("message", (message) => {
        const frame = JSON.parse(rawDataText(message)) as Readonly<Record<string, unknown>>;
        uplinkFrames.push(frame);
        if (frame.type === "connector.hello") {
          socket.send(serializeFrame({
            type: "connector.hello.ack",
            protocolVersion: CONNECTOR_PROTOCOL_VERSION,
            nodeId,
            fence: 0,
          }));
        }
      });
    });
    const uplinkPort = await listenWebSocketServer(uplinkServer);
    const configInput = connectorConfigInput(uplinkPort, credentialPath, 22, undefined, stateRoot);
    const config = configSchema.parse({
      ...configInput,
      daemon: {
        ...configInput.daemon,
        nodeId,
        session: "hl",
        stateFeedUrl: socketUrl(headlessApiPath),
      },
      connector: {
        ...configInput.connector!,
        uplink: { ...configInput.connector!.uplink, maxBudgetMilliseconds: 500 },
        daemon: { ...configInput.connector!.daemon, clientSocketUrl: socketUrl(headlessClientPath) },
      },
    });
    const uplink = new UplinkTestGuard(context.signal);
    connector = await buildConnector(
      config,
      () => undefined,
      () => Promise.resolve({ kind: "failed", reason: "no codex in this test" }),
      undefined, undefined, undefined, undefined, undefined, { onDiagnostic: uplink.onDiagnostic },
    );
    connector.start();

    const feedText = (): string => JSON.stringify(uplinkFrames.filter((frame) => frame.type === "connector.feed"));
    await uplink.until(() => feedText().includes("headless-lane"));
    const activeControlSocket = controlSocket;
    assert.ok(activeControlSocket);
    activeControlSocket.send(serializeFrame({ type: "connector.fence", nodeId, fence: 1 }));
    await uplink.until(() => uplinkFrames.some((frame) => frame.type === "connector.fence.ack"));
    activeControlSocket.send(serializeFrame({
      type: "connector.action.request",
      requestId: "session-spawn",
      nodeId,
      budgetMs: 400,
      fence: 1,
      daemonGeneration: 1,
      action: "workspace.create",
      payload: { workingDirectory: herdrDirectory, label: "session-spawn", profile: null },
    }));
    await uplink.until(
      () => uplinkFrames.some((frame) => frame.type === "connector.action.reply" && frame.requestId === "session-spawn"),
    );

    assert.equal(
      headlessRequests.filter((request) =>
        request.method === "workspace.create" && request.params.label === "session-spawn").length,
      1,
      "the web spawn created its workspace in the configured session",
    );
    assert.deepEqual(operatorRequests, [], "the other session's daemon was never asked anything");
    assert.equal(operatorApi.sockets.size + operatorClient.sockets.size, 0, "no connection reached the other session");
    assert.equal(operatorClientChunks.join(""), "");
    assert.doesNotMatch(feedText(), /operator-lane/u, "the other session's agent never reached the uplink");
  } finally {
    await connector?.stop();
    if (uplinkServer !== undefined) {
      await closeWebSocketServer(uplinkServer);
    }
    await closeUnixServer(headlessApi);
    await closeUnixServer(operatorApi);
    await closeUnixServer(headlessClient);
    await closeUnixServer(operatorClient);
    await rm(herdrDirectory, { force: true, recursive: true });
  }
});

void test("connector directory listing uses the configured connector root", async () => {
  const root = await mkdtemp(join(tmpdir(), "cairn-connector-config-root-"));
  try {
    const resolvedRoot = await realpath(root);
    await mkdir(join(root, "child"));
    const config = configSchema.parse(connectorConfigInput(0, "/credentials/machine.json", 20, root));
    const listing = createConnectorDirectoryListing(config, "credential-node");
    const response = await listing.list({
      type: "directory.list",
      requestId: "config-directory-list",
      nodeId: "credential-node",
      relativePath: "",
    });
    assert.equal(response.type, "directory.listing");
    assert.equal("absolutePath" in response, true);
    if (response.type === "directory.listing" && "absolutePath" in response) {
      assert.deepEqual(response.directories, [{ name: "child", relativePath: "child" }]);
      assert.equal(response.absolutePath, resolvedRoot);
    }
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

async function assertRestartRefused(
  restartPromise: Promise<NodeLock>,
  expectedError: RegExp,
): Promise<void> {
  let restartLock: NodeLock;
  try {
    restartLock = await restartPromise;
  } catch (error: unknown) {
    assert.match(error instanceof Error ? error.message : String(error), expectedError);
    return;
  }
  await restartLock.release();
  assert.fail("the restart should have refused to signal the recorded pid");
}

function waitForChildSpawn(child: ChildProcess): Promise<void> {
  if (child.pid !== undefined) {
    return Promise.resolve();
  }
  return new Promise<void>((resolveSpawned, rejectSpawned) => {
    child.once("spawn", resolveSpawned);
    child.once("error", rejectSpawned);
  });
}

function waitForOutput(
  child: ChildProcess,
  condition: () => boolean,
  errorOutput: () => string,
): Promise<void> {
  if (condition()) {
    return Promise.resolve();
  }
  return new Promise<void>((resolveOutput, rejectOutput) => {
    const checkOutput = (): void => {
      if (condition()) {
        child.stdout?.off("data", checkOutput);
        child.off("close", childClosed);
        resolveOutput();
      }
    };
    const childClosed = (code: number | null, signal: NodeJS.Signals | null): void => {
      child.stdout?.off("data", checkOutput);
      rejectOutput(new Error(
        `connector restart probe exited before readiness (code=${String(code)}, signal=${String(signal)}, stderr=${errorOutput()})`,
      ));
    };
    child.stdout?.on("data", checkOutput);
    child.once("close", childClosed);
    checkOutput();
  });
}

function replacementOwnerAfterSupervisor(): () => Promise<Readonly<{
  pid: number;
  entrypoint: string;
  ownerId: string;
  cwd: string;
  startTime: string;
  commandLine: string;
}> | undefined> {
  let ownerReadCount = 0;
  const replacementStartTime = new Date(Date.now() + 1_000).toISOString();
  return () => {
    ownerReadCount += 1;
    if (ownerReadCount === 1) {
      return Promise.resolve(undefined);
    }
    return Promise.resolve({
      pid: process.pid,
      entrypoint: resolve(fileURLToPath(import.meta.url)),
      ownerId: "supervisor-replacement-owner",
      cwd: process.cwd(),
      startTime: replacementStartTime,
      commandLine: "test supervisor replacement",
    });
  };
}

function impostorCommandLine(argumentsList: readonly string[], entrypoint: string): string {
  const commandName = argumentsList[0];
  if (commandName === undefined) {
    assert.fail("impostor fixture needs a command name");
  }
  if (commandName === "node") {
    return `node ${argumentsList[1] ?? ""}`;
  }
  return `${commandName} ${entrypoint}`;
}

/** A sidecar that refuses every upgrade as revoked, which is what the far end of a removal looks like. */
async function revokingSidecar(until: Promise<void>): Promise<Readonly<{ server: Server; port: number }>> {
  const server = createServer((_request, response) => {
    response.writeHead(404).end();
  });
  server.on("upgrade", (_request, socket) => {
    const rejected = socket as unknown as { write(text: string): void; destroy(): void };
    void until.then(() => {
      rejected.write(
        `HTTP/1.1 403 Forbidden\r\n${FLEET_REFUSAL_HEADER}: ${FLEET_REFUSAL_REVOKED}\r\nConnection: close\r\n\r\n`,
      );
      rejected.destroy();
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("the revoking sidecar is not listening on a network address");
  }
  return { server, port: address.port };
}

void test("a revoked connector exits 3 after printing the typed reason", async () => {
  const hostFaultReported = Promise.withResolvers<void>();
  const { server, port } = await revokingSidecar(hostFaultReported.promise);
  const configHome = await realpath(await mkdtemp(join(tmpdir(), "cairn-connector-revoked-")));
  try {
    await mkdir(join(configHome, "cairn"), { recursive: true });
    const credentialPath = join(configHome, "machine.json");
    await writeFile(
      credentialPath,
      JSON.stringify({ nodeId: "node-1", secret: "node-1-secret-value-here" }),
      "utf8",
    );
    await writeFile(
      join(configHome, "cairn", "config.json"),
      JSON.stringify({ ...connectorConfigInput(port, credentialPath, 20, undefined, configHome), tunnel: { name: "cairn", uplinkHostname: ["uplink", "example", "invalid"].join(".") } }),
      "utf8",
    );
    const environment = { ...process.env, XDG_CONFIG_HOME: configHome, XDG_STATE_HOME: join(configHome, "state") };
    await writeHostFault("new-host", 3, environment);

    const executable = join(packageRoot, "dist", "bin.js");
    const running = runFile("node", [executable], {
      env: environment,
      // Bounded, because a connector that never learns it was revoked dials forever and would
      // otherwise hold this whole test file open rather than failing.
      timeout: CONNECTOR_TEST_HANG_CEILING_MILLISECONDS,
      windowsHide: true,
    });
    let reported = "";
    running.child.stderr?.on("data", (chunk) => {
      reported += String(chunk);
      if (reported.includes("hasn't taken the report that this machine stopped as host")) hostFaultReported.resolve();
    });
    const failure = await running.then(
      () => undefined,
      (error: unknown) => error as { code?: number; signal?: string | null; stderr?: string },
    );

    assert.ok(failure !== undefined, "a revoked connector does not exit successfully");
    assert.equal(
      failure.signal ?? undefined,
      undefined,
      "it exited on its own rather than being killed by the deadline",
    );
    assert.equal(failure.code, CONNECTOR_REVOKED_EXIT_CODE);
    assert.doesNotMatch(failure.stderr ?? "", /shutdown deadline/u);
    assert.match(failure.stderr ?? "", /ConnectorRevokedError/u);
    assert.match(failure.stderr ?? "", new RegExp(FLEET_REFUSAL_REVOKED, "u"));
    assert.match(
      failure.stderr ?? "",
      /^cairn-connector: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z the sidecar refused the dial with HTTP 403$/mu,
      "a diagnostic line carries the UTC time it was written",
    );
  } finally {
    hostFaultReported.resolve();
    await rm(configHome, { force: true, recursive: true });
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
});

function connectorConfigInput(
  uplinkPort: number,
  credentialPath: string,
  protocolVersion = 20,
  spawnRoot?: string,
  // A real connector process takes its node lock under this root, so a test that starts one has to
  // point it somewhere writable rather than at the unwritable default.
  stateRoot = "/connector-state",
): CairnConfigInput {
  return {
    ...baseConfigInput(),
    connector: {
      paths: spawnRoot === undefined ? { stateRoot } : { stateRoot, spawnRoot },
      uplink: {
        url: `ws://127.0.0.1:${uplinkPort}/connector`,
        bindHost: "127.0.0.1",
        port: uplinkPort,
        credentialPath,
        helloTimeoutMilliseconds: 5_000,
        keepaliveIntervalMilliseconds: 25_000,
        keepaliveTimeoutMilliseconds: 10_000,
        reconnectInitialDelayMilliseconds: 50,
        reconnectMaxDelayMilliseconds: 50,
      },
      daemon: {
        clientSocketUrl: "unix:///daemon-client-socket",
        protocolVersion,
        forkCommit: "8504e5cf4fd5cc0cbe7558fd730be42f6fab3dc8",
        helloTimeoutMilliseconds: 5_000,
        maxFrameBytes: 4_194_304,
      },
      session: {
        defaultGeometryWidth: 120,
        defaultGeometryHeight: 40,
        maxPendingFrames: 256,
        maxPendingBytes: 1_048_576,
        reobserveBudget: 8,
        reobserveWindowMilliseconds: 60_000,
        baselineTimeoutMilliseconds: 5_000,
      },
    },
  };
}

void test("the config's codexGatewayImage reaches the gateway machine's key admin", async () => {
  const containers = { claude: "gw-teamclaude", codex: "gw-codex-lb" };
  const imageId = `sha256:${"c".repeat(64)}`;
  // A file stands where the key records' folder would, so an accepted image stops there, before any PowerShell or write.
  const stateRoot = join(fileURLToPath(import.meta.url), "state");
  const windowsPrivacy = { makePrivateDirectory: () => Promise.resolve(false), fileIsPrivate: () => Promise.resolve(false), writePrivateFile: () => Promise.resolve(false) };
  const modelGateway = { mode: "gateway" as const, relayUrl: "wss://127.0.0.1", clientKeyPath: join(stateRoot, "client-key"), codex: { port: 2455 } };
  for (const [codexGatewayImage, code] of [[imageId, "gateway-key-unwritable"], [undefined, "gateway-container-mismatch"]] as const) {
    const fake = new FakeBalancers(containers);
    fake.containerInspect.codex = [fake.containerId("codex"), true, "codex-lb:local", imageId].map((field) => JSON.stringify(field)).join(" ") + "\n";
    fake.imageInspect.codex = "[]\n";
    const input = connectorConfigInput(0, "/credentials/machine.json", 20, undefined, stateRoot);
    const config = configSchema.parse({ ...input, connector: { ...input.connector, modelGateway, ...(codexGatewayImage === undefined ? {} : { codexGatewayImage }) } });
    const gateway = createModelGateway(config, "fixture-secret", "gateway", { clock: new SteppedClock(), windowsPrivacy, keyAdmin: { docker: fake.docker, containers } });
    const issued = await gateway!.keys.issue("alpha");
    assert.equal(issued.kind === "refused" ? issued.code : issued.kind, code);
  }
});

void test("createModelGateway treats a missing install record as nothing installed during key reconcile", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-no-install-record-")));
  const previous = { HOME: process.env.HOME, XDG_STATE_HOME: process.env.XDG_STATE_HOME };
  process.env.HOME = root;
  delete process.env.XDG_STATE_HOME;
  try {
    const input = connectorConfigInput(0, join(root, "credential.json"), 20, undefined, join(root, "state"));
    const config = configSchema.parse({ ...input, connector: { ...input.connector,
      modelGateway: { mode: "gateway", relayUrl: "wss://127.0.0.1", clientKeyPath: join(root, "key"), codex: { port: 2455 } } } });
    const gateway = createModelGateway(config, "fixture-secret", "gateway", { clock: new SteppedClock(), keyAdmin: { docker: () => Promise.resolve({ exitCode: 1, stdout: "" }) } });
    const reconciled = await gateway!.keys.reconcile(["gateway"], 1);
    assert.deepEqual(reconciled.kind === "ok" ? reconciled.value.expected : reconciled, ["codex"]);
  } finally {
    if (previous.HOME === undefined) delete process.env.HOME; else process.env.HOME = previous.HOME;
    if (previous.XDG_STATE_HOME === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = previous.XDG_STATE_HOME;
    await rm(root, { recursive: true, force: true });
  }
});

void test("the trust seeder completes onboarding only with a Claude gateway", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-seeder-gate-")));
  const previousHome = process.env.HOME;
  const previousProfile = process.env.USERPROFILE;
  const previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
  const previousLocalAppData = process.env.LOCALAPPDATA;
  delete process.env.CLAUDE_CONFIG_DIR;
  try {
    for (const gateway of [false, true]) {
      const home = join(root, gateway ? "gateway" : "local");
      const spawnRoot = join(home, "lanes");
      await mkdir(spawnRoot, { recursive: true });
      process.env.HOME = home;
      process.env.USERPROFILE = home;
      process.env.LOCALAPPDATA = home;
      assert.equal(homedir(), home);
      const input = connectorConfigInput(0, join(root, "credential.json"), 20, spawnRoot);
      const config = configSchema.parse({ ...input, connector: { ...input.connector,
        ...(gateway ? { modelGateway: { mode: "client", relayUrl: "ws://127.0.0.1:18454",
          clientKeyPath: join(root, "key"), claude: { port: 18456, caCertPath: join(root, "ca.pem") } } } : {}),
      } });
      assert.equal(await createTrustSeeder(config)({ kind: "claude", workingDirectory: spawnRoot }), "seeded");
      const saved = JSON.parse(await readFile(join(home, ".claude.json"), "utf8")) as Record<string, unknown>;
      assert.equal(saved.hasCompletedOnboarding, gateway ? true : undefined);
      const receipt = receiptPath(process.env, process.platform);
      assert.ok(receipt !== undefined && receipt.startsWith(home), `receipt at ${receipt}`);
      assert.match(await readFile(receipt, "utf8"), /"kind":"agent-trust"/u);
      const elsewhere = join(home, "elsewhere");
      await mkdir(join(home, ".codex"), { recursive: true });
      await writeFile(join(home, ".codex", "config.toml"), `[projects.${JSON.stringify(elsewhere)}]\ntrust_level = "trusted"\n`);
      const seed = createTrustSeeder(config);
      assert.equal(await seed({ kind: "codex", workingDirectory: elsewhere }), "outside-spawn-root");
      assert.equal(await seed({ kind: "codex", workingDirectory: elsewhere, readTrusted: true }), "already-trusted");
      const paneCodexHome = join(home, "pane-codex");
      await mkdir(paneCodexHome);
      const paneConfig = join(paneCodexHome, "config.toml");
      await writeFile(paneConfig, `[projects.${JSON.stringify(elsewhere)}]\ntrust_level = "untrusted"\n`);
      const paneRequest = { kind: "codex", workingDirectory: elsewhere, readTrusted: true, checkOnly: true, codexHome: paneCodexHome } as const;
      assert.equal(await seed(paneRequest), "outside-spawn-root");
      await writeFile(paneConfig, `[projects.${JSON.stringify(elsewhere)}]\ntrust_level = "trusted"\n`);
      assert.equal(await seed(paneRequest), "already-trusted");
    }
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousProfile;
    if (previousConfigDir !== undefined) process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
    if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = previousLocalAppData;
    await rm(root, { recursive: true, force: true });
  }
});

void test("the trust seeder writes Claude trust into the inherited CLAUDE_CONFIG_DIR", async context => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-seeder-config-dir-")));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, LOCALAPPDATA: process.env.LOCALAPPDATA };
  context.after(async () => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  const trustFile = async (folder: string): Promise<unknown> => {
    try {
      return JSON.parse(await readFile(join(folder, ".claude.json"), "utf8"));
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
      throw error;
    }
  };
  const rows = [
    { name: "absolute", configDir: (account: string) => account, outcome: "seeded", trusted: "account" },
    { name: "bypass", configDir: (account: string) => account, outcome: "seeded", trusted: "account", bypass: true },
    { name: "existing bypass setting", configDir: (account: string) => account, outcome: "seeded", trusted: "account", bypass: true, existing: false },
    { name: "default bypass config", configDir: () => undefined, outcome: "seeded", trusted: "home", bypass: true },
    { name: "unset", configDir: () => undefined, outcome: "seeded", trusted: "home" },
    { name: "empty", configDir: () => "", outcome: "seeded", trusted: "home" },
  ] as const;
  for (const row of rows) {
    const home = join(root, row.name);
    const account = join(home, "account");
    const workingDirectory = join(home, "lanes", "Project");
    await mkdir(workingDirectory, { recursive: true });
    await mkdir(account);
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.LOCALAPPDATA = home;
    const configDir = row.configDir(account);
    if (configDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = configDir;
    const config = configSchema.parse(connectorConfigInput(0, join(root, "credential.json"), 20, join(home, "lanes")));
    const bypass = "bypass" in row;
    const settingsDirectory = configDir || join(home, ".claude");
    const settingsPath = join(settingsDirectory, "settings.json");
    const initialSettings = { language: "English", ...("existing" in row ? { skipDangerousModePermissionPrompt: row.existing } : {}) };
    await mkdir(settingsDirectory, { recursive: true });
    await writeFile(settingsPath, JSON.stringify(initialSettings));
    const request = { kind: "claude", workingDirectory, permissionMode: bypass ? "bypass" as const : "default" as const };
    assert.equal(await createTrustSeeder(config)(request), row.outcome, row.name);
    assert.deepEqual(JSON.parse(await readFile(settingsPath, "utf8")), {
      ...initialSettings, ...(bypass && !("existing" in row) ? { skipDangerousModePermissionPrompt: true } : {}),
    }, row.name);
    if (configDir) assert.equal(existsSync(join(home, ".claude", "settings.json")), false, row.name);
    const key = process.platform === "win32" ? workingDirectory.replaceAll("\\", "/") : workingDirectory;
    const entry = { projects: { [key]: { hasTrustDialogAccepted: true } } };
    assert.deepEqual(await trustFile(account), row.trusted === "account" ? entry : "absent", row.name);
    assert.deepEqual(await trustFile(home), row.trusted === "home" ? entry : "absent", row.name);
    const receipt = receiptPath(process.env, process.platform);
    assert.ok(receipt !== undefined && receipt.startsWith(home), `${row.name}: receipt at ${receipt}`);
    assert.match(await readFile(receipt, "utf8"), /"kind":"agent-trust"/u, row.name);
  }
});

void test("a pinned Claude resume seeds the policy's configured trust file", async context => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "cairn-pinned-trust-")));
  context.after(() => rm(home, { recursive: true, force: true }));
  const spawnRoot = join(home, "lanes");
  const workingDirectory = join(spawnRoot, "Project");
  const claudeConfig = join(home, "account");
  await mkdir(workingDirectory, { recursive: true });
  await mkdir(claudeConfig);
  const defaultTrust = join(home, ".claude.json");
  await writeFile(defaultTrust, "{}");
  const config = configSchema.parse(connectorConfigInput(0, join(home, "credential.json"), 20, spawnRoot));
  const seed = createTrustSeeder(config);
  const environment = { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: claudeConfig, LOCALAPPDATA: home };
  const request = { kind: "claude", workingDirectory, pinnedClaudeEnvironment: environment };
  assert.equal(await seed(request), "seeded");
  const settingsPath = join(claudeConfig, "settings.json");
  assert.equal(existsSync(settingsPath), false);
  assert.equal(await seed({ ...request, permissionMode: "bypass" }), "seeded");
  assert.deepEqual(JSON.parse(await readFile(settingsPath, "utf8")), { skipDangerousModePermissionPrompt: true });
  assert.equal(existsSync(join(home, ".claude", "settings.json")), false);
  const configuredTrust: unknown = JSON.parse(await readFile(join(claudeConfig, ".claude.json"), "utf8"));
  const key = process.platform === "win32" ? workingDirectory.replaceAll("\\", "/") : workingDirectory;
  assert.deepEqual(configuredTrust, { projects: { [key]: { hasTrustDialogAccepted: true } } });
  assert.equal(await readFile(defaultTrust, "utf8"), "{}");
});

void test("createTrustSeeder trusts Muse and Gemini launches strictly inside spawnRoot without writing a receipt", async context => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-muse-trust-bin-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const spawnRoot = join(home, "spawn");
  const workspace = join(spawnRoot, "project");
  const outside = join(root, "outside");
  await mkdir(workspace, { recursive: true });
  await mkdir(outside, { recursive: true });
  const previousHome = process.env.HOME;
  const previousProfile = process.env.USERPROFILE;
  const previousLocalAppData = process.env.LOCALAPPDATA;
  const previousXdgState = process.env.XDG_STATE_HOME;
  const stateHome = join(root, "state");
  await mkdir(stateHome, { recursive: true });
  try {
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.LOCALAPPDATA = stateHome;
    process.env.XDG_STATE_HOME = stateHome;
    const config = configSchema.parse(connectorConfigInput(0, join(root, "credential.json"), 20, spawnRoot));
    const seed = createTrustSeeder(config);
    assert.equal(await seed({ kind: "muse", workingDirectory: workspace }), "seeded");
    assert.equal(await seed({ kind: "muse", workingDirectory: spawnRoot }), "outside-spawn-root");
    assert.equal(await seed({ kind: "muse", workingDirectory: outside }), "outside-spawn-root");
    assert.equal(await seed({ kind: "muse", workingDirectory: home }), "not-applicable");
    assert.equal(await seed({ kind: "gemini", workingDirectory: workspace }), "seeded");
    await assert.rejects(readdir(join(home, ".gemini")), { code: "ENOENT" });
    const stateEntries = await readdir(stateHome);
    assert.deepEqual(stateEntries, []);
  } finally {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    if (previousProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = previousProfile;
    if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = previousLocalAppData;
    if (previousXdgState === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = previousXdgState;
  }
});

void test("corpus MCP paths named through the release link are read from the connector's own release", () => {
  const release = realpathSync(fileURLToPath(new URL("../../../", import.meta.url)));
  const throughLink = join(dirname(release), "current", "packages", "mcp", "dist", "server.mjs");
  const input = connectorConfigInput(0, "/credentials/machine.json");
  const command = { nodePath: process.execPath, serverPath: throughLink };
  const connector = requireConnectorConfig(configSchema.parse({ ...input, connector: { ...input.connector!, corpusMcpHost: command, corpusPublisher: command } }));
  assert.equal(connector.corpusMcpHost?.serverPath, join(release, "packages", "mcp", "dist", "server.mjs"));
  assert.equal(connector.corpusPublisher?.serverPath, join(release, "packages", "mcp", "dist", "server.mjs"));
  const elsewhere = join(release, "packages", "mcp", "dist", "server.mjs");
  const unchanged = requireConnectorConfig(configSchema.parse({ ...input, connector: { ...input.connector!, corpusMcpHost: { ...command, serverPath: elsewhere } } }));
  assert.equal(unchanged.corpusMcpHost?.serverPath, elsewhere);
  assert.equal(unchanged.corpusPublisher, undefined);
});

void test("Gemini gateway refuses to construct an inherited-environment ACP client", async () => {
  const diagnostics = () => assert.fail("Gateway ACP must refuse before initializing");
  await assert.rejects(createGeminiAcpClient("/", diagnostics, { CAIRN_AGY_PATH: "/fixture/agy" }, {
    accepted: true, flags: [], managedRoute: { label: "Gemini gateway", revision: "fixture" },
    childEnv: geminiChildEnvironment("http://127.0.0.1:18470"), verify: () => Promise.resolve(undefined),
  }), { message: "Gemini gateway ACP unavailable" });
});

void test("a gateway Gemini ACP child gets the route's flags ahead of the subcommand", {
  skip: process.platform !== "darwin" && process.platform !== "linux",
}, async context => {
  const root = await mkdtemp(join(tmpdir(), "cairn-acp-flags-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const seen = join(root, "argv");
  // Node stands in for agy: it runs the leading flags and records whatever follows them.
  const record = `require("node:fs").writeFileSync(${JSON.stringify(seen)}, JSON.stringify(process.argv.slice(1)))`;
  const client = await createGeminiAcpClient(root, () => {}, { CAIRN_AGY_PATH: process.execPath, HOME: root }, {
    accepted: true, flags: ["-e", record, "--"], managedRoute: { label: "Gemini gateway", revision: "fixture" },
    childEnv: geminiChildEnvironment("http://127.0.0.1:18470"), verify: () => Promise.resolve(undefined),
  }, { readHelp: () => Promise.resolve("--cli_dir_name") });
  await assert.rejects(client.call({ method: "initialize", params: {}, remainingMs: () => CONNECTOR_TEST_HANG_CEILING_MILLISECONDS,
    signal: context.signal }));
  await client.stopAndWaitForExit();
  assert.deepEqual(JSON.parse(await readFile(seen, "utf8")), ["acp", "--cli_dir_name=cairn-acp"]);
});

void test("a Gemini list client reads from Cairn's own agy folder, with no route and no key", {
  skip: process.platform !== "darwin" && process.platform !== "linux",
}, async context => {
  const root = await mkdtemp(join(tmpdir(), "cairn-acp-list-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const started: (readonly string[])[] = [];
  const environments: NodeJS.ProcessEnv[] = [];
  const inherited = { HOME: root, GOOGLE_API_KEY: "a-key-of-this-shell", GEMINI_API_KEY: "another-key-of-this-shell", HTTPS_PROXY: "http://127.0.0.1:8" };
  const client = await createGeminiAcpClient(root, () => {}, inherited, undefined, { listing: true,
    readHelp: () => Promise.resolve("--cli_dir_name"),
    startChild: (args, env) => { started.push(args); environments.push(env); throw new Error("no child in this test"); } });
  await assert.rejects(client.call({ method: "session/list", params: {}, remainingMs: () => CONNECTOR_TEST_HANG_CEILING_MILLISECONDS,
    signal: context.signal }));
  await client.stopAndWaitForExit();
  assert.deepEqual(started, [["acp", "--cli_dir_name=cairn-acp"]]);
  assert.deepEqual(environments, [{ HOME: root, GOOGLE_GEMINI_BASE_URL: "http://127.0.0.1:9", GEMINI_API_KEY: "cairn-gateway-placeholder",
    NO_PROXY: "localhost,127.0.0.1,::1", no_proxy: "localhost,127.0.0.1,::1" }]);
});

void test("a Gemini list on Windows runs the installed agy a gateway call runs", async context => {
  const root = await mkdtemp(join(tmpdir(), "cairn-acp-win-list-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const installed = join(root, "AppData", "Local", "agy", "bin", "agy.exe");
  await mkdir(dirname(installed), { recursive: true });
  await copyFile(process.execPath, installed);
  const started: string[] = [];
  const client = await createGeminiAcpClient(root, () => {}, { HOME: root, USERPROFILE: root }, undefined, { listing: true, platform: "win32",
    resolveAgy: () => Promise.resolve(installed), readHelp: () => Promise.resolve("--cli_dir_name"),
    windowsPrivacy: { fileIsPrivate: () => Promise.resolve(true), makePrivateDirectory: () => Promise.resolve(true) },
    startChild: (_args, _env, executable) => { started.push(executable); throw new Error("no child in this test"); } });
  await assert.rejects(client.call({ method: "initialize", params: {}, signal: context.signal, remainingMs: () => CONNECTOR_TEST_HANG_CEILING_MILLISECONDS }));
  await client.stopAndWaitForExit();
  assert.deepEqual(started, [await realpath(installed)]);
});

void test("agy's help probe ends when the list it runs for is aborted", async () => {
  await assert.rejects(readAgyAcpHelp(process.execPath, {}, AbortSignal.abort()), { name: "AbortError" });
});

void test("Gemini ACP preserves the route change refusal before creating a child", {
  skip: process.platform !== "darwin" && process.platform !== "linux",
}, async () => {
  const cause = "Gemini gateway route changed" as const;
  const diagnostics = () => assert.fail("Gateway ACP must refuse before initializing");
  await assert.rejects(createGeminiAcpClient("/", diagnostics, { CAIRN_AGY_PATH: process.execPath }, {
    accepted: true, flags: [], managedRoute: { label: "Gemini gateway", revision: "fixture" },
    childEnv: geminiChildEnvironment("http://127.0.0.1:18470"), verify: () => Promise.resolve(cause),
  }), { message: cause });
});

void test("a connector records its start through the System32 Windows PowerShell even when PATH names no folder that holds it", { skip: process.platform !== "win32" }, async (context) => {
  const stateRoot = await mkdtemp(join(tmpdir(), "cairn-record-identity-"));
  context.after(() => rm(stateRoot, { recursive: true, force: true }));
  const lock = await acquireNodeLock({ stateRoot, nodeId: "empty-path", onCompromised: (error) => assert.fail(error.message) });
  await withEmptyPath(context);
  const recorded = await recordConnectorProcess(lock, fileURLToPath(import.meta.url));
  const owner = JSON.parse(await readFile(`${recorded.path}.connector-owner.json`, "utf8")) as Readonly<{ pid: number }>;
  await recorded.release();
  assert.equal(owner.pid, process.pid);
});

void test("a Windows supervisor check runs the System32 Windows PowerShell even when PATH names no folder that holds it", { skip: process.platform !== "win32" }, async (context) => {
  const input = connectorConfigInput(0, "/credentials/machine.json");
  const config = configSchema.parse({ ...input, connector: { ...input.connector, supervisor: { kind: "windows-task", taskName: "cairn-absent-supervisor-check" } } });
  await withEmptyPath(context);
  let started = false;
  const outcome = await restartConnector(config, {
    platform: "win32",
    nodeId: "absent-supervisor",
    runSupervisor: () => assert.fail("a task that does not exist must not be restarted"),
    startConnector: () => { started = true; return Promise.resolve(); },
  });
  assert.deepEqual([outcome, started], ["foreground", true]);
});

void test("a gateway `agy acp` runs from a settings folder of Cairn's own, and the own sign-in does not", {
  timeout: CONNECTOR_TEST_HANG_CEILING_MILLISECONDS,
}, async context => {
  const home = await mkdtemp(join(tmpdir(), "cairn-acp-folder-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  const environment = { CAIRN_AGY_PATH: process.execPath, HOME: home, USERPROFILE: home };
  const folder = join(home, ".gemini", "antigravity-cli", "cairn-acp");
  const settings = join(folder, "settings.json");
  const route = { accepted: true, flags: ["--no-server"], managedRoute: { label: "Gemini gateway", revision: "fixture" },
    childEnv: geminiChildEnvironment("http://127.0.0.1:18470"), verify: () => Promise.resolve(undefined) } as const;
  const started: (readonly string[])[] = [];
  let isPrivate = true;
  const windowsPrivacy = { fileIsPrivate: () => Promise.resolve(true), makePrivateDirectory: () => Promise.resolve(isPrivate) };
  const said: string[] = [];
  const open = async (gateway: typeof route | undefined, help = "  --cli_dir_name  Subdirectory") => {
    const client = await createGeminiAcpClient(home, message => { said.push(message); }, environment, gateway, { platform: "linux", windowsPrivacy,
      readHelp: () => Promise.resolve(help), startChild: args => { started.push(args); throw new Error("no child"); } });
    await assert.rejects(client.call({ method: "initialize", params: {}, signal: context.signal,
      remainingMs: () => CONNECTOR_TEST_HANG_CEILING_MILLISECONDS }));
  };
  await open(undefined);
  assert.deepEqual(started.pop(), ["acp"]);
  assert.equal(existsSync(join(home, ".gemini")), false);
  await mkdir(join(folder, "log"), { recursive: true });
  for (let day = 1; day <= 7; day++) await writeFile(join(folder, "log", `acp-server-2026010${day}_000000-1.log`), "");
  await writeFile(settings, "{}");
  await open(route);
  assert.deepEqual(started.pop(), ["--no-server", "acp", "--cli_dir_name=cairn-acp"]);
  assert.deepEqual(JSON.parse(await readFile(settings, "utf8")), { modelProvider: "gemini" });
  assert.deepEqual((await readdir(join(folder, "log"))).sort().map(name => name.slice(11, 19)),
    ["20260103", "20260104", "20260105", "20260106", "20260107"]);
  await assert.rejects(open(route, "Usage of acp"), { message: "Update Cairn to use this agy version." });
  // Only Windows asks for the access list, and a folder it can't make private is not written.
  if (process.platform === "win32") {
    isPrivate = false;
    await writeFile(settings, "{}");
    await assert.rejects(open(route), { message: "Cairn could not write agy's gateway settings." });
    assert.equal(await readFile(settings, "utf8"), "{}");
    isPrivate = true;
  }
  // A folder where the file belongs cannot be written over.
  await rm(settings);
  await mkdir(join(settings, "held"), { recursive: true });
  await assert.rejects(open(route), { message: "Cairn could not write agy's gateway settings." });
  assert.deepEqual(started, []);
  // The refusal names no folder, so the log does.
  assert.ok(said.some(message => message.includes(folder)), said.join("\n"));
});

void test("a gateway `agy acp` on Windows runs only the installed agy, found by the resolver", {
  skip: process.platform !== "win32", timeout: CONNECTOR_TEST_HANG_CEILING_MILLISECONDS,
}, async context => {
  const root = await mkdtemp(join(tmpdir(), "cairn-acp-windows-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const installed = join(root, "AppData", "Local", "agy", "bin", "agy.exe");
  await mkdir(dirname(installed), { recursive: true });
  await copyFile(process.execPath, installed);
  const route = { accepted: true, flags: [], managedRoute: { label: "Gemini gateway", revision: "fixture" },
    childEnv: geminiChildEnvironment("http://127.0.0.1:18470"), verify: () => Promise.resolve(undefined) } as const;
  const asked: string[] = [];
  const started: (readonly string[])[] = [];
  const create = (found: string) => createGeminiAcpClient(root, () => {}, { HOME: root, USERPROFILE: root }, route,
    { resolveAgy: () => Promise.resolve(found), windowsPrivacy: { fileIsPrivate: () => Promise.resolve(true), makePrivateDirectory: () => Promise.resolve(true) },
      readHelp: executable => { asked.push(executable); return Promise.resolve("--cli_dir_name"); },
      startChild: (args, _env, executable) => { started.push([executable, ...args]); throw new Error("no child"); } });
  const client = await create(installed);
  await assert.rejects(client.call({ method: "initialize", params: {}, signal: context.signal, remainingMs: () => CONNECTOR_TEST_HANG_CEILING_MILLISECONDS }));
  assert.deepEqual(asked, [installed]);
  assert.deepEqual(started, [[installed, "acp", "--cli_dir_name=cairn-acp"]]);
  await assert.rejects(create(process.execPath), { message: "Install Antigravity in its default folder." });
});

void test("agy's ACP folder on Windows is proven private once for each connector start", {
  skip: process.platform !== "win32", timeout: CONNECTOR_TEST_HANG_CEILING_MILLISECONDS,
}, async context => {
  const root = await mkdtemp(join(tmpdir(), "cairn-acp-once-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, ".gemini", "antigravity-cli", "cairn-acp");
  // The settings as an earlier connector left them, written for a throwaway home.
  const earlier = join(root, "earlier");
  assert.equal(await prepareGeminiAcpFolder({ USERPROFILE: earlier }, () => {},
    { makePrivateDirectory: path => mkdir(path, { recursive: true }).then(() => true), fileIsPrivate: () => Promise.resolve(true) }), true);
  await mkdir(folder, { recursive: true });
  await copyFile(join(earlier, ".gemini", "antigravity-cli", "cairn-acp", "settings.json"), join(folder, "settings.json"));
  let isPrivate = false;
  const asked: string[] = [];
  const prepare = () => prepareGeminiAcpFolder({ USERPROFILE: root }, () => {}, {
    makePrivateDirectory: () => { asked.push("folder"); return Promise.resolve(true); },
    fileIsPrivate: () => { asked.push("settings"); return Promise.resolve(isPrivate); } });
  // Settings that stand but that another account may write are refused.
  assert.equal(await prepare(), false);
  isPrivate = true;
  assert.equal(await prepare(), true);
  assert.equal(await prepare(), true);
  assert.deepEqual(asked, ["folder", "settings", "folder", "settings"]);
});

void test("agy's help counts only when the call ended cleanly", { timeout: CONNECTOR_TEST_HANG_CEILING_MILLISECONDS }, async context => {
  const root = await mkdtemp(join(tmpdir(), "cairn-acp-help-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  // Node stands in for agy: the preloaded file prints the help and ends before `acp` is looked up.
  const help = async (end: string) => {
    const preload = join(root, "help.cjs");
    await writeFile(preload, `require("node:fs").writeSync(2, "Usage of acp"); ${end}`);
    return await readAgyAcpHelp(process.execPath, { ...process.env, NODE_OPTIONS: `--require "${preload.replaceAll("\\", "/")}"` });
  };
  assert.equal(await help("process.exit(0);"), "Usage of acp");
  await assert.rejects(help("process.exit(3);"), { code: 3 });
});

void test("the approval switch is offered and built on every host system", async () => {
  const config = {
    connector: { uplink: { url: "ws://127.0.0.1:1/connect" }, corpusApprovalAccess: { teamDomain: ["a-team", "example", "test"].join("."), audienceTag: "tag" } },
    sidecar: {},
  } as unknown as Parameters<typeof canonicalApprovalOptions>[0];
  const options = await canonicalApprovalOptions(config, true, "node-a", {}, undefined, () => undefined);
  assert.ok(options.corpusApproval !== undefined && options.corpusApprovalVerifier !== undefined);
  assert.deepEqual(corpusApprovalHello(true, options as unknown as Parameters<typeof corpusApprovalHello>[1]), { corpusPublishApprovalAccess: true });
});

void test("on a Windows host the built approval service is given a rights check", async (context) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "cairn-approval-host-")));
  context.after(() => rm(home, { recursive: true, force: true }));
  const config = {
    connector: { uplink: { url: "ws://127.0.0.1:1/connect" }, corpusApprovalAccess: { teamDomain: ["a-team", "example", "test"].join("."), audienceTag: "tag" } },
    sidecar: {},
  } as unknown as Parameters<typeof canonicalApprovalOptions>[0];
  const build = () => canonicalApprovalOptions(config, true, "node-a", { HOME: home, USERPROFILE: home }, undefined, () => undefined);
  await build();
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  context.after(() => { Object.defineProperty(process, "platform", platform); });
  const { corpusApproval } = await build();
  const reading = await corpusApproval!.read({ accessIdentity: "person" }, () => undefined);
  assert.notEqual(reading.outcome, "unsupported");
});

void test("the connector's gateway parts read this machine's own record for whether the gateways move", async (context) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-moving-gateways-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root };
  await mkdir(dirname(resolveHostRecordPaths(environment).recordPath), { recursive: true, mode: 0o700 });
  const moving = gatewayOptions(undefined, {}, environment, () => undefined).gatewaysMoving;
  assert.equal(await moving(), false);
  await recordOpenMove({ role: "gateways", machine: "other", previousMachine: "this", by: "test", how: "terminal" }, environment);
  assert.equal(await moving(), true);
});

function hiddenSkillsDaemonReply(
  request: DaemonRequest,
  codexStartArgs: string[][],
  claudeSession: string,
  pane: { pane_id: string; terminal_id: string },
  codexFixture: { executable: string; cwd: string },
): Readonly<Record<string, unknown>> | undefined {
  if (request.method === "agent.start") {
    codexStartArgs.push((request.params.args as string[]) ?? []);
    return { id: request.id, result: { type: "agent_started", agent: pane } };
  }
  if (request.method === "pane.process_info") {
    return { id: request.id, result: { type: "pane_process_info",
      process_info: { shell_pid: 4242, foreground_process_group_id: 4242,
        foreground_processes: [{ pid: 4242, name: process.platform === "win32" ? "powershell.exe" : "zsh" }] } } };
  }
  if (request.method === "pane.send_input") {
    const text = String(request.params.text);
    const ready = /'([^']+[\\/]ready)'/u.exec(text)?.[1];
    if (ready !== undefined) writeFileSync(ready, "");
    const probeOutput = /(?:>\s*|WriteAllText\()'([^']+)'/u.exec(text)?.[1];
    if (probeOutput !== undefined) {
      writeFileSync(probeOutput, ["file", codexFixture.executable, codexFixture.cwd, codexFixture.cwd, "",
        codexFixture.cwd, "", "0", `codex-cli ${MANAGED_CODEX_VERSION}`, ""].join("\0"));
    }
    return { id: request.id, result: { type: "ok" } };
  }
  if (request.method === "pane.get") {
    const isResume = request.params.pane_id === "w-routing:p1";
    const isClaudeStart = request.params.pane_id === "pane-b";
    return { id: request.id, result: { type: "pane_info",
      pane: isResume ? { pane_id: "w-routing:p1", terminal_id: "terminal-routing", agent_session: { value: claudeSession } }
        : isClaudeStart ? { pane_id: "pane-b", terminal_id: "term-b" }
        : { ...pane, agent_session: { value: claudeSession } } } };
  }
  if (request.method === "pane.report_agent_session") return { id: request.id, result: { type: "ok" } };
  return daemonResponse(request, []);
}

function createHiddenSkillsDaemon(
  codexStartArgs: string[][],
  claudeSession: string,
  pane: { pane_id: string; terminal_id: string },
  codexFixture: { executable: string; cwd: string },
) {
  const sockets = new Set<Socket>();
  const daemon = createUnixServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line.length === 0) continue;
        const reply = hiddenSkillsDaemonReply(JSON.parse(line) as DaemonRequest, codexStartArgs, claudeSession, pane, codexFixture);
        if (reply !== undefined) socket.write(`${JSON.stringify(reply)}\n`);
      }
    });
  });
  return { daemon, sockets };
}

void test("buildConnector forwards laneHiddenSkills on agent.start and skillOverrides on pinned Claude resume", {
  timeout: CONNECTOR_TEST_HANG_CEILING_MILLISECONDS,
}, async (context) => {
  const fixtureRoot = await mkdtemp(join(tmpdir(), "cairn-bin-hidden-skills-"));
  const address = socketFixtureAddress(process.platform);
  const credentialPath = join(fixtureRoot, "machine.json");
  const stateRoot = join(fixtureRoot, "state");
  const nodeId = "bin-hidden-node";
  const codexStartArgs: string[][] = [];
  const resumeTargets: unknown[] = [];
  const claudeSession = "44444444-4444-4444-8444-444444444444";
  const pane = { pane_id: "pane-a", terminal_id: "term-a" };
  const extension = process.platform === "win32" ? ".exe" : "";
  const claude = join(fixtureRoot, `claude${extension}`);
  const codex = join(fixtureRoot, `codex${extension}`);
  const { daemon, sockets: daemonSockets } = createHiddenSkillsDaemon(codexStartArgs, claudeSession, pane, { executable: codex, cwd: fixtureRoot });
  const hello = Promise.withResolvers<Readonly<Record<string, unknown>>>();
  const codexReply = Promise.withResolvers<Readonly<Record<string, unknown>>>();
  const claudeStartReply = Promise.withResolvers<Readonly<Record<string, unknown>>>();
  const workspaceReply = Promise.withResolvers<Readonly<Record<string, unknown>>>();
  const claudeReply = Promise.withResolvers<Readonly<Record<string, unknown>>>();
  let control: WebSocket | undefined;
  const server = new WebSocketServer({ host: LOOPBACK_HOST, port: 0 });
  const listening = listenWebSocketServer(server);
  server.on("connection", (socket) => socket.on("message", (data) => {
    const frame = JSON.parse(rawDataText(data)) as Readonly<Record<string, unknown>>;
    control = socket;
    if (frame.type === "connector.hello") {
      socket.send(serializeFrame({ type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId, fence: 0 }));
      hello.resolve(frame);
    }
    if (frame.type === "connector.action.reply") {
      if (frame.requestId === "codex-start") codexReply.resolve(frame);
      if (frame.requestId === "claude-start") claudeStartReply.resolve(frame);
      if (frame.requestId === "ws-create") workspaceReply.resolve(frame);
      if (frame.requestId === "claude-resume") claudeReply.resolve(frame);
    }
  }));
  await pinWindowsLaneNode(context, fixtureRoot);
  await writeFile(credentialPath, JSON.stringify({ nodeId, secret: "test-test-test-test" }));
  await listenUnixServer(daemon, address.socketPath);
  const port = await listening;
  const mcpServer = join(fixtureRoot, "mcp-server.mjs");
  await writeFile(mcpServer, "");
  const input = connectorConfigInput(port, credentialPath, 22, undefined, stateRoot);
  const rosterPath = join(fixtureRoot, "dispatch-roster.json");
  const config = configSchema.parse({
    ...input,
    fleet: { dispatchRosterPath: rosterPath },
    corpus: { canonicalNodeId: "another-node" },
    daemon: { ...input.daemon, nodeId, stateFeedUrl: address.socketUrl },
    connector: {
      ...input.connector,
      corpusMcpHost: { nodePath: process.execPath, serverPath: mcpServer },
      transcript: { claudeHome: join(fixtureRoot, "claude-home"), codexHome: join(fixtureRoot, "codex-home") },
      laneHiddenSkills: { skills: ["alpha-skill"], keepInRepositories: [] },
    },
  });
  await copyFile(process.execPath, claude);
  await copyFile(process.execPath, codex);
  const configFile = join(fixtureRoot, "config", "cairn", "config.json");
  await mkdir(dirname(configFile), { recursive: true });
  await writeFile(configFile, JSON.stringify({
    ...input,
    fleet: { dispatchRosterPath: rosterPath },
    corpus: { canonicalNodeId: "another-node" },
    daemon: { ...input.daemon, nodeId, stateFeedUrl: address.socketUrl },
    connector: { ...input.connector, githubForAgentsWithoutRepository: "machine" },
  }));
  const environment = {
    HOME: fixtureRoot,
    XDG_CONFIG_HOME: join(fixtureRoot, "config"),
    XDG_STATE_HOME: join(fixtureRoot, "state-home"),
    PATH: fixtureRoot,
  };
  const uplink = new UplinkTestGuard(context.signal);
  const connector = await buildConnector(config, () => undefined,
    () => Promise.resolve({ kind: "failed", reason: "no codex" }), undefined, undefined, environment, undefined, undefined, {
      onDiagnostic: uplink.onDiagnostic,
      keepaliveTimer: new ManualTimer(),
      verifyClaudeResume: () => Promise.resolve({ hostId: "host", epoch: claudeSession, revision: "a".repeat(64) }),
      prepareClaudeResume: (_config, _credential, target) => {
        resumeTargets.push(target.skillOverrides);
        return Promise.resolve({
          profile: "pinned" as const,
          start: () => Promise.resolve(0),
        });
      },
      agentCli: {
        platform: process.platform,
        resolveCli: fixtureAgentResolution,
        run: (program, runArgs) => {
          const name = basename(program);
          if (name.startsWith("codex") && runArgs.includes("mcp")) {
            return Promise.resolve({ kind: "exited", code: 0, stdout: "[]" });
          }
          if (name.startsWith("claude") && runArgs[0] === "auth") {
            return Promise.resolve({ kind: "exited", code: 0, stdout: JSON.stringify({ loggedIn: true }) });
          }
          if (name.startsWith("claude") || name.startsWith("codex")) {
            return Promise.resolve({ kind: "exited", code: 0,
              stdout: name.startsWith("claude") ? "2.1.358" : runArgs[0] === "--version" ? `codex-cli ${MANAGED_CODEX_VERSION}` : "Logged in using ChatGPT" });
          }
          return Promise.resolve({ kind: "spawn-error", code: "ENOENT", message: "missing" });
        },
      },
    });
  context.after(async () => {
    await connector.stop();
    closeOperationStore(connector);
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const socket of daemonSockets) socket.destroy();
    await new Promise<void>((resolve) => daemon.close(() => resolve()));
    await rm(fixtureRoot, { recursive: true, force: true });
  });
  connector.start();
  await uplink.waitFor(hello.promise);
  control!.send(serializeFrame({ type: "connector.fence", nodeId, fence: 1 }));
  await uplink.until(() => connector.executionFence.highestAcknowledgedFence === 1);

  control!.send(serializeFrame({
    type: "connector.action.request", requestId: "codex-start", nodeId, fence: 1, daemonGeneration: 1,
    budgetMs: CONNECTOR_TEST_HANG_CEILING_MILLISECONDS,
    action: "agent.start",
    payload: {
      paneId: "pane-a", name: "lane-1", kind: "codex", args: [], workingDirectory: fixtureRoot,
      agentRole: null, parentAgentId: "11111111-1111-4111-8111-111111111111",
    },
  }));
  const codexOutcome = await uplink.waitFor(codexReply.promise);
  assert.equal(codexOutcome.outcome, "ok", JSON.stringify(codexOutcome));
  assert.ok(codexStartArgs[0]?.includes("skills.config=[{name='alpha-skill',enabled=false}]"), JSON.stringify(codexStartArgs));

  control!.send(serializeFrame({
    type: "connector.action.request", requestId: "claude-start", nodeId, fence: 1, daemonGeneration: 1,
    budgetMs: CONNECTOR_TEST_HANG_CEILING_MILLISECONDS,
    action: "agent.start",
    payload: {
      paneId: "pane-b", name: "lane-2", kind: "claude", args: [], workingDirectory: fixtureRoot,
      agentRole: null, parentAgentId: "11111111-1111-4111-8111-111111111111",
    },
  }));
  const claudeStartOutcome = await uplink.waitFor(claudeStartReply.promise);
  assert.equal(claudeStartOutcome.outcome, "ok", JSON.stringify(claudeStartOutcome));
  const settingsFlagIndex = codexStartArgs[1]?.indexOf("--settings") ?? -1;
  assert.ok(settingsFlagIndex >= 0, JSON.stringify(codexStartArgs[1]));
  const writtenSettings = JSON.parse(await readFile(codexStartArgs[1]![settingsFlagIndex + 1]!, "utf8")) as Readonly<Record<string, unknown>>;
  assert.deepEqual(writtenSettings.skillOverrides, { "alpha-skill": "off" });

  const identitiesPath = resolveAgentIdentitiesPath(rosterPath);
  assert.equal((await recordAgentIdentity(identitiesPath, {
    cairnAgentId: "99999999-9999-4999-8999-999999999999", herdrSession: "default", agentKind: "claude",
    tuple: { agent: "claude", source: "herdr:claude", kind: "id", value: claudeSession },
    launchSettings: { permissionMode: "default", agentRole: "lane" },
    hiddenSkills: ["alpha-skill"],
  }, [])).kind, "recorded");
  control!.send(serializeFrame({
    type: "connector.action.request", requestId: "ws-create", nodeId, fence: 1, daemonGeneration: 1, budgetMs: 5_000,
    action: "workspace.create",
    payload: { workingDirectory: fixtureRoot, label: "lane", profile: null, claudeResume: { sessionId: claudeSession, permissionMode: "default" } },
  }));
  const wsOutcome = await uplink.waitFor(workspaceReply.promise);
  assert.equal(wsOutcome.outcome, "ok", JSON.stringify(wsOutcome));
  control!.send(serializeFrame({
    type: "connector.action.request", requestId: "claude-resume", nodeId, fence: 1, daemonGeneration: 1, budgetMs: 5_000,
    action: "agent.start",
    payload: {
      paneId: "w-routing:p1", name: "lane-1", kind: "claude", args: [], workingDirectory: fixtureRoot,
      resumeSessionId: claudeSession, agentRole: null, cairnAgentId: "99999999-9999-4999-8999-999999999999",
    },
  }));
  const claudeOutcome = await uplink.waitFor(claudeReply.promise);
  assert.equal(claudeOutcome.outcome, "ok", JSON.stringify(claudeOutcome));
  assert.deepEqual(resumeTargets, [{ "alpha-skill": "off" }]);
});
