import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test, { type TestContext } from "node:test";
import { once } from "node:events";
import filesystem from "node:fs/promises";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer, get, request } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { GITHUB_FINE_GRAINED_TOKEN_PREFIX, GITHUB_HOST, resolveSpawnRelaySocketPath } from "@cairn/contract/config";
import { buildInstallConfig, resolveMemberInstallPaths } from "@cairn/contract/install-config";
import { requireLaneGitIdentity, requireWindowsGitLongPaths } from "../src/lane-git-prerequisites.ts";
import { isolatedGitCredentials } from "../../../test-support/isolated-git-credentials.mts";
import { systemGitRunner } from "../src/corpus/publication-collector.ts";
import { GIT_RELAY_PATH, gitRelayAccess, schedulerRelayProof, startGitHubGitRelay } from "../src/github-git-relay.ts";
import { configureGitHubWorktree, findRelayGit, githubLaneSetup, installGitHubLaneCommands, probeGitHubWorktree, writeGitRelayConfig } from "../src/github-lane-environment.ts";
import { deriveLaneStartKey } from "../src/local-socket.ts";
import { prepareConnectorLocalListeners, startConnectorGitHubRelay } from "../src/local-listeners.ts";
import { startSpawnRelayListener } from "../src/spawn-relay.ts";
import { readGitHubTokenViaRelay } from "../src/spawn-relay-client.ts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { isolateProbeGit } from "./support/probe-git-isolation.mts";
import { makePrivateFixtureDirectory, profileScratchParent, setFixturePrivacy } from "./support/native-private-fixture.mts";

function packet(payload: string): string {
  return (Buffer.byteLength(payload) + 4).toString(16).padStart(4, "0") + payload;
}

function fixtureGit(root: string, env: NodeJS.ProcessEnv, signal: AbortSignal) {
  const run = systemGitRunner(env);
  return async (...args: string[]) => {
    const result = await run(root, args, signal);
    assert.ok(result.ok, args.join(" "));
    return result.stdout.toString().trim();
  };
}

void test("CAI-6379: a fixture's Windows Git environment keeps an inherited PowerShell module cache path and adds none when unset", {
  skip: process.platform !== "win32",
}, async context => {
  const root = await mkdtemp(join(tmpdir(), "cai-git-env-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const imageCache = "D:\\PSModuleAnalysisCachePath\\ModuleAnalysisCache";
  const folder = async (name: string) => { const path = join(root, name); await mkdir(path); return path; };
  const kept = await isolatedGitCredentials(await folder("kept"), { PATH: "D:\\bin", SystemRoot: "D:\\Windows", PSModuleAnalysisCachePath: imageCache });
  assert.equal(kept.PSModuleAnalysisCachePath, imageCache);
  for (const [name, value] of [["unset", undefined], ["empty", ""]] as const) {
    const fresh = await isolatedGitCredentials(await folder(name), { PATH: "D:\\bin", SystemRoot: "D:\\Windows", PSModuleAnalysisCachePath: value });
    assert.equal(Object.hasOwn(fresh, "PSModuleAnalysisCachePath"), false, name);
  }
});

void test("scheduler relay admits only upload-pack for the two approved repositories", {
  timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async context => {
  const lookups: string[] = [];
  const upstream: string[] = [];
  const fake = createServer((input, response) => {
    upstream.push(input.method + " " + input.url);
    input.resume();
    response.writeHead(200).end("fixture");
  });
  await once(fake.listen(0, "127.0.0.1"), "listening");
  context.after(() => { fake.closeAllConnections(); fake.close(); });
  const address = fake.address();
  assert.ok(address && typeof address !== "string");
  const lane = "lane-fixture";
  const scheduler = "scheduler-fixture";
  const relay = await startGitHubGitRelay(0, owner => {
    lookups.push(owner);
    return Promise.resolve({ kind: "available", token: "upstream-fixture" });
  }, { lane, scheduler, reviewRuntimeRepository: "fixture-review/aidb-standalone" },
  (options, receive) => request({ ...options, protocol: "http:", hostname: "127.0.0.1", port: address.port }, receive));
  context.after(() => relay.close());
  const fetchProof = createHmac("sha256", scheduler).update(`${relay.port}:fetch`).digest("hex");
  const remote = (proof: string, repo: string, operation: string, transfer = false) => {
    const route = transfer ? operation : "info/refs?service=" + operation;
    return new Promise<number | undefined>((resolve, reject) => {
      request(`http://127.0.0.1:${relay.port}${GIT_RELAY_PATH}${repo}/${route}`, {
        headers: { authorization: "Cairn " + proof, "content-type": "application/x-" + operation + "-request" },
        method: transfer ? "POST" : "GET", signal: context.signal,
      }, response => { response.resume(); response.once("end", () => resolve(response.statusCode)); }).once("error", reject).end();
    });
  };
  for (const transfer of [false, true]) {
    for (const [repo, operation, proof] of [
      ["trig-point/agent-config.git", "git-receive-pack", fetchProof],
      ["trig-point/cairn.git", "git-upload-pack", fetchProof],
      ["trig-point/agent-config.git", "git-upload-pack", "unverified-fixture"],
    ] as const) {
      assert.equal(await remote(proof, repo, operation, transfer), 403);
      assert.deepEqual([lookups, upstream], [[], []]);
    }
  }
  for (const [proof, repo, operation, owner] of [
    [fetchProof, "trig-point/agent-config.git", "git-upload-pack", "trig-point"],
    [fetchProof, "tidewaiter/agent-config.git", "git-upload-pack", "tidewaiter"],
    [fetchProof, "fixture-review/aidb-standalone", "git-upload-pack", "fixture-review"],
    [lane, "trig-point/cairn.git", "git-receive-pack", "trig-point"],
  ] as const) {
    for (const transfer of [false, true]) {
      assert.equal(await remote(proof, repo, operation, transfer), 200);
      assert.equal(lookups.pop(), owner);
      assert.equal(upstream.pop(), transfer ? `POST /${repo}/${operation}` : `GET /${repo}/info/refs?service=${operation}`);
      assert.deepEqual([lookups, upstream], [[], []]);
    }
  }
});

void test("lane preparation repairs a primary Git checkout without changing its user include", {
  timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async context => {
  const root = await makePrivateFixtureDirectory("cai-git-primary-", profileScratchParent());
  context.after(() => rm(root, { recursive: true, force: true }));
  await isolateProbeGit(context, root, "");
  const env = await isolatedGitCredentials(root);
  const laneBin = join(root, "lane-bin");
  const directory = process.platform === "win32" ? join(laneBin, "launcher") : laneBin;
  await mkdir(directory, { recursive: true });
  await writeGitRelayConfig(laneBin, 49152);
  const include = join(laneBin, "gitconfig");
  const userConfig = join(root, "user-gitconfig");
  await writeFile(userConfig, "[user]\n\tname = Fixture\n\temail = fixture@example.invalid\n[core]\n\tlongpaths = true\n");
  const git = fixtureGit(root, env, context.signal);
  const origin = `https://${GITHUB_HOST}/trig-point/agent-config.git`;
  if (process.platform !== "win32") await writeFile(join(directory, "git"), "#!/bin/sh\necho 'Lane shim ran' >&2\nexit 42\n", { mode: 0o700 });
  const inherited = { ...env, PATH: directory + delimiter + env.PATH };
  await git("init", "--quiet");
  await git("remote", "add", "origin", origin);
  await git("config", "extensions.worktreeConfig", "true");
  await git("config", "--worktree", "--add", "include.path", include);
  await git("config", "--worktree", "--add", "include.path", userConfig);
  for (const attempt of ["initial repair", "next lane start"]) {
    assert.equal((await configureGitHubWorktree(root, directory, context.signal, inherited)).CAIRN_GITHUB_REPO, "trig-point/agent-config");
    assert.equal(await git("remote", "get-url", "origin"), origin, attempt);
    assert.equal(await git("config", "--worktree", "--get-all", "include.path"), userConfig);
    assert.equal(await git("config", "--get", "user.name"), "Fixture");
  }
  const installed = await installGitHubLaneCommands(root, join(root, "credential.json"), env, true);
  assert.ok(installed);
  const laneEnv = { ...env, PATH: installed + delimiter + env.PATH };
  await writeGitRelayConfig(laneBin, "retired");
  await git("config", "--worktree", "--add", "include.path", include);
  for (const repo of [undefined, "trig-point/agent-config"]) {
    await assert.rejects(probeGitHubWorktree(root, installed, context.signal, repo, laneEnv),
      { message: "GitHub Git relay unavailable." });
  }
  await assert.rejects(probeGitHubWorktree(root, installed, context.signal, undefined, { ...laneEnv, PATH: installed }),
    { message: "Git not found on this machine" });
  assert.equal(await git("config", "--worktree", "--get-all", "include.path"), userConfig);
  if (process.platform !== "win32") {
    assert.ok((await systemGitRunner(laneEnv, join(installed, "git"))(root, ["status", "--short"], context.signal)).ok);
  }
});

void test("linked lane preparation repairs the primary Git checkout and tolerates an absent include", {
  timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async context => {
  const root = await makePrivateFixtureDirectory("cai-git-linked-", profileScratchParent());
  context.after(() => rm(root, { recursive: true, force: true }));
  await isolateProbeGit(context, root, "");
  const env = await isolatedGitCredentials(root);
  const laneBin = join(root, "lane-bin");
  const directory = process.platform === "win32" ? join(laneBin, "launcher") : laneBin;
  await mkdir(directory, { recursive: true });
  await writeGitRelayConfig(laneBin, 49152);
  const include = join(laneBin, "gitconfig");
  const foreign = `${include}.foreign`;
  const primary = join(root, "primary"), linked = join(root, "linked");
  const git = fixtureGit(root, env, context.signal);
  const primaryGit = fixtureGit(primary, env, context.signal);
  const linkedGit = fixtureGit(linked, env, context.signal);
  const origin = `https://${GITHUB_HOST}/trig-point/agent-config.git`;
  await git("init", "--quiet", primary);
  await primaryGit("-c", "user.name=Fixture", "-c", "user.email=fixture@invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "fixture");
  await primaryGit("config", "user.name", "Fixture");
  await primaryGit("config", "user.email", "fixture@example.invalid");
  await primaryGit("config", "core.longpaths", "true");
  await primaryGit("remote", "add", "origin", origin);
  await primaryGit("config", "extensions.worktreeConfig", "true");
  await primaryGit("worktree", "add", "--quiet", "--detach", linked);
  const includes = ["config", "--worktree", "--add", "include.path"];
  await primaryGit(...includes, include);
  await primaryGit(...includes, foreign);
  await linkedGit(...includes, include);
  await linkedGit(...includes, foreign);
  for (const attempt of ["stale include", "absent include"]) {
    assert.equal((await configureGitHubWorktree(linked, directory, context.signal, env)).CAIRN_GITHUB_REPO, "trig-point/agent-config");
    assert.equal(await primaryGit("config", "--worktree", "--get-all", "include.path"), foreign, attempt);
    assert.equal(await primaryGit("remote", "get-url", "origin"), origin, attempt);
    assert.deepEqual((await linkedGit("config", "--worktree", "--get-all", "include.path")).split(/\r?\n/u), [include, foreign], attempt);
    assert.equal(await primaryGit("config", "--local", "--get", "extensions.worktreeConfig"), "true", attempt);
  }
});

void test("native Git lookup skips the shim under an aliased state root", async context => {
  const root = await makePrivateFixtureDirectory("cai-git-alias-", profileScratchParent());
  context.after(() => rm(root, { recursive: true, force: true }));
  const env = await isolatedGitCredentials(root);
  const nativeGit = await findRelayGit(root, env);
  assert.ok(nativeGit);
  const state = join(root, "state"), alias = join(root, "alias"), laneBin = join(state, "lane-bin");
  await mkdir(laneBin, { recursive: true });
  await symlink(state, alias, "junction");
  await writeFile(join(laneBin, process.platform === "win32" ? "git.exe" : "git"), "shim", { mode: 0o700 });
  assert.equal(await findRelayGit(alias, { ...env, PATH: laneBin + delimiter + env.PATH }), nativeGit);
});

void test("scheduled fetch validates origin and Git rewrites before updating the sync ref", {
  timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async context => {
  const root = await makePrivateFixtureDirectory("cai-scheduled-git-", profileScratchParent());
  context.after(() => rm(root, { recursive: true, force: true }));
  await isolateProbeGit(context, root, "");
  const env: NodeJS.ProcessEnv = { ...await isolatedGitCredentials(root), GIT_TRACE_CURL: "1" };
  const argsPath = join(root, "fetch-args");
  if (process.platform !== "win32") {
    const git = await findRelayGit(root, env);
    assert.ok(git);
    const bin = join(root, "fixture-bin");
    await mkdir(bin);
    await writeFile(join(bin, "git"), [
      "#!/bin/sh",
      'for arg do if [ "$arg" = fetch ]; then printf \'%s\\0\' "$@" > "$CAIRN_TEST_GIT_ARGS"; break; fi; done',
      'exec "$CAIRN_TEST_GIT" "$@"',
    ].join("\n") + "\n", { mode: 0o700 });
    Object.assign(env, { PATH: bin + delimiter + env.PATH, CAIRN_TEST_GIT: git, CAIRN_TEST_GIT_ARGS: argsPath });
  }
  const paths = resolveMemberInstallPaths(env, "fixture");
  const input = buildInstallConfig({ role: "member", nodeId: "fixture", uplinkUrl: "ws://127.0.0.1:8422/connector", environment: env });
  const credentialPath = join(root, "credential.json");
  const laneBin = join(root, "lane-bin");
  const reviewRuntimeRepository = "fixture-review/aidb-standalone";
  await mkdir(join(env.XDG_CONFIG_HOME!, "cairn"));
  await mkdir(laneBin);
  const secret = "fixture-machine-credential";
  await writeFile(credentialPath, JSON.stringify({ nodeId: "fixture", secret }), { mode: 0o600 });
  await setFixturePrivacy(credentialPath, "file", true);
  await writeFile(paths.configPath, JSON.stringify({ ...input, connector: { ...input.connector,
    paths: { stateRoot: root }, uplink: { ...input.connector?.uplink, credentialPath },
    scheduledReviewRepository: reviewRuntimeRepository } }));
  const git = fixtureGit(root, { ...env, GIT_TRACE_CURL: "0" }, context.signal);
  await git("init", "--quiet");
  await git("-c", "user.name=Fixture", "-c", "user.email=fixture@invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "fixture");
  const head = await git("rev-parse", "HEAD");
  await writeFile(join(root, ".git", "hooks", "reference-transaction"), "#!/bin/sh\nprintf '%s\\n' 'Fixture hook refused update' >&2\nexit 1\n", { mode: 0o700 });
  const hook = await systemGitRunner({ ...env, GIT_TRACE_CURL: "0" })(root, ["update-ref", "refs/fixture/hook", head], context.signal);
  assert.ok(!hook.ok && hook.detail.includes("Fixture hook refused update"), hook.ok ? "Fixture hook did not run" : hook.detail);
  const lookups: string[] = [];
  const requests: string[] = [];
  let upstreamStatus = 200;
  const upstream = createServer((request, response) => {
    requests.push(request.url ?? "");
    if (upstreamStatus !== 200) { response.writeHead(upstreamStatus).end(); return; }
    const branch = request.url?.includes("aidb-standalone") ? "main" : "master";
    response.writeHead(200, { "content-type": "application/x-git-upload-pack-advertisement" })
      .end(packet("# service=git-upload-pack\n") + "0000" + packet(`${head} refs/heads/${branch}\n`) + "0000");
  });
  await once(upstream.listen(0, "127.0.0.1"), "listening");
  context.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const address = upstream.address();
  assert.ok(address && typeof address !== "string");
  const key = deriveLaneStartKey(secret);
  const relay = await startGitHubGitRelay(0, owner => {
    lookups.push(owner);
    return Promise.resolve({ kind: "available", token: "upstream-fixture" });
  }, { ...gitRelayAccess(key), reviewRuntimeRepository },
  (options, receive) => request({ ...options, protocol: "http:", hostname: "127.0.0.1", port: address.port }, receive));
  context.after(() => relay.close());
  await writeGitRelayConfig(laneBin, relay.port);
  const command = fileURLToPath(new URL("../src/bin.ts", import.meta.url));
  const fetchSync = (target = "agent-config") => systemGitRunner(env, process.execPath)(root, [command, "scheduled-fetch", target], context.signal);
  const failWith = async (classification: string) => {
    const result = await fetchSync();
    assert.ok(!result.ok && result.detail.includes(classification), result.ok ? "Unexpected successful fetch" : result.detail);
    assert.deepEqual([lookups, requests], [[], []]);
  };
  await git("remote", "add", "origin", `https://${GITHUB_HOST}/trig-point/cairn.git`);
  await failWith("unexpected-origin");
  const origin = `https://${GITHUB_HOST}/trig-point/agent-config.git`;
  await git("remote", "set-url", "origin", origin);
  const conflict = `url.http://127.0.0.1:49152${GIT_RELAY_PATH}trig-point/agent-config.git.insteadOf`;
  await git("config", conflict, origin);
  await failWith("conflicting-rewrite");
  await git("config", "--unset", conflict);
  await git("remote", "set-url", "origin", `https://${GITHUB_HOST}/stranger/agent-config.git`);
  await failWith("unexpected-origin");
  for (const [target, repository, branch] of [
    ["agent-config", "trig-point/agent-config", "master"],
    ["agent-config", "tidewaiter/agent-config", "master"],
    ["review-runtime", reviewRuntimeRepository, "main"],
  ] as const) {
    const url = `https://${GITHUB_HOST}/${repository}.git`;
    await git("remote", "set-url", "origin", url);
    const fetched = await fetchSync(target);
    assert.ok(fetched.ok, fetched.ok ? undefined : fetched.detail);
    if (process.platform !== "win32") {
      const args = (await readFile(argsPath, "utf8")).split("\0");
      assert.deepEqual(args.slice(0, 5), ["-c", "transfer.bundleURI=false", "-c", "fetch.bundleURI=", "fetch"]);
    }
    assert.equal(await git("rev-parse", "refs/agent-config-sync/" + branch), head);
    assert.deepEqual(lookups.splice(0), [repository.split("/")[0]]);
    assert.deepEqual(requests.splice(0), [`/${repository}.git/info/refs?service=git-upload-pack`]);
    assert.equal(await git("remote", "get-url", "origin"), url);
  }
  await git("remote", "set-url", "origin", origin);
  assert.equal(await git("remote", "get-url", "origin"), origin);
  upstreamStatus = 403;
  const upstreamRefusal = await fetchSync();
  assert.ok(!upstreamRefusal.ok && upstreamRefusal.detail.includes("upstream-git-error"));
  lookups.length = 0;
  requests.length = 0;
  await writeGitRelayConfig(laneBin, "retired");
  await failWith("relay-retired");
});

async function observeRetiredGit(rawGit: ReturnType<typeof systemGitRunner>, lane: string, probe: string, marker: string,
  signal: AbortSignal, label: string) {
  const url = await rawGit(lane, ["remote", "get-url", "origin"], signal);
  assert.ok(url.ok);
  const target = new URL(url.stdout.toString().trim());
  const local = target.protocol === "cairn-relay-unavailable:";
  const refusal = local ? "transport 'cairn-relay-unavailable' not allowed" : "GitHub Git relay unavailable.";
  const canRun = local || (target.protocol === "http:" && target.hostname === "127.0.0.1");
  const fetched = canRun ? await rawGit(lane, ["ls-remote", "origin"], signal) : undefined;
  await rawGit(lane, ["-c", "alias.probe=" + probe, "probe"], signal);
  const helperRan = await stat(marker).then(() => true, (error: unknown) => {
    assert.ok(error instanceof Error && "code" in error && error.code === "ENOENT");
    return false;
  });
  await rm(marker, { force: true });
  return [label, target.protocol, fetched?.ok === false && fetched.detail.includes(refusal), helperRan];
}

async function checkWindowsRelayRestarts(context: TestContext, options: Readonly<{
  root: string; configDirectory: string; port: number;
  githubRelay: NonNullable<Parameters<typeof startConnectorGitHubRelay>[1]>;
  report: Parameters<typeof startConnectorGitHubRelay>[2]; send: Parameters<typeof startConnectorGitHubRelay>[3];
  observeRawGit(label: string): ReturnType<typeof observeRetiredGit>;
}>) {
  const { root, configDirectory, port, githubRelay, report, send, observeRawGit } = options;
  const results = [await observeRawGit("shutdown")];
  const failures = ["pipe absent", "publication failed", "pipe lost during publication", "retirement failed"];
  for (const failure of failures) {
    await writeGitRelayConfig(configDirectory, port);
    const stopped = new AbortController();
    const rename = filesystem.rename;
    let writes = 0;
    const injected = context.mock.method(filesystem, "rename", async (...paths: Parameters<typeof rename>) => {
      writes++;
      if ((failure === "publication failed" && writes === 1) || (failure === "retirement failed" && writes === 2)) {
        throw new Error("Fixture blocked Git config publication");
      }
      await rename(...paths);
      if (writes === 1) stopped.abort();
    });
    syncBuiltinESMExports();
    let attempt: Awaited<ReturnType<typeof startConnectorGitHubRelay>>;
    try {
      const pipe = failure === "pipe absent" ? undefined : { ...githubRelay, failureSignal: stopped.signal };
      attempt = await startConnectorGitHubRelay(root, pipe, report, send);
      results.push(await observeRawGit(failure));
      assert.notEqual(attempt?.ready, true, failure);
    } finally {
      injected.mock.restore();
      syncBuiltinESMExports();
      await attempt?.close();
    }
  }
  results.push(await observeRawGit("retirement retried"));
  assert.deepEqual(results, ["shutdown", ...failures, "retirement retried"].map(label =>
    [label, label === "retirement failed" ? "http:" : "cairn-relay-unavailable:", true, false]));
}

async function checkRetiredPosixLaneGit(runGit: ReturnType<typeof systemGitRunner>, lane: string, signal: AbortSignal) {
  for (const args of [
    ["status", "--short"], ["diff", "--quiet", "HEAD"],
    ["-c", "user.name=Fixture", "-c", "user.email=fixture@invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "offline"],
    ["log", "-1", "--format=%s"],
  ]) {
    const local = await runGit(lane, args, signal);
    assert.ok(local.ok, local.ok ? undefined : local.detail);
    if (args[0] === "log") assert.equal(local.stdout.toString().trim(), "offline");
  }
  for (const args of [["fetch", "origin"], ["push", "origin", "main"], ["ls-remote", "origin"]]) {
    const remote = await runGit(lane, args, signal);
    assert.ok(!remote.ok && remote.detail.endsWith("GitHub Git relay unavailable."),
      remote.ok ? `Unexpected success for ${args[0]}` : remote.detail);
  }
}

void test("real Git push -u routes each owner through the relay and never consults the outer helper", async context => {
  const root = await makePrivateFixtureDirectory("cai-git-", profileScratchParent());
  context.after(() => rm(root, { recursive: true, force: true }));
  await isolateProbeGit(context, root, "");
  const env = await isolatedGitCredentials(root);
  const rawGit = systemGitRunner(env);
  const { signal } = context;
  const calls: string[] = [];
  const marker = join(root, "outer-helper-ran");
  const token = (owner: string) => GITHUB_FINE_GRAINED_TOKEN_PREFIX + ("fixture_" + owner + "_").repeat(4);
  const lookups: string[] = [];
  const secret = "fixture-machine-credential";
  const key = deriveLaneStartKey(secret);
  const credential = join(root, "key.json");
  await writeFile(credential, JSON.stringify({ nodeId: "member", secret }), { mode: 0o600 });
  await setFixturePrivacy(credential, "file", true);
  const windows = process.platform === "win32";
  if (windows) assert.equal(await installGitHubLaneCommands(root, credential, env), undefined);
  const directory = (await installGitHubLaneCommands(root, credential, env, true))!;
  const socketPath = resolveSpawnRelaySocketPath(root);
  const options = {
    socketPath, key, relay: () => Promise.reject(new Error("Unexpected spawn")),
    readGitHubToken: (owner: string) => {
      lookups.push(owner);
      return Promise.resolve(owner === "missing" ? { kind: "missing" as const, browserOrigin: "https://cairn-host" } : { kind: "available" as const, token: token(owner) });
    },
  };
  if (windows) {
    const legacy = await startSpawnRelayListener(options);
    try { await assert.rejects(readGitHubTokenViaRelay(socketPath, key, "first", signal)); }
    finally { await legacy.close(); }
  }
  const readThroughPipe = (owner: string, signal: AbortSignal) => readGitHubTokenViaRelay(socketPath, key, owner, signal);
  let githubRelay = { access: gitRelayAccess(key), readToken: readThroughPipe, failureSignal: new AbortController().signal };
  if (windows) {
    const startListeners = await prepareConnectorLocalListeners({ stateRoot: root, credentialPath: credential, secret,
      connector: { requestGitHubToken: options.readGitHubToken, relaySpawn: options.relay, relayCorpusRead: options.relay,
        relayCorpusWrite: options.relay, revokeSelf: options.relay, resumeInPane: options.relay, readLaneAttempts: options.relay,
        resumeReady: () => false, gatewaysMoving: () => false, hostSaysMoving: () => false }, onDiagnostic: () => undefined });
    const listeners = await startListeners();
    context.after(async () => { await Promise.all([listeners.spawnRelayListener?.close(), listeners.corpusRelayListener?.close(),
      listeners.selfRevokeListener?.close()]); });
    assert.ok(listeners.githubGit, "The native connector did not start its private GitHub relay");
    githubRelay = listeners.githubGit;
  } else {
    const socket = await startSpawnRelayListener(options);
    context.after(() => socket.close());
  }
  const fake = createServer((input, response) => {
    const [owner, , operation] = (input.url ?? "").split("/").slice(1);
    const expected = "Basic " + Buffer.from("x-access-token:" + token(owner ?? "")).toString("base64");
    if (input.headers.authorization !== expected) { response.writeHead(401).end(); return; }
    calls.push(owner + ":" + input.method);
    if (input.method === "GET" && operation === "info") {
      const service = new URL(input.url!, "http://127.0.0.1").searchParams.get("service");
      response.writeHead(200, { "content-type": "application/x-" + service + "-advertisement" });
      response.end(packet("# service=" + service + "\n") + "0000" +
        packet("0000000000000000000000000000000000000000 capabilities^{}\0report-status\n") + "0000");
    } else {
      input.resume();
      input.on("end", () => response.writeHead(200, { "content-type": "application/x-git-receive-pack-result" })
        .end(packet("unpack ok\n") + packet("ok refs/heads/main\n") + "0000"));
    }
  });
  await once(fake.listen(0, "127.0.0.1"), "listening");
  context.after(async () => {
    fake.closeAllConnections();
    await new Promise<void>(resolve => fake.close(() => resolve()));
  });
  const address = fake.address();
  assert.ok(address && typeof address !== "string");
  const send: NonNullable<Parameters<typeof startGitHubGitRelay>[3]> = (options, receive) => {
    assert.deepEqual([options.protocol, options.hostname, options.rejectUnauthorized, options.agent], ["https:", GITHUB_HOST, true, false]);
    assert.equal(Object.hasOwn(options.headers ?? {}, "authorization"), false);
    return request({ ...options, protocol: "http:", hostname: "127.0.0.1", port: address.port }, receive);
  };
  const diagnostics: string[] = [];
  const report = (message: string) => diagnostics.push(message);
  const relay = await startConnectorGitHubRelay(root, githubRelay, report, send);
  assert.ok(relay?.port !== undefined && (!("ready" in relay) || relay.ready), "The native connector did not publish the Git relay");
  const route = `http://127.0.0.1:${relay.port}${GIT_RELAY_PATH}`;
  const runGit = systemGitRunner(env, join(directory, windows ? "git.exe" : "git"));
  try {
    {
      const unadmitted = await new Promise<number | undefined>((resolve, reject) => {
        get(route + "first/repo.git/info/refs?service=git-receive-pack", response => {
          response.resume();
          resolve(response.statusCode);
        }).once("error", reject);
      });
      assert.equal(unadmitted, 403);
      assert.deepEqual(lookups, []);
    }
    const lane = join(root, "lane");
    const checkout = join(root, "checkout");
    await mkdir(checkout);
    const configDirectory = windows ? join(root, "lane-bin") : directory;
    const good = async (...args: string[]) => assert.ok((await rawGit(lane, args, signal)).ok, args[0]);
    const inCheckout = async (...args: string[]) => assert.ok((await rawGit(checkout, args, signal)).ok, args[0]);
    await inCheckout("init", "--quiet", "--initial-branch=fixture-base");
    await inCheckout("-c", "user.name=Fixture", "-c", "user.email=fixture@invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "fixture");
    await inCheckout("config", "user.name", "Fixture");
    await inCheckout("config", "user.email", "fixture@example.invalid");
    await inCheckout("config", "core.longpaths", "true");
    await inCheckout("worktree", "add", "--quiet", "-b", "main", lane);
    await good("config", "--local", "credential.helper", "!touch '" + marker.replaceAll("\\", "/") + "'");
    await configureGitHubWorktree(lane, directory, signal, env);
    const noOrigin = await rawGit(lane, ["config", "--local", "--get", "extensions.worktreeConfig"], signal);
    assert.equal(noOrigin.ok, false, "A checkout without origin received worktree config");
    await inCheckout("config", "--local", "extensions.worktreeConfig", "true");
    await good("config", "--worktree", "remote.origin.url", `https://${GITHUB_HOST}/first/repo.git`);
    const routing = await configureGitHubWorktree(lane, directory, signal, env);
    assert.equal(routing.CAIRN_GITHUB_REPO, "first/repo");
    const savedConfig = await readFile(join(configDirectory, "gitconfig"), "utf8");
    assert.equal([githubRelay.access.lane, schedulerRelayProof(githubRelay.access.scheduler, relay.port, "fetch")].some(proof => savedConfig.includes(proof)), false);
    for (const owner of ["first", "second"]) {
      const result = await runGit(lane, ["push", "-u", `https://${GITHUB_HOST}/${owner}/repo.git`, "main"], signal);
      assert.ok(result.ok, "Synthetic push failed for " + owner);
    }
    const missing = await runGit(lane, ["push", "-u", `https://${GITHUB_HOST}/missing/repo.git`, "main"], signal);
    assert.ok(!missing.ok && missing.detail.includes("No GitHub token for missing. Add it at https://cairn-host/settings#github-access."));
    const ssh = await runGit(lane, ["push", "-u", `ssh://git@${GITHUB_HOST}:22/first/repo.git`, "main"], signal);
    assert.ok(!ssh.ok && ssh.detail.includes("Use an HTTPS GitHub remote."));
    assert.ok((await runGit(lane, ["-c", "protocol.version=0", "ls-remote", `https://${GITHUB_HOST}/first/repo.git`], signal)).ok);
    assert.deepEqual(calls, ["first:GET", "first:POST", "second:GET", "second:POST", "first:GET"]);
    const probe = `!printf 'protocol=https\\nhost=${GITHUB_HOST}\\npath=first/repo.git\\n\\n' | git credential fill`;
    assert.equal((await rawGit(lane, ["-c", "alias.probe=" + probe, "probe"], signal)).ok, false);
    const scopedHelper = `credential.https://${GITHUB_HOST}.helper`;
    const verified = await rawGit(lane, ["config", "--get-all", scopedHelper], signal);
    assert.ok(verified.ok);
    assert.deepEqual(lookups, ["first", "first", "second", "second", "missing", "first"]);
    if (windows) {
      const config = await runGit(lane, ["config", "--get", `http.${route}.extraHeader`], signal);
      assert.ok(config.ok && config.stdout.toString().trim() === "Authorization: Cairn [redacted]");
      await assert.rejects(stat(marker), { code: "ENOENT" });
      const observeRawGit = (label: string) => observeRetiredGit(rawGit, lane, probe, marker, signal, label);
      await relay.close();
      const unavailable = await runGit(lane, ["--version"], signal);
      assert.ok(!unavailable.ok && unavailable.detail.endsWith("GitHub Git relay unavailable."));
      await checkWindowsRelayRestarts(context, { root, configDirectory, port: relay.port, githubRelay, report, send, observeRawGit });
      assert.ok(diagnostics.includes("GitHub Git relay unavailable"));
      assert.ok(diagnostics.includes("GitHub Git config retirement failed"));
      return;
    }
    const script = [githubLaneSetup(root), `git config --get-all ${scopedHelper} || exit 1`,
      probe.slice(1) + " >/dev/null 2>&1 && exit 1",
      'test -z "${GIT_CONFIG_COUNT+x}${GIT_CONFIG_KEY_0+x}${GIT_CONFIG_VALUE_0+x}${GIT_CONFIG_PARAMETERS+x}${GIT_ASKPASS+x}"',
    ].join("\n");
    const injected = { ...env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: scopedHelper,
      GIT_CONFIG_VALUE_0: "!touch '" + marker + "'", GIT_CONFIG_PARAMETERS: "", GIT_ASKPASS: "/bin/false" };
    for (const executable of process.platform === "darwin" ? ["/bin/bash", "/bin/zsh"] : ["/bin/bash"]) {
      const pane = await systemGitRunner(injected, executable)(lane, ["-c", script], signal);
      assert.ok(pane.ok, `${executable} kept Git configuration overrides`);
      assert.deepEqual(pane.stdout, verified.stdout);
    }
    await assert.rejects(stat(marker), { code: "ENOENT" });
    await relay.close();
    assert.equal(await startConnectorGitHubRelay(root, undefined, report, send), undefined);
    await checkRetiredPosixLaneGit(runGit, lane, signal);
    await assert.rejects(configureGitHubWorktree(lane, directory, signal, env), { message: "GitHub Git relay unavailable." });
  } finally {
    await relay.close();
  }
});

void test("lane Git config requires both identity values and Windows long paths", async () => {
  const missingIdentity = /^Git identity unset[.] Run git config --global user[.]name .* and git config --global user[.]email .*[.]$/u;
  for (const [platform, name, email, longPaths, expected] of [
    ["darwin", "Fixture", "fixture@example.invalid", undefined, undefined],
    ["darwin", undefined, "fixture@example.invalid", undefined, missingIdentity],
    ["linux", "Fixture", "  ", undefined, missingIdentity],
    ["win32", "Fixture", "fixture@example.invalid", "false", /^Git long paths off[.] Run git config --global core[.]longpaths true[.]$/u],
    ["win32", "Fixture", "fixture@example.invalid", "true", undefined],
  ] as const) {
    const readings = new Map([["user.name", name], ["user.email", email], ["core.longpaths", longPaths]]);
    const read = (args: readonly string[]) => Promise.resolve(readings.get(args.at(-1)!));
    const result = platform === "win32" ? requireWindowsGitLongPaths(read) : requireLaneGitIdentity(read);
    if (expected === undefined) await result;
    else await assert.rejects(result, { message: expected });
  }
});
