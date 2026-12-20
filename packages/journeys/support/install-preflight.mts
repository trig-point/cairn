#!/usr/bin/env node
import { spawn } from "node:child_process";
import { appendFile, readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { runInstallRunnerWatchdog } from "./install-runner-watchdog.mts";
import { isEntry } from "./driver-entry.mts";
import { HANG_CEILING_MS } from "./processes.mts";
import { parseWindowsReplicaInputs, parseWindowsMemberInputs, parseReplicaInputs } from "./install-inputs.mts";
import { windowsMaintenance } from "./windows-guest-maintenance.mts";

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

const HOME_RUNNER_LABELS = ["replica", "cairn-windows-install-guest", "cairn-windows-member-guest"];
// Labels every self-hosted Windows runner can carry; a selector made only of these could match a home runner.
const SHARED_RUNNER_LABELS = ["self-hosted", "windows", "linux", "macos", "x64", "arm64", "cairn"];

/** The runner labels a cloud variable names, or the "harness blocked: " line that stops the run. */
function cloudLabels(variable: string, raw: string | undefined): { names: string[] } | { blocked: string } {
  let labels: unknown;
  try { labels = JSON.parse(raw ?? ""); } catch { labels = undefined; }
  if (!Array.isArray(labels) || !labels.every(label => typeof label === "string" && label.trim()) || !labels.includes("self-hosted")) {
    return { blocked: `harness blocked: ${variable} must be a JSON list of runner labels that includes self-hosted` };
  }
  const names = labels as string[], lower = names.map(label => label.toLowerCase());
  const home = names.filter((_label, index) => HOME_RUNNER_LABELS.includes(lower[index]!));
  if (home.length) return { blocked: `harness blocked: ${variable} names a home runner label: ${home.join(", ")}` };
  if (!lower.includes("windows")) return { blocked: `harness blocked: ${variable} must include the Windows label` };
  if (lower.every(label => SHARED_RUNNER_LABELS.includes(label))) return { blocked: `harness blocked: ${variable} needs a cloud-only label so it cannot match a home runner` };
  return { names };
}

/** Summary lines for the home or cloud choice; a line starting "harness blocked: " stops the run. */
export function machinesChoice(environment: Readonly<Record<string, string | undefined>>, scheduled = environment.GITHUB_EVENT_NAME === "schedule"): string[] {
  const machines = environment.MACHINES ?? "";
  if (environment.GITHUB_EVENT_NAME === "schedule") return machines === "home"
    ? ["Machines: home"] : ["harness blocked: scheduled installs require home machines"];
  if (scheduled && machines !== "cloud") return ["harness blocked: Install slots require CAIRN_INSTALL_MACHINES=cloud"];
  if (machines === "home") return ["Machines: home"];
  if (machines !== "cloud") return [`harness blocked: machines must be home or cloud, not ${machines || "empty"}`];
  const lines = ["Machines: cloud"];
  if (!scheduled && environment.PLATFORM === "macos") return [...lines, "Mac legs selected for this run use the M1"];
  const host = cloudLabels("CAIRN_CLOUD_WINDOWS_HOST_LABELS", environment.CLOUD_LABELS);
  lines.push("blocked" in host ? host.blocked : `Windows host runner: ${host.names.join(", ")}`);
  if (scheduled && "names" in host) {
    const labels = host.names.map(label => label.toLowerCase());
    if (!labels.includes("cairn-cloud-windows-host") || labels.includes("cairn-cloud-windows-member"))
      lines.push("harness blocked: Install slot selectors must use only their own role label (cairn-cloud-windows-host)");
  }
  if (!scheduled && environment.REPLICA_TARGET === "all") lines.push("Mac legs selected for this run use the M1, and a Mac member, when the install mode runs one, joins the cloud Windows host");
  if (!scheduled && environment.REPLICA_TARGET === "all" && environment.INSTALL_MODE !== "previous-release") {
    const member = cloudLabels("CAIRN_CLOUD_WINDOWS_MEMBER_LABELS", environment.MEMBER_LABELS);
    lines.push("blocked" in member ? member.blocked : `The Windows member that joins the Mac host runs on ${member.names.join(", ")}`);
  }
  lines.push("Skipped on cloud: Hyper-V driver input check, guest reset, sign-in carry and guest release");
  return lines;
}

export async function routeMachines(scheduled = process.env.GITHUB_EVENT_NAME === "schedule" || Boolean(process.env.INSTALL_SLOT)): Promise<number> {
  const { MACHINES, REPLICA_TARGET, INSTALL_MODE, CLOUD_LABELS, MEMBER_LABELS } = process.env;
  if (scheduled) {
    const lines = machinesChoice(process.env, scheduled);
    const ready = !lines.some(line => line.startsWith("harness blocked:"));
    await summary(ready ? lines : [machineNotTested("Windows host", "WINDOWS_ROUTE_UNAVAILABLE")]);
    await appendFile(required("GITHUB_OUTPUT"), `host=${ready}\n`);
    return 0;
  }
  if (MACHINES !== "home" && MACHINES !== "cloud") {
    await summary(machinesChoice(process.env));
    return 1;
  }
  await summary([`Machines: ${MACHINES}`]);
  for (const [role, selected, variable, raw] of [
    ["host", REPLICA_TARGET !== "macos", "CAIRN_CLOUD_WINDOWS_HOST_LABELS", CLOUD_LABELS],
    ["member", REPLICA_TARGET === "all" && INSTALL_MODE !== "previous-release", "CAIRN_CLOUD_WINDOWS_MEMBER_LABELS", MEMBER_LABELS],
  ] as const) {
    if (!selected) continue;
    const labels = MACHINES === "cloud" ? cloudLabels(variable, raw) : undefined;
    const ready = labels === undefined || "names" in labels;
    if (!ready) await summary([machineNotTested(`Windows ${role}`, "WINDOWS_ROUTE_UNAVAILABLE")]);
    await appendFile(required("GITHUB_OUTPUT"), `${role}=${ready}\n`);
  }
  return 0;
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
    for (const entry of store.list()) {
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

async function maintenance(tool: MaintenanceTool, role: string | undefined, mode: string | undefined): Promise<number> {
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
  if (lines.length !== 6) throw new Error("Incomplete Windows maintenance readback");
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
