import { z } from "zod";
import { REVIEW_COMPANIES } from "./review-panel.ts";

const companies = z.array(z.enum(REVIEW_COMPANIES)).min(1);
const reason = z.string().min(1);
export const pullRequestAuthorshipSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("complete"), companies }),
  z.strictObject({ kind: z.literal("incomplete"), companies, reason }),
  z.strictObject({ kind: z.literal("not-known"), reason }),
]);
export type PullRequestAuthorship = z.infer<typeof pullRequestAuthorshipSchema>;
