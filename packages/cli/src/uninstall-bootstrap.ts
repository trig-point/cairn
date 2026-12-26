import { existsSync } from "node:fs";
import { chmod, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { INSTALL_RECEIPT_FILE_NAME, readReceipt } from "@cairn/contract/install-receipt";
import { BACKUP_GITHUB_SSH_HOST } from "@cairn/contract/config";
import { userPathEntriesInside } from "@cairn/host-service";
import { readOptionalText } from "./optional-text.ts";
import { contains, qualifyPath } from "./uninstall-files.ts";
import { type RetainedOwnership, removalGuard } from "./uninstall-state.ts";
import { runUninstallTool, uninstallCommandContext } from "./uninstall-command.ts";
import { createSetupCommandRunner } from "./setup-command-runner.ts";
import { hasCode } from "./setup-tool-platform.ts";

/** The keys `gh auth setup-git --hostname github.com` replaces, and the record of them that earlier installs left. */
export const GH_HELPER_KEYS = [`credential.https://${BACKUP_GITHUB_SSH_HOST}.helper`, `credential.https://gist.${BACKUP_GITHUB_SSH_HOST}.helper`] as const;
export const HELPER_RECORD = "git-credential-helpers.json";
/** What the bootstrap installed outside Cairn's folders (scripts/bootstrap-tools.mts installRecordPath). */
export const INSTALLS_RECORD = "bootstrap-installs.json";
const GH_HELPER = /^!.*\bgh(?:\.exe)?'? auth git-credential$/u;

/** The global Git config; `read` is undefined when git cannot be run. */
export type GitGlobalConfig = Readonly<{ checkEditable(protectedRoots: readonly string[], retained?: RetainedOwnership): Promise<void>; isRetained?(retained: RetainedOwnership): Promise<boolean>; read(key: string): Promise<string[] | undefined>; replace(key: string, values: readonly string[]): Promise<void> }>;
/** The Windows user Path entries inside a folder; with `remove` they are also taken out. */
export type UserPath = Readonly<{ entriesInside(root: string, remove: boolean): Promise<readonly string[]> }>;
/** What the bootstrap changed outside Cairn's own folders. `remaining` lines name what stays and keep a rerun from saying
 * nothing is left; `named` lines name setup's agent CLI PATH entries, which stay with the agent CLIs. `unresolvedHelpers` preserves records for helpers requiring manual restoration. */
export type BootstrapPlan = Readonly<{
  profiles: { path: string; lines: string[] }[]; userPath: { root: string; entries: readonly string[] } | undefined;
  helpers: { key: string; values: readonly string[]; after: readonly string[] }[]; unresolvedHelpers: string[]; remaining: string[]; named: string[];
}>;
/** `bin` is the launcher folder; `agentFolders` are the folders setup puts on PATH for the agent CLIs. */
type Inputs = Readonly<{ root: string; tools: string; bin: string; agentFolders: readonly string[]; removeAgentClis?: boolean; platform: NodeJS.Platform; profileFolders: readonly string[];
  protectedRoots: readonly string[]; retained?: RetainedOwnership | undefined; git: GitGlobalConfig; userPath: UserPath }>;

function gitEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const inherited = Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_") && !["HOME", "USERPROFILE", "XDG_CONFIG_HOME"].includes(name));
  return { ...Object.fromEntries(inherited), ...environment };
}

/** Git's exit code, or "missing" when there is no git; a launch that fails any other way (timeout, signal, access) throws. */
async function runGit(environment: NodeJS.ProcessEnv, argumentsList: readonly string[]): Promise<{ code: number | "missing"; stdout: string }> {
  try {
    const result = await runUninstallTool("git", argumentsList, gitEnvironment(environment));
    return { code: result.exitCode, stdout: result.stdout };
  } catch (error) {
    if (hasCode(error, "ENOENT")) return { code: "missing", stdout: "" };
    throw error;
  }
}

export function gitGlobalConfig(environment: NodeJS.ProcessEnv, run: typeof runGit = runGit): GitGlobalConfig {
  const configFile = async () => {
    const home = environment.HOME ?? environment.USERPROFILE;
    if (home === undefined) throw new Error("Git config home is unknown");
    const traditional = join(home, ".gitconfig");
    const xdg = join(environment.XDG_CONFIG_HOME ?? join(home, ".config"), "git", "config");
    const selected = environment.GIT_CONFIG_GLOBAL ?? (existsSync(traditional) || !existsSync(xdg) ? traditional : xdg);
    return existsSync(selected) ? await realpath(selected) : selected;
  };
  const checkEditable = async (protectedRoots: readonly string[], retained?: RetainedOwnership) => {
    const path = await configFile();
    if (await retained?.protects(path) || !await editable(path, protectedRoots)) throw new Error(`Kept ${path}: Git config is protected.`);
  };
  return {
    checkEditable,
    isRetained: async retained => retained.paths.length > 0 && await retained.protects(await configFile()),
    read: async (key) => {
      const result = await run(environment, ["config", "--global", "--get-all", key]);
      if (result.code === "missing") return undefined;
      if (result.code === 1) return [];
      if (result.code !== 0) throw new Error(`cannot read Git setting ${key}`);
      return result.stdout.replace(/\r?\n$/u, "").split(/\r?\n/u);
    },
    replace: async (key, values) => {
      await checkEditable([]);
      const path = await configFile();
      const original = await readOptionalText(path);
      const mode = original === undefined ? 0o600 : (await stat(path)).mode & 0o777;
      const staged = `${path}.lock`;
      await writeFile(staged, original ?? "", { mode, flag: "wx" });
      try {
        // Stage every value before replacing the config to preserve it on a failed add.
        const unset = await run(environment, ["config", "--file", staged, "--unset-all", key]);
        if (unset.code !== 0 && unset.code !== 5) throw new Error(`cannot change Git setting ${key}`);
        for (const value of values) if ((await run(environment, ["config", "--file", staged, "--add", key, value])).code !== 0) throw new Error(`cannot change Git setting ${key}`);
        await checkEditable([]);
        if (await readOptionalText(path) !== original) throw new Error(`Git config changed: ${path}`);
        await chmod(staged, mode);
        await rename(staged, path);
      } finally { await rm(staged, { force: true }); }
    },
  };
}

export const windowsUserPath: UserPath = {
  entriesInside: async (root, remove) => {
    const entries = await userPathEntriesInside(root, remove, createSetupCommandRunner(uninstallCommandContext()));
    if ("message" in entries) throw new Error(`${entries.step}: ${entries.message}`);
    return entries;
  },
};

/** The folders of an `export PATH='a':'b':"$PATH"` line, unquoted; undefined for any other shape. */
function pathSegments(line: string): string[] | undefined {
  let rest = /^export PATH=(.+):"\$PATH"$/u.exec(line)?.[1];
  const segments: string[] = [];
  while (rest !== undefined) {
    const segment = /^((?:'[^']*'|\\')+)(:|$)/u.exec(rest);
    if (segment === null) return undefined;
    segments.push(segment[1]!.replace(/'([^']*)'/gu, "$1").replaceAll("\\'", "'"));
    rest = segment[2] === "" ? undefined : rest.slice(segment[0].length);
  }
  return segments.length === 0 ? undefined : segments;
}

/** Legacy profile cleanup accepts only known bootstrap and agent folders. */
function cairnPathLine(line: string, inputs: Pick<Inputs, "tools" | "bin" | "agentFolders">): "cairn" | "agent" | "other" | undefined {
  const segments = pathSegments(line);
  if (segments === undefined) return line.startsWith("export PATH=") && line.includes(inputs.tools) ? "other" : undefined;
  const insideTools = (segment: string) => contains(inputs.tools, segment);
  const cairn = (segment: string) => segment === inputs.bin || insideTools(segment) || inputs.agentFolders.includes(segment);
  if (segments.some(insideTools)) return segments.every(cairn) ? "cairn" : "other";
  return segments.length === 1 && inputs.agentFolders.includes(segments[0]!) ? "agent" : undefined;
}

/** A profile Cairn may edit: not inside a checkout or login, and not reached through a link above it. */
async function editable(path: string, protectedRoots: readonly string[]): Promise<boolean> {
  try {
    await qualifyPath(path, protectedRoots);
    await (await removalGuard(protectedRoots))(path);
    return true;
  } catch { return false; }
}

async function planProfiles(inputs: Inputs, plan: BootstrapPlan): Promise<void> {
  const receipt = await readReceipt(join(inputs.root, INSTALL_RECEIPT_FILE_NAME)).catch(() => undefined);
  const recorded = receipt?.entries.filter((entry) => entry.kind === "line");
  const seen = new Set<string>();
  for (const folder of new Set(inputs.profileFolders)) for (const name of [".zprofile", ".bash_profile", ".bash_login", ".profile"]) {
    const profile = join(folder, name);
    if (await inputs.retained?.protects(profile)) continue;
    let text: string | undefined;
    try { text = await readOptionalText(profile); } catch {
      plan.remaining.push(`Kept ${profile}: PATH lines could not be checked.`);
      continue;
    }
    await planProfile(inputs, plan, profile, text, recorded, seen);
  }
}

async function planProfile(inputs: Inputs, plan: BootstrapPlan, profile: string, text: string | undefined,
  recorded: NonNullable<Awaited<ReturnType<typeof readReceipt>>>["entries"] | undefined, seen: Set<string>): Promise<void> {
  if (text !== undefined) {
    const target = await realpath(profile);
    if (seen.has(target)) return;
    seen.add(target);
  }
  const lines = text?.split("\n") ?? [];
  plan.named.push(...lines.filter((line) => cairnPathLine(line, inputs) === "agent")
    .map((line) => `Kept ${profile}: it holds the line setup added for the agent CLIs, ${line}; delete it by hand if you remove them.`));
  const found = lines.filter((line) => ["cairn", "other"].includes(cairnPathLine(line, inputs) ?? ""));
  if (found.length === 0) return;
  const target = await realpath(profile);
  const removable = await editable(target, inputs.protectedRoots) ? found.filter((line) => cairnPathLine(line, inputs) === "cairn" && (recorded === undefined || recorded.some((entry) => entry.kind === "line" && entry.path === profile && entry.text === line))) : [];
  if (removable.length > 0) plan.profiles.push({ path: target, lines: removable });
  plan.remaining.push(...found.filter((line) => !removable.includes(line) && !recorded?.some((entry) => entry.kind === "line" && entry.ownership === "shared" && entry.path === profile && entry.text === line)).map((line) => `Kept ${profile}: it holds the line Cairn added, ${line}; delete that line by hand.`));
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

async function helperRecord(root: string): Promise<{ before?: Record<string, unknown>; after?: Record<string, unknown> } | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readOptionalText(join(root, HELPER_RECORD)) ?? "null");
    return typeof parsed === "object" && parsed !== null ? parsed : undefined;
  } catch { return undefined; }
}

function helperRestoreNotice(key: string, before: unknown, message: string): string {
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const restore = strings(before) ? ` Recorded before: ${JSON.stringify(before)}. Restore with: git config --global --unset-all ${quote(key)}${before.map((value) => `; git config --global --add ${quote(key)} ${quote(value)}`).join("")}` : " Recorded before is unavailable; check your Git config manually.";
  return `Git helper ${key}: ${message}${restore}`;
}

async function planHelpers(inputs: Inputs, plan: BootstrapPlan): Promise<void> {
  if (inputs.retained !== undefined && await inputs.git.isRetained?.(inputs.retained)) return;
  const record = await helperRecord(inputs.root);
  const unchecked = (key: string, message: string) => {
    const before = record?.before?.[key];
    const notice = record === undefined ? message : helperRestoreNotice(key, before, message);
    plan.remaining.push(notice);
    if (record !== undefined) plan.unresolvedHelpers.push(notice);
  };
  for (const key of GH_HELPER_KEYS) {
    let current: string[] | undefined;
    try { current = await inputs.git.read(key); } catch (error) {
      unchecked(key, `The Git credential helper ${key} could not be checked: ${error instanceof Error ? error.message : String(error)}.`);
      continue;
    }
    if (current === undefined) {
      if (record !== undefined) unchecked(key, `Git helper ${key} unchecked: Git is unavailable.`);
      continue;
    }
    await planHelper(inputs, plan, record, key, current, unchecked);
  }
}

async function planHelper(inputs: Inputs, plan: BootstrapPlan, record: Awaited<ReturnType<typeof helperRecord>>, key: string,
  current: string[], unchecked: (key: string, message: string) => void): Promise<void> {
  const before = record?.before?.[key];
  const after = record?.after?.[key];
  if (strings(before) && strings(after) && JSON.stringify(after) === JSON.stringify(current)) {
    if (JSON.stringify(before) !== JSON.stringify(current)) {
      try { await inputs.git.checkEditable(inputs.protectedRoots, inputs.retained); }
      catch (error) { unchecked(key, error instanceof Error ? error.message : String(error)); return; }
      plan.helpers.push({ key, values: before, after });
    }
  } else if (strings(before) && strings(after) && JSON.stringify(before) !== JSON.stringify(current)) {
    unchecked(key, `Kept ${join(inputs.root, HELPER_RECORD)}: Git helper ${key} changed; restore it manually.`);
  } else if (current.some((value) => GH_HELPER.test(value))) {
    unchecked(key, `Kept the Git credential helper ${key}: no record shows setup set it. Remove it with: git config --global --unset-all ${key}`);
  }
}

/** Each package the bootstrap installed, named with its removal command; uninstall removes none of them. */
async function namedInstalls(root: string): Promise<string[]> {
  let record: { winget?: unknown; commandLineTools?: unknown };
  try { record = JSON.parse(await readOptionalText(join(root, INSTALLS_RECORD)) ?? "{}") as typeof record; } catch {
    return [`${join(root, INSTALLS_RECORD)} could not be read; installed packages are unknown.`];
  }
  const packages = strings(record.winget) ? record.winget.filter((id) => /^[A-Za-z0-9.-]+$/u.test(id)) : [];
  return [...packages.map((id) => `Kept ${id}: setup installed it for this user. Remove it with: winget uninstall --id ${id} --exact --scope user`),
    ...record.commandLineTools === true ? ["Kept the Command Line Tools: setup started their install. Remove them with: sudo rm -rf /Library/Developer/CommandLineTools"] : []];
}

export async function planBootstrap(inputs: Inputs): Promise<BootstrapPlan> {
  const plan: BootstrapPlan = { profiles: [], userPath: undefined, helpers: [], unresolvedHelpers: [], remaining: [], named: [] };
  if (inputs.platform === "win32") {
    await planWindowsPath(inputs, plan);
  } else await planProfiles(inputs, plan);
  await planHelpers(inputs, plan);
  plan.named.push(...await namedInstalls(inputs.root));
  return plan;
}

async function planWindowsPath(inputs: Inputs, plan: BootstrapPlan): Promise<void> {
  try {
    const entries = await inputs.userPath.entriesInside(inputs.root, false);
    if (entries.length > 0) Object.assign(plan, { userPath: { root: inputs.root, entries } });
  } catch (error) { plan.remaining.push(`User Path unchecked under ${inputs.root}: ${error instanceof Error ? error.message : String(error)}.`); }
  for (const folder of inputs.agentFolders) try {
    for (const entry of await inputs.userPath.entriesInside(folder, false)) {
      plan.named.push(inputs.removeAgentClis
        ? `Kept ${entry} in your user Path. Remove it in Environment Variables if you don't need it.`
        : `Kept ${entry} in your user Path: your agent CLIs are there.`);
    }
  } catch (error) { plan.remaining.push(`User Path unchecked under ${folder}: ${error instanceof Error ? error.message : String(error)}.`); }
}

/** For a run that cannot finish: the changes a finished uninstall would undo, named as kept. */
export function nameBootstrap(plan: BootstrapPlan | undefined): string[] {
  if (plan === undefined) return [];
  return [...plan.profiles.flatMap(({ path, lines }) => lines.map((line) => `Kept ${path}: it holds the line Cairn added, ${line}; delete that line by hand.`)),
    ...(plan.userPath?.entries ?? []).map((entry) => `Kept ${entry} in your user Path; remove it in Environment Variables.`),
    ...plan.helpers.map(({ key }) => `Kept the Git credential helper ${key}; a finished uninstall restores it.`)];
}

export function bootstrapWork(plan: BootstrapPlan | undefined): boolean {
  return plan !== undefined && (plan.profiles.length > 0 || plan.userPath !== undefined || plan.helpers.length > 0);
}

export function previewBootstrap(plan: BootstrapPlan | undefined): string[] {
  if (plan === undefined) return [];
  return [...plan.profiles.flatMap(({ path, lines }) => lines.map((line) => `Would remove the line Cairn added to ${path}: ${line}`)),
    ...(plan.userPath?.entries ?? []).map((entry) => `Would remove ${entry} from your user Path.`),
    ...plan.helpers.map(({ key, values }) => `Would ${values.length === 0 ? "remove" : "restore"} the Git credential helper ${key}.`)];
}

async function removeLines(path: string, lines: readonly string[]): Promise<void> {
  const text = await readOptionalText(path) ?? "";
  const kept = text.split("\n").filter((line) => !lines.includes(line)).join("\n");
  if (kept === text) return;
  const staged = join(dirname(path), `.${randomUUID()}.cairn-uninstall`);
  try {
    const mode = (await stat(path)).mode & 0o777;
    await writeFile(staged, kept, { mode, flag: "wx" });
    // The umask narrows writeFile's mode; the profile keeps its own.
    await chmod(staged, mode);
    await rename(staged, path);
  } finally { await rm(staged, { force: true }); }
}

async function applyProfiles(profiles: BootstrapPlan["profiles"], inputs: Pick<Inputs, "protectedRoots" | "retained">, print: (line: string) => void): Promise<void> {
  for (const { path, lines } of profiles) {
    if (await inputs.retained?.protects(path)) continue;
    if (!await editable(path, inputs.protectedRoots)) throw new Error(`profile changed during uninstall: ${path}`);
    await removeLines(path, lines);
    print(`Removed the line Cairn added to ${path}.`);
  }
}

export async function applyBootstrap(plan: BootstrapPlan | undefined, inputs: Pick<Inputs, "git" | "userPath" | "protectedRoots" | "retained">, print: (line: string) => void): Promise<void> {
  if (plan === undefined) return;
  await applyProfiles(plan.profiles, inputs, print);
  if (plan.userPath !== undefined) for (const entry of await inputs.userPath.entriesInside(plan.userPath.root, true)) print(`Removed ${entry} from your user Path.`);
  for (const { key, values, after } of plan.helpers) {
    try {
      if (inputs.retained !== undefined && await inputs.git.isRetained?.(inputs.retained)) break;
      await inputs.git.checkEditable(inputs.protectedRoots, inputs.retained);
      if (JSON.stringify(await inputs.git.read(key)) !== JSON.stringify(after)) throw new Error(`Git helper changed: ${key}`);
      await inputs.git.replace(key, values);
      if (JSON.stringify(await inputs.git.read(key)) !== JSON.stringify(values)) throw new Error(`Git setting ${key} did not take its restored value`);
      print(`${values.length === 0 ? "Removed" : "Restored"} the Git credential helper ${key}.`);
    } catch (error) {
      const message = helperRestoreNotice(key, values, error instanceof Error ? error.message : String(error));
      plan.unresolvedHelpers.push(message);
      plan.remaining.push(message);
      print(message);
    }
  }
}
