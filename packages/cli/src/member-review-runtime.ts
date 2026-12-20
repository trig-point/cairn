import { scheduledReviewRepositorySchema } from "@cairn/contract/config";

/** Writes the declared scheduled-fetch repository; nothing else supplies it, and a saved one changes only with --overwrite. */
export function setScheduledReviewRepository(connector: { scheduledReviewRepository?: string | undefined }, declared: string | undefined,
  overwrite: boolean, problems: string[]): void {
  if (declared === undefined) return;
  const checked = scheduledReviewRepositorySchema.safeParse(declared);
  if (!checked.success) { problems.push("invalid --scheduled-review-repository (expected owner/repo)"); return; }
  const saved = connector.scheduledReviewRepository;
  if (saved !== undefined && saved.toLowerCase() !== checked.data && !overwrite) {
    problems.push("connector.scheduledReviewRepository requires --overwrite");
    return;
  }
  connector.scheduledReviewRepository = checked.data;
}
