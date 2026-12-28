import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { buildInstallConfig, resolveHostInstallPaths } from "@cairn/contract/install-config";
import { CLI_ONLY_RECEIPT_WRITER, receiptPath, recordReceipt } from "@cairn/contract/install-receipt";
import { runPathsCommand } from "../src/paths-command.ts";
import { bootstrapPaths } from "../src/uninstall-layout.ts";

const platform = process.platform;
const commandFile = platform === "win32" ? "cairn.cmd" : "cairn";

async function computer(context: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "cairn-paths-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  const environment = { HOME: home, LOCALAPPDATA: join(home, "AppData", "Local") };
  const paths = resolveHostInstallPaths(environment, "");
  const { tools, bin } = bootstrapPaths(environment, platform, home)!;
  return { home, environment, paths, tools, command: join(bin, commandFile) };
}
type Computer = Awaited<ReturnType<typeof computer>>;

async function write(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}

async function bootstrapped({ tools, command }: Computer): Promise<void> {
  const script = join(dirname(command), "cairn.mjs");
  await write(command, "launcher");
  await write(script, "script");
  const digest = (text: string) => [createHash("sha256").update(text).digest("hex")];
  await write(join(tools, "launcher.json"), JSON.stringify({ [script]: digest("script"), [command]: digest("launcher") }));
}

function service(machine: Computer, label: string, confirmed: boolean) {
  const path = join(machine.home, `${label}.plist`);
  return { target: { kind: "launchd", domain: "gui/501", label, plistPath: path }, recorded: confirmed ? [{ path, text: "definition" }] : null, pending: null, adopted: false, appliedDigest: null };
}

async function installed(machine: Computer, role: "host" | "member", services: readonly string[]): Promise<void> {
  const shared = { nodeId: "box", environment: machine.environment };
  const config = role === "host"
    ? buildInstallConfig({ ...shared, role, browserOrigin: "https://127.0.0.1", tunnelName: "cairn" })
    : buildInstallConfig({ ...shared, role, uplinkUrl: "ws://127.0.0.1:8422/uplink" });
  await write(machine.paths.configPath, JSON.stringify(config));
  const record = {
    version: 1, pendingRestarts: [], tunnelDigest: null, services: Object.fromEntries(services.map((label) => [label, service(machine, label, true)])),
    ...role === "member" ? { member: { nodeId: "box", reviewResearchHostNodeId: "host", uplinkUrl: "ws://127.0.0.1:8422/uplink", credentialPath: machine.paths.credentialPath, adopted: false } } : {},
  };
  await write(machine.paths.recordPath, JSON.stringify(record));
}

async function run({ environment }: Computer, as: NodeJS.Platform = platform) {
  const stdout: string[] = [], stderr: string[] = [];
  const code = await runPathsCommand([], { environment, platform: as, print: (line) => stdout.push(line), warn: (line) => stderr.push(line) });
  return { code, stdout, stderr: stderr.join("\n") };
}

async function contents(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return Promise.all(entries.map(async (entry) => {
    const path = join(entry.parentPath, entry.name);
    return entry.isFile() ? `${path}=${await readFile(path, "utf8")}` : path;
  })).then((lines) => lines.sort());
}

for (const role of ["host", "member"] as const) {
  void test(`paths reports an installed ${role} and changes nothing`, async (context) => {
    const machine = await computer(context);
    await installed(machine, role, ["cairn.sidecar", "cairn.connector"]);
    await bootstrapped(machine);
    const before = await contents(machine.home);
    const result = await run(machine);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout.length, 1);
    assert.deepEqual(JSON.parse(result.stdout[0]!), {
      version: 1, role, configFolder: dirname(machine.paths.configPath), configFile: machine.paths.configPath,
      stateFolder: machine.paths.cairnState, toolsFolder: machine.tools, commands: { cairn: machine.command },
      services: ["cairn.connector", "cairn.sidecar"],
    });
    assert.deepEqual(await contents(machine.home), before);
  });
}

void test("paths lists only the services the install record confirms", async (context) => {
  const machine = await computer(context);
  await installed(machine, "host", ["cairn.sidecar"]);
  const record = JSON.parse(await readFile(machine.paths.recordPath, "utf8")) as { services: Record<string, unknown>; corpusSyncService?: unknown };
  record.services["cairn.connector"] = service(machine, "cairn.connector", false);
  record.corpusSyncService = service(machine, "cairn.corpus-sync", true);
  await write(machine.paths.recordPath, JSON.stringify(record));
  const result = await run(machine);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual((JSON.parse(result.stdout[0]!) as { services: string[] }).services, ["cairn.corpus-sync", "cairn.sidecar"]);
});

void test("paths reports a computer with only the command line tool", async (context) => {
  const machine = await computer(context);
  await bootstrapped(machine);
  await recordReceipt(machine.environment, platform, CLI_ONLY_RECEIPT_WRITER, { kind: "file", path: machine.command }, "created");
  const report = async () => {
    const result = await run(machine);
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout[0]!) as unknown;
  };
  const bare = {
    version: 1, role: "cli", configFolder: null, configFile: null, stateFolder: null,
    toolsFolder: machine.tools, commands: { cairn: machine.command }, services: [],
  };
  assert.deepEqual(await report(), bare);
  await write(machine.paths.configPath, "{}");
  await mkdir(machine.paths.cairnState, { recursive: true });
  assert.deepEqual(await report(), {
    ...bare, configFolder: dirname(machine.paths.configPath), configFile: machine.paths.configPath, stateFolder: machine.paths.cairnState,
  });
});

void test("paths says Cairn is not installed and prints no path", async (context) => {
  const machine = await computer(context);
  // A config and a command alone, as a source checkout leaves them, are not an install.
  await installed(machine, "host", []);
  await rm(machine.paths.recordPath);
  await bootstrapped(machine);
  const result = await run(machine);
  assert.deepEqual(result, { code: 3, stdout: [], stderr: "cairn: Cairn is not installed on this computer." });
});

void test("paths reports a file it cannot read as its own error", async (context) => {
  const machine = await computer(context);
  // A folder where the record belongs fails to read on every platform.
  await mkdir(machine.paths.recordPath, { recursive: true });
  const result = await run(machine);
  assert.equal(result.code, 1);
  assert.deepEqual(result.stdout, []);
  assert.match(result.stderr, /cannot read this install: cannot read .*install-record\.json/u);

  await rm(machine.paths.recordPath, { recursive: true });
  await write(join(machine.tools, "launcher.json"), "{");
  const damaged = await run(machine);
  assert.equal(damaged.code, 1);
  assert.match(damaged.stderr, /invalid command record .*launcher\.json/u);
});

void test("paths reports a config it cannot read on a computer with only the command line tool", async (context) => {
  const machine = await computer(context);
  await bootstrapped(machine);
  await recordReceipt(machine.environment, platform, CLI_ONLY_RECEIPT_WRITER, { kind: "file", path: machine.command }, "created");
  await mkdir(machine.paths.configPath, { recursive: true });
  const result = await run(machine);
  assert.equal(result.code, 1);
  assert.deepEqual(result.stdout, []);
  assert.ok(result.stderr.includes(`cannot read ${machine.paths.configPath}`), result.stderr);
});

void test("paths refuses on Windows without LOCALAPPDATA", async (context) => {
  const machine = await computer(context);
  const result = await run({ ...machine, environment: { HOME: machine.home } as Computer["environment"] }, "win32");
  assert.deepEqual(result, { code: 1, stdout: [], stderr: "cairn: cannot read this install: LOCALAPPDATA is not set, so Cairn's tools folder is unknown." });
});

void test("paths does not take a damaged receipt for a missing install", async (context) => {
  const machine = await computer(context);
  await bootstrapped(machine);
  await recordReceipt(machine.environment, platform, CLI_ONLY_RECEIPT_WRITER, { kind: "file", path: machine.command }, "created");
  const receipt = receiptPath(machine.environment, platform)!;
  // A line that is not an entry, then a last line cut short.
  for (const damaged of ["not an entry\n", "{\"at\""]) {
    await write(receipt, damaged);
    const result = await run(machine);
    assert.equal(result.code, 1, result.stderr);
    assert.deepEqual(result.stdout, []);
    assert.ok(result.stderr.includes(`damaged install receipt ${receipt}`), result.stderr);
  }
});
