import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { chmod, lstat, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { mock } from "node:test";
import { readReceipt, receiptPath, recordReceipt } from "@cairn/contract/install-receipt";
import { resolveConfigFilePath } from "@cairn/contract/config";
import { buildHostInstallConfig, resolveHostInstallPaths, resolveSetupLockPath } from "@cairn/contract/install-config";
import type { SetupToolContext } from "../src/setup-tool-spec.ts";
import { darwinPrivateTempDirectory } from "../../../test-support/darwin-file-fixtures.mts";
import { footprint, unrecorded } from "./support/receipt-footprint.mts";

// CAI-3269's bar for setup's writers: each one is run in an empty home, and every path, profile line and user Path segment it
// leaves must be named in the receipt. CAI-3300 adds the corpus repository, deploy keys, known_hosts and MCP writers here and the
// snapshot producer in setup-host-snapshot.test.mts; corpus init, sync init and connector trust join it by name (CAI-3288).

const HERDR = "#!/bin/sh\nprintf 'herdr 0.9.5\\n'\n";
const originalSpec = await import("../src/setup-tool-spec.ts");
mock.module("../src/setup-tool-spec.ts", { namedExports: {
  ...originalSpec,
  herdrAsset: () => ({ asset: "fixture-herdr", sha256: createHash("sha256").update(HERDR).digest("hex") }),
} });
const { installToolFiles } = await import("../src/setup-tool-install.ts");
const { exposeToolDirectory } = await import("../src/setup-tool-platform.ts");
// After the mock, so uninstall's module graph loads the same mocked setup modules.
const { fixtureLaunchctl } = await import("./host-install-fixture.mts");
const { ABSENT_DOCKER } = await import("./support/fake-docker.mts");
const { runUninstallCommand } = await import("./support/isolated-install-commands.mts");

async function emptyHome(body: (home: string, context: SetupToolContext) => Promise<void>): Promise<void> {
  const home = await darwinPrivateTempDirectory(join(await realpath(tmpdir()), "setup-footprint-"));
  try {
    await body(home, { platform: "darwin", architecture: "arm64", environment: { PATH: process.env.PATH, HOME: home, SHELL: "/bin/zsh", ZDOTDIR: home }, signal: new AbortController().signal });
  } finally { await rm(home, { recursive: true, force: true }); }
}

/** Runs one writer in an empty home and fails on anything it left that the receipt does not name. */
async function assertRecorded(home: string, context: SetupToolContext, write: () => Promise<readonly string[]>): Promise<void> {
  const before = await footprint(home);
  const segments = await write();
  const receiptFile = receiptPath(context.environment, context.platform)!;
  assert.deepEqual(unrecorded(before, await footprint(home), await readReceipt(receiptFile), receiptFile, segments).map((path) => path.replace(home, "~")), []);
}

/** Answers the downloads a tool install makes: herdr's binary or cloudflared's release and archive. */
function serveDownloads(home: string): void {
  const cloudflared = join(home, "cloudflared-fixture");
  mock.method(globalThis, "fetch", async (url: string) => {
    if (url.endsWith("/fixture-herdr")) return new Response(HERDR);
    if (url.endsWith("/releases/latest")) {
      await writeFile(join(cloudflared, "..", "cloudflared"), "#!/bin/sh\nprintf 'cloudflared version 2026.10.0\\n'\n");
      const archive = execFileSync("/usr/bin/tar", ["-czf", "-", "-C", home, "cloudflared"], { windowsHide: true });
      await rm(join(home, "cloudflared"));
      await writeFile(cloudflared, archive);
      return new Response(JSON.stringify({ assets: [{ name: "cloudflared-darwin-arm64.tgz", browser_download_url: "https://github.com/cloudflare/cloudflared/releases/download/current/fixture",
        digest: `sha256:${createHash("sha256").update(archive).digest("hex")}` }] }));
    }
    if (url.endsWith("/download/current/fixture")) { const bytes = await readFile(cloudflared); await rm(cloudflared); return new Response(bytes); }
    throw new Error(`Unexpected tool download: ${url}`);
  });
}

for (const tool of ["herdr", "cloudflared"] as const) {
  void test(`CAI-3269: setup's ${tool} install leaves nothing the receipt does not name`, { skip: process.platform === "win32" }, async (context) => emptyHome(async (home, toolContext) => {
    serveDownloads(home);
    context.after(() => { (globalThis.fetch as typeof fetch & { mock?: { restore(): void } }).mock?.restore(); });
    await assertRecorded(home, toolContext, async () => { await installToolFiles(toolContext, tool); return []; });
  }));
}

// From the writer to uninstall: the receipt a real setup writer left is what the replay acts on.

async function legacyAgent(home: string, context: SetupToolContext): Promise<void> {
  const executable = join(home, ".local", "bin", "claude");
  const folder = join(home, ".local", "share", "claude");
  const kept = await exists(folder);
  await mkdir(dirname(executable), { recursive: true });
  await mkdir(folder, { recursive: true });
  await writeFile(executable, "#!/bin/sh\n");
  await recordReceipt(context.environment, context.platform, "setup", { kind: "agent-cli", cli: "claude", paths: [executable, ...kept ? [] : [folder]], ...kept ? { kept: [folder] } : {} }, "created");
}

async function uninstall(home: string, argumentsList: readonly string[]): Promise<Readonly<{ code: number; output: string }>> {
  const agents = join(home, "agents");
  await mkdir(agents, { recursive: true });
  const output: string[] = [];
  const code = await runUninstallCommand(argumentsList, { environment: { HOME: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_STATE_HOME: join(home, ".local", "state") }, platform: "darwin", manager: fixtureLaunchctl(agents).manager, agentsDirectory: agents,
    discoverLaunchdLabels: () => Promise.resolve([]), print: (line) => output.push(line), docker: ABSENT_DOCKER, git: { checkEditable: () => Promise.resolve(), read: () => Promise.resolve([]), replace: () => Promise.resolve() } });
  return { code, output: output.join("\n") };
}

const exists = (path: string) => lstat(path).then(() => true, () => false);

void test("CAI-3286 case 1: a rerun records only its new log, and a tool found already installed is recorded as pre-existing", { skip: process.platform === "win32" }, async (context) => emptyHome(async (home, toolContext) => {
  serveDownloads(home);
  context.after(() => { (globalThis.fetch as typeof fetch & { mock?: { restore(): void } }).mock?.restore(); });
  await installToolFiles(toolContext, "herdr");
  const receiptFile = receiptPath(toolContext.environment, "darwin")!;
  const first = (await readReceipt(receiptFile))!;
  await assertRecorded(home, toolContext, async () => { await installToolFiles(toolContext, "herdr"); return []; });
  const added = (await readReceipt(receiptFile))!.entries.slice(first.entries.length);
  assert.deepEqual(added.map((entry) => entry.kind), ["folder", "file"]);
  for (const entry of added) assert.ok("path" in entry && entry.path.startsWith(join(home, ".local/state/cairn/logs/setup-")));
  const herdr = join(home, ".local", "share", "cairn", "tools", "herdr-0.9.5");
  assert.deepEqual((await readReceipt(receiptFile))?.entries.filter((entry) => entry.kind === "folder" && entry.path === herdr).map((entry) => entry.ownership), ["created"]);
  await rm(receiptFile);
  await installToolFiles(toolContext, "herdr");
  assert.deepEqual((await readReceipt(receiptFile))?.entries.filter((entry) => entry.kind === "folder" && entry.path === herdr).map((entry) => entry.ownership), [],
    "an adopted tool folder is never recorded as one setup made");
}));

void test("CAI-3286 case 2: an agent CLI setup installed stays by default, goes with --remove-agent-clis, and its login and one already there always stay", { skip: process.platform === "win32" }, async () => emptyHome(async (home, toolContext) => {
  const login = join(home, ".claude", "credentials.json");
  const theirs = join(home, ".local", "bin", "codex");
  await mkdir(join(home, ".claude"), { recursive: true });
  await writeFile(login, "{}\n");
  await mkdir(join(home, ".local", "bin"), { recursive: true });
  await writeFile(theirs, "#!/bin/sh\n");
  await legacyAgent(home, toolContext);
  const cli = [join(home, ".local", "bin", "claude"), join(home, ".local", "share", "claude")];
  const kept = await uninstall(home, ["--yes"]);
  assert.equal(kept.code, 0, kept.output);
  assert.ok(kept.output.includes(`Kept the claude CLI that setup installed: ${cli.join(", ")}.`), kept.output);
  for (const path of cli) assert.equal(await exists(path), true, path);
  // The first run kept the CLI and finished, so its receipt is gone; a second install records the CLI again for the flag.
  await rm(join(home, ".local", "bin", "claude"));
  await rm(join(home, ".local", "share", "claude"), { recursive: true });
  await legacyAgent(home, toolContext);
  const removed = await uninstall(home, ["--yes", "--remove-agent-clis"]);
  assert.equal(removed.code, 0, removed.output);
  for (const path of cli) assert.equal(await exists(path), false, `${path}\n${removed.output}`);
  assert.equal(await readFile(login, "utf8"), "{}\n");
  assert.equal(await readFile(theirs, "utf8"), "#!/bin/sh\n");
}));

void test("CAI-3286 case 1: a vendor folder that was there before setup stays with what it held, and --remove-agent-clis names it", { skip: process.platform === "win32" }, async () => emptyHome(async (home, toolContext) => {
  const vendor = join(home, ".local", "share", "claude");
  await mkdir(vendor, { recursive: true });
  await writeFile(join(vendor, "theirs"), "kept\n");
  await legacyAgent(home, toolContext);
  const removed = await uninstall(home, ["--yes", "--remove-agent-clis"]);
  assert.equal(removed.code, 0, removed.output);
  assert.equal(await exists(join(home, ".local", "bin", "claude")), false, removed.output);
  assert.equal(await readFile(join(vendor, "theirs"), "utf8"), "kept\n");
  assert.ok(removed.output.includes(`Kept ${vendor}: it was there before Cairn installed claude.`), removed.output);
}));

void test("CAI-3286 case 2: an agent CLI path uninstall cannot remove is named, keeps the receipt and exits 1", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => emptyHome(async (home, toolContext) => {
  await legacyAgent(home, toolContext);
  const bin = join(home, ".local", "bin");
  await chmod(bin, 0o500);
  let result: Awaited<ReturnType<typeof uninstall>>;
  try { result = await uninstall(home, ["--yes", "--remove-agent-clis"]); } finally { await chmod(bin, 0o700); }
  assert.equal(result.code, 1, result.output);
  assert.ok(result.output.includes(`Kept ${join(bin, "claude")}:`), result.output);
  assert.ok(!result.output.includes("Cairn uninstall completed."), result.output);
  assert.equal(await exists(receiptPath(toolContext.environment, "darwin")!), true);
}));

void test("CAI-3286 case 3: uninstall takes out only the PATH line setup added, and keeps one that was there, an edited one and the person's own lines", { skip: process.platform === "win32" }, async () => {
  for (const before of ["absent", "foreign", "already", "edited"] as const) await emptyHome(async (home, toolContext) => {
    const folder = join(home, "zdot");
    await mkdir(folder);
    const zdot = { ...toolContext, environment: { ...toolContext.environment, ZDOTDIR: folder } };
    const profile = join(folder, ".zprofile");
    const tool = join(home, ".local", "share", "cairn", "tools", "herdr-0.9.5");
    const line = `export PATH='${tool}':"$PATH"`;
    if (before === "foreign" || before === "edited") await writeFile(profile, "# theirs\n");
    if (before === "already") await writeFile(profile, `# theirs\n${line}\n`);
    await exposeToolDirectory(zdot, tool);
    if (before === "edited") await writeFile(profile, `# theirs\n${line} # mine now\n`);
    const result = await uninstall(home, ["--yes"]);
    assert.equal(result.code, 0, `${before}\n${result.output}`);
    const left = await readFile(profile, "utf8").catch(() => "");
    const expected = { absent: "", foreign: "# theirs\n", already: `# theirs\n${line}\n`, edited: `# theirs\n${line} # mine now\n` }[before];
    assert.equal(left.trim(), expected.trim(), before);
  });
});

void test("CAI-3286 case 7: a receipt that cannot be written stops setup before it creates a shell profile", { skip: process.platform === "win32" }, async () => emptyHome(async (home, toolContext) => {
  await mkdir(receiptPath(toolContext.environment, "darwin")!, { recursive: true });
  await assert.rejects(exposeToolDirectory(toolContext, join(home, ".local", "bin")), /Cannot record an install write/u);
  assert.equal(await exists(join(home, ".zprofile")), false);
}));

void test("CAI-3286 case 7: a tool install refused before its first write leaves no receipt", { skip: process.platform === "win32" }, async () => emptyHome(async (_home, toolContext) => {
  await assert.rejects(installToolFiles({ ...toolContext, environment: { ...toolContext.environment, SHELL: "/bin/fish" } }, "herdr"), /zsh or bash/u);
  assert.equal(await exists(receiptPath(toolContext.environment, "darwin")!), false);
}));

const { setupMcpSteps } = await import("../src/setup-mcp.ts");
const signal = new AbortController().signal;

const entriesOf = async (toolContext: SetupToolContext) => (await readReceipt(receiptPath(toolContext.environment, "darwin")!))?.entries ?? [];
/** A host config, so macOS Claude registers through `cairn mcp install`. */
async function hostConfig(home: string, toolContext: SetupToolContext): Promise<void> {
  const path = resolveConfigFilePath(toolContext.environment);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(buildHostInstallConfig({ nodeId: "n1", browserOrigin: "http://localhost:8420", uplinkHostname: ["fixture", "example", "test"].join("."),
    tunnelName: "fixture", reviewResearchHostNodeId: "n1", environment: toolContext.environment, repositoryRoot: home, nodeProgram: process.execPath, connectorLabel: "fixture" })));
}

void test("CAI-3300 case 6: an MCP registration is recorded as shared only once its write is confirmed", { skip: process.platform === "win32" }, async () => {
  for (const reply of ["added", "add failed", "registered elsewhere"] as const) await emptyHome(async (home, toolContext) => {
    await hostConfig(home, toolContext);
    const context = { answers: { nodeId: "n1", agents: ["claude"] } as never, environment: toolContext.environment, platform: "darwin" as const, repositoryRoot: home };
    const step = setupMcpSteps((_context, agent) => Promise.resolve(agent === "cairn" ? { exitCode: reply === "added" ? 0 : 1, stdout: "", stderr: "" }
      : reply === "registered elsewhere" ? { exitCode: 0, stdout: "Scope: Project config", stderr: "" } : { exitCode: 1, stdout: "", stderr: 'No MCP server named "cairn-corpus".' }) as never).find((candidate) => candidate.id === "setup-mcp-claude")!;
    await step.action(context, {} as never, signal).catch(() => undefined);
    assert.deepEqual((await entriesOf(toolContext)).filter((entry) => entry.kind === "mcp").map((entry) => entry.ownership), reply === "added" ? ["shared"] : [], reply);
  });
});

/** Turns the receipt into a folder, so the next record fails. */
const breakReceipt = (toolContext: SetupToolContext) => { const file = receiptPath(toolContext.environment, "darwin")!; rmSync(file, { force: true }); mkdirSync(file, { recursive: true }); };

void test("CAI-3300 case 7: a receipt that cannot be written stops the MCP write, and one that fails after the write leaves the step unknown", { skip: process.platform === "win32" }, async () => {
  for (const when of ["before", "after"] as const) await emptyHome(async (home, toolContext) => {
    await hostConfig(home, toolContext);
    if (when === "before") breakReceipt(toolContext);
    const writes: string[] = [];
    const mcpContext = { answers: { nodeId: "n1", agents: ["claude"] } as never, environment: toolContext.environment, platform: "darwin" as const, repositoryRoot: home };
    const mcp = setupMcpSteps((_context, agent) => {
      if (agent !== "cairn") return Promise.resolve({ exitCode: 1, stdout: "", stderr: 'No MCP server named "cairn-corpus".' } as never);
      writes.push("mcp install"); if (when === "after") breakReceipt(toolContext);
      return Promise.resolve({ exitCode: 0, stdout: "", stderr: "" } as never);
    }).find((candidate) => candidate.id === "setup-mcp-claude")!;
    await assert.rejects(mcp.action(mcpContext, {} as never, signal));
    assert.deepEqual(writes, when === "before" ? [] : ["mcp install"], when);
    if (when === "before") return;
    // The runner reads each step back after its action fails; a write it could not record must not read as done.
    assert.match(JSON.stringify(await mcp.check(mcpContext, signal)), /could not record it/u);
  });
});

void test("CAI-3781: a setup that stops at its first readiness check leaves only what the receipt names, and uninstall removes it", { skip: process.platform === "win32" }, async () => emptyHome(async (home) => {
  const { runSetupCommand } = await import("../src/setup-command.ts");
  const { setupProbeDirectoryStep } = await import("../src/setup-final-check.ts");
  const { HumanStepRequired } = await import("../src/setup-handoffs.ts");
  const answersFolder = await darwinPrivateTempDirectory(join(await realpath(tmpdir()), "setup-answers-"));
  try {
    const recorded = JSON.parse(await readFile(new URL("./fixtures/setup-cloudflare/resources.json", import.meta.url), "utf8")) as { testInputs: { uplinkUrl: string; corpusRepository: string } };
    const answers = { version: 1, role: "member", nodeId: "member", agents: ["claude"], gatewayKinds: [],
      destination: { hostNodeId: "host", ...recorded.testInputs, reviewResearchHost: "host", modelGatewayMachine: null } };
    const file = join(answersFolder, "answers.json");
    await writeFile(file, JSON.stringify({ answers, confirmed: true }), { mode: 0o600 });
    const before = await footprint(home);
    const readiness = { id: "readiness-claude", applies: () => true, check: () => Promise.resolve({ state: "absent" as const }),
      action: () => Promise.reject(new HumanStepRequired("readiness-claude: Sign in to claude")) };
    const lines: string[] = [];
    assert.equal(await runSetupCommand(["--answers", file], { docker: ABSENT_DOCKER, steps: [setupProbeDirectoryStep(), readiness],
      environment: { HOME: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_STATE_HOME: join(home, ".local", "state") },
      platform: "darwin", repositoryRoot: new URL("../../../", import.meta.url).pathname, print: (line) => lines.push(line) }), 3, lines.join("\n"));
    const receiptFile = receiptPath({ HOME: home }, "darwin")!;
    assert.deepEqual(unrecorded(before, await footprint(home), await readReceipt(receiptFile), receiptFile, []).map((path) => path.replace(home, "~")), []);
    const { code, output } = await uninstall(home, ["--yes"]);
    assert.equal(code, 0, output);
    const homeEnvironment = { HOME: home };
    const setupLock = resolveSetupLockPath(homeEnvironment);
    const state = dirname(setupLock);
    assert.deepEqual([...(await footprint(home)).paths].filter(path => !before.paths.has(path) && !path.startsWith(join(home, "agents"))).sort(),
      [dirname(dirname(state)), dirname(state), state, resolveHostInstallPaths(homeEnvironment, "").lockPath, setupLock].sort());
  } finally { await rm(answersFolder, { recursive: true, force: true }); }
}));
