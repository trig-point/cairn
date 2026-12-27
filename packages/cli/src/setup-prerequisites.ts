import type { AgentCliResolution, createDockerBackendSelector } from "@cairn/host-service";
import { installProgressClock, installStep, installWait, type ProgressContext } from "./install-progress.ts";
import { LOCAL_TOOL_HANG_CEILING_MS } from "./outside-command-limits.ts";

type PrerequisiteSelection = Readonly<{ agents: readonly ("claude" | "codex")[]; gateway: boolean }>;
type Result = Readonly<{ code: number; output: string; missing?: boolean }>;
export const AGENT_SOURCES = { claude: "https://code.claude.com/docs/en/setup", codex: "https://developers.openai.com/codex/cli/" } as const;
const AGENTS = {
  claude: { name: "Claude Code", reply: /^\d+\.\d+\.\d+ \(Claude Code\)$/u },
  codex: { name: "Codex", reply: /^codex-cli \d+\.\d+\.\d+(?:[-+][\w.-]+)?$/u },
};
const WINDOWS_DOCKER_GUIDE = "https://github.com/trig-point/cairn/blob/main/docs/wiki/install/windows.md#docker-for-a-model-gateway";
type Runtime = Readonly<{
  platform: string;
  selection: PrerequisiteSelection;
  run: (command: string, argumentsList: string[]) => Promise<Result>;
  resolveAgentCli: (command: string) => Promise<AgentCliResolution>;
  runAgent: (agent: Extract<AgentCliResolution, { found: true }>, args: readonly string[], timeout: number) => Promise<Result>;
  visualCppPresent?: () => boolean;
  selectDockerBackend?: typeof createDockerBackendSelector;
  say?: (text: string) => void;
  /** Says why a Claude Code version is too old, or which one setup needs. The bootstrap runs without packages, so each caller passes the contract's rule. */
  claudeRefusal: (version: string | undefined) => string | undefined;
  /** Set on a machine that already runs Cairn, where an old Claude Code is only named. */
  updating?: Readonly<{ warn: (line: string) => void }> | undefined;
  clock?: typeof installProgressClock;
}>;

export function wslDockerPermissionHint(output: string): string | undefined {
  if (/permission denied while trying to connect to the Docker[^\r\n]*unix:\/\/\/var\/run\/docker\.sock\b/iu.test(output)) {
    return `Docker in WSL: Join the docker group. ${WINDOWS_DOCKER_GUIDE}`;
  }
  return undefined;
}

function wslDockerPrerequisiteHint(result: Result): string | undefined {
  if (result.code === 0) return undefined;
  const output = result.output.replaceAll("\0", "");
  if (result.missing === true
    || /WSL_E_(?:WSL_NOT_INSTALLED|WSL_OPTIONAL_COMPONENT_REQUIRED|(?:DEFAULT_)?DISTRO_NOT_FOUND)\b/iu.test(output)
    || /Windows Subsystem for Linux is not installed|(?:WSL|Windows Subsystem for Linux) has no installed distributions/iu.test(output)) {
    return `Docker: Install Docker Desktop or Docker in WSL. ${WINDOWS_DOCKER_GUIDE}`;
  }
  if (/execvpe\(docker\) failed: no such file or directory|the command ['"]docker['"] could not be found in this WSL 2 distro/iu.test(output)) {
    return `Docker in WSL: Install Docker. ${WINDOWS_DOCKER_GUIDE}`;
  }
  return undefined;
}

async function windowsDockerLine(runtime: Runtime): Promise<string | undefined> {
  let wslHint: string | undefined;
  const selected = await runtime.selectDockerBackend?.(async (program, args) => {
    const wsl = args[0] === "--exec";
    const version = await runtime.run(program, wsl ? ["--exec", "docker", "--version"] : ["--version"]);
    if (wsl) wslHint = wslDockerPrerequisiteHint(version);
    return { exitCode: version.code, stdout: version.output.startsWith("Docker version ") ? version.output : "" };
  })();
  if (selected?.backend === undefined) return wslHint ?? "Docker Desktop: cannot verify native or WSL Docker. https://www.docker.com/products/docker-desktop/";
  if (selected.backend !== "wsl") return undefined;
  // The version answers without the docker group. A query that fails to run proves nothing about the group.
  const info = await runtime.run("wsl.exe", ["--exec", "docker", "info", "--format", "{{.ServerVersion}}"]).catch((error: unknown) => ({ output: String(error) }));
  return wslDockerPermissionHint(info.output);
}

function tooOldClaude({ claudeRefusal, updating }: Runtime, version: string): string[] {
  const old = claudeRefusal(version.split(" ")[0]);
  if (old === undefined) return [];
  if (updating === undefined) return [`${old}. ${AGENT_SOURCES.claude}`];
  updating.warn(`${old}, or it can't review.`);
  return [];
}

export async function missingPrerequisites(runtime: Runtime): Promise<string[]> {
  const missing: string[] = [];
  const { say, clock = installProgressClock } = runtime;
  const progress = say === undefined ? undefined : {
    isTerminal: false,
    write: (text: string) => say(text.trimEnd()),
  };
  const check = async (
    name: string,
    command: string,
    argumentsList: string[],
    valid: (output: string) => boolean,
    source: string,
  ): Promise<boolean> => {
    let result: Result;
    const agent = command === "claude" || command === "codex";
    const started = clock.now();
    const showProgress = agent && progress !== undefined;
    const run = async () => {
      if (!agent) return runtime.run(command, argumentsList);
      const lookup = await runtime.resolveAgentCli(command);
      const remaining = Math.ceil(LOCAL_TOOL_HANG_CEILING_MS - (clock.now() - started));
      if (remaining <= 0) throw new Error("Tool command timed out");
      if (!lookup.found) {
        if (lookup.absent === true) return { code: 127, output: "", missing: true };
        throw new Error(lookup.detail);
      }
      return runtime.runAgent(lookup, argumentsList, remaining);
    };
    try {
      result = showProgress ? await installWait({ progress, heartbeat: true }, `checking ${name}`, clock, run)
        : await run();
    } catch (error) {
      missing.push(`${name}: cannot check (${error instanceof Error ? error.message : String(error)}). ${source}`);
      return false;
    }
    if (result.code === 0 && valid(result.output.trim())) {
      if (showProgress) {
        const elapsed = clock.now() - started;
        if (elapsed >= 2_000) installStep({ progress }, `${name} checked in ${Math.round(elapsed / 1_000)} s`);
      }
      return true;
    }
    const detail = result.output.trim().split(/\r?\n/u)[0];
    const reason = result.missing === true ? "missing" : result.code === 0 ? `unexpected version (${detail || "empty output"})` : "cannot verify";
    missing.push(`${name}: ${reason}. ${source}`);
    return false;
  };
  const commandLineTools = runtime.platform !== "darwin" || await check("Xcode Command Line Tools", "xcode-select", ["-p"], output => output.startsWith("/"), "Run xcode-select --install");
  if (commandLineTools) await check("Git", "git", ["--version"], output => output.startsWith("git version "), runtime.platform === "win32"
    ? "https://git-scm.com/download/win (winget install --id Git.Git)" : "https://git-scm.com/download/mac");
  else missing.push("Git: requires Command Line Tools. https://git-scm.com/download/mac");
  for (const agent of new Set(runtime.selection.agents)) {
    let version = "";
    const { name, reply } = AGENTS[agent], source = AGENT_SOURCES[agent];
    const installed = await check(name, agent, ["--version"], output => { version = output; return reply.test(output); }, agent === "claude" ? `${runtime.claudeRefusal(undefined)!}. ${source}` : source);
    if (installed && agent === "claude") missing.push(...tooOldClaude(runtime, version));
  }
  if (runtime.selection.gateway) {
    if (runtime.platform === "win32") {
      const line = await windowsDockerLine(runtime);
      if (line !== undefined) missing.push(line);
    } else await check("Docker Desktop", "docker", ["--version"], output => output.startsWith("Docker version "), "https://www.docker.com/products/docker-desktop/");
  }
  if (runtime.platform === "win32" && runtime.visualCppPresent?.() !== true) missing.push("Microsoft Visual C++ Runtime: missing. https://learn.microsoft.com/cpp/windows/latest-supported-vc-redist");
  return missing;
}

/** The agents confirmed missing. A lookup that fails says nothing about its agent, so that one is left out. */
export async function readAbsentAgents(resolve: Runtime["resolveAgentCli"], context: ProgressContext & { signal: AbortSignal }): Promise<("claude" | "codex")[]> {
  const lookup = async (agent: "claude" | "codex"): Promise<AgentCliResolution> => {
    try { return await resolve(agent); }
    catch (error) { context.signal.throwIfAborted(); return { found: false, command: agent, detail: String(error) }; }
  };
  const agents = ["claude", "codex"] as const;
  const found = await installWait(context, "looking for Claude Code and Codex", installProgressClock, () => Promise.all(agents.map(lookup)));
  return agents.filter((_agent, index) => { const answer = found[index]!; return !answer.found && answer.absent === true; });
}

export function requireOneAgent(): never {
  throw new Error(`Install one of these, then rerun:\n  - Claude Code: missing. ${AGENT_SOURCES.claude}\n  - Codex: missing. ${AGENT_SOURCES.codex}`);
}

export function requirePrerequisites(missing: readonly string[]): void {
  if (missing.length > 0) throw new Error(`Install these prerequisites, then rerun:\n${missing.map(item => `  - ${item}`).join("\n")}`);
}
