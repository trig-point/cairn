import { resolveAgentCliInLoginShell, runResolvedAgentCli, type AgentCliResolver } from "@cairn/host-service";
import { readFile, stat } from "node:fs/promises";
import { dirname, join, posix, win32 } from "node:path";
import { readOptionalText } from "./optional-text.ts";
import { isDeepStrictEqual } from "node:util";
import { parseExistingConfig, resolveConfigFilePath, resolveFleetStatePath, type ConfigEnvironment } from "@cairn/contract/config";
import { readClaudeCorpusDefinition } from "./mcp-install.ts";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { claudeTarget, configFile, readRegistrationRecord, registeredEntry, switchedOff } from "./mcp-registration-record.ts";
import { captureLoggedToolProcess } from "./setup-tool-process.ts";
import { redactCommandText } from "./command-redaction.ts";
import { createSetupCliResolver } from "./setup-command-runner.ts";
import { shellCommandLine } from "./setup-tool-platform.ts";
import { checkInstallReceipt, markInstallReceipt, receiptSite, recordInstallWrite } from "./install-receipt-writes.ts";
import { rootBefore, type PathRules } from "./release-paths.ts";
import { McpRegistrationFailed, SetupCancelled, SetupStepFailed, publicSetupFailureReason } from "./setup-types.ts";
import type { SetupAnswers } from "./setup-answer-schema.ts";
import { SETUP_AGENTS, setupAgents, type SetupAgent } from "./setup-agent-types.ts";
import type { SetupContext, SetupStep, SetupCheck } from "./setup-runner.ts";
import type { ToolProcessResult } from "./setup-tool-process-types.ts";
import { admissionClock } from "./admission-probe.ts";
import { bindInstallProgress, installWait, type InstallProgress } from "./install-progress.ts";

type Agent = SetupAgent;
type McpContext = SetupContext<Pick<SetupAnswers, "nodeId">>;
/** Where a registration's `XDG_CONFIG_HOME` and `XDG_STATE_HOME` are judged: the agent's environment and its platform's path rules. */
export type ConfigScope = Readonly<{ environment: ConfigEnvironment; platform: NodeJS.Platform }>;
export type SetupMcpInvocation = { command: string; args: readonly string[]; env: Readonly<Record<string, string>> };
type Execute = (context: McpContext, agent: Agent | "cairn", args: readonly string[], signal: AbortSignal) => Promise<ToolProcessResult>;
const NAME = "cairn-corpus";
const SERVER_BUNDLE = ["packages", "mcp", "dist", "server.mjs"];

/** The lookup confirmed there is no such CLI, which is not a failure to look. */
class AgentNotInstalled extends Error {}

/** Gemini's entry is read from its file, so a missing agy shows only when it is written. */
function agyMissing(agent: Agent, error: unknown): boolean {
  return agent === "gemini" && (error instanceof AgentNotInstalled || error instanceof Error && agyMissing(agent, error.cause));
}

async function execute(context: McpContext, agent: Agent | "cairn", args: readonly string[], signal: AbortSignal): Promise<ToolProcessResult> {
  const tool = { ...context, signal, architecture: process.arch };
  if (agent === "cairn") return captureLoggedToolProcess(tool, process.execPath,
    [join(context.repositoryRoot, "packages/cli/dist/bin.js"), ...args], context.environment);
  const lookup = await createSetupCliResolver(tool, undefined, "direct")(SETUP_AGENTS[agent].command);
  if (!lookup.found) throw lookup.absent === true ? new AgentNotInstalled(lookup.detail) : new Error(lookup.detail);
  return runResolvedAgentCli(lookup, args, context.platform,
    (program, argv, environment) => captureLoggedToolProcess(tool, program, argv, environment));
}

/** The line that states a CLI's error, which can echo arguments and environment values. `cairn` writes it after its progress lines. */
function safeLine(text: string, environment: McpContext["environment"], last = false): string {
  let safe = text;
  const values = Object.values(environment).filter((value): value is string => value !== undefined && value.length >= 6);
  for (const value of values.sort((left, right) => right.length - left.length)) {
    safe = safe.replaceAll(value, "[redacted]").replaceAll(JSON.stringify(value).slice(1, -1), "[redacted]");
  }
  const lines = redactCommandText(safe).replace(/\b([A-Z][A-Z0-9_]+)=\S+/gu, "$1=[redacted]").split(/\r?\n/u)
    .map(line => line.trim()).filter(line => line !== "" && !/^(?:at |WARNING:|\(node:\d+\)|\(Use `node)/u.test(line));
  return (last ? lines.at(-1) : lines[0])?.slice(0, 200) ?? "no error text";
}
/** Runs one agent CLI call and names the agent, the call, its exit code and its error when it fails. */
async function call(run: Execute, context: McpContext, agent: Agent, step: "remove" | "add" | "read-back", args: readonly string[], signal: AbortSignal): Promise<ToolProcessResult> {
  const viaCairn = args[1] === "install";
  const name = `${agent} MCP ${viaCairn ? "cairn mcp install" : step}`;
  let result: ToolProcessResult;
  try { result = await run(context, viaCairn ? "cairn" : agent, args, signal); }
  catch (error) {
    if (error instanceof SetupCancelled || signal.aborted) throw error;
    // A deadline's message repeats the call's arguments, so it is cleaned like the CLI's own output.
    throw new SetupStepFailed(`${name} failed: ${safeLine(error instanceof Error ? error.message : "", context.environment)}`, { cause: error });
  }
  const incomplete = step === "read-back" && (result.outputIncomplete === true || result.outputLimitExceeded === true);
  if (result.exitCode === 0 && !incomplete) return result;
  throw new SetupStepFailed(`${name} failed (exit ${result.exitCode}): ${safeLine(result.stderr.trim() || result.stdout, context.environment, viaCairn)}`);
}
/** The release folder of a registration that launches Cairn's bundle; other paths are not printed. */
function releaseOf(args: unknown, paths: PathRules): string | undefined {
  const server: unknown = Array.isArray(args) ? args.at(-1) : undefined;
  return typeof server === "string" ? rootBefore(server, SERVER_BUNDLE, paths) : undefined;
}

async function installedConfig(context: McpContext) {
  const path = resolveConfigFilePath(context.environment);
  return parseExistingConfig(await readFile(path, "utf8"), path);
}

/** Only a macOS host registers Claude through `cairn mcp install`; a member has no publisher config and registers the bundle directly. */
async function viaMux(context: McpContext, agent: Agent): Promise<boolean> {
  if (agent !== "claude" || context.platform !== "darwin") return false;
  return (await installedConfig(context)).sidecar.fleet !== undefined;
}

async function desired(context: McpContext, agent: Agent, keepSpelling = false): Promise<SetupMcpInvocation> {
  if (await viaMux(context, agent)) return (await readClaudeCorpusDefinition({ ...context, architecture: process.arch })).registration;
  const config = await installedConfig(context);
  if (config.daemon.nodeId !== context.answers.nodeId) throw new Error("Installed node differs");
  const launch = config.connector?.corpusMcpHost;
  const paths = context.platform === "win32" ? win32 : posix;
  if (launch === undefined || !paths.isAbsolute(launch.nodePath) || !paths.isAbsolute(launch.serverPath)) throw new Error("Corpus MCP launch missing");
  const env = pinnedFolders(context.environment);
  return { command: launch.nodePath, args: [launch.serverPath], env: withoutDefaultFolders(env, context, keepSpelling ? ["XDG_STATE_HOME"] : undefined) };
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Invalid MCP response");
  return value as Record<string, unknown>;
}
function namedEntries(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw new Error("Invalid MCP list");
  return value.map(item => {
    const entry = record(item);
    if (typeof entry.name !== "string" || entry.name.length === 0) throw new Error("Invalid MCP name");
    return entry;
  });
}
function plainStdio(actual: Record<string, unknown>): boolean {
  return (actual.type === undefined || actual.type === "stdio") && (actual.cwd === undefined || actual.cwd === null)
    && (actual.env_vars === undefined || isDeepStrictEqual(actual.env_vars, []));
}
const FOLDER_FILES = {
  XDG_CONFIG_HOME: resolveConfigFilePath,
  XDG_STATE_HOME: (environment: ConfigEnvironment) => resolveFleetStatePath(undefined, environment),
};
const FOLDERS = ["XDG_CONFIG_HOME", "XDG_STATE_HOME"] as const;
/** The folders the MCP server must share with this machine's Cairn; an agent CLI does not pass its own environment on. */
export function pinnedFolders(environment: ConfigEnvironment): Record<string, string> {
  return Object.fromEntries(FOLDERS.flatMap(name => environment[name] === undefined ? [] : [[name, environment[name]]]));
}
/** Drops each folder variable that names the same file the omitted variable resolves to. */
function withoutDefaultFolders<Env>(env: Env, context: ConfigScope, folders: readonly (keyof typeof FOLDER_FILES)[] = FOLDERS): Env {
  if (typeof env !== "object" || env === null) return env;
  const kept = { ...env } as Record<string, unknown>;
  for (const name of folders) {
    const configured = kept[name];
    if (typeof configured !== "string") continue;
    try {
      // The resolvers read an empty variable as unset.
      const [explicit, omitted] = [configured, ""].map(value => FOLDER_FILES[name]({ ...context.environment, [name]: value }));
      if (explicit === omitted) delete kept[name];
    } catch { return env; }
  }
  return kept as Env;
}
function sameEnv(actual: unknown, expected: SetupMcpInvocation["env"], context?: ConfigScope): boolean {
  // TOML tables have null prototypes; ownership depends on their environment entries.
  const plain = typeof actual === "object" && actual !== null && Object.getPrototypeOf(actual) === null ? { ...actual } : actual;
  return context === undefined ? isDeepStrictEqual(plain, expected)
    : isDeepStrictEqual(withoutDefaultFolders(plain, context), withoutDefaultFolders(expected, context));
}
function matches(value: unknown, expected: SetupMcpInvocation, context?: ConfigScope): boolean {
  const actual = record(value);
  return plainStdio(actual) && actual.command === expected.command
    && isDeepStrictEqual(actual.args, expected.args) && sameEnv(actual.env ?? {}, expected.env, context);
}

function cairnLaunch(command: unknown, args: unknown, paths: PathRules): boolean {
  return typeof command === "string" && paths.isAbsolute(command) && /^node(?:\.exe)?$/iu.test(paths.basename(command))
    && Array.isArray(args) && args.length === 1 && typeof args[0] === "string" && rootBefore(args[0], SERVER_BUNDLE, paths) !== undefined;
}
/** Cairn's node-and-bundle registration with `env`, whichever release its node and server paths name; throws on a non-object. With `context`, a default folder variable equals an omitted one. */
export function cairnShaped(value: unknown, env: SetupMcpInvocation["env"], paths: PathRules, context?: ConfigScope): boolean {
  const actual = record(value);
  // An earlier Cairn left XDG_STATE_HOME out.
  const earlier = Object.fromEntries(Object.entries(env).filter(([name]) => name !== "XDG_STATE_HOME"));
  return plainStdio(actual) && [env, earlier].some(expected => sameEnv(actual.env ?? {}, expected, context)) && cairnLaunch(actual.command, actual.args, paths);
}
/** Cairn's node-and-bundle registration pointing to an earlier release's node or server path. */
function stale(value: unknown, expected: SetupMcpInvocation, context: McpContext): boolean {
  const paths = context.platform === "win32" ? win32 : posix;
  return cairnShaped(value, expected.env, paths, context) && cairnLaunch(expected.command, expected.args, paths);
}
/** The mcp-mux registration written and recorded by an earlier build's `cairn mcp install`; a macOS member replaces it with the bundle (CAI-4008) and a host with today's launch. */
async function earlierMux(value: unknown, context: McpContext): Promise<boolean> {
  if (context.platform !== "darwin") return false;
  const saved = await readRegistrationRecord(join(resolveHostInstallPaths(context.environment, context.answers.nodeId).cairnState, "mcp-registration.json"));
  // Only a committed write is Cairn's. A pending proposal may name a registration it refused to adopt.
  return saved?.owned?.claudeTarget === claudeTarget(context.environment) && matches(value, saved.owned.registration);
}

function addArgs(agent: Agent, definition: SetupMcpInvocation): string[] {
  const environmentArgs = Object.entries(definition.env).flatMap(([name, value]) => [agent === "claude" ? "-e" : "--env", `${name}=${value}`]);
  const launch = ["--", definition.command, ...definition.args];
  // agy takes its options only before the server's name.
  if (agent === "gemini") return ["mcp", "add", ...environmentArgs, NAME, ...launch];
  return [...(agent === "codex" ? ["mcp", "add", NAME] : ["mcp", "add", "--scope", "user", NAME]), ...environmentArgs, ...launch];
}
export function removeArgs(agent: Agent): string[] {
  return agent === "claude" ? ["mcp", "remove", "--scope", "user", NAME] : ["mcp", "remove", NAME];
}
/** The command a person can run for an agent's MCP call. */
export function agentCommand(agent: Agent, args: readonly string[]): string[] {
  return [SETUP_AGENTS[agent].command, ...args];
}

function namedServer(servers: unknown): unknown {
  return servers === undefined ? undefined : record(servers)[NAME];
}
async function present(path: string): Promise<boolean> {
  try { await stat(path); return true; }
  catch (error) { if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return false; throw error; }
}
/** Claude keys local entries by the git root, or by the working directory outside a repository. */
async function claudeProjectKey(start: string): Promise<string> {
  for (let directory = start; ; directory = dirname(directory)) {
    if (await present(join(directory, ".git"))) return directory;
    if (dirname(directory) === directory) return start;
  }
}
/** Claude reads `.mcp.json` from the working directory and every parent. */
async function inProjectFile(start: string): Promise<boolean> {
  for (let directory = start; ; directory = dirname(directory)) {
    const text = await readOptionalText(join(directory, ".mcp.json"));
    if (text !== undefined && namedServer(record(JSON.parse(text)).mcpServers) !== undefined) return true;
    if (dirname(directory) === directory) return false;
  }
}

/** `stale` says what of the earlier registration is still there. */
type Reading = Readonly<{ check: SetupCheck; stale?: string; releases?: string; uninstalled?: true }>;
/** Adds the registration, or replaces an earlier release's. */
async function write(run: Execute, context: McpContext, agent: Agent, add: string[], replacing: boolean, readBack: () => Promise<Reading>, signal: AbortSignal): Promise<void> {
  const replaceFailed = async (error: SetupStepFailed): Promise<never> => {
    // Read again, because a failed call may still have changed the registration.
    const left = await readBack();
    if (left.stale === undefined) throw error;
    throw new SetupStepFailed(`${error.message}\n${left.stale} ${left.releases ?? ""}`.trim(), { cause: error });
  };
  // agy's add replaces the entry, so a failed call loses nothing.
  const removing = replacing && agent !== "gemini";
  if (removing) {
    try { await call(run, context, agent, "remove", removeArgs(agent), signal); }
    catch (error) {
      if (!(error instanceof SetupStepFailed)) throw error;
      await replaceFailed(error);
    }
  }
  try { await call(run, context, agent, "add", add, signal); }
  catch (error) {
    if (!replacing || !(error instanceof SetupStepFailed)) throw error;
    if (!removing) return await replaceFailed(error);
    throw new SetupStepFailed(`${error.message}\n${agent} MCP ${NAME} was removed and not added back. Run: ${shellCommandLine(context.platform, agentCommand(agent, add))}`, { cause: error });
  }
}
/** Why a repoint's read-back is not this release, or nothing when it is. */
function readBackFailure(agent: Agent, left: Reading, print: (line: string) => void): string | undefined {
  // The write worked, so a registration that cannot be read back is reported without failing the install.
  if (left.check.state === "unknown") return void print(`${agent} MCP registered, but could not be read back: ${left.check.reason}`);
  if (left.check.state === "done-and-ours") return undefined;
  if ("reason" in left.check) return left.check.reason;
  return left.stale !== undefined ? [`${agent} MCP read-back does not match.`, left.releases, left.stale].filter(Boolean).join(" ")
    : `${agent} MCP read-back found no registration.`;
}

function userHome(context: ConfigScope): string | undefined {
  const environment: NodeJS.ProcessEnv = context.environment;
  return context.platform === "win32" ? environment.USERPROFILE ?? environment.HOME : environment.HOME;
}

/** Reads Gemini's entry from agy's file, since `agy mcp list` shows no arguments. The file can hold keys, so only its path is reported. */
async function geminiReading(context: McpContext, matching: (entry: unknown) => Promise<Reading>): Promise<Reading> {
  const home = userHome(context);
  if (home === undefined) throw new SetupStepFailed("Home directory missing.");
  const file = configFile("gemini", {}, home);
  const entry = await registeredEntry("gemini", file)
    .catch((error: unknown) => {
      const why = error instanceof Error && error.name === "SyntaxError" ? " It must be JSON without comments." : "";
      throw new SetupStepFailed(`Cannot read gemini MCP ${NAME} in ${file}.${why}`, { cause: error });
    });
  if (entry === undefined) return { check: { state: "absent" } };
  const shown = (args: readonly string[]) => shellCommandLine(context.platform, agentCommand("gemini", args));
  // agy's add would switch it on again.
  if (switchedOff("gemini", record(entry))) return { check: { state: "conflicting", reason: `gemini MCP ${NAME} is switched off in ${file}. Switch it on with: ${shown(["mcp", "enable", NAME])}` } };
  const found = await matching(entry);
  return found.check.state !== "conflicting" ? found
    : { check: { ...found.check, reason: `${found.check.reason} It is in ${file}. Remove it with: ${shown(removeArgs("gemini"))}` } };
}

/** Whether Codex's own file holds, or may hold, the entry. The file can hold keys, so nothing from it is reported. */
async function codexMayBeRegistered(context: McpContext): Promise<boolean> {
  const environment: NodeJS.ProcessEnv = context.environment;
  const home = userHome(context);
  if (home === undefined) return true;
  return await registeredEntry("codex", configFile("codex", environment, home)).catch((error: unknown) => error) !== undefined;
}

type ClaudeSaved = Readonly<{ scope: "local" | "project" | "user"; registration: unknown } | { scope: "none" }>;
/** Reads the saved entry Claude would resolve (local, then user, then project, as Claude Code 2.1.327 reports it) without starting the server. */
async function claudeRegistration(context: ConfigScope): Promise<ClaudeSaved> {
  const environment: NodeJS.ProcessEnv = context.environment;
  const home = environment.CLAUDE_CONFIG_DIR ?? userHome(context);
  const paths = context.platform === "win32" ? win32 : posix;
  if (home === undefined || !paths.isAbsolute(home)) throw new Error("Claude profile missing");
  const text = await readOptionalText(paths.join(home, ".claude.json"));
  const user = text === undefined ? {} : record(JSON.parse(text));
  // The agent CLI runs in this process's working directory, so Claude resolves the same project.
  const key = await claudeProjectKey(process.cwd());
  const projects = user.projects === undefined ? {} : record(user.projects);
  const project = projects[key] ?? projects[key.replaceAll("\\", "/")];
  const local = project === undefined ? undefined : namedServer(record(project).mcpServers);
  if (local !== undefined) return { scope: "local", registration: local };
  const registration = namedServer(user.mcpServers);
  if (registration !== undefined) return { scope: "user", registration };
  return await inProjectFile(process.cwd()) ? { scope: "project", registration: undefined } : { scope: "none" };
}

export function missingMcpRegistrationWarning(agent: Agent, machine?: string): string {
  const { name } = SETUP_AGENTS[agent];
  const where = machine === undefined ? "" : ` on ${machine}`;
  return `Warning: ${name} lacks ${NAME}${where}. Run cairn setup and select ${name}.`;
}

async function windowsApplicationExists(path: string): Promise<boolean> {
  try { return (await stat(path)).isFile(); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw new Error("Cannot check Windows application", { cause: error });
  }
}

async function agentCliPresent(context: ConfigScope, command: string, signal: AbortSignal, resolveCli: AgentCliResolver | undefined,
  applicationExists: typeof windowsApplicationExists): Promise<boolean> {
  const environment: NodeJS.ProcessEnv = context.environment;
  if (resolveCli !== undefined || context.platform !== "win32") {
    const lookup = await (resolveCli === undefined ? resolveAgentCliInLoginShell(command, undefined, environment, signal) : resolveCli(command));
    if (lookup.found) return true;
    if (lookup.absent === true) return false;
    throw new Error("CLI lookup failed", { cause: lookup });
  }
  const path = Object.entries(environment).find(([key]) => key.toUpperCase() === "PATH")?.[1];
  if (path === undefined) throw new Error("PATH is unavailable");
  for (const directory of path.split(win32.delimiter).filter(entry => win32.isAbsolute(entry))) {
    for (const suffix of [".com", ".exe", ".bat", ".cmd"]) {
      signal.throwIfAborted();
      if (await applicationExists(win32.join(directory, command + suffix))) return true;
    }
  }
  return false;
}

export async function missingMcpRegistrationWarnings(context: ConfigScope, signal: AbortSignal,
  agents = setupAgents, resolveCli?: AgentCliResolver, applicationExists = windowsApplicationExists): Promise<string[]> {
  const home = userHome(context);
  if (home === undefined) return [];
  const environment: NodeJS.ProcessEnv = context.environment;
  const warnings = await Promise.all(agents.map(async agent => {
    const { name, command } = SETUP_AGENTS[agent];
    let missing: boolean;
    try {
      missing = agent === "claude" ? (await claudeRegistration(context)).scope === "none"
        : await registeredEntry(agent, configFile(agent, environment, home)) === undefined;
    } catch (error) {
      signal.throwIfAborted();
      return publicSetupFailureReason(error, `Could not check ${name} MCP registration.`);
    }
    if (!missing) return undefined;
    try {
      return await agentCliPresent(context, command, signal, resolveCli, applicationExists) ? missingMcpRegistrationWarning(agent) : undefined;
    } catch (error) {
      signal.throwIfAborted();
      return publicSetupFailureReason(error, `Warning: Could not check whether ${name} is installed.`);
    }
  }));
  signal.throwIfAborted();
  return warnings.filter(line => line !== undefined);
}

function mcpSteps(run: Execute, progress: InstallProgress): SetupStep<SetupAnswers>[] {
  return registrations(run).map(({ agent, inspect, apply }) => ({
    id: `setup-mcp-${agent}`, applies: context => context.answers.agents.includes(agent),
    check: (context, signal) => installWait({ progress, signal }, `checking ${agent} MCP`, admissionClock, async () => (await inspect(context, signal)).check),
    action: (context, _handoffs, signal) => installWait({ progress, signal }, `registering ${agent} MCP`, admissionClock, () => apply(context, signal)),
  }));
}

const mcpSite = (context: McpContext) => receiptSite(context.environment, context.platform, "setup");

function registrations(run: Execute, keepSpelling = false) {
  return (["claude", "codex", "gemini"] as const).map(agent => {
    const unknown: SetupCheck = { state: "unknown", reason: `Cannot check ${agent} MCP ${NAME}.` };
    const conflict: SetupCheck = { state: "conflicting", reason: `${agent} MCP ${NAME} differs.` };
    // A registration written but not recorded; its read-back stays unknown so the runner cannot report it as done.
    let recordFailure: string | undefined;
    /** Records a registration only once its write is confirmed; it is an entry in the agent's own config, so it is shared (CAI-3300). */
    const recorded = async (context: McpContext): Promise<void> => {
      // The previous release cannot read a receipt line for Gemini; uninstall finds the entry in agy's own file.
      if (agent === "gemini") return;
      try { await recordInstallWrite(mcpSite(context), { kind: "mcp", cli: agent, name: NAME }, "shared"); }
      catch (error) {
        recordFailure = `Registered ${agent} MCP ${NAME} but could not record it. Remove it with: ${shellCommandLine(context.platform, agentCommand(agent, removeArgs(agent)))}`;
        throw new SetupStepFailed(recordFailure, { cause: error });
      }
    };
    // A stale registration reads as absent, so the action repoints it.
    const matching = async (context: McpContext, value: unknown, expected: SetupMcpInvocation): Promise<Reading> => {
      // The mux definition carries its scope in its arguments, so its env must match exactly.
      if (!matches(value, expected, agent === "claude" && await viaMux(context, agent) ? undefined : context)) {
        const ours = stale(value, expected, context) || (agent === "claude" && await earlierMux(value, context));
        const paths = context.platform === "win32" ? win32 : posix;
        const [wanted, found] = [releaseOf(expected.args, paths), releaseOf(record(value).args, paths)];
        const release = wanted === undefined || found === undefined || wanted === found ? undefined : `Expected release ${wanted}, found ${found}.`;
        const differs = release === undefined ? conflict : { ...conflict, reason: `${agent} MCP ${NAME} differs. ${release}` };
        if (!ours) return { check: differs };
        // An earlier mux registration differs in form, so only the release or a Cairn launch's Node path is named.
        const still = release !== undefined ? "It still names the earlier release."
          : record(value).command !== expected.command && stale(value, expected, context) ? "It still names the earlier Node path."
          : "The earlier registration is still there.";
        return { check: { state: "absent" }, stale: still, ...(release === undefined ? {} : { releases: release }) };
      }
      return { check: { state: "done-and-ours" } };
    };
    const inspect = async (context: McpContext, signal: AbortSignal): Promise<Reading> => {
      if (recordFailure !== undefined) return { check: { state: "unknown", reason: recordFailure } };
      try {
        if (agent === "claude") {
          // `claude mcp get` starts the server to report its health, which can outlast the setup ceiling (CAI-4063).
          const saved = await claudeRegistration(context);
          if (saved.scope === "none") return { check: { state: "absent" } };
          return saved.scope === "user" ? await matching(context, saved.registration, await desired(context, agent, keepSpelling)) : { check: conflict };
        }
        if (agent === "gemini") return await geminiReading(context, async entry => matching(context, entry, await desired(context, agent, keepSpelling)));
        const result = await call(run, context, agent, "read-back", ["mcp", "list", "--json"], signal);
        const found = namedEntries(JSON.parse(result.stdout)).filter(item => item.name === NAME);
        if (found.length === 0) return { check: { state: "absent" } };
        if (found.length !== 1) return { check: conflict };
        const item = record(found[0]);
        return item.enabled === true ? await matching(context, item.transport, await desired(context, agent, keepSpelling)) : { check: conflict };
      } catch (error) {
        if (error instanceof SetupCancelled || signal.aborted) throw error;
        return { check: { state: "unknown", reason: publicSetupFailureReason(error, unknown.reason) }, ...(error instanceof Error && error.cause instanceof AgentNotInstalled ? { uninstalled: true } : {}) };
      }
    };
    const apply = async (context: McpContext, signal: AbortSignal): Promise<void> => {
      const before = await inspect(context, signal);
      if (before.check.state === "done-and-ours") return;
      if (before.check.state !== "absent") throw new SetupStepFailed("reason" in before.check ? before.check.reason : `${agent} MCP registration unconfirmed`);
      signal.throwIfAborted();
      // The registration is recorded after its write is confirmed, so the receipt is checked before it.
      await checkInstallReceipt(mcpSite(context));
      if (await viaMux(context, agent)) {
        await call(run, context, agent, "add", ["mcp", "install"], signal);
        return recorded(context);
      }
      const args = addArgs(agent, await desired(context, agent, keepSpelling));
      await write(run, context, agent, args, before.stale !== undefined, () => inspect(context, signal), signal);
      await recorded(context);
    };
    return { agent, inspect, apply };
  });
}

export function setupMcpSteps(run: Execute = execute, progress = bindInstallProgress()): SetupStep<SetupAnswers>[] { return mcpSteps(run, progress); }

async function warnDuringUpdate(context: ConfigScope, signal: AbortSignal, print: (line: string) => void, codexRead: boolean,
  resolveCli?: AgentCliResolver): Promise<void> {
  const warnings = await installWait({ progress: bindInstallProgress(), signal, heartbeat: true }, "checking for missing MCP registrations", admissionClock,
    () => missingMcpRegistrationWarnings(context, signal, setupAgents.filter(kind => kind !== "codex" || codexRead), resolveCli));
  for (const warning of warnings) print(warning);
}

/** Repoints each agent's user registration that names an earlier release, so an upgrade does not leave the old bundle registered (CAI-3743). Returns the agents repointed. */
export async function repointStaleMcpRegistrations(context: McpContext, signal: AbortSignal, run: Execute = execute,
  print: (line: string) => void = line => { process.stderr.write(`${line}\n`); }, resolveCli?: AgentCliResolver): Promise<Agent[]> {
  const repointed: Agent[] = [];
  // On a macOS host `cairn mcp install` owns Claude's registration, and install already refreshes it.
  const claudeViaMux = await viaMux(context, "claude");
  const failed: Agent[] = [];
  const reasons: string[] = [];
  let codexRead = true;
  // Install runs this in its own process, so the receipt run its records open must also end here (CAI-3781).
  // The Windows deploy runner passes an explicit default to this release and to the older one it rolls back to, which compares env exactly.
  for (const { agent, inspect, apply } of registrations(run, context.platform === "win32")) {
    if (agent === "claude" && claudeViaMux) continue;
    // One agent's failure must not leave the other on the earlier release.
    try {
      const before = await inspect(context, signal);
      if (before.check.state === "unknown" && (before.uninstalled !== true || await codexMayBeRegistered(context))) {
        const agentName = `${agent}`;
        print(`${agentName} MCP registration skipped, it could not be read: ${before.check.reason}`);
        codexRead &&= agentName !== "codex";
      }
      if (before.stale === undefined) continue;
      await apply(context, signal);
      const after = await inspect(context, signal);
      const failure = readBackFailure(agent, after, print);
      if (failure !== undefined) throw new SetupStepFailed(failure);
      repointed.push(agent);
    } catch (error) {
      if (error instanceof SetupCancelled || signal.aborted) throw error;
      if (agyMissing(agent, error)) {
        print(`gemini MCP registration skipped: ${publicSetupFailureReason(error, "agy is not installed.")}`);
        continue;
      }
      failed.push(agent);
      reasons.push(publicSetupFailureReason(error, `${agent} MCP registration unconfirmed.`));
    }
  }
  await markInstallReceipt(mcpSite(context), "end");
  if (failed.length > 0) throw new McpRegistrationFailed(reasons.join("\n"), failed);
  await warnDuringUpdate({ environment: context.environment, platform: context.platform }, signal, print, codexRead, resolveCli);
  return repointed;
}
