import { lstat, realpath } from "node:fs/promises";
import { isInsideRoot } from "@cairn/herdr-client";
import { isSameDirectory, type TrustSeedOutcome } from "./shared.ts";

/**
 * Muse takes `--trust-workspace` per run without writing user config, so the connector checks
 * the same spawn-root boundary used for Claude and Codex before adding that flag (CAI-5667).
 */
export type MuseTrustOptions = Readonly<{
  kind: string;
  workingDirectory: string;
  spawnRoot: string | undefined;
  homeDirectory: string;
}>;

const TRUSTED_AGENT_KIND = "muse";

export async function checkMuseTrust(options: MuseTrustOptions): Promise<TrustSeedOutcome> {
  if (options.kind !== TRUSTED_AGENT_KIND) {
    return "not-applicable";
  }
  const spawnRoot = options.spawnRoot;
  if (spawnRoot === undefined) {
    return "outside-spawn-root";
  }
  let canonicalCwd: string;
  let canonicalSpawnRoot: string;
  let canonicalHome: string;
  try {
    [canonicalCwd, canonicalSpawnRoot, canonicalHome] = await Promise.all([
      realpath(options.workingDirectory),
      realpath(spawnRoot),
      realpath(options.homeDirectory),
    ]);
    if (!(await lstat(canonicalCwd)).isDirectory()) {
      return "failed";
    }
  } catch {
    return "failed";
  }
  if (isInsideRoot(canonicalCwd, canonicalHome)) {
    return "not-applicable";
  }
  // An exact spawnRoot match is refused rather than widened, matching Codex trust seeding.
  if (!isInsideRoot(canonicalSpawnRoot, canonicalCwd) || isSameDirectory(canonicalSpawnRoot, canonicalCwd)) {
    return "outside-spawn-root";
  }
  return "seeded";
}
