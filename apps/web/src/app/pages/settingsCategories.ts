import { GITHUB_ACCESS_SECTION_ID, LINEAR_ACCESS_SECTION_ID, STUCK_STARTS_SECTION_ID } from "@cairn/contract";

export type SettingsCategoryId = "appearance" | "display-chat" | "models" | "providers" | "github-linear" | "external-apps" | "machines-fleet" | "safety-access";
export type SettingScope = "This browser" | "Fleet-wide" | "Host" | `Machine: ${string}`;
export interface SettingsCategory { readonly id: SettingsCategoryId; readonly label: string; readonly scope?: SettingScope }
export const DEFAULT_SETTINGS_CATEGORY: SettingsCategoryId = "appearance";

export const SETTINGS_CATEGORIES: readonly SettingsCategory[] = [
  { id: "appearance", label: "Appearance", scope: "This browser" },
  { id: "display-chat", label: "Display & Chat", scope: "This browser" },
  { id: "models", label: "Models", scope: "Fleet-wide" },
  { id: "providers", label: "Providers", scope: "Fleet-wide" },
  { id: "github-linear", label: "GitHub & Linear", scope: "Host" },
  { id: "external-apps", label: "External Apps", scope: "Host" },
  { id: "machines-fleet", label: "Machines & Fleet" },
  { id: "safety-access", label: "Safety & Access" },
] as const;

export const SETTINGS_ANCHOR_TO_CATEGORY = {
  [GITHUB_ACCESS_SECTION_ID]: "github-linear", [LINEAR_ACCESS_SECTION_ID]: "github-linear",
  "github-apps": "github-linear", "external-apps": "external-apps", models: "models", [STUCK_STARTS_SECTION_ID]: "safety-access",
} as const satisfies Record<string, SettingsCategoryId>;

export const normalizeSettingsHash = (hash: string): string => hash.replace(/^#/u, "");
export const categoryForHash = (hash: string): SettingsCategoryId | undefined => {
  const key = normalizeSettingsHash(hash);
  return Object.hasOwn(SETTINGS_ANCHOR_TO_CATEGORY, key)
    ? SETTINGS_ANCHOR_TO_CATEGORY[key as keyof typeof SETTINGS_ANCHOR_TO_CATEGORY]
    : SETTINGS_CATEGORIES.find((entry) => entry.id === key)?.id;
};
export const searchHasGitHubAppCode = (searchStr: string): boolean => searchStr !== "" && new URLSearchParams(searchStr).has("code");
export const resolveInitialSettingsCategory = (hash: string, hasGitHubAppReturn: boolean): SettingsCategoryId =>
  categoryForHash(hash) ?? (hasGitHubAppReturn ? "github-linear" : DEFAULT_SETTINGS_CATEGORY);
