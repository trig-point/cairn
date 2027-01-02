import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { linkDirectory } from "../../../test-support/symlink.mts";
import { tmpdir } from "node:os";
import { dirname, join, posix, relative } from "node:path";
import test from "node:test";
import fc from "fast-check";
import { BACKUP_GITHUB_SSH_HOST } from "@cairn/contract/config";
import { MODEL_GATEWAY_IMAGES } from "@cairn/contract/fleet";
import { installLockDiagnosticPaths, resolveHostInstallPaths, resolveSetupLockPath } from "@cairn/contract/install-config";
import { INSTALL_RECEIPT_FILE_NAME, readReceipt, receiptPath, recordReceipt, type Ownership, type ReceiptItem } from "@cairn/contract/install-receipt";
import { darwinPrivateTempDirectory } from "../../../test-support/darwin-file-fixtures.mts";
import { fixtureInstallPlatform, fixtureLaunchctl, prepareHostFixture } from "./host-install-fixture.mts";
import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import { absentCorpusSyncServiceManager } from "./support/corpus-sync-service-manager.mts";
import { EMPTY_USER_PATH, runInstall, runUninstallCommand, type InstallContext } from "./support/isolated-install-commands.mts";
import { createModelGatewayDockerAdapter, TEAMCLAUDE_IMAGE } from "../src/model-gateway-install.ts";
import type { ModelGatewayDockerAdapter } from "../src/model-gateway-runtime.ts";
import type { UninstallContext } from "../src/uninstall-plan.ts";
import { qualifyDefinitions } from "../src/uninstall-services.ts";
import { previewReplay, applyReplay, loadReceipt, planReplay, removeReceipt, type ReplayBase, type ReplayContext } from "../src/uninstall-receipt.ts";
import { tryTakeRunLock } from "../src/backup/run-lock.ts";
import { removalGuard } from "../src/uninstall-state.ts";
import { GH_HELPER_KEYS, gitGlobalConfig } from "../src/uninstall-bootstrap.ts";
import { fakeUserEnvironment } from "./support/fake-user-environment.mts";
const domain = ["example", "test"].join(".");
const request = { role: "host" as const, nodeId: "receipt-host", overwrite: false, browserOrigin: `https://browser.${domain}`, uplinkHostname: `uplink.${domain}`,
  corpusRepository: `git@${BACKUP_GITHUB_SSH_HOST}:tester/corpus.git`, reviewResearchHost: "research-node" };
void test("uninstall qualifies settled and pending daemon definitions only for managed macOS services", { skip: process.platform === "win32" }, async () => {
  const agents = join(await realpath(tmpdir()), "cairn-fixture", "Library", "LaunchAgents");
  for (const label of ["cairn.connector", "cairn.herdr"]) {
    const agent = [{ path: join(agents, `${label}.plist`), text: "agent" }];
    const daemon = [{ path: `/Library/LaunchDaemons/${label}.plist`, text: "daemon" }];
    const saved = { target: { kind: "launchd", label } as const, adopted: false, appliedDigest: null };
    await qualifyDefinitions(label, { ...saved, recorded: daemon, pending: null }, agents, "", [], undefined);
    await qualifyDefinitions(label, { ...saved, recorded: agent, pending: daemon }, agents, "", [], undefined);
    await assert.rejects(qualifyDefinitions(label, { ...saved, recorded: daemon, pending: null }, agents, "", ["/Library/LaunchDaemons"], undefined),
      /unsafe uninstall path/u);
  }
  const target = { kind: "launchd", label: "cairn.notify" } as const;
  await assert.rejects(qualifyDefinitions(target.label, { target, adopted: false, appliedDigest: null, pending: null,
    recorded: [{ path: "/Library/LaunchDaemons/cairn.notify.plist", text: "foreign" }] }, agents, "", [], undefined),
  /recorded service path disagrees/u);
});

const PATH_LINE = "export PATH=\"$HOME/.cairn-test/bin:$PATH\"";

type Fixture = Awaited<ReturnType<typeof prepareHostFixture>> & { root: string; home: string; output: string[]; baseline: Map<string, string> };

/** The fixed root list the acceptance inventory reads: each file under a Cairn root or a shared folder, and each shared line. */
async function inventory(fixture: Pick<Fixture, "root" | "home" | "agents" | "launchctl">): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const walk = async (path: string): Promise<void> => {
    let entry;
    try { entry = await lstat(path); } catch { return; }
    if (entry.isDirectory()) for (const name of await readdir(path)) await walk(join(path, name));
    else found.set(relative(fixture.root, path), "file");
  };
  const home = fixture.home;
  for (const path of [join(fixture.root, "config", "cairn"), join(fixture.root, "state", "cairn"), join(home, ".local", "share", "cairn"), join(home, ".local", "bin"),
    join(home, ".cloudflared"), join(home, ".config", "aidb-corpus"), join(home, ".cairn-test")]) await walk(path);
  for (const name of await readdir(fixture.agents).catch(() => [] as string[])) if (name.startsWith("cairn")) found.set(`agents/${name}`, "launch agent");
  for (const label of fixture.launchctl.loaded) found.set(`launchd/${label}`, "loaded");
  for (const file of [join(home, ".ssh", "known_hosts"), join(home, ".zprofile"), join(home, ".profile"), join(home, ".bash_profile")]) {
    for (const line of (await readFile(file, "utf8").catch(() => "")).split("\n")) if (line.trim() !== "") found.set(`${relative(fixture.root, file)}: ${line}`, "line");
  }
  return found;
}

async function probeRunLock(path: string) {
  const attempt = await tryTakeRunLock(path);
  if (attempt.kind === "held") attempt.lock.release();
  return attempt.kind;
}

async function hostInstalled(body: (fixture: Fixture) => Promise<void>): Promise<void> {
  const root = await darwinPrivateTempDirectory(join(await realpath(tmpdir()), "cairn-receipt-"));
  try {
    const repositoryRoot = join(root, "release");
    await mkdir(repositoryRoot);
    await writeFile(join(repositoryRoot, ".nvmrc"), "22.23.4\n");
    const context: InstallContext = { docker: ABSENT_DOCKER, platform: "darwin", repositoryRoot, runningNodeVersion: "v22.23.4",
      environment: { HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") } };
    const fixture = await prepareHostFixture(context);
    for (const path of [resolveSetupLockPath(context.environment), resolveHostInstallPaths(context.environment, "").lockPath]) {
      assert.equal(await probeRunLock(path), "held");
    }
    const baseline = await inventory({ ...fixture, root, home: join(root, "home") });
    const installed = await runInstall(request, fixture.context);
    assert.equal(installed.status, "written", installed.status === "refused" ? installed.reason : "");
    fixture.output.length = 0;
    await body({ ...fixture, root, home: join(root, "home"), baseline });
  } finally { await rm(root, { recursive: true, force: true }); }
}

/** A fake container ID, hex like Docker's and fixed by the name, so a removal by ID can be traced back. */
const fakeId = (name: string) => Buffer.from(name).toString("hex").padEnd(12, "0").slice(0, 12);

/** `objects` carry Cairn's label; `unlabelled` are the same names made by someone else. */
function fakeDocker(objects: Set<string>, unlabelled: ReadonlySet<string> = new Set()): ModelGatewayDockerAdapter {
  return { hostPath: (path) => Promise.resolve(path), run: (argumentsList) => {
    const [object, verb, ...rest] = argumentsList;
    const name = rest.at(-1) ?? "";
    if (verb === "inspect") {
      const id = object === "container" ? `${fakeId(name)} ` : "";
      if (unlabelled.has(`${object}:${name}`)) return Promise.resolve({ exitCode: 0, stdout: `${id}\n` });
      return Promise.resolve(objects.has(`${object}:${name}`) ? { exitCode: 0, stdout: `${id}1\n` } : { exitCode: 1, stdout: "", stderr: `Error: No such ${object}: ${name}` });
    }
    const named = object === "container" ? [...objects].map((key) => key.slice("container:".length)).find((each) => fakeId(each) === name) ?? name : name;
    if (verb === "rm") return Promise.resolve({ exitCode: objects.delete(`${object}:${named}`) ? 0 : 1, stdout: "" });
    return ABSENT_DOCKER.run(argumentsList);
  } };
}

function uninstallContext(fixture: Fixture, extra: Partial<UninstallContext> = {}): UninstallContext {
  const values = new Map<string, string[]>();
  return { environment: fixture.context.environment, platform: "darwin", manager: fixture.launchctl.manager, agentsDirectory: fixture.agents,
    discoverLaunchdLabels: (prefix) => Promise.resolve([...fixture.launchctl.loaded].filter((label) => typeof prefix === "string" ? label.startsWith(prefix) : prefix.test(label))),
    print: (line) => fixture.output.push(line), docker: ABSENT_DOCKER, userPath: EMPTY_USER_PATH,
    git: { checkEditable: () => Promise.resolve(), read: (key) => Promise.resolve([...values.get(key) ?? []]), replace: (key, next) => { values.set(key, [...next]); return Promise.resolve(); } }, ...extra };
}

async function put(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}

async function exists(path: string): Promise<boolean> {
  try { await lstat(path); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}

const record = (fixture: Fixture, item: ReceiptItem, ownership: Ownership) => recordReceipt(fixture.context.environment, "darwin", "test-writer", item, ownership);

async function setStartFolder(fixture: Fixture, spawnRoot: string): Promise<void> {
  const { configPath } = resolveHostInstallPaths(fixture.context.environment, "");
  const config = JSON.parse(await readFile(configPath, "utf8")) as { connector: { paths: { spawnRoot?: string } } };
  config.connector.paths.spawnRoot = spawnRoot;
  await writeFile(configPath, JSON.stringify(config));
}

void test("CAI-3269: after a host install and its uninstall, the inventory of every root is what it was before the install", async () => hostInstalled(async (fixture) => {
  assert.ok(await exists(receiptPath(fixture.context.environment, "darwin")!), "the host install writes the receipt");
  assert.equal(await runUninstallCommand(["--yes"], uninstallContext(fixture)), 0, fixture.output.join("\n"));
  assert.deepEqual([...await inventory(fixture)].sort(), [...fixture.baseline].sort(), fixture.output.join("\n"));
}));

void test("macOS uninstall keeps setup and install locks through receipt replay", async () => hostInstalled(async (fixture) => {
  const environment = fixture.context.environment;
  const paths = [resolveSetupLockPath(environment), resolveHostInstallPaths(environment, "").lockPath];
  const probes: string[] = [];
  const before = await Promise.all(paths.map(async path => {
    assert.equal(await probeRunLock(path), "held");
    return (await stat(path)).ino;
  }));
  if (process.platform !== "win32") await Promise.all(paths.map(path => chmod(path, 0o644)));
  const diagnostics = Object.values(installLockDiagnosticPaths(paths[1]!));
  const created = join(fixture.home, "receipt-owned-example");
  for (const path of [...diagnostics, created]) await record(fixture, { kind: "file", path }, "created");
  await put(created, "fixture");
  const key = "credential.helper";
  let values = ["receipt-helper"];
  await record(fixture, { kind: "git-config", key, value: values[0]! }, "shared");
  let removedWithDiagnostics: boolean | undefined;
  const context = uninstallContext(fixture, { print: line => {
    fixture.output.push(line);
    if (line === `Removed ${created}.`) removedWithDiagnostics = diagnostics.every(existsSync);
  }, git: {
    checkEditable: () => Promise.resolve(),
    read: requested => Promise.resolve(requested === key ? values : []),
    replace: async (_requested, next) => {
      for (const path of paths) probes.push(await probeRunLock(path));
      values = [...next];
    },
  } });
  assert.equal(await runUninstallCommand(["--yes"], context), 0, fixture.output.join("\n"));
  assert.deepEqual(probes, ["busy", "busy"]);
  assert.equal(removedWithDiagnostics, true, fixture.output.join("\n"));
  assert.equal(diagnostics.some(existsSync), false);
  if (process.platform !== "win32") assert.deepEqual(await Promise.all(paths.map(async path => (await stat(path)).mode & 0o777)), [0o600, 0o600]);
  assert.deepEqual(await Promise.all(paths.map(async path => (await stat(path)).ino)), before);
  assert.deepEqual(await Promise.all(paths.map(probeRunLock)), ["held", "held"]);
}));

void test("recordless macOS uninstall keeps both locks through its first confirmation", async () => bareHome(async (root, home) => {
  const setupParts = join(root, "state", "cairn", "setup-parts.json");
  await put(setupParts, "{}");
  const output: string[] = [];
  const context = bareUninstall(root, home, output, { ask: async () => {
    assert.deepEqual(await Promise.all([resolveSetupLockPath(context.environment),
      resolveHostInstallPaths(context.environment, "").lockPath].map(probeRunLock)), ["busy", "busy"]);
    assert.ok(output.includes(`Would remove ${setupParts}.`));
    return true;
  } });
  assert.equal(await runUninstallCommand([], context), 0, output.join("\n"));
  assert.equal(await exists(setupParts), false);
}));

void test("uninstall removes the saved bootstrap selection", async () => hostInstalled(async fixture => {
  const path = join(fixture.root, "config", "cairn", "setup-selection.json");
  await record(fixture, { kind: "file", path }, "created"); await put(path, "{}");
  assert.equal(await runUninstallCommand(["--yes"], uninstallContext(fixture)), 0, fixture.output.join("\n"));
  assert.equal(await exists(path), false);
}));

void test("uninstall keeps its private command log after removing the receipt", async () => hostInstalled(async (fixture) => {
  const receipt = receiptPath(fixture.context.environment, "darwin")!;
  assert.equal(await runUninstallCommand(["--yes"], uninstallContext(fixture, { git: gitGlobalConfig(fixture.context.environment) })), 0, fixture.output.join("\n"));
  const log = fixture.output.find((line) => line.startsWith("Log: "))?.slice(5); assert.ok(log);
  try {
    assert.equal(dirname(log), tmpdir());
    const rows = (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { tool: string; arguments: string[]; exitCode: number; limit: { milliseconds: number } });
    assert.deepEqual([...new Set(rows.map((row) => row.arguments.at(-1)))].sort(), [...GH_HELPER_KEYS].sort());
    assert.ok(rows.every((row) => row.tool === "git" && row.exitCode === 1 && row.limit.milliseconds === 300_000));
    if (process.platform !== "win32") assert.equal((await stat(log)).mode & 0o777, 0o600);
    assert.equal(await exists(receipt), false);
    assert.deepEqual([...await inventory(fixture)].sort(), [...fixture.baseline].sort());
  } finally { await rm(log, { force: true }); }
}));

void test("CAI-3269: the replay removes what the receipt created, takes out only Cairn's part of shared things, and names the rest", { skip: process.platform === "win32" ? "Simulates macOS paths, which a Windows host cannot provide" : false }, async () => hostInstalled(async (fixture) => {
  const home = fixture.home;
  const tree = join(home, ".cairn-test", "tools");
  const bin = join(home, ".cairn-test", "bin");
  const theirs = join(home, ".cairn-test", "theirs");
  for (const path of [join(tree, "node", "bin", "node"), join(tree, "clone", ".git", "HEAD"), join(bin, "cairn"), join(bin, "their-tool"), join(theirs, "file"),
    join(home, ".local", "bin", "claude")]) await put(path, "bytes\n");
  await put(join(home, ".zprofile"), `# theirs\n${PATH_LINE}\n`);
  const docker = new Set(["container:teamclaude", "volume:teamclaude-data"]);
  await record(fixture, { kind: "folder", path: tree }, "created");
  await record(fixture, { kind: "folder", path: bin }, "shared");
  await record(fixture, { kind: "file", path: join(bin, "cairn") }, "created");
  await record(fixture, { kind: "folder", path: theirs }, "pre-existing");
  await record(fixture, { kind: "line", path: join(home, ".zprofile"), text: PATH_LINE }, "shared");
  await record(fixture, { kind: "docker", object: "container", name: "teamclaude" }, "created");
  await record(fixture, { kind: "docker", object: "volume", name: "teamclaude-data" }, "created");
  await record(fixture, { kind: "git-config", key: "credential.helper", value: "!gh auth git-credential" }, "shared");
  await record(fixture, { kind: "remote", resource: "dns-record", name: `browser.${domain}`, where: "the zone's DNS > Records" }, "created");
  await record(fixture, { kind: "agent-cli", cli: "claude", paths: [join(home, ".local", "bin", "claude")] }, "created");
  await record(fixture, { kind: "file", path: "/etc/cairn-outside" }, "created");
  const values = new Map([["credential.helper", ["!gh auth git-credential", "osxkeychain"]]]);
  const context = uninstallContext(fixture, { docker: fakeDocker(docker),
    git: { checkEditable: () => Promise.resolve(), read: (key) => Promise.resolve([...values.get(key) ?? []]), replace: (key, next) => { values.set(key, [...next]); return Promise.resolve(); } } });

  assert.equal(await runUninstallCommand([], context), 1);
  const preview = fixture.output.join("\n");
  for (const line of [`Would remove ${join(tree, "node")}.`, `Would remove ${join(bin, "cairn")}.`, "Would remove Docker container teamclaude.",
    `Would remove the line Cairn added to ${join(home, ".zprofile")}: ${PATH_LINE}`, "Would remove !gh auth git-credential from the Git setting credential.helper.",
    `Would keep the claude CLI that setup installed (${join(home, ".local", "bin", "claude")}); pass --remove-agent-clis to remove it.`,
    "Left /etc/cairn-outside: the install receipt names it, but it is outside the folders Cairn writes to."]) assert.ok(preview.includes(line), `${line}\n${preview}`);
  assert.ok(await exists(join(tree, "node", "bin", "node")), "the preview changes nothing");

  fixture.output.length = 0;
  assert.equal(await runUninstallCommand(["--yes"], context), 0, fixture.output.join("\n"));
  const run = fixture.output.join("\n");
  for (const path of [join(tree, "node"), join(bin, "cairn"), receiptPath(fixture.context.environment, "darwin")!]) assert.equal(await exists(path), false, `${path}\n${run}`);
  for (const path of [join(tree, "clone", ".git", "HEAD"), join(bin, "their-tool"), join(theirs, "file"), join(home, ".local", "bin", "claude")]) assert.equal(await exists(path), true, path);
  assert.equal(await readFile(join(home, ".zprofile"), "utf8"), "# theirs\n");
  assert.deepEqual([...docker], []);
  assert.deepEqual(values.get("credential.helper"), ["osxkeychain"]);
  assert.ok(run.includes(`Cloudflare DNS record browser.${domain}: delete it at the zone's DNS > Records.`), run);
  assert.ok(run.includes(`Kept the claude CLI that setup installed: ${join(home, ".local", "bin", "claude")}.`), run);
}));

void test("a receipt that names check folders in a checkout and behind a link lets everything else go", { skip: process.platform === "win32" ? "Simulates macOS paths" : false }, async () => hostInstalled(async (fixture) => {
  const { home } = fixture;
  const [repo, plain, link] = [join(home, "work", "repo"), join(home, "work", "plain"), join(home, "work", "link")];
  const persons = [join(repo, ".git", "HEAD"), join(repo, "notes.txt"), join(plain, "notes.txt")];
  const inRepo = join(repo, ".cairn", "setup-check");
  for (const path of [...persons, join(inRepo, "probe.txt")]) await put(path, "mine\n");
  await linkDirectory(plain, link);
  // As an install before this change left it: the link's folder was recorded, then refused and never made.
  for (const root of [repo, link]) {
    await record(fixture, { kind: "folder", path: join(root, ".cairn") }, "shared");
    await record(fixture, { kind: "folder", path: join(root, ".cairn", "setup-check") }, "created");
  }
  assert.equal(await runUninstallCommand(["--yes"], uninstallContext(fixture)), 0, fixture.output.join("\n"));
  const lines = fixture.output.join("\n").split("\n").filter((line) => line.includes(join(home, "work")));
  assert.ok(lines.length === 1 && lines[0]!.startsWith(`Kept ${inRepo}: Git checkout or worktree retained: ${repo}.`), lines.join("\n"));
  assert.deepEqual([...await inventory(fixture)].sort(), [...fixture.baseline].sort());
  assert.equal(await exists(join(inRepo, "probe.txt")), true);
  assert.equal(await exists(link), true);
  for (const path of persons) assert.equal(await readFile(path, "utf8"), "mine\n");
}));

for (const [where, below, setting, refusal] of [["inside the home folder", "home", true, "checkout"], ["outside the home folder", "drive", true, "checkout"],
  ["that cannot be read", "home", true, "locked"], ["that cannot be read and only the receipt names", "home", false, "locked"], ["below a folder that cannot be read", "home", true, "locked above"],
  ["behind a linked .cairn", "home", true, "linked"], ["behind a linked .cairn and only the receipt names", "home", false, "linked"], ["in a checkout behind a link", "home", false, "linked above"]] as const) {
  const locked = refusal.startsWith("locked");
  void test(`uninstall names a check folder ${where} once and removes everything else`, { skip: process.platform === "win32" || locked && process.getuid?.() === 0 ? "Needs macOS paths and an account that is not root" : false }, async () => hostInstalled(async (fixture) => {
    const work = join(fixture.root, below, "work");
    const start = join(work, "start");
    const probe = join(start, ".cairn", "setup-check");
    if (refusal === "linked above") { await mkdir(join(fixture.root, below, "theirs"), { recursive: true }); await linkDirectory(join(fixture.root, below, "theirs"), work); }
    const inCheckout = refusal === "checkout" || refusal === "linked above";
    await put(join(start, inCheckout ? join(".git", "HEAD") : "notes.txt"), "mine\n");
    if (refusal === "linked") { await mkdir(join(work, "theirs")); await linkDirectory(join(work, "theirs"), join(start, ".cairn")); }
    await put(join(probe, "probe.txt"), "kept\n");
    // What setup leaves: the setting, and a receipt entry for the same folder.
    await record(fixture, { kind: "folder", path: probe }, "created");
    if (setting) await setStartFolder(fixture, start);
    const lock = refusal === "locked above" ? work : start;
    if (locked) await chmod(lock, 0o000);
    try {
      assert.equal(await runUninstallCommand(["--yes"], uninstallContext(fixture)), 0, fixture.output.join("\n"));
    } finally { if (locked) await chmod(lock, 0o700); }
    const reason = locked ? "no permission" : inCheckout ? `Git checkout or worktree retained: ${start}` : `symlinked uninstall path ${dirname(probe)}`;
    const lines = fixture.output.join("\n").split("\n").filter((line) => line.includes(start));
    assert.ok(lines.length === 1 && lines[0]!.startsWith(`Kept ${probe}: ${reason}.`), lines.join("\n"));
    assert.equal(lines[0]!.includes("Remove it with"), refusal === "checkout", lines[0]);
    assert.deepEqual([...await inventory(fixture)].sort(), [...fixture.baseline].sort());
    assert.equal(await readFile(join(probe, "probe.txt"), "utf8"), "kept\n");
  }));
}

void test("uninstall says one thing about a check folder outside the home folder", { skip: process.platform === "win32" ? "Simulates macOS paths" : false }, async () => hostInstalled(async (fixture) => {
  const start = join(fixture.root, "drive");
  const probe = join(start, ".cairn", "setup-check");
  await put(join(start, "notes.txt"), "mine\n");
  await put(join(probe, "probe.txt"), "ours\n");
  const link = join(fixture.root, "drive-link");
  await linkDirectory(start, link);
  // The link's own entry comes from a setup before this change, which recorded it and then refused.
  for (const path of [probe, join(link, ".cairn", "setup-check")]) await record(fixture, { kind: "folder", path }, "created");
  await setStartFolder(fixture, link);
  const about = () => fixture.output.join("\n").split("\n").filter((line) => line.includes(start));
  assert.equal(await runUninstallCommand([], uninstallContext(fixture)), 1);
  assert.deepEqual(about(), [`Would remove ${probe}.`]);
  fixture.output.length = 0;
  assert.equal(await runUninstallCommand(["--yes"], uninstallContext(fixture)), 0, fixture.output.join("\n"));
  assert.deepEqual(about(), [`Removed ${probe}.`]);
  assert.deepEqual(await readdir(join(start, ".cairn")), [], "the check folder is gone; its empty parent outside the home folder stays");
  assert.equal(await readFile(join(start, "notes.txt"), "utf8"), "mine\n");
}));

void test("CAI-3286: an agent CLI path the receipt names outside the folders CLI installers use is named and kept, and uninstall exits 1", { skip: process.platform === "win32" ? "Simulates macOS paths, which a Windows host cannot provide" : false }, async () => bareHome(async (root, home) => {
  await mkdir(join(root, "agents"));
  const outside = join(home, "Projects", "claude");
  const inside = join(home, ".local", "bin", "claude");
  for (const path of [outside, inside]) await put(path, "bytes\n");
  await writeReceipt(home, [{ kind: "agent-cli", cli: "claude", paths: [outside, inside], ownership: "created" }]);
  const output: string[] = [];
  assert.equal(await runUninstallCommand(["--yes", "--remove-agent-clis"], bareUninstall(root, home, output)), 1, output.join("\n"));
  assert.ok(output.includes(`Kept ${outside}: not in a folder CLI installers use.`), output.join("\n"));
  assert.equal(await exists(outside), true, output.join("\n"));
  assert.equal(await exists(inside), false, output.join("\n"));
}));

void test("CAI-3269: --remove-agent-clis and a yes on a terminal remove the agent CLI setup installed, and a no keeps everything", { skip: process.platform === "win32" ? "Simulates macOS paths, which a Windows host cannot provide" : false }, async () => hostInstalled(async (fixture) => {
  const cli = join(fixture.home, ".local", "bin", "codex");
  await put(cli, "bytes\n");
  await record(fixture, { kind: "agent-cli", cli: "codex", paths: [cli] }, "created");
  const questions: string[] = [];
  const callbacks = new Set<() => void>();
  const progress: string[] = [];
  const progressContext = {
    progress: { isTerminal: true, write: (text: string) => { progress.push(text); } },
    clock: { now: () => 0, schedule: (callback: () => void) => { callbacks.add(callback); return () => { callbacks.delete(callback); }; } },
  };
  assert.equal(await runUninstallCommand([], uninstallContext(fixture, { ...progressContext, ask: (question) => { assert.equal(callbacks.size, 0); questions.push(question); return Promise.resolve(false); } })), 1);
  assert.ok(fixture.output.includes("No changes made."), fixture.output.join("\n"));
  assert.equal(await exists(cli), true);
  assert.equal(await runUninstallCommand([], uninstallContext(fixture, { ...progressContext, ask: (question) => { assert.equal(callbacks.size, 0, question); questions.push(question); return Promise.resolve(true); } })), 0, fixture.output.join("\n"));
  assert.equal(await exists(cli), false);
  assert.equal(callbacks.size, 0);
  for (const label of ["Removing Cairn artifacts", "Planning receipt replay", "Removing recorded services and containers", "Undoing recorded shared edits",
    "Removing recorded files and folders", "Checking recorded agent CLIs", "Removing recorded agent CLIs", "Checking recorded remote resources", "Removing uninstall receipt"]) {
    assert.equal(progress.filter(text => text === `cairn: ${label} (0s)`).length, label === "Planning receipt replay" ? 2 : 1, label);
  }
  assert.deepEqual(questions, ["Uninstall now? [y/N] ", "Uninstall now? [y/N] ", `Remove the codex CLI that setup installed (${cli})? Its login stays. [y/N] `]);
}));

void test("CAI-3269: a receipt the install record points to but that is gone, or that ends cut off, makes uninstall exit 1 and say so", async () => hostInstalled(async (fixture) => {
  const path = receiptPath(fixture.context.environment, "darwin")!;
  await writeFile(path, `${await readFile(path, "utf8")}{"cut`);
  assert.equal(await runUninstallCommand(["--yes"], uninstallContext(fixture)), 1);
  assert.ok(fixture.output.includes(`The install receipt ${path} ends in a cut-off line; what it named may be left.`), fixture.output.join("\n"));
  assert.ok(fixture.output.includes("Cairn uninstall finished with problems; see the lines above."), fixture.output.join("\n"));
}));

async function bareHome(body: (root: string, home: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(await realpath(tmpdir()), "cairn-receipt-guard-"));
  const home = join(root, "home");
  await mkdir(home);
  try { await body(root, home); } finally { await rm(root, { recursive: true, force: true }); }
}

async function writeReceipt(home: string, entries: readonly object[], path = join(home, ".local", "share", "cairn", INSTALL_RECEIPT_FILE_NAME)): Promise<void> {
  const lines = entries.map((entry) => JSON.stringify({ at: "2026-10-25T08:00:00.000Z", run: "synthetic", writer: "test-writer", ...entry }));
  await put(path, `${lines.join("\n")}\n`);
}

void test("CAI-3269: the removal guard checks every parent again at removal time, so a parent swapped for a link after planning is refused", async () => bareHome(async (root, home) => {
  const owned = join(home, "owned");
  await put(join(owned, "file"), "ours\n");
  await put(join(root, "outside", "file"), "theirs\n");
  const check = await removalGuard([join(home, ".codex")]);
  await check(join(owned, "file"));
  await rename(owned, join(home, "moved"));
  await linkDirectory(join(root, "outside"), owned);
  await assert.rejects(check(join(owned, "file")), (error: Error) => error.message === `symlinked uninstall path ${owned}`);
}));

void test("CAI-3269: an install record that points somewhere other than the bootstrap folder's receipt is a problem, and that file is never read or removed", async () => hostInstalled(async (fixture) => {
  const elsewhere = join(fixture.home, "notes.jsonl");
  await writeFile(elsewhere, await readFile(receiptPath(fixture.context.environment, "darwin")!, "utf8"));
  const recordPath = join(fixture.root, "state", "cairn", "install-record.json");
  const saved = JSON.parse(await readFile(recordPath, "utf8")) as Record<string, unknown>;
  await writeFile(recordPath, JSON.stringify({ ...saved, receiptPath: elsewhere }));
  assert.equal(await runUninstallCommand(["--yes"], uninstallContext(fixture)), 1, fixture.output.join("\n"));
  assert.ok(fixture.output.some((line) => line.startsWith(`The install record names ${elsewhere} as its install receipt`)), fixture.output.join("\n"));
  assert.equal(await exists(elsewhere), true);
}));

void test("CAI-3269: a receipt reached through a bootstrap folder linked into an agent login is not used, and removing it keeps it", async () => bareHome(async (_root, home) => {
  const login = join(home, ".codex");
  await put(join(login, "install-receipt.jsonl"), "\n");
  await mkdir(join(home, ".local", "share"), { recursive: true });
  await linkDirectory(login, join(home, ".local", "share", "cairn"));
  const loaded = await loadReceipt({ HOME: home }, "darwin", undefined);
  assert.equal(loaded.receipt, undefined);
  assert.ok(loaded.problems.some((line) => line.includes("is reached through a link")), loaded.problems.join("\n"));
  const printed: string[] = [];
  const direct = { path: join(home, ".local", "share", "cairn", "install-receipt.jsonl"), receipt: undefined, problems: [], notices: [] };
  assert.equal(await removeReceipt(direct, [login], (line) => printed.push(line)), false);
  assert.equal(await readFile(join(login, "install-receipt.jsonl"), "utf8"), "\n");
}));

async function replayBare(home: string): Promise<boolean> {
  const loaded = await loadReceipt({ HOME: home }, "darwin", undefined);
  const base: ReplayBase = { protectedRoots: [], kept: [], planned: [], roots: [home], deletedKeyIds: [], corpusRemote: undefined, host: false, knownHostsLine: undefined, knownServices: [], bootstrapRoot: undefined, launchers: undefined };
  const context: ReplayContext = { environment: { HOME: home }, platform: "darwin", print: () => undefined, launchd: undefined, docker: ABSENT_DOCKER, git: undefined,
    userPath: undefined, github: undefined, removeAgentClis: false, ask: undefined };
  return applyReplay(await planReplay(loaded, base, context), base, context);
}

const USER_ENVIRONMENT_CASES = [
  { name: "a value equal to any recorded one is removed", live: "C:\\old\\herdr.sock", replayed: true, after: undefined, line: "Removed HERDR_SOCKET_PATH from your user environment variables." },
  { name: "a value Cairn did not record is kept and named", live: "D:\\theirs.sock", replayed: true, after: "D:\\theirs.sock", line: "Kept HERDR_SOCKET_PATH: it holds D:\\theirs.sock, which Cairn did not set." },
  { name: "a value replaced between the plan and the delete is kept and named", live: "C:\\old\\herdr.sock", replaced: "D:\\later.sock", replayed: true, after: "D:\\later.sock", line: "Kept HERDR_SOCKET_PATH: it now holds D:\\later.sock, which Cairn did not set." },
  { name: "a registry that cannot be read keeps the receipt", live: "C:\\old\\herdr.sock", fails: "read", replayed: false, after: "C:\\old\\herdr.sock", line: "Your user environment variable HERDR_SOCKET_PATH could not be checked." },
] as const;

for (const row of USER_ENVIRONMENT_CASES) void test(`CAI-5773: uninstall replays HERDR_SOCKET_PATH: ${row.name}`, async () => bareHome(async (_root, home) => {
  const environment = { LOCALAPPDATA: home };
  const value = (path: string) => ({ kind: "windows-user-env", name: "HERDR_SOCKET_PATH", value: path, ownership: "created" });
  await writeReceipt(home, [value("C:\\old\\herdr.sock"), value("C:\\new\\herdr.sock")], receiptPath(environment, "win32"));
  const registry = fakeUserEnvironment({ HERDR_SOCKET_PATH: row.live }, "fails" in row ? row.fails : undefined);
  // The plan's read sees the recorded value; someone replaces it before the apply step reads again.
  const change: typeof registry.change = async (name, request) => {
    const answer = await registry.change(name, request);
    if ("replaced" in row && request.action === "read") registry.values.set(name, row.replaced);
    return answer;
  };
  const printed: string[] = [];
  const base: ReplayBase = { protectedRoots: [], kept: [], planned: [], roots: [home], deletedKeyIds: [], corpusRemote: undefined, host: false, knownHostsLine: undefined, knownServices: [], bootstrapRoot: undefined, launchers: undefined };
  const context: ReplayContext = { environment, platform: "win32", print: (line) => printed.push(line), launchd: undefined, docker: ABSENT_DOCKER, git: undefined,
    userPath: undefined, userEnvironment: change, github: undefined, removeAgentClis: false, ask: undefined };
  assert.equal(await applyReplay(await planReplay(await loadReceipt(environment, "win32", undefined), base, context), base, context), row.replayed, printed.join("\n"));
  assert.equal(registry.values.get("HERDR_SOCKET_PATH"), row.after);
  assert.ok(printed.includes(row.line), printed.join("\n"));
  assert.equal(registry.calls.includes("delete"), row.after === undefined);
}));

type Owner = "created" | "pre-existing" | "shared" | "unmentioned";
type Node = Readonly<{ owner: Owner; folder: boolean; children: readonly Node[] }>;

const OWNERS: readonly Owner[] = ["created", "pre-existing", "shared", "unmentioned"];

function nodeAt(depth: number): fc.Arbitrary<Node> {
  const leaf = fc.record({ owner: fc.constantFrom(...OWNERS), folder: fc.constant(false), children: fc.constant([]) });
  if (depth === 3) return leaf;
  return fc.oneof(leaf, fc.record({ owner: fc.constantFrom(...OWNERS), folder: fc.constant(true), children: fc.array(nodeAt(depth + 1), { maxLength: 3 }) }));
}

type Laid = { path: string; node: Node; expected: boolean };

/** Writes the tree and its receipt entries; `expected` is the oracle, whether the path is still there after the replay. */
async function layOut(nodes: readonly Node[], parent: string, recorded: Owner | undefined, laid: Laid[], entries: object[]): Promise<boolean> {
  let any = false;
  for (const [index, node] of nodes.entries()) {
    const path = join(parent, `n${String(index)}`);
    if (node.folder) await mkdir(path);
    else await writeFile(path, node.owner === "shared" ? "theirs\ncairn-line\n" : "bytes\n");
    if (node.owner !== "unmentioned") entries.push({ kind: node.folder ? "folder" : "file", path, ownership: node.owner });
    if (node.owner === "shared" && !node.folder) entries.push({ kind: "line", path, text: "cairn-line", ownership: "shared" });
    const owner = node.owner === "unmentioned" ? recorded : node.owner;
    const childKept = await layOut(node.children, path, owner, laid, entries);
    // A created or shared folder goes once nothing it holds stays; what the receipt does not name follows the nearest named folder.
    const own = node.owner === "pre-existing" || (node.owner === "shared" && !node.folder) || (node.owner === "unmentioned" && recorded !== "created");
    const expected = own || childKept;
    laid.push({ path, node, expected });
    any ||= expected;
  }
  return any;
}

void test("CAI-3269: after the replay, nothing the receipt does not name as created is gone, except what it names as created beneath it", async () => {
  await fc.assert(fc.asyncProperty(fc.array(nodeAt(1), { minLength: 1, maxLength: 3 }), async (nodes) => bareHome(async (_root, home) => {
    const top = join(home, "tree");
    await mkdir(top);
    const laid: Laid[] = [];
    const entries: object[] = [];
    await layOut(nodes, top, undefined, laid, entries);
    await writeReceipt(home, entries);
    await replayBare(home);
    for (const { path, node, expected } of laid) {
      assert.equal(await exists(path), expected, `${path} ${node.owner} ${node.folder ? "folder" : "file"}`);
      if (expected && node.owner === "shared" && !node.folder) assert.equal(await readFile(path, "utf8"), "theirs\n", path);
    }
  })), { numRuns: 60 });
});

void test("CAI-3269: a container the receipt names but that no longer carries Cairn's label is named, never removed", async () => bareHome(async (_root, home) => {
  await writeReceipt(home, [{ kind: "docker", object: "container", name: "teamclaude", ownership: "created" }, { kind: "docker", object: "volume", name: "teamclaude-data", ownership: "created" }]);
  const objects = new Set(["volume:teamclaude-data"]);
  const theirs = new Set(["container:teamclaude"]);
  const printed: string[] = [];
  const loaded = await loadReceipt({ HOME: home }, "darwin", undefined);
  const base: ReplayBase = { protectedRoots: [], kept: [], planned: [], roots: [home], deletedKeyIds: [], corpusRemote: undefined, host: false, knownHostsLine: undefined, knownServices: [], bootstrapRoot: undefined, launchers: undefined };
  const context: ReplayContext = { environment: { HOME: home }, platform: "darwin", print: (line) => printed.push(line), launchd: undefined, docker: fakeDocker(objects, theirs),
    git: undefined, userPath: undefined, github: undefined, removeAgentClis: false, ask: undefined };
  assert.equal(await applyReplay(await planReplay(loaded, base, context), base, context), true, printed.join("\n"));
  assert.ok(theirs.has("container:teamclaude"));
  assert.deepEqual([...objects], []);
  assert.ok(printed.includes("Left Docker container teamclaude: it no longer carries Cairn's label, so it is not the one install created."), printed.join("\n"));
}));

void test("CAI-6752: a volume only the receipt names is left without Cairn's label, with the command that removes it", async () => bareHome(async (_root, home) => {
  await writeReceipt(home, [{ kind: "docker", object: "volume", name: "teamclaude-data", ownership: "created" }]);
  const theirs = new Set(["volume:teamclaude-data"]);
  const printed: string[] = [];
  const loaded = await loadReceipt({ HOME: home }, "darwin", undefined);
  const base: ReplayBase = { protectedRoots: [], kept: [], planned: [], roots: [home], deletedKeyIds: [], corpusRemote: undefined, host: false, knownHostsLine: undefined, knownServices: [], bootstrapRoot: undefined, launchers: undefined };
  const context: ReplayContext = { environment: { HOME: home }, platform: "darwin", print: (line) => printed.push(line), launchd: undefined, docker: fakeDocker(theirs, theirs),
    git: undefined, userPath: undefined, github: undefined, removeAgentClis: false, ask: undefined };
  const plan = await planReplay(loaded, base, context);
  assert.deepEqual(plan.named, ["Left Docker volume teamclaude-data: it does not carry Cairn's label. Remove it with: docker volume rm teamclaude-data"]);
  assert.equal(await applyReplay(plan, base, context), true, printed.join("\n"));
  assert.ok(theirs.has("volume:teamclaude-data"));
}));

void test("a receipt replay names the endpoints in its preview and before it removes the Gemini volume", async () => bareHome(async (_root, home) => {
  await writeReceipt(home, [{ kind: "docker", object: "volume", name: "cliproxyapi-data", ownership: "created" }]);
  const printed: string[] = [];
  const plain = fakeDocker(new Set(["volume:cliproxyapi-data"]));
  const earlier = MODEL_GATEWAY_IMAGES.gemini.earlier[0]!.repoDigest;
  const helperImages: string[] = [];
  const geminiDocker: ModelGatewayDockerAdapter = { ...plain,
    run: (args) => args[1] === "ls" ? Promise.resolve({ exitCode: 0, stdout: "cliproxyapi-data" }) : plain.run(args),
    runWithInput: (args, _input, _signal, output) => {
      const entrypoint = args.indexOf("--entrypoint");
      if (entrypoint >= 0) helperImages.push(args[entrypoint + 2]!);
      output?.(`\0${JSON.stringify({ "api-keys": { "openai-compatibility": [{ name: "local" }] } })}`, "stdout");
      return Promise.resolve({ exitCode: 0, stdout: "" });
    } };
  const loaded = await loadReceipt({ HOME: home }, "darwin", undefined);
  const base: ReplayBase = { protectedRoots: [], kept: [], planned: [], roots: [home], deletedKeyIds: [], corpusRemote: undefined, host: false, knownHostsLine: undefined, knownServices: [], bootstrapRoot: undefined, launchers: undefined,
    recordedDocker: [{ kind: "container", name: "cliproxyapi", image: earlier, volume: "cliproxyapi-data", ports: [8317], created: true }] };
  const context: ReplayContext = { environment: { HOME: home }, platform: "darwin", print: (line) => printed.push(line), launchd: undefined, docker: geminiDocker,
    git: undefined, userPath: undefined, github: undefined, removeAgentClis: false, ask: undefined };
  const plan = await planReplay(loaded, base, context);
  const line = "Any Grok account is deleted too. Endpoints and their keys are deleted too: local.";
  assert.ok(previewReplay(plan, false).includes(line), previewReplay(plan, false).join("\n"));
  assert.deepEqual([...new Set(helperImages)], [earlier]);
  helperImages.length = 0;
  const noImagePlan = await planReplay(loaded, { ...base, recordedDocker: [] }, context);
  assert.ok(previewReplay(noImagePlan, false).includes("Any Grok account, endpoints and paid OpenAI keys are deleted too."), previewReplay(noImagePlan, false).join("\n"));
  assert.deepEqual(helperImages, []);
  await applyReplay(plan, base, context);
  assert.deepEqual([...new Set(helperImages)], [earlier]);
  const warned = printed.indexOf(line);
  assert.ok(warned >= 0 && warned < printed.indexOf("Removed Docker volume cliproxyapi-data."), printed.join("\n"));
}));

void test("CAI-6555: a receipt that names a container and a volume that are gone plans nothing and fails nothing", async () => bareHome(async (_root, home) => {
  await writeReceipt(home, [{ kind: "docker", object: "container", name: "cliproxyapi", ownership: "created" }, { kind: "docker", object: "volume", name: "cliproxyapi-data", ownership: "created" }]);
  const printed: string[] = [];
  const loaded = await loadReceipt({ HOME: home }, "darwin", undefined);
  const base: ReplayBase = { protectedRoots: [], kept: [], planned: [], roots: [home], deletedKeyIds: [], corpusRemote: undefined, host: false, knownHostsLine: undefined, knownServices: [], bootstrapRoot: undefined, launchers: undefined };
  const context: ReplayContext = { environment: { HOME: home }, platform: "darwin", print: (line) => printed.push(line), launchd: undefined, docker: fakeDocker(new Set()),
    git: undefined, userPath: undefined, github: undefined, removeAgentClis: false, ask: undefined };
  const plan = await planReplay(loaded, base, context);
  assert.deepEqual(plan.docker, []);
  assert.equal(await applyReplay(plan, base, context), true, printed.join("\n"));
  assert.equal(printed.some((line) => /cliproxyapi/u.test(line) && !line.startsWith("Already")), false, printed.join("\n"));
}));

const CONTAINER_IDS = { cairn: "c0ffee0000000001", theirs: "bad0bad000000002" } as const;

void test("CAI-3269: a container replaced under the same name after the replay checked it is never removed, and uninstall exits 1", async () => bareHome(async (root, home) => {
  await writeReceipt(home, [{ kind: "docker", object: "container", name: "teamclaude", ownership: "created" }, { kind: "docker", object: "volume", name: "teamclaude-data", ownership: "created" }]);
  // The replacement carries the same label and name during confirmation.
  let inspections = 0;
  let current: "cairn" | "theirs" | "gone" = "cairn";
  const removedOwners: string[] = [];
  const answer = (format: string, id: string, label: string) => ({ exitCode: 0, stdout: `${format.includes(".Id") ? `${id} ` : ""}${label}\n` });
  const docker: ModelGatewayDockerAdapter = { hostPath: ABSENT_DOCKER.hostPath, run: (argumentsList) => {
    const [object, verb] = argumentsList;
    const format = argumentsList[argumentsList.indexOf("--format") + 1] ?? "";
    if (object === "container" && verb === "inspect") {
      inspections += 1;
      return Promise.resolve(current === "gone" ? { exitCode: 1, stdout: "", stderr: "Error: No such container: teamclaude" }
        : answer(format, CONTAINER_IDS[current], "1"));
    }
    if (object === "volume" && verb === "inspect") {
      return Promise.resolve(answer(format, "", "1"));
    }
    if (object === "container" && verb === "rm") {
      const target = argumentsList.at(-1);
      const matches = current !== "gone" && (target === "teamclaude" || target === CONTAINER_IDS[current]);
      if (!matches) return Promise.resolve({ exitCode: 1, stdout: "", stderr: `Error: No such container: ${String(target)}` });
      removedOwners.push(current);
      current = "gone";
      return Promise.resolve({ exitCode: 0, stdout: "" });
    }
    if (object === "volume" && verb === "rm") return Promise.resolve({ exitCode: 0, stdout: "" });
    return ABSENT_DOCKER.run(argumentsList);
  } };
  const agents = join(root, "agents");
  await mkdir(agents);
  const output: string[] = [];
  const code = await runUninstallCommand([], { ...bareUninstall(root, home, output), docker,
    ask: () => { current = "theirs"; return Promise.resolve(true); },
    git: { checkEditable: () => Promise.resolve(), read: () => Promise.resolve([]), replace: () => Promise.resolve() } });
  assert.equal(inspections, 1, "apply uses the concrete preview plan");
  assert.deepEqual(removedOwners, [], output.join("\n"));
  assert.equal(current, "theirs");
  assert.equal(code, 1, output.join("\n"));
  assert.ok(!output.includes("Cairn uninstall completed."), output.join("\n"));
}));

function bareUninstall(root: string, home: string, output: string[], { platform = "darwin", ...extra }: Partial<UninstallContext> = {}): UninstallContext {
  const agentsDirectory = join(root, "agents"), windows = platform === "win32";
  return { environment: { HOME: home, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state"), ...(windows ? { LOCALAPPDATA: join(root, "local") } : {}) }, platform, agentsDirectory,
    manager: windows ? absentCorpusSyncServiceManager : fixtureLaunchctl(agentsDirectory).manager, discoverLaunchdLabels: () => Promise.resolve([]),
    discoverWindowsTasks: (namePrefix) => Promise.resolve({ outcome: "no-matching-tasks", namePrefix, message: "none" }),
    print: (line) => output.push(line), docker: ABSENT_DOCKER, userPath: EMPTY_USER_PATH, git: { checkEditable: () => Promise.resolve(), read: () => Promise.resolve([]), replace: () => Promise.resolve() }, ...extra };
}

async function uninstallWithWindowsDocker(wslDiagnostic: string, check: (result: { code: number; output: string[]; record: string; receipt: string; rerun: () => Promise<number> }) => Promise<void>) {
  await bareHome(async (root, home) => {
    const output: string[] = [], context = bareUninstall(root, home, output, { platform: "win32" });
    const { environment, platform } = context;
    const { recordPath: record, cairnState } = resolveHostInstallPaths(environment, "");
    const receipt = receiptPath(environment, platform)!;
    const container = { kind: "container", name: "teamclaude", volume: "teamclaude-data", image: TEAMCLAUDE_IMAGE, ports: [], created: true };
    const modelGateway = { publicCaPath: join(cairnState, "model-gateway", "teamclaude-ca.pem"), resources: [container] };
    await put(record, JSON.stringify({ version: 1, services: {}, pendingRestarts: [], tunnelDigest: null, receiptPath: receipt, modelGateway }));
    await recordReceipt(environment, platform, "setup", { kind: "docker", object: "volume", name: "teamclaude-data" }, "created");
    const docker = createModelGatewayDockerAdapter(platform, (program, argumentsList) => {
      assert.deepEqual(argumentsList, [...program === "docker" ? [] : ["--exec", "docker"], "info", "--format", "{{.ServerVersion}}"]);
      return Promise.resolve({ exitCode: 1, stdout: "", stderr: program === "docker"
        ? String.raw`open \\.\pipe\dockerDesktopLinuxEngine: The system cannot find the file specified.` : wslDiagnostic });
    });
    const code = await runUninstallCommand(["--yes"], { ...context, docker });
    await check({ code, output, record, receipt, rerun: () => { output.length = 0; return runUninstallCommand(["--yes"], { ...context, docker }); } });
  });
}

for (const [name, wslDiagnostic] of [
  ["Docker Desktop is stopped", "Windows Subsystem for Linux has no installed distributions."],
  ["the Docker pipe is missing and WSL denies access", "Access is denied."],
] as const) void test(`Windows uninstall removes nothing when ${name}`, () =>
  uninstallWithWindowsDocker(wslDiagnostic, async ({ code, output, record, receipt, rerun }) => {
    assert.equal(code, 1, output.join("\n"));
    assert.ok(output.includes("Nothing removed. Docker did not answer. Start it, then run: cairn uninstall"), output.join("\n"));
    assert.ok(output.some((line) => line.includes(wslDiagnostic)), output.join("\n"));
    assert.deepEqual(await Promise.all([record, receipt].map(exists)), [true, true]);
    if (wslDiagnostic === "Access is denied.") return;
    // Docker is gone for good: the edit the line above names lets the uninstall through.
    const saved = JSON.parse(await readFile(record, "utf8")) as Record<string, unknown>;
    delete saved.modelGateway;
    await writeFile(record, JSON.stringify(saved));
    assert.equal(await rerun(), 0, output.join("\n"));
    assert.deepEqual(output.filter((line) => line.startsWith("Left Docker ")), ["Left Docker volume teamclaude-data: server unreachable."]);
    assert.deepEqual(await Promise.all([record, receipt].map(exists)), [false, false]);
  }));

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

void test("CLI-only uninstall replays only its own files and PATH edit", { skip: process.platform === "win32" ? "CLI-only install requires macOS" : false }, () => bareHome(async (root, home) => {
  const output: string[] = [], context = bareUninstall(root, home, output, { discoverLaunchdLabels: () => assert.fail("CLI uninstall queried services") });
  const bin = join(home, ".local/bin"), tools = join(home, ".local/share/cairn/tools"), launcher = join(bin, "cairn");
  const connector = join(bin, "cairn-connector"), config = resolveHostInstallPaths(context.environment, "").configPath, profile = join(home, ".zprofile");
  await put(launcher, "cli"); await put(connector, "connector"); await put(config, "{}"); await put(profile, `${PATH_LINE}\nkeep\n`);
  await put(join(tools, "launcher.json"), JSON.stringify({ [launcher]: [sha256("cli")], [connector]: [sha256("connector")] }));
  await writeReceipt(home, [{ kind: "begin", writer: "bootstrap-cli-only" },
    ...[{ kind: "file", path: launcher }, { kind: "folder", path: tools }].map(entry => ({ ...entry, writer: "bootstrap-cli-only", ownership: "created" })),
    { kind: "line", path: profile, text: PATH_LINE, writer: "bootstrap-cli-only", ownership: "shared" },
    { kind: "file", path: connector, ownership: "created" }]);
  assert.equal(await runUninstallCommand(["--yes"], context), 0, output.join("\n"));
  assert.deepEqual(await Promise.all([launcher, tools].map(exists)), [false, false]);
  assert.deepEqual(await Promise.all([connector, config, profile].map(path => readFile(path, "utf8"))), ["connector", "{}", "keep\n"]);
}));

const SETUP_SEQUENCES = [["CLI-only then setup", ["cli", "setup"], true], ["setup then a later CLI-only run", ["bootstrap", "setup", "cli"], true],
  ["a CLI-only receipt with services only in the install record", ["cli"], true], ["CLI-only then a setup run that recorded only a file", ["cli", "setupFile"], false]] as const;
for (const [sequence, runs, withServices] of SETUP_SEQUENCES) void test(`uninstall stops setup's services and removes its file after ${sequence}`, { skip: process.platform === "win32" ? "CLI-only install requires macOS" : false }, () => bareHome(async (root, home) => {
  const output: string[] = [], launchctl = fixtureLaunchctl(join(root, "agents"));
  const context = bareUninstall(root, home, output, { manager: launchctl.manager, discoverLaunchdLabels: (prefix) =>
    Promise.resolve([...launchctl.loaded].filter((label) => typeof prefix === "string" ? label.startsWith(prefix) : prefix.test(label))) });
  const tools = join(home, ".local/share/cairn/tools"), launcher = join(home, ".local/bin/cairn"), setupFile = join(home, "cairn-setup.txt");
  const labels = ["cairn.connector", "cairn.herdr", "cairn.sidecar"], plists = labels.map((label) => join(root, "agents", `${label}.plist`));
  const setupRan = runs.some((run) => run === "setup" || run === "setupFile");
  await put(launcher, "cli"); await put(join(tools, "launcher.json"), JSON.stringify({ [launcher]: [sha256("cli")] }));
  if (setupRan) await put(setupFile, "setup");
  if (withServices) for (const [index, label] of labels.entries()) { await put(plists[index]!, "agent"); launchctl.loaded.add(label); }
  const services = Object.fromEntries(labels.map((label, index) => [label, { target: { kind: "launchd", label }, adopted: false, appliedDigest: null, recorded: [{ path: plists[index], text: "agent" }], pending: null }]));
  if (withServices) await put(resolveHostInstallPaths(context.environment, "").recordPath, JSON.stringify({ version: 1, services, pendingRestarts: [], tunnelDigest: null, receiptPath: receiptPath(context.environment, "darwin") }));
  const marked = (writer: string, run: string, entries: readonly object[]) => [{ kind: "begin", writer, run }, ...entries.map((entry) => ({ writer, run, ownership: "created", ...entry })), { kind: "end", writer, run }];
  const recorded = {
    bootstrap: marked("bootstrap", "bootstrap-run", []),
    cli: marked("bootstrap-cli-only", "cli-run", [{ kind: "file", path: launcher }, { kind: "folder", path: tools }]),
    // Setup's install-host step records the services under its own writer inside setup's run.
    setup: [{ kind: "begin", writer: "setup", run: "setup-run" }, ...marked("install-host", "setup-run", labels.map((label, index) => ({ kind: "launchd", label, plist: plists[index] }))),
      { kind: "file", path: setupFile, writer: "setup", run: "setup-run", ownership: "created" }, { kind: "end", writer: "setup", run: "setup-run" }],
    setupFile: marked("setup", "setup-run", [{ kind: "file", path: setupFile }]),
  };
  await writeReceipt(home, runs.flatMap((run) => recorded[run]));
  assert.equal(await runUninstallCommand(["--yes"], context), 0, output.join("\n"));
  assert.deepEqual([...launchctl.loaded], [], output.join("\n"));
  assert.deepEqual(await Promise.all([...plists, setupFile].map(exists)), [false, false, false, false], output.join("\n"));
}));

void test("behind a link, what is no longer Cairn's is named without a command that deletes it", { skip: process.platform === "win32" ? "CLI-only install requires macOS" : false }, () => bareHome(async (root, home) => {
  const output: string[] = [], context = bareUninstall(root, home, output);
  const theirs = join(home, "dotfiles", "bin"), bin = join(home, ".local", "bin"), tools = join(home, ".local/share/cairn/tools");
  const [launcher, folder] = [join(bin, "cairn"), join(home, "linked", "cairn-setup.txt")];
  await put(join(theirs, "cairn"), "the person's own launcher\n");
  await put(join(theirs, "cairn-setup.txt", "notes.txt"), "mine\n");
  await mkdir(dirname(bin), { recursive: true });
  await linkDirectory(theirs, bin);
  await linkDirectory(theirs, dirname(folder));
  await put(join(tools, "launcher.json"), JSON.stringify({ [launcher]: [sha256("cli")] }));
  await writeReceipt(home, [launcher, folder].map((path) => ({ kind: "file", path, ownership: "created" })));
  assert.equal(await runUninstallCommand(["--yes"], context), 0, output.join("\n"));
  const lines = output.join("\n").split("\n");
  assert.deepEqual(lines.filter((line) => line.includes(launcher) || line.includes(folder)).sort(), [`Kept ${launcher}: it is not the launcher Cairn wrote.`,
    `Left ${folder}: the install receipt names a file, but it is now a folder.`]);
  assert.equal(await readFile(join(theirs, "cairn"), "utf8"), "the person's own launcher\n");
  assert.equal(await readFile(join(theirs, "cairn-setup.txt", "notes.txt"), "utf8"), "mine\n");
}));

for (const [writer, install] of [["bootstrap", "a full install"], ["bootstrap-cli-only", "a CLI-only install"]] as const) for (const [folder, place, checkout] of [["a link to a folder of the person's", "home", false], ["a link into a checkout", "home", true],
  ["a link to a folder outside the home folder", "outside", false], ["a link into a checkout outside the home folder", "outside", true], ["itself a checkout", "itself", true]] as const) {
  void test(`uninstall after ${install} finishes when the launcher folder is ${folder}`, { skip: process.platform === "win32" ? "Simulates macOS paths" : false }, () => bareHome(async (root, home) => {
    const output: string[] = [], context = bareUninstall(root, home, output);
    const bin = join(home, ".local", "bin"), linked = place !== "itself";
    const dotfiles = linked ? join(place === "outside" ? root : home, "dotfiles") : bin, theirs = linked ? join(dotfiles, "bin") : bin, tools = join(home, ".local/share/cairn/tools");
    const names = ["cairn", "cairn.mjs", "cairn-connector"];
    const [edited, ...owned] = names;
    if (checkout) await put(join(dotfiles, ".git", "HEAD"), "mine\n");
    await put(join(theirs, "their-tool"), "mine\n");
    await mkdir(dirname(bin), { recursive: true });
    if (linked) await linkDirectory(theirs, bin);
    for (const name of names) await put(join(theirs, name), name === edited ? "the person's own launcher\n" : "cairn's\n");
    await put(join(tools, "launcher.json"), JSON.stringify(Object.fromEntries(names.map((name) => [join(bin, name), [sha256("cairn's\n")]]))));
    await writeReceipt(home, [{ kind: "begin", writer }, { kind: "folder", path: bin, writer, ownership: "shared" }, { kind: "folder", path: tools, writer, ownership: "created" },
      ...names.map((name) => ({ kind: "file", path: join(bin, name), writer, ownership: "created" })), { kind: "end", writer }]);
    assert.equal(await runUninstallCommand(["--yes"], context), 0, output.join("\n"));
    assert.equal(await exists(dirname(tools)), false, output.join("\n"));
    assert.deepEqual((await readdir(theirs)).filter((name) => name !== ".git").sort(), [...checkout ? names : [edited], "their-tool"].sort(), output.join("\n"));
    assert.equal((await lstat(bin)).isSymbolicLink(), linked);
    assert.equal(await readFile(join(theirs, "cairn"), "utf8"), "the person's own launcher\n");
    const lines = output.join("\n").split("\n").filter((line) => line.includes(`${bin}/`) || line.includes(`${theirs}/`));
    assert.deepEqual(lines.sort(), [`Kept ${join(bin, "cairn")}: it is not the launcher Cairn wrote.`, ...owned.map((name) => checkout
      ? `Kept ${join(theirs, name)}: Git checkout or worktree retained: ${dotfiles}. Remove it with: rm -rf '${join(theirs, name)}'` : `Removed ${join(theirs, name)}.`)].sort());
  }));
}

const commandExtension = fixtureInstallPlatform === "win32" ? ".cmd" : "";
for (const changed of ["neither", `cairn${commandExtension}`, "cairn.mjs", `cairn-connector${commandExtension}`, "no ownership record"]) {
  void test(`CAI-3269: the replay keeps a recorded launcher today's uninstall keeps by its digest, and names it (${changed})`, async () => bareHome(async (root, home) => {
    const output: string[] = [];
    const context = bareUninstall(root, home, output, { platform: fixtureInstallPlatform });
    const bin = fixtureInstallPlatform === "win32" ? join(root, "local", "Cairn", "bin") : join(home, ".local", "bin");
    const receipt = join(fixtureInstallPlatform === "win32" ? dirname(bin) : join(home, ".local", "share", "cairn"), INSTALL_RECEIPT_FILE_NAME);
    const launchers = [`cairn${commandExtension}`, "cairn.mjs", `cairn-connector${commandExtension}`, "cairn-connector.mjs"].map((name) => join(bin, name));
    for (const path of launchers) await put(path, `Cairn's ${path}\n`);
    const digests = Object.fromEntries(launchers.map((path) => [path, [sha256(`Cairn's ${path}\n`)]]));
    if (changed !== "no ownership record") await put(join(dirname(receipt), "tools", "launcher.json"), JSON.stringify(digests));
    if (changed !== "neither" && changed !== "no ownership record") await writeFile(join(bin, changed), "the person's own launcher\n");
    await writeReceipt(home, [{ kind: "folder", path: bin, ownership: fixtureInstallPlatform === "win32" ? "created" : "shared" }, ...launchers.map((path) => ({ kind: "file", path, ownership: "created" }))], receipt);
    const launcherFolder = (await readReceipt(receipt))?.entries.find((entry) => entry.kind === "folder" && entry.path === bin);
    assert.equal(launcherFolder?.ownership, fixtureInstallPlatform === "win32" ? "created" : "shared", "launcher folder ownership");
    assert.equal(await runUninstallCommand(["--yes"], context), 0, output.join("\n"));
    const kept = changed === "no ownership record" ? launchers : launchers.filter((path) => path === join(bin, changed));
    assert.deepEqual(await Promise.all(launchers.map(exists)), launchers.map((path) => kept.includes(path)), output.join("\n"));
    assert.deepEqual(launchers.filter((path) => output.includes(`Kept ${path}: it is not the launcher Cairn wrote.`)), kept, output.join("\n"));
  }));
}

const IMAGE = "cairn-balancer:1";
const IMAGE_ID = `sha256:${"a".repeat(64)}`;

type ImageScenario = Readonly<{ name: string; entry: Readonly<{ id?: string }>; inspect: DockerResult; rm?: DockerResult; code: 0 | 1; removed: boolean; kept: boolean; line?: string }>;
type DockerResult = Readonly<{ exitCode: number; stdout: string; stderr?: string; spawnErrorCode?: string }>;

const present = { exitCode: 0, stdout: `${IMAGE_ID}\n` };
const scenarios: readonly ImageScenario[] = [
  { name: "removed by its ID", entry: { id: IMAGE_ID }, inspect: present, rm: { exitCode: 0, stdout: "" }, code: 0, removed: true, kept: false },
  { name: "the ID is gone, so a tag re-pulled to another image is left alone", entry: { id: IMAGE_ID }, inspect: { exitCode: 1, stdout: "", stderr: `Error: No such image: ${IMAGE_ID}` }, code: 0, removed: false, kept: false },
  { name: "a container uses it", entry: { id: IMAGE_ID }, inspect: present, code: 0, removed: false, kept: false, line: `Kept image ${IMAGE}: in use.`,
    rm: { exitCode: 1, stdout: "", stderr: "Error response from daemon: conflict: unable to delete aaaaaaaaaaaa (cannot be forced) - image is being used by running container 0123abcd" } },
  { name: "another tag names the same image", entry: { id: IMAGE_ID }, inspect: present, code: 0, removed: false, kept: false, line: `Kept image ${IMAGE}: another tag uses it.`,
    rm: { exitCode: 1, stdout: "", stderr: "Error response from daemon: conflict: unable to delete aaaaaaaaaaaa (must be forced) - image is referenced in multiple repositories" } },
  { name: "Docker stopped answering at rm", entry: { id: IMAGE_ID }, inspect: present, rm: { exitCode: 1, stdout: "", stderr: "Cannot connect to the Docker daemon. Is the docker daemon running?" }, code: 1, removed: false, kept: true },
  { name: "docker could not start at rm", entry: { id: IMAGE_ID }, inspect: present, rm: { exitCode: 1, stdout: "", spawnErrorCode: "ENOENT" }, code: 1, removed: false, kept: true },
  { name: "the inspect output is not an ID", entry: { id: IMAGE_ID }, inspect: { exitCode: 0, stdout: "[]\n" }, code: 1, removed: false, kept: true },
  { name: "a receipt entry with no ID", entry: {}, inspect: present, code: 0, removed: false, kept: false,
    line: `Kept image ${IMAGE}: the install receipt has no ID for it; remove it with: docker image rm ${IMAGE}` },
];

for (const scenario of scenarios) {
  void test(`CAI-3286 case 16: a recorded image goes only by its ID, and only Docker's in-use refusal counts as handled (${scenario.name})`, async () => bareHome(async (root, home) => {
    await mkdir(join(root, "agents"));
    await writeReceipt(home, [{ kind: "docker", object: "image", name: IMAGE, ...scenario.entry, ownership: "created" }]);
    const removals: string[] = [];
    const docker: ModelGatewayDockerAdapter = { hostPath: ABSENT_DOCKER.hostPath, run: (argumentsList) => {
      if (argumentsList[0] === "image" && argumentsList[1] === "inspect" && argumentsList.includes("{{.Id}}") && argumentsList.at(-1) === IMAGE_ID) return Promise.resolve(scenario.inspect);
      if (argumentsList[0] === "image" && argumentsList[1] === "rm") { removals.push(argumentsList.at(-1)!); return Promise.resolve(scenario.rm ?? { exitCode: 1, stdout: "", stderr: "unexpected rm" }); }
      return ABSENT_DOCKER.run(argumentsList);
    } };
    const output: string[] = [];
    assert.equal(await runUninstallCommand(["--yes"], bareUninstall(root, home, output, { docker })), scenario.code, output.join("\n"));
    assert.deepEqual(removals, scenario.rm === undefined ? [] : [IMAGE_ID], "an image is only ever removed by its recorded ID");
    assert.equal(output.includes(`Removed Docker image ${IMAGE}.`), scenario.removed, output.join("\n"));
    if (scenario.line !== undefined) assert.ok(output.includes(scenario.line), output.join("\n"));
    assert.equal(await exists(join(home, ".local", "share", "cairn", "install-receipt.jsonl")), scenario.kept, output.join("\n"));
  }));
}

void test("CAI-3713: reinstall undo restores the profile and keeps preexisting PATH lines", async () => bareHome(async (root, home) => {
  const environment = { HOME: home, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const agent = posix.join(home, ".local", "bin");
  const standalone = `export PATH='${agent}':"$PATH"`;
  const combined = `export PATH='${agent}':'${home}/.local/share/cairn/tools/node':'/opt/homebrew/bin':"$PATH"`;
  const profile = join(home, ".zprofile");
  const user = `export PATH='/opt/homebrew/bin':"$PATH"`;
  const before = `# theirs\n${standalone}\n${user}\n`;
  await put(profile, `${before}${combined}\n`);
  for (const text of [standalone, combined]) await recordReceipt(environment, "darwin", "setup", { kind: "line", path: profile, text }, "shared");
  await recordReceipt(environment, "darwin", "bootstrap", { kind: "line", path: profile, text: combined }, "shared");
  const context: ReplayContext = { environment, platform: "darwin", print: () => undefined, launchd: undefined, docker: ABSENT_DOCKER, git: undefined,
    userPath: undefined, github: undefined, removeAgentClis: true, ask: undefined };
  const loaded = await loadReceipt(environment, "darwin", undefined);
  const base: ReplayBase = { protectedRoots: [], kept: [], planned: [], roots: [home], deletedKeyIds: [], corpusRemote: undefined, host: false, knownHostsLine: undefined, knownServices: [], bootstrapRoot: join(home, ".local", "share", "cairn"), launchers: undefined };
  const plan = await planReplay(loaded, base, context);
  await applyReplay(plan, base, context);
  assert.equal(await readFile(profile, "utf8"), before);
}));
