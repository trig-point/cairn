import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, basename, dirname } from "node:path";
import test, { type TestContext } from "node:test";
import { buildInstallConfig, resolveHostInstallPaths } from "@cairn/contract/install-config";
import { LOCAL_OPERATOR_NAME } from "@cairn/contract";
import { ConfigPublicationError } from "@cairn/contract/config-writer";
import {
  aidbUpdate, aidbWrite, bindPublishPolicy, PUBLISH_POLICY_FILENAME, readBoundPublishPolicy, readDirectPublishAdmission, type PublishPrivacy,
} from "@cairn/corpus-core";
import { shortHostname } from "@cairn/corpus-core/corpus-write-guard";
import { createWindowsConfigWriteOperations, quote, runScript, securePrivateDirectory } from "@cairn/host-service";
import { withSharedPowerShell } from "@cairn/host-service/windows-powershell";
import { createCorpusApprovalWriter } from "../src/corpus/approval-writer.ts";
import { CanonicalCorpusApproval, rootIdentity } from "../src/corpus/publish-approval.ts";
import { windowsPublishPrivacy } from "../src/corpus/windows-publish-privacy.ts";
import { SYSTEM_DURABLE_WRITE_OPERATIONS, writeFileDurablyExclusive } from "../src/durable-write.ts";
import { CONNECTOR_TEST_HANG_CEILING_MILLISECONDS } from "./support/await-with-deadline.mts";
import { makePrivateFixtureDirectory, profileScratchParent } from "./support/native-private-fixture.mts";

const unsupported = process.platform === "win32";
const caller = { accessIdentity: "operator@cairn.invalid" };
const admitted = () => undefined;

async function fixture(context: TestContext, privacy?: PublishPrivacy) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "cairn-approval-")));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const root = join(directory, "corpus");
  await mkdir(root);
  const config = join(directory, "publisher.json");
  await writeFile(config, JSON.stringify({
    corpusHome: join(directory, "home"), canonical: { host: shortHostname(), authoringRoot: root },
    fetchIntervalMinutes: 5, freshnessWindowMinutes: 15,
  }));
  const options = { root: () => Promise.resolve(root), environment: { AIDB_CORPUS_CONFIG: config },
    ...(privacy === undefined ? {} : { privacy }) };
  const service = new CanonicalCorpusApproval(options);
  const state = await service.read(caller, admitted);
  assert.equal(state.outcome, "state");
  const request = { ...caller, saveId: randomUUID(), rootId: state.rootId, approvalRequired: false };
  const environment = options.environment;
  return { directory, root, environment, options, service, request, path: join(directory, PUBLISH_POLICY_FILENAME) };
}

void test("refuses a save bound to a different root", { skip: unsupported }, async (context) => {
  const { service, request, path, directory, root, options } = await fixture(context);
  assert.deepEqual(await service.save({ ...request, rootId: "other" }, admitted, admitted), { outcome: "wrong-root" });
  const newRoot = join(directory, "new-corpus");
  await mkdir(newRoot);
  const config = options.environment.AIDB_CORPUS_CONFIG;
  const original = await readFile(config, "utf8");
  const switched = new CanonicalCorpusApproval({ ...options, audit: (target, data, mode) => {
    const result = writeFileDurablyExclusive(target, data, mode);
    if (target.endsWith(".intent.json")) writeFileSync(config, original.replace(root, newRoot));
    return result;
  } });
  assert.deepEqual(await switched.save({ ...request, saveId: randomUUID() }, admitted, admitted), { outcome: "refused" });
  await assert.rejects(readFile(path), { code: "ENOENT" });
});

void test("preserves unsafe and unsupported policy files", { skip: unsupported }, async (context) => {
  const { service, request, path, root } = await fixture(context);
  const data = JSON.stringify({ version: 2, authoringRoot: root, approvalRequired: true });
  const target = join(root, "target.json");
  await writeFile(target, data);
  for (const setup of [() => writeFile(path, data), () => symlink(target, path)]) {
    await setup();
    assert.deepEqual(await service.save({ ...request, saveId: randomUUID() }, admitted, admitted), { outcome: "invalid-policy" });
    assert.equal(await readFile(path, "utf8"), data);
    await rm(path);
  }
});

void test("an audit intent write failure leaves the policy untouched", { skip: unsupported }, async (context) => {
  const { options, request, path, service: healthy } = await fixture(context);
  const service = new CanonicalCorpusApproval({ ...options, audit: () => ({ written: false, error: "no space" }) });
  assert.deepEqual(await service.save(request, admitted, admitted), { outcome: "audit-failed" });
  await assert.rejects(readFile(path), { code: "ENOENT" });
  const replay = new CanonicalCorpusApproval({ ...options, writes: {
    ...SYSTEM_DURABLE_WRITE_OPERATIONS,
    syncDirectory: () => { throw new Error("cannot confirm audit durability"); },
  } });
  const interrupted = { ...request, saveId: randomUUID() };
  assert.deepEqual(await replay.save(interrupted, admitted, admitted), { outcome: "unknown" });
  await assert.rejects(readFile(path), { code: "ENOENT" });
  assert.deepEqual(await healthy.save(interrupted, admitted, admitted), { outcome: "unknown" });
  assert.equal((await healthy.save(request, admitted, admitted)).outcome, "state");
  assert.deepEqual(await replay.save(request, admitted, admitted), { outcome: "unknown" });
});

void test("a save interrupted before or after commit stays unknown on replay", { skip: unsupported }, async (context) => {
  for (const commit of [false, true]) {
    const { directory, options, request, path, root, service: restarted } = await fixture(context);
    await writeFile(path, JSON.stringify({ version: 1, authoringRoot: root, approvalRequired: true }));
    const service = new CanonicalCorpusApproval({
      ...options,
      audit: (target, data, mode) => target.endsWith(".intent.json")
        ? writeFileDurablyExclusive(target, data, mode) : { written: false, error: "interrupted" },
      writes: {
        rename(from, to) {
          if (!commit) throw new Error("interrupted");
          SYSTEM_DURABLE_WRITE_OPERATIONS.rename(from, to);
        },
        syncDirectory: SYSTEM_DURABLE_WRITE_OPERATIONS.syncDirectory,
      },
    });
    assert.deepEqual(await service.save(request, admitted, admitted), { outcome: "unknown" });
    if (commit) {
      const intentName = `approval-${request.saveId}.intent.json`;
      for (const name of [PUBLISH_POLICY_FILENAME, intentName]) {
        await link(join(directory, name), join(directory, `.${name}.${randomUUID()}.tmp`));
      }
    }
    assert.deepEqual(await restarted.save(request, admitted, admitted), { outcome: "unknown" });
    assert.deepEqual(await restarted.read(caller, admitted), { outcome: "state", rootId: request.rootId, approvalRequired: !commit });
    const rollback = { ...request, saveId: randomUUID(), approvalRequired: true };
    assert.equal((await restarted.save(rollback, admitted, admitted)).outcome, "state");
    assert.deepEqual(await restarted.read(caller, admitted), { outcome: "state", rootId: request.rootId, approvalRequired: true });
  }
});

void test("restoring approval changes fresh admission and preserves the admitted create mode", { skip: unsupported }, async (context) => {
  const { directory, root, service, request, options } = await fixture(context);
  const prior = process.env.AIDB_CORPUS_CONFIG;
  process.env.AIDB_CORPUS_CONFIG = options.environment.AIDB_CORPUS_CONFIG;
  context.after(() => {
    if (prior === undefined) delete process.env.AIDB_CORPUS_CONFIG;
    else process.env.AIDB_CORPUS_CONFIG = prior;
  });
  assert.equal((await service.save(request, admitted, admitted)).outcome, "state");
  const inFlight = await readDirectPublishAdmission(root);
  const restore = { ...request, saveId: randomUUID(), approvalRequired: true };
  assert.deepEqual(await service.save(restore, admitted, admitted), { outcome: "state", rootId: request.rootId, approvalRequired: true });
  assert.equal(inFlight?.root, root);
  assert.equal(await readDirectPublishAdmission(root), undefined);
  assert.deepEqual(await service.save(request, admitted, admitted), { outcome: "state", rootId: request.rootId, approvalRequired: false });
  assert.equal(await readDirectPublishAdmission(root), undefined);
  const audit = JSON.parse(await readFile(join(directory, `approval-${restore.saveId}.outcome.json`), "utf8")) as Record<string, unknown>;
  assert.deepEqual([audit.accessIdentity, audit.root, audit.old, audit.requested, audit.outcome], [caller.accessIdentity, root, false, true, "state"]);
  assert.equal((await readdir(directory)).filter((entry) => entry.endsWith(".outcome.json")).length, 2);
});

void test("a port that cannot prove privacy blocks approval off and leaves approval on alone", { skip: unsupported }, async (context) => {
  const { root, options, service, request, path } = await fixture(context);
  const unproven: PublishPrivacy = {
    assertDirectory: () => Promise.resolve(),
    assertFile: () => Promise.resolve(),
    assertApprovalOff: () => Promise.reject(new Error("rights unproven")),
  };
  const guarded = new CanonicalCorpusApproval({ ...options, privacy: unproven });
  await writeFile(path, JSON.stringify({ version: 1, authoringRoot: root, approvalRequired: true }));
  assert.equal((await guarded.read(caller, admitted)).outcome, "state");
  assert.deepEqual(await guarded.save(request, admitted, admitted), { outcome: "refused", reason: "rights unproven" });
  assert.equal((await service.save({ ...request, saveId: randomUUID() }, admitted, admitted)).outcome, "state");
  assert.deepEqual(await guarded.read(caller, admitted), { outcome: "state", rootId: request.rootId, approvalRequired: false, unproved: "rights unproven" });
  const binding = await bindPublishPolicy(root, options.environment, unproven);
  assert.deepEqual(await readBoundPublishPolicy(binding), { kind: "invalid-policy", reason: "rights unproven" });
});

// Accepts every folder and file, so these cases run on every system without reading access lists.
const trusting = (assertApprovalOff: PublishPrivacy["assertApprovalOff"]): PublishPrivacy => ({
  assertDirectory: () => Promise.resolve(), assertFile: () => Promise.resolve(), assertApprovalOff,
});

void test("a save of approval off reads the rights no more often than it needs", async (context) => {
  let checks = 0;
  const { options, request, path, root } = await fixture(context, trusting(() => { checks += 1; return Promise.resolve(); }));
  // The exclusive writer keeps the audit files off the Windows private writer, which starts PowerShell.
  const service = new CanonicalCorpusApproval({ ...options, audit: writeFileDurablyExclusive });
  await writeFile(path, JSON.stringify({ version: 1, authoringRoot: root, approvalRequired: false }));
  checks = 0;
  assert.equal((await service.save(request, admitted, admitted)).outcome, "state");
  assert.equal(checks, 2, "off over off: the two reads already prove it");
});

void test("a policy file swapped during the rights check means approval required", async (context) => {
  let swap: () => Promise<void> = () => Promise.resolve();
  const privacy = trusting(() => swap());
  const { options, path, root } = await fixture(context, privacy);
  const contents = JSON.stringify({ version: 1, authoringRoot: root, approvalRequired: false });
  await writeFile(path, contents);
  swap = async () => {
    await writeFile(`${path}.other`, contents);
    await rename(`${path}.other`, path);
  };
  const binding = await bindPublishPolicy(root, options.environment, privacy);
  assert.deepEqual(await readBoundPublishPolicy(binding), { kind: "invalid-policy", reason: "The policy file changed" });
});

// The real owner, mode and link checks, plus a rights check the case controls.
const failingRights = (reason: string): PublishPrivacy => trusting(() => Promise.reject(new Error(reason)));

for (const reason of ["The policy directory is not private", "The rights check did not finish in time"]) {
  void test(`turning approval on needs no rights check: ${reason}`, { skip: unsupported }, async (context) => {
    const { root, options, request, path, directory } = await fixture(context);
    await writeFile(path, JSON.stringify({ version: 1, authoringRoot: root, approvalRequired: false }));
    const guarded = new CanonicalCorpusApproval({ ...options, privacy: failingRights(reason) });
    assert.deepEqual(await guarded.read(caller, admitted), { outcome: "state", rootId: request.rootId, approvalRequired: false, unproved: reason });
    const save = { ...request, approvalRequired: true };
    assert.deepEqual(await guarded.save(save, admitted, admitted), { outcome: "state", rootId: request.rootId, approvalRequired: true });
    assert.equal((await readAudit(directory, save.saveId)).old, null);
    const passing = await bindPublishPolicy(root, options.environment, trusting(() => Promise.resolve()));
    const policy = await readBoundPublishPolicy(passing);
    assert.ok(policy.kind === "valid" && policy.approvalRequired, JSON.stringify(policy));
  });
}

const brokenPolicies: ReadonlyArray<readonly [string, (path: string, root: string, directory: string) => Promise<void>]> = [
  ["damaged", (path) => writeFile(path, "{")],
  ["hard linked", async (path, root, directory) => {
    await writeFile(path, JSON.stringify({ version: 1, authoringRoot: root, approvalRequired: false }));
    await link(path, join(directory, "second"));
  }],
  ["for another root", (path, root) => writeFile(path, JSON.stringify({ version: 1, authoringRoot: join(root, "other"), approvalRequired: false }))],
];

for (const [name, damage] of brokenPolicies) {
  void test(`turning approval on replaces a policy that is ${name}`, { skip: unsupported }, async (context) => {
    const { root, service, request, path, directory } = await fixture(context);
    await damage(path, root, directory);
    const reading = await service.read(caller, admitted);
    assert.ok(reading.outcome === "state" && !reading.approvalRequired && reading.unproved !== undefined, JSON.stringify(reading));
    const off = { ...request, saveId: randomUUID() };
    assert.notEqual((await service.save(off, admitted, admitted)).outcome, "state", "off is not stored over a broken policy");
    const save = { ...request, saveId: randomUUID(), approvalRequired: true };
    assert.deepEqual(await service.save(save, admitted, admitted), { outcome: "state", rootId: request.rootId, approvalRequired: true });
    assert.equal((await readAudit(directory, save.saveId)).old, null);
    assert.deepEqual(await service.read(caller, admitted), { outcome: "state", rootId: request.rootId, approvalRequired: true });
  });
}

for (const [name, raw, shown] of [
  ["a Windows path", String.raw`Another account can change D:\homes\ann smith`, "Another account can change [path redacted]"],
  ["a macOS path", "The policy directory is not private: /Volumes/Ann Smith", "The policy directory is not private: [path redacted]"],
  ["a system error", "ENOENT: no such file or directory, lstat '/Volumes/Ann Smith/policy'", "Filesystem operation failed."],
  ["very long", "x".repeat(900), "x".repeat(200)],
  ["empty", "", "No reason was given"],
] as const) {
  void test(`the page gets a reason without host details: ${name}`, { skip: unsupported }, async (context) => {
    const privacy: PublishPrivacy = {
      assertDirectory: () => Promise.resolve(),
      assertFile: () => Promise.resolve(),
      assertApprovalOff: () => Promise.reject(new Error(raw)),
    };
    const { service, request, path, root } = await fixture(context, privacy);
    assert.deepEqual(await service.save(request, admitted, admitted), { outcome: "refused", reason: shown });
    await writeFile(path, JSON.stringify({ version: 1, authoringRoot: await realpath(root), approvalRequired: false }), { mode: 0o600 });
    const reading = await service.read(caller, admitted);
    assert.equal(reading.outcome === "state" ? reading.unproved : JSON.stringify(reading), shown);
  });
}

void test("an unsafe policy folder refuses turning approval on and says why", async (context) => {
  let safe = true;
  const privacy: PublishPrivacy = { ...trusting(() => Promise.resolve()),
    assertDirectory: () => safe ? Promise.resolve() : Promise.reject(new Error("The policy directory is unsafe")) };
  const { service, request, path } = await fixture(context, privacy);
  safe = false;
  const refused = { outcome: "refused", reason: "The policy directory is unsafe" };
  assert.deepEqual(await service.read(caller, admitted), refused);
  assert.deepEqual(await service.save({ ...request, approvalRequired: true }, admitted, admitted), refused);
  await assert.rejects(readFile(path), { code: "ENOENT" });
});

type SwitchFixture = Readonly<{
  root: string; directory: string; environment: Readonly<{ AIDB_CORPUS_CONFIG: string }>; service: CanonicalCorpusApproval;
  request: Parameters<CanonicalCorpusApproval["save"]>[0];
}>;

/** Saves the switch through the service, then writes as an agent does with the admission that follows. */
async function assertSwitchGovernsWrites(context: TestContext, fixtureUnderTest: SwitchFixture, privacy?: PublishPrivacy) {
  const { directory, environment, service, request } = fixtureUnderTest;
  const root = await realpath(fixtureUnderTest.root);
  const variables = { AIDB_CORPUS_CONFIG: environment.AIDB_CORPUS_CONFIG, CAIRN_CORPUS_WRITE_LOCK_DB: join(directory, "write-lock.db") };
  for (const [name, value] of Object.entries(variables)) {
    const prior = process.env[name];
    process.env[name] = value;
    context.after(() => {
      if (prior === undefined) delete process.env[name];
      else process.env[name] = prior;
    });
  }
  const write = async (relativePath: string) => {
    const admission = await readDirectPublishAdmission(root, privacy);
    return await aidbWrite({ relativePath, content: "# Note\n\nfirst\n", source: "mcp:test", aidbRoot: root,
      ...(admission === undefined ? {} : { directPublish: admission }) });
  };

  assert.equal((await service.save(request, admitted, admitted)).outcome, "state");
  const written = await write("notes/direct.md");
  assert.equal(written.publicationMode, "direct", written.topicWarning);
  const admission = await readDirectPublishAdmission(root, privacy);
  assert.ok(admission !== undefined);
  const updated = await aidbUpdate({ relativePath: "notes/direct.md", mode: "replace", content: "# Note\n\nsecond\n", expectedSha256: written.contentSha256,
    source: "mcp:test", aidbRoot: root, directPublish: admission });
  assert.equal("publicationMode" in updated && updated.publicationMode, "direct");
  assert.match(await readFile(join(root, "notes/direct.md"), "utf8"), /second/u);
  await assert.rejects(readdir(join(root, "_inbox")), { code: "ENOENT" });

  assert.equal((await service.save({ ...request, saveId: randomUUID(), approvalRequired: true }, admitted, admitted)).outcome, "state");
  const staged = await write("notes/waits.md");
  assert.equal(staged.publicationMode, "review");
  assert.match(staged.stagedRelativePath, /^_inbox\//u);
  await readFile(join(root, staged.stagedRelativePath), "utf8");
  await assert.rejects(readFile(join(root, "notes/waits.md")), { code: "ENOENT" });
}

void test("the saved switch decides whether an agent's write goes live", { skip: unsupported }, async (context) => {
  await assertSwitchGovernsWrites(context, await fixture(context));
});

const windowsOnly = process.platform !== "win32";
// No clock in a test: the rights check gets a signal that never fires.
const unhurried = () => windowsPublishPrivacy(() => new AbortController().signal);
async function everyoneCanChange(path: string) {
  const outcome = await runScript(undefined, "grant-everyone", `& icacls.exe ${quote(path)} /grant '*S-1-1-0:(M)' | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'icacls could not add the grant' }
Emit @{ status = 'ok' }`);
  assert.ok(!("failure" in outcome), `grant on ${path}: ${JSON.stringify(outcome)}`);
}

async function windowsFixture(context: TestContext) {
  // Folders under Temp can be changed by other accounts, so these live in the profile.
  const directory = await makePrivateFixtureDirectory("cairn-approval-windows-", profileScratchParent());
  context.after(() => rm(directory, { recursive: true, force: true }));
  const root = join(directory, "corpus");
  const above = join(directory, "above");
  const policyDirectory = join(above, "policy");
  await mkdir(root);
  await mkdir(policyDirectory, { recursive: true });
  await securePrivateDirectory(policyDirectory);
  const config = join(policyDirectory, "publisher.json");
  await writeFile(config, JSON.stringify({
    corpusHome: join(directory, "home"), canonical: { host: shortHostname(), authoringRoot: root },
    fetchIntervalMinutes: 5, freshnessWindowMinutes: 15,
  }));
  const environment = { AIDB_CORPUS_CONFIG: config };
  const options = { root: () => Promise.resolve(root), environment, privacy: unhurried() };
  const service = new CanonicalCorpusApproval(options);
  const before = await service.read(caller, admitted);
  assert.equal(before.outcome, "state", `the untouched policy folder ${policyDirectory} must be accepted`);
  const request = { ...caller, saveId: randomUUID(), rootId: before.rootId, approvalRequired: false };
  const path = join(policyDirectory, PUBLISH_POLICY_FILENAME);
  const store = (approvalRequired: boolean) => writeFile(path, JSON.stringify({ version: 1, authoringRoot: root, approvalRequired }));
  const stored = async (privacy = unhurried()) => readBoundPublishPolicy(await bindPublishPolicy(root, environment, privacy));
  return { directory, root, above, policyDirectory, options, environment, service, request, path, store, stored };
}

async function assertUnproven(stored: ReturnType<Awaited<ReturnType<typeof windowsFixture>>["stored"]>, reason: string) {
  const policy = await stored;
  assert.equal(policy.kind, "invalid-policy", `expected approval required because ${reason}`);
  assert.ok(policy.kind === "invalid-policy" && policy.reason?.startsWith(reason), `expected "${reason}", got ${JSON.stringify(policy)}`);
}

async function readAudit(directory: string, saveId: string) {
  await readFile(join(directory, `approval-${saveId}.intent.json`), "utf8");
  return JSON.parse(await readFile(join(directory, `approval-${saveId}.outcome.json`), "utf8")) as Record<string, unknown>;
}

void test("the Windows policy folder check tells apart two folders whose file numbers differ only in the last digit", async () => {
  const corpus = { dev: 1n, ino: 9_007_199_254_740_992n };
  const folders = (ino: bigint) => windowsPublishPrivacy(undefined, async () =>
    Object.assign(await lstat(tmpdir(), { bigint: true }), { dev: corpus.dev, ino }));
  await folders(corpus.ino + 1n).assertDirectory(tmpdir(), corpus);
  await assert.rejects(folders(corpus.ino).assertDirectory(tmpdir(), corpus), /^Error: The policy directory is unsafe: /u);
});

void test("two folders at one path whose file numbers differ only in the last digit get different root ids", () => {
  const at = (ino: bigint) => rootIdentity({ root: "/corpus", identity: { dev: 1n, ino } });
  assert.notEqual(at(9_007_199_254_740_992n), at(9_007_199_254_740_993n));
});

// One suite so the cases share a single PowerShell session.
void test("Windows approval policy", { skip: windowsOnly }, (suite) => withSharedPowerShell(async () => {
  await suite.test("the installed Windows approval writer reads and saves with real rights checks", async (context) => {
    const home = await makePrivateFixtureDirectory("cairn-approval-installed-", profileScratchParent());
    context.after(() => rm(home, { recursive: true, force: true }));
    const environment = { HOME: home, USERPROFILE: home };
    const nodeId = "approval-fixture";
    const paths = resolveHostInstallPaths(environment, nodeId);
    await mkdir(paths.authoringRoot, { recursive: true });
    await mkdir(dirname(paths.publisherConfigPath), { recursive: true });
    await securePrivateDirectory(dirname(paths.publisherConfigPath));
    await writeFile(paths.publisherConfigPath, JSON.stringify({
      corpusHome: paths.corpusHome, canonical: { host: shortHostname(), authoringRoot: paths.authoringRoot },
      fetchIntervalMinutes: 5, freshnessWindowMinutes: 15,
    }));
    const install = buildInstallConfig({ role: "host", nodeId, environment, browserOrigin: "http://localhost:8787", tunnelName: "fixture" });
    await mkdir(dirname(paths.configPath), { recursive: true });
    await writeFile(paths.configPath, JSON.stringify({ ...install, corpus: { canonicalNodeId: nodeId, authoringRoot: paths.authoringRoot } }));
    const writer = createCorpusApprovalWriter({ environment, stillAllowed: admitted, logPrefix: "[test]",
      windowsRightsSignal: () => AbortSignal.timeout(CONNECTOR_TEST_HANG_CEILING_MILLISECONDS) });
    const payload = { accessIdentity: LOCAL_OPERATOR_NAME };
    const reading = await writer.read(payload, admitted);
    assert.equal(reading.outcome, "state");
    assert.equal(reading.approvalRequired, true);
    const request = { ...payload, rootId: reading.rootId, saveId: randomUUID(), approvalRequired: false };
    const policyDirectory = dirname(paths.publisherConfigPath);
    const denied = { ...request, saveId: randomUUID() };
    const intent = join(policyDirectory, `approval-${denied.saveId}.intent.json`);
    const expired = new Error("Operator sign-in ended");
    const check = () => {
      if (existsSync(intent)) throw expired;
    };
    assert.deepEqual(await writer.save(denied, check, admitted), { outcome: "refused" });
    await lstat(intent);
    await assert.rejects(lstat(join(policyDirectory, PUBLISH_POLICY_FILENAME)), { code: "ENOENT" });
    const saved = { outcome: "state", rootId: reading.rootId, approvalRequired: false };
    assert.deepEqual(await writer.save(request, admitted, admitted), saved);
    assert.deepEqual(await writer.read(payload, admitted), saved);
    assert.equal((await readAudit(dirname(paths.publisherConfigPath), request.saveId)).accessIdentity, LOCAL_OPERATOR_NAME);
  });

  await suite.test("a private Windows policy saves first and changed values with both audit files", async (context) => {
    const { policyDirectory, service, request, stored } = await windowsFixture(context);
    for (const approvalRequired of [false, true]) {
      const save = { ...request, saveId: randomUUID(), approvalRequired };
      const expected = { outcome: "state", rootId: request.rootId, approvalRequired };
      assert.deepEqual(await service.save(save, admitted, admitted), expected, `save of approvalRequired=${approvalRequired}`);
      assert.deepEqual(await service.save(save, admitted, admitted), expected, "replay");
      assert.equal((await readAudit(policyDirectory, save.saveId)).requested, approvalRequired);
      const policy = await stored();
      assert.ok(policy.kind === "valid" && policy.approvalRequired === approvalRequired, `read back ${JSON.stringify(policy)}`);
    }
    assert.deepEqual((await readdir(policyDirectory)).filter((name) => name.endsWith(".tmp")), []);
  });

  await suite.test("on Windows a service given no rights check stays unsupported, while admission admits a stored off", async (context) => {
    const { root, options, environment, request, store, stored } = await windowsFixture(context);
    await store(false);
    assert.equal((await stored()).kind, "valid");
    const connectors = new CanonicalCorpusApproval({ root: options.root, environment });
    assert.deepEqual(await connectors.read(caller, admitted), { outcome: "unsupported" });
    assert.deepEqual(await connectors.save(request, admitted, admitted), { outcome: "unsupported" });
    const prior = process.env.AIDB_CORPUS_CONFIG;
    process.env.AIDB_CORPUS_CONFIG = environment.AIDB_CORPUS_CONFIG;
    context.after(() => {
      if (prior === undefined) delete process.env.AIDB_CORPUS_CONFIG;
      else process.env.AIDB_CORPUS_CONFIG = prior;
    });
    assert.equal((await readDirectPublishAdmission(root, unhurried()))?.root, root);
  });

  await suite.test("on Windows the saved switch decides whether an agent's write goes live", async (context) => {
    await assertSwitchGovernsWrites(context, await windowsFixture(context), unhurried());
  });

  await suite.test("a Windows policy another account can change is replaced by turning approval on", async (context) => {
    const { path, service, request, store, stored } = await windowsFixture(context);
    await store(false);
    await everyoneCanChange(path);
    const reading = await service.read(caller, admitted);
    assert.ok(reading.outcome === "state" && !reading.approvalRequired && reading.unproved !== undefined, JSON.stringify(reading));
    assert.deepEqual(await service.save({ ...request, approvalRequired: true }, admitted, admitted),
      { outcome: "state", rootId: request.rootId, approvalRequired: true });
    const policy = await stored();
    assert.ok(policy.kind === "valid" && policy.approvalRequired, JSON.stringify(policy));
  });

  for (const [name, interfere] of [
    ["fails", () => { throw new ConfigPublicationError("confirmed-refused", "interrupted"); }],
    ["meets a file somebody else put there", (target: string) => writeFile(target, "somebody else's file")],
  ] as const) {
    await suite.test(`turning approval on over a changeable Windows policy overwrites nothing when the new write ${name}`, async (context) => {
      const { options, path, request, store, service: healthy } = await windowsFixture(context);
      await store(false);
      await everyoneCanChange(path);
      const real = createWindowsConfigWriteOperations();
      const service = new CanonicalCorpusApproval({ ...options, windowsWrites: { ...real,
        async commitWithoutReplacing(temporary, target, baseline) {
          if (basename(target) === PUBLISH_POLICY_FILENAME) await interfere(target);
          return real.commitWithoutReplacing(temporary, target, baseline);
        },
      } });
      assert.deepEqual(await service.save({ ...request, approvalRequired: true }, admitted, admitted), { outcome: "unknown" });
      if (name === "fails") {
        await assert.rejects(readFile(path), { code: "ENOENT" });
        assert.deepEqual(await healthy.read(caller, admitted), { outcome: "state", rootId: request.rootId, approvalRequired: true });
      } else assert.equal(await readFile(path, "utf8"), "somebody else's file");
    });
  }

  await suite.test("a Windows policy file another account can change means approval required", async (context) => {
    const { path, store, stored } = await windowsFixture(context);
    await store(false);
    await everyoneCanChange(path);
    await assertUnproven(stored(), `The policy file is not private: ${path}`);
    await store(true);
    assert.equal((await stored()).kind, "valid", "rights are not asked about while approval is on");
  });

  await suite.test("a Windows folder above that another account can change means approval required", async (context) => {
    const { above, service, request, path, store, stored } = await windowsFixture(context);
    await everyoneCanChange(above);
    assert.deepEqual(await service.save(request, admitted, admitted),
      { outcome: "refused", reason: "Another account can change a folder above the policy: [path redacted]" }, `save below ${above}`);
    await assert.rejects(readFile(path), { code: "ENOENT" });
    await store(false);
    await assertUnproven(stored(), `Another account can change a folder above the policy: ${above}`);
  });

  await suite.test("a junction put above a bound Windows policy folder means approval required", async (context) => {
    const { directory, root, above, policyDirectory, environment, store } = await windowsFixture(context);
    await store(false);
    const binding = await bindPublishPolicy(root, environment, unhurried());
    const moved = join(directory, "moved");
    await rename(above, moved);
    await symlink(moved, above, "junction");
    await assertUnproven(readBoundPublishPolicy(binding), `The policy directory is not private: ${policyDirectory}`);
  });

  await suite.test("a second link to a Windows policy file means approval required", async (context) => {
    const { directory, path, store, stored } = await windowsFixture(context);
    await store(false);
    await link(path, join(directory, "second"));
    await assertUnproven(stored(), `The policy file has an unexpected hard link: ${path}`);
  });

  await suite.test("a Windows rights check that ran out of time means approval required", async (context) => {
    const { store, stored } = await windowsFixture(context);
    await store(false);
    await assertUnproven(stored(windowsPublishPrivacy(() => AbortSignal.abort())), "The rights check did not finish in time");
  });

  await suite.test("an interrupted Windows save answers unknown when the change may have landed", async (context) => {
    const { options, request, store, service: healthy } = await windowsFixture(context);
    await store(true);
    for (const landed of [false, true]) {
      const real = createWindowsConfigWriteOperations();
      const service = new CanonicalCorpusApproval({ ...options, windowsWrites: { ...real,
        async commitReplacing(temporary, target, baseline) {
          if (landed) await real.commitReplacing(temporary, target, baseline);
          throw new ConfigPublicationError(landed ? "unconfirmed" : "confirmed-refused", "interrupted");
        },
      } });
      const save = { ...request, saveId: randomUUID() };
      const expected = { outcome: landed ? "unknown" : "refused" };
      assert.deepEqual(await service.save(save, admitted, admitted), expected, `interrupted, landed=${landed}`);
      assert.deepEqual(await healthy.read(caller, admitted), { outcome: "state", rootId: request.rootId, approvalRequired: !landed });
    }
  });

  await suite.test("of two Windows saves at once only one commits", async (context) => {
    const { options, request, path, service: healthy } = await windowsFixture(context);
    for (const approvalRequired of [false, true]) {
      let arrived = 0;
      let release: () => void = () => undefined;
      const both = new Promise<void>((resolve) => { release = resolve; });
      const together = () => {
        const real = createWindowsConfigWriteOperations();
        const meet = async (target: string) => {
          if (target !== path) return;
          if (++arrived === 2) release();
          await both;
        };
        return new CanonicalCorpusApproval({ ...options, windowsWrites: { ...real,
          async commitWithoutReplacing(temporary, target, baseline) {
            await meet(target);
            return real.commitWithoutReplacing(temporary, target, baseline);
          },
          async commitReplacing(temporary, target, baseline) {
            await meet(target);
            return real.commitReplacing(temporary, target, baseline);
          },
        } });
      };
      const results = await Promise.all([together(), together()]
        // A save that stops before its commit releases the other, so the case fails instead of hanging.
      .map((service) => service.save({ ...request, saveId: randomUUID(), approvalRequired }, admitted, admitted).finally(release)));
      assert.deepEqual(results.map((result) => result.outcome).sort(), ["refused", "state"], `two saves of ${approvalRequired}`);
      assert.deepEqual(await healthy.read(caller, admitted), { outcome: "state", rootId: request.rootId, approvalRequired });
    }
  });
}));
