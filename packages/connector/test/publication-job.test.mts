import assert from "node:assert/strict";
import { chmod, mkdir, readFile, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { linkDirectory } from "../../../test-support/symlink.mts";
import { randomUUID } from "node:crypto";
import type { CorpusSyncJob } from "@cairn/contract";
import { configSchema, resolveConfigFilePath, type CairnConfigInput } from "@cairn/contract/config";
import { corpusConfigPath, shortHostname } from "@cairn/corpus-core/corpus-write-guard";
import { inspectNativeFile } from "@cairn/host-service";
import { PublicationJobReader, type PublicationJobReaderOptions } from "../src/corpus/publication-job.ts";
import { makePrivateFixtureDirectory, privateFixtureTest as test } from "./support/native-private-fixture.mts";

type Fixture = Readonly<{
  root: string;
  environment: NodeJS.ProcessEnv;
  paths: PublicationJobReaderOptions["paths"];
  job: CorpusSyncJob;
  publisherConfigPath: string;
  rootPath: string;
  corpusHome: string;
  reader(overrides?: Partial<PublicationJobReaderOptions>): PublicationJobReader;
}>;

void test("reads the publication job through a linked authoring parent", async (context) => {
  const fixture = await makeFixture(context);
  const linkedParent = join(fixture.root, "linked-parent");
  await linkDirectory(dirname(fixture.rootPath), linkedParent);
  const linkedRoot = join(linkedParent, basename(fixture.rootPath));
  const identity = { ...fixture.job.identity, root: linkedRoot, metadata: join(linkedRoot, ".git") };
  const job = { ...fixture.job, identity };
  const publisher = JSON.parse(await readFile(fixture.publisherConfigPath, "utf8")) as { canonical: { authoringRoot: string } };
  publisher.canonical.authoringRoot = linkedRoot;
  await writeFile(fixture.publisherConfigPath, JSON.stringify(publisher), { mode: 0o600 });
  await writeFile(fixture.paths.jobPath, JSON.stringify(job), { mode: 0o600 });
  assert.deepEqual(await fixture.reader().readPublicationJob(), job);
});

void test("refuses a missing, empty, malformed or foreign job record by kind", async (context) => {
  const fixture = await makeFixture(context);
  const reader = fixture.reader();
  assert.deepEqual(await reader.readPublicationJob(), fixture.job);
  const foreignRemote = JSON.stringify({ ...fixture.job, identity: { ...fixture.job.identity, remote: `${fixture.job.identity.remote}-foreign` } });
  for (const [text, kind] of [["", "unreadable"], ["{", "unreadable"], ["{}", "unreadable"], [foreignRemote, "foreign"]] as const) {
    await writeFile(fixture.paths.jobPath, text, { mode: 0o600 });
    await assert.rejects(reader.readPublicationJob(), { kind });
  }
  await unlink(fixture.paths.jobPath);
  await assert.rejects(reader.readPublicationJob(), { kind: "missing" });
});

void test("CAI-2597: a canonical host whose corpus home was never created reads its job", async (context) => {
  const fixture = await makeFixture(context);
  await rm(fixture.corpusHome, { recursive: true });
  assert.deepEqual(await fixture.reader().readPublicationJob(), fixture.job);
});

void test("CAI-2597: a corpus home that is a symlink or names another directory stays foreign", async (context) => {
  await context.test("corpus home is a symlink to a real directory", async (subtest) => {
    const fixture = await makeFixture(subtest);
    const target = join(fixture.root, "linked-corpus-home");
    await mkdir(target, { mode: 0o700 });
    await rm(fixture.corpusHome, { recursive: true });
    await linkDirectory(target, fixture.corpusHome);
    await assert.rejects(fixture.reader().readPublicationJob(), { kind: "foreign" });
  });
  for (const [name, exists] of [["an existing", true], ["an absent", false]] as const) {
    await context.test(`config corpus root names ${name} directory other than the publisher's`, async (subtest) => {
      const fixture = await makeFixture(subtest);
      const otherRoot = join(fixture.root, "other-corpus-root");
      if (exists) await mkdir(otherRoot, { mode: 0o700 });
      else await rm(fixture.corpusHome, { recursive: true });
      const configPath = resolveConfigFilePath(fixture.environment);
      const config = JSON.parse(await readFile(configPath, "utf8")) as CairnConfigInput;
      await writeFile(configPath, JSON.stringify({ ...config, paths: { ...config.paths, corpusRoot: otherRoot } }), { mode: 0o600 });
      await assert.rejects(fixture.reader().readPublicationJob(), { kind: "foreign" });
    });
  }
});

void test("reports an absent state directory as missing and recovers after setup", async (context) => {
  const fixture = await makeFixture(context);
  const reader = fixture.reader();
  await rm(fixture.paths.stateDirectory, { recursive: true });
  await assert.rejects(reader.readPublicationJob(), { kind: "missing" });
  await mkdir(fixture.paths.stateDirectory, { recursive: true, mode: 0o700 });
  await writeFile(fixture.paths.jobPath, JSON.stringify(fixture.job), { mode: 0o600 });
  assert.deepEqual(await reader.readPublicationJob(), fixture.job);
});

void test("keeps unsafe state directories unreadable or foreign", async (context) => {
  await context.test("symlink: unreadable", async (subtest) => {
    const fixture = await makeFixture(subtest);
    await rm(fixture.paths.stateDirectory, { recursive: true });
    await linkDirectory(join(fixture.root, "absent-target"), fixture.paths.stateDirectory);
    await assert.rejects(fixture.reader().readPublicationJob(), { kind: "unreadable" });
  });
  await context.test("mode 0o777: foreign", { skip: process.platform === "win32" ? "Windows uses ACLs rather than POSIX modes" : false }, async (subtest) => {
    const fixture = await makeFixture(subtest);
    await chmod(fixture.paths.stateDirectory, 0o777);
    await assert.rejects(fixture.reader().readPublicationJob(), { kind: "foreign" });
  });
});

// CAI-3129: the live Oct 22 shape, a Codex sandbox SID with inherited Modify and Synchronize from a parent folder.
const SANDBOX_SID = "S-1-5-21-818880822-2565181608-2996003065-2505249232";
const trustedEntries = (user: string) => [user, "S-1-5-18", "S-1-5-32-544"].map((sid) => ({ type: 0, flags: 0x13, sid, mask: 0x1f01ff }));

void test("names a parent folder's write grant on a private directory instead of foreign", async (context) => {
  const cases = [
    { name: "metadata, inherited write", target: "metadata", sandbox: { flags: 0x13, mask: 0x1301bf }, reason: "parent-folder-access" },
    { name: "state directory, inherited write", target: "state", sandbox: { flags: 0x13, mask: 0x1301bf }, reason: "parent-folder-access" },
    { name: "metadata, explicit write", target: "metadata", sandbox: { flags: 0x03, mask: 0x1301bf }, reason: "foreign" },
    { name: "metadata, inherited traverse only", target: "metadata", sandbox: { flags: 0x13, mask: 0x100020 }, reason: "foreign" },
    { name: "metadata, inherited write but another owner", target: "metadata", sandbox: { flags: 0x13, mask: 0x1301bf }, owner: "S-1-5-21-1-2-3-4", reason: "foreign" },
  ] as const;
  for (const shape of cases) {
    await context.test(`${shape.name}: ${shape.reason}`, async (subtest) => {
      const fixture = await makeFixture(subtest);
      const target = shape.target === "metadata" ? fixture.job.identity.metadata : fixture.paths.stateDirectory;
      const reader = fixture.reader({ inspectFile: async (path, kind) => {
        const reading = await inspectNativeFile(path, kind);
        if (path !== target || reading.kind !== "read") return reading;
        const entries = [{ type: 0, sid: SANDBOX_SID, ...shape.sandbox }, ...trustedEntries(reading.user)];
        return { ...reading, owner: "owner" in shape ? shape.owner : reading.owner, private: false, accessList: { present: true, protected: false, entries } };
      } });
      await assert.rejects(reader.readPublicationJob(), { kind: shape.reason });
    });
  }
});

async function makeFixture(context: TestContext): Promise<Fixture> {
  const root = await makePrivateFixtureDirectory("cairn-corpus-sync-reader-");
  context.after(async () => await rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const configHome = join(home, ".config");
  const stateDirectory = join(home, ".local", "state", "cairn", "corpus-sync");
  const rootPath = join(root, "authoring");
  const metadataPath = join(rootPath, ".git");
  const corpusHome = join(home, "corpus-home");
  const environment: NodeJS.ProcessEnv = {
    HOME: home,
    XDG_CONFIG_HOME: configHome,
    XDG_STATE_HOME: join(home, ".local", "state"),
    AIDB_ROOT: rootPath,
  };
  await Promise.all([
    mkdir(join(configHome, "cairn"), { recursive: true, mode: 0o700 }),
    mkdir(join(configHome, "aidb-corpus"), { recursive: true, mode: 0o700 }),
    mkdir(stateDirectory, { recursive: true, mode: 0o700 }),
    mkdir(rootPath, { recursive: true, mode: 0o755 }),
    mkdir(metadataPath, { recursive: true, mode: 0o700 }),
    mkdir(corpusHome, { recursive: true, mode: 0o700 }),
  ]);
  const nodeId = "sync-node";
  const remote = join(root, "remote.git");
  const publisherConfigPath = corpusConfigPath(environment);
  const configPath = resolveConfigFilePath(environment);
  const configInput: CairnConfigInput = {
    sidecar: { bindHost: "127.0.0.1", port: 0, helloTimeoutMilliseconds: 2_000, allowedOrigins: ["https://127.0.0.1"], authToken: null },
    daemon: { baseUrl: "http://127.0.0.1:4000", stateFeedUrl: "unix:///daemon-socket", nodeId },
    lease: { ttlMilliseconds: 30_000 },
    attach: { maxQueueBytes: 262_144, stalledSendTimeoutMilliseconds: 15_000, maxFrameRingBytes: 524_288, rebaselineTimeoutMilliseconds: 5_000 },
    input: { daemonCallDeadlineMilliseconds: 2_000, maxReplyFrameBytes: 1_048_576, deliveryTimeoutMilliseconds: 30_000, pollIntervalMilliseconds: 250, observationLines: 40 },
    spawn: { startTimeoutMilliseconds: 60_000, readinessTimeoutMilliseconds: 30_000, daemonCallTimeoutMilliseconds: 10_000 },
    kill: { deadlineMilliseconds: 10_000, daemonCallTimeoutMilliseconds: 5_000 },
    feed: { heartbeatSilenceMilliseconds: 15_000, heartbeatIntervalMilliseconds: 5_000 },
    fleet: { dispatchRosterPath: join(stateDirectory, "dispatch-roster.json") },
    paths: { sessionRoot: join(home, "sessions"), corpusRoot: corpusHome },
    tunnel: { name: "cairn" },
    corpus: { canonicalNodeId: nodeId },
  };
  configSchema.parse(configInput);
  await writeFile(configPath, JSON.stringify(configInput), { mode: 0o600 });
  await writeFile(publisherConfigPath, JSON.stringify({
    corpusHome,
    remoteUrl: remote,
    fetchIntervalMinutes: 1,
    freshnessWindowMinutes: 5,
    canonical: { host: shortHostname(), authoringRoot: await realpath(rootPath) },
  }), { mode: 0o600 });
  const rootNative = await inspectNativeFile(rootPath, "directory");
  const metadataNative = await inspectNativeFile(metadataPath, "directory");
  assert.equal(rootNative.kind, "read");
  assert.equal(metadataNative.kind, "read");
  if (rootNative.kind !== "read" || metadataNative.kind !== "read") throw new Error("test fixture native directories unavailable");
  const identity: CorpusSyncJob["identity"] = {
    nodeId,
    jobId: randomUUID(),
    host: shortHostname(),
    root: await realpath(rootPath),
    remote,
    metadata: await realpath(metadataPath),
  };
  const paths = {
    stateDirectory,
    jobPath: join(stateDirectory, "job.json"),
    statusPath: join(stateDirectory, "status.json"),
    receiptPath: join(stateDirectory, "receipt.json"),
  };
  const job: CorpusSyncJob = {
    version: 1,
    identity,
    configPath,
    publisherConfigPath,
    home,
    stateDirectory,
    keyPath: join(stateDirectory, "key"),
    knownHostsPath: join(stateDirectory, "known-hosts"),
    nodeProgram: process.execPath,
    cliPath: join(home, "cairn.mjs"),
    gitProgram: "/usr/bin/git",
    sshProgram: "/usr/bin/ssh",
    pathEnvironment: process.env.PATH ?? "/usr/bin:/bin",
    scratchDirectory: join(stateDirectory, "scratch"),
    rootIdentity: rootNative.identity,
    metadataIdentity: metadataNative.identity,
    intervalSeconds: 60,
    deadlineMilliseconds: 120_000,
    service: { kind: "launchd", label: "cairn-smoke-2268-corpus-sync" },
    scratch: null,
    normalization: "git-text-eol-v1",
    author: "cairn-corpus-sync",
    email: "cairn-corpus-sync@localhost",
  };
  await writeFile(paths.jobPath, JSON.stringify(job), { mode: 0o600 });
  return {
    root, environment, paths, job, publisherConfigPath, rootPath, corpusHome,
    reader: (overrides = {}) => new PublicationJobReader({ paths, environment, nodeId, ...overrides }),
  };
}
