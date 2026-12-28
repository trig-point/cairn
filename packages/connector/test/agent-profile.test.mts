import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { WebSocketServer } from "ws";
import { CLAUDE_PROFILE_BLOCKING_HANDLER, LANE_PROFILE_SUBPROTOCOL, parseConnectorFrame, type AgentProfileReplyFrame, type AgentProfileRequest } from "@cairn/contract/fleet";
import { AgentProfileRequester, profileDigest, type AgentProfileExchange } from "../src/agent-profile.ts";
import { nodeLockPath } from "../src/actions/node-lock.ts";
import { AgentProfileStore, readVerifiedAgentProfile, type DesiredAgentProfile } from "../src/agent-profile-store.ts";
import { AgentProfileReconciler } from "../src/agent-profile-reconciler.ts";
import { SYSTEM_DURABLE_WRITE_OPERATIONS } from "../src/durable-write.ts";
import { stageClaudeProfile, verifyHistoricalClaudeProfile, verifyPreparedClaudeProfile, verifyStagedClaudeProfile } from "../src/claude-profile-install.ts";
import { hasClaudeProfileSession, prepareClaudeProfileLaunch, readClaudeProfileSession } from "../src/claude-profile-launch.ts";
import { probeClaudeProfileDiscovery, probeClaudeProfileHooks } from "../src/claude-profile-probe.ts";
import { LaunchRouteTable } from "../src/launch-routes.ts";
import { ClaudeSettingsFiles } from "../src/model-gateway/claude-settings-files.ts";
import { launchArgsWith } from "./support/subscription-launch.mts";
import { readClaudeResumeApproval } from "../src/claude-resume-approval.ts";

void test("aborting an open profile lane closes its socket and rejects approval", async (context) => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0, handleProtocols: () => LANE_PROFILE_SUBPROTOCOL });
  context.after(() => { for (const socket of server.clients) socket.terminate(); server.close(); });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const abort = new AbortController();
  const closed = Promise.withResolvers<void>();
  server.once("connection", socket => {
    socket.once("close", () => closed.resolve());
    socket.once("message", () => abort.abort(new Error("approval cancelled")));
  });
  await assert.rejects(readClaudeResumeApproval(`ws://127.0.0.1:${address.port}`, "test-secret",
    selection("a", "instructions").identity, abort.signal), /approval cancelled/u);
  await closed.promise;
});

void test("an old epoch or wrong digest cannot satisfy a current file request on the same link", async () => {
  let expire: () => void = () => assert.fail("No profile timer registered");
  const requester = new AgentProfileRequester({ setTimeout: (callback) => { expire = callback; }, clearTimeout: () => undefined });
  let requestId = "";
  const link = { sendChecked(text: string) {
    const sent = parseConnectorFrame(text);
    assert.equal(sent.type, "connector.agent-profile.request");
    requestId = sent.requestId;
    return true;
  } };
  const current = { hostId: "profile-host", epoch: "11111111-1111-4111-8111-111111111111", revision: "a".repeat(64) };
  const observe = async (identity = current) => {
    const desired = requester.request(link, { operation: "desired" });
    requester.receive(link, { type: "connector.agent-profile.reply", operation: "desired", requestId,
      result: { outcome: "desired", identity, manifest: { version: 1, entries: [] } } });
    assert.equal((await desired).outcome, "desired");
  };
  await observe();
  assert.equal(requester.observesEpoch(link, current), true);
  assert.equal(requester.observesEpoch({ ...link }, current), false);
  const entry = { path: "AGENTS.md", sha256: createHash("sha256").update("").digest("hex") };
  const request = { operation: "file", identity: current, entry } as const;
  const send = (epoch: string, content = ""): AgentProfileReplyFrame => ({
    type: "connector.agent-profile.reply", operation: "file", requestId,
    result: { outcome: "file", identity: { ...current, epoch }, entry, content },
  });
  const stale = requester.request(link, request);
  requester.receive(link, send("22222222-2222-4222-8222-222222222222"));
  assert.deepEqual(await stale, { outcome: "refused", reason: "stale" });
  await observe();
  const outdated = requester.request(link, request);
  requester.receive(link, { type: "connector.agent-profile.reply", operation: "file", requestId, result: { outcome: "refused", reason: "stale" } });
  assert.equal((await outdated).outcome, "refused");
  assert.equal(requester.observesEpoch(link, current), false);
  await observe();
  const refreshing = requester.request(link, { operation: "desired" });
  expire();
  assert.equal((await refreshing).outcome, "timed-out");
  assert.equal(requester.observesEpoch(link, current), false);
  const accepted = requester.request(link, request);
  const oldTimeout = expire;
  const reply = send(current.epoch);
  requester.receive(link, reply);
  assert.deepEqual(await accepted, reply.result);
  const corrupt = requester.request(link, request);
  assert.deepEqual(await requester.request(link, request), { outcome: "refused", reason: "busy" });
  oldTimeout();
  requester.receive(link, send(current.epoch, "changed"));
  assert.deepEqual(await Promise.race([corrupt, Promise.resolve("still pending")]), { outcome: "digest-mismatch" });
  const timed = requester.request(link, request);
  expire();
  assert.deepEqual(await timed, { outcome: "timed-out" });
  const disconnected = requester.request(link, request);
  requester.linkGone(link);
  assert.deepEqual(await disconnected, { outcome: "disconnected" });
  const restored = { ...current, epoch: "22222222-2222-4222-8222-222222222222" };
  await observe(restored);
  assert.equal(requester.observesEpoch(link, current), false);
  assert.equal(requester.observesEpoch(link, restored), true);
});

const member = "member";

function selection(revision: string, content: string, path = "AGENTS.md"): DesiredAgentProfile {
  return { outcome: "desired", identity: { hostId: "host", epoch: "11111111-1111-4111-8111-111111111111", revision: revision.repeat(64) },
    manifest: { version: 1, entries: [{ path, sha256: createHash("sha256").update(content).digest("hex") }] } };
}

function localProfile(context: TestContext, operations = SYSTEM_DURABLE_WRITE_OPERATIONS) {
  const root = mkdtempSync(join(tmpdir(), "cairn-agent-profile-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const diagnostics: string[] = [];
  const store = new AgentProfileStore(root, member, operations);
  const reconciler = new AgentProfileReconciler(store, (message) => diagnostics.push(message));
  const read = () => readVerifiedAgentProfile(root, member);
  const run = async (request: (request: AgentProfileRequest) => AgentProfileExchange, owner = reconciler) => {
    owner.schedule({ owns: () => true, request: (requestInfo) => Promise.resolve(request(requestInfo)) });
    await owner.drained();
  };
  return { store, reconciler, diagnostics, read, run,
    path: (name: string) => join(root, "agent-profiles", profileDigest(basename(nodeLockPath(root, member))), name) };
}

function fileReply(request: Extract<AgentProfileRequest, { operation: "file" }>, content: string): AgentProfileExchange {
  return { outcome: "file", identity: request.identity, entry: request.entry, content };
}

void test("Codex startup reconciliation requires a fresh match for the verified profile", async context => {
  const { run, store, diagnostics } = localProfile(context);
  const installed = selection("a", "installed");
  await run(request => request.operation === "file" ? fileReply(request, "installed") : installed);
  const attempts: DesiredAgentProfile[] = [];
  const confirmations: boolean[] = [];
  const reconciler = new AgentProfileReconciler(store, message => diagnostics.push(message), async (desired, _owns, confirm) => {
    attempts.push(desired);
    confirmations.push(await confirm());
  });
  await run(() => ({ outcome: "refused", reason: "unavailable" }), reconciler);
  assert.deepEqual(attempts, []);
  const other = selection("a", "changed");
  await run(request => request.operation === "file" ? { outcome: "refused", reason: "unavailable" } : other, reconciler);
  assert.deepEqual(attempts, []);
  await run(() => installed, reconciler);
  let reads = 0;
  await run(() => ++reads === 1 ? installed : other, reconciler);
  assert.deepEqual(attempts, [installed, installed]);
  assert.deepEqual(confirmations, [true, false]);
});

void test("a changed manifest at activation discards staging and checks desired again", async (context) => {
  const { read, run, path } = localProfile(context);
  const first = selection("a", "old");
  const next = selection("a", "new");
  let desiredReads = 0;
  await run((request) => {
    if (request.operation !== "file") {
      if (++desiredReads === 2) assert.equal(existsSync(path("staging.json")), true);
      return desiredReads === 1 ? first : next;
    }
    if (request.entry.sha256 === first.manifest.entries[0]?.sha256) return fileReply(request, "old");
    assert.equal(existsSync(path("staging.json")), false);
    return fileReply(request, "new");
  });
  assert.equal(desiredReads, 4);
  assert.deepEqual(read(), { status: "verified", profile: { identity: next.identity, files: [{ ...next.manifest.entries[0], content: "new" }] } });
});

void test("interrupted staging keeps the last receipt and files available after restart", async (context) => {
  let interrupt = false;
  const operations = { ...SYSTEM_DURABLE_WRITE_OPERATIONS, fsync: (descriptor: number) => {
    if (interrupt) throw new Error("interrupted staging");
    SYSTEM_DURABLE_WRITE_OPERATIONS.fsync(descriptor);
  } };
  const { read, run, path, store, diagnostics } = localProfile(context, operations);
  const first = selection("a", "last\n");
  await run((request) => request.operation === "file" ? fileReply(request, "last\n") : first);
  const previous = readFileSync(path("current.json"));
  const next = selection("b", "replacement");
  interrupt = true;
  await run((request) => request.operation === "file" ? fileReply(request, "replacement") : next);
  assert.match(diagnostics.at(-1) ?? "", /interrupted staging/);
  assert.deepEqual(readFileSync(path("current.json")), previous);
  const leftover = path(".staging.json.11111111-1111-4111-8111-111111111111.tmp");
  writeFileSync(leftover, "unfinished");
  writeFileSync(path("staging.json"), "also unfinished");
  interrupt = false;
  await run(() => ({ outcome: "no-profile", hostId: "host", epoch: null }), new AgentProfileReconciler(store, (message) => diagnostics.push(message)));
  assert.match(diagnostics.at(-1) ?? "", /no-profile.*last verified host\//);
  assert.equal(existsSync(leftover) || existsSync(path("staging.json")), false);
  assert.equal(read().status, "verified");
  assert.deepEqual(readFileSync(path("current.json")), previous);
});

void test("a failed post-rename sync keeps the new verified bundle readable", async (context) => {
  let failure = false;
  let syncs = 0;
  const operations = { ...SYSTEM_DURABLE_WRITE_OPERATIONS, rename: (from: string, to: string) => {
    SYSTEM_DURABLE_WRITE_OPERATIONS.rename(from, to);
    failure = basename(to) === "current.json";
  }, syncDirectory: (directory: string) => {
    if (failure) { failure = false; throw new Error("sync failed"); }
    syncs += 1;
    SYSTEM_DURABLE_WRITE_OPERATIONS.syncDirectory(directory);
  } };
  const { read, run, diagnostics } = localProfile(context, operations);
  const desired = selection("a", "ready");
  await run((request) => request.operation === "file" ? fileReply(request, "ready") : desired);
  assert.match(diagnostics.at(-1) ?? "", /crash durability is unknown.*last verified host\//);
  assert.equal(read().status, "verified");
  const before = syncs;
  const replay: string[] = [];
  await run((request) => { replay.push(request.operation); return desired; });
  assert.deepEqual(replay, ["desired"]);
  assert.ok(syncs > before);
});

void test("confirmed revocation blocks new reads until a verified admission", async (context) => {
  const { read, run, path, store, reconciler } = localProfile(context);
  const hook = '{"handler":"record-start"}\n';
  const desired = selection("a", hook, "hooks/start.json");
  const serve = (request: AgentProfileRequest) => request.operation === "file" ? fileReply(request, hook) : desired;
  await run(serve);
  const verified = read();
  assert.deepEqual(verified, { status: "verified", profile: { identity: desired.identity,
    files: [{ ...desired.manifest.entries[0], content: hook, handler: "record-start" }] } });
  const previous = readFileSync(path("current.json"));
  store.commit(() => reconciler.revoke());
  assert.deepEqual(read(), { status: "revoked" });
  assert.deepEqual(readFileSync(path("current.json")), previous);
  const restarted = new AgentProfileReconciler(store, () => undefined);
  const invalid = '{"handler":"record-start"} ';
  const malformed = selection("b", invalid, "hooks/start.json");
  await run((request) => request.operation === "file" ? fileReply(request, invalid) : malformed, restarted);
  assert.deepEqual(read(), { status: "revoked" });
  await run(serve, restarted);
  assert.deepEqual(read(), verified);
});

function claudeStageScene(context: TestContext, executable?: string) {
  const stateRoot = mkdtempSync(join(tmpdir(), "cairn-claude-stage-"));
  context.after(() => rmSync(stateRoot, { recursive: true, force: true }));
  const target = { stateRoot, nodeId: member, executable: executable ?? join(stateRoot, "fixture-binary"), signal: context.signal };
  if (executable === undefined) writeFileSync(target.executable, Buffer.from("cffaedfe", "hex"), { mode: 0o700 });
  const store = new AgentProfileStore(stateRoot, member);
  const publish = (revision: string, rules = `Approved profile rules ${revision}\n`, withPolicy = false, epoch?: string) => {
    const desired = selection(revision, rules);
    const markdown = {
      "skills/orchestrator/SKILL.md": `---\nname: orchestrator\ndescription: Native proof\n---\n\nOpen [workflow](../../workflows/managed-lane-launch.md).\n\nSkill body ${revision}.\n`,
      "skills/orchestrator/references/late.md": `late-reference-${revision}\n`,
      "workflows/managed-lane-launch.md": `workflow-${revision}\n`,
    };
    const files = Object.entries(markdown);
    if (withPolicy) files.push(["hooks/required.json", JSON.stringify({ handler: CLAUDE_PROFILE_BLOCKING_HANDLER }) + "\n"]);
    desired.manifest.entries.push(...files.map(([path, content]) => ({ path, sha256: profileDigest(content) })));
    const selected = epoch === undefined ? desired : { ...desired, identity: { ...desired.identity, epoch } };
    store.stage({ desired: selected, contents: [rules, ...files.map(([, content]) => content)] });
    store.publish();
    return selected.identity;
  };
  return { store, target, publish };
}

const qualifiedFixture = {
  qualify: () => Promise.resolve(),
  syncDirectory: SYSTEM_DURABLE_WRITE_OPERATIONS.syncDirectory,
};

function stagedReceipt(pluginDirectory: string): string {
  const directory = dirname(pluginDirectory);
  return join(dirname(directory), readdirSync(dirname(directory)).find(name => name.startsWith(basename(directory) + "-"))!);
}

void test("Claude stages a Markdown-only revision Codex reads, with its blocking hook from the adapter", { skip: process.platform !== "darwin" }, async context => {
  const { target, publish } = claudeStageScene(context);
  publish("a");
  const read = readVerifiedAgentProfile(target.stateRoot, target.nodeId);
  assert.equal(read.status, "verified");
  assert.deepEqual(read.profile.files.filter(file => file.path.startsWith("hooks/")), []);
  const pin = await stageClaudeProfile(target, qualifiedFixture);
  const hook = JSON.stringify({ handler: CLAUDE_PROFILE_BLOCKING_HANDLER }) + "\n";
  const hookPath = join(dirname(pin.pluginDirectory), "hooks", `${CLAUDE_PROFILE_BLOCKING_HANDLER}.json`);
  assert.deepEqual(pin.policies, [{ path: hookPath, digest: profileDigest(hook), handler: CLAUDE_PROFILE_BLOCKING_HANDLER }]);
  assert.equal(readFileSync(hookPath, "utf8"), hook);
  assert.ok(pin.dispatcherPath !== undefined && existsSync(pin.dispatcherPath));
});

void test("historical Claude resume requires the original qualified tree and current epoch", { skip: process.platform !== "darwin" }, async context => {
  const { target, publish } = claudeStageScene(context);
  publish("a", undefined, true);
  const cached = readVerifiedAgentProfile(target.stateRoot, target.nodeId);
  assert.equal(cached.status, "verified");
  const original = await stageClaudeProfile(target, qualifiedFixture);
  publish("b", undefined, true);
  await stageClaudeProfile(target, qualifiedFixture);
  assert.deepEqual(await verifyHistoricalClaudeProfile(target, cached.profile), original);
  publish("c", undefined, true, "33333333-3333-4333-8333-333333333333");
  await assert.rejects(verifyHistoricalClaudeProfile(target, cached.profile), /epoch changed/u);
  publish("b", undefined, true);
  assert.ok(original.dispatcherPath);
  const dispatcher = original.dispatcherPath;
  const receipt = stagedReceipt(original.pluginDirectory);
  const record = JSON.parse(readFileSync(receipt, "utf8")) as { files: [string, string][]; treeDigest: string };
  const changed = "// Local dispatcher replacement\n";
  record.files.find(([name]) => name === "runtime/dispatch.mts")![1] = profileDigest(changed);
  record.treeDigest = profileDigest(JSON.stringify(record.files));
  rmSync(dispatcher);
  rmSync(receipt);
  writeFileSync(dispatcher, changed, { mode: 0o400 });
  writeFileSync(receipt, JSON.stringify(record) + "\n", { mode: 0o400 });
  await assert.rejects(verifyHistoricalClaudeProfile(target, cached.profile), /drift at runtime\/dispatch/u);
  rmSync(dirname(original.pluginDirectory), { recursive: true });
  await assert.rejects(verifyHistoricalClaudeProfile(target, cached.profile), { code: "ENOENT" });
});

void test("a missing managed pin and malformed pin cannot become legacy Claude sessions", { skip: process.platform === "win32" }, async context => {
  const { target } = claudeStageScene(context);
  const sessionId = "11111111-1111-4111-8111-111111111111";
  const path = join(target.stateRoot, "claude-profile-sessions", profileDigest(target.nodeId), sessionId);
  const read = () => readClaudeProfileSession(target.stateRoot, target.nodeId, sessionId);
  assert.equal(read(), undefined);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(`${path}.managed`, sessionId, { mode: 0o400 });
  assert.throws(read, /pin could not be verified/u);
  writeFileSync(path, "{}", { mode: 0o400 });
  assert.throws(read, /pin could not be verified/u);
  assert.equal(await hasClaudeProfileSession(target.stateRoot, target.nodeId, sessionId), true);
});

function driftClaudeTree(pluginDirectory: string): void {
  const workflow = join(pluginDirectory, "workflows", "managed-lane-launch.md");
  rmSync(workflow);
  writeFileSync(workflow, "Local drift.\n", { mode: 0o400 });
}

void test("Claude staging verifies every native discovery entry and pins the executable", { skip: process.platform !== "darwin" }, async context => {
  const { target, publish } = claudeStageScene(context);
  await assert.rejects(stageClaudeProfile(target, qualifiedFixture), /profile is absent/);
  publish("a", "");
  await assert.rejects(stageClaudeProfile(target, qualifiedFixture), /needs rules/);
  const link = "skills/orchestrator/references/late.md";
  const approved = `Approved profile rules a\n\n[Reference](${link})\n`;
  const identity = publish("a", approved);
  const staged = await stageClaudeProfile(target, qualifiedFixture);
  assert.deepEqual(await verifyStagedClaudeProfile(target, identity), staged);
  assert.equal(readFileSync(join(staged.rulesDirectory, "CLAUDE.md"), "utf8"), approved);
  assert.equal(readFileSync(join(staged.rulesDirectory, link), "utf8"), "late-reference-a\n");
  assert.equal(readFileSync(join(staged.pluginDirectory, "workflows", "managed-lane-launch.md"), "utf8"), "workflow-a\n");

  const extra = join(staged.pluginDirectory, "settings.json");
  writeFileSync(extra, "{}");
  await assert.rejects(verifyStagedClaudeProfile(target, identity), /drift at plugin\/settings.json/);
  rmSync(extra);
  const rules = join(staged.rulesDirectory, "CLAUDE.md");
  rmSync(rules);
  symlinkSync(join(staged.pluginDirectory, "workflows", "managed-lane-launch.md"), rules);
  await assert.rejects(verifyStagedClaudeProfile(target, identity), /drift at plugin\/CLAUDE.md/);
  rmSync(rules);
  await assert.rejects(verifyStagedClaudeProfile(target, identity), /files are missing/);
  writeFileSync(rules, "Wrong rules\n", { mode: 0o400 });
  await assert.rejects(verifyStagedClaudeProfile(target, identity), /drift at plugin\/CLAUDE.md/);
  rmSync(rules);
  writeFileSync(rules, approved, { mode: 0o600 });
  await assert.rejects(verifyStagedClaudeProfile(target, identity), /drift at plugin\/CLAUDE.md/);
  chmodSync(rules, 0o400);
  writeFileSync(target.executable, "#!/usr/bin/env node\n");
  await assert.rejects(verifyStagedClaudeProfile(target, identity), /native Claude binary/);
  writeFileSync(target.executable, Buffer.from("cffaedfe01", "hex"));
  await assert.rejects(verifyStagedClaudeProfile(target, identity), /receipt is missing for this executable/);
});

void test("an unconfirmed Claude receipt preserves the prior revision and a revoked member cannot verify a pin", {
  skip: process.platform !== "darwin",
}, async context => {
  const { target, publish, store } = claudeStageScene(context);
  publish("a");
  const previous = await stageClaudeProfile(target, qualifiedFixture);
  const memberDirectory = dirname(dirname(previous.pluginDirectory));
  const receipt = join(memberDirectory, readdirSync(memberDirectory).find(path => path.endsWith(".json"))!);
  const originalReceipt = readFileSync(receipt);

  const next = publish("b");
  const faulty = (path: string) => {
    if (readdirSync(memberDirectory).filter(name => name.endsWith(".current")).length === 2) {
      throw new Error("readback sync failed");
    }
    qualifiedFixture.syncDirectory(path);
  };
  await assert.rejects(stageClaudeProfile(target, { ...qualifiedFixture, syncDirectory: faulty }), /readback sync failed.*after the rename/);
  assert.deepEqual(readFileSync(receipt), originalReceipt);
  await assert.rejects(verifyStagedClaudeProfile(target, next), /switch needs recovery/);
  const recovered = await stageClaudeProfile(target, qualifiedFixture);
  assert.deepEqual(await verifyStagedClaudeProfile(target, next), recovered);
  assert.equal(recovered.identity.revision, next.revision);
  await assert.rejects(verifyStagedClaudeProfile(target, next, path => {
    qualifiedFixture.syncDirectory(path);
    store.revoke();
  }), /profile is revoked/);
  assert.equal(readFileSync(join(previous.rulesDirectory, "CLAUDE.md"), "utf8"), "Approved profile rules a\n");
});

void test("Claude rolls back an interrupted restage and retains retired receipts across boots", {
  skip: process.platform !== "darwin",
}, async context => {
  const { target, publish } = claudeStageScene(context);
  const firstBoot = { ...qualifiedFixture, bootId: () => Promise.resolve("11111111-1111-4111-8111-111111111111") };
  const secondBoot = { ...qualifiedFixture, bootId: () => Promise.resolve("22222222-2222-4222-8222-222222222222") };
  const identity = publish("a");
  const original = await stageClaudeProfile(target, firstBoot);
  const firstReceipt = stagedReceipt(original.pluginDirectory);
  const originalReceipt = readFileSync(firstReceipt);
  const memberDirectory = dirname(firstReceipt);
  const intent = readdirSync(memberDirectory).find(name => name.endsWith(".current"))!.replace(/current$/u, "intent");
  driftClaudeTree(original.pluginDirectory);
  let abandoned = "";
  await assert.rejects(stageClaudeProfile(target, { ...firstBoot,
    qualify: candidate => {
      abandoned = candidate.pluginDirectory;
      return Promise.resolve();
    },
    syncDirectory: path => {
      if (existsSync(join(memberDirectory, intent))) throw new Error("Interrupted before pointer switch.");
      qualifiedFixture.syncDirectory(path);
    },
  }), /Interrupted before pointer switch/);
  await assert.rejects(verifyStagedClaudeProfile(target, identity), /switch needs recovery/);
  const restaged = await stageClaudeProfile(target, firstBoot);
  assert.equal(existsSync(abandoned), false);
  assert.equal(existsSync(join(memberDirectory, intent)), false);
  assert.notEqual(restaged.pluginDirectory, original.pluginDirectory);
  await stageClaudeProfile(target, firstBoot);
  assert.equal(existsSync(original.pluginDirectory), true);
  await stageClaudeProfile(target, secondBoot);
  assert.equal(existsSync(original.pluginDirectory), false);
  assert.deepEqual(readFileSync(firstReceipt), originalReceipt);
  assert.deepEqual(await verifyStagedClaudeProfile(target, identity), restaged);
});

void test("a losing Claude restage keeps the winner and refuses a copied receipt", {
  skip: process.platform !== "darwin",
}, async context => {
  const { target, publish } = claudeStageScene(context);
  const identity = publish("a");
  const original = await stageClaudeProfile(target, qualifiedFixture);
  let winner = original;
  chmodSync(join(original.pluginDirectory, "workflows"), 0o000);
  await assert.rejects(stageClaudeProfile(target, {
    ...qualifiedFixture, qualify: async () => { winner = await stageClaudeProfile(target, qualifiedFixture); },
  }), /Retry staging/);
  chmodSync(join(original.pluginDirectory, "workflows"), 0o700);
  assert.notEqual(winner.pluginDirectory, original.pluginDirectory);
  assert.deepEqual(await verifyStagedClaudeProfile(target, identity), winner);
  const verified = readVerifiedAgentProfile(target.stateRoot, target.nodeId);
  assert.equal(verified.status, "verified");
  assert.throws(() => verifyPreparedClaudeProfile(target, verified.profile, original), /changed before launch/);
  const currentReceipt = stagedReceipt(winner.pluginDirectory);
  rmSync(currentReceipt);
  writeFileSync(currentReceipt, readFileSync(stagedReceipt(original.pluginDirectory)), { mode: 0o400 });
  await assert.rejects(verifyStagedClaudeProfile(target, identity), /receipt changed/);
});

void test("Claude cleanup keeps a foreign directory placed at the old profile path", {
  skip: process.platform !== "darwin",
}, async context => {
  const { target, publish } = claudeStageScene(context);
  publish("a");
  const firstBoot = { ...qualifiedFixture, bootId: () => Promise.resolve("11111111-1111-4111-8111-111111111111") };
  const secondBoot = { ...qualifiedFixture, bootId: () => Promise.resolve("22222222-2222-4222-8222-222222222222") };
  const original = dirname((await stageClaudeProfile(target, firstBoot)).pluginDirectory);
  renameSync(original, original + ".saved");
  mkdirSync(original, { mode: 0o700 });
  const witness = join(original, "local-data");
  writeFileSync(witness, "Unrelated local data.");
  await stageClaudeProfile(target, firstBoot);
  assert.equal(readFileSync(witness, "utf8"), "Unrelated local data.");
  await stageClaudeProfile(target, secondBoot);
  assert.equal(readFileSync(witness, "utf8"), "Unrelated local data.");
});

void test("a legacy Claude tree can be restaged and malformed selection cannot fall back to it", {
  skip: process.platform !== "darwin",
}, async context => {
  const { target, publish } = claudeStageScene(context);
  const identity = publish("a");
  const generated = await stageClaudeProfile(target, qualifiedFixture);
  const generatedDirectory = dirname(generated.pluginDirectory);
  const receipt = stagedReceipt(generated.pluginDirectory);
  const memberDirectory = dirname(receipt);
  const pointer = readdirSync(memberDirectory).find(name => name.endsWith(".current"))!;
  const legacy = join(memberDirectory, pointer.slice(0, -8));
  const { directory, directoryIdentity, treeDigest, ...legacyReceipt } = JSON.parse(readFileSync(receipt, "utf8")) as Record<string, unknown>;
  assert.equal(directory, generatedDirectory);
  assert.ok(typeof directoryIdentity === "string");
  assert.ok(typeof treeDigest === "string");
  assert.match(treeDigest, /^[a-f0-9]{64}$/u);
  renameSync(generatedDirectory, legacy);
  writeFileSync(legacy + receipt.slice(generatedDirectory.length), JSON.stringify(legacyReceipt) + "\n", { mode: 0o400 });
  rmSync(join(memberDirectory, pointer));
  rmSync(join(memberDirectory, `${basename(legacy)}.retired.${basename(legacy)}`));
  const legacyPin = await verifyStagedClaudeProfile(target, identity);
  assert.equal(legacyPin.pluginDirectory, join(legacy, "plugin"));
  const cached = readVerifiedAgentProfile(target.stateRoot, target.nodeId);
  assert.equal(cached.status, "verified");
  await assert.rejects(verifyHistoricalClaudeProfile(target, cached.profile), /receipt changed/u);
  driftClaudeTree(legacyPin.pluginDirectory);
  const replacement = await stageClaudeProfile(target, qualifiedFixture);
  assert.notEqual(replacement.pluginDirectory, legacyPin.pluginDirectory);
  rmSync(join(memberDirectory, pointer));
  await assert.rejects(verifyStagedClaudeProfile(target, identity), /selection is missing/);
  writeFileSync(join(memberDirectory, pointer), "{}", { mode: 0o400 });
  await assert.rejects(verifyStagedClaudeProfile(target, identity), /Invalid Claude profile selection/);
});

const nativeClaude = process.env.CAIRN_TEST_CLAUDE;
const needsNativeClaude = process.platform !== "darwin" || nativeClaude === undefined ? "requires CAIRN_TEST_CLAUDE on macOS" : false;

void test("a rejected Claude discovery leaves no discovery receipt", { skip: process.platform !== "darwin" }, async context => {
  const { target, publish } = claudeStageScene(context);
  const identity = publish("a");
  await assert.rejects(stageClaudeProfile(target, {
    ...qualifiedFixture, qualify: () => Promise.reject(new Error("Wrong native rules.")),
  }), /Wrong native rules/);
  await assert.rejects(verifyStagedClaudeProfile(target, identity), /receipt is missing/);
  await assert.rejects(stageClaudeProfile(target, {
    ...qualifiedFixture, syncDirectory: path => {
      const pointer = readdirSync(path).find(name => name.endsWith(".current"));
      if (pointer !== undefined) rmSync(join(path, pointer));
      qualifiedFixture.syncDirectory(path);
    },
  }), /switch was rolled back/);
  await assert.rejects(verifyStagedClaudeProfile(target, identity), /receipt is missing/);
});

void test("a real Claude hook blocks independently of the native deny and vice versa", { skip: needsNativeClaude }, async context => {
  const { target, publish } = claudeStageScene(context, nativeClaude);
  publish("a", undefined, true);
  const pin = await stageClaudeProfile(target, qualifiedFixture);
  assert.ok(pin.dispatcherPath);
  await probeClaudeProfileHooks(pin, pin.executable, pin.version, context.signal, pin.dispatcherPath, process.execPath, "bypass", true);
  await probeClaudeProfileHooks(pin, pin.executable, pin.version, context.signal, pin.dispatcherPath, process.execPath, "default");
});

void test("Claude profile launch refuses ambiguous policy and leaves an opaque route in place", { skip: needsNativeClaude }, async context => {
  const { target, publish } = claudeStageScene(context, nativeClaude);
  const identity = publish("a", undefined, true);
  const pin = await stageClaudeProfile(target, qualifiedFixture);
  const home = realpathSync(target.stateRoot);
  const config = join(home, ".claude");
  const cwd = join(home, "workspace");
  mkdirSync(cwd);
  mkdirSync(join(config, "plugins"), { recursive: true });
  const trust = join(home, ".claude.json");
  const trusted = { hasTrustDialogAccepted: true };
  const opaque = join(home, "route.json");
  const opaqueBytes = '{"env":{"ANTHROPIC_API_KEY":"fixture-opaque-key"}}';
  writeFileSync(opaque, opaqueBytes);
  const files = new ClaudeSettingsFiles({ routeDirectory: join(home, "generated") });
  const routes = new LaunchRouteTable({ claude: { label: "fixture route", settingsFile: opaque } });
  const launch = { ...target, identity, cwd, environment: { HOME: home }, permissionMode: "default" as const,
    route: (paneId: string, settings: Readonly<Record<string, unknown>>) =>
      launchArgsWith(routes, undefined, "claude", paneId, 0, files, config, cwd, undefined, settings),
  };
  writeFileSync(trust, JSON.stringify({ projects: { [cwd]: trusted } }));
  await assert.rejects(prepareClaudeProfileLaunch(launch), /Trust .* in Claude/);
  writeFileSync(trust, JSON.stringify({ projects: { [cwd]: trusted, [pin.rulesDirectory]: trusted } }));
  mkdirSync(join(config, "state"));
  for (const { path, content, reason } of [
    { path: join(config, "settings.json"), content: '{"disableAllHooks":true}', reason: /may mask/ },
    { path: join(config, "settings.json"), content: '{', reason: /malformed/ },
    { path: join(config, "settings.json"), content: '{"permissions":{"allow":["WebFetch"]}}', reason: /foreign allow/ },
    { path: join(config, "plugins", "installed_plugins.json"), content: JSON.stringify({ plugins: { [pin.namespace + "@fixture"]: [] } }), reason: /overlaps/ },
    { path: join(config, "CLAUDE.md"), content: "Legacy home rules", reason: /memory may overlap/ },
    { path: join(config, "managed-settings.json"), content: "{}", reason: /managed policy/ },
    { path: join(config, "state", "hybrid-settings.json"), content: "{}", reason: /managed policy/ },
    { path: join(config, ".config.json"), content: "{}", reason: /trust source is unclear/ },
  ]) {
    writeFileSync(path, content);
    await assert.rejects(prepareClaudeProfileLaunch(launch), reason);
    rmSync(path);
  }
  await assert.rejects(prepareClaudeProfileLaunch(launch), /route settings cannot be composed/);
  assert.equal(readFileSync(opaque, "utf8"), opaqueBytes);
  assert.equal(existsSync(join(home, "generated")), false);
  driftClaudeTree(pin.pluginDirectory);
  const replacement = await stageClaudeProfile(target, qualifiedFixture);
  await assert.rejects(prepareClaudeProfileLaunch(launch), {
    message: `Trust ${replacement.rulesDirectory} in Claude.`,
  });
});

void test("a real Claude session reads pinned skills and references after a new revision stages", {
  skip: needsNativeClaude,
}, async context => {
  const { target, publish } = claudeStageScene(context, nativeClaude);
  const first = publish("a");
  await assert.rejects(stageClaudeProfile({ ...target, executable: process.execPath }), /Claude Code version is unqualified/);
  const old = await stageClaudeProfile(target);
  assert.deepEqual(old.identity, first);
  const path = "skills/orchestrator/references/late.md";
  const completed: string[] = [];
  await assert.rejects(stageClaudeProfile(target, {
    ...qualifiedFixture,
    qualify: (layout, executable, version, signal) => probeClaudeProfileDiscovery(layout, executable, version, signal, {
      reference: { path, marker: "late-reference-a" },
      skillMarker: () => "Skill body a.",
      onComplete: () => { completed.push("old"); },
      onDiscovery: async sameHome => {
        const second = publish("b");
        const staged = await stageClaudeProfile(target, {
          ...qualifiedFixture,
          qualify: (candidate, program, candidateVersion, candidateSignal) =>
            sameHome(candidate, program, candidateVersion, candidateSignal, {
              reference: { path, marker: "late-reference-b" },
              skillMarker: () => "Skill body b.",
              onComplete: () => { completed.push("new"); },
            }),
        });
        assert.deepEqual(staged.identity, second);
      },
    }),
  }), /Member profile revision changed/);
  assert.deepEqual(completed, ["new", "old"]);
});

void test("real Claude keeps reading its pinned tree after a same-revision restage", { skip: needsNativeClaude }, async context => {
  const { target, publish } = claudeStageScene(context, nativeClaude);
  const identity = publish("a");
  const original = await stageClaudeProfile(target);
  const completed: string[] = [];
  const reference = { path: "skills/orchestrator/references/late.md", marker: "late-reference-a" };
  await probeClaudeProfileDiscovery(original, original.executable, original.version, context.signal, {
    reference, skillMarker: () => "Skill body a.", onComplete: () => { completed.push("original"); },
    onDiscovery: async sameHome => {
      driftClaudeTree(original.pluginDirectory);
      await assert.rejects(verifyStagedClaudeProfile(target, identity), /profile drift/);
      const replacement = await stageClaudeProfile(target, {
        ...qualifiedFixture, qualify: (candidate, program, version, signal) => sameHome(candidate, program, version, signal, {
          reference, skillMarker: () => "Skill body a.", onComplete: () => { completed.push("replacement"); },
        }),
      });
      assert.notEqual(replacement.pluginDirectory, original.pluginDirectory);
      assert.equal(readFileSync(join(replacement.pluginDirectory, "workflows", "managed-lane-launch.md"), "utf8"), "workflow-a\n");
      assert.equal(readFileSync(join(original.pluginDirectory, "workflows", "managed-lane-launch.md"), "utf8"), "Local drift.\n");
      assert.deepEqual(await verifyStagedClaudeProfile(target, identity), replacement);
    },
  });
  assert.deepEqual(completed, ["replacement", "original"]);
});

void test("prepareClaudeProfileLaunch passes skillOverrides into the route settings file", {
  skip: process.platform !== "darwin",
}, async context => {
  const { target, publish } = claudeStageScene(context);
  const identity = publish("a", undefined, true);
  const pin = await stageClaudeProfile(target, qualifiedFixture);
  const home = realpathSync(target.stateRoot);
  const config = join(home, ".claude");
  const cwd = join(home, "workspace");
  mkdirSync(cwd);
  mkdirSync(join(config, "plugins"), { recursive: true });
  const trust = join(home, ".claude.json");
  const trusted = { hasTrustDialogAccepted: true };
  writeFileSync(trust, JSON.stringify({ projects: { [cwd]: trusted, [pin.rulesDirectory]: trusted } }));
  const files = new ClaudeSettingsFiles({ routeDirectory: join(home, "generated") });
  const routes = new LaunchRouteTable(undefined);
  let capturedSettings: Readonly<Record<string, unknown>> | undefined;
  await assert.rejects(prepareClaudeProfileLaunch({
    ...target, identity, cwd, environment: { HOME: home }, permissionMode: "default",
    skillOverrides: { "alpha-skill": "off" },
    route: async (paneId, settings) => {
      const outcome = await launchArgsWith(routes, undefined, "claude", paneId, 0, files, config, cwd, undefined, settings);
      assert.equal(outcome.accepted, true);
      capturedSettings = JSON.parse(readFileSync(outcome.flags[1]!, "utf8")) as Readonly<Record<string, unknown>>;
      outcome.release?.();
      return { accepted: false, reason: "captured-route" };
    },
  }), /captured-route/);
  assert.deepEqual(capturedSettings?.skillOverrides, { "alpha-skill": "off" });
});
