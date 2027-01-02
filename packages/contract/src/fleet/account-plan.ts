import { z as zod } from "zod";

/** Single owner of known subscription plan names and monthly prices in US dollars. */
export const ACCOUNT_PLANS = {
  "codex-promax": { name: "Pro Max", monthlyDollars: 500 },
  "codex-prolite": { name: "Pro Lite", monthlyDollars: 100 },
  "claude-max-20x": { name: "Max 20x", monthlyDollars: 200 },
  "claude-max-5x": { name: "Max 5x", monthlyDollars: 100 },
} as const;

export type AccountPlanId = keyof typeof ACCOUNT_PLANS;
const accountPlanIdSchema = zod.enum(["codex-promax", "codex-prolite", "claude-max-20x", "claude-max-5x"]);

export const accountPlanSchema = zod.discriminatedUnion("kind", [
  zod.strictObject({
    kind: zod.literal("priced"),
    id: accountPlanIdSchema,
    name: zod.string().min(1).max(40),
    monthlyDollars: zod.int().positive(),
  }).refine((plan) => plan.name === ACCOUNT_PLANS[plan.id].name && plan.monthlyDollars === ACCOUNT_PLANS[plan.id].monthlyDollars),
  // Known upstream tiers without a verified monthly price stay out of the weighted total.
  zod.strictObject({ kind: zod.literal("unpriced"), name: zod.enum(["Team"]) }),
  zod.strictObject({ kind: zod.literal("billed-per-use") }),
  zod.strictObject({ kind: zod.literal("unknown") }),
]);
export type AccountPlan = zod.infer<typeof accountPlanSchema>;

function pricedPlan(id: AccountPlanId): Extract<AccountPlan, { kind: "priced" }> {
  const { name, monthlyDollars } = ACCOUNT_PLANS[id];
  return { kind: "priced", id, name, monthlyDollars };
}

/** Maps codex-lb's plan_type/planType without guessing or forwarding raw upstream text. */
export function classifyCodexPlan(planType: unknown): AccountPlan {
  if (typeof planType !== "string") return { kind: "unknown" };
  const normalized = planType.trim().toLowerCase();
  if (normalized === "promax") return pricedPlan("codex-promax");
  return normalized === "prolite" ? pricedPlan("codex-prolite") : { kind: "unknown" };
}

/** Maps TeamClaude's organizationType, rateLimitTier and seatTier without guessing prices. */
export function classifyClaudePlan({ organizationType, rateLimitTier, seatTier }: Readonly<{
  organizationType?: unknown; rateLimitTier?: unknown; seatTier?: unknown;
}>): AccountPlan {
  if (organizationType === "claude_enterprise" && rateLimitTier === "default_claude_zero" && seatTier === "enterprise_usage_based") {
    return { kind: "billed-per-use" };
  }
  if (organizationType === "claude_max") {
    if (rateLimitTier === "default_claude_max_20x") return pricedPlan("claude-max-20x");
    if (rateLimitTier === "default_claude_max_5x") return pricedPlan("claude-max-5x");
  }
  if (organizationType === "claude_team" && rateLimitTier === "default_claude_max_5x") {
    return { kind: "unpriced", name: "Team" };
  }
  return { kind: "unknown" };
}

export function accountPlanText(plan: AccountPlan | undefined): string {
  if (plan === undefined || plan.kind === "unknown") return "plan unknown";
  if (plan.kind === "billed-per-use") return "billed per use";
  if (plan.kind === "unpriced") return plan.name;
  return `${plan.name}, ${plan.monthlyDollars} dollars`;
}

const DAY_MS = 24 * 60 * 60 * 1000;
type WeightedAccount = Readonly<{
  accountState: "active" | "sign-in-required" | "refused" | "off" | "unknown";
  plan?: AccountPlan | undefined;
  weekly: Readonly<{ status: "available"; percentUsed: number; resetAt: string | null; stale: boolean }> | Readonly<{ status: "unavailable" }>;
}>;
const LEFT_OUT_ORDER = [
  "turned off", "without a sign-in", "refused", "state unknown",
  "billed per use", "price unknown", "plan unknown", "missing reading", "old reading",
] as const;
type LeftOutReason = (typeof LEFT_OUT_ORDER)[number];

function leftOutReason(account: WeightedAccount): LeftOutReason | undefined {
  switch (account.accountState) {
    case "off": return "turned off";
    case "sign-in-required": return "without a sign-in";
    case "refused": return "refused";
    case "unknown": return "state unknown";
    case "active": break;
  }
  if (account.plan?.kind === "billed-per-use") return "billed per use";
  if (account.plan?.kind === "unpriced") return "price unknown";
  if (account.plan?.kind !== "priced") return "plan unknown";
  if (account.weekly.status !== "available") return "missing reading";
  return account.weekly.stale ? "old reading" : undefined;
}

/** Builds one price-weighted weekly summary sentence. The caller supplies `now` instead of reading the clock here. */
export function weightedUsageSentence(
  accounts: readonly WeightedAccount[], now: number, format: (instant: number) => string,
): string | undefined {
  if (accounts.length === 0) return undefined;
  const counted: { weight: number; used: number; resetMs: number | undefined }[] = [];
  const excluded = new Map<LeftOutReason, number>();
  for (const account of accounts) {
    const reason = leftOutReason(account);
    if (reason !== undefined) { excluded.set(reason, (excluded.get(reason) ?? 0) + 1); continue; }
    const weight = account.plan?.kind === "priced" ? account.plan.monthlyDollars : 0;
    const weekly = account.weekly as Extract<WeightedAccount["weekly"], { status: "available" }>;
    counted.push({ weight, used: (weight * weekly.percentUsed) / 100, resetMs: weekly.resetAt === null ? undefined : Date.parse(weekly.resetAt) });
  }
  const leftOutParts = LEFT_OUT_ORDER.flatMap((reason) => {
    const count = excluded.get(reason);
    return count === undefined ? [] : [`${count} ${reason}`];
  });
  const leftOut = leftOutParts.length === 0 ? "" : `left out: ${leftOutParts.join(", ")}`;
  if (counted.length === 0) return `plan price: nothing to count (${leftOut})`;
  const totalWeight = counted.reduce((sum, entry) => sum + entry.weight, 0);
  const usedPercent = Math.round((counted.reduce((sum, entry) => sum + entry.used, 0) / totalWeight) * 100);
  const future = counted.filter((entry): entry is { weight: number; used: number; resetMs: number } =>
    entry.resetMs !== undefined && entry.resetMs > now);
  const withinDay = future.filter((entry) => entry.resetMs <= now + DAY_MS);
  let resetClause = "";
  if (withinDay.length > 0) {
    resetClause = `, ${Math.round((withinDay.reduce((sum, entry) => sum + entry.used, 0) / totalWeight) * 100)}% back within a day`;
  } else if (future.length > 0) {
    const nextMs = Math.min(...future.map((entry) => entry.resetMs));
    const nextUsed = future.filter((entry) => entry.resetMs === nextMs).reduce((sum, entry) => sum + entry.used, 0);
    resetClause = `, ${Math.round((nextUsed / totalWeight) * 100)}% back at ${format(nextMs)}`;
  }
  return `${usedPercent}% used${resetClause} (${leftOut === "" ? "weighted by plan price" : `weighted by plan price; ${leftOut}`})`;
}
