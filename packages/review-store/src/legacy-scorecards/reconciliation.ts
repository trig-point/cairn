import type { LegacyReconciliationCounts } from "../scorecard-types.ts";

export interface LegacyReconciliation {
  readonly seat: string;
  readonly declared: LegacyReconciliationCounts;
  readonly observed: LegacyReconciliationCounts & { readonly misses: number };
  readonly delta: LegacyReconciliationCounts;
  readonly status: "matched" | "recorded-gap";
}
