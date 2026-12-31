import {
  defaultReviewModelSettings, type reviewModelSettingsSchema, type ReviewModelProvider, type ReviewModelSettings,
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

const defaults = defaultReviewModelSettings();
export function defaultReviewRow(provider: ReviewModelProvider, list: ReviewListKey, rows: readonly ReviewRow[]): ReviewRow {
  const choices = [...defaults[list], ...defaults.full].filter((row) => row.provider === provider);
  return choices.find((choice) => !rows.some((row) => row.provider === provider && row.model === choice.model)) ?? choices[0]!;
}

type Issue = NonNullable<ReturnType<typeof reviewModelSettingsSchema.safeParse>["error"]>["issues"][number];
export function reviewIssueText(issue: Issue): string {
  const floor = issue.code === "custom" ? issue.params : undefined;
  if (floor !== undefined) {
    const label = REVIEW_LISTS.find(({ key }) => key === floor.list)?.label;
    const count = Number(floor.required);
    if (floor.field === "outside-gateway") return `${label} needs ${count} models outside Gateway and Muse`;
    if (floor.field === "outside-gateway-companies") return `${label} needs ${count} companies outside Gateway and Muse`;
    if (floor.field === "outside-gateway-codex-or-claude") return `${label} needs a Codex or Claude model`;
    return `${label} needs at least ${count} ${floor.field === "companies" ? "companies" : "models"}`;
  }
  switch (issue.message) {
    case "Duplicate review model": return "Already in this list";
    case "Choose a pinned Claude model": return "Choose a versioned Claude model";
    case "Put Gemini effort in the effort field": return "Choose Gemini effort separately";
    case "Review model and effort must fit a 64-character seat ID": return "Shorten the model name";
    default: return issue.path.at(-1) === "effort" ? "Choose a supported effort" : "Enter a valid model name";
  }
}

const withList = (document: ReviewModelSettings, list: ReviewListKey, rows: readonly ReviewRow[]): ReviewModelSettings =>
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
