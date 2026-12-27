import { appendFile, rm } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import type { AgentCliResolution } from "@cairn/host-service";
import type { InstallPlatform } from "./install-stage-receipts.mts";

type GuestCommand = (program: string, args: string[]) => Promise<unknown>;

const ACCOUNTS = ["claude", "codex", "gemini"] as const;
export type Account = typeof ACCOUNTS[number];
export type Part = { part: string; outcome: "passed" | "failed" | "not tested"; detail?: string };
export type SystemResult = { account: Account; platform: InstallPlatform; run: string; attempt: string; build: string; parts: Part[] };

/** Where an account has steps. Everywhere else no guest starts for it. */
const accountSystems: Record<Account, readonly InstallPlatform[]> = { claude: ["macos", "windows"], codex: [], gemini: [] };
export const accountHasSteps = (account: Account, platform: InstallPlatform) => accountSystems[account].includes(platform);
export const isAccount = (value: unknown): value is Account => ACCOUNTS.some(account => account === value);

/** The one account of a one-computer run, or undefined in every other run. GitHub passes an unset input as an empty string. */
export function oneComputerAccount(environment = process.env): Account | undefined {
  const account = environment.CAIRN_ONE_COMPUTER_ACCOUNT || undefined;
  if (account !== undefined && !isAccount(account)) throw new Error(`CAIRN_ONE_COMPUTER_ACCOUNT must be empty, ${ACCOUNTS.join(", ")}, not ${account}`);
  return account;
}

/** Refuses an account without steps, so the drivers can stop before they change anything. */
export function requireAccountSteps(platform: InstallPlatform, environment = process.env): Account | undefined {
  const account = oneComputerAccount(environment);
  if (account !== undefined && !accountHasSteps(account, platform)) throw new Error(`The account ${account} has no steps on ${platform} yet`);
  return account;
}

/** Names both accounts when a later part of the run gets a different one than the run started with. */
export function otherAccount(chosen: Account | undefined, part: string, environment = process.env): string | undefined {
  const given = oneComputerAccount(environment), name = (account: Account | undefined) => account === undefined ? "no account" : `the account ${account}`;
  return given === chosen ? undefined : `${part} has ${name(given)}, but this run started with ${name(chosen)}`;
}

const DAY = "the day's steps";
export const dayFile = "one-computer.json";
/** The stage "one-computer" of both drivers. CAI-7465 and CAI-7466 put the day's steps here. */
export const dayParts = (): Part[] => [{ part: DAY, outcome: "not tested", detail: "not built yet" }];
export const dayOutcome = (parts: Part[]): string => parts.map(({ outcome, detail }) => detail ? `${outcome} (${detail})` : outcome).join("; ");

const isPart = (value: unknown): value is Part => {
  const { part, outcome, detail = "-" } = (value ?? {}) as Record<string, unknown>;
  return [part, detail].every(text => typeof text === "string" && /^[\w ,.'-]{1,120}$/u.test(text)) && ["passed", "failed", "not tested"].some(name => name === outcome);
};
export const parseParts = (value: unknown): Part[] | undefined => Array.isArray(value) && value.length > 0 && value.every(isPart) ? value : undefined;

const stageParts = [["install", "setup"], ["machine-check", "agent started and stopped"], ["journey", "agent started by command"], ["browser", "agent answered in the browser"]] as const;
/** Hands one system's result to the results job, as a job output. A part that left nothing is marked as not tested. */
export async function recordSystem(platform: InstallPlatform, stage: (name: string) => Part["outcome"] | undefined, day: Part[] | undefined, environment = process.env): Promise<void> {
  const { GITHUB_RUN_ID: run, GITHUB_RUN_ATTEMPT: attempt, CAIRN_INSTALL_BUILD: build, GITHUB_OUTPUT: output } = environment, account = oneComputerAccount(environment);
  if (!account || !run || !attempt || !build || !output) throw new Error("The one-computer result has no account, run, build or output");
  const parts = [...stageParts.map(([name, part]): Part => ({ part, outcome: stage(name) ?? "not tested" })),
    ...day ?? [{ part: DAY, outcome: "not tested", detail: "no result" } satisfies Part]];
  await appendFile(output, `one_computer=${JSON.stringify({ account, platform, run, attempt, build, parts } satisfies SystemResult)}\n`);
}

export function parseSystem(value: unknown, platform: InstallPlatform, environment = process.env): SystemResult | undefined {
  const system = (value ?? {}) as Record<string, unknown>;
  return isAccount(system.account) && system.platform === platform && system.run === environment.GITHUB_RUN_ID && system.attempt === environment.GITHUB_RUN_ATTEMPT
    && system.build === environment.CAIRN_INSTALL_BUILD && parseParts(system.parts) ? system as SystemResult : undefined;
}

/** Setup's own search, loaded late because the Mac sweep runs before any workspace package is built. */
async function setupSearch(): Promise<AgentCliResolution> {
  const { createAgentCliResolver } = await import("@cairn/host-service");
  return createAgentCliResolver(process.platform)("codex");
}

/** A guest that is thrown away or reset after the run. On Windows the proof counts only for the attempt that reset it. */
export function requireThrowawayGuest(environment = process.env, platform = process.platform): void {
  const refuse = (reason: string) => new Error(`Agents and sign-ins are removed only in a throwaway guest: ${reason}`);
  if (platform === "darwin") {
    if (environment.CAIRN_MACOS_GUEST !== "1") throw refuse("CAIRN_MACOS_GUEST is not 1");
    return;
  }
  if (platform !== "win32") throw refuse(`no guests on ${platform}`);
  for (const name of ["CAIRN_WINDOWS_GUEST_INSTANCE", "CAIRN_WINDOWS_GUEST_RESET_ATTEMPT"]) if (!environment[name]?.trim()) throw refuse(`missing ${name}`);
  const attempt = `${environment.GITHUB_RUN_ID ?? ""}-${environment.GITHUB_RUN_ATTEMPT ?? ""}`;
  if (environment.CAIRN_WINDOWS_GUEST_RESET_ATTEMPT !== attempt) throw refuse(`CAIRN_WINDOWS_GUEST_RESET_ATTEMPT is not this attempt, ${attempt}`);
}

/** An agent in a one-computer run works only with the test repository, so it must not find another GitHub sign-in. `gh` is asked last, because it also looks in the environment and the system's password store. Its output may hold a token and is discarded. */
export async function removeGitHubSignIn(hostsFile: string, gh: (args: string[]) => Promise<number>, platform = process.platform): Promise<void> {
  requireThrowawayGuest(process.env, platform);
  await rm(hostsFile, { force: true });
  if (await gh(["--version"]) !== 0) throw new Error("GitHub CLI doesn't run in the guest, so its sign-in can't be checked");
  const code = await gh(["auth", "token"]);
  if (code === 0) throw new Error("The guest still has a GitHub sign-in");
  if (code !== 1) throw new Error(`GitHub CLI didn't say whether the guest is signed in; it ended with ${code}`);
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
