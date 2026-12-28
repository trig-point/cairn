import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { configSchema } from "@cairn/contract/config";
import { buildHostInstallConfig } from "@cairn/contract/install-config";
import { launchdPriorAgents, recordedLaunchCommand, serviceName, type AgentCliResolver, type ServiceManager } from "@cairn/host-service";
import { assertGatewayClientPorts, managedGatewayOwners } from "../src/gateway-client-preflight.ts";
import { applyServicePlan, isHerdrService, readInstallRecord, type InstallRecord } from "../src/host-install-record.ts";
import { herdrConsentRefusal } from "../src/install-herdr-lanes.ts";
import { planMemberServices } from "../src/member-install-services.ts";
import { fixtureCliResolver, fixtureNodeProgram } from "./host-install-fixture.mts";
import { memberFixture, memberRequest } from "./member-install-fixture.mts";
import { plutilStyle } from "./support/plutil-layout.mts";

function loginLookup(order: readonly string[]): AgentCliResolver {
  return command => {
    const directory = order.find(entry => existsSync(join(entry, command)));
    return Promise.resolve(directory === undefined ? { found: false, command, absent: true, detail: "not found" }
      : { found: true, command, directory, executable: join(directory, command), searchPath: order });
  };
}

/** A darwin member whose connector was registered from a login PATH of shim, local-bin and tools. */
async function memberUpgrade(platform: NodeJS.Platform = "darwin") {
  const member = await memberFixture("darwin");
  const [shim, native, tools] = ["shim", "local-bin", "tools"].map(name => join(member.root, name)) as [string, string, string];
  for (const directory of [shim, native, tools]) await mkdir(directory);
  for (const executable of [join(shim, "claude"), join(native, "claude"), join(tools, "codex")]) await writeFile(executable, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const domain = ["example", "test"].join(".");
  const input = buildHostInstallConfig({ nodeId: memberRequest.nodeId!, browserOrigin: `https://browser.${domain}`, uplinkHostname: `uplink.${domain}`,
    tunnelName: "cairn", reviewResearchHostNodeId: "research-node", environment: member.context.environment,
    repositoryRoot: member.context.repositoryRoot, nodeProgram: fixtureNodeProgram, connectorLabel: "cairn.connector" });
  const record: InstallRecord = { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null };
  const plan = async (order: readonly string[] | AgentCliResolver, overwrite = false, manager: ServiceManager = member.launchctl.manager) => {
    const resolveCli = typeof order === "function" ? order : loginLookup(order);
    member.launchctl.control.resolveCli = resolveCli;
    const problems: string[] = [];
    const plans = await planMemberServices(input, member.paths, { ...member.context, platform, nodeProgram: fixtureNodeProgram, resolveCli,
      servicePrefix: "cairn.", manager }, manager, record, "/opt/herdr/herdr", overwrite, problems);
    const connector = plans.find(candidate => serviceName(candidate.spec.target).endsWith(".connector"));
    const rendered = connector === undefined ? undefined : await member.launchctl.manager.render(connector.spec);
    const claude = rendered?.status === "rendered" ? rendered.agentWinners?.find(winner => winner.command === "claude")?.executable : undefined;
    return { problems, plans, connector, claude };
  };
  const install = async () => {
    const first = await plan([shim, native, tools]);
    assert.deepEqual(first.problems, []);
    assert.equal((await member.launchctl.manager.register(first.connector!.spec)).outcome, "registered");
    const prior = { path: first.connector!.definitions[0]!.path, text: await readFile(first.connector!.definitions[0]!.path, "utf8") };
    const label = serviceName(first.connector!.spec.target);
    record.services[label] = { target: first.connector!.spec.target, recorded: [prior], pending: null, adopted: false, appliedDigest: first.connector!.digest };
    return { first, prior, label };
  };
  return { member, shim, native, tools, record, plan, install, input };
}

void test("a member upgrade plans the connector from its owned definition and keeps its claude", { skip: process.platform === "win32" }, async () => {
  const upgrade = await memberUpgrade();
  const { shim, native, tools, record, plan } = upgrade;
  try {
    const { first, prior, label } = await upgrade.install();
    assert.equal(first.connector?.spec.connectorSnapshot, undefined, "fresh registration has no prior definition");
    const kept = await plan([native, tools]);
    assert.deepEqual(kept.problems, []);
    assert.deepEqual(record.agentKinds, ["claude", "codex"]);
    assert.deepEqual(kept.connector?.spec.connectorSnapshot?.prior, { path: prior.path, text: await readFile(prior.path, "utf8") });
    assert.deepEqual(kept.connector?.spec.connectorSnapshot?.planned, kept.connector?.definitions);
    assert.equal(kept.claude, join(shim, "claude"));
    // --overwrite recovery adopts an unrecorded definition; reformatting it must not drop the guard.
    delete record.services[label];
    const reformatted = plutilStyle(prior.text);
    await writeFile(prior.path, reformatted, { mode: 0o600 });
    const adopted = await plan([native, tools], true);
    assert.deepEqual({ problems: adopted.problems, prior: adopted.connector?.spec.connectorSnapshot?.prior.text, claude: adopted.claude },
      { problems: [], prior: reformatted, claude: join(shim, "claude") });
    await writeFile(prior.path, reformatted.replace("<key>PATH</key>", "<key>PATH</key><!-- unclosed"), { mode: 0o600 });
    assert.deepEqual((await plan([native, tools], true)).problems, [`${label}: the current definition has no readable PATH`]);
  } finally {
    await upgrade.member.close();
  }
});

void test("a recorded connector edited outside Cairn is owned and rewritten at upgrade, and one launching another program is refused", { skip: process.platform === "win32" }, async () => {
  const upgrade = await memberUpgrade();
  const { shim, native, tools, record, plan } = upgrade;
  try {
    const added = join(upgrade.member.root, "added");
    await mkdir(added);
    await writeFile(join(added, "claude"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    const first = await plan([native, shim, tools]);
    assert.equal((await upgrade.member.launchctl.manager.register(first.connector!.spec)).outcome, "registered");
    const definition = first.connector!.definitions[0]!;
    const label = serviceName(first.connector!.spec.target);
    record.services[label] = { target: first.connector!.spec.target, recorded: [definition], pending: null, adopted: false, appliedDigest: first.connector!.digest };
    const recordedPath = launchdPriorAgents(definition.text)!.path;
    const shimFirst = recordedPath.replace(`${native}:${shim}`, `${shim}:${native}`);
    const rows = [
      { edit: "plutil format", text: plutilStyle(definition.text), changed: undefined, claude: join(native, "claude") },
      { edit: "shim first", text: definition.text.replace(recordedPath, shimFirst), changed: ["EnvironmentVariables.PATH"], claude: join(shim, "claude") },
      { edit: "plutil format, shim first", text: plutilStyle(definition.text.replace(recordedPath, shimFirst)), changed: ["EnvironmentVariables.PATH"], claude: join(shim, "claude") },
      { edit: "tools first", text: definition.text.replace(recordedPath, recordedPath.replace(`${native}:${shim}:${tools}`, `${tools}:${native}:${shim}`)),
        changed: ["EnvironmentVariables.PATH"], claude: join(native, "claude") },
      { edit: "hand-added claude directory", text: definition.text.replace(recordedPath, `${added}:${recordedPath}`), changed: ["EnvironmentVariables.PATH"], claude: join(added, "claude") },
      { edit: "RunAtLoad turned off", text: definition.text.replace("<key>RunAtLoad</key><true/>", "<key>RunAtLoad</key><false/>"), changed: ["RunAtLoad"], claude: join(native, "claude") },
    ];
    for (const row of rows) {
      await writeFile(definition.path, row.text, { mode: 0o600 });
      const planned = await plan([native, shim, tools]);
      assert.deepEqual({ edit: row.edit, problems: planned.problems, changed: planned.connector?.changed, claude: planned.claude },
        { edit: row.edit, problems: [], changed: row.changed, claude: row.claude });
    }
    const otherInstall = definition.text.replace(`${upgrade.member.context.repositoryRoot}/packages/connector`, "/opt/other-cairn/packages/connector");
    assert.notEqual(otherInstall, definition.text);
    await writeFile(definition.path, otherInstall, { mode: 0o600 });
    assert.deepEqual((await plan([native, shim, tools])).problems, [`service-modified ${label} ${definition.path}`]);
    const otherExecutable = definition.text.replace("<key>ProgramArguments</key>", "<key>Program</key><string>/opt/other/node</string><key>ProgramArguments</key>");
    assert.notEqual(otherExecutable, definition.text);
    await writeFile(definition.path, otherExecutable, { mode: 0o600 });
    assert.deepEqual((await plan([native, shim, tools])).problems, [`service-modified ${label} ${definition.path}`]);
    await writeFile(definition.path, definition.text.replace(recordedPath, shimFirst), { mode: 0o600 });
    const { launchctl } = upgrade.member;
    const running = await launchctl.runTool("launchctl", ["print", `gui/501/${label}`]);
    assert.equal(running.exitCode, 0);
    const waiting = running.stdout.replace("state = running", "state = waiting")
      .replace(/^\s*pid = \d+\r?$/mu, "").replace(/program = [^\n]+/u, "program = /opt/other/node");
    launchctl.control.printOverride = (name) => name === label ? { ...running, stdout: waiting } : undefined;
    assert.deepEqual((await plan([native, shim, tools])).problems, [`service-modified ${label} ${definition.path}`]);
  } finally {
    await upgrade.member.close();
  }
});

void test("the member socket check owns a running Herdr whose plist plutil reformatted, as the service plan does", { skip: process.platform === "win32" }, async () => {
  const upgrade = await memberUpgrade();
  const { shim, native, tools, record, plan, input } = upgrade;
  try {
    const first = await plan([native, shim, tools]);
    const herdr = first.plans.find(candidate => isHerdrService(serviceName(candidate.spec.target)))!;
    const name = serviceName(herdr.spec.target);
    record.services[name] = { target: herdr.spec.target, recorded: herdr.definitions, pending: null, adopted: false, appliedDigest: herdr.digest };
    const socket = decodeURIComponent(new URL(configSchema.parse(input).daemon.stateFeedUrl).pathname);
    await mkdir(dirname(socket), { recursive: true });
    await writeFile(socket, "");
    const manager = upgrade.member.launchctl.manager;
    const program = recordedLaunchCommand(herdr.definitions, "launchd")?.[0];
    assert.ok(program);
    let foreignOnRecheck = false;
    let inspections = 0;
    const running: ServiceManager = { ...manager, inspect: async (target, options) => serviceName(target) !== name ? manager.inspect(target, options)
      : { status: "present", name, definitions: [{ path: herdr.definitions[0]!.path, text: plutilStyle(herdr.definitions[0]!.text) }], loaded: true, running: true, pid: 4242,
        loadedProgram: ++inspections === 2 && foreignOnRecheck ? "/opt/other/herdr" : program } };
    assert.deepEqual((await plan([native, shim, tools], false, running)).problems, []);
    foreignOnRecheck = true;
    inspections = 0;
    assert.deepEqual((await plan([native, shim, tools], false, running)).problems,
      ["member-herdr-socket-owned-by-another-server: --overwrite never adopts a socket owner"]);
  } finally {
    await upgrade.member.close();
  }
});

void test("the gateway port check owns a shim-first connector the way the service check does, and still refuses a foreign holder", { skip: process.platform === "win32" }, async () => {
  const upgrade = await memberUpgrade();
  const { shim, native, tools, record } = upgrade;
  try {
    const order = [native, shim, tools];
    assert.deepEqual((await plannedAfterPathEdit(upgrade, order, path => path.replace(`${native}:${shim}`, `${shim}:${native}`))).problems, []);
    const { connector } = await upgrade.plan(order);
    const manager = upgrade.member.launchctl.manager;
    const target = connector!.spec.target;
    const live = await manager.inspect(target, { processIds: true });
    const runnerPid = live.status === "present" ? live.pid : undefined;
    assert.equal(typeof runnerPid, "number");
    // The job's process is the log runner; the connector that holds the gateway ports is its only child.
    const connectorPid = runnerPid! + 1;
    const owned = () => managedGatewayOwners(manager, target, configSchema.parse(upgrade.input), record, pid => Promise.resolve(pid === runnerPid ? [connectorPid] : []));
    const held = (pids: readonly number[]) => () => Promise.resolve(pids.map(pid => ({ pid, name: "node" })));
    await assertGatewayClientPorts({ ports: { claude: 23456, codex: 22455 }, owned, inspect: held([connectorPid]) });
    for (const holder of [runnerPid!, connectorPid + 1]) {
      await assert.rejects(assertGatewayClientPorts({ ports: { claude: 23456 }, owned, inspect: held([holder]) }),
        new RegExp(`gateway-client-port-in-use: claude port 23456 is held by node \\(PID ${holder}\\)`, "u"));
    }
    const saved = record.services[serviceName(target)]!.recorded![0]!;
    upgrade.member.launchctl.control.programOverrides.set(serviceName(target), "/opt/other/node");
    for (const text of [saved.text, plutilStyle(saved.text)]) {
      await writeFile(saved.path, text, { mode: 0o600 });
      await assert.rejects(assertGatewayClientPorts({ ports: { claude: 23456 }, owned, inspect: held([connectorPid]) }), /gateway-client-port-in-use/u);
    }
  } finally {
    await upgrade.member.close();
  }
});

/** Registers the connector from `order`, records it, and rewrites the live PATH with `edit`; returns the next plan's problems. */
async function plannedAfterPathEdit(upgrade: Awaited<ReturnType<typeof memberUpgrade>>, order: readonly string[], edit: (path: string) => string) {
  const first = await upgrade.plan(order);
  assert.equal((await upgrade.member.launchctl.manager.register(first.connector!.spec)).outcome, "registered");
  const definition = first.connector!.definitions[0]!;
  const label = serviceName(first.connector!.spec.target);
  upgrade.record.services[label] = { target: first.connector!.spec.target, recorded: [definition], pending: null, adopted: false, appliedDigest: first.connector!.digest };
  const recordedPath = launchdPriorAgents(definition.text)!.path;
  const edited = edit(recordedPath);
  assert.notEqual(edited, recordedPath);
  await writeFile(definition.path, definition.text.replace(recordedPath, () => edited), { mode: 0o600 });
  return { problems: (await upgrade.plan(order)).problems };
}

void test("an unreadable connector inspection refuses the upgrade even when a later read would succeed", { skip: process.platform === "win32" }, async () => {
  const upgrade = await memberUpgrade();
  try {
    const { label } = await upgrade.install();
    const base = upgrade.member.launchctl.manager;
    const calls = { inspect: 0, render: 0 };
    const manager: ServiceManager = { ...base,
      inspect: (target, detail) => {
        if (serviceName(target) !== label) return base.inspect(target, detail);
        return calls.inspect++ === 0 ? Promise.resolve({ status: "unreadable", name: label, message: "launchctl print exited 5: Input/output error\nsecond line" }) : base.inspect(target, detail);
      },
      render: spec => { calls.render++; return base.render(spec); },
      replace: () => Promise.reject(new Error("planning must not replace")),
    };
    const before = JSON.stringify(upgrade.record);
    const planned = await upgrade.plan([upgrade.native, upgrade.tools], false, manager);
    assert.deepEqual({ problems: planned.problems, plans: planned.plans.length, ...calls, record: JSON.stringify(upgrade.record) },
      { problems: [`service unreadable ${label}: launchctl print exited 5: Input/output error`], plans: 0, inspect: 1, render: 0, record: before });
  } finally {
    await upgrade.member.close();
  }
});

void test("a prior claude that exists but cannot run refuses instead of planning a codex-only connector", { skip: process.platform === "win32" }, async () => {
  const upgrade = await memberUpgrade();
  try {
    await upgrade.install();
    // The login shell finds no claude, and the only claude left on the prior PATH has lost its execute bit.
    await rm(join(upgrade.native, "claude"));
    await chmod(join(upgrade.shim, "claude"), 0o644);
    const planned = await upgrade.plan([upgrade.tools]);
    assert.deepEqual({ problems: planned.problems, plans: planned.plans.length, kinds: upgrade.record.agentKinds },
      { problems: [`Could not check claude: ${join(upgrade.shim, "claude")} is not an executable file`], plans: 0, kinds: ["claude", "codex"] });
  } finally {
    await upgrade.member.close();
  }
});

void test("a no-change upgrade skips the connector, and a claude only the prior PATH finds stays recorded", { skip: process.platform === "win32" }, async () => {
  const upgrade = await memberUpgrade();
  try {
    const { prior } = await upgrade.install();
    const unchanged = await upgrade.plan([upgrade.shim, upgrade.native, upgrade.tools]);
    assert.deepEqual({ problems: unchanged.problems, operation: unchanged.connector?.operation, text: unchanged.connector?.definitions[0]?.text },
      { problems: [], operation: "skip", text: prior.text });
    await rm(join(upgrade.native, "claude"));
    const mixed = await upgrade.plan([upgrade.tools]);
    const herdr = mixed.plans.find(plan => serviceName(plan.spec.target).endsWith(".herdr"));
    assert.deepEqual({ problems: mixed.problems, kinds: upgrade.record.agentKinds, herdr: herdr?.spec.agentCommands.filter(command => command === "claude" || command === "codex"), claude: mixed.claude },
      { problems: [], kinds: ["claude", "codex"], herdr: ["codex"], claude: join(upgrade.shim, "claude") });
  } finally {
    await upgrade.member.close();
  }
});

void test("a login shell that finds only agy leaves Herdr with the recorded agents", { skip: process.platform === "win32" }, async () => {
  const upgrade = await memberUpgrade();
  try {
    await upgrade.install();
    const folder = join(upgrade.member.root, "agy-bin");
    await mkdir(folder);
    await writeFile(join(folder, "agy"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    const planned = await upgrade.plan([folder]);
    // Refusing keeps the running Herdr; planning it from agy alone would restart it without claude and codex.
    assert.match(planned.problems[0]!, /cairn\.herdr: could not resolve codex \(not found\), claude \(not found\)/u);
    assert.deepEqual([planned.plans, upgrade.record.agentKinds], [[], ["claude", "codex"]]);
  } finally {
    await upgrade.member.close();
  }
});

void test("a failed Claude Code lookup beside a found agy plans nothing and names the lookup", { skip: process.platform === "win32" }, async () => {
  const upgrade = await memberUpgrade();
  try {
    const planned = await upgrade.plan(command => Promise.resolve(command === "agy" ? { found: true, command, directory: upgrade.tools, executable: join(upgrade.tools, command) }
      : command === "claude" ? { found: false, command, detail: "shell failed" } : { found: false, command, absent: true, detail: "not found" }));
    assert.deepEqual([planned.plans, planned.problems, upgrade.record.agentKinds], [[], ["Could not check claude: shell failed"], undefined]);
  } finally {
    await upgrade.member.close();
  }
});

void test("off darwin a member plan reads each service and agent as before and drops a kind whose lookup failed", { skip: process.platform === "win32" }, async () => {
  const upgrade = await memberUpgrade("linux");
  try {
    const inspected: string[] = [];
    const looked: string[] = [];
    const manager: ServiceManager = { ...upgrade.member.launchctl.manager,
      render: spec => Promise.resolve({ status: "rendered", name: serviceName(spec.target), definitions: [{ path: `/units/${serviceName(spec.target)}`, text: spec.agentCommands.join(",") }] }),
      inspect: target => { inspected.push(serviceName(target)); return Promise.resolve({ status: "absent", name: serviceName(target) }); },
    };
    const planned = await upgrade.plan(command => {
      looked.push(command);
      if (command === "codex") return Promise.resolve({ found: true, command, directory: upgrade.tools, executable: join(upgrade.tools, command) });
      return Promise.resolve(command === "claude" ? { found: false, command, timedOut: true, detail: "timed out" } : { found: false, command, absent: true, detail: "not found" });
    }, false, manager);
    assert.deepEqual({ problems: planned.problems, operations: planned.plans.map(plan => [serviceName(plan.spec.target), plan.operation]), kinds: upgrade.record.agentKinds, inspected, looked },
      { problems: [], operations: [["cairn.herdr", "register"], ["cairn.connector", "register"]], kinds: ["codex"],
        inspected: ["cairn.herdr", "cairn.connector", "cairn.herdr"], looked: ["claude", "codex", "agy", "agy"] });
  } finally {
    await upgrade.member.close();
  }
});

/** A darwin member whose Herdr runs and is recorded with `recordedPath(renderedPath)` instead of the rendered PATH. */
async function recordedHerdr(recordedPath: (path: string) => string) {
  const member = await memberFixture("darwin");
  const domain = ["example", "test"].join(".");
  const input = buildHostInstallConfig({ nodeId: memberRequest.nodeId!, browserOrigin: `https://browser.${domain}`, uplinkHostname: `uplink.${domain}`,
    tunnelName: "cairn", reviewResearchHostNodeId: "research-node", environment: member.context.environment,
    repositoryRoot: member.context.repositoryRoot, nodeProgram: fixtureNodeProgram, connectorLabel: "cairn.connector" });
  const record: InstallRecord = { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null };
  const manager = member.launchctl.manager;
  const plan = async (herdrProgram = "/opt/herdr/herdr", restartHerdr = false) => {
    const problems: string[] = [];
    const plans = await planMemberServices(input, member.paths, { ...member.context, nodeProgram: fixtureNodeProgram, resolveCli: fixtureCliResolver,
      servicePrefix: "cairn.", manager }, manager, record, herdrProgram, false, problems, undefined, false, restartHerdr);
    assert.deepEqual(problems, []);
    return plans.find(candidate => isHerdrService(serviceName(candidate.spec.target)))!;
  };
  const first = await plan();
  assert.equal((await manager.register(first.spec)).outcome, "registered");
  const definition = first.definitions[0]!;
  const rendered = launchdPriorAgents(definition.text)!.path;
  const kept = recordedPath(rendered);
  assert.notEqual(kept, rendered);
  const text = definition.text.replace(`<string>${rendered}</string>`, () => `<string>${kept}</string>`);
  await writeFile(definition.path, text, { mode: 0o600 });
  record.services[serviceName(first.spec.target)] = { target: first.spec.target, recorded: [{ path: definition.path, text }], pending: null, adopted: false, appliedDigest: first.digest };
  return { member, record, plan, rendered, kept, definitionPath: definition.path };
}

const swapFirstSystemDirectories = (path: string) => path.replace("/usr/bin:/bin:", "/bin:/usr/bin:");

void test("an owned Herdr whose recorded PATH is the rendered PATH reordered keeps the recorded PATH and needs no restart", async () => {
  const herdr = await recordedHerdr(swapFirstSystemDirectories);
  try {
    const planned = await herdr.plan();
    assert.deepEqual({ operation: planned.operation, cause: planned.herdrCause, changed: planned.changed, path: launchdPriorAgents(planned.definitions[0]!.text)?.path,
      refusal: herdrConsentRefusal([planned], [], false) },
    { operation: "skip", cause: undefined, changed: undefined, path: herdr.kept, refusal: undefined });
  } finally {
    await herdr.member.close();
  }
});

void test("--restart-herdr leaves a Herdr whose recorded PATH only differs in order", async () => {
  const herdr = await recordedHerdr(swapFirstSystemDirectories);
  try {
    assert.equal((await herdr.plan(undefined, true)).operation, "skip");
  } finally {
    await herdr.member.close();
  }
});

void test("a Herdr PATH that gains or loses a directory still refuses naming EnvironmentVariables.PATH", async () => {
  const edits: readonly (readonly [string, (path: string) => string])[] = [
    ["added", path => `/opt/hand-added/bin:${path}`],
    ["removed", path => path.replace(":/sbin", "")],
    ["replaced", path => path.replace(":/sbin", ":/opt/replaced/sbin")],
    ["duplicated", path => path.replace(":/sbin", ":/usr/bin")],
    ["trailing colon", path => path.replace(":/sbin", ":")],
  ];
  for (const [edit, recordedPath] of edits) {
    const herdr = await recordedHerdr(recordedPath);
    try {
      const planned = await herdr.plan();
      assert.deepEqual({ edit, cause: planned.herdrCause, fields: planned.herdrChangedFields, path: launchdPriorAgents(planned.definitions[0]!.text)?.path,
        refusal: herdrConsentRefusal([planned], [], false)?.reasonCode },
      { edit, cause: "definition-changed", fields: ["EnvironmentVariables.PATH"], path: herdr.rendered,
        refusal: { code: "herdr-change-needs-herdr-track", cause: "definition-changed" } });
    } finally {
      await herdr.member.close();
    }
  }
});

void test("a reordered Herdr PATH with a changed program still refuses, and with consent writes and saves the recorded PATH", async () => {
  const herdr = await recordedHerdr(swapFirstSystemDirectories);
  try {
    const planned = await herdr.plan("/opt/herdr-next/herdr");
    assert.deepEqual({ cause: planned.herdrCause, fields: planned.herdrChangedFields, refusal: herdrConsentRefusal([planned], [], false)?.reasonCode },
      { cause: "definition-changed", fields: ["ProgramArguments"], refusal: { code: "herdr-change-needs-herdr-track", cause: "definition-changed" } });
    const recordPath = join(herdr.member.root, "install-record.json");
    await applyServicePlan(herdr.member.launchctl.manager, planned, herdr.record, recordPath, undefined, undefined, { restartHerdr: true });
    const problems: string[] = [];
    const saved = (await readInstallRecord(recordPath, problems)).services[serviceName(planned.spec.target)];
    const written = await readFile(herdr.definitionPath, "utf8");
    assert.match(written, /herdr-next/u);
    assert.deepEqual({ problems, path: launchdPriorAgents(written)?.path, recorded: saved?.recorded?.map(definition => definition.text), pending: saved?.pending },
      { problems: [], path: herdr.kept, recorded: [written], pending: null });
  } finally {
    await herdr.member.close();
  }
});
