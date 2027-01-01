import { SETUP_FINAL_AGENTS, setupCheckAgentNamePrefix } from "@cairn/contract";
import type { SetupAgent } from "./setup-agent-types.ts";
import { SetupInputError } from "./setup-input-error.ts";
import type { SetupCheckFault } from "./setup-check-fault.ts";
import type { ToolProcessResult } from "./setup-tool-process-types.ts";

export { SETUP_FINAL_AGENTS, SETUP_FINAL_CHECK_TIMEOUT_MS, SETUP_PROBE_DIRECTORY, SETUP_TOOL_REPORT_WAIT_MS } from "@cairn/contract";
export type SetupFinalAgent = SetupAgent | "gemini";
export type SetupPlaneProgress = { machine: string; kind: SetupFinalAgent; name: string; waiting?: { step: string; seconds: number } };
export const TOOL_REPORT_POLL_MILLISECONDS = 2_000;
/** The helper prints this line when it starts to wait for the machines' tool reports. */
export const SETUP_TOOLS_WAIT_LINE = JSON.stringify({ version: 1, waiting: "tools" });
/** What the check proved about Cairn's tools for one agent. */
export type SetupToolProof = "answered" | "answered-locally" | "not-registered" | "not-reported" | "none-reported-yet" | "disabled";
/** What the caller of a one-machine check says must be there. */
export type SetupCheckExpectation = Readonly<{ kinds?: readonly SetupFinalAgent[]; build?: string }>;
export function readExpectation(kinds: string | undefined, build: string | undefined): SetupCheckExpectation {
  const named = kinds?.split(",").map(kind => kind.trim());
  if (named !== undefined && named.some(kind => !(SETUP_FINAL_AGENTS as readonly string[]).includes(kind))) throw new SetupInputError(`Expected kinds are ${SETUP_FINAL_AGENTS.join(", ")}.`);
  if (build !== undefined && !/^[a-f0-9]{40}$/u.test(build)) throw new SetupInputError("A build is a full commit.");
  return { ...(named === undefined ? {} : { kinds: named as SetupFinalAgent[] }), ...(build === undefined ? {} : { build }) };
}

export interface SetupPlaneReport {
  version: 1;
  ok: boolean;
  machines: { nodeId: string; kinds: SetupFinalAgent[] }[];
  results: { machine: string; kind: SetupFinalAgent; ok: boolean; stage: string; cleanup: string; evidence: readonly unknown[]; reason?: string; cleanupReason?: string; name?: string; tools?: SetupToolProof }[];
  failure?: { machine: string; kind: SetupFinalAgent | "unknown"; stage: string; reason: string; name?: string; fault?: SetupCheckFault; code?: string };
  notices?: readonly string[];
}
/** The two names the plane check needs: this machine and the host. */
export type SetupCheckMachines = Readonly<{ nodeId: string; destination: Readonly<{ hostNodeId: string }> }>;
export interface SetupFinalRuntime {
  plane(signal: AbortSignal, only?: string, expect?: SetupCheckExpectation, onToolsWait?: () => void,
    onMachineWait?: (step: string, seconds: number) => void): Promise<SetupPlaneReport>;
  save(evidence: unknown, signal: AbortSignal): Promise<string>;
}

function isSetupFinalAgent(kind: unknown): kind is SetupFinalAgent {
  return typeof kind === "string" && (SETUP_FINAL_AGENTS as readonly string[]).includes(kind);
}

export function readProgress(raw: unknown): SetupPlaneProgress | undefined {
  if (raw === null || typeof raw !== "object") return undefined;
  const record = raw as { version?: unknown; progress?: SetupPlaneProgress };
  const progress = record.progress;
  return record.version === 1 && progress !== undefined && progress !== null && typeof progress.machine === "string" && progress.machine.trim()
    && isSetupFinalAgent(progress.kind) && typeof progress.name === "string" && progress.name.startsWith(setupCheckAgentNamePrefix) ? progress : undefined;
}

export function readInterruptedSetupPlaneOutput(output: ToolProcessResult, expected: readonly string[]): SetupPlaneReport {
  let latestProgress: SetupPlaneProgress | undefined;
  let latestFailure: SetupPlaneReport | undefined;
  let parseFailure: unknown;
  for (const line of output.stdout.split(/\r?\n/u).reverse()) {
    if (!line.trim()) continue;
    try {
      const raw: unknown = JSON.parse(line);
      const progress = readProgress(raw);
      if (progress !== undefined) { latestProgress ??= progress; continue; }
      const report = parseSetupPlaneReport(raw, expected);
      if (!report.ok) latestFailure ??= report;
    } catch (error) { parseFailure ??= error; }
  }
  if (output.outputLimitExceeded) {
    const cleanup = output.stdinCancelSent ? "Cleanup unconfirmed after output limit" : "Cleanup not attempted after output limit";
    return { version: 1, ok: false, machines: [], results: [], failure: {
      machine: latestProgress?.machine ?? "unknown", kind: latestProgress?.kind ?? "unknown", stage: "start", fault: "uncertain", code: "output-limit", ...(latestProgress === undefined ? {} : { name: latestProgress.name }),
      reason: latestProgress === undefined ? `${cleanup}: agent identity and cleanup unconfirmed.` : `${cleanup}: Agent ${latestProgress.name} may still be running.`,
    } };
  }
  if (latestFailure !== undefined) return latestFailure;
  if (latestProgress !== undefined) return { version: 1, ok: false, machines: [], results: [], failure: {
    machine: latestProgress.machine, kind: latestProgress.kind, stage: "start", fault: "uncertain", code: "interrupted", name: latestProgress.name, reason: `Agent ${latestProgress.name} may still be running: cleanup unconfirmed.`,
  } };
  throw new AggregateError(parseFailure === undefined ? [] : [parseFailure], "Cannot read interrupted final check output.");
}

export function readSetupPlaneOutput(stdout: string, expected: readonly string[]): SetupPlaneReport {
  let failure: unknown;
  for (const line of stdout.split(/\r?\n/u).reverse()) {
    if (!line.trim()) continue;
    try {
      const raw: unknown = JSON.parse(line);
      const progress = readProgress(raw);
      if (progress !== undefined) {
        return { version: 1, ok: false, machines: [], results: [], failure: { machine: progress.machine, kind: progress.kind,
          stage: "start", fault: "uncertain", code: "interrupted", name: progress.name, reason: `Agent ${progress.name} may still be running: cleanup unconfirmed.` } };
      }
      const report = parseSetupPlaneReport(raw, expected);
      if (failure !== undefined && report.ok) throw new Error("Incomplete final check output.");
      return report;
    } catch (error) { failure ??= error; }
  }
  throw new Error("Cannot read final check output.", { cause: failure });
}

export function parseSetupPlaneReport(raw: unknown, expected: readonly string[]): SetupPlaneReport {
  if (raw === null || typeof raw !== "object") throw new Error("Invalid final check output.");
  const report = raw as SetupPlaneReport;
  if (report.version !== 1 || typeof report.ok !== "boolean" || !Array.isArray(report.machines) || !Array.isArray(report.results)) throw new Error("Invalid final check output.");
  if (report.notices !== undefined && (!Array.isArray(report.notices) || report.notices.length === 0
    || report.notices.some(line => typeof line !== "string" || !line.trim()))) throw new Error("Invalid final check output.");
  if (!report.ok) {
    const failure = report.failure;
    if (failure === undefined || typeof failure.machine !== "string" || !failure.machine.trim() || (!isSetupFinalAgent(failure.kind) && failure.kind !== "unknown")
      || !["start", "brief", "prompt", "reply", "kill", "gone"].includes(failure.stage) || typeof failure.reason !== "string" || !failure.reason.trim()) throw new Error("Missing final check failure.");
    return report;
  }
  if (report.failure !== undefined) throw new Error("Contradictory final check output.");
  const required: string[] = [];
  const nodes: string[] = [];
  for (const machine of report.machines) {
    if (typeof machine?.nodeId !== "string" || !machine.nodeId.trim() || !Array.isArray(machine.kinds) || machine.kinds.length === 0
      || machine.kinds.some(kind => !isSetupFinalAgent(kind)) || new Set(machine.kinds).size !== machine.kinds.length) throw new Error("Invalid final check inventory.");
    nodes.push(machine.nodeId);
    for (const kind of machine.kinds) required.push(JSON.stringify([machine.nodeId, kind]));
  }
  if (nodes.length === 0 || new Set(nodes).size !== nodes.length || expected.some(node => !nodes.includes(node))) throw new Error("Incomplete final check inventory.");
  const actual = report.results.map(result => {
    if (result?.ok !== true || result.stage !== "gone" || result.cleanup !== "gone" || !Array.isArray(result.evidence) || result.evidence.length === 0) throw new Error("Unproven final check result.");
    return JSON.stringify([result.machine, result.kind]);
  });
  if (actual.length !== required.length || new Set(actual).size !== actual.length || required.some(key => !actual.includes(key))) throw new Error("Incomplete final check coverage.");
  return report;
}
