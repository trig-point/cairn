#!/usr/bin/env node
import { createModelGatewayDockerAdapter } from "../src/model-gateway-install.ts";
import assert from "node:assert/strict";
import { watch } from "node:fs";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, BACKUP_GITHUB_SSH_HOST } from "@cairn/contract/config";
import { HOST_INSTALL_READINESS_CEILING_MILLISECONDS, resolveHostInstallPaths } from "@cairn/contract/install-config";
import { createLaunchdServiceManager, serviceName, type ServiceManager, type ServiceSpec, type ToolRun } from "@cairn/host-service";
import { runInstall, type InstallContext } from "../src/install.ts";
import type { HostInstallRequest } from "../src/install-host.ts";
import type { InstallOutcome } from "../src/install-types.ts";
import { readInstallRecord } from "../src/host-install-record.ts";
import { checkHostReadiness } from "../src/host-install-readiness.ts";
import { treeBytes } from "../test/host-install-fixture.mts";
import { assertTunnelStepResult } from "./tunnel-output.mts";
import { assertNoListeners, inspectSmokeLogs, runSmokeTool as runTool } from "./install-host-helpers.mts";


const prefix = "cairn-smoke-2055.";
const [reportArgument, scratchParent, resumeRoot] = process.argv.slice(2);
if (reportArgument === undefined || scratchParent === undefined) throw new Error("usage: install-host.mts <report directory> <scratch parent>");
const reportDirectory = resolve(reportArgument);
await mkdir(reportDirectory, { recursive: true });
const logPath = join(reportDirectory, "cai-2055-smoke.txt");
await appendFile(logPath, `\nCAI-2055 real macOS host install smoke attempt ${new Date().toISOString()}\n`);
async function log(text: string): Promise<void> { await appendFile(logPath, `${text}\n`); process.stdout.write(`${text}\n`); }
async function planeList(): Promise<string> {
  const result = await runTool("launchctl", ["list"]);
  assert.equal(result.exitCode, 0, result.stderr);
  return result.stdout.split("\n").filter((line) => /cairn|herdr/iu.test(line)).join("\n");
}
await log("Resolver residual: real interactive login took 6046 ms under operator shell load (about 23 at 15:40Z); earlier 15-second preflight timeouts refused before writes. No resolver injection. Detailed diagnosis: cai-2055-resolver-diagnosis.txt.");
const before = await planeList();
await log(`LAUNCHCTL BEFORE\n${before}`);
const ports = await runTool("lsof", ["-nP", "-iTCP:8420", "-iTCP:8422", "-sTCP:LISTEN"]);
await log(`LSOF BEFORE exit=${ports.exitCode}\n${ports.stdout}${ports.stderr}`);
assertNoListeners(ports);
if (before.includes(prefix)) throw new Error("STOP: smoke-prefix jobs already exist; no jobs touched");
const root = resumeRoot === undefined ? await mkdtemp(join(scratchParent, "cai2055-")) : resolve(resumeRoot);
const environment = { HOME: join(root, "h"), XDG_CONFIG_HOME: join(root, "c"), XDG_STATE_HOME: join(root, "s"), PATH: process.env.PATH };
const nodeId = "smoke-host";
const paths = resolveHostInstallPaths(environment, nodeId);
const repositoryRoot = fileURLToPath(new URL("../../../", import.meta.url));
const agentsDirectory = join(root, "agents");
await log(`Scratch root ${root}; agents ${agentsDirectory}; checkout ${repositoryRoot}`);
const capturedTool = async (executable: string, argumentsList: readonly string[]): Promise<ToolRun> => {
  const result = await runTool(executable, argumentsList);
  if (executable === "launchctl" && argumentsList[0] === "print" && argumentsList[1]?.includes(prefix)) {
    if (result.exitCode === 0) await writeFile(join(reportDirectory, `launchctl-${new Date().toISOString().replaceAll(":", "-")}-${argumentsList[1].split("/").at(-1)}.txt`), result.stdout);
    const stateLines = result.stdout.split("\n").filter((line) => /^\s*(state|active count|pid|last exit code|runs) =/u.test(line));
    await appendFile(join(reportDirectory, "cai-2055-supervisor-states.txt"), `${argumentsList.join(" ")} exit=${result.exitCode}\n${stateLines.join("\n")}\nstderr=${result.stderr}\n`);
  }
  return result;
};
const actual = createLaunchdServiceManager({ agentsDirectory, runTool: capturedTool });
const specs = new Map<string, ServiceSpec>();
const operations: string[] = [];
function checkName(name: string): void { assert.ok(name.startsWith(prefix), `unsafe smoke target ${name}`); }
const manager: ServiceManager = {
  render: (spec) => { checkName(serviceName(spec.target)); specs.set(serviceName(spec.target), spec); return actual.render(spec); },
  inspect: (target) => { checkName(serviceName(target)); return actual.inspect(target); },
  register: (spec) => { checkName(serviceName(spec.target)); operations.push(`register ${serviceName(spec.target)}`); specs.set(serviceName(spec.target), spec); return actual.register(spec); },
  replace: (spec, beforeStop) => { checkName(serviceName(spec.target)); operations.push(`replace ${serviceName(spec.target)}`); specs.set(serviceName(spec.target), spec); return actual.replace(spec, beforeStop); },
  remove: (target) => { checkName(serviceName(target)); operations.push(`remove ${serviceName(target)}`); return actual.remove(target); },
  start: (target, expected) => { checkName(serviceName(target)); operations.push(`start ${serviceName(target)}`); return actual.start(target, expected); },
};
const printed: string[] = [];
const warning: string[] = [];
const context: InstallContext = { docker: createModelGatewayDockerAdapter(process.platform),
  environment, platform: process.platform, repositoryRoot, runningNodeVersion: process.version,
  host: { manager, servicePrefix: prefix }, stdoutIsTerminal: false,
  print: (line) => printed.push(line), warn: (line) => warning.push(line),
};
const domain = ["example", "test"].join(".");
const request: HostInstallRequest = { role: "host", nodeId, overwrite: false, browserOrigin: `https://browser.${domain}`, uplinkHostname: `uplink.${domain}`, corpusRepository: `git@${BACKUP_GITHUB_SSH_HOST}:tester/smoke-corpus.git`, reviewResearchHost: "chosen-research" };
const rerun: HostInstallRequest = { role: "host", nodeId, overwrite: false };
async function run(input: HostInstallRequest, phase: string, expected: "written" | "refused" | readonly ["written", "refused"] = "written"): Promise<InstallOutcome> {
  printed.length = 0;
  const outcome = await runInstall(input, context);
  await log(`${phase}: ${JSON.stringify(outcome)}; operations=${JSON.stringify(operations)}`);
  for (const line of printed) await log(line.startsWith("Sidecar passphrase: ") ? "Sidecar passphrase: <printed once, omitted from log>" : line);
  for (const line of warning.splice(0)) await log(line);
  assert.ok((typeof expected === "string" ? [expected] : expected).includes(outcome.status), outcome.status === "refused" ? outcome.reason : phase);
  return outcome;
}
async function feedProbe(phase: string, expectReady: boolean, unavailable = false): Promise<void> {
  const frames: unknown[] = [];
  const config = await loadConfig({ configPath: paths.configPath });
  const problems: string[] = [];
  const { agentKinds } = await readInstallRecord(paths.recordPath, problems);
  assert.deepEqual(problems, []);
  assert.ok(agentKinds !== undefined && agentKinds.length > 0, "install did not record an agent CLI");
  const result = await checkHostReadiness({ config, agentKinds, manager, services: [...specs.values()].filter((spec) => unavailable ? serviceName(spec.target).endsWith(".sidecar") : !serviceName(spec.target).endsWith(".tunnel")), logDirectory: paths.logDirectory, print: (line) => printed.push(line), onFeedStatus: (frame) => frames.push(frame) });
  await writeFile(join(reportDirectory, `${phase}-feed.json`), JSON.stringify(frames, null, 2) + "\n");
  await log(`${phase}: ${JSON.stringify(result)}; captured ${frames.length} frames`);
  assert.equal(result.ready, expectReady);
  if (!result.ready) assert.match(result.reason, unavailable ? /host feed unavailable/u : /connector/u);
  assert.ok(frames.length > 0, "readiness must capture a real host status");
}
function waitForInvalidTunnelCredentials(): Promise<void> {
  return new Promise((settle, reject) => {
    const path = join(paths.logDirectory, "tunnel.log");
    const watcher = watch(paths.logDirectory, () => { void check(); });
    const ceiling = setTimeout(() => finish(new Error("cloudflared did not report invalid JSON")), HOST_INSTALL_READINESS_CEILING_MILLISECONDS);
    let finished = false;
    function finish(error?: Error): void {
      if (finished) return;
      finished = true;
      clearTimeout(ceiling);
      watcher.close();
      if (error === undefined) settle(); else reject(error);
    }
    async function check(): Promise<void> {
      try { if ((await readFile(path, "utf8")).includes("Invalid JSON")) finish(); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") finish(new Error("could not read cloudflared log")); }
    }
    watcher.on("error", finish);
    void check();
  });
}

async function inspectLogs(): Promise<void> {
  await inspectSmokeLogs(paths.logDirectory, log);
}
try {
  await run(request, "step 1 initial install");
  await feedProbe("available", true);
  const config = await loadConfig({ configPath: paths.configPath });
  const token = config.sidecar.authToken.reveal();
  const files = await treeBytes(root);
  assert.equal(Object.values(files).filter((text) => Buffer.from(text, "base64").includes(token)).length, 1);
  assert.equal(printed.filter((line) => line.includes(token)).length, resumeRoot === undefined ? 1 : 0);
  const front = await runTool("lsof", ["-nP", "-iTCP:8421", "-sTCP:LISTEN"]);
  await log(`FRONT CHECK exit=${front.exitCode}\n${front.stdout}`);
  assertNoListeners(front);
  const connector = specs.get(`${prefix}connector`)!;
  assert.equal((await manager.remove(connector.target)).outcome, "removed");
  await feedProbe("connector-absent", false);
  const raw = JSON.parse(await readFile(paths.configPath, "utf8")) as { connector: { uplink: { url: string } } };
  const correct = raw.connector.uplink.url;
  raw.connector.uplink.url = correct.slice(0, -"/connector".length);
  await writeFile(paths.configPath, JSON.stringify(raw, null, 2) + "\n", { mode: 0o600 });
  assert.equal((await manager.register(connector)).outcome, "registered");
  await feedProbe("connector-wrong-path", false);
  raw.connector.uplink.url = correct;
  await writeFile(paths.configPath, JSON.stringify(raw, null, 2) + "\n", { mode: 0o600 });
  assert.equal((await manager.replace(connector)).outcome, "replaced");
  await feedProbe("recovered", true);
  const herdr = specs.get(`${prefix}herdr`)!;
  assert.equal((await manager.remove(herdr.target)).outcome, "removed");
  await feedProbe("herdr-unavailable", false, true);
  assert.equal((await manager.register(herdr)).outcome, "registered");
  await feedProbe("herdr-recovered", true);
  const snapshot = await treeBytes(root);
  operations.length = 0;
  await run(rerun, "step 3 identical rerun");
  assert.deepEqual(operations, []);
  assert.deepEqual(await treeBytes(root), snapshot);
  assert.ok(!printed.join("\n").includes(token));
  const off = await fetch(`${config.daemon.baseUrl}/healthz`).then((response) => response.json()) as { accessVerification: string };
  await run({ ...rerun, accessTeamDomain: `team.${domain}`, accessAudienceTag: "a".repeat(64) }, "AM-1 Access rerun");
  const on = await fetch(`${config.daemon.baseUrl}/healthz`).then((response) => response.json()) as { accessVerification: string };
  await log(`AM-1 health Access before=${JSON.stringify(off)} after=${JSON.stringify(on)}`);
  assert.notDeepEqual(on.accessVerification, off.accessVerification);
  const credentials = join(root, "empty-tunnel.json");
  await writeFile(credentials, "");
  const tunnelId = randomUUID();
  const invalidCredentials = waitForInvalidTunnelCredentials();
  void invalidCredentials.catch(() => undefined);
  const tunnelResult = await run({ ...rerun, tunnelId, tunnelCredentialsFile: credentials }, "step 4 empty tunnel credentials", ["written", "refused"]);
  assertTunnelStepResult(tunnelResult, printed, `${prefix}tunnel`);
  await invalidCredentials;
  await log("NAMED TEST tunnel output reports registration without claiming running, connected or healthy: passed");
  const tunnelSpec = specs.get(`${prefix}tunnel`)!;
  const tunnelState = await manager.inspect(tunnelSpec.target);
  await log(`TUNNEL INSPECT ${JSON.stringify(tunnelState)}`);
  assert.equal(tunnelState.status, "present");
  await inspectLogs();
  await run({ ...rerun, uplinkHostname: `changed.${domain}` }, "step 5 changed hostname without overwrite", "refused");
  const tunnelPath = join(agentsDirectory, `${prefix}tunnel.plist`);
  const definition = await readFile(tunnelPath, "utf8");
  await writeFile(tunnelPath, definition.replace(paths.tunnelConfigPath, join(root, "foreign.yml")));
  await run(rerun, "step 5 modified tunnel definition", "refused");
  await run({ ...rerun, overwrite: true }, "step 5 explicit adoption", ["written", "refused"]);
  const record = JSON.parse(await readFile(paths.recordPath, "utf8")) as { services: Record<string, { adopted: boolean }> };
  assert.equal(record.services[`${prefix}tunnel`]?.adopted, true);
  await log("SMOKE ASSERTIONS PASSED (empty tunnel credentials refused by cloudflared; public networking unchecked)");
} finally {
  await inspectLogs();
  for (const spec of [...specs.values()].reverse()) {
    const state = await manager.inspect(spec.target);
    if (state.status === "absent") continue;
    const result = await manager.remove(spec.target);
    await log(`CLEANUP ${serviceName(spec.target)} ${JSON.stringify(result)}`);
    assert.equal(result.outcome, "removed");
  }
  const after = await planeList();
  await log(`LAUNCHCTL AFTER\n${after}`);
  assert.equal(after, before, "live plane launchctl list changed");
  await log(`Scratch retained for evidence at ${root}; every smoke job removed`);
}
