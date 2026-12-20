import { refuseReviewMutation } from "./mutation-refusal.ts";
import type { RefusedOperation, ReviewMutationRefusal } from "./mutation-refusal.ts";
import type { ReviewHistoryOptions } from "./history-path.ts";
import type { ClusterDispositionInput, ClusterDispositionResult } from "./write-disposition.ts";
import type { LegacyReactivationResult } from "./write-legacy.ts";
import { openReviewRoundWriter } from "./writer.ts";

export type ReviewMutation =
  | { readonly operation: "cluster-disposition"; readonly input: ClusterDispositionInput; readonly timestamp: string }
  | { readonly operation: "legacy-reactivate"; readonly targetBatchId: number; readonly timestamp: string }
  | { readonly operation: RefusedOperation };

export type ReviewMutationResult = ClusterDispositionResult | LegacyReactivationResult | ReviewMutationRefusal;

export function writeReviewMutation(
  options: ReviewHistoryOptions & { readonly databasePath: string },
  request: ReviewMutation,
): ReviewMutationResult {
  if (request.operation !== "cluster-disposition" && request.operation !== "legacy-reactivate") {
    return refuseReviewMutation(request.operation);
  }
  const writer = openReviewRoundWriter(options);
  try {
    return request.operation === "cluster-disposition"
      ? writer.recordClusterDisposition(request.input, request.timestamp)
      : writer.reactivateLegacyBatch(request.targetBatchId, request.timestamp);
  } finally {
    writer.close();
  }
}
