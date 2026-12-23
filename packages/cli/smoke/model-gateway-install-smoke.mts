#!/usr/bin/env node
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type AddressInfo } from "node:net";
import { emitHelperRun } from "../src/command-telemetry.ts";
import { createModelGatewayDockerAdapter, dockerAvailable, installModelGateway, TEAMCLAUDE_IMAGE, CODEX_LB_IMAGE, type DockerCommandResult, type DockerOutputMode, type DockerProgramRunner, type ModelGatewayDockerAdapter, type ModelGatewayPlanOverride } from "../src/model-gateway-install.ts";
import type { InstallRecord } from "../src/install-shared-types.ts";
import { cleanupCreatedResources, createSmokeRunNames, createSmokeTrackingAdapter, type SmokeVolumeIdentity } from "./model-gateway-smoke-cleanup.mts";
import { filterTeamClaudeLogLines, SafeSmokeOutput } from "./model-gateway-smoke-output.mts";

type SmokeContainer = Readonly<{
  name: string;
  image: string;
  volume: string;
  mountPath: string;
  ports: readonly Readonly<{ hostPort: number; containerPort: number }> [];
  command: readonly string[];
  restartPolicy: "no" | "always";
  entrypoint?: string;
}>;

const PROTECTED_PORTS = new Set([1455, 2455, 3456]);
const smokeOutput = new SafeSmokeOutput();

async function runSmoke(): Promise<void> {
  if (process.platform !== "win32") throw new Error("The model gateway smoke runs on the Windows gateway.");
  const timeTag = new Date().toISOString().replaceAll(/[^0-9]/gu, "").slice(0, 17);
  const runNames = createSmokeRunNames(timeTag, process.pid);
  const prefix = runNames.prefix;
  const teamClaudeName = `${prefix}-teamclaude`;
  const teamClaudeLoginName = `${teamClaudeName}-login`;
  const codexLbName = `${prefix}-codex-lb`;
  const teamClaudeVolume = runNames.teamClaudeVolume;
  const codexLbVolume = runNames.codexLbVolume;
  const allocatedPorts = await freePorts(3);
  const teamClaudeHostPort = allocatedPorts[0]!;
  const codexDashboardHostPort = allocatedPorts[1]!;
  const codexOAuthHostPort = allocatedPorts[2]!;
  const scratchDirectory = await mkdtemp(join(tmpdir(), `${prefix}-`));
  const publicCaPath = join(scratchDirectory, "teamclaude-ca.pem");
  const createdContainers = new Map<string, string>();
  const createdVolumes = new Map<string, SmokeVolumeIdentity>();
  const baseAdapter = createModelGatewayDockerAdapter(process.platform, createDockerRunner());
  const adapter = createSmokeTrackingAdapter(baseAdapter, createdContainers, createdVolumes, prefix);
  const containers: readonly SmokeContainer[] = [
    { name: teamClaudeName, image: TEAMCLAUDE_IMAGE, volume: teamClaudeVolume, mountPath: "/data",
      ports: [{ hostPort: teamClaudeHostPort, containerPort: 3456 }], command: ["server", "--headless"], restartPolicy: "always" },
    { name: teamClaudeLoginName, image: TEAMCLAUDE_IMAGE, volume: teamClaudeVolume, mountPath: "/data",
      ports: [], command: ["/bin/sleep", "infinity"], restartPolicy: "no", entrypoint: "/usr/local/bin/docker-entrypoint.sh" },
    { name: codexLbName, image: CODEX_LB_IMAGE, volume: codexLbVolume, mountPath: "/var/lib/codex-lb",
      ports: [{ hostPort: codexDashboardHostPort, containerPort: 2455 }, { hostPort: codexOAuthHostPort, containerPort: 1455 }], command: [], restartPolicy: "always" },
  ];
  const plan: ModelGatewayPlanOverride = { teamClaudeName, teamClaudeVolume, teamClaudeHostPort,
    codexLbName, codexLbVolume, codexDashboardHostPort, codexOAuthHostPort,
    publicCaPath };
  let cleanupAllowed = false;
  let cleanupFailure: string | undefined;

  try {
    if (!(await dockerAvailable(adapter))) throw new Error("Docker is missing or unreachable.");
    await assertSmokeResourcesAvailable(adapter, containers, [teamClaudeVolume, codexLbVolume]);
    cleanupAllowed = true;
    writeSafeLine(process.stdout, `SMOKE_CONTAINERS=${teamClaudeName},${teamClaudeLoginName},${codexLbName}`);
    writeSafeLine(process.stdout, `SMOKE_LOOPBACK_PORTS=teamclaude-unstarted:${teamClaudeHostPort},codex-lb-dashboard:${codexDashboardHostPort},codex-lb-oauth:${codexOAuthHostPort}`);

    const record: InstallRecord = { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null };
    const skipLogin = () => Promise.resolve(false);
    const firstOutput: string[] = [], rerunOutput: string[] = [];
    const firstProblem = await installModelGateway({ adapter, codexGatewayImage: undefined, stateDirectory: scratchDirectory, rerunCommand: "cairn model-gateway login", platform: process.platform, record, balancers: ["claude", "codex"],
      persist: () => Promise.resolve(), print: (line) => firstOutput.push(line), planOverride: plan, confirmTeamClaudeLogin: skipLogin, confirmTeamClaudeCompany: skipLogin });
    writeSafeLine(process.stdout, `SMOKE_FRESH_INSTALL_EXIT=${firstProblem === undefined ? 0 : 1}`);
    if (firstProblem !== "TeamClaude login incomplete.") {
      await reportFilteredTeamClaudeLogs(adapter, teamClaudeName);
      throw new Error(firstProblem ?? "Skipped login unexpectedly completed install.");
    }
    assertIncompleteLogin(firstOutput);
    await assertResourceAbsent(adapter, "container", teamClaudeName);
    writeSafeLine(process.stdout, "SMOKE_TEAMCLAUDE_SERVER_ABSENT_EXIT=0");
    await assertSmokeContainersRunning(adapter, [containers[1]!, containers[2]!]);

    const rerunProblem = await installModelGateway({ adapter, codexGatewayImage: undefined, stateDirectory: scratchDirectory, rerunCommand: "cairn model-gateway login", platform: process.platform, record, balancers: ["claude", "codex"],
      persist: () => Promise.resolve(), print: (line) => rerunOutput.push(line), planOverride: plan, confirmTeamClaudeLogin: skipLogin, confirmTeamClaudeCompany: skipLogin });
    writeSafeLine(process.stdout, `SMOKE_EMPTY_VOLUME_RERUN_EXIT=${rerunProblem === undefined ? 0 : 1}`);
    if (rerunProblem !== "TeamClaude login incomplete.") throw new Error(rerunProblem ?? "Skipped login unexpectedly completed install.");
    assertIncompleteLogin(rerunOutput);
    await assertResourceAbsent(adapter, "container", teamClaudeName);
    await assertSmokeContainersRunning(adapter, [containers[1]!, containers[2]!]);
    writeSafeLine(process.stdout, "SMOKE_EMPTY_VOLUME_RERUN_STATE_EXIT=0");

  } finally {
    try {
      cleanupFailure = await cleanupSmokeResources(adapter, cleanupAllowed, containers,
        [teamClaudeVolume, codexLbVolume], createdContainers, createdVolumes);
      if (cleanupFailure !== undefined) writeSafeLine(process.stderr, "SMOKE_CLEANUP_FAILED=cleanup failed");
    } catch (error: unknown) {
      cleanupFailure = error instanceof Error ? error.message : "unknown cleanup error";
      writeSafeLine(process.stderr, "SMOKE_CLEANUP_FAILED=cleanup failed");
    } finally {
      await rm(scratchDirectory, { recursive: true, force: true });
    }
  }
  throwCleanupFailure(cleanupFailure);
}

async function assertSmokeResourcesAvailable(adapter: ModelGatewayDockerAdapter, containers: readonly SmokeContainer[], volumes: readonly string[]): Promise<void> {
  for (const container of containers) await assertResourceAbsent(adapter, "container", container.name);
  for (const volume of volumes) await assertResourceAbsent(adapter, "volume", volume);
}

async function assertSmokeContainersRunning(adapter: ModelGatewayDockerAdapter, containers: readonly SmokeContainer[]): Promise<void> {
  for (const container of containers) await assertContainerSettings(adapter, container);
}

function assertIncompleteLogin(output: readonly string[]): void {
  const retry = "Retry: cairn model-gateway login";
  if (output.length !== 1 || output[0] !== retry) {
    throw new Error("Skipped login must print only its retry command.");
  }
  writeSafeLine(process.stdout, "SMOKE_SKIPPED_LOGIN_RETRY_EXIT=0");
}

async function reportFilteredTeamClaudeLogs(adapter: ModelGatewayDockerAdapter, containerName: string): Promise<void> {
  const result = await adapter.run(["logs", containerName]);
  writeSafeLine(process.stderr, `SMOKE_TEAMCLAUDE_LOGS_EXIT=${result.exitCode}`);
  const filtered = filterTeamClaudeLogLines(result.stdout);
  for (const line of filtered.safeLines) writeSafeLine(process.stderr, line);
  smokeOutput.suppress(filtered.suppressedLineCount);
}

async function cleanupSmokeResources(adapter: ModelGatewayDockerAdapter, cleanupAllowed: boolean, containers: readonly SmokeContainer[],
  volumes: readonly string[], createdContainers: Map<string, string>, createdVolumes: Map<string, SmokeVolumeIdentity>): Promise<string | undefined> {
  if (!cleanupAllowed) return undefined;
  const cleanup = await cleanupCreatedResources(adapter, createdContainers, createdVolumes,
    (line) => writeSafeLine(process.stdout, line));
  const cleanupProblems = [...cleanup.problems];
  for (const container of containers) {
    if (cleanup.skippedContainers.has(container.name)) continue;
    try { await assertResourceAbsent(adapter, "container", container.name); }
    catch { cleanupProblems.push(`container ${container.name}`); }
  }
  for (const volume of volumes) {
    if (cleanup.skippedVolumes.has(volume)) continue;
    try { await assertResourceAbsent(adapter, "volume", volume); }
    catch { cleanupProblems.push(`volume ${volume}`); }
  }
  if (cleanupProblems.length > 0) return `Smoke cleanup failed: ${cleanupProblems.join("; ")}.`;
  writeSafeLine(process.stdout, "SMOKE_CLEANUP_EXIT=0");
  return undefined;
}

function throwCleanupFailure(cleanupFailure: string | undefined): void {
  if (cleanupFailure !== undefined) throw new Error(cleanupFailure);
}

function writeSafeLine(stream: NodeJS.WritableStream, line: string): void {
  smokeOutput.writeLine(stream, line);
}

async function freePorts(count: number): Promise<number[]> {
  const selected = new Set<number>();
  while (selected.size < count) {
    const port = await freeLoopbackPort();
    if (!PROTECTED_PORTS.has(port)) selected.add(port);
  }
  return [...selected];
}

async function freeLoopbackPort(): Promise<number> {
  const server = createServer();
  const address = await new Promise<AddressInfo>((resolveAddress, rejectAddress) => {
    server.once("error", rejectAddress);
    server.listen(0, "127.0.0.1", () => {
      const currentAddress = server.address();
      if (currentAddress === null || typeof currentAddress === "string") {
        rejectAddress(new Error("A loopback port could not be reserved."));
        return;
      }
      resolveAddress(currentAddress);
    });
  });
  await new Promise<void>((resolveClose, rejectClose) => {
    server.close((error) => error === undefined ? resolveClose() : rejectClose(error));
  });
  return address.port;
}

function createDockerRunner(): DockerProgramRunner {
  return (program: string, argumentsList: readonly string[], outputMode: DockerOutputMode) => new Promise((resolveResult) => {
    const output: Buffer[] = [];
    let settled = false;
    const finish = (result: DockerCommandResult) => {
      if (settled) return;
      settled = true;
      resolveResult(result);
    };
    let childProcess;
    try {
      childProcess = spawn(program, [...argumentsList], {
        stdio: ["ignore", outputMode === "capture" ? "pipe" : "ignore", "ignore"],
        windowsHide: true,
      });
    } catch {
      finish({ exitCode: 127, stdout: "" });
      return;
    }
    childProcess.stdout?.on("data", (chunk: Buffer) => output.push(chunk));
    childProcess.on("error", () => finish({ exitCode: 127, stdout: "" }));
    childProcess.on("close", (code: number | null) => finish({ exitCode: code ?? 1, stdout: Buffer.concat(output).toString("utf8") }));
  });
}

async function assertResourceAbsent(adapter: ModelGatewayDockerAdapter, kind: "container" | "volume", name: string): Promise<void> {
  const argumentsList = kind === "container"
    ? ["container", "ls", "--all", "--filter", `name=^/${name}$`, "--format", "{{.Names}}"]
    : ["volume", "ls", "--filter", `name=^${name}$`, "--format", "{{.Name}}"];
  const result = await adapter.run(argumentsList);
  const matches = result.stdout.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line.length > 0);
  if (result.exitCode !== 0 || matches.length > 0) throw new Error(`A smoke ${kind} name is unavailable: ${name}.`);
}

async function assertContainerSettings(adapter: ModelGatewayDockerAdapter, container: SmokeContainer): Promise<void> {
  const format = "{{.Config.Image}}|{{.State.Running}}|{{.HostConfig.RestartPolicy.Name}}|{{json .HostConfig.PortBindings}}|{{range .Mounts}}{{if eq .Type \"volume\"}}{{.Name}}:{{.Destination}},{{end}}{{end}}|{{json .Config.Cmd}}|{{json .Config.Entrypoint}}";
  const result = await adapter.run(["container", "inspect", "--format", format, container.name]);
  writeSafeLine(process.stdout, `SMOKE_INSPECT_${container.name}_EXIT=${result.exitCode}`);
  if (result.exitCode !== 0) throw new Error(`Docker could not verify smoke container ${container.name}.`);
  const [image, running, restart, rawPorts, rawMounts, rawCommand, rawEntrypoint, ...extra] = result.stdout.trim().split("|");
  if (image !== container.image || running !== "true" || restart !== container.restartPolicy || rawPorts === undefined
    || rawMounts === undefined || rawCommand === undefined || rawEntrypoint === undefined || extra.length > 0) {
    throw new Error(`Smoke container ${container.name} is not running with its expected image and restart policy.`);
  }
  let command: unknown;
  try { command = JSON.parse(rawCommand); }
  catch { throw new Error("Docker returned invalid command settings for the smoke container."); }
  if (container.command.length > 0 && (!Array.isArray(command)
    || !command.every((argument: unknown) => typeof argument === "string")
    || JSON.stringify(command) !== JSON.stringify(container.command))) {
    throw new Error("The TeamClaude smoke container command is unexpected.");
  }
  let entrypoint: unknown;
  try { entrypoint = JSON.parse(rawEntrypoint); }
  catch { throw new Error("Docker returned invalid entrypoint settings for the smoke container."); }
  if (container.entrypoint !== undefined && (!Array.isArray(entrypoint)
    || JSON.stringify(entrypoint) !== JSON.stringify([container.entrypoint]))) {
    throw new Error("The TeamClaude login smoke container entrypoint is unexpected.");
  }
  let ports: unknown;
  try { ports = JSON.parse(rawPorts); }
  catch { throw new Error(`Docker returned invalid port settings for ${container.name}.`); }
  if (ports === null) ports = {};
  if (!isRecord(ports)) throw new Error(`Docker returned invalid port settings for ${container.name}.`);
  const expectedPortKeys = container.ports.map((port) => `${port.containerPort}/tcp`).sort();
  if (Object.keys(ports).sort().join(",") !== expectedPortKeys.join(",")) throw new Error(`Smoke container ${container.name} has unexpected published ports.`);
  for (const port of container.ports) {
    const bindings = ports[`${port.containerPort}/tcp`];
    if (!Array.isArray(bindings) || bindings.length !== 1 || !isRecord(bindings[0])
      || bindings[0].HostIp !== "127.0.0.1" || bindings[0].HostPort !== String(port.hostPort)) {
      throw new Error(`Smoke container ${container.name} does not publish port ${port.hostPort} on loopback.`);
    }
  }
  const mounts = rawMounts.split(",").filter((entry) => entry.length > 0);
  if (mounts.length !== 1 || mounts[0] !== `${container.volume}:${container.mountPath}`) {
    throw new Error(`Smoke container ${container.name} has an unexpected named volume.`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function main(): Promise<number> {
  const started = process.hrtime.bigint();
  let exitCode = 1;
  try {
    await runSmoke();
    exitCode = 0;
    return exitCode;
  } finally {
    await emitHelperRun("model-gateway-install-smoke.mts", started, exitCode, process.env);
  }
}

try { process.exitCode = await main(); }
catch {
  writeSafeLine(process.stderr, "SMOKE_FAILED=check failed");
  process.exitCode = 1;
}
finally { smokeOutput.flush(process.stderr); }
