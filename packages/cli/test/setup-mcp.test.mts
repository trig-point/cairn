import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, win32 } from "node:path";
import { loginShellAgent, writeFixtureLoginShell } from "../../../test-support/agent-cli.mts";
import { launchFixture } from "./support/corpus-launch-fixture.mts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS as ceiling } from "./support/backup-hang-ceiling.mts";
import type { SetupAnswers } from "../src/setup-answer-schema.ts";
import type { SetupContext } from "../src/setup-runner.ts";
import { runSetupSteps } from "../src/setup-runner.ts";
import { SetupCancelled } from "../src/setup-types.ts";
import { readReceipt, receiptPath } from "@cairn/contract/install-receipt";
const mux = await import("../src/mcp-mux-runtime.ts");
mock.module("../src/mcp-mux-runtime.ts", { namedExports: { ...mux,
  verifyPinnedMux: () => Promise.resolve("/fixture/mux"), preparePinnedMux: () => Promise.resolve("/fixture/mux"),
} });
mock.module("../src/node-version.ts", { namedExports: { probeNodeVersion: () => Promise.resolve(process.version) } });
const launches: { program: string; args: readonly string[]; script: string; signal: AbortSignal }[] = [];
const { captureLoggedToolProcess, ...toolProcess } = await import("../src/setup-tool-process.ts");
mock.module("../src/setup-tool-process.ts", { namedExports: { ...toolProcess, captureLoggedToolProcess: (...parameters: Parameters<typeof captureLoggedToolProcess>) => {
  const [context, program, args] = parameters;
  if (!program.endsWith("powershell.exe")) return captureLoggedToolProcess(...parameters);
  const script = readFileSync(args.at(-1)!, "utf8").replace(/^\uFEFF/u, "");
  launches.push({ program, args, script, signal: context.signal });
  if (script.includes("# cairn-operation: resolve-cli")) {
    return Promise.resolve({ exitCode: 0, stdout: "cairn-task-result:" + JSON.stringify({ status: "resolved", source: "C:\\tools\\codex.cmd", path: "C:\\tools" }), stderr: "" });
  }
  return Promise.resolve({ exitCode: 0, stdout: "[]", stderr: "" });
} } });
const { readClaudeCorpusDefinition } = await import("../src/mcp-install.ts");
const { claudeTarget, readRegistrationRecord, saveRegistrationRecord } = await import("../src/mcp-registration-record.ts");
const { cairnShaped, missingMcpRegistrationWarnings, setupMcpSteps, repointStaleMcpRegistrations: repointRegistrations } = await import("../src/setup-mcp.ts");
const repointStaleMcpRegistrations = (...args: Parameters<typeof repointRegistrations>) =>
  repointRegistrations(args[0], args[1], args[2], args[3], command => Promise.resolve({ found: false, command, absent: true, detail: "fixture CLI absent" }));
const { withLoggedServiceCommands } = await import("../src/setup-command-runner.ts");
const signal = new AbortController().signal;
const options = { timeout: ceiling };
const [capturedCodex] = JSON.parse(await readFile(new URL("./fixtures/setup-mcp/codex-list.json", import.meta.url), "utf8")) as { name: string; enabled: boolean; transport: { type: string; command: string; args: string[]; env: null; cwd: null; env_vars: string[] } }[];
const recorded = JSON.parse(await readFile(new URL("./fixtures/setup-cloudflare/resources.json", import.meta.url), "utf8")) as {
  testInputs: { uplinkUrl: string; corpusRepository: string };
};
const response = (stdout: string, exitCode = 0, stderr = "") => ({ stdout, exitCode, stderr });
async function fixture(platform: NodeJS.Platform = "darwin") {
  const sample = await launchFixture();
  const answers: SetupAnswers = { version: 1, role: "member", nodeId: "fixture", agents: ["codex"], gatewayKinds: [],
    destination: { hostNodeId: "host", uplinkUrl: recorded.testInputs.uplinkUrl, reviewResearchHost: "host", corpusRepository: recorded.testInputs.corpusRepository, modelGatewayMachine: null } };
  const context: SetupContext<SetupAnswers> = { answers, environment: sample.inputs.environment, platform, repositoryRoot: sample.releaseSlot };
  return { ...sample, context };
}

void test("MCP check retains a public config parse failure without raw config", options, async context => {
  const sample = await fixture();
  context.after(sample.cleanup);
  await writeFile(sample.paths.configPath, '{"credential":"synthetic-secret"');
  const steps = setupMcpSteps(() => Promise.resolve(response(JSON.stringify([capturedCodex]))));
  const lines: string[] = [];
  const result = await runSetupSteps(steps, sample.context, { print: line => lines.push(line) });
  assert.equal(result.exitCode, 1);
  assert.equal(result.reason, `Cairn config file "${sample.paths.configPath}" is not valid JSON.`);
  assert.deepEqual(lines, [`setup-mcp-codex: ${result.reason}`]);
  assert.doesNotMatch(JSON.stringify({ result, lines }), /synthetic-secret/);
});

void test("MCP registration adopts a matching definition, adds only when absent and adopts an uncertain write", options, async context => {
  const sample = await fixture(process.platform === "win32" ? "win32" : "darwin");
  context.after(sample.cleanup);
  for (const uncertain of [false, true]) {
    let entries: unknown[] = [];
    let writes = 0;
    const progress: string[] = [];
    const steps = setupMcpSteps((_context, agent, args) => {
      assert.equal(agent, "codex");
      if (args[1] === "list") return Promise.resolve(response(JSON.stringify(entries)));
      assert.deepEqual(args, ["mcp", "add", "cairn-corpus", "--env", `XDG_CONFIG_HOME=${sample.context.environment.XDG_CONFIG_HOME}`, "--", process.execPath, sample.serverPath]);
      writes++;
      entries = [{ ...capturedCodex, transport: { ...capturedCodex!.transport, command: args[6], args: args.slice(7), env: { XDG_CONFIG_HOME: sample.context.environment.XDG_CONFIG_HOME } } }];
      if (uncertain) throw new Error("reply lost");
      return Promise.resolve(response(""));
    }, { isTerminal: false, write: text => { progress.push(text); } });
    assert.equal((await runSetupSteps(steps, sample.context, { print: () => undefined })).exitCode, 0);
    assert.equal((await runSetupSteps(steps, sample.context, { print: () => undefined })).exitCode, 0);
    assert.equal(writes, 1);
    assert.deepEqual(progress, ["checking codex MCP", "registering codex MCP", "checking codex MCP", "checking codex MCP"].flatMap(label => [`cairn: ${label}\n`, `cairn: ${label}: done\n`]));
  }
});

void test("Claude uses CLI user scope plus exact config arrays and adopts the existing installer launch on a host", options, async context => {
  const sample = await fixture();
  context.after(sample.cleanup);
  const step = setupMcpSteps(() => Promise.reject(new Error("Claude check launched its CLI")))[0]!;
  const selected = { ...sample.context, answers: { ...sample.context.answers, role: "host" as const, agents: ["claude" as const] } };
  const definition = (await readClaudeCorpusDefinition({ ...selected, architecture: "arm64" })).registration;
  assert.equal(definition.args.some(value => value.startsWith("AIDB_ROOT=")), true);
  await writeFile(join(sample.home, ".claude.json"), JSON.stringify({ mcpServers: { "cairn-corpus": definition } }));
  assert.equal((await runSetupSteps([step], selected, { print: () => undefined })).exitCode, 0);
  await writeFile(join(sample.home, ".claude.json"), JSON.stringify({ mcpServers: { "cairn-corpus": { ...definition, args: [definition.args.join(" ")] } } }));
  assert.equal((await step.check(selected, signal)).state, "conflicting");
  // A default XDG_CONFIG_HOME in env is not dropped for the mux launch.
  await writeFile(join(sample.home, ".claude.json"), JSON.stringify({ mcpServers: { "cairn-corpus": { ...definition, env: { XDG_CONFIG_HOME: join(sample.home, ".config") } } } }));
  assert.equal((await step.check(selected, signal)).state, "conflicting");
  assert.equal(step.applies(sample.context), false);
});

void test("Windows Claude and Codex use the installed absolute Node and bundle, including spaces", options, async context => {
  const sample = await fixture();
  context.after(sample.cleanup);
  const command = { nodePath: "C:\\Program Files\\nodejs\\node.exe", serverPath: win32.join("C:\\", "Users", "test", "release slot", "packages", "mcp", "dist", "server.mjs") };
  const raw = { ...sample.raw, connector: { ...sample.raw.connector, corpusMcpHost: command } };
  await writeFile(sample.paths.configPath, JSON.stringify(raw));
  for (const agent of ["codex", "claude"] as const) {
    const selected = { ...sample.context, platform: "win32" as const, environment: { ...sample.context.environment, USERPROFILE: sample.home }, answers: { ...sample.context.answers, agents: [agent] } };
    let observed: readonly string[] = [];
    const step = setupMcpSteps((_context, _agent, args) => {
      if (args[1] === "list") return Promise.resolve(response("[]"));
      observed = args;
      return Promise.resolve(response(""));
    }).find(candidate => candidate.id === `setup-mcp-${agent}`)!;
    assert.equal((await step.check(selected, signal)).state, "absent");
    await step.action(selected, {} as never, signal);
    const configEnvironment = `XDG_CONFIG_HOME=${selected.environment.XDG_CONFIG_HOME}`;
    assert.deepEqual(observed, agent === "codex"
      ? ["mcp", "add", "cairn-corpus", "--env", configEnvironment, "--", command.nodePath, command.serverPath]
      : ["mcp", "add", "--scope", "user", "cairn-corpus", "-e", configEnvironment, "--", command.nodePath, command.serverPath]);
  }
});

void test("Darwin Claude delegates absent registration to cairn mcp install and adopts its read-back", options, async context => {
  const sample = await fixture();
  context.after(sample.cleanup);
  const selected = { ...sample.context, answers: { ...sample.context.answers, agents: ["claude" as const] } };
  let writes = 0;
  const steps = setupMcpSteps(async (_context, agent, args) => {
    assert.equal(agent, "cairn");
    assert.deepEqual(args, ["mcp", "install"]);
    writes++;
    const definition = (await readClaudeCorpusDefinition({ ...selected, architecture: "arm64" })).registration;
    await writeFile(join(sample.home, ".claude.json"), JSON.stringify({ mcpServers: { "cairn-corpus": definition } }));
    throw new Error("reply lost");
  });
  for (let attempt = 0; attempt < 2; attempt++) assert.equal((await runSetupSteps(steps, selected, { print: () => undefined })).exitCode, 0);
  assert.equal(writes, 1);
});

void test("the default registration observer dispatches argv and wraps a Windows command shim", options, async context => {
  const sample = await fixture();
  context.after(sample.cleanup);
  const platforms = process.platform === "win32" ? ["win32"] as const : ["darwin", "win32"] as const;
  for (const platform of platforms) {
    const environment = platform === "win32" ? { SystemRoot: "C:\\Windows", USERPROFILE: sample.home }
      : (await loginShellAgent(sample.home, "codex", 'if (process.argv.slice(2).join(" ") !== "mcp list --json") process.exit(3); console.log("[]");')).environment;
    const selected = { ...sample.context, platform, environment: { ...sample.context.environment, ...environment } };
    const before = launches.length;
    assert.equal((await setupMcpSteps()[0]!.check(selected, signal)).state, "absent");
    assert.equal(launches.length, before);
    const readBack = () => setupMcpSteps()[1]!.check(selected, signal);
    const check = platform === "win32" ? await withLoggedServiceCommands(
      { ...selected, architecture: process.arch, signal: AbortSignal.abort() }, readBack) : await readBack();
    assert.equal(check.state, "absent");
    if (platform === "win32") {
      const [lookup, launch] = launches.slice(before);
      assert.ok(lookup && launch);
      assert.equal(lookup.signal, signal);
      assert.equal(launch.signal, signal);
      assert.equal(lookup.program, launch.program);
      assert.equal(launch.program, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
      assert.deepEqual(launch.args.slice(0, -1), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"]);
      assert.equal(launch.script, "$env:PSModulePath = \"$PSHOME\\Modules;$env:PSModulePath\"; if (!(Test-Path -LiteralPath 'C:\\tools\\codex.cmd' -PathType Leaf)) { exit 127 }\n& 'C:\\tools\\codex.cmd' 'mcp' 'list' '--json'; if ($null -eq $LASTEXITCODE) { exit 1 }; exit $LASTEXITCODE");
    }
  }
});

type Launch = { command: string; args: readonly string[]; env: Record<string, string> };
const NEW_POSIX = { nodePath: "/new/node/bin/node", serverPath: "/new/release/packages/mcp/dist/server.mjs" };
const NEW_WINDOWS = { nodePath: "C:\\tools\\node-v22.23.4\\node.exe", serverPath: "D:\\cairn\\release new\\packages\\mcp\\dist\\server.mjs" };

let claudeProject = process.cwd();
while (!existsSync(join(claudeProject, ".git")) && dirname(claudeProject) !== claudeProject) claudeProject = dirname(claudeProject);
/** A fake agent CLI holding one registration that Claude persists in `.claude.json`, so `remove` and `add` change what `list` and the file report. */
async function registrationFixture(platform: "linux" | "win32" | "darwin", agent: "claude" | "codex", host: typeof NEW_POSIX) {
  const sample = await fixture();
  await writeFile(sample.paths.configPath, JSON.stringify({ ...sample.raw, connector: { ...sample.raw.connector, corpusMcpHost: host } }));
  const selected = { ...sample.context, platform, answers: { ...sample.context.answers, agents: [agent] } };
  const environment = selected.environment.XDG_CONFIG_HOME === undefined ? {} : { XDG_CONFIG_HOME: selected.environment.XDG_CONFIG_HOME };
  let registered: Launch | undefined;
  const state = { scope: "user" as "user" | "local", calls: [] as (readonly string[])[], failAdd: false, get registered() { return registered; }, set registered(value: Launch | undefined) {
    registered = value;
    const servers = value === undefined ? {} : { "cairn-corpus": value };
    writeFileSync(join(sample.home, ".claude.json"), JSON.stringify(state.scope === "user" ? { mcpServers: servers } : { projects: { [claudeProject]: { mcpServers: servers } } }));
  } };
  const run: Parameters<typeof setupMcpSteps>[0] = (_context, called, args) => Promise.resolve(reply(called, args));
  const reply = (called: string, args: readonly string[]) => {
    if (called !== agent) return response("[]");
    state.calls.push(args);
    if (args[1] === "list") return response(JSON.stringify(state.registered === undefined ? [] : [{ ...capturedCodex, transport: { ...capturedCodex!.transport, ...state.registered } }]));
    if (args[1] === "remove") { state.registered = undefined; return response(""); }
    assert.equal(args[1], "add");
    if (state.failAdd) return response("", 1, "write failed");
    const separator = args.indexOf("--");
    const written = args.slice(0, separator).flatMap((word, index): [string, string][] => {
      const pair = args[index + 1]!;
      return word === "--env" || word === "-e" ? [[pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)]] : [];
    });
    state.registered = { command: args[separator + 1]!, args: args.slice(separator + 2), env: Object.fromEntries(written) };
    return response("");
  };
  return { sample, selected, environment, state, run, step: setupMcpSteps(run).find(candidate => candidate.id === `setup-mcp-${agent}`)! };
}

void test("a registration naming an earlier release or Node is repointed to the installed ones", options, async context => {
  for (const [platform, agent, host, stale] of [
    ["linux", "claude", NEW_POSIX, { command: NEW_POSIX.nodePath, args: ["/old/release/packages/mcp/dist/server.mjs"] }],
    ["linux", "codex", NEW_POSIX, { command: NEW_POSIX.nodePath, args: ["/old/release/packages/mcp/dist/server.mjs"] }],
    ["linux", "codex", NEW_POSIX, { command: "/old/node-v22.22.2/bin/node", args: [NEW_POSIX.serverPath] }],
    ["win32", "codex", NEW_WINDOWS, { command: NEW_WINDOWS.nodePath, args: ["D:\\cairn\\release old\\packages\\mcp\\dist\\server.mjs"] }],
    ["win32", "codex", NEW_WINDOWS, { command: "C:\\tools\\node-v22.22.2\\NODE.EXE", args: [NEW_WINDOWS.serverPath] }],
  ] as const) {
    const { sample, selected, environment, state, step } = await registrationFixture(platform, agent, host);
    context.after(sample.cleanup);
    state.registered = { ...stale, env: environment };
    const outcome = await runSetupSteps([step], selected, { print: () => undefined });
    assert.equal(outcome.exitCode, 0, outcome.reason);
    assert.deepEqual(state.registered, { command: host.nodePath, args: [host.serverPath], env: environment });
    const writes = state.calls.filter(args => args[1] === "remove" || args[1] === "add").map(args => args.slice(0, agent === "codex" ? 3 : 5));
    assert.deepEqual(writes, agent === "codex" ? [["mcp", "remove", "cairn-corpus"], ["mcp", "add", "cairn-corpus"]]
      : [["mcp", "remove", "--scope", "user", "cairn-corpus"], ["mcp", "add", "--scope", "user", "cairn-corpus"]]);
  }
});

void test("a registration pins an own XDG_STATE_HOME, adds it to an earlier one and leaves the default out", options, async context => {
  for (const agent of ["codex", "claude"] as const) {
    const { sample, selected, environment, state, run, step } = await registrationFixture("linux", agent, NEW_POSIX);
    context.after(sample.cleanup);
    const stateHome = join(sample.home, "own-state");
    const own = { ...selected, environment: { ...selected.environment, XDG_STATE_HOME: stateHome } };
    const launch = { command: NEW_POSIX.nodePath, args: [NEW_POSIX.serverPath] };
    const pinned = { ...launch, env: { ...environment, XDG_STATE_HOME: stateHome } };
    for (const earlier of [undefined, { ...launch, env: environment }]) {
      state.registered = earlier;
      assert.equal((await runSetupSteps([step], own, { print: () => undefined })).exitCode, 0);
      assert.deepEqual(state.registered, pinned);
    }
    state.registered = { ...launch, env: environment };
    // The fake CLI mirrors every registration into `.claude.json`, so Codex's run needs it removed.
    if (agent === "codex") await rm(join(sample.home, ".claude.json"));
    assert.deepEqual(await repointStaleMcpRegistrations(own, signal, run), [agent]);
    assert.deepEqual(state.registered, pinned);
    state.registered = { ...launch, env: { ...environment, XDG_STATE_HOME: "/elsewhere" } };
    assert.equal((await step.check(own, signal)).state, "conflicting");
    state.registered = undefined;
    const usual = { ...selected, environment: { ...selected.environment, XDG_STATE_HOME: join(sample.home, ".local", "state") } };
    assert.equal((await runSetupSteps([step], usual, { print: () => undefined })).exitCode, 0);
    assert.deepEqual(state.registered, { ...launch, env: environment });
  }
});

void test("an upgrade repoints only a stale registration and leaves macOS Claude to cairn mcp install", options, async context => {
  const oldPosix = { command: NEW_POSIX.nodePath, args: ["/cairn-release-98c9cd44/packages/mcp/dist/server.mjs"] };
  const oldWindows = { command: NEW_WINDOWS.nodePath, args: ["C:\\cairn-release-98c9cd44\\packages\\mcp\\dist\\server.mjs"] };
  for (const [platform, agent, host, registered, repointed] of [["linux", "claude", NEW_POSIX, oldPosix, ["claude"]], ["win32", "codex", NEW_WINDOWS, oldWindows, ["codex"]],
    ["linux", "codex", NEW_POSIX, { command: NEW_POSIX.nodePath, args: [NEW_POSIX.serverPath] }, []], ["darwin", "claude", NEW_POSIX, oldPosix, []]] as const) {
    const { sample, selected, environment, state, run } = await registrationFixture(platform, agent, host);
    context.after(sample.cleanup);
    state.registered = { ...registered, env: environment };
    assert.deepEqual(await repointStaleMcpRegistrations(selected, signal, run), repointed);
    assert.deepEqual(state.registered, repointed.length === 0 ? { ...registered, env: environment } : { command: host.nodePath, args: [host.serverPath], env: environment });
    // Install runs the repoint in its own process; the receipt run its record opens ends there too (CAI-3781).
    const receipt = await readReceipt(receiptPath(selected.environment, platform)!);
    assert.deepEqual([receipt?.runs.length ?? 0, receipt?.runs.filter((entry) => !entry.ended).length ?? 0], [repointed.length, 0]);
  }
});

void test("a macOS member registers Claude's corpus MCP without a publisher config", options, async context => {
  // A member config has no fleet; its host may have no corpus, which leaves the canonical node unset.
  for (const canonicalNodeId of ["host", undefined]) {
    const { sample, selected, environment, state, step } = await registrationFixture("darwin", "claude", NEW_POSIX);
    context.after(sample.cleanup);
    const member = { ...sample.raw, sidecar: { ...sample.raw.sidecar, fleet: undefined }, corpus: { ...sample.raw.corpus, canonicalNodeId }, connector: { ...sample.raw.connector, corpusMcpHost: NEW_POSIX } };
    await writeFile(sample.paths.configPath, JSON.stringify(member));
    await rm(sample.paths.publisherConfigPath);
    const outcome = await runSetupSteps([step], selected, { print: () => undefined });
    assert.equal(outcome.exitCode, 0, outcome.reason);
    assert.deepEqual(state.registered, { command: NEW_POSIX.nodePath, args: [NEW_POSIX.serverPath], env: environment });
  }
});

void test("a macOS member replaces the mcp-mux Claude registration an earlier Cairn wrote and leaves any other", options, async context => {
  for (const [registered, replaced] of [["recorded", true], ["other HOME", false], ["unrecorded", false], ["refused duplicate", false]] as const) {
    const { sample, selected, environment, state, step } = await registrationFixture("darwin", "claude", NEW_POSIX);
    context.after(sample.cleanup);
    // The earlier build ran `cairn mcp install` while this machine still had a host-shaped config.
    await writeFile(sample.paths.configPath, JSON.stringify(sample.raw));
    const old = await readClaudeCorpusDefinition({ ...selected, architecture: "arm64" });
    await mkdir(sample.paths.cairnState, { recursive: true });
    const definition = { ...old, claudeTarget: claudeTarget(selected.environment) };
    // A refused duplicate leaves the proposal pending; the matched registration was never Cairn's write.
    const saved = registered === "refused duplicate" ? { version: 1 as const, pending: { id: randomUUID(), stage: "fresh-add" as const, proposed: definition, adopt: false, replacement: "duplicate" as const } } : { version: 1 as const, owned: definition };
    const recordPath = join(sample.paths.cairnState, "mcp-registration.json");
    if (registered !== "unrecorded") {
      await saveRegistrationRecord(recordPath, saved);
      assert.deepEqual(await readRegistrationRecord(recordPath), saved);
    }
    await writeFile(sample.paths.configPath, JSON.stringify({ ...sample.raw, sidecar: { ...sample.raw.sidecar, fleet: undefined }, connector: { ...sample.raw.connector, corpusMcpHost: NEW_POSIX } }));
    state.registered = { ...old.registration, args: old.registration.args.map(word => registered === "other HOME" && word.startsWith("HOME=") ? "HOME=/elsewhere" : word) };
    const outcome = await runSetupSteps([step], selected, { print: () => undefined });
    assert.deepEqual([outcome.exitCode, outcome.check?.state], replaced ? [0, undefined] : [1, "conflicting"], registered);
    assert.deepEqual(state.calls.map(args => args[1]).filter(verb => verb === "remove" || verb === "add"), replaced ? ["remove", "add"] : [], registered);
    if (replaced) assert.deepEqual(state.registered, { command: NEW_POSIX.nodePath, args: [NEW_POSIX.serverPath], env: environment });
  }
});

void test("a registration that differs in anything but the release or Node path still conflicts and is never rewritten", options, async context => {
  const old = "/old/release/packages/mcp/dist/server.mjs";
  for (const [agent, registered, scope] of [
    ["codex", { command: NEW_POSIX.nodePath, args: [old, "--extra"] }, undefined],
    ["codex", { command: NEW_POSIX.nodePath, args: ["/old/release/server.mjs"] }, undefined],
    ["codex", { command: NEW_POSIX.nodePath, args: ["old/release/packages/mcp/dist/server.mjs"] }, undefined],
    ["codex", { command: "/usr/bin/python3", args: [old] }, undefined],
    ["codex", { command: NEW_POSIX.nodePath, args: [old], env: { AIDB_ROOT: "other" } }, undefined],
    ["claude", { command: NEW_POSIX.nodePath, args: [old] }, "local"],
  ] as const) {
    const { sample, selected, environment, state, step } = await registrationFixture("linux", agent, NEW_POSIX);
    context.after(sample.cleanup);
    if (scope !== undefined) state.scope = scope;
    state.registered = { env: environment, ...registered };
    const outcome = await runSetupSteps([step], selected, { print: () => undefined });
    assert.equal(outcome.check?.state, "conflicting", JSON.stringify(registered));
    assert.equal(state.calls.some(args => args[1] === "remove" || args[1] === "add"), false);
  }
});

void test("a repoint whose add fails after the remove stops setup with the command that restores the registration", options, async context => {
  for (const [platform, agent, host, restore] of [
    ["linux", "codex", NEW_POSIX, "codex mcp add cairn-corpus --env 'XDG_CONFIG_HOME=<config>' -- /new/node/bin/node /new/release/packages/mcp/dist/server.mjs"],
    ["linux", "claude", NEW_POSIX, "claude mcp add --scope user cairn-corpus -e 'XDG_CONFIG_HOME=<config>' -- /new/node/bin/node /new/release/packages/mcp/dist/server.mjs"],
    ["win32", "codex", NEW_WINDOWS, "codex mcp add cairn-corpus --env 'XDG_CONFIG_HOME=<config>' -- C:\\tools\\node-v22.23.4\\node.exe 'D:\\cairn\\release new\\packages\\mcp\\dist\\server.mjs'"],
  ] as const) {
    const { sample, selected, environment, state, step } = await registrationFixture(platform, agent, host);
    context.after(sample.cleanup);
    state.registered = { command: host.nodePath, args: [host.serverPath.replace("new", "old")], env: environment };
    state.failAdd = true;
    const outcome = await runSetupSteps([step], selected, { print: () => undefined });
    assert.equal(state.registered, undefined);
    assert.equal(outcome.exitCode, 1);
    assert.equal(outcome.stepId, `setup-mcp-${agent}`);
    assert.equal(outcome.reason, `${agent} MCP add failed (exit 1): write failed\n${agent} MCP cairn-corpus was removed and not added back. Run: ${restore.replace("<config>", environment.XDG_CONFIG_HOME ?? "")}`);
  }
});

void test("a failed repoint names each agent, call, exit code and error without printing an environment value", options, async context => {
  const old = { command: NEW_POSIX.nodePath, args: ["/old/release/packages/mcp/dist/server.mjs"] };
  const earlier = "It still names the earlier release. Expected release /new/release, found /old/release.";
  for (const [fail, expected] of [
    [() => response("", 2, "WARNING: proceeding without PATH aliases\ncannot write synthetic-env-value TOKEN=abc\nsecond line"), `codex MCP remove failed (exit 2): cannot write [redacted] TOKEN=[redacted]\n${earlier}`],
    [() => { throw new Error("Service PATH did not contain codex"); }, `codex MCP remove failed: Service PATH did not contain codex\n${earlier}`],
    [() => { throw new Error("Tool command timed out"); }, `codex MCP remove failed: Tool command timed out\n${earlier}`],
    [() => response(""), "codex MCP read-back does not match. Expected release /new/release, found /old/release. It still names the earlier release."],
  ] as const) {
    const { sample, selected, environment, state, run } = await registrationFixture("linux", "codex", NEW_POSIX);
    context.after(sample.cleanup);
    state.registered = { ...old, env: environment };
    const scoped = { ...selected, environment: { ...selected.environment, EXAMPLE_TOKEN: "synthetic-env-value" } };
    // Claude reads the same saved entry and its remove fails first, so Codex must still be tried.
    const failing: typeof run = (called, agent, args, cancel) => agent === "claude" ? Promise.resolve(response("", 1, "claude broke"))
      : args[1] === "list" ? run(called, agent, args, cancel) : Promise.resolve().then(fail);
    await assert.rejects(repointStaleMcpRegistrations(scoped, signal, failing), (error: Error & { agents?: readonly string[] }) => {
      assert.deepEqual(error.agents, ["claude", "codex"]);
      assert.equal(error.message, `claude MCP remove failed (exit 1): claude broke\n${earlier}\n${expected}`);
      return true;
    });
  }
  const { sample, selected, environment, state } = await registrationFixture("linux", "codex", NEW_POSIX);
  context.after(sample.cleanup);
  state.registered = { ...old, env: environment };
  // Without a Claude entry the first call is Codex's first read, so a swallowed cancel would show here.
  await rm(join(sample.home, ".claude.json"));
  await assert.rejects(repointStaleMcpRegistrations(selected, signal, () => Promise.reject(new SetupCancelled())), SetupCancelled);
});

void test("a registration that cannot be read is named without failing, and a failed cairn mcp install shows its error", options, async context => {
  const old = { command: NEW_POSIX.nodePath, args: ["/old/release/packages/mcp/dist/server.mjs"] };
  for (const [unreadable, repointed, line] of [
    [1, [], "codex MCP registration skipped, it could not be read: codex MCP read-back failed (exit 1): no config"],
    [3, ["codex"], "codex MCP registered, but could not be read back: codex MCP read-back failed (exit 1): no config"],
  ] as const) {
    const { sample, selected, environment, state, run } = await registrationFixture("linux", "codex", NEW_POSIX);
    context.after(sample.cleanup);
    state.registered = { ...old, env: environment };
    let reads = 0;
    const printed: string[] = [];
    const failing: typeof run = (called, agent, args, cancel) => agent === "codex" && args[1] === "list" && ++reads === unreadable
      ? Promise.resolve(response("", 1, "no config")) : agent === "claude" ? Promise.resolve(response("")) : run(called, agent, args, cancel);
    await rm(join(sample.home, ".claude.json"));
    assert.deepEqual(await repointStaleMcpRegistrations(selected, signal, failing, text => { printed.push(text); }), repointed);
    assert.deepEqual(printed, [line]);
  }
  const { sample, selected } = await registrationFixture("darwin", "claude", NEW_POSIX);
  context.after(sample.cleanup);
  await writeFile(sample.paths.configPath, JSON.stringify(sample.raw));
  const stderr = "cairn: Acquiring MCP install lock\ncairn: Acquiring MCP install lock: done\nRegistration could not be saved\n";
  const steps = setupMcpSteps(() => Promise.resolve(response("", 1, stderr)));
  const outcome = await runSetupSteps([steps[0]!], selected, { print: () => undefined });
  assert.equal(outcome.reason, "claude MCP cairn mcp install failed (exit 1): Registration could not be saved");
});

void test("an upgrade says nothing about an agent CLI that is not installed, and names one it cannot read or look up", { ...options, skip: process.platform === "win32" }, async context => {
  const unread = "codex MCP registration skipped, it could not be read: ";
  const absent = [new RegExp(`^${unread}.*did not find codex`, "u")];
  for (const [label, codex, claudeEntry, codexConfig, printedLines, codexHome] of [
    ["not installed, no config folder", undefined, false, undefined, []],
    ["not installed, config without the entry", undefined, false, '[mcp_servers.other]\ncommand = "node"\n', []],
    ["not installed, config with the entry", undefined, false, '[mcp_servers.cairn-corpus]\ncommand = "synthetic-secret"\n', absent, ""],
    ["not installed, entry under CODEX_HOME", undefined, false, '[mcp_servers.cairn-corpus]\ncommand = "node"\n', absent, "elsewhere"],
    ["not installed, config unreadable", undefined, false, 'key = "synthetic-secret\n', absent],
    ["registered but its CLI is not found", undefined, true, undefined, []],
    ["Gemini's earlier entry without agy", undefined, false, undefined, [/^gemini MCP registration skipped: gemini MCP add failed: .*did not find agy\nIt still names the earlier release\./u]],
    ["installed and unreadable", "process.exit(1);", false, undefined, [new RegExp(`^${unread}codex MCP read-back failed \\(exit 1\\)`, "u")]],
    // Test contract corrected because: CAI-7936 reports CLI lookup failures for all installed-agent checks.
    ["lookup failed", undefined, false, undefined, [new RegExp(`^${unread}.*lookup failed \\(exit 3\\)`, "u"),
      /^Warning: Could not check whether Claude Code is installed\.$/u, /^Warning: Could not check whether Gemini is installed\.$/u]],
  ] as const) {
    const { sample, selected, environment, state } = await registrationFixture("linux", "claude", NEW_POSIX);
    context.after(sample.cleanup);
    // Claude's entry is read from its file, so a stale one reaches the write without its CLI.
    if (claudeEntry) state.registered = { command: NEW_POSIX.nodePath, args: ["/old/release/packages/mcp/dist/server.mjs"], env: environment };
    const agent = await loginShellAgent(sample.home, "codex", codex ?? "");
    if (codex === undefined) await rm(agent.executable);
    if (label === "lookup failed") await writeFile(agent.environment.SHELL, "#!/bin/sh\nexit 3\n");
    if (codexConfig !== undefined) {
      await mkdir(join(sample.home, codexHome || ".codex"));
      await writeFile(join(sample.home, codexHome || ".codex", "config.toml"), codexConfig);
    }
    const geminiFile = join(sample.home, ".gemini", "config", "mcp_config.json");
    const geminiEntry = label.startsWith("Gemini") ? JSON.stringify({ mcpServers: { "cairn-corpus": { command: NEW_POSIX.nodePath, args: ["/old/release/packages/mcp/dist/server.mjs"], env: environment } } }) : undefined;
    if (geminiEntry !== undefined) {
      await mkdir(dirname(geminiFile), { recursive: true });
      await writeFile(geminiFile, geminiEntry);
    }
    const scoped = { ...selected, environment: { ...selected.environment, ...agent.environment, CODEX_HOME: codexHome && join(sample.home, codexHome) } };
    const printed: string[] = [];
    const work = repointRegistrations(scoped, signal, undefined, line => { printed.push(line); });
    if (claudeEntry) await assert.rejects(work, { agents: ["claude"], message: /^claude MCP remove failed: .*did not find claude\nIt still names the earlier release\./u });
    else assert.deepEqual(await work, [], label);
    assert.equal(printed.length, printedLines.length, label);
    printedLines.forEach((line, index) => assert.match(printed[index]!, line, label));
    if (geminiEntry !== undefined) assert.equal(await readFile(geminiFile, "utf8"), geminiEntry);
    assert.doesNotMatch(printed.join("\n"), /synthetic-secret/u, label);
  }
});

void test("a repoint that changes only the Node path or an earlier registration's form does not name an earlier release", options, async context => {
  for (const [platform, form, still] of [
    ["linux", "node", "It still names the earlier Node path."],
    ["darwin", "mux", "The earlier registration is still there."],
  ] as const) {
    // The mux is a macOS form, and its paths are not absolute to a macOS host on a Windows runner.
    if (form === "mux" && process.platform === "win32") continue;
    for (const failing of ["remove", "read-back"] as const) {
      const { sample, selected, environment, state, run } = await registrationFixture(platform, "claude", NEW_POSIX);
      context.after(sample.cleanup);
      let registered: Launch = { command: "/old/node/bin/node", args: [NEW_POSIX.serverPath], env: environment };
      if (form === "mux") {
        await writeFile(sample.paths.configPath, JSON.stringify(sample.raw));
        const old = await readClaudeCorpusDefinition({ ...selected, architecture: "arm64" });
        await mkdir(sample.paths.cairnState, { recursive: true });
        await saveRegistrationRecord(join(sample.paths.cairnState, "mcp-registration.json"), { version: 1, owned: { ...old, claudeTarget: claudeTarget(selected.environment) } });
        await writeFile(sample.paths.configPath, JSON.stringify({ ...sample.raw, sidecar: { ...sample.raw.sidecar, fleet: undefined },
          connector: { ...sample.raw.connector, corpusMcpHost: { nodePath: process.execPath, serverPath: sample.serverPath } } }));
        registered = old.registration;
      }
      state.registered = registered;
      // A write that reports success and changes nothing leaves the read-back on the earlier registration.
      const broken: typeof run = (called, agent, args, cancel) => args[1] === failing ? Promise.resolve(response("", 1, "broke"))
        : failing === "read-back" ? Promise.resolve(response("")) : run(called, agent, args, cancel);
      const message = failing === "remove" ? `claude MCP remove failed (exit 1): broke\n${still}` : `claude MCP read-back does not match. ${still}`;
      await assert.rejects(repointStaleMcpRegistrations(selected, signal, broken), { message }, `${form} ${failing}`);
    }
  }
});

/** A registration fixture whose Cairn config sits at the default `HOME/.config`, scoped to `configured`, holding `registeredEnv` with spellings expanded. */
async function scopedRegistration(platform: "linux" | "win32", agent: "claude" | "codex", configured: string, registeredEnv: Readonly<Record<string, string>>, serverPath: "old" | "new") {
  const host = platform === "win32" ? NEW_WINDOWS : NEW_POSIX;
  const { sample, selected, state, run, step } = await registrationFixture(platform, agent, host);
  const defaultHome = join(sample.home, ".config");
  await mkdir(join(defaultHome, "cairn"), { recursive: true });
  await writeFile(join(defaultHome, "cairn", "config.json"), await readFile(sample.paths.configPath));
  const spelled = new Map([["default", defaultHome], ["default/", `${defaultHome}/`], ["DEFAULT", defaultHome.toUpperCase()], ["custom", sample.context.environment.XDG_CONFIG_HOME!]]);
  const withoutConfigHome = Object.fromEntries(Object.entries(selected.environment).filter(([name]) => name !== "XDG_CONFIG_HOME"));
  const scopeEnv: Record<string, string> = configured === "omitted" ? {} : { XDG_CONFIG_HOME: spelled.get(configured)! };
  const env = Object.fromEntries(Object.entries(registeredEnv).map(([name, value]) => [name, name === "XDG_CONFIG_HOME" ? spelled.get(value)! : value]));
  const oldServer = platform === "win32" ? "D:\\cairn\\release old\\packages\\mcp\\dist\\server.mjs" : "/old/release/packages/mcp/dist/server.mjs";
  const registered = { command: host.nodePath, args: [serverPath === "new" ? host.serverPath : oldServer], env };
  state.registered = registered;
  return { sample, host, scoped: { ...selected, environment: { ...withoutConfigHome, ...scopeEnv } }, scopeEnv, registered, state, run, step };
}

void test("setup writes no default XDG_CONFIG_HOME, a Windows install repoint keeps its spelling, and other scopes still conflict", options, async context => {
  for (const [platform, agent, configured, registeredEnv, serverPath, via, written] of [
    ["linux", "codex", "default", {}, "old", "repoint", "omitted"],
    ["linux", "claude", "default", {}, "old", "setup", "omitted"],
    ["linux", "codex", "omitted", { XDG_CONFIG_HOME: "default" }, "old", "repoint", "omitted"],
    ["linux", "codex", "default", { XDG_CONFIG_HOME: "default/" }, "old", "setup", "omitted"],
    ["linux", "codex", "default", {}, "new", "setup", "nothing"],
    ["win32", "codex", "default", {}, "old", "setup", "omitted"],
    ["win32", "codex", "default", {}, "old", "repoint", "default"],
    ["win32", "codex", "omitted", {}, "old", "repoint", "omitted"],
    ["win32", "codex", "default", { XDG_CONFIG_HOME: "default" }, "new", "setup", "nothing"],
    ["win32", "codex", "default", { XDG_CONFIG_HOME: "DEFAULT" }, "new", "setup", "conflict"],
    ["linux", "codex", "custom", {}, "old", "setup", "conflict"],
    ["linux", "codex", "default", { XDG_CONFIG_HOME: "custom" }, "old", "repoint", "conflict"],
    ["linux", "codex", "default", { AIDB_ROOT: "other" }, "old", "setup", "conflict"],
  ] as const) {
    const { sample, host, scoped, scopeEnv, registered, state, run, step } = await scopedRegistration(platform, agent, configured, registeredEnv, serverPath);
    context.after(sample.cleanup);
    const label = JSON.stringify({ platform, agent, configured, registeredEnv, serverPath, via });
    if (via === "setup") assert.equal((await runSetupSteps([step], scoped, { print: () => undefined })).exitCode, written === "conflict" ? 1 : 0, label);
    // The fake CLI mirrors every registration into `.claude.json`, so it goes to leave Claude with no entry to repoint.
    else {
      await rm(join(sample.home, ".claude.json"));
      assert.deepEqual(await repointStaleMcpRegistrations(scoped, signal, run), written === "conflict" ? [] : [agent], label);
    }
    const rewritten = written === "omitted" || written === "default";
    assert.deepEqual(state.registered, rewritten ? { command: host.nodePath, args: [host.serverPath], env: written === "default" ? scopeEnv : {} } : registered, label);
    assert.equal((await step.check(scoped, signal)).state, written === "conflict" ? "conflicting" : "done-and-ours", label);
    // A release before CAI-6057 compares env exactly, so only a write that keeps the scope's spelling can be repointed by its rollback.
    if (platform === "win32" && rewritten) assert.equal(cairnShaped(state.registered, scopeEnv, win32), via === "repoint", label);
  }
});

void test("a macOS host brings an mcp-mux registration that an earlier Cairn recorded up to date", options, async context => {
  const sample = await fixture();
  context.after(sample.cleanup);
  const selected = { ...sample.context, answers: { ...sample.context.answers, agents: ["claude" as const] } };
  const current = await readClaudeCorpusDefinition({ ...selected, architecture: "arm64" });
  const earlier = { ...current.registration, args: current.registration.args.filter(word => !word.startsWith("HERDR_PANE_ID=")) };
  const { HERDR_PANE_ID, ...environment } = current.environment;
  assert.ok(HERDR_PANE_ID);
  const digest = createHash("sha256").update(JSON.stringify({ registration: earlier, environment })).digest("hex");
  await mkdir(sample.paths.cairnState, { recursive: true });
  await saveRegistrationRecord(join(sample.paths.cairnState, "mcp-registration.json"), { version: 1, owned: { ...current, registration: earlier, environment, launchDigest: digest,
    prefix: current.prefix.filter(word => !word.startsWith("HERDR_PANE_ID=")), claudeTarget: claudeTarget(selected.environment) } });
  const save = (registration: object) => writeFile(join(sample.home, ".claude.json"), JSON.stringify({ mcpServers: { "cairn-corpus": registration } }));
  await save(earlier);
  let writes = 0;
  const steps = setupMcpSteps(async (_context, agent, args) => {
    assert.deepEqual([agent, ...args], ["cairn", "mcp", "install"]);
    writes++;
    await save(current.registration);
    return response("");
  });
  for (let attempt = 0; attempt < 2; attempt++) assert.equal((await runSetupSteps(steps, selected, { print: () => undefined })).exitCode, 0);
  assert.equal(writes, 1);
});

/** A stand-in for agy that changes its file as agy 1.6.4 does: every other server stays, and an added one is on. */
async function geminiFixture(content?: string) {
  const sample = await fixture(process.platform === "win32" ? "win32" : "darwin");
  await writeFile(sample.paths.configPath, JSON.stringify({ ...sample.raw, connector: { ...sample.raw.connector, corpusMcpHost: { nodePath: process.execPath, serverPath: sample.serverPath } } }));
  const file = join(sample.home, ".gemini", "config", "mcp_config.json");
  await mkdir(dirname(file), { recursive: true });
  if (content !== undefined) await writeFile(file, content);
  const context = { ...sample.context, environment: { ...sample.context.environment, USERPROFILE: sample.home }, answers: { ...sample.context.answers, agents: ["gemini" as const] } };
  const configHome = context.environment.XDG_CONFIG_HOME!, launch = { command: process.execPath, args: [sample.serverPath], env: { XDG_CONFIG_HOME: configHome }, disabled: false };
  const calls: (readonly string[])[] = [], codexCalls: (readonly string[])[] = [], lines: string[] = [];
  const run: Parameters<typeof setupMcpSteps>[0] = (_context, agent, args) => {
    // An upgrade also asks Codex.
    if (agent === "codex") {
      codexCalls.push(args);
      return Promise.resolve(response("[]"));
    }
    assert.equal(agent, "gemini");
    calls.push(args);
    const text = existsSync(file) ? readFileSync(file, "utf8") : "", saved = JSON.parse(text || "{}") as { mcpServers?: Record<string, unknown> };
    const others = Object.fromEntries(Object.entries(saved.mcpServers ?? {}).filter(([name]) => name !== "cairn-corpus"));
    const pair = args[3] ?? "", split = pair.indexOf("="), separator = args.indexOf("--");
    const added = { command: args[separator + 1], args: args.slice(separator + 2), env: { [pair.slice(0, split)]: pair.slice(split + 1) }, disabled: false };
    writeFileSync(file, JSON.stringify({ ...saved, mcpServers: { ...others, ...(args[1] === "add" ? { "cairn-corpus": added } : {}) } }));
    return Promise.resolve(response(""));
  };
  const setup = () => runSetupSteps(setupMcpSteps(run), context, { print: line => lines.push(line) });
  const add = ["mcp", "add", "--env", `XDG_CONFIG_HOME=${configHome}`, "cairn-corpus", "--", process.execPath, sample.serverPath];
  return { sample, context, file, launch, calls, codexCalls, lines, run, setup, add };
}
const OTHER_SERVER = { command: "/usr/bin/true", env: { MADE_UP_KEY: "made-up-value" }, unknownField: 1 };

void test("registration warnings distinguish an absent CLI from an unsuccessful lookup", options, async context => {
  const world = await geminiFixture("");
  context.after(world.sample.cleanup);
  const warnings = (absent: boolean) => missingMcpRegistrationWarnings(world.context, signal, ["gemini"],
    command => Promise.resolve({ found: false, command, ...(absent ? { absent: true as const } : { timedOut: true as const }), detail: "lookup timed out" }));
  assert.deepEqual(await warnings(true), []);
  assert.deepEqual(await warnings(false), ["Warning: Could not check whether Gemini is installed."]);
});

void test("Windows drive paths can produce a missing Gemini registration warning", options, async context => {
  const world = await geminiFixture("");
  context.after(world.sample.cleanup);
  const windows = { platform: "win32" as const, environment: { HOME: world.sample.home, Path: "C:\\Fixture\\bin" } };
  const paths: string[] = [];
  const warnings = await missingMcpRegistrationWarnings(windows, signal, ["gemini"], undefined, path => {
    paths.push(path);
    return Promise.resolve(path === "C:\\Fixture\\bin\\agy.cmd");
  });
  assert.ok(paths.includes("C:\\Fixture\\bin\\agy.cmd"));
  assert.match(warnings.join("\n"), /Gemini lacks cairn-corpus/u);
});

void test("update warns about installed Gemini without the corpus registration and leaves agent configs alone", options, async context => {
  const world = await geminiFixture();
  context.after(world.sample.cleanup);
  const home = world.sample.home, shell = join(home, "login-shell");
  const windows = process.platform === "win32";
  if (windows) await writeFile(join(home, "agy.cmd"), "@exit /b 1\r\n");
  else {
    await writeFixtureLoginShell(shell, 'export PATH="$HOME"');
    await writeFile(join(home, "agy"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  }
  const claude = join(home, ".claude.json"), codex = join(home, ".codex", "config.toml");
  await mkdir(dirname(codex), { recursive: true });
  await writeFile(claude, "{}");
  await writeFile(codex, "[mcp_servers]\n");
  const selected = { ...world.context, answers: { ...world.context.answers, agents: ["claude", "codex"] as const },
    environment: { ...world.context.environment, ...(windows ? { Path: home } : { SHELL: shell, PATH: home }) } };
  for (const content of ["", JSON.stringify({ mcpServers: { "aws-mcp": OTHER_SERVER } })]) {
    await writeFile(world.file, content);
    world.lines.length = 0;
    world.codexCalls.length = 0;
    assert.deepEqual(await repointRegistrations(selected, signal, world.run, line => world.lines.push(line)), []);
    assert.deepEqual(world.codexCalls, [["mcp", "list", "--json"]]);
    assert.ok(world.lines.some(line => line.includes("Gemini") && line.includes("cairn-corpus") && line.includes("cairn setup")), world.lines.join("\n"));
    assert.deepEqual(await Promise.all([world.file, claude, codex].map(file => readFile(file, "utf8"))), [content, "{}", "[mcp_servers]\n"]);
    assert.deepEqual(world.calls, []);
  }
});

void test("setup gives a chosen Gemini the tools once, repoints an earlier release's entry and writes no receipt line that the release before can't read", options, async context => {
  for (const before of ["no file", "an empty file", "another server", "an earlier release", "an upgrade"]) {
    const world = await geminiFixture(before === "an empty file" ? "" : undefined);
    context.after(world.sample.cleanup);
    const earlier = { ...world.launch, args: [join(dirname(world.sample.home), "old", "packages", "mcp", "dist", "server.mjs")] };
    const others = before === "no file" || before === "an empty file" ? {} : { other: OTHER_SERVER };
    if (before === "another server") await writeFile(world.file, JSON.stringify({ mcpServers: others, topLevel: 1 }));
    if (before === "an earlier release" || before === "an upgrade") await writeFile(world.file, JSON.stringify({ mcpServers: { ...others, "cairn-corpus": earlier }, topLevel: 1 }));
    if (before === "an upgrade") assert.deepEqual(await repointStaleMcpRegistrations(world.context, signal, world.run, line => world.lines.push(line)), ["gemini"]);
    for (let attempt = 0; attempt < 2; attempt++) assert.equal((await world.setup()).exitCode, 0, world.lines.join("\n"));
    assert.deepEqual(world.calls, [world.add], before);
    assert.deepEqual(JSON.parse(await readFile(world.file, "utf8")), { mcpServers: { ...others, "cairn-corpus": world.launch }, ...(others.other === undefined ? {} : { topLevel: 1 }) });
    const receipt = await readReceipt(receiptPath(world.context.environment, world.context.platform)!);
    assert.deepEqual(receipt?.entries.filter(entry => entry.kind === "mcp") ?? [], [], before);
  }
});

void test("setup changes nothing in a Gemini file whose entry is not its own, is switched off or can't be read, and says what to do", options, async context => {
  for (const [content, said] of [
    [{ command: "/elsewhere/server", args: [] }, "gemini MCP cairn-corpus differs. It is in <file>. Remove it with: agy mcp remove cairn-corpus"],
    ["switched off", "gemini MCP cairn-corpus is switched off in <file>. Switch it on with: agy mcp enable cairn-corpus"],
    ['{\n  // made-up-value\n  "mcpServers": {}\n}', "Cannot read gemini MCP cairn-corpus in <file>. It must be JSON without comments."],
    ['{ "mcpServers": { "other": "made-up-value', "Cannot read gemini MCP cairn-corpus in <file>. It must be JSON without comments."],
    ['{ "mcpServers": ["made-up-value"] }', "Cannot read gemini MCP cairn-corpus in <file>."],
  ] as const) {
    const world = await geminiFixture();
    context.after(world.sample.cleanup);
    const entry = content === "switched off" ? { ...world.launch, disabled: true } : content;
    await writeFile(world.file, typeof entry === "string" ? entry : JSON.stringify({ mcpServers: { other: OTHER_SERVER, "cairn-corpus": entry } }));
    const before = await readFile(world.file, "utf8"), outcome = await world.setup();
    assert.deepEqual([outcome.exitCode, outcome.reason, world.calls], [1, said.replace("<file>", world.file), []]);
    assert.doesNotMatch(JSON.stringify([outcome, world.lines]), /made-up-value/u);
    assert.equal(await readFile(world.file, "utf8"), before);
  }
});
