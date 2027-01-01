import type { ReviewPool } from "@cairn/contract/review-panel";
import { parseReviewSeatId } from "@cairn/contract";

const seatsByPool: Readonly<Record<ReviewPool, readonly string[]>> = {
  "codex-cap": ["codex", "codex-exec-review", "codex-gpt-6.1-sol", "codex-gpt-6.2-sol", "codex-gpt-6.1-terra"],
  "claude-cap": ["sonnet", "conventions", "opus"],
  "grok-subscription": ["grok", "grok-4.6", "grok-4.7"],
  "muse-cap": ["musewonder-full-1.0", "musewonder-1.0"],
  "gateway-budget": [
    "glm-gw", "glm-5.3-onprem", "deepseek-gw", "deepseek-v4.1-gw", "deepseek-v4.1-1017-gw",
    "kimik3-gw", "ember1-gw", "qwen3.8-gw", "grok-4.7-gw",
  ],
  dollars: [
    "gemini", "gemini-4-carbon", "gemini-4-argon", "gemini-3.8-flash", "glm", "glm-5.3",
    "deepseek-v4-flash-0731", "musespark", "musespark-1.2", "musespark-1.2-contributor",
    "musespark-1.3-contributor", "mimo-v2.6-pro-rl", "kimi", "minimax", "kimi-k3:native-moonshot", "kimik3",
  ],
};

const poolBySeat = new Map<string, ReviewPool>(
  (Object.keys(seatsByPool) as ReviewPool[]).flatMap((pool) =>
    seatsByPool[pool].map((seat): [string, ReviewPool] => [seat, pool])),
);

const revisionFivePools = new Map<string, ReviewPool>([
  ...poolBySeat,
  ["ergo-1.0-gw", "gateway-budget"],
  ["deepseek-v4.1-flash-1214-gw", "gateway-budget"],
  ["kimi-k3.1-pro-gw", "gateway-budget"],
  ["minimax-m3.1-flash-gw", "gateway-budget"],
  ["gemini-4-neon", "dollars"],
  ["muse-ember-1.1", "muse-cap"],
]);

function seatPools(revisionFive: boolean): ReadonlyMap<string, ReviewPool> {
  return revisionFive ? revisionFivePools : poolBySeat;
}

export function scorecardRosterSeatIds(revisionFive: boolean): string[] {
  return [...seatPools(revisionFive).keys()];
}

export function scorecardSeatPool(seat: string, revisionFive = false): ReviewPool | null {
  const pools = seatPools(revisionFive);
  const exact = pools.get(seat);
  if (exact !== undefined) return exact;
  for (const [id, pool] of pools) {
    if (seat.startsWith(`${id}:`)) return pool;
  }
  if (!seat.startsWith("review.") && !seat.startsWith("approach.")) return null;
  const parsed = parseReviewSeatId(seat);
  return parsed?.kind === "reviewer" ? parsed.pool : null;
}
