import { writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function setupGitConfig(directory: string): Promise<{ GIT_CONFIG_GLOBAL: string }> {
  const path = join(directory, "fixture-git-config");
  await writeFile(path, "[core]\nlongpaths=true\n", { mode: 0o600 });
  return { GIT_CONFIG_GLOBAL: path };
}
