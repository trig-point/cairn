#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { once, type EventEmitter } from "node:events";
import { setImmediate } from "node:timers/promises";
import { emitHelperRun } from "../packages/cli/src/command-telemetry.ts";

const aptSettings = [
  { key: "Acquire::ForceIPv4", value: "true" },
  { key: "Acquire::Retries", value: "3" },
];
const signals = ["SIGHUP", "SIGINT", "SIGTERM"] as const;
const processTableArgs = ["-eo", "pgid=,stat="];
const playwrightArgs = ["--filter", "@cairn/web", "exec", "playwright"];
const installLimitMinutes = 6;
const installLimitMs = installLimitMinutes * 60 * 1000;
const terminateGraceMs = 5_000;

type LaunchCommand = (command: string, args: string[], options: SpawnOptions) =>
  EventEmitter & Pick<ChildProcess, "pid" | "exitCode" | "signalCode" | "stdout">;
type RunCommand = (command: string, args: string[], captureStdout?: boolean, limitInstall?: boolean) =>
  Promise<{ exitCode: number | null; stdout: string; stalled: boolean }>;

function sudo(args: string[], input?: string): string {
  return execFileSync("sudo", ["-n", ...args], {
    input, encoding: "utf8", stdio: ["pipe", "pipe", "inherit"], windowsHide: true,
  });
}

function readUnprivilegedProcessTable(): string {
  return execFileSync("ps", processTableArgs, {
    encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], windowsHide: true,
  });
}

async function waitForInstallerGroup(pid: number, readProcessTable: () => string): Promise<void> {
  const group = String(pid);
  const hasLiveMember = (line: string) => {
    const [processGroup, state] = line.trim().split(/\s+/u);
    return processGroup === group && state !== undefined && !/^[XZ]/u.test(state);
  };
  while (readProcessTable().split("\n").some(hasLiveMember)) {
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
}

function readReportedPackages(stdout: string): string[] | undefined {
  const lines = stdout.trimEnd().split(/\r?\n/u);
  const heading = lines.findIndex((line) => line.startsWith("Missing system dependencies ("));
  if (heading === -1) return undefined;
  const count = /^Missing system dependencies \((\d+)\):$/u.exec(lines[heading] ?? "")?.[1];
  const packages = lines.slice(heading + 1).map(
    (line) => /^ {2}([a-z0-9][a-z0-9+.-]*(?::[a-z0-9][a-z0-9-]*)?)$/u.exec(line)?.[1],
  );
  if (packages.length === 0 || packages.length !== Number(count) || !packages.every((name) => name !== undefined)) {
    return undefined;
  }
  return packages;
}

async function checkSystemPackages(runCommand: RunCommand): Promise<number> {
  const check = await runCommand("pnpm", [...playwrightArgs, "install-deps", "--dry-run", "chromium"], true);
  if (check.exitCode === 0) {
    process.stdout.write(check.stdout);
    return 0;
  }
  if (check.exitCode === null) return 1;
  const packages = check.exitCode === 1 ? readReportedPackages(check.stdout) : undefined;
  if (!packages) {
    console.error("Could not check Chromium system packages:", check.stdout.trim());
    return check.exitCode;
  }

  const missing = [];
  for (const name of packages) {
    const query = await runCommand("dpkg-query", ["-W", "-f", "${db:Status-Status}\\n", "--", name], true);
    if (query.exitCode === null) return 1;
    if (query.exitCode !== 0 && query.exitCode !== 1) {
      console.error(`Could not check installed status for ${name}`);
      return query.exitCode;
    }
    if (query.exitCode === 1 || !query.stdout.split("\n").includes("installed")) missing.push(name);
  }
  if (missing.length === 0) return 0;
  console.error(`Missing Chromium system packages: ${missing.join(", ")}`);
  return 1;
}

export async function installChromium(
  env: NodeJS.ProcessEnv,
  runSudo = sudo,
  launch: LaunchCommand = spawn,
  readProcessTable = readUnprivilegedProcessTable,
): Promise<number> {
  const preinstalled = env.CAIRN_BROWSER_SYSTEM_DEPS === "preinstalled";
  let installer: ReturnType<LaunchCommand> | undefined;
  let cancelled = false;
  let forceStop: ReturnType<typeof setTimeout> | undefined;
  const signalGroup = (pid: number, signal: "SIGTERM" | "SIGKILL") => {
    try {
      if (preinstalled) process.kill(-pid, signal);
      else runSudo(["kill", signal === "SIGTERM" ? "-TERM" : "-KILL", "--", `-${pid}`]);
    } catch (error) {
      console.error("Could not signal the Chromium installer:", error);
    }
  };
  const stopInstaller = () => {
    if (installer?.pid === undefined) return;
    const pid = installer.pid;
    signalGroup(pid, "SIGTERM");
    forceStop ??= setTimeout(() => signalGroup(pid, "SIGKILL"), terminateGraceMs);
  };
  const runCommand: RunCommand = async (command, args, captureStdout = false, limitInstall = false) => {
    installer = launch(command, args, {
      detached: true, stdio: ["ignore", captureStdout ? "pipe" : "inherit", "inherit"], windowsHide: true,
    });
    const child = installer;
    let stdout = "";
    let stalled = false;
    if (captureStdout) child.stdout?.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    const timer = limitInstall ? setTimeout(() => {
      stalled = true;
      console.error(`Chromium install stalled after ${installLimitMinutes} minutes: ${[command, ...args].join(" ")}`);
      stopInstaller();
    }, installLimitMs) : undefined;
    let exitCode: number | null;
    try {
      [exitCode] = await once(child, "close") as [number | null, NodeJS.Signals | null];
      clearTimeout(timer);
      if ((cancelled || stalled) && child.pid !== undefined) {
        const readGroupState = preinstalled ? readProcessTable : () => runSudo(["ps", ...processTableArgs]);
        await waitForInstallerGroup(child.pid, readGroupState);
      }
    } finally {
      clearTimeout(timer);
      clearTimeout(forceStop);
      forceStop = undefined;
    }
    return { exitCode: cancelled || stalled ? null : exitCode, stdout, stalled };
  };
  const cancel = () => {
    if (cancelled) return;
    cancelled = true;
    if (installer?.pid === undefined) return;
    if (!preinstalled && (installer.exitCode !== null || installer.signalCode !== null)) return;
    stopInstaller();
  };
  const install = async (args: string[]) => {
    const first = await runCommand("pnpm", args, false, true);
    if (!first.stalled || cancelled) return first.exitCode ?? 1;
    const second = await runCommand("pnpm", args, false, true);
    return second.exitCode ?? 1;
  };
  // Actions signals the step PID, so workflow callers use exec.
  for (const signal of signals) process.on(signal, cancel);

  let aptConfig: string | undefined;
  try {
    if (preinstalled) {
      await setImmediate();
      if (cancelled) return 1;
      const dependencyStatus = await checkSystemPackages(runCommand);
      if (dependencyStatus !== 0) return dependencyStatus;
      return await install([...playwrightArgs, "install", "chromium"]);
    }

    // The drop-in must sort after the runner image's zz-retries file.
    aptConfig = runSudo(["mktemp", "/etc/apt/apt.conf.d/zzz-cairn-playwright-XXXXXXXX"]).trim();
    if (!aptConfig) throw new Error("APT drop-in path is missing");
    runSudo(["chmod", "0644", aptConfig]);
    const expected = aptSettings.map(({ key, value }) => `${key} "${value}";`);
    runSudo(["tee", aptConfig], `${expected.join("\n")}\n`);
    const effective = runSudo(["apt-config", "dump", ...aptSettings.map(({ key }) => key)]);
    process.stdout.write(effective);
    const lines = new Set(effective.split("\n"));
    for (const setting of expected) {
      if (!lines.has(setting)) throw new Error(`APT option missing or overridden: ${setting}`);
    }

    await setImmediate();
    if (cancelled) return 1;
    return await install([...playwrightArgs, "install", "--with-deps", "chromium"]);
  } finally {
    try {
      if (aptConfig) runSudo(["rm", "-f", "--", aptConfig]);
    } finally {
      for (const signal of signals) process.off(signal, cancel);
    }
  }
}

if (import.meta.main) {
  const started = process.hrtime.bigint();
  const exitCode = await installChromium(process.env).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  });
  process.exitCode = exitCode;
  await emitHelperRun("install-chromium.mts", started, exitCode, process.env);
}
