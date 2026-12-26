import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { performance } from "node:perf_hooks";

import { resolveCommandLaunch } from "./command-launch.mts";

export const GATE_SUPERVISOR_SIGTERM_GRACE_MILLISECONDS = 1_000;
export const GATE_SUPERVISOR_POST_SIGKILL_OBSERVATION_MILLISECONDS = 2_000;
export const GATE_SUPERVISOR_POLL_INTERVAL_MILLISECONDS = 50;

export type WorkloadOutcome = Readonly<{
  status: number | null;
  signal: NodeJS.Signals | null;
  error?: string;
}>;

export type ProcessGroupMember = Readonly<{
  pid: number;
  parentPid: number;
  elapsed: string;
  cpuPercent: string;
  command: string;
}>;

export type GateSupervisorRequest = Readonly<{
  ledgerPath: string;
  taskId: string;
  workload: readonly string[];
  environment: NodeJS.ProcessEnv;
  cwd?: string;
  workloadHangCeilingMilliseconds?: number;
  /** A file that appears when the command itself starts; without one the workload is the command. */
  startMark?: string;
}>;

export type GateSupervisorResult = Readonly<{
  terminal: "completed" | "timedOut" | "hookExited" | "failed";
  workload: WorkloadOutcome;
  released: boolean;
  releaseFailure?: string;
  errors: readonly string[];
  survivors: readonly ProcessGroupMember[];
  workloadGroupAtClose: readonly ProcessGroupMember[];
  closeToReleaseMilliseconds: number | null;
}>;

type LedgerActionResult = Readonly<{ ok: true }> | Readonly<{ ok: false; error: string }>;

export type GateSupervisorDependencies = Readonly<{
  supervisorPid: number;
  attach: () => Promise<LedgerActionResult>;
  spawnWorkload: (workload: readonly string[]) => Readonly<{
    pid: number | undefined;
    outcome: Promise<WorkloadOutcome>;
  }>;
  hookExited: Promise<void>;
  /** Absent: the ceiling counts from the spawn. */
  commandStarted?: Promise<void>;
  scheduleTimer: (delayMilliseconds: number, callback: () => void) => () => void;
  processGroupIsAlive: (processGroupId: number) => boolean;
  listProcessGroup: (processGroupId: number) => readonly ProcessGroupMember[];
  signalProcessGroup: (processGroupId: number, signal: NodeJS.Signals) => boolean | void;
  reportProcessTree: (processGroupId: number | undefined) => void;
  writeStderr: (line: string) => void;
  stderrHasFailed?: () => boolean;
  release: () => Promise<LedgerActionResult>;
  monotonicMilliseconds: () => number;
}>;

type GateTrigger =
  | Readonly<{ kind: "workloadClosed"; outcome: WorkloadOutcome }>
  | Readonly<{ kind: "hookExited" }>
  | Readonly<{ kind: "ceiling" }>;

type GroupCleanup = Readonly<{
  initialMembers: readonly ProcessGroupMember[];
  survivors: readonly ProcessGroupMember[];
}>;

type TriggerResolution = Readonly<{
  terminal: GateSupervisorResult["terminal"];
  workload: WorkloadOutcome;
  survivors: readonly ProcessGroupMember[];
  workloadGroupAtClose: readonly ProcessGroupMember[];
  workloadClosedAt: number | undefined;
  groupCleanupCompleted: boolean;
}>;

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as Readonly<{ code?: unknown }>).code;
  return typeof code === "string" ? code : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function waitForTimer(
  delayMilliseconds: number,
  dependencies: GateSupervisorDependencies,
): Promise<void> {
  return new Promise<void>((resolveTimer) => {
    dependencies.scheduleTimer(delayMilliseconds, resolveTimer);
  });
}

function processGroupIsAlive(
  processGroupId: number,
  dependencies: GateSupervisorDependencies,
  errors: string[],
): boolean {
  try {
    return dependencies.processGroupIsAlive(processGroupId);
  } catch (error) {
    errors.push(`process group poll: ${errorMessage(error)}`);
    return true;
  }
}

function listProcessGroup(
  processGroupId: number,
  dependencies: GateSupervisorDependencies,
  errors: string[],
): readonly ProcessGroupMember[] {
  try {
    return dependencies.listProcessGroup(processGroupId);
  } catch (error) {
    errors.push(`process group listing: ${errorMessage(error)}`);
    return [];
  }
}

function signalProcessGroup(
  processGroupId: number,
  signal: NodeJS.Signals,
  dependencies: GateSupervisorDependencies,
  errors: string[],
): void {
  try {
    const sent = dependencies.signalProcessGroup(processGroupId, signal);
    const status = sent === false ? "was already gone before" : "received";
    writeStderrSafely(
      `gate-supervisor: process group ${processGroupId} ${status} ${signal}\n`,
      dependencies,
      errors,
    );
  } catch (error) {
    if (errorCode(error) !== "ESRCH") errors.push(`signal ${signal}: ${errorMessage(error)}`);
  }
}

async function groupExitsWithin(
  processGroupId: number,
  durationMilliseconds: number,
  dependencies: GateSupervisorDependencies,
  errors: string[],
): Promise<boolean> {
  let elapsedMilliseconds = 0;
  while (elapsedMilliseconds < durationMilliseconds) {
    const pollDelay = Math.min(
      GATE_SUPERVISOR_POLL_INTERVAL_MILLISECONDS,
      durationMilliseconds - elapsedMilliseconds,
    );
    try {
      await waitForTimer(pollDelay, dependencies);
    } catch (error) {
      errors.push(`process group poll timer: ${errorMessage(error)}`);
      return !processGroupIsAlive(processGroupId, dependencies, errors);
    }
    elapsedMilliseconds += pollDelay;
    if (!processGroupIsAlive(processGroupId, dependencies, errors)) return true;
  }
  return !processGroupIsAlive(processGroupId, dependencies, errors);
}

async function terminateProcessGroup(
  processGroupId: number | undefined,
  dependencies: GateSupervisorDependencies,
  errors: string[],
  suppliedInitialMembers?: readonly ProcessGroupMember[],
): Promise<GroupCleanup> {
  if (processGroupId === undefined) return { initialMembers: [], survivors: [] };
  const initialMembers = suppliedInitialMembers ?? listProcessGroup(processGroupId, dependencies, errors);
  if (!processGroupIsAlive(processGroupId, dependencies, errors)) {
    return { initialMembers, survivors: [] };
  }

  signalProcessGroup(processGroupId, "SIGTERM", dependencies, errors);
  let exited = await groupExitsWithin(
    processGroupId,
    GATE_SUPERVISOR_SIGTERM_GRACE_MILLISECONDS,
    dependencies,
    errors,
  );
  if (!exited) {
    signalProcessGroup(processGroupId, "SIGKILL", dependencies, errors);
    exited = await groupExitsWithin(
      processGroupId,
      GATE_SUPERVISOR_POST_SIGKILL_OBSERVATION_MILLISECONDS,
      dependencies,
      errors,
    );
  }
  if (exited) return { initialMembers, survivors: [] };

  const listedSurvivors = listProcessGroup(processGroupId, dependencies, errors);
  const survivors = listedSurvivors.length > 0
    ? listedSurvivors
    : [{
      pid: processGroupId,
      parentPid: processGroupId,
      elapsed: "unknown",
      cpuPercent: "unknown",
      command: "process group remained alive after SIGKILL observation",
    }];
  return { initialMembers, survivors };
}

function formatMembers(members: readonly ProcessGroupMember[]): string {
  return members.map((member) =>
    `pid=${member.pid} elapsed=${member.elapsed} cpu=${member.cpuPercent}% command=${member.command}`
  ).join("; ");
}

function writeStderrSafely(
  line: string,
  dependencies: GateSupervisorDependencies,
  errors: string[],
): void {
  if (dependencies.stderrHasFailed?.() === true) {
    errors.push("stderr report skipped after stream error");
    return;
  }
  try {
    dependencies.writeStderr(line);
  } catch (error) {
    errors.push(`stderr report: ${errorMessage(error)}`);
  }
}

function readMonotonicTime(
  dependencies: GateSupervisorDependencies,
  errors: string[],
): number | undefined {
  try {
    return dependencies.monotonicMilliseconds();
  } catch (error) {
    errors.push(`monotonic clock: ${errorMessage(error)}`);
    return undefined;
  }
}

async function handleHookExit(
  processGroupId: number | undefined,
  dependencies: GateSupervisorDependencies,
  errors: string[],
): Promise<TriggerResolution> {
  const cleanup = await terminateProcessGroup(processGroupId, dependencies, errors);
  const statusLine = cleanup.survivors.length === 0
    ? "gate-supervisor: hook exited; workload was stopped"
    : `gate-supervisor: hook exited; workload survivors: ${formatMembers(cleanup.survivors)}`;
  writeStderrSafely(`${statusLine}\n`, dependencies, errors);
  return {
    terminal: "hookExited",
    workload: { status: null, signal: null, error: "workload did not start" },
    survivors: cleanup.survivors,
    workloadGroupAtClose: [],
    workloadClosedAt: undefined,
    groupCleanupCompleted: true,
  };
}

async function handleWorkloadCeiling(
  processGroupId: number | undefined,
  dependencies: GateSupervisorDependencies,
  errors: string[],
): Promise<TriggerResolution> {
  try {
    dependencies.reportProcessTree(processGroupId);
  } catch (error) {
    errors.push(`process tree report: ${errorMessage(error)}`);
  }
  const cleanup = await terminateProcessGroup(processGroupId, dependencies, errors);
  return {
    terminal: "timedOut",
    workload: { status: null, signal: "SIGKILL" },
    survivors: cleanup.survivors,
    workloadGroupAtClose: [],
    workloadClosedAt: undefined,
    groupCleanupCompleted: true,
  };
}

async function handleWorkloadClose(
  outcome: WorkloadOutcome,
  processGroupId: number | undefined,
  dependencies: GateSupervisorDependencies,
  errors: string[],
): Promise<TriggerResolution> {
  const workloadClosedAt = readMonotonicTime(dependencies, errors);
  const workloadGroupAtClose = processGroupId === undefined
    ? []
    : listProcessGroup(processGroupId, dependencies, errors);
  const groupStillAlive = processGroupId !== undefined
    && processGroupIsAlive(processGroupId, dependencies, errors);
  let survivors: readonly ProcessGroupMember[] = [];
  const groupCleanupCompleted = true;
  if (groupStillAlive && processGroupId !== undefined) {
    const cleanup = await terminateProcessGroup(
      processGroupId,
      dependencies,
      errors,
      workloadGroupAtClose,
    );
    survivors = cleanup.survivors;
    if (survivors.length === 0 && cleanup.initialMembers.length > 0) {
      writeStderrSafely(
        `gate-supervisor: stopped workload stragglers after leader exit: ${formatMembers(cleanup.initialMembers)}\n`,
        dependencies,
        errors,
      );
    }
  }
  return {
    terminal: survivors.length > 0 ? "failed" : "completed",
    workload: outcome,
    survivors,
    workloadGroupAtClose,
    workloadClosedAt,
    groupCleanupCompleted,
  };
}

async function resolveTrigger(
  trigger: GateTrigger,
  processGroupId: number | undefined,
  dependencies: GateSupervisorDependencies,
  errors: string[],
): Promise<TriggerResolution> {
  if (trigger.kind === "hookExited") {
    return handleHookExit(processGroupId, dependencies, errors);
  }
  if (trigger.kind === "ceiling") {
    return handleWorkloadCeiling(processGroupId, dependencies, errors);
  }
  return handleWorkloadClose(trigger.outcome, processGroupId, dependencies, errors);
}

export async function runGateSupervisor(
  request: GateSupervisorRequest,
  dependencies: GateSupervisorDependencies,
): Promise<GateSupervisorResult> {
  const errors: string[] = [];
  let terminal: GateSupervisorResult["terminal"] = "failed";
  let workload: WorkloadOutcome = { status: null, signal: null, error: "workload did not start" };
  let processGroupId: number | undefined;
  let released = false;
  let releaseFailure: string | undefined;
  let survivors: readonly ProcessGroupMember[] = [];
  let workloadGroupAtClose: readonly ProcessGroupMember[] = [];
  let workloadClosedAt: number | undefined;
  let releaseCompletedAt: number | undefined;
  let groupCleanupCompleted = false;
  let cancelCeiling: (() => void) | undefined;

  try {
    const attachResult = await dependencies.attach();
    if (!attachResult.ok) throw new Error(`task ledger attach failed: ${attachResult.error}`);
    const workloadProcess = dependencies.spawnWorkload(request.workload);
    processGroupId = workloadProcess.pid;
    if (processGroupId === undefined) errors.push("workload spawn returned no process id");

    const triggers: Promise<GateTrigger>[] = [
      workloadProcess.outcome.then((outcome) => ({ kind: "workloadClosed", outcome })),
      dependencies.hookExited.then(() => ({ kind: "hookExited" })),
    ];
    if (request.workloadHangCeilingMilliseconds !== undefined) {
      let cancelled = false;
      const ceilingTrigger = new Promise<GateTrigger>((resolveCeiling) => {
        const arm = (): void => {
          if (cancelled) return;
          const cancelTimer = dependencies.scheduleTimer(
            request.workloadHangCeilingMilliseconds!,
            () => resolveCeiling({ kind: "ceiling" }),
          );
          cancelCeiling = () => { cancelled = true; cancelTimer(); };
        };
        cancelCeiling = () => { cancelled = true; };
        if (dependencies.commandStarted === undefined) arm();
        else void dependencies.commandStarted.then(arm);
      });
      triggers.push(ceilingTrigger);
    }

    const trigger = await Promise.race(triggers);
    cancelCeiling?.();
    const resolution = await resolveTrigger(trigger, processGroupId, dependencies, errors);
    terminal = resolution.terminal;
    workload = resolution.workload;
    survivors = resolution.survivors;
    workloadGroupAtClose = resolution.workloadGroupAtClose;
    workloadClosedAt = resolution.workloadClosedAt;
    groupCleanupCompleted = resolution.groupCleanupCompleted;
  } catch (error) {
    errors.push(`supervisor: ${errorMessage(error)}`);
    terminal = "failed";
    workload = { status: null, signal: null, error: errorMessage(error) };
  } finally {
    cancelCeiling?.();
    if (!groupCleanupCompleted && processGroupId !== undefined) {
      try {
        const cleanup = await terminateProcessGroup(processGroupId, dependencies, errors);
        survivors = cleanup.survivors;
        groupCleanupCompleted = true;
      } catch (error) {
        errors.push(`workload cleanup: ${errorMessage(error)}`);
        signalProcessGroup(processGroupId, "SIGKILL", dependencies, errors);
        survivors = listProcessGroup(processGroupId, dependencies, errors);
      }
    }
    try {
      const releaseResult = await dependencies.release();
      released = releaseResult.ok;
      if (!releaseResult.ok) releaseFailure = releaseResult.error;
    } catch (error) {
      releaseFailure = errorMessage(error);
      errors.push(`ledger release: ${releaseFailure}`);
    }
    releaseCompletedAt = readMonotonicTime(dependencies, errors);
  }

  return {
    terminal,
    workload,
    released,
    ...(releaseFailure === undefined ? {} : { releaseFailure }),
    errors,
    survivors,
    workloadGroupAtClose,
    closeToReleaseMilliseconds: workloadClosedAt === undefined || releaseCompletedAt === undefined
      ? null
      : Math.max(0, releaseCompletedAt - workloadClosedAt),
  };
}

function productionProcessGroupMembers(processGroupId: number): readonly ProcessGroupMember[] {
  const result = spawnSync("/bin/ps", ["-axo", "pid=,ppid=,pgid=,etime=,pcpu=,command="], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) throw new Error(`ps exited ${String(result.status ?? result.signal)}`);
  const members: ProcessGroupMember[] = [];
  for (const outputLine of result.stdout.split("\n")) {
    const rowMatch = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/u.exec(outputLine);
    if (rowMatch === null || Number(rowMatch[3]) !== processGroupId) continue;
    members.push({
      pid: Number(rowMatch[1]),
      parentPid: Number(rowMatch[2]),
      elapsed: rowMatch[4]!,
      cpuPercent: rowMatch[5]!,
      command: rowMatch[6]!,
    });
  }
  return members;
}

function productionProcessTreeReport(processGroupId: number | undefined): void {
  if (processGroupId === undefined) {
    process.stderr.write("gate-supervisor: workload process tree unavailable because spawn returned no pid\n");
    return;
  }
  const members = productionProcessGroupMembers(processGroupId);
  const byPid = new Map(members.map((member) => [member.pid, member]));
  const childrenByPid = new Map<number, ProcessGroupMember[]>();
  for (const member of members) {
    if (!byPid.has(member.parentPid)) continue;
    const children = childrenByPid.get(member.parentPid) ?? [];
    children.push(member);
    childrenByPid.set(member.parentPid, children);
  }
  const lines: string[] = [];
  const printedPids = new Set<number>();
  const appendMember = (member: ProcessGroupMember, depth: number): void => {
    if (printedPids.has(member.pid)) return;
    printedPids.add(member.pid);
    lines.push(
      `${"  ".repeat(depth)}pid=${member.pid} elapsed=${member.elapsed} `
        + `cpu=${member.cpuPercent}% command=${member.command}`,
    );
    const children = (childrenByPid.get(member.pid) ?? []).sort((left, right) => left.pid - right.pid);
    for (const child of children) appendMember(child, depth + 1);
  };
  const roots = members.filter((member) => !byPid.has(member.parentPid)).sort((left, right) => left.pid - right.pid);
  for (const root of roots) appendMember(root, 0);
  for (const member of members) appendMember(member, 0);
  process.stderr.write(`gate-supervisor: workload process tree for process group ${processGroupId}\n`);
  process.stderr.write(lines.length === 0 ? "  no live processes found\n" : `${lines.join("\n")}\n`);
}

function markAppears(mark: string): Promise<void> {
  return new Promise<void>((appeared) => {
    const poll = setInterval(() => {
      if (!existsSync(mark)) return;
      clearInterval(poll);
      appeared();
    }, GATE_SUPERVISOR_POLL_INTERVAL_MILLISECONDS);
    poll.unref();
  });
}

export async function runProductionSupervisor(
  request: GateSupervisorRequest,
  admission: Pick<GateSupervisorDependencies, "attach" | "release">,
): Promise<GateSupervisorResult> {
  const environment = request.environment;
  const streamErrors: string[] = [];
  let stderrHasFailed = false;
  process.stdout.on("error", (error: Error) => {
    streamErrors.push(`stdout stream: ${errorMessage(error)}`);
  });
  process.stderr.on("error", (error: Error) => {
    stderrHasFailed = true;
    streamErrors.push(`stderr stream: ${errorMessage(error)}`);
  });
  const hookExited = new Promise<void>((resolveHookExited) => {
    let settled = false;
    const settle = (): void => {
      if (settled) return;
      settled = true;
      resolveHookExited();
    };
    process.stdin.on("data", () => {});
    process.stdin.once("end", settle);
    process.stdin.once("close", settle);
    if (process.stdin.readableEnded || process.stdin.destroyed) settle();
    process.stdin.resume();
    process.stdin.unref();
  });
  const result = await runGateSupervisor(request, {
    supervisorPid: process.pid,
    attach: admission.attach,
    spawnWorkload: (workload) => {
      const command = workload[0];
      if (command === undefined) throw new Error("workload command is empty");
      const launch = resolveCommandLaunch(command, workload.slice(1), process.platform, environment);
      const child = spawn(launch.command, launch.args, {
        cwd: request.cwd,
        detached: true,
        env: environment,
        shell: launch.shell,
        stdio: ["ignore", "inherit", "inherit"],
        windowsHide: true,
      });
      const outcome = new Promise<WorkloadOutcome>((resolveOutcome) => {
        let resolved = false;
        const resolveOnce = (result: WorkloadOutcome): void => {
          if (resolved) return;
          resolved = true;
          resolveOutcome(result);
        };
        child.once("error", (error) => resolveOnce({ status: null, signal: null, error: error.message }));
        child.once("close", (status, signal) => resolveOnce({ status, signal }));
      });
      return { pid: child.pid, outcome };
    },
    hookExited,
    ...(request.startMark === undefined ? {} : { commandStarted: markAppears(request.startMark) }),
    scheduleTimer: (delayMilliseconds, callback) => {
      const timer = setTimeout(callback, delayMilliseconds);
      return () => clearTimeout(timer);
    },
    processGroupIsAlive: (processGroupId) => {
      try {
        process.kill(-processGroupId, 0);
        return true;
      } catch (error) {
        const code = errorCode(error);
        if (code === "ESRCH") return false;
        if (code === "EPERM") return true;
        throw error;
      }
    },
    listProcessGroup: productionProcessGroupMembers,
    signalProcessGroup: (processGroupId, signal) => {
      try {
        process.kill(-processGroupId, signal);
        return true;
      } catch (error) {
        if (errorCode(error) === "ESRCH") return false;
        throw error;
      }
    },
    reportProcessTree: productionProcessTreeReport,
    writeStderr: (line) => { process.stderr.write(line); },
    stderrHasFailed: () => stderrHasFailed,
    release: admission.release,
    monotonicMilliseconds: () => performance.now(),
  });
  return { ...result, errors: [...result.errors, ...streamErrors] };
}
