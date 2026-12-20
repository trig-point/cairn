import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { fleetJoinResultSchema } from "@cairn/contract";
import type { JoinAdmissionResult, JoinAdmitter } from "./pending-joins.ts";
import type { FenceReadinessTimer } from "./fence-readiness.ts";
import type { JoinAdmissionPhase } from "@cairn/contract/fleet";

type AdmissionCommand = Readonly<{
  binary: string;
  args: readonly string[];
  environment: NodeJS.ProcessEnv;
  input: string;
  onPhase?: (phase: JoinAdmissionPhase) => void;
}>;
type AdmissionExecution = Readonly<{
  exitCode: number | null;
  stdout: string;
  timedOut?: boolean;
}>;
type AdmissionCommandRunner = (command: AdmissionCommand, ceilingMilliseconds: number) => Promise<AdmissionExecution>;
const admissionOutputSchema = fleetJoinResultSchema.pick({ status: true, refusal: true }).passthrough();

// Reserve two minutes for reload and proof, and two for Windows task and protected-file inspection.
const JOIN_ADMIT_RUN_BUDGET_MILLISECONDS = 120_000 + 120_000;
// Cooperative abort may leave one 60-second service command in flight; allow five seconds to start and exit.
const JOIN_ADMIT_KILL_CEILING_MILLISECONDS = JOIN_ADMIT_RUN_BUDGET_MILLISECONDS + 60_000 + 5_000;

export function createJoinAdmitter(
  reviewResearchHost: string | undefined,
  execute: AdmissionCommandRunner = executeAdmissionCommand,
): JoinAdmitter {
  return async (request, secret, onPhase, onCompletionRecorded): Promise<JoinAdmissionResult> => {
    if (reviewResearchHost === undefined) return { status: "failed", reason: "Host unavailable" };
    try {
      const result = await execute({
        binary: process.execPath,
        args: [fileURLToPath(new URL("../../../cli/dist/bin.js", import.meta.url)), "admit", "--stdin"],
        environment: { ...process.env },
        ...(onPhase === undefined ? {} : { onPhase }),
        input: JSON.stringify({
          nodeId: request.nodeId,
          reviewResearchHost,
          secret,
          role: request.role,
          crew: request.crew,
          runBudgetMilliseconds: JOIN_ADMIT_RUN_BUDGET_MILLISECONDS,
        }),
      }, JOIN_ADMIT_KILL_CEILING_MILLISECONDS);
      if (result.timedOut) return { status: "failed", reason: "Admission timed out" };
      const output = parseAdmissionOutput(result.stdout);
      if (result.exitCode !== 0) {
        if (output?.status === "failed" && output.completionRecorded === true) onCompletionRecorded?.();
        const refusal = output?.status === "failed" ? output.refusal : undefined;
        return { status: "failed", reason: "Admission failed", ...(refusal === undefined ? {} : { refusal }) };
      }
      return output?.status === "admitted" ? { status: "admitted" } : { status: "failed", reason: "Admission unconfirmed" };
    } catch {
      return { status: "failed", reason: "Admission unconfirmed" };
    }
  };
}

function parseAdmissionOutput(stdout: string) {
  try {
    const output = admissionOutputSchema.safeParse(JSON.parse(stdout));
    return output.success ? output.data : undefined;
  } catch {
    return undefined;
  }
}

function executeAdmissionCommand(command: AdmissionCommand, ceilingMilliseconds: number, timer: FenceReadinessTimer = (callback, milliseconds) => {
  const handle = setTimeout(callback, milliseconds);
  return () => clearTimeout(handle);
}): Promise<AdmissionExecution> {
  return new Promise((resolve) => {
    const child = spawn(command.binary, [...command.args], {
      env: command.environment,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let settled = false;
    const finish = (result: AdmissionExecution): void => {
      if (settled) return;
      settled = true;
      cancel();
      resolve(result);
    };
    const cancel = timer(() => {
      child.kill();
      finish({ exitCode: null, stdout: "", timedOut: true });
    }, ceilingMilliseconds);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      if (Buffer.byteLength(stdout) > 4_096) {
        child.kill();
        finish({ exitCode: null, stdout: "" });
      }
    });
    let diagnostic = "";
    child.stderr.on("data", (chunk: Buffer) => {
      diagnostic += chunk.toString("utf8");
      let newline: number;
      while ((newline = diagnostic.indexOf("\n")) >= 0) {
        const line = diagnostic.slice(0, newline).trim().replace(/^cairn: (.+) \(0s\)$/u, "$1");
        diagnostic = diagnostic.slice(newline + 1);
        const phase = line === "Checking host admission" ? "checking"
          : line === "Reloading host registry" ? "reloading" : line === "Confirming host admission" ? "proving" : undefined;
        if (phase !== undefined) command.onPhase?.(phase);
      }
      if (diagnostic.length > 4_096) diagnostic = "";
    });
    child.once("error", () => finish({ exitCode: null, stdout: "" }));
    child.once("close", (exitCode) => finish({ exitCode, stdout }));
    child.stdin.once("error", () => { child.kill(); finish({ exitCode: null, stdout: "" }); });
    child.stdin.end(command.input);
  });
}
