import type { ChildProcess } from "node:child_process";

export type FramePayloadReading =
  | Readonly<{ kind: "text"; text: string }>
  | Readonly<{ kind: "unreadable"; description: string }>;

export interface CleanupStep {
  readonly name: string;
  run(): Promise<void>;
}

export interface CleanupOutcome {
  readonly cleaned: readonly string[];
  readonly failures: readonly Readonly<{ name: string; message: string }>[];
}

export interface SendObservation {
  readonly kind: "prompt" | "input";
  readonly badge: string;
  readonly ackFrameText: string;
  readonly expectedAckType: string;
}

export interface SpawnReadinessIdentity {
  readonly agentId: string;
  readonly paneId: string;
  readonly name: string;
}

export interface SpawnAgentObservation {
  readonly terminalId: string;
  readonly paneId: string;
  readonly name: string | undefined;
  readonly status: string | undefined;
  readonly launchPending: boolean;
  readonly interactiveReady: boolean;
  readonly sessionId: string | undefined;
  readonly stateChangeSeq: number | undefined;
}

export interface InterruptHandlerOptions {
  cleanUp(): Promise<void>;
  report(line: string): void;
}

const ACKNOWLEDGEMENT_TYPES = ["input.accepted", "prompt.accepted"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function failureMessage(failure: unknown): string {
  if (failure instanceof Error) {
    return failure.message.length > 0 ? failure.message : failure.name;
  }
  return String(failure);
}

/**
 * Playwright delivers a frame as { payload }, and this protocol carries JSON text. A binary
 * payload or any other shape means something changed, so it is reported rather than stringified
 * into something that reads like a frame.
 */
export function readFramePayload(payload: unknown): FramePayloadReading {
  if (typeof payload === "string") {
    return { kind: "text", text: payload };
  }
  if (payload instanceof Uint8Array) {
    return { kind: "unreadable", description: binaryDescription(payload) };
  }
  if (isRecord(payload) && typeof payload.payload === "string") {
    return { kind: "text", text: payload.payload };
  }
  if (isRecord(payload) && payload.payload instanceof Uint8Array) {
    return { kind: "unreadable", description: binaryDescription(payload.payload) };
  }
  return { kind: "unreadable", description: `frame payload of type ${typeof payload}` };
}

function binaryDescription(payload: Uint8Array): string {
  return `binary frame of ${String(payload.byteLength)} bytes`;
}

/**
 * Applies in both directions: a confirmed badge with no acknowledgement, and an unconfirmed badge
 * carrying one, each disagree with what the sidecar said.
 */
export function sendObservationFinding(observation: SendObservation): string | null {
  const acknowledged = observation.ackFrameText.includes(observation.expectedAckType);
  if (observation.badge === "SEEN IN PANE" || observation.badge === "STARTED") {
    return acknowledged
      ? null
      : `the row rendered ${observation.badge} without a ${observation.expectedAckType} frame, the server sent ${observation.ackFrameText}`;
  }
  const carriesAcknowledgement = ACKNOWLEDGEMENT_TYPES.some(
    (acknowledgementType) => observation.ackFrameText.includes(acknowledgementType),
  );
  return carriesAcknowledgement
    ? `the row rendered ${observation.badge} while the server sent ${observation.ackFrameText}`
    : null;
}

export function parseSpawnAgentObservation(output: string): SpawnAgentObservation | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || !isRecord(parsed.result) || !isRecord(parsed.result.agent)) {
    return undefined;
  }
  const agentRecord = parsed.result.agent;
  if (typeof agentRecord.terminal_id !== "string" || typeof agentRecord.pane_id !== "string") {
    return undefined;
  }
  const agentSession = isRecord(agentRecord.agent_session) ? agentRecord.agent_session : undefined;
  return {
    terminalId: agentRecord.terminal_id,
    paneId: agentRecord.pane_id,
    name: typeof agentRecord.name === "string" ? agentRecord.name : undefined,
    status: typeof agentRecord.agent_status === "string" ? agentRecord.agent_status : undefined,
    launchPending: agentRecord.launch_pending === true,
    interactiveReady: agentRecord.interactive_ready === true,
    sessionId: agentSession !== undefined && typeof agentSession.value === "string"
      ? agentSession.value
      : undefined,
    stateChangeSeq: typeof agentRecord.state_change_seq === "number"
      && Number.isInteger(agentRecord.state_change_seq)
      && agentRecord.state_change_seq >= 0
      ? agentRecord.state_change_seq
      : undefined,
  };
}

export function spawnReadinessFinding(
  observation: SpawnAgentObservation | undefined,
  identity: SpawnReadinessIdentity,
  baselineStateChangeSeq: number,
): string | null {
  if (observation === undefined) {
    return "no agent.get observation was available for the spawned pane";
  }
  if (
    observation.terminalId !== identity.agentId
    || observation.paneId !== identity.paneId
    || observation.name !== identity.name
  ) {
    return `agent.get named terminal=${observation.terminalId} pane=${observation.paneId} name=${String(observation.name)}, expected terminal=${identity.agentId} pane=${identity.paneId} name=${identity.name}`;
  }
  if (observation.launchPending) {
    return `the spawned launch is still pending in pane ${identity.paneId}`;
  }
  if (!observation.interactiveReady) {
    return `the spawned launch is not interactive in pane ${identity.paneId}`;
  }
  if (observation.sessionId === undefined) {
    return `the spawned launch remained session-less after its first prompt in pane ${identity.paneId}`;
  }
  if (observation.stateChangeSeq === undefined) {
    return `the spawned launch reported session ${observation.sessionId} without state_change_seq evidence`;
  }
  if (observation.stateChangeSeq <= baselineStateChangeSeq) {
    return `the spawned launch reported session ${observation.sessionId} without a post-launch state change`;
  }
  return null;
}

export async function runCleanupSteps(steps: readonly CleanupStep[]): Promise<CleanupOutcome> {
  const cleaned: string[] = [];
  const failures: { name: string; message: string }[] = [];
  for (const step of steps) {
    try {
      await step.run();
      cleaned.push(step.name);
    } catch (failure: unknown) {
      failures.push({ name: step.name, message: failureMessage(failure) });
    }
  }
  return { cleaned, failures };
}

export async function stopChildProcess(
  childProcess: ChildProcess,
  terminationTimeoutMs: number,
): Promise<string> {
  if (childProcess.exitCode !== null) {
    return "already exited";
  }
  childProcess.kill("SIGTERM");
  if (await waitForExit(childProcess, terminationTimeoutMs)) {
    return "SIGTERM";
  }
  childProcess.kill("SIGKILL");
  await waitForExit(childProcess, terminationTimeoutMs);
  return "SIGKILL";
}

/**
 * A second signal while cleanup is still running must not start another cleanup; every caller
 * after the first awaits the active run.
 */
export function createInterruptHandler(
  options: InterruptHandlerOptions,
): (signalName: string) => Promise<void> {
  let cleanupRun: Promise<void> | undefined;
  return async (signalName: string): Promise<void> => {
    if (cleanupRun === undefined) {
      options.report(`INTERRUPTED by ${signalName}, cleaning up`);
      cleanupRun = options.cleanUp();
    }
    await cleanupRun;
    process.exitCode = 1;
  };
}

async function waitForExit(childProcess: ChildProcess, timeoutMs: number): Promise<boolean> {
  return await new Promise<boolean>((resolvePromise) => {
    const timer = setTimeout(() => {
      childProcess.off("exit", handleExit);
      resolvePromise(false);
    }, timeoutMs);
    function handleExit(): void {
      clearTimeout(timer);
      resolvePromise(true);
    }
    childProcess.once("exit", handleExit);
  });
}
