import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { link, lstat, mkdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { memberFixture, memberRequest, memberUninstallContext, memberVersionCliFixture, replyPeer, signedReply } from "./member-install-fixture.mts";
import { recordLauncherFiles } from "./support/windows-member-fixture.mts";
import { runMemberInstall, runUninstallCommand } from "./support/isolated-install-commands.mts";
import { receiptPath, recordReceipt } from "@cairn/contract/install-receipt";
import { resolveHostInstallPaths, resolveSetupAnswersPath, resolveSnapshotProducerPaths } from "@cairn/contract/install-config";
import { GH_HELPER_KEYS, gitGlobalConfig } from "../src/uninstall-bootstrap.ts";
import { deployKeyRecordPath, LEGACY_SNAPSHOT_PRODUCER_LABEL, SNAPSHOT_PRODUCER_LABEL, type GithubCall } from "../src/uninstall-legacy-corpus.ts";
import type { DarwinConnectorInspectionOptions } from "@cairn/host-service";
import { GATEWAY_KEY_NOTICE } from "../src/uninstall-gateway.ts";
import { prepareAdoptedMemberRecord } from "../src/adopted-member-record.ts";
import { checkSetupMember } from "../src/setup-member-runtime.ts";
import { setupAnswersStep } from "../src/setup-answers.ts";
import type { SetupAnswers } from "../src/setup-answer-schema.ts";
import { digest, readInstallRecord, writeInstallRecord, type InstallRecord } from "../src/host-install-record.ts";
import { planUninstall } from "../src/uninstall-plan.ts";
import { connectorReleaseDigest } from "../src/host-install-services.ts";
import { effectiveMemberConfigText } from "../src/member-config-render.ts";
import { validMemberMetadata } from "../src/member-install-record.ts";
import { BACKUP_GITHUB_SSH_HOST, type CairnConfigInput } from "@cairn/contract/config";
const HOST_CLEANUP_UNCONFIRMED = "The host's balancers may still list this machine's gateway key: host cleanup unconfirmed.";
async function gatewayMember(platform?: NodeJS.Platform, temporaryDirectory?: string) {
  const fixture = await memberFixture(platform, temporaryDirectory);
  try {
    const claudeCa = await readFile(new URL("./fixtures/gateway-ca.pem", import.meta.url), "utf8");
    fixture.control.admission = { kind: "admitted", nodeId: memberRequest.nodeId!, modelGateway: {
      mode: "gateway", gatewayNodeId: "gateway-node", relayUrl: `wss://relay.${["example", "test"].join(".")}`, claudeCa,
    } };
    const installed = await runMemberInstall(memberRequest, fixture.context);
    assert.equal(installed.status, "written", installed.status === "refused" ? installed.reason : "");
    const directory = join(fixture.paths.cairnState, "model-gateway"), key = join(directory, "client-key"), ca = join(directory, "fleet-claude-ca.pem");
    await writeFile(key, "synthetic gateway material\n", { mode: 0o600 });
    if (fixture.windows !== undefined) await recordLauncherFiles(fixture.paths, fixture.windows.scheduler);
    return { ...fixture, key, ca, directory, installContext: fixture.context, context: memberUninstallContext(fixture) };
  } catch (error) { await fixture.close(); throw error; }
}
for (const retained of [false, true]) void test(`malformed registry outcome leaves uninstall ownership valid (retained=${retained})`, { skip: process.platform === "win32" }, async testContext => {
  const fixture = retained ? await adoptedMember(testContext) : await gatewayMember("darwin");
  if (!retained) testContext.after(fixture.close);
  const malformed = { ...JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord, modelRegistry: "invalid" } as unknown as InstallRecord;
  const assertPending = async () => {
    const plan = await planUninstall(fixture.context, fixture.launchctl.manager);
    assert.deepEqual([plan.recordValid, plan.record.modelRegistry], [true, "pending"]);
    assert.equal((await checkSetupMember(memberRequest, fixture.installContext, new AbortController().signal)).state, "absent");
  };
  await writeFile(fixture.paths.recordPath, JSON.stringify(malformed));
  await assertPending();
  await writeInstallRecord(fixture.paths.recordPath, malformed);
  assert.equal((JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord).modelRegistry, "pending");
  await assertPending();
});
void test("CAI-3156: a member's preview names its gateway folder and host registration, and uninstall removes the key and CA", async (testContext) => {
  const fixture = await gatewayMember("win32");
  testContext.after(fixture.close);
  const receipt = receiptPath(fixture.context.environment, "win32")!, receiptBytes = await readFile(receipt);
  for (const [index, argumentsList] of [[], ["--yes"], ["--yes"]].entries()) {
    fixture.output.length = 0;
    assert.equal(await runUninstallCommand(argumentsList, fixture.context), index === 2 ? 0 : 1, fixture.output.join("\n"));
    if (index === 0) {
      assert.ok(fixture.output.includes(`Would remove ${fixture.directory}.`), fixture.output.join("\n"));
      assert.ok(fixture.output.includes(GATEWAY_KEY_NOTICE));
      for (const path of [fixture.key, fixture.ca]) assert.ok((await lstat(path)).isFile());
    }
    if (index === 1) assert.ok(fixture.output.includes(HOST_CLEANUP_UNCONFIRMED));
    assert.ok(!fixture.output.some((line) => line.includes("synthetic gateway material")));
  }
  for (const path of [fixture.key, fixture.ca]) await assert.rejects(lstat(path), { code: "ENOENT" });
  assert.equal(fixture.output.includes("Nothing to remove."), false, fixture.output.join("\n"));
  assert.equal(fixture.output.filter(line => !line.startsWith("Command log: ")).at(-1), "Cairn uninstall completed.", fixture.output.join("\n"));
  assert.equal(fixture.output.some((line) => line.startsWith("Removed ") && line.endsWith("install-receipt.jsonl.")), true, fixture.output.join("\n"));
  const snapshotKey = resolveSnapshotProducerPaths(resolveHostInstallPaths(fixture.context.environment, ""), "win32").key;
  for (const directory of [dirname(snapshotKey), dirname(receipt)]) await mkdir(directory, { recursive: true });
  await writeFile(snapshotKey, "unmarked snapshot key\n"); testContext.after(() => rm(snapshotKey, { force: true }));
  await writeFile(receipt, receiptBytes);
  fixture.output.length = 0;
  assert.equal(await runUninstallCommand(["--yes"], fixture.context), 0, fixture.output.join("\n"));
  assert.ok(fixture.output.includes(`Kept ${snapshotKey}: nothing shows Cairn made this snapshot deploy key. Remove it with: Remove-Item -LiteralPath '${snapshotKey}' -Recurse -Force`), fixture.output.join("\n"));
  assert.ok(fixture.output.includes("Nothing else to remove; remove the items above by hand."), fixture.output.join("\n"));
  for (const line of ["Nothing to remove.", "Cairn uninstall completed."]) assert.equal(fixture.output.includes(line), false, fixture.output.join("\n"));
  assert.equal(await readFile(snapshotKey, "utf8"), "unmarked snapshot key\n");
  await assert.rejects(lstat(receipt), { code: "ENOENT" });
});
for (const state of ["missing record", "invalid record", "malformed config"] as const) void test(`CAI-2787: a ${state} refuses with the gateway files unchanged and the host registration named`, async (testContext) => {
  const fixture = await gatewayMember();
  testContext.after(fixture.close);
  if (state === "missing record") await rm(fixture.paths.recordPath);
  else await writeFile(state === "invalid record" ? fixture.paths.recordPath : fixture.paths.configPath, "{");
  fixture.output.length = 0;
  assert.equal(await runUninstallCommand(["--yes"], fixture.context), 1);
  for (const path of [fixture.key, fixture.ca]) assert.ok((await lstat(path)).isFile());
  assert.ok(fixture.output.includes(state === "malformed config" ? HOST_CLEANUP_UNCONFIRMED : GATEWAY_KEY_NOTICE), fixture.output.join("\n"));
});
void test("CAI-3199: a member whose host confirms the revoke prints no gateway key line", async (testContext) => {
  const fixture = await gatewayMember();
  testContext.after(fixture.close);
  const record = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
  record.member!.adopted = true;
  await writeFile(fixture.paths.recordPath, JSON.stringify(record));
  const { printMemberRevoke } = await import("../src/member-revoke.ts");
  testContext.mock.module("../src/member-revoke.ts", { namedExports: { printMemberRevoke,
    installedMember: () => Promise.resolve({ nodeId: memberRequest.nodeId!, socketPath: "unused", secret: "unused" }),
    requestMemberRevoke: () => Promise.resolve({ kind: "committed", generation: 7 }) } });
  const { runUninstallCommand: command } = await import(new URL("../src/uninstall.ts?member-committed", import.meta.url).href) as typeof import("../src/uninstall.ts");
  fixture.output.length = 0;
  assert.equal(await command(["--yes"], fixture.context), 0, fixture.output.join("\n"));
  assert.ok(fixture.output.includes(`Registry revoked: ${memberRequest.nodeId!}`), fixture.output.join("\n"));
  assert.equal(fixture.output.some((line) => line.includes("gateway key")), false, fixture.output.join("\n"));
});

async function adoptedMember(testContext: TestContext, gatewayMode: "client" | "gateway" = "client",
  externalJob?: Readonly<{ definition: Buffer; program: string }>) {
  const fixture = await gatewayMember("darwin", "/tmp");
  testContext.after(fixture.close);
  const record = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
  const config = JSON.parse(await readFile(fixture.paths.configPath, "utf8")) as CairnConfigInput;
  const externalSocket = (name: string) => new URL(join(fixture.paths.logDirectory, name), "unix:///").href;
  config.daemon.stateFeedUrl = externalSocket("external-feed");
  config.connector!.daemon.clientSocketUrl = externalSocket("external-client");
  const clientKey = join(config.connector!.paths.stateRoot, "retained-client-key");
  await mkdir(dirname(clientKey), { recursive: true });
  await writeFile(clientKey, "configured gateway key");
  const configuredCa = join(dirname(clientKey), "retained-ca");
  await writeFile(configuredCa, "configured gateway CA");
  const gateway = config.connector!.modelGateway!;
  gateway.mode = gatewayMode;
  gateway.clientKeyPath = clientKey;
  if (gateway.claude !== undefined) gateway.claude.caCertPath = configuredCa;
  // As an install of this adopted member writes it: the external Herdr's own program.
  config.connector!.restartResume!.executable = externalJob?.program ?? fixture.installContext.member!.nodeProgram!;
  const configText = effectiveMemberConfigText(config, fixture.paths.configPath);
  record.memberApplication!.configDigest = digest(configText);
  const release = connectorReleaseDigest(fixture.installContext, []);
  record.services["cairn.connector"]!.appliedDigest = digest(JSON.stringify({ configText, agentKinds: record.agentKinds, antigravityPaths: record.antigravityPaths, release }));
  await writeFile(fixture.paths.configPath, configText);
  const saved = record.services["cairn.herdr"]!.recorded![0]!;
  const label = SNAPSHOT_PRODUCER_LABEL;
  const plistPath = join(dirname(saved.path), `${label}.plist`);
  const definition = externalJob?.definition ?? saved.text.replaceAll("cairn.herdr", label);
  const program = externalJob?.program ?? fixture.installContext.member!.nodeProgram!;
  await writeFile(plistPath, definition);
  await rm(saved.path);
  delete record.services["cairn.herdr"];
  fixture.launchctl.loaded.delete("cairn.herdr");
  fixture.launchctl.loaded.add(label);
  fixture.launchctl.control.programOverrides.set(label, program);
  const socketUrls = [config.daemon.stateFeedUrl, config.connector!.daemon.clientSocketUrl];
  const sockets = await Promise.all(socketUrls.map(async (url) => {
    const path = decodeURIComponent(new URL(url).pathname);
    const server = createServer((socket) => socket.end("herdr"));
    server.listen(path);
    await once(server, "listening");
    testContext.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const stat = await lstat(path, { bigint: true });
    return { url, path, device: String(stat.dev), inode: String(stat.ino), server };
  }));
  const source = join(fixture.paths.logDirectory, "operator-credential.json");
  await writeFile(source, await readFile(fixture.paths.credentialPath), { mode: 0o600 });
  const legacy = "cairn.front";
  const legacyPlist = join(dirname(saved.path), `${legacy}.plist`);
  await writeFile(legacyPlist, record.services["cairn.connector"]!.recorded![0]!.text.replaceAll("cairn.connector", legacy));
  const operatorFile = join(fixture.paths.logDirectory, "operator-file");
  await writeFile(operatorFile, "operator data");
  const knownHosts = join(fixture.context.environment.HOME!, ".ssh", "known_hosts");
  const line = `${BACKUP_GITHUB_SSH_HOST} fixture-host-key`;
  await mkdir(dirname(knownHosts), { recursive: true });
  await writeFile(knownHosts, line + "\n");
  const knownHostsAlias = join(dirname(knownHosts), "retained-hosts");
  await link(knownHosts, knownHostsAlias);
  await writeFile(join(fixture.paths.cairnState, "setup-known-hosts.json"), JSON.stringify({ path: knownHosts, line, createdFile: true, createdFolder: false }));
  const gitConfig = join(fixture.context.environment.HOME!, ".gitconfig");
  const producerKey = resolveSnapshotProducerPaths(resolveHostInstallPaths(fixture.context.environment, ""), "darwin").key;
  record.member!.retainedAdmission = { sourceCredentialPath: source, preservedPaths: [operatorFile, knownHostsAlias, gitConfig, producerKey],
    legacyConnector: { label: legacy, plistPath: legacyPlist } };
  delete record.modelRegistry;
  record.member!.externalHerdr = { label, plistPath, programPath: await realpath(program),
    definitionDigest: createHash("sha256").update(definition).digest("hex"),
    sockets: sockets.map(({ url, device, inode }) => ({ url, device, inode })) };
  await writeFile(fixture.paths.recordPath, JSON.stringify(record));
  const owner = { program, socketPid: 22230, birthMicroseconds: 345678 };
  const installContext = { ...fixture.installContext, member: { ...fixture.installContext.member,
    runHerdrPlist: (executable: string, args: readonly string[], input?: Buffer) => {
      assert.equal(executable, "/usr/bin/plutil");
      assert.deepEqual(input, Buffer.from(definition));
      assert.deepEqual(args.slice(0, 5), ["-extract", "ProgramArguments", "json", "-expect", "array"]);
      return Promise.resolve({ exitCode: 0, stdout: JSON.stringify([program]), stderr: "" });
    },
    runTool: (executable: string, args: readonly string[], signal?: AbortSignal) => {
      assert.equal(executable, "/usr/bin/ruby");
      assert.equal(signal, undefined);
      const socket = sockets.find(({ path }) => path === args.at(-1));
      const uid = process.getuid!();
      const stdout = socket === undefined ? `2 22230 ${uid} 1795461590 ${owner.birthMicroseconds}\n${owner.program}\n`
        : `${owner.socketPid} ${uid} ${socket.device} ${socket.inode}\n`;
      return Promise.resolve({ exitCode: 0, stdout, stderr: "" });
    },
  } };
  const teamCa = join(fixture.directory, "teamclaude-ca.pem");
  await writeFile(teamCa, "retained CA");
  return { ...fixture, installContext, owner, label, plistPath, sockets, source, legacy, legacyPlist, operatorFile, clientKey, configuredCa, knownHosts, knownHostsLine: line, teamCa, gitConfig, producerKey };
}

void test("an adopted member rerun keeps its external Herdr and retained admission", { skip: process.platform === "win32" }, async (testContext) => {
  const fixture = await adoptedMember(testContext);
  const record = await readFile(fixture.paths.recordPath, "utf8");
  const original = (await readFile(fixture.paths.configPath, "utf8")).trimEnd();
  const config = original.slice(0, -1).trimEnd() + ',\n  "agentRuntimeCredentials": {"fixture": 1e2}\n}\n';
  const receipt = receiptPath(fixture.installContext.environment, "darwin")!;
  const receiptBytes = await readFile(receipt);
  const noAdmission = () => Promise.reject(new Error("rerun contacted the host"));
  const context = { ...fixture.installContext, member: { ...fixture.installContext.member, admission: noAdmission, preflight: noAdmission } };
  const request = { role: "member", overwrite: false } as const;
  const changedSocket = config.replace(fixture.sockets[0]!.url, `${fixture.sockets[0]!.url}-changed`);
  await writeFile(fixture.paths.configPath, changedSocket);
  const differentPath = await runMemberInstall(request, context);
  assert.equal(differentPath.status, "refused");
  assert.match(differentPath.reason, /External Herdr sockets changed/u);
  await writeFile(fixture.paths.configPath, config);
  const plist = await readFile(fixture.plistPath, "utf8");
  await writeFile(fixture.plistPath, plist + "\n");
  const differentPlist = await runMemberInstall(request, context);
  assert.equal(differentPlist.status, "refused");
  assert.match(differentPlist.reason, /External Herdr ownership changed/u);
  await writeFile(fixture.plistPath, plist);
  const program = fixture.launchctl.control.programOverrides.get(fixture.label);
  fixture.launchctl.control.programOverrides.set(fixture.label, join(fixture.root, "another-program"));
  const refused = await runMemberInstall(request, context);
  assert.equal(refused.status, "refused");
  assert.match(refused.reason, /External Herdr ownership changed/u);
  const alias = join(fixture.root, "herdr-link");
  await symlink(program!, alias);
  fixture.launchctl.control.programOverrides.set(fixture.label, alias);
  for (const [property, value] of [["program", "/usr/bin/true"], ["socketPid", 22231]] as const) {
    const owner = { ...fixture.owner };
    Object.assign(fixture.owner, { [property]: value });
    try {
      const mismatch = await runMemberInstall(request, context);
      assert.equal(mismatch.status, "refused", property);
      assert.match(mismatch.reason, /External Herdr ownership changed/u);
    } finally { Object.assign(fixture.owner, owner); }
  }
  fixture.launchctl.calls.length = 0;
  for (const requestWithHerdr of [request, { ...request, herdr: alias }]) {
    const outcome = await runMemberInstall(requestWithHerdr, context);
    assert.equal(outcome.status, "written", outcome.status === "refused" ? outcome.reason : "");
  }
  assert.equal(fixture.launchctl.calls.some(([, verb]) => verb === "bootout" || verb === "bootstrap"), false);
  const { modelRegistry, ...ownership } = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
  assert.equal(modelRegistry, "skipped");
  assert.deepEqual(ownership, JSON.parse(record));
  assert.equal(await readFile(fixture.paths.configPath, "utf8"), config);
  assert.deepEqual(await readFile(receipt), receiptBytes);
  const signal = new AbortController().signal;
  assert.equal((await checkSetupMember(memberRequest, context, signal)).state, "done-and-ours");
  const answers: SetupAnswers = { version: 1, role: "member", nodeId: memberRequest.nodeId!, agents: ["codex"], gatewayKinds: [],
    destination: { hostNodeId: "host", uplinkUrl: memberRequest.uplinkUrl!, reviewResearchHost: "research-node", modelGatewayMachine: "gateway-node" } };
  const setup = { answers, platform: "darwin" as const, environment: context.environment,
    repositoryRoot: context.repositoryRoot, print: () => undefined };
  await writeFile(resolveSetupAnswersPath(setup.environment), JSON.stringify(answers), { mode: 0o600 });
  assert.equal((await setupAnswersStep(answers, answers).check(setup, signal)).state, "done-and-ours");
  assert.deepEqual([...fixture.launchctl.loaded].sort(), ["cairn.connector", fixture.label]);
  const helper = join(fixture.paths.home, ".claude", "bin", "install-models-env.mts");
  await mkdir(dirname(helper), { recursive: true });
  await writeFile(helper, "");
  await writeFile(fixture.paths.recordPath, record);
  const runHerdrTool = context.member.runTool;
  let launched = 0;
  const runTool: typeof runHerdrTool = async (program, args, signal) => {
    if (args[0] !== helper) return runHerdrTool(program, args, signal);
    assert.equal((await readInstallRecord(fixture.paths.recordPath, [])).modelRegistry, "pending");
    launched += 1;
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  const repair = { ...context, member: { ...context.member, runTool } };
  for (const prior of [undefined, "installed"]) {
    assert.equal((await readInstallRecord(fixture.paths.recordPath, [])).modelRegistry, prior);
    const repaired = await runMemberInstall(request, repair);
    assert.equal(repaired.status, "written", repaired.status === "refused" ? repaired.reason : "");
    assert.equal((await readInstallRecord(fixture.paths.recordPath, [])).modelRegistry, "installed");
  }
  assert.equal(launched, 2);
});

void test("the same adopted Herdr restarted, so its socket device/inode changed: accepted", { skip: process.platform === "win32" }, async (testContext) => {
  const fixture = await adoptedMember(testContext);
  const record = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
  const external = record.member!.externalHerdr!;
  record.member!.externalHerdr = { ...external, sockets: external.sockets.map(({ url, device, inode }) => ({
    url, device: String(BigInt(device) + 1n), inode: String(BigInt(inode) + 1n),
  })) };
  await writeFile(fixture.paths.recordPath, JSON.stringify(record));

  const check = await checkSetupMember(memberRequest, fixture.installContext, new AbortController().signal);
  assert.deepEqual(check, { state: "done-and-ours" });
});

void test("an adopted rerun refuses when Herdr changes birth during the final launchd read", { skip: process.platform === "win32" }, async (testContext) => {
  const fixture = await adoptedMember(testContext);
  let reads = 0;
  fixture.launchctl.control.printOverride = (label) => {
    if (label === fixture.label && ++reads === 2) fixture.owner.birthMicroseconds += 1;
    return undefined;
  };
  const outcome = await runMemberInstall({ role: "member", overwrite: false }, fixture.installContext);
  assert.equal(outcome.status, "refused");
  assert.match(outcome.reason, /External Herdr ownership changed/u);
});

void test("an adopted rerun accepts a binary Herdr plist with the retained byte digest", { skip: process.platform === "win32" }, async (testContext) => {
  const definition = Buffer.from("YnBsaXN0MDDTAQIDBAUHVUxhYmVsXxAQUHJvZ3JhbUFyZ3VtZW50c18QFEVudmlyb25tZW50VmFyaWFibGVzXxAVY2Fpcm4uY29ycHVzLXNuYXBzaG90oQZdL3Vzci9iaW4vdHJ1ZdAIDxUoP1dZZwAAAAAAAAEBAAAAAAAAAAgAAAAAAAAAAAAAAAAAAABo", "base64");
  const fixture = await adoptedMember(testContext, "client", { definition, program: "/usr/bin/true" });
  const outcome = await runMemberInstall({ role: "member", overwrite: false }, fixture.installContext);
  assert.equal(outcome.status, "written", outcome.status === "refused" ? outcome.reason : "");
  assert.deepEqual(await readFile(fixture.plistPath), definition);
});

void test("reverse agent answers produce the same adopted record and leave the connector running", { skip: process.platform === "win32" }, async (testContext) => {
  const fixture = await adoptedMember(testContext);
  fixture.launchctl.control.resolveCli = (await memberVersionCliFixture(fixture.root)).resolveCli;
  const saved = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
  const member = saved.member!;
  const external = member.externalHerdr!;
  const legacy = member.retainedAdmission!.legacyConnector;
  const job = { pid: 101, birth: "fixture", startedAt: "fixture", program: external.programPath, plistDigest: external.definitionDigest };
  const config = JSON.parse(await readFile(fixture.paths.configPath, "utf8")) as CairnConfigInput;
  const answers: SetupAnswers = { version: 1, role: "member", nodeId: member.nodeId, agents: ["claude", "codex"], gatewayKinds: [],
    destination: { hostNodeId: "host", uplinkUrl: member.uplinkUrl, reviewResearchHost: member.reviewResearchHostNodeId, modelGatewayMachine: "gateway-node" } };
  const input = {
    paths: fixture.paths, context: { ...fixture.installContext, nodeProgram: process.execPath },
    manager: fixture.launchctl.manager, config, answers, receiptPath: saved.receiptPath!,
    sourceCredentialPath: fixture.source, preservedPaths: member.retainedAdmission!.preservedPaths,
    evidence: { connector: { ...job, ...legacy }, herdr: { ...job, label: external.label, plistPath: external.plistPath }, sockets: fixture.sockets },
  };
  const forward = await prepareAdoptedMemberRecord(input);
  const reverse = await prepareAdoptedMemberRecord({ ...input, answers: { ...answers, agents: ["codex", "claude"] } });
  assert.deepEqual(reverse.answers, answers);
  assert.deepEqual(reverse.record, forward.record);
  assert.deepEqual(reverse.definition, forward.definition);
  assert.equal(reverse.spec.environment?.CAIRN_INSTALLED_AGENT_KINDS, "claude,codex");

  const recordText = JSON.stringify(reverse.record);
  await writeFile(fixture.paths.recordPath, recordText);
  await writeFile(reverse.definition.path, reverse.definition.text);
  fixture.launchctl.calls.length = 0;
  const noAdmission = () => Promise.reject(new Error("rerun contacted the host"));
  const run = () => runMemberInstall({ role: "member", overwrite: false },
    { ...fixture.installContext, member: { ...fixture.installContext.member, admission: noAdmission, preflight: noAdmission } });
  const outcome = await run();
  assert.equal(outcome.status, "written", outcome.status === "refused" ? outcome.reason : "");
  assert.equal(reverse.record.antigravityPaths, undefined);
  const settled = await readFile(fixture.paths.recordPath, "utf8");
  assert.equal((JSON.parse(settled) as InstallRecord).antigravityPaths, null);
  fixture.launchctl.calls.length = 0;
  assert.equal((await run()).status, "written");
  assert.equal(fixture.launchctl.calls.some(([, verb]) => verb === "bootout" || verb === "bootstrap"), false);
  assert.equal(await readFile(fixture.paths.recordPath, "utf8"), settled);
});

void test("uninstall and interrupted receipt replay preserve adopted ownership", { skip: process.platform === "win32" }, async (testContext) => {
  const fixture = await adoptedMember(testContext, "gateway");
  const { environment } = fixture.context;
  const installRecord = await readFile(fixture.paths.recordPath, "utf8");
  const { member } = JSON.parse(installRecord) as InstallRecord;
  const protectedFiles = [fixture.source, fixture.key, fixture.ca, fixture.plistPath, fixture.legacyPlist, fixture.operatorFile, fixture.clientKey, fixture.configuredCa, fixture.knownHosts, fixture.teamCa];
  const readProtectedFiles = () => Promise.all(protectedFiles.map(path => readFile(path)));
  const original = await readProtectedFiles();
  let admission = "admitted";
  const peer = await replyPeer({ ...fixture, context: fixture.installContext }, (socket, requestId, secret) => {
    admission = "revoked";
    socket.end(JSON.stringify(signedReply(requestId, { kind: "committed", generation: 1 }, secret)) + "\n");
  });
  testContext.after(() => new Promise<void>((resolve) => peer.close(() => resolve())));
  await recordReceipt(environment, "darwin", "fixture", { kind: "launchd", label: fixture.label, plist: fixture.plistPath }, "created");
  await recordReceipt(environment, "darwin", "fixture", { kind: "launchd", label: fixture.legacy, plist: fixture.legacyPlist }, "created");
  await recordReceipt(environment, "darwin", "fixture", { kind: "folder", path: fixture.paths.logDirectory }, "created");
  await recordReceipt(environment, "darwin", "fixture", { kind: "folder", path: fixture.paths.cairnState }, "created");
  await recordReceipt(environment, "darwin", "fixture", { kind: "line", path: fixture.knownHosts, text: fixture.knownHostsLine }, "shared");
  await recordReceipt(environment, "darwin", "fixture", { kind: "git-config", key: "fixture.replay", value: "interrupted" }, "shared");
  assert.equal(await runUninstallCommand(["--yes"], { ...fixture.context, git: {
    ...fixture.context.git, read: () => Promise.reject(new Error("fixture receipt interrupted")),
  } }), 1, fixture.output.join("\n"));
  assert.ok(fixture.output.some(line => line.includes("Git setting fixture.replay could not be checked")), fixture.output.join("\n"));
  assert.equal(admission, "admitted");
  assert.ok(!fixture.output.some(line => line.includes(fixture.knownHosts) && line.includes("delete")), fixture.output.join("\n"));
  assert.deepEqual(await readProtectedFiles(), original);
  assert.ok(fixture.launchctl.loaded.has(fixture.label));
  for (const snapshot of fixture.sockets) {
    const stat = await lstat(snapshot.path, { bigint: true });
    assert.deepEqual([String(stat.dev), String(stat.ino)], [snapshot.device, snapshot.inode]);
    await rename(snapshot.path, `${snapshot.path}.stopped`);
    await new Promise<void>((resolve) => snapshot.server.close(() => resolve()));
    await rename(`${snapshot.path}.stopped`, snapshot.path);
  }
  fixture.launchctl.loaded.delete(fixture.label);
  assert.equal((JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord).retainedReplayComplete, undefined);
  const gitBytes = "[fixture]\n  replay = interrupted\n";
  await writeFile(fixture.gitConfig, gitBytes);
  const gitEnvironment = { ...environment, GIT_CONFIG_GLOBAL: fixture.gitConfig };
  const git = gitGlobalConfig(gitEnvironment, (_environment, args) => {
    assert.equal(args[2], "--get-all");
    const helper = GH_HELPER_KEYS.some(key => key === args[3]);
    return Promise.resolve({ code: 0, stdout: helper ? "!gh auth git-credential\n" : "interrupted\n" });
  });
  fixture.output.length = 0;
  assert.equal(await runUninstallCommand(["--yes"], { ...fixture.context, git }), 0, fixture.output.join("\n"));
  assert.ok(!fixture.output.some(line => line.includes("git config --global --unset-all")), fixture.output.join("\n"));
  assert.equal(await readFile(fixture.gitConfig, "utf8"), gitBytes);
  assert.equal(admission, "admitted");
  assert.deepEqual(await readProtectedFiles(), original);
  for (const { path, device, inode } of fixture.sockets) {
    const stat = await lstat(path, { bigint: true });
    assert.deepEqual([String(stat.dev), String(stat.ino)], [device, inode]);
  }
  for (const path of [fixture.paths.recordPath, fixture.paths.credentialPath, receiptPath(environment, "darwin")!]) {
    await assert.rejects(lstat(path), { code: "ENOENT" });
  }
  await writeFile(fixture.paths.recordPath, JSON.stringify({ ...JSON.parse(installRecord) as InstallRecord, retainedReplayComplete: true }));
  assert.equal(await runUninstallCommand(["--yes"], fixture.context), 0, fixture.output.join("\n"));
  const state = resolveSnapshotProducerPaths(resolveHostInstallPaths(environment, ""), "darwin");
  await mkdir(dirname(state.savedPlist), { recursive: true });
  await writeFile(state.savedPlist, await readFile(fixture.plistPath));
  await mkdir(dirname(fixture.producerKey), { recursive: true });
  await writeFile(fixture.producerKey, "retained snapshot key");
  fixture.output.length = 0;
  const dockerCalls: string[][] = [];
  const docker = { ...fixture.context.docker, run: (args: readonly string[]) => {
    dockerCalls.push([...args]);
    return Promise.resolve({ exitCode: 1, stdout: "", stderr: "" });
  } };
  assert.equal(await runUninstallCommand(["--yes"], { ...fixture.context, docker }), 0, fixture.output.join("\n"));
  assert.deepEqual(dockerCalls, []);
  assert.equal(await readFile(fixture.producerKey, "utf8"), "retained snapshot key");
  assert.ok(!fixture.output.some(line => line.includes(fixture.producerKey) && line.includes("Remove it with")), fixture.output.join("\n"));
  assert.ok(!fixture.output.some(line => line.includes(state.savedPlist) || line.includes("bootout") && line.includes(fixture.label)), fixture.output.join("\n"));
  assert.deepEqual(await readProtectedFiles(), original);
  assert.equal(fixture.output.some(line => line.includes("retained-member-ownership.json") && line.includes("Remove it with")), false, fixture.output.join("\n"));
  assert.equal(validMemberMetadata({ ...member, retainedAdmission: undefined }), false);
  const { externalHerdr } = member!;
  const [first, second] = externalHerdr!.sockets;
  for (const other of [{ ...second, url: first!.url.replace("external", "%65xternal") }, { ...first, url: second!.url }]) {
    assert.equal(validMemberMetadata({ ...member, externalHerdr: { ...externalHerdr, sockets: [first, other] } }), false);
  }
});

void test("adopted member uninstall and its rerun leave the standalone publisher running", { skip: process.platform === "win32" },
  testContext => assertStandalonePublisherKept(testContext, false));
void test("CAI-4909: uninstall after a take-over keeps the adopted member's standalone publisher", { skip: process.platform === "win32" },
  testContext => assertStandalonePublisherKept(testContext, true));

async function assertStandalonePublisherKept(testContext: TestContext, takenOver: boolean): Promise<void> {
  const fixture = await adoptedMember(testContext);
  if (takenOver) {
    const record = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
    delete record.member!.externalHerdr;
    await writeFile(fixture.paths.recordPath, JSON.stringify(record));
    // This fixture's old Herdr borrows the producer's label, so its job goes too.
    await rm(fixture.plistPath);
    fixture.launchctl.loaded.delete(fixture.label);
  }
  const paths = resolveHostInstallPaths(fixture.context.environment, "");
  const label = LEGACY_SNAPSHOT_PRODUCER_LABEL;
  const plist = join(fixture.context.agentsDirectory!, label + ".plist");
  const tools = join(paths.home, ".local", "share", "cairn", "tools");
  const entry = join(tools, "aidb-corpus", "bin", "install.mts");
  const nodeRelease = join(tools, "node-release");
  const nodeLink = join(tools, "node-current");
  const node = join(nodeLink, "bin", "node");
  await mkdir(dirname(entry), { recursive: true });
  await mkdir(join(nodeRelease, "bin"), { recursive: true });
  await symlink(nodeRelease, nodeLink);
  await writeFile(node, "fixture Node", { mode: 0o700 });
  await writeFile(entry, "fixture publisher entry");
  await mkdir(dirname(paths.publisherConfigPath), { recursive: true });
  const corpusHome = join(paths.home, ".local", "share", "aidb-corpus");
  const memberConfig = JSON.parse(await readFile(paths.configPath, "utf8")) as CairnConfigInput;
  memberConfig.paths.corpusRoot = corpusHome;
  await writeFile(paths.configPath, JSON.stringify(memberConfig));
  const remote = join(fixture.root, "remote.git");
  const config = JSON.stringify({ corpusHome, remoteUrl: remote, fetchIntervalMinutes: 5,
    freshnessWindowMinutes: 10, canonical: { host: "fixture", authoringRoot: join(fixture.root, "authoring") } }) + "\n";
  const definition = { Label: label, ProgramArguments: [node, entry], EnvironmentVariables: { HOME: paths.home } };
  await writeFile(paths.publisherConfigPath, config, { mode: 0o600 });
  await writeFile(plist, JSON.stringify(definition), { mode: 0o600 });
  fixture.launchctl.loaded.add(label);
  await recordReceipt(fixture.context.environment, "darwin", "fixture", { kind: "launchd", label, plist }, "created");
  await recordReceipt(fixture.context.environment, "darwin", "fixture", { kind: "folder", path: tools }, "created");
  await recordReceipt(fixture.context.environment, "darwin", "fixture", { kind: "file", path: await realpath(node) }, "created");
  await recordReceipt(fixture.context.environment, "darwin", "fixture", { kind: "file", path: paths.publisherConfigPath }, "created");
  const snapshot = join(corpusHome, "snapshots", "standalone");
  await mkdir(dirname(snapshot), { recursive: true });
  await writeFile(snapshot, "publisher data");
  const oldCheckout = join(paths.corpusHome, "repo");
  await mkdir(join(oldCheckout, ".git"), { recursive: true });
  await mkdir(join(corpusHome, "repo", ".git"), { recursive: true });
  const producer = resolveSnapshotProducerPaths(paths, "darwin");
  const keyBytes = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from("ssh-ed25519"), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, 7)]);
  const key = `ssh-ed25519 ${keyBytes.toString("base64")}`;
  await writeFile(producer.publicKey, key + "\n");
  await writeFile(producer.key, "fixture publisher private key");
  await mkdir(dirname(fixture.paths.keyPath), { recursive: true });
  await writeFile(fixture.paths.keyPath, "fixture publisher private key");
  await writeFile(fixture.paths.keyPath + ".pub", key + "\n");
  const nodeId = memberRequest.nodeId!;
  const title = `cairn-${nodeId}-snapshot`;
  const repository = "fixture/corpus";
  const recordedKey = { id: 4833, title, key, nodeId, role: "member", repository, createdAt: "2026-11-29T00:00:00.000Z" };
  await writeFile(deployKeyRecordPath(paths.cairnState), JSON.stringify([recordedKey]));
  await recordReceipt(fixture.context.environment, "darwin", "fixture", {
    kind: "remote", resource: "deploy-key", id: String(recordedKey.id), name: title, where: repository + "/settings/keys",
  }, "created");
  const githubCalls: string[][] = [];
  const github: GithubCall = args => {
    githubCalls.push([...args]);
    return Promise.resolve({ exitCode: 0, stdout: JSON.stringify([[{ id: recordedKey.id, title, key, read_only: true }]]) });
  };
  const uid = process.getuid!();
  const target = `gui/${uid}/${label}`;
  let redirected = false;
  let jobLoaded = true;
  const darwinPublisherTool: NonNullable<DarwinConnectorInspectionOptions["runTool"]> = (program, args, bytes) => {
    const ok = (stdout: string) => Promise.resolve({ exitCode: 0, stdout, stderr: "" });
    if (program === "/bin/launchctl") {
      assert.deepEqual(args, ["print", target]);
      if (!jobLoaded) return Promise.resolve({ exitCode: 113, stdout: "\n", stderr: "Could not find service" });
      return ok(`${target} = {\n\tpath = ${plist}\n\tprogram = ${node}\n\tpid = 7801\n\targuments = {\n\t\t${node}\n\t\t${entry}\n\t}\n\tenvironment = {\n\t\tHOME => ${paths.home}\n${redirected ? "\t\tAIDB_CORPUS_CONFIG => other.json\n" : ""}\t}\n}\n`);
    }
    if (program === "/usr/bin/ruby") return ok(`2 7801 ${uid} 1795461590 5\n${node}\n${JSON.stringify([node, entry])}\n`);
    assert.equal(program, "/usr/bin/plutil");
    assert.deepEqual(JSON.parse(bytes!.toString()), definition);
    if (args[0] === "-lint") return ok("");
    if (args[1] === "Label") return ok(label);
    if (args[1] === "ProgramArguments") return ok(JSON.stringify(definition.ProgramArguments));
    if (args[1] === "EnvironmentVariables.HOME") return ok(paths.home);
    if (args[1] === "EnvironmentVariables") return ok("HOME");
    return Promise.resolve({ exitCode: 1, stdout: "", stderr: `No value at that key path or invalid key path: ${args[1]}` });
  };
  const context = { ...fixture.context, darwinPublisherTool, github };
  redirected = true;
  assert.equal(await runUninstallCommand(["--yes"], context), 1);
  assert.ok(fixture.output.some(line => line.includes("Cannot verify standalone publisher ownership")), fixture.output.join("\n"));
  assert.ok(!fixture.output.some(line => line.includes("bootout") && line.includes(label)), fixture.output.join("\n"));
  assert.equal(await readFile(paths.publisherConfigPath, "utf8"), config);
  assert.ok(fixture.launchctl.loaded.has("cairn.connector"));
  redirected = false;
  fixture.output.length = 0;
  assert.equal(await runUninstallCommand([], { ...context, ask: () => {
    redirected = true;
    return Promise.resolve(true);
  } }), 1, fixture.output.join("\n"));
  assert.ok(fixture.output.some(line => line.includes("Standalone publisher changed during uninstall")), fixture.output.join("\n"));
  assert.ok(fixture.launchctl.loaded.has("cairn.connector"));
  redirected = false;
  const memberRecord = await readFile(fixture.paths.recordPath, "utf8");
  const conflict = JSON.parse(memberRecord) as InstallRecord;
  conflict.services[label] = { ...conflict.services["cairn.connector"]!, target: { kind: "launchd", label },
    recorded: [{ path: plist, text: JSON.stringify(definition) }] };
  await writeFile(fixture.paths.recordPath, JSON.stringify(conflict));
  fixture.output.length = 0;
  assert.equal(await runUninstallCommand(["--yes"], context), 1, fixture.output.join("\n"));
  assert.ok(fixture.output.some(line => line.includes("Standalone publisher ownership conflicts with the install record")), fixture.output.join("\n"));
  assert.ok(fixture.launchctl.loaded.has(label));
  await writeFile(fixture.paths.recordPath, memberRecord);
  for (const [name, args, loaded] of [
    ["preview", [], true], ["apply", ["--yes"], true], ["recordless rerun", ["--yes"], true], ["saved job", ["--yes"], false],
  ] as const) {
    if (name === "apply") await rm(oldCheckout, { recursive: true });
    jobLoaded = loaded;
    if (!jobLoaded) fixture.launchctl.loaded.delete(label);
    fixture.output.length = 0;
    const status = await runUninstallCommand(args, context);
    assert.ok(!fixture.output.some(line => line.includes(label) || line.includes(paths.publisherConfigPath)), fixture.output.join("\n"));
    assert.ok(!fixture.output.some(line => line.includes("GitHub deploy key") && (line.includes(title) || line.includes(key))), fixture.output.join("\n"));
    assert.equal(status, args.length === 0 ? 1 : 0, fixture.output.join("\n"));
    assert.equal(await readFile(paths.publisherConfigPath, "utf8"), config);
    assert.equal(await readFile(plist, "utf8"), JSON.stringify(definition));
    assert.equal(await readFile(snapshot, "utf8"), "publisher data");
    assert.equal(fixture.launchctl.loaded.has(label), jobLoaded);
    assert.equal(await readFile(node, "utf8"), "fixture Node", name);
    assert.equal(await readFile(entry, "utf8"), "fixture publisher entry", name);
    assert.equal(await readFile(producer.publicKey, "utf8"), key + "\n");
    if (args.length > 0) await assert.rejects(lstat(fixture.paths.recordPath), { code: "ENOENT" });
  }
  assert.ok(!fixture.launchctl.loaded.has("cairn.connector"));
  assert.deepEqual(githubCalls, []);
  const stale = JSON.parse(memberRecord) as InstallRecord;
  delete stale.member!.retainedAdmission;
  delete stale.member!.externalHerdr;
  await writeFile(fixture.paths.recordPath, JSON.stringify(stale));
  fixture.output.length = 0;
  assert.equal(await runUninstallCommand([], context), 1, fixture.output.join("\n"));
  assert.ok(!fixture.output.some(line => line.includes(label) || line.includes(paths.publisherConfigPath)), fixture.output.join("\n"));
}

void test("adopted uninstall refuses missing receipts and conflicting labels before cleanup", { skip: process.platform === "win32" }, async (testContext) => {
  const fixture = await adoptedMember(testContext);
  const originalRecord = await readFile(fixture.paths.recordPath, "utf8");
  const record = JSON.parse(originalRecord) as InstallRecord;
  const { receiptPath: receipt, member } = record;
  const bytes = await readFile(receipt!);
  for (const invalid of [undefined, "not a receipt\n"]) {
    if (invalid === undefined) await rm(receipt!);
    else await writeFile(receipt!, invalid);
    fixture.output.length = 0;
    assert.equal(await runUninstallCommand(["--yes"], fixture.context), 1, fixture.output.join("\n"));
    assert.ok(fixture.output.includes("Cannot verify the adopted member receipt."));
    assert.ok(fixture.launchctl.loaded.has("cairn.connector"));
    assert.equal(await readFile(fixture.paths.recordPath, "utf8"), originalRecord);
  }
  await writeFile(receipt!, bytes);
  fixture.output.length = 0;
  member!.externalHerdr = { ...member!.externalHerdr!, label: "cairn.connector" };
  await writeFile(fixture.paths.recordPath, JSON.stringify(record));
  assert.equal(await runUninstallCommand(["--yes"], fixture.context), 1, fixture.output.join("\n"));
  assert.match(fixture.output.join("\n"), /invalid install record|Install record.*invalid/u);
  assert.ok(fixture.launchctl.loaded.has("cairn.connector"));
  await writeFile(fixture.paths.recordPath, originalRecord);
  const mcpConfig = join(fixture.context.environment.HOME!, ".claude.json");
  await writeFile(mcpConfig, "{");
  assert.equal(await runUninstallCommand(["--yes"], fixture.context), 1, fixture.output.join("\n"));
  assert.match(fixture.output.join("\n"), /MCP server is unconfirmed/u);
  assert.deepEqual(await readFile(receipt!), bytes);
  assert.equal((JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord).retainedReplayComplete, undefined);
  await rm(mcpConfig);
  fixture.output.length = 0;
});
