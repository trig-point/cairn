import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AgentCliResolution } from "@cairn/host-service";

type GuestCommand = (program: string, args: string[]) => Promise<unknown>;

/** This run sets up a machine that has Claude and no Codex. */
export function onlyClaude(environment = process.env): boolean {
  return environment.CAIRN_INSTALLED_AGENT === "claude";
}

/** Setup's own search, loaded late because the Mac sweep runs before any workspace package is built. */
async function setupSearch(): Promise<AgentCliResolution> {
  const { createAgentCliResolver } = await import("@cairn/host-service");
  return createAgentCliResolver(process.platform)("codex");
}

/** A guest that is thrown away or reset after the run. On Windows the proof counts only for the attempt that reset it. */
export function requireThrowawayGuest(environment = process.env, platform = process.platform): void {
  const refuse = (reason: string) => new Error(`Codex is removed only in a throwaway guest: ${reason}`);
  if (platform === "darwin") {
    if (environment.CAIRN_MACOS_GUEST !== "1") throw refuse("CAIRN_MACOS_GUEST is not 1");
    return;
  }
  if (platform !== "win32") throw refuse(`no guests on ${platform}`);
  for (const name of ["CAIRN_WINDOWS_GUEST_INSTANCE", "CAIRN_WINDOWS_GUEST_RESET_ATTEMPT"]) if (!environment[name]?.trim()) throw refuse(`missing ${name}`);
  const attempt = `${environment.GITHUB_RUN_ID ?? ""}-${environment.GITHUB_RUN_ATTEMPT ?? ""}`;
  if (environment.CAIRN_WINDOWS_GUEST_RESET_ATTEMPT !== attempt) throw refuse(`CAIRN_WINDOWS_GUEST_RESET_ATTEMPT is not this attempt, ${attempt}`);
}

/** Removes every Codex that setup would find, and its folder in the home directory. `run` rejects when a command fails. */
export async function removeCodex(home: string, run: GuestCommand, search = setupSearch, platform = process.platform): Promise<void> {
  requireThrowawayGuest(process.env, platform);
  const cleared = new Set<string>();
  for (let found = await search(); found.found || found.absent !== true; found = await search()) {
    if (!found.found) throw new Error(`Codex search failed: ${found.detail}`);
    if (cleared.has(found.directory)) throw new Error(`Codex is still in ${found.directory} after npm removed it`);
    cleared.add(found.directory);
    // npm puts programs in its prefix on Windows and in the prefix's bin elsewhere.
    await run("npm", ["uninstall", "--global", "--prefix", platform === "win32" ? found.directory : dirname(found.directory), "@openai/codex"]);
  }
  await rm(join(home, ".codex"), { recursive: true, force: true });
}
