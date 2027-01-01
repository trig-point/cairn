import { scopeKey, type EvidenceRole, type ExternalRef, type RefreshRequest } from "@cairn/contract/tracked-work";

const LINEAR_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** A UUID in the lower case the store keeps, or undefined for anything else: a slug, a blank, null. */
export function linearUuid(value: unknown): string | undefined {
  return typeof value === "string" && LINEAR_UUID.test(value) ? value.toLowerCase() : undefined;
}

const ROLE_ORDER: readonly EvidenceRole[] = ["project", "membership", "links", "merge", "deploy", "keel", "open-links", "pr-status", "reviews", "review-tokens", "build-tokens", "workflow", "workflow-teams"];

/** Whether two sets of one connection's project IDs (slug ID, Linear UUID, stored canonical ID) name the same project. */
export function sameLinearProject(left: readonly (string | null)[], right: readonly (string | null)[]): boolean {
  const keys = new Set(right.flatMap((id) => (id === null ? [] : [linearUuid(id) ?? id])));
  return left.some((id) => id !== null && keys.has(linearUuid(id) ?? id));
}

export function refKey(ref: ExternalRef): string {
  return JSON.stringify([ref.connectionId, ref.externalId]);
}

/** Identifies one read the evaluator can ask for; the reason is omitted. */
export function requestKey(request: Pick<RefreshRequest, "role" | "subject" | "scope">): string {
  return JSON.stringify([ROLE_ORDER.indexOf(request.role), refKey(request.subject), scopeKey(request.scope)]);
}

declare const issueKey: unique symbol;
/** `refKey` of an issue, as a type of its own so that a plan's or a member's key does not pass for one. */
export type IssueKey = string & { readonly [issueKey]: true };
export const issueKeyOf = (issueRef: ExternalRef): IssueKey => refKey(issueRef) as IssueKey;
