import { USAGE_LIMITS_WAIT_MS, USAGE_LIMITS_POLL_MS, type ProviderAccountsResult } from "@cairn/contract";
import { GOOGLE_LIMITS_OLD_MS, type MuseUsage } from "@cairn/contract/fleet";
import type { ReviewCapacityClock } from "./review-capacity.ts";

const request = { balancer: "gemini", op: "muse-usage", limits: true } as const;
const READ_AGAIN_MS = 60_000;
const reading = { status: "unavailable", reason: "reading", limitsReading: true } as const;
const failed = { status: "unavailable", reason: "failed" } as const;

export function createMuseUsage(gateway: () => string | undefined,
  dispatch: (nodeId: string, data: typeof request, budgetMs: number) => Promise<ProviderAccountsResult>,
  onDiagnostic: (message: string) => void,
  clock: ReviewCapacityClock = () => ({ wallMs: Date.now(), monotonicMs: performance.now() })) {
  type Result = Extract<ProviderAccountsResult, { status: "muse-usage" }>["muse"];
  type Read = { nodeId: string; started: number; result?: Result };
  let current: Read | undefined;
  async function read(job: Read) {
    try {
      const answer = await dispatch(job.nodeId, request, USAGE_LIMITS_WAIT_MS - 2 * USAGE_LIMITS_POLL_MS);
      if (answer.status === "muse-usage") job.result = answer.muse;
      else if (answer.status === "unavailable") {
        if (answer.reason === "moving" || answer.reason === "container-stopped") job.result = { status: "unavailable", reason: answer.reason };
        else if (answer.reason === "not-in-gateway") job.result = { status: "not-installed" };
        else onDiagnostic(`muse usage: gateway unavailable (${answer.reason})`);
      } else onDiagnostic(`muse usage: unexpected reply (${answer.status})`);
    } catch (error) {
      onDiagnostic(`muse usage: read failed (${error instanceof Error ? error.name : "unknown"})`);
    } finally {
      job.result ??= failed;
    }
  }
  return (): MuseUsage => {
    const nodeId = gateway();
    if (nodeId === undefined) {
      current = undefined;
      return { status: "not-installed" };
    }
    const { wallMs, monotonicMs } = clock();
    const retryMs = current?.result?.status === "unavailable" && current.result.reason === "reading" ? USAGE_LIMITS_POLL_MS : READ_AGAIN_MS;
    if (current?.nodeId !== nodeId || (current.result !== undefined && monotonicMs - current.started >= retryMs)) {
      current = { nodeId, started: monotonicMs };
      void read(current);
    }
    const result = current.result;
    if (result === undefined) return reading;
    if (result.status === "unavailable") {
      const { reason } = result;
      return reason === "reading" ? reading : { status: "unavailable", reason };
    }
    if (result.status === "not-installed") return result;
    const old = wallMs - Date.parse(result.measuredAt) >= GOOGLE_LIMITS_OLD_MS;
    const stale = (window: typeof result.fiveHour) =>
      typeof window !== "string" && (old || (window.resetAt !== null && Date.parse(window.resetAt) <= wallMs));
    return { ...result, stale: { fiveHour: stale(result.fiveHour), weekly: stale(result.weekly) } };
  };
}
