// These two imports come first: the first points home and state variables at scratch, the second fails the file if it did not.
import { isolatedHome } from "../../../test-support/isolated-home.mts";
import "../../../test-support/require-isolated-home.mts";
import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import { privateTempDirectory } from "../../../test-support/private-directory.mts";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { cp, lstat, mkdir, readdir, readFile, readlink, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, win32 } from "node:path";
import test from "node:test";
import { BACKUP_GITHUB_SSH_HOST, resolveFleetStatePath, type CairnConfigInput } from "@cairn/contract/config";
import { ConfigPublicationError, nodeConfigWriteOperations, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import { recordMoveOutcome, recordOpenMove } from "@cairn/contract/host-record";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { endMoveByHand } from "@cairn/contract/program-run";
import type { InstallRecord } from "../src/install-shared-types.ts";
import { flipReleaseLink, readReleaseLink, type ReleaseLinkFileSystem, type RetentionInputs } from "../src/release-link.ts";
import { LinkedInstall } from "../src/install-release-link.ts";
import { launcherSource } from "../src/launcher-source.ts";
import { pinInstallRecordWrites, runHostInstall as hostInstall } from "../src/install-host.ts";
import { applyServicePlan, digest, writeInstallRecord, type ServicePlan } from "../src/host-install-record.ts";
import { preflightCorpusBootstrapInputs } from "../src/corpus-preflight.ts";
import { runHostInstall, type HostInstallRequest, type InstallContext } from "./support/isolated-install-commands.mts";
import { requireIsolatedInstallHome } from "./support/installation-home-guard.mts";
import { HOST_STATE_CHANGED_EXIT_CODE } from "@cairn/contract/config-values";
import { HOST_CHECK_PLAN_PREFIX, HOST_STATE_CHANGED_CODE, HOST_STATE_UNVERIFIED_CODE } from "../src/host-state-snapshot.ts";
import { parseInstallArguments } from "../src/cli-main.ts";
import { runInstallCommand } from "../src/install.ts";
import { installCommandResult } from "../src/install-command-result.ts";
import { installPhases } from "../src/install-progress.ts";
import { prepareHostFixture } from "./host-install-fixture.mts";
import { createSetupHostRuntime } from "../src/setup-host-runtime.ts";
import type { SetupAnswers } from "../src/setup-answer-schema.ts";
import { field } from "./support/windows-member-fixture.mts";

const windowsOnly = { skip: process.platform === "win32" ? false : "link mode runs only on a Windows host" };
const DOMAIN = ["example", "test"].join(".");
const request: HostInstallRequest = { role: "host", nodeId: "link-host", browserOrigin: `https://browser.${DOMAIN}`, uplinkHostname: `uplink.${DOMAIN}`,
  corpusRepository: `git@${BACKUP_GITHUB_SSH_HOST}:tester/corpus.git`, reviewResearchHost: "research-node", overwrite: false };
const rerun: HostInstallRequest = { role: "host", nodeId: request.nodeId, overwrite: true };
const sha = (digit: string) => digit.repeat(40);

// Registered first: an install later points HOME at its own fixture home (preflightCorpusHome), so this checks the import.
void test("every home and state variable of this test process points into its scratch home", () => {
  for (const name of isolatedHome.variables) assert.ok(isolatedHome.inside(process.env[name] ?? ""), `${name} is ${String(process.env[name])}`);
});

type Linked = Awaited<ReturnType<typeof prepareHostFixture>> & {
  root: string; releases: string; release: (digit: string) => string; paths: ReturnType<typeof resolveHostInstallPaths>;
  /** A context that installs from release `digit`, made by copying release `a` with its own source revision. */
  from: (digit: string, host?: InstallContext["host"]) => Promise<InstallContext>;
  record: () => Promise<InstallRecord>; served: { revision?: string };
};

async function linked(body: (fixture: Linked) => Promise<void>): Promise<void> {
  const root = realpathSync.native(await privateTempDirectory(join(tmpdir(), "cairn-release-link-install-")));
  try {
    const localAppData = join(root, "local-app-data");
    const releases = join(localAppData, "Cairn", "tools", "releases");
    const release = (digit: string) => join(releases, `cairn-${sha(digit)}`);
    await mkdir(release("a"), { recursive: true });
    await mkdir(join(root, "home"));
    await writeFile(join(release("a"), ".nvmrc"), "22.23.4\n");
    const environment = { HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state"), LOCALAPPDATA: localAppData };
    const served: { revision?: string } = {};
    // The sidecar serves whatever release the link names, unless a test says otherwise.
    const servedRevision = () => Promise.resolve(served.revision ?? readFileSync(join(releases, "current", "apps", "web", "dist", "source-sha.txt"), "utf8").trim());
    const host = { servicePrefix: `cairn-sandbox-${randomUUID().slice(0, 8)}.`, servedRevision, privatePublication: () => Promise.resolve(),
      windowsKeyCheck: () => Promise.resolve(undefined), tunnelStrays: () => Promise.resolve({ outcomes: [], reported: [] }),
      // Unknown starts keep every release, so a case prunes only when it says what runs.
      releaseProcesses: () => Promise.resolve({ failure: { step: "read-job-processes", message: "not read in this case" } }) };
    const fixture = await prepareHostFixture({ docker: ABSENT_DOCKER, platform: "win32", repositoryRoot: release("a"), runningNodeVersion: "v22.23.4", environment, host });
    await writeFile(join(release("a"), "apps", "web", "dist", "source-sha.txt"), `${sha("a")}\n`);
    const paths = resolveHostInstallPaths(fixture.context.environment, request.nodeId);
    const from = async (digit: string, extra: InstallContext["host"] = {}): Promise<InstallContext> => {
      if (digit !== "a") {
        await rm(release(digit), { recursive: true, force: true });
        await cp(release("a"), release(digit), { recursive: true });
        await writeFile(join(release(digit), "apps", "web", "dist", "source-sha.txt"), `${sha(digit)}\n`);
      }
      return { ...fixture.context, repositoryRoot: release(digit), host: { ...fixture.context.host, ...extra } };
    };
    const record = async () => JSON.parse(await readFile(paths.recordPath, "utf8")) as InstallRecord;
    await body({ ...fixture, root, releases, release, paths, from, record, served });
  } finally { await rm(root, { recursive: true, force: true }); }
}

async function installed(input: HostInstallRequest, context: InstallContext): Promise<void> {
  const outcome = await runHostInstall(input, context);
  assert.equal(outcome.status, "written", outcome.status === "refused" ? outcome.reason : "");
}
const target = (fixture: Linked) => { const reading = readReleaseLink(fixture.releases); return reading.kind === "link" ? reading.target : reading.kind; };
const definitionsOf = (record: InstallRecord, name: string) => (record.services[name]?.recorded ?? []).map((definition) => definition.text).join("\n");
const serviceNamed = (record: InstallRecord, suffix: string) => Object.keys(record.services).find((name) => name.endsWith(suffix))!;

async function snapshotHome(root: string) {
  const entries = new Map<string, unknown>();
  await visit(root);
  return entries;

  async function visit(directory: string): Promise<void> {
    for (const name of (await readdir(directory)).sort()) {
      const path = join(directory, name);
      const info = await lstat(path);
      entries.set(relative(root, path), info.isSymbolicLink() ? { link: await readlink(path) } : info.isDirectory() ? "directory" : {
        size: info.size, mtime: info.mtimeMs, sha256: createHash("sha256").update(await readFile(path)).digest("hex"),
      });
      if (info.isDirectory() && !info.isSymbolicLink()) await visit(path);
    }
  }
}

void test("a staged host check plans through the canonical link without writing files or stopping tasks", windowsOnly, () => linked(async (fixture) => {
  await installed(request, await fixture.from("a"));
  const candidate = await fixture.from("b");
  const staged = join(fixture.releases, `.u-${"c".repeat(12)}`, `cairn-${sha("b")}`);
  await cp(candidate.repositoryRoot, staged, { recursive: true });
  const current = join(fixture.releases, "current");
  await unlink(current);
  const scheduler = fixture.scheduler!;
  const operations = [...scheduler.operations];
  const stopped = [...scheduler.stopped];
  const renderedRoots: string[] = [];
  const manager = { ...scheduler.manager, render: (spec: Parameters<typeof scheduler.manager.render>[0]) => {
    if (spec.target.kind === "windows-task" && spec.target.taskName.endsWith(".sidecar")) renderedRoots.push(spec.releaseLink ?? "real release");
    return scheduler.manager.render(spec);
  } };
  const before = await snapshotHome(fixture.root);
  const parsed = parseInstallArguments(["install", "--role", "host", "--check", "--overwrite"], request.nodeId);
  requireIsolatedInstallHome(candidate.environment);
  const result = installCommandResult(await runInstallCommand(parsed, { ...candidate, repositoryRoot: staged, host: { ...candidate.host, manager } }));
  const after = await snapshotHome(fixture.root);
  const changed = new Set([...before.keys(), ...after.keys()].filter(name => JSON.stringify(before.get(name)) !== JSON.stringify(after.get(name))));
  assert.deepEqual([...changed], [], "files, directories and junctions are unchanged");
  assert.deepEqual(scheduler.operations, operations);
  assert.deepEqual([...scheduler.stopped], stopped);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stdout, /Host install check passed/u);
  assert.deepEqual(renderedRoots, [current]);
}));

void test("a refused Herdr replacement leaves a missing Windows release link untouched", windowsOnly, () => linked(async fixture => {
  await installed(request, await fixture.from("a"));
  const candidate = await fixture.from("b");
  await unlink(join(fixture.releases, "current"));
  const herdr = join(fixture.root, "new-herdr.exe");
  await writeFile(herdr, "");
  const scheduler = fixture.scheduler!;
  const before = [...scheduler.operations];
  // Test contract corrected because: a host without a model gateway may replace Herdr with consent.
  const outcome = await runHostInstall({ ...rerun, herdr }, candidate);
  assert.equal(target(fixture), "missing");
  assert.equal(outcome.status, "refused");
  assert.match(outcome.reason, /--restart-herdr/u);
  assert.deepEqual(scheduler.operations, before);
}));

void test("a connector planning refusal still repairs the recorded Windows release link", windowsOnly, () => linked(async fixture => {
  await installed(request, await fixture.from("a"));
  const connector = serviceNamed(await fixture.record(), ".connector");
  const scheduler = fixture.scheduler!;
  const operations = [...scheduler.operations];
  const manager = { ...scheduler.manager, inspect: (target: Parameters<typeof scheduler.manager.inspect>[0]) =>
    target.kind === "windows-task" && target.taskName === connector
      ? Promise.resolve({ status: "unreadable" as const, name: connector, message: "Fixture connector inspection failure" })
      : scheduler.manager.inspect(target) };
  await unlink(join(fixture.releases, "current"));
  const outcome = await runHostInstall(rerun, await fixture.from("a", { manager }));
  assert.equal(outcome.status, "refused");
  assert.match(outcome.reason, /Fixture connector inspection failure/u);
  assert.equal(target(fixture), fixture.release("a"));
  assert.deepEqual(scheduler.operations, operations);
}));

void test("the host check returns the install's coded refusal for live Windows Herdr priority drift", windowsOnly, () => linked(async (fixture) => {
  await installed(request, await fixture.from("a"));
  const saved = await fixture.record();
  const name = serviceNamed(saved, ".herdr");
  const scheduler = fixture.scheduler!;
  scheduler.tasks.set(name, scheduler.tasks.get(name)!.map(definition => definition.path.startsWith("windows-task:")
    ? { ...definition, text: `${definition.text}\n${field("Task/Settings/Priority", "4")}` } : definition));
  const context = await fixture.from("a");
  const parsed = parseInstallArguments(["install", "--role", "host", "--check", "--overwrite"], request.nodeId);
  requireIsolatedInstallHome(context.environment);
  const result = installCommandResult(await runInstallCommand(parsed, context));
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /^herdr-change-needs-herdr-track \(definition-changed\): .*live Task\/Settings\/Priority/mu);
}));

void test("a first install onto the link creates it, and every definition and release field names releases\\current", windowsOnly, () => linked(async (fixture) => {
  await installed(request, await fixture.from("a"));
  const current = join(fixture.releases, "current");
  assert.equal(target(fixture), fixture.release("a"));
  const record = await fixture.record();
  for (const suffix of [".sidecar", ".connector"]) {
    const name = serviceNamed(record, suffix);
    // The fake scheduler keeps a launcher as JSON, so the link may appear with escaped separators.
    const runsFromLink = [`${current}\\packages\\`, JSON.stringify(`${current}\\packages\\`).slice(1, -1)].some((spelling) => definitionsOf(record, name).includes(spelling));
    assert.ok(runsFromLink, `${name} does not run from the link`);
    assert.ok(definitionsOf(record, name).includes('"releaseLink"'), `${name} launcher does not resolve the link at start`);
    assert.ok(!definitionsOf(record, name).includes(`cairn-${sha("a")}`), `${name} names the real release`);
    assert.equal(record.services[name]?.startedRelease, fixture.release("a"));
  }
  const config = JSON.parse(await readFile(fixture.paths.configPath, "utf8")) as CairnConfigInput;
  assert.equal(config.sidecar.webBuildDirectory, join(current, "apps", "web", "dist"));
  assert.equal(config.connector?.corpusMcpHost?.serverPath, join(current, "packages", "mcp", "dist", "server.mjs"));
  assert.equal(record.releaseRoot, current);
  assert.deepEqual({ ...record.releaseLink, flips: record.releaseLink?.flips.map(({ from, to }) => ({ from, to })) },
    { lastGood: fixture.release("a"), intended: null, launcherPin: fixture.release("a"), flips: [{ from: null, to: fixture.release("a") }] });
}));

/** Setup's order: host config writes the release fields, corpus init checks them, and only then does the services stage flip. */
async function corpusAfterHostConfig(context: InstallContext): Promise<string> {
  const configured = await runHostInstall(rerun, context, "configuration");
  assert.equal(configured.status, "written", configured.status === "refused" ? configured.reason : "");
  try {
    await preflightCorpusBootstrapInputs({ environment: context.environment, platform: context.platform, repositoryRoot: context.repositoryRoot, print: () => undefined,
      probeNodeVersion: () => Promise.resolve(process.version) });
    return "accepted";
  } catch (error) { return error instanceof Error ? error.message : String(error); }
}

void test("corpus init accepts a release field naming the link before the link exists, and on an upgrade before it flips", windowsOnly, () => linked(async (fixture) => {
  const first = await runHostInstall({ ...request }, await fixture.from("a"), "configuration");
  assert.equal(first.status, "written", first.status === "refused" ? first.reason : "");
  assert.equal(target(fixture), "missing");
  assert.equal(await corpusAfterHostConfig(await fixture.from("a")), "accepted", "a fresh host has no link yet");
  await installed(rerun, await fixture.from("a"));
  assert.equal(await corpusAfterHostConfig(await fixture.from("b")), "accepted", "the link still names release a");
  assert.equal(target(fixture), fixture.release("a"));
  // In link mode the field must name the link; a real release path is refused even when it is this release.
  const config = JSON.parse(await readFile(fixture.paths.configPath, "utf8")) as CairnConfigInput;
  config.connector!.corpusMcpHost!.serverPath = join(fixture.release("b"), "packages", "mcp", "dist", "server.mjs");
  await writeFile(fixture.paths.configPath, JSON.stringify(config, null, 2));
  const contextB = await fixture.from("b");
  await assert.rejects(preflightCorpusBootstrapInputs({ environment: contextB.environment, platform: contextB.platform, repositoryRoot: contextB.repositoryRoot,
    print: () => undefined, probeNodeVersion: () => Promise.resolve(process.version) }), /CORPUS_MCP_BUNDLE_INVALID/u);
}));

void test("a second release flips the link, restarts the sidecar, and a skipped service keeps the release it started from", windowsOnly, () => linked(async (fixture) => {
  await installed(request, await fixture.from("a"));
  const before = await fixture.record();
  const connector = serviceNamed(before, ".connector"), sidecar = serviceNamed(before, ".sidecar");
  await installed(rerun, await fixture.from("b"));
  const after = await fixture.record();
  assert.equal(target(fixture), fixture.release("b"));
  assert.equal(after.services[sidecar]?.startedRelease, fixture.release("b"));
  assert.equal(after.services[connector]?.startedRelease, fixture.release("a"), "an unchanged connector is skipped and still runs release a");
  assert.equal(definitionsOf(after, sidecar), definitionsOf(before, sidecar), "a new release changes no definition");
  assert.deepEqual(after.releaseLink?.flips.map(({ from, to }) => [from, to]), [[null, fixture.release("a")], [fixture.release("a"), fixture.release("b")]]);
  assert.equal(after.releaseLink?.lastGood, fixture.release("b"));
  await installed(rerun, await fixture.from("a"));
  assert.equal(target(fixture), fixture.release("a"), "the older release's own installer points the link back at itself");
  assert.equal((await fixture.record()).releaseLink?.lastGood, fixture.release("a"));
}));

void test("a failure after the flip points the link back, and the next install replaces what started from the failed release", windowsOnly, () => linked(async (fixture) => {
  await installed(request, await fixture.from("a"));
  const failed = await runHostInstall(rerun, await fixture.from("b", { readiness: () => Promise.resolve({ ready: false, reason: "sidecar never answered" }) }));
  assert.equal(failed.status, "refused");
  assert.equal(target(fixture), fixture.release("a"));
  const record = await fixture.record();
  const sidecar = serviceNamed(record, ".sidecar");
  assert.equal(record.releaseLink?.intended, fixture.release("b"));
  assert.equal(record.releaseLink?.lastGood, fixture.release("a"));
  assert.deepEqual(record.releaseLink?.flips.slice(-2).map(({ from, to }) => [from, to]), [[fixture.release("a"), fixture.release("b")], [fixture.release("b"), fixture.release("a")]]);
  assert.ok(record.pendingRestarts.includes(sidecar), "the sidecar started from release b is pending");
  assert.equal(record.services[sidecar]?.startedRelease, fixture.release("b"));
  await installed(rerun, await fixture.from("a"));
  const repaired = await fixture.record();
  assert.equal(repaired.services[sidecar]?.startedRelease, fixture.release("a"), "the sidecar is replaced back onto release a");
  assert.equal(repaired.releaseLink?.intended, null);
}));

void test("a throw after the flip also points the link back", windowsOnly, () => linked(async (fixture) => {
  await installed(request, await fixture.from("a"));
  const failed = await runHostInstall(rerun, await fixture.from("b", { readiness: () => Promise.reject(new Error("readiness crashed")) }));
  assert.equal(failed.status, "refused");
  assert.equal(target(fixture), fixture.release("a"));
  assert.equal((await fixture.record()).releaseLink?.intended, fixture.release("b"));
}));

void test("after an install that never finished, services started from its release are replaced even when nothing else changed", windowsOnly, () => linked(async (fixture) => {
  await installed(request, await fixture.from("a"));
  await installed(rerun, await fixture.from("b"));
  // As an install interrupted after applying would leave it: the link and the sidecar on b, the intent never cleared.
  const interrupted = await fixture.record();
  await writeFile(fixture.paths.recordPath, JSON.stringify({ ...interrupted, releaseLink: { ...interrupted.releaseLink!, intended: fixture.release("b") } }));
  const sidecar = serviceNamed(interrupted, ".sidecar"), connector = serviceNamed(interrupted, ".connector");
  fixture.scheduler!.operations.length = 0;
  await installed(rerun, await fixture.from("b"));
  assert.ok(fixture.scheduler!.operations.includes(`replace ${sidecar}`), fixture.scheduler!.operations.join(", "));
  assert.ok(!fixture.scheduler!.operations.includes(`replace ${connector}`), "the connector still runs release a and is left alone");
  assert.equal((await fixture.record()).releaseLink?.intended, null);
}));

void test("a sidecar serving another revision fails the install and points the link back", windowsOnly, () => linked(async (fixture) => {
  await installed(request, await fixture.from("a"));
  fixture.served.revision = sha("a");
  const phases: string[] = [];
  const outcome = await runHostInstall(rerun, { ...await fixture.from("b"), phases: { mark: (label) => { phases.push(label); }, end: () => undefined } });
  assert.equal(outcome.status, "refused");
  assert.match(outcome.status === "refused" ? outcome.reason : "", new RegExp(`serves ${sha("a")}, not ${sha("b")}`, "u"));
  assert.ok(phases.includes("checking the served release"), "the served-revision read runs under the install's progress line");
  assert.equal(target(fixture), fixture.release("a"));
  assert.equal((await fixture.record()).releaseLink?.lastGood, fixture.release("a"));
}));

void test("a missing link is put back from the record before planning", windowsOnly, () => linked(async (fixture) => {
  await installed(request, await fixture.from("a"));
  await installed(rerun, await fixture.from("b"));
  await rm(join(fixture.releases, "current"));
  await installed(rerun, await fixture.from("b"));
  assert.equal(target(fixture), fixture.release("b"));
  assert.equal((await fixture.record()).releaseLink?.flips.length, 2, "putting the link back is not a new switch");
}));

void test("a link moved outside an install is recorded as a switch before the install flips it", windowsOnly, () => linked(async (fixture) => {
  await installed(request, await fixture.from("a"));
  await fixture.from("b");
  await rm(join(fixture.releases, "current"));
  await symlink(fixture.release("b"), join(fixture.releases, "current"), "junction");
  await installed(rerun, await fixture.from("a"));
  assert.deepEqual((await fixture.record()).releaseLink?.flips.map(({ from, to }) => [from, to]),
    [[null, fixture.release("a")], [fixture.release("a"), fixture.release("b")], [fixture.release("b"), fixture.release("a")]]);
}));

void test("a real folder at releases\\current refuses before any write", windowsOnly, () => linked(async (fixture) => {
  await mkdir(join(fixture.releases, "current", "kept"), { recursive: true });
  const outcome = await runHostInstall(request, await fixture.from("a"));
  assert.equal(outcome.status, "refused");
  assert.match(outcome.status === "refused" ? outcome.reason : "", /Refusing to replace a real folder/u);
  await assert.rejects(lstat(fixture.paths.configPath), { code: "ENOENT" });
  assert.equal((await lstat(join(fixture.releases, "current", "kept"))).isDirectory(), true);
}));

/** A relay host for the D8 cases: release a carries the relay; `capable` says whether a release reads the v2 fleet store. */
async function relayHost(fixture: Linked) {
  const gateway = { modelGatewayMachine: "gateway-machine", relayHostname: `relay.${DOMAIN}`, modelGatewayKinds: ["claude"] as const };
  const credentials = join(fixture.root, "tunnel-credentials.json");
  await writeFile(credentials, "");
  const relayRoot = join(fixture.release("a"), "packages", "model-relay");
  await mkdir(join(relayRoot, "dist"), { recursive: true });
  await writeFile(join(relayRoot, "package.json"), JSON.stringify({ name: "@cairn/model-relay", bin: { "cairn-model-relay": "dist/bin.js" } }));
  await writeFile(join(relayRoot, "dist", "bin.js"), "model relay fixture v1\n");
  return {
    first: { ...request, ...gateway, tunnelId: randomUUID(), tunnelCredentialsFile: credentials },
    capable: async (digit: string, relay: boolean) => {
      await writeFile(join(fixture.release(digit), "SOURCE_SHA.txt"), `${sha(digit)}\n`);
      await writeFile(join(fixture.release(digit), "BUILD_CAPABILITIES.json"), JSON.stringify({ build: sha(digit), relay: relay ? ["registry-v2"] : [], sidecar: [] }));
    },
    /** Moves the fleet to the v2 store, which only a capable release can read; returns the relay port the next install changes. */
    storeV2: async () => {
      const config = JSON.parse(await readFile(fixture.paths.configPath, "utf8")) as CairnConfigInput;
      config.sidecar.fleet!.machines = [{ ...config.sidecar.fleet!.machines[0]!, role: "member" }];
      await writeFile(fixture.paths.configPath, JSON.stringify(config, null, 2));
      const statePath = resolveFleetStatePath(config.sidecar.fleet?.statePath, fixture.context.environment);
      await mkdir(join(statePath, ".."), { recursive: true });
      await writeFile(statePath, JSON.stringify({ version: 2, generation: 1, admitted: [], revokedHashes: [] }));
      return config.modelRelay!.port;
    },
  };
}

void test("a restored definition naming the link is checked against the release the link is pointed back at", windowsOnly, () => linked(async (fixture) => {
  const host = await relayHost(fixture);
  // Release c starts the relay and can read the v2 store; release a skips it and cannot.
  const contextC = await fixture.from("c");
  await host.capable("c", true);
  await installed(host.first, contextC);
  await host.capable("a", false);
  await installed(rerun, await fixture.from("a"));
  const record = await fixture.record();
  const relay = serviceNamed(record, ".relay");
  assert.equal(record.services[relay]?.startedRelease, fixture.release("c"), "release a skipped the relay");
  const port = await host.storeV2();
  const contextB = await fixture.from("b");
  await host.capable("b", true);
  fixture.launchctl.bootstrapOnceFailures.add(relay);
  const outcome = await runHostInstall({ ...rerun, relayPort: port + 1 }, contextB);
  assert.equal(outcome.status, "refused");
  assert.match(outcome.status === "refused" ? outcome.reason : "", /Rollback target can't read the v2 fleet store/u);
  assert.equal(target(fixture), fixture.release("b"), "a refused rollback never points the link at the rejected release");
}));

void test("with no flip, a restored definition is checked against the release the link stays on", windowsOnly, () => linked(async (fixture) => {
  const host = await relayHost(fixture);
  await host.capable("a", false);
  await installed(host.first, await fixture.from("a"));
  // Release b replaces the relay, then fails readiness: the link goes back to a, and the relay's started release is b.
  const contextB = await fixture.from("b", { readiness: () => Promise.resolve({ ready: false, reason: "sidecar never answered" }) });
  await host.capable("b", true);
  await writeFile(join(fixture.release("b"), "packages", "model-relay", "dist", "bin.js"), "model relay fixture v2\n");
  assert.equal((await runHostInstall(rerun, contextB)).status, "refused");
  const relay = serviceNamed(await fixture.record(), ".relay");
  assert.equal((await fixture.record()).services[relay]?.startedRelease, fixture.release("b"));
  assert.equal(target(fixture), fixture.release("a"));
  const port = await host.storeV2();
  fixture.launchctl.bootstrapOnceFailures.add(relay);
  const outcome = await runHostInstall({ ...rerun, relayPort: port + 1 }, await fixture.from("a"));
  assert.equal(outcome.status, "refused");
  assert.match(outcome.status === "refused" ? outcome.reason : "", /Rollback target can't read the v2 fleet store/u, "the restore launches release a, not b");
}));

void test("a throw after the release is recorded as good leaves the link on it", windowsOnly, () => linked(async (fixture) => {
  await installed(request, await fixture.from("a"));
  const contextB = { ...await fixture.from("b"), onHostReady: () => Promise.reject(new Error("ready hook failed")) };
  assert.equal((await runHostInstall(rerun, contextB)).status, "refused");
  assert.equal(target(fixture), fixture.release("b"));
  assert.equal((await fixture.record()).releaseLink?.lastGood, fixture.release("b"));
}));

void test("a service records its release as it starts, so a failure right after the start leaves it right", windowsOnly, () => linked(async (fixture) => {
  await installed(request, await fixture.from("a"));
  const sidecar = serviceNamed(await fixture.record(), ".sidecar");
  let started = false;
  fixture.launchctl.control.afterBootstrap = (name) => { if (name === sidecar) started = true; return Promise.resolve(); };
  fixture.launchctl.control.printOverride = (name) => started && name === sidecar ? { exitCode: 1, stdout: "", stderr: "inspection failed" } : undefined;
  assert.equal((await runHostInstall(rerun, await fixture.from("b"))).status, "refused");
  assert.equal((await fixture.record()).services[sidecar]?.startedRelease, fixture.release("b"), "the sidecar started from release b");
}));

void test("the first link install replaces a task whose process is not claimed, and never starts a second copy", windowsOnly, () => linked(async (fixture) => {
  // An install from a plain folder writes real-path definitions, as a host did before link mode.
  const plain = join(fixture.root, "plain-release");
  await cp(fixture.release("a"), plain, { recursive: true });
  await installed(request, { ...fixture.context, repositoryRoot: plain });
  const record = await fixture.record();
  const names = [serviceNamed(record, ".sidecar"), serviceNamed(record, ".connector")];
  // Each task's job still holds its process, but the task reports no running program: the pid is not claimed.
  for (const name of names) { fixture.scheduler!.stopped.add(name); fixture.scheduler!.held.add(name); }
  fixture.scheduler!.operations.length = 0;
  await installed(rerun, await fixture.from("a"));
  for (const name of names) assert.ok(fixture.scheduler!.operations.includes(`replace ${name}`), `${name}: ${fixture.scheduler!.operations.join(", ")}`);
  assert.deepEqual(fixture.scheduler!.operations.filter((operation) => names.some((name) => operation.endsWith(` ${name}`)) && !operation.startsWith("replace ")), [],
    "nothing starts or registers a second copy beside the unclaimed process");
}));

/** A link on release a and an install of release b, driven step by step outside a host install. */
async function linkedSteps(persist: () => Promise<void>, body: (steps: Readonly<{ install: LinkedInstall; record: InstallRecord; release: (digit: string) => string; releases: string }>) => Promise<void>,
  options: Readonly<{ print?: (line: string) => void; oldestStart?: () => Promise<RetentionInputs["oldestLiveStart"]> }> = {}): Promise<void> {
  const releases = join(realpathSync.native(await privateTempDirectory(join(tmpdir(), "cairn-linked-steps-"))), "releases");
  const release = (digit: string) => join(releases, `cairn-${sha(digit)}`);
  for (const digit of ["a", "b"]) await mkdir(release(digit), { recursive: true });
  await flipReleaseLink(releases, release("a"));
  const record = { services: {}, pendingRestarts: [], releaseLink: { lastGood: release("a"), intended: null, launcherPin: null,
    flips: [{ from: null, to: release("a"), at: new Date().toISOString() }] } } as unknown as InstallRecord;
  const install = new LinkedInstall({ releases, release: release("b"), current: join(releases, "current") }, record, persist,
    { clock: undefined, print: options.print, progress: undefined, phases: undefined, oldestStart: options.oldestStart });
  assert.equal(await install.reconcile(), undefined);
  install.intend("services");
  try { await body({ install, record, release, releases }); }
  finally { await rm(join(releases, ".."), { recursive: true, force: true }); }
}

void test("the first switch of the release root to the link carries the real release it named into the last good release", () => {
  const releases = "D:\\host\\Cairn\\tools\\releases", current = `${releases}\\current`;
  const real = (digit: string) => `${releases}\\cairn-${sha(digit)}`;
  // `lastGood` undefined means the record has no release link yet, as before the first linked install.
  const lastGoodAfter = (releaseRoot: string | undefined, lastGood: string | null | undefined, root = current) => {
    const record = { services: {}, pendingRestarts: [], ...releaseRoot === undefined ? {} : { releaseRoot },
      ...lastGood === undefined ? {} : { releaseLink: { lastGood, intended: null, launcherPin: null, flips: [] } } } as unknown as InstallRecord;
    new LinkedInstall({ releases, release: real("b"), current }, record, () => Promise.resolve(), { clock: undefined, print: undefined, progress: undefined, phases: undefined }).setReleaseRoot(root);
    assert.equal(record.releaseRoot, root);
    return record.releaseLink?.lastGood ?? null;
  };
  assert.equal(lastGoodAfter(real("a"), undefined), real("a"));
  assert.equal(lastGoodAfter(real("a"), null), real("a"));
  assert.equal(lastGoodAfter(real("a"), real("c")), real("c"), "a recorded last good release is never replaced");
  assert.equal(lastGoodAfter(current, null), null, "the root already names the link");
  assert.equal(lastGoodAfter(undefined, null), null);
  assert.equal(lastGoodAfter(`D:\\elsewhere\\cairn-${sha("a")}`, null), null, "a release outside this releases folder");
  assert.equal(lastGoodAfter("C:\\work\\cairn-stage-1\\checkout", null), null, "a root that is not a release folder");
  assert.equal(lastGoodAfter(real("a"), null, real("b")), null, "a root that is not the link");
});

void test("a prune whose record vanished or cannot be read removes nothing and writes nothing back", windowsOnly, async () => {
  const printed: string[] = [];
  await linkedSteps(() => Promise.resolve(), async (steps) => {
    await mkdir(steps.release("9"), { recursive: true });
    const written: InstallRecord[] = [];
    const write = (record: InstallRecord) => { written.push(record); return Promise.resolve(); };
    // A record file that vanished reads back as an empty record, with no release link.
    await steps.install.prune({ read: () => Promise.resolve({ version: 1, services: {}, pendingRestarts: [], tunnelDigest: null } as unknown as InstallRecord), write });
    await steps.install.prune({ read: () => Promise.resolve(undefined), write });
    assert.deepEqual(written, []);
    for (const digit of ["9", "a", "b"]) assert.ok((await lstat(steps.release(digit))).isDirectory(), digit);
  }, { print: (line) => { printed.push(line); }, oldestStart: () => Promise.resolve({ kind: "none" }) });
  assert.deepEqual(printed, ["Kept old releases: the install record names no release link", "Kept old releases: the install record could not be read"]);
});

void test("a flip is dated by the wall clock, not the install's wait clock", windowsOnly, () => linkedSteps(() => Promise.resolve(), async (steps) => {
  await steps.install.flip();
  const flipped = Date.parse(steps.record.releaseLink!.flips.at(-1)!.at);
  assert.ok(Math.abs(flipped - Date.now()) < 3_600_000, `the flip is dated ${steps.record.releaseLink!.flips.at(-1)!.at}`);
}));

void test("a record write that fails after the flip still points the link back", windowsOnly, async () => {
  let writes = 0;
  await linkedSteps(() => writes++ === 0 ? Promise.reject(new Error("record write failed")) : Promise.resolve(), async (steps) => {
  await assert.rejects(steps.install.flip(), /record write failed/u);
  await steps.install.failed();
  const reading = readReleaseLink(steps.releases);
  assert.equal(reading.kind === "link" ? reading.target : reading.kind, steps.release("a"));
  });
});

void test("a refused Windows record write after the flip restores the prior release", windowsOnly, () => linked(async (fixture) => {
  await installed(request, await fixture.from("a"));
  const next = await fixture.from("b");
  const operations = next.writeOperations!;
  const outcome = await runHostInstall(rerun, { ...next, writeOperations: {
    ...operations,
    commitReplacing(source, path, baseline) {
      if (path === fixture.paths.recordPath && target(fixture) === fixture.release("b")) {
        throw new ConfigPublicationError("confirmed-refused", "Record write refused after the flip");
      }
      return operations.commitReplacing(source, path, baseline);
    },
  } });
  assert.equal(outcome.status, "refused");
  assert.equal(outcome.publicationOutcome, "confirmed-refused");
  assert.match(outcome.reason, /Record write refused after the flip/u);
  assert.equal(target(fixture), fixture.release("a"), "a refused record write must restore releases/current");
}));

/** Adds the notification worker to release a, so releases copied from it carry one too. */
async function withNotifications(fixture: Linked): Promise<void> {
  const notifyRoot = join(fixture.release("a"), "packages", "notify");
  await mkdir(join(notifyRoot, "dist"), { recursive: true });
  await writeFile(join(notifyRoot, "package.json"), JSON.stringify({ name: "@cairn/notify", bin: { "cairn-notify": "dist/bin.js" } }));
  await writeFile(join(notifyRoot, "dist", "bin.js"), "notification worker fixture\n");
}

async function notificationsWith(fixture: Linked, token: string): Promise<void> {
  const config = JSON.parse(await readFile(fixture.paths.configPath, "utf8")) as CairnConfigInput;
  config.notifications = { hostNodeId: request.nodeId, bindHost: ["10", "0", "0", "208"].join("."), port: 8791, ntfy: { serverUrl: `https://ntfy.${DOMAIN}`, topic: "glasses", token },
    sources: { email: randomBytes(32).toString("hex") }, stateDirectory: join(fixture.root, "notifications") };
  await writeFile(fixture.paths.configPath, JSON.stringify(config, null, 2));
}

void test("a notification restore that points the link back fails the install, even when readiness passes", windowsOnly, () => linked(async (fixture) => {
  await withNotifications(fixture);
  await installed(request, await fixture.from("a"));
  await notificationsWith(fixture, randomBytes(32).toString("hex"));
  await installed(rerun, await fixture.from("a"));
  const notify = serviceNamed(await fixture.record(), ".notify");
  await notificationsWith(fixture, randomBytes(32).toString("hex"));
  // The sidecar started from release b keeps serving b after the link goes back.
  fixture.served.revision = sha("b");
  fixture.launchctl.bootstrapOnceFailures.add(notify);
  const outcome = await runHostInstall(rerun, await fixture.from("b"));
  assert.equal(outcome.status, "refused");
  assert.equal(target(fixture), fixture.release("a"));
  assert.equal((await fixture.record()).releaseLink?.lastGood, fixture.release("a"), "release b is not the last good release while the link names a");
}));

void test("a restore after the new sidecar wrote the v2 store keeps the link on the new release when the old one cannot read it", windowsOnly, () => linked(async (fixture) => {
  const host = await relayHost(fixture);
  await withNotifications(fixture);
  // Release a is stamped like the CAI-5320 release: its relay reads the v2 store, but its sidecar does not.
  await host.capable("a", true);
  await installed(host.first, await fixture.from("a"));
  await notificationsWith(fixture, randomBytes(32).toString("hex"));
  await installed(rerun, await fixture.from("a"));
  const record = await fixture.record();
  const notify = serviceNamed(record, ".notify");
  const sidecar = serviceNamed(record, ".sidecar");
  await notificationsWith(fixture, randomBytes(32).toString("hex"));
  const config = JSON.parse(await readFile(fixture.paths.configPath, "utf8")) as CairnConfigInput;
  const statePath = resolveFleetStatePath(config.sidecar.fleet?.statePath, fixture.context.environment);
  // Release b's sidecar commits v2 as it starts because the running relay reports reading it.
  fixture.launchctl.control.afterBootstrap = async (name) => {
    if (name !== sidecar) return;
    await mkdir(join(statePath, ".."), { recursive: true });
    await writeFile(statePath, JSON.stringify({ version: 2, generation: 1, admitted: [], revokedHashes: [] }));
  };
  fixture.served.revision = sha("b");
  fixture.launchctl.bootstrapOnceFailures.add(notify);
  const contextB = await fixture.from("b");
  await host.capable("b", true);
  const outcome = await runHostInstall(rerun, contextB);
  assert.equal(target(fixture), fixture.release("b"), "the link never moves back onto a release whose sidecar cannot read the v2 store");
  // A notification failure never fails the install. Its restore was refused, so it is left to retry.
  assert.equal(outcome.status === "written" ? outcome.notificationRetry?.operation : outcome.status, "application");
  assert.equal((JSON.parse(await readFile(statePath, "utf8")) as { version: number }).version, 2);
}));

void test("a readiness failure checks the release the link would go back to before pointing it back", windowsOnly, () => linked(async (fixture) => {
  const host = await relayHost(fixture);
  await host.capable("a", false);
  await installed(host.first, await fixture.from("a"));
  const port = await host.storeV2();
  const printed: string[] = [];
  const contextB = { ...await fixture.from("b", { readiness: () => Promise.resolve({ ready: false, reason: "sidecar never answered" }) }), print: (line: string) => { printed.push(line); } };
  await host.capable("b", true);
  assert.equal((await runHostInstall({ ...rerun, relayPort: port + 1 }, contextB)).status, "refused");
  assert.ok(printed.some((line) => line.includes("Rollback target can't read the v2 fleet store")), printed.join("\n"));
  assert.equal(target(fixture), fixture.release("b"), "the link stays on the failed release");
  assert.equal((await fixture.record()).releaseLink?.intended, fixture.release("b"));
}));

/** A release link held in memory, so these cases run on every platform; `refuse` makes Windows deny a rename. */
async function memoryLink(persist: (record: InstallRecord) => Promise<void> = () => Promise.resolve()) {
  const releases = "D:\\host\\Cairn\\tools\\releases", current = `${releases}\\current`;
  const release = (digit: string) => `${releases}\\cairn-${sha(digit)}`;
  const key = (path: string) => win32.resolve(path).toLowerCase();
  const folders = new Set(["a", "b", "c"].map((digit) => key(release(digit))));
  const links = new Map([[key(current), release("a")]]);
  const refuse: { rename?: (from: string, to: string) => boolean; read?: boolean } = {};
  const printed: string[] = [];
  const fs: ReleaseLinkFileSystem = {
    lstat: (path) => {
      if (refuse.read === true) throw new Error("read denied");
      const link = links.has(key(path));
      return link || folders.has(key(path)) ? { isSymbolicLink: () => link, isDirectory: () => !link } as ReturnType<ReleaseLinkFileSystem["lstat"]> : undefined;
    },
    realpath: (path) => links.get(key(path)) ?? path,
    readdir: () => [],
    junction: (to, path) => { links.set(key(path), to); },
    rename: (from, to) => {
      if (refuse.rename?.(from, to) === true) throw Object.assign(new Error("rename denied"), { code: "EACCES" });
      links.set(key(to), links.get(key(from))!);
      links.delete(key(from));
    },
    unlink: (path) => { links.delete(key(path)); },
    removeTree: () => undefined,
    readText: () => "",
  };
  const record: InstallRecord = { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null,
    releaseLink: { lastGood: release("a"), intended: null, launcherPin: null, flips: [{ from: null, to: release("a"), at: new Date().toISOString() }] } };
  const install = new LinkedInstall({ releases, release: release("b"), current }, record, () => persist(record),
    { print: (line) => { printed.push(line); }, fs });
  assert.equal(await install.reconcile(), undefined);
  install.intend("services");
  return { install, record, release, releases, current, refuse, printed, target: () => links.get(key(current)) };
}

const refused = () => ({ status: "refused" });

void test("a restore that starts the old task through the link records the release it started", async (context) => {
  const directory = await privateTempDirectory(join(tmpdir(), "cairn-restored-release-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const name = "cairn.sidecar", spec = { target: { kind: "windows-task" as const, taskName: name }, releaseLink: {} };
  // A stopped task stays stopped, so its recorded release stands; a rerun on the linked release flips nothing.
  for (const [flip, previousStarted, expected] of [[true, true, "a"], [true, false, "c"], [false, true, "a"]] as const) {
  const steps = await memoryLink();
  steps.record.services[name] = { target: spec.target, recorded: null, pending: null, adopted: false, appliedDigest: null, startedRelease: steps.release("c") };
  if (flip) await steps.install.flip();
  const guard = steps.install.restoreGuards(() => () => undefined, () => Promise.resolve(undefined));
  const plan = steps.install.planned({ operation: "replace", spec, definitions: [], digest: "next", adopted: false } as unknown as ServicePlan);
  const previous = [{ path: "launcher.ps1", text: `$programArguments = @('${steps.current}\\packages\\sidecar\\dist\\bin.js')` }];
  const manager = {
    replace: async (...args: Parameters<Parameters<typeof applyServicePlan>[0]["replace"]>) => {
      assert.equal(await args[3]?.(previous), undefined);
      return { outcome: "failed", name, step: "verify", message: "the new task did not start", previousJob: "restored", ...(previousStarted ? { previousStarted } : {}) };
    },
    inspect: () => Promise.resolve({ status: "unreadable", name, message: "not read" }),
  } as unknown as Parameters<typeof applyServicePlan>[0];
  const path = join(directory, "install-record.json");
  await assert.rejects(applyServicePlan(manager, plan, steps.record, path, undefined, undefined, {}, undefined, undefined, guard(plan)));
  assert.equal((JSON.parse(await readFile(path, "utf8")) as InstallRecord).services[name]?.startedRelease, steps.release(expected));
  }
});

void test("a last good write that lands and then throws leaves the saved record on the release the link goes back to", async (context) => {
  const directory = await privateTempDirectory(join(tmpdir(), "cairn-landed-write-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "install-record.json");
  const saved = async () => (JSON.parse(await readFile(path, "utf8")) as InstallRecord).releaseLink!;
  let failures = 1;
  // As the Windows writer does: it reads its own snapshots, refuses a write over anything but the expected file, and can throw after one lands.
  const readSnapshot: NonNullable<ConfigWriteOperations["readSnapshot"]> = async (file, decode) => {
    const bytes = await readFile(file);
    return { baseline: { identity: String((await stat(file, { bigint: true })).ino), digest: createHash("sha256").update(bytes).digest("hex") }, text: decode(bytes), links: 1 };
  };
  const operations: ConfigWriteOperations = { ...nodeConfigWriteOperations, readSnapshot, commitReplacing: async (source, target, baseline) => {
    if (baseline != null && (await readSnapshot(target, () => undefined)).baseline?.digest !== baseline.digest) throw new ConfigPublicationError("confirmed-refused", "the record changed");
    await nodeConfigWriteOperations.commitReplacing(source, target);
    if ((await saved()).intended === null && failures-- > 0) throw new ConfigPublicationError("unconfirmed", "backup cleanup failed");
  } };
  const pinned = pinInstallRecordWrites(path, null, operations);
  const steps = await memoryLink((record) => writeInstallRecord(path, record, pinned));
  await steps.install.flip();
  await assert.rejects(steps.install.settle({ status: "written" }, () => Promise.resolve(undefined), refused), /backup cleanup failed/u);
  await steps.install.failed();
  assert.equal(steps.target(), steps.release("a"));
  assert.equal((await saved()).lastGood, steps.release("a"));
  assert.equal((await saved()).flips.at(-1)?.to, steps.release("a"));
  assert.deepEqual(steps.printed, []);
});

void test("a refused flip-back leaves the served release to be checked", async () => {
  const steps = await memoryLink();
  await steps.install.flip();
  const guard = steps.install.restoreGuards(() => () => undefined, () => Promise.resolve(undefined));
  const plan = { operation: "replace", spec: { target: { kind: "windows-task", taskName: "cairn.notify" },
    arguments: [win32.join(steps.current, "packages", "notify", "dist", "bin.js")] } } as unknown as ServicePlan;
  await steps.install.restoreGuards(() => () => undefined, () => Promise.resolve(undefined), true)(plan)?.([]);
  assert.equal(steps.target(), steps.release("b"), "a cutover's retryable notify failure leaves the release selected");
  steps.refuse.rename = () => true;
  assert.match(await guard(plan)!([]) ?? "", /Could not point the release link back: rename denied/u);
  let asked = false;
  const outcome = await steps.install.settle({ status: "written" }, () => { asked = true; return Promise.resolve(undefined); }, refused);
  assert.deepEqual([asked, outcome.status, steps.target()], [true, "written", steps.release("b")]);
});

void test("a flip that moved nothing is not pointed back", async () => {
  const steps = await memoryLink();
  let denied = 0;
  steps.refuse.rename = (from) => { if (from !== steps.current) return false; denied += 1; return true; };
  await assert.rejects(steps.install.flip(), /rename denied/u);
  await steps.install.failed();
  assert.equal(denied, 1, "the live link is not renamed a second time");
  assert.equal(steps.record.releaseLink?.flips.length, 1);
  assert.deepEqual(steps.printed, []);
});

void test("a ready install whose release link cannot be read is refused with the reason", async () => {
  const steps = await memoryLink();
  await steps.install.flip();
  steps.refuse.read = true;
  let asked = false;
  const outcome = await steps.install.settle<{ status: string; reason?: string }>({ status: "written" }, () => { asked = true; return Promise.resolve(undefined); },
    (reason) => ({ status: "refused", reason }));
  assert.deepEqual([asked, outcome], [false, { status: "refused", reason: "Could not read the release link: read denied" }]);
});

void test("a failed record write whose record cannot be read back says both", async (context) => {
  const directory = await privateTempDirectory(join(tmpdir(), "cairn-unread-record-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "install-record.json");
  const operations: ConfigWriteOperations = { ...nodeConfigWriteOperations,
    readSnapshot: async (file, decode) => {
      if (file === path) throw new Error("access denied");
      return { baseline: { identity: "staged", digest: "staged" }, text: decode(await readFile(file)), links: 1 };
    },
    commitWithoutReplacing: () => Promise.reject(new ConfigPublicationError("unconfirmed", "the move failed")),
  };
  await assert.rejects(writeInstallRecord(path, { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null }, pinInstallRecordWrites(path, null, operations)),
    /the move failed\. The record could not be read back: access denied/u);
});

const nothingRuns = { releaseProcesses: () => Promise.resolve({ job: "absent" as const }) };

void test("after readiness, a release nothing references is pruned and the flip history keeps only what the next prune needs", windowsOnly, () => linked(async (fixture) => {
  await installed(request, await fixture.from("a"));
  await mkdir(fixture.release("9"), { recursive: true });
  await installed(rerun, await fixture.from("b", nothingRuns));
  const record = await fixture.record();
  await assert.rejects(lstat(fixture.release("9")), { code: "ENOENT" }, "the unreferenced release is removed");
  // a is the rollback target and the skipped connector's started release; b is the link target.
  for (const digit of ["a", "b"]) assert.ok((await lstat(fixture.release(digit))).isDirectory(), digit);
  assert.deepEqual(record.releaseLink?.flips.map(({ from, to }) => [from, to]), [[fixture.release("a"), fixture.release("b")]]);
}));

void test("an update-hold install prunes nothing", windowsOnly, () => linked(async (fixture) => {
  await installed(request, await fixture.from("a"));
  await mkdir(fixture.release("9"), { recursive: true });
  await installed({ ...rerun, updateHold: true }, await fixture.from("b", nothingRuns));
  assert.ok((await lstat(fixture.release("9"))).isDirectory(), "a held install prunes nothing");
  assert.ok(fixture.output.some((line) => line.includes("Kept old releases: the sidecar is held for an update")), fixture.output.join("\n"));
}));

void test("a failed readiness, or a process start that cannot be read, prunes nothing", windowsOnly, () => linked(async (fixture) => {
  await installed(request, await fixture.from("a"));
  await mkdir(fixture.release("9"), { recursive: true });
  const failed = await fixture.from("b", { ...nothingRuns, readiness: () => Promise.resolve({ ready: false, reason: "sidecar never answered" }) });
  assert.equal((await runHostInstall(rerun, failed)).status, "refused");
  assert.ok((await lstat(fixture.release("9"))).isDirectory(), "a failed install prunes nothing");
  const printed: string[] = [];
  await installed(rerun, { ...await fixture.from("b"), print: (line: string) => { printed.push(line); } });
  assert.ok((await lstat(fixture.release("9"))).isDirectory(), "an unknown process start prunes nothing");
  assert.ok(printed.includes("Kept every release: the oldest live process start is unknown"), printed.join("\n"));
  assert.equal((await fixture.record()).releaseLink?.flips.length, 4, "an uncertain prune trims nothing");
  // A gap in the history is uncertain even when nothing runs, and trimming must not hide it.
  const saved = await fixture.record();
  const gapped = saved.releaseLink!.flips.map((flip, index) => index === 1 ? { ...flip, from: fixture.release("8") } : flip);
  await writeFile(fixture.paths.recordPath, JSON.stringify({ ...saved, releaseLink: { ...saved.releaseLink!, flips: gapped } }));
  await installed(rerun, { ...await fixture.from("b", nothingRuns), print: (line: string) => { printed.push(line); } });
  assert.ok((await lstat(fixture.release("9"))).isDirectory(), "a gap in the history prunes nothing");
  assert.deepEqual((await fixture.record()).releaseLink?.flips, gapped);
}));

/** A reader that reports one process, started at `createdAt`, in the job of the task named `taskName`. */
const runningIn = (taskName: string, createdAt: string) => ({ releaseProcesses: (name: string) => Promise.resolve(name === taskName
  ? { job: "present" as const, processes: [{ pid: 4100, parentPid: 4000, executablePath: "node.exe", commandLine: "node", createdAt }] }
  : { job: "absent" as const }) });

void test("a release the link named after the oldest live process started is kept", windowsOnly, () => linked(async (fixture) => {
  await installed(request, await fixture.from("a"));
  await installed(rerun, await fixture.from("b"));
  // a stays reachable only through the history: no service, pin or last good release names it any more.
  const saved = await fixture.record();
  const hour = 3_600_000, now = Date.now();
  const services = Object.fromEntries(Object.entries(saved.services).map(([name, service]) => [name, service.startedRelease === undefined ? service : { ...service, startedRelease: fixture.release("b") }]));
  const flips = saved.releaseLink!.flips.map((flip, index) => ({ ...flip, at: new Date(now - (2 - index) * hour).toISOString() }));
  await writeFile(fixture.paths.recordPath, JSON.stringify({ ...saved, services, releaseLink: { ...saved.releaseLink!, lastGood: fixture.release("b"), launcherPin: fixture.release("b"), flips } }));
  await mkdir(fixture.release("9"), { recursive: true });
  // The process started on a, between the flip to a and the flip to b, so it may still run a.
  const sidecar = serviceNamed(saved, ".sidecar");
  await installed(rerun, await fixture.from("c", runningIn(sidecar, new Date(now - 1.5 * hour).toISOString())));
  await assert.rejects(lstat(fixture.release("9")), { code: "ENOENT" }, "the decision is certain, so an unreferenced release goes");
  for (const digit of ["a", "b", "c"]) assert.ok((await lstat(fixture.release(digit))).isDirectory(), digit);
  // The flip to a set what current named when the process started, so the trim keeps it.
  assert.deepEqual((await fixture.record()).releaseLink?.flips.map(({ to }) => to), ["a", "b", "c"].map(fixture.release));
}));

/** Migration M: the host ran from releases\cairn-<a> by real path, the record names no link, and no service records a started release. */
async function preLinkHost(fixture: Linked): Promise<InstallRecord> {
  await installed(request, await fixture.from("a"));
  await rm(join(fixture.releases, "current"));
  const saved = await fixture.record();
  // JSON.stringify drops undefined fields, so the written record has no started releases and no link.
  const services = Object.fromEntries(Object.entries(saved.services).map(([name, service]) => [name, { ...service, startedRelease: undefined }]));
  await writeFile(fixture.paths.recordPath, JSON.stringify({ ...saved, services, releaseLink: undefined, releaseRoot: fixture.release("a") }));
  return saved;
}

void test("the first linked install over a real-path release keeps that release while a process older than the link may run it", windowsOnly, () => linked(async (fixture) => {
  const saved = await preLinkHost(fixture);
  // The connector is skipped by the install, and its process started on a before the first flip.
  const connector = serviceNamed(saved, ".connector");
  await installed(rerun, await fixture.from("b", runningIn(connector, new Date(Date.now() - 3_600_000).toISOString())));
  assert.equal(target(fixture), fixture.release("b"));
  assert.ok((await lstat(fixture.release("a"))).isDirectory(), "the pre-link release is kept");
  assert.equal((await fixture.record()).services[connector]?.startedRelease, undefined, "the connector was skipped");
}));

void test("guided setup's configuration stage then services stage over a real-path release keeps that release, with nothing older than the link running", windowsOnly, () => linked(async (fixture) => {
  await preLinkHost(fixture);
  const configured = await runHostInstall(rerun, await fixture.from("b", nothingRuns), "configuration");
  assert.equal(configured.status, "written", configured.status === "refused" ? configured.reason : "");
  assert.equal((await fixture.record()).releaseRoot, join(fixture.releases, "current"), "the configuration stage already names the link");
  await installed(rerun, await fixture.from("b", nothingRuns));
  assert.equal(target(fixture), fixture.release("b"));
  assert.ok((await lstat(fixture.release("a"))).isDirectory(), "the pre-link release is kept");
}));

void test("a rerun after a failed first linked install over a real-path release keeps that release", windowsOnly, () => linked(async (fixture) => {
  await preLinkHost(fixture);
  const failed = await fixture.from("b", { ...nothingRuns, readiness: () => Promise.resolve({ ready: false, reason: "sidecar never answered" }) });
  assert.equal((await runHostInstall(rerun, failed)).status, "refused");
  await installed(rerun, await fixture.from("b", nothingRuns));
  assert.equal(target(fixture), fixture.release("b"));
  assert.ok((await lstat(fixture.release("a"))).isDirectory(), "the pre-link release is kept");
}));

void test("the prune reads the launcher pin the install just wrote", windowsOnly, () => linked(async (fixture) => {
  await installed(request, await fixture.from("a"));
  await installed(rerun, await fixture.from("b"));
  // The launcher pinned 9 until this install refreshes it to c; after that refresh nothing names 9.
  await mkdir(fixture.release("9"), { recursive: true });
  const saved = await fixture.record();
  await writeFile(fixture.paths.recordPath, JSON.stringify({ ...saved, releaseLink: { ...saved.releaseLink!, launcherPin: fixture.release("9") } }));
  await installed(rerun, await fixture.from("c", nothingRuns));
  assert.equal((await fixture.record()).releaseLink?.launcherPin, fixture.release("c"));
  await assert.rejects(lstat(fixture.release("9")), { code: "ENOENT" }, "the old pin is pruned once the launcher names c");
}));

void test("Windows host setup leaves the live launcher and its pinned release for bootstrap to publish", windowsOnly, () => linked(async (fixture) => {
  await installed(request, await fixture.from("a"));
  const next = await fixture.from("b", { deferLauncher: true });
  const app = next.environment.LOCALAPPDATA!;
  const bin = join(app, "Cairn", "bin"), shim = join(bin, "cairn.cmd"), script = join(bin, "cairn.mjs");
  const manifest = join(fixture.releases, "..", "launcher.json");
  const previous = launcherSource(fixture.release("a"), "cairn", join(fixture.release("a"), "packages", "cli", "dist", "bin.js"), digest(""));
  await mkdir(bin, { recursive: true });
  await writeFile(shim, "fixture shim");
  await writeFile(script, previous);
  const cli = join(next.repositoryRoot, "packages", "cli", "dist");
  await mkdir(cli, { recursive: true });
  await writeFile(join(cli, "bin.js"), "new CLI");
  const ownership = JSON.stringify({ [shim]: [digest("fixture shim")], [script]: [digest(previous)] });
  await writeFile(manifest, ownership);
  await installed(rerun, next);
  assert.equal(target(fixture), fixture.release("b"));
  assert.equal(await readFile(script, "utf8"), previous);
  assert.equal(await readFile(manifest, "utf8"), ownership);
  assert.equal((await fixture.record()).releaseLink?.launcherPin, fixture.release("a"));
  assert.ok((await lstat(fixture.release("a"))).isDirectory());
}));

void test("finalizing a published Windows launcher records its release and prunes with the new pin, but not while a move is open", windowsOnly, () => linked(async (fixture) => {
  for (const digit of ["a", "b"]) {
    const context = await fixture.from(digit, { deferLauncher: true });
    await installed(digit === "a" ? request : rerun, context);
    const prior = await fixture.record();
    assert.equal(prior.releaseLink?.launcherPin, digit === "a" ? null : fixture.release("a"));
    if (digit === "b") {
      await mkdir(fixture.release("9"));
      await writeFile(fixture.paths.recordPath, JSON.stringify({ ...prior, releaseLink: { ...prior.releaseLink, launcherPin: fixture.release("9") } }));
    }
    await publishLauncher(fixture, digit);
    const finalize = () => hostInstall("finalize-launcher", { ...context, host: { ...context.host, ...nothingRuns } });
    if (digit === "b") {
      const move = await recordOpenMove({ role: "gateways", machine: "studio", previousMachine: request.nodeId, by: "operator", how: "button" }, context.environment);
      const before = await readFile(fixture.paths.recordPath, "utf8");
      await assert.rejects(finalize(), { message: `Gateways are moving to studio. ${endMoveByHand(context.environment)}` });
      assert.equal(await readFile(fixture.paths.recordPath, "utf8"), before);
      await recordMoveOutcome(move, "went-back", context.environment);
    }
    await finalize();
    assert.equal((await fixture.record()).releaseLink?.launcherPin, fixture.release(digit));
  }
  await assert.rejects(lstat(fixture.release("9")), { code: "ENOENT" });
  assert.ok((await lstat(fixture.release("a"))).isDirectory(), "the previous release remains available for rollback");
}));

async function publishLauncher(fixture: Linked, digit: string): Promise<void> {
  const bin = join(fixture.releases, "..", "..", "bin"), cmd = join(bin, "cairn.cmd"), script = join(bin, "cairn.mjs");
  const binary = join(fixture.release(digit), "packages", "cli", "dist", "bin.js");
  await mkdir(bin, { recursive: true });
  await mkdir(join(binary, ".."), { recursive: true });
  await writeFile(cmd, "fixture shim");
  await writeFile(binary, "fixture CLI");
  const text = launcherSource(fixture.release(digit), "cairn", binary, digest("fixture CLI"));
  await writeFile(script, text);
  await writeFile(join(fixture.releases, "..", "launcher.json"), JSON.stringify({ [cmd]: [digest("fixture shim")], [script]: [digest(text)] }));
}

void test("bootstrap finalization keeps the physical release after the first linked install", windowsOnly, () => linked(async (fixture) => {
  await preLinkHost(fixture);
  const next = await fixture.from("b", { ...nothingRuns, deferLauncher: true });
  assert.equal((await runHostInstall(rerun, next, "configuration")).status, "written");
  await installed(rerun, next);
  await mkdir(fixture.release("9"));
  await publishLauncher(fixture, "b");
  await hostInstall("finalize-launcher", next);
  await assert.rejects(lstat(fixture.release("9")), { code: "ENOENT" });
  assert.ok((await lstat(fixture.release("a"))).isDirectory());
}));

void test("bootstrap retries an unsettled Windows install before finalizing the launcher", windowsOnly, () => linked(async (fixture) => {
  await installed(request, await fixture.from("a"));
  const next = await fixture.from("b", { ...nothingRuns, deferLauncher: true });
  await installed(rerun, next);
  const saved = await fixture.record();
  await writeFile(fixture.paths.recordPath, JSON.stringify({ ...saved, releaseLink: {
    ...saved.releaseLink, lastGood: fixture.release("a"), intended: fixture.release("b"),
  } }));
  const answers: SetupAnswers = { version: 1, role: "host", nodeId: request.nodeId, agents: [], gatewayKinds: [],
    destination: { hostNodeId: request.nodeId, reviewResearchHost: "research-node", uplinkUrl: `wss://uplink.${DOMAIN}/connector`, modelGatewayMachine: null } };
  const runtime = createSetupHostRuntime({ ...next, answers, platform: "win32", deferLauncher: true }, () => undefined, {
    hostCheck: () => Promise.resolve({ state: "done-and-ours" }),
    install: () => runHostInstall(rerun, next),
  });
  const signal = new AbortController().signal;
  if ((await runtime.check(rerun, signal)).state === "absent") await runtime.install(rerun, () => undefined, signal);
  await publishLauncher(fixture, "b");
  await hostInstall("finalize-launcher", next);
  const record = await fixture.record();
  assert.equal(record.releaseLink?.intended, null);
  assert.equal(record.releaseLink?.launcherPin, fixture.release("b"));
}));

void test("unchanged connector stopped before install plans replace, while kept tunnel and relay stay untouched and retain relay startedRelease", windowsOnly, () => linked(async (fixture) => {
  const tunnelCred = join(fixture.root, "tunnel-cred.json");
  await writeFile(tunnelCred, JSON.stringify({ TunnelSecret: "secret-tunnel-token" }));
  const initialRequest: HostInstallRequest = {
    ...request,
    tunnelId: randomUUID(),
    tunnelCredentialsFile: tunnelCred,
    modelGatewayMachine: "gateway-node",
    relayHostname: `relay.${DOMAIN}`,
  };
  const sharedConnectorDigest = () => "same-connector-digest";
  const sharedRelayDigest = () => "same-relay-digest";
  let sidecarDigest = "sidecar-digest-a";
  const digests = {
    releaseDigest: () => sidecarDigest,
    connectorDigest: sharedConnectorDigest,
    modelRelayDigest: sharedRelayDigest,
  };
  await installed(initialRequest, await fixture.from("a", digests));
  const savedBefore = await fixture.record();
  const sidecarName = serviceNamed(savedBefore, ".sidecar");
  const connectorName = serviceNamed(savedBefore, ".connector");
  const tunnelName = serviceNamed(savedBefore, ".tunnel");
  const relayName = serviceNamed(savedBefore, ".relay");
  assert.equal(savedBefore.services[relayName]?.startedRelease, fixture.release("a"));

  // Release b changes only the sidecar: connector, tunnel and relay have identical digests.
  sidecarDigest = "sidecar-digest-b";
  const snapshotPath = join(fixture.root, "host-state.json");
  const candidate = await fixture.from("b", { ...digests, ...nothingRuns });
  requireIsolatedInstallHome(candidate.environment);
  // Plain --check without --write-host-state emits no plan line and leaves CheckedHostInstall minimal.
  const plainCheck = await runInstallCommand(parseInstallArguments(["install", "--role", "host", "--check", "--overwrite"], request.nodeId), candidate);
  assert.deepEqual(plainCheck, { status: "checked" });
  assert.equal(installCommandResult(plainCheck, { stdoutIsTerminal: false }).stdout, "Host install check passed\n");

  const checkTimedLines: string[] = [];
  const checkPhases = installPhases("install", (line) => { checkTimedLines.push(line); });
  const parsedCheck = parseInstallArguments(["install", "--role", "host", "--check", "--overwrite", "--write-host-state", snapshotPath], request.nodeId);
  const checkOutcome = await runInstallCommand(parsedCheck, { ...candidate, phases: checkPhases });
  checkPhases.end("0");
  assert.equal(checkOutcome.status, "checked");
  assert.ok(checkTimedLines.some((line) => line.includes("recording host state snapshot")), `expected wait timing for snapshot save, got ${checkTimedLines.join(" | ")}`);
  assert.deepEqual(checkOutcome.keepRunning, [relayName, tunnelName]);
  const piped = installCommandResult(checkOutcome, { stdoutIsTerminal: false });
  assert.equal(piped.exitCode, 0);
  const planLines = piped.stdout.split(/\r?\n/u).filter((line) => line.startsWith(HOST_CHECK_PLAN_PREFIX));
  assert.deepEqual(planLines, [`${HOST_CHECK_PLAN_PREFIX}${JSON.stringify({ keepRunning: [relayName, tunnelName] })}`]);
  const interactive = installCommandResult(checkOutcome, { stdoutIsTerminal: true });
  assert.equal(interactive.stdout, "Host install check passed\n");

  // Runner stops sidecar and connector, leaving tunnel and relay running.
  const scheduler = fixture.scheduler!;
  scheduler.stopped.add(sidecarName);
  scheduler.stopped.add(connectorName);
  const opsBefore = scheduler.operations.length;
  const timedLines: string[] = [];
  const phases = installPhases("install", (line) => { timedLines.push(line); });
  const parsedApply = parseInstallArguments(["install", "--role", "host", "--overwrite", "--expect-host-state", snapshotPath], request.nodeId);
  const applied = await runInstallCommand(parsedApply, { ...candidate, phases });
  phases.end("0");
  assert.equal(applied.status, "written", applied.status === "refused" ? applied.reason : "");
  assert.ok(timedLines.some((line) => line.includes("checking host state before writing")), `expected wait timing for comparison, got ${timedLines.join(" | ")}`);
  const newOps = scheduler.operations.slice(opsBefore);
  assert.ok(newOps.includes(`replace ${connectorName}`), `unchanged stopped connector must be replaced, got ${newOps.join(", ")}`);
  assert.equal(scheduler.stopped.has(connectorName), false, "connector is running again after install");
  assert.equal(newOps.some((op) => op.endsWith(` ${tunnelName}`) || op.endsWith(` ${relayName}`)), false, `tunnel and relay stay untouched, got ${newOps.join(", ")}`);
  const savedAfter = await fixture.record();
  assert.equal(savedAfter.services[relayName]?.startedRelease, fixture.release("a"), "relay keeps the release it started from");
  assert.equal(savedAfter.services[connectorName]?.startedRelease, fixture.release("b"), "connector records the new release it started from");

  // Pruning keeps release a because relay still runs from it, while dropping an unreferenced release 9.
  await mkdir(fixture.release("9"));
  await publishLauncher(fixture, "b");
  await hostInstall("finalize-launcher", candidate);
  await assert.rejects(lstat(fixture.release("9")), { code: "ENOENT" });
  assert.ok((await lstat(fixture.release("a"))).isDirectory(), "relay's started release is not pruned");
}));

void test("keep running is not trust: a tunnel that stopped on its own after --check is planned as replace and started", windowsOnly, () => linked(async (fixture) => {
  const tunnelCred = join(fixture.root, "tunnel-cred.json");
  await writeFile(tunnelCred, JSON.stringify({ TunnelSecret: "secret-tunnel-token" }));
  const initialRequest: HostInstallRequest = { ...request, tunnelId: randomUUID(), tunnelCredentialsFile: tunnelCred };
  let sidecarDigest = "sidecar-digest-a";
  const digests = { releaseDigest: () => sidecarDigest, connectorDigest: () => "same-connector" };
  await installed(initialRequest, await fixture.from("a", digests));
  const saved = await fixture.record();
  const sidecarName = serviceNamed(saved, ".sidecar");
  const connectorName = serviceNamed(saved, ".connector");
  const tunnelName = serviceNamed(saved, ".tunnel");

  sidecarDigest = "sidecar-digest-b";
  const snapshotPath = join(fixture.root, "host-state.json");
  const candidate = await fixture.from("b", digests);
  const checkOutcome = await runInstallCommand(parseInstallArguments(["install", "--role", "host", "--check", "--overwrite", "--write-host-state", snapshotPath], request.nodeId), candidate);
  assert.equal(checkOutcome.status, "checked");
  assert.deepEqual(checkOutcome.keepRunning, [tunnelName]);

  // Tunnel dies on its own after --check alongside the runner stopping sidecar and connector.
  const scheduler = fixture.scheduler!;
  scheduler.stopped.add(sidecarName);
  scheduler.stopped.add(connectorName);
  scheduler.stopped.add(tunnelName);
  const opsBefore = scheduler.operations.length;
  const applied = await runInstallCommand(parseInstallArguments(["install", "--role", "host", "--overwrite", "--expect-host-state", snapshotPath], request.nodeId), candidate);
  assert.equal(applied.status, "written", applied.status === "refused" ? applied.reason : "");
  const newOps = scheduler.operations.slice(opsBefore);
  assert.ok(newOps.includes(`replace ${tunnelName}`), `stopped tunnel must be replaced and started, got ${newOps.join(", ")}`);
  assert.equal(scheduler.stopped.has(tunnelName), false);
}));

void test("host input drift between --check and install exits 6 with zero writes and names only the changed input", windowsOnly, () => linked(async (fixture) => {
  await installed(request, await fixture.from("a"));
  const snapshotPath = join(fixture.root, "host-state.json");
  const candidate = await fixture.from("b");
  const checked = await runInstallCommand(parseInstallArguments(["install", "--role", "host", "--check", "--overwrite", "--write-host-state", snapshotPath], request.nodeId), candidate);
  assert.equal(checked.status, "checked");

  // Mutate a valid field in config.json after --check.
  const priorConfig = JSON.parse(await readFile(fixture.paths.configPath, "utf8")) as { sidecar: { helloTimeoutMilliseconds?: number } };
  const editedConfig = JSON.stringify({ ...priorConfig, sidecar: { ...priorConfig.sidecar, helloTimeoutMilliseconds: 9_999 } }, null, 2);
  await writeFile(fixture.paths.configPath, editedConfig);
  const recordBefore = await readFile(fixture.paths.recordPath, "utf8");
  const opsBefore = [...fixture.scheduler!.operations];

  const outcome = await runInstallCommand(parseInstallArguments(["install", "--role", "host", "--overwrite", "--expect-host-state", snapshotPath], request.nodeId), candidate);
  const result = installCommandResult(outcome, { stdoutIsTerminal: false });
  assert.equal(result.exitCode, HOST_STATE_CHANGED_EXIT_CODE);
  assert.match(result.stderr, new RegExp(`^${HOST_STATE_CHANGED_CODE} \\(config\\): cairn: .*Cairn's files and tasks are unchanged\\.`, "u"));
  assert.equal(result.stderr.includes("nothing was written"), false, "exit 6 does not claim nothing was written after taking the lock");
  assert.equal(/[0-9a-f]{64}/u.test(result.stderr), false, "stderr never leaks snapshot hashes");
  assert.equal(target(fixture), fixture.release("a"), "release link untouched");
  assert.equal(await readFile(fixture.paths.recordPath, "utf8"), recordBefore, "install record untouched");
  assert.deepEqual(fixture.scheduler!.operations, opsBefore, "no service operations ran");

  // A refusal before the lock keeps its own reason and exit 1, never converting into exit 6.
  const preLockOutcome = await runInstallCommand(parseInstallArguments(["install", "--role", "host", "--overwrite", "--expect-host-state", snapshotPath], request.nodeId), {
    ...candidate,
    host: { ...candidate.host, privatePublication: () => Promise.reject(new Error("acl refused before lock")) },
  });
  const preLockResult = installCommandResult(preLockOutcome, { stdoutIsTerminal: false });
  assert.equal(preLockResult.exitCode, 1);
  assert.match(preLockResult.stderr, /acl refused before lock/u);
  assert.equal(preLockResult.stderr.includes(HOST_STATE_CHANGED_CODE), false);

  // When the comparison itself cannot run (missing snapshot), install still exits 6 with Cairn files unchanged.
  const missingOutcome = await runInstallCommand(parseInstallArguments(["install", "--role", "host", "--overwrite", "--expect-host-state", join(fixture.root, "missing-snapshot.json")], request.nodeId), candidate);
  const missingResult = installCommandResult(missingOutcome, { stdoutIsTerminal: false });
  assert.equal(missingResult.exitCode, HOST_STATE_CHANGED_EXIT_CODE);
  assert.match(missingResult.stderr, new RegExp(`^${HOST_STATE_UNVERIFIED_CODE}: cairn: .*Cairn's files and tasks are unchanged\\.`, "u"));
  assert.equal(target(fixture), fixture.release("a"), "release link still untouched");
  assert.deepEqual(fixture.scheduler!.operations, opsBefore, "still no service operations ran");
}));

void test("an update whose plan changes the tunnel section passes host-state verification without keys drift", windowsOnly, () => linked(async (fixture) => {
  const credA = join(fixture.root, "tunnel-cred-a.json");
  const credB = join(fixture.root, "tunnel-cred-b.json");
  await writeFile(credA, JSON.stringify({ TunnelSecret: "token-a" }));
  await writeFile(credB, JSON.stringify({ TunnelSecret: "token-b" }));
  const initialRequest: HostInstallRequest = { ...request, tunnelId: randomUUID(), tunnelCredentialsFile: credA };
  await installed(initialRequest, await fixture.from("a"));
  const saved = await fixture.record();
  const sidecarName = serviceNamed(saved, ".sidecar");
  const connectorName = serviceNamed(saved, ".connector");
  const tunnelName = serviceNamed(saved, ".tunnel");

  // First: request changes the tunnel ingress without naming --tunnel-credentials-file.
  const candidate = await fixture.from("b");
  const snapshot1 = join(fixture.root, "snapshot-ingress.json");
  const ingressFlags = ["install", "--role", "host", "--overwrite", "--uplink-hostname", `updated-uplink.${DOMAIN}`];
  const check1 = await runInstallCommand(parseInstallArguments([...ingressFlags, "--check", "--write-host-state", snapshot1], request.nodeId), candidate);
  assert.equal(check1.status, "checked");
  assert.deepEqual(check1.keepRunning, []);
  const scheduler = fixture.scheduler!;
  scheduler.stopped.add(sidecarName);
  scheduler.stopped.add(connectorName);
  scheduler.stopped.add(tunnelName);
  const apply1 = await runInstallCommand(parseInstallArguments([...ingressFlags, "--expect-host-state", snapshot1], request.nodeId), candidate);
  assert.equal(apply1.status, "written", apply1.status === "refused" ? apply1.reason : "");

  // Second: request switches to a new tunnel id and credentials file.
  const snapshot2 = join(fixture.root, "snapshot-rotate.json");
  const rotateFlags = ["install", "--role", "host", "--overwrite", "--tunnel-id", randomUUID(), "--tunnel-credentials-file", credB];
  const check2 = await runInstallCommand(parseInstallArguments([...rotateFlags, "--check", "--write-host-state", snapshot2], request.nodeId), candidate);
  assert.equal(check2.status, "checked");
  assert.deepEqual(check2.keepRunning, []);
  scheduler.stopped.add(sidecarName);
  scheduler.stopped.add(connectorName);
  scheduler.stopped.add(tunnelName);
  const apply2 = await runInstallCommand(parseInstallArguments([...rotateFlags, "--expect-host-state", snapshot2], request.nodeId), candidate);
  assert.equal(apply2.status, "written", apply2.status === "refused" ? apply2.reason : "");
}));

void test("after the installs, every home and state variable still points into a temporary folder", () => {
  const temporary = [tmpdir(), realpathSync.native(tmpdir())];
  for (const name of isolatedHome.variables) {
    const value = process.env[name] ?? "";
    const offsets = temporary.map((folder) => relative(folder, value));
    assert.ok(isAbsolute(value) && offsets.some((offset) => offset !== "" && !offset.startsWith("..") && !isAbsolute(offset)), `${name} is ${value}`);
  }
});
