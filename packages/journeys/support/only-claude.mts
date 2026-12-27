import { rm } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import type { AgentCliResolution } from "@cairn/host-service";

type GuestCommand = (program: string, args: string[]) => Promise<unknown>;

/** The run's own choice to set up a machine without Codex. GitHub passes an unset input as an empty string. */
export function withoutCodex(environment = process.env): boolean {
  const choice = environment.CAIRN_RUN_WITHOUT_CODEX || "false";
  if (choice !== "true" && choice !== "false") throw new Error(`CAIRN_RUN_WITHOUT_CODEX must be true or false, not ${choice}`);
  return choice === "true";
}

/** Names both values when a later part of the run was given another choice than the run started with. */
export function otherChoice(chosen: boolean, part: string, environment = process.env): string | undefined {
  const given = withoutCodex(environment);
  return given === chosen ? undefined : `${part} has CAIRN_RUN_WITHOUT_CODEX=${given}, but this run started with ${chosen}`;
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

/** Removes every Codex that setup would find, and its folder in the home directory. Guests got it from npm or, on Windows, from OpenAI's installer; any other copy stops the run. `run` rejects when a command fails. */
export async function removeCodex(home: string, run: GuestCommand, search = setupSearch, platform = process.platform): Promise<void> {
  requireThrowawayGuest(process.env, platform);
  const cleared = new Set<string>();
  const installer = platform === "win32" && process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "Programs", "OpenAI", "Codex") : undefined;
  for (let found = await search(); found.found || found.absent !== true; found = await search()) {
    if (!found.found) throw new Error(`Codex search failed: ${found.detail}`);
    if (cleared.has(found.directory)) throw new Error(`Codex is still in ${found.directory} after its removal`);
    cleared.add(found.directory);
    if (installer !== undefined && relative(join(installer, "bin"), found.directory) === "") {
      await rm(installer, { recursive: true, force: true });
      continue;
    }
    // npm puts programs in its prefix on Windows and in the prefix's bin elsewhere.
    await run("npm", ["uninstall", "--global", "--prefix", platform === "win32" ? found.directory : dirname(found.directory), "@openai/codex"]);
  }
  await rm(join(home, ".codex"), { recursive: true, force: true });
}
