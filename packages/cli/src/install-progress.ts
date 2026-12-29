import type { AdmissionClock } from "./admission-probe.ts";

export type InstallProgress = Readonly<{ write: (text: string) => void; isTerminal: boolean }>;
/** Each mark ends the open phase with one `[timing]` line carrying that phase's exit; `end` closes the last one. */
export type InstallPhases = Readonly<{ mark: (label: string, closingExit?: string) => void; end: (exit: string) => void;
  record?: (label: string, started: number, milliseconds: number, exit: string) => void }>;
export type ProgressContext = Readonly<{ progress?: InstallProgress | undefined; print?: (line: string) => void; phases?: InstallPhases | undefined; signal?: AbortSignal | undefined; elapsed?: boolean; heartbeat?: boolean }>;

type ProgressClock = Pick<AdmissionClock, "now" | "schedule">;
export const installProgressClock: ProgressClock = {
  now: () => performance.now(),
  schedule(callback, milliseconds) {
    const timer = setTimeout(callback, milliseconds);
    return () => clearTimeout(timer);
  },
};

export function installPhases(prefix: string, write: (line: string) => void, now: () => number = Date.now): InstallPhases {
  let open: { label: string; started: number } | undefined;
  const end = (exit: string) => {
    if (open === undefined) return;
    const line = `[timing] ${new Date(open.started).toISOString()} exit=${exit} ms=${now() - open.started} ${prefix} ${open.label}`;
    open = undefined;
    // A timing line is telemetry: failing to write it never changes the install.
    try { write(line); } catch { /* the install's outcome stands */ }
  };
  return { mark: (label, closingExit = "0") => { end(closingExit); open = { label, started: now() }; }, end,
    record: (label, started, milliseconds, exit) => { try { write(`[timing] ${new Date(started).toISOString()} exit=${exit} ms=${Math.round(milliseconds)} ${prefix} ${label}`); } catch { /* Timing is advisory. */ } } };
}

/** A redirected stdout is an install log, which gets the timing lines; a terminal gets none. */
export function installTiming(output: Pick<NodeJS.WriteStream, "isTTY" | "write"> = process.stdout): ((line: string) => void) | undefined {
  return output.isTTY === true ? undefined : (line) => { output.write(`${line}\n`); };
}

export async function timeInstallOperation<Result>(context: ProgressContext, label: string, operation: () => Promise<Result>, details: () => string = () => ""): Promise<Result> {
  if (context.phases?.record === undefined) return operation();
  const started = Date.now();
  const clock = performance.now();
  let exit = "error";
  try { const result = await operation(); exit = "0"; return result; }
  finally { try { context.phases.record(`${label}${details()}`, started, performance.now() - clock, exit); } catch { /* Timing is advisory. */ } }
}

/** Starts a timed phase without a progress line. */
export function installPhase(context: ProgressContext, label: string, closingExit?: string): void {
  try { context.phases?.mark(label, closingExit); } catch { /* Progress is advisory. */ }
}

let observingStderr = false;
let stderrFailed = false;
export function bindInstallProgress(): InstallProgress {
  if (!observingStderr) {
    observingStderr = true;
    process.stderr.on("error", () => { stderrFailed = true; });
  }
  return { write: text => {
    if (stderrFailed || process.stderr.destroyed) return;
    if (!process.stderr.writableNeedDrain) process.stderr.write(text);
  }, isTerminal: process.stderr.isTTY === true };
}

function writeProgress(progress: InstallProgress | undefined, text: string): boolean | undefined {
  if (progress === undefined) return undefined;
  // Advisory output must not interrupt key or record publication.
  try { progress.write(text); return true; } catch { return false; }
}

export function installStep(context: ProgressContext, label: string): boolean | undefined {
  installPhase(context, label);
  return writeProgress(context.progress, `cairn: ${label}\n`);
}

export async function installWait<Result>(context: ProgressContext, label: string, clock: ProgressClock,
  operation: (endLine: () => void) => Promise<Result>, succeeded?: (result: Result) => boolean): Promise<Result> {
  installPhase(context, label);
  let result: Result;
  try { result = await waitWithProgress(context, label, clock, operation); }
  catch (error) { try { context.phases?.end("error"); } catch { /* Progress is advisory. */ } throw error; }
  installPhase(context, `after ${label}`, succeeded?.(result) === false ? "failed" : "0");
  return result;
}

async function waitWithProgress<Result>(context: ProgressContext, label: string, clock: ProgressClock,
  operation: (endLine: () => void) => Promise<Result>): Promise<Result> {
  const progress = context.progress;
  if (progress === undefined) return operation(() => undefined);
  if (!progress.isTerminal && context.heartbeat !== true) {
    const started = context.elapsed === true ? clock.now() : undefined;
    writeProgress(progress, started === undefined ? `cairn: ${label}\n` : `cairn: ${label} (0s)\n`);
    try { return await operation(() => undefined); }
    finally {
      if (started === undefined) writeProgress(progress, `cairn: ${label}: done\n`);
      else {
        const seconds = Math.floor((clock.now() - started) / 1_000);
        if (seconds > 0) writeProgress(progress, `cairn: ${label} (${seconds}s)\n`);
      }
    }
  }
  let started: number;
  try { started = clock.now(); } catch { return operation(() => undefined); }
  const interval = progress.isTerminal ? 1_000 : 2_000;
  let lineOpen = false;
  let width = 0;
  let cancel: () => void = () => undefined;
  const endLine = () => {
    if (lineOpen && writeProgress(progress, "\n") === false) {
      if (context.print === undefined) return;
      // stdout can close the terminal line when stderr rejects its newline.
      try { context.print(""); } catch { return; }
    }
    lineOpen = false;
    width = 0;
  };
  const update = () => {
    const seconds = Math.floor((clock.now() - started) / 1_000);
    const line = `cairn: ${label} (${seconds}s)`;
    if (!progress.isTerminal) {
      writeProgress(progress, `${line}\n`);
      return;
    }
    if (writeProgress(progress, `${lineOpen ? "\r" : ""}${line}${" ".repeat(Math.max(0, width - line.length))}`)) {
      width = line.length;
      lineOpen = true;
    }
  };
  let settled = false;
  const schedule = () => {
    try { cancel = clock.schedule(heartbeat, interval); } catch { /* Progress is advisory. */ }
  };
  const heartbeat = () => {
    if (settled) return;
    try { update(); } catch { return; }
    schedule();
  };
  const stop = () => {
    if (settled) return;
    settled = true;
    try { cancel(); } catch { /* Progress is advisory. */ }
    endLine();
  };
  context.signal?.addEventListener("abort", stop, { once: true });
  if (context.signal?.aborted === true) stop();
  if (!settled) { try { update(); } catch { /* Progress is advisory. */ } schedule(); }
  try { return await operation(endLine); }
  // A rejected wait must stop updates before the next step prints.
  finally { stop(); context.signal?.removeEventListener("abort", stop); }
}
