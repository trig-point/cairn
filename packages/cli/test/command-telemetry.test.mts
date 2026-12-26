import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createIpcServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { buildInstallConfig } from "@cairn/contract/install-config";
import { resolveModelSettingsPaths } from "@cairn/contract/config";
import { emitCommandRun, emitHelperRun } from "../src/command-telemetry.ts";
import { runSettingsCommand } from "../src/settings.ts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";
import { isAlive, waitFor } from "./support/processes.mts";
import { stepTelemetryClock } from "./support/telemetry-git-fixture.mts";

type Received = { url: string | undefined; authorization: string | undefined; body: string };
type OtlpValue = { stringValue?: string; intValue?: string };
type LogRecord = { body: { stringValue: string }; attributes: { key: string; value: OtlpValue }[] };
function eventFrom(body: string): LogRecord {
  const payload = JSON.parse(body) as { resourceLogs: { scopeLogs: { logRecords: LogRecord[] }[] }[] };
  return payload.resourceLogs[0]!.scopeLogs[0]!.logRecords[0]!;
}
async function listener(context: test.TestContext, status = 200, stall = false) {
  const received: Received[] = [];
  let ready = Promise.withResolvers<void>();
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => { body += chunk; });
    request.on("end", () => {
      received.push({ url: request.url, authorization: request.headers.authorization, body });
      ready.resolve();
      ready = Promise.withResolvers<void>();
      if (!stall) response.writeHead(status).end("{}");
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  let closing: Promise<void> | undefined;
  function close() {
    return closing ??= new Promise<void>((resolve, reject) => {
      server.closeAllConnections();
      server.close((error) => error ? reject(error) : resolve());
    });
  }
  context.after(close);
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { received, nextRequest: () => ready.promise, endpoint: `http://127.0.0.1:${address.port}/collector/`, close };
}
const headers = "authorization=Bearer%20synthetic-test-token";
const authorizationHeaderPattern = /authorization['"]?\s*(?:[=:]|=>)\s*['"]?bearer/iu;

void test("telemetry requires both nonempty standard variables and uses no ambient configuration", {
  timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS,
}, async (context) => {
  stepTelemetryClock(context);
  const root = await mkdtemp(join(tmpdir(), "cairn-otlp-off-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const collector = await listener(context);
  for (const environment of [{}, { OTEL_EXPORTER_OTLP_ENDPOINT: collector.endpoint },
    { OTEL_EXPORTER_OTLP_HEADERS: headers }, { OTEL_EXPORTER_OTLP_ENDPOINT: collector.endpoint, OTEL_EXPORTER_OTLP_HEADERS: "" }]) {
    await emitCommandRun("settings.ts", process.hrtime.bigint(), 4, { HOME: root, ...environment });
  }
  assert.equal(collector.received.length, 0);
  const delivered = collector.nextRequest();
  await emitHelperRun("setup-runner.ts", process.hrtime.bigint(), 0,
    { HOME: root, OTEL_EXPORTER_OTLP_ENDPOINT: collector.endpoint, OTEL_EXPORTER_OTLP_HEADERS: headers },
    () => assert.fail("Telemetry must not call the legacy warning callback"));
  await delivered;
  assert.equal(collector.received.length, 1);
  const event = eventFrom(collector.received[0]!.body);
  assert.ok(event.attributes.some((attribute: { key: string; value: { stringValue?: string } }) =>
    attribute.key === "component.kind" && attribute.value.stringValue === "helper"));
  for (const [endpoint, configuredHeaders] of [["invalid endpoint", headers], [collector.endpoint, "malformed"],
    [collector.endpoint, "authorization=%ZZ"], [collector.endpoint, headers + "%0Aprivate-header"],
    [" ", headers], [collector.endpoint, " "]]) {
    await emitCommandRun("settings.ts", process.hrtime.bigint(), 4, { HOME: root,
      OTEL_EXPORTER_OTLP_ENDPOINT: endpoint, OTEL_EXPORTER_OTLP_HEADERS: configuredHeaders });
  }
  await emitCommandRun("settings.ts", process.hrtime.bigint(), 4, { HOME: root });
  assert.equal(collector.received.length, 1);
});

void test("CLI and settings results, output and exit codes survive disabled, successful, refused and unreachable telemetry", {
  timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS,
}, async (context) => {
  stepTelemetryClock(context);
  const root = await mkdtemp(join(tmpdir(), "cairn-otlp-"));
  const childCleanups: (() => Promise<void>)[] = [];
  context.after(async () => {
    for (const cleanup of childCleanups) await cleanup();
    await rm(root, { recursive: true, force: true });
  });
  const environment = { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const config = buildInstallConfig({ role: "member", nodeId: "telemetry-test", uplinkUrl: "wss://localhost/connector", environment });
  assert.ok(config.connector);
  config.connector.paths.stateRoot = root;
  const configPath = join(root, "selected.json");
  await writeFile(configPath, JSON.stringify({ ...config, fleet: { reviewResearchHostNodeId: "telemetry-test" } }));
  const ipc = createIpcServer((socket) => socket.once("data", () => socket.end('{"ok":true,"result":{}}\n')));
  ipc.listen(resolveModelSettingsPaths(root, environment).resetSocketPath);
  await once(ipc, "listening");
  context.after(() => new Promise<void>((resolve) => ipc.close(() => resolve())));
  const success = await listener(context);
  const refused = await listener(context, 503);
  const unreachable = createServer();
  unreachable.listen(0, "127.0.0.1");
  await once(unreachable, "listening");
  const address = unreachable.address();
  assert.ok(address && typeof address !== "string");
  await new Promise<void>((resolve) => unreachable.close(() => resolve()));
  async function run(argumentsList: string[], endpoint?: string, configuredHeaders?: string) {
    const telemetryEnvironment = { ...process.env, ...environment, USERPROFILE: root,
      OTEL_EXPORTER_OTLP_ENDPOINT: endpoint, OTEL_EXPORTER_OTLP_HEADERS: configuredHeaders };
    if (argumentsList[0] === "settings") {
      let stdout = "";
      let stderr = "";
      const exitCode = await runSettingsCommand(argumentsList.slice(1), {
        environment: telemetryEnvironment, print: (line) => { stdout += `${line}\n`; },
        warn: (line) => { stderr += `${line}\n`; },
      });
      return { exitCode, stdout, stderr };
    }
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "--import",
      new URL("./support/telemetry-process-preload.mts", import.meta.url).href,
      fileURLToPath(new URL("../src/bin.ts", import.meta.url)), ...argumentsList], {
      env: { ...telemetryEnvironment, CAIRN_TELEMETRY_SCENARIO: "clock" }, stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    const closed = once(child, "close");
    childCleanups.push(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await closed;
    });
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    return { exitCode: exitCode as number, stdout, stderr };
  }
  for (const [argumentsList, expectedExit] of [
    [["install", "--role", "unknown"], 2],
    [["settings", "reset", "MODEL_DEFAULT", "--config", join(root, "missing.json")], 1],
    [["settings", "reset", "--all", "--config", configPath], 0],
  ] as const) {
    const baseline = await run([...argumentsList]);
    assert.equal(baseline.exitCode, expectedExit);
    for (const endpoint of [success.endpoint, refused.endpoint, `http://127.0.0.1:${address.port}`]) {
      const collector = [success, refused].find((candidate) => candidate.endpoint === endpoint);
      const received = collector?.received.length;
      const delivered = collector?.nextRequest();
      assert.deepEqual(await run([...argumentsList], endpoint, headers), baseline);
      await delivered;
      if (collector !== undefined) assert.equal(collector.received.length, received! + 1,
        `${endpoint === refused.endpoint ? "refused" : "successful"} telemetry for ${argumentsList.join(" ")}`);
    }
  }
  assert.equal(success.received.length, 3);
  assert.equal(refused.received.length, 3);
  for (const collector of [success, refused]) for (const [index, received] of collector.received.entries()) {
    assert.equal(received.url, "/collector/v1/logs");
    assert.equal(received.authorization, "Bearer synthetic-test-token");
    const event = eventFrom(received.body);
    assert.equal(event.body.stringValue, "cairn.component_run");
    const attributes = Object.fromEntries(event.attributes.map((attribute) => [attribute.key, attribute.value]));
    assert.deepEqual(attributes["event.name"], { stringValue: "cairn.component_run" });
    assert.deepEqual(attributes["component.kind"], { stringValue: "command" });
    assert.deepEqual(attributes["component.name"], { stringValue: ["install.ts", "settings.ts", "settings.ts"][index] });
    assert.deepEqual(attributes.exit_code, { intValue: String([2, 1, 0][index]) });
    assert.match(attributes.duration_ms!.intValue!, /^\d+$/u);
    assert.ok(!received.body.includes("synthetic-test-token"));
  }
});

async function cliProcess(context: test.TestContext, endpoint: string, additionalEnvironment: NodeJS.ProcessEnv = {}) {
  const root = await mkdtemp(join(tmpdir(), "cairn-otlp-process-"));
  const gitSocket = process.platform === "win32" ? `\\\\.\\pipe\\${basename(root)}` : join(root, "git-cleanup.sock");
  const sockets = new Set<Socket>();
  const socketClosures: Promise<void>[] = [];
  const processes = new Set<number>();
  const registered = Promise.withResolvers<number>();
  let stopping = false;
  const owner = createIpcServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socketClosures.push(new Promise<void>((resolve) => socket.once("close", () => {
      sockets.delete(socket);
      resolve();
    })));
    let registration = "";
    socket.on("data", (data: Buffer) => {
      registration += data.toString();
      if (!registration.endsWith("\n")) return;
      const processId = Number(registration.trim());
      assert.ok(Number.isSafeInteger(processId) && processId > 0);
      processes.add(processId);
      registered.resolve(processId);
      socket.write("registered\n");
    });
    if (stopping) socket.end("stop\n");
  });
  owner.listen(gitSocket);
  await once(owner, "listening");
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "--import",
    new URL("./support/telemetry-process-preload.mts", import.meta.url).href,
    fileURLToPath(new URL("../src/bin.ts", import.meta.url)), "install", "--role", "unknown"], {
    env: { ...process.env, HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: join(root, "config"),
      XDG_STATE_HOME: join(root, "state"), OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
      OTEL_EXPORTER_OTLP_HEADERS: headers, CAIRN_TELEMETRY_PROBE_ROOT: root,
      CAIRN_TELEMETRY_GIT_SOCKET: gitSocket,
      NODE_OPTIONS: [process.env.NODE_OPTIONS,
        `--import=${new URL("./support/telemetry-process-preload.mts", import.meta.url).href}`].filter(Boolean).join(" "),
      NODE_DEBUG: "", ...additionalEnvironment }, stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
  });
  // Only the stepped scenarios read stdin, as the budget signal.
  const stepsBudget = ["stepped", "dns", "git"].includes(additionalEnvironment.CAIRN_TELEMETRY_SCENARIO ?? "");
  if (!stepsBudget) child.stdin.end();
  const closed = once(child, "close");
  let cleanup: Promise<void> | undefined;
  function close() {
    return cleanup ??= (async () => {
      stopping = true;
      const disconnected = new Promise<void>((resolve, reject) => owner.close((error) => error ? reject(error) : resolve()));
      for (const socket of sockets) socket.end("stop\n");
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await Promise.all([closed, disconnected]);
      // The server close callback can precede individual socket close events.
      await Promise.all(socketClosures);
      for (const processId of processes) {
        await waitFor(() => Promise.resolve(isAlive(processId) ? undefined : true), "the registered git fixture to exit");
      }
      assert.equal(sockets.size, 0);
      await rm(root, { recursive: true, force: true });
      if (processes.size > 0) context.diagnostic(JSON.stringify({ cleanup: "confirmed", root, processes: [...processes], sockets: 0 }));
    })();
  }
  context.after(close);
  let stdout = "";
  let stderr = "";
  let commandFinished: bigint | undefined;
  child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
    if (commandFinished === undefined && stderr.includes("cairn: unknown role")) commandFinished = process.hrtime.bigint();
  });
  const completion = closed.then(([exitCode, signal]) => {
    assert.equal(signal, null, stderr);
    assert.equal(exitCode, 2, stderr);
    assert.equal(stdout, "");
    assert.ok(commandFinished !== undefined, stderr);
    const elapsed = Number(process.hrtime.bigint() - commandFinished) / 1_000_000;
    context.diagnostic(`CLI exit after command output: ${Math.round(elapsed)} ms`);
    return { stderr, root, elapsed };
  });
  return { root, gitSocket, completion, close, registered: registered.promise };
}


void test("real CLI exits before the collector answers and still delivers telemetry", {
  timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS,
}, async (context) => {
  const collector = await listener(context, 200, true);
  const delivered = collector.nextRequest();
  const cli = await cliProcess(context, collector.endpoint, { CAIRN_TELEMETRY_SCENARIO: "stepped" });
  await cli.completion;
  await delivered;
  assert.equal(collector.received.length, 1);
  assert.equal(eventFrom(collector.received[0]!.body).body.stringValue, "cairn.component_run");
});

void test("Node transport debug settings disable telemetry without printing credentials", {
  timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS,
}, async (context) => {
  stepTelemetryClock(context);
  const collector = await listener(context);
  const environment = { OTEL_EXPORTER_OTLP_ENDPOINT: collector.endpoint, OTEL_EXPORTER_OTLP_HEADERS: headers };
  for (const NODE_DEBUG of ["http", "HTTPS", "net", "tls", "child_process"]) {
    await emitCommandRun("settings.ts", process.hrtime.bigint(), 0, { ...environment, NODE_DEBUG });
  }
  // A process traces its own modules only from start, so the leak check needs real ones.
  for (const NODE_DEBUG of ["fs,http", "*"]) {
    const cli = await cliProcess(context, collector.endpoint, { NODE_DEBUG });
    const result = await cli.completion;
    assert.ok(!result.stderr.includes("synthetic-test-token"), result.stderr);
    // From Node 22.23, NODE_DEBUG=* traces loaded module source, which uses the bare word; that run matches the header pair.
    if (NODE_DEBUG === "*") assert.doesNotMatch(result.stderr, authorizationHeaderPattern, result.stderr);
    else assert.ok(!result.stderr.includes("authorization"), result.stderr);
  }
  const delivered = collector.nextRequest();
  await emitCommandRun("settings.ts", process.hrtime.bigint(), 0, environment);
  await delivered;
  assert.equal(collector.received.length, 1);
});
