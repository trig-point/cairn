#!/usr/bin/env node
import assert from "node:assert/strict";
import WebSocket from "ws";
import { CONNECTOR_PROTOCOL_VERSION, machineSubprotocols, parseSidecarFrame, decodeSocketText, type ConnectorActionRequestFrame } from "@cairn/contract/fleet";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, realpath, rm, writeFile, readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKUP_GITHUB_SSH_HOST, resolveFleetStatePath } from "@cairn/contract/config";
import { recordFirstHost } from "@cairn/contract/host-record";
import { serializeConfig } from "@cairn/contract/config-writer";
import { buildHostInstallConfig, resolveHostInstallPaths } from "@cairn/contract/install-config";
import { readRegistrySnapshot } from "@cairn/sidecar/registry-install";
import { createLaunchdServiceManager, createWindowsTaskServiceManager, serviceName } from "@cairn/host-service";
import { privateTempDirectory } from "../../../test-support/private-directory.mts";
import { admissionClock, probeAdmission } from "../src/admission-probe.ts";
import { digest, writeInstallRecord } from "../src/host-install-record.ts";
import { revokeMachine } from "../src/revoke.ts";
import { runRevokeCommand } from "../src/revoke-command.ts";
import { emitHelperRun } from "../src/command-telemetry.ts";
import { SMOKE_HANG_CEILING_MILLISECONDS } from "./install-host-helpers.mts";

async function unusedPort(): Promise<number> {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  const port = address.port;
  await new Promise<void>((resolve, reject) => server.close((error) => error === undefined ? resolve() : reject(error)));
  return port;
}

const started = process.hrtime.bigint();
const gatewayMode = process.argv.includes("--gateway");
let exitCode = 1;
const windows = process.platform === "win32";
const root = await realpath(await privateTempDirectory(join(tmpdir(), "c2788-")));
const environment = { HOME: join(root, "h"), XDG_CONFIG_HOME: join(root, "c"), XDG_STATE_HOME: join(root, "s"), PATH: process.env.PATH };
const repositoryRoot = fileURLToPath(new URL("../../../", import.meta.url));
const paths = resolveHostInstallPaths(environment, "member");
const raw = buildHostInstallConfig({ nodeId: "host", browserOrigin: `https://${BACKUP_GITHUB_SSH_HOST}`, uplinkHostname: BACKUP_GITHUB_SSH_HOST, tunnelName: "scratch", reviewResearchHostNodeId: "host", environment, repositoryRoot, nodeProgram: process.execPath, connectorLabel: "revoke-connector" });
raw.sidecar.authToken = randomBytes(32).toString("base64url");
raw.sidecar.port = await unusedPort();
delete raw.sidecar.webBuildDirectory;
raw.sidecar.fleet!.uplink!.port = await unusedPort();
if (gatewayMode) raw.modelRelay = { gatewayNodeId: "other", bindHost: "127.0.0.1", port: await unusedPort() };
const credentials = new Map(["host", "member", "other"].map((nodeId) => [nodeId, randomBytes(32).toString("base64url")]));
raw.sidecar.fleet!.machines = [...credentials].map(([nodeId]) => ({ nodeId, credentialPath: resolveHostInstallPaths(environment, nodeId).credentialPath }));
for (const [nodeId, secret] of credentials) {
  const path = resolveHostInstallPaths(environment, nodeId).credentialPath;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, JSON.stringify({ nodeId, secret }), { mode: 0o600 });
}
await mkdir(dirname(paths.configPath), { recursive: true, mode: 0o700 });
const text = serializeConfig(raw, paths.configPath);
await writeFile(paths.configPath, text, { mode: 0o600 });
const target = windows ? { kind: "windows-task" as const, taskName: "cairn-smoke-2788.sidecar" }
  : { kind: "launchd" as const, label: "cairn-smoke-2788.sidecar" };
const definitions = [{ path: join(root, "owned.plist"), text: "scratch child, no supervisor registration" }];
await writeInstallRecord(paths.recordPath, { version: 1, services: { [serviceName(target)]: { target, recorded: definitions, pending: null, adopted: false, appliedDigest: digest(text) } }, pendingRestarts: [], tunnelDigest: null });
await recordFirstHost("host", environment);
const entry = join(repositoryRoot, "packages/sidecar/dist/bin.js");
let child = spawn(process.execPath, [entry], { env: environment, stdio: "ignore", windowsHide: true });
let exited = once(child, "exit");
let gateway: WebSocket | undefined;
let liveRejected = true;
let elapsed = 0;
let cleanupBudget = 0;
let interruptedStatusObserved = false;
const fingerprint = "a".repeat(64);
const abort = new AbortController();
const cancel = admissionClock.schedule(() => { abort.abort(); child.kill("SIGKILL"); }, SMOKE_HANG_CEILING_MILLISECONDS);
const inspect = () => { const running = child.exitCode === null && child.signalCode === null; return Promise.resolve({ target, definitions, environment, programArguments: [process.execPath, entry], loaded: running, running, processFree: !running, processIds: running && child.pid !== undefined ? [child.pid] : [], ...(child.pid === undefined ? {} : { pid: child.pid }) }); };
const context = { environment, platform: windows ? "win32" as const : "darwin" as const, repositoryRoot, runningNodeVersion: process.version,
  hostAdmission: { manager: windows ? createWindowsTaskServiceManager({ launcherDirectory: join(root, "launchers") }) : createLaunchdServiceManager(), inspectService: inspect,
    clock: { ...admissionClock, now: () => admissionClock.now() + elapsed,
      schedule(callback: () => void, duration: number) { if (duration > 60_000) { cleanupBudget = duration; interruptedStatusObserved = false; } return admissionClock.schedule(callback, duration); },
      async wait(duration: number, signal: AbortSignal) {
        if (!liveRejected && cleanupBudget > 0) {
          try {
            const status = JSON.parse(await readFile(`${resolveFleetStatePath(undefined, environment)}.gateway-keys.json`, "utf8")) as { pid: number; result: { codex: { cleanup: { liveRejected: boolean }[] } } };
            if (status.pid === child.pid && status.result.codex.cleanup.some((entry) => !entry.liveRejected)) {
              if (interruptedStatusObserved) { elapsed += cleanupBudget; cleanupBudget = 0; return; }
              interruptedStatusObserved = true;
            } else interruptedStatusObserved = false;
          } catch { interruptedStatusObserved = false; }
        }
        await admissionClock.wait(duration, signal);
      },
    },
    command: async (program: string, args: readonly string[]) => {
    if (args[0] === "kill") return { code: child.kill("SIGHUP") ? 0 : 1, stdout: "" };
    if (windows) assert.equal(program, "powershell.exe");
    else assert.equal(args[0], "kickstart");
    child.kill("SIGTERM"); await exited;
    child = spawn(process.execPath, [entry], { env: environment, stdio: "ignore", windowsHide: true });
    exited = once(child, "exit");
    await once(child, "spawn");
    if (gatewayMode) { await ready(); await connectGateway(); }
    return { code: 0, stdout: "" };
  } } };
async function ready() {
  while (!abort.signal.aborted) {
    assert.equal(child.exitCode, null, "scratch sidecar exited before readiness");
    const document = await readRegistrySnapshot(resolveFleetStatePath(undefined, environment));
    const ready = await probeAdmission({ url: `ws://127.0.0.1:${raw.sidecar.fleet!.uplink!.port}/connector`, nodeId: "host", secret: credentials.get("host")!, forkCommit: raw.connector!.daemon.forkCommit, daemonProtocolVersion: raw.connector!.daemon.protocolVersion, signal: abort.signal });
    if (ready.kind === "admitted") break;
    assert.notEqual(document.kind, "malformed");
  }
  assert.equal(abort.signal.aborted, false);
}
async function connectGateway() {
  gateway?.terminate();
  const socket = new WebSocket(`ws://127.0.0.1:${raw.sidecar.fleet!.uplink!.port}/connector`, [...machineSubprotocols(credentials.get("other")!)]);
  gateway = socket;
  socket.on("error", () => undefined);
  const fenced = Promise.withResolvers<void>();
  socket.on("message", (bytes) => {
    const frame = parseSidecarFrame(decodeSocketText(bytes));
    if (frame.type === "connector.hello.ack") socket.send(JSON.stringify({ type: "connector.feed.status", status: "feed-available" }));
    if (frame.type === "connector.fence") {
      socket.send(JSON.stringify({ type: "connector.fence.ack", fence: frame.fence, legId: `scratch-${child.pid}`, daemonGeneration: 1 }));
      fenced.resolve();
    }
    if (frame.type === "connector.action.request") answerGateway(socket, frame);
  });
  await once(socket, "open");
  socket.send(JSON.stringify({ type: "connector.hello", protocolVersion: CONNECTOR_PROTOCOL_VERSION, forkCommit: raw.connector!.daemon.forkCommit,
    daemonProtocolVersion: raw.connector!.daemon.protocolVersion, capabilities: ["gateway.keys.reconcile"] }));
  await fenced.promise;
}
function answerGateway(socket: WebSocket, frame: ConnectorActionRequestFrame) {
  assert.equal(frame.action, "gateway.keys.reconcile");
  if (frame.action !== "gateway.keys.reconcile") return;
  const cleanup = frame.payload.admitted.includes("member") ? [] : [{ nodeId: "member", fingerprint, storeAbsent: true, liveRejected,
    ...(liveRejected ? {} : { reason: "probe-unknown" }) }];
  socket.send(JSON.stringify({ type: "connector.action.reply", requestId: frame.requestId, action: frame.action, outcome: "ok",
    result: { expected: ["claude", "codex"], claude: { available: true, keys: [], cleanup }, codex: { available: true, keys: [], cleanup } } }));
}
try {
  await ready();
  if (gatewayMode) await connectGateway();
  const probe = (nodeId: string) => probeAdmission({ url: `ws://127.0.0.1:${raw.sidecar.fleet!.uplink!.port}/connector`, nodeId, secret: credentials.get(nodeId)!, forkCommit: raw.connector!.daemon.forkCommit, daemonProtocolVersion: raw.connector!.daemon.protocolVersion, signal: abort.signal });
  assert.equal((await probe("member")).kind, "admitted");
  const member = new WebSocket(`ws://127.0.0.1:${raw.sidecar.fleet!.uplink!.port}/connector`, [...machineSubprotocols(credentials.get("member")!)]);
  member.on("error", () => undefined);
  abort.signal.addEventListener("abort", () => member.terminate(), { once: true });
  const closed = once(member, "close");
  await once(member, "open");
  const acknowledged = once(member, "message");
  member.send(JSON.stringify({ type: "connector.hello", protocolVersion: CONNECTOR_PROTOCOL_VERSION, forkCommit: raw.connector!.daemon.forkCommit, daemonProtocolVersion: raw.connector!.daemon.protocolVersion }));
  const acknowledgment = JSON.parse(String((await acknowledged)[0])) as { type?: string };
  assert.equal(acknowledgment.type, "connector.hello.ack");
  const previousPid = child.pid;
  const outcome = await revokeMachine("member", context);
  assert.equal(outcome.complete, true, JSON.stringify(outcome));
  assert.notEqual(child.pid, previousPid);
  await closed;
  assert.equal((await probe("member")).kind, "revoked");
  assert.equal((await probe(gatewayMode ? "host" : "other")).kind, "admitted");
  process.stdout.write(`registry=${outcome.registry} generation=${outcome.generation} teardown=${outcome.teardown} cleanup=${outcome.cleanup}\nformer-credential=revoked other-member=admitted\n`);
  assert.equal((await revokeMachine("member", context)).complete, false);
  if (gatewayMode) {
    liveRejected = false;
    const lines: string[] = [];
    assert.equal(await runRevokeCommand(["member", "--restart-sidecar"], { ...context, print: (line) => lines.push(line) }), 1);
    assert.match(lines.join("\n"), /codex a{64}/u);
    liveRejected = true;
    lines.length = 0;
    const retry = await runRevokeCommand(["member", "--restart-sidecar"], { ...context, print: (line) => lines.push(line) });
    assert.equal(retry, 0, lines.join("\n"));
    assert.ok(lines.includes("Balancer cleanup confirmed"));
    process.stdout.write("gateway-dispatch=stub status-file=protected cli-success=0 interrupted-verification=1 retry=0\n");
  } else assert.equal((await revokeMachine("member", context, { restartSidecar: true })).complete, true);
  process.stdout.write("restart=verified revoked-leg=closed rowless-restart=verified\n");
  exitCode = 0;
} finally {
  gateway?.terminate();
  child.kill("SIGTERM");
  await exited;
  cancel();
  await rm(root, { recursive: true, force: true });
  await emitHelperRun("host-revoke.mts", started, exitCode, process.env);
}
