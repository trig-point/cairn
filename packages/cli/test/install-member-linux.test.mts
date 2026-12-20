import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { AGY_LAUNCHER_PATH_KEY, AGY_PATH_KEY, createSystemdUserServiceManager, readSystemdUserLinger, resolveAgentCliInLoginShell, serviceProgramArguments, systemdCommandWords, type AgentCliResolver, type ToolRun } from "@cairn/host-service";
import { runMemberInstall } from "./support/isolated-install-commands.mts";
import { fixtureCliResolver } from "./host-install-fixture.mts";
import { memberFixture, memberRequest, memberVersionCliFixture, treeBytes } from "./member-install-fixture.mts";
import { writeFixtureLoginShell } from "../../../test-support/agent-cli.mts";
import type { InstallRecord } from "../src/install-shared-types.ts";
import type { MemberInstallContext } from "../src/member-install-types.ts";

type Fixture = Awaited<ReturnType<typeof memberFixture>>;
const USER = "mavis";

/**
 * An in-memory user systemd. Its answers match captures taken on the Windows host's WSL Ubuntu (systemd 259)
 * in host-service/test/fixtures/systemd-user: show-service-running, show-service-absent,
 * enable-service, daemon-reload, verify-accepted, linger-yes and linger-no.
 */
function fakeUserSystemd(unitDirectory: string) {
  const running = new Set<string>();
  const foreign = new Map<string, string>();
  const calls: string[][] = [];
  const control = { linger: "yes" as "yes" | "no", resolveCli: fixtureCliResolver };
  const ok = (stdout = "", stderr = ""): ToolRun => ({ exitCode: 0, stdout, stderr });
  async function show(properties: readonly string[], unit: string): Promise<ToolRun> {
    const fragment = foreign.get(unit) ?? join(unitDirectory, unit);
    const loaded = foreign.has(unit) || running.has(unit);
    const restartSeconds = loaded && !foreign.has(unit)
      ? /^RestartSec=(\d+)$/mu.exec(await readFile(fragment, "utf8"))?.[1] ?? "10"
      : "10";
    const values: Readonly<Record<string, string>> = loaded
      ? { LoadState: "loaded", ActiveState: "active", SubState: "running", FragmentPath: fragment, UnitFileState: "enabled",
        StartLimitIntervalUSec: "0", Restart: "always", RestartUSec: `${restartSeconds}s`, MainPID: "3063764" }
      : { LoadState: "not-found", ActiveState: "inactive", SubState: "dead", FragmentPath: "", UnitFileState: "", MainPID: "0",
        StartLimitIntervalUSec: "0", Restart: "no", RestartUSec: "100ms" };
    return ok(properties.map((property) => `${property}=${values[property] ?? ""}\n`).join(""));
  }
  const runTool = async (executable: string, argumentList: readonly string[]): Promise<ToolRun> => {
    calls.push([executable, ...argumentList]);
    if (executable === "loginctl") return ok(`Linger=${control.linger}\n`);
    if (executable === "systemd-analyze") return ok();
    const [scope, verb] = argumentList;
    assert.equal(scope, "--user", `systemctl without --user: ${argumentList.join(" ")}`);
    const unit = argumentList.at(-1) ?? "";
    if (verb === "show") return await show((argumentList[2] ?? "").replace("--property=", "").split(","), unit);
    if (verb === "daemon-reload") return ok();
    if (verb === "enable") {
      running.add(unit);
      return ok("", `Created symlink '${join(unitDirectory, "default.target.wants", unit)}' -> '${join(unitDirectory, unit)}'.\n`);
    }
    if (verb === "disable" || verb === "stop") {
      running.delete(unit);
      return ok();
    }
    if (verb === "reset-failed") return ok();
    throw new Error(`unexpected systemd call ${executable} ${argumentList.join(" ")}`);
  };
  return { runTool, running, foreign, calls, control };
}

async function linuxSandbox(body: (fixture: Fixture, systemd: ReturnType<typeof fakeUserSystemd>, context: MemberInstallContext, unitDirectory: string) => Promise<void>): Promise<void> {
  const fixture = await memberFixture();
  try {
    const unitDirectory = join(fixture.root, "home", ".config", "systemd", "user");
    const systemd = fakeUserSystemd(unitDirectory);
    const resolveCli: AgentCliResolver = (command) => systemd.control.resolveCli(command);
    const manager = createSystemdUserServiceManager({ platform: "linux", userName: USER, unitDirectory, resolveAgentCli: resolveCli, runTool: systemd.runTool });
    const context: MemberInstallContext = {
      ...fixture.context,
      platform: "linux",
      member: {
        ...fixture.context.member,
        manager,
        resolveCli,
        linux: { userName: USER, readLinger: () => Promise.resolve(systemd.control.linger === "yes") },
      },
    };
    await body(fixture, systemd, context, unitDirectory);
  } finally {
    await fixture.close();
  }
}

const enableCalls = (systemd: ReturnType<typeof fakeUserSystemd>): string[] => systemd.calls.filter((call) => call[2] === "enable").map((call) => call.at(-1) ?? "");
// Reads (show, verify, linger) may run before a refusal; commands that change the manager may not.
const systemdWrites = (systemd: ReturnType<typeof fakeUserSystemd>): string[][] => systemd.calls.filter((call) => call[0] === "systemctl" && call[2] !== "show");

void test("a Linux member registers suffix-free systemd user units, herdr then connector, and names its connector unit as the supervisor", { skip: process.platform === "win32" }, async () => linuxSandbox(async (fixture, systemd, context, unitDirectory) => {
  const outcome = await runMemberInstall(memberRequest, context);

  assert.equal(outcome.status, "refused");
  assert.match(outcome.status === "refused" ? outcome.reason : "", /not admitted/u);
  assert.deepEqual(enableCalls(systemd), ["cairn.herdr.service", "cairn.connector.service"]);
  for (const unit of ["cairn.herdr.service", "cairn.connector.service"]) assert.equal(existsSync(join(unitDirectory, unit)), true, unit);
  const config = JSON.parse(await readFile(fixture.paths.configPath, "utf8")) as import("@cairn/contract/config").CairnConfigInput;
  assert.deepEqual(config.connector?.supervisor, { kind: "systemd-user", unitName: "cairn.connector" });
  const record = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as { services: Record<string, { target: unknown }> };
  assert.deepEqual(Object.keys(record.services).sort(), ["cairn.connector", "cairn.herdr"]);
  assert.deepEqual(record.services["cairn.connector"]?.target, { kind: "systemd-user", unitName: "cairn.connector" });
  assert.deepEqual(record.services["cairn.herdr"]?.target, { kind: "systemd-user", unitName: "cairn.herdr" });
  assert.equal(fixture.output.some((line) => line.startsWith("cairn admit ")), false);
}));

void test("a Linux member upgrade replaces the old Herdr start guard and preserves the Codex shim chain", { skip: process.platform === "win32" }, async () => linuxSandbox(async (fixture, systemd, originalContext, unitDirectory) => {
  const path = join(unitDirectory, "cairn.herdr.service");
  const connectorPath = join(unitDirectory, "cairn.connector.service");
  const checkout = join(fixture.root, "stale checkout");
  const oldBin = join(fixture.root, "old-node", "bin");
  const releaseBin = join(fixture.root, "release-node", "bin");
  const nodeProgram = join(releaseBin, "node");
  await mkdir(releaseBin, { recursive: true });
  await symlink(process.execPath, nodeProgram);
  const context = { ...originalContext, member: { ...originalContext.member, nodeProgram } };
  const install = async (request = memberRequest) => {
    const outcome = await runMemberInstall(request, context);
    assert.equal(outcome.status, "refused");
    assert.match(outcome.reason, /not admitted/u);
  };
  await install();
  const record = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
  const direct = await readFile(path, "utf8");
  const herdrProgram = serviceProgramArguments(systemdCommandWords([{ path, text: direct }]))?.[0];
  assert.ok(herdrProgram);
  const guard = [join(oldBin, "node"), join(checkout, "packages", "host-service", "dist", "headless-herdr-start.js"), "--repository-root", checkout, "--herdr", herdrProgram];
  const stale = direct.replace(/^ExecStart=.*$/mu, `ExecStart=${guard.map((word) => `"${word}"`).join(" ")}`).replaceAll(dirname(nodeProgram), oldBin);
  const differentHome = stale.replace('Environment="XDG_CONFIG_HOME=', 'Environment="XDG_CONFIG_HOME=/different');
  await writeFile(path, differentHome);
  record.services["cairn.herdr"]!.recorded = [{ path, text: differentHome }];
  await writeFile(fixture.paths.recordPath, JSON.stringify(record));
  // Test contract corrected because: a definition change now needs --restart-herdr first; the flag path keeps the session guard (CAI-5864).
  const unflagged = await runMemberInstall(memberRequest, context);
  assert.equal(unflagged.status === "refused" ? unflagged.reasonCode?.cause : undefined, "definition-changed");
  const refused = await runMemberInstall({ ...memberRequest, restartHerdr: true }, context);
  assert.equal(refused.status, "refused");
  assert.match(refused.reason, /Herdr session or config home would change/u);
  assert.ok(refused.reason.includes(checkout), refused.reason);

  await writeFile(path, stale);
  record.services["cairn.herdr"]!.recorded = [{ path, text: stale }];
  await writeFile(fixture.paths.recordPath, JSON.stringify(record));
  const agents = await memberVersionCliFixture(fixture.root, true);
  systemd.control.resolveCli = (command) => command === "codex" || command === "claude" ? agents.resolveCli(command) : fixtureCliResolver(command);

  await install({ ...memberRequest, restartHerdr: true });

  const herdrText = await readFile(path, "utf8");
  const connectorText = await readFile(connectorPath, "utf8");
  const command = systemdCommandWords([{ path, text: herdrText }]);
  assert.equal(command?.[0], nodeProgram);
  assert.deepEqual(serviceProgramArguments(command), [herdrProgram, "server"]);
  const readPath = (unitText: string) => /^Environment="PATH=(.+)"$/mu.exec(unitText)?.[1];
  const herdrPath = readPath(herdrText);
  assert.ok(herdrPath);
  assert.equal(herdrPath, readPath(connectorText));
  assert.deepEqual(herdrPath.split(":").slice(0, 4), [releaseBin, agents.shims, agents.real.claude, agents.real.codex]);
}));

void test("a Linux member with Node beside the real Codex keeps the Codex shim first", { skip: process.platform === "win32" }, async () => linuxSandbox(async (fixture, systemd, originalContext, unitDirectory) => {
  const agents = await memberVersionCliFixture(fixture.root, true);
  const nodeProgram = join(agents.real.codex, "node");
  await symlink(process.execPath, nodeProgram);
  systemd.control.resolveCli = (command) => command === "codex" || command === "claude" ? agents.resolveCli(command) : fixtureCliResolver(command);

  const outcome = await runMemberInstall(memberRequest, { ...originalContext, member: { ...originalContext.member, nodeProgram } });

  assert.equal(outcome.status, "refused");
  const readPath = async (unit: string) => /^Environment="PATH=(.+)"$/mu.exec(await readFile(join(unitDirectory, unit), "utf8"))?.[1];
  const herdrPath = await readPath("cairn.herdr.service");
  assert.equal(herdrPath, await readPath("cairn.connector.service"));
  assert.deepEqual(herdrPath?.split(":").slice(0, 3), [agents.shims, agents.real.claude, agents.real.codex]);
}));

void test("a Linux member refusing a foreign Herdr unit names its stale checkout", { skip: process.platform === "win32" }, async () => linuxSandbox(async (fixture, systemd, context, unitDirectory) => {
  const checkout = join(fixture.root, "stale checkout");
  await mkdir(unitDirectory, { recursive: true });
  systemd.running.add("cairn.herdr.service");
  await writeFile(join(unitDirectory, "cairn.herdr.service"), `[Service]\nExecStart="/old/node" "${checkout}/packages/host-service/dist/headless-herdr-start.js" "--repository-root" "${checkout}"\n`);
  const outcome = await runMemberInstall({ ...memberRequest, overwrite: true }, context);
  assert.equal(outcome.status, "refused");
  assert.ok(outcome.reason.includes(`Herdr root ${checkout}`), outcome.reason);
  assert.deepEqual(systemdWrites(systemd), []);
}));

void test("a Linux member whose user does not linger refuses before any write, naming the command that fixes it", { skip: process.platform === "win32" }, async () => linuxSandbox(async (fixture, systemd, context) => {
  systemd.control.linger = "no";
  const before = await treeBytes(fixture.root);

  const outcome = await runMemberInstall(memberRequest, context);

  assert.equal(outcome.status, "refused");
  assert.match(outcome.status === "refused" ? outcome.reason : "", /^linger-disabled: .*run "sudo loginctl enable-linger mavis" and rerun; nothing was written$/u);
  assert.deepEqual(await treeBytes(fixture.root), before);
  assert.deepEqual(systemdWrites(systemd), []);
  assert.deepEqual(systemd.calls, []);
}));

void test("a Linux member whose linger cannot be read refuses before any write, never treating it as yes", { skip: process.platform === "win32" }, async () => linuxSandbox(async (fixture, systemd, context) => {
  const before = await treeBytes(fixture.root);
  const unreadable: MemberInstallContext = { ...context, member: { ...context.member, linux: { userName: USER,
    readLinger: () => Promise.resolve({ step: "linger", message: "loginctl show-user mavis exited 1: Failed to connect to bus" }) } } };

  const outcome = await runMemberInstall(memberRequest, unreadable);

  assert.equal(outcome.status, "refused");
  assert.match(outcome.status === "refused" ? outcome.reason : "", /^linger-unread: loginctl show-user mavis exited 1: Failed to connect to bus; nothing was written$/u);
  assert.deepEqual(await treeBytes(fixture.root), before);
  assert.deepEqual(systemdWrites(systemd), []);
}));

for (const overwrite of [false, true]) void test(`an unrecorded unit in the member's own unit directory is refused${overwrite ? " even with --overwrite" : ""}, and left running`, { skip: process.platform === "win32" }, async () => linuxSandbox(async (fixture, systemd, context, unitDirectory) => {
  await mkdir(unitDirectory, { recursive: true });
  const foreignText = "[Service]\nExecStart=/usr/bin/another-program\n";
  await writeFile(join(unitDirectory, "cairn.connector.service"), foreignText);
  systemd.running.add("cairn.connector.service");
  const before = await treeBytes(fixture.root);

  const outcome = await runMemberInstall({ ...memberRequest, overwrite }, context);

  assert.equal(outcome.status, "refused");
  assert.match(outcome.status === "refused" ? outcome.reason : "", /service-not-owned cairn\.connector .*cairn\.connector\.service; a systemd user unit with a foreign or changed definition requires manual removal/u);
  assert.deepEqual(await treeBytes(fixture.root), before);
  assert.equal(await readFile(join(unitDirectory, "cairn.connector.service"), "utf8"), foreignText);
  assert.deepEqual(systemdWrites(systemd), []);
  assert.ok(systemd.running.has("cairn.connector.service"));
}));

for (const executable of ["systemctl", "loginctl"]) void test(`a never-answering ${executable} refuses a Linux member install at the stepped deadline without writes`, { skip: process.platform === "win32" }, async () => linuxSandbox(async (fixture, systemd, context, unitDirectory) => {
  let announce: () => void = () => undefined;
  const called = new Promise<void>((resolve) => { announce = resolve; });
  const runTool = (tool: string, argumentsList: readonly string[]): Promise<ToolRun> => {
    if (tool !== executable) return systemd.runTool(tool, argumentsList);
    announce();
    return new Promise(() => undefined);
  };
  const deadlineOptions = { toolTimeoutMilliseconds: 15_000, toolClock: fixture.clock, runTool };
  const manager = createSystemdUserServiceManager({ platform: "linux", userName: USER, unitDirectory, resolveAgentCli: fixtureCliResolver, ...deadlineOptions });
  const bounded: MemberInstallContext = { ...context, member: { ...context.member, manager,
    linux: { userName: USER, readLinger: () => readSystemdUserLinger({ userName: USER, ...deadlineOptions }) } } };
  const before = await treeBytes(fixture.root);
  let settled = false;
  const installing = runMemberInstall(memberRequest, bounded).then((outcome) => { settled = true; return outcome; });
  await called;
  fixture.clock.step(15_000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(settled, true, `${executable} kept the install pending after its deadline`);
  const outcome = await installing;
  assert.equal(outcome.status, "refused");
  assert.match(outcome.status === "refused" ? outcome.reason : "", new RegExp(`^${executable} (show|show-user) timed out with nothing written$`, "u"));
  assert.deepEqual(await treeBytes(fixture.root), before);
  assert.deepEqual(systemdWrites(systemd), []);
  assert.equal(fixture.clock.pendingTimers(), 0);
}));

void test("a systemctl timeout after publication refuses without claiming nothing was written", { skip: process.platform === "win32" }, async () => linuxSandbox(async (fixture, systemd, context, unitDirectory) => {
  let announce: () => void = () => undefined;
  const enabling = new Promise<void>((resolve) => { announce = resolve; });
  const runTool = (executable: string, argumentsList: readonly string[]): Promise<ToolRun> => {
    if (executable !== "systemctl" || argumentsList[1] !== "enable") return systemd.runTool(executable, argumentsList);
    announce();
    return new Promise(() => undefined);
  };
  const manager = createSystemdUserServiceManager({ platform: "linux", userName: USER, unitDirectory,
    resolveAgentCli: fixtureCliResolver, runTool, toolClock: fixture.clock });
  const installing = runMemberInstall(memberRequest, { ...context, member: { ...context.member, manager } });
  await enabling;
  fixture.clock.step(15_000);
  const outcome = await installing;
  assert.equal(outcome.status, "refused");
  assert.equal(outcome.status === "refused" ? outcome.reason : "", "systemctl enable timed out during installation");
  assert.equal(existsSync(fixture.paths.configPath), true);
  assert.equal(existsSync(join(unitDirectory, "cairn.herdr.service")), true);
  assert.equal(fixture.clock.pendingTimers(), 0);
}));

void test("native Linux member setup upgrades, reuses and clears both Antigravity registrations", {
  skip: process.platform !== "linux" || process.env.CAIRN_NATIVE_AGY_TEST !== "1",
}, async (testContext) => {
  const fixture = await memberFixture("linux");
  testContext.after(fixture.close);
  const servicePrefix = `cairn-cai5235-${randomUUID()}.`;
  const targets = ["herdr", "connector"].map(name => ({ kind: "systemd-user" as const, unitName: servicePrefix + name }));
  const tools = join(fixture.root, "native-tools");
  await mkdir(tools, { mode: 0o700 });
  const shell = join(fixture.root, "login-shell");
  await writeFixtureLoginShell(shell);
  const native = { binary: join(tools, "agy"), launcher: join(tools, "agy-launcher") };
  const resolveCli = (command: string) => command.startsWith("agy")
    ? resolveAgentCliInLoginShell(command, undefined, { SHELL: shell, PATH: tools })
    : fixtureCliResolver(command);
  const manager = createSystemdUserServiceManager({ resolveAgentCli: resolveCli });
  testContext.after(async () => {
    for (const target of targets) {
      if ((await manager.inspect(target)).status === "absent") continue;
      assert.equal((await manager.remove(target)).outcome, "removed");
    }
  });
  const nodeProgram = join(fixture.root, "stand-in-node");
  await writeFile(nodeProgram, `#!/bin/sh
evidence=${JSON.stringify(fixture.root)}/$$.evidence
{
  printf '%s\n' "$${AGY_PATH_KEY}" "$${AGY_LAUNCHER_PATH_KEY}"
  id -u
  if [ -n "$${AGY_PATH_KEY}" ]; then "$${AGY_PATH_KEY}"; fi
  if [ -n "$${AGY_LAUNCHER_PATH_KEY}" ]; then "$${AGY_LAUNCHER_PATH_KEY}"; fi
} > "$evidence.next"
mv "$evidence.next" "$evidence"
exec "${process.execPath}" -e 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)'
`, { mode: 0o700 });
  const context: MemberInstallContext = { ...fixture.context, platform: "linux",
    member: { ...fixture.context.member, manager, servicePrefix, resolveCli, nodeProgram, connectorDigest: () => "fixture-release" } };
  const apply = async () => {
    // Test contract corrected because: pairing and clearing Antigravity replaces Herdr, which now needs --restart-herdr consent (CAI-5864).
    const outcome = await runMemberInstall({ ...memberRequest, herdr: nodeProgram, restartHerdr: true }, context);
    assert.equal(outcome.status, "refused");
    assert.match(outcome.reason, /not admitted/u);
    return JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
  };
  const readProcesses = async (keys: string[], outputs: string[]) => {
    const pids = [];
    for (const target of targets) {
      const state = await manager.inspect(target);
      assert.equal(state.status, "present");
      assert.ok(state.pid);
      pids.push(state.pid);
      const path = join(fixture.root, `${state.pid}.evidence`);
      for (;;) {
        testContext.signal.throwIfAborted();
        const output = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return "";
          throw error;
        });
        if (output !== "") {
          assert.deepEqual(output.split("\n"), [...keys, String(process.getuid?.()), outputs.join("")]);
          break;
        }
        await new Promise(resolve => setImmediate(resolve));
      }
    }
    return pids;
  };
  const initial = await apply();
  assert.equal(initial.antigravityPaths, null);
  const initialPids = await readProcesses(["", ""], []);
  await writeFile(native.binary, "#!/bin/sh\nprintf agy\n", { mode: 0o700 });
  const binaryOnly = await apply();
  assert.deepEqual(binaryOnly.antigravityPaths, { binary: native.binary });
  const binaryOnlyPids = await readProcesses([native.binary, ""], ["agy"]);
  assert.notDeepEqual(binaryOnlyPids, initialPids);
  await writeFile(native.launcher, "#!/bin/sh\nprintf launcher\n", { mode: 0o700 });
  const paired = await apply();
  assert.deepEqual(paired.antigravityPaths, native);
  const pairedPids = await readProcesses(Object.values(native), ["agy", "launcher"]);
  assert.notDeepEqual(pairedPids, binaryOnlyPids);
  assert.deepEqual((await apply()).antigravityPaths, native);
  assert.deepEqual(await readProcesses(Object.values(native), ["agy", "launcher"]), pairedPids);
  await rm(native.binary);
  assert.equal((await apply()).antigravityPaths, null);
  assert.notDeepEqual(await readProcesses(["", ""], []), pairedPids);
});
