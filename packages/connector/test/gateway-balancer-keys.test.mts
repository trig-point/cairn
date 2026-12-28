import assert from "node:assert/strict";
import test from "node:test";
import { GATEWAY_KEY_PLACEHOLDER_PREFIX, MODEL_GATEWAY_IMAGES, gatewayKeyName, managedGatewayKeyOwner, type EarlierGatewayPin } from "@cairn/contract/fleet";
import { BalancerKeyAdmin } from "../src/model-gateway/balancer-keys.ts";
import type { DockerRunner } from "../src/model-gateway/docker-exec.ts";
import { FakeBalancers, PREVIOUS_TEAMCLAUDE_IMAGE, SteppedClock, earlierTeamClaudeImageInspect, fingerprintOf, parseInput, settleWith, teamClaudeImageInspect } from "./support/gateway-balancers.mts";

const options = { timeout: 10_000 };
const NAMES = { claude: "gw-teamclaude", codex: "gw-codex-lb" } as const;
const PORTS = { claude: 3456, codex: 2455 } as const;

function admin(balancers: FakeBalancers, clock = new SteppedClock(), ports: Partial<typeof PORTS> = PORTS): BalancerKeyAdmin {
  return new BalancerKeyAdmin({ docker: balancers.docker, ports, clock, containers: NAMES, probes: balancers.probes, acceptancePollMilliseconds: 500 });
}

async function issued(keys: BalancerKeyAdmin, nodeId: string, clock = new SteppedClock()): Promise<string> {
  const outcome = await settleWith(clock, keys.issue(nodeId));
  if (outcome.kind !== "ok") throw new Error(`issue refused: ${outcome.code}`);
  return outcome.value;
}

void test("each machine gets its own key, accepted by both balancers under a name that certifies it", options, async () => {
  const balancers = new FakeBalancers(NAMES);
  const keys = admin(balancers);
  const [alpha, beta] = [await issued(keys, "alpha"), await issued(keys, "beta")];
  assert.notEqual(alpha, beta);
  assert.equal(balancers.calls.find((call) => call.argv[0] === "image")?.argv.at(-1), teamClaudeImageInspect.Id);
  for (const [nodeId, key] of [["alpha", alpha], ["beta", beta]] as const) {
    assert.ok(balancers.teamClaudeAccepts(key) && balancers.codexAccepts(key), `${nodeId}'s key accepted by both`);
    const name = gatewayKeyName(nodeId, fingerprintOf(key));
    assert.ok(balancers.names().claude.includes(name) && balancers.names().codex.includes(name));
    assert.equal(managedGatewayKeyOwner(name, fingerprintOf(key)), nodeId);
  }
});

void test("a key travels on stdin only, never in an argument", options, async () => {
  const balancers = new FakeBalancers(NAMES);
  const key = await issued(admin(balancers), "alpha");
  assert.ok(balancers.calls.every((call) => !call.argv.some((argument) => argument.includes(key) || argument.includes(fingerprintOf(key)))));
  const teamClaudeCall = balancers.calls.find((call) => call.argv.includes("--user") && call.argv[0] === "exec");
  assert.equal(parseInput(teamClaudeCall?.input, "node")["key"], key);
});

void test("a second issue for a machine adds a key beside the first, never replacing it", options, async () => {
  const balancers = new FakeBalancers(NAMES);
  const keys = admin(balancers);
  const first = await issued(keys, "alpha");
  const second = await issued(keys, "alpha");
  assert.notEqual(first, second);
  assert.ok(balancers.teamClaudeAccepts(first) && balancers.codexAccepts(first), "the first key still works");
  assert.ok(balancers.teamClaudeAccepts(second) && balancers.codexAccepts(second));
});

void test("a key is reported only once both balancers accept it, polling on the stepped clock", options, async () => {
  const balancers = new FakeBalancers(NAMES);
  balancers.convergenceProbes = 6;
  const clock = new SteppedClock();
  await issued(admin(balancers, clock), "alpha", clock);
  assert.ok(clock.now() >= 1_000, "it waited at least one poll interval before the balancers converged");
});

void test("a container that is not the pinned tag mints nothing", options, async () => {
  const balancers = new FakeBalancers(NAMES);
  balancers.containerInspect.claude = balancers.containerInspect.claude.replace(/ghcr\.io\/karpeleslab\/teamclaude:[^"]+/u, PREVIOUS_TEAMCLAUDE_IMAGE.reference);
  assert.deepEqual(await admin(balancers).issue("alpha"), { kind: "refused", code: "gateway-container-mismatch" });
  assert.equal(balancers.calls.filter((call) => call.argv[0] === "exec").length, 0);
});

void test("an image whose digest is not the pinned one mints nothing", options, async () => {
  const balancers = new FakeBalancers(NAMES);
  balancers.imageInspect.claude = balancers.imageInspect.claude.replace(/ghcr\.io\/karpeleslab\/teamclaude@sha256:[0-9a-f]{64}/u, PREVIOUS_TEAMCLAUDE_IMAGE.repoDigest);
  assert.deepEqual(await admin(balancers).issue("alpha"), { kind: "refused", code: "gateway-container-mismatch" });
  assert.equal(balancers.calls.filter((call) => call.argv[0] === "exec").length, 0);
});

const PINNED_CLAUDE = MODEL_GATEWAY_IMAGES.claude;
const PINNED_CLAUDE_DIGEST = PINNED_CLAUDE.repoDigest.slice(PINNED_CLAUDE.repoDigest.indexOf("@"));
const OTHER_DIGEST = `@sha256:${"0".repeat(64)}`;
const [PINNED_CLAUDE_REPOSITORY] = PINNED_CLAUDE.repoDigest.split("@") as [string];
const WRONG_CLAUDE_REPOSITORY = PINNED_CLAUDE_REPOSITORY.replace(/\/[^/]+\//u, "/someone-else/");

function withClaudeReference(balancers: FakeBalancers, reference: string): FakeBalancers {
  balancers.containerInspect.claude = balancers.containerInspect.claude.replace(JSON.stringify(PINNED_CLAUDE.reference), JSON.stringify(reference));
  return balancers;
}

void test("a container started from the pinned tag, repo digest or tag with digest mints a key", options, async () => {
  for (const reference of [PINNED_CLAUDE.reference, PINNED_CLAUDE.repoDigest, `${PINNED_CLAUDE.reference}${PINNED_CLAUDE_DIGEST}`]) {
    const balancers = withClaudeReference(new FakeBalancers(NAMES), reference);
    const key = await issued(admin(balancers), "alpha");
    assert.ok(balancers.teamClaudeAccepts(key), reference);
  }
});

void test("a container reference naming another digest, tag or repository mints nothing", options, async () => {
  const repository = PINNED_CLAUDE_REPOSITORY;
  assert.notEqual(WRONG_CLAUDE_REPOSITORY, repository);
  const tag = PINNED_CLAUDE.reference.slice(repository.length);
  for (const reference of [
    `${PINNED_CLAUDE.reference}${OTHER_DIGEST}`,
    `${repository}${OTHER_DIGEST}`,
    `${repository}:1.1.31${PINNED_CLAUDE_DIGEST}`,
    `${WRONG_CLAUDE_REPOSITORY}${tag}${PINNED_CLAUDE_DIGEST}`,
    `${WRONG_CLAUDE_REPOSITORY}${PINNED_CLAUDE_DIGEST}`,
    `${PINNED_CLAUDE.reference}${PINNED_CLAUDE_DIGEST}${PINNED_CLAUDE_DIGEST}`,
  ]) {
    const balancers = withClaudeReference(new FakeBalancers(NAMES), reference);
    assert.deepEqual(await admin(balancers).issue("alpha"), { kind: "refused", code: "gateway-container-mismatch" }, reference);
    assert.equal(balancers.calls.filter((call) => call.argv[0] === "exec").length, 0, reference);
  }
});

void test("each accepted reference form still needs the pinned digest in the image's RepoDigests", options, async () => {
  for (const reference of [PINNED_CLAUDE.reference, PINNED_CLAUDE.repoDigest, `${PINNED_CLAUDE.reference}${PINNED_CLAUDE_DIGEST}`]) {
    for (const repoDigest of [PREVIOUS_TEAMCLAUDE_IMAGE.repoDigest, `${WRONG_CLAUDE_REPOSITORY}${PINNED_CLAUDE_DIGEST}`]) {
      const balancers = withClaudeReference(new FakeBalancers(NAMES), reference);
      balancers.imageInspect.claude = JSON.stringify([repoDigest]) + "\n";
      assert.deepEqual(await admin(balancers).issue("alpha"), { kind: "refused", code: "gateway-container-mismatch" }, `${reference} ${repoDigest}`);
      assert.equal(balancers.calls.filter((call) => call.argv[0] === "exec").length, 0, `${reference} ${repoDigest}`);
    }
  }
});

void test("codex-lb's keys are issued and cleaned up on the named image or the pin, and never on an unknown image", options, async () => {
  const LOCAL_IMAGE = `sha256:${"c".repeat(64)}`;
  const OTHER_IMAGE = `sha256:${"d".repeat(64)}`;
  for (const [label, codexImage, local, accepted] of [
    ["the named image", LOCAL_IMAGE, true, true],
    ["the pin while another image is named", OTHER_IMAGE, false, true],
    ["an image that is not the named one", OTHER_IMAGE, true, false],
    ["a local image with none named", undefined, true, false],
  ] as const) {
    const balancers = new FakeBalancers(NAMES);
    const containerId = balancers.containerId("codex");
    if (local) {
      balancers.containerInspect.codex = [containerId, true, "codex-lb:main-5b4b395", LOCAL_IMAGE].map((field) => JSON.stringify(field)).join(" ") + "\n";
      balancers.imageInspect.codex = "[]\n";
    }
    const revokedKey = "fixture-key:admin:revoked-0001";
    balancers.codexRows.push({ name: gatewayKeyName("revoked", fingerprintOf(revokedKey)), key: revokedKey, active: true });
    balancers.codexAuth = true;
    const keys = new BalancerKeyAdmin({ docker: balancers.docker, ports: PORTS, clock: new SteppedClock(), containers: NAMES, probes: balancers.probes,
      ...(codexImage === undefined ? {} : { codexImage }) });
    const outcome = await keys.issue("gateway");
    const cleanup = await keys.reconcile(["gateway"], "gateway");
    assert.equal(outcome.kind === "ok" && balancers.codexAccepts(outcome.value), accepted, `${label}: issue`);
    assert.equal(balancers.codexAccepts(revokedKey), !accepted, `${label}: cleanup`);
    if (!accepted) for (const refusal of [outcome, cleanup]) assert.deepEqual(refusal, { kind: "refused", code: "gateway-container-mismatch" }, label);
    const executed = balancers.calls.filter((call) => call.argv[0] === "exec" && !call.argv.includes("--user"));
    assert.equal(executed.length > 0, accepted, label);
    assert.ok(executed.every((call) => call.argv.includes(containerId) && !call.argv.includes(NAMES.codex)), `${label}: only the verified container ID`);
    if (codexImage === LOCAL_IMAGE) assert.ok(!balancers.calls.some((call) => call.argv[0] === "image" && call.argv.includes(LOCAL_IMAGE)), `${label}: one inspect`);
  }
});

void test("the named codex-lb image is never accepted for TeamClaude", options, async () => {
  const balancers = withClaudeReference(new FakeBalancers(NAMES), "teamclaude:local");
  const keys = new BalancerKeyAdmin({ docker: balancers.docker, ports: PORTS, clock: new SteppedClock(), containers: NAMES, probes: balancers.probes, codexImage: teamClaudeImageInspect.Id });
  assert.deepEqual(await keys.issue("alpha"), { kind: "refused", code: "gateway-container-mismatch" });
  assert.equal(balancers.calls.filter((call) => call.argv[0] === "exec").length, 0);
});

void test("a TeamClaude on an earlier pin gives and deletes keys until the pin loses key work", options, async (context) => {
  const pin = { reference: `${PINNED_CLAUDE_REPOSITORY}:1.0.0`, repoDigest: `${PINNED_CLAUDE_REPOSITORY}@sha256:${"e".repeat(64)}`, keys: true };
  const list = MODEL_GATEWAY_IMAGES.claude.earlier as EarlierGatewayPin[];
  const added = list.push(pin) - 1;
  context.after(() => { list.splice(added, 1); });
  const balancers = withClaudeReference(new FakeBalancers(NAMES), pin.reference);
  balancers.imageInspect.claude = JSON.stringify([pin.repoDigest]) + "\n";
  const keys = admin(balancers);
  await issued(keys, "gateway");
  const key = await issued(keys, "alpha");
  await keys.reconcile(["gateway"], "gateway");
  assert.equal(balancers.teamClaudeAccepts(key), false);
  list.splice(added, 1, { ...pin, keys: false });
  assert.deepEqual(await admin(balancers).issue("alpha"), { kind: "refused", code: "gateway-container-mismatch" });
});

void test("a TeamClaude still on 1.1.32 keeps taking keys after the pin moves", options, async () => {
  const balancers = new FakeBalancers(NAMES);
  const { Id, RepoTags, RepoDigests } = earlierTeamClaudeImageInspect;
  balancers.containerInspect.claude = [balancers.containerId("claude"), true, RepoTags[0], Id].map((field) => JSON.stringify(field)).join(" ") + "\n";
  balancers.imageInspect.claude = JSON.stringify(RepoDigests) + "\n";
  const key = await issued(admin(balancers), "alpha");
  assert.ok(balancers.teamClaudeAccepts(key));
});

void test("a stopped container mints nothing", options, async () => {
  const balancers = new FakeBalancers(NAMES);
  balancers.containerInspect.claude = balancers.containerInspect.claude.replace(" true ", " false ");
  assert.deepEqual(await admin(balancers).issue("alpha"), { kind: "refused", code: "gateway-container-mismatch" });
});

void test("a script that finds the container's internals moved refuses, and TeamClaude is never written", options, async () => {
  const balancers = new FakeBalancers(NAMES);
  balancers.scriptReply.codex = "{\"refused\": \"gateway-container-mismatch\"}";
  assert.deepEqual(await admin(balancers).issue("alpha"), { kind: "refused", code: "gateway-container-mismatch" });
  assert.equal(balancers.teamClaude.length, 0);
});

void test("a cleanup deletes every key of a machine that is not admitted, and never a key whose name does not certify it", options, async () => {
  const balancers = new FakeBalancers(NAMES);
  const keys = admin(balancers);
  const gateway = await issued(keys, "gateway");
  const revoked = await issued(keys, "revoked");
  const again = await issued(keys, "revoked");
  balancers.teamClaude.push({ name: "operator-laptop", key: "operator-own-key-0000" }, { name: "cairn-revoked-000000000000", key: "operator-made-0001" });
  const reconciled = await keys.reconcile(["gateway"], "gateway");
  const listed = [{ nodeId: "gateway", fingerprint: fingerprintOf(gateway), accepted: true }];
  assert.deepEqual(reconciled, { kind: "ok", value: { claude: { available: true, keys: listed }, codex: { available: true, keys: listed } } });
  for (const key of [revoked, again]) assert.ok(!balancers.teamClaudeAccepts(key) && !balancers.codexAccepts(key), "the revoked machine is cut off");
  assert.deepEqual(balancers.names().claude, [gatewayKeyName("gateway", fingerprintOf(gateway)), "operator-laptop", "cairn-revoked-000000000000"]);
});

void test("an admitted machine keeps every key it was issued, however many, and loses them all once revoked", options, async () => {
  const balancers = new FakeBalancers(NAMES);
  const keys = admin(balancers);
  await issued(keys, "gateway");
  const held: string[] = [];
  for (let count = 0; count < 6; count += 1) held.push(await issued(keys, "alpha"));
  await keys.reconcile(["gateway", "alpha"], "gateway");
  assert.ok(held.every((key) => balancers.codexAccepts(key) && balancers.teamClaudeAccepts(key)));
  await keys.reconcile(["gateway"], "gateway");
  assert.ok(held.every((key) => !balancers.codexAccepts(key) && !balancers.teamClaudeAccepts(key)));
});

void test("with TeamClaude unreadable live, its listing is unavailable and untouched while codex-lb's cleanup still runs", options, async () => {
  const balancers = new FakeBalancers(NAMES);
  const keys = admin(balancers);
  await issued(keys, "gateway");
  const revoked = await issued(keys, "revoked");
  balancers.teamClaudeDown = true;
  const reconciled = await keys.reconcile(["gateway"], "gateway");
  assert.ok(reconciled.kind === "ok");
  assert.deepEqual(reconciled.value.claude, { available: false });
  assert.ok(!balancers.codexAccepts(revoked), "codex-lb dropped the revoked key");
  assert.ok(balancers.teamClaudeAccepts(revoked), "TeamClaude is left for a pass that can read it");
});

void test("with no shared key, removing TeamClaude's last client key leaves a placeholder nobody holds, and it is never listed", options, async () => {
  const balancers = new FakeBalancers(NAMES);
  const keys = admin(balancers, new SteppedClock(), { claude: 3456 });
  await issued(keys, "revoked");
  const reconciled = await keys.reconcile(["gateway"], "gateway");
  assert.deepEqual(reconciled, { kind: "ok", value: { claude: { available: true, keys: [] } } });
  assert.equal(balancers.teamClaude.length, 1);
  assert.ok(balancers.teamClaude[0]?.name.startsWith(GATEWAY_KEY_PLACEHOLDER_PREFIX));
});

void test("a reconcile naming no machines, or not the gateway, is refused before Docker is touched", options, async () => {
  const balancers = new FakeBalancers(NAMES);
  assert.deepEqual(await admin(balancers).reconcile([], "gateway"), { kind: "refused", code: "gateway-reconcile-refused" });
  assert.deepEqual(await admin(balancers).reconcile(["alpha", "beta"], "gateway"), { kind: "refused", code: "gateway-reconcile-refused" });
  assert.equal(balancers.calls.length, 0);
});

void test("Docker missing on the gateway machine is unreachable, not a mismatch", options, async () => {
  const keys = new BalancerKeyAdmin({ docker: async () => await Promise.resolve({ exitCode: 127, stdout: "" }), ports: PORTS, clock: new SteppedClock(), containers: NAMES });
  assert.deepEqual(await keys.issue("alpha"), { kind: "refused", code: "gateway-container-unreachable" });
});

/** TeamClaude lists an unmarked config, and `write` answers each try to mark it. */
function unmarked(balancers: FakeBalancers, write: () => ReturnType<DockerRunner>): DockerRunner {
  return async (argumentsList, input, timeoutMilliseconds) => {
    if (input?.includes('"op":"pool-quota"') === true) return await write();
    const reply = await balancers.docker(argumentsList, input, timeoutMilliseconds);
    return input?.includes('"op":"list"') === true && argumentsList.includes("--user")
      ? { exitCode: 0, stdout: JSON.stringify({ ...JSON.parse(reply.stdout) as object, poolQuotaUnmarked: true }) } : reply;
  };
}

void test("the keys are listed although the pool-quota write never ends", options, async (context) => {
  const balancers = new FakeBalancers(NAMES);
  const clock = new SteppedClock();
  // Answers only once the test is cancelled, so a listing that waits for the write fails instead of hanging the run.
  const docker = unmarked(balancers, async () => await new Promise(resolve => context.signal.addEventListener("abort", () => resolve({ exitCode: 124, stdout: "" }))));
  const keys = new BalancerKeyAdmin({ docker, ports: PORTS, clock, containers: NAMES, probes: balancers.probes });
  const outcome = await settleWith(clock, keys.reconcile(["gateway"], "gateway"));
  assert.ok(outcome.kind === "ok" && outcome.value.claude?.available === true);
});

void test("a pool-quota write that keeps failing is reported once, with its cause", options, async () => {
  const balancers = new FakeBalancers(NAMES);
  const clock = new SteppedClock();
  const reported: string[] = [];
  const docker = unmarked(balancers, async () => await Promise.resolve({ exitCode: 0, stdout: JSON.stringify({ failed: "EROFS" }) }));
  const keys = new BalancerKeyAdmin({ docker, ports: PORTS, clock, containers: NAMES, probes: balancers.probes, onDiagnostic: message => reported.push(message) });
  await settleWith(clock, keys.reconcile(["gateway"], "gateway"));
  await settleWith(clock, keys.reconcile(["gateway"], "gateway"));
  assert.deepEqual(reported, ["TeamClaude's pooled quota headers could not be switched on (EROFS). Each key pass tries again."]);
});

void test("a container replaced under the same name between the pin check and the exec gets nothing", options, async () => {
  const balancers = new FakeBalancers(NAMES);
  const replacement = balancers.containerInspect.claude.replace(/^"[0-9a-f]{64}"/u, `"${"0".repeat(64)}"`);
  const swapping: DockerRunner = async (argumentsList, input, timeoutMilliseconds) => {
    const reply = await balancers.docker(argumentsList, input, timeoutMilliseconds);
    if (argumentsList[0] === "image" && reply.stdout.includes("teamclaude")) balancers.containerInspect.claude = replacement;
    return reply;
  };
  const keys = new BalancerKeyAdmin({ docker: swapping, ports: PORTS, clock: new SteppedClock(), containers: NAMES, probes: balancers.probes });
  assert.equal((await keys.issue("alpha")).kind, "refused");
  assert.equal(balancers.teamClaude.length, 0, "the swapped-in container never received the key");
  const teamClaudeExec = balancers.calls.find((call) => call.argv[0] === "exec" && call.argv.includes("--user"));
  assert.ok(teamClaudeExec !== undefined && !teamClaudeExec.argv.includes(NAMES.claude), "the exec names the verified id, never the container name");
});

void test("an issue whose exec outlives a connector restart only adds a key, never touching the replacement", options, async () => {
  const balancers = new FakeBalancers(NAMES);
  let releaseOrphan: () => void = () => undefined;
  let held = false;
  const orphaned: DockerRunner = async (argumentsList, input, timeoutMilliseconds) => {
    if (!held && argumentsList[0] === "exec" && argumentsList.includes("--user")) {
      held = true;
      await new Promise<void>((resolve) => { releaseOrphan = resolve; });
    }
    return await balancers.docker(argumentsList, input, timeoutMilliseconds);
  };
  const clock = new SteppedClock();
  const before = new BalancerKeyAdmin({ docker: orphaned, ports: PORTS, clock, containers: NAMES, probes: balancers.probes });
  const orphan = before.issue("alpha");
  for (let turn = 0; turn < 20 && !held; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve));
  // A new process has an empty queue, so nothing orders its writes after the orphan's.
  const after = new BalancerKeyAdmin({ docker: balancers.docker, ports: PORTS, clock, containers: NAMES, probes: balancers.probes });
  const replacement = await issued(after, "alpha", clock);
  releaseOrphan();
  await settleWith(clock, orphan);
  assert.ok(balancers.teamClaudeAccepts(replacement) && balancers.codexAccepts(replacement), "the replacement still works");
});

void test("a name collision refuses issuance and preserves existing keys and partial adds", options, async () => {
  for (const balancer of ["claude", "codex"] as const) {
    const balancers = new FakeBalancers(NAMES);
    const key = "fixture-key:admin:name-taken-0001";
    const name = gatewayKeyName("alpha", fingerprintOf(key));
    if (balancer === "claude") balancers.teamClaude.push({ name, key: "operator-own-key-0001" });
    else balancers.codexRows.push({ name, key: "operator-own-key-0002", active: true });
    const before = structuredClone({ claude: balancers.teamClaude, codex: balancers.codexRows });
    const clock = new SteppedClock();
    const keys = new BalancerKeyAdmin({ docker: balancers.docker, ports: PORTS, clock, containers: NAMES, probes: balancers.probes, generateKey: () => key });
    const outcome = await settleWith(clock, keys.issue("alpha"));
    assert.deepEqual(outcome, { kind: "refused", code: "gateway-key-name-taken" }, `${balancer} holds the name`);
    if (balancer === "claude") before.codex.push({ name, key, active: true });
    assert.deepEqual({ claude: balancers.teamClaude, codex: balancers.codexRows }, before, `${balancer}: no rollback deletion`);
  }
});
