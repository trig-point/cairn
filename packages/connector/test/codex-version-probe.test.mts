import { quote, runScript, withSharedPowerShell } from "@cairn/host-service";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { HerdrDaemonGenerationError, type DaemonRequestOptions } from "@cairn/herdr-client";
import { MANAGED_CODEX_VERSION, cliVersionParts, parseConnectorFrame, type ConnectorActionReplyFrame } from "@cairn/contract/fleet";
import { ActionExecutor, type ActionControlLink, type AgentIdentityPort } from "../src/actions/executor.ts";
import { checkCodexHookTrust } from "../src/actions/codex-hook-trust.ts";
import { CODEX_HOOK_TRUST_BYPASS_FLAG } from "../src/actions/launch-flags.ts";
import { StartAttempts } from "../src/actions/start-attempts.ts";
import { AgentProcessReader } from "../src/agent-process-reader.ts";
import { buildPaneCliProbe, readPaneCliProbe } from "../src/pane-cli-probe.ts";
import { cmdPaneProbeOutput, paneProbeFields } from "../../../test-support/codex-version-probe.mts";
import { systemGitRunner } from "../src/corpus/publication-collector.ts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { until } from "./support/relay-harness.mts";
import { fakeThreadServers, standardReply } from "./support/fake-app-server.mts";

void test("the typed probe reads the pane's Codex in a POSIX shell", {
  skip: process.platform === "win32", timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async context => {
  const root = mkdtempSync(join(tmpdir(), "cairn-codex-version-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const codex = (body: string, name = "codex") => {
    const path = join(root, name);
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
    return path;
  };
  const probe = async (executable?: string) => {
    const output = join(root, "version");
    rmSync(output, { force: true });
    const run = await systemGitRunner({ HOME: root, PATH: `${root}:/usr/bin:/bin` }, "/bin/sh")(root, ["-c", buildPaneCliProbe("posix", "codex", output, { version: true, ...(executable === undefined ? {} : { executable }) })!.text], context.signal);
    assert.ok(run.ok, run.ok ? undefined : run.detail);
    const reading = readPaneCliProbe("posix", "codex", readFileSync(output, "utf8"));
    if (reading?.kind === "absent") return { path: "", found: "none" };
    assert.equal(reading?.kind, "file");
    return { path: reading.path, found: reading.version.kind === "version" ? reading.version.value : reading.version.kind };
  };
  assert.deepEqual(await probe(), { path: "", found: "none" });
  // Reading stdin proves the version runs with stdin from /dev/null instead of waiting on the pane.
  const onPath = codex("read line; echo 'codex-cli 0.174.0'");
  assert.deepEqual(await probe(), { path: onPath, found: "0.174.0" });
  codex("echo 'codex-cli 0.175.0'; exit 3");
  assert.deepEqual(await probe(), { path: onPath, found: "unreadable" });
  codex("echo 'update available'; echo 'codex-cli 0.175.0'");
  assert.deepEqual(await probe(), { path: onPath, found: "unreadable" });
  const launcherTarget = codex("echo 'codex-cli 0.175.0'", "codex launcher target");
  assert.deepEqual(await probe(launcherTarget), { path: onPath, found: "0.175.0" });
});

void test("a probe file is read only once all fields are written", () => {
  const fields = paneProbeFields("/bin/codex", "/work", { status: "0", stdout: "codex-cli 0.175" });
  assert.deepEqual(["", fields.slice(0, 3).join("\0"), fields.slice(0, -1).join("\0")]
    .map(text => readPaneCliProbe("posix", "codex", text)), [undefined, undefined, undefined]);
  assert.deepEqual(readPaneCliProbe("posix", "codex", fields.join("\0"))?.kind, "file");
});

class SteppedClock {
  public nowMs = 0;
  private readonly timers: { dueMs: number; run: () => void; cancelled: boolean }[] = [];
  public readonly clock = (): number => this.nowMs;
  public readonly timer = (run: () => void, delayMs: number) => {
    const timer = { dueMs: this.nowMs + delayMs, run, cancelled: false };
    this.timers.push(timer);
    return () => { timer.cancelled = true; };
  };
  public pending(withinMs: number): boolean {
    return this.timers.some(timer => !timer.cancelled && timer.dueMs <= this.nowMs + withinMs);
  }
  public step(milliseconds: number): void {
    this.nowMs += milliseconds;
    for (const timer of this.timers) if (!timer.cancelled && timer.dueMs <= this.nowMs) { timer.cancelled = true; timer.run(); }
  }
}

const [pinnedMajor, pinnedMinor, pinnedPatch] = cliVersionParts(MANAGED_CODEX_VERSION);
const newerCodexVersion = `${pinnedMajor}.${pinnedMinor}.${pinnedPatch + 1}`;

const startCases = [
  { name: "PowerShell refuses an older version", windowsShell: "powershell.exe", answer: "codex-cli 0.174.0", found: "0.174.0" },
  { name: "PowerShell starts the pinned version", windowsShell: "pwsh.exe", answer: `codex-cli ${MANAGED_CODEX_VERSION}`, outcome: "ok" },
  { name: "PowerShell refuses a native command exiting with status 3", windowsShell: "powershell.exe", nativeFailure: true, found: "unreadable" },
  { name: "a hung cmd probe refuses despite a cleanup lock", windowsShell: "cmd.exe", cleanupLock: true, found: "unreadable" },
  { name: "cmd refuses an older version", windowsShell: "cmd.exe", answer: "codex-cli 0.174.0", found: "0.174.0" },
  { name: "cmd starts the pinned version", windowsShell: "cmd.exe", answer: `codex-cli ${MANAGED_CODEX_VERSION}`, outcome: "ok" },
  { name: "cmd starts a newer version", windowsShell: "cmd.exe", answer: "codex-cli " + newerCodexVersion, outcome: "ok" },
  { name: "the pinned version starts", admitted: true, answer: `codex-cli ${MANAGED_CODEX_VERSION}`, outcome: "ok" },
  { name: "a version below the minimum refuses", answer: "codex-cli 0.174.0", found: "0.174.0" },
  { name: "a newer version starts", answer: `codex-cli ${newerCodexVersion}`, outcome: "ok" },
  { name: "build metadata preserves the minimum", answer: `codex-cli ${MANAGED_CODEX_VERSION}+build.1`, outcome: "ok" },
  { name: "a prerelease of the minimum refuses", answer: `codex-cli ${MANAGED_CODEX_VERSION}-rc.1+build.1`, found: "unreadable" },
  { name: "an overlong version below the minimum refuses", answer: `codex-cli 0.174.0+${"a".repeat(4096)}`, found: "unreadable" },
  { name: "a newer version with both suffixes starts", answer: `codex-cli ${newerCodexVersion}-rc.1+build.1`, outcome: "ok" },
  { name: "a malformed version with leading zeros refuses", answer: `codex-cli ${pinnedMajor}.0${pinnedMinor}.${pinnedPatch}`, found: "unreadable" },
  { name: "the launch waits for the shell to settle after the probe", answer: `codex-cli ${MANAGED_CODEX_VERSION}`, busyAfterProbe: 3, outcome: "ok" },
  { name: "an unadmitted link starts unchecked", admitted: false, outcome: "ok" },
  { name: "a link without an admission callback starts unchecked", admitted: undefined, outcome: "ok" },
  { name: "no codex on the path refuses", answer: "", found: "none" },
  { name: "a failing version refuses", answer: `codex-cli ${MANAGED_CODEX_VERSION}`, status: "1", found: "unreadable" },
  { name: "a hung version is interrupted and refuses", found: "unreadable" },
  { name: "a successful version is discarded on a Herdr restart", answer: `codex-cli ${MANAGED_CODEX_VERSION}`, restart: true,
    outcome: { code: "launch-precondition-failed" } },
  { name: "an unreadable Herdr socket identity still starts", answer: `codex-cli ${MANAGED_CODEX_VERSION}`, identity: "throws", outcome: "ok" },
  { name: "a Herdr generation change refuses a start whose socket has no identity", answer: `codex-cli ${MANAGED_CODEX_VERSION}`,
    identity: "none", generationBump: true, outcome: { code: "stale-daemon-generation" } },
  { name: "the fallback version reads after GitHub shell setup", answer: `codex-cli ${MANAGED_CODEX_VERSION}`, setup: true, outcome: "ok" },
  { name: "a busy pane keeps the busy refusal", shell: "node", outcome: { code: "busy" } },
  { name: "a failed executable read falls back to a fresh version read", answer: `codex-cli ${MANAGED_CODEX_VERSION}`, marked: true, hostFailure: true, outcome: "ok" },
  { name: "a marked start reads its launcher target", answer: "codex-cli 0.174.0", found: "0.174.0", marked: true },
  { name: "a local resume names both versions", answer: "codex-cli 0.174.0", local: true,
    outcome: `Error: Codex ${MANAGED_CODEX_VERSION} or newer required, found 0.174.0.` },
  { name: "a local resume reports an unreadable version for a dual-suffix floor prerelease",
    answer: `codex-cli ${MANAGED_CODEX_VERSION}-rc.1+build.1`, local: true,
    outcome: `Error: Codex ${MANAGED_CODEX_VERSION} or newer required, found an unreadable version.` },
  { name: "a managed PowerShell lane passes the flag for home hooks", windowsShell: "powershell.exe", hookTrust: "home", managed: true,
    answer: `codex-cli ${MANAGED_CODEX_VERSION}`, outcome: "ok" },
  { name: "a PowerShell fallback passes the flag for home hooks", windowsShell: "pwsh.exe", hookTrust: "home",
    answer: `codex-cli ${MANAGED_CODEX_VERSION}`, outcome: "ok" },
  { name: "a managed PowerShell lane keeps the project hook prompt", windowsShell: "powershell.exe", hookTrust: "project", managed: true,
    answer: `codex-cli ${MANAGED_CODEX_VERSION}`, outcome: "ok" },
  { name: "a PowerShell fallback keeps the project hook prompt", windowsShell: "pwsh.exe", hookTrust: "project",
    answer: `codex-cli ${MANAGED_CODEX_VERSION}`, outcome: "ok" },
  { name: "a PowerShell fallback without a pane Codex home keeps the prompt", windowsShell: "pwsh.exe", hookTrust: "missing-home",
    answer: `codex-cli ${MANAGED_CODEX_VERSION}`, outcome: "ok" },
  { name: "a PowerShell fallback without an executable keeps the prompt", windowsShell: "pwsh.exe", hookTrust: "missing-executable",
    answer: `codex-cli ${MANAGED_CODEX_VERSION}`, outcome: "ok" },
  { name: "a PowerShell fallback with a native Codex switches off a plugin hook needing review", windowsShell: "powershell.exe", hookTrust: "plugin",
    answer: `codex-cli ${MANAGED_CODEX_VERSION}`, outcome: "ok" },
  { name: "cmd fallback keeps the prompt because Herdr uses PowerShell", windowsShell: "cmd.exe", hookTrust: "cmd",
    answer: `codex-cli ${MANAGED_CODEX_VERSION}`, outcome: "ok" },
  { name: "macOS fallback passes the flag for home hooks", platform: "darwin", hookTrust: "home",
    answer: `codex-cli ${MANAGED_CODEX_VERSION}`, outcome: "ok" },
  { name: "Linux fallback keeps the prompt until its Herdr probe is recorded", platform: "linux", hookTrust: "unrecorded",
    answer: `codex-cli ${MANAGED_CODEX_VERSION}`, outcome: "ok" },
] as const;

function expectedOutcome(scenario: typeof startCases[number]): unknown {
  return "found" in scenario ? { code: "codex-version-mismatch", requiredVersion: MANAGED_CODEX_VERSION, found: scenario.found } : scenario.outcome;
}

function actionOutcome(reply: ConnectorActionReplyFrame | undefined): unknown {
  return reply?.outcome === "refused" ? reply.reason : reply?.outcome;
}

function hookTrustFixture(
  scenario: Extract<typeof startCases[number], { hookTrust: string }>, root: string, context: TestContext,
) {
  const { hookTrust } = scenario;
  const profileVariable = process.platform === "win32" ? "USERPROFILE" : "HOME";
  const previousProfile = process.env[profileVariable];
  process.env[profileVariable] = root;
  context.after(() => {
    if (previousProfile === undefined) delete process.env[profileVariable];
    else process.env[profileVariable] = previousProfile;
  });
  const cwd = join(root, "repo");
  const cliHome = join(root, ".codex");
  const home = join(root, "pane-home");
  const executable = "windowsShell" in scenario ? join(root, "codex.exe") : process.execPath;
  const homeHook = join(cliHome, "hooks.json");
  const asPanePath = (path: string) => "windowsShell" in scenario ? path : path.replaceAll("\\", "/").replace(/^[A-Z]:/iu, "");
  mkdirSync(join(cwd, ".git"), { recursive: true });
  mkdirSync(cliHome);
  writeFileSync(homeHook, "{}");
  if ("windowsShell" in scenario && hookTrust !== "missing-executable") {
    copyFileSync(join(process.env.SystemRoot ?? "C:/Windows", "System32", "cmd.exe"), executable);
  }
  const hook = (source: string, sourcePath: string) =>
    ({ key: `${sourcePath}:session_start:0:0`, enabled: true, source, sourcePath, trustStatus: "untrusted" });
  const hooks = [hook("user", homeHook)];
  if (hookTrust === "project") hooks.push(hook("project", join(cwd, ".codex", "hooks.json")));
  if (hookTrust === "plugin") hooks.push(hook("plugin", join(root, "plugins", "fixture", "hooks", "hooks.json")));
  let listings = 0;
  const appServer = fakeThreadServers(standardReply({
    initialize: id => JSON.stringify({ id, result: { userAgent: "codex/0.175.0", codexHome: cliHome } }),
    "hooks/list": id => {
      listings += 1;
      // The second listing runs with the plugin hook switched off, as Codex applies the override.
      const listed = listings > 1 ? hooks.map(entry => entry.source === "plugin" ? { ...entry, enabled: false } : entry) : hooks;
      return JSON.stringify({ id, result: { data: [{ cwd, hooks: listed, warnings: [], errors: [] }] } });
    },
  }), { codexHome: cliHome, workingDirectory: cwd });
  const identities: AgentIdentityPort = {
    herdrSession: "default", read: () => Promise.resolve({ kind: "ok", records: [] }),
    record: () => assert.fail(), relaunch: () => assert.fail(), forget: () => assert.fail(), newClaudeSessionId: () => assert.fail(),
    openCodexThread: () => assert.fail(), openMuseSession: () => assert.fail(), archiveCodexThread: () => assert.fail(),
    codexHookTrust: (launch, args, signal, budget, clock) => checkCodexHookTrust(launch, args, signal, budget, (config, invocation) => {
      assert.equal(invocation.executable, realpathSync.native(executable));
      assert.deepEqual([invocation.cwd, invocation.environment.CODEX_HOME, invocation.environment.HOME, invocation.environment.PATH],
        [cwd, cliHome, home, root].map(asPanePath));
      return appServer.startServer(config);
    }, clock),
  };
  return {
    cwd: asPanePath(cwd), identities,
    fields: (stdout: string) => paneProbeFields(asPanePath(executable), asPanePath(cwd), {
      status: "0", stdout, shellPath: asPanePath(root), home: hookTrust === "missing-home" ? "" : asPanePath(home),
      cliHome: hookTrust === "missing-home" ? "" : asPanePath(cliHome),
    }),
    verify(args: unknown, diagnostics: readonly string[]) {
      assert.ok(Array.isArray(args), "The fallback did not write agent.start");
      assert.equal(args.includes(CODEX_HOOK_TRUST_BYPASS_FLAG), hookTrust === "home" || hookTrust === "plugin");
      const expected = {
        home: "flag on, all 1 hooks needing review come from home",
        project: "no flag, project hook needs review",
        "missing-home": "no flag, pane CLI launch context incomplete",
        "missing-executable": "no flag, pane CLI launch context incomplete",
        plugin: `flag on, all 1 hooks needing review come from home; switched off plugin hooks needing review: ${hooks.at(-1)?.key}`,
        cmd: "no flag, cmd and other Windows shells have no matching Herdr lookup probe",
        unrecorded: "no flag, Herdr agent.start lookup probe unrecorded",
      };
      assert.ok(diagnostics.includes("Codex hook trust: " + expected[hookTrust]), diagnostics.join("\n"));
      assert.equal(appServer.children.length, hookTrust === "plugin" ? 2 : hookTrust === "home" || hookTrust === "project" ? 1 : 0);
      // Only the plugin switch-off carries a double quote, and a native codex.exe keeps it.
      const switchOff = hookTrust === "plugin" ? ["-c", `hooks.state={${JSON.stringify(hooks.at(-1)?.key)}={enabled=false}}`] : [];
      if ("windowsShell" in scenario) {
        const texts = args.map(String);
        assert.deepEqual(texts.flatMap((arg, index) => arg.includes("\"") ? texts.slice(index - 1, index + 1) : []), switchOff);
      }
      if (appServer.children[0] !== undefined) {
        assert.deepEqual(appServer.children[0].requests.at(-1)?.params, { cwds: [asPanePath(cwd)] });
      }
    },
  };
}

async function answerWindowsProbe(scenario: typeof startCases[number], shell: string, text: string, root: string, context: TestContext,
  fieldsFor?: (stdout: string) => string[]): Promise<{ type: "ok" }> {
  const output = (shell === "cmd.exe" ? cmdPaneProbeOutput(text) : /WriteAllText\('([^']+)'/u.exec(text)?.[1])
    ?? assert.fail("Unexpected Windows version probe: " + text);
  assert.ok(shell === "cmd.exe" ? readFileSync(output + ".cmd", "utf8").includes("--version") : text.includes("--version"));
  if ("nativeFailure" in scenario) {
    writeFileSync(join(root, "codex.cmd"), "@echo codex-cli " + MANAGED_CODEX_VERSION + "\r\n@exit /b 3\r\n");
    await withSharedPowerShell(async () => {
      const result = await runScript(undefined, "codex-version-failure", "try { $previousPath = $env:Path; $env:Path = "
        + quote(root + ";") + " + $previousPath; " + text + " } finally { $env:Path = $previousPath }; Emit @{}");
      assert.ok("answer" in result, JSON.stringify(result));
      assert.equal(readPaneCliProbe("ps", "codex", readFileSync(output, "utf8"))?.kind, "file");
    });
  } else if ("cleanupLock" in scenario) {
    const directory = dirname(output);
    const result = await runScript(undefined, "hold-probe-output", "$global:probeOutputLock = [IO.File]::Open("
      + quote(output + ".stdout") + ", 'Create', 'Write', 'None'); Emit @{}");
    assert.ok("answer" in result, JSON.stringify(result));
    context.after(() => rmSync(directory, { recursive: true, force: true }));
  } else {
    const answer = "answer" in scenario ? scenario.answer : "";
    const stdout = shell === "cmd.exe" ? "END" : answer;
    const fields = fieldsFor?.(stdout) ?? paneProbeFields(join(root, "codex.cmd"), root, { status: "0", stdout });
    if (shell === "cmd.exe") {
      writeFileSync(output + ".stdout", answer + "\r\n");
      writeFileSync(output, fields.join("\r\n"), "utf16le");
    } else writeFileSync(output, fields.join("\0"));
  }
  return { type: "ok" };
}

function answerPosixProbe(scenario: typeof startCases[number], output: string, cwd: string, setupCompleted: boolean): number {
  if (output.endsWith("path")) {
    writeFileSync(output, paneProbeFields(process.execPath, cwd).join("\0"));
    return 0;
  }
  if (!("answer" in scenario)) return 0;
  if ("setup" in scenario) assert.ok(setupCompleted, "version probe ran before setup");
  const executable = "marked" in scenario && !("hostFailure" in scenario) ? process.execPath : setupCompleted ? "/final/codex" : "/bin/codex";
  const fields = paneProbeFields(executable, cwd, {
    ...(setupCompleted ? { cliHome: "/final/home" } : {}),
    kind: scenario.answer === "" ? "absent" : "file", status: "status" in scenario ? scenario.status : "0", stdout: scenario.answer,
  });
  writeFileSync(output, fields.join("\0"));
  return "busyAfterProbe" in scenario ? scenario.busyAfterProbe : 0;
}

function windowsShellFor(scenario: typeof startCases[number]): string | undefined {
  return "windowsShell" in scenario ? scenario.windowsShell : undefined;
}

function versionProbePlatform(windowsShell: string | undefined): NodeJS.Platform {
  if (windowsShell !== undefined) return "win32";
  return process.platform === "win32" ? "darwin" : process.platform;
}

function skipStartCase(scenario: typeof startCases[number]): boolean {
  if ("hookTrust" in scenario && "windowsShell" in scenario) return process.platform !== "win32";
  // A drive-stripped Windows path stands in for a POSIX pane path only when the cwd shares its drive.
  if ("hookTrust" in scenario && "platform" in scenario) return process.platform === "win32";
  return process.platform === "win32" ? "marked" in scenario && !("hostFailure" in scenario) : "nativeFailure" in scenario || "cleanupLock" in scenario;
}

for (const scenario of startCases) void test(`Codex version check: ${scenario.name}`, {
  skip: skipStartCase(scenario), timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, context => "cleanupLock" in scenario ? withSharedPowerShell(() => runStartCase(scenario, context)) : runStartCase(scenario, context));

function startProbeDispatcher(
  scenario: typeof startCases[number], root: string, context: TestContext, hookFixture: ReturnType<typeof hookTrustFixture> | undefined,
  onBusyReads: (reads: number) => void,
) {
  let setupCompleted = false;
  return (params: Readonly<Record<string, unknown>>) => {
    const text = String(params.text);
    const windowsShell = windowsShellFor(scenario);
    if (windowsShell !== undefined) return answerWindowsProbe(scenario, windowsShell, text, root, context, hookFixture?.fields);
    if ("setup" in scenario && text.includes("GitHub lane setup skipped")) {
      const ready = /'([^']+[\\/]ready)'/u.exec(text)?.[1] ?? assert.fail("Missing setup marker");
      writeFileSync(ready, "");
      setupCompleted = true;
      return { type: "ok" };
    }
    const output = /'([^']+[\\/](?:path|version))'\) 2>\/dev\/null$/u.exec(text)?.[1] ?? assert.fail(`Unexpected input ${text}`);
    if (hookFixture !== undefined && "answer" in scenario) {
      writeFileSync(output, hookFixture.fields(scenario.answer).join("\0"));
      return { type: "ok" };
    }
    onBusyReads(answerPosixProbe(scenario, output, process.platform === "win32" ? "/fixture" : root, setupCompleted));
    return { type: "ok" };
  };
}

type StartCall = { method: string; params: Readonly<Record<string, unknown>>; busy: boolean };

function assertStartResult(
  scenario: typeof startCases[number], observed: unknown, calls: readonly StartCall[], diagnostics: readonly string[], hostProbeFailed: boolean,
  admitted: boolean | undefined,
) {
  const typed = calls.filter(call => call.method === "pane.send_input").map(call => String(call.params.text));
  assert.deepEqual(observed, expectedOutcome(scenario));
  assert.deepEqual(calls.filter(call => call.method === "agent.start").map(call => call.busy), "outcome" in scenario && scenario.outcome === "ok" ? [false] : []);
  assert.deepEqual(calls.filter(call => call.method === "pane.send_keys").map(call => call.params.keys), scenario.name.includes("hung") ? [["ctrl+c"]] : []);
  assertVersionProbeCount(scenario, typed, admitted);
  if ("hostFailure" in scenario) assert.ok(hostProbeFailed);
  assertProbeDiagnostics(scenario, typed, diagnostics);
}

async function runStartCase(scenario: typeof startCases[number], context: TestContext): Promise<void> {
  const { admitted, isAdmittedLink } = probeAdmission(scenario);
  const root = mkdtempSync(join(tmpdir(), "cairn-codex-version-start-"));
  const store = new StartAttempts(root, "node-a");
  context.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const marked = "marked" in scenario;
  const managed = marked || "managed" in scenario;
  const local = "local" in scenario;
  const attempt = { id: "attempt", terminalId: "term-a" };
  if (managed) {
    store.consumeCreate(attempt.id, 0);
    store.bind(attempt.id, 0, { paneId: "pane-a", terminalId: attempt.terminalId, workspaceId: "work-a" });
  }
  const pane = { pane_id: "pane-a", terminal_id: attempt.terminalId, ...(local ? { cwd: root } : {}) };
  const windowsShell = windowsShellFor(scenario);
  const hookFixture = "hookTrust" in scenario ? hookTrustFixture(scenario, root, context) : undefined;
  const shell = { shell_pid: 42, foreground_process_group_id: 42,
    foreground_processes: [{ pid: "shell" in scenario && scenario.shell === "node" ? 51 : 42, name: "shell" in scenario ? scenario.shell : windowsShell ?? "zsh" }] };
  const calls: StartCall[] = [];
  let busyReads = 0;
  const herdr = fakeHerdrSocket(scenario);
  let hostProbeFailed = false;
  const answers = new Map<string, (params: Readonly<Record<string, unknown>>) => Readonly<Record<string, unknown>> | Promise<Readonly<Record<string, unknown>>>>([
    ["pane.get", () => ({ type: "pane_info", pane })],
    ["pane.process_info", () => busyReads-- > 0
      ? { type: "pane_process_info", process_info: { ...shell, foreground_processes: [{ pid: 51, name: "codex" }] } }
      : { type: "pane_process_info", process_info: shell }],
    ["pane.send_keys", () => { busyReads = "cleanupLock" in scenario ? 3 : 0; return { type: "ok" }; }],
    ["agent.list", () => ({ type: "agent_list", agents: [] })],
    ["agent.start", () => ({ type: "agent_started", agent: pane })],
    ["pane.send_input", startProbeDispatcher(scenario, root, context, hookFixture, reads => { busyReads = reads; })],
  ]);
  const daemon = {
    readSocketIdentity: herdr.readSocketIdentity,
    request: async (node: string, method: string, params: Readonly<Record<string, unknown>>, _type: string, options?: DaemonRequestOptions) => {
      herdr.admitGeneration(method, node, options?.expectedGeneration);
      if (method === "pane.process_info" && "hostFailure" in scenario && !hostProbeFailed) {
        hostProbeFailed = true;
        throw new Error("Injected host probe read error");
      }
      const answer = answers.get(method) ?? assert.fail(`Unexpected daemon call ${method}`);
      if (method === "agent.start") herdr.startRequested();
      await options?.beforeWrite?.();
      const verdict = options?.admission?.admit();
      if (verdict !== undefined && verdict.kind !== "ok") throw new Error(`admission refused ${verdict.kind}`);
      options?.onAdmitted?.(0);
      calls.push({ method, params, busy: busyReads > 0 });
      return answer(params);
    },
  };
  const frames: string[] = [];
  const diagnostics: string[] = [];
  const link: ActionControlLink = { send: text => { frames.push(text); } };
  const steps = new SteppedClock();
  const executor = new ActionExecutor({
    platform: "platform" in scenario ? scenario.platform : versionProbePlatform(windowsShell),
    nodeId: "node-a", client: daemon, maxBudgetMilliseconds: 120_000, maxOutstandingActions: 4,
    isCurrentLink: candidate => candidate === link, clock: steps.clock, timer: steps.timer, onDiagnostic: message => { if (message === "Codex version probe cleanup failed") assert.ok(busyReads <= 0); diagnostics.push(message); },
    agentCliPresence: () => ({ codex: "present" }), isAdmittedLink,
    workspaceEnvironment: () => Promise.resolve({ kind: "ready" }),
    ...("setup" in scenario ? { githubLaneCommands: root } : {}),
    ...managed ? { startAttempts: store, fence: { admit: () => ({ kind: "ok" as const }), outstandingChanged: () => undefined },
      startProcessReader: new AgentProcessReader({ readProcessInfo: () => Promise.resolve(undefined), readStartedAtMs: () => Promise.resolve(undefined) }) } : {},
    ...(hookFixture === undefined ? {} : { identities: hookFixture.identities, seedTrust: () => Promise.resolve("already-trusted" as const) }),
    ...local ? { currentLaunchConnection: () => ({ link, generation: 0 }),
      launchRoute: () => ({ accepted: true as const, flags: [], managedRoute: { label: "Own login", revision: "a".repeat(64) } }),
      sessionLister: { find: () => Promise.resolve(true), list: () => assert.fail("Unexpected session list") } } : {},
  });
  let resumeRefusal: string | undefined;
  if (local) {
    void executor.resumeInPane({ type: "session.resume", kind: "codex", name: "lane", cwd: root, paneId: "pane-a", terminalId: attempt.terminalId,
      sessionId: "11111111-1111-4111-8111-111111111111" }, 3).catch((error: unknown) => { resumeRefusal = String(error); });
  } else {
    executor.receive({ type: "connector.action.request", requestId: "codex-version", nodeId: "node-a", budgetMs: 30_000, fence: 3, daemonGeneration: 0,
      action: "agent.start", payload: { paneId: "pane-a", name: "lane", kind: "codex", args: [], ...managed ? { attempt } : {},
        ...(hookFixture === undefined ? {} : { workingDirectory: hookFixture.cwd }) } }, link);
  }
  const replies = () => frames.map(text => parseConnectorFrame(text)).filter(frame => frame.type === "connector.action.reply");
  const settled = () => replies().length > 0 || resumeRefusal !== undefined;
  // Time moves only while the start waits on a timer, never while a probe file read is in flight.
  for (let tick = 0; tick < 200 && !settled(); tick++) {
    await until(() => settled() || steps.pending(250), context.signal);
    steps.step(250);
  }
  const reply = replies()[0];
  const observed = local ? resumeRefusal : actionOutcome(reply);
  assertStartResult(scenario, observed, calls, diagnostics, hostProbeFailed, admitted);
  hookFixture?.verify(calls.find(call => call.method === "agent.start")?.params.args, diagnostics);
}

/** Herdr's socket identity and feed generation as the scenario changes them. */
function fakeHerdrSocket(scenario: typeof startCases[number]) {
  let identity: string | undefined = "identity" in scenario && scenario.identity === "none" ? undefined : "original";
  let generation = 0;
  return {
    readSocketIdentity: (): string | undefined => {
      // The EBUSY a Windows named pipe gives lstat (CAI-6259).
      if ("identity" in scenario && scenario.identity === "throws") throw Object.assign(new Error("EBUSY: resource busy or locked, lstat"), { code: "EBUSY" });
      return identity;
    },
    admitGeneration: (method: string, node: string, expected: number | undefined): void => {
      if (expected !== undefined && expected !== generation) throw new HerdrDaemonGenerationError(method, node, expected, generation);
    },
    startRequested: (): void => {
      if ("restart" in scenario) identity = "restarted";
      if ("generationBump" in scenario) generation += 1;
    },
  };
}

function probeAdmission(scenario: typeof startCases[number]) {
  const admitted = "admitted" in scenario ? scenario.admitted : true;
  const isAdmittedLink = admitted === undefined ? undefined : () => admitted;
  return { admitted, isAdmittedLink };
}
function assertVersionProbeCount(scenario: typeof startCases[number], typed: readonly string[], admitted: boolean | undefined): void {
  const count = typed.filter(text => text.includes("--version") || cmdPaneProbeOutput(text) !== undefined).length;
  assert.equal(count, "shell" in scenario || admitted !== true ? 0 : 1);
}
function assertProbeDiagnostics(scenario: typeof startCases[number], typed: readonly string[], diagnostics: readonly string[]): void {
  assertCleanupDiagnostic(scenario, diagnostics);
  if ("setup" in scenario) assert.ok(diagnostics.includes("Codex version probe: /final/codex answered " + MANAGED_CODEX_VERSION));
  if ("hostFailure" in scenario) assert.ok(diagnostics.includes("Managed launch executable unavailable"));
  assert.equal(diagnostics.includes("Could not read the Herdr socket identity"), "identity" in scenario && scenario.identity === "throws");
  if ("marked" in scenario && !("hostFailure" in scenario)) assert.ok(typed.at(-1)?.includes(`'${realpathSync(process.execPath)}' --version`), typed.at(-1));
}

function assertCleanupDiagnostic(scenario: typeof startCases[number], diagnostics: readonly string[]): void {
  if ("cleanupLock" in scenario) assert.ok(diagnostics.includes("Codex version probe cleanup failed"), diagnostics.join("\n"));
}
