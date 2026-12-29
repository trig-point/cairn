#!/usr/bin/env node
import { spawn } from "node:child_process";
import { appendFile, readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { runInstallRunnerWatchdog } from "./install-runner-watchdog.mts";
import { isEntry } from "./driver-entry.mts";
import { HANG_CEILING_MS } from "./processes.mts";
import { parseWindowsReplicaInputs, parseWindowsMemberInputs, parseReplicaInputs } from "./install-inputs.mts";
import { accountHasSteps, oneComputerAccount } from "./one-computer.mts";
import { WINDOWS_MAINTENANCE_ROWS, windowsMaintenance } from "./windows-guest-maintenance.mts";
import { isGitHubLogin } from "./install-guests.mts";

type Config = { vm: string; secrets: string; store: string; runnerDir: string };
type Facts = { memoryGib: number; freeGib: number };
type Entry = { name: string; guest: string; writeBack?: boolean };
type Store = { list(): Entry[]; read(name: string): Buffer | undefined };
type GuestTool = {
  parseGuestConfig(raw: unknown): Config;
  fileStore(path: string): Store;
  CARRY_MAX_BYTES: number;
  windowsOps(run: typeof execute): { facts(vm: string, checkpoint: string): Promise<Facts>; storeCheck(path: string): Promise<{ ok: boolean }> };
  windowsGate(facts: Facts, start: boolean, checkpoint: string): string[];
};
type Role = { name: string; config: string; checkpoint: string };
export type HarnessCheck = { name: string; run(): Promise<void> };
export const MACHINE_SKIP_STEP = "Report machine not tested";

export function machineNotTested(machine: string, reason: string): string {
  return `${machine}: not tested (${reason.replace(/\s+/gu, " ").trim()})`;
}

export async function reportNotTested(machine: string, reason: string): Promise<void> {
  await summary([machineNotTested(machine, reason)]);
  await appendFile(required("GITHUB_OUTPUT"), "not_tested=true\n");
}

export async function machineReady(machine: string, verify: () => Promise<void>, report = reportNotTested): Promise<boolean> {
  try { await verify(); }
  catch (error) {
    const reasons = error instanceof AggregateError ? error.errors as unknown[] : [error];
    const reason = reasons.map(item => item instanceof Error ? item.message : String(item)).filter(Boolean).join(", ");
    await report(machine, reason || "Readiness check failed");
    return false;
  }
  return true;
}

export function machineSkipReported(steps: unknown): boolean {
  return Array.isArray(steps) && steps.some((step: unknown) =>
    step !== null && typeof step === "object" && "name" in step && step.name === MACHINE_SKIP_STEP &&
    "conclusion" in step && step.conclusion === "success");
}

async function carryInput(configVariable: string, inputVariable: string, sourceName: string, supplied?: GuestTool): Promise<unknown> {
  const tool = supplied ?? await import(pathToFileURL(required("CAIRN_WINDOWS_GUEST_TOOL")).href) as GuestTool;
  const config = tool.parseGuestConfig(await json(required(configVariable)));
  const store = tool.fileStore(config.store);
  const destination = required(inputVariable).toLowerCase();
  const entry = store.list().find(candidate => candidate.guest.toLowerCase() === destination);
  if (!entry || entry.name !== sourceName || entry.writeBack !== false) throw new Error(`${inputVariable} needs a readonly ${sourceName} carry mapping`);
  const bytes = store.read(entry.name);
  if (!bytes?.length || bytes.length > tool.CARRY_MAX_BYTES) throw new Error(`${sourceName} host copy missing, empty or too large`);
  return JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/u, "")) as unknown;
}

export function missingWorkflowInputs(environment: NodeJS.ProcessEnv, sharedOnly = false): string[] {
  const checks = Object.entries(environment).filter(([name]) => name.startsWith("CAIRN_PREFLIGHT_MISSING_"));
  if (!checks.length) throw new Error("workflow input checks are absent");
  const shared = ["CAIRN_CLOUDFLARE_ACCOUNT_ID", "CAIRN_DOWNLOADS_HOST", "CAIRN_DOWNLOADS_PAGE_HOST", "SELF_HOSTED_RUNNER_PREFIX", "INPUT_install_build", "INPUT_downloads"];
  return checks.filter(([, missing]) => missing !== "false").map(([name]) => name.slice("CAIRN_PREFLIGHT_MISSING_".length))
    .filter(name => !sharedOnly || shared.includes(name)).map(name => "harness blocked: missing " + name);
}

/** The summary line for the machines choice; a line starting "harness blocked: " stops the run. */
export function machinesChoice(environment: Readonly<Record<string, string | undefined>>): string[] {
  const machines = environment.MACHINES ?? "";
  return machines === "home" ? ["Machines: home"] : [`harness blocked: machines must be home, not ${machines || "empty"}`];
}

export async function routeMachines(): Promise<number> {
  const { MACHINES, REPLICA_TARGET, INSTALL_MODE } = process.env;
  await summary(machinesChoice(process.env));
  if (MACHINES !== "home") return 1;
  for (const [role, selected] of [
    ["host", REPLICA_TARGET !== "macos"],
    ["member", REPLICA_TARGET === "all" && INSTALL_MODE !== "previous-release"],
  ] as const) {
    if (selected) await appendFile(required("GITHUB_OUTPUT"), `${role}=true\n`);
  }
  return 0;
}

/** Says per system whether the run's account has steps. Only a system that gets "true" may start a guest. */
export async function routeAccount(): Promise<void> {
  const account = oneComputerAccount();
  if (account === undefined) throw new Error("missing CAIRN_ONE_COMPUTER_ACCOUNT");
  for (const platform of ["macos", "windows"] as const) {
    if (accountHasSteps(account, platform)) await appendFile(required("GITHUB_OUTPUT"), `${platform}=true\n`);
    else await summary([`${account}, ${platform}: not tested (no steps for this account yet)`]);
  }
}

export function driverInputChecks(platform = "all", tool?: GuestTool): HarnessCheck[] {
  if (!["all", "windows", "windows-host", "macos"].includes(platform)) throw new Error(`Invalid input platform ${platform}`);
  return [
    { platform: "windows", name: "host inputs", run: async () => {
      const problems: string[] = [];
      parseWindowsReplicaInputs(await carryInput("CAIRN_WINDOWS_GUEST_CONFIG", "CAIRN_WINDOWS_REPLICA_INPUT", "replica-input.json", tool), problems);
      if (problems.length) throw new AggregateError(problems);
    } },
    { platform: "windows", name: "member inputs", run: async () => {
      const problems: string[] = [];
      parseWindowsMemberInputs(await carryInput("CAIRN_WINDOWS_MEMBER_GUEST_CONFIG", "CAIRN_WINDOWS_MEMBER_INPUT", "member-input.json", tool), required("CAIRN_MEMBER_MACHINE"), problems);
      if (problems.length) throw new AggregateError(problems);
    } },
    { platform: "macos", name: "Mac inputs", run: async () => {
      const problems: string[] = [];
      const input = parseReplicaInputs(await json(required("CAIRN_REPLICA_INPUT")), problems);
      if (!input.cloudflareTokenFile && !(process.env.CAIRN_CLOUDFLARE_FILE ?? process.env.NIGHTLY_M1_CLOUDFLARE_TOKEN_FILE)?.trim()) problems.push("missing Cloudflare token file in both the Mac input and the workflow");
      if (problems.length) throw new AggregateError(problems);
    } },
  ].filter(check => platform === "all" || check.platform === platform || platform === "windows-host" && check.name === "host inputs");
}

export async function harnessChecks(checks: HarnessCheck[]): Promise<string[]> {
  const failures: string[] = [];
  for (const check of checks) {
    const started = Date.now();
    console.log(`Checking ${check.name} (0.0 s)`);
    try { await check.run(); }
    catch (error) {
      const messages = error instanceof AggregateError ? error.errors : [error];
      failures.push(...messages.map(message => `harness blocked: ${check.name}: ${message instanceof Error ? message.message : String(message)}`));
    }
    console.log(`Checked ${check.name} (${((Date.now() - started) / 1000).toFixed(1)} s)`);
  }
  return failures;
}

function required(variable: string): string {
  const value = process.env[variable];
  if (!value?.trim()) throw new Error(`missing ${variable}`);
  return value;
}

async function json(path: string): Promise<unknown> {
  return JSON.parse((await readFile(path, "utf8")).replace(/^\uFEFF/u, "")) as unknown;
}

async function execute(program: string, args: readonly string[], input?: string | Buffer): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolveResult, reject) => {
    const child = spawn(program, [...args], { stdio: "pipe", signal: AbortSignal.timeout(HANG_CEILING_MS), windowsHide: true });
    let stdout = "", stderr = "";
    child.stdin.end(input);
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    child.once("error", reject);
    child.once("close", code => resolveResult({ code: code ?? 1, stdout, stderr }));
  });
}

export const roles = (): Role[] => {
  const definitions = [
    { name: "host", config: "CAIRN_WINDOWS_GUEST_CONFIG", checkpoint: "CAIRN_WINDOWS_GUEST_CHECKPOINT" },
    { name: "member", config: "CAIRN_WINDOWS_MEMBER_GUEST_CONFIG", checkpoint: "CAIRN_WINDOWS_MEMBER_CHECKPOINT" },
  ];
  const failures: string[] = [];
  // The workflow leaves both member settings empty on a run without the member leg.
  if (!process.env.CAIRN_WINDOWS_MEMBER_GUEST_CONFIG?.trim() && !process.env.CAIRN_WINDOWS_MEMBER_CHECKPOINT?.trim()) definitions.pop();
  for (const role of definitions) for (const variable of [role.config, role.checkpoint]) {
    if (!process.env[variable]?.trim()) failures.push(`missing ${variable}`);
  }
  if (failures.length) throw new AggregateError(failures, failures.join("; "));
  return definitions.map(role => ({ name: role.name, config: required(role.config), checkpoint: required(role.checkpoint) }));
};

async function summary(lines: string[]): Promise<void> {
  for (const line of lines) console.log(line);
  await appendFile(required("GITHUB_STEP_SUMMARY"), lines.join("\n") + "\n");
}

export async function preflight(tool: GuestTool, selected = roles()): Promise<number> {
  const ops = tool.windowsOps(execute);
  const checks: HarnessCheck[] = selected.map(role => ({ name: `${role.name} saved files`, run: async () => {
    const config = tool.parseGuestConfig(await json(role.config));
    if (!(await ops.storeCheck(config.store)).ok) throw new Error("carry store check failed");
    const store = tool.fileStore(config.store);
    const failures: string[] = [];
    for (const entry of store.list().filter(listed => !isGitHubLogin(listed))) {
      try {
        const bytes = store.read(entry.name);
        if (!bytes?.length || bytes.length > tool.CARRY_MAX_BYTES) failures.push(`${entry.name}: saved file missing, empty or too large`);
      } catch { failures.push(`${entry.name}: saved file unreadable`); }
    }
    if (failures.length) throw new AggregateError(failures);
  } }));
  for (const role of selected) checks.push({ name: `${role.name} checkpoint and host memory`, run: async () => {
    const config = tool.parseGuestConfig(await json(role.config));
    const facts = await ops.facts(config.vm, role.checkpoint);
    const stops = tool.windowsGate(facts, true, role.checkpoint);
    if (stops.length) throw new AggregateError(stops);
  } });
  const failures = await harnessChecks(checks);
  await summary(failures.length ? failures : ["Harness preflight passed"]);
  return failures.length ? 1 : 0;
}

type MaintenanceTool = {
  parseGuestConfig(raw: unknown): Config;
  windowsOps(run: typeof execute): {
    facts(vm: string, checkpoint: string): Promise<{ state: string; checkpoints: string[]; disk: string; baseDisk: string }>;
    guest(vm: string, secrets: string, block: string, ...args: string[]): Promise<{ value: string }>;
  };
};

export async function maintenance(tool: MaintenanceTool, role: string | undefined, mode: string | undefined): Promise<number> {
  if ((role !== "host" && role !== "member") || (mode !== "pause" && mode !== "restore")) throw new Error("Invalid Windows maintenance request");
  const config = tool.parseGuestConfig(await json(required(role === "host" ? "CAIRN_WINDOWS_GUEST_CONFIG" : "CAIRN_WINDOWS_MEMBER_GUEST_CONFIG")));
  const checkpoint = required(role === "host" ? "CAIRN_WINDOWS_GUEST_CHECKPOINT" : "CAIRN_WINDOWS_MEMBER_CHECKPOINT");
  const ops = tool.windowsOps(execute);
  const facts = await ops.facts(config.vm, checkpoint);
  if (mode === "restore" && facts.state === "Off") {
    await summary(["Windows guest already off. The next run starts from its checkpoint."]);
    return 0;
  }
  if (facts.state !== "Running" || !facts.checkpoints.includes(checkpoint) || !facts.baseDisk || !/\.avhdx$/iu.test(facts.disk)
    || facts.disk.toLowerCase() === facts.baseDisk.toLowerCase()) throw new Error("Expected the running Windows guest on its checkpoint child disk");
  const run = `${required("GITHUB_RUN_ID")}-${required("GITHUB_RUN_ATTEMPT")}`;
  const { value } = await ops.guest(config.vm, config.secrets, windowsMaintenance, mode, run);
  const lines = value.trim().split(/\r?\n/u);
  if (!value.trim()) throw new Error("No Windows maintenance readback");
  await summary(lines);
  if (mode === "restore" && value.trim() === "OK: no maintenance settings were saved for this run") return 0;
  if (lines.length !== WINDOWS_MAINTENANCE_ROWS) throw new Error("Incomplete Windows maintenance readback");
  return lines.every(line => line.startsWith("OK: ")) ? 0 : 1;
}

if (isEntry(import.meta.url, "install-preflight")) {
  const started = process.hrtime.bigint();
  try {
    if (process.argv[2] === "workflow-inputs") {
      const failures = missingWorkflowInputs(process.env, process.argv[3] === "shared");
      await summary(failures.length ? failures : ["Workflow inputs passed"]);
      process.exitCode = failures.length ? 1 : 0;
    } else if (process.argv[2] === "watch-runners") {
      await runInstallRunnerWatchdog(process.env);
      process.exitCode = 0;
    } else if (process.argv[2] === "route-machines") {
      process.exitCode = await routeMachines();
    } else if (process.argv[2] === "route-account") {
      await routeAccount();
      process.exitCode = 0;
    } else if (process.argv[2] === "machines") {
      const lines = machinesChoice(process.env);
      await summary(lines);
      process.exitCode = lines.some(line => line.startsWith("harness blocked: ")) ? 1 : 0;
    } else if (process.argv[2] === "inputs") {
      const failures = await harnessChecks(driverInputChecks(process.argv[3]));
      await summary(failures.length ? failures : ["Driver inputs passed"]);
      process.exitCode = failures.length ? 1 : 0;
    } else {
      const tool = await import(pathToFileURL(required("CAIRN_WINDOWS_GUEST_TOOL")).href) as GuestTool & MaintenanceTool;
      process.exitCode = process.argv[2] === "maintenance" ? await maintenance(tool, process.argv[3], process.argv[4]) : await preflight(tool);
    }
  } catch (error) {
    await summary([`harness blocked: preflight unavailable (${error instanceof Error ? error.message : String(error)})`]);
    process.exitCode = 1;
  }
  const emitter = process.env.CAIRN_TELEMETRY_HELPER;
  if (emitter) {
    try {
      const result = await execute(process.execPath, [emitter, "component-run", "--component-kind", "helper", "--component-name", "install-preflight.mts", "--duration-ms",
        String((process.hrtime.bigint() - started) / 1_000_000n), "--exit-code", String(process.exitCode)]);
      if (result.code !== 0) console.error("Harness preflight telemetry emission failed");
    } catch { console.error("Harness preflight telemetry emission failed"); }
  } else console.error("Harness preflight telemetry helper unavailable");
}
