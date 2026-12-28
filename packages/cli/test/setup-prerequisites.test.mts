import { isolatedGitCredentials } from "../../../test-support/isolated-git-credentials.mts";
import { basename, dirname, join, delimiter, win32 } from "node:path";
import { resolveFleetStatePath } from "@cairn/contract/config";
import { claudeVersionRefusalLine } from "@cairn/contract/fleet";
import { createDockerBackendSelector } from "@cairn/host-service";
import assert from "node:assert/strict";
import { copyFile, mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os, { tmpdir } from "node:os";
import { test } from "node:test";
import { checkSetupPrerequisites } from "../src/setup-prerequisite-runtime.ts";
import { AGENT_SOURCES, AGENT_VERSIONS, missingPrerequisites as listMissing, readAbsentAgents, requirePrerequisites } from "../src/setup-prerequisites.ts";
import { SETUP_AGENTS, setupAgents } from "../src/setup-agent-types.ts";
import { agentCliExecutableFor, SETUP_AGENT_KINDS } from "@cairn/contract";
import { withOutsideCommands } from "../src/outside-command.ts";
import { LOCAL_TOOL_HANG_CEILING_MS } from "../src/outside-command-limits.ts";
import { SteppedAdmissionClock } from "./member-install-fixture.mts";
import { fixtureAgentResolution, loginShellAgent, UNUSABLE_AGY, writeFixtureLoginShell } from "../../../test-support/agent-cli.mts";
import { madeUpEnvironment } from "../../../test-support/made-up-environment.mts";
const resolveAgentCli = fixtureAgentResolution;
const missingPrerequisites = (runtime: Omit<Parameters<typeof listMissing>[0], "claudeRefusal">) => listMissing({ claudeRefusal: claudeVersionRefusalLine, ...runtime });

void test("prerequisites list every missing selection and never run an installer", async () => {
  const commands: string[][] = [];
  const missing = await missingPrerequisites({ resolveAgentCli, platform: "win32", runAgent: ({ command }, args) => {
      commands.push([command, ...args]);
      return Promise.resolve({ code: 127, output: "", missing: true });
    }, selection: { agents: ["claude", "codex"], gateway: true },
    visualCppPresent: () => false, selectDockerBackend: createDockerBackendSelector,
    run: (command, args) => { commands.push([command, ...args]); return Promise.resolve({ code: 127, output: "", missing: true }); } });
  assert.deepEqual(missing.map(line => line.split(": ")[0]), ["Git", "Claude Code", "Codex", "Docker", "Microsoft Visual C++ Runtime"]);
  assert.ok(missing.every(line => line.includes("https://")));
  assert.deepEqual(commands, [["git", "--version"], ["claude", "--version"], ["codex", "--version"], ["docker", "--version"], ["wsl.exe", "--exec", "docker", "--version"]]);
  assert.throws(() => requirePrerequisites(missing), /Install these prerequisites/u);
});

void test("macOS checks pass silently, skip unselected tools, and avoid Apple's Git dialog without Command Line Tools", async () => {
  for (const [agent, code, checked, missing] of [["codex", 0, ["xcode-select", "git", "codex"], []], ["claude", 1, ["xcode-select", "claude"], ["Xcode Command Line Tools", "Git", "Claude Code"]]] as const) {
    const commands: string[] = [];
    const run = (program: string) => { const command = basename(program); commands.push(command); return Promise.resolve({ code, output: code !== 0 ? "" : command === "xcode-select" ? "/Library/Developer/CommandLineTools" : command === "codex" ? "codex-cli 0.100.0" : `${command} version 2` }); };
    const found = await missingPrerequisites({ resolveAgentCli, platform: "darwin", selection: { agents: [agent], gateway: false },
      run, runAgent: ({ executable }) => run(executable) });
    assert.deepEqual([commands, found.map(line => line.split(": ")[0])], [checked, missing]);
    if (missing.length === 0) requirePrerequisites(found);
  }
});

void test("each agent has its own install page", () => {
  assert.deepEqual(AGENT_SOURCES, { claude: "https://code.claude.com/docs/en/setup", codex: "https://developers.openai.com/codex/cli/",
    gemini: "https://antigravity.google/docs/cli" });
});

void test("setup's table of agents names every kind of the contract with the contract's program", () => {
  assert.deepEqual(SETUP_AGENTS, { claude: { name: "Claude Code", command: "claude" }, codex: { name: "Codex", command: "codex" }, gemini: { name: "Gemini", command: "agy" } });
  assert.deepEqual(setupAgents.map(kind => [kind, SETUP_AGENTS[kind].command]), SETUP_AGENT_KINDS.map(kind => [kind, agentCliExecutableFor(kind)]));
});

void test("a chosen Gemini is checked as agy, and a missing one is listed like a missing Codex without an install", async () => {
  const check = async (code: number, output: string) => {
    const commands: string[][] = [];
    const missing = await missingPrerequisites({ resolveAgentCli, platform: "linux", selection: { agents: ["gemini"], gateway: false },
      run: () => Promise.resolve({ code: 0, output: "git version 2" }),
      runAgent: ({ command }, args) => { commands.push([command, ...args]); return Promise.resolve({ code, output, ...(code === 127 ? { missing: true } : {}) }); } });
    return [missing, commands];
  };
  const asked = [["agy", "--version"]];
  assert.deepEqual(await check(0, "1.6.4\n"), [[], asked]);
  assert.deepEqual(await check(127, ""), [["Gemini: missing. https://antigravity.google/docs/cli"], asked]);
  assert.deepEqual(await check(0, "agy help"), [["Gemini: unexpected version (agy help). https://antigravity.google/docs/cli"], asked]);
});

void test("each agent has its own version pattern", () => {
  assert.deepEqual(AGENT_VERSIONS, { claude: /^\d+\.\d+\.\d+ \(Claude Code\)$/u, codex: /^codex-cli \d+\.\d+\.\d+(?:[-+][\w.-]+)?$/u,
    gemini: /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/u });
});

for (const { state, script, reason } of UNUSABLE_AGY) void test(`an update goes on beside Claude Code with agy ${state}`, { skip: process.platform === "win32" }, async context => {
  const home = await mkdtemp(join(tmpdir(), "prerequisite-optional-agy-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  const { executable, environment } = await loginShellAgent(home, "claude", 'console.log("2.1.330 (Claude Code)");');
  await writeFile(join(home, "git"), "#!/bin/sh\nprintf 'git version 2\\n'\n", { mode: 0o700 });
  if (script !== undefined) await writeFile(join(dirname(executable), "agy"), script, { mode: 0o700 });
  const check = async (agents: readonly string[], isTerminal = false) => {
    const printed: string[] = [];
    const answers = { nodeId: "member", role: "member", agents, destination: { modelGatewayMachine: null } } as Parameters<typeof checkSetupPrerequisites>[0];
    await checkSetupPrerequisites(answers, "linux", { ...madeUpEnvironment(home), ...environment }, context.signal, { isTerminal, write: text => printed.push(text) });
    return isTerminal ? printed.join("") : printed.filter(text => text.includes("Gemini"));
  };
  assert.deepEqual(await check(["claude", "gemini"]), [`cairn: Continuing without Gemini: ${reason}. ${AGENT_SOURCES.gemini}\n`]);
  // On a terminal the wait's own line is still open, so the notice needs a new one.
  assert.ok((await check(["claude", "gemini"], true)).includes(`s)\ncairn: Continuing without Gemini: ${reason}. `));
  await assert.rejects(check(["gemini"]), /^Error: Install these prerequisites, then rerun:\n {2}- Gemini: /u);
  await assert.rejects(check(["claude", "codex"]), /- Codex: missing\./u);
});

void test("only a confirmed absence counts as not installed, and a cancel ends the lookup", async () => {
  const absent = (command: string) => ({ found: false, command, absent: true, detail: "not there" }) as const;
  const read = (codex: () => ReturnType<Parameters<typeof readAbsentAgents>[0]>, signal = new AbortController().signal) =>
    readAbsentAgents(command => command === "codex" ? codex() : resolveAgentCli(command), { signal });
  assert.deepEqual(await read(() => Promise.resolve(absent("codex"))), { codex: "not found" });
  assert.deepEqual(await read(() => resolveAgentCli("codex")), {});
  assert.deepEqual(await read(() => Promise.resolve({ found: false, command: "codex", timedOut: true, detail: "took over 15 s" })), {});
  assert.deepEqual(await read(() => Promise.reject(new Error("timed out"))), {});
  const failedAgy = readAbsentAgents(command => command === "agy" ? Promise.reject(new Error("timed out")) : resolveAgentCli(command), { signal: new AbortController().signal });
  assert.deepEqual(await failedAgy, { gemini: "couldn't check" });
  await assert.rejects(read(() => Promise.reject(new Error("timed out")), AbortSignal.abort(new Error("Setup cancelled."))), { message: "Setup cancelled." });
});

void test("empty, malformed and failed versions stay in the list", async () => {
  for (const result of [{ code: 0, output: "" }, { code: 0, output: "wrong-tool 1" }, { code: 1, output: "broken" }]) {
    const missing = await missingPrerequisites({ resolveAgentCli, platform: "linux", selection: { agents: ["claude"], gateway: false }, run: () => Promise.resolve(result), runAgent: () => Promise.resolve(result) });
    assert.deepEqual(missing.map(line => line.split(": ")[0]), ["Git", "Claude Code"]);
  }
});

void test("a cold first Codex start passes within the agent ceiling and a hung Codex is reported by name", async () => {
  for (const finish of [44_000, Infinity]) {
    const clock = new SteppedAdmissionClock();
    const lines: string[] = [];
    let during: string | undefined;
    const missing = await missingPrerequisites({ resolveAgentCli, platform: "win32", selection: { agents: ["codex"], gateway: false },
      visualCppPresent: () => true, clock, say: line => { lines.push(line); },
      run: () => Promise.resolve({ code: 0, output: "git version 2" }),
      runAgent: (_lookup, _args, timeout) => {
        clock.step(2_000);
        during = lines.at(-1);
        clock.step(Math.min(finish, timeout) - 2_000);
        return finish <= timeout ? Promise.resolve({ code: 0, output: "codex-cli 0.171.0" }) : Promise.reject(new Error("agent fixture timed out"));
      } });
    assert.equal(during, "cairn: checking Codex (2s)");
    const hung = finish === Infinity;
    assert.deepEqual(missing.map(line => line.split(" https://")[0]), hung ? ["Codex: cannot check (agent fixture timed out)."] : []);
    assert.equal(lines.at(-1), hung ? "cairn: checking Codex (300s)" : "cairn: Codex checked in 44 s");
    assert.equal(clock.pendingTimers(), 0);
  }
});

for (const [state, answer] of [
  ["its daemon stopped", () => Promise.resolve({ code: 1, output: "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?" })],
  ["the daemon query timing out", () => Promise.reject(new Error("Tool command timed out"))],
] as const) {
  void test(`Windows prerequisites accept Docker in WSL with ${state}`, async () => {
    const commands: string[][] = [];
    const missing = await missingPrerequisites({ resolveAgentCli, platform: "win32", selection: { agents: [], gateway: true },
      selectDockerBackend: createDockerBackendSelector, visualCppPresent: () => true, runAgent: () => assert.fail("no agent selected"),
      run: (command, args) => { commands.push([command, ...args]); return args.includes("info") ? answer() : Promise.resolve(command === "docker" ? { code: 127, output: "", missing: true }
        : { code: 0, output: command === "wsl.exe" ? "Docker version 28.0.0" : `${command} version 2` }); } });
    assert.deepEqual(missing, []);
    assert.deepEqual(commands.slice(-3), [["docker", "--version"], ["wsl.exe", "--exec", "docker", "--version"],
      ["wsl.exe", "--exec", "docker", "info", "--format", "{{.ServerVersion}}"]]);
  });
}

for (const [reason, result, hint] of [
  ["WSL missing", { code: 127, output: "", missing: true }, "Docker: Install Docker Desktop or Docker in WSL"],
  ["distribution missing", { code: 4294967295, output: Buffer.from("Error code: Wsl/Service/WSL_E_DISTRO_NOT_FOUND", "utf16le").toString("utf8") }, "Docker: Install Docker Desktop or Docker in WSL"],
  ["no installed distributions", { code: 4294967295, output: "Windows Subsystem for Linux has no installed distributions." }, "Docker: Install Docker Desktop or Docker in WSL"],
  ["Docker missing", { code: 1, output: "execvpe(docker) failed: No such file or directory" }, "Docker in WSL: Install Docker"],
  ["permission denied", { code: 1, output: "execvpe(docker) failed: Permission denied" }, undefined],
  ["cannot tell", { code: 4294967295, output: "An unexpected error occurred." }, undefined],
] as const) {
  void test(`Windows Docker prerequisites report ${reason}`, async () => {
    const missing = await missingPrerequisites({ resolveAgentCli, platform: "win32", selection: { agents: [], gateway: true },
      selectDockerBackend: createDockerBackendSelector, visualCppPresent: () => true, runAgent: () => assert.fail("no agent selected"),
      run: command => Promise.resolve(command === "wsl.exe" ? result : command === "git" ? { code: 0, output: "git version 2" } : { code: 1, output: "" }) });
    assert.deepEqual(missing, [hint === undefined
      ? "Docker Desktop: cannot verify native or WSL Docker. https://www.docker.com/products/docker-desktop/"
      : `${hint}. https://github.com/trig-point/cairn/blob/main/docs/wiki/install/windows.md#docker-for-a-model-gateway`]);
  });
}

void test("Windows prerequisites name the docker group when WSL refuses the Linux user", async () => {
  const missing = await missingPrerequisites({ resolveAgentCli, platform: "win32", selection: { agents: [], gateway: true },
    selectDockerBackend: createDockerBackendSelector, visualCppPresent: () => true, runAgent: () => assert.fail("no agent selected"),
    run: (command, args) => Promise.resolve(command === "docker" ? { code: 127, output: "", missing: true }
      : command !== "wsl.exe" ? { code: 0, output: "git version 2" }
      : args.includes("info") ? { code: 1, output: "permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock" }
      : { code: 0, output: "Docker version 28.0.0" }) });
  assert.deepEqual(missing, ["Docker in WSL: Join the docker group. https://github.com/trig-point/cairn/blob/main/docs/wiki/install/windows.md#docker-for-a-model-gateway"]);
});

void test("Windows setup names the command when Git long paths are unset", async context => {
  const root = await mkdtemp(join(tmpdir(), "prerequisite-longpaths-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const agents = ["codex"] as const;
  const answers: Parameters<typeof checkSetupPrerequisites>[0] = { version: 1, role: "member", nodeId: "member", agents: [...agents], gatewayKinds: [],
    destination: { hostNodeId: "host", uplinkUrl: "wss://127.0.0.1/connector", reviewResearchHost: "host", modelGatewayMachine: null } };
  const environment = { ...await isolatedGitCredentials(root), USERPROFILE: root,
    CAIRN_CHECKED_PREREQUISITES: JSON.stringify({ agents, gateway: false }) };
  await assert.rejects(checkSetupPrerequisites(answers, "win32", environment, context.signal),
    { message: "Git long paths off. Run git config --global core.longpaths true." });
});

void test("direct Windows setup refreshes registry PATH before probing agents", { skip: process.platform === "win32" }, async context => {
  const { fakeToolPowerShell } = await import("./support/setup-tool-powershell.mts");
  const home = await mkdtemp(join(tmpdir(), "prerequisite-path-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  const tools = join(home, "registry-tools");
  await mkdir(tools);
  await writeFile(join(tools, "git"), "#!/bin/sh\nprintf 'git version 2\\n'\n", { mode: 0o700 });
  const lookup = { source: "C:\\tools\\claude.cmd", path: join(home, "agent-tools"), directory: tools };
  const environment: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, ...await fakeToolPowerShell(home, { lookup,
    script: `const source = require("node:fs").readFileSync(process.argv.at(-1), "utf8"); console.log(source.includes("$LASTEXITCODE") ? "2.1.330 (Claude Code)" : ${JSON.stringify(`${tools}${delimiter}${home}`)});`,
  }) };
  const shimShell = win32.join(environment.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const shellDirectory = `${lookup.path};${win32.dirname(process.execPath)}`;
  await mkdir(shellDirectory, { recursive: true });
  await copyFile(join(home, shimShell), join(shellDirectory, shimShell));
  const answers = { nodeId: "member", agents: ["claude" as const], destination: { modelGatewayMachine: null } };
  const progress: string[] = [];
  await assert.rejects(checkSetupPrerequisites(answers as Parameters<typeof checkSetupPrerequisites>[0], "win32", environment, new AbortController().signal,
    { isTerminal: false, write: text => { progress.push(text); } }), error => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /Visual C\+\+ Runtime/u);
    assert.doesNotMatch(error.message, /Git:|GitHub CLI:|Claude Code:/u);
    return true;
  });
  assert.equal(progress[0], "cairn: checking prerequisites\n");
});

void test("setup finds Codex on the login shell PATH", { skip: process.platform === "win32" }, async context => {
  const home = await mkdtemp(join(tmpdir(), "prerequisite-login-path-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  const { executable, environment } = await loginShellAgent(home, "codex", 'console.log("codex-cli 0.171.0");');
  await writeFile(join(home, "git"), "#!/bin/sh\nprintf 'git version 2\\n'\n", { mode: 0o700 });
  const answers = { nodeId: "member", agents: ["codex"], destination: { modelGatewayMachine: null } } as Parameters<typeof checkSetupPrerequisites>[0];
  const diagnostics: string[] = [];
  const commandLog = join(home, "setup-commands.jsonl");
  const check = (path: string) => withOutsideCommands({ platform: "linux", environment },
    () => checkSetupPrerequisites(answers, "linux", environment, context.signal, { isTerminal: false, write: text => diagnostics.push(text) }),
    { path, recordReceipt: false });
  const gh = join(home, "agent-bin", "gh");
  await writeFile(gh, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  await check(commandLog);
  const warning = "cairn: GitHub CLI not found on this machine\n";
  assert.ok(!diagnostics.includes(warning));
  const records = (await readFile(commandLog, "utf8")).trim().split("\n").map(line => JSON.parse(line) as { arguments: string[]; limit: { kind: string; milliseconds: number } });
  const logged = records.find(record => record.arguments.at(-1) === "gh")?.limit;
  const laneBin = join(dirname(resolveFleetStatePath(undefined, environment)), "connector", "lane-bin");
  await mkdir(laneBin, { recursive: true });
  await writeFile(join(laneBin, "gh"), "#!/bin/sh\nexit 127\n", { mode: 0o700 });
  environment.PATH = [laneBin, environment.PATH].join(delimiter);
  await rm(gh);
  await check(join(home, "setup-missing-gh.jsonl"));
  assert.deepEqual({ logged, missing: diagnostics.includes(warning) },
    { logged: { kind: "local", milliseconds: LOCAL_TOOL_HANG_CEILING_MS }, missing: true });
  await rm(executable);
  await assert.rejects(check(join(home, "setup-missing-codex.jsonl")), { message: /^Install these prerequisites, then rerun:\n {2}- Codex: missing\. https:\/\/\S+$/u });
});

void test("a Claude Code older than 2.1.330 is refused until Cairn is registered with it, and then only named", { skip: process.platform === "win32" }, async context => {
  const old = "Update Claude Code to 2.1.330 or newer", needed = "Setup needs Claude Code 2.1.330 or newer";
  const entry = { mcpServers: { "cairn-corpus": {} } }, other = { mcpServers: { other: {} } };
  for (const [version, role, platform, files, refused] of [
    ["2.1.329", "member", "linux", {}, old],
    ["2.1.329", "member", "linux", { "config/cairn/config.json": {}, "claude/.claude.json": other }, old],
    ["2.1.329", "member", "linux", { "claude/.claude.json": entry }, undefined],
    ["2.1.329", "host", "darwin", { "config/cairn/config.json": {}, "claude/.claude.json": entry }, old],
    ["2.1.329", "host", "darwin", { "state/cairn/mcp-registration.json": { version: 1, owned: {} } }, undefined],
    ["2.1.330", "member", "linux", {}, undefined],
    ["broken", "member", "linux", {}, `Claude Code: unexpected version (broken (Claude Code)). ${needed}`],
    [undefined, "member", "linux", {}, `Claude Code: missing. ${needed}`],
  ] as const) {
    const home = await mkdtemp(join(tmpdir(), "prerequisite-claude-"));
    context.after(() => rm(home, { recursive: true, force: true }));
    const { environment, executable } = await loginShellAgent(home, "claude", `console.log("${version ?? ""} (Claude Code)");`);
    if (version === undefined) await rm(executable);
    for (const [name, answer] of [["git", "git version 2"], ["xcode-select", "/tools"]] as const) await writeFile(join(home, name), `#!/bin/sh\necho '${answer}'\n`, { mode: 0o700 });
    for (const [name, content] of Object.entries(files)) {
      await mkdir(dirname(join(home, name)), { recursive: true });
      await writeFile(join(home, name), JSON.stringify(content));
    }
    const answers = { nodeId: "node", role, agents: ["claude"], destination: { modelGatewayMachine: null } } as unknown as Parameters<typeof checkSetupPrerequisites>[0];
    const progress: string[] = [];
    const checked = checkSetupPrerequisites(answers, platform, { ...madeUpEnvironment(home), ...environment }, context.signal, { isTerminal: true, write: text => progress.push(text) });
    if (refused === undefined) await checked;
    else await assert.rejects(checked, error => { assert.equal((error as Error).message.split(" https://")[0], `Install these prerequisites, then rerun:\n  - ${refused}.`); return true; });
    // On a terminal the wait's own line is still open, so the warning needs a new one.
    assert.equal(progress.join("").includes(`s)\ncairn: ${old}, or it can't review.\n`), version === "2.1.329" && refused === undefined, progress.join(""));
  }
});

void test("setup finds GitHub CLI through the account shell when SHELL is unset", { skip: process.platform === "win32" }, async context => {
  const home = await mkdtemp(join(tmpdir(), "prerequisite-account-shell-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  const shell = join(home, "account-shell");
  await writeFixtureLoginShell(shell, 'export PATH="$HOME/bin"');
  const defaultProfile = join(home, ".zshrc");
  await writeFile(defaultProfile, 'export PATH="$HOME"\n');
  await mkdir(join(home, "bin"));
  await writeFile(join(home, "bin", "gh"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const account = os.userInfo();
  const userInfo = context.mock.method(os, "userInfo", () => ({ ...account, shell }));
  syncBuiltinESMExports();
  context.after(() => { userInfo.mock.restore(); syncBuiltinESMExports(); });
  const answers: Parameters<typeof checkSetupPrerequisites>[0] = { version: 1, role: "member", nodeId: "member", agents: ["codex"], gatewayKinds: [],
    destination: { hostNodeId: "host", uplinkUrl: "wss://127.0.0.1/connector", reviewResearchHost: "host", modelGatewayMachine: null } };
  const environment = { HOME: home, ZDOTDIR: home, ENV: defaultProfile, PATH: home,
    CAIRN_CHECKED_PREREQUISITES: JSON.stringify({ agents: answers.agents, gateway: false }) };
  const diagnostics: string[] = [];
  const path = join(home, "setup-commands.jsonl");
  await withOutsideCommands({ platform: "linux", environment },
    () => checkSetupPrerequisites(answers, "linux", environment, context.signal, { isTerminal: false, write: text => diagnostics.push(text) }),
    { path, recordReceipt: false });
  const records = (await readFile(path, "utf8")).trim().split("\n").map(line => JSON.parse(line) as { tool: string; exitCode: number });
  assert.deepEqual({ commands: records.map(({ tool, exitCode }) => ({ tool, exitCode })), warnings: diagnostics.filter(line => line.includes("GitHub CLI not found")) },
    { commands: [{ tool: basename(shell), exitCode: 0 }], warnings: [] });
});
