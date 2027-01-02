import type { AgentCliResolution, createDockerBackendSelector } from "@cairn/host-service";
import { installProgressClock, installStep, installWait, type ProgressContext } from "./install-progress.ts";
import { LOCAL_TOOL_HANG_CEILING_MS } from "./outside-command-limits.ts";
import { requiredAgentKinds, SETUP_AGENTS, setupAgents, type AbsentAgents, type SetupAgent } from "./setup-agent-types.ts";

type PrerequisiteSelection = Readonly<{ agents: readonly SetupAgent[]; gateway: boolean }>;
type Result = Readonly<{ code: number; output: string; missing?: boolean }>;
export const AGENT_SOURCES = { claude: "https://code.claude.com/docs/en/setup", codex: "https://developers.openai.com/codex/cli/",
  gemini: "https://antigravity.google/docs/cli" } as const satisfies Record<SetupAgent, string>;
export const AGENT_VERSIONS = { claude: /^\d+\.\d+\.\d+ \(Claude Code\)$/u, codex: /^codex-cli \d+\.\d+\.\d+(?:[-+][\w.-]+)?$/u,
  gemini: /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/u } as const satisfies Record<SetupAgent, RegExp>;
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
  /** Takes the line about an agent setup goes on without; `say` when left out. */
  note?: (text: string) => void;
  /** Says why a Claude Code version is too old, or which one setup needs. The bootstrap runs without packages, so each caller passes the contract's rule. */
  claudeRefusal: (version: string | undefined) => string | undefined;
  /** Set where Claude Code already has Cairn's tools, so an old one is only named. */
  updating?: Readonly<{ warn: (line: string) => void }> | undefined;
  clock?: typeof installProgressClock;
}>;

export function wslDockerPermissionHint(output: string): string | undefined {
  if (/permission denied while trying to connect to the Docker[^\r\n]*unix:\/\/\/var\/run\/docker\.sock\b/iu.test(output)) {
    return `Docker in WSL: Join the docker group. ${WINDOWS_DOCKER_GUIDE}`;
  }
  return undefined;
}

export function wslDockerPrerequisiteHint(result: Result): string | undefined {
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

async function missingDocker(runtime: Runtime, check: (name: string, command: string, argumentsList: string[], valid: (output: string) => boolean, source: string) => Promise<boolean>): Promise<string[]> {
  if (runtime.platform === "win32") {
    const line = await windowsDockerLine(runtime);
    return line === undefined ? [] : [line];
  }
  await check("Docker Desktop", "docker", ["--version"], output => output.startsWith("Docker version "), "https://www.docker.com/products/docker-desktop/");
  return [];
}

function failedCheckReason(result: Result): string {
  if (result.missing === true) return "missing";
  if (result.code !== 0) return "cannot verify";
  return `unexpected version (${result.output.trim().split(/\r?\n/u)[0] || "empty output"})`;
}

export async function missingPrerequisites(runtime: Runtime): Promise<string[]> {
  const missing: string[] = [];
  const { say, note = say, clock = installProgressClock } = runtime;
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
    failures = missing,
  ): Promise<boolean> => {
    let result: Result;
    const agent = setupAgents.some(kind => SETUP_AGENTS[kind].command === command);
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
      failures.push(`${name}: cannot check (${error instanceof Error ? error.message : String(error)}). ${source}`);
      return false;
    }
    if (result.code === 0 && valid(result.output.trim())) {
      if (showProgress) {
        const elapsed = clock.now() - started;
        if (elapsed >= 2_000) installStep({ progress }, `${name} checked in ${Math.round(elapsed / 1_000)} s`);
      }
      return true;
    }
    failures.push(`${name}: ${failedCheckReason(result)}. ${source}`);
    return false;
  };
  const commandLineTools = runtime.platform !== "darwin" || await check("Xcode Command Line Tools", "xcode-select", ["-p"], output => output.startsWith("/"), "Run xcode-select --install");
  if (commandLineTools) await check("Git", "git", ["--version"], output => output.startsWith("git version "), runtime.platform === "win32"
    ? "https://git-scm.com/download/win (winget install --id Git.Git)" : "https://git-scm.com/download/mac");
  else missing.push("Git: requires Command Line Tools. https://git-scm.com/download/mac");
  const required = requiredAgentKinds(runtime.selection.agents);
  const optional: string[] = [];
  for (const agent of new Set(runtime.selection.agents)) {
    let version = "";
    const { name, command } = SETUP_AGENTS[agent], source = AGENT_SOURCES[agent];
    const installed = await check(name, command, ["--version"], output => { version = output; return AGENT_VERSIONS[agent].test(output); },
      agent === "claude" ? `${runtime.claudeRefusal(undefined)!}. ${source}` : source, required.includes(agent) ? missing : optional);
    if (installed && agent === "claude") missing.push(...tooOldClaude(runtime, version));
  }
  optional.forEach(line => note?.(`Continuing without ${line}`));
  if (runtime.selection.gateway) missing.push(...await missingDocker(runtime, check));
  if (runtime.platform === "win32" && runtime.visualCppPresent?.() !== true) missing.push("Microsoft Visual C++ Runtime: missing. https://learn.microsoft.com/cpp/windows/latest-supported-vc-redist");
  return missing;
}

/** The agents not to offer as a yes. A failed lookup says nothing about Claude Code or Codex; Gemini is optional, so it must be found. */
export async function readAbsentAgents(resolve: Runtime["resolveAgentCli"], context: ProgressContext & { signal: AbortSignal }): Promise<AbsentAgents> {
  const lookup = async (agent: SetupAgent): Promise<AgentCliResolution> => {
    const { command } = SETUP_AGENTS[agent];
    try { return await resolve(command); }
    catch (error) { context.signal.throwIfAborted(); return { found: false, command, detail: String(error) }; }
  };
  const found = await installWait(context, "looking for Claude Code, Codex and Gemini", installProgressClock, () => Promise.all(setupAgents.map(lookup)));
  return Object.fromEntries(setupAgents.flatMap((agent, index) => {
    const answer = found[index]!;
    if (answer.found || answer.absent !== true && agent !== "gemini") return [];
    return [[agent, answer.absent === true ? "not found" : "couldn't check"]];
  }));
}

export function requireOneAgent(absent: AbsentAgents): never {
  throw new Error(`Install one of these, then rerun:${setupAgents.filter(agent => absent[agent] === "not found").map(agent => `\n  - ${SETUP_AGENTS[agent].name}: missing. ${AGENT_SOURCES[agent]}`).join("")}`);
}

export function requirePrerequisites(missing: readonly string[]): void {
  if (missing.length > 0) throw new Error(`Install these prerequisites, then rerun:\n${missing.map(item => `  - ${item}`).join("\n")}`);
}
