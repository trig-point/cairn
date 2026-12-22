import { readFileSync } from "node:fs";
import { posix } from "node:path";
import type { StorybookConfig } from "@storybook/react-vite";
import { mergeConfig } from "vite";

import sharedViteConfig from "../vite.shared.ts";

const selectedStoryFilesEnvironment = "CAIRN_STORYBOOK_STORY_FILES";

const { browserSourceRoots } = JSON.parse(
  readFileSync(new URL("../../../scripts/web-boundary-inventory.json", import.meta.url), "utf8"),
) as { browserSourceRoots: string[] };

// The web test runner sets this to build only the story files a selected CI run needs.
function storyGlobs(): string[] {
  const serialized = process.env[selectedStoryFilesEnvironment];
  if (serialized === undefined || serialized.length === 0) {
    return browserSourceRoots.map((root) => `${posix.relative("apps/web/.storybook", root)}/**/*.stories.@(ts|tsx)`);
  }
  const parsed: unknown = JSON.parse(serialized) as unknown;
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.some((storyFile) => typeof storyFile !== "string")) {
    throw new Error(`${selectedStoryFilesEnvironment} must be a non-empty JSON array of story file paths`);
  }
  return (parsed as string[]).map((storyFile) => `../${storyFile}`);
}

const config: StorybookConfig = {
  framework: "@storybook/react-vite",
  stories: storyGlobs(),
  viteFinal(baseConfig) {
    return mergeConfig(baseConfig, sharedViteConfig);
  },
};

export default config;
