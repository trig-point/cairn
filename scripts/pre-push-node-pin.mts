import { spawnSync } from "node:child_process";
import { accessSync, constants, readFileSync } from "node:fs";
import { delimiter, dirname, join, posix, win32 } from "node:path";

export const NODE_PIN_RERUN_VARIABLE = "CAIRN_PRE_PUSH_NODE_RERUN";

export type PinnedNodeDecision =
  | Readonly<{ kind: "run" }>
  | Readonly<{ kind: "rerun"; nodePath: string; runningVersion: string }>
  | Readonly<{ kind: "refuse"; message: string }>;

export type PinnedNodeInput = Readonly<{
  pin: string | undefined;
  runningVersion: string;
  candidates: readonly string[];
  isExecutable: (candidate: string) => boolean;
  alreadyRerun: boolean;
}>;

function normalizeNodeVersion(value: string): string | undefined {
  const version = value.trim().replace(/^v/u, "");
  return /^\d+\.\d+\.\d+$/u.test(version) ? version : undefined;
}

export function readNodePin(repositoryRoot: string): string | undefined {
  let pinFile: string;
  try {
    pinFile = readFileSync(join(repositoryRoot, ".nvmrc"), "utf8");
  } catch {
    return undefined;
  }
  return normalizeNodeVersion(pinFile);
}

export function pinnedNodeCandidates(
  pin: string,
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  homeDirectory: string,
): readonly string[] {
  if (platform === "win32") {
    const candidates: string[] = [];
    const nvmHome = environment["NVM_HOME"];
    if (nvmHome) candidates.push(win32.join(nvmHome, `v${pin}`, "node.exe"));
    const localAppData = environment[environmentVariableName(environment, "LOCALAPPDATA")];
    if (localAppData !== undefined && win32.isAbsolute(localAppData)) {
      candidates.push(win32.join(localAppData, "Cairn", "tools", `node-v${pin}`, "node.exe"));
    }
    return candidates;
  }
  // Candidate paths follow the requested platform even when the host differs.
  const nvmDirectories = [environment["NVM_DIR"], posix.join(homeDirectory, ".nvm")]
    .filter((directory): directory is string => directory !== undefined && directory.length > 0);
  return [...new Set(nvmDirectories)].map((directory) =>
    posix.join(directory, "versions", "node", `v${pin}`, "bin", "node")
  );
}

export function decidePinnedNode(input: PinnedNodeInput): PinnedNodeDecision {
  if (input.pin === undefined) {
    return { kind: "refuse", message: "pre-push: cannot read the Node version pinned in .nvmrc" };
  }
  const runningVersion = normalizeNodeVersion(input.runningVersion) ?? input.runningVersion;
  if (runningVersion === input.pin) return { kind: "run" };
  if (input.alreadyRerun) {
    return {
      kind: "refuse",
      message: `pre-push: needs Node ${input.pin}, the pinned install reports ${runningVersion}`,
    };
  }
  const nodePath = input.candidates.find((candidate) => input.isExecutable(candidate));
  if (nodePath === undefined) {
    return {
      kind: "refuse",
      message: `pre-push: needs Node ${input.pin}, found ${runningVersion}; install it with nvm install ${input.pin}`,
    };
  }
  return { kind: "rerun", nodePath, runningVersion };
}

function environmentVariableName(environment: NodeJS.ProcessEnv, name: string): string {
  return Object.keys(environment).find((key) => key.toUpperCase() === name) ?? name;
}

export function rerunUnderPinnedNode(
  options: Readonly<{
    nodePath: string;
    scriptPath: string;
    argumentsList: readonly string[];
    environment: NodeJS.ProcessEnv;
  }>,
): number {
  const pathName = environmentVariableName(options.environment, "PATH");
  const inheritedPath = options.environment[pathName];
  // The gate spawns pnpm and Turbo, which find node on PATH, so they need the pinned one too.
  const environment = {
    ...options.environment,
    [pathName]: inheritedPath === undefined || inheritedPath.length === 0
      ? dirname(options.nodePath)
      : `${dirname(options.nodePath)}${delimiter}${inheritedPath}`,
    [NODE_PIN_RERUN_VARIABLE]: "1",
  };
  const rerun = spawnSync(options.nodePath, [options.scriptPath, ...options.argumentsList], {
    env: environment,
    stdio: "inherit",
    windowsHide: true,
  });
  if (rerun.error !== undefined) {
    process.stderr.write(`pre-push: cannot start ${options.nodePath}: ${rerun.error.message}\n`);
    return 1;
  }
  if (rerun.status === null) {
    process.stderr.write(`pre-push: the pinned Node run stopped on signal ${String(rerun.signal)}\n`);
    return 1;
  }
  return rerun.status;
}

function isExecutableFile(candidate: string): boolean {
  try {
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Returns undefined when the hook may continue in this process, otherwise the exit code. */
export function enforcePinnedNode(
  options: Readonly<{
    repositoryRoot: string;
    scriptPath: string;
    argumentsList: readonly string[];
    environment: NodeJS.ProcessEnv;
    homeDirectory: string;
  }>,
): number | undefined {
  const pin = readNodePin(options.repositoryRoot);
  const decision = decidePinnedNode({
    pin,
    runningVersion: process.version,
    candidates: pin === undefined
      ? []
      : pinnedNodeCandidates(pin, options.environment, process.platform, options.homeDirectory),
    isExecutable: isExecutableFile,
    alreadyRerun: options.environment[NODE_PIN_RERUN_VARIABLE] === "1",
  });
  if (decision.kind === "run") return undefined;
  if (decision.kind === "refuse") {
    process.stderr.write(`${decision.message}\n`);
    return 1;
  }
  process.stdout.write(`pre-push: running under Node ${String(pin)} (found ${decision.runningVersion})\n`);
  return rerunUnderPinnedNode({
    nodePath: decision.nodePath,
    scriptPath: options.scriptPath,
    argumentsList: options.argumentsList,
    environment: options.environment,
  });
}
