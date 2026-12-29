import { darwinPrivateTempDirectory } from "../../../test-support/darwin-file-fixtures.mts";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import pathModule from "node:path";
import filesystem, { chmod, link, lstat, mkdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { BACKUP_GITHUB_SSH_HOST, BACKUP_GITHUB_SSH_USER, configSchema, loadConfig, type CairnConfigInput } from "@cairn/contract/config";
import { nodeConfigWriteOperations, serializeConfig } from "@cairn/contract/config-writer";
import { buildHostInstallConfig, resolveHostInstallPaths } from "@cairn/contract/install-config";
import { createBootstrapTemplate, registerCorpusTools } from "@cairn/corpus-core";
import { resolveCorpusWriteLockPath } from "@cairn/corpus-core/backup-inputs";
import { parseCorpusConfig, shortHostname } from "@cairn/corpus-core/corpus-write-guard";
import { inspectCorpusInitialization, runCorpusCommand, type CorpusInitContext } from "../src/corpus-init.ts";
import { setupHostCorpusSteps } from "../src/setup-host-corpus.ts";
import { runSetupSteps } from "../src/setup-runner.ts";
import type { SetupAnswers } from "../src/setup-answer-schema.ts";
import { corpusGitRunner } from "../src/corpus-git.ts";
import type { GitRunner } from "../src/backup/git.ts";
import { tryTakeRunLock } from "../src/backup/run-lock.ts";
import { runBackupInit } from "../src/backup/init.ts";
import { runBackupWorker } from "../src/backup/worker.ts";
import { readStatus } from "../src/backup/status-file.ts";
import { backupBranch } from "../src/backup/format.ts";
import { parseLocalCorpusPending, writeCorpusPending } from "../src/corpus-pending.ts";
import { checkOlderCorpusInstall, LEGACY_CORPUS_CHANGED, validateLegacyCorpus } from "../src/corpus-older-install.ts";
import { checkSetupPrerequisites } from "../src/setup-prerequisite-runtime.ts";
import { runSetupCommand } from "../src/setup-command.ts";
import { verifyLegacyHostPlan } from "../src/host-install-config.ts";
import { preflightLegacyCorpus } from "../src/corpus-preflight.ts";
import { runHostInstall } from "../src/install-host.ts";
import { createCloudflareClient } from "../src/setup/cloudflare-client.ts";
import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";
import { readReceipt, receiptPath, recordReceipt } from "@cairn/contract/install-receipt";
import { footprint, unrecorded } from "./support/receipt-footprint.mts";
import { EXPLICIT_GRANT_REASON, scriptedDirectoryProtection } from "./support/scripted-directory-protection.mts";
import { linkDirectory } from "../../../test-support/symlink.mts";
import { treeBytes } from "./host-install-fixture.mts";
import { finishTests, test as sharedTest } from "./support/shared-test-powershell.mts";
import { sandbox, uninstall, put } from "./support/uninstall-fixture.mts";
import { refusePublication } from "./support/publication-refusal.mts";
import { windowsChildVariables } from "@cairn/host-service/windows-child-environment";

const REMOTE = `${BACKUP_GITHUB_SSH_USER}@${BACKUP_GITHUB_SSH_HOST}:test-owner/test-corpus.git`;
const NODE_ID = "test-host";
const CONNECTOR_LABEL = ["test", "cairn", "connector"].join(".");
const nativeOptions = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS, skip: process.platform !== "darwin" ? "native Darwin exclusive move remains unqualified on this platform" : false };
async function withLocalFixture(body: (fixture: Fixture) => Promise<void>): Promise<void> {
  await withFixture(async fixture => {
    const publisher = JSON.parse(fixture.publisherText) as Record<string, unknown>;
    delete publisher.remoteUrl;
    await writeFile(fixture.paths.publisherConfigPath, JSON.stringify(publisher));
    for (const path of [fixture.paths.keyPath, `${fixture.paths.keyPath}.pub`]) await rm(path);
    fixture.environment.PATH = join(fixture.root, "no-external-tools");
    const unavailable = () => { throw new Error("GitHub and Git are unavailable"); };
    fixture.context = { ...fixture.context, git: unavailable, knownHosts: unavailable, visibility: unavailable };
    await body(fixture);
  });
}
async function homeBytes(fixture: Fixture) {
  const paths = [...(await footprint(fixture.home)).paths].sort();
  return Promise.all(paths.map(async path => [path, (await lstat(path)).isFile() ? await readFile(path) : null]));
}

void test("local init creates the template and canonical config without GitHub, and a repeat changes no bytes", nativeOptions, () => withLocalFixture(async fixture => {
  const steps = setupHostCorpusSteps(line => fixture.output.push(line));
  assert.deepEqual(steps.map(step => step.id), ["corpus-init"]);
  assert.equal((await runSetupSteps(steps, { ...fixture.context, answers: { role: "host", nodeId: NODE_ID } as SetupAnswers }, { mode: "answers", print: line => fixture.output.push(line) })).exitCode, 0, fixture.output.join("\n"));
  await verifyLocalTemplate(fixture);
  const config = configSchema.parse(JSON.parse(await readFile(fixture.paths.configPath, "utf8")));
  assert.equal(config.corpus?.canonicalNodeId, NODE_ID);
  assert.deepEqual(config.connector?.corpusPublisher, fixture.config.connector!.corpusMcpHost);
  assert.equal(Object.hasOwn(JSON.parse(await readFile(fixture.paths.publisherConfigPath, "utf8")) as object, "remoteUrl"), false);
  assert.equal(await inspectCorpusInitialization(fixture.context), true);
  const before = await homeBytes(fixture);
  const progress: string[] = [];
  assert.equal(await runCorpusCommand(["init"], { ...fixture.context,
    progress: { isTerminal: false, write: text => { progress.push(text); } },
    progressClock: { now: () => { throw new Error("redirected clock"); }, schedule: () => { throw new Error("redirected timer"); } } }), 0);
  assert.ok(progress.includes("cairn: Completing corpus receipt: done\n"));
  assert.deepEqual(await homeBytes(fixture), before);
  const access = scriptedDirectoryProtection();
  const context = { ...fixture.context, directoryProtection: access.protection };
  assert.equal(await inspectCorpusInitialization(context), false);
  assert.equal(await runCorpusCommand(["init"], context), 0);
  assert.deepEqual(access.protectedPaths, [fixture.paths.authoringRoot]);
  access.reset({ kind: "refuse", reason: EXPLICIT_GRANT_REASON, refusal: "unsafe" });
  assert.equal(await runCorpusCommand(["init"], context), 1);
  await assert.rejects(inspectCorpusInitialization(context), /CORPUS_PATH_UNSAFE/u);
  for (const path of [fixture.paths.keyPath, fixture.paths.corpusKnownHostsPath, join(fixture.paths.authoringRoot, ".git")]) await assert.rejects(readFile(path), { code: "ENOENT" });
  await writeFile(join(fixture.paths.authoringRoot, ".snapshot.json"), "{}\n");
  await assert.rejects(inspectCorpusInitialization(fixture.context), { reason: "SNAPSHOT_MARKER_PRESENT" });
}));

async function verifyLocalTemplate(fixture: Fixture): Promise<void> {
  for (const path of ["_global/personal/.gitkeep", "_topics/.gitkeep", "_inbox/.gitkeep"]) assert.equal(await readFile(join(fixture.paths.authoringRoot, path), "utf8"), "");
  assert.equal(await readFile(join(fixture.paths.authoringRoot, "aidb-conventions.md"), "utf8"), conventionsBytes());
  const record = parseLocalCorpusPending(await readFile(fixture.paths.corpusBootstrapPath, "utf8"), createBootstrapTemplate());
  assert.equal(record.version, 3);
  assert.equal(record.completed && record.writeLockInitialized, true);
}

void test("local init refuses an unrecorded folder by path without changing its bytes", nativeOptions, () => withLocalFixture(async fixture => {
  await mkdir(fixture.paths.authoringRoot);
  await writeFile(join(fixture.paths.authoringRoot, "kept.md"), "foreign corpus bytes\n");
  const before = await homeBytes(fixture);
  assert.equal(await runCorpusCommand(["init"], fixture.context), 1);
  assert.ok(fixture.output.some(line => line.includes("CORPUS_PATH_EXISTS") && line.includes(fixture.paths.authoringRoot)));
  assert.deepEqual(await homeBytes(fixture), before);
}));

void test("local setup names an older install's corpus record and checkout, then succeeds once they are moved", nativeOptions, () => withLocalFixture(async fixture => {
  const older = { version: 2, writeLockInitialized: true, completed: true, phase: "complete", nodeId: "older-host", remote: REMOTE, root: fixture.paths.authoringRoot,
    temporary: join(fixture.paths.cairnState, ".cairn-corpus-older"), device: "1", inode: "2", template: createBootstrapTemplate(), commit: "a".repeat(40), tree: "b".repeat(40) } as const;
  await writeCorpusPending(fixture.paths.corpusBootstrapPath, older, false);
  await mkdir(join(fixture.paths.authoringRoot, ".git"), { recursive: true });
  const steps = setupHostCorpusSteps(line => fixture.output.push(line));
  const run = () => runSetupSteps(steps, { ...fixture.context, answers: { role: "host", nodeId: NODE_ID } as SetupAnswers }, { mode: "answers", print: line => fixture.output.push(line) });
  const corpusBytes = async () => (await homeBytes(fixture)).filter(([path]) => path !== join(fixture.paths.cairnState, "setup-lock.db"));
  const before = await corpusBytes();
  const refused = await run();
  assert.equal(refused.exitCode, 1);
  assert.match(refused.reason ?? "", /CORPUS_OLDER_INSTALL/u);
  for (const path of [fixture.paths.corpusBootstrapPath, fixture.paths.authoringRoot]) assert.ok(refused.reason?.includes(path), refused.reason);
  assert.deepEqual(await corpusBytes(), before);
  for (const path of [fixture.paths.corpusBootstrapPath, fixture.paths.authoringRoot]) await rename(path, `${path}.older`);
  assert.equal((await run()).exitCode, 0, fixture.output.join("\n"));
  await verifyLocalTemplate(fixture);
}));

void test("setup leaves an installed v1 corpus and its receipt unchanged and refuses lost evidence", nativeOptions, () => withLocalFixture(async fixture => {
  const { paths, context, environment } = fixture;
  for (const folder of [dirname(paths.configPath), dirname(paths.publisherConfigPath), paths.cairnState]) await chmod(folder, 0o700);
  await mkdir(paths.authoringRoot);
  await writeFile(join(paths.authoringRoot, "kept.md"), "legacy corpus bytes\n");
  const { dev, ino } = await lstat(paths.authoringRoot, { bigint: true });
  const template = { ...createBootstrapTemplate(), digest: "f".repeat(64) };
  const receipt = { version: 1, completed: true, phase: "complete", nodeId: NODE_ID, remote: REMOTE, root: paths.authoringRoot,
    temporary: join(paths.cairnState, ".cairn-corpus-older"), device: String(dev), inode: String(ino), template, commit: "a".repeat(40), tree: "b".repeat(40) };
  await writeFile(paths.corpusBootstrapPath, JSON.stringify(receipt), { mode: 0o600 });
  const config = { ...fixture.config, corpus: { ...fixture.config.corpus, canonicalNodeId: NODE_ID },
    connector: { ...fixture.config.connector!, corpusPublisher: fixture.config.connector!.corpusMcpHost! } };
  const configText = serializeConfig(config, paths.configPath);
  await writeFile(paths.configPath, configText);
  const expected = await checkOlderCorpusInstall(environment);
  assert.equal(expected?.record.version, 1);
  const legacySetup = { expected };
  const publisherText = await readFile(paths.publisherConfigPath, "utf8");
  const plan = { config, publisherText, priorConfigText: configText, priorPublisherText: publisherText };
  const guard = { environment, platform: context.platform, legacySetup };
  const savedAnswers = join(dirname(paths.configPath), "setup-answers.json");
  await writeFile(savedAnswers, "{}\n", { mode: 0o600 });
  const linkedConfig = join(dirname(paths.configPath), "config-hardlink.json");
  await link(paths.configPath, linkedConfig);
  assert.equal(await runSetupCommand([], { environment, platform: context.platform, repositoryRoot: context.repositoryRoot,
    print: context.print, docker: ABSENT_DOCKER }), 1);
  assert.equal(fixture.output.at(-1), LEGACY_CORPUS_CHANGED);
  assert.equal(await readFile(savedAnswers, "utf8"), "{}\n");
  await rm(linkedConfig);
  const protectedState = await homeBytes(fixture);
  const descriptor = { kind: "read", descriptor: { owner: "S-1-5-32-544", user: "fixture-user", readable: true,
    daclPresent: true, daclNull: false, entries: [{ type: 0, flags: 0, sid: "fixture-user", mask: 1 }] } } as const;
  const readDescriptor = () => Promise.resolve({ ...descriptor, descriptor: { ...descriptor.descriptor, owner: "fixture-user" } });
  const decisions = await Promise.allSettled([() => Promise.resolve(descriptor), () => Promise.resolve({ ...descriptor, descriptor: { ...descriptor.descriptor,
    owner: "fixture-user", entries: [...descriptor.descriptor.entries, { type: 1, flags: 0, sid: "fixture-user", mask: 2 }] } })].map(reader =>
    validateLegacyCorpus({ environment, platform: "win32" }, legacySetup,
      path => path === paths.configPath ? reader() : readDescriptor(), () => Promise.resolve(true))));
  assert.deepEqual(decisions.map(decision => decision.status), ["rejected", "rejected"]);
  assert.equal(await readFile(savedAnswers, "utf8"), "{}\n");
  await rm(savedAnswers);
  const homeAlias = join(fixture.root, "home-alias");
  await symlink(fixture.home, homeAlias, "dir");
  const inspected: string[] = [];
  assert.ok(await validateLegacyCorpus({ environment: { ...environment, HOME: homeAlias, USERPROFILE: fixture.home }, platform: "win32" },
    legacySetup, path => { inspected.push(path); return readDescriptor(); }, () => Promise.resolve(true)));
  assert.ok(inspected.includes(paths.publisherConfigPath));
  assert.ok(!inspected.some(path => path.startsWith(homeAlias)));
  await assert.rejects(validateLegacyCorpus({ environment, platform: "win32" }, legacySetup,
    path => Promise.resolve(path === paths.publisherConfigPath ? { ...descriptor, descriptor: { ...descriptor.descriptor,
      owner: "fixture-user", entries: [...descriptor.descriptor.entries, { type: 0, flags: 8, sid: "fixture-user", mask: 1 }] } } : { ...descriptor, descriptor: { ...descriptor.descriptor, owner: "fixture-user" } }),
    () => Promise.resolve(true)), { message: LEGACY_CORPUS_CHANGED });
  await assert.rejects(validateLegacyCorpus({ environment, platform: "win32" }, legacySetup,
    readDescriptor, () => Promise.resolve(false)), { message: LEGACY_CORPUS_CHANGED });
  await assert.rejects(validateLegacyCorpus({ environment: { ...environment, USERPROFILE: fixture.root }, platform: "win32" },
    legacySetup, readDescriptor, () => Promise.resolve(true)), { message: LEGACY_CORPUS_CHANGED });
  assert.deepEqual(await homeBytes(fixture), protectedState.filter(([path]) => path !== savedAnswers));
  await verifyLegacyHostPlan(guard, plan);
  const renamed = publisherText.replace(JSON.stringify(shortHostname()), JSON.stringify("renamed-host-fixture"));
  await writeFile(paths.publisherConfigPath, renamed);
  const beforeRefusal = await homeBytes(fixture);
  const exit = await runSetupCommand([], { environment, platform: context.platform, repositoryRoot: context.repositoryRoot, print: context.print, docker: ABSENT_DOCKER });
  assert.equal(exit, 1);
  await assert.rejects(checkSetupPrerequisites({ role: "host", nodeId: NODE_ID } as SetupAnswers,
    context.platform, environment, new AbortController().signal), { message: LEGACY_CORPUS_CHANGED });
  assert.deepEqual(await homeBytes(fixture), beforeRefusal);
  const renamedHost = await Promise.allSettled([verifyLegacyHostPlan(guard, { ...plan, priorPublisherText: renamed, publisherText: renamed })]);
  await writeFile(paths.publisherConfigPath, publisherText);
  const marker = join(paths.authoringRoot, ".snapshot.json");
  await writeFile(marker, "{}");
  const marked = await homeBytes(fixture);
  assert.equal(await runSetupCommand([], { environment, platform: context.platform, repositoryRoot: context.repositoryRoot, print: context.print, docker: ABSENT_DOCKER }), 1);
  assert.equal(fixture.output.at(-1), LEGACY_CORPUS_CHANGED);
  assert.deepEqual(await homeBytes(fixture), marked);
  await rm(marker);
  const protection = scriptedDirectoryProtection();
  const changedAcl = await Promise.allSettled([verifyLegacyHostPlan({ ...guard, directoryProtection: protection.protection }, plan)]);
  assert.deepEqual([renamedHost[0].status, changedAcl[0].status], ["rejected", "rejected"],
    "renamed host and root ACL changes must both refuse before config publication");
  assert.equal(await readFile(paths.configPath, "utf8"), configText);
  assert.equal(await readFile(paths.publisherConfigPath, "utf8"), publisherText);
  assert.deepEqual(protection.protectedPaths, []);
  const currentAcl = scriptedDirectoryProtection({ kind: "unchanged" });
  const validate = () => preflightLegacyCorpus({ ...context, directoryProtection: currentAcl.protection }, legacySetup);
  await validate();
  currentAcl.reset({ kind: "protect" });
  const client = createCloudflareClient(Buffer.from("fixture-token-for-legacy-corpus"), () => assert.fail("Cloudflare write escaped preflight"), undefined, undefined, validate);
  try { await assert.rejects(client.request("/zones/fixture/dns_records", { method: "POST" }), { message: LEGACY_CORPUS_CHANGED }); }
  finally { client.dispose(); }
  const windows = await runHostInstall({ role: "host", nodeId: NODE_ID, overwrite: false }, {
    repositoryRoot: context.repositoryRoot, environment: { ...environment, USERPROFILE: fixture.home }, platform: "win32", runningNodeVersion: process.version, docker: ABSENT_DOCKER,
    host: { legacySetup, windowsTokenRunner: () => Promise.resolve({ exitCode: 0, stdout: "False", stderr: "" }),
      privatePublication: () => assert.fail("Windows directory security escaped preflight") },
  }, "configuration");
  assert.deepEqual(windows, { status: "refused", reason: LEGACY_CORPUS_CHANGED });
  const changedCommand = { ...config, connector: { ...config.connector, corpusPublisher: { ...config.connector.corpusPublisher, nodePath: fixture.root } } };
  const changedRoot = { ...config, corpus: { ...config.corpus, authoringRoot: fixture.root } };
  for (const changed of [changedCommand, changedRoot]) await assert.rejects(verifyLegacyHostPlan(guard, { ...plan, config: changed }), { message: LEGACY_CORPUS_CHANGED });
  await assert.rejects(verifyLegacyHostPlan({ ...guard, legacySetup: { expected: undefined } }, plan), { message: LEGACY_CORPUS_CHANGED });
  const answers = { role: "host", nodeId: NODE_ID, agents: ["codex"], destination: { modelGatewayMachine: null } } as SetupAnswers;
  environment.CAIRN_CHECKED_PREREQUISITES = JSON.stringify({ agents: answers.agents, gateway: false });
  const signal = new AbortController().signal;
  await checkSetupPrerequisites(answers, context.platform, environment, signal);
  await assert.rejects(checkSetupPrerequisites({ ...answers, nodeId: "other" }, context.platform, environment, signal), { message: LEGACY_CORPUS_CHANGED });
  const step = setupHostCorpusSteps(context.print, legacySetup)[0]!;
  const before = await homeBytes(fixture);
  for (let attempt = 0; attempt < 2; attempt++) assert.deepEqual(await step.check({ ...context, answers }, signal), { state: "done-and-ours" });
  assert.deepEqual(await homeBytes(fixture), before);
  await writeFile(paths.corpusBootstrapPath, JSON.stringify({ ...receipt, completed: false, phase: "config" }));
  await assert.rejects(checkOlderCorpusInstall(environment), /CORPUS_OLDER_INSTALL/u);
  await rm(paths.corpusBootstrapPath);
  assert.deepEqual(await step.check({ ...context, answers }, signal), { state: "conflicting", reason: LEGACY_CORPUS_CHANGED });
  await assert.rejects(verifyLegacyHostPlan(guard, plan), { message: LEGACY_CORPUS_CHANGED });
}));

void test("local init resumes its recorded folder after an interrupted move and refuses changed ownership", nativeOptions, () => withLocalFixture(async fixture => {
  const context = { ...fixture.context, observe: (phase: string) => phase === "moved" ? Promise.reject(new Error("interrupted")) : Promise.resolve() };
  assert.equal(await runCorpusCommand(["init"], context), 1);
  assert.equal(await runCorpusCommand(["init"], { ...context, observe: (phase) => phase === "config" ? Promise.reject(new Error("interrupted config")) : Promise.resolve() }), 1);
  const document = join(fixture.paths.authoringRoot, "_global", "personal", "during-init.md");
  await writeFile(document, "A write after config publication.\n");
  await checkOlderCorpusInstall(fixture.environment);
  assert.equal(await runCorpusCommand(["init"], fixture.context), 0);
  assert.equal(await readFile(document, "utf8"), "A write after config publication.\n");
  await verifyLocalTemplate(fixture);
  const record = parseLocalCorpusPending(await readFile(fixture.paths.corpusBootstrapPath, "utf8"), createBootstrapTemplate());
  await writeFile(fixture.paths.corpusBootstrapPath, JSON.stringify({ ...record, inode: "0" }));
  const before = await homeBytes(fixture);
  assert.equal(await runCorpusCommand(["init"], fixture.context), 1);
  assert.ok(fixture.output.some(line => line.includes("CORPUS_CHECKOUT_IDENTITY_CHANGED")));
  assert.deepEqual(await homeBytes(fixture), before);
}));

void test("local init adopts a completed corpus from another node without touching its files", nativeOptions, () => withLocalFixture(async fixture => {
  assert.equal(await runCorpusCommand(["init"], fixture.context), 0);
  const record = parseLocalCorpusPending(await readFile(fixture.paths.corpusBootstrapPath, "utf8"), createBootstrapTemplate());
  await writeCorpusPending(fixture.paths.corpusBootstrapPath, { ...record, nodeId: "earlier-host" }, true);
  await writeFile(join(fixture.paths.authoringRoot, "kept.md"), "The person's corpus.\n");
  const corpusFiles = async () => Promise.all([...(await footprint(fixture.paths.authoringRoot)).paths].sort().map(async path => {
    const metadata = await lstat(path, { bigint: true });
    return [path, metadata.ino, metadata.mtimeNs, metadata.mode, metadata.isFile() ? await readFile(path) : null];
  }));
  const before = await corpusFiles();
  const lockBytes = await readFile(resolveCorpusWriteLockPath(fixture.environment));
  assert.equal(await inspectCorpusInitialization(fixture.context), false);
  const lock = await tryTakeRunLock(fixture.paths.lockPath);
  assert.equal(lock.kind, "held");
  try {
    assert.equal(await runCorpusCommand(["init"], fixture.context), 1);
    assert.equal(parseLocalCorpusPending(await readFile(fixture.paths.corpusBootstrapPath, "utf8"), createBootstrapTemplate()).nodeId, "earlier-host");
  } finally { if (lock.kind === "held") lock.lock.release(); }
  assert.equal(await runCorpusCommand(["init"], fixture.context), 0, fixture.output.join("\n"));
  assert.deepEqual(parseLocalCorpusPending(await readFile(fixture.paths.corpusBootstrapPath, "utf8"), createBootstrapTemplate()), record);
  assert.deepEqual(await corpusFiles(), before);
  assert.deepEqual(await readFile(resolveCorpusWriteLockPath(fixture.environment)), lockBytes);
  assert.equal(await inspectCorpusInitialization(fixture.context), true);
}));

void test("local init names the record, folder and old node when a kept corpus cannot be adopted", nativeOptions, () => withLocalFixture(async fixture => {
  assert.equal(await runCorpusCommand(["init"], fixture.context), 0);
  const record = parseLocalCorpusPending(await readFile(fixture.paths.corpusBootstrapPath, "utf8"), createBootstrapTemplate());
  for (const changed of [{ inode: "0" }, { root: join(fixture.home, "elsewhere") }, { completed: false, phase: "config" }] as const) {
    const kept = { ...record, nodeId: "earlier-host", ...changed };
    await writeCorpusPending(fixture.paths.corpusBootstrapPath, kept, true);
    const before = await homeBytes(fixture);
    fixture.output.length = 0;
    assert.equal(await runCorpusCommand(["init"], fixture.context), 1);
    assert.deepEqual(fixture.output, [`cairn corpus init refused: CORPUS_PENDING_IDENTITY_MISMATCH: ${fixture.paths.corpusBootstrapPath} records ${kept.root} for node earlier-host; move the record and folder away and rerun setup`]);
    assert.deepEqual(await homeBytes(fixture), before);
  }
  await writeCorpusPending(fixture.paths.corpusBootstrapPath, { ...record, nodeId: "earlier-host" }, true);
  const before = await homeBytes(fixture);
  const nativeLstat = filesystem.lstat;
  filesystem.lstat = (async (path, options) => {
    if (path === fixture.paths.authoringRoot && options?.bigint === true) throw Object.assign(new Error("EIO: fixture identity read failed"), { code: "EIO" });
    return nativeLstat(path, options);
  }) as typeof filesystem.lstat;
  syncBuiltinESMExports();
  fixture.output.length = 0;
  try { assert.equal(await runCorpusCommand(["init"], fixture.context), 1); }
  finally { filesystem.lstat = nativeLstat; syncBuiltinESMExports(); }
  assert.deepEqual(fixture.output, ["cairn corpus init refused: EIO: fixture identity read failed"]);
  assert.deepEqual(await homeBytes(fixture), before);
}));
type Fixture = {
  root: string; home: string; peer: string; paths: ReturnType<typeof resolveHostInstallPaths>;
  config: CairnConfigInput; configText: string; publisherText: string; installText: string;
  environment: NodeJS.ProcessEnv; output: string[]; calls: string[];
  context: CorpusInitContext; git: GitRunner;
};

function conventionsBytes(): string {
  let readGuide: (() => { content: readonly { text: string }[] }) | undefined;
  const server = {
    registerTool(name: string, _settings: unknown, callback: () => { content: readonly { text: string }[] }) {
      if (name === "aidb_conventions") readGuide = callback;
      return { enabled: true };
    },
    server: {
      oninitialized: undefined as (() => void) | undefined,
      getClientVersion: () => undefined,
    },
  };
  registerCorpusTools(server as unknown as Parameters<typeof registerCorpusTools>[0], { buildHash: "fixture", buildTime: "fixture", resolveReadRoot: () => Promise.reject(new Error("conventions need no corpus reads")) });
  assert.ok(readGuide);
  const text = readGuide().content[0]?.text;
  assert.ok(text);
  return `${text}\n`;
}

function git(fixture: Fixture, argumentsList: readonly string[], input?: string): Buffer {
  return execFileSync("git", [...argumentsList], { env: { ...fixture.environment, PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@localhost", GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@localhost" }, input, windowsHide: true });
}

async function withFixture(body: (fixture: Fixture) => Promise<void>): Promise<void> {
  const previousHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  const root = await realpath(await darwinPrivateTempDirectory(join(tmpdir(), "cairn-corpus-flow-")));
  const nativeJoin = pathModule.join.bind(pathModule);
  if (process.platform === "win32") {
    // OS double: the context below says "darwin", so discoverCorpusProgram (corpus-program.ts) joins bare tool names and native Windows needs the .exe.
    const directories = new Set((process.env.PATH ?? "").split(";"));
    pathModule.join = (...segments) => {
      const path = nativeJoin(...segments);
      return segments.length === 2 && directories.has(segments[0]!) && ["git", "ssh", "ssh-keygen"].includes(segments[1]!) ? `${path}.exe` : path;
    };
    syncBuiltinESMExports();
  }
  try {
    const home = join(root, "home Å space");
    const repositoryRoot = join(root, "release");
    const environment = { ...(process.platform === "win32" ? { ProgramData: process.env.ProgramData, ...windowsChildVariables(process.env), USERPROFILE: home } : {}), PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(home, "config"), XDG_STATE_HOME: join(home, "state") };
    const paths = resolveHostInstallPaths(environment, NODE_ID);
    const peer = join(root, "peer.git");
    for (const directory of [home, dirname(paths.configPath), dirname(paths.publisherConfigPath), dirname(paths.keyPath), join(repositoryRoot, "packages", "mcp", "dist")]) await mkdir(directory, { recursive: true });
    await writeFile(join(repositoryRoot, "packages", "mcp", "dist", "server.mjs"), "export {};\n");
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", paths.keyPath], { env: environment, stdio: "ignore", windowsHide: true });
    await chmod(paths.keyPath, 0o600);
    const domain = ["example", "test"].join(".");
    const base = buildHostInstallConfig({ nodeId: NODE_ID, browserOrigin: `https://browser.${domain}`, uplinkHostname: `uplink.${domain}`, tunnelName: "fixture-tunnel", reviewResearchHostNodeId: "review-host", environment, repositoryRoot, nodeProgram: process.execPath, connectorLabel: CONNECTOR_LABEL });
    const config = { ...base, corpus: { ...base.corpus, freshnessWindowMilliseconds: 98765, writeTimeoutMilliseconds: 4567 } };
    const configText = serializeConfig(config, paths.configPath);
    const publisherText = `${JSON.stringify({ corpusHome: paths.corpusHome, remoteUrl: REMOTE, fetchIntervalMinutes: 13, freshnessWindowMinutes: 37, canonical: { host: shortHostname(), authoringRoot: paths.authoringRoot } }, null, 2)}\n`;
    const installText = `${JSON.stringify({ version: 1, services: { [CONNECTOR_LABEL]: { target: { kind: "launchd", label: CONNECTOR_LABEL }, recorded: [{ path: join(root, "connector.plist"), text: "fixture service definition" }], pending: null, adopted: false, appliedDigest: "a".repeat(64) } }, pendingRestarts: [], tunnelDigest: "b".repeat(64) })}\n`;
    for (const [path, text] of [[paths.configPath, configText], [paths.publisherConfigPath, publisherText], [paths.recordPath, installText]] as const) await writeFile(path, text, { mode: 0o600 });
    const output: string[] = [];
    const calls: string[] = [];
    const nativeRun = corpusGitRunner(environment);
    const localRun: GitRunner = async (call) => {
      calls.push(call.step);
      const argumentsList = call.arguments.map((argument) =>
        (["advertisement", "remote-readback"].includes(call.step) && argument === REMOTE)
          || (call.step === "create-only-push" && argument === "origin") ? peer : argument);
      const result = await nativeRun({ ...call, arguments: argumentsList });
      if (process.platform === "win32" && result.exitCode === 0 && argumentsList.includes("--show-toplevel")) {
        return { ...result, stdout: Buffer.from(`${await realpath(result.stdout.toString("utf8").trim())}\n`) };
      }
      return result;
    };
    const context: CorpusInitContext = { environment, platform: "darwin", repositoryRoot, print: (line) => { output.push(line); }, visibility: () => Promise.resolve(401), knownHosts: () => Promise.resolve("fixture-host ssh-ed25519 fixture-public-key\n"), git: () => localRun, probeNodeVersion: () => Promise.resolve(process.version) };
    const fixture = { root, home, peer, paths, config, configText, publisherText, installText, environment, output, calls, context, git: localRun };
    git(fixture, ["-c", "init.defaultBranch=main", "init", "--bare", "--quiet", peer]);
    await body(fixture);
  } finally {
    // Native preflight changes the home inherited by later fixture children.
    for (const [name, value] of Object.entries(previousHome)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    if (process.platform === "win32") { pathModule.join = nativeJoin; syncBuiltinESMExports(); }
    await rm(root, { recursive: true, force: true });
  }
}

void test("CAI-3288 case 8: corpus init's receipt names what it writes outside install's folders, including a failed init's checkout", nativeOptions, async () => {
  await withLocalFixture(async (fixture) => {
    // Install made and recorded these before corpus init runs; the write lock's $HOME folder is outside them here.
    for (const folder of [dirname(fixture.paths.configPath), fixture.paths.cairnState]) await recordReceipt(fixture.environment, "darwin", "install-host", { kind: "folder", path: folder }, "created");
    const receiptFile = receiptPath(fixture.environment, "darwin")!;
    const before = await footprint(fixture.home);
    assert.equal(await runCorpusCommand(["init"], { ...fixture.context, observe: (phase) => phase === "preparation" ? Promise.reject(new Error("reset at preparation")) : Promise.resolve() }), 1);
    const temporary = (parseLocalCorpusPending(await readFile(fixture.paths.corpusBootstrapPath, "utf8"), createBootstrapTemplate())).temporary;
    assert.deepEqual((await readReceipt(receiptFile))?.entries.filter((entry) => entry.kind === "folder" && entry.path === temporary).map((entry) => entry.ownership), ["created"]);
    assert.equal(await runCorpusCommand(["init"], fixture.context), 0, fixture.output.join("\n"));
    const receipt = await readReceipt(receiptFile);
    assert.deepEqual(unrecorded(before, await footprint(fixture.home), receipt, receiptFile, []).map((path) => path.replace(fixture.home, "~")), []);
    // Uninstall keeps the write lock beside a kept checkout, so nothing holding it may be recorded as created.
    const lock = resolveCorpusWriteLockPath(fixture.environment);
    const holding = receipt?.entries.filter((entry) => (entry.kind === "folder" || entry.kind === "file") && (lock.startsWith(`${entry.path}${sep}`) || entry.path.startsWith(lock)));
    assert.deepEqual([...new Set(holding?.map((entry) => entry.ownership))], ["shared"]);
  });
});

function assertInitializedStore(fixture: Fixture): void {
  const database = new DatabaseSync(resolveCorpusWriteLockPath(fixture.environment), { readOnly: true });
  try {
    assert.deepEqual(database.prepare("SELECT name FROM pragma_table_info('corpus_write_lock') ORDER BY cid").all().map((row) => row.name), ["slot", "resource", "holder", "acquired_at_ms"]);
    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM corpus_write_lock").get()?.count, 0);
    assert.equal(database.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
  } finally { database.close(); }
}

void test("corpus init stops at a refused or unconfirmed config write and keeps its phase", nativeOptions, async () => {
  for (const outcome of ["confirmed-refused", "unconfirmed"] as const) {
    await withLocalFixture(async fixture => {
      const path = fixture.paths.configPath;
      const prior = await readFile(path, "utf8");
      assert.equal(await runCorpusCommand(["init"], { ...fixture.context, writeOperations: refusePublication(path, outcome) }), 1);
      assert.equal(fixture.output.at(-1), `cairn corpus init ${outcome === "unconfirmed" ? "unconfirmed" : "refused"}: ${outcome}: move at ${path}`);
      assert.equal(parseLocalCorpusPending(await readFile(fixture.paths.corpusBootstrapPath, "utf8"), createBootstrapTemplate()).phase, "moved");
      if (outcome === "confirmed-refused") assert.equal(await readFile(path, "utf8"), prior);
      assert.equal(await runCorpusCommand(["init"], fixture.context), 0, fixture.output.join("\n"));
    });
  }
});

void test("setup's corpus step stops without a read-back on an unconfirmed config write", nativeOptions, () => withLocalFixture(async fixture => {
  const path = fixture.paths.configPath;
  const corpus = setupHostCorpusSteps(line => fixture.output.push(line))[0]!;
  let checks = 0;
  const counted = { ...corpus, check: (context: Parameters<typeof corpus.check>[0], signal: AbortSignal) => { checks += 1; return corpus.check(context, signal); } };
  const result = await runSetupSteps([counted], { ...fixture.context, answers: { role: "host", nodeId: NODE_ID } as SetupAnswers, writeOperations: refusePublication(path, "unconfirmed") },
    { mode: "answers", print: line => fixture.output.push(line) });
  assert.deepEqual([result.exitCode, result.reason, checks], [1, `unconfirmed: move at ${path}`, 1]);
  assert.equal(parseLocalCorpusPending(await readFile(fixture.paths.corpusBootstrapPath, "utf8"), createBootstrapTemplate()).phase, "moved");
}));

void test("CAI-2736 A1: interrupted initialization resumes the same real store", nativeOptions, async () => {
  await withLocalFixture(async (fixture) => {
    const operations = { ...nodeConfigWriteOperations, async commitReplacing(temporary: string, destination: string) {
      if (destination === fixture.paths.corpusBootstrapPath && parseLocalCorpusPending(await readFile(temporary, "utf8"), createBootstrapTemplate()).writeLockInitialized) throw new Error("marker write interrupted");
      await nodeConfigWriteOperations.commitReplacing(temporary, destination);
    } };
    assert.equal(await runCorpusCommand(["init"], { ...fixture.context, writeOperations: operations }), 1);
    assert.match(fixture.output.at(-1)!, /marker write interrupted/u);
    assertInitializedStore(fixture);
    const before = await lstat(resolveCorpusWriteLockPath(fixture.environment), { bigint: true });
    assert.equal(parseLocalCorpusPending(await readFile(fixture.paths.corpusBootstrapPath, "utf8"), createBootstrapTemplate()).writeLockInitialized, false);
    assert.equal(await runCorpusCommand(["init"], fixture.context), 0, fixture.output.join("\n"));
    await verifyLocalTemplate(fixture);
    assertInitializedStore(fixture);
    assert.equal((await lstat(resolveCorpusWriteLockPath(fixture.environment), { bigint: true })).ino, before.ino);
  });
});

void test("CAI-2736: corpus init then backup init publishes the first backup before any corpus write", nativeOptions, async (testContext) => {
  await withFixture(async (fixture) => {
    const publisher = JSON.parse(fixture.publisherText) as Record<string, unknown>;
    delete publisher.remoteUrl;
    await writeFile(fixture.paths.publisherConfigPath, JSON.stringify(publisher));
    const corpusExit = await runCorpusCommand(["init"], fixture.context);
    assert.equal(corpusExit, 0, fixture.output.join("\n"));
    await verifyLocalTemplate(fixture);
    const backupPeer = join(fixture.root, "backup.git");
    git(fixture, ["init", "--bare", "--quiet", backupPeer]);
    const environment = { ...fixture.environment, AIDB_ROOT: fixture.paths.authoringRoot, CAIRN_BACKUP_LOCAL_REMOTE: backupPeer };
    const readNodeIdentity = async (configPath: string) => {
      const config = await loadConfig({ configPath });
      return { nodeId: config.daemon.nodeId, canonicalNodeId: config.corpus.canonicalNodeId };
    };
    const backupOutput: string[] = [];
    const initialization = await runBackupInit({ kind: "setup", role: "canonical",
      repository: `${BACKUP_GITHUB_SSH_USER}@${BACKUP_GITHUB_SSH_HOST}:test-owner/test-backup.git`,
      sshKeyPath: fixture.paths.keyPath, intervalSeconds: 3600,
    }, { environment, platform: "darwin", readNodeIdentity, knownHostsSource: fixture.context.knownHosts!,
      classifyVisibility: () => Promise.resolve("private"), keyHasNoPassphrase: () => Promise.resolve(true),
      scheduleAfter: () => () => undefined, print: (line) => backupOutput.push(line) });
    assert.equal(initialization.exitCode, 0, backupOutput.join("\n"));
    assert.ok(initialization.jobPath);
    const backupExit = await runBackupWorker({ jobPath: initialization.jobPath, environment, readNodeIdentity,
      classifyVisibility: () => Promise.resolve("private"), now: () => new Date(), reportStep: () => undefined,
      escalate: () => undefined, scheduleAfter: () => () => undefined, print: (line) => backupOutput.push(line) });
    const status = await readStatus(join(dirname(initialization.jobPath), "status.json"));
    testContext.diagnostic(JSON.stringify({ corpusExit, backupInitExit: initialization.exitCode, backupExit, status, output: backupOutput }));
    assert.equal(backupExit, 0, JSON.stringify(status));
    assert.equal(status.kind, "read");
    if (status.kind !== "read") assert.fail("first backup must record its result");
    assert.deepEqual(status.status.lastAttempt.misses, []);
    assert.ok(status.status.lastSuccess);
    const remoteCommit = git(fixture, ["ls-remote", "--refs", backupPeer, `refs/heads/${backupBranch(NODE_ID, "canonical")}`]).toString().trim().split("\t")[0];
    assert.equal(remoteCommit, status.status.lastSuccess.commit);
    await verifyLocalTemplate(fixture);
  });
});

void test("T7/T13: existing roots and early host, root and command conflicts refuse before config writes", nativeOptions, async (testContext) => {
  const invalidInputs: readonly [string, (fixture: Fixture) => Promise<void>][] = [
    ["empty-root", async (fixture) => { await mkdir(fixture.paths.authoringRoot, { recursive: true }); }],
    ["file-root", async (fixture) => { await mkdir(dirname(fixture.paths.authoringRoot), { recursive: true }); await writeFile(fixture.paths.authoringRoot, "preserve file"); }],
    ["symlink-root", async (fixture) => { await mkdir(dirname(fixture.paths.authoringRoot), { recursive: true }); await symlink(fixture.home, fixture.paths.authoringRoot); }],
    ["foreign-host", async (fixture) => { const publisher = parseCorpusConfig(fixture.publisherText); assert.ok(publisher); publisher.canonical.host = "another-host"; fixture.publisherText = JSON.stringify(publisher); await writeFile(fixture.paths.publisherConfigPath, fixture.publisherText); }],
    ["foreign-root", async (fixture) => { const publisher = parseCorpusConfig(fixture.publisherText); assert.ok(publisher); publisher.canonical.authoringRoot = join(fixture.home, "foreign-root"); fixture.publisherText = JSON.stringify(publisher); await writeFile(fixture.paths.publisherConfigPath, fixture.publisherText); }],
    ["retired-remote", async fixture => { const publisher = JSON.parse(fixture.publisherText) as Record<string, unknown>; publisher.remoteUrl = REMOTE; await writeFile(fixture.paths.publisherConfigPath, JSON.stringify(publisher)); }],
    ["wrong-command", async (fixture) => { const changed = { ...fixture.config, connector: { ...fixture.config.connector!, corpusMcpHost: { nodePath: process.execPath, serverPath: join(fixture.root, "wrong.mjs") } } }; fixture.configText = serializeConfig(changed, fixture.paths.configPath); await writeFile(fixture.paths.configPath, fixture.configText); }],
  ];
  for (const [name, alter] of invalidInputs) await withLocalFixture(async (fixture) => {
    await alter(fixture);
    assert.equal(await runCorpusCommand(["init"], fixture.context), 1, name);
    if (name === "wrong-command") assert.match(fixture.output.at(-1)!, /CORPUS_MCP_BUNDLE_INVALID/u);
    if (name === "retired-remote") assert.match(fixture.output.at(-1)!, /CORPUS_REMOTE_INIT_REMOVED/u);
    assert.equal(fixture.calls.length, 0, name);
    assert.equal(await readFile(fixture.paths.configPath, "utf8"), fixture.configText);
    testContext.diagnostic(`RED CONTROL ${name}: refusal=1 before Git, peer and installed config unchanged`);
  });
});

function barrier(): { reached: Promise<void>; wait: Promise<void>; arrive: () => void; release: () => void } {
  let arrive!: () => void;
  let release!: () => void;
  return { reached: new Promise<void>((resolve) => { arrive = resolve; }), wait: new Promise<void>((resolve) => { release = resolve; }), arrive: () => arrive(), release: () => release() };
}

void test("T12: sibling init and independent SQLite children see the install lock through preparation and readback", nativeOptions, async () => {
  await withLocalFixture(async (fixture) => {
    const advertisement = barrier();
    const readback = barrier();
    const progress: string[] = [];
    let now = 0;
    const timers = new Set<() => void>();
    const progressClock = { now: () => now, schedule: (callback: () => void) => { timers.add(callback); return () => { timers.delete(callback); }; } };
    const running = runCorpusCommand(["init"], { ...fixture.context, progressClock,
      progress: { isTerminal: true, write: text => { progress.push(text); } }, observe: async (phase) => {
      const gate = phase === "preparation" ? advertisement : phase === "config" ? readback : undefined;
      if (gate !== undefined) { gate.arrive(); await gate.wait; }
    } });
    try {
      for (const gate of [advertisement, readback]) {
        await gate.reached;
        assert.equal(timers.size, 1);
        now += 2_000;
        for (const callback of [...timers]) { timers.delete(callback); callback(); }
        assert.ok(progress.at(-1)!.includes(`${gate === advertisement ? "Preparing corpus files" : "Publishing corpus config"} (2s)`));
        const sibling = await runCorpusCommand(["init"], fixture.context);
        assert.equal(sibling, 1);
        assert.match(fixture.output.at(-1)!, /install-running/u);
        const attempt = await tryTakeRunLock(fixture.paths.lockPath);
        assert.equal(attempt.kind, "busy");
        const child = spawn(process.execPath, ["--input-type=module", "-e", "import {DatabaseSync} from 'node:sqlite'; const database=new DatabaseSync(process.argv[1]); database.exec('PRAGMA busy_timeout=0'); try {database.exec('BEGIN IMMEDIATE'); process.stdout.write('held');} catch {process.stdout.write('busy');} finally {database.close();}", fixture.paths.lockPath], { stdio: ["ignore", "pipe", "pipe"], env: fixture.environment });
        let output = "";
        child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString(); });
        await new Promise<void>((resolve, reject) => { child.once("error", reject); child.once("close", (code) => code === 0 ? resolve() : reject(new Error(`lock child exited ${code}`))); });
        assert.equal(output, "busy");
        gate.release();
      }
      assert.equal(await running, 0, fixture.output.join("\n"));
      assert.equal(timers.size, 0);
      for (const label of ["Checking corpus home", "Checking corpus inputs", "Acquiring corpus install lock", "Rechecking corpus inputs", "Checking corpus initialization", "Preparing corpus files", "Moving corpus files", "Protecting corpus directory", "Publishing corpus config", "Completing corpus initialization", "Completing corpus receipt"]) {
        assert.ok(progress.some(text => text.includes(`${label} (0s)`)), label);
      }
      const released = await tryTakeRunLock(fixture.paths.lockPath);
      assert.equal(released.kind, "held");
      if (released.kind === "held") released.lock.release();
    } finally { advertisement.release(); readback.release(); await running; }
  });
});

void sharedTest("local corpus proofs survive uninstall regardless of record validity, and intact ownership is adopted again", { skip: process.platform !== "darwin" }, async context => {
  for (const row of ["intact", "alias", "stale-digest", "unreadable"]) await sandbox(async fixture => {
    for (const path of [fixture.paths.keyPath, `${fixture.paths.keyPath}.pub`]) await rm(path);
    const publisher = JSON.parse(await readFile(fixture.paths.publisherConfigPath, "utf8")) as Record<string, unknown>;
    delete publisher.remoteUrl;
    await writeFile(fixture.paths.publisherConfigPath, JSON.stringify(publisher));
    const bundle = join(fixture.context.repositoryRoot, "packages", "mcp", "dist", "server.mjs");
    await put(bundle, "export {};\n");
    const init = { environment: fixture.context.environment, platform: "darwin" as const, repositoryRoot: fixture.context.repositoryRoot,
      probeNodeVersion: () => Promise.resolve(process.version), print: (line: string) => fixture.output.push(line) };
    assert.equal(await runCorpusCommand(["init"], init), 0, fixture.output.join("\n"));
    const configText = await readFile(fixture.paths.configPath, "utf8");
    let publisherText = await readFile(fixture.paths.publisherConfigPath, "utf8");
    const record = JSON.parse(await readFile(fixture.paths.corpusBootstrapPath, "utf8")) as { root: string; template: { digest: string }; version: number };
    if (row === "alias") {
      const alias = join(fixture.root, "state-alias");
      await linkDirectory(dirname(record.root), alias);
      publisher.canonical = { ...(publisher.canonical as object), authoringRoot: join(alias, basename(record.root)) };
      publisherText = JSON.stringify(publisher);
      await writeFile(fixture.paths.publisherConfigPath, publisherText);
    }
    if (row === "stale-digest") record.template.digest = "0".repeat(64);
    await writeFile(fixture.paths.corpusBootstrapPath, row === "unreadable" ? "{" : JSON.stringify(record), { mode: 0o600 });
    const lockPath = resolveCorpusWriteLockPath(fixture.context.environment);
    const database = new DatabaseSync(lockPath);
    database.exec("PRAGMA journal_mode=WAL; CREATE TABLE retention_probe (value TEXT); INSERT INTO retention_probe VALUES ('kept')");
    const proofs = [fixture.paths.corpusBootstrapPath, lockPath, `${lockPath}-wal`, `${lockPath}-shm`];
    try {
      const before = await Promise.all(proofs.map(path => readFile(path)));
      const corpus = await treeBytes(record.root);
      context.diagnostic(`Retention row: ${row}`);
      assert.equal(await uninstall(fixture), 0, `${row}: ${fixture.output.join("\n")}`);
      assert.deepEqual(await Promise.all(proofs.map(path => readFile(path))), before, row);
      assert.deepEqual(await treeBytes(record.root), corpus, row);
    } finally { database.close(); }
    for (const [path, text] of [[fixture.paths.configPath, configText], [fixture.paths.publisherConfigPath, publisherText]] as const) await put(path, text);
    await put(fixture.paths.recordPath, JSON.stringify({ version: 1, services: {}, pendingRestarts: [], tunnelDigest: null }));
    const beforeInit = await readFile(fixture.paths.corpusBootstrapPath);
    const valid = row === "intact" || row === "alias";
    assert.equal(await runCorpusCommand(["init"], init), valid ? 0 : 1, `${row}: ${fixture.output.join("\n")}`);
    assert.deepEqual(await readFile(fixture.paths.corpusBootstrapPath), beforeInit, row);
    if (!valid) assert.match(fixture.output.at(-1)!, /CORPUS_PENDING_INVALID|JSON/u);
    await rm(record.root, { recursive: true });
    assert.equal(await uninstall(fixture), 0, fixture.output.join("\n"));
    for (const path of proofs) await assert.rejects(lstat(path), { code: "ENOENT" }, row);
  });
});

await finishTests();
