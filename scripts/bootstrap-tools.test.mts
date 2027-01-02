import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import { once } from "node:events";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { legacyCorpusHostname } from "../packages/cli/src/corpus-older-install.ts";
import { dirname, join, resolve, sep } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { loginShellAgent, UNUSABLE_AGY } from "../test-support/agent-cli.mts";
import { madeUpEnvironment } from "../test-support/made-up-environment.mts";
import { shellFixture } from "./test-fixtures/bootstrap/shell-fixture.mts";
import { confirmedInstallCommit } from "../packages/journeys/support/install-run-files.mts";
import { readReceipt } from "../packages/contract/src/install-receipt.ts";
import { SCRIPT_TEST_HANG_CEILING_MILLISECONDS } from "./test-hang-ceiling.mts";
import { AGENT_SOURCES } from "../packages/cli/src/setup-prerequisites.ts";
import { readSavedSetupSelection, resolveSetupJoin, saveSetupSelection, setupJoinPayload } from "../packages/cli/src/setup-selection.ts";
import { bootstrapOutput, bootstrapSelection, nativeRun, processListing, provisionTools, terminalQuestions, timedRun } from "./bootstrap-tools.mts";
import { withEmptyPath } from "../test-support/empty-path.mts";

// Written out here rather than taken from the product, so a wrong resolver cannot also fix the expectation.
const SYSTEM_POWERSHELL = process.platform === "win32" ? join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : "powershell.exe";
import { windowsChildVariables } from "../packages/host-service/src/windows-child-environment.ts";

function runPowerShell(command: string, argumentsList: string[], options: SpawnSyncOptionsWithStringEncoding) {
  return spawnSync(command, argumentsList, { ...options, windowsHide: true });
}

const bothAgents = () => (command: string) => Promise.resolve(command === "agy" ? { found: false as const, command, absent: true as const, detail: "not there" }
  : { found: true as const, command, directory: tmpdir(), executable: join(tmpdir(), command), environment: {} });

function runMacBootstrap(source: string, env: NodeJS.ProcessEnv, argumentsList: string[] = [], cwd = source) {
  return spawnSync("/bin/sh", [join(source, "install.sh"), ...argumentsList], { cwd, env, encoding: "utf8" });
}

void test("bootstrap refuses older corpus leftovers before its first question and preserves them", async context => {
  const { root } = fixture(context);
  const state = join(root, "state", "cairn");
  mkdirSync(join(state, "authoring"), { recursive: true });
  const pending = join(state, "corpus-bootstrap.json");
  const template = { version: 1, digest: "c".repeat(64), files: [{ path: "aidb-conventions.md", text: "fixture conventions\n", mode: "100644" }] };
  const leftover = { version: 2, root: join(state, "authoring"), temporary: join(state, ".cairn-corpus-older"), nodeId: "older-host",
    completed: true, phase: "complete", writeLockInitialized: true, device: "1", inode: "2", template,
    remote: "fixture-remote", commit: "a".repeat(40), tree: "b".repeat(40) };
  const text = JSON.stringify(leftover);
  writeFileSync(pending, text, { mode: 0o600 });
  const environment = { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const signal = new AbortController().signal;
  const questions: string[] = [];
  const select = () => bootstrapSelection([], signal, () => {}, bothAgents, environment, question => { questions.push(question); throw new Error("first question reached"); });
  await assert.rejects(select(), { message: `CORPUS_OLDER_INSTALL: an older install left ${pending} and ${join(state, "authoring")}; move them away and rerun setup` });
  assert.deepEqual([...questions], []);
  assert.equal(readFileSync(pending, "utf8"), text);
  assert.equal(existsSync(join(root, "config")), false);
  const windowsState = join(root, ".local", "state", "cairn"), windowsRoot = join(windowsState, "authoring"), windowsPending = join(windowsState, "corpus-bootstrap.json");
  mkdirSync(windowsRoot, { recursive: true });
  writeFileSync(windowsPending, JSON.stringify({ ...JSON.parse(text), root: windowsRoot, temporary: join(windowsState, ".cairn-corpus-older") }), { mode: 0o644 });
  await assert.rejects(bootstrapSelection([], signal, () => {}, bothAgents, { USERPROFILE: root }, () => { throw new Error("first question reached"); }),
    { message: `CORPUS_OLDER_INSTALL: an older install left ${windowsPending} and ${windowsRoot}; move them away and rerun setup` });
  for (const malformed of ["", "{", JSON.stringify({ version: 2, root: join(state, "authoring") }), text.replace('"version":2', '"version":99')]) {
    writeFileSync(pending, malformed);
    await assert.rejects(select(), /first question reached/u);
    assert.equal(readFileSync(pending, "utf8"), malformed);
  }
  rmSync(pending);
  await assert.rejects(select(), /first question reached/u);
  const selection = { role: "host" as const, nodeId: "current-host", agents: ["codex" as const], gatewayKinds: [], modelGatewayMachine: null };
  await saveSetupSelection(selection, environment, process.platform);
  const local = JSON.stringify({ version: 3, nodeId: selection.nodeId, completed: false, phase: "moved", writeLockInitialized: false,
    root: join(state, "authoring"), temporary: join(state, ".cairn-corpus-current"), device: "1", inode: "2", template });
  writeFileSync(pending, local, { mode: 0o600 });
  assert.deepEqual(await bootstrapSelection([], signal, () => {}, bothAgents, environment, () => Promise.resolve("yes")), selection);
  assert.equal(readFileSync(pending, "utf8"), local);
  const { dev, ino } = statSync(join(state, "authoring"), { bigint: true });
  const { writeLockInitialized, ...older } = { ...leftover, nodeId: selection.nodeId, device: String(dev), inode: String(ino) };
  const configPath = join(environment.XDG_CONFIG_HOME, "cairn", "config.json");
  const publisherPath = join(root, ".config", "aidb-corpus", "config.json");
  for (const path of [configPath, publisherPath]) mkdirSync(dirname(path), { recursive: true });
  const host = await legacyCorpusHostname(process.platform);
  writeFileSync(publisherPath, JSON.stringify({ corpusHome: state, canonical: { host, authoringRoot: older.root },
    fetchIntervalMinutes: 5, freshnessWindowMinutes: 15 }), { mode: 0o600 });
  const config = { daemon: { nodeId: selection.nodeId }, corpus: { canonicalNodeId: selection.nodeId, authoringRoot: older.root },
    sidecar: { fleet: { uplink: { bindHost: "127.0.0.1", port: 1234 } } } };
  const answers = join(root, "answers.json");
  const selectFile = () => bootstrapSelection(["--answers", answers], signal, () => {}, bothAgents, environment);
  const answerFile = (chosen: object) => JSON.stringify({ answers: { ...chosen, destination: { modelGatewayMachine: null } } });
  writeFileSync(answers, answerFile(selection));
  for (const version of [1, 2]) {
    const receipt = { ...older, version, ...(version === 1 ? {} : { writeLockInitialized }) };
    const receiptText = JSON.stringify(receipt);
    writeFileSync(pending, receiptText);
    for (const invalid of ["{", JSON.stringify({ ...config, corpus: { canonicalNodeId: selection.nodeId } }),
      JSON.stringify({ ...config, corpus: { ...config.corpus, authoringRoot: state } }),
      JSON.stringify({ ...config, daemon: { nodeId: "other" } })]) {
      writeFileSync(configPath, invalid, { mode: 0o600 });
      await assert.rejects(selectFile(), /CORPUS_OLDER_INSTALL/u);
    }
    writeFileSync(configPath, JSON.stringify(config));
    if (process.platform !== "win32") assert.deepEqual(await selectFile(), selection);
    assert.equal(readFileSync(pending, "utf8"), receiptText);
  }
  writeFileSync(publisherPath, JSON.stringify({ corpusHome: state, canonical: { host: "renamed-fixture", authoringRoot: older.root },
    fetchIntervalMinutes: 5, freshnessWindowMinutes: 15 }));
  await assert.rejects(selectFile(), /CORPUS_LEGACY_MISMATCH/u);
  const protectedPaths = [older.root, pending, configPath, publisherPath, answers,
    join(dirname(configPath), "setup-answers.json"), join(state, "install-record.json"),
    join(state, "setup-cloudflare"), join(root, ".local", "state", "cairn", "corpus-write-lock.db")];
  const protectedState = () => readdirSync(root, { recursive: true, withFileTypes: true }).flatMap(entry => {
    const path = join(entry.parentPath, entry.name);
    if (!protectedPaths.some(protectedPath => path === protectedPath || path.startsWith(protectedPath + sep))) return [];
    return [[path, statSync(path).mode, entry.isFile() ? readFileSync(path).toString("base64") : null]];
  }).sort();
  const before = protectedState();
  const boot = runPowerShell(process.execPath, [fileURLToPath(new URL("./bootstrap-tools.mts", import.meta.url)), "--ref", "a".repeat(40), "--answers", answers],
    { env: { ...environment, PATH: process.env.PATH, LOCALAPPDATA: root }, cwd: root, encoding: "utf8" });
  assert.equal(boot.status, 1, boot.stderr);
  assert.match(boot.stderr, /CORPUS_LEGACY_MISMATCH/u);
  assert.deepEqual(protectedState(), before, "bootstrap changed protected setup state before corpus refusal");
  if (process.platform !== "win32") {
    writeFileSync(publisherPath, JSON.stringify({ corpusHome: state, canonical: { host, authoringRoot: older.root },
      fetchIntervalMinutes: 5, freshnessWindowMinutes: 15 }));
    writeFileSync(join(older.root, ".snapshot.json"), "{}");
    const marked = protectedState();
    await assert.rejects(selectFile(), /CORPUS_LEGACY_MISMATCH/u);
    assert.deepEqual(protectedState(), marked);
    rmSync(join(older.root, ".snapshot.json"));
  }
  writeFileSync(publisherPath, JSON.stringify({ corpusHome: state, canonical: { host, authoringRoot: older.root },
    fetchIntervalMinutes: 5, freshnessWindowMinutes: 15 }));
  for (const mismatch of [{ role: "member" }, { nodeId: "other" }]) {
    writeFileSync(answers, answerFile({ ...selection, ...mismatch }));
    await assert.rejects(selectFile(), { message: "CORPUS_LEGACY_MISMATCH: Cannot verify the installed corpus." });
  }
});

void test("bootstrap --join with the host's address selects a member with the host's join line", async context => {
  const UPLINK = ["uplink", "example", "test"].join(".");
  const { root } = fixture(context);
  const environment = { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const destination = { hostNodeId: "host", uplinkUrl: `wss://${UPLINK}/connector`, reviewResearchHost: "host", modelGatewayMachine: "gateway" };
  const replies = ["member", "", "", ""];
  const selection = await bootstrapSelection(["--join", UPLINK], new AbortController().signal, () => {}, bothAgents, environment,
    () => Promise.resolve(replies.shift()!), value => Promise.resolve(value === UPLINK ? destination : undefined));
  assert.deepEqual(selection, { role: "member", nodeId: "member", agents: ["claude", "codex"], modelGatewayMachine: "gateway", join: setupJoinPayload(destination) });
});

for (const [name, installed, kind] of [["Claude", "claude", "claude"], ["Gemini", "agy", "gemini"]] as const) void test(`on a new computer with only ${name}, Enter through the bootstrap's questions takes ${name} and no gateway`, async context => {
  const { root } = fixture(context), questions: string[] = [];
  const resolver = (command: string) => Promise.resolve(command !== installed ? { found: false as const, command, absent: true as const, detail: "not there" }
    : { found: true as const, command, directory: root, executable: join(root, command), environment: {} });
  const selection = await bootstrapSelection([], new AbortController().signal, () => {}, () => resolver, { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") },
    question => { questions.push(question); return Promise.resolve(""); });
  assert.deepEqual([selection.role, selection.hostMode, selection.agents, selection.gatewayKinds, selection.modelGatewayMachine], ["host", "local", [kind], [], null]);
  assert.deepEqual(questions, ["Where will you use Cairn? (1. Only on this computer, 2. With a web address)", "Node ID (permanent)?", `Use Claude Code here?${kind === "claude" ? "" : " (not found)"}`, "Use Codex here? (not found)",
    `Use Gemini here?${kind === "gemini" ? "" : " (not found)"}`]);
});

void test("CAI-6888 Enter on a bootstrap rerun keeps the gateways this host has installed", async context => {
  const { root } = fixture(context);
  const environment = { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const folder = join(root, "config", "cairn"), lines: string[] = [];
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(join(folder, "setup-answers.json"), JSON.stringify({ role: "host", nodeId: "host", agents: ["claude"], gatewayKinds: ["claude", "codex"],
    cloudflare: {}, destination: { modelGatewayMachine: "gateway" } }), { mode: 0o600 });
  writeFileSync(join(folder, "config.json"), JSON.stringify({ modelRelay: { gatewayNodeId: "gateway", balancers: ["claude", "codex", "gemini"] } }));
  const questions: string[] = [];
  const rerun = (replies: string[]) => bootstrapSelection([], new AbortController().signal, line => lines.push(line), bothAgents, environment, question => {
    questions.push(question);
    return Promise.resolve(replies.shift()!);
  });
  assert.deepEqual((await rerun([""])).gatewayKinds, ["claude", "codex", "gemini"]);
  assert.deepEqual(questions, ["Use these answers?"]);
  assert.ok(lines.includes("Gateway agents: claude, codex, gemini"), lines.join("\n"));
  assert.deepEqual((await rerun(["n", "", "", "", "", "", "", "", ""])).gatewayKinds, ["claude", "codex", "gemini"]);
  assert.deepEqual((await rerun(["n", "", "", "", "", "", "", "claude, codex", ""])).gatewayKinds, ["claude", "codex"]);
});

void test("an update's bootstrap checks the tools with good saved answers and asks about a newer choice or a bad path", { skip: process.platform === "win32" }, async context => {
  const { root } = fixture(context);
  const folder = join(root, "config", "cairn"), answers = join(folder, "setup-answers.json"), selection = join(folder, "setup-selection.json");
  const agent = await loginShellAgent(root, "codex", "process.exit(1)");
  const environment = { ...agent.environment, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(answers, JSON.stringify({ role: "host", nodeId: "saved", agents: ["codex"], gatewayKinds: [], destination: { modelGatewayMachine: null } }), { mode: 0o600 });
  const run = nativeRun(new AbortController().signal);
  const update = () => run(process.execPath, [fileURLToPath(new URL("./bootstrap-tools.mts", import.meta.url)), "--ref", "8".repeat(40), "--confirm-saved-answers"],
    false, SCRIPT_TEST_HANG_CEILING_MILLISECONDS, root, environment);
  const confirmed = await update();
  assert.match(confirmed.output, /Codex: /u);
  assert.doesNotMatch(confirmed.output, /setup questions/u);
  assert.equal(existsSync(selection), false);
  await saveSetupSelection({ role: "host", nodeId: "newer", agents: ["codex"], modelGatewayMachine: null }, environment, process.platform);
  const newer = readFileSync(selection, "utf8");
  const unfinished = await update();
  assert.match(unfinished.output, /An unfinished setup choice is newer\.[\s\S]*Answer the setup questions in a terminal/u);
  assert.equal(readFileSync(selection, "utf8"), newer);
  rmSync(answers);
  mkdirSync(answers);
  assert.ok((await update()).output.includes(`cairn: Cannot replace saved answers: ${answers}`));
});

void test("Ctrl-C at the terminal cancels a pending host address lookup", async () => {
  const input = new PassThrough();
  const terminal = terminalQuestions(new AbortController().signal, { input, output: new PassThrough(), terminal: true });
  const lookup = resolveSetupJoin(["uplink", "example", "test"].join("."),
    (_value, signal) => new Promise((_resolve, reject) => { signal.addEventListener("abort", () => { reject(new Error("lookup cancelled")); }); }), terminal.signal);
  const read = once(input, "data");
  input.write("\u0003");
  await read;
  assert.equal(terminal.signal.aborted, true);
  await assert.rejects(lookup, { message: "lookup cancelled" });
  terminal.close();
});


type Result = Readonly<{ code: number; output: string; missing?: boolean }>;
type Call = Readonly<{ command: string; args: string[]; interactive: boolean; timeout: number | undefined }>;

function fixture(context: { after: (cleanup: () => void) => void }, platform = "darwin") {
  const root = mkdtempSync(join(tmpdir(), "cairn-bootstrap-"));
  const tools = join(root, "tools");
  const node = join(tools, "node", "bin", "node");
  mkdirSync(dirname(node), { recursive: true });
  if (platform === "win32") { mkdirSync(join(root, "Windows", "System32"), { recursive: true }); writeFileSync(join(root, "Windows", "System32", "vcruntime140.dll"), ""); }
  context.after(() => { rmSync(root, { recursive: true, force: true }); });
  const previousPath = process.env.PATH;
  context.after(() => { process.env.PATH = previousPath; });
  const calls: Call[] = [];
  const defaults = (call: Call): Result => {
    if (call.command === "xcode-select") return { code: 0, output: "/Library/Developer/CommandLineTools\n" };
    if (call.command === SYSTEM_POWERSHELL) return { code: 0, output: "C:\\registry-tools" };
    if (call.command === "where.exe" || call.command === "/usr/bin/which") return { code: 0, output: "/usr/bin/git" };
    if (call.args[0] === "--version") return { code: 0, output: `${call.command} version 1\n` };
    return { code: 0, output: "" };
  };
  let answer = defaults;
  let clock = 0;
  const runtime = {
    selection: { role: "host" as const, nodeId: "fixture", agents: [] as ("claude" | "codex")[], modelGatewayMachine: null },
    platform, arch: "arm64", tools, node, environment: { HOME: root, LOCALAPPDATA: root, SystemRoot: join(root, "Windows") },
    run: (command: string, args: string[], interactive = false, timeout?: number): Promise<Result> => {
      const call = { command, args, interactive, timeout }; calls.push(call); return Promise.resolve(answer(call));
    },
    download: (): Promise<Buffer> => Promise.reject(new Error("Unexpected network call")),
    now: () => clock, wait: () => { clock += 900_000; return Promise.resolve(); }, say: () => {},
    signal: new AbortController().signal, log: (() => {}) as (line: string) => void,
  };
  return { root, calls, runtime, defaults, respond: (handler: typeof answer) => { answer = handler; } };
}


void test("a rerun checks the tools without installers or configuration writes", async (context) => {
  const { runtime, calls } = fixture(context);
  await provisionTools(runtime);
  const first = calls.map((call) => [call.command, call.args]);
  calls.length = 0;
  await provisionTools(runtime);
  assert.deepEqual(calls.map((call) => [call.command, call.args]), first);
  assert.equal(calls.some((call) => call.args.some((argument) => ["install", "enable", "prepare"].includes(argument))), false);
});

void test("bootstrap runs the Codex shim from the login shell PATH", { skip: process.platform === "win32" }, async context => {
  const { root, runtime } = fixture(context);
  const { executable, environment } = await loginShellAgent(root, "codex", 'console.log("codex-cli 0.171.0");');
  const selection = { ...runtime.selection, agents: ["codex" as const] };
  let version = "";
  const runFixture = nativeRun(context.signal);
  await provisionTools({ ...runtime, selection, environment, run: async (command, args, interactive, timeout, cwd, env, outputMode) => {
    if (command === "git" || command === "xcode-select") return runtime.run(command, args, interactive, timeout);
    const result = await runFixture(command, args, interactive, timeout, cwd, env, outputMode);
    if (command === executable && args[0] === "--version") version = result.output.trim();
    return result;
  } });
  assert.equal(version, "codex-cli 0.171.0");
});

for (const { state, script, reason } of UNUSABLE_AGY) void test(`a new install goes on beside Claude Code with agy ${state}`, { skip: process.platform === "win32" }, async context => {
  const { root, runtime } = fixture(context);
  const { executable, environment: agentEnvironment } = await loginShellAgent(root, "claude", 'console.log("2.1.330 (Claude Code)");');
  const environment = { ...madeUpEnvironment(root), ...agentEnvironment };
  if (script !== undefined) writeFileSync(join(dirname(executable), "agy"), script, { mode: 0o700 });
  const runFixture = nativeRun(context.signal);
  const provision = async (agents: ("claude" | "codex" | "gemini")[]) => {
    const said: string[] = [];
    await provisionTools({ ...runtime, selection: { ...runtime.selection, agents }, environment, say: text => { said.push(text); },
      run: (command, args, interactive, timeout, cwd, env, outputMode) => command.startsWith(root) ? runFixture(command, args, interactive, timeout, cwd, env, outputMode)
        : runtime.run(command, args, interactive, timeout) });
    return said.filter(text => text.includes("without Gemini"));
  };
  assert.deepEqual(await provision(["claude", "gemini"]), [`Continuing without Gemini: ${reason}. ${AGENT_SOURCES.gemini}`]);
  await assert.rejects(provision(["gemini"]), /- Gemini: /u);
  await assert.rejects(provision(["claude", "codex"]), /- Codex: missing\./u);
});

void test("the bootstrap refuses an older Claude Code until Cairn is registered with it, and then only names it", { skip: process.platform === "win32" }, async context => {
  const { root, runtime } = fixture(context);
  const agent = await loginShellAgent(root, "claude", 'console.log("2.1.329 (Claude Code)");');
  const environment = { ...madeUpEnvironment(root), ...agent.environment };
  const runFixture = nativeRun(context.signal);
  const said: string[] = [];
  const provision = () => provisionTools({ ...runtime, selection: { ...runtime.selection, agents: ["claude"] }, environment, say: line => said.push(line),
    run: (command, args, interactive, timeout, cwd, env, outputMode) => command === "git" || command === "xcode-select"
      ? runtime.run(command, args, interactive, timeout) : runFixture(command, args, interactive, timeout, cwd, env, outputMode) });
  const old = "Update Claude Code to 2.1.330 or newer";
  await assert.rejects(provision(), error => error instanceof Error && error.message.split(" https://")[0] === `Install these prerequisites, then rerun:\n  - ${old}.`);
  for (const [folder, name, content] of [["config", "config.json", "{}"], ["state", "mcp-registration.json", '{"version":1,"owned":{}}']] as const) {
    await assert.rejects(provision(), { message: new RegExp(old, "u") });
    mkdirSync(join(root, folder, "cairn"), { recursive: true });
    writeFileSync(join(root, folder, "cairn", name), content);
  }
  await provision();
  assert.ok(said.includes(`${old}, or it can't review.`), said.join("\n"));
  assert.equal(said.at(-1), "Tools ready.");
});

void test("an interrupt stops the bootstrap's login shell and the lookup is timed", { skip: process.platform === "win32" }, async context => {
  const { root, runtime } = fixture(context);
  const SHELL = join(root, "login-shell"), ready = join(root, "ready");
  writeFileSync(SHELL, `#!/bin/sh\n: > '${ready}'\nexec /bin/cat\n`, { mode: 0o755 });
  const started = Promise.withResolvers<void>();
  const watcher = watch(root, () => { if (existsSync(ready)) started.resolve(); });
  context.after(() => watcher.close());
  const environment = { ...runtime.environment, SHELL, PATH: root };
  const interrupt = new AbortController();
  const lines: string[] = [];
  const rejected = assert.rejects(provisionTools({ ...runtime, selection: { ...runtime.selection, agents: ["codex" as const] },
    environment, signal: interrupt.signal, log: line => lines.push(line) }),
    /login-shell lookup failed: lookup cancelled/u);
  await started.promise;
  interrupt.abort("SIGINT");
  await rejected;
  assert.match(lines.join("\n"), /^\[timing\] \S+ exit=1 ms=\d+ login-shell -l$/u);
});

void test("CAI-3925: the bootstrap needs no GitHub CLI, sign-in or credential helper", async (context) => {
  const { runtime, calls, respond, defaults } = fixture(context);
  respond(call => call.command === "/usr/bin/which" || call.command === "gh" ? { code: 127, output: "", missing: true } : defaults(call));
  await provisionTools(runtime);
  assert.equal(calls.some(call => call.command === "gh" || call.args[0] === "auth" || call.args[0] === "config"), false);
});

// A source ZIP has no node_modules, so every module the bootstrap loads must import only Node built-ins.
void test("CAI-3925: the bootstrap's runtime import graph loads no package outside Node", () => {
  const packages = new Set<string>(), seen = new Set<string>(), pending = [fileURLToPath(new URL("./bootstrap-tools.mts", import.meta.url))];
  for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
    if (seen.has(path)) continue;
    seen.add(path);
    for (const statement of ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest).statements) {
      const typeOnly = ts.isImportDeclaration(statement) ? statement.importClause?.isTypeOnly === true : ts.isExportDeclaration(statement) && statement.isTypeOnly;
      if (!(ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) || typeOnly || statement.moduleSpecifier === undefined || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
      const specifier = statement.moduleSpecifier.text;
      if (specifier.startsWith(".")) pending.push(resolve(dirname(path), specifier));
      else if (!specifier.startsWith("node:")) packages.add(`${path}: ${specifier}`);
    }
  }
  assert.deepEqual([...packages], []);
});

void test("missing Windows prerequisites are reported together without installers or writes", async (context) => {
  const { runtime, calls, respond, root } = fixture(context, "win32");
  respond(call => call.command === SYSTEM_POWERSHELL ? { code: 0, output: call.args.includes("-File") ? 'cairn-task-result:{"status":"resolved","source":null}' : "registry-path" } : { code: 127, output: "", missing: true });
  const selection = { role: "host" as const, nodeId: "fixture", agents: ["codex" as const], gatewayKinds: [], modelGatewayMachine: null };
  await saveSetupSelection(selection, { ...runtime.environment, ...windowsChildVariables(process.env) }, process.platform);
  await assert.rejects(provisionTools({ ...runtime, selection: { role: "member", nodeId: "n1", agents: ["claude"], modelGatewayMachine: null } }), error => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /Git: missing.*git-scm[\s\S]*Claude Code:/u);
    assert.doesNotMatch(error.message, /GitHub CLI/u);
    assert.equal(error.message.split("Install these prerequisites").length, 2);
    return true;
  });
  assert.equal(calls.find(call => call.command === SYSTEM_POWERSHELL && call.args.includes("-File"))?.timeout, 60_000);
  assert.equal(calls.some(call => call.command === "winget.exe" || call.command === runtime.node || call.args.includes("--install")), false);
  assert.equal(existsSync(join(root, "Cairn", "install-receipt.jsonl")), false);
  assert.deepEqual(await readSavedSetupSelection(runtime.environment, assert.fail), selection);
});

void test("CAI-3749: Windows setup without the Visual C++ runtime lists its download", async (context) => {
  const { root, runtime } = fixture(context, "win32");
  rmSync(join(root, "Windows", "System32", "vcruntime140.dll"));
  await assert.rejects(provisionTools(runtime), /Visual C\+\+ Runtime: missing.*latest-supported-vc-redist/u);
});

void test("POSIX entry script checks its archive, forwards argv and skips Node on rerun", { skip: process.platform === "win32" }, (context) => {
  const { root, home, bin, source, env: shellEnv } = shellFixture(context);
  const log = join(root, "calls.jsonl");
  const stub = `#!${process.execPath}\nconst fs=require('fs'),path=require('path'); const name=path.basename(process.argv[1]),args=process.argv.slice(2);fs.appendFileSync(process.env.TEST_LOG,JSON.stringify({name,args})+'\\n');
if(name==='shlock')fs.writeFileSync(args[args.indexOf('-f')+1],args[args.indexOf('-p')+1]);
if(name==='curl')fs.writeFileSync(args[args.indexOf('--output')+1],'archive');
if(name==='shasum'){const input=fs.readFileSync(0,'utf8');if(!input.startsWith('c9e1dbc748b33ed2d14f42445191ecaf14c56259c7a9a26d0042c49ec2b66428  ')||process.env.BAD_HASH)process.exit(1);}
if(name==='tar'){const target=path.join(args[args.indexOf('-C')+1],'node-v22.23.4-darwin-arm64','bin');fs.mkdirSync(target,{recursive:true});fs.copyFileSync(__filename,path.join(target,'node'));fs.chmodSync(path.join(target,'node'),0o755);}
if(name==='node'){if(args[0]==='--version')console.log('v22.23.4');}
`;
  for (const name of ["curl", "shasum", "tar", "shlock"]) writeFileSync(join(bin, name), stub, { mode: 0o755 });
  const env = { ...shellEnv, TEST_LOG: log };
  const run = (extra = {}) => runMacBootstrap(source, { ...env, BAD_HASH: "", ...extra }, ["--answers", "a file.json"]);
  const bad = run({ BAD_HASH: "1" });
  assert.notEqual(bad.status, 0);
  assert.equal(existsSync(join(home, ".local/share/cairn/tools/node-v22.23.4")), false);
  assert.equal(run().status, 0);
  writeFileSync(log, "");
  assert.equal(run().status, 0);
  const calls = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { name: string; args: string[] });
  assert.ok(calls.some((call) => call.name === "shlock"));
  assert.equal(calls.some((call) => call.name === "curl" || call.name === "tar"), false);
  assert.deepEqual(calls.at(-1)?.args.slice(1), ["--answers", "a file.json"]);
  assert.equal(existsSync(join(home, ".local/share/cairn/tools/bootstrap.lock/pid")), false);
});

void test("macOS bootstrap runs its checked copy outside the bundle and explains unreadable entries", { skip: process.platform !== "darwin" }, context => {
  const state = shellFixture(context, `#!/bin/sh\nif [ "$1" = --version ]; then echo v22.23.4; exit; fi\nprintf '%s\\n' "$1" "$PWD" "$CAIRN_BOOTSTRAP_CALLER_DIR"\ncat "$1"\n`);
  const entry = join(state.source, "scripts/bootstrap-tools.mts");
  writeFileSync(entry, "copied bootstrap\n");
  writeFileSync(join(state.source, "scripts/bootstrap-copy-files.txt"), "scripts/bootstrap-tools.mts\n");
  writeFileSync(join(state.source, "scripts/bootstrap-source-commit.txt"), "$Format:%H$\n");
  writeFileSync(join(state.source, "scripts/bootstrap-copy-files.txt"), "scripts/bootstrap-tools.mts\nscripts/bootstrap-source-commit.txt\n");
  const run = () => runMacBootstrap(state.source, state.env, ["--ref", "a".repeat(40)], state.home);
  const copied = run();
  assert.equal(copied.status, 0, copied.stderr);
  const [path, cwd, caller, content] = copied.stdout.trim().split("\n");
  assert.ok(path?.startsWith(`${state.tools}/.bootstrap-`), copied.stdout);
  assert.equal(path, join(cwd!, "scripts/bootstrap-tools.mts"));
  assert.equal(caller, realpathSync(state.home));
  assert.equal(content, "copied bootstrap");
  assert.equal(existsSync(cwd!), false);
  chmodSync(entry, 0o000);
  const refused = run();
  assert.notEqual(refused.status, 0);
  assert.equal(refused.stdout, "");
  assert.equal(refused.stderr, "macOS denied access to the Cairn bundle; allow your terminal in Privacy & Security > Files and Folders, or move the folder to your home folder.\n");
  chmodSync(entry, 0o600);
  for (const files of ["", "../outside.mts\n", "scripts/missing.mts\n"]) {
    writeFileSync(join(state.source, "scripts/bootstrap-copy-files.txt"), files);
    const invalid = run();
    assert.notEqual(invalid.status, 0);
    assert.equal(invalid.stderr, "Cannot read the Cairn bundle; extract the whole ZIP and rerun.\n");
  }
  writeFileSync(join(state.source, "scripts/bootstrap-copy-files.txt"), "scripts/bootstrap-tools.mts\n");
  rmSync(entry);
  mkdirSync(entry);
  const copyCalled = join(state.root, "copy-called");
  writeFileSync(join(state.bin, "cp"), `#!/bin/sh\ntouch '${copyCalled}'\nexit 1\n`, { mode: 0o755 });
  const nonRegular = run();
  assert.notEqual(nonRegular.status, 0);
  assert.equal(nonRegular.stderr, "Cannot read the Cairn bundle; extract the whole ZIP and rerun.\n");
  assert.equal(existsSync(copyCalled), false);
});

void test("PowerShell 5.1 entry checks its ZIP and forwards argv without reinstalling", { skip: process.platform !== "win32" }, (context) => {
  const { root } = fixture(context);
  const source = join(root, "zip source");
  mkdirSync(join(source, "scripts"), { recursive: true });
  cpSync(resolve("install.ps1"), join(source, "install.ps1"));
  writeFileSync(join(source, "scripts", "bootstrap-tools.mts"), "console.log(JSON.stringify(process.argv.slice(2)));\n");
  const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
  const script = String.raw`$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'
Import-Module Microsoft.PowerShell.Utility,Microsoft.PowerShell.Management,Microsoft.PowerShell.Archive
$env:LOCALAPPDATA=${quote(root)}
$env:XDG_STATE_HOME=${quote(join(root, "state"))}
$env:PROCESSOR_ARCHITECTURE='AMD64'
$env:PROCESSOR_ARCHITEW6432='AMD64'
$global:downloads=0
function Invoke-WebRequest { param($Uri,[switch]$UseBasicParsing,$TimeoutSec,$OutFile); $global:downloads++; [IO.File]::WriteAllText($OutFile,'zip') }
function Get-FileHash { param($LiteralPath,$Algorithm); @{Hash=if($env:BAD_HASH){'bad'}else{'cbc74b5e0982c9dbb41525fd8fb5dcd32fbee237863f7829072f4639a1ce5f20'}} }
function Expand-Archive { param($LiteralPath,$DestinationPath); $target=Join-Path $DestinationPath 'node-v22.23.4-win-x64'; [IO.Directory]::CreateDirectory($target) | Out-Null; Copy-Item -LiteralPath ${quote(process.execPath)} -Destination (Join-Path $target 'node.exe') }
$initialPath=$env:PATH
foreach($attempt in 1..2) {
  if ($attempt -eq 1) { & ${quote(join(source, "install.ps1"))} --answers 'a file.json' }
  else { & ${quote(join(source, "install.ps1"))} --confirm-saved-answers }
  if($LASTEXITCODE -ne 0){exit $LASTEXITCODE}
  if($env:PATH -cne $initialPath){throw 'Caller PATH changed after bootstrap'}
}
Write-Output "downloads=$global:downloads"
`;
  const run = (extra = {}) => runPowerShell("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { env: { ...process.env, BAD_HASH: "", ...extra }, encoding: "utf8" });
  const bad = run({ BAD_HASH: "1" });
  assert.notEqual(bad.status, 0);
  assert.equal(existsSync(join(root, "Cairn", "tools", "node-v22.23.4")), false);
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /downloads=1/u);
  assert.match(first.stdout, /\["--answers","a file.json"\]/u);
  assert.match(first.stdout, /\["--confirm-saved-answers"\]/u);
  const second = run();
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /downloads=0/u);
  assert.equal(existsSync(join(root, "Cairn", "tools", "bootstrap.lock")), false);
});

void test("the Mac journey recognizes the commit printed by the non-TTY bootstrap logger", async context => {
  const { root } = fixture(context);
  const selected = "a".repeat(40), lines: string[] = [];
  const output = await bootstrapOutput({ HOME: root }, { write: line => lines.push(line) }, "darwin");
  output.say(`Cairn commit: ${selected}`);
  assert.equal(confirmedInstallCommit(lines.join(""), selected), true);
  assert.equal(confirmedInstallCommit(lines.join(""), "b".repeat(40)), false);
});

void test("PowerShell terminal stages and Node append timings to one named log", { skip: process.platform !== "win32" && !(process.platform === "darwin" && existsSync("/opt/homebrew/bin/pwsh")) }, async context => {
  const { root } = fixture(context);
  const prelude = `${readFileSync("install.ps1", "utf8").split("$identity =")[0]!}} finally {}`;
  for (const terminal of [true, false]) {
    const environment = { ...process.env, HOME: root, USERPROFILE: root, LOCALAPPDATA: root, XDG_STATE_HOME: join(root, "state"), TERM: "dumb" };
    const bootstrap = join(root, "Cairn");
    const script = `${prelude}\n${process.platform === "win32" && terminal ? "$timed = $false\n" : ""}Initialize-BootstrapLog '${bootstrap.replaceAll("'", "''")}'\n[Console]::Out.WriteLine("Logs found: $env:CAIRN_BOOTSTRAP_LOGS_FOUND")\nWrite-StageTiming 'node-check'\n`;
    const executable = process.platform === "win32" ? "powershell.exe" : "/opt/homebrew/bin/pwsh";
    const command = [executable, "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")];
    const usePty = terminal && process.platform === "darwin";
    const result = runPowerShell(usePty ? "/usr/bin/script" : executable, usePty ? ["-q", "/dev/null", ...command] : command.slice(1), {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: environment, windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr);
    const notices = result.stdout.match(/Bootstrap log: [^\r\n]+/gu) ?? [];
    assert.equal(notices.length, 1, result.stdout);
    const logsFound = /Logs found: ([^\r\n]+)/u.exec(result.stdout)?.[1];
    assert.equal(logsFound, terminal ? "no" : "yes");
    const path = notices[0].slice("Bootstrap log: ".length);
    assert.equal(dirname(path), join(bootstrap, "logs"));
    assert.equal(existsSync(join(root, "state")), false);
    const line = readFileSync(path, "utf8").trim();
    assert.match(line, /^\[timing\] \S+ exit=0 ms=\d+ install.ps1 node-check$/u);
    assert.equal(result.stdout.includes(line), !terminal);
    const screen: string[] = [];
    const row = "[timing] 2026-11-14T12:00:00.000Z exit=0 ms=7 node fixture";
    (await bootstrapOutput({ ...environment, CAIRN_BOOTSTRAP_LOG: path, CAIRN_BOOTSTRAP_LOGS_FOUND: logsFound }, { isTTY: terminal, write: (text: string) => { screen.push(text); } }, "win32")).log(row);
    assert.equal(readFileSync(path, "utf8"), `${line}\n${row}\n`);
    assert.deepEqual(screen, terminal ? [] : [`${row}\n`]);
    const receipt = await readReceipt(join(bootstrap, "install-receipt.jsonl"));
    assert.ok(receipt?.entries.some(entry => entry.kind === "folder" && entry.path === dirname(path) && entry.ownership === "created"));
    assert.ok(receipt?.entries.some(entry => entry.kind === "file" && entry.path === path && entry.ownership === "created"));
  }
});

void test("CAI-3286: the PowerShell entry tells the bootstrap whether its root and tools folder were there, and clears the flags after", { skip: process.platform !== "win32" }, (context) => {
  const { root } = fixture(context);
  const source = join(root, "zip source");
  mkdirSync(join(source, "scripts"), { recursive: true });
  cpSync(resolve("install.ps1"), join(source, "install.ps1"));
  writeFileSync(join(source, "scripts", "bootstrap-tools.mts"), "console.log('found=' + JSON.stringify([process.env.CAIRN_BOOTSTRAP_ROOT_FOUND, process.env.CAIRN_BOOTSTRAP_TOOLS_FOUND, process.env.CAIRN_BOOTSTRAP_LOGS_FOUND, Boolean(process.env.CAIRN_BOOTSTRAP_LOG)]));\n");
  const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
  const script = String.raw`$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'
Import-Module Microsoft.PowerShell.Utility,Microsoft.PowerShell.Management,Microsoft.PowerShell.Archive
$env:LOCALAPPDATA=${quote(root)}
$env:XDG_STATE_HOME=${quote(join(root, "state"))}
$env:PROCESSOR_ARCHITECTURE='AMD64'
$env:PROCESSOR_ARCHITEW6432='AMD64'
function Invoke-WebRequest { param($Uri,[switch]$UseBasicParsing,$TimeoutSec,$OutFile); [IO.File]::WriteAllText($OutFile,'zip') }
function Get-FileHash { param($LiteralPath,$Algorithm); @{Hash='cbc74b5e0982c9dbb41525fd8fb5dcd32fbee237863f7829072f4639a1ce5f20'} }
function Expand-Archive { param($LiteralPath,$DestinationPath); $target=Join-Path $DestinationPath 'node-v22.23.4-win-x64'; [IO.Directory]::CreateDirectory($target) | Out-Null; Copy-Item -LiteralPath ${quote(process.execPath)} -Destination (Join-Path $target 'node.exe') }
foreach($attempt in 1..2) {
  & ${quote(join(source, "install.ps1"))}
  if($LASTEXITCODE -ne 0){exit $LASTEXITCODE}
  Write-Output "after=$($null -eq $env:CAIRN_BOOTSTRAP_ROOT_FOUND -and $null -eq $env:CAIRN_BOOTSTRAP_TOOLS_FOUND -and $null -eq $env:CAIRN_BOOTSTRAP_LOG -and $null -eq $env:CAIRN_BOOTSTRAP_LOGS_FOUND)"
}
`;
  const run = runPowerShell("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.stdout.split(/\r?\n/u).filter((line) => /^(found|after)=/u.test(line)), ['found=["no","no","no",true]', "after=True", 'found=["yes","yes","yes",true]', "after=True"]);
});

void test("CAI-4103: the PowerShell entry downloads and unpacks Node with progress drawing off and leaves the caller's setting alone", { skip: process.platform !== "win32" }, (context) => {
  const { root } = fixture(context);
  const source = join(root, "zip source");
  mkdirSync(join(source, "scripts"), { recursive: true });
  cpSync(resolve("install.ps1"), join(source, "install.ps1"));
  writeFileSync(join(source, "scripts", "bootstrap-tools.mts"), "");
  const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
  const script = String.raw`$ErrorActionPreference='Stop'; $ProgressPreference='Continue'
Import-Module Microsoft.PowerShell.Utility,Microsoft.PowerShell.Management,Microsoft.PowerShell.Archive
$env:LOCALAPPDATA=${quote(root)}
$env:XDG_STATE_HOME=${quote(join(root, "state"))}
$env:PROCESSOR_ARCHITECTURE='AMD64'
$env:PROCESSOR_ARCHITEW6432='AMD64'
function Invoke-WebRequest { param($Uri,[switch]$UseBasicParsing,$TimeoutSec,$OutFile); $global:downloadProgress=$ProgressPreference; [IO.File]::WriteAllText($OutFile,'zip') }
function Get-FileHash { param($LiteralPath,$Algorithm); @{Hash='cbc74b5e0982c9dbb41525fd8fb5dcd32fbee237863f7829072f4639a1ce5f20'} }
function Expand-Archive { param($LiteralPath,$DestinationPath); $global:unpackProgress=$global:ProgressPreference; $target=Join-Path $DestinationPath 'node-v22.23.4-win-x64'; [IO.Directory]::CreateDirectory($target) | Out-Null; Copy-Item -LiteralPath ${quote(process.execPath)} -Destination (Join-Path $target 'node.exe') }
& ${quote(join(source, "install.ps1"))}
if($LASTEXITCODE -ne 0){exit $LASTEXITCODE}
Write-Output "progress=$global:downloadProgress,$global:unpackProgress,$ProgressPreference"
`;
  const run = runPowerShell("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^progress=SilentlyContinue,SilentlyContinue,Continue\r?$/mu);
});

void test("CAI-8371: install.ps1 loads Windows PowerShell modules even when PowerShell 7 folders lead PSModulePath", { skip: process.platform !== "win32" }, (context) => {
  const { root } = fixture(context);
  const source = join(root, "zip source");
  const ps7Modules = join(root, "ps7-modules");
  const utilityName = ["Microsoft", "PowerShell", "Utility"].join(".");
  const utilityDir = join(ps7Modules, utilityName);
  mkdirSync(join(source, "scripts"), { recursive: true });
  mkdirSync(utilityDir, { recursive: true });
  cpSync(resolve("install.ps1"), join(source, "install.ps1"));
  writeFileSync(join(source, "scripts", "bootstrap-tools.mts"), "");
  const fakeVersion = ["7", "0", "0", "0"].join(".");
  writeFileSync(join(utilityDir, `${utilityName}.psd1`), `@{ ModuleVersion = '${fakeVersion}'; CompatiblePSEditions = @('Core'); CmdletsToExport = @() }\n`);
  const pwsh7Path = "C:\\Program Files\\PowerShell\\7\\Modules";
  const prefix = existsSync(pwsh7Path) ? `${pwsh7Path};${ps7Modules}` : ps7Modules;
  const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
  const script = String.raw`$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'
$env:LOCALAPPDATA=${quote(root)}
$env:XDG_STATE_HOME=${quote(join(root, "state"))}
$env:PROCESSOR_ARCHITECTURE='AMD64'
$env:PROCESSOR_ARCHITEW6432='AMD64'
function Invoke-WebRequest { param($Uri,[switch]$UseBasicParsing,$TimeoutSec,$OutFile); [IO.File]::WriteAllText($OutFile,'zip') }
$before = [Environment]::GetEnvironmentVariable('PSModulePath', 'Process')
$failed = 0
try {
    & ${quote(join(source, "install.ps1"))}
} catch {
    $failed = 1
    [Console]::Error.WriteLine($_.ToString())
}
$after = [Environment]::GetEnvironmentVariable('PSModulePath', 'Process')
Write-Output "caller_same=$($after -ceq $before)"
[Environment]::SetEnvironmentVariable('PSModulePath', $null, 'Process')
try {
    & ${quote(join(source, "install.ps1"))}
} catch {
    [Console]::Error.WriteLine("unset-check: $($_.Exception.Message)")
}
$afterUnset = [Environment]::GetEnvironmentVariable('PSModulePath', 'Process')
Write-Output "caller_unset=$($null -eq $afterUnset)"
exit $failed
`;
  const run = runPowerShell("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
    env: { ...process.env, PSModulePath: `${prefix};${process.env.PSModulePath ?? ""}` },
    encoding: "utf8",
  });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /Node archive checksum failed\./u);
  assert.doesNotMatch(run.stderr, /Get-FileHash/u);
  assert.match(run.stdout, /^caller_same=True\r?$/mu);
  assert.match(run.stdout, /^caller_unset=True\r?$/mu);
});




void test("Windows refreshes registry PATH before checking an already installed tool", async (context) => {
  const state = fixture(context, "win32"); process.env.PATH = "stale-window";
  const original = state.runtime.run;
  await provisionTools({ ...state.runtime, run: (command, argumentsList) => {
    if (command === "git" && argumentsList[0] === "--version" && !process.env.PATH?.includes("C:\\registry-tools")) return Promise.resolve({ code: 127, output: "", missing: true });
    return original(command, argumentsList);
  } });
  const refresh = state.calls.find((call) => call.command === SYSTEM_POWERSHELL);
  assert.ok(refresh?.args.at(-1)?.includes("'User'")); assert.ok(refresh?.args.at(-1)?.includes("'Machine'"));
  assert.equal(state.calls.some((call) => call.command === "winget.exe"), false);
});


const FOUND_CASES = [
  { root: "no", tools: "no", expected: ["created", "created"] },
  { root: "yes", tools: "no", expected: ["pre-existing", "created"] },
  { root: "yes", tools: "yes", expected: ["pre-existing", "pre-existing"] },
] as const;

for (const { root: rootFound, tools: toolsFound, expected } of FOUND_CASES) {
  void test(`CAI-3286: the bootstrap records its root and tools folder as the entry script found them before creating them (root ${rootFound}, tools ${toolsFound})`, async (context) => {
    const { root, runtime } = fixture(context);
    const bootstrap = join(root, ".local", "share", "cairn");
    // The entry script has already made both folders by the time Node runs.
    mkdirSync(bootstrap, { recursive: true });
    await provisionTools({ ...runtime, environment: { ...runtime.environment, CAIRN_BOOTSTRAP_ROOT_FOUND: rootFound, CAIRN_BOOTSTRAP_TOOLS_FOUND: toolsFound } });
    const receipt = await readReceipt(join(bootstrap, "install-receipt.jsonl"));
    const ownership = (path: string) => receipt?.entries.find((entry) => entry.kind === "folder" && entry.path === path)?.ownership;
    assert.deepEqual([ownership(bootstrap), ownership(runtime.tools)], expected);
  });
}

void test("CAI-3286: the POSIX entry script tells the bootstrap whether its root and tools folder were there before it made them", { skip: process.platform === "win32" }, (context) => {
  const found = (prepare: (home: string) => void) => {
    const { root, home, bin, source, env } = shellFixture(context);
    const log = join(root, "found.jsonl");
    const stub = `#!${process.execPath}\nconst fs=require('fs'),path=require('path'); const name=path.basename(process.argv[1]),args=process.argv.slice(2);
if(name==='shlock')fs.writeFileSync(args[args.indexOf('-f')+1],args[args.indexOf('-p')+1]);
if(name==='curl')fs.writeFileSync(args[args.indexOf('--output')+1],'archive');
if(name==='tar'){const target=path.join(args[args.indexOf('-C')+1],'node-v22.23.4-darwin-arm64','bin');fs.mkdirSync(target,{recursive:true});fs.copyFileSync(__filename,path.join(target,'node'));fs.chmodSync(path.join(target,'node'),0o755);}
if(name==='node'){if(args[0]==='--version')console.log('v22.23.4');else fs.appendFileSync(process.env.TEST_LOG,JSON.stringify([process.env.CAIRN_BOOTSTRAP_ROOT_FOUND,process.env.CAIRN_BOOTSTRAP_TOOLS_FOUND])+'\\n');}
`;
    for (const name of ["curl", "tar", "shlock"]) writeFileSync(join(bin, name), stub, { mode: 0o755 });
    writeFileSync(join(bin, "shasum"), "#!/bin/sh\ncat >/dev/null\n", { mode: 0o755 });
    prepare(home);
    const run = () => spawnSync("/bin/sh", [join(source, "install.sh")], { env: { ...env, TEST_LOG: log }, encoding: "utf8" });
    assert.equal(run().status, 0);
    assert.equal(run().status, 0);
    return readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
  };
  assert.deepEqual(found(() => undefined), [["no", "no"], ["yes", "yes"]]);
  assert.deepEqual(found((home) => { mkdirSync(join(home, ".local", "share", "cairn"), { recursive: true }); }), [["yes", "no"], ["yes", "yes"]]);
});

void test("CLI-only shell refusals leave the tools directory absent", { skip: process.platform === "win32" }, context => {
  const { home, tools, bin, source, env } = shellFixture(context);
  writeFileSync(join(bin, "curl"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const run = (...args: string[]) => runMacBootstrap(source, { ...env, XDG_STATE_HOME: "" }, ["--cli-only", ...args]);
  assert.match(run("--join", "unused").stderr, /Use --cli-only with --ref or --downloads only/u);
  const state = join(home, ".local/state/cairn");
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, "install-record.json"), "{}");
  assert.match(run().stderr, /Cairn is already installed/u);
  writeFileSync(join(bin, "uname"), "#!/bin/sh\necho Linux\n");
  assert.match(run().stderr, /--cli-only requires macOS/u);
  assert.equal(existsSync(tools), false);
});

void test("each bootstrap command logs its start, exit and duration, naming only the command and first argument", async () => {
  const lines: string[] = [];
  let clock = Date.parse("2026-11-08T21:00:00.000Z");
  const run = timedRun((command) => {
    clock += 1_250;
    return command === "cancelled" ? Promise.reject(new Error("cancelled")) : Promise.resolve({ code: 3, output: "" });
  }, (line) => { lines.push(line); }, () => clock);
  await run("C:\\Tools\\gh.exe", ["auth", "--with-token", "private-token-value"]);
  await assert.rejects(run("cancelled", []));
  assert.deepEqual(lines, [
    "[timing] 2026-11-08T21:00:00.000Z exit=3 ms=1250 gh.exe auth",
    "[timing] 2026-11-08T21:00:01.250Z exit=error ms=1250 cancelled",
  ]);
});

void test("the bootstrap lists processes through the System32 Windows PowerShell even when PATH names no folder that holds it", { skip: process.platform !== "win32" }, async (context) => {
  await withEmptyPath(context);
  assert.match(processListing(), new RegExp(`^${String(process.pid)} \\d+ R$`, "mu"));
});

void test("a Windows PATH refresh without a Windows system directory fails as an unreadable PATH and starts nothing", { skip: process.platform !== "win32" }, async (context) => {
  const state = fixture(context, "win32");
  const systemRoot = process.env.SystemRoot;
  context.after(() => {
    if (systemRoot === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = systemRoot;
  });
  delete process.env.SystemRoot;
  await assert.rejects(provisionTools(state.runtime), /Cannot read Windows PATH: Windows system directory unavailable/u);
  assert.equal(state.calls.some((call) => /powershell/iu.test(call.command)), false);
});
