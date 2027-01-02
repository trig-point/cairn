import { AsyncLocalStorage } from "node:async_hooks";
import { execFile, execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, sep, win32 } from "node:path";
import type { HarnessReading, HarnessVersion } from "@cairn/contract/fleet";
import { serviceCommandPolicy, serviceCommandIdentity, withServiceCommandIdentity, type ToolRun, type ToolRunner } from "./command-policy.ts";

export type Answer = Readonly<Record<string, unknown>>;
export type StepFailure = Readonly<{ step: string; message: string }>;
export type ScriptOutcome = Readonly<{ exitCode?: number }> & (
  | Readonly<{ answer: Answer }>
  | Readonly<{ failure: StepFailure; answer?: Answer }>);

const POWERSHELL = "powershell.exe";
const RESULT_MARKER = "cairn-task-result:";
/** The longest a PowerShell call may run; past it, the call fails and its process is ended. */
export const POWERSHELL_CALL_CEILING_SECONDS = 120;
const SINGLE_QUOTES = new RegExp(`['${String.fromCodePoint(0x2018, 0x2019, 0x201a, 0x201b)}]`, "gu");

/** A PowerShell single-quoted literal; PowerShell also closes such a string on the curly single quotes. */
export function quote(value: string): string {
  return `'${value.replace(SINGLE_QUOTES, (mark) => mark + mark)}'`;
}

export const WINDOWS_ADD_TYPE_PRELUDE = `# Retry a vanished CodeDOM output once without hiding other compilation failures.
function Add-CairnType([string]$TypeDefinition) {
  for ($attempt = 1; $attempt -le 2; $attempt++) {
    try { Add-Type -TypeDefinition $TypeDefinition -ErrorAction Stop; return }
    catch {
      $missing = $_.Exception
      while ($null -ne $missing -and $missing -isnot [IO.FileNotFoundException]) { $missing = $missing.InnerException }
      if ($null -eq $missing -or [IO.Path]::GetExtension($missing.FileName) -ine '.dll' -or
          [IO.Path]::GetDirectoryName($missing.FileName).TrimEnd([IO.Path]::DirectorySeparatorChar) -ine [IO.Path]::GetTempPath().TrimEnd([IO.Path]::DirectorySeparatorChar)) { throw }
      if ($attempt -eq 2) { throw "Add-Type compilation DLL was missing after one retry: $($missing.FileName)" }
    }
  }
}
`;

// Shared by every script: fail on any error, report one framed JSON line, never a progress stream.
const PRELUDE = `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$CairnPowerShell = '${POWERSHELL}'
${WINDOWS_ADD_TYPE_PRELUDE}
function Emit($value) { [Console]::Out.WriteLine('${RESULT_MARKER}' + (ConvertTo-Json -InputObject $value -Compress -Depth 6)) }
function Find-Task([string]$name) {
  try { return Get-ScheduledTask -TaskPath '\\' -TaskName $name -ErrorAction Stop }
  catch { if ($_.FullyQualifiedErrorId -like 'CmdletizationQuery_NotFound*') { return $null }; throw }
}
function Describe-Task($task) {
  @{ name = [string]$task.TaskName; taskPath = [string]$task.TaskPath; state = [string]$task.State
     timeLimit = [string]$task.Settings.ExecutionTimeLimit; restartCount = [int]$task.Settings.RestartCount
     restartInterval = [string]$task.Settings.RestartInterval; runLevel = [string]$task.Principal.RunLevel
     triggerLimits = @($task.Triggers | ForEach-Object { [string]$_.ExecutionTimeLimit })
     actions = @($task.Actions | ForEach-Object { ([string]$_.Execute + ' ' + [string]$_.Arguments).Trim() }) }
}
$step = 'start'
`;

/** PowerShell 5.1 re-quotes native arguments itself and mangles these shapes, so a launcher refuses them. */
export function nativeArgumentProblem(argument: string): string | undefined {
  if (argument === "") return "an empty argument is dropped by PowerShell";
  if (argument.includes("\"")) return `argument ${argument} contains a double quote`;
  if (/\s/u.test(argument) && argument.endsWith("\\")) return `argument ${argument} has spaces and a trailing backslash`;
  return undefined;
}

/** How to run one framed-answer script: the executable and script, or why it cannot be run. */
export type ScriptInvocation = Readonly<{ executable: string; script: string }> | Readonly<{ failure: StepFailure }>;

export function scriptInvocation(operation: string, body: string): ScriptInvocation {
  return encodedInvocation(operation, `# cairn-operation: ${operation}\n${PRELUDE}${body}`);
}

/** Describes a script without allocating its temporary file. */
export function encodedInvocation(operation: string, script: string): ScriptInvocation {
  if (operation.includes("\0") || script.includes("\0")) return { failure: { step: operation, message: "the script contains a null character" } };
  return { executable: POWERSHELL, script };
}

export type PowerShellScriptFile = Readonly<{ argumentList: readonly string[]; close(): void }>;

// Started from PowerShell 7, a 5.1 child inherits 7's module folders first and cannot load Get-Acl (CAI-3723).
// It shares a line, so error line numbers stay; a "# cairn-operation:" first line stays first, where it is read back.
const OWN_MODULES_FIRST = '$env:PSModulePath = "$PSHOME\\Modules;$env:PSModulePath"; ';

/** Stages a BOM script without consuming the child's request stream. */
export function preparePowerShellScript(script: string): PowerShellScriptFile {
  const directory = mkdtempSync(join(tmpdir(), "cairn-script-"));
  const path = join(directory, "script.ps1");
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    try { rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
    catch { process.emitWarning("Could not remove temporary PowerShell script directory", { code: "CAIRN_POWERSHELL_CLEANUP" }); }
  };
  try {
    const staged = script.replace(/^(?:# cairn-operation:[^\n]*\n)?/u, (operationLine) => operationLine + OWN_MODULES_FIRST);
    writeFileSync(path, "\uFEFF" + staged, { encoding: "utf8", flag: "wx", mode: 0o600 });
    return { argumentList: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path], close };
  } catch (error) {
    close();
    throw error;
  }
}

// The recorded startup event is fixed across clock changes, and a new boot records a new event.
export const WINDOWS_BOOT_IDENTITY = `
$event = Get-WinEvent -FilterHashtable @{LogName='System'; ProviderName='Microsoft-Windows-Kernel-General'; ID=12} -MaxEvents 1
$timestamp = ([xml]$event.ToXml()).Event.System.TimeCreated.SystemTime
$bootIdentity = '{0}/{1}' -f $event.RecordId, $timestamp
`;
const windowsBootIdentityScript = `$ErrorActionPreference = 'Stop'\n${WINDOWS_BOOT_IDENTITY}\n[Console]::Out.WriteLine($bootIdentity)`;

let windowsBootIdentity: string | Error | undefined;
let windowsBootIdentityRetryAt = 0;

export function readWindowsBootIdentity(probe: (timeout: number, now: () => number) => string = probeWindowsBootIdentity, now: () => number = () => performance.now()): string {
  if (windowsBootIdentity instanceof Error) {
    if (now() < windowsBootIdentityRetryAt) throw windowsBootIdentity;
    windowsBootIdentity = undefined;
  }
  if (windowsBootIdentity !== undefined) return windowsBootIdentity;
  const budget = POWERSHELL_CALL_CEILING_SECONDS * 1000;
  const deadline = now() + budget;
  let firstTimedOut = false;
  try {
    try {
      windowsBootIdentity = probe(budget / 2, now);
    } catch (error) {
      firstTimedOut = error instanceof Error && "code" in error && error.code === "ETIMEDOUT";
      const remaining = Math.floor(deadline - now());
      if (remaining <= 0) throw error;
      try {
        windowsBootIdentity = probe(Math.min(budget / 2, remaining), now);
      } catch (secondError) {
        throw new AggregateError([error, secondError], "Windows boot identity attempts failed", { cause: secondError });
      }
    }
    return windowsBootIdentity;
  } catch (cause) {
    const error = new Error("Windows boot identity unavailable", { cause });
    windowsBootIdentity = error;
    const lastError: unknown = cause instanceof AggregateError ? cause.errors[1] : cause;
    const timedOut = firstTimedOut || (lastError instanceof Error && "code" in lastError && lastError.code === "ETIMEDOUT");
    windowsBootIdentityRetryAt = timedOut ? now() + budget : Infinity;
    throw error;
  }
}

function probeWindowsBootIdentity(timeout: number, now: () => number): string {
  if (process.platform !== "win32") throw new Error("Windows boot identity unavailable");
  const deadline = now() + timeout;
  const prepared = preparePowerShellScript(windowsBootIdentityScript);
  try {
    const remaining = Math.floor(deadline - now());
    if (remaining <= 0) throw Object.assign(new Error("Windows boot identity timed out during staging"), { code: "ETIMEDOUT" });
    // The timeout bounds PowerShell's run, but Node also waits for it to exit after signaling it.
    const output = execFileSync(windowsScriptExecutable(POWERSHELL), [...prepared.argumentList], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: remaining, maxBuffer: 1024, windowsHide: true,
    }).trim();
    if (!/^[1-9]\d*\/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{7}Z$/u.test(output)) {
      throw new Error("Windows boot identity unavailable");
    }
    return output;
  } finally { prepared.close(); }
}

export function startPowerShellScript<Child extends { readonly pid?: number | undefined; on(event: "exit" | "error", listener: () => void): unknown }>(script: string, start: (argumentList: readonly string[]) => Child): Child {
  const prepared = preparePowerShellScript(script);
  try {
    const child = start(prepared.argumentList);
    child.on("exit", prepared.close);
    child.on("error", () => { if (child.pid === undefined) prepared.close(); });
    return child;
  } catch (error) { prepared.close(); throw error; }
}

/** Keeps the script file until the callback's child has finished, including failed starts. */
export async function withPowerShellScript<Result>(script: string, work: (argumentList: readonly string[]) => Promise<Result>): Promise<Result> {
  const prepared = preparePowerShellScript(script);
  try { return await work(prepared.argumentList); }
  finally { prepared.close(); }
}

export function runScriptInvocation(invocation: Exclude<ScriptInvocation, { failure: StepFailure }>, runTool: ToolRunner): Promise<ToolRun> {
  return withPowerShellScript(invocation.script, (argumentList) => runTool(invocation.executable, argumentList));
}

export type ScriptTransportTiming = Readonly<{ starts: number; queueWaitMilliseconds: number }>;

function reportTransport(report: ((timing: ScriptTransportTiming) => void) | undefined, timing: ScriptTransportTiming): void {
  try { report?.(timing); } catch { /* Timing does not change a script's result. */ }
}

type ScriptTimingObserver = (operation: string, milliseconds: number) => void;
const windowsScriptScope = new AsyncLocalStorage<{ signal: AbortSignal; observe?: ScriptTimingObserver }>();

export function withWindowsScriptSignal<Result>(signal: AbortSignal, work: () => Promise<Result>, observe = windowsScriptScope.getStore()?.observe): Promise<Result> {
  return windowsScriptScope.run({ signal, ...(observe === undefined ? {} : { observe }) }, work);
}

export function currentWindowsScriptSignal(): AbortSignal | undefined { return windowsScriptScope.getStore()?.signal; }

export function startWindowsScriptTiming(operation: string): () => void {
  const observe = windowsScriptScope.getStore()?.observe;
  if (observe === undefined) return () => undefined;
  const started = performance.now();
  return () => {
    try { observe(operation, performance.now() - started); } catch { /* Timing is advisory. */ }
  };
}

/** Runs one script; anything but exactly one framed JSON object and a clean exit is a named failure. */
export async function runScript(runTool: ToolRunner = runToolProcess, operation: string, body: string, report?: (timing: ScriptTransportTiming) => void, identity: readonly string[] = [], signal?: AbortSignal, standalone = false, options?: Readonly<{ drain: true }>): Promise<ScriptOutcome> {
  const scoped = currentWindowsScriptSignal();
  const cancellation = signal === undefined ? scoped : scoped === undefined ? signal : AbortSignal.any([signal, scoped]);
  const finishTiming = startWindowsScriptTiming(operation);
  try {
    const run = () => withServiceCommandIdentity([operation, ...identity], () => runNamedScript(runTool, operation, body, report, cancellation, standalone, options?.drain), result => {
      const outcome = readScriptResult(operation, result);
      return "failure" in outcome ? outcome.failure.message : result.stderr;
    });
    return options?.drain === true ? await withSharedPowerShell(run) : await run();
  } finally { finishTiming(); }
}

async function runNamedScript(runTool: ToolRunner, operation: string, body: string, report: ((timing: ScriptTransportTiming) => void) | undefined, signal: AbortSignal | undefined, standalone: boolean, drain?: true): Promise<ScriptOutcome> {
  if (signal?.aborted) return { failure: { step: operation, message: "the Windows script was cancelled" } };
  const invocation = scriptInvocation(operation, body);
  if ("failure" in invocation) return invocation;
  const shared = !standalone && runTool === runToolProcess ? currentSharedPowerShell() : undefined;
  if (shared !== undefined) {
    const run = await shared.run(operation, invocation.script, report, signal, drain);
    return "failure" in run ? run : readScriptResult(operation, run);
  }
  if (drain === true) return { failure: { step: operation, message: "draining scripts require the shared PowerShell session" } };
  if (signal !== undefined && (runTool !== runToolProcess || currentWindowsScriptSignal() === undefined)) return { failure: { step: operation, message: "cancellable scripts require the shared PowerShell session" } };
  const run = () => runScriptInvocation(invocation, runTool);
  const execute = () => signal === undefined ? run() : withWindowsScriptSignal(signal, run);
  let result: ToolRun | "past-ceiling";
  let ceiling: NodeJS.Timeout | undefined;
  reportTransport(report, { starts: 1, queueWaitMilliseconds: 0 });
  try {
    result = signal === undefined && serviceCommandPolicy() === undefined ? await Promise.race([
      execute(),
      new Promise<"past-ceiling">((settle) => {
        ceiling = setTimeout(() => settle("past-ceiling"), POWERSHELL_CALL_CEILING_SECONDS * 1000);
      }),
    ]) : await execute();
  } catch (error) {
    return { failure: { step: operation, message: `could not run ${POWERSHELL}: ${error instanceof Error ? error.message : String(error)}` } };
  } finally {
    clearTimeout(ceiling);
  }
  if (result === "past-ceiling") {
    const limit = String(POWERSHELL_CALL_CEILING_SECONDS);
    return { failure: { step: operation, message: `the ${operation} script ran past the ${limit} s ceiling for one PowerShell call, so what it did is unknown` } };
  }
  const outcome = readScriptResult(operation, result);
  return standalone ? { ...outcome, exitCode: result.exitCode } : outcome;
}

/** Reads one finished script's output: exactly one framed JSON object and a clean exit, else a named failure. */
export function readScriptResult(operation: string, result: ToolRun): ScriptOutcome {
  const framed = result.stdout.split(/\r?\n/u).filter((line) => line.startsWith(RESULT_MARKER));
  const errorText = readableError(result.stderr);
  if (framed.length !== 1) {
    const detail = `${POWERSHELL} exited ${String(result.exitCode)} with ${String(framed.length)} result lines, not one`;
    return { failure: { step: operation, message: errorText === "" ? detail : `${detail}: ${errorText}` } };
  }
  let answer: unknown;
  try {
    answer = JSON.parse(framed[0]?.slice(RESULT_MARKER.length) ?? "");
  } catch {
    return { failure: { step: operation, message: `${POWERSHELL} printed a result that is not JSON: ${framed[0] ?? ""}` } };
  }
  if (typeof answer !== "object" || answer === null || Array.isArray(answer)) {
    return { failure: { step: operation, message: `${POWERSHELL} printed a result that is not an object: ${framed[0] ?? ""}` } };
  }
  const parsed = answer as Answer;
  if (result.exitCode === 0 && parsed.status !== "failed") return { answer: parsed };
  const step = typeof parsed.step === "string" ? parsed.step : operation;
  const message = typeof parsed.message === "string" ? parsed.message : `${POWERSHELL} exited ${String(result.exitCode)}`;
  return { failure: { step, message: errorText === "" ? message : `${message} (${errorText})` }, answer: parsed };
}

// PowerShell writes errors that escape a script as CLIXML when its streams are redirected.
/** PowerShell's stderr as plain text; Windows PowerShell 5.1 writes it as CLIXML when stderr is redirected. */
export function readableError(stderr: string): string {
  if (!stderr.startsWith("#< CLIXML")) return stderr.trim();
  const errors = [...stderr.matchAll(/<S S="Error">([^<]*)<\/S>/gu)].map((match) => match[1] ?? "");
  return errors.join("").replaceAll("_x000D__x000A_", " ").replace(/\s+/gu, " ").trim();
}

export function runToolProcess(executable: string, argumentList: readonly string[], environment?: NodeJS.ProcessEnv): Promise<ToolRun> {
  let program: string;
  try { program = executable === POWERSHELL ? systemPowerShell() : executable; }
  catch (error) { return Promise.reject(error instanceof Error ? error : new Error(String(error))); }
  // A service policy starts the program it is handed, so it must get the System32 path, not the bare name.
  const policy = serviceCommandPolicy();
  if (policy !== undefined) return policy.capture(program, argumentList, environment);
  return new Promise((settle) => {
    const signal = currentWindowsScriptSignal();
    const options = { encoding: "utf8", maxBuffer: 16 << 20, timeout: POWERSHELL_CALL_CEILING_SECONDS * 1000, env: environment,
      signal, windowsHide: true } as const;
    let result: ToolRun;
    const child = execFile(program, [...argumentList], options, (error, stdout, stderr) => {
      const exitCode = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
      result = { exitCode, stdout, stderr: error !== null && stderr === "" ? error.message : stderr };
      if (signal === undefined) settle(result);
    });
    // execFile can report cancellation before the process stops touching disk.
    if (signal !== undefined) child.once("close", () => settle(result));
  });
}

// Non-ASCII characters are written as \u escapes so no console code page can alter a path.
const ASCII_FRAME = `[Console]::Out.WriteLine('${RESULT_MARKER}' + [regex]::Replace($json, '[^\\x00-\\x7F]', { param($match) '\\u{0:x4}' -f [int][char]$match.Value }))`;

/** Redefines a script's `Emit` to write an ASCII-only frame; Windows PowerShell 5.1 writes stdout in the console code page. */
export const ASCII_EMIT = `function Emit($value) {
  $json = ConvertTo-Json -InputObject $value -Compress -Depth 6
  ${ASCII_FRAME}
}
`;

// Every answer carries the request id.
const SESSION_PRELUDE = `$requestId = -1
function Emit($value) {
  $value.id = $requestId
  $json = ConvertTo-Json -InputObject $value -Compress -Depth 6
  ${ASCII_FRAME}
  [Console]::Out.Flush()
}
`;

/** The parts of a child process a script session uses; `startScriptProcess` returns a real one. */
type ScriptProcess = Readonly<{
  stdin: NodeJS.WritableStream;
  stdout: NodeJS.ReadableStream;
  stderr: NodeJS.ReadableStream;
  on(event: "exit" | "error", listener: () => void): unknown;
  kill(): boolean;
  ref?(): void;
  unref?(): void;
}>;
type ScriptProcessStarter = (executable: string, argumentList: readonly string[]) => ScriptProcess;
/** Calls `expire` after `milliseconds` unless the returned cancel callback runs first. */
type ScriptCeiling = (milliseconds: number, expire: () => void) => () => void;
export type ScriptSessionDependencies = Readonly<{
  startProcess?: ScriptProcessStarter;
  ceiling?: ScriptCeiling;
  /** The helper holds Node open only while a call is outstanding; receives the synchronous way to end it at exit. */
  background?: (dispose: () => void) => void;
}>;

/** One long-lived script answering requests in order; once it fails, every later request fails too. */
export type ScriptSession = Readonly<{
  request(payload: Readonly<Record<string, unknown>>, signal?: AbortSignal, onDispatch?: () => void): Promise<ScriptOutcome>;
  /** Why the session stopped answering, with the helper's stderr tail; undefined while it works or after a clean close. */
  fault(): string | undefined;
  close(): Promise<void>;
}>;

/** The System32 Windows PowerShell path on Windows, never one found through PATH; the name unchanged elsewhere. */
export function windowsScriptExecutable(executable: string): string {
  // The path module is the host's own, so a POSIX test that sets process.platform gets the name unchanged.
  if (process.platform !== "win32" || sep !== win32.sep) return executable;
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot || !isAbsolute(systemRoot)) throw new Error("Windows system directory unavailable");
  return join(systemRoot, "System32", "WindowsPowerShell", "v1.0", executable);
}

/** The System32 Windows PowerShell; throws when the Windows system directory is unknown, never falls back to PATH. */
export function systemPowerShell(): string {
  return windowsScriptExecutable(POWERSHELL);
}

function startScriptProcess(executable: string, argumentList: readonly string[], cwd?: string): ScriptProcess {
  return spawn(windowsScriptExecutable(executable), [...argumentList], { cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
}

/** The script host starts here, so it never holds a caller's folder open against deletion. */
function startScriptHost(executable: string, argumentList: readonly string[]): ScriptProcess {
  const systemRoot = process.env.SystemRoot;
  return startScriptProcess(executable, argumentList, systemRoot ? join(systemRoot, "System32") : undefined);
}

export function startWindowsScriptProcess(script: string, options: { readonly sta?: boolean } = {}) {
  const program = windowsScriptExecutable(POWERSHELL);
  return startPowerShellScript(script, arguments_ =>
    spawn(program, [...(options.sta ? ["-STA"] : []), ...arguments_], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true }));
}

type WindowsCliVersionOptions = Readonly<{ cwd?: string; path: string; shell?: string; executionPolicy?: string; budgetMs: number; signal: AbortSignal }>;

/** Runs the selected copy under the policy that selected it, with bounded tree cleanup. */
export async function readWindowsCliVersion(path: string, options: WindowsCliVersionOptions,
  environment: NodeJS.ProcessEnv, parseVersion: (text: string) => string | undefined): Promise<HarnessReading<HarnessVersion>> {
  if (options.signal.aborted) return { status: "unknown", reason: "timed-out" };
  const failed = { status: "unknown", reason: "command-failed" } as const;
  // The names copy HARNESS_CLIS because the installer's bootstrap ships this file and loads no package.
  if (!win32.isAbsolute(path) || !/^(?:claude|codex|muse|agy)\.(?:exe|ps1|bat|cmd)$/iu.test(win32.basename(path)) || /\p{Cc}/u.test(path)) return failed;
  const file = await stat(path).then(info => info.isFile() ? "file" : "not-a-file", (error: NodeJS.ErrnoException) =>
    error.code === "ENOENT" ? "not-installed" : "command-failed");
  if (file !== "file") return { status: "unknown", reason: file };
  const policy = options.executionPolicy;
  if (policy !== undefined && !/^(?:AllSigned|Bypass|Default|RemoteSigned|Restricted|Undefined|Unrestricted)$/iu.test(policy)) return failed;
  const shell = options.shell;
  const env = Object.fromEntries(Object.entries(environment).filter(([name]) =>
    name.toUpperCase() !== "PATH" && (policy !== undefined || name.toUpperCase() !== "PSEXECUTIONPOLICYPREFERENCE")));
  const isNative = /\.exe$/iu.test(path);
  const executable = isNative ? path : shell !== undefined && win32.isAbsolute(shell)
    && /^(?:powershell|pwsh)\.exe$/iu.test(win32.basename(shell)) ? shell : windowsScriptExecutable(POWERSHELL);
  const source = `$ErrorActionPreference = 'Stop'; $global:LASTEXITCODE = 0; & ${quote(path)} --version; exit $global:LASTEXITCODE`;
  const args = isNative ? ["--version"] : ["-NoProfile", "-NonInteractive",
    ...(policy === undefined ? [] : ["-ExecutionPolicy", policy]), "-EncodedCommand", Buffer.from(source, "utf16le").toString("base64")];
  const taskkill = win32.join(environment.SystemRoot ?? process.env.SystemRoot ?? "", "System32", "taskkill.exe");
  if (!win32.isAbsolute(taskkill)) return failed;
  return await new Promise(resolve => {
    const child = spawn(executable, args, { cwd: options.cwd, env: { ...env, PATH: options.path },
      stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    const output: Buffer[] = [];
    let bytes = 0;
    let stopping = false;
    const finish = (reading: HarnessReading<HarnessVersion>) => {
      clearTimeout(deadline);
      options.signal.removeEventListener("abort", abort);
      resolve(reading);
    };
    const stop = (reason: "timed-out" | "unparsed") => {
      if (stopping) return;
      stopping = true;
      if (child.pid === undefined) { finish({ status: "unknown", reason }); return; }
      execFile(taskkill, ["/PID", String(child.pid), "/T", "/F"], { timeout: 2_000, windowsHide: true }, error => {
        child.stdout.destroy();
        const reading = error === null ? { status: "unknown", reason } as const : failed;
        if (child.exitCode !== null || child.signalCode !== null) { finish(reading); return; }
        const ceiling = setTimeout(() => { child.kill(); finish(failed); }, 2_000);
        child.once("exit", () => { clearTimeout(ceiling); finish(reading); });
        if (error !== null) child.kill();
      });
    };
    const abort = () => stop("timed-out");
    const deadline = setTimeout(abort, options.budgetMs);
    options.signal.addEventListener("abort", abort, { once: true });
    child.on("error", () => { if (!stopping) finish(failed); });
    child.on("close", code => {
      if (stopping) return;
      const version = code === 0 ? parseVersion(Buffer.concat(output).toString("utf8")) : undefined;
      finish(version !== undefined ? { status: "read", value: { version } } : code === 0 ? { status: "unknown", reason: "unparsed" } : failed);
    });
    child.stdout.on("data", (chunk: Buffer) => {
      if (stopping) return;
      bytes += chunk.length;
      if (bytes > 64 * 1024) stop("unparsed");
      else output.push(chunk);
    });
    if (options.signal.aborted) abort();
  });
}

function realCeiling(milliseconds: number, expire: () => void): () => void {
  const timer = setTimeout(expire, milliseconds);
  return () => clearTimeout(timer);
}

/** Opens a session whose process starts on the first request and reads one JSON request per stdin line. */
export function openScriptSession(operation: string, body: string, dependencies: ScriptSessionDependencies = {}): ScriptSession {
  const startProcess = dependencies.startProcess ?? startScriptProcess;
  const ceiling = dependencies.ceiling ?? realCeiling;
  let child: ScriptProcess | undefined;
  let exited: Promise<void> = Promise.resolve();
  let broken: string | undefined;
  let closed = false;
  let pending: { id: number; settle: (outcome: ScriptOutcome) => void } | undefined;
  let nextId = 0;
  let queue: Promise<unknown> = Promise.resolve();
  let stderrTail = "";
  let outstanding = 0;
  const hold = (held: boolean) => {
    if (dependencies.background === undefined || child === undefined) return;
    for (const handle of [child, child.stdin, child.stdout, child.stderr] as { ref?(): void; unref?(): void }[]) {
      if (held) handle.ref?.(); else handle.unref?.();
    }
  };

  const fail = (reason: string) => {
    broken ??= reason;
    const waiting = pending;
    pending = undefined;
    waiting?.settle({ failure: { step: operation, message: describe(broken) } });
    end();
  };
  let ended = false;
  const end = () => {
    if (ended || child === undefined) return;
    ended = true;
    // eslint-disable-next-line cairn/child-stdin-error-listener -- start() attaches the stdin error listener to the process it returns, which child holds.
    child.stdin.end();
    child.kill();
  };
  const describe = (reason: string) => stderrTail.trim() === "" ? reason : `${reason} (${readableError(stderrTail)})`;

  const start = (): ScriptProcess | undefined => {
    const invocation = encodedInvocation(operation, `# cairn-operation: ${operation}\n${PRELUDE}${SESSION_PRELUDE}${body}`);
    if ("failure" in invocation) { broken = invocation.failure.message; return undefined; }
    let started: ScriptProcess;
    let scriptPath = "";
    try { started = startPowerShellScript(invocation.script, (argumentList) => { scriptPath = argumentList.at(-1) ?? ""; return startProcess(invocation.executable, argumentList); }); }
    catch (error) { broken = `could not start ${POWERSHELL}: ${error instanceof Error ? error.message : String(error)}`; return undefined; }
    dependencies.background?.(() => {
      started.kill();
      try { rmSync(dirname(scriptPath), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
      catch { process.emitWarning("Could not remove temporary PowerShell script directory", { code: "CAIRN_POWERSHELL_CLEANUP" }); }
    });
    exited = new Promise((settle) => {
      started.on("exit", () => { fail(`the ${operation} helper exited`); settle(); });
      started.on("error", () => { fail(`the ${operation} helper could not run`); settle(); });
    });
    started.stdin.on("error", () => fail(`the ${operation} helper stopped reading requests`));
    started.stderr.on("error", () => fail(`the ${operation} helper's error stream failed`));
    started.stderr.on("data", (chunk: Buffer | string) => { stderrTail = (stderrTail + String(chunk)).slice(-2048); });
    started.stdout.on("error", () => fail(`the ${operation} helper's output stream failed`));
    started.stdout.setEncoding("utf8");
    let unread = "";
    // Only newline-terminated frames count: a tail cut off by the helper's exit is never an answer.
    started.stdout.on("data", (chunk: string) => {
      unread += chunk;
      for (let newline = unread.indexOf("\n"); newline !== -1; newline = unread.indexOf("\n")) {
        const line = unread.slice(0, newline).replace(/\r$/u, "");
        unread = unread.slice(newline + 1);
        if (line.startsWith(RESULT_MARKER)) settleAnswer(line.slice(RESULT_MARKER.length));
      }
    });
    started.stdout.on("end", () => { if (unread !== "") fail(`the ${operation} helper ended with an unterminated line`); });
    return started;
  };

  const settleAnswer = (text: string) => {
    let answer: unknown;
    try { answer = JSON.parse(text); }
    catch { fail(`the ${operation} helper printed a result that is not JSON`); return; }
    if (typeof answer !== "object" || answer === null || Array.isArray(answer)) { fail(`the ${operation} helper printed a result that is not an object`); return; }
    const parsed = answer as Answer;
    const waiting = pending;
    if (waiting === undefined || parsed.id !== waiting.id) { fail(`the ${operation} helper answered a request it was not asked`); return; }
    pending = undefined;
    if (parsed.status !== "failed") { waiting.settle({ answer: parsed }); return; }
    const step = typeof parsed.step === "string" ? parsed.step : operation;
    waiting.settle({ failure: { step, message: typeof parsed.message === "string" ? parsed.message : `the ${operation} helper reported a failure` }, answer: parsed });
  };

  const send = (payload: Readonly<Record<string, unknown>>, signal: AbortSignal | undefined, useCeiling: boolean, onDispatch?: () => void): Promise<ScriptOutcome> => {
    if (signal?.aborted) return Promise.resolve({ failure: { step: operation, message: `the ${operation} helper request was cancelled` } });
    if (broken === undefined && child === undefined) child = start();
    if (broken !== undefined || child === undefined) return Promise.resolve({ failure: { step: operation, message: describe(broken ?? "no helper") } });
    const running = child;
    nextId += 1;
    const id = nextId;
    return new Promise<ScriptOutcome>((settle) => {
      const abort = () => fail(`the ${operation} helper was cancelled`);
      signal?.addEventListener("abort", abort, { once: true });
      const cancelCeiling = useCeiling ? ceiling(POWERSHELL_CALL_CEILING_SECONDS * 1000, () => {
        fail(`the ${operation} helper ran past the ${String(POWERSHELL_CALL_CEILING_SECONDS)} s ceiling for one request, so what it did is unknown`);
      }) : undefined;
      pending = { id, settle: (outcome) => {
        cancelCeiling?.();
        signal?.removeEventListener("abort", abort);
        settle(outcome);
      } };
      if (signal?.aborted) { abort(); return; }
      onDispatch?.();
      // eslint-disable-next-line cairn/child-stdin-error-listener -- start() attached the stdin error listener to this process.
      running.stdin.write(`${asciiJson({ ...payload, id })}\n`);
    });
  };

  return {
    request: (payload, signal, onDispatch) => {
      const policy = serviceCommandPolicy();
      const identity = serviceCommandIdentity();
      const argumentsList = identity.length > 0 ? identity : [operation, ...[payload.path, payload.name].filter((value): value is string => typeof value === "string")];
      outstanding += 1;
      hold(true);
      const outcome = queue.then(() => policy === undefined ? send(payload, signal, true, onDispatch)
        : policy.session(argumentsList, (policySignal) => send(payload, signal === undefined ? policySignal : AbortSignal.any([signal, policySignal]), false, onDispatch)))
        .catch((error: unknown) => ({ failure: { step: operation, message: error instanceof Error ? error.message : "Script request failed" } }))
        .finally(() => { outstanding -= 1; if (outstanding === 0) hold(false); });
      queue = outcome;
      return outcome;
    },
    fault: () => broken === undefined || closed ? undefined : describe(broken),
    close: async () => {
      await queue;
      closed = broken === undefined;
      broken ??= `the ${operation} helper was closed`;
      if (child === undefined) return;
      hold(true);
      end();
      await exited;
    },
  };
}

function asciiJson(value: unknown): string {
  return JSON.stringify(value).replace(/[\u{7f}-\u{10ffff}]/gu, (character) => Array.from({ length: character.length },
    (_unused, position) => `\\u${character.charCodeAt(position).toString(16).padStart(4, "0")}`).join(""));
}

// Records the script's `exit` code, which a nested runspace otherwise drops. The using line is spaced so the
// config guard does not read the namespace as a hostname.
const SCRIPT_HOST_TYPE = `using System; using System .Management .Automation .Host;
public sealed class CairnScriptHost : PSHost {
  private readonly Guid instance = Guid.NewGuid();
  public int? ExitCode;
  public override string Name { get { return "CairnScriptHost"; } }
  public override Version Version { get { return new Version(1, 0); } }
  public override Guid InstanceId { get { return instance; } }
  public override PSHostUserInterface UI { get { return null; } }
  public override System.Globalization.CultureInfo CurrentCulture { get { return System.Globalization.CultureInfo.CurrentCulture; } }
  public override System.Globalization.CultureInfo CurrentUICulture { get { return System.Globalization.CultureInfo.CurrentUICulture; } }
  public override void SetShouldExit(int exitCode) { ExitCode = exitCode; }
  public override void EnterNestedPrompt() { throw new NotSupportedException(); }
  public override void ExitNestedPrompt() { throw new NotSupportedException(); }
  public override void NotifyBeginApplication() { }
  public override void NotifyEndApplication() { }
}`;

// Each request runs in a fresh runspace with the caller's environment and directory; the console streams are
// captured so the answer is the same exit code, stdout and stderr a separate powershell.exe would have given.
const SCRIPT_HOST_BODY = `Add-CairnType -TypeDefinition @'
${SCRIPT_HOST_TYPE}
'@
$keep = @('PSMODULEPATH', 'PSEXECUTIONPOLICYPREFERENCE')
$realIn = [Console]::In; $realOut = [Console]::Out; $realError = [Console]::Error
while ($null -ne ($line = $realIn.ReadLine())) {
  $requestId = -1
  $answer = $null
  try {
    $request = ConvertFrom-Json -InputObject $line
    $requestId = [int]$request.id
    $wanted = @{}
    foreach ($variable in @($request.environment)) {
      $name = [string]$variable.name
      if ($name -ne '' -and -not $name.Contains('=') -and $keep -notcontains $name.ToUpperInvariant()) { $wanted[$name.ToUpperInvariant()] = @($name, [string]$variable.value) }
    }
    foreach ($name in @([Environment]::GetEnvironmentVariables().Keys | ForEach-Object { [string]$_ })) {
      if ($name -ne '' -and -not $name.Contains('=') -and -not $wanted.ContainsKey($name.ToUpperInvariant()) -and $keep -notcontains $name.ToUpperInvariant()) { [Environment]::SetEnvironmentVariable($name, [NullString]::Value) }
    }
    foreach ($pair in $wanted.Values) {
      if ([Environment]::GetEnvironmentVariable($pair[0]) -cne $pair[1]) { [Environment]::SetEnvironmentVariable($pair[0], $pair[1]) }
    }
    [Environment]::CurrentDirectory = [string]$request.directory
    $output = New-Object IO.StringWriter; $errors = New-Object IO.StringWriter
    $scriptHost = New-Object CairnScriptHost
    $runspace = [runspacefactory]::CreateRunspace($scriptHost)
    $shell = [powershell]::Create()
    $exitCode = 0
    [Console]::SetIn((New-Object IO.StringReader '')); [Console]::SetOut($output); [Console]::SetError($errors)
    try {
      $runspace.Open()
      $runspace.SessionStateProxy.Path.SetLocation([Management.Automation.WildcardPattern]::Escape([string]$request.directory)) | Out-Null
      $shell.Runspace = $runspace
      if ($null -ne $request.privateInput) { $runspace.SessionStateProxy.SetVariable('privateInput', [string]$request.privateInput) }
      [void]$shell.AddScript([string]$request.script)
      try { $output.Write(($shell.Invoke() | Out-String)) }
      catch {
        $failure = $_.Exception
        while ($null -ne $failure.InnerException) { $failure = $failure.InnerException }
        $errors.WriteLine($failure.Message); $exitCode = 1
      }
      foreach ($record in $shell.Streams.Information) { $output.WriteLine([string]$record.MessageData) }
      foreach ($record in $shell.Streams.Error) { $errors.WriteLine([string]$record) }
      if ($null -ne $scriptHost.ExitCode) { $exitCode = [int]$scriptHost.ExitCode }
    } finally {
      [Console]::SetIn($realIn); [Console]::SetOut($realOut); [Console]::SetError($realError)
      $shell.Dispose(); $runspace.Dispose()
    }
    $answer = @{ exitCode = $exitCode; stdout = $output.ToString(); stderr = $errors.ToString() }
  } catch {
    [Console]::SetIn($realIn); [Console]::SetOut($realOut); [Console]::SetError($realError)
    $answer = @{ status = 'failed'; step = 'script-host'; message = $_.Exception.Message }
  }
  # Leave the caller's folder before answering: the caller may delete it as soon as it has the answer.
  try { [Environment]::CurrentDirectory = [Environment]::SystemDirectory }
  catch { $realError.WriteLine('could not leave the request folder: ' + $_.Exception.Message) }
  try { Emit $answer }
  catch { Emit @{ status = 'failed'; step = 'script-host'; message = $_.Exception.Message } }
}
`;

const SCRIPT_HOST_OPERATION = "script-host";

type SharedScriptRun = ToolRun | Readonly<{ failure: StepFailure; beforeDispatch?: boolean }>;

type SharedPowerShell = Readonly<{
  run(operation: string, script: string, report?: (timing: ScriptTransportTiming) => void, signal?: AbortSignal, drain?: boolean, privateInput?: string, onDispatch?: () => void): Promise<SharedScriptRun>;
  close(): Promise<SharedPowerShellReport>;
}>;
/** What one shared scope did: requests answered, helpers started, and the longest a request waited for its turn. */
export type SharedPowerShellReport = Readonly<{ requests: number; starts: number; longestWaitMilliseconds: number }>;
export type SharedPowerShellDependencies = ScriptSessionDependencies & Readonly<{
  platform?: NodeJS.Platform;
  now?: () => number;
  report?: (report: SharedPowerShellReport) => void;
  ensureUserOwner?: boolean;
  environment?: NodeJS.ProcessEnv;
  pid?: number;
}>;
/** A null store is an isolated scope: no outer scope and no default session. */
const sharedPowerShell = new AsyncLocalStorage<SharedPowerShell | null>();
let defaultPowerShell: SharedPowerShell | undefined;
let endDefaultHelper: (() => void) | undefined;

/** A service policy starts its own programs, and a simulated platform has no System32 to start one from. */
function defaultSessionServes(): boolean {
  return process.platform === "win32" && sep === win32.sep && serviceCommandPolicy() === undefined;
}

/** The open scope's session, else the process's own one; undefined when a script must start its own process. */
function currentSharedPowerShell(): SharedPowerShell | undefined {
  const scope = sharedPowerShell.getStore();
  if (scope !== undefined) return scope ?? undefined;
  if (!defaultSessionServes()) return undefined;
  return defaultPowerShell ??= openSharedPowerShell({}, (dispose) => {
    // Prepended, so the helper is gone before an earlier listener removes folders it could be using.
    if (endDefaultHelper === undefined) process.prependListener("exit", () => endDefaultHelper?.());
    endDefaultHelper = dispose;
  });
}

/** Whether a default-runner script already has a session to run in. */
export function hasSharedPowerShell(): boolean {
  const scope = sharedPowerShell.getStore();
  return scope === undefined ? defaultSessionServes() : scope !== null;
}

/** For tests of PowerShell startup, crashes and timeouts: each call starts its own process unless `work` opens a scope. */
export function withIsolatedPowerShell<Result>(work: () => Promise<Result>): Promise<Result> {
  return sharedPowerShell.run(null, work);
}

function openSharedPowerShell(dependencies: SharedPowerShellDependencies, background?: (dispose: () => void) => void): SharedPowerShell {
  const now = dependencies.now ?? (() => performance.now());
  const sessionDependencies = {
    startProcess: dependencies.startProcess ?? startScriptHost,
    ...(dependencies.ceiling === undefined ? {} : { ceiling: dependencies.ceiling }),
    ...(background === undefined ? {} : { background }),
  };
  let session: ScriptSession | undefined;
  const retired = new Set<Promise<void>>();
  const retire = (ended: ScriptSession) => {
    const closing = ended.close();
    retired.add(closing);
    void closing.finally(() => retired.delete(closing));
  };
  let queue: Promise<unknown> = Promise.resolve();
  let requests = 0;
  let starts = 0;
  let longestWait = 0;

  const send = async (operation: string, request: Readonly<Record<string, unknown>>, queuedAt: number, report: ((timing: ScriptTransportTiming) => void) | undefined,
    signal: AbortSignal | undefined, onDispatch: () => void, drain: boolean | undefined): Promise<SharedScriptRun> => {
    const queueWaitMilliseconds = now() - queuedAt;
    longestWait = Math.max(longestWait, queueWaitMilliseconds);
    requests += 1;
    // A faulted helper answers nothing more, so the next request gets a new one and only the faulted request fails.
    if (session?.fault() !== undefined) { retire(session); session = undefined; }
    const startsHelper = session === undefined;
    if (session === undefined) { session = openScriptSession(SCRIPT_HOST_OPERATION, SCRIPT_HOST_BODY, sessionDependencies); starts += 1; }
    reportTransport(report, { starts: startsHelper ? 1 : 0, queueWaitMilliseconds });
    const outcome = await session.request(request, signal, onDispatch);
    if ("failure" in outcome) {
      if (drain && session.fault() !== undefined) {
        await session.close();
        session = undefined;
      }
      return { failure: { step: operation, message: outcome.failure.message } };
    }
    const { exitCode, stdout, stderr } = outcome.answer;
    if (typeof exitCode !== "number" || !Number.isInteger(exitCode) || typeof stdout !== "string" || typeof stderr !== "string") {
      return { failure: { step: operation, message: `the ${SCRIPT_HOST_OPERATION} helper returned a malformed answer` } };
    }
    return { exitCode, stdout, stderr };
  };

  return {
    run: (operation, script, report, signal, drain, privateInput, onDispatch) => {
      const queuedAt = now();
      let dispatched = false;
      const cancelled = { failure: { step: operation, message: "the shared PowerShell request was cancelled" }, beforeDispatch: true };
      if (signal?.aborted) return Promise.resolve(cancelled);
      // Read now, not when the queue reaches it: the caller may change either before then.
      let request: Readonly<Record<string, unknown>>;
      try {
        request = { script, environment: Object.entries(process.env).flatMap(([name, value]) => value === undefined ? [] : [{ name, value }]), directory: process.cwd(),
          ...(privateInput === undefined ? {} : { privateInput }) };
      } catch (error) {
        return Promise.resolve({ failure: { step: operation, message: `could not read the calling folder: ${error instanceof Error ? error.message : String(error)}` } });
      }
      // A rejection must not poison the queue for later requests, and runScript never throws.
      const outcome = queue.then(() => signal?.aborted ? cancelled : send(operation, request, queuedAt, report, signal, () => {
        dispatched = true;
        onDispatch?.();
      }, drain)).catch((error: unknown) =>
        ({ failure: { step: operation, message: `could not reach the ${SCRIPT_HOST_OPERATION} helper: ${error instanceof Error ? error.message : String(error)}` } }));
      queue = outcome;
      if (signal === undefined) return outcome;
      // A write that reached the helper must drain before its caller can release the lock.
      return new Promise((resolve) => {
        const onAbort = () => { if (!drain || !dispatched) resolve(cancelled); };
        signal.addEventListener("abort", onAbort, { once: true });
        void outcome.then((result) => {
          signal.removeEventListener("abort", onAbort);
          resolve("failure" in result && !dispatched ? { ...result, beforeDispatch: true } : result);
        });
      });
    },
    close: async () => {
      await queue;
      await Promise.all([...retired, session?.close()]);
      return { requests, starts, longestWaitMilliseconds: Math.round(longestWait) };
    },
  };
}

/**
 * Runs `work` with one PowerShell process answering every `runScript` call that uses the default runner, so a
 * script costs a request instead of a powershell.exe start. A helper that dies or hangs fails only that request.
 * Calls with their own runner still start their own process. Elsewhere than Windows it just runs `work`.
 */
export async function withSharedPowerShell<T>(work: () => Promise<T>, dependencies: SharedPowerShellDependencies = {}): Promise<T> {
  const platform = dependencies.platform ?? process.platform;
  if (platform !== "win32" || sharedPowerShell.getStore()) return work();
  const shared = openSharedPowerShell(dependencies);
  try {
    return await sharedPowerShell.run(shared, async () => {
      if (dependencies.ensureUserOwner === true) {
        await ensureWindowsProcessUserOwner({
          platform,
          ...(dependencies.environment === undefined ? {} : { environment: dependencies.environment }),
          ...(dependencies.pid === undefined ? {} : { pid: dependencies.pid }),
        });
      }
      return work();
    });
  } finally {
    const report = await shared.close();
    dependencies.report?.(report);
  }
}

export const WINDOWS_TOKEN_OWNER_ENV = "CAIRN_TOKEN_OWNER_USER";

const TOKEN_OWNER_TYPE = `using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class CairnTokenOwner {
  const uint ProcessQueryLimitedInformation = 0x1000;
  const uint TokenQueryAdjustDefault = 0x0088;
  const uint TokenUser = 1;
  const uint TokenOwner = 4;
  const int ErrorInsufficientBuffer = 122;
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr handle);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetTokenInformation(IntPtr token, uint infoClass, IntPtr info, uint length, out uint needed);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool SetTokenInformation(IntPtr token, uint infoClass, ref IntPtr info, uint length);
  public static void UseCurrentUser(int pid) {
    IntPtr process = pid == 0 ? GetCurrentProcess() : OpenProcess(ProcessQueryLimitedInformation, false, pid);
    if (process == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
    IntPtr token = IntPtr.Zero;
    IntPtr userBuffer = IntPtr.Zero;
    try {
      if (!OpenProcessToken(process, TokenQueryAdjustDefault, out token)) throw new Win32Exception(Marshal.GetLastWin32Error());
      uint needed = 0;
      GetTokenInformation(token, TokenUser, IntPtr.Zero, 0u, out needed);
      int firstError = Marshal.GetLastWin32Error();
      if (needed == 0 || firstError != ErrorInsufficientBuffer) throw new Win32Exception(firstError);
      userBuffer = Marshal.AllocHGlobal((int)needed);
      uint actual = 0;
      if (!GetTokenInformation(token, TokenUser, userBuffer, needed, out actual)) throw new Win32Exception(Marshal.GetLastWin32Error());
      IntPtr userSid = Marshal.ReadIntPtr(userBuffer);
      if (!SetTokenInformation(token, TokenOwner, ref userSid, (uint)IntPtr.Size)) throw new Win32Exception(Marshal.GetLastWin32Error());
    } finally {
      if (userBuffer != IntPtr.Zero) Marshal.FreeHGlobal(userBuffer);
      if (token != IntPtr.Zero) CloseHandle(token);
      if (pid != 0) CloseHandle(process);
    }
  }
}`;

function windowsProcessUserOwnerScript(pid: number): string {
  const targetPid = Number.isInteger(pid) && pid > 0 ? pid : 0;
  return `$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
try {
  if (-not (New-Object Security.Principal.WindowsPrincipal($identity)).IsInRole('S-1-5-32-544')) {
    Emit @{ elevated = $false; updated = $false }
  } else {
    if (-not ('CairnTokenOwner' -as [type])) { Add-CairnType -TypeDefinition '${TOKEN_OWNER_TYPE}' }
    ${targetPid > 0 ? `[CairnTokenOwner]::UseCurrentUser(${String(targetPid)})\n    ` : ""}[CairnTokenOwner]::UseCurrentUser(0)
    Emit @{ elevated = $true; updated = $true }
  }
} catch {
  Emit @{ status = 'failed'; step = 'token-owner'; message = $_.Exception.Message }
  exit 1
} finally {
  $identity.Dispose()
}`;
}

async function ensureWindowsProcessUserOwner(options: Readonly<{
  pid?: number;
  environment?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}>): Promise<void> {
  if ((options.platform ?? process.platform) !== "win32") return;
  const environment = options.environment ?? process.env;
  if (environment[WINDOWS_TOKEN_OWNER_ENV] === "1") return;
  const outcome = await runScript(undefined, "token-owner", windowsProcessUserOwnerScript(options.pid ?? process.pid));
  if ("failure" in outcome) {
    throw new Error(`Could not set the Windows process token owner to the current user: ${outcome.failure.message}`);
  }
  if (outcome.answer.elevated === true) {
    environment[WINDOWS_TOKEN_OWNER_ENV] = "1";
  }
}

/** Runs a whole script in the shared session, answering as its own powershell.exe would; undefined when there is none. */
export function runInSharedPowerShell(operation: string, script: string, drain?: boolean, privateInput?: string): Promise<SharedScriptRun> | undefined {
  return currentSharedPowerShell()?.run(operation, script, undefined, currentWindowsScriptSignal(), drain, privateInput);
}

/** A read-only request gets its full budget when it reaches the helper. */
async function readWithSharedPowerShell(operation: string, body: string, timeoutMs: number, signal?: AbortSignal): Promise<ScriptOutcome | "skipped"> {
  const invocation = scriptInvocation(operation, body);
  if ("failure" in invocation) return invocation;
  const shared = currentSharedPowerShell();
  if (shared === undefined) return { failure: { step: operation, message: "The shared PowerShell helper is unavailable" } };
  const limit = new AbortController();
  const scoped = currentWindowsScriptSignal();
  const cancellation = AbortSignal.any([limit.signal, ...(scoped === undefined ? [] : [scoped]), ...(signal === undefined ? [] : [signal])]);
  let timer: NodeJS.Timeout | undefined;
  let expiresAt: number | undefined;
  try {
    const result = await shared.run(operation, invocation.script, undefined, cancellation, true, undefined, () => {
      expiresAt = performance.now() + timeoutMs;
      timer = setTimeout(() => limit.abort(), timeoutMs);
    });
    if ("failure" in result) return result.beforeDispatch && cancellation.aborted ? "skipped" : result;
    if (expiresAt === undefined || performance.now() >= expiresAt || cancellation.aborted) {
      return { failure: { step: operation, message: "The shared PowerShell read expired" } };
    }
    return readScriptResult(operation, result);
  } finally { clearTimeout(timer); }
}

const PRESENCE_FILES = `using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

public static class CairnPresenceFiles {
  const uint ReadAttributes = 0x80, ShareReadWriteDelete = 7, OpenExisting = 3, OpenReparsePoint = 0x00200000, BackupSemantics = 0x02000000;
  const uint GenericRead = 0x80000000, FileTypeDisk = 1, QueryLimitedInformation = 0x1000;
  const int FileProcessIdsUsingFileInformation = 47, LockViolation = 33, HandleEof = 38;
  const int FileNotFound = 2, PathNotFound = 3, AccessDenied = 5, SharingViolation = 32;
  const int FileAttributeTagInfo = 9, PathBufferSize = 32768;
  const uint ReparsePoint = 0x400;

  [StructLayout(LayoutKind.Sequential)]
  struct AttributeTag { public uint Attributes, Tag; }
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool GetFileInformationByHandleEx(SafeFileHandle file, int infoClass, out AttributeTag info, uint size);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern uint GetFinalPathNameByHandleW(SafeFileHandle file, StringBuilder path, uint size, uint flags);

  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr security, uint mode, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool ReadFile(SafeFileHandle file, byte[] bytes, uint length, out uint read, IntPtr overlapped);
  [DllImport("kernel32.dll")] static extern uint GetFileType(SafeFileHandle file);
  [DllImport("kernel32.dll", SetLastError=true)] static extern SafeFileHandle OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool GetProcessTimes(SafeFileHandle process, out long start, out long exited, out long kernel, out long user);
  [StructLayout(LayoutKind.Sequential)]
  struct IoStatus { public IntPtr Status; public UIntPtr Information; }
  [StructLayout(LayoutKind.Sequential)]
  struct FileProcessIds { public uint Count; public UIntPtr FirstPid; }
  [DllImport("ntdll.dll")]
  static extern int NtQueryInformationFile(SafeFileHandle file, out IoStatus io, byte[] buffer, uint length, int infoClass);

  public sealed class Reading {
    public int Pid;
    public string Started;
    public List<string> Paths = new List<string>();
  }

  static SafeFileHandle Open(string path, uint access, bool strict, bool directory = false) {
    uint flags = OpenReparsePoint | (directory ? BackupSemantics : 0u);
    var file = CreateFileW(path, access, ShareReadWriteDelete, IntPtr.Zero, OpenExisting, flags, IntPtr.Zero);
    if (file.IsInvalid) {
      int error = Marshal.GetLastWin32Error();
      file.Dispose();
      if (error == FileNotFound || error == PathNotFound || (!strict && (error == AccessDenied || error == SharingViolation))) return null;
      throw new Win32Exception(error);
    }
    return file;
  }

  static string CheckedPath(SafeFileHandle file, StringBuilder path) {
    AttributeTag info;
    if (!GetFileInformationByHandleEx(file, FileAttributeTagInfo, out info, (uint)Marshal.SizeOf(typeof(AttributeTag))))
      throw new Win32Exception(Marshal.GetLastWin32Error());
    if ((info.Attributes & ReparsePoint) != 0) throw new System.IO.IOException("Muse presence handle is a reparse point");
    path.Length = 0;
    uint length = GetFinalPathNameByHandleW(file, path, (uint)path.Capacity, 0u);
    if (length == 0 || length >= path.Capacity) throw new Win32Exception(Marshal.GetLastWin32Error());
    return path.ToString();
  }

  static bool Locked(SafeFileHandle file) {
    if (GetFileType(file) != FileTypeDisk) throw new System.IO.IOException("A presence file is not on disk");
    uint read;
    if (ReadFile(file, new byte[1], 1, out read, IntPtr.Zero)) return false;
    int error = Marshal.GetLastWin32Error();
    if (error == HandleEof) return false;
    if (error == LockViolation) return true;
    throw new Win32Exception(error);
  }

  static void ReadFileOwners(string path, int helper, Dictionary<int, Reading> readings, byte[] buffer,
    string expectedPath, StringBuilder pathBuffer) {
    bool muse = expectedPath != null;
    using (var contents = Open(path, GenericRead, muse)) {
      if (contents == null) return;
      if (muse && !String.Equals(expectedPath, CheckedPath(contents, pathBuffer), StringComparison.OrdinalIgnoreCase))
        throw new System.IO.IOException("Muse presence lock resolved to a different path");
      if (!Locked(contents)) return;
      using (var file = muse ? null : Open(path, ReadAttributes, false)) {
        if (!muse && file == null) return;
        IoStatus io;
        int status = NtQueryInformationFile(muse ? contents : file, out io, buffer, (uint)buffer.Length, FileProcessIdsUsingFileInformation);
        if (status != 0) throw new System.IO.IOException("Presence PID query failed: " + status.ToString("X8"));
        uint count = BitConverter.ToUInt32(buffer, 0);
        int firstPid = Marshal.OffsetOf(typeof(FileProcessIds), "FirstPid").ToInt32();
        ulong size = io.Information.ToUInt64();
        if ((ulong)firstPid + count * (ulong)IntPtr.Size > size || size > (ulong)buffer.Length)
          throw new System.IO.IOException("Incomplete presence PID list");
        if (!Locked(contents)) throw new System.IO.IOException("The presence lock moved during the read");
        var owners = new HashSet<int>();
        for (int index = 0; index < count; index++) {
          int offset = firstPid + index * IntPtr.Size;
          long pid = IntPtr.Size == 8 ? BitConverter.ToInt64(buffer, offset) : BitConverter.ToUInt32(buffer, offset);
          if (pid > 0 && pid <= Int32.MaxValue && pid != helper) owners.Add((int)pid);
        }
        if (owners.Count == 0) throw new System.IO.IOException("The byte is locked without a listed opener");
        foreach (int pid in owners) {
          Reading reading;
          if (!readings.TryGetValue(pid, out reading)) continue;
          if (owners.Count == 1) reading.Paths.Add(path);
          else reading.Started = "";
        }
      }
    }
  }

  static bool IsReparsePoint(string path) {
    return (System.IO.File.GetAttributes(path) & System.IO.FileAttributes.ReparsePoint) != 0;
  }

  static readonly System.Text.RegularExpressions.Regex[] MuseFolders = {
    new System.Text.RegularExpressions.Regex(@"^[0-9]{4}$"),
    new System.Text.RegularExpressions.Regex(@"^[0-9]{2}$"),
    new System.Text.RegularExpressions.Regex(@"^[0-9]{2}$"),
    new System.Text.RegularExpressions.Regex(@"^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$")
  };

  static IEnumerable<string> MuseLocks(string folder, string ending, int level) {
    if (IsReparsePoint(folder)) throw new System.IO.IOException("Muse session directory is a reparse point");
    if (level == MuseFolders.Length) {
      foreach (string file in System.IO.Directory.EnumerateFileSystemEntries(folder, ending)) {
        if (!String.Equals(System.IO.Path.GetFileName(file), ending, StringComparison.OrdinalIgnoreCase)) continue;
        System.IO.FileAttributes attributes;
        try { attributes = System.IO.File.GetAttributes(file); }
        catch (System.IO.FileNotFoundException) { continue; }
        catch (System.IO.DirectoryNotFoundException) { continue; }
        if ((attributes & System.IO.FileAttributes.ReparsePoint) != 0)
          throw new System.IO.IOException("Muse session lock is a reparse point");
        yield return file;
      }
      yield break;
    }
    foreach (string child in System.IO.Directory.EnumerateDirectories(folder)) {
      if (!MuseFolders[level].IsMatch(System.IO.Path.GetFileName(child))) continue;
      foreach (string path in MuseLocks(child, ending, level + 1)) yield return path;
    }
  }

  static IEnumerable<string> FlatPaths(string folder) {
    try { return System.IO.Directory.GetFiles(folder); }
    catch (System.IO.DirectoryNotFoundException) { return new string[0]; }
  }

  static void ReadPaths(string folder, string ending, int helper, Dictionary<int, Reading> readings, bool muse) {
    var buffer = new byte[65536];
    if (!muse) {
      foreach (string path in FlatPaths(folder)) {
        if (path.EndsWith(ending, StringComparison.OrdinalIgnoreCase))
          ReadFileOwners(path, helper, readings, buffer, null, null);
      }
      return;
    }
    folder = System.IO.Path.GetFullPath(folder).TrimEnd(System.IO.Path.DirectorySeparatorChar);
    using (var root = Open(folder, ReadAttributes, true, true)) {
      if (root == null) return;
      var pathBuffer = new StringBuilder(PathBufferSize);
      string resolvedRoot = CheckedPath(root, pathBuffer).TrimEnd(System.IO.Path.DirectorySeparatorChar);
      foreach (string path in MuseLocks(folder, ending, 0))
        ReadFileOwners(path, helper, readings, buffer, resolvedRoot + path.Substring(folder.Length), pathBuffer);
    }
  }

  public static Reading[] Read(string folder, string ending, int helper, int[] pids, bool muse) {
    var readings = new Dictionary<int, Reading>();
    var handles = new Dictionary<int, SafeFileHandle>();
    try {
      foreach (int pid in pids) {
        var handle = OpenProcess(QueryLimitedInformation, false, pid);
        handles.Add(pid, handle);
        if (!handle.IsInvalid) readings.Add(pid, new Reading { Pid = pid });
      }
      ReadPaths(folder, ending, helper, readings, muse);
      foreach (var item in readings.Values) {
        long start, exited, kernel, user;
        if (item.Started == null && GetProcessTimes(handles[item.Pid], out start, out exited, out kernel, out user) && exited == 0)
          item.Started = DateTime.FromFileTimeUtc(start).ToString("o");
      }
      return new List<Reading>(readings.Values).ToArray();
    } finally { foreach (var handle in handles.Values) handle.Dispose(); }
  }
}`;

export function readWindowsPresence(pids: readonly number[], folder: string, ending: string, timeoutMs: number,
  signal?: AbortSignal, layout: "flat" | "muse" = "flat"): Promise<ScriptOutcome | "skipped"> {
  return readWithSharedPowerShell("presence-locks", `
if (-not ('CairnPresenceFiles' -as [type])) { Add-CairnType -TypeDefinition '${PRESENCE_FILES}' }
$rows = @([CairnPresenceFiles]::Read(${quote(folder)}, ${quote(ending)}, $PID, [int[]]@(${pids.join(",")}), ${layout === "muse" ? "$true" : "$false"}) | ForEach-Object {
  @{ Pid = $_.Pid; Started = $_.Started; Paths = @($_.Paths) }
})
Emit @{ rows = $rows }`, timeoutMs, signal);
}

// One definition for every script: Add-Type refuses a second, different definition of the same type in a shared session.
const ENVIRONMENT_BROADCAST_TYPE = 'using System; using System.Runtime.InteropServices; public static class CairnUninstallEnvironment { [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)] public static extern IntPtr SendMessageTimeout(IntPtr window, uint message, UIntPtr parameter, string value, uint flags, uint timeout, out UIntPtr result); }';

/** Read a User-level environment value, set it as `REG_SZ`, or delete it. */
export type UserEnvironmentChange = Readonly<{ action: "read" }> | Readonly<{ action: "set"; value: string }> | Readonly<{ action: "delete" }>;
/** The raw value after the change, undefined when absent; `warning` means the change happened but open windows were not told. */
export type UserEnvironmentAnswer = Readonly<{ value: string | undefined; warning?: string }>;

/**
 * One `HKCU\Environment` value, read unexpanded. A set writes `REG_SZ` and a delete removes the value; each is verified by
 * reading it back, then broadcast with a bounded WM_SETTINGCHANGE (SMTO_ABORTIFHUNG) whose failure is only a warning.
 */
export async function userEnvironmentValue(name: string, change: UserEnvironmentChange, runTool: ToolRunner = runToolProcess): Promise<UserEnvironmentAnswer | StepFailure> {
  const writes = change.action !== "read";
  const apply = change.action === "set" ? `$step = 'write'
  $key.SetValue($name, ${quote(change.value)}, [Microsoft.Win32.RegistryValueKind]::String)
  $step = 'verify'
  if ((Read-Value) -cne ${quote(change.value)} -or $key.GetValueKind($name) -ne [Microsoft.Win32.RegistryValueKind]::String) { throw 'the value read back is not the one written' }`
    : change.action === "delete" ? `$step = 'write'
  $key.DeleteValue($name, $false)
  $step = 'verify'
  if ($null -ne (Read-Value)) { throw 'the value is still there after the delete' }` : "";
  const body = `${ASCII_EMIT}$step = 'read'
$name = ${quote(name)}
$key = [Microsoft.Win32.Registry]::CurrentUser.${writes ? "CreateSubKey('Environment')" : "OpenSubKey('Environment', $false)"}
function Read-Value { if ($null -eq $key) { return $null }; $raw = $key.GetValue($name, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames); if ($null -eq $raw) { $null } else { [string]$raw } }
try {
  ${apply}
  $warning = ''
  if (${writes ? "$true" : "$false"}) {
    try {
      Add-CairnType -TypeDefinition '${ENVIRONMENT_BROADCAST_TYPE}'
      $result = [UIntPtr]::Zero
      if ([CairnUninstallEnvironment]::SendMessageTimeout([IntPtr]0xffff, 0x001a, [UIntPtr]::Zero, 'Environment', 2, 5000, [ref]$result) -eq [IntPtr]::Zero) { $warning = 'open windows were not told of the change' }
    } catch { $warning = $_.Exception.Message }
  }
  $after = Read-Value
  Emit @{ present = ($null -ne $after); value = [string]$after; warning = $warning }
} catch { Emit @{ status = 'failed'; step = $step; message = $_.Exception.Message }; exit 1 } finally { if ($null -ne $key) { $key.Dispose() } }
`;
  const outcome = await runScript(runTool, "user-environment", body, undefined, [name]);
  if ("failure" in outcome) return outcome.failure;
  const { present, value, warning } = outcome.answer;
  if (typeof present !== "boolean" || typeof value !== "string" || typeof warning !== "string") return { step: "user-environment", message: `the answer for ${name} is malformed` };
  return { value: present ? value : undefined, ...warning === "" ? {} : { warning } };
}

/** Whether a task in the root folder whose name begins with this runs. A task that does not exist is not running. */
export async function isAnyTaskRunning(nameStart: string, runTool: ToolRunner = runToolProcess): Promise<boolean> {
  const outcome = await runScript(runTool, "read-task-states", `${ASCII_EMIT}Emit @{ tasks = @(Find-Task '*' | ForEach-Object { @{ name = [string]$_.TaskName; state = [string]$_.State } }) }`);
  if ("failure" in outcome) throw new Error(`Can't read the tasks ${nameStart}*: ${outcome.failure.message}`);
  const { tasks } = outcome.answer;
  if (!Array.isArray(tasks)) throw new Error(`Can't read the tasks ${nameStart}*.`);
  const named = (tasks as readonly Readonly<Record<string, unknown>>[]).filter(({ name }) => typeof name === "string" && name.startsWith(nameStart));
  const unclear = named.find(({ state }) => typeof state !== "string" || state === "" || state === "Unknown");
  if (unclear !== undefined) throw new Error(`Can't read the state of the task ${String(unclear.name)}.`);
  return named.some(({ state }) => state === "Running" || state === "Queued");
}

/** Each task's definition as Task Scheduler exports it; a task that does not exist is left out. */
export async function readTaskXml(names: readonly string[], runTool: ToolRunner = runToolProcess): Promise<Readonly<{ tasks: Readonly<Record<string, string>> }> | StepFailure> {
  const body = `${ASCII_EMIT}$present = @(Get-ScheduledTask -TaskPath '\\' | ForEach-Object { $_.TaskName })
$tasks = @{}
foreach ($name in @(${names.map(quote).join(", ")})) { if ($present -contains $name) { $tasks[$name] = [string](Export-ScheduledTask -TaskPath '\\' -TaskName $name) } }
Emit @{ tasks = $tasks }`;
  const outcome = await runScript(runTool, "read-task-xml", body, undefined, names);
  if ("failure" in outcome) return outcome.failure;
  const { tasks } = outcome.answer;
  if (typeof tasks !== "object" || tasks === null || !Object.values(tasks).every((xml) => typeof xml === "string" && xml !== "")) {
    return { step: "read-task-xml", message: "the task answer is malformed" };
  }
  return { tasks: tasks as Readonly<Record<string, string>> };
}

/**
 * Registers each definition for this user, who needs no password for their own task, removes the tasks in `gone` and switches
 * those in `off` off. One that is not there is passed over, so a stopped call can run again.
 */
export async function putTaskXml(tasks: Readonly<Record<string, string>>, gone: readonly string[], off: readonly string[] = [], runTool: ToolRunner = runToolProcess): Promise<StepFailure | undefined> {
  const register = Object.entries(tasks).map(([name, xml]) =>
    `Register-ScheduledTask -TaskPath '\\' -TaskName ${quote(name)} -Xml ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(xml).toString("base64")}'))) -Force | Out-Null`);
  const each = (names: readonly string[], change: string) => `foreach ($name in @(${names.map(quote).join(", ")})) { if ($present -contains $name) { ${change} } }`;
  const others = ["$present = @(Get-ScheduledTask -TaskPath '\\' | ForEach-Object { $_.TaskName })",
    each(gone, "Unregister-ScheduledTask -TaskPath '\\' -TaskName $name -Confirm:$false"), each(off, "Disable-ScheduledTask -TaskPath '\\' -TaskName $name | Out-Null")];
  const outcome = await runScript(runTool, "put-task-xml", `${[...register, ...gone.length + off.length > 0 ? others : []].join("\n")}\nEmit @{ status = 'done' }`, undefined, [...Object.keys(tasks), ...gone, ...off]);
  return "failure" in outcome ? outcome.failure : undefined;
}

/**
 * The user Path entries inside `root`, as written (unexpanded). With `remove`, they are also taken out of the user Path,
 * keeping its value kind, and the change is announced so new windows see it.
 */
export async function userPathEntriesInside(root: string, remove: boolean, runTool: ToolRunner = runToolProcess): Promise<readonly string[] | StepFailure> {
  const body = `${ASCII_EMIT}$step = 'read'
$normalize = { param([string]$entry) [Environment]::ExpandEnvironmentVariables($entry).Trim().TrimEnd([char[]]'\\/').ToUpperInvariant() }
$root = & $normalize ${quote(root)}
$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', ${remove ? '$true' : '$false'})
if ($null -eq $key) { Emit @{ entries = @() }; exit 0 }
try {
  $raw = [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
  $entries = @($raw -split ';')
  $inside = @($entries | Where-Object { $normal = & $normalize $_; $normal -ne '' -and ($normal -ceq $root -or $normal.StartsWith($root + '\\', [StringComparison]::Ordinal)) })
  if (${remove ? "$true" : "$false"} -and $inside.Count -gt 0) {
    $step = 'write'
    $kept = @($entries | Where-Object { $inside -cnotcontains $_ })
    $key.SetValue('Path', ($kept -join ';'), $key.GetValueKind('Path'))
    $step = 'announce'
    Add-CairnType -TypeDefinition '${ENVIRONMENT_BROADCAST_TYPE}'
    $result = [UIntPtr]::Zero
    if ([CairnUninstallEnvironment]::SendMessageTimeout([IntPtr]0xffff, 0x001a, [UIntPtr]::Zero, 'Environment', 2, 5000, [ref]$result) -eq [IntPtr]::Zero) { throw 'the Path change could not be announced' }
  }
  Emit @{ entries = @($inside) }
} catch { Emit @{ status = 'failed'; step = $step; message = $_.Exception.Message }; exit 1 } finally { $key.Dispose() }
`;
  const outcome = await runScript(runTool, "user-path", body);
  if ("failure" in outcome) return outcome.failure;
  const entries = outcome.answer.entries;
  // ConvertTo-Json writes a one-element array as its element.
  const list = typeof entries === "string" ? [entries] : entries;
  if (!Array.isArray(list) || !list.every((entry) => typeof entry === "string")) return { step: "user-path", message: "the user Path answer is not a list of entries" };
  return list;
}


export async function windowsUserData(operation: "protect" | "unprotect", value: string): Promise<string> {
  const method = operation === "protect" ? "Protect" : "Unprotect";
  const script = `$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())
$result = [Security.Cryptography.ProtectedData]::${method}($bytes, $null, 'CurrentUser')
[Console]::Out.WriteLine([Convert]::ToBase64String($result))`;
  const input = Buffer.from(value, operation === "protect" ? "utf8" : "base64").toString("base64");
  const signal = currentWindowsScriptSignal();
  const output = await withPowerShellScript(script, args => new Promise<string>((resolve, reject) => {
    const child = execFile(windowsScriptExecutable(POWERSHELL), [...args], {
      encoding: "utf8", timeout: POWERSHELL_CALL_CEILING_SECONDS * 1000, maxBuffer: 256 * 1024, ...(signal === undefined ? {} : { signal }), windowsHide: true,
    }, (error, stdout) => {
      const encoded = stdout.trim();
      if (error !== null || !/^[a-zA-Z0-9+/]+={0,2}$/u.test(encoded)) reject(new Error("Windows credential store unavailable"));
      else resolve(encoded);
    });
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(input);
  }));
  return operation === "protect" ? output : Buffer.from(output, "base64").toString("utf8");
}

/** "unconfirmed" means that the text may still be on the clipboard. */
export type ClipboardCopy = "copied" | "not-copied" | "unconfirmed";

/** Puts the text on the clipboard, marked to stay out of clipboard history and cloud sync, and reads it back. A copy that does not match is emptied. */
export async function copyPrivateText(value: string, limit: () => AbortSignal = () => AbortSignal.timeout(POWERSHELL_CALL_CEILING_SECONDS * 1000)): Promise<ClipboardCopy> {
  const script = `$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
$text = [Console]::In.ReadToEnd()
$marks = 'ExcludeClipboardContentFromMonitorProcessing', 'CanIncludeInClipboardHistory', 'CanUploadToCloudClipboard'
$data = New-Object Windows.Forms.DataObject
$data.SetText($text)
foreach ($mark in $marks) { $data.SetData($mark, $false, (New-Object IO.MemoryStream (,[byte[]](0, 0, 0, 0)))) }
try {
  [Windows.Forms.Clipboard]::SetDataObject($data, $true, 10, 100)
  $held = [Windows.Forms.Clipboard]::GetDataObject()
  if ($held.GetData([Windows.Forms.DataFormats]::UnicodeText) -cne $text) { throw 'another text' }
  foreach ($mark in $marks) { if (-not $held.GetDataPresent($mark)) { throw 'no mark' } }
} catch {
  try { [Windows.Forms.Clipboard]::Clear() } catch { exit 2 }
  exit 1
}`;
  return await withPowerShellScript(script, args => new Promise<ClipboardCopy>((resolve) => {
    const child = execFile(windowsScriptExecutable(POWERSHELL), ["-STA", ...args], {
      signal: limit(), windowsHide: true,
    }, (error) => { resolve(error === null ? "copied" : error.name === "AbortError" || error.code === 2 ? "unconfirmed" : "not-copied"); });
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(value);
  }));
}
