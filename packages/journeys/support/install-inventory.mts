#!/usr/bin/env node
import { createHash } from "node:crypto";
import { appendFile, lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, win32 } from "node:path";

import { HERDR_SIGNING_IDENTITY_NAME, PRODUCT_NAMES } from "@cairn/contract/config-values";

export type InventoryCommand = (program: string, args: string[]) => Promise<string>;
export type ProcessRow = { pid: number; ppid: number; command: string };
export type Planted = { files: { path: string; sha256: string }[]; profile: { path: string; lines: string[] } };
export const CHECK_STAGES = ["nothing-running", "keys-removed", "owned-files-unchanged"] as const;
export type CheckStage = typeof CHECK_STAGES[number];

// Every leftover filter reads this list.
const NAMES = PRODUCT_NAMES.map(name => name.toLowerCase());
const ANY_NAME = NAMES.join("|");
const DOTTED_NAME = new RegExp(`(?:^|[.-])(?:${ANY_NAME})(?:[.-]|$)`, "iu");
const TASK_NAME = new RegExp(`(?:^|[\\\\.-])(?:${ANY_NAME})(?:[.-]|$)`, "iu");
// The test machine keeps this task across installs.
const GUEST_RUNNER_TASK = "\\cairn-guest-runner";
const isProductTask = (name: string) => TASK_NAME.test(name) && name.toLowerCase() !== GUEST_RUNNER_TASK;
// Service and keychain names are free text, so a name counts unless it sits inside a longer word; a capital starts a new word ("CairnRelay").
const anyCase = (name: string) => [...name].map(letter => `[${letter}${letter.toUpperCase()}]`).join("");
const NAMED_WORD = new RegExp(`(?:(?<![a-zA-Z])|(?<=[a-z])(?=[A-Z]))(?:${NAMES.map(anyCase).join("|")})(?![a-z])`, "u");

/** The message's product name: the first listed name in the leftover's own file name, "Cairn" when it holds none. A folder or computer name may hold the other. */
function product(leftover: string): string {
  const file = leftover.replace(/[\\/]+$/u, "").split(/[\\/]/u).at(-1) ?? "";
  const name = NAMED_WORD.exec(file)?.[0].toLowerCase() ?? NAMES[0]!;
  return `${name[0]!.toUpperCase()}${name.slice(1)}`;
}

const sha256 = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");

function replicaRunnerLabel(): string | undefined {
  const repository = process.env.GITHUB_REPOSITORY, runner = process.env.RUNNER_NAME;
  return repository && runner ? `actions.runner.${repository.replaceAll("/", "-")}.${runner}` : undefined;
}

function scheduledTaskRows(records: unknown): string[] {
  if (!Array.isArray(records)) throw new Error("Unreadable scheduled-task inventory");
  return records.map((record: unknown) => {
    if (record === null || typeof record !== "object" || !("path" in record) || !("name" in record)
      || typeof record.path !== "string" || typeof record.name !== "string" || !record.path.startsWith("\\") || !record.name.trim()) {
      throw new Error("Malformed scheduled-task inventory row");
    }
    return `${record.path}${record.name}`;
  }).sort();
}

export const scheduledTaskInventory = (output: string): string[] => scheduledTaskRows(JSON.parse(output)).filter(isProductTask);

export async function windowsScheduledTasks(command: InventoryCommand, runningOnly = false): Promise<string[]> {
  const filter = runningOnly ? " | Where-Object State -eq 'Running'" : "";
  return scheduledTaskInventory(await command("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    `$ErrorActionPreference='Stop'; $rows=@(Get-ScheduledTask${filter} | ForEach-Object { @{path=$_.TaskPath;name=$_.TaskName} }); ConvertTo-Json -InputObject $rows -Compress`]));
}

export function launchdInventory(output: string): string[] {
  const [header, ...rows] = output.trim().split(/\r?\n/u);
  if (header === undefined || !/^PID\s+Status\s+Label$/u.test(header) || !rows.some(row => row.trim().length > 0)) throw new Error("Unreadable launchctl inventory");
  return rows.filter(row => row.trim().length > 0).flatMap(row => {
    const fields = /^(?:-|\d+)\s+-?\d+\s+(\S+)$/u.exec(row.trim());
    if (fields?.[1] === undefined) throw new Error("Malformed launchctl inventory row");
    if (fields[1] === replicaRunnerLabel()) return [];
    return DOTTED_NAME.test(fields[1]) || fields[1] === "com.aidb.corpus.install" ? [fields[1]] : [];
  }).sort();
}

export function macInventoryProbes(
  run: (program: string, args: string[]) => Promise<{ code: number; stdout: string; output: string }>,
  capture: boolean,
) {
  const probe = async (program: string, args: string[]) => {
    const result = await run(program, args);
    if (!capture) return result.output;
    if (result.code !== 0) throw new Error(`${basename(program)} exited ${result.code}; output withheld`);
    return result.stdout;
  };
  return {
    services: async () => {
      const output = await probe("/bin/launchctl", ["list"]), labels = launchdInventory(output);
      return `${output.split("\n").filter((row, index) => index === 0 || labels.includes(row.trim().split(/\s+/u).at(-1) ?? "")).join("\n")}\n`;
    },
    processes: () => probe("/bin/ps", ["-axo", "pid,ppid,stat,etime,comm"]),
  };
}

export function keychainInventory(output: string, include = new RegExp(`${NAMED_WORD.source}|${anyCase(HERDR_SIGNING_IDENTITY_NAME)}`, "u")): string[] {
  if (output.trim() === "") throw new Error("Unreadable keychain inventory");
  const records = output.split(/(?=^keychain:)/mu).filter(record => record.trim() !== "");
  return records.flatMap(record => {
    const header = /^keychain: "[^\n]+"\r?\nversion: \d+\r?\nclass: ("[a-zA-Z0-9]{4}"|0x[\da-fA-F]+)[\t ]*\r?\nattributes:\r?(?:\n|$)/u.exec(record);
    if (header === null) throw new Error("Malformed keychain inventory record");
    // The header holds the keychain's path, so an account named like the product would match every item there.
    if (!include.test(record.slice(header[0].length))) return [];
    // An unreadable label still has to name the item, so the class stands in for it.
    const label = /^\s+(?:"(?:svce|labl|srvr)"|0x0000000[17])\s*<blob>=(?:0x[\da-fA-F]+\s+)?"([^"\r\n]+)"\r?$/mu.exec(record)?.[1]
      ?? `class:${header[1]}`;
    return [`${label}:${sha256(record.trim())}`];
  }).sort();
}

export const keychainLabels = (output: string): string[] => keychainInventory(output).map(entry => entry.slice(0, entry.lastIndexOf(":")));

// A root may not sit inside a longer word: "bin/cairn" does not take "bin/cairnfoo", nor "cairn-uninstall-" "mycairn-uninstall-".
function runsFrom(command: string, root: string): boolean {
  const literal = root.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const start = /^[a-z]/iu.test(root) ? "(?<![a-z])" : "", end = /[\\/-]$/u.test(root) ? "" : "(?![a-z])";
  return new RegExp(`${start}${literal}${end}`, "iu").test(command);
}

/** Processes started from a Cairn folder, except the harness's own process tree (itself, its parent and their children). */
export function cairnProcesses(rows: ProcessRow[], roots: string[], harness = [process.pid, process.ppid]): string[] {
  if (rows.length === 0) throw new Error("Unreadable process list");
  const parents = new Map(rows.map(row => [row.pid, row.ppid]));
  const ours = (pid: number) => {
    for (let current = pid, steps = 0; current > 0 && steps <= rows.length; current = parents.get(current) ?? 0, steps++) if (harness.includes(current)) return true;
    return false;
  };
  return rows.flatMap(row => {
    const root = roots.find(candidate => runsFrom(row.command, candidate));
    return root === undefined || ours(row.pid) ? [] : [`${product(root)} process still running: ${row.pid} ${row.command}`];
  });
}

export async function macRunning(home: string, command: InventoryCommand): Promise<string[]> {
  const services = launchdInventory(await command("/bin/launchctl", ["list"])).map(label => `${product(label)} service still loaded: ${label}`);
  const rows = (await command("/bin/ps", ["-axww", "-o", "pid=,ppid=,command="])).split("\n").flatMap(line => {
    const fields = /^\s*(\d+)\s+(\d+)\s+(.+)$/u.exec(line);
    return fields === null ? [] : [{ pid: Number(fields[1]), ppid: Number(fields[2]), command: fields[3]! }];
  });
  return [...services, ...cairnProcesses(rows, NAMES.flatMap(name => [`${join(home, ".local/share", name)}/`, join(home, ".local/bin", name)]))];
}

export const WINDOWS_RUNNING_SOURCE = "$ErrorActionPreference='Stop'; @{tasks=@(Get-ScheduledTask | ForEach-Object { @{path=$_.TaskPath;name=$_.TaskName;actions=@($_.Actions | ForEach-Object { @{command=$_.Execute;arguments=$_.Arguments} })} }); services=@(Get-Service | ForEach-Object { $_.Name }); "
  + "processes=@(Get-CimInstance Win32_Process | ForEach-Object { @{pid=[int]$_.ProcessId;ppid=[int]$_.ParentProcessId;command=(@($_.ExecutablePath,$_.CommandLine) -join ' ')} })} | ConvertTo-Json -Depth 6 -Compress";

// The CLI's kept-gateways manifest owns the folder and task definition used by this black-box check.
const KEPT_WSL_TASK = "\\kept-model-gateways-wsl";
type KeptDefinitionReading = { path?: unknown; text?: unknown } | null;
type WindowsTaskAction = { command?: unknown; arguments?: unknown } | null;
type WindowsTaskRow = { path: string; name: string; actions?: unknown };
type KeptManifestReading = {
  version?: unknown; containers?: unknown; volumes?: unknown; receiptImages?: unknown; kinds?: unknown;
  files?: readonly ({ name?: unknown; sha256?: unknown } | null)[];
  wslHolder?: { name?: unknown; distribution?: unknown; socket?: unknown; definitions?: readonly KeptDefinitionReading[] };
};

function keptActionCommand(definition: string, task: WindowsTaskRow): string | undefined {
  const value = task.actions;
  const actions: readonly unknown[] = Array.isArray(value) ? value : value !== null && typeof value === "object" ? [value] : [];
  if (actions.length !== 1) return undefined;
  const action = actions[0] as WindowsTaskAction | undefined;
  const read = (field: string) => {
    const prefix = `Task/Actions/Exec/${field}=`;
    const line = definition.split("\n").find((entry) => entry.startsWith(prefix));
    return line === undefined ? undefined : Buffer.from(line.slice(prefix.length), "base64").toString("utf8");
  };
  return typeof action?.command === "string" && action.command === read("Command") && typeof action.arguments === "string" && action.arguments === read("Arguments")
    ? action.command : undefined;
}

async function validKeptWslFolder(home: string, running: WindowsTaskRow): Promise<boolean> {
  const folder = join(home, ".kept-model-gateways");
  const manifestPath = join(folder, "kept.json");
  try {
    if (!(await lstat(folder)).isDirectory() || !(await lstat(manifestPath)).isFile() || !(await lstat(join(folder, "remove.txt"))).isFile()) return false;
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as KeptManifestReading | null;
    if (manifest?.version !== 1 || ![manifest.containers, manifest.volumes, manifest.receiptImages, manifest.files, manifest.kinds].every(Array.isArray)) return false;
    const holder = manifest.wslHolder;
    const definitions = holder?.definitions;
    if (!Array.isArray(definitions) || definitions.length !== 2) return false;
    const [task, launcher] = definitions as readonly KeptDefinitionReading[];
    const launcherName = `${KEPT_WSL_TASK.slice(1)}.ps1`;
    if (holder?.name !== KEPT_WSL_TASK.slice(1) || typeof holder.distribution !== "string" || holder.distribution.trim() !== holder.distribution
      || holder.distribution === "" || /["\p{Cc}]/u.test(holder.distribution)
      || typeof holder.socket !== "string" || !/^unix:\/\/\/[^"\p{Cc}]+$/u.test(holder.socket)
      || task?.path !== `windows-task:${KEPT_WSL_TASK}` || typeof task.text !== "string"
      || launcher?.path !== win32.join(folder, launcherName) || typeof launcher.text !== "string" || launcher.text === "") return false;
    const command = keptActionCommand(task.text, running);
    if (command === undefined) return false;
    if (command !== "powershell.exe") {
      const host = win32.basename(command);
      if (!/^cairn-task-host-[0-9a-f]{64}\.exe$/u.test(host) || command.toLowerCase() !== win32.join(folder, host).toLowerCase()
        || !(await lstat(join(folder, host))).isFile()) return false;
    }
    const launcherPath = join(folder, launcherName);
    if (!(await lstat(launcherPath)).isFile() || (await readFile(launcherPath, "utf8")).replace(/^\uFEFF/u, "") !== launcher.text) return false;
    for (const file of manifest.files!) {
      const name = file?.name;
      if (typeof name !== "string" || name === "" || name === "." || name === ".." || win32.basename(name) !== name || name.includes(":")) return false;
      const path = join(folder, name);
      if (!(await lstat(path)).isFile() || sha256(await readFile(path)) !== file?.sha256) return false;
    }
    return true;
  } catch (error) {
    if (error instanceof SyntaxError || (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR"))) return false;
    throw error;
  }
}

export async function windowsRunning(output: string, localAppData: string, harness?: number[], home?: string): Promise<string[]> {
  const listing = JSON.parse(output) as { tasks?: unknown; services?: unknown; processes?: unknown } | null;
  const rows = listing?.processes, services = listing?.services;
  if (!Array.isArray(services) || !services.every(name => typeof name === "string") || !Array.isArray(rows)
    || !rows.every((row: Partial<ProcessRow> | null) => Number.isInteger(row?.pid) && Number.isInteger(row?.ppid) && typeof row?.command === "string")) throw new Error("Unreadable Windows process listing");
  const tasks = scheduledTaskRows(listing!.tasks);
  const keptWsl = (listing!.tasks as WindowsTaskRow[]).find(task => `${task.path}${task.name}`.toLowerCase() === KEPT_WSL_TASK);
  const orphan = keptWsl !== undefined && (home === undefined || !await validKeptWslFolder(home, keptWsl)) ? [`Gateway WSL task has no valid kept folder: ${keptWsl.path}${keptWsl.name}`] : [];
  return [...tasks.filter(isProductTask).map(task => `${product(task)} task still registered: ${task}`), ...orphan,
    ...services.filter(name => NAMED_WORD.test(name)).map(name => `${product(name)} Windows service still present: ${name}`),
    // Uninstall's after-exit cleaner runs from the temporary folder as cmd /c cairn-uninstall-<id>.cmd.
    ...cairnProcesses(rows as ProcessRow[], NAMES.flatMap(name => [`${localAppData.replace(/[\\/]+$/u, "")}\\${name}\\`, `${name}-uninstall-`]), harness)];
}

/** The key pairs setup makes; the same paths the harness reads to fingerprint the run's deploy keys. */
export function cairnKeyPaths(stateHome: string, home: string, node: string): string[] {
  const corpus = NAMES.map(name => join(stateHome, name, "keys", `${name}-${node}-corpus`)), producer = join(home, ".config", "aidb-corpus", "id_ed25519");
  return [...corpus, producer].flatMap(path => [path, `${path}.pub`]);
}

export async function existingPaths(paths: string[]): Promise<string[]> {
  const present: string[] = [];
  for (const path of paths) {
    try { await lstat(path); present.push(path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  return present;
}

/** A key or keychain item left after uninstall passes only when it predates install or uninstall's output names it whole: "id_ed25519.pub" does not name "id_ed25519". */
export function unnamedKeys(left: string[], before: string[], uninstallOutput: string): string[] {
  const named = (item: string) => new RegExp(`(?<![\\w/\\\\.-])${item.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?=[:,]|\\s\\(|$)`, "imu").test(uninstallOutput);
  return left.filter(item => !before.includes(item) && !named(item)).map(item => `${product(item)} key left and not named: ${item}`);
}

const profileLines = (text: string) => { const lines = text.split(/\r?\n/u); if (lines.at(-1) === "") lines.pop(); return lines.map(line => sha256(line)); };

/** Plants files a person owns before install (a profile line, a file in .ssh, a small corpus-like folder) and hashes the existing files named. */
export async function plantOwnedFiles(home: string, run: string, profile: string, existing: string[] = []): Promise<Planted> {
  await mkdir(dirname(profile), { recursive: true });
  await appendFile(profile, `\n# install check ${run}: uninstall must keep this line\n`);
  const corpus = join(home, `install-check-corpus-${run}`);
  const files: [string, string][] = [[join(home, ".ssh", `install-check-${run}`), `planted ssh file ${run}\n`], [join(corpus, "aidb-conventions.md"), "# Conventions\n"],
    [join(corpus, "_inbox", "draft.md"), "A draft.\n"], [join(corpus, "_global", "personal", "note.md"), "A note.\n"]];
  for (const [path, text] of files) {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, text, { flag: "wx", mode: 0o600 });
  }
  const owned = await Promise.all(existing.map(async path => ({ path, sha256: sha256(await readFile(path)) })));
  return { files: [...files.map(([path, text]) => ({ path, sha256: sha256(text) })), ...owned], profile: { path: profile, lines: profileLines(await readFile(profile, "utf8")) } };
}

/** Planted files stay byte-identical; the profile keeps every earlier line in order, and added lines pass. */
export async function changedOwnedFiles(planted: Planted): Promise<string[]> {
  const read = (path: string) => readFile(path).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return undefined; throw error; });
  const failures: string[] = [];
  for (const file of planted.files) {
    const bytes = await read(file.path);
    if (bytes === undefined) failures.push(`Planted file missing: ${file.path}`);
    else if (sha256(bytes) !== file.sha256) failures.push(`Planted file changed: ${file.path}`);
  }
  const text = await read(planted.profile.path);
  if (text === undefined) return [...failures, `Planted file missing: ${planted.profile.path}`];
  const after = profileLines(text.toString("utf8"));
  let position = 0;
  for (const [index, line] of planted.profile.lines.entries()) {
    while (position < after.length && after[position] !== line) position++;
    if (position === after.length) return [...failures, `Profile line ${index + 1} missing or changed: ${planted.profile.path}`];
    position++;
  }
  return failures;
}

/** Runs each check under its own stage name; a check that throws fails its stage rather than passing. */
export async function runUninstallChecks(checks: Record<CheckStage, () => Promise<string[]>>, outcomes: Record<string, string>,
  record?: (stage: CheckStage, passed: boolean) => Promise<void>): Promise<void> {
  const failures: string[] = [];
  for (const stage of CHECK_STAGES) {
    let found: string[];
    try { found = await checks[stage](); }
    catch (error) { found = [`check could not run: ${error instanceof Error ? error.message : String(error)}`]; }
    outcomes[stage] = found.length === 0 ? "success" : "failure";
    failures.push(...found.map(line => `${stage}: ${line}`));
    try { await record?.(stage, found.length === 0); }
    catch (error) {
      failures.push(`${stage} receipt: ${error instanceof Error ? error.message : "write failed"}`);
    }
  }
  if (failures.length > 0) throw new Error(failures.join("; "));
}

export async function collectFailures(steps: (() => Promise<void>)[]): Promise<unknown[]> {
  const errors: unknown[] = [];
  for (const step of steps) {
    try { await step(); } catch (error) { errors.push(error); }
  }
  return errors;
}
