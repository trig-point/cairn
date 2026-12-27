import type { ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";

export type GatewayMoveRefusal = Readonly<{ code: string; message: string }>;
export const refusal = (code: string, message: string): GatewayMoveRefusal => ({ code, message });

/** What an entry function answers for a failed Docker call; a stop by the operator reads as a stop. */
export function failedStep(what: string, error: unknown, signal: AbortSignal | undefined): GatewayMoveRefusal {
  if (signal?.aborted) return refusal("stopped", `${what} was stopped.`);
  return refusal("docker-failed", `${what} failed: ${error instanceof Error ? error.message : String(error)}`);
}

/** A stop can arrive during the last cleaning, and the answer must not read as a finished step. */
export function noteStop(what: string, signal: AbortSignal | undefined, refusals: GatewayMoveRefusal[]): void {
  if (signal?.aborted && !refusals.some((entry) => entry.code === "stopped")) refusals.push(failedStep(what, undefined, signal));
}

/** Removes one throwaway thing, also after the operator stopped the run. What stays is named in a refusal. */
export async function removeThrowaway(adapter: ModelGatewayDockerAdapter, argumentsList: readonly string[], what: string, refusals: GatewayMoveRefusal[]): Promise<void> {
  try {
    const result = await (adapter.runCleanup ?? adapter.run)(argumentsList, "capture");
    if (result.exitCode !== 0 && !/\bNo such (?:container|volume|image)\b/iu.test(result.stderr ?? "")) refusals.push(refusal("cleanup-failed", `Could not remove ${what}: Docker exit code ${result.exitCode}.`));
  } catch (error) {
    refusals.push(refusal("cleanup-failed", `Could not remove ${what}: ${error instanceof Error ? error.message : String(error)}`));
  }
}
