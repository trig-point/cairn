export const refusedMutations = {
  "legacy-apply": "LEGACY_APPLY_UNAVAILABLE",
  "judge-claim": "JUDGE_CLAIM_UNAVAILABLE",
  "judge-fail": "JUDGE_FAIL_UNAVAILABLE",
  "judge-skip": "JUDGE_SKIP_UNAVAILABLE",
  "judge-complete": "JUDGE_COMPLETE_UNAVAILABLE",
  "identity-replace": "IDENTITY_REPLACE_UNAVAILABLE",
  "finding-delete": "FINDING_DELETE_UNAVAILABLE",
  "direct-judge": "DIRECT_JUDGE_WRITE_DISABLED",
} as const;

export type RefusedOperation = keyof typeof refusedMutations;
export interface ReviewMutationRefusal {
  readonly ok: false;
  readonly code: (typeof refusedMutations)[RefusedOperation] | "UNKNOWN_REVIEW_MUTATION";
}

export function refuseReviewMutation(operation: string): ReviewMutationRefusal {
  return {
    ok: false,
    code: Object.hasOwn(refusedMutations, operation)
      ? refusedMutations[operation as RefusedOperation]
      : "UNKNOWN_REVIEW_MUTATION",
  };
}

export function refuseJudgeClaim() {
  return { outcome: "judge-result" as const, result: { ...refuseReviewMutation("judge-claim") } };
}
