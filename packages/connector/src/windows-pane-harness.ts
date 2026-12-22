import { once } from "node:events";
import { closeSync, fstatSync, lstatSync, openSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { win32 } from "node:path";

import { HARNESS_ALTERNATES_CAP, isHarnessCliPath, isHarnessVersion,
  type HarnessCli, type HarnessReading, type HarnessVersion } from "@cairn/contract/fleet";
import { Deadline, type MonotonicClock } from "@cairn/herdr-client";
import { quote } from "@cairn/host-service";

import type { EnvironmentProbeOptions, WindowsProbePane } from "./environment-probe.ts";
import { HARNESS_CLIS, type CopyReading, type PaneCliCopies, type PanePrimary } from "./pane-harness.ts";
import { buildPaneCliProbe, classifyPaneCliShell, paneCliCopyIdentity, readPaneCliProbe } from "./pane-cli-probe.ts";
import type { UplinkTimer } from "./uplink/socket.ts";

type Shell = "ps" | "cmd";
type PaneLookup = Omit<CopyReading, "identity" | "version"> & { kind: "file" } | { kind: "absent" | "non-file" };
type ByCli<Value> = Readonly<Record<HarnessCli, Value>>;
type Version = HarnessReading<HarnessVersion>;
type WindowsCopyEnvironment = Readonly<{ cwd?: string; path: string; shell?: string; executionPolicy?: string }>;
type ProvidedPath = Readonly<{ winner?: string; searchPath: readonly string[]; cwd?: string; pathext?: string }>;
type Timing = Readonly<{ clock: MonotonicClock; timer: UplinkTimer }>;
const systemTimer: UplinkTimer = { setTimeout, clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>) };

export type WindowsHarnessPort = Readonly<{
  createPrivateDirectory(directory: string, signal: AbortSignal): Promise<void>;
  /** Resolves after the child tree is gone, including on cancellation. */
  readVersion(path: string, options: WindowsCopyEnvironment & Readonly<{ signal: AbortSignal; budgetMs: number }>): Promise<Version>;
  providedPathCopies(cli: HarnessCli, signal: AbortSignal): Promise<ProvidedPath>;
}>;

export type WindowsHarnessReading = Readonly<{
  context: WindowsCopyEnvironment;
  clis: ByCli<PaneCliCopies>;
  service?: ByCli<readonly CopyReading[]>;
}>;

const WINDOWS_HARNESS_WORK_MS = 25_000;
const WINDOWS_HARNESS_ALTERNATES_MS = 8_000;
const WINDOWS_HARNESS_CLOSE_MS = WINDOWS_HARNESS_WORK_MS + WINDOWS_HARNESS_ALTERNATES_MS + 5_000;
const WINDOWS_COPY_LIMIT_MS = 5_000;
const RESULT_MAX_BYTES = 256 * 1024;
const LOOKUP_MAX_BYTES = 192 * 1024;
const METADATA = "pane.txt";
const RESULT = "result.json";

const WINDOWS_HISTORY_READY = "cairn-history-off";
// The setup line has no lookup text or nonce. An echo of it cannot pass the marker check.
const WINDOWS_HISTORY_SETUP = "& { if (Get-Module PSReadLine) { Set-PSReadLineOption -HistorySaveStyle SaveNothing -AddToHistoryHandler { $false } -ErrorAction Stop }; [Console]::WriteLine(('cairn-history-' + 'off')) }";

export function createWindowsHarnessObserver(port: WindowsHarnessPort, accept: (reading: WindowsHarnessReading) => void): NonNullable<EnvironmentProbeOptions["windowsHarness"]> {
  return { workMs: WINDOWS_HARNESS_WORK_MS, closeMs: WINDOWS_HARNESS_CLOSE_MS,
    observe: async pane => {
      const shell = await waitForShell(pane);
      const directory = win32.join(pane.root, "pane-harness-" + pane.nonce);
      if (lstatSync(directory, { throwIfNoEntry: false }) !== undefined) throw new Error("Harness probe directory already exists");
      try {
        const protection = new AbortController();
        const timeout = pane.timer.setTimeout(() => protection.abort(), pane.work.remainingMs());
        try {
          await port.createPrivateDirectory(directory, AbortSignal.any([pane.signal, protection.signal]));
        } finally {
          pane.timer.clearTimeout(timeout);
        }
        if (pane.signal.aborted || pane.work.expired()) return;
        const command = windowsPaneCommand(shell, directory);
        if (command === undefined) throw new Error("Unsupported Windows probe path");
        if (shell === "ps") await disableHistory(pane);
        await pane.send(command);
        for (;;) {
          pane.signal.throwIfAborted();
          if (statSync(win32.join(directory, METADATA), { throwIfNoEntry: false })?.isFile() === true) break;
          const wait = new AbortController();
          try {
            await Promise.race([once(pane.signal, "abort", { signal: wait.signal }).then(() => pane.signal.throwIfAborted()), pane.pause()]);
          } finally {
            wait.abort();
          }
        }
        try {
          await writeWindowsHarnessResult(directory, pane.nonce, shell, port, pane.signal, pane.work, pane);
        } finally {
          const reading = readWindowsHarnessResult(directory, pane.nonce);
          if (!pane.signal.aborted && reading !== undefined) accept(reading);
        }
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
  };
}

async function waitForShell(pane: WindowsProbePane): Promise<Shell> {
  for (;;) {
    const name = await pane.foregroundShell();
    if (name !== undefined) {
      const shell = classifyPaneCliShell("win32", name);
      if (shell === "ps" || shell === "cmd") return shell;
      throw new Error("Unsupported Windows probe shell");
    }
    await pane.pause();
  }
}

async function disableHistory(pane: WindowsProbePane): Promise<void> {
  await pane.send(WINDOWS_HISTORY_SETUP);
  while (!(await pane.read())?.split(/\r?\n/u).some(line => line.trim() === WINDOWS_HISTORY_READY)) await pane.pause();
}

function windowsPaneCommand(shell: Shell, directory: string): string | undefined {
  const metadata = win32.join(directory, METADATA);
  const probes = (["claude", "codex"] satisfies Array<"claude" | "codex">)
    .map(cli => buildPaneCliProbe(shell, cli, win32.join(directory, cli)));
  if (!probes.every(probe => probe !== undefined)) return undefined;
  const temporary = metadata + ".tmp";
  if (shell === "ps") {
    const pathLookups = ["muse", "agy"].map(cli => `$${cli} = Get-Command ${cli} -ErrorAction SilentlyContinue`);
    const args = ["(Get-Location).ProviderPath", "$env:Path", "$env:PATHEXT", "(Get-Process -Id $PID).Path", "[string](Get-ExecutionPolicy)",
      "[string]$muse.CommandType", "[string]$muse.Path", "[string]$agy.CommandType", "[string]$agy.Path"];
    const record = "[IO.File]::WriteAllText(" + quote(temporary) + ", ([string[]]@(" + args.join(", ") + ") -join [char]0))";
    return "& { $ErrorActionPreference = 'Stop'; " + [...probes.map(probe => probe.text), ...pathLookups, record,
      "[IO.File]::Move(" + quote(temporary) + ", " + quote(metadata) + ")"].join("; ") + " }";
  }

  const driver = win32.join(directory, "lookup.cmd");
  const commands = [];
  for (const probe of probes) {
    if (probe.script === undefined) return undefined;
    writeFileSync(probe.script.path, probe.script.body, { flag: "wx" });
    commands.push(probe.text + " || exit /b 1");
  }
  writeFileSync(driver, [
    "@echo off", "setlocal EnableExtensions DisableDelayedExpansion",
    ...commands, "setlocal EnableDelayedExpansion",
    'set "cairn_muse_macro="', 'set "cairn_agy_macro="',
    ...["muse", "agy"].map(cli => `for /f "tokens=1 delims==" %%M in ('doskey.exe /macros:cmd.exe') do if /i "%%M"=="${cli}" set "cairn_${cli}_macro=1"`),
    "> \"" + temporary + "\" (", "echo(!CD!", "echo(!PATH!", "echo(!PATHEXT!", "echo(!ComSpec!", "echo(!cairn_muse_macro!",
    "echo(!NoDefaultCurrentDirectoryInExePath!", "echo(!cairn_agy_macro!", "echo(END", ")",
    "move /y \"" + temporary + "\" \"" + metadata + "\" >nul", "",
  ].join("\r\n"), { flag: "wx" });
  return '"%ComSpec%" /d /u /v:off /s /c ""' + driver + '""';
}

function readBounded(path: string, cap: number, encoding: BufferEncoding): string {
  const file = openSync(path, "r");
  try {
    const info = fstatSync(file);
    if (!info.isFile() || info.size > cap) throw new Error("Invalid harness probe file");
    const buffer = Buffer.alloc(info.size + 1);
    let total = 0;
    while (total < buffer.length) {
      const size = readSync(file, buffer, total, buffer.length - total, null);
      if (size === 0) break;
      total += size;
    }
    if (total !== info.size) throw new Error("Harness probe file changed while reading");
    return buffer.subarray(0, total).toString(encoding);
  } finally {
    closeSync(file);
  }
}

async function allClis<Value>(read: (cli: HarnessCli) => Promise<Value>): Promise<ByCli<Value>> {
  const [claude, codex, muse, agy] = await Promise.all([read("claude"), read("codex"), read("muse"), read("agy")]);
  return { claude, codex, muse, agy };
}

async function copyIdentity(path: string): Promise<string> {
  return await paneCliCopyIdentity("cmd", path).catch(() => win32.normalize(path).toLowerCase());
}

function searchPath(path: string, cwd: string): string[] {
  return path.split(";").map(folder => folder.replace(/^"|"$/gu, "")).filter(Boolean).map(folder => win32.resolve(cwd, folder));
}

/** muse and agy have no shell probe of their own, so they are looked up on the pane's PATH. */
async function lookupOnPath(cli: HarnessCli, shell: Shell, cwd: string, path: string, extensions: string, kind: string, selected: string,
  signal: AbortSignal): Promise<PaneLookup> {
  if (shell === "ps") {
    if (kind === "") return { kind: "absent" };
    return kind === "Application" || kind === "ExternalScript" ? { kind: "file", path: selected } : { kind: "non-file" };
  }
  if (kind === "1") return { kind: "non-file" };
  const directories = selected === "" ? [cwd, ...searchPath(path, cwd)] : searchPath(path, cwd);
  for (const directory of directories) {
    for (const extension of (extensions || ".COM;.EXE;.BAT;.CMD").split(";")) {
      if (signal.aborted) return { kind: "absent" };
      const candidate = win32.join(directory, cli + extension);
      if (/^\.(?:com|exe|bat|cmd|ps1)?$/iu.test(extension)
        && await stat(candidate).then(info => info.isFile(), () => false)) return { kind: "file", path: candidate };
    }
  }
  return { kind: "absent" };
}

async function scanCopies(cli: HarnessCli, directories: readonly string[], extensions: string, signal: AbortSignal,
  winner?: string, excluded?: string): Promise<{ paths: Array<{ path: string; identity: string }>; total: number }> {
  const suffixes = [...new Set(extensions.toLowerCase().split(";").concat([".exe", ".cmd", ".bat", ".ps1", ""]))]
    .filter(suffix => ["", ".exe", ".cmd", ".bat", ".ps1"].includes(suffix));
  const seen = new Set(excluded === undefined ? [] : [excluded]);
  const candidates = [winner, ...directories.filter(folder => win32.isAbsolute(folder))
    .flatMap(folder => suffixes.map(suffix => win32.join(folder, cli + suffix)))];
  const paths: Array<{ path: string; identity: string }> = [];
  for (const path of candidates) {
    if (signal.aborted) break;
    if (!isHarnessCliPath(path, cli) || !await stat(path).then(info => info.isFile(), () => false)) continue;
    const identity = await copyIdentity(path);
    if (seen.has(identity)) continue;
    seen.add(identity);
    if (paths.length < HARNESS_ALTERNATES_CAP) paths.push({ path, identity });
  }
  return { paths, total: seen.size - Number(excluded !== undefined) };
}

export async function readWindowsCopy(port: WindowsHarnessPort, path: string, environment: WindowsCopyEnvironment,
  signal: AbortSignal, timer = systemTimer, remainingMs = WINDOWS_COPY_LIMIT_MS): Promise<Version> {
  const budgetMs = Math.min(WINDOWS_COPY_LIMIT_MS, Math.floor(remainingMs));
  const expired: Version = { status: "unknown", reason: "timed-out" };
  if (signal.aborted || budgetMs <= 0) return expired;
  const controller = new AbortController();
  const combined = AbortSignal.any([signal, controller.signal]);
  const timeout = timer.setTimeout(() => controller.abort(), budgetMs);
  try {
    const version = await port.readVersion(path, { ...environment, budgetMs, signal: combined });
    return combined.aborted ? expired : version;
  } catch {
    return combined.aborted ? expired : { status: "unknown", reason: "command-failed" };
  } finally {
    timer.clearTimeout(timeout);
  }
}

function stageResult(directory: string, nonce: string, status: "primary" | "complete", reading: WindowsHarnessReading): void {
  const target = win32.join(directory, RESULT);
  const result = JSON.stringify({ nonce, status, reading });
  if (Buffer.byteLength(result) > RESULT_MAX_BYTES) throw new Error("Harness probe result exceeded its limit");
  writeFileSync(target + ".tmp", result, { flag: "wx" });
  renameSync(target + ".tmp", target);
}

function validCopy(cli: HarnessCli, value: CopyReading): boolean {
  return isHarnessCliPath(value.path, cli) && typeof value.identity === "string"
    && (value.version.status === "read" ? isHarnessVersion(value.version.value.version)
      : value.version.status === "unknown" && typeof value.version.reason === "string");
}

function readWindowsHarnessResult(directory: string, nonce: string): WindowsHarnessReading | undefined {
  try {
    const envelope = JSON.parse(readBounded(win32.join(directory, RESULT), RESULT_MAX_BYTES, "utf8")) as {
      nonce: string; status: "primary" | "complete"; reading: WindowsHarnessReading;
    };
    const { reading, status } = envelope;
    if (envelope.nonce !== nonce || (status !== "primary" && status !== "complete")
      || typeof reading.context.path !== "string" || !win32.isAbsolute(reading.context.cwd ?? "")) return undefined;
    for (const cli of HARNESS_CLIS) {
      const { primary, alternates } = reading.clis[cli];
      const service = reading.service?.[cli];
      if (primary.kind === "file" ? !validCopy(cli, primary) : primary.kind !== "absent" && primary.kind !== "non-file") return undefined;
      if (status === "complete" && (alternates === undefined || service === undefined)) return undefined;
      if (alternates !== undefined && (!Number.isSafeInteger(alternates.total) || alternates.total < alternates.copies.length
        || alternates.copies.length > HARNESS_ALTERNATES_CAP || !alternates.copies.every(copy => validCopy(cli, copy)))) return undefined;
      if (service !== undefined && (service.length > HARNESS_ALTERNATES_CAP || !service.every(copy => validCopy(cli, copy)))) return undefined;
    }
    return reading;
  } catch {
    return undefined;
  }
}

async function writeWindowsHarnessResult(directory: string, nonce: string, shell: Shell, port: WindowsHarnessPort,
  signal: AbortSignal, work: Deadline, timing: Timing): Promise<void> {
  const encoding = shell === "ps" ? "utf8" : "utf16le";
  // The seventh field is muse's path in PowerShell, before agy's kind and path, and agy's doskey macro in cmd.
  const [cwd, path, pathext, executable, policyOrMacro, kindOrNoCurrentDirectory, musePathOrAgyMacro, agyKind, agyPath] = readBounded(win32.join(directory, METADATA), LOOKUP_MAX_BYTES, encoding)
    .split(shell === "ps" ? "\0" : "\r\n");
  if (!cwd || !win32.isAbsolute(cwd) || path === undefined || !executable || !win32.isAbsolute(executable)) {
    throw new Error("Invalid pane harness context");
  }
  const context = { cwd, path, shell: executable, ...(shell === "ps" && policyOrMacro ? { executionPolicy: policyOrMacro } : {}) };
  const paneDirectories = searchPath(path, cwd);
  const lookup = (cli: HarnessCli, kind: string | undefined, selected: string | undefined) =>
    lookupOnPath(cli, shell, cwd, path, pathext ?? "", kind ?? "", selected ?? "", signal);
  const muse = shell === "ps" ? lookup("muse", kindOrNoCurrentDirectory, musePathOrAgyMacro) : lookup("muse", policyOrMacro, kindOrNoCurrentDirectory);
  const agy = shell === "ps" ? lookup("agy", agyKind, agyPath) : lookup("agy", musePathOrAgyMacro, kindOrNoCurrentDirectory);
  const primaryOf = async (cli: HarnessCli): Promise<PaneCliCopies> => {
    const frame = cli === "muse" ? await muse : cli === "agy" ? await agy : readPaneCliProbe(shell, cli, readBounded(win32.join(directory, cli), LOOKUP_MAX_BYTES, encoding));
    if (frame === undefined) throw new Error("Invalid pane harness lookup");
    if (frame.kind !== "file") return { primary: { kind: frame.kind } };
    if (!isHarnessCliPath(frame.path, cli)) return { primary: { kind: "non-file" } };
    const primary: PanePrimary = { kind: "file", path: frame.path, identity: await copyIdentity(frame.path),
      version: await readWindowsCopy(port, frame.path, context, signal, timing.timer, work.remainingMs()) };
    return { primary };
  };
  const clis = await allClis(primaryOf);
  stageResult(directory, nonce, "primary", { context, clis });

  const controller = new AbortController();
  const altSignal = AbortSignal.any([signal, controller.signal]);
  const deadline = Deadline.at(timing.clock() + WINDOWS_HARNESS_ALTERNATES_MS, timing.clock);
  const timeout = timing.timer.setTimeout(() => controller.abort(), WINDOWS_HARNESS_ALTERNATES_MS);
  const versions = async (copies: readonly Omit<CopyReading, "version">[], environment: WindowsCopyEnvironment): Promise<CopyReading[]> => {
    const results: CopyReading[] = [];
    for (const copy of copies) {
      results.push({ ...copy, version: await readWindowsCopy(port, copy.path, environment, altSignal, timing.timer, deadline.remainingMs()) });
    }
    return results;
  };
  try {
    const paneCandidates = allClis(async cli => {
      const { primary } = clis[cli];
      return await scanCopies(cli, paneDirectories, pathext ?? "", altSignal, undefined, primary.kind === "file" ? primary.identity : undefined);
    });
    const serviceCandidates = allClis(async cli => {
      const lookup = await port.providedPathCopies(cli, altSignal);
      const candidates = await scanCopies(cli, lookup.searchPath, lookup.pathext ?? pathext ?? "", altSignal, lookup.winner);
      return { candidates, environment: { path: lookup.searchPath.join(";"), ...(lookup.cwd === undefined ? {} : { cwd: lookup.cwd }) } };
    });
    const [paneFound, serviceFound] = await Promise.all([paneCandidates, serviceCandidates]);
    if (altSignal.aborted) return;
    const service = await allClis(cli => versions(serviceFound[cli].candidates.paths, serviceFound[cli].environment));
    const withAlternates = await allClis(async cli => ({ primary: clis[cli].primary,
      alternates: { copies: await versions(paneFound[cli].paths, context), total: paneFound[cli].total } }));
    if (!signal.aborted) stageResult(directory, nonce, "complete", { context, clis: withAlternates, service });
  } finally {
    timing.timer.clearTimeout(timeout);
  }
}
