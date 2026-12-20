import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { delimiter, resolve } from "node:path";

export type AgentCliName = "codex" | "claude";

export type AgentCliCheck =
  | { name: AgentCliName; status: "found"; path: string }
  | { name: AgentCliName; status: "missing" }
  | { name: AgentCliName; status: "could-not-check"; reason: string };

export type NodeVersionCheck =
  | { name: "node"; status: "matches"; actual: string; expected: string }
  | { name: "node"; status: "mismatch"; actual: string; expected: string }
  | { name: "node"; status: "could-not-check"; reason: string };

export type EnvironmentVariableCheck =
  | { name: "PROCESS_LAUNCHED_BY_Q"; status: "set" }
  | { name: "PROCESS_LAUNCHED_BY_Q"; status: "missing" }
  | { name: "PROCESS_LAUNCHED_BY_Q"; status: "could-not-check"; reason: string };

export type ApiKeyPresenceCheck =
  | { name: "ANTHROPIC_API_KEY"; status: "present" }
  | { name: "ANTHROPIC_API_KEY"; status: "absent" }
  | { name: "ANTHROPIC_API_KEY"; status: "could-not-check"; reason: string };

export interface AgentEnvironmentInput {
  environment?: NodeJS.ProcessEnv | undefined;
  repositoryRoot?: string | undefined;
  runningNodeVersion?: string | undefined;
  workingDirectory?: string | undefined;
}

export interface AgentEnvironmentReport {
  codex: AgentCliCheck;
  claude: AgentCliCheck;
  node: NodeVersionCheck;
  processLaunchedByQ: EnvironmentVariableCheck;
  anthropicApiKey: ApiKeyPresenceCheck;
  canLaunch: boolean;
}

type NodePinRead = { status: "read"; version: string } | { status: "could-not-read"; reason: string };
type ExecutableLookup = { status: "found"; path: string } | { status: "missing" } | { status: "could-not-check"; reason: string };

export function inspectAgentEnvironment(input: AgentEnvironmentInput): AgentEnvironmentReport {
  const workingDirectory = input.workingDirectory ?? process.cwd();
  const platform = process.platform;
  const codex = checkAgentCli("codex", input.environment, workingDirectory, platform);
  const claude = checkAgentCli("claude", input.environment, workingDirectory, platform);
  const node = checkNodeVersion(input.repositoryRoot, input.runningNodeVersion);
  const processLaunchedByQ = checkProcessLaunchedByQ(input.environment, platform);
  const anthropicApiKey = checkAnthropicApiKey(input.environment, platform);

  return {
    codex,
    claude,
    node,
    processLaunchedByQ,
    anthropicApiKey,
    canLaunch:
      (codex.status === "found" || claude.status === "found") &&
      node.status === "matches" &&
      processLaunchedByQ.status === "set",
  };
}

function checkAgentCli(
  name: AgentCliName,
  environment: NodeJS.ProcessEnv | undefined,
  workingDirectory: string,
  platform: NodeJS.Platform,
): AgentCliCheck {
  const lookup = findExecutable(name, environment, workingDirectory, platform);
  if (lookup.status === "found") return { name, status: "found", path: lookup.path };
  if (lookup.status === "missing") return { name, status: "missing" };
  return { name, status: "could-not-check", reason: lookup.reason };
}

function findExecutable(
  name: AgentCliName,
  environment: NodeJS.ProcessEnv | undefined,
  workingDirectory: string,
  platform: NodeJS.Platform,
): ExecutableLookup {
  if (environment === undefined) return { status: "could-not-check", reason: "The service environment is unavailable" };

  const pathValue = readEnvironmentVariable(environment, "PATH", platform);
  if (pathValue === undefined) {
    return { status: "could-not-check", reason: "PATH is unavailable" };
  }
  if (pathValue.trim().length === 0) return { status: "missing" };

  const pathEntries = pathValue.split(delimiter);

  const suffixes = executableSuffixes(environment, platform);
  if (suffixes === undefined) return { status: "could-not-check", reason: "PATHEXT is unavailable" };

  for (const entry of pathEntries) {
    const directory = resolve(workingDirectory, entry);
    const lookup = findExecutableInDirectory(name, directory, suffixes);
    if (lookup.status === "found") return lookup;
  }

  return { status: "missing" };
}

function findExecutableInDirectory(name: AgentCliName, directory: string, suffixes: string[]): ExecutableLookup {
  try {
    accessSync(directory, constants.X_OK);
  } catch (error) {
    if (isMissingPathError(error)) return { status: "missing" };
    return { status: "could-not-check", reason: "PATH entries could not be checked" };
  }

  for (const suffix of suffixes) {
    const candidatePath = resolve(directory, `${name}${suffix}`);
    const lookup = checkExecutableCandidate(candidatePath);
    if (lookup.status !== "missing") return lookup;
  }

  return { status: "missing" };
}

function checkExecutableCandidate(candidatePath: string): ExecutableLookup {
  try {
    if (!statSync(candidatePath).isFile()) return { status: "missing" };
  } catch (error) {
    if (isMissingPathError(error)) return { status: "missing" };
    return { status: "could-not-check", reason: "PATH entries could not be checked" };
  }

  try {
    accessSync(candidatePath, constants.X_OK);
    return { status: "found", path: candidatePath };
  } catch (error) {
    if (isMissingPathError(error) || isPermissionDenied(error)) return { status: "missing" };
    return { status: "could-not-check", reason: "PATH entries could not be checked" };
  }
}

function isMissingPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function isPermissionDenied(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "EACCES" || code === "EPERM";
}

function executableSuffixes(environment: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] | undefined {
  if (platform !== "win32") return [""];
  const pathExtensions =
    readEnvironmentVariable(environment, "PATHEXT", platform) ?? ".COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC";
  if (pathExtensions.trim().length === 0) return undefined;
  return pathExtensions.split(";").map((suffix) => suffix.trim()).filter((suffix) => suffix.length > 0);
}

function readEnvironmentVariable(
  environment: NodeJS.ProcessEnv,
  name: string,
  platform: NodeJS.Platform,
): string | undefined {
  const directValue = environment[name];
  if (directValue !== undefined || platform !== "win32") return directValue;
  const matchingName = Object.keys(environment).find((key) => key.toUpperCase() === name);
  return matchingName === undefined ? undefined : environment[matchingName];
}

function checkNodeVersion(repositoryRoot: string | undefined, runningNodeVersion: string | undefined): NodeVersionCheck {
  const pin = readRepositoryNodePin(repositoryRoot);
  if (pin.status === "could-not-read") return { name: "node", status: "could-not-check", reason: pin.reason };

  const actual = normalizeNodeVersion(runningNodeVersion);
  if (actual === undefined) return { name: "node", status: "could-not-check", reason: "The running Node version is unavailable or invalid" };

  return {
    name: "node",
    status: actual === pin.version ? "matches" : "mismatch",
    actual,
    expected: pin.version,
  };
}

function readRepositoryNodePin(repositoryRoot: string | undefined): NodePinRead {
  if (repositoryRoot === undefined || repositoryRoot.trim().length === 0) {
    return { status: "could-not-read", reason: "The repository root is unavailable" };
  }

  let pinFile: string;
  try {
    pinFile = readFileSync(resolve(repositoryRoot, ".nvmrc"), "utf8");
  } catch {
    return { status: "could-not-read", reason: "The repository Node pin could not be read" };
  }

  const pinLines = pinFile.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line.length > 0 && !line.startsWith("#"));
  if (pinLines.length !== 1) return { status: "could-not-read", reason: "The repository Node pin is empty or invalid" };

  const version = normalizeNodeVersion(pinLines[0]);
  if (version === undefined) return { status: "could-not-read", reason: "The repository Node pin is empty or invalid" };
  return { status: "read", version };
}

function normalizeNodeVersion(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const version = value.trim().replace(/^v/u, "");
  return /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(version) ? version : undefined;
}

function checkProcessLaunchedByQ(
  environment: NodeJS.ProcessEnv | undefined,
  platform: NodeJS.Platform,
): EnvironmentVariableCheck {
  if (environment === undefined) {
    return { name: "PROCESS_LAUNCHED_BY_Q", status: "could-not-check", reason: "The service environment is unavailable" };
  }
  return readEnvironmentVariable(environment, "PROCESS_LAUNCHED_BY_Q", platform) === "1"
    ? { name: "PROCESS_LAUNCHED_BY_Q", status: "set" }
    : { name: "PROCESS_LAUNCHED_BY_Q", status: "missing" };
}

function checkAnthropicApiKey(
  environment: NodeJS.ProcessEnv | undefined,
  platform: NodeJS.Platform,
): ApiKeyPresenceCheck {
  if (environment === undefined) {
    return { name: "ANTHROPIC_API_KEY", status: "could-not-check", reason: "The service environment is unavailable" };
  }
  const apiKey = readEnvironmentVariable(environment, "ANTHROPIC_API_KEY", platform);
  return apiKey === undefined || apiKey.trim().length === 0
    ? { name: "ANTHROPIC_API_KEY", status: "absent" }
    : { name: "ANTHROPIC_API_KEY", status: "present" };
}
