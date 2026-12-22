#!/usr/bin/env node
// Runs the installed sidecar program on a private loopback port in place of its service, then puts the service back.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, open, readFile, realpath, rename, rm, writeFile, type FileHandle } from "node:fs/promises";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { loadConfig, resolveConfigFilePath, resolveDispatchRosterPath, type CairnConfigInput } from "@cairn/contract/config";
import { serializeConfig } from "@cairn/contract/config-writer";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import type { AgentStateMessage, ServerMessage } from "@cairn/contract";
import { describeLockRefusal, normalizeWindowsFinalPath, serviceProgramArguments, tryTakeRunLock } from "@cairn/host-service";
import { PlaneClient } from "./client.mts";
import { taskXmlPolicy } from "./gateway-task-xml.mts";
import { privateAccessFile, writeAccessFile } from "./install-access.mts";
import { FIXTURE_EMAIL } from "./install-fixture-identity.mts";

export const SWAP_RECORD = "sidecar-swap.json";
const SIDECAR_TASK = "cairn.sidecar";
const READY_CEILING_MS = 180_000;
const DRAIN_CEILING_MS = 60_000;
const LOG_LIMIT_BYTES = 2 * 1024 * 1024;
const COMMAND_CEILING_MS = 90_000;
const ALLOWED_DRIFT = ["sidecar.port", "fleet.dispatchRosterPath"];
// Product diagnostics (sidecar bin.ts, pending-joins.ts, self-revoke.ts) that mean the copy acted on shared install state after it started.
const FORBIDDEN_OUTPUT = [/fleet registry (reload|generation)/u, /Member revoke/u, /\bjoin \S+ requestId=/u, /\bjoin refusals /u];

export type SwapRecord = { version: 1; marker: string; phase: "marked" | "stopped" | "launched"; directory: string; port: number; fixture?: { pid: number; started: string }; lanes: string[] };
type Definition = { program: string; arguments: string[]; workingDirectory: string; environment: NodeJS.ProcessEnv };
type ServiceSnapshot = { definitionHash: string; enabled: boolean; running: boolean; processes?: number };

/** What recovery needs from the machine; the in-memory tests stand in for it. */
export type SwapHost = {
  snapshot(): Promise<ServiceSnapshot>;
  stopService(): Promise<void>;
  startService(): Promise<void>;
  fixtureProcesses(record: SwapRecord): Promise<number[]>;
  killTree(pids: number[]): Promise<void>;
  rejoined(port: number): Promise<void>;
  removeLane(port: number, name: string): Promise<void>;
};

async function readSwapRecord(path: string): Promise<SwapRecord | undefined> {
  let text: string;
  try { text = await readFile(path, "utf8"); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  const record = JSON.parse(text) as SwapRecord;
  if (record.version !== 1 || typeof record.marker !== "string" || typeof record.directory !== "string" || !Array.isArray(record.lanes)) throw new Error(`Sidecar swap record unreadable: ${path}`);
  return record;
}

export async function writeSwapRecord(path: string, record: SwapRecord): Promise<void> {
  await writeFile(`${path}.partial`, JSON.stringify(record), { mode: 0o600 });
  await rename(`${path}.partial`, path);
}

/** Safe to repeat from any point: each step checks the machine first, and the record goes last. */
export async function recoverSwap(path: string, host: SwapHost, installedPort: number): Promise<"none" | "recovered"> {
  const record = await readSwapRecord(path);
  if (record === undefined) return "none";
  const fixture = await host.fixtureProcesses(record);
  if (fixture.length > 0) await host.killTree(fixture);
  // A stop cut short between disabling and stopping the task leaves it running but disabled.
  const service = await host.snapshot();
  console.error(`SIDECAR_SWAP recovery sees service running=${service.running} enabled=${service.enabled} processes=${service.processes}`);
  // A task can report Running with no sidecar process behind it, and Start is then ignored (IgnoreNew), so it is stopped first.
  if (service.running && service.processes === 0) await host.stopService();
  if (!service.running || !service.enabled || service.processes === 0) await host.startService();
  await host.rejoined(installedPort);
  for (const lane of record.lanes) await host.removeLane(installedPort, lane);
  await rm(record.directory, { recursive: true, force: true });
  await rm(path, { force: true });
  return "recovered";
}

/** Everything after the record is written runs here, so any failure releases the port and restores the service, keeping both errors. */
export async function afterRecord<Value>(recordPath: string, host: SwapHost, installedPort: number, release: () => Promise<void>, work: () => Promise<Value>): Promise<Value> {
  try { return await work(); }
  catch (error) {
    await release();
    try { await recoverSwap(recordPath, host, installedPort); }
    catch (recovery) { throw bothFailed("Sidecar swap failed and recovery failed too", error, recovery); }
    throw error;
  }
}

const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);
/** Drivers print only `.message`, so it names both causes. */
function bothFailed(what: string, error: unknown, recovery: unknown): AggregateError {
  return new AggregateError([error, recovery], `${what}: ${messageOf(error)}; recovery: ${messageOf(recovery)}`);
}

/** Dotted paths where the copy differs from the installed config, other than the ones the swap is allowed to change. */
export function configDrift(installed: unknown, copy: unknown, allowed: readonly string[], at = ""): string[] {
  if (allowed.includes(at)) return [];
  const isObject = (value: unknown) => typeof value === "object" && value !== null && !Array.isArray(value);
  // A section the copy adds only to hold an allowed key is compared as if the installed config had it empty.
  if (installed === undefined && isObject(copy)) return configDrift({}, copy, allowed, at);
  if (typeof installed !== "object" || installed === null || typeof copy !== "object" || copy === null || Array.isArray(installed) !== Array.isArray(copy)) {
    return JSON.stringify(installed) === JSON.stringify(copy) ? [] : [at || "(root)"];
  }
  const keys = new Set([...Object.keys(installed), ...Object.keys(copy)]);
  return [...keys].flatMap(key => configDrift((installed as Record<string, unknown>)[key], (copy as Record<string, unknown>)[key], allowed, at ? `${at}.${key}` : key));
}

type InstalledConfig = {
  daemon: { nodeId: string };
  sidecar: { port: number; allowedOrigins: string[]; authToken?: string | null; fleet?: { uplink?: { port?: number } };
    access?: { operatorEmail?: string } };
  fleet?: { dispatchRosterPath?: string };
};

export function swapConfig(installed: InstalledConfig, port: number, rosterPath: string): InstalledConfig {
  return { ...installed, sidecar: { ...installed.sidecar, port }, fleet: { ...installed.fleet, dispatchRosterPath: rosterPath } };
}

/** The values a Windows task launcher sets, read from its fixed single-quoted assignment lines. */
export function windowsLauncherDefinition(text: string, runner: NodeJS.ProcessEnv): Definition {
  const unquote = (value: string) => value.slice(1, -1).replaceAll("''", "'");
  const quoted = "'(?:[^']|'')*'";
  const environment: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(runner).filter(([name]) => name.toUpperCase() !== "NODE_OPTIONS"));
  let program: string | undefined, args: string[] | undefined, workingDirectory: string | undefined;
  for (const line of text.split(/\r?\n/u)) {
    const path = new RegExp(`^\\$env:PATH = (${quoted}) \\+ \\$env:PATH$`, "u").exec(line);
    const variable = new RegExp(`^\\$env:(\\w+) = (${quoted})$`, "u").exec(line);
    if (path) environment.PATH = `${unquote(path[1]!)}${runner.PATH ?? runner.Path ?? ""}`;
    else if (variable) environment[variable[1]!] = unquote(variable[2]!);
    else if (line.startsWith("$program = ")) program = unquote(line.slice("$program = ".length));
    else if (line.startsWith("$programArguments = @(") && line.endsWith(")")) args = [...line.slice("$programArguments = @(".length, -1).matchAll(new RegExp(quoted, "gu"))].map(match => unquote(match[0]));
    else if (line.startsWith("Set-Location -LiteralPath ")) workingDirectory = unquote(line.slice("Set-Location -LiteralPath ".length));
  }
  if (program === undefined || args === undefined || workingDirectory === undefined || !args.at(-1)?.replaceAll("\\", "/").endsWith("packages/sidecar/dist/bin.js")) throw new Error("Sidecar task launcher has no readable program, arguments or folder");
  delete environment.Path;
  return { program, arguments: args, workingDirectory, environment };
}

export function launchdDefinition(plist: { ProgramArguments?: unknown; WorkingDirectory?: unknown; EnvironmentVariables?: unknown }): Definition {
  const declared: unknown = plist.ProgramArguments, environment = plist.EnvironmentVariables;
  // A logged service declares the log writer's command, with the sidecar's program and entry inside it.
  const args = Array.isArray(declared) && declared.every(part => typeof part === "string") ? serviceProgramArguments(declared) : undefined;
  if (args?.length !== 2 || !args[1]!.endsWith("/packages/sidecar/dist/bin.js")
    || typeof environment !== "object" || environment === null || typeof plist.WorkingDirectory !== "string") throw new Error("Sidecar launchd definition has no readable program, folder or environment");
  return { program: args[0]!, arguments: [args[1]!], workingDirectory: plist.WorkingDirectory, environment: { ...environment as Record<string, string> } };
}

/** Splits output chunks into whole lines, so redaction and the output check never see half a line. */
export function lineCollector(onLine: (line: string) => void): { push: (chunk: string) => void; flush: () => void } {
  let partial = "";
  return {
    push: (chunk) => {
      const parts = (partial + chunk).split(/\r?\n/u);
      partial = parts.pop()!;
      for (const line of parts) onLine(line);
    },
    flush: () => { if (partial !== "") onLine(partial); partial = ""; },
  };
}

/** One collector per stream, so a stderr line arriving mid-way through a stdout line never splits it; secrets are redacted first. */
export function streamLines(secrets: readonly string[], onLine: (line: string) => void): { stdout: (chunk: string) => void; stderr: (chunk: string) => void; flush: () => void } {
  const redacted = (line: string) => onLine(secrets.reduce((value, secret) => value.replaceAll(secret, "[REDACTED]"), line));
  const out = lineCollector(redacted), err = lineCollector(redacted);
  return { stdout: out.push, stderr: err.push, flush: () => { out.flush(); err.flush(); } };
}

export function forbiddenOutput(lines: readonly string[]): string[] {
  return lines.filter(line => FORBIDDEN_OUTPUT.some(pattern => pattern.test(line)));
}

/** A connector answered the directory probe with a path, not a refusal. */
export function rejoinedReply(reply: ServerMessage): boolean {
  return reply.type === "directory.resolved" && "relativePath" in reply && !("reason" in reply);
}

/** PIDs whose command line contains a needle (any case), leaving out the querying process and any line with `except`. */
export function matchingProcesses(rows: string, needles: string | readonly string[], options: { self?: number; except?: string } = {}): number[] {
  const lower = (typeof needles === "string" ? [needles] : needles).map(needle => needle.toLowerCase());
  const except = options.except?.toLowerCase();
  return [...new Set(rows.split(/\r?\n/u).flatMap(line => {
    const match = /^\s*(\d+)\s+(.*)$/u.exec(line);
    if (match === null) return [];
    const pid = Number(match[1]), command = match[2]!.toLowerCase();
    return pid !== options.self && lower.some(needle => command.includes(needle)) && (except === undefined || !command.includes(except)) ? [pid] : [];
  }))];
}

export async function sidecarProcessNeedles(entryPath: string): Promise<string[]> {
  // Windows launches the resolved entry, and reinstall can repoint the release junction.
  const resolvedPath = await realpath(entryPath).then(normalizeWindowsFinalPath, () => entryPath);
  return resolvedPath === entryPath ? [entryPath] : [entryPath, resolvedPath];
}

type Run = (program: string, args: string[]) => Promise<{ code: number; output: string }>;
const run: Run = (program, args) => new Promise((resolve, reject) => {
  const child = spawn(program, args, { stdio: ["ignore", "pipe", "pipe"], timeout: COMMAND_CEILING_MS, windowsHide: true });
  const output: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => output.push(chunk));
  child.stderr.on("data", (chunk: Buffer) => output.push(chunk));
  child.once("error", reject);
  child.once("close", (code, signal) => code === null ? reject(new Error(`${program} ended by ${signal} (limit ${COMMAND_CEILING_MS / 1000} s)`)) : resolve({ code, output: Buffer.concat(output).toString("utf8") }));
});
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

async function until(what: string, ceiling: number, check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + ceiling;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`${what} not reached within ${ceiling / 1000} seconds`);
    await delay(500);
  }
}

type Installed = { config: InstalledConfig; text: string; configPath: string; logPath: string; tunnelPath: string; rosterPath: string; definitionPath: string; definition: Definition };

async function readInstalled(configPath: string, environment: NodeJS.ProcessEnv): Promise<Installed> {
  const text = await readFile(configPath, "utf8"), config = JSON.parse(text) as InstalledConfig;
  const paths = resolveHostInstallPaths(environment, config.daemon.nodeId);
  const record = JSON.parse(await readFile(paths.recordPath, "utf8")) as { services?: Record<string, { recorded?: { path: string; text: string }[] }> };
  const recorded = record.services?.[SIDECAR_TASK]?.recorded ?? [];
  const definitionPath = recorded.find(entry => !entry.path.startsWith("windows-task:"))?.path;
  if (definitionPath === undefined) throw new Error(`Install record has no ${SIDECAR_TASK} definition`);
  const definition = process.platform === "win32" ? windowsLauncherDefinition(await readFile(definitionPath, "utf8"), environment)
    : launchdDefinition(JSON.parse((await run("/usr/bin/plutil", ["-convert", "json", "-o", "-", definitionPath])).output) as Record<string, unknown>);
  const rosterPath = resolveDispatchRosterPath(config.fleet?.dispatchRosterPath, definition.environment);
  return { config, text, configPath, logPath: join(paths.logDirectory, "sidecar.log"), tunnelPath: paths.tunnelConfigPath, rosterPath, definitionPath, definition };
}

function powershell(script: string): Promise<{ code: number; output: string }> {
  return run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference = 'Stop'; ${script}`]);
}
async function checked(result: Promise<{ code: number; output: string }>, what: string): Promise<string> {
  const { code, output } = await result;
  if (code !== 0) throw new Error(`${what} failed (exit ${code}): ${output.trim()}`);
  return output;
}

/** Every process as "pid command line", after a first line naming the querying process. */
async function processTable(): Promise<{ rows: string; self?: number }> {
  if (process.platform !== "win32") return { rows: await checked(run("/bin/ps", ["-axo", "pid=,command="]), "Process inventory") };
  const [self, ...rows] = (await checked(powershell("\"$PID\"; Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.CommandLine)\" }"), "Process inventory")).split(/\r?\n/u);
  return { rows: rows.join("\n"), self: Number(self) };
}

function machineHost(installed: Installed): SwapHost {
  const origin = installed.config.sidecar.allowedOrigins[0]!, token = installed.config.sidecar.authToken ?? undefined, nodeId = installed.config.daemon.nodeId;
  const client = (port: number, signal: AbortSignal) => new PlaneClient(`http://127.0.0.1:${port}`, signal, undefined, { origin, ...(token ? { token } : {}) });
  const sidecarProcesses = async (extraNeedles: readonly string[] = []) => {
    const { rows, self } = await processTable();
    const entryPath = installed.definition.arguments.at(-1)!;
    const needles = process.platform === "win32" ? await sidecarProcessNeedles(entryPath) : [entryPath];
    return matchingProcesses(rows, [...needles, ...extraNeedles], { ...(self === undefined ? {} : { self }), except: "cairn-swap-" });
  };
  const installedProcesses = () => sidecarProcesses(process.platform === "win32" ? [installed.definitionPath] : []);
  const common = {
    async fixtureProcesses(record: SwapRecord) {
      const { rows, self } = await processTable();
      return withRecordedFixture(record, matchingProcesses(rows, `cairn-swap-${record.marker}`, self === undefined ? {} : { self }));
    },
    async rejoined(port: number) {
      const deadline = AbortSignal.timeout(READY_CEILING_MS);
      for (let attempt = 1; ; attempt += 1) {
        const plane = client(port, deadline);
        try {
          await plane.connect();
          await plane.wait(message => message.type === "agent.feed.status" && message.nodeId === nodeId && message.status === "feed-available" && message.actionCapabilities?.includes("directory.resolve") === true, "connector feed missing");
          const requestId = `swap-rejoin-${attempt}`;
          plane.send({ type: "directory.resolve", requestId, nodeId, path: "." });
          if (rejoinedReply(await plane.wait(message => "requestId" in message && message.requestId === requestId, "directory probe unanswered"))) {
            console.log(`SIDECAR_SWAP rejoined port=${port} node=${nodeId}`);
            return;
          }
        } catch (error) { if (deadline.aborted) throw new Error(`Connector did not rejoin the sidecar on port ${port}`, { cause: error }); }
        finally { plane.close(); }
        await delay(1_000);
      }
    },
    async removeLane(port: number, name: string) {
      const plane = client(port, AbortSignal.timeout(90_000));
      try {
        await plane.connect();
        await plane.wait(message => message.type === "agent.feed.status" && message.nodeId === nodeId && message.status === "feed-available", "feed missing");
        // A pane that is still starting has no session yet, so recovery waits for it to run or go rather than passing over it.
        await plane.wait(() => readSwapLane(plane.messages, nodeId, name).status !== "starting", `Swap lane ${name} is still starting and was not removed`);
        const reading = readSwapLane(plane.messages, nodeId, name);
        if (reading.status !== "running") return;
        const target = reading.target;
        plane.send({ type: "agent.kill", requestId: "swap-lane", nodeId, sessionId: target.sessionId!, agentId: target.agentId, occurrenceId: target.occurrenceId, paneId: target.paneId, epoch: 1, takeover: true });
        const killed = await plane.wait(message => "requestId" in message && message.requestId === "swap-lane" && ["agent.kill.report", "agent.kill.stalled", "error"].includes(message.type), "lane stop unconfirmed");
        if (killed.type !== "agent.kill.report" || !killed.fullyRemoved) throw new Error(`Swap lane ${name} not removed: ${JSON.stringify(killed)}`);
      } finally { plane.close(); }
    },
  };
  if (process.platform === "win32") {
    const task = `-TaskPath '\\' -TaskName '${SIDECAR_TASK}'`;
    const taskState = async () => `task state ${(await powershell(`(Get-ScheduledTask ${task}).State`)).output.trim()}, sidecar processes ${(await sidecarProcesses()).length}`;
    return { ...common,
      async snapshot() {
        const [state, enabled, ...xml] = (await checked(powershell(`${taskXmlPolicy}
$t = Get-ScheduledTask ${task}; "$($t.State)"; "$($t.Settings.Enabled)"; Normalize-JourneyTask ([string](Export-ScheduledTask ${task}))`), "Sidecar task inspection")).split(/\r?\n/u);
        return { definitionHash: hash(xml.join("\n") + await readFile(installed.definitionPath, "utf8")), enabled: enabled?.trim() === "True", running: state?.trim() === "Running", processes: (await sidecarProcesses()).length };
      },
      async stopService() {
        await checked(powershell(`Disable-ScheduledTask ${task} | Out-Null; Stop-ScheduledTask ${task}`), "Sidecar task stop");
        // The task's job normally ends its processes; any still running after the wait belong to the installed sidecar and are ended directly.
        await until("Installed sidecar processes gone", 20_000, async () => (await installedProcesses()).length === 0).catch(async () => {
          const left = await installedProcesses();
          if (left.length > 0) await run("taskkill.exe", ["/F", "/T", ...left.flatMap(pid => ["/PID", String(pid)])]);
        });
        await until("Installed sidecar processes gone", DRAIN_CEILING_MS, async () => (await installedProcesses()).length === 0);
        console.error(`SIDECAR_SWAP service stopped: ${await taskState()}`);
      },
      async startService() {
        await checked(powershell(`Enable-ScheduledTask ${task} | Out-Null; if ((Get-ScheduledTask ${task}).State -ne 'Running') { Start-ScheduledTask ${task} }`), "Sidecar task start");
        await until("Installed sidecar process started", 30_000, async () => (await sidecarProcesses()).length > 0)
          .catch(async (error: unknown) => { throw new Error(`${(error as Error).message}: ${await taskState()}`); });
        console.error(`SIDECAR_SWAP service started: ${await taskState()}`);
      },
      async killTree(pids) {
        for (const pid of pids) await run("taskkill.exe", ["/PID", String(pid), "/T", "/F"]);
        await until("Fixture processes gone", DRAIN_CEILING_MS, async () => (await powershell(`@(Get-Process -Id ${pids.join(",")} -ErrorAction SilentlyContinue).Count`)).output.trim() === "0");
      },
    };
  }
  const domain = `gui/${process.getuid?.()}`, label = SIDECAR_TASK;
  return { ...common,
    async snapshot() {
      const status = await run("/bin/launchctl", ["print", `${domain}/${label}`]), loaded = !launchdJobGone(status);
      return { definitionHash: hash(await readFile(installed.definitionPath, "utf8")), enabled: loaded, running: loaded && /^\s*state = running$/mu.test(status.output), processes: (await sidecarProcesses()).length };
    },
    async stopService() {
      await bootOutSidecar(`${domain}/${label}`);
      await until("Installed sidecar processes gone", DRAIN_CEILING_MS, async () => (await installedProcesses()).length === 0);
    },
    async startService() {
      if (launchdJobGone(await run("/bin/launchctl", ["print", `${domain}/${label}`]))) await checked(run("/bin/launchctl", ["bootstrap", domain, installed.definitionPath]), "Sidecar bootstrap");
      else await checked(run("/bin/launchctl", ["kickstart", `${domain}/${label}`]), "Sidecar kickstart");
    },
    async killTree(pids) {
      for (const pid of pids) { try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } } }
      await until("Fixture processes gone", DRAIN_CEILING_MS, async () => (await run("/bin/ps", ["-p", pids.join(",")])).code !== 0);
    },
  };
}

export type SwapLane = { status: "absent" | "gone" | "starting" } | { status: "running"; target: AgentStateMessage };

/** Where a recorded lane stands, from the feed so far: never seen, removed, still without a session, or running. */
export function readSwapLane(messages: readonly ServerMessage[], nodeId: string, name: string): SwapLane {
  let latest: AgentStateMessage | undefined, gone = false;
  for (const message of messages) {
    if (message.type === "agent.state" && message.nodeId === nodeId && message.name === name) { latest = message; gone = false; }
    else if (message.type === "agent.gone" && latest !== undefined && message.occurrenceId === latest.occurrenceId && (message.nodeId ?? nodeId) === nodeId) gone = true;
  }
  if (latest === undefined) return { status: "absent" };
  if (gone) return { status: "gone" };
  return latest.sessionId === null ? { status: "starting" } : { status: "running", target: latest };
}

/** launchctl print: exit 113 with "Could not find service" is the only reading of a job that is gone. */
export function launchdJobGone(printed: { code: number; output: string }): boolean {
  if (printed.code === 113 && /Could not find service/iu.test(printed.output)) return true;
  if (printed.code === 0) return false;
  throw new Error(`launchctl print failed (exit ${printed.code}): ${printed.output.trim()}`);
}

/** Boots the job out and waits until launchd no longer reports it, so a restart never meets the old job still loaded (CAI-3130). */
export async function bootOutSidecar(target: string): Promise<void> {
  const result = await run("/bin/launchctl", ["bootout", target]);
  if (result.code !== 0 && !launchdJobGone(await run("/bin/launchctl", ["print", target]))) throw new Error(`Sidecar bootout failed: ${result.output.trim()}`);
  await until("Sidecar launchd job gone", DRAIN_CEILING_MS, async () => launchdJobGone(await run("/bin/launchctl", ["print", target])));
}

/** The marker finds a fixture before its PID is saved; the saved PID counts only while its start identity still matches. */
async function withRecordedFixture(record: SwapRecord, found: number[]): Promise<number[]> {
  if (record.fixture === undefined || found.includes(record.fixture.pid)) return found;
  const started = await startIdentity(record.fixture.pid).catch(() => undefined);
  return started === record.fixture.started ? [...found, record.fixture.pid] : found;
}

async function reservePort(): Promise<{ port: number; release: () => Promise<void> }> {
  const server = createServer();
  server.listen({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Port reservation has no address");
  return { port: address.port, release: () => new Promise(resolve => { if (server.listening) server.close(() => resolve()); else resolve(); }) };
}

async function startIdentity(pid: number): Promise<string> {
  return process.platform === "win32"
    ? (await checked(powershell(`(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CreationDate.ToUniversalTime().ToString('o')`), "Fixture start identity")).trim()
    : (await checked(run("/bin/ps", ["-o", "lstart=", "-p", String(pid)]), "Fixture start identity")).trim();
}

export type SwapOptions = { configPath: string; environment: NodeJS.ProcessEnv; stateDirectory: string };

async function swapInHost(options: SwapOptions): Promise<{ host: SwapHost; installed: Installed; recordPath: string }> {
  const installed = await readInstalled(options.configPath, options.environment);
  return { host: machineHost(installed), installed, recordPath: join(options.stateDirectory, SWAP_RECORD) };
}

export async function configureInstalledFixtureOperator(options: SwapOptions, answersFile: string): Promise<void> {
  const configPath = resolve(options.configPath);
  if (configPath !== resolve(resolveConfigFilePath(options.environment))) throw new Error("Fixture config path differs from the run's path");
  const { host, installed, recordPath } = await swapInHost(options);
  if (configPath !== resolve(resolveConfigFilePath(installed.definition.environment))) throw new Error("Fixture config path differs from the service's path");
  const { lockPath } = resolveHostInstallPaths(options.environment, installed.config.daemon.nodeId);
  const attempt = await tryTakeRunLock(lockPath, "configure install fixture operator");
  if (attempt.kind !== "held") throw new Error(describeLockRefusal(attempt));
  try { await applyFixtureOperator(options.stateDirectory, host, installed, recordPath, answersFile); }
  finally { attempt.lock.release(); }
}

/** Replaces only an operator this run's setup answers name, so a person's own install is never edited. */
export async function applyFixtureOperator(stateDirectory: string, host: SwapHost, installed: Pick<Installed, "config" | "text" | "configPath">, recordPath: string, answersFile: string): Promise<void> {
  const { sidecar } = installed.config;
  await recoverSwap(recordPath, host, sidecar.port);
  const current = await privateAccessFile(installed.configPath);
  if (current.bytes.toString("utf8") !== installed.text) throw new Error("Fixture config changed before operator setup");
  const access = sidecar.access;
  if (access === undefined) throw new Error("Installed fixture has no Access configuration");
  if (access.operatorEmail === FIXTURE_EMAIL) return;
  const { answers } = JSON.parse(await readFile(answersFile, "utf8")) as { answers: { cloudflare?: { allowedEmail?: string } } };
  // Setup trims the allowed email before it writes the operator.
  if (access.operatorEmail !== undefined && (typeof access.operatorEmail !== "string" || !["", answers.cloudflare?.allowedEmail?.trim()].includes(access.operatorEmail.trim()))) {
    throw new Error("Installed fixture has a different operator configured");
  }
  const updated = { ...installed.config, sidecar: { ...sidecar, access: { ...access, operatorEmail: FIXTURE_EMAIL } } };
  const text = serializeConfig(updated as CairnConfigInput, installed.configPath);
  const marker = randomUUID();
  await mkdir(stateDirectory, { recursive: true, mode: 0o700 });
  await writeSwapRecord(recordPath, { version: 1, marker, phase: "marked", directory: join(stateDirectory, `sidecar-operator-${marker}`), port: sidecar.port, lanes: [] });
  await afterRecord(recordPath, host, sidecar.port, () => Promise.resolve(), async () => {
    // If interrupted, recovery starts whichever config the atomic write left on disk.
    await host.stopService();
    const latest = await privateAccessFile(installed.configPath);
    if (latest.identity !== current.identity || !latest.bytes.equals(current.bytes)) throw new Error("Fixture config changed during operator setup");
    await writeAccessFile(installed.configPath, updated, true, text);
    if (await recoverSwap(recordPath, host, sidecar.port) !== "recovered") throw new Error("Fixture operator recovery record is missing");
  });
}

/** A stage entry: puts the installed sidecar back when an earlier stage died mid-swap. Options are built only when a record exists. */
export async function recoverSwapAtStageEntry(stage: string, stateDirectory: string, options: () => SwapOptions): Promise<"none" | "recovered"> {
  if (!existsSync(join(stateDirectory, SWAP_RECORD))) return "none";
  const { host, installed, recordPath } = await swapInHost(options());
  const outcome = await recoverSwap(recordPath, host, installed.config.sidecar.port);
  console.log(`SIDECAR_SWAP ${stage} entry recovery: ${outcome}`);
  return outcome;
}

/** Cleanup stages still run when recovery fails, so sign-ins and uninstall are not stranded; the recovery error is kept. */
export async function withStageRecovery<Value>(stage: string, recover: () => Promise<unknown>, work: () => Promise<Value>): Promise<Value> {
  let failure: Error | undefined;
  try { await recover(); }
  catch (error) { if (!["uninstall", "verify", "restore"].includes(stage)) throw error; failure = error instanceof Error ? error : new Error("Stage-entry recovery failed", { cause: error }); console.error(`SIDECAR_SWAP ${stage} entry recovery failed (${failure.message}); running the cleanup stage anyway`); }
  const result = await work().catch((error: unknown) => { throw failure === undefined ? error : bothFailed(`${stage} failed after its entry recovery failed`, error, failure); });
  if (failure !== undefined) throw failure;
  return result;
}

type Launched = { child: ChildProcess; lines: string[]; drained: () => Promise<void>; closeLog: () => Promise<void> };

/** What a caller adds to the copy: Node flags placed before the program, environment variables, and values its output must never show. */
export type SwapFixture = { nodeArguments: string[]; environment: NodeJS.ProcessEnv; secrets: string[] };
const NO_FIXTURE: SwapFixture = { nodeArguments: [], environment: {}, secrets: [] };

/** The copy's command line: the run marker first, the caller's Node flags just before the program, which stays last. */
export function copyArguments(definition: string[], marker: string, nodeArguments: readonly string[]): string[] {
  return [`--title=cairn-swap-${marker}`, ...definition.slice(0, -1), ...nodeArguments, definition.at(-1)!];
}

async function launch(installed: Installed, environment: NodeJS.ProcessEnv, marker: string, reserved: { port: number; release: () => Promise<void> }, log: FileHandle, fixture: SwapFixture): Promise<Launched> {
  const secrets = [installed.config.sidecar.authToken, ...fixture.secrets].filter((value): value is string => typeof value === "string" && value.length > 0);
  const lines: string[] = [];
  let written = 0, listening = false;
  const write = (line: string) => {
    const redacted = `${line}\n`;
    const bytes = Buffer.byteLength(redacted);
    if (written + bytes > LOG_LIMIT_BYTES) return;
    written += bytes;
    void log.write(redacted).catch(() => undefined);
  };
  const output = streamLines(secrets, line => { write(line); if (listening) lines.push(line); });
  write(`=== cairn sidecar swap fixture ${marker} started ${new Date().toISOString()} port=${reserved.port} ===`);
  await reserved.release();
  const child = spawn(installed.definition.program, copyArguments(installed.definition.arguments, marker, fixture.nodeArguments), {
    cwd: installed.definition.workingDirectory, env: environment, stdio: ["ignore", "pipe", "pipe", "ipc"], detached: process.platform !== "win32", windowsHide: true });
  for (const [stream, push] of [[child.stdout!, output.stdout], [child.stderr!, output.stderr]] as const) stream.on("data", (chunk: Buffer) => push(chunk.toString("utf8")));
  const exited = new Promise<void>(resolve => child.once("close", (code, signal) => { output.flush(); write(`=== cairn sidecar swap fixture ${marker} exited code=${code} signal=${signal} ${new Date().toISOString()} ===`); resolve(); }));
  const closeLog = async () => { if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) await Promise.race([exited, delay(5_000)]); await log.close().catch(() => undefined); };
  const settled = new AbortController();
  const reported = once(child, "message", { signal: AbortSignal.any([settled.signal, AbortSignal.timeout(READY_CEILING_MS)]) });
  const failed = Promise.race([
    once(child, "exit", { signal: settled.signal }).then(([code]) => { throw new Error(`Swapped sidecar exited ${code} before reporting its ports`); }),
    once(child, "error", { signal: settled.signal }).then(([error]) => { throw new Error(`Swapped sidecar did not start: ${(error as Error).message}`, { cause: error }); }),
  ]);
  reported.catch(() => undefined); failed.catch(() => undefined);
  let message: { type?: string; browserPort?: number; uplinkPort?: number };
  try { [message] = await Promise.race([reported, failed]) as [typeof message]; } finally { settled.abort(); }
  listening = true;
  child.disconnect();
  const uplink = installed.config.sidecar.fleet?.uplink?.port;
  if (message.type !== "cairn-sidecar-listening" || message.browserPort !== reserved.port || (uplink !== undefined && message.uplinkPort !== uplink)) {
    throw new Error(`Swapped sidecar reported ports ${JSON.stringify(message)}, expected browser ${reserved.port} and uplink ${uplink}`);
  }
  return { child, lines, drained: async () => { await Promise.race([exited, delay(5_000)]); output.flush(); }, closeLog };
}

/** The installed service is as it was before the swap, and no temporary port reached the tunnel. */
export async function restoreProblems(installed: { configPath: string; tunnelPath: string }, host: Pick<SwapHost, "snapshot">, before: { snapshot: ServiceSnapshot; configHash: string }, ports: number[]): Promise<string[]> {
  const after = await host.snapshot(), problems: string[] = [];
  if (!after.running || !after.enabled) problems.push(`service ${SIDECAR_TASK} running=${after.running} enabled=${after.enabled}`);
  if (after.definitionHash !== before.snapshot.definitionHash) problems.push(`service ${SIDECAR_TASK} definition changed`);
  if (hash(await readFile(installed.configPath, "utf8")) !== before.configHash) problems.push("installed config changed");
  const ingress = await readFile(installed.tunnelPath, "utf8").catch(() => undefined);
  if (ingress === undefined) problems.push(`tunnel config unreadable at ${installed.tunnelPath}`);
  for (const port of ports) if (ingress !== undefined && new RegExp(`service: http://[^\\s:]+:${port}\\b`, "u").test(ingress)) problems.push(`port ${port} is in tunnel ingress`);
  if (problems.length === 0) console.log(`SIDECAR_SWAP restored: service ${SIDECAR_TASK} running and enabled, definition hash equal, config hash equal, connector rejoined, ports ${ports.join(",")} absent from ingress`);
  return problems;
}

/** What a swap's body gets while the copy runs and the connector has rejoined it. */
export type Swapped = { port: number; recordLanes: (names: string[]) => Promise<void> };

/**
 * Swaps in the copy, runs `body`, then kills the copy and puts the service back through the same recovery a later stage
 * would run, so the normal path and a killed stage end the same way. Every failure after the record is written ends with
 * the service restored; output, config-copy and restore problems fail the swap after `body` succeeded.
 */
async function swapIn<Value>(options: SwapOptions, what: string, prepare: (directory: string) => Promise<SwapFixture>, body: (swapped: Swapped) => Promise<Value>, ports: () => number[] = () => []): Promise<Value> {
  const { host, installed, recordPath } = await swapInHost(options);
  const installedPort = installed.config.sidecar.port;
  await recoverSwap(recordPath, host, installedPort);
  const before = { snapshot: await host.snapshot(), configHash: hash(installed.text) };
  if (!before.snapshot.running || !before.snapshot.enabled) throw new Error("Installed sidecar service is not running before the swap");
  const reserved = await reservePort(), marker = randomUUID(), directory = join(options.stateDirectory, `sidecar-swap-${marker}`);
  const configHome = join(directory, "config"), copyPath = join(configHome, "cairn", "config.json");
  let record: SwapRecord = { version: 1, marker, phase: "marked", directory, port: reserved.port, lanes: [] };
  const update = async (fields: Partial<SwapRecord>) => { record = { ...record, ...fields }; await writeSwapRecord(recordPath, record); };
  let launched: Launched | undefined, log: FileHandle | undefined, value: Value | undefined;
  // The Windows launcher appends to the same log with Out-File, which cannot open it while this handle is open, so it closes before any start.
  const closeLog = async () => { await (launched === undefined ? log?.close().catch(() => undefined) : launched.closeLog()); };
  const problems = await afterRecord(recordPath, host, installedPort, async () => { await reserved.release(); await closeLog(); }, async () => {
    await mkdir(options.stateDirectory, { recursive: true, mode: 0o700 });
    await update({});
    await mkdir(join(configHome, "cairn"), { recursive: true, mode: 0o700 });
    const fixture = await prepare(directory);
    const copy = swapConfig(installed.config, reserved.port, installed.rosterPath);
    await writeFile(copyPath, `${JSON.stringify(copy, null, 2)}\n`, { mode: 0o600 });
    const environment: NodeJS.ProcessEnv = { ...installed.definition.environment, ...fixture.environment, XDG_CONFIG_HOME: configHome };
    const loaded = await loadConfig({ configPath: copyPath, environment });
    if (loaded.sidecar.port !== reserved.port || resolveDispatchRosterPath(loaded.fleet?.dispatchRosterPath, environment) !== installed.rosterPath) throw new Error("Swap config copy does not resolve to the reserved port and the installed roster");
    await host.stopService();
    await update({ phase: "stopped" });
    log = await open(installed.logPath, "a", 0o600);
    launched = await launch(installed, environment, marker, reserved, log, fixture);
    const pid = launched.child.pid!;
    await update({ phase: "launched", fixture: { pid, started: await startIdentity(pid) } });
    console.log(`SIDECAR_SWAP launched pid=${pid} port=${reserved.port} uplink=${installed.config.sidecar.fleet?.uplink?.port}`);
    await host.rejoined(reserved.port);
    value = await body({ port: reserved.port, recordLanes: names => update({ lanes: [...new Set([...record.lanes, ...names])] }) });
    const drift = configDrift(installed.config, JSON.parse(await readFile(copyPath, "utf8")), ALLOWED_DRIFT).map(path => `config copy changed at ${path}`);
    await host.killTree([pid]);
    console.log(`SIDECAR_SWAP ${what} pid=${pid}`);
    await launched.drained();
    await closeLog();
    const found = [...forbiddenOutput(launched.lines).map(line => `copy output: ${line}`), ...drift];
    if (await recoverSwap(recordPath, host, installedPort) !== "recovered") found.push("recovery found no swap record");
    return found;
  }).finally(closeLog);
  problems.push(...await restoreProblems(installed, host, before, [reserved.port, ...ports()]));
  if (problems.length > 0) throw new Error(`Sidecar swap (${what}) failed: ${problems.join("; ")}`);
  return value as Value;
}

/** Kills the copy outside the normal path and recovers from the record alone, as the next stage's entry would. */
export async function proveSwapRecovery(options: SwapOptions): Promise<void> {
  await swapIn(options, "forced kill", () => Promise.resolve(NO_FIXTURE), () => Promise.resolve());
}

/** Runs `work` against the copy, started with `prepare`'s fixture; `ports` names the caller's own listeners for the ingress check. */
export function withSwappedSidecar<Value>(options: SwapOptions, prepare: (directory: string) => Promise<SwapFixture>, work: (swapped: Swapped) => Promise<Value>, ports?: () => number[]): Promise<Value> {
  return swapIn(options, "stopped after use", prepare, work, ports);
}
