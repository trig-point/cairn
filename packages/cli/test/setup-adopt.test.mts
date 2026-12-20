import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { CairnConfigInput } from "@cairn/contract/config";
import { recordReceipt } from "@cairn/contract/install-receipt";
import { MEMBER_INSTALL_SERVICE_PREFIX, resolveHostInstallPaths } from "@cairn/contract/install-config";
import { ADOPT_HINT, adoptExistingConnector, legacyConnectorOnly } from "../src/setup-adopt.ts";
import { setupAnswersStep } from "../src/setup-answers.ts";
import { classifyMemberHandoffConfig } from "../src/member-handoff-config.ts";
import { memberHandoffPath } from "../src/member-handoff-guard.ts";
import { socketPath } from "../src/member-install-record.ts";
import type { SetupAnswers } from "../src/setup-answer-schema.ts";
import { legacyMemberText, memberObservation, retiredMemberFixture } from "./member-retired-key-fixture.mts";

const jobs = { connector: "com.example.connector", herdr: "com.example.herdr" };
const malformed = '{"token": synthetic-secret-4416}';

async function legacyFixture(context: { after: (run: () => Promise<void>) => void }) {
  const fixture = await retiredMemberFixture();
  context.after(() => fixture.close());
  const config = (await memberObservation(fixture)).effective as CairnConfigInput;
  config.connector!.uplink.url = "wss://127.0.0.1:18443/connector";
  config.sidecar.fleet = { machines: [] };
  const text = (change: (value: CairnConfigInput) => void = () => undefined) => {
    const value = structuredClone(config); change(value); return legacyMemberText(JSON.stringify(value), "{}");
  };
  await writeFile(fixture.paths.configPath, text());
  const record = await readFile(fixture.paths.recordPath, "utf8");
  await rm(fixture.paths.recordPath);
  const answers: SetupAnswers = { version: 1, role: "member", nodeId: config.daemon.nodeId, agents: ["claude", "codex"], gatewayKinds: [],
    destination: { hostNodeId: "host-node", uplinkUrl: config.connector!.uplink.url, reviewResearchHost: "host-node", modelGatewayMachine: "host-node" } };
  const calls: string[][] = [];
  const adopt = (chosen = jobs, read = (label: string): [string] | undefined => [`/opt/${label}`], given = answers) => adoptExistingConnector(chosen, given, {
    environment: fixture.context.environment, platform: "darwin", repositoryRoot: fixture.context.repositoryRoot, print: () => undefined,
    readArguments: label => Promise.resolve(read(label)),
    handoff: ({ qualification }) => { calls.push([qualification.connector.label, qualification.herdr.label, ...qualification.sockets]); return Promise.resolve("committed"); } });
  const withFile = async <Value,>(path: string, contents: string, run: () => Promise<Value>) => {
    await mkdir(dirname(path), { recursive: true }); await writeFile(path, contents, { mode: 0o600 });
    try { return await run(); } finally { await rm(path); }
  };
  return { fixture, config, text, record, answers, calls, adopt, withFile, host: resolveHostInstallPaths(fixture.context.environment, answers.nodeId) };
}

void test("adoption refuses host-owned state, config text, unread jobs and another adoption's record before the handoff, and recovers past all of them", async context => {
  const { fixture, config, text, record, answers, adopt, withFile, host, calls } = await legacyFixture(context);
  const write = (contents: string) => writeFile(fixture.paths.configPath, contents);
  const [hostOwned, installed] = [/^Error: Cannot exclude local host ownership\.$/u, /^Error: This member is already installed\.$/u];
  const adopted = JSON.parse(record) as { member: Record<string, unknown> };
  Object.assign(adopted.member, { uplinkUrl: answers.destination.uplinkUrl, reviewResearchHostNodeId: "host-node",
    retainedAdmission: { sourceCredentialPath: "/fixture/credential.json", preservedPaths: [], legacyConnector: { label: jobs.connector, plistPath: "/fixture/connector.plist" } },
    externalHerdr: { label: jobs.herdr, plistPath: "/fixture/herdr.plist", programPath: "/fixture/herdr", definitionDigest: "0".repeat(64),
      sockets: [{ url: "unix:/fixture/feed.sock", device: "1", inode: "2" }, { url: "unix:/fixture/client.sock", device: "1", inode: "3" }] } });
  const rerun = (run: () => Promise<unknown>) => () => withFile(fixture.paths.recordPath, JSON.stringify(adopted), run);
  const cases: [string, () => Promise<unknown>, RegExp][] = [
    ["managed jobs", () => adopt({ ...jobs, herdr: MEMBER_INSTALL_SERVICE_PREFIX + "herdr" }), hostOwned],
    ["a host install", () => withFile(fixture.paths.recordPath, JSON.stringify({ version: 1, services: {}, pendingRestarts: [], tunnelDigest: null }), () => adopt()), hostOwned],
    ["unrecognized publisher", () => withFile(host.publisherConfigPath, "{}", () => adopt()), hostOwned],
    ["a host listener", async () => { await write(text(value => { value.connector!.uplink.bindHost = "0.0.0.0"; })); return adopt(); }, hostOwned],
    ["config secrets", async () => { await write(malformed); return adopt(); }, /^Error: Cannot validate installed config\.$/u],
    ["an unread job", async () => { await write(text()); return adopt(jobs, label => label === jobs.herdr ? undefined : [label]); }, /^Error: Cannot read job com\.example\.herdr\.$/u],
    ["another adoption's Herdr", rerun(() => adopt({ ...jobs, herdr: "com.example.other" })), installed],
    ["another review host", rerun(() => adopt(jobs, undefined, { ...answers, destination: { ...answers.destination, reviewResearchHost: "other-node" } })), installed],
  ];
  for (const [name, run, refusal] of cases) await assert.rejects(run(), refusal, name);
  assert.equal(await rerun(() => adopt())(), "already adopted");
  assert.deepEqual(calls, []);
  assert.equal(await adopt(), "adopted");
  await write(malformed);
  const recover = () => withFile(memberHandoffPath(fixture.context.environment), "{}", () => adopt(jobs, () => undefined));
  assert.equal(await withFile(fixture.paths.recordPath, "{ not a record", recover), "adopted");
  assert.deepEqual(calls, [[jobs.connector, jobs.herdr, socketPath(config.daemon.stateFeedUrl), socketPath(config.connector!.daemon.clientSocketUrl)], [jobs.connector, jobs.herdr, "", ""]]);
});

void test("setup names the unqualified job and reason without exposing its command", { skip: process.platform !== "darwin" }, async context => {
  const { fixture, text, answers } = await legacyFixture(context);
  const { environment, repositoryRoot } = fixture.context;
  const legacyCredential = join(fixture.paths.cairnState, "legacy-credential.json");
  await writeFile(legacyCredential, await readFile(fixture.paths.credentialPath), { mode: 0o600 });
  await writeFile(fixture.paths.configPath, text(value => { value.connector!.uplink.credentialPath = legacyCredential; }));
  await writeFile(join(repositoryRoot, ".nvmrc"), process.versions.node + "\n");
  await recordReceipt(environment, "darwin", "fixture", { kind: "file", path: fixture.paths.configPath }, "shared");
  await assert.rejects(adoptExistingConnector(jobs, answers, {
    environment, repositoryRoot, platform: "darwin", print: () => undefined,
    readArguments: () => Promise.resolve(["/private/fixture-command"]),
  }), { message: `Cannot qualify ${jobs.connector}: job-unreadable.` });
});

void test("adoption preserves a standalone publisher and still refuses Cairn host files", { skip: process.platform === "win32" }, async context => {
  const { host, fixture, text, withFile, adopt, answers } = await legacyFixture(context);
  const localPublisher = { corpusHome: join(host.home, "snapshots"),
    canonical: { host: "publisher", authoringRoot: join(host.home, "notes") }, fetchIntervalMinutes: 5, freshnessWindowMinutes: 15 };
  const publisher = JSON.stringify({ ...localPublisher, remoteUrl: join(host.home, "publisher-remote") }, null, 2) + "\n";
  await withFile(host.publisherConfigPath, publisher, async () => {
    assert.equal(await adopt(), "adopted");
    assert.deepEqual(await readFile(host.publisherConfigPath), Buffer.from(publisher));
    assert.equal(await legacyConnectorOnly(text(), fixture.context.environment), true);
    const install = { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null };
    const markers = [
      ["tunnel config", host.tunnelConfigPath, "{}"], ["corpus bootstrap", host.corpusBootstrapPath, "{}"],
      ["install record", host.recordPath, JSON.stringify(install)], ["authoring root", host.authoringRoot, undefined],
    ] as const;
    for (const [name, path, contents] of markers) {
      const refuse = () => assert.rejects(adopt(), /Cannot exclude local host ownership/u, name);
      if (contents !== undefined) await withFile(path, contents, refuse);
      else {
        await mkdir(path);
        try { await refuse(); } finally { await rm(path, { recursive: true }); }
      }
    }
    const { hostExclusion: { standalonePublisher } } = await classifyMemberHandoffConfig(text(), fixture.context.environment, answers.nodeId, answers.destination.uplinkUrl);
    assert.ok(standalonePublisher);
    assert.equal(await standalonePublisher.verify(), true);
    await writeFile(host.publisherConfigPath, JSON.stringify(localPublisher));
    assert.equal(await standalonePublisher.verify(), false);
  });
  const unrecognizedPublishers = [["host-local", localPublisher], ["blank remote", { ...localPublisher, remoteUrl: " " }]] as const;
  for (const [name, config] of unrecognizedPublishers) {
    await withFile(host.publisherConfigPath, JSON.stringify(config), () => assert.rejects(adopt(), /Cannot exclude local host ownership/u, name));
  }
  await mkdir(host.publisherConfigPath);
  await assert.rejects(adopt(), /Cannot exclude local host ownership/u);
});

void test("plain setup names the adopt flags only for a member-shaped legacy connector with no host files", async context => {
  const state = await legacyFixture(context);
  const environment = state.fixture.context.environment;
  const step = await setupAnswersStep(state.answers, undefined).check({ answers: state.answers, environment, platform: process.platform, repositoryRoot: "/release" }, new AbortController().signal);
  assert.equal(step.state === "conflicting" && step.reason.startsWith(ADOPT_HINT), true);
  const reads = (contents: string) => () => legacyConnectorOnly(contents, environment);
  const plain = structuredClone(state.config);
  delete plain.sidecar.fleet;
  const cases: [string, () => Promise<boolean>, boolean][] = [
    ["legacy member", reads(state.text()), true],
    ["plain member", reads(JSON.stringify(plain)), false],
    ["host listener", reads(state.text(value => { value.connector!.uplink.bindHost = "0.0.0.0"; })), false],
    ["recorded install", () => state.withFile(state.fixture.paths.recordPath, state.record, reads(state.text())), false],
    ["host files", () => state.withFile(state.host.tunnelConfigPath, "{}", reads(state.text())), false],
  ];
  for (const [name, run, expected] of cases) assert.equal(await run(), expected, name);
});
