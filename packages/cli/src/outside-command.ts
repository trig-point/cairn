import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { dirname, join, win32 } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { resolveSetupLockPath } from "@cairn/contract/install-config";
import { ConfigPublicationError, nodeConfigWriteOperations, writeConfigFileAtomically, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import { createWindowsConfigWriteOperations, withServiceCommandPolicy } from "@cairn/host-service";
import type { DockerArgumentPrivacy } from "./model-gateway-runtime.ts";
import { redactCommandText } from "./command-redaction.ts";
import { SYSTEM_TOOL_CLOCK, type ToolClock } from "./herdr-signing/mac-tools.ts";
import { installHome, receiptSite, recordInstallWrite, recordNewFolders, type ReceiptSite } from "./install-receipt-writes.ts";
import { LOCAL_TOOL_HANG_CEILING_MS } from "./outside-command-limits.ts";

export { LOCAL_TOOL_HANG_CEILING_MS };
export type OutsideCommandSink = (redactedLine: string) => void;
type CommandContext = Readonly<{ platform: NodeJS.Platform; environment: NodeJS.ProcessEnv; signal: AbortSignal; commandLog?: OutsideCommandSink | undefined }>;
type StepDeadline = Readonly<{ signal: AbortSignal; milliseconds: number; clock: ToolClock; now: () => number }>;
type ActiveCommand = { tool: string; identity: string; started: number; now: () => number; limitMs: number | null };
type CommandLog = { writeOperations?: ConfigWriteOperations; path: string | undefined; site: ReceiptSite; recordReceipt: boolean; lines: string[]; published: boolean; attemptedLines: number; pending: Promise<void>; active?: ActiveCommand; failure?: unknown; note?: string; reportedNote?: string };
type CommandScope = { enabled: boolean; log?: CommandLog; step?: StepDeadline; report: (note: string) => void };
const scopes = new AsyncLocalStorage<CommandScope>();

export const setupCommandLog: OutsideCommandSink = (line) => {
  const log = scopes.getStore()?.log;
  if (log === undefined) throw new Error("Setup command log is not open");
  log.lines.push(line);
};

export class OutsideCommandFailure extends Error {
  readonly logPath: string;
  readonly note?: string;
  /** Set when the command's own time limit ended it, not its caller. */
  limitReached?: true;
  constructor(reason: string, logPath: string | undefined, cause: unknown, note?: string) {
    super(`${reason}${logPath === undefined ? "" : ` Log: ${logPath}`}${note === undefined ? "" : ` (${note})`}`, { cause });
    this.logPath = logPath ?? "unavailable";
    if (note !== undefined) this.note = note;
  }
}

export function outsideCommandDeadlineFailure(cause: unknown): Error | undefined {
  const log = scopes.getStore()?.log;
  const active = log?.active;
  return active === undefined ? undefined : new OutsideCommandFailure(`${active.tool} stopped at the step deadline (${active.limitMs} ms) after ${active.now() - active.started} ms.${active.identity === "" ? "" : ` Arguments: ${active.identity}`}`, log?.path ?? "unavailable", cause);
}

export function withOutsideCommandStep<Value>(deadline: StepDeadline, work: () => Promise<Value>): Promise<Value> {
  const parent = scopes.getStore();
  return scopes.run({ enabled: parent?.enabled ?? false, report: parent?.report ?? printNote, ...parent, step: deadline }, work);
}

export async function withOutsideCommandStepFallback<Value>(milliseconds: number, work: (signal: AbortSignal) => Promise<Value>, clock: ToolClock = SYSTEM_TOOL_CLOCK): Promise<Value> {
  const step = scopes.getStore()?.step;
  if (step !== undefined) return work(step.signal);
  const controller = new AbortController();
  const timer = clock.set(() => controller.abort(new Error("Command step deadline reached")), milliseconds);
  try { return await withOutsideCommandStep({ signal: controller.signal, milliseconds, clock, now: Date.now }, () => work(controller.signal)); }
  finally { clock.clear(timer); }
}

type CommandLogOptions = Readonly<{ writeOperations?: ConfigWriteOperations; path?: string; recordReceipt?: boolean; report?: (message: string) => void }>;

export function outsideCommandLogReason(reason: string): string {
  const log = scopes.getStore()?.log;
  return log?.lines.length && !reason.includes("Log: ") ? `${reason} Log: ${log.path ?? "unavailable"}` : reason;
}

export async function withOutsideCommandLog<Value>(context: Pick<CommandContext, "platform" | "environment">, work: () => Promise<Value>, report = printNote, enabled = false, options: CommandLogOptions = {}): Promise<Value> {
  const parent = scopes.getStore();
  if (parent?.log !== undefined) return scopes.run({ ...parent, enabled: enabled || parent.enabled }, work);
  const paths = context.platform === "win32" ? win32 : { join, dirname };
  let path: string | undefined;
  let failure: unknown;
  try { path = options.path ?? paths.join(paths.dirname(resolveSetupLockPath(context.environment)), "logs", `setup-${randomUUID()}`, "setup-commands.jsonl"); }
  catch (cause) { failure = cause; }
  const scope: CommandScope = { ...parent, enabled, report, log: { ...(options.writeOperations === undefined ? {} : { writeOperations: options.writeOperations }), path, site: receiptSite(context.environment, context.platform, "setup"), recordReceipt: options.path === undefined && options.recordReceipt !== false, lines: [], published: false, attemptedLines: 0, pending: Promise.resolve(), failure } };
  return scopes.run(scope, async () => {
    try { return await work(); }
    finally {
      if (scope.log!.lines.length > scope.log!.attemptedLines) { const note = await publishLog(context, scope.log!); if (note !== undefined) reportNote(scope, note); }
      if (scope.log!.lines.length > 0) options.report?.(`Log: ${scope.log!.path ?? "unavailable"}`);
    }
  });
}

export function withOutsideCommands<Value>(context: Pick<CommandContext, "platform" | "environment">, work: () => Promise<Value>, options: CommandLogOptions = {}): Promise<Value> {
  const parent = scopes.getStore();
  return withOutsideCommandLog(context, async () => {
    try { return await work(); }
    finally {
      if (context.platform === "win32" && parent?.log !== undefined && parent.log.lines.length > parent.log.attemptedLines) {
        const note = await publishLog(context, parent.log);
        if (note !== undefined) reportNote(parent, note);
      }
    }
  }, options.report ?? parent?.report ?? printNote, true, options);
}

function printNote(note: string): void { process.stderr.write(`${note}\n`); }

function reportNote(scope: CommandScope, note: string): void {
  if (scope.log?.reportedNote === note) return;
  try { scope.report(note); if (scope.log !== undefined) scope.log.reportedNote = note; }
  catch (cause) { if (scope.log !== undefined) scope.log.failure = cause; }
}

async function publishLog(context: Pick<CommandContext, "platform">, log: CommandLog): Promise<string | undefined> {
  if (log.lines.length === 0) return undefined;
  const path = log.path;
  if (path === undefined) return "Cannot locate setup log";
  const write = async (): Promise<void> => {
    try {
      // After a refused or unconfirmed move, the file on disk is unknown to this log, so it stops publishing.
      if (log.failure instanceof ConfigPublicationError) return;
      if (log.attemptedLines === log.lines.length) return;
      const lineCount = log.lines.length;
      log.attemptedLines = lineCount;
      delete log.note;
      const contents = `${log.lines.join("\n")}\n`;
      if (!log.published && log.recordReceipt) {
        await recordNewFolders(log.site, dirname(path), installHome(log.site.environment, log.site.platform));
        await recordInstallWrite(log.site, { kind: "file", path }, "created");
      }
      const windows = context.platform === "win32" ? createWindowsConfigWriteOperations() : undefined;
      if (windows !== undefined && log.recordReceipt) await windows.createPrivateDirectory(win32.dirname(path));
      await writeConfigFileAtomically(path, contents, { replaceExisting: log.published }, log.writeOperations ?? windows ?? nodeConfigWriteOperations);
      log.published = true;
    } catch (cause) {
      // Logging degrades visibly without changing the command's outcome.
      log.note = cause instanceof ConfigPublicationError ? cause.message : `Cannot write setup log: ${log.path}`;
      log.failure = cause;
    }
  };
  const publish = () => withServiceCommandPolicy(undefined, write);
  log.pending = log.pending.then(publish, publish);
  await log.pending;
  return log.note;
}

export type OutsideCommandRequest = Readonly<{
  tool: string; arguments: readonly string[]; kind: "local" | "network";
  retry?: (cause: unknown) => boolean;
  wait?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  clock?: ToolClock | undefined; stderr?: "bytes" | undefined;
  limitMs?: number | undefined;
  log?: "failure" | undefined;
  identity?: readonly string[] | undefined;
  privateArguments?: DockerArgumentPrivacy | undefined;
}>;
type OutsideCommandReading = Readonly<{ exitCode: number | null; stderr: string; errorCode?: string }>;
type CommandOperation<Value> = (signal: AbortSignal, record: (reading: OutsideCommandReading) => void, clock: ToolClock) => Promise<Value>;

function failedCommandReading(reading: OutsideCommandReading, cause: unknown): OutsideCommandReading {
  const errorCode = cause instanceof Error && "code" in cause && typeof cause.code === "string" ? cause.code : undefined;
  return { ...reading, ...(errorCode === undefined ? {} : { errorCode }),
    exitCode: reading.exitCode !== null && reading.exitCode < 0 ? null : reading.exitCode,
    stderr: reading.stderr === "" ? cause instanceof Error ? cause.message : String(cause) : reading.stderr };
}

async function runAttempts<Value>(request: OutsideCommandRequest, operation: CommandOperation<Value>, signal: AbortSignal, clock: ToolClock,
  now: () => number, record: (reading: OutsideCommandReading, elapsed: number) => Promise<void>): Promise<Value> {
  let retry = 0;
  for (;;) {
    signal.throwIfAborted();
    const started = now();
    let reading: OutsideCommandReading = { exitCode: null, stderr: "" };
    try { return await operation(signal, (result) => { reading = result; }, clock); }
    catch (cause) {
      reading = failedCommandReading(reading, cause);
      if (request.kind !== "network" || signal.aborted || request.retry?.(cause) !== true) throw cause;
    } finally { await record(reading, now() - started); }
    const backoff = Math.min(5_000 * 2 ** retry++, 25_000);
    if (request.wait !== undefined) await request.wait(backoff, signal);
    else await delay(backoff, undefined, { signal });
  }
}

export function commandRedactor(argumentsList: readonly string[], privacy?: DockerArgumentPrivacy): (text: string) => string {
  const secrets = new Map<string, string>();
  const cover = (secret: string | undefined) => { if (secret !== undefined && secret !== "") secrets.set(secret, "[redacted]"); };
  const publicArguments = argumentsList.map((argument, index) => privacy?.positions.includes(index) ? "" : argument);
  for (const [index, argument] of publicArguments.entries()) {
    // An `--env` value is covered whatever its name. Scripts follow `-e` too, so there only a plain name and "=" counts.
    const flag = publicArguments[index - 1];
    const given = argument.startsWith("--env=") ? argument.slice(6)
      : flag === "--env" || flag === "-e" && /^[A-Za-z_]\w*=/u.test(argument) ? argument : "";
    const at = given.indexOf("=");
    const value = at < 0 ? "" : given.slice(at + 1);
    if (value !== "") {
      secrets.set(given, `${given.slice(0, at)}=[redacted]`);
      // A shorter value alone would also blank ordinary numbers and words in the line.
      if (value.length >= 4) cover(value);
    }
    if (/^--?[\w-]*(?:token|secret|password|credential|api[_-]?key|authorization)[\w-]*$/iu.test(argument)) cover(publicArguments[index + 1]);
    cover(argument.match(/(?:token|secret|password|credential|api[_-]?key|authorization)[\w-]*[=:](.+)$/iu)?.[1]);
  }
  for (const index of privacy?.output ?? []) {
    const argument = argumentsList[index];
    cover(argument);
    cover(argumentsList[index - 1] === "--env" ? argument?.slice(argument.indexOf("=") + 1) : undefined);
  }
  // Longest first, or a short value cuts a longer one and leaves its rest.
  const ordered = [...secrets].sort(([left], [right]) => right.length - left.length);
  const pattern = !privacy?.output.length || ordered.length === 0 ? undefined
    : new RegExp(ordered.map(([value]) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("|"), "gu");
  return (text) => {
    if (pattern !== undefined) return redactCommandText(text.replace(pattern, value => secrets.get(value)!));
    let safe = text;
    for (const [secret, shown] of ordered) safe = safe.replaceAll(secret, () => shown);
    return redactCommandText(safe);
  };
}

function commandLogLine(request: OutsideCommandRequest, reading: OutsideCommandReading, tool: string, elapsedMs: number,
  limitMs: number | null, step: StepDeadline | undefined, redact: (text: string) => string, args: readonly string[]): string {
  return JSON.stringify({ tool, arguments: args, ...(request.identity === undefined ? {} : { operation: request.identity.map(redact) }), elapsedMs,
    limit: step?.signal.aborted ? { kind: "step", milliseconds: step.milliseconds }
      : { kind: request.kind === "local" ? "local" : "step", milliseconds: limitMs }, exitCode: reading.exitCode,
    stderrTail: request.stderr === "bytes" ? "" : redact(reading.stderr).slice(-4096),
    ...(request.stderr === "bytes" ? { stderrBytes: Buffer.byteLength(reading.stderr) } : {}),
    ...(reading.errorCode === undefined ? {} : { errorCode: redact(reading.errorCode) }) });
}

function commandFailureReason(tool: string, caller: AbortSignal, step: StepDeadline | undefined, local: AbortSignal,
  limitMs: number | null, elapsedMs: number, exitCode: number | null): string {
  if (local.aborted) return `${tool} stopped at ${limitMs} ms after ${elapsedMs} ms.`;
  if (step?.signal.aborted) return `${tool} stopped at the step deadline (${step.milliseconds} ms) after ${elapsedMs} ms.`;
  if (caller.aborted) return `${tool} cancelled after ${elapsedMs} ms.`;
  return `${tool} failed${exitCode === null ? "" : ` (${exitCode})`}.`;
}

async function recordCommandReading(context: CommandContext, scope: CommandScope | undefined, log: CommandLog | undefined,
  request: OutsideCommandRequest, tool: string, elapsedMs: number, limitMs: number | null, reading: OutsideCommandReading, redact: (text: string) => string, args: readonly string[]): Promise<string | undefined> {
  if (log === undefined) return undefined;
  // Quiet checks (such as Windows file-privacy reads) only open a log when they fail.
  if (request.log === "failure" && reading.exitCode === 0 && reading.stderr === "" && reading.errorCode === undefined) return undefined;
  (context.commandLog ?? setupCommandLog)(commandLogLine(request, reading, tool, elapsedMs, limitMs, scope?.step, redact, args));
  if (context.platform === "win32") return undefined;
  const note = await publishLog(context, log);
  if (note !== undefined && (reading.exitCode === 0 || log.failure instanceof ConfigPublicationError)) reportNote(scope!, note);
  return note;
}

function failureIdentity(request: OutsideCommandRequest, identity: string, signal: AbortSignal): string {
  return identity !== "" && (signal.aborted || (request.identity?.length ?? 0) > 0) ? ` Arguments: ${identity}` : "";
}

function markReachedLimit(failure: OutsideCommandFailure, limit: AbortSignal): void {
  if (limit.aborted) failure.limitReached = true;
}

function commandDisplay(request: OutsideCommandRequest) {
  const mask = request.privateArguments?.positions ?? [];
  // Only free-form diagnostics use the private values as matches.
  const redact = commandRedactor(request.arguments, { positions: mask, output: [] });
  const args = request.arguments.map((argument, index) => mask.includes(index) ? "[redacted]" : redact(argument));
  const redactOutput = commandRedactor(request.arguments, request.privateArguments);
  return { args, redactOutput, tool: redact(request.tool),
    identity: (request.identity?.length ? request.identity.map(redactOutput) : args).join(" "),
    safeCause: (cause: unknown) => mask.length === 0 ? cause : new Error(redactOutput(cause instanceof Error ? cause.message : String(cause))) };
}

export async function runOutsideCommand<Value>(context: CommandContext, request: OutsideCommandRequest,
  operation: CommandOperation<Value>,
): Promise<Readonly<{ value: Value; logPath: string; note?: string }>> {
  const scope = scopes.getStore();
  const recording = context.commandLog !== undefined || scope?.enabled === true;
  if (recording && scope?.log === undefined) {
    let note: string | undefined;
    const result = await withOutsideCommandLog(context, () => runOutsideCommand(context, request, operation), (message) => { note = message; printNote(message); }, true);
    return note === undefined ? result : { ...result, note };
  }
  const log = recording ? scope?.log : undefined;
  const clock = scope?.step?.clock ?? request.clock ?? SYSTEM_TOOL_CLOCK;
  const now = scope?.step?.now ?? Date.now;
  const started = now();
  const controller = new AbortController();
  const signal = AbortSignal.any([context.signal, ...(scope?.step === undefined ? [] : [scope.step.signal]), controller.signal]);
  const limitMs = request.kind === "local" ? request.limitMs ?? LOCAL_TOOL_HANG_CEILING_MS : scope?.step?.milliseconds ?? null;
  const timer = request.kind === "local" ? clock.set(() => controller.abort(new Error("Local tool hang ceiling reached")), limitMs!) : undefined;
  const clearLimit = (): void => { if (timer !== undefined) clock.clear(timer); };
  // Cleanup after cancellation must not relabel the cause as a local hang.
  signal.addEventListener("abort", clearLimit, { once: true });
  if (signal.aborted) clearLimit();
  const { args, redactOutput, tool, identity, safeCause } = commandDisplay(request);
  const active = { tool, identity, started, now, limitMs: scope?.step?.milliseconds ?? null };
  if (log !== undefined) log.active = active;
  let value: Value | undefined;
  let cause: unknown;
  let failed = false;
  let logNote: string | undefined;
  const outcome: { exitCode: number | null } = { exitCode: null };
  try {
    value = await runAttempts(request, operation, signal, clock, now, async (reading, elapsedMs) => {
        if (timer !== undefined) clock.clear(timer);
        outcome.exitCode = reading.exitCode;
        logNote = await recordCommandReading(context, scope, log, request, tool, elapsedMs, limitMs, reading, redactOutput, args);
    });
    signal.throwIfAborted();
  } catch (error) { failed = true; cause = error; }
  finally { clearLimit(); signal.removeEventListener("abort", clearLimit); if (log?.active === active) delete log.active; }
  if (failed) {
    const elapsed = now() - started;
    // On Windows, the scope end publishes these lines; publishing here would wait on the queue this request still holds.
    const note = log === undefined || context.platform === "win32" ? undefined : await publishLog(context, log);
    const reason = commandFailureReason(tool, context.signal, scope?.step, controller.signal, limitMs, elapsed, outcome.exitCode);
    const failure = new OutsideCommandFailure(`${reason}${failureIdentity(request, identity, signal)}`, log === undefined ? undefined : log.path ?? "unavailable", safeCause(cause), note);
    markReachedLimit(failure, controller.signal);
    throw failure;
  }
  return { value: value as Value, logPath: log?.path ?? "unavailable", ...(logNote === undefined ? {} : { note: logNote }) };
}
