#!/usr/bin/env node

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { AgentSpawnMessage } from "@cairn/contract";
import { SpawnHandler } from "../src/spawn/index.ts";
import type {
  CreatedPane,
  DaemonSpawnPort,
  MachineDirectory,
  PaneOccupancy,
  SpawnDirectoryResolver,
  StartedAgent,
  StartAgentOptions,
} from "../src/spawn/index.ts";

const TARGET_PANE_ID = "wM4:p2";
const MACHINE_NODE_ID = "local-daemon";
const WORKING_DIRECTORY = process.cwd();
const AGENT_NAME = "smoke-1384";
const AGENT_KIND = "codex";
const AGENT_ARGUMENTS = ["--sandbox", "read-only", "-a", "never"] as const;
const START_TIMEOUT_MS = 30_000;
const READINESS_TIMEOUT_MS = 30_000;
const DAEMON_CALL_TIMEOUT_MS = START_TIMEOUT_MS;
const PASS_THROUGH_DIRECTORY_RESOLVER: SpawnDirectoryResolver = {
  resolve: (_nodeId, path) => Promise.resolve({ absolutePath: path }),
};

type CommandResult = Readonly<{
  stdout: string;
  stderr: string;
}>;

class HerdrCommandError extends Error {
  public readonly code: string | undefined;
  public readonly candidatesLine: string | undefined;
  public readonly agentPresent: boolean | undefined;
  public readonly stdout: string;
  public readonly stderr: string;

  public constructor(
    message: string,
    details: Readonly<{
      code?: string | undefined;
      candidatesLine?: string | undefined;
      agentPresent?: boolean | undefined;
      stdout: string;
      stderr: string;
    }>,
  ) {
    super(message);
    this.name = "HerdrCommandError";
    this.code = details.code;
    this.candidatesLine = details.candidatesLine;
    this.agentPresent = details.agentPresent;
    this.stdout = details.stdout;
    this.stderr = details.stderr;
  }
}

class LocalMachineDirectory implements MachineDirectory {
  public isConnected(nodeId: string): boolean {
    return nodeId === MACHINE_NODE_ID;
  }
}

class HerdrSpawnPort implements DaemonSpawnPort {
  public async createPane(nodeId: string, workingDirectory: string): Promise<CreatedPane> {
    assert.equal(nodeId, MACHINE_NODE_ID);
    const result = await runHerdr([
      "pane",
      "split",
      TARGET_PANE_ID,
      "--direction",
      "down",
      "--cwd",
      workingDirectory,
      "--no-focus",
    ]);
    console.log(`daemon pane creation ${result.stdout.trim()}`);
    const parsedResult: unknown = JSON.parse(result.stdout);
    const paneId = readNestedString(parsedResult, ["result", "pane", "pane_id"]);
    if (paneId === undefined) {
      throw new Error(`pane split returned no pane id: ${result.stdout.trim()}`);
    }
    const terminalId = readNestedString(parsedResult, ["result", "pane", "terminal_id"]) ?? paneId;
    const workspaceId = readNestedString(parsedResult, ["result", "pane", "workspace_id"]) ?? paneId;
    return { paneId, terminalId, workspaceId, ownership: paneId };
  }

  public async isPaneReady(nodeId: string, pane: CreatedPane): Promise<Awaited<ReturnType<DaemonSpawnPort["isPaneReady"]>>> {
    assert.equal(nodeId, MACHINE_NODE_ID);
    const paneId = pane.paneId;
    let result: CommandResult;
    try {
      result = await runHerdr(["pane", "process-info", "--pane", paneId]);
    } catch (error: unknown) {
      if (error instanceof HerdrCommandError) {
        return { kind: "waiting" };
      }
      throw error;
    }
    const parsedResult: unknown = JSON.parse(result.stdout);
    const processInfo = readNestedRecord(parsedResult, ["result", "process_info"]);
    console.log(`daemon pane readiness ${result.stdout.trim()}`);
    if (!isAvailableShellProcessInfo(processInfo)) {
      return { kind: "waiting" };
    }
    return { kind: "ready" };
  }

  public async getPaneOccupancy(nodeId: string, pane: CreatedPane): Promise<PaneOccupancy> {
    assert.equal(nodeId, MACHINE_NODE_ID);
    const paneId = pane.paneId;
    let agentListResult: CommandResult;
    try {
      agentListResult = await runHerdr(["agent", "list"]);
    } catch (error: unknown) {
      return {
        status: "unknown",
        detail: `agent list failed: ${describeCommandError(error)}`,
      };
    }
    const parsedAgentList = asRecord(parseJson(agentListResult.stdout));
    const agentListResultRecord = asRecord(parsedAgentList?.result);
    const agents = agentListResultRecord?.agents;
    if (!Array.isArray(agents)) {
      return { status: "unknown", detail: "agent list returned no agent records" };
    }
    const hasMatchingAgent = agents.some((agentValue: unknown) => {
      const agentRecord = asRecord(agentValue);
      return readString(agentRecord, "pane_id") === paneId;
    });
    if (hasMatchingAgent) {
      return { status: "occupied", detail: `agent record exists for pane ${paneId}` };
    }

    let processInfoResult: CommandResult;
    try {
      processInfoResult = await runHerdr(["pane", "process-info", "--pane", paneId]);
    } catch (error: unknown) {
      return {
        status: "unknown",
        detail: `process-info failed: ${describeCommandError(error)}`,
      };
    }
    const parsedProcessInfo = asRecord(parseJson(processInfoResult.stdout));
    const processInfo = asRecord(asRecord(parsedProcessInfo?.result)?.process_info);
    if (processInfo === undefined) {
      return { status: "unknown", detail: "process-info returned no process record" };
    }
    if (isAvailableShellProcessInfo(processInfo)) {
      return { status: "empty" };
    }
    const foregroundProcesses = processInfo.foreground_processes;
    if (!Array.isArray(foregroundProcesses)) {
      return { status: "unknown", detail: "process-info returned no foreground process list" };
    }
    const hasNonShellProcess = foregroundProcesses.some((processValue: unknown) => {
      const processRecord = asRecord(processValue);
      return !isRecognizedShellName(readString(processRecord, "name"));
    });
    return hasNonShellProcess
      ? { status: "occupied", detail: `non-shell process exists in pane ${paneId}` }
      : { status: "unknown", detail: "foreground process list is not a sole shell" };
  }

  public async startAgent(
    nodeId: string,
    pane: CreatedPane,
    options: StartAgentOptions,
  ): Promise<StartedAgent> {
    assert.equal(nodeId, MACHINE_NODE_ID);
    let result: CommandResult;
    try {
      result = await runHerdr([
        "agent",
        "start",
        options.name,
        "--kind",
        options.kind,
        "--pane",
        pane.paneId,
        "--timeout",
        String(START_TIMEOUT_MS),
        "--",
        ...options.args,
      ]);
    } catch (error: unknown) {
      if (error instanceof HerdrCommandError) {
        console.log(`daemon agent start ${error.stdout.trim() || error.stderr.trim()}`);
      }
      throw error;
    }
    console.log(`daemon agent start ${result.stdout.trim()}`);
    const parsedResult: unknown = JSON.parse(result.stdout);
    const startedAgent = await parseStartedAgent(parsedResult, options, pane.paneId);
    return startedAgent;
  }

  public async closePane(nodeId: string, pane: CreatedPane): Promise<void> {
    assert.equal(nodeId, MACHINE_NODE_ID);
    await runHerdr(["pane", "close", pane.paneId]);
  }
}

function spawnMessage(): AgentSpawnMessage {
  return {
    type: "agent.spawn",
    requestId: "smoke-request-1384",
    nodeId: MACHINE_NODE_ID,
    name: AGENT_NAME,
    kind: AGENT_KIND,
    workingDirectory: WORKING_DIRECTORY,
    parentAgentId: null,
  };
}

function runHerdr(argumentsList: readonly string[]): Promise<CommandResult> {
  return new Promise<CommandResult>((resolve, reject) => {
    const childProcess = spawn("herdr", argumentsList, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let standardOutput = "";
    let standardError = "";
    childProcess.stdout.setEncoding("utf8");
    childProcess.stderr.setEncoding("utf8");
    childProcess.stdout.on("data", (chunk: string) => {
      standardOutput += chunk;
    });
    childProcess.stderr.on("data", (chunk: string) => {
      standardError += chunk;
    });
    childProcess.once("error", (error: Error) => reject(error));
    childProcess.once("close", (exitCode: number | null, signal: NodeJS.Signals | null) => {
      if (exitCode === 0 && signal === null) {
        resolve({ stdout: standardOutput, stderr: standardError });
        return;
      }
      const commandText = ["herdr", ...argumentsList].join(" ");
      const parsedError = asRecord(parseJson(standardOutput))
        ?? asRecord(parseJson(standardError));
      const daemonError = asRecord(parsedError?.error) ?? parsedError;
      const errorOutput = standardOutput.trim() || standardError.trim();
      const daemonMessage = readString(daemonError, "message")
        ?? (errorOutput || `signal ${signal ?? "unknown"}`);
      const candidatesLine = readString(daemonError, "candidatesLine")
        ?? readString(daemonError, "candidates_line")
        ?? readString(daemonError, "candidates");
      reject(new HerdrCommandError(
        `${commandText} failed with exit code ${String(exitCode)}: ${daemonMessage}`,
        {
          code: readString(daemonError, "code"),
          candidatesLine,
          agentPresent: readBoolean(daemonError, "agentPresent")
            ?? readBoolean(daemonError, "agent_present"),
          stdout: standardOutput,
          stderr: standardError,
        },
      ));
    });
  });
}

function readNestedString(value: unknown, pathSegments: readonly string[]): string | undefined {
  let currentValue: unknown = value;
  for (const pathSegment of pathSegments) {
    if (typeof currentValue !== "object" || currentValue === null || Array.isArray(currentValue)) {
      return undefined;
    }
    currentValue = (currentValue as Record<string, unknown>)[pathSegment];
  }
  return typeof currentValue === "string" && currentValue.length > 0 ? currentValue : undefined;
}

function readNestedRecord(
  value: unknown,
  pathSegments: readonly string[],
): Record<string, unknown> | undefined {
  let currentValue: unknown = value;
  for (const pathSegment of pathSegments) {
    if (typeof currentValue !== "object" || currentValue === null || Array.isArray(currentValue)) {
      return undefined;
    }
    currentValue = (currentValue as Record<string, unknown>)[pathSegment];
  }
  return asRecord(currentValue);
}

function isAvailableShellProcessInfo(processInfo: Record<string, unknown> | undefined): boolean {
  const shellPid = readNumber(processInfo, "shell_pid");
  const foregroundProcessGroupId = readNumber(processInfo, "foreground_process_group_id");
  const foregroundProcesses = processInfo?.foreground_processes;
  if (
    shellPid === undefined
    || foregroundProcessGroupId !== shellPid
    || !Array.isArray(foregroundProcesses)
    || foregroundProcesses.length !== 1
  ) {
    return false;
  }
  const foregroundProcess = asRecord(foregroundProcesses[0]);
  return readNumber(foregroundProcess, "pid") === shellPid
    && isRecognizedShellName(readString(foregroundProcess, "name"));
}

function readNumber(record: Record<string, unknown> | undefined, key: string): number | undefined {
  const value = record?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isRecognizedShellName(name: string | undefined): boolean {
  if (name === undefined) {
    return false;
  }
  const normalizedName = name
    .split(/[\\/]/u)
    .at(-1)
    ?.replace(/^-+/u, "")
    .replace(/\.exe$/iu, "")
    .toLowerCase();
  return normalizedName !== undefined && [
    "sh",
    "bash",
    "dash",
    "zsh",
    "fish",
    "ksh",
    "mksh",
    "csh",
    "tcsh",
    "elvish",
    "xonsh",
    "nu",
    "pwsh",
    "powershell",
    "cmd",
  ].includes(normalizedName);
}

async function parseStartedAgent(
  value: unknown,
  options: StartAgentOptions,
  expectedPaneId: string,
): Promise<StartedAgent> {
  const resultRecord = asRecord(value);
  const nestedResult = asRecord(resultRecord?.result);
  const agentRecord = asRecord(nestedResult?.agent) ?? nestedResult;
  const agentId = readString(agentRecord, "agent_id")
    ?? readString(agentRecord, "agentId")
    ?? readString(agentRecord, "terminal_id");
  const sessionId = readString(agentRecord, "session_id")
    ?? readString(agentRecord, "sessionId")
    ?? readNestedString(agentRecord, ["agent_session", "value"])
    ?? agentId;
  const paneId = readString(agentRecord, "pane_id") ?? expectedPaneId;
  if (agentId !== undefined && sessionId !== undefined && paneId !== undefined) {
    return {
      agentId,
      startedState: "working",
      sessionId,
      paneId,
      occurrenceId: "spawn-smoke-start",
    };
  }
  const listResult = await runHerdr(["agent", "list"]);
  const listedAgent = findListedAgent(listResult.stdout, options.name);
  if (listedAgent !== undefined) {
    return listedAgent;
  }
  throw new Error(`agent start returned no usable identity: ${JSON.stringify(value)}`);
}

function findListedAgent(output: string, agentName: string): StartedAgent | undefined {
  const parsedOutput = asRecord(parseJson(output));
  const resultRecord = asRecord(parsedOutput?.result);
  const agents = resultRecord?.agents;
  if (!isUnknownArray(agents)) {
    return undefined;
  }
  const matchingAgent = agents.find((agentValue: unknown) => {
    const agentRecord = asRecord(agentValue);
    return readString(agentRecord, "name") === agentName;
  });
  const agentRecord = asRecord(matchingAgent);
  const agentId = readString(agentRecord, "terminal_id");
  const sessionId = readNestedString(agentRecord, ["agent_session", "value"])
    ?? agentId;
  const paneId = readString(agentRecord, "pane_id");
  if (agentId === undefined || sessionId === undefined || paneId === undefined) {
    return undefined;
  }
  return {
    agentId,
    startedState: "working",
    sessionId,
    paneId,
    occurrenceId: "spawn-smoke-list",
  };
}

function parseJson(value: string): unknown {
  if (value.trim().length === 0) {
    return undefined;
  }
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

function describeCommandError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function readString(record: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function readBoolean(record: Record<string, unknown> | undefined, key: string): boolean | undefined {
  const value = record?.[key];
  return typeof value === "boolean" ? value : undefined;
}

const handler = new SpawnHandler({ accountRefusalFor: () => undefined,
  machines: new LocalMachineDirectory(),
  port: new HerdrSpawnPort(),
  directoryResolver: PASS_THROUGH_DIRECTORY_RESOLVER,
  allowedKinds: [AGENT_KIND],
  startTimeoutMs: START_TIMEOUT_MS,
  readinessTimeoutMs: READINESS_TIMEOUT_MS,
  daemonCallTimeoutMs: DAEMON_CALL_TIMEOUT_MS,
  agentArgs: AGENT_ARGUMENTS,
});
const message = spawnMessage();
let scratchPaneId: string | undefined;
try {
  console.log(`agent.spawn sent ${JSON.stringify(message)}`);
  const firstResponse = await handler.handleClientMessage(message);
  console.log(`agent.spawned response ${JSON.stringify(firstResponse)}`);
  if (firstResponse.type !== "agent.spawned") {
    throw new Error(`spawn smoke did not create an agent: ${JSON.stringify(firstResponse)}`);
  }
  scratchPaneId = firstResponse.paneId;

  const firstAgentGet = await runHerdr(["agent", "get", AGENT_NAME]);
  console.log(`herdr agent get ${AGENT_NAME}\n${firstAgentGet.stdout.trim()}`);
  const paneOutput = await runHerdr([
    "pane",
    "read",
    scratchPaneId,
    "--source",
    "recent-unwrapped",
    "--lines",
    "200",
    "--format",
    "text",
  ]);
  const trustPromptLines = paneOutput.stdout
    .split(/\r?\n/u)
    .filter((line) => /trust|folder/iu.test(line));
  console.log(
    `trust prompt ${trustPromptLines.length === 0 ? "not observed" : trustPromptLines.join(" ")}`,
  );

  const secondResponse = await handler.handleClientMessage(message);
  console.log(`second spawn failure response ${JSON.stringify(secondResponse)}`);
  if (secondResponse.type !== "error" || secondResponse.code !== "agent-name-taken") {
    throw new Error(`duplicate spawn smoke did not fail: ${JSON.stringify(secondResponse)}`);
  }
} finally {
  if (scratchPaneId !== undefined) {
    await runHerdr(["pane", "close", scratchPaneId]);
  }
}

const finalAgentList = await runHerdr(["agent", "list"]);
console.log(`herdr agent list after close\n${finalAgentList.stdout.trim()}`);
if (finalAgentList.stdout.includes(AGENT_NAME)) {
  throw new Error(`closed smoke agent remains in agent list: ${finalAgentList.stdout.trim()}`);
}
