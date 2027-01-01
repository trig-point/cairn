import type { SetupAgent } from "./setup-agent-types.ts";
import { createAgentCliResolver, systemPowerShell, withServiceCommandPolicy, serviceCommandPolicy, serviceCommandIdentity, WINDOWS_FILE_DESCRIPTOR_OPERATION, WINDOWS_FILE_DESCRIPTOR_LIMIT_MS, serviceCommandReading, runWindowsServiceTool, WINDOWS_AGENT_LOOKUP_TIMEOUT_MILLISECONDS, windowsAgentPowerShell, withWindowsAgentPath, type AgentCliResolution, type LoginShellOutput, type LoginShellStep, type ServiceCommandPolicy, type ToolRunner } from "@cairn/host-service";
import { captureLoggedToolProcess } from "./setup-tool-process.ts";
import { hasCode } from "./setup-tool-platform.ts";
import type { SetupToolContext } from "./setup-tool-spec.ts";
import { GATEWAY_IMAGE_DOWNLOAD_MILLISECONDS } from "./outside-command-limits.ts";
import { runOutsideCommand, withOutsideCommandStep, LOCAL_TOOL_HANG_CEILING_MS, withOutsideCommandStepFallback } from "./outside-command.ts";
import { createModelGatewayDockerAdapter, runDockerProgram, runDockerProgramWithInput } from "./model-gateway-install.ts";
import { configuredGatewayDockerEndpoint, readGatewayDockerRecord } from "./gateway-docker-endpoint.ts";
import { createMacToolRunner, type ToolRunner as MacToolRunner } from "./herdr-signing/mac-tools.ts";
import { BROWSER_OPEN_CEILING_MILLISECONDS, createDashboardBrowser, type BrowserStart } from "./dashboard-browser.ts";
import { SYSTEM_TOOL_CLOCK, type ToolClock } from "./herdr-signing/mac-tools.ts";

export function createSetupCommandRunner(context: SetupToolContext): ToolRunner {
  if (context.platform === "win32" && serviceCommandPolicy()?.environment === context.environment) return runWindowsServiceTool;
  return (program, argumentsList, signal?: AbortSignal, input?: string) => captureServiceCommand(
    signal === undefined ? context : { ...context, signal: AbortSignal.any([context.signal, signal]) }, program, argumentsList, undefined, input);
}

function fileDescriptorCommandOptions() {
  return serviceCommandIdentity()[0] === WINDOWS_FILE_DESCRIPTOR_OPERATION
    ? { limitMs: WINDOWS_FILE_DESCRIPTOR_LIMIT_MS, log: "failure" as const } : {};
}

async function captureServiceCommand(context: SetupToolContext, program: string, argumentsList: readonly string[], environment = { ...process.env, ...context.environment }, input?: string) {
  if (context.platform === "win32" && environment.PATH !== undefined) environment = withWindowsAgentPath(environment, environment.PATH);
  // macOS sudo validates the timestamp from the caller's terminal.
  const sudoTerminal = context.platform === "darwin" && program === "/usr/bin/sudo" ? { detached: false } : {};
  // Script runners hand over the bare name, which the logged runner would find through PATH.
  try { return await captureLoggedToolProcess({ ...context, platform: process.platform }, program === "powershell.exe" ? systemPowerShell() : program, argumentsList, environment,
    { ...(input === undefined ? { closeStdin: process.platform === "win32" } : { input }), ...sudoTerminal,
      identity: serviceCommandIdentity(), ...fileDescriptorCommandOptions(), reading: serviceCommandReading }); }
  catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
    return { exitCode: 127, stdout: "", stderr: "Tool not found" };
  }
}

// A fresh step scope and signal, so neither a cancel nor the step's time limit reaches the command.
export function uncancelledRunner(tool: SetupToolContext): ToolRunner {
  return (program, args) => {
    const signal = new AbortController().signal;
    return withOutsideCommandStep({ signal, milliseconds: LOCAL_TOOL_HANG_CEILING_MS, clock: SYSTEM_TOOL_CLOCK, now: Date.now },
      () => createSetupCommandRunner({ ...tool, signal })(program, args));
  };
}

function loggedLoginShell(context: SetupToolContext): LoginShellStep {
  return async (shell, args, run) => {
    let output: LoginShellOutput | undefined;
    let stopped = false;
    try {
      await runOutsideCommand(context, { tool: shell.split("/").at(-1)!, arguments: args, kind: "local" }, async (signal, record) => {
        output = await run(signal);
        stopped = signal.aborted;
        // Thrown so the log row carries the error's code.
        if (output.error !== undefined) throw stopped ? Object.assign(output.error, { code: "ABORT_ERR" }) : output.error;
        record({ exitCode: output.exitCode ?? 1, stderr: "" });
      });
    } catch (error) {
      // A lookup that failed by itself is an answer; a cancel or a log fault is not.
      if (stopped || output?.error === undefined) throw error;
    }
    return output!;
  };
}

export function createSetupCliResolver(context: SetupToolContext, agents?: readonly SetupAgent[], transport: "service" | "direct" = "service") {
  const runPowerShell: ServiceCommandPolicy["capture"] = async (_program, argumentsList, environment) => {
    try { return await captureLoggedToolProcess(context, windowsAgentPowerShell(context.environment), argumentsList,
      environment ?? context.environment, { stderr: "bytes" }); }
    catch (error) { if (!hasCode(error, "ENOENT")) throw error; return { exitCode: 127, stdout: "", stderr: "Tool not found" }; }
  };
  return (command: string, loginEnvironment = context.environment): Promise<AgentCliResolution> => {
    // An unchosen Gemini is not required, but an installed one stays usable.
    if (agents !== undefined && (command === "claude" || command === "codex") && !agents.includes(command)) {
      return Promise.resolve({ found: false, command, detail: "Not selected", deselected: true });
    }
    const windows = context.platform === "win32" && transport === "service" ? createSetupCommandRunner(context) : runPowerShell;
    const resolveCli = createAgentCliResolver(context.platform, { windows, loginShell: loggedLoginShell(context) }, loginEnvironment, "login", undefined, context.signal);
    return context.platform === "win32"
      ? withOutsideCommandStepFallback(WINDOWS_AGENT_LOOKUP_TIMEOUT_MILLISECONDS, () => resolveCli(command))
      : resolveCli(command);
  };
}

export function withLoggedServiceCommands<Value>(context: SetupToolContext, work: () => Promise<Value>): Promise<Value> {
  return withServiceCommandPolicy({
    environment: context.environment,
    capture: (program, args, environment, input) => captureServiceCommand(context, program, args, environment, input),
    session: async (argumentsList, run) => (await runOutsideCommand(context, { tool: "powershell.exe", arguments: argumentsList, kind: "local", ...fileDescriptorCommandOptions() },
      async (signal, record) => {
        const value = await run(signal);
        const failure = value !== null && typeof value === "object" && "failure" in value ? value.failure as { message?: string } : undefined;
        const answer = value !== null && typeof value === "object" && "answer" in value ? value.answer as Record<string, unknown> : undefined;
        const reading = { exitCode: failure !== undefined ? 1 : typeof answer?.exitCode === "number" ? answer.exitCode : 0,
          stdout: typeof answer?.stdout === "string" ? answer.stdout : "", stderr: failure?.message ?? (typeof answer?.stderr === "string" ? answer.stderr : "") };
        record(failure === undefined ? serviceCommandReading(reading) : reading);
        return value;
      })).value,
  }, work);
}

/** WSL puts `--exec docker` before Docker's own command, a configured host `--host <url>`. */
function isImageDownload(args: readonly string[]): boolean {
  return (args[0] === "--exec" || args[0] === "--host" ? args[2] : args[0]) === "pull";
}

export function createLoggedDockerAdapter(context: SetupToolContext, runners = { run: runDockerProgram, withInput: runDockerProgramWithInput },
  endpoint?: () => string | undefined) {
  return createModelGatewayDockerAdapter(context.platform, async (program, args, mode, caller, _record, privateArguments) =>
    (await runOutsideCommand({ ...context, signal: caller === undefined ? context.signal : AbortSignal.any([context.signal, caller]) },
      // Container logs can carry secrets such as codex-lb's bootstrap token, so only their size is logged.
      { tool: program, arguments: args, kind: "local", privateArguments, ...(isImageDownload(args) ? { limitMs: GATEWAY_IMAGE_DOWNLOAD_MILLISECONDS } : {}), ...(!privateArguments?.positions.length && args.includes("logs") ? { stderr: "bytes" as const } : {}) },
      (signal, record) => runners.run(program, args, mode, signal, result => record({ exitCode: result.exitCode, stderr: result.stderr ?? "" })))).value,
    undefined, (program, args, input, caller, output, mode) => runners.withInput(program, args, input, caller === undefined ? context.signal : AbortSignal.any([context.signal, caller]), output, mode),
    (program, args, mode, cleanup = new AbortController().signal) => withOutsideCommandStep({ signal: cleanup, milliseconds: LOCAL_TOOL_HANG_CEILING_MS, clock: SYSTEM_TOOL_CLOCK, now: Date.now }, async () =>
      (await runOutsideCommand({ ...context, signal: cleanup }, { tool: program, arguments: args, kind: "local" },
        (signal, record) => runners.run(program, args, mode, signal, result => record({ exitCode: result.exitCode, stderr: result.stderr ?? "" })))).value),
    endpoint ?? (() => configuredGatewayDockerEndpoint(context.environment)),
    endpoint === undefined ? () => readGatewayDockerRecord(context.environment) : undefined);
}

export function createLoggedMacToolRunner(context: SetupToolContext): MacToolRunner {
  return async request => (await runOutsideCommand(context, { tool: request.program, arguments: request.arguments, kind: "local" },
    async (signal, record, clock) => {
      const result = await createMacToolRunner(clock)({ ...request, signal, outsideLimit: true, onResult: result => { record(result); request.onResult?.(result); } });
      record({ exitCode: result.code, stderr: result.stderr });
      return result;
    })).value;
}

export function createLoggedSetupBrowser(context: Omit<SetupToolContext, "signal" | "architecture">, isTerminal: boolean, dependencies: { start?: BrowserStart; clock?: ToolClock } = {}) {
  return createDashboardBrowser({ ...context, ...dependencies, isTerminal, openCommand: async (program, argumentsList, signal, launch) => {
    try {
      return (await runOutsideCommand({ ...context, signal }, { tool: program, arguments: argumentsList, kind: "local", limitMs: BROWSER_OPEN_CEILING_MILLISECONDS, clock: dependencies.clock },
        async (innerSignal, record) => launch(innerSignal, record))).value;
    } catch (error) {
      process.stderr.write(`${error instanceof Error ? error.message : "Cannot open browser."}\n`);
      return false;
    }
  } });
}
