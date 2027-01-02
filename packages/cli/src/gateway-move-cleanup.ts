import type { ModelBalancerId } from "@cairn/contract/config";
import { GatewayMoveStateMismatch } from "./gateway-move-state.ts";
import { PackProblem } from "./gateway-move-stream.ts";
import { admissionClock, type AdmissionClock } from "./admission-probe.ts";
import { LOCAL_TOOL_HANG_CEILING_MS } from "./outside-command-limits.ts";
import type { ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";

type RefusalDetails = Readonly<{ gateway?: ModelBalancerId; gateways?: readonly ModelBalancerId[]; container?: string; volume?: string;
  ports?: readonly number[]; neededBytes?: number; settings?: readonly string[] }>;
export type GatewayMoveRefusal = Readonly<{ code: string; message: string; details?: RefusalDetails }>;
export const refusal = (code: string, message: string, details?: RefusalDetails): GatewayMoveRefusal =>
  ({ code, message, ...(details === undefined ? {} : { details }) });

export class GatewayCheckBusy extends Error { readonly code = "GATEWAY_BUSY"; }
export class GatewayDockerUnreachable extends Error { readonly code = "GATEWAY_DOCKER"; }

/** What an entry function answers for a failed Docker call; a stop by the operator reads as a stop. */
export function failedStep(what: string, error: unknown, signal: AbortSignal | undefined): GatewayMoveRefusal {
  if (signal?.aborted) return refusal("stopped", `${what} was stopped.${error instanceof PackProblem ? ` ${error.message}` : ""}`);
  if (error instanceof GatewayDockerUnreachable) return refusal("docker-unreachable", error.message);
  if (error instanceof GatewayMoveStateMismatch) return refusal("saved-move", error.message);
  if (error instanceof GatewayCheckBusy) return refusal("check-busy", error.message);
  return refusal("docker-failed", `${what} failed: ${error instanceof Error ? error.message : String(error)}`);
}

/** A stop can arrive during the last cleaning, and the answer must not read as a finished step. */
export function noteStop(what: string, signal: AbortSignal | undefined, refusals: GatewayMoveRefusal[]): void {
  if (signal?.aborted && !refusals.some((entry) => entry.code === "stopped")) refusals.push(failedStep(what, undefined, signal));
}

/** Removes one throwaway thing, also after the operator stopped the run. What stays is named in a refusal. */
export async function removeThrowaway(adapter: ModelGatewayDockerAdapter, argumentsList: readonly string[], what: string, refusals: GatewayMoveRefusal[],
  clock: Pick<AdmissionClock, "schedule"> = admissionClock,
  // Big images and volumes go through here, so the default is the limit for a hung local tool.
  milliseconds = LOCAL_TOOL_HANG_CEILING_MS): Promise<void> {
  const once = () => removeOnce(adapter, argumentsList, clock, milliseconds);
  const problem = await once() && await once();
  if (problem) refusals.push(refusal("cleanup-failed", `Could not remove ${what}: ${problem}`));
}

/** Answers why the thing may still be there. A Docker that never answers would keep the caller's lock. */
async function removeOnce(adapter: ModelGatewayDockerAdapter, argumentsList: readonly string[], clock: Pick<AdmissionClock, "schedule">, milliseconds: number): Promise<string | undefined> {
  const limit = new AbortController();
  const cancel = clock.schedule(() => limit.abort(), milliseconds);
  try {
    const result = await (adapter.runCleanup ?? adapter.run)(argumentsList, "capture", limit.signal);
    if (result.exitCode === 0 || /\bNo such (?:container|volume|image)\b/iu.test(result.stderr ?? "")) return undefined;
    return `Docker exit code ${result.exitCode}.`;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  } finally { cancel(); }
}
