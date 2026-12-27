import { join } from "node:path";
import { resolveSpawnRelaySocketPath } from "@cairn/contract/config";
import type { GitHubTokenResult } from "@cairn/contract/fleet";
import { loadSpawnRelayKey, readGitHubTokenViaRelay } from "./spawn-relay-client.ts";
import { windowsGitHubLauncherDirectory } from "./windows-gh-launcher.ts";

const TOKEN_KIND_LIMIT_MS = 10_000;

/** The `gh` this connector installs for its lanes. It reads with Cairn's token for the owner in CAIRN_GITHUB_REPO. */
export function laneGitHubCli(stateRoot: string, platform: string = process.platform): string {
  const laneBin = join(stateRoot, "lane-bin");
  return platform === "win32" ? join(windowsGitHubLauncherDirectory(laneBin), "gh.exe") : join(laneBin, "gh");
}

/** Whether Cairn holds a GitHub token for this owner. The token stays in here, so no caller can log or record it. */
export async function readGitHubTokenKind(stateRoot: string, credentialPath: string, owner: string,
  signal: AbortSignal = AbortSignal.timeout(TOKEN_KIND_LIMIT_MS)): Promise<GitHubTokenResult["kind"]> {
  const key = await loadSpawnRelayKey(credentialPath, stateRoot);
  return (await readGitHubTokenViaRelay(resolveSpawnRelaySocketPath(stateRoot), key, owner, signal)).kind;
}
