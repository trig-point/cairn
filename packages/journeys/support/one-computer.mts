import { existsSync } from "node:fs";
import { appendFile, rm } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import type { AgentCliResolution } from "@cairn/host-service";
import type { InstallPlatform } from "./install-stage-receipts.mts";

type GuestCommand = (program: string, args: string[]) => Promise<unknown>;

const ACCOUNTS = ["claude", "codex", "gemini"] as const;
export type Account = typeof ACCOUNTS[number];
const OUTCOMES = ["passed", "failed", "not tested", "not built yet"] as const;
export type Part = { part: string; outcome: typeof OUTCOMES[number]; detail?: string };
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
  if (account !== undefined && !environment.CAIRN_PRODUCT_BROWSER_FAILURE) throw new Error("A one-computer run needs CAIRN_PRODUCT_BROWSER_FAILURE, which turns the agent checks on");
  return account;
}

/** Names both accounts when a later part of the run gets a different one than the run started with. */
export function otherAccount(chosen: Account | undefined, part: string, environment = process.env): string | undefined {
  const given = oneComputerAccount(environment), name = (account: Account | undefined) => account === undefined ? "no account" : `the account ${account}`;
  return given === chosen ? undefined : `${part} has ${name(given)}, but this run started with ${name(chosen)}`;
}

/** The steps of the day, in order, each with what it says until a run records more. CAI-7465 and CAI-7466 fill them. */
// The page can't take the key without a web address; CAI-7554 opens Settings at the computer's own.
const DAY_STEPS: readonly (readonly [string, Part["outcome"], string?])[] = [["page opened", "not tested"],
  ["GitHub key entered in Settings", "not built yet", "CAI-7554"], ["GitHub key saved", "not tested"], ["agent started on the page", "not tested"],
  ["file changed and committed", "not tested"], ["pull request opened", "not tested"], ["review", "not built yet"], ["board", "not built yet"],
  ["ledger answer", "not built yet"]];
export const dayFile = "one-computer.json";
/** The guest's private file with the test repository's key; only the day reads it. */
export const DAY_KEY_FILE = "one-computer.key";
const DAY_KEY = "CAIRN_ONE_COMPUTER_GITHUB_KEY";
let taken: string | undefined;
/** The key, if the run has one, for what must never be published. */
export const takenDayKeys = (): string[] => [takeDayKey()].filter(key => key !== undefined);
/** Takes the key out of the environment on first use, so that no program started afterwards inherits it. */
export function takeDayKey(environment = process.env): string | undefined {
  taken = environment[DAY_KEY] || taken;
  delete environment[DAY_KEY];
  return taken;
}
/** The stage "one-computer" of both drivers. `detail` says why a step that exists wasn't tested. */
export const dayParts = (detail?: string): Part[] => DAY_STEPS.map(([part, outcome, why]) => {
  const said = outcome === "not tested" ? detail : why;
  return { part, outcome, ...said ? { detail: said } : {} };
});
export const dayOutcome = (parts: Part[]): string => parts.map(({ part, outcome, detail }) => `${part}: ${outcome}${detail ? ` (${detail})` : ""}`).join("; ");

const isPart = (value: unknown): value is Part => {
  const { part, outcome, detail = "-" } = (value ?? {}) as Record<string, unknown>;
  return [part, detail].every(text => typeof text === "string" && /^[\w ,.'-]{1,120}$/u.test(text)) && OUTCOMES.some(name => name === outcome);
};
export const parseParts = (value: unknown): Part[] | undefined => Array.isArray(value) && value.length > 0 && value.every(isPart) ? value : undefined;

const stageParts = [["install", "setup"], ["machine-check", "agent started and stopped"], ["journey", "agent started by command"], ["browser", "agent answered in the browser"]] as const;
/** What the results job expects of each system; it names every part that a record leaves out. */
export const requiredParts: readonly string[] = [...stageParts.map(([, part]) => part), ...dayParts().map(({ part }) => part)];
/** Hands one system's result to the results job, as a job output. A part that left nothing is marked as not tested. */
export async function recordSystem(platform: InstallPlatform, stage: (name: string) => Part["outcome"] | undefined, day: Part[] | undefined, environment = process.env): Promise<void> {
  const { GITHUB_RUN_ID: run, GITHUB_RUN_ATTEMPT: attempt, CAIRN_INSTALL_BUILD: build, GITHUB_OUTPUT: output } = environment, account = oneComputerAccount(environment);
  if (!account || !run || !attempt || !build || !output) throw new Error("The one-computer result has no account, run, build or output");
  const parts = [...stageParts.map(([name, part]): Part => ({ part, outcome: stage(name) ?? "not tested" })),
    ...day ?? dayParts("no result")];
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

/** Every folder where gh may keep its sign-in, first the one that this process uses. A lane without a repository can be sent to another one. */
export const gitHubFolders = (home: string, env = process.env): string[] => [env.GH_CONFIG_DIR, env.XDG_CONFIG_HOME && join(env.XDG_CONFIG_HOME, "gh"),
  env.APPDATA && join(env.APPDATA, "GitHub CLI"), join(home, ".config/gh")].filter((folder): folder is string => Boolean(folder));

/** `exitCode` is null when a signal ended the program. */
type SignInProbe = (program: "gh" | "git", args: string[], options: { env: NodeJS.ProcessEnv; input?: string }) => Promise<{ exitCode: number | null; stderr: string }>;

/** An agent in a one-computer run works only with the test repository, so it must not find another GitHub sign-in. gh and git are asked last, because they also look in the environment and the system's password store. What they print may hold a token and is discarded. */
export async function removeGitHubSignIn(home: string, probe: SignInProbe, platform = process.platform): Promise<void> {
  requireThrowawayGuest(process.env, platform);
  const folders = [...new Set(gitHubFolders(home))];
  const outside = folders.find(folder => /^\.\.|^[A-Za-z]:|^\//u.test(relative(home, folder)));
  if (outside !== undefined) throw new Error(`gh's folder ${outside} is outside the guest's home folder`);
  for (const folder of folders) await rm(join(folder, "hosts.yml"), { force: true });
  // Git's own answer leaves these files out; its downloads read them later.
  for (const name of [".netrc", "_netrc"]) if (existsSync(join(home, name))) throw new Error(`The guest has a ${name}, which git may sign in with`);
  if ((await probe("gh", ["--version"], { env: process.env })).exitCode !== 0) throw new Error("GitHub CLI doesn't run in the guest, so its sign-in can't be checked");
  for (const folder of folders) {
    const { exitCode } = await probe("gh", ["auth", "token"], { env: { ...process.env, GH_CONFIG_DIR: folder } });
    if (exitCode === 0) throw new Error("The guest still has a GitHub sign-in");
    if (exitCode !== 1) throw new Error(`GitHub CLI didn't say whether the guest is signed in; it ended with ${exitCode ?? "a signal"}`);
  }
  const { GITHUB_HOST } = await import("@cairn/contract/config");
  const git = await probe("git", ["credential", "fill"], { input: `protocol=https\nhost=${GITHUB_HOST}\n\n`,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", GIT_ASKPASS: "", LC_ALL: "C" } });
  if (git.exitCode === 0) throw new Error("Git in the guest still has a GitHub sign-in");
  // A broken git setup ends with 128 too.
  if (git.exitCode !== 128 || !/could not read (?:Username|Password)/u.test(git.stderr)) throw new Error(`Git didn't say whether the guest is signed in; it ended with ${git.exitCode ?? "a signal"}`);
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
