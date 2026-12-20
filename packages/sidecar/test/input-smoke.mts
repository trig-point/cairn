#!/usr/bin/env node

import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import {
  LeaseRegistry,
  type LeaseKey,
} from "../src/lease/index.ts";
import {
  SessionInputHandler,
  type DaemonInputPort,
  type PaneObserver,
  type SessionLocator,
} from "../src/input/index.ts";

interface HerdrResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly spawnError: string | undefined;
}

const SMOKE_PROCESS_WAIT_TIMEOUT_MS = 10_000;
const SMOKE_PROCESS_POLL_INTERVAL_MS = 250;
const SMOKE_LEASE_TTL_MS = 60_000;
const SMOKE_DELIVERY_TIMEOUT_MS = 30_000;
const SMOKE_DELIVERY_POLL_INTERVAL_MS = 250;
const SMOKE_OBSERVATION_LINES = 40;
const SMOKE_AGENT_RESPONSE_TIMEOUT_MS = 30_000;

function formatCommand(argumentsList: readonly string[]): string {
  return ["herdr", ...argumentsList]
    .map((argumentValue) => `'${argumentValue.replaceAll("'", "'\\''")}'`)
    .join(" ");
}

function runHerdr(argumentsList: readonly string[]): Promise<HerdrResult> {
  return new Promise<HerdrResult>((resolve) => {
    const childProcess = spawn("herdr", [...argumentsList], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let standardOutput = "";
    let standardError = "";
    let settled = false;
    childProcess.stdout.setEncoding("utf8");
    childProcess.stderr.setEncoding("utf8");
    childProcess.stdout.on("data", (chunk: string) => {
      standardOutput += chunk;
    });
    childProcess.stderr.on("data", (chunk: string) => {
      standardError += chunk;
    });
    childProcess.once("error", (error: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve({
        stdout: standardOutput,
        stderr: standardError,
        exitCode: null,
        signal: null,
        spawnError: error.message,
      });
    });
    childProcess.once("close", (exitCode, signal) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve({
        stdout: standardOutput,
        stderr: standardError,
        exitCode,
        signal,
        spawnError: undefined,
      });
    });
  });
}

function writeOutput(output: string): void {
  if (output.length === 0) {
    process.stdout.write("(no output)\n");
    return;
  }
  process.stdout.write(output);
  if (!output.endsWith("\n")) {
    process.stdout.write("\n");
  }
}

function printCommandResult(result: HerdrResult): void {
  writeOutput(result.stdout);
  if (result.stderr.length > 0) {
    process.stdout.write(result.stderr);
    if (!result.stderr.endsWith("\n")) {
      process.stdout.write("\n");
    }
  }
  if (result.spawnError !== undefined) {
    console.log(`spawn error: ${result.spawnError}`);
  } else {
    console.log(`exit code: ${String(result.exitCode)}${result.signal === null ? "" : ` signal: ${result.signal}`}`);
  }
}

async function recordCommand(
  stepName: string,
  argumentsList: readonly string[],
  displayCommand = formatCommand(argumentsList),
): Promise<HerdrResult> {
  console.log(stepName);
  const shellCommand = displayCommand.startsWith("$ ") ? displayCommand.slice(2) : displayCommand;
  console.log(`$ ${shellCommand}`);
  const result = await runHerdr(argumentsList);
  printCommandResult(result);
  return result;
}

function requireSuccess(result: HerdrResult, commandDescription: string): string {
  if (result.spawnError !== undefined) {
    throw new Error(`${commandDescription} could not start: ${result.spawnError}`);
  }
  if (result.signal !== null) {
    throw new Error(`${commandDescription} terminated by signal ${result.signal}`);
  }
  if (result.exitCode !== 0) {
    throw new Error(`${commandDescription} exited with code ${String(result.exitCode)}`);
  }
  return result.stdout;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function findPaneId(value: unknown): string | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const directPaneId = value.pane_id ?? value.paneId;
  if (typeof directPaneId === "string" && directPaneId.length > 0) {
    return directPaneId;
  }
  for (const nestedValue of Object.values(value)) {
    const nestedPaneId = findPaneId(nestedValue);
    if (nestedPaneId !== undefined) {
      return nestedPaneId;
    }
  }
  return undefined;
}

function extractPaneId(output: string): string {
  try {
    const parsedOutput: unknown = JSON.parse(output) as unknown;
    const paneId = findPaneId(parsedOutput);
    if (paneId !== undefined) {
      return paneId;
    }
  } catch (error: unknown) {
    void error;
  }
  const paneIdMatch = output.match(/"(?:pane_id|paneId)"\s*:\s*"([^"]+)"/u);
  if (paneIdMatch?.[1] !== undefined) {
    return paneIdMatch[1];
  }
  throw new Error(`herdr pane split returned no pane id: ${output.trim()}`);
}

function commandFailure(result: HerdrResult): string {
  if (result.spawnError !== undefined) {
    return `could not start: ${result.spawnError}`;
  }
  if (result.signal !== null) {
    return `terminated by signal ${result.signal}`;
  }
  return `exited with code ${String(result.exitCode)}`;
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

async function runChecked(
  argumentsList: readonly string[],
  commandDescription: string,
): Promise<string> {
  const result = await runHerdr(argumentsList);
  return requireSuccess(result, commandDescription);
}

function delayFor(delayMs: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, delayMs);
  });
}

async function waitForForegroundProcess(
  paneId: string,
  processName: string,
): Promise<void> {
  const deadline = Date.now() + SMOKE_PROCESS_WAIT_TIMEOUT_MS;
  while (Date.now() <= deadline) {
    const result = await runHerdr(["pane", "process-info", "--pane", paneId]);
    if (
      result.spawnError === undefined &&
      result.signal === null &&
      result.exitCode === 0 &&
      result.stdout.includes(`"name":"${processName}"`)
    ) {
      return;
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs > 0) {
      await delayFor(Math.min(SMOKE_PROCESS_POLL_INTERVAL_MS, remainingMs));
    }
  }
  throw new Error(`pane ${paneId} did not enter foreground process ${processName}`);
}

function hasStandalonePong(output: string): boolean {
  return /(?:^|\n)\s*(?:[•*·-]\s*)?pong\s*(?:\n|$)/u.test(output);
}

async function waitForAgentPong(target: string): Promise<HerdrResult> {
  const argumentsList = ["agent", "read", target, "--source", "recent-unwrapped", "--lines", "40"];
  const deadline = Date.now() + SMOKE_AGENT_RESPONSE_TIMEOUT_MS;
  let latestResult = await runHerdr(argumentsList);
  while (true) {
    if (
      latestResult.spawnError !== undefined ||
      latestResult.signal !== null ||
      latestResult.exitCode !== 0 ||
      hasStandalonePong(latestResult.stdout)
    ) {
      return latestResult;
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      return latestResult;
    }
    await delayFor(Math.min(SMOKE_PROCESS_POLL_INTERVAL_MS, remainingMs));
    latestResult = await runHerdr(argumentsList);
  }
}

class HerdrInputPort implements DaemonInputPort {
  public async sendText(nodeId: string, paneId: string, text: string): Promise<void> {
    void nodeId;
    await runChecked(
      ["pane", "send-text", paneId, text],
      `herdr pane send-text ${paneId}`,
    );
  }

  public async sendKeys(nodeId: string, paneId: string, keys: readonly string[]): Promise<void> {
    void nodeId;
    await runChecked(
      ["pane", "send-keys", paneId, ...keys],
      `herdr pane send-keys ${paneId}`,
    );
  }

  public async submitPrompt(nodeId: string, paneId: string, prompt: string): Promise<void> {
    void nodeId;
    await runChecked(
      ["agent", "prompt", paneId, prompt],
      `herdr agent prompt ${paneId}`,
    );
  }
}

class HerdrPaneObserver implements PaneObserver {
  public async readRecent(nodeId: string, paneId: string, lines: number): Promise<string> {
    void nodeId;
    return await runChecked(
      ["pane", "read", paneId, "--source", "recent-unwrapped", "--lines", String(lines)],
      `herdr pane read ${paneId}`,
    );
  }
}

class FixedSessionLocator implements SessionLocator {
  private readonly paneBySession: Map<string, string>;

  public constructor(paneBySession: Map<string, string>) {
    this.paneBySession = paneBySession;
  }

  public locate(nodeId: string, sessionId: string): { paneId: string } | undefined {
    const paneId = this.paneBySession.get(JSON.stringify([nodeId, sessionId]));
    return paneId === undefined ? undefined : { paneId };
  }
}

function sessionKey(key: LeaseKey): string {
  return JSON.stringify([key.nodeId, key.sessionId]);
}

async function cleanupSmoke(
  leases: LeaseRegistry | undefined,
  smokeLeaseKey: LeaseKey,
  promptLeaseKey: LeaseKey,
  smokeOwnerId: string,
  smokeLeaseEpoch: number | undefined,
  promptLeaseEpoch: number | undefined,
  firstScratchPaneId: string | undefined,
  secondScratchPaneId: string | undefined,
): Promise<Error | undefined> {
  let cleanupFailure: Error | undefined;
  try {
    if (leases !== undefined && promptLeaseEpoch !== undefined) {
      leases.release(promptLeaseKey, smokeOwnerId, promptLeaseEpoch, "smoke-prompt-release");
    }
    if (leases !== undefined && smokeLeaseEpoch !== undefined) {
      leases.release(smokeLeaseKey, smokeOwnerId, smokeLeaseEpoch, "smoke-release");
    }
  } catch (error: unknown) {
    cleanupFailure = asError(error);
  }
  const paneIdsToClose = [firstScratchPaneId, secondScratchPaneId].filter(
    (paneId): paneId is string => paneId !== undefined,
  );
  for (const paneId of paneIdsToClose) {
    try {
      const closeResult = await recordCommand(
        "STEP 5: close scratch pane",
        ["pane", "close", paneId],
        `$ herdr pane close ${paneId}`,
      );
      requireSuccess(closeResult, `close scratch pane ${paneId}`);
    } catch (error: unknown) {
      cleanupFailure ??= asError(error);
    }
  }
  try {
    const listResult = await recordCommand(
      "STEP 5: confirm scratch panes are gone",
      ["pane", "list", "--workspace", "wM4"],
      "$ herdr pane list --workspace wM4",
    );
    requireSuccess(listResult, "workspace pane list");
    for (const paneId of paneIdsToClose) {
      if (listResult.stdout.includes(paneId)) {
        cleanupFailure ??= new Error(`closed scratch pane remains in workspace list: ${paneId}`);
        break;
      }
    }
  } catch (error: unknown) {
    cleanupFailure ??= asError(error);
  }
  return cleanupFailure;
}

async function verifyInputMarker(paneId: string, marker: string): Promise<void> {
  const paneReadResult = await recordCommand(
    "STEP 2: verify the marker in the pane",
    ["pane", "read", paneId, "--lines", "20"],
    `$ herdr pane read ${paneId} --lines 20`,
  );
  requireSuccess(paneReadResult, "pane marker read");
  if (paneReadResult.stdout.includes(marker)) {
    return;
  }
  const paneRecentResult = await recordCommand(
    "STEP 2: read the unwrapped pane stream",
    ["pane", "read", paneId, "--source", "recent-unwrapped", "--lines", "20"],
    `$ herdr pane read ${paneId} --source recent-unwrapped --lines 20`,
  );
  requireSuccess(paneRecentResult, "unwrapped pane marker read");
  if (paneRecentResult.stdout.includes(marker)) {
    return;
  }
  const paneVisibleResult = await recordCommand(
    "STEP 2: read the visible pane stream",
    ["pane", "read", paneId, "--source", "visible", "--lines", "20"],
    `$ herdr pane read ${paneId} --source visible --lines 20`,
  );
  requireSuccess(paneVisibleResult, "visible pane marker read");
  if (!paneVisibleResult.stdout.includes(marker)) {
    throw new Error(`pane read did not contain marker ${marker}`);
  }
}

async function runOptionalPrompt(
  leases: LeaseRegistry,
  promptLeaseKey: LeaseKey,
  secondScratchPaneId: string,
  handler: SessionInputHandler,
  smokeOwnerId: string,
  recordPromptLeaseEpoch: (epoch: number) => void,
): Promise<number | undefined> {
  const agentStartResult = await recordCommand(
    "STEP 4: start the optional Codex seat",
    [
      "agent",
      "start",
      "smoke-1383",
      "--kind",
      "codex",
      "--pane",
      secondScratchPaneId,
      "--",
      "--sandbox",
      "read-only",
      "-a",
      "never",
    ],
    `herdr agent start smoke-1383 --kind codex --pane ${secondScratchPaneId} -- --sandbox read-only -a never`,
  );
  if (agentStartResult.exitCode !== 0 || agentStartResult.signal !== null || agentStartResult.spawnError !== undefined) {
    console.log(`Codex seat unavailable: ${commandFailure(agentStartResult)}`);
    console.log("The CLI output above is the recorded start result.");
    return undefined;
  }
  const agentReadyResult = await recordCommand(
    "STEP 4: wait for the Codex prompt surface",
    [
      "pane",
      "wait-output",
      secondScratchPaneId,
      "--match",
      "Ask Codex to do anything",
      "--source",
      "recent-unwrapped",
      "--lines",
      "40",
      "--timeout",
      "30000",
    ],
    `$ herdr pane wait-output ${secondScratchPaneId} --match 'Ask Codex to do anything' --source recent-unwrapped --lines 40 --timeout 30000`,
  );
  if (agentReadyResult.exitCode !== 0 || agentReadyResult.signal !== null || agentReadyResult.spawnError !== undefined) {
    console.log(`Codex seat unavailable after start: ${commandFailure(agentReadyResult)}`);
    console.log("The CLI output above is the recorded readiness result.");
    return undefined;
  }
  const promptClaimResult = leases.claim(promptLeaseKey, smokeOwnerId, "smoke-prompt-claim");
  if (promptClaimResult.type !== "lease.granted") {
    throw new Error(`prompt lease claim failed: ${JSON.stringify(promptClaimResult)}`);
  }
  recordPromptLeaseEpoch(promptClaimResult.epoch);
  const promptText = "reply with the single word pong";
  const promptResponse = await handler.handleClientMessage({
    type: "session.prompt",
    requestId: "smoke-prompt-request",
    nodeId: promptLeaseKey.nodeId,
    sessionId: promptLeaseKey.sessionId,
    epoch: promptClaimResult.epoch,
    prompt: promptText,
  }, smokeOwnerId);
  console.log("STEP 4: handler response");
  console.log(JSON.stringify(promptResponse));
  const agentReadResult = await waitForAgentPong("smoke-1383");
  console.log("STEP 4: verify the prompt and pong in the agent stream");
  console.log("$ herdr agent read smoke-1383 --source recent-unwrapped --lines 40");
  printCommandResult(agentReadResult);
  requireSuccess(agentReadResult, "Codex agent read");
  if (promptResponse.type !== "prompt.accepted") {
    throw new Error(`Codex prompt was not observed by the handler: ${JSON.stringify(promptResponse)}`);
  }
  if (!agentReadResult.stdout.includes(promptText) || !agentReadResult.stdout.includes("pong")) {
    throw new Error("Codex agent read did not show both the prompt and pong");
  }
  return promptClaimResult.epoch;
}

async function main(): Promise<void> {
  const smokeLeaseKey: LeaseKey = { nodeId: "local", sessionId: "smoke" };
  const promptLeaseKey: LeaseKey = { nodeId: "local", sessionId: "smoke-prompt" };
  const smokeOwnerId = "smoke-owner";
  let firstScratchPaneId: string | undefined;
  let secondScratchPaneId: string | undefined;
  let smokeLeaseEpoch: number | undefined;
  let promptLeaseEpoch: number | undefined;
  let leases: LeaseRegistry | undefined;
  let cleanupFailure: Error | undefined;
  try {
    const firstScratchPaneResult = await recordCommand(
      "STEP 1: create the first scratch pane",
      [
        "pane",
        "split",
        "--pane",
        "wM4:p2",
        "--direction",
        "down",
        "--cwd",
        process.cwd(),
        "--no-focus",
      ],
      "$ herdr pane split --pane wM4:p2 --direction down --cwd \"$PWD\" --no-focus",
    );
    firstScratchPaneId = extractPaneId(
      requireSuccess(firstScratchPaneResult, "first scratch pane split"),
    );
    const catTextResult = await recordCommand(
      "STEP 1: start cat",
      ["pane", "send-text", firstScratchPaneId, "cat"],
    );
    requireSuccess(catTextResult, "cat command input");
    const catEnterResult = await recordCommand(
      "STEP 1: submit cat",
      ["pane", "send-keys", firstScratchPaneId, "enter"],
    );
    requireSuccess(catEnterResult, "cat command submission");
    try {
      await waitForForegroundProcess(firstScratchPaneId, "cat");
      console.log("STEP 1: cat foreground process confirmed");
    } catch (error: unknown) {
      console.log(`STEP 1: cat readiness was not confirmed: ${asError(error).message}`);
    }

    const paneBySession = new Map([[sessionKey(smokeLeaseKey), firstScratchPaneId]]);
    const locator = new FixedSessionLocator(paneBySession);
    leases = new LeaseRegistry({ ttlMs: SMOKE_LEASE_TTL_MS });
    const handler = new SessionInputHandler({
      leases,
      locator,
      port: new HerdrInputPort(),
      observer: new HerdrPaneObserver(),
      deliveryTimeoutMs: SMOKE_DELIVERY_TIMEOUT_MS,
      pollIntervalMs: SMOKE_DELIVERY_POLL_INTERVAL_MS,
      observationLines: SMOKE_OBSERVATION_LINES,
    });
    const smokeClaimResult = leases.claim(smokeLeaseKey, smokeOwnerId, "smoke-claim");
    if (smokeClaimResult.type !== "lease.granted") {
      throw new Error(`smoke lease claim failed: ${JSON.stringify(smokeClaimResult)}`);
    }
    smokeLeaseEpoch = smokeClaimResult.epoch;
    const marker = `smoke-input-${randomUUID()}`;
    const inputResponse = await handler.handleClientMessage({
      type: "session.input",
      requestId: "smoke-input-request",
      nodeId: smokeLeaseKey.nodeId,
      sessionId: smokeLeaseKey.sessionId,
      epoch: smokeLeaseEpoch,
      data: marker,
    }, smokeOwnerId);
    console.log("STEP 2: handler response");
    console.log(JSON.stringify(inputResponse));
    await verifyInputMarker(firstScratchPaneId, marker);

    const staleResponse = await handler.handleClientMessage({
      type: "session.input",
      requestId: "smoke-stale-request",
      nodeId: smokeLeaseKey.nodeId,
      sessionId: smokeLeaseKey.sessionId,
      epoch: smokeLeaseEpoch + 1,
      data: "stale-input",
    }, smokeOwnerId);
    console.log("STEP 3: stale epoch refusal");
    console.log(JSON.stringify(staleResponse));

    const secondSplitResult = await recordCommand(
      "STEP 4: create the second scratch pane",
      [
        "pane",
        "split",
        "--pane",
        "wM4:p2",
        "--direction",
        "down",
        "--cwd",
        process.cwd(),
        "--no-focus",
      ],
      "$ herdr pane split --pane wM4:p2 --direction down --cwd \"$PWD\" --no-focus",
    );
    secondScratchPaneId = extractPaneId(
      requireSuccess(secondSplitResult, "second scratch pane split"),
    );
    paneBySession.set(sessionKey(promptLeaseKey), secondScratchPaneId);
    promptLeaseEpoch = await runOptionalPrompt(
      leases,
      promptLeaseKey,
      secondScratchPaneId,
      handler,
      smokeOwnerId,
      (epoch): void => {
        promptLeaseEpoch = epoch;
      },
    );
  } finally {
    cleanupFailure = await cleanupSmoke(
      leases,
      smokeLeaseKey,
      promptLeaseKey,
      smokeOwnerId,
      smokeLeaseEpoch,
      promptLeaseEpoch,
      firstScratchPaneId,
      secondScratchPaneId,
    );
  }
  if (cleanupFailure !== undefined) {
    throw cleanupFailure;
  }
}

try {
  await main();
} catch (error: unknown) {
  console.error(`input smoke failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
