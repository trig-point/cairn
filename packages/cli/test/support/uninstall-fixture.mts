import { NO_LAUNCHD_JOBS } from "./fake-launchd.mts";
import { ABSENT_DOCKER } from "./fake-docker.mts";
import { darwinPrivateTempDirectory, unregisterDarwinFixtureDirectory } from "../../../../test-support/darwin-file-fixtures.mts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { recordReceipt } from "@cairn/contract/install-receipt";
import { BACKUP_GITHUB_SSH_HOST, configSchema, resolveCorpusSyncPaths, resolveHerdrSigningRollbackRecord, resolveHerdrSigningStateDirectory } from "@cairn/contract/config";
import type { ToolRunner } from "../../src/herdr-signing/mac-tools.ts";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { EMPTY_USER_PATH, runInstall, runUninstallCommand, type InstallContext } from "./isolated-install-commands.mts";
import type { InstallRecord } from "../../src/install-shared-types.ts";
import { prepareHostFixture, treeBytes } from "../host-install-fixture.mts";
import { absentCorpusSyncServiceManager } from "./corpus-sync-service-manager.mts";
import { parseWindowsTaskName, serviceName, type HostCleanup, type ServiceDefinition, type ServiceInspection, type ServiceManager, type ServiceTarget } from "@cairn/host-service";
import { type UninstallContext } from "../../src/uninstall-plan.ts";
import { keyMaterial, type GithubCall } from "../../src/uninstall-legacy-corpus.ts";
import type { ModelGatewayDockerAdapter } from "../../src/model-gateway-runtime.ts";
import { type GitGlobalConfig } from "../../src/uninstall-bootstrap.ts";
import { publishHostMaterials, runKeyTool } from "../../src/host-install-materials.ts";
import { ALLOWED_TO_REMAIN, AUDIT_WRITES, FOLDER_FIELDS, KNOWN_LEFTOVERS, LAUNCHER_WRITES, PLATFORM_WRITES, RESOLVED_PATHS, SHARED_WRITES, resolvedPaths } from "./install-footprint.mts";
import { codexLoginPaths } from "../../src/codex-lb-logins.ts";
import { CODEX_LB_IMAGE, TEAMCLAUDE_IMAGE } from "../../src/model-gateway-install.ts";

export const domain = ["example", "test"].join(".");

export const request = { role: "host" as const, nodeId: "uninstall-host", overwrite: false, browserOrigin: `https://browser.${domain}`, uplinkHostname: `uplink.${domain}`, corpusRepository: `git@${BACKUP_GITHUB_SSH_HOST}:tester/corpus.git`, reviewResearchHost: "research-node" };

export type Fixture = Awaited<ReturnType<typeof prepareHostFixture>> & { root: string; paths: ReturnType<typeof resolveHostInstallPaths> };

/** Points the test process itself at made-up folders, so nothing under test can reach the real ones. */
function ownProcessEnvironment(root: string): () => void {
  const home = join(root, "home");
  const own = { HOME: home, USERPROFILE: home, APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local"),
    XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state"), XDG_DATA_HOME: join(root, "data"),
    GH_CONFIG_DIR: join(root, "gh"), CLAUDE_CONFIG_DIR: join(home, ".claude"), CODEX_HOME: join(home, ".codex") };
  const before = Object.keys(own).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, own);
  return () => { for (const [name, value] of before) if (value === undefined) delete process.env[name]; else process.env[name] = value; };
}

export async function sandbox(body: (fixture: Fixture) => Promise<void>, parent = tmpdir()) {
  const root = await darwinPrivateTempDirectory(join(await realpath(parent), "cairn-uninstall-"));
  const restore = ownProcessEnvironment(root);
  try {
    const repositoryRoot = join(root, "release");
    await mkdir(repositoryRoot);
    await writeFile(join(repositoryRoot, ".nvmrc"), "22.23.4\n");
    const context: InstallContext = { docker: ABSENT_DOCKER, platform: "darwin", repositoryRoot, runningNodeVersion: "v22.23.4", environment: { HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") } };
    const fixture = await prepareHostFixture(context);
    const installed = await runInstall(request, fixture.context);
    assert.equal(installed.status, "written", installed.status === "refused" ? installed.reason : "");
    const paths = resolveHostInstallPaths(context.environment, request.nodeId);
    const publisher = JSON.parse(await readFile(paths.publisherConfigPath, "utf8")) as Record<string, unknown>;
    await writeFile(paths.publisherConfigPath, JSON.stringify({ ...publisher, remoteUrl: request.corpusRepository }));
    await publishHostMaterials(paths, request.nodeId, { credentialText: await readFile(paths.credentialPath, "utf8"), publicKey: undefined, keyAction: "generate" }, runKeyTool);
    fixture.output.length = 0;
    await body({ ...fixture, root, paths: resolveHostInstallPaths(context.environment, request.nodeId) });
  } finally { restore(); await rm(root, { recursive: true, force: true }); unregisterDarwinFixtureDirectory(root); }
}

export async function scratchHome(body: (scratch: Readonly<{ root: string; home: string; environment: NodeJS.ProcessEnv }>) => Promise<void>) {
  const root = await darwinPrivateTempDirectory(join(await realpath(tmpdir()), "cairn-uninstall-"));
  const restore = ownProcessEnvironment(root);
  try {
    const home = join(root, "home");
    await mkdir(home);
    await body({ root, home, environment: { HOME: home, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") } });
  } finally { restore(); await rm(root, { recursive: true, force: true }); unregisterDarwinFixtureDirectory(root); }
}

export function uninstallContext(fixture: Fixture): UninstallContext {
  return { environment: fixture.context.environment, platform: "darwin", manager: fixture.launchctl.manager,
    discoverLaunchdLabels: launchdDiscovery(fixture), agentsDirectory: fixture.agents, print: (line) => fixture.output.push(line), docker: idleDocker(), git: fakeGit().git, userPath: EMPTY_USER_PATH };
}

export function fakeGit(initial: Record<string, string[]> = {}) {
  const values = new Map(Object.entries(initial));
  const git: GitGlobalConfig = { checkEditable: () => Promise.resolve(), read: (key) => Promise.resolve([...values.get(key) ?? []]),
    replace: (key, next) => { if (next.length === 0) values.delete(key); else values.set(key, [...next]); return Promise.resolve(); } };
  return { values, git };
}

export async function uninstall(fixture: Fixture, extra: Partial<UninstallContext> = {}) {
  return runUninstallCommand(["--yes"], { ...uninstallContext(fixture), ...extra });
}

export function launchdDiscovery(fixture: Fixture) {
  return (prefix: string | RegExp) => Promise.resolve([...fixture.launchctl.loaded].filter((label) => typeof prefix === "string" ? label.startsWith(prefix) : prefix.test(label)));
}

export async function put(path: string, bytes: string) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, bytes, { mode: 0o600 });
}

export async function windowsServices(fixture: Fixture) {
  const record = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
  const tasks = new Map<string, readonly ServiceDefinition[]>();
  const running = new Set<string>();
  const disabled = new Set<string>();
  const inspected: ServiceTarget[] = [];
  const disabledDefinitions = (definitions: readonly ServiceDefinition[]) => definitions.map((definition) => ({ ...definition, text: definition.text.replace("Task/Settings/Enabled=dHJ1ZQ==", "Task/Settings/Enabled=ZmFsc2U=") }));
  const control: { failedRemoval?: string; failedStop?: string; beforeRemove?: () => void; hostCleanup?: HostCleanup } = {};
  const manager: ServiceManager & { stop(target: ServiceTarget, expected: readonly ServiceDefinition[]): Promise<{ outcome: "stopped"; name: string }>;
    remove(target: ServiceTarget, expected?: readonly ServiceDefinition[]): ReturnType<ServiceManager["remove"]> } = {
    ...absentCorpusSyncServiceManager,
    stop: (target, expected) => {
      const name = serviceName(target); assert.deepEqual(tasks.get(name), expected);
      disabled.add(name);
      tasks.set(name, disabledDefinitions(expected));
      if (control.failedStop === name) throw new Error("job remains active");
      running.delete(name);
      return Promise.resolve({ outcome: "stopped", name });
    },
    inspect: (target): Promise<ServiceInspection> => {
      inspected.push(target);
      assert.equal(target.kind, "windows-task", "Windows must not inspect launchd");
      const name = serviceName(target);
      const definitions = tasks.get(name);
      return Promise.resolve(definitions === undefined ? { status: "absent", name }
        : { status: "present", name, definitions, loaded: !disabled.has(name), running: running.has(name) });
    },
    remove: async (target, expected?: readonly ServiceDefinition[]) => {
      const name = serviceName(target);
      control.beforeRemove?.();
      const definitions = tasks.get(name);
      assert.ok(definitions, "only present tasks can be removed");
      if (expected !== undefined && JSON.stringify(disabledDefinitions(expected)) !== JSON.stringify(disabledDefinitions(definitions))) return { outcome: "failed", name, step: "ownership", message: "definition ownership unverified" };
      disabled.add(name);
      tasks.set(name, disabledDefinitions(definitions));
      if (control.failedRemoval === name) return { outcome: "failed", name, step: "stop", message: `${name} is left disabled; job remains active` };
      running.delete(name);
      await rm(definitions[1]!.path);
      tasks.delete(name);
      return { outcome: "removed", name, definitionPath: definitions[1]!.path, ...(control.hostCleanup === undefined ? {} : { hostCleanup: control.hostCleanup }) };
    },
  };
  async function add(name: string, sync = false, launcherDirectory?: string) {
    const parsed = parseWindowsTaskName(name);
    if (typeof parsed !== "string") throw new Error(parsed.message);
    const target = { kind: "windows-task" as const, taskName: name };
    const directory = launcherDirectory ?? (sync ? join(resolveCorpusSyncPaths(fixture.context.environment).stateDirectory, "services") : join(fixture.paths.cairnState, "launchers"));
    const definitions = [{ path: `windows-task:\\${parsed}`, text: `Task/Actions/Exec/Command=${Buffer.from(name).toString("base64")}\nTask/Settings/Enabled=dHJ1ZQ==` },
      { path: join(directory, `${parsed}.ps1`), text: `run ${name}\n` }];
    await put(definitions[1]!.path, definitions[1]!.text);
    tasks.set(name, definitions);
    running.add(name);
    const saved = { target, recorded: definitions, pending: null, adopted: false, appliedDigest: null };
    if (sync) record.corpusSyncService = saved;
    else record.services[name] = saved;
    return target;
  }
  record.services = {};
  // The sandbox installed as macOS, and a macOS receipt means nothing to a Windows uninstall: the record becomes one from before receipts.
  if (record.receiptPath !== undefined) await rm(record.receiptPath);
  delete record.receiptPath;
  for (const suffix of ["herdr", "connector", "sidecar"]) await add(`cairn.${suffix}`);
  const config = JSON.parse(await readFile(fixture.paths.configPath, "utf8")) as { connector: { supervisor: ServiceTarget } };
  config.connector.supervisor = { kind: "windows-task", taskName: "cairn.connector" };
  await writeFile(fixture.paths.configPath, JSON.stringify(config));
  async function save() { await writeFile(fixture.paths.recordPath, JSON.stringify(record)); }
  await save();
  const context = { environment: fixture.context.environment, platform: "win32" as const, manager, discoverLaunchdLabels: NO_LAUNCHD_JOBS,
    discoverWindowsTasks: (namePrefix: string) => {
      const matching = [...tasks.keys()].filter((name) => name.toLowerCase().startsWith(namePrefix));
      return Promise.resolve(matching.length === 0
        ? { outcome: "no-matching-tasks" as const, namePrefix, message: "no matching tasks" }
        : { outcome: "passed" as const, namePrefix, tasks: matching.map(taskReading) });
    },
    print: (line: string) => fixture.output.push(line), docker: idleDocker(), git: fakeGit().git, userPath: EMPTY_USER_PATH };
  return { tasks, running, disabled, inspected, control, record, add, save, context };
}

export function taskReading(name: string) {
  return { name, taskPath: "\\", state: "Running", timeLimit: "PT0S", restartCount: 3,
    restartInterval: "PT1M", runLevel: "Highest", triggerLimits: [], actions: ["node.exe"] };
}

export async function herdrSockets(configPath: string): Promise<readonly [string, string]> {
  const config = configSchema.parse(JSON.parse(await readFile(configPath, "utf8")));
  const path = (url: string | undefined) => decodeURIComponent(new URL(url!).pathname);
  return [path(config.daemon.stateFeedUrl), path(config.connector?.daemon.clientSocketUrl)];
}

export function rootedPath(fixture: Fixture, local: string, entry: string): string {
  const roots = new Map([["S", fixture.paths.cairnState], ["C", dirname(fixture.paths.configPath)], ["H", fixture.paths.home], ["L", local], ["X", fixture.paths.herdr]]);
  return join(roots.get(entry[0]!)!, entry.slice(2));
}

export async function remainingFiles(fixture: Fixture, local: string): Promise<string[]> {
  const bytes = await treeBytes(fixture.root);
  const spellings = ["X", "S", "C", "L", "H"].map((root) => [root, rootedPath(fixture, local, `${root}/`).slice(fixture.root.length).split(sep).join("/")] as const);
  return Object.keys(bytes).map((path) => path.split(sep).join("/")).filter((path) => !path.startsWith("/release/")).map((path) => {
    const match = spellings.find(([, prefix]) => path.startsWith(prefix));
    return match === undefined ? path : `${match[0]}${path.slice(match[1].length)}`;
  }).sort();
}

export function knownLeftovers(platform: "darwin" | "win32"): Set<string> {
  return new Set([...AUDIT_WRITES.shared, ...AUDIT_WRITES[platform]].filter((entry) => Object.hasOwn(KNOWN_LEFTOVERS, entry)));
}

export async function plantInventory(fixture: Fixture, platform: "darwin" | "win32", local: string, resolved = false): Promise<Map<string, string>> {
  const survivors = new Map<string, string>();
  for (const entry of [...SHARED_WRITES, ...PLATFORM_WRITES[platform], ...AUDIT_WRITES.shared, ...AUDIT_WRITES[platform]]) {
    if (platform === "darwin" && entry === "S/setup-lock.db") continue;
    await put(rootedPath(fixture, local, entry), `${entry} bytes\n`);
  }
  const log = rootedPath(fixture, local, platform === "darwin" ? "H/.local/share/cairn/logs/bootstrap-fixture.log" : "L/Cairn/logs/bootstrap-fixture.log");
  await recordReceipt({ ...fixture.context.environment, LOCALAPPDATA: local }, platform, "bootstrap", { kind: "folder", path: dirname(log) }, "created");
  await recordReceipt({ ...fixture.context.environment, LOCALAPPDATA: local }, platform, "bootstrap", { kind: "file", path: log }, "created");
  for (const [field, path] of resolved ? resolvedPaths(fixture.context.environment, request.nodeId) : []) {
    const disposition = RESOLVED_PATHS[field];
    if (disposition?.kind !== "removed" || FOLDER_FIELDS.has(field) || (disposition.only !== undefined && disposition.only !== platform)) continue;
    if (await entryAt(path) === undefined) await put(path, `${field} bytes\n`);
  }
  for (const entry of ALLOWED_TO_REMAIN) {
    const bytes = entry.endsWith("/.git") ? "gitdir: ../checkout/.git/worktrees/scratch\n" : `${entry} bytes\n`;
    await put(rootedPath(fixture, local, entry), bytes);
    survivors.set(rootedPath(fixture, local, entry), bytes);
  }
  const owned = Object.create(null) as Record<string, string[]>;
  for (const entry of LAUNCHER_WRITES[platform].launchers) {
    await put(rootedPath(fixture, local, entry), `${entry} bytes\n`);
    owned[rootedPath(fixture, local, entry)] = [createHash("sha256").update(`${entry} bytes\n`).digest("hex")];
  }
  await put(rootedPath(fixture, local, LAUNCHER_WRITES[platform].record), JSON.stringify(owned));
  return survivors;
}

export async function entryAt(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return undefined; throw error; });
}

export async function assertSurvivors(survivors: ReadonlyMap<string, string>): Promise<void> {
  for (const [path, bytes] of survivors) assert.equal(await readFile(path, "utf8"), bytes, path);
}

export type DeployKeyRecord = { id: number; title: string; key: string; read_only: boolean };

export function fakeGithub(keys: DeployKeyRecord[], fault?: "signed-out" | "read-back" | "delete") {
  const calls: string[][] = [];
  let listings = 0;
  const call: GithubCall = (argumentsList) => {
    calls.push([...argumentsList]);
    if (fault === "signed-out") return Promise.resolve({ exitCode: 1, stdout: "" });
    const deleted = argumentsList.includes("DELETE") ? /\/keys\/(\d+)$/u.exec(argumentsList.find((argument) => argument.includes("/keys/")) ?? "")?.[1] : undefined;
    if (deleted !== undefined) {
      if (fault === "delete") return Promise.resolve({ exitCode: 1, stdout: "" });
      keys.splice(0, keys.length, ...keys.filter((key) => key.id !== Number(deleted)));
      return Promise.resolve({ exitCode: 0, stdout: "" });
    }
    listings += 1;
    return Promise.resolve(fault === "read-back" && listings > 1 ? { exitCode: 1, stdout: "" } : { exitCode: 0, stdout: JSON.stringify([keys]) });
  };
  return { client: call, calls, keys };
}

export async function plantCreated(cairnState: string, keys: readonly DeployKeyRecord[], nodeId = request.nodeId, role = "host", repository = "tester/corpus") {
  const created = keys.map(({ id, title, key }) => ({ repository, id, title, key: keyMaterial(key), nodeId, role, createdAt: "2026-10-24T09:00:00.000Z" }));
  await put(join(cairnState, "deploy-keys.json"), JSON.stringify(created));
}

export function ed25519PublicKey(fill: number, comment: string): string {
  const blob = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from("ssh-ed25519"), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, fill)]);
  return `ssh-ed25519 ${blob.toString("base64")} ${comment}`;
}

export const fakeContainerId = (name: string) => createHash("sha256").update(name).digest("hex");

export function fakeDocker(containers: Map<string, string>, volumes: Set<string>, images: Set<string>, available = true, installed?: ModelGatewayDockerAdapter["installed"]): ModelGatewayDockerAdapter {
  const reply = (exitCode: number, stdout = "") => Promise.resolve({ exitCode, stdout });
  // A name filter argument is `name=^<name>$`.
  const filtered = (name: string) => name.slice("name=^".length, -1);
  // Each balancer mounts its own volume, as install creates it.
  const mounted = (name: string) => name.startsWith("teamclaude") ? "teamclaude-data" : "codex-lb-data";
  const users = (filter: string) => [...containers].filter(([name, image]) => filter.startsWith("name=") ? name === filtered(filter)
    : filter.startsWith("volume=") ? mounted(name) === filter.slice("volume=".length) : image === filter.slice("ancestor=".length));
  const commands = new Map<string, (name: string) => ReturnType<typeof reply>>([
    ["info --format", () => available ? reply(0, "27.0.0\n") : reply(1)],
    ["container inspect", (name) => containers.has(name) ? reply(0, `${fakeContainerId(name)} ${containers.get(name)!} ${mounted(name)}\n`) : reply(1)],
    ["container ls", (filter) => reply(0, users(filter).map(() => "id\n").join(""))],
    ["image ls", (repository) => reply(0, [...images].filter((image) => image.startsWith(`${repository}:`)).map((image) => `${image}\n`).join(""))],
    ["container rm", (id) => reply(containers.delete([...containers.keys()].find((name) => fakeContainerId(name) === id) ?? id) ? 0 : 1)],
    // Every volume here carries Cairn's label; a test that needs another answer wraps this adapter.
    ["volume inspect", (name) => volumes.has(name) ? reply(0, "1\n") : reply(1)],
    ["volume rm", (name) => reply(volumes.delete(name) ? 0 : 1)],
    ["volume ls", (name) => reply(0, volumes.has(filtered(name)) ? `${filtered(name)}\n` : "")],
    ["image rm", (name) => reply(images.delete(name) ? 0 : 1)],
  ]);
  return { ...(installed === undefined ? {} : { installed }), hostPath: (path) => Promise.resolve(path), run: (argumentsList) => {
    const handler = commands.get(argumentsList.slice(0, 2).join(" "));
    if (handler === undefined) throw new Error(`unexpected docker ${argumentsList.join(" ")}`);
    return handler(argumentsList.at(-1)!);
  } };
}

export function idleDocker() { return fakeDocker(new Map(), new Set(), new Set()); }

export const MOVED_HOST = "ssh://someone@docker-machine";

export async function gatewayHost(fixture: Fixture) {
  const record = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
  const publicCaPath = join(fixture.paths.cairnState, "model-gateway", "teamclaude-ca.pem");
  await put(publicCaPath, "public CA\n");
  record.modelGateway = {
    resources: [
      { kind: "container", name: "teamclaude", image: TEAMCLAUDE_IMAGE, volume: "teamclaude-data", ports: [3456], created: true },
      { kind: "container", name: "teamclaude-login", image: TEAMCLAUDE_IMAGE, volume: "teamclaude-data", ports: [], created: true },
      { kind: "volume", name: "teamclaude-data", created: true },
      { kind: "container", name: "codex-lb", image: CODEX_LB_IMAGE, volume: "codex-lb-data", ports: [2455, 1455], created: true },
      { kind: "volume", name: "codex-lb-data", created: true },
    ],
    publicCaPath,
  };
  await writeFile(fixture.paths.recordPath, JSON.stringify(record));
  const containers = new Map([["teamclaude", TEAMCLAUDE_IMAGE], ["teamclaude-login", TEAMCLAUDE_IMAGE], ["codex-lb", CODEX_LB_IMAGE]]);
  return { publicCaPath, containers, volumes: new Set(["teamclaude-data", "codex-lb-data"]), images: new Set([TEAMCLAUDE_IMAGE, CODEX_LB_IMAGE]) };
}

/** The fake Docker, answering the inspect that keeping asks for. */
export const IMAGE_ID = `sha256:${"a".repeat(64)}`;
export function keepingDocker(gateway: Awaited<ReturnType<typeof gatewayHost>>, restart = "always", stopped: readonly string[] = []): ModelGatewayDockerAdapter {
  const inner = fakeDocker(gateway.containers, gateway.volumes, gateway.images);
  return { ...inner, run: (argumentsList) => {
    const name = argumentsList.at(-1)!;
    if (argumentsList[0] === "context") return Promise.resolve({ exitCode: 0, stdout: "made-up\n" });
    if (argumentsList[0] === "image" && argumentsList[1] === "inspect") return Promise.resolve(gateway.images.has(name) ? { exitCode: 0, stdout: `${IMAGE_ID}\n` } : { exitCode: 1, stdout: "" });
    if (argumentsList[1] !== "inspect" || !argumentsList[3]!.includes("RestartPolicy")) return inner.run(argumentsList);
    const image = gateway.containers.get(name);
    return Promise.resolve(image === undefined ? { exitCode: 1, stdout: "" } : { exitCode: 0, stdout: `${fakeContainerId(name)} sha256:${name} ${image} ${String(!stopped.includes(name))} ${restart}\n` });
  } };
}

export const keptFolder = (fixture: Fixture) => join(fixture.paths.home, ".kept-model-gateways");

export async function changeRecord(fixture: Fixture, change: (record: InstallRecord) => void) {
  const record = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
  change(record);
  await writeFile(fixture.paths.recordPath, JSON.stringify(record));
}

export async function keptHost(fixture: Fixture) {
  const gateway = await gatewayHost(fixture), logins = codexLoginPaths(fixture.paths.cairnState);
  const keys = join(fixture.paths.cairnState, "connector", "gateway-keys", "keys.json");
  for (const path of [...Object.values(logins), keys]) await put(path, `synthetic ${path.slice(-9)}\n`);
  return { ...gateway, docker: keepingDocker(gateway), keys, logins };
}

export const SIGNING_HASH = "A1".repeat(20);

export const LOGIN_KEYCHAIN = "/fixture/Library/Keychains/login.keychain-db";

export function fakeSigningTools(options: Readonly<{ identity?: string; locked?: boolean; signed?: readonly string[]; plutilFails?: boolean }> = {}) {
  const calls: string[] = [];
  const done = (stdout: string, stderr = "", code = 0) => Promise.resolve({ code, stdout, stderr });
  const run: ToolRunner = (request) => {
    const [command, ...rest] = request.arguments;
    calls.push(`${basename(request.program)} ${request.arguments.join(" ")}`);
    if (request.program === "/usr/bin/security" && command === "login-keychain") return done(`    "${LOGIN_KEYCHAIN}"\n`);
    if (request.program === "/usr/bin/security" && command === "find-identity" && rest.join(" ") === `-p codesigning ${LOGIN_KEYCHAIN}`) {
      if (options.locked === true) return done("", "security: SecKeychainSearchCopyNext: User interaction is not allowed.\n", 51);
      const rows = options.identity === undefined ? "  0 identities found" : `  1) ${SIGNING_HASH} "${options.identity}" (CSSMERR_TP_NOT_TRUSTED)\n  1 identities found`;
      return done(`Matching identities\n${rows}\n\nValid identities only\n  0 valid identities found\n`);
    }
    if (request.program === "/usr/bin/plutil" && request.arguments.join(" ") === "-convert json -o - -") {
      return options.plutilFails === true ? done("", "<stdin>: Property List error: Unexpected character\n", 1) : done(JSON.stringify(decodeCompactPlist(String(request.input))));
    }
    if (request.program === "/usr/bin/codesign" && command === "-dvv" && rest.length === 1) {
      const path = rest[0]!;
      return options.signed?.includes(path) === true ? done("", `Executable=${path}\nAuthority=herdr local code signing\nTeamIdentifier=not set\n`)
        : done("", `${path}: code object is not signed at all\n`, 1);
    }
    throw new Error(`unexpected tool call: ${request.program} ${request.arguments.join(" ")}`);
  };
  return { calls, run };
}

export async function plantRollbackRecord(fixture: Fixture, copy: string) {
  const status = await lstat(copy);
  const digest = createHash("sha256").update(await readFile(copy)).digest("hex");
  const target = copy.slice(0, -".pre-sign".length);
  await put(resolveHerdrSigningRollbackRecord(resolveHerdrSigningStateDirectory(fixture.paths.home), target),
    JSON.stringify({ path: copy, dev: status.dev, ino: status.ino, size: status.size, mtimeMs: status.mtimeMs, mode: status.mode, digest }));
}

export function decodeCompactPlist(text: string): unknown {
  const tokens = [...text.replace(/^[\s\S]*?<plist[^>]*>/u, "").matchAll(/<(\/?)(dict|array|key|string|integer|true|false)(\/?)>(?:([^<]*)<\/\2>)?/gu)];
  let index = 0;
  const value = (): unknown => {
    const [, closing, tag, , body] = tokens[index++]!;
    if (closing === "/") throw new Error("unexpected close");
    if (tag === "string") return body ?? "";
    if (tag === "integer") return Number(body);
    if (tag === "true" || tag === "false") return tag === "true";
    const container: unknown[] | Record<string, unknown> = tag === "array" ? [] : {};
    while (tokens[index]![1] !== "/") {
      if (Array.isArray(container)) container.push(value());
      else { const key = tokens[index++]![4] ?? ""; container[key] = value(); }
    }
    index += 1;
    return container;
  };
  return value();
}
