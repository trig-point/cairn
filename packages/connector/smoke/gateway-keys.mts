#!/usr/bin/env node
/**
 * Live check of per-machine gateway keys (CAI-2412) against throwaway balancer containers. It
 * creates `cairn-gw-smoke-*` TeamClaude and codex-lb containers and volumes, labelled with this
 * run's id, on random loopback ports, then drives BalancerKeyAdmin directly:
 *
 *   node packages/connector/smoke/gateway-keys.mts [--capture <fixture.json>] [--paid-only]
 *
 * It then checks a paid Anthropic key (CAI-6926) on one TeamClaude container, counted at a stand-in
 * for Anthropic on this machine; `--paid-only` runs that part alone.
 *
 * It probes every key through the published ports, the path a client's traffic takes, never
 * container loopback, which TeamClaude exempts. Nothing it starts outlives it: containers and
 * volumes are removed by the run label, so the crews' own `teamclaude` and `codex-lb` are never
 * touched. No key is printed. `--capture` writes the Docker exchanges with every key, fingerprint
 * and name suffix replaced by a placeholder's, for the unit test fakes.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { MODEL_GATEWAY_IMAGES, gatewayKeyName } from "@cairn/contract/fleet";
import { systemClock } from "@cairn/model-relay";
import { codexLbVerdict, teamClaudeVerdict } from "../src/model-gateway/acceptance.ts";
import { BalancerKeyAdmin } from "../src/model-gateway/balancer-keys.ts";
import { systemDockerRunner, type DockerRunner } from "../src/model-gateway/docker-exec.ts";
import { createClaudeAccounts } from "../src/uplink/claude-accounts.ts";

type Exchange = { argv: readonly string[]; input?: string; exitCode: number; stdout: string };
type Ports = Readonly<{ claude: number; codex: number }>;

// Docker picks a free host port on loopback for each throwaway container.
const LOOPBACK = "127.0.0.1";
const runId = randomUUID().replaceAll("-", "").slice(0, 16);
const label = `cairn.smoke.run=${runId}`;
const prefix = `cairn-gw-smoke-${runId}`;
const names = { claude: `${prefix}-teamclaude`, codex: `${prefix}-codex-lb` };
const docker = systemDockerRunner();
const exchanges: Exchange[] = [];
const minted: string[] = [];
const replacements = new Map<string, string>();

const fingerprintOf = (key: string): string => createHash("sha256").update(key).digest("hex");

function mintKey(): string {
  const key = `cairn-gw-${randomBytes(24).toString("hex")}`;
  minted.push(key);
  const placeholder = `fixture-key:${String(minted.length).padStart(4, "0")}:placeholder`;
  replacements.set(key, placeholder);
  replacements.set(fingerprintOf(key), fingerprintOf(placeholder));
  replacements.set(fingerprintOf(key).slice(0, 12), fingerprintOf(placeholder).slice(0, 12));
  return key;
}

function redact(text: string): string {
  let redacted = text;
  // Longest first, so a fingerprint is replaced whole before its 12-character prefix is.
  for (const [secret, placeholder] of [...replacements].sort(([left], [right]) => right.length - left.length)) redacted = redacted.replaceAll(secret, placeholder);
  return redacted;
}

/** The INPUT header alone, without TeamClaude's fixed in-container paths, which every exchange repeats. */
function capturedHeader(input: string | undefined): string | undefined {
  const header = input?.split("\n").find((line) => line.startsWith("INPUT = ") || line.startsWith("const INPUT = "));
  if (header === undefined || !header.startsWith("const INPUT = ")) return header;
  const fields = JSON.parse(header.slice("const INPUT = ".length, -1)) as Record<string, unknown>;
  for (const fixed of ["configModule", "configPath", "reloadUrl", "placeholderPrefix"]) delete fields[fixed];
  return `const INPUT = ${JSON.stringify(fields)};`;
}

/** Keeps each exchange for --capture; a script's body is left out, its INPUT header kept, redacted. */
const recording: DockerRunner = async (argumentsList, input, timeoutMilliseconds) => {
  const run = await docker(argumentsList, input, timeoutMilliseconds);
  const header = capturedHeader(input);
  exchanges.push({ argv: argumentsList.map(redact), ...(header === undefined ? {} : { input: redact(header) }),
    exitCode: run.exitCode, stdout: redact(run.stdout) });
  return run;
};

async function must(argumentsList: readonly string[], input?: string): Promise<string> {
  const run = await docker(argumentsList, input, 120_000);
  if (run.exitCode !== 0) throw new Error(`docker ${argumentsList.slice(0, 2).join(" ")} failed (${run.exitCode})`);
  return run.stdout.trim();
}

async function hostPort(container: string, port: number): Promise<number> {
  const mapping = await must(["port", container, String(port)]);
  return Number(mapping.split("\n")[0]?.split(":").at(-1));
}

/** Runs a script in the throwaway TeamClaude as its own user, then reloads it from container loopback. */
async function teamClaudeConfig(update: string): Promise<void> {
  await must(["exec", "-i", "--user", "1000:1000", names.claude, "node", "--input-type=module", "-"],
    `import { atomicConfigUpdate } from "/app/src/config.js";
await atomicConfigUpdate((config) => { ${update} });
const { ok } = await fetch("http://127.0.0.1:3456/teamclaude/reload", { method: "POST" });
if (!ok) throw new Error("the reload failed");`);
}

async function start(): Promise<Ports> {
  for (const balancer of ["claude", "codex"] as const) await must(["volume", "create", "--label", label, `${names[balancer]}-data`]);
  // TeamClaude exits with no account, so its throwaway volume gets a placeholder key account that is never used upstream.
  // The shared apiKey its default config generates is removed, so an empty client list would leave it open.
  await must(["run", "--rm", "--user", "1000:1000", "--label", label, "--entrypoint", "node", "-i", "--volume",
    `${names.claude}-data:/data`, MODEL_GATEWAY_IMAGES.claude.reference, "--input-type=module", "-"],
  `import { atomicConfigUpdate } from "/app/src/config.js";
await atomicConfigUpdate((config) => { config.accounts = [{ name: "smoke-placeholder", type: "apikey", apiKey: "smoke-placeholder-account" }]; delete config.proxy.apiKey; });`);
  await must(["run", "--detach", "--name", names.claude, "--label", label, "--restart", "no", "--publish", [LOOPBACK, "", "3456"].join(":"),
    "--volume", `${names.claude}-data:/data`, MODEL_GATEWAY_IMAGES.claude.reference, "server", "--headless"]);
  await must(["run", "--detach", "--name", names.codex, "--label", label, "--restart", "no", "--publish", [LOOPBACK, "", "2455"].join(":"),
    "--volume", `${names.codex}-data:/var/lib/codex-lb`, MODEL_GATEWAY_IMAGES.codex.reference]);
  const ports = { claude: await hostPort(names.claude, 3456), codex: await hostPort(names.codex, 2455) };
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (await codexLbAnswers(ports.codex) && await teamClaudeAnswers(ports.claude)) return ports;
    await new Promise((wake) => setTimeout(wake, 1_000));
  }
  throw new Error("the throwaway balancers did not come up within 60 s");
}

async function codexLbAnswers(port: number): Promise<boolean> {
  try {
    return (await fetch(`http://127.0.0.1:${port}/health`)).status < 500;
  } catch {
    return false;
  }
}

async function teamClaudeAnswers(port: number): Promise<boolean> {
  try {
    await fetch(`http://127.0.0.1:${port}/teamclaude/health`);
    return true;
  } catch {
    return false;
  }
}

async function cleanUp(): Promise<void> {
  const containers = (await docker(["ps", "-aq", "--filter", `label=${label}`], undefined, 60_000)).stdout.split("\n").filter(Boolean);
  if (containers.length > 0) await docker(["rm", "-f", ...containers], undefined, 60_000);
  const volumes = (await docker(["volume", "ls", "-q", "--filter", `label=${label}`], undefined, 60_000)).stdout.split("\n").filter(Boolean);
  if (volumes.length > 0) await docker(["volume", "rm", ...volumes], undefined, 60_000);
}

function check(condition: boolean, line: string): void {
  console.log(`${condition ? "ok" : "FAIL"}: ${line}`);
  if (!condition) process.exitCode = 1;
}

// codex-lb drops a cached key on its cache poll, about 5 s.
async function codexLbCachePoll(): Promise<void> {
  await new Promise((wake) => setTimeout(wake, 6_000));
}

async function bothAccept(ports: Ports, key: string): Promise<boolean> {
  return await teamClaudeVerdict(ports.claude, key) === "accepted" && await codexLbVerdict(ports.codex, key) === "accepted";
}

async function bothRefuse(ports: Ports, key: string): Promise<boolean> {
  return await teamClaudeVerdict(ports.claude, key) === "rejected" && await codexLbVerdict(ports.codex, key) === "rejected";
}

/** Valid, invalid and absent credentials through the published ports, for one TeamClaude configuration. */
async function credentialMatrix(ports: Ports, setup: string, valid: string | undefined): Promise<void> {
  if (valid !== undefined) check(await teamClaudeVerdict(ports.claude, valid) === "accepted", `${setup}: TeamClaude takes a valid key (no 407)`);
  check(await teamClaudeVerdict(ports.claude, "fixture-key:not:anyones:0001") === "rejected", `${setup}: TeamClaude refuses an invalid key (407)`);
  check(await teamClaudeVerdict(ports.claude, "") === "rejected", `${setup}: TeamClaude refuses a request with no key (407)`);
}

async function issued(admin: BalancerKeyAdmin, nodeId: string): Promise<string> {
  const outcome = await admin.issue(nodeId);
  if (outcome.kind !== "ok") throw new Error(`issue for ${nodeId} refused: ${outcome.code}`);
  return outcome.value;
}

/**
 * Whether anything reaches a paid key. Every credential is made up, and TeamClaude's upstream is a stand-in here that
 * counts what arrives with the paid key and answers 429 for the subscriptions when they are to read as full.
 */
async function paidKeyCheck(): Promise<void> {
  const madeUp = ["sk", "ant", "made", "up", randomBytes(16).toString("hex")].join("-");
  const clientKey = `fixture-key:paid:${randomBytes(12).toString("hex")}`;
  const name = `${prefix}-paid`;
  const volume = `${name}-data`;
  let full = false;
  let paid = 0;
  let subscription = 0;
  const standIn = createServer((request, response) => {
    request.resume();
    if (request.headers["x-api-key"] === madeUp) paid += 1;
    else subscription += 1;
    if (request.headers["x-api-key"] !== madeUp && full) {
      response.writeHead(429, { "content-type": "application/json", "retry-after": "3600", "anthropic-ratelimit-unified-status": "rejected" });
      response.end('{"type":"error","error":{"type":"rate_limit_error","message":"made up"}}');
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end('{"id":"msg_made_up","type":"message","role":"assistant","content":[],"model":"made-up","usage":{"input_tokens":1,"output_tokens":1}}');
  });
  // Docker Desktop reaches this host's loopback; a Linux engine reaches it only through its bridge.
  await new Promise<void>((done) => standIn.listen(0, process.platform === "linux" ? "0.0.0.0" : LOOPBACK, done));
  const upstream = `http://host.docker.internal:${String((standIn.address() as AddressInfo).port)}`;
  const subscriptions = ["one", "two"].map((who) => ({ name: `smoke-${who}`, type: "oauth", accessToken: `made-up-token-${who}`,
    refreshToken: `made-up-refresh-${who}`, expiresAt: Date.now() + 86_400_000 }));
  const configure = async (update: string): Promise<void> => {
    await must(["run", "--rm", "--user", "1000:1000", "--label", label, "--entrypoint", "node", "-i", "--volume", `${volume}:/data`,
      MODEL_GATEWAY_IMAGES.claude.reference, "--input-type=module", "-"],
    `import { atomicConfigUpdate } from "/app/src/config.js";
await atomicConfigUpdate((config) => { ${update} });`);
  };
  let port = 0;
  const up = async (image: string): Promise<void> => {
    await must(["run", "--detach", "--name", name, "--label", label, "--restart", "no", "--add-host", "host.docker.internal:host-gateway",
      "--publish", [LOOPBACK, "", "3456"].join(":"), "--volume", `${volume}:/data`, image, "server", "--headless"]);
    await answering();
  };
  const answering = async (): Promise<void> => {
    port = await hostPort(name, 3456);
    for (let attempt = 0; attempt < 60; attempt += 1) {
      if (await teamClaudeAnswers(port)) return;
      await new Promise((wake) => setTimeout(wake, 1_000));
    }
    throw new Error("the throwaway TeamClaude did not come up within 60 s");
  };
  // With every subscription full TeamClaude holds a request until one resets, so an unanswered one is given up, not failed.
  const ask = async (path: string): Promise<number | "held"> => {
    try {
      return (await fetch(`http://127.0.0.1:${String(port)}${path}`, {
        method: "POST", headers: { "content-type": "application/json", "x-api-key": clientKey, "anthropic-version": "2023-06-01" },
        body: '{"model":"claude-made-up","max_tokens":1,"messages":[{"role":"user","content":"made up"}]}', signal: AbortSignal.timeout(5_000),
      })).status;
    } catch (error) {
      if (error instanceof Error && error.name === "TimeoutError") return "held";
      throw error;
    }
  };
  /** Eight unnamed requests, none of which may reach the paid key, then one that names it. */
  const probe = async (when: string): Promise<void> => {
    const before = paid;
    const statuses = [];
    for (let count = 0; count < 8; count += 1) statuses.push(await ask("/v1/messages"));
    check(paid === before, `${when}: no unnamed request reaches the paid key (statuses ${[...new Set(statuses)].join()})`);
    const named = await ask("/tc-acct/paid-smoke/v1/messages");
    check(paid === before + 1, `${when}: a request that names the paid key reaches it (status ${String(named)})`);
  };
  // The real port names the installed container, so its calls are turned to the throwaway.
  const accounts = createClaudeAccounts({ onDiagnostic: () => undefined, docker: async (argumentsList, input, limit, signal) =>
    await docker(argumentsList.map((argument) => argument === "teamclaude" ? name : argument), input, limit, signal) });
  const within = () => AbortSignal.timeout(60_000);
  const rowsNow = async () => {
    const listed = await accounts.list(within());
    if (listed.status !== "available") throw new Error("the accounts could not be read");
    return listed.accounts;
  };
  try {
    await must(["volume", "create", "--label", label, volume]);
    await configure(`config.accounts = ${JSON.stringify(subscriptions)}; config.upstream = ${JSON.stringify(upstream)}; config.proxy.apiKey = ${JSON.stringify(clientKey)}; config.quotaProbeSeconds = 0;`);
    await up(MODEL_GATEWAY_IMAGES.claude.reference);
    const added = await accounts.keys.add(madeUp, within(), "smoke");
    check(added.status === "added", `the paid key is added on the running server (${added.status})`);
    await probe("subscriptions fine");
    check(subscription > 0, "control: the subscriptions were reached at the stand-in");
    full = true;
    await probe("every subscription full");
    await must(["restart", name]);
    await answering();
    await probe("after a restart, every subscription full");
    await configure(`config.accounts = config.accounts.filter((account) => account.type === "apikey");`);
    await must(["restart", name]);
    await answering();
    await probe("no subscription left, after a restart");
    for (const [when, image] of [["on the earlier pin", MODEL_GATEWAY_IMAGES.claude.earlier[0]!.reference], ["back on the pin", MODEL_GATEWAY_IMAGES.claude.reference]] as const) {
      await must(["rm", "-f", name]);
      await up(image);
      await probe(`container replaced on the same volume, ${when}`);
    }
    await configure(`config.accounts.find((account) => account.name === "paid-smoke").disabled = false;`);
    await must(["restart", name]);
    await answering();
    const before = paid;
    await ask("/v1/messages");
    check(paid === before + 1, "control: the same row switched on is reached by an unnamed request");
    await configure(`config.accounts.find((account) => account.name === "paid-smoke").disabled = true;`);
    await must(["restart", name]);
    await answering();
    const row = (await rowsNow()).find((account) => account.displayLabel === "paid-smoke");
    const removed = await accounts.write({ balancer: "claude", op: "remove", handle: row!.handle }, within());
    check(removed.status === "done", `the last paid key is removed, leaving the placeholder (${removed.status})`);
    const after = paid;
    await ask("/v1/messages");
    await ask("/tc-acct/paid-smoke/v1/messages");
    check(paid === after, "after the removal no request reaches the key");
    const logs = await docker(["logs", name], undefined, 60_000);
    check(logs.exitCode === 0 && !logs.stdout.includes(madeUp), "the container's output does not hold the paid key");
  } finally {
    standIn.closeAllConnections();
    standIn.close();
  }
}

const captureIndex = process.argv.indexOf("--capture");
const capturePath = captureIndex >= 0 ? process.argv[captureIndex + 1] : undefined;
if (captureIndex >= 0 && capturePath === undefined) throw new Error("--capture needs a path");
if (process.argv.includes("--paid-only")) {
  try {
    await paidKeyCheck();
    console.log(process.exitCode === 1 ? "FAIL" : "PASS");
  } finally {
    await cleanUp();
  }
  process.exit();
}
try {
  let ports = await start();
  const admin = new BalancerKeyAdmin({ docker: recording, ports, clock: systemClock, containers: names, generateKey: mintKey });

  const alpha = await issued(admin, "smoke-alpha");
  const beta = await issued(admin, "smoke-beta");
  check(alpha !== beta, "two machines hold different keys");
  for (const [machine, key] of [["smoke-alpha", alpha], ["smoke-beta", beta]] as const) {
    check(await bothAccept(ports, key), `${machine}'s key accepted by TeamClaude (no 407) and codex-lb (no 401)`);
  }
  await credentialMatrix(ports, "managed keys only, no shared key", alpha);
  const keyless = await fetch(`http://127.0.0.1:${String(ports.codex)}/v1/models`);
  check(keyless.status === 401, `codex-lb refuses a request with no key (${String(keyless.status)})`);
  check(await codexLbVerdict(ports.codex, "fixture-key:not:anyones:0001") === "rejected", "codex-lb refuses an invalid key (401)");

  const listed = await admin.reconcile(["smoke-alpha", "smoke-beta"], "smoke-alpha");
  const sorted = (prints: readonly string[]): string => [...prints].sort().join();
  check(listed.kind === "ok" && listed.value.claude?.available === true && listed.value.codex?.available === true
    && sorted(listed.value.codex.keys.map((key) => key.fingerprint)) === sorted([alpha, beta].map(fingerprintOf))
    && listed.value.codex.keys.every((key) => key.accepted) && listed.value.claude.keys.length === 2,
  "a cleanup that keeps everyone deletes nothing and lists both keys, accepted, by fingerprint");

  const alphaSecond = await issued(admin, "smoke-alpha");
  check(await bothAccept(ports, alpha) && await bothAccept(ports, alphaSecond), "a second key for a machine works beside its first");

  const revoked = await admin.reconcile(["smoke-alpha"], "smoke-alpha");
  check(revoked.kind === "ok", "revoking smoke-beta completes");
  await codexLbCachePoll();
  check(await bothRefuse(ports, beta), "the revoked machine's key is refused by both balancers");
  check(await bothAccept(ports, alpha) && await bothAccept(ports, alphaSecond), "an admitted machine keeps both its keys");

  const extra = [alpha, alphaSecond];
  for (let count = 0; count < 4; count += 1) extra.push(await issued(admin, "smoke-alpha"));
  await admin.reconcile(["smoke-alpha"], "smoke-alpha");
  await codexLbCachePoll();
  check((await Promise.all(extra.map(async (key) => await bothAccept(ports, key)))).every(Boolean), "an admitted machine keeps every key it was issued");

  // An operator entry already holding a new key's name in TeamClaude refuses the issue. Not captured:
  // the fakes replaying the capture never see the operator's write.
  const plannedKey = mintKey();
  const takenName = gatewayKeyName("smoke-delta", fingerprintOf(plannedKey));
  await teamClaudeConfig(`config.proxy.clientKeys = [...config.proxy.clientKeys, { name: ${JSON.stringify(takenName)}, key: "fixture-key:operator:taken:0001" }];`);
  const takenAdmin = new BalancerKeyAdmin({ docker, ports, clock: systemClock, containers: names, generateKey: () => plannedKey });
  const taken = await takenAdmin.issue("smoke-delta");
  await codexLbCachePoll();
  check(taken.kind === "refused" && taken.code === "gateway-key-name-taken", "an issue whose name an operator entry holds is refused");
  check(await teamClaudeVerdict(ports.claude, "fixture-key:operator:taken:0001") === "accepted" && await bothRefuse(ports, plannedKey),
    "the operator's entry stays, and neither balancer accepts the refused key");
  await teamClaudeConfig(`config.proxy.clientKeys = config.proxy.clientKeys.filter((entry) => entry.name !== ${JSON.stringify(takenName)});`);

  const operatorName = gatewayKeyName("smoke-alpha", "0".repeat(64));
  await teamClaudeConfig(`config.proxy.clientKeys = [...config.proxy.clientKeys, { name: ${JSON.stringify(operatorName)}, key: "fixture-key:operator:made:0001" }];`);
  const keptOperator = await admin.reconcile(["smoke-gamma", "smoke-alpha"], "smoke-gamma");
  check(keptOperator.kind === "ok" && await teamClaudeVerdict(ports.claude, "fixture-key:operator:made:0001") === "accepted",
    "an operator key named like a Cairn key but not certifying its hash is never deleted");
  await teamClaudeConfig(`config.proxy.clientKeys = config.proxy.clientKeys.filter((entry) => entry.name !== ${JSON.stringify(operatorName)});`);
  // Now alpha's keys are TeamClaude's only entries, so the cleanup that removes them must leave a placeholder.
  const placeholderOnly = await admin.reconcile(["smoke-gamma"], "smoke-gamma");
  await codexLbCachePoll();
  check((await Promise.all(extra.map(async (key) => await bothRefuse(ports, key)))).every(Boolean), "revoking smoke-alpha deletes all its keys");
  check(placeholderOnly.kind === "ok" && placeholderOnly.value.claude?.available === true && placeholderOnly.value.claude.keys.length === 0,
    "with no machine keys left, TeamClaude lists no Cairn key");
  await credentialMatrix(ports, "placeholder only, no shared key", undefined);

  const shared = `fixture-key:shared:${randomBytes(12).toString("hex")}`;
  await teamClaudeConfig(`config.proxy.apiKey = ${JSON.stringify(shared)}; config.proxy.clientKeys = [];`);
  await credentialMatrix(ports, "no client keys, shared key set", shared);

  const refusedEmpty = await admin.reconcile([], "smoke-alpha");
  const refusedForeign = await admin.reconcile(["smoke-beta"], "smoke-alpha");
  check(refusedEmpty.kind === "refused" && refusedForeign.kind === "refused", "a cleanup naming no machines, or not the gateway, is refused");

  const codexStale = await issued(admin, "smoke-codex");
  const codexCurrent = await issued(admin, "smoke-codex");
  await admin.reconcile(["smoke-gamma", "smoke-codex"], "smoke-gamma");
  await codexLbCachePoll();
  check(await bothAccept(ports, codexStale) && await bothAccept(ports, codexCurrent), "both of smoke-codex's keys work before the stale one is deleted");
  await admin.reconcile(["smoke-gamma"], "smoke-gamma");
  const codexFresh = await issued(admin, "smoke-codex");
  await codexLbCachePoll();
  check(await bothRefuse(ports, codexStale), "the stale key is gone from both balancers");

  await cleanUp();
  ports = await start();
  const afterReset = new BalancerKeyAdmin({ docker, ports, clock: systemClock, containers: names, generateKey: mintKey });
  check(await codexLbVerdict(ports.codex, codexFresh) === "rejected", "after both volumes are reset codex-lb refuses a machine's old key");
  check(await teamClaudeVerdict(ports.claude, "") === "accepted", "a reset TeamClaude with no key at all is open, as before any Cairn key");
  const relisted = await afterReset.reconcile(["smoke-gamma", "smoke-codex"], "smoke-gamma");
  check(relisted.kind === "ok" && relisted.value.codex?.available === true && relisted.value.codex.keys.length === 0,
    "the listing no longer shows the machine's key, which is what makes the sidecar issue another");
  const reissued = await issued(afterReset, "smoke-codex");
  check(await bothAccept(ports, reissued), "the reissued key is accepted by both balancers");
  await codexLbCachePoll();
  check(await bothRefuse(ports, codexFresh), "once a key is issued again, the old key is refused by both balancers");
  await credentialMatrix(ports, "after the reset and one issue", reissued);
  await cleanUp();
  await paidKeyCheck();
  console.log(process.exitCode === 1 ? "FAIL" : "PASS");
} finally {
  await cleanUp();
  if (capturePath !== undefined) {
    writeFileSync(capturePath, `${JSON.stringify({ capturedAt: new Date().toISOString(), images: MODEL_GATEWAY_IMAGES, exchanges }, null, 2)}\n`);
  }
}
