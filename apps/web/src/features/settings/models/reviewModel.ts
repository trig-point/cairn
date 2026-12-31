import { defaultReviewModelSettings, reviewModelSettingsSchema, type ReviewModelProvider, type ReviewModelSettings } from "@cairn/contract";
import type { MachineFeed } from "../../../shared/fleet/model.ts";
import { PROVIDER_LABELS, isModelNotOffered, providerEffortChoices, providerModelChoices } from "./model.ts";

export type ReviewListKey = "full" | "cheap" | "fast" | "approach" | "crucible";
export type ReviewRow = ReviewModelSettings["full"][number];
export type ReviewNotOffered = Readonly<{ provider: ReviewModelProvider; model: string; effort: string }>;

export const REVIEW_LISTS: readonly Readonly<{ key: ReviewListKey; label: string }>[] = [
  { key: "full", label: "Full review" }, { key: "cheap", label: "Cheap review" }, { key: "fast", label: "Fast review" },
  { key: "approach", label: "Approach check" }, { key: "crucible", label: "Crucible" },
];
export const REVIEW_PROVIDER_LABELS = { ...PROVIDER_LABELS, gateway: "Gateway" };
export const REVIEW_PROVIDERS = Object.keys(REVIEW_PROVIDER_LABELS) as ReviewModelProvider[];
const GATEWAY_EFFORTS = ["default", "none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const defaults = defaultReviewModelSettings();
export const parseReview = (document: ReviewModelSettings) => reviewModelSettingsSchema.safeParse(document);

export function chooseReviewProvider(document: ReviewModelSettings, list: ReviewListKey, index: number,
  provider: ReviewModelProvider, feeds: readonly MachineFeed[], saved: ReviewModelSettings | null, notOffered: readonly ReviewNotOffered[]) {
  const on = document[list][index]?.on ?? false;
  const known = [...defaults[list], ...(saved?.[list] ?? [])].filter((row) => row.provider === provider);
  const searchOtherModels = provider === "gateway" || feeds.some((feed) => feed.launchModels?.[provider] !== undefined);
  const preferred = [...known, ...defaults.full.filter((row) => row.provider === provider)];
  const models = [...new Set([...preferred.map(({ model }) => model), ...reviewModelChoices(provider, document, feeds)])];
  const efforts = models.map((model) => reviewEffortChoices(provider, model, feeds).map((effort) => ({ model, effort })));
  const choices = searchOtherModels ? [...preferred, ...efforts.flatMap((entries) => entries.slice(0, 1)), ...efforts.flat()] : known;
  let fallback: { next: ReviewModelSettings; parsed: ReturnType<typeof parseReview> } | undefined;
  for (const { model, effort } of choices) {
    if (document[list].some((row) => row.provider === provider && row.model === model &&
      (row.effort === effort || (on && row.on)))) continue;
    const row = { provider, model, effort, on };
    if (isReviewRowNotOffered(row, feeds, notOffered)) continue;
    const next = replaceRow(document, list, index, row);
    const parsed = parseReview(next);
    if (parsed.success) return { next, parsed };
    if (parsed.error.issues.every((issue) => issue.path[0] !== list || issue.path[1] !== index)) fallback ??= { next, parsed };
  }
  return fallback;
}

type Issue = NonNullable<ReturnType<typeof parseReview>["error"]>["issues"][number];
export function reviewIssues(issues: readonly Issue[]): readonly string[] {
  return [...new Set(issues.filter((issue) => issue.code !== "custom" ||
    !issues.some((other) => other.code === "invalid_format" && other.path.length === issue.path.length &&
      other.path.every((key, index) => key === issue.path[index])))
    .map(reviewIssueText))];
}

export const reviewListLabel = (list: unknown): string | undefined =>
  list === "conventions" ? "Conventions" : REVIEW_LISTS.find(({ key }) => key === list)?.label;

function reviewIssueText(issue: Issue): string {
  const label = reviewListLabel(issue.path[0]);
  const floor = issue.code === "custom" ? issue.params : undefined;
  if (floor !== undefined) {
    const count = Number(floor.required);
    if (floor.field === "outside-gateway") return `${label} needs ${count} models outside Gateway and Muse`;
    if (floor.field === "outside-gateway-companies") return `${label} needs ${count} companies outside Gateway and Muse`;
    if (floor.field === "outside-gateway-codex-or-claude") return `${label} needs a Codex or Claude model`;
    return `${label} needs at least ${count} ${floor.field === "companies" ? "companies" : "models"}`;
  }
  switch (issue.message) {
    case "Duplicate review model": return `Already in ${label}`;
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
  if (serverNotOffered.some((entry) => entry.provider === row.provider && entry.model === row.model && (row.provider === "gateway" || entry.effort === row.effort))) return true;
  return row.provider !== "gateway" && isModelNotOffered(row.provider, row, feeds, []);
}
