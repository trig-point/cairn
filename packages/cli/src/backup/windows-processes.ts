import { startPowerShellScript, systemPowerShell } from "@cairn/host-service";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { connect, createServer, type Socket } from "node:net";
import { join } from "node:path";
import {
  readRunJobAnswer,
  runJobName,
  runJobScriptInvocation,
  runLauncherInvocation,
  type LauncherPauses,
  type RunJobAnswer,
  type RunJobScript,
} from "@cairn/host-service";
import { GROUP_POLL_MILLISECONDS, RUN_DEADLINE_MILLISECONDS, TERMINATION_GRACE_MILLISECONDS } from "./deadline-controller.ts";
import type { Scheduler } from "./git.ts";
import { roleDirectoryOf, RUN_LOCK_FILE_NAME } from "./job-file.ts";
import type { ProcessWiring } from "./processes.ts";
import { tryTakeRunLock } from "./run-lock.ts";
import { recordTimedOut } from "./supervisor.ts";
import {
  isPipeMessage,
  STARTUP_CEILING_MILLISECONDS,
  type LauncherProcess,
  type PipeMessage,
  type ScriptProcess,
  type WindowsSupervisorPorts,
  type WorkerChannel,
} from "./windows-supervisor.ts";

/** The real ports plus the run's two names, which a smoke needs to reach the job and the pipe. */
export type WindowsRunPorts = WindowsSupervisorPorts & Readonly<{ jobName: string; pipePath: string }>;

/** Smoke seams: pauses in the launcher and a wrapper over the real ports. Production passes neither. */
export type WindowsRunOverrides = Readonly<{ launcherPauses?: LauncherPauses; wrapPorts?: (ports: WindowsRunPorts) => WindowsSupervisorPorts }>;

export type WindowsRunOptions = Readonly<{
  wiring: ProcessWiring;
  jobPath: string;
  now: () => Date;
  print: (line: string) => void;
  scheduleAfter: Scheduler;
  overrides?: WindowsRunOverrides | undefined;
}>;

/** The pipe the worker reports on: a fresh random name per run, passed on the command line, never on disk. */
export function runPipePath(randomHex: string): string {
  return `\\\\.\\pipe\\cairn-backup-${randomHex}`;
}

/**
 * The real ports behind `runWindowsSupervisor`: every script and the launcher are this process's own
 * children, started hidden, and each is killed through the `ChildProcess` that owns its handle, so no
 * process ID is ever looked up again.
 */
export function windowsSupervisorPorts(options: WindowsRunOptions): WindowsSupervisorPorts {
  const ports = realPorts(options);
  return options.overrides?.wrapPorts === undefined ? ports : options.overrides.wrapPorts(ports);
}

function realPorts(options: WindowsRunOptions): WindowsRunPorts {
  const startedAt = options.now();
  const jobName = runJobName(randomBytes(16).toString("hex"));
  const pipePath = runPipePath(randomBytes(16).toString("hex"));
  return {
    jobName,
    pipePath,
    takeRunLock: () => tryTakeRunLock(join(roleDirectoryOf(options.jobPath), RUN_LOCK_FILE_NAME)),
    startScript: (kind) => startRunJobScript(kind, jobName),
    openChannel: () => openWorkerChannel(pipePath),
    startLauncher: () => startLauncher(options, jobName, pipePath),
    recordTimedOut: (miss) => recordTimedOut(options, startedAt, miss),
    scheduleAfter: options.scheduleAfter,
    deadlineMilliseconds: RUN_DEADLINE_MILLISECONDS,
    graceMilliseconds: TERMINATION_GRACE_MILLISECONDS,
    startupCeilingMilliseconds: STARTUP_CEILING_MILLISECONDS,
    pollMilliseconds: GROUP_POLL_MILLISECONDS,
    print: options.print,
  };
}

// Both starts take this path, never the invocation's bare program name, which Windows would look up through PATH.
function resolvedPowerShell(step: string): Readonly<{ path: string }> | Readonly<{ failure: Readonly<{ step: string; message: string }> }> {
  try { return { path: systemPowerShell() }; }
  catch (error) { return { failure: { step, message: `could not start PowerShell: ${error instanceof Error ? error.message : String(error)}` } }; }
}

function startRunJobScript(kind: RunJobScript, jobName: string): ScriptProcess {
  const invocation = runJobScriptInvocation(kind, jobName, process.pid);
  if ("failure" in invocation) return { finished: Promise.resolve({ kind: "failed", failure: invocation.failure }), kill: () => undefined };
  const program = resolvedPowerShell(kind);
  if ("failure" in program) return { finished: Promise.resolve({ kind: "failed", failure: program.failure }), kill: () => undefined };
  const child = startPowerShellScript(invocation.script, (argumentList) => spawn(program.path, [...argumentList], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }));
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
  child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
  const finished = new Promise<RunJobAnswer>((settle) => {
    child.on("error", (error) => settle({ kind: "failed", failure: { step: kind, message: `could not start PowerShell: ${error.message}` } }));
    child.on("close", (code) =>
      settle(readRunJobAnswer(kind, { exitCode: code ?? 1, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") })),
    );
  });
  return { finished, kill: () => child.kill() };
}

function startLauncher(options: WindowsRunOptions, jobName: string, pipePath: string): LauncherProcess {
  const { wiring } = options;
  const invocation = runLauncherInvocation({
    jobName,
    nodeProgram: wiring.nodeProgram,
    nodeArguments: [...wiring.nodeArguments, wiring.cliEntry, "backup", "worker", "--job", options.jobPath, "--pipe", pipePath],
    ...(options.overrides?.launcherPauses === undefined ? {} : { pauses: options.overrides.launcherPauses }),
  });
  if ("failure" in invocation) {
    options.print(`run-job-failed ${invocation.failure.step} ${invocation.failure.message}`);
    return { exited: Promise.resolve(1), kill: () => undefined };
  }
  const program = resolvedPowerShell("launcher");
  if ("failure" in program) {
    options.print(`run-job-failed ${program.failure.step} ${program.failure.message}`);
    return { exited: Promise.resolve(1), kill: () => undefined };
  }
  const child = startPowerShellScript(invocation.script, (argumentList) => spawn(program.path, [...argumentList], { windowsHide: true, stdio: ["ignore", "inherit", "inherit"] }));
  const exited = new Promise<number | null>((settle) => {
    child.on("error", () => settle(1));
    child.on("exit", (code) => settle(code));
  });
  return { exited, kill: () => child.kill() };
}

/** Accepts the first connection only and stops listening; later connections are refused by the closed listener. */
export function openWorkerChannel(pipePath: string): Promise<WorkerChannel | Readonly<{ failure: string }>> {
  const listeners: Array<(message: PipeMessage) => void> = [];
  let accepted: Socket | undefined;
  let settleClosed: () => void = () => undefined;
  const closed = new Promise<void>((settle) => {
    settleClosed = settle;
  });
  const server = createServer((socket) => {
    if (accepted !== undefined) {
      socket.destroy();
      return;
    }
    accepted = socket;
    server.close();
    socket.on("close", () => settleClosed());
    socket.on("error", () => undefined);
    readLines(socket, (line) => {
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        return;
      }
      if (isPipeMessage(value)) for (const listener of listeners) listener(value);
    });
  });
  return new Promise((settle) => {
    server.once("error", (error) => settle({ failure: `listen ${pipePath}: ${error.message}` }));
    server.listen(pipePath, () =>
      settle({
        onMessage: (listener) => listeners.push(listener),
        closed,
        close: () => {
          server.close();
          if (accepted === undefined) settleClosed();
        },
      }),
    );
  });
}

function readLines(socket: Socket, onLine: (line: string) => void): void {
  let buffered = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    buffered += chunk;
    let newline = buffered.indexOf("\n");
    while (newline !== -1) {
      onLine(buffered.slice(0, newline));
      buffered = buffered.slice(newline + 1);
      newline = buffered.indexOf("\n");
    }
  });
}

export type SupervisorPipe = Readonly<{
  send(message: PipeMessage): void;
  /** Flushes what was sent and closes the connection. */
  end(): Promise<void>;
}>;

/** The worker's side of the run's pipe; a pipe that cannot be reached is a failure, never a silent run. */
export function connectToSupervisor(pipePath: string): Promise<SupervisorPipe | Readonly<{ failure: string }>> {
  return new Promise((settle) => {
    const socket = connect(pipePath);
    socket.once("error", (error) => settle({ failure: error.message }));
    socket.once("connect", () => {
      socket.removeAllListeners("error");
      socket.on("error", () => undefined);
      settle({
        send: (message) => {
          if (!socket.destroyed) socket.write(`${JSON.stringify(message)}\n`);
        },
        end: () =>
          new Promise<void>((done) => {
            if (socket.destroyed) {
              done();
              return;
            }
            socket.once("close", () => done());
            socket.end();
          }),
      });
    });
  });
}
