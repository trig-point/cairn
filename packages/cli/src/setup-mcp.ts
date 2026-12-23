import { runResolvedAgentCli } from "@cairn/host-service";
import { readFile, stat } from "node:fs/promises";
import { dirname, join, posix, win32 } from "node:path";
import { readOptionalText } from "./optional-text.ts";
import { isDeepStrictEqual } from "node:util";
import { parseExistingConfig, resolveConfigFilePath, type ConfigEnvironment } from "@cairn/contract/config";
import { CODEX_ENV_VARS, configFile, passPaneToCodexServer } from "./mcp-registration-codex.ts";
import { readClaudeCorpusDefinition } from "./mcp-install.ts";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { claudeTarget, readRegistrationRecord } from "./mcp-registration-record.ts";
import { captureLoggedToolProcess } from "./setup-tool-process.ts";
import { createSetupCliResolver } from "./setup-command-runner.ts";
import { shellCommandLine } from "./setup-tool-platform.ts";
import { checkInstallReceipt, markInstallReceipt, receiptSite, recordInstallWrite } from "./install-receipt-writes.ts";
import { rootBefore, type PathRules } from "./release-paths.ts";
import { SetupCancelled, SetupStepFailed, publicSetupFailureReason } from "./setup-types.ts";
import type { SetupAnswers } from "./setup-answer-schema.ts";
import type { SetupContext, SetupStep, SetupCheck } from "./setup-runner.ts";
import type { ToolProcessResult } from "./setup-tool-process-types.ts";
import { admissionClock } from "./admission-probe.ts";
import { bindInstallProgress, installWait, type InstallProgress } from "./install-progress.ts";

type Agent = "claude" | "codex";
type McpContext = SetupContext<Pick<SetupAnswers, "nodeId">>;
/** Where a registration's `XDG_CONFIG_HOME` is judged: the agent's environment and its platform's path rules. */
export type ConfigScope = Readonly<{ environment: ConfigEnvironment; platform: NodeJS.Platform }>;
export type SetupMcpInvocation = { command: string; args: readonly string[]; env: Readonly<Record<string, string>> };
type Execute = (context: McpContext, agent: Agent | "cairn", args: readonly string[], signal: AbortSignal) => Promise<ToolProcessResult>;
const NAME = "cairn-corpus";
const SERVER_BUNDLE = ["packages", "mcp", "dist", "server.mjs"];

async function execute(context: McpContext, agent: Agent | "cairn", args: readonly string[], signal: AbortSignal): Promise<ToolProcessResult> {
  const tool = { ...context, signal, architecture: process.arch };
  if (agent === "cairn") return captureLoggedToolProcess(tool, process.execPath,
    [join(context.repositoryRoot, "packages/cli/dist/bin.js"), ...args], context.environment);
  const lookup = await createSetupCliResolver(tool, undefined, "direct")(agent);
  if (!lookup.found) throw new Error(lookup.detail);
  return runResolvedAgentCli(lookup, args, context.platform,
    (program, argv, environment) => captureLoggedToolProcess(tool, program, argv, environment));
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
  const env = context.environment.XDG_CONFIG_HOME === undefined ? {} : { XDG_CONFIG_HOME: context.environment.XDG_CONFIG_HOME };
  return { command: launch.nodePath, args: [launch.serverPath], env: keepSpelling ? env : withoutDefaultConfigHome(env, context) };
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
    && (actual.env_vars === undefined || isDeepStrictEqual(actual.env_vars, []) || passesPane(actual));
}
function passesPane(value: unknown): boolean {
  return isDeepStrictEqual(record(value).env_vars, CODEX_ENV_VARS);
}
/** Drops an `XDG_CONFIG_HOME` that names the same config file the omitted variable resolves to. */
function withoutDefaultConfigHome<Env>(env: Env, context: ConfigScope): Env {
  if (typeof env !== "object" || env === null || !("XDG_CONFIG_HOME" in env)) return env;
  const { XDG_CONFIG_HOME: configured, ...rest } = env as Record<string, unknown>;
  if (typeof configured !== "string") return env;
  try {
    // The resolver reads an empty XDG_CONFIG_HOME as unset.
    const [explicit, omitted] = [configured, ""].map(XDG_CONFIG_HOME => resolveConfigFilePath({ ...context.environment, XDG_CONFIG_HOME }));
    return explicit === omitted ? rest as Env : env;
  } catch { return env; }
}
function sameEnv(actual: unknown, expected: SetupMcpInvocation["env"], context?: ConfigScope): boolean {
  // TOML tables have null prototypes; ownership depends on their environment entries.
  const plain = typeof actual === "object" && actual !== null && Object.getPrototypeOf(actual) === null ? { ...actual } : actual;
  return context === undefined ? isDeepStrictEqual(plain, expected)
    : isDeepStrictEqual(withoutDefaultConfigHome(plain, context), withoutDefaultConfigHome(expected, context));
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
/** Cairn's node-and-bundle registration with `env`, whichever release its node and server paths name; throws on a non-object. With `context`, a default `XDG_CONFIG_HOME` equals an omitted one. */
export function cairnShaped(value: unknown, env: SetupMcpInvocation["env"], paths: PathRules, context?: ConfigScope): boolean {
  const actual = record(value);
  return plainStdio(actual) && sameEnv(actual.env ?? {}, env, context) && cairnLaunch(actual.command, actual.args, paths);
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
  const environmentArgs = Object.entries(definition.env).flatMap(([name, value]) => [agent === "codex" ? "--env" : "-e", `${name}=${value}`]);
  return [...(agent === "codex" ? ["mcp", "add", NAME] : ["mcp", "add", "--scope", "user", NAME]), ...environmentArgs, "--", definition.command, ...definition.args];
}
function removeArgs(agent: Agent): string[] {
  return agent === "codex" ? ["mcp", "remove", NAME] : ["mcp", "remove", "--scope", "user", NAME];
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

function agentConfigFile(agent: Agent, context: McpContext): string {
  const environment: NodeJS.ProcessEnv = context.environment;
  const { platform } = context;
  const home = platform === "win32" ? environment.USERPROFILE : environment.HOME;
  if (home === undefined || !(platform === "win32" ? win32 : posix).isAbsolute(home)) throw new Error("Agent profile missing");
  return configFile(agent, environment, home);
}

type ClaudeSaved = Readonly<{ scope: "local" | "project" | "user"; registration: unknown } | { scope: "none" }>;
/** Reads the saved entry Claude would resolve (local, then user, then project, as Claude Code 2.1.327 reports it) without starting the server. */
async function claudeRegistration(context: McpContext): Promise<ClaudeSaved> {
  const text = await readOptionalText(agentConfigFile("claude", context));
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

function mcpSteps(run: Execute, progress: InstallProgress): SetupStep<SetupAnswers>[] {
  return registrations(run).map(({ agent, inspect, apply }) => ({
    id: `setup-mcp-${agent}`, applies: context => context.answers.agents.includes(agent),
    check: (context, signal) => installWait({ progress, signal }, `checking ${agent} MCP`, admissionClock, async () => (await inspect(context, signal)).check),
    action: (context, _handoffs, signal) => installWait({ progress, signal }, `registering ${agent} MCP`, admissionClock, () => apply(context, signal)),
  }));
}

const mcpSite = (context: McpContext) => receiptSite(context.environment, context.platform, "setup");

function registrations(run: Execute, keepSpelling = false) {
  return (["claude", "codex"] as const).map(agent => {
    const unknown: SetupCheck = { state: "unknown", reason: `Cannot check ${agent} MCP ${NAME}.` };
    const conflict: SetupCheck = { state: "conflicting", reason: `${agent} MCP ${NAME} differs.` };
    type Reading = Readonly<{ check: SetupCheck; stale?: true }>;
    // A registration written but not recorded; its read-back stays unknown so the runner cannot report it as done.
    let recordFailure: string | undefined;
    /** Records a registration only once its write is confirmed; it is an entry in the agent's own config, so it is shared (CAI-3300). */
    const recorded = async (context: McpContext): Promise<void> => {
      try { await recordInstallWrite(mcpSite(context), { kind: "mcp", cli: agent, name: NAME }, "shared"); }
      catch (error) {
        recordFailure = `Registered ${agent} MCP ${NAME} but could not record it. Remove it with: ${shellCommandLine(context.platform, [agent, ...removeArgs(agent)])}`;
        throw new SetupStepFailed(recordFailure, { cause: error });
      }
    };
    // A stale registration reads as absent, so the action repoints it.
    const matching = async (context: McpContext, value: unknown, expected: SetupMcpInvocation): Promise<Reading> => {
      // The mux definition carries its scope in its arguments, so its env must match exactly.
      if (!matches(value, expected, agent === "claude" && await viaMux(context, agent) ? undefined : context) || (agent === "codex" && !passesPane(value))) {
        const ours = stale(value, expected, context) || (agent === "claude" && await earlierMux(value, context));
        return ours ? { check: { state: "absent" }, stale: true } : { check: conflict };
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
        const result = await run(context, agent, ["mcp", "list", "--json"], signal);
        if (result.outputIncomplete || result.outputLimitExceeded || result.exitCode !== 0) return { check: unknown };
        const found = namedEntries(JSON.parse(result.stdout)).filter(item => item.name === NAME);
        if (found.length === 0) return { check: { state: "absent" } };
        if (found.length !== 1) return { check: conflict };
        const item = record(found[0]);
        return item.enabled === true ? await matching(context, item.transport, await desired(context, agent, keepSpelling)) : { check: conflict };
      } catch (error) { return { check: { state: "unknown", reason: publicSetupFailureReason(error, unknown.reason) } }; }
    };
    const apply = async (context: McpContext, signal: AbortSignal): Promise<void> => {
      const before = await inspect(context, signal);
      if (before.check.state === "done-and-ours") return;
      if (before.check.state !== "absent") throw new Error("reason" in before.check ? before.check.reason : "MCP registration unconfirmed");
      signal.throwIfAborted();
      // The registration is recorded after its write is confirmed, so the receipt is checked before it.
      await checkInstallReceipt(mcpSite(context));
      if (await viaMux(context, agent)) {
        const result = await run(context, "cairn", ["mcp", "install"], signal);
        if (result.exitCode !== 0) throw new Error("MCP registration unconfirmed");
        return recorded(context);
      }
      const args = addArgs(agent, await desired(context, agent, keepSpelling));
      const passPane = () => agent === "codex" ? passPaneToCodexServer(agentConfigFile(agent, context)) : Promise.resolve(undefined);
      for (const write of before.stale === true ? [removeArgs(agent), args] : [args]) {
        const restoring = before.stale === true && write === args;
        let result: ToolProcessResult | undefined;
        try { result = await run(context, agent, write, signal); }
        catch (error) {
          // The add may have landed although its reply was lost; completing it lets the read-back accept it.
          await passPane();
          if (!restoring || error instanceof SetupCancelled) throw error;
        }
        if (result?.exitCode === 0) continue;
        throw restoring
          ? new SetupStepFailed(`${agent} MCP ${NAME} was removed and not added back. Run: ${shellCommandLine(context.platform, [agent, ...args])}`)
          : new Error("MCP registration unconfirmed");
      }
      const paneProblem = await passPane();
      if (paneProblem !== undefined) throw new SetupStepFailed(`Registered codex MCP ${NAME} without the pane ID: ${paneProblem}. Run setup again.`);
      await recorded(context);
    };
    return { agent, inspect, apply };
  });
}

export function setupMcpSteps(run: Execute = execute, progress = bindInstallProgress()): SetupStep<SetupAnswers>[] { return mcpSteps(run, progress); }
/** Repoints each agent's user registration that names an earlier release, so an upgrade does not leave the old bundle registered (CAI-3743). Returns the agents repointed. */
export async function repointStaleMcpRegistrations(context: McpContext, signal: AbortSignal, run: Execute = execute): Promise<Agent[]> {
  const repointed: Agent[] = [];
  // On a macOS host `cairn mcp install` owns Claude's registration, and install already refreshes it.
  const claudeViaMux = await viaMux(context, "claude");
  // Install runs this in its own process, so the receipt run its records open must also end here (CAI-3781).
  // The Windows deploy runner passes an explicit default to this release and to the older one it rolls back to, which compares env exactly.
  for (const { agent, inspect, apply } of registrations(run, context.platform === "win32")) {
    if (agent === "claude" && claudeViaMux) continue;
    if ((await inspect(context, signal)).stale !== true) continue;
    await apply(context, signal);
    repointed.push(agent);
  }
  await markInstallReceipt(mcpSite(context), "end");
  return repointed;
}
