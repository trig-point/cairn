import {
  reviewModelSettingsSchema, type ReviewModelProvider, type ReviewModelSettings,
} from "@cairn/contract";
import type { MachineFeed } from "../../../shared/fleet/model.ts";
import { isModelNotOffered, providerEffortChoices, providerModelChoices } from "./model.ts";

export type ReviewListKey = "full" | "cheap" | "fast" | "approach" | "crucible";
export type ReviewRow = ReviewModelSettings["full"][number];
export type ReviewNotOffered = Readonly<{ provider: ReviewModelProvider; model: string; effort: string }>;

export const REVIEW_LISTS: readonly Readonly<{ key: ReviewListKey; label: string }>[] = [
  { key: "full", label: "Full review" }, { key: "cheap", label: "Cheap review" }, { key: "fast", label: "Fast review" },
  { key: "approach", label: "Approach check" }, { key: "crucible", label: "Crucible" },
];
export const REVIEW_PROVIDERS: readonly ReviewModelProvider[] = ["codex", "claude", "gemini", "muse", "gateway"];
export const REVIEW_PROVIDER_LABELS: Readonly<Record<ReviewModelProvider, string>> = {
  codex: "Codex", claude: "Claude", gemini: "Gemini", muse: "Muse", gateway: "Gateway" };
const GATEWAY_EFFORTS = ["default", "none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

function findFloorIssue(document: ReviewModelSettings, list?: ReviewListKey) {
  const parsed = reviewModelSettingsSchema.safeParse(document);
  if (parsed.success) return undefined;
  return parsed.error.issues.find((entry) => {
    const params = (entry as unknown as { params?: Readonly<{ list?: string }> }).params;
    return params?.list !== undefined && (list === undefined || params.list === list);
  });
}

/** The host floor message for one list, read from the shared schema so both sides count the same way. */
export const listFloorIssue = (document: ReviewModelSettings, list: ReviewListKey): string | undefined =>
  findFloorIssue(document, list)?.message;
export const hasFloorIssue = (document: ReviewModelSettings): boolean => findFloorIssue(document) !== undefined;

export const withList = (document: ReviewModelSettings, list: ReviewListKey, rows: readonly ReviewRow[]): ReviewModelSettings =>
  ({ ...document, [list]: rows });
export const replaceRow = (document: ReviewModelSettings, list: ReviewListKey, index: number, row: ReviewRow): ReviewModelSettings =>
  withList(document, list, document[list].map((entry, candidate) => candidate === index ? row : entry));
export const withoutRow = (document: ReviewModelSettings, list: ReviewListKey, index: number): ReviewModelSettings =>
  withList(document, list, document[list].filter((_entry, candidate) => candidate !== index));
export const appendRow = (document: ReviewModelSettings, list: ReviewListKey, row: ReviewRow): ReviewModelSettings =>
  withList(document, list, [...document[list], row]);

export function reviewEffortChoices(provider: ReviewModelProvider, model: string, feeds: readonly MachineFeed[]): readonly string[] {
  if (provider === "gateway") return GATEWAY_EFFORTS;
  return providerEffortChoices(provider, model, feeds);
}

export function reviewModelChoices(provider: ReviewModelProvider, document: ReviewModelSettings, feeds: readonly MachineFeed[]): readonly string[] {
  if (provider !== "gateway") return providerModelChoices(provider, feeds);
  return [...new Set(REVIEW_LISTS.flatMap(({ key }) => document[key].filter((row) => row.provider === "gateway").map((row) => row.model)))];
}

export function isReviewRowNotOffered(row: ReviewRow, feeds: readonly MachineFeed[], serverNotOffered: readonly ReviewNotOffered[]): boolean {
  if (serverNotOffered.some((entry) => entry.provider === row.provider && entry.model === row.model && entry.effort === row.effort)) return true;
  return row.provider !== "gateway" && isModelNotOffered(row.provider, row, feeds, []);
}

export function firstIssueMessage(document: ReviewModelSettings): string {
  const parsed = reviewModelSettingsSchema.safeParse(document);
  const message = parsed.success ? undefined : parsed.error.issues[0]?.message;
  return message === "Duplicate review model" ? "Row already exists"
    : message === "Unknown effort for this model" ? "Effort not supported for this model"
    : message ?? "Enter a valid model name";
}
