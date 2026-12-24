import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import { MODEL_GATEWAY_IMAGES } from "@cairn/contract/fleet";
import assert from "node:assert/strict";
import { test } from "node:test";
import { lstat, mkdir, mkdtemp, realpath, rm, writeFile, readFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname, sep } from "node:path";
import { createServer } from "node:http";
import { fileURLToPath, pathToFileURL } from "node:url";
import { once } from "node:events";
import { setupJoinPrinter } from "../src/setup-join.ts";
import { preflightAdmission } from "../src/admission-probe.ts";
import { HOST_INSTALL_SERVICE_PREFIX, resolveHostInstallPaths } from "@cairn/contract/install-config";
import { receiptPath } from "@cairn/contract/install-receipt";
import type { SetupAnswers } from "../src/setup-answer-schema.ts";
import { setupHostRequest, setupHostConfigStep, setupHostSteps } from "../src/setup-host.ts";
import { checkLocalSetupGateway } from "../src/setup-gateway.ts";
import { createSetupHostRuntime, checkSetupHost, checkSetupHostConfig, checkHostReachability, waitForHostNames } from "../src/setup-host-runtime.ts";
import { createSetupCliResolver } from "../src/setup-command-runner.ts";
import { recordInstalledAgentKinds } from "../src/installed-agent-commands.ts";
import { digest, writeInstallRecord, type InstallRecord } from "../src/host-install-record.ts";
import { setupHostCorpusSteps } from "../src/setup-host-corpus.ts";
import { windowsUserEnvironment } from "../src/windows-user-environment.ts";
import { checkOlderCorpusInstall, LEGACY_CORPUS_CHANGED } from "../src/corpus-older-install.ts";
import { createBootstrapTemplate } from "@cairn/corpus-core";
import { runSetupSteps } from "../src/setup-runner.ts";
import { SetupInstallRefused, SetupStepFailed } from "../src/setup-types.ts";
import { prepareHostFixture, treeBytes } from "./host-install-fixture.mts";
import { runHostInstall, runInstall } from "./support/isolated-install-commands.mts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";
import { refreshWindowsHostLauncher, windowsHostLauncherCurrent } from "../src/windows-host-launcher.ts";
import { launcherSource } from "../src/launcher-source.ts";
import { ownedLaunchers } from "../src/uninstall-layout.ts";
import { planState } from "../src/uninstall-state.ts";
import { TEAMCLAUDE_IMAGE, type ModelGatewayDockerAdapter } from "../src/model-gateway-install.ts";

const options = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS };
const signal = new AbortController().signal;
const answers: SetupAnswers = {
  version: 1, role: "host", nodeId: "host", agents: ["codex"], gatewayKinds: [],
  destination: { hostNodeId: "host", browserOrigin: `https://${["browser", "example", "test"].join(".")}`, uplinkUrl: "wss://uplink.example.test/connector", reviewResearchHost: "host", modelGatewayMachine: null },
  cloudflare: { domain: "example.test", browserHostname: "browser.example.test", uplinkHostname: "uplink.example.test", allowedEmail: "tester@example.test" },
};
const cloud = ["--tunnel-id", "00000000-0000-4000-8000-000000000001", "--tunnel-credentials-file", "/private/credentials.json", "--access-team-domain", "tester.cloudflareaccess.com", "--access-audience-tag", "a".repeat(64)];
const reachabilityCapture = JSON.parse(await readFile(new URL("./fixtures/setup-host-reachability.json", import.meta.url), "utf8")) as {
  browser: { status: number; location: string }; liveBrowser: { status: number; location: string }; connector: { connectorStatus: number; refusal: string };
};
const capturedLocation = reachabilityCapture.liveBrowser.location;
const resolvedNames = { lookup: () => Promise.resolve(), wait: () => Promise.resolve(), now: () => 0, pollMilliseconds: 5_000, ceilingMilliseconds: 0 };

async function staleLauncher(context: import("node:test").TestContext, differentCase = false) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "setup-launcher-"))); context.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, "Cairn", "bin"), tools = join(root, "Cairn", "tools"), script = join(bin, "cairn.mjs");
  const shim = join(bin, "cairn.cmd"), binary = join(root, "packages", "cli", "dist", "bin.js"), old = "console.log('old');";
  for (const folder of [bin, tools, dirname(binary)]) await mkdir(folder, { recursive: true });
  await writeFile(shim, "fixture shim"); await writeFile(script, old); await writeFile(binary, "");
  const manifest = join(tools, "launcher.json");
  const key = (path: string) => differentCase && process.platform !== "win32" ? path.toUpperCase() : path;
  await writeFile(manifest, JSON.stringify({ [key(shim)]: [digest("fixture shim")], [key(script)]: [digest(old)] }));
  const environment = { HOME: root, LOCALAPPDATA: differentCase && process.platform === "win32" ? root.toUpperCase() : root };
  return { root, environment, manifest, script };
}

await test("Windows launcher ownership survives a differently cased LOCALAPPDATA", options, async context => {
  const { root, environment, manifest, script } = await staleLauncher(context, true);
  await refreshWindowsHostLauncher(environment, root);
  const hashes = JSON.parse(await readFile(manifest, "utf8")) as Record<string, string[]>;
  assert.ok(hashes[join(environment.LOCALAPPDATA, "Cairn", "bin", "cairn.mjs")]?.includes(digest(await readFile(script, "utf8"))));
});

await test("cancelling host setup reaches the install that is waiting for Herdr", options, async context => {
  const { root, environment } = await staleLauncher(context);
  const controller = new AbortController();
  let cancelled: boolean | undefined;
  // The install operation stands in for runInstall, the boundary at which setup hands its signal over.
  const runtime = createSetupHostRuntime({ answers, environment, docker: ABSENT_DOCKER, platform: "win32", repositoryRoot: root }, () => undefined, {
    install: (_request, installation) => {
      controller.abort();
      cancelled = installation.host?.signal?.aborted;
      return Promise.resolve({ status: "written", configPath: "config.json", role: "host", nodeId: answers.nodeId });
    } });
  await assert.rejects(runtime.install(setupHostRequest(answers, cloud), () => undefined, controller.signal), { name: "AbortError" });
  assert.equal(cancelled, true);
});

await test("Windows setup retries a stale launcher even when host services are ready", options, async context => {
  const { root, environment } = await staleLauncher(context);
  const runtime = createSetupHostRuntime({ answers, environment, docker: ABSENT_DOCKER, platform: "win32", repositoryRoot: root }, () => undefined,
    { hostCheck: () => Promise.resolve({ state: "done-and-ours" }) });
  const request = setupHostRequest(answers, cloud);
  assert.deepEqual(await runtime.check(request, signal), { state: "absent" });
  await refreshWindowsHostLauncher(environment, root);
  assert.deepEqual(await runtime.check(request, signal), { state: "done-and-ours" });
});

await test("Windows bootstrap setup accepts ready host services while the launcher still pins the old release", options, async context => {
  const { root, environment, manifest, script } = await staleLauncher(context);
  const before = await Promise.all([readFile(manifest), readFile(script)]);
  const runtime = createSetupHostRuntime({ answers, environment, docker: ABSENT_DOCKER, platform: "win32", repositoryRoot: root, deferLauncher: true },
    () => undefined, { hostCheck: () => Promise.resolve({ state: "done-and-ours" }) });
  assert.deepEqual(await runtime.check(setupHostRequest(answers, cloud), signal), { state: "done-and-ours" });
  assert.deepEqual(await Promise.all([readFile(manifest), readFile(script)]), before);
});

await test("Windows launcher consumers agree on path identity without changing removal paths", options, async context => {
  const { root, environment, manifest, script } = await staleLauncher(context);
  const bin = dirname(script), shim = join(bin, "cairn.cmd"), tools = dirname(manifest);
  const binary = join(root, "packages", "cli", "dist", "bin.js");
  const variants = [
    ["case", (path: string) => path.toUpperCase()],
    ["trailing separator", (path: string) => path + sep],
    ["other slash", (path: string) => sep === "\\" ? path.replaceAll("\\", "/") : path.replaceAll("/", "\\")],
    ["CLI checkout spelling", (path: string) => path + sep + "." + sep],
  ] as const;
  const manifestFor = (command: string, launcher: string, source: string) =>
    writeFile(manifest, JSON.stringify({ [command]: [digest("fixture shim")], [launcher]: [digest(source)] }));
  const results = [];
  for (const [variant, spell] of variants) {
    const canonical = launcherSource(root, "cairn", binary, digest(""));
    const cli = variant === "CLI checkout spelling";
    const source = cli ? canonical : launcherSource(spell(root), "cairn", spell(binary), digest(""));
    await writeFile(script, source);
    await manifestFor(shim, script, source);
    const freshness = await windowsHostLauncherCurrent(environment, cli ? fileURLToPath(new URL("../../../", pathToFileURL(binary))) : root);
    await writeFile(script, canonical);
    await manifestFor(spell(shim), spell(script), canonical);
    const ownership = await windowsHostLauncherCurrent(environment, root).catch(() => false);
    const entries = (await ownedLaunchers(tools, "win32")).map(path => ({ path, kind: "file" as const }));
    const plan = await planState({ platform: "win32", entries, folders: [{ path: bin }], protectedRoots: [], kept: [] });
    results.push({ variant, freshness, ownership, uninstall: plan?.folders.includes(bin) === true && plan.remove.includes(script) });
  }
  assert.deepEqual(results, variants.map(([variant]) => ({ variant, freshness: true, ownership: true, uninstall: true })));
});

await test("host setup records only Codex when both agent CLIs resolve and only Codex was selected", { ...options, skip: process.platform === "win32" }, async (testContext) => {
  const root = await mkdtemp(join(tmpdir(), "setup-host-agents-")); testContext.after(() => rm(root, { recursive: true, force: true }));
  for (const command of ["claude", "codex"]) await symlink(process.execPath, join(root, command));
  await writeFile(join(root, ".bash_profile"), 'export PATH="$HOME:$PATH"\n');
  const context = { docker: ABSENT_DOCKER, answers, environment: { HOME: root, SHELL: "/bin/bash", XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") }, platform: "darwin" as const, repositoryRoot: root };
  const resolveCli = createSetupCliResolver({ ...context, signal, architecture: process.arch });
  for (const command of ["claude", "codex"]) assert.equal((await resolveCli(command)).found, true);
  const path = resolveHostInstallPaths(context.environment, answers.nodeId).recordPath;
  const runtime = createSetupHostRuntime(context, () => undefined, { install: async (_request, installation) => {
    const record: InstallRecord = { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null };
    const problems: string[] = [];
    await recordInstalledAgentKinds(record, problems, installation.host?.resolveCli);
    assert.deepEqual(problems, []);
    assert.equal((await installation.host!.resolveCli!("bash")).found, true);
    assert.equal(installation.userEnvironment, windowsUserEnvironment, "the guided host install passes the real registry");
    await writeInstallRecord(path, record);
    return { status: "written", configPath: "/fixture", role: "host", nodeId: "host" };
  } });
  await runtime.install(setupHostRequest(answers, cloud), () => undefined, signal);
  assert.deepEqual((JSON.parse(await readFile(path, "utf8")) as InstallRecord).agentKinds, ["codex"]);
});

await test("host check preserves the public home-directory refusal", options, async () => {
  const result = await checkSetupHost({ role: "host", nodeId: "host", overwrite: false }, { docker: ABSENT_DOCKER, environment: {}, platform: "darwin", repositoryRoot: "/unused", runningNodeVersion: process.versions.node, servicePrefix: "cairn." }, signal);
  assert.deepEqual(result, { state: "unknown", reason: "Cannot resolve the home directory. Set HOME to an absolute directory." });
});

await test("host request passes every answer and Cloudflare flag without inferring gateway kinds from installed agents", options, () => {
  assert.equal(Object.hasOwn(setupHostRequest(answers, undefined), "accessOperatorEmail"), false);
  const request = setupHostRequest(answers, cloud);
  assert.deepEqual(request, { role: "host", nodeId: "host", overwrite: false, browserOrigin: "https://browser.example.test", uplinkHostname: "uplink.example.test",
    reviewResearchHost: "host", tunnelName: "cairn-host", tunnelId: cloud[1], tunnelCredentialsFile: cloud[3], accessTeamDomain: cloud[5], accessAudienceTag: cloud[7],
    accessOperatorEmail: answers.cloudflare!.allowedEmail });
  for (const machine of ["host", "member"]) {
    const gateway = setupHostRequest({ ...answers, gatewayKinds: ["claude"], destination: { ...answers.destination, modelGatewayMachine: machine }, cloudflare: { ...answers.cloudflare!, relayHostname: "relay.example.test" } }, cloud);
    assert.equal(gateway.modelGatewayMachine, machine);
    assert.deepEqual(gateway.modelGatewayKinds, ["claude"]);
    assert.equal(gateway.relayHostname, "relay.example.test");
  }
  for (const invalid of [[], cloud.slice(2), [...cloud, "--overwrite"], [...cloud, "--tunnel-id", cloud[1]!], ["--unknown", "value"]]) assert.throws(() => setupHostRequest(answers, invalid));
  assert.throws(() => setupHostRequest({ ...answers, role: "member" }, cloud));
});

await test("a host setup run prints the join address once, last, or before it waits for a gateway member", options, async (testContext) => {
  const root = await mkdtemp(join(tmpdir(), "setup-host-join-")); testContext.after(() => rm(root, { recursive: true, force: true }));
  const joins = (lines: readonly string[]) => lines.filter((line) => line === `On each member, run the install script with --join ${["uplink", "example", "test"].join(".")}`);
  const gatewayMember = { ...answers, gatewayKinds: ["claude"], destination: { ...answers.destination, modelGatewayMachine: "member" }, cloudflare: { ...answers.cloudflare!, relayHostname: "relay.example.test" } } satisfies SetupAnswers;
  for (const run of [answers, gatewayMember]) {
    const lines: string[] = [];
    const print = (line: string) => { lines.push(line); };
    const printJoin = setupJoinPrinter(print);
    let installed = false, gatewayChecks = 0;
    const steps = setupHostSteps({ hostInstallArguments: () => Promise.resolve(cloud), print, printJoin, runtime: () => ({
      check: () => Promise.resolve({ state: installed ? "done-and-ours" : "absent" }),
      install: (_request, ready) => { installed = true; ready(); return Promise.resolve(); },
      reachable: () => Promise.resolve({ state: "done-and-ours" }),
      // The gateway member signs in only after it has the join line; waiting without it fails at once instead of polling.
      gateway: { check: () => Promise.resolve(joins(lines).length > 0 ? { state: "done-and-ours" as const } : gatewayChecks++ === 0 ? { state: "absent" as const } : { state: "unknown" as const, reason: "Waited without a join line." }), login: () => assert.fail("The gateway signs in on the member.") },
    }) }).filter((step) => step.id !== "host-connect");
    const context = { answers: run, environment: { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") }, platform: "darwin" as const, repositoryRoot: root };
    const result = await runSetupSteps(steps, context, { mode: "interactive", isTTY: true, print });
    assert.equal(result.exitCode, 0, JSON.stringify(result));
    printJoin(run);
    assert.equal(joins(lines).length, 1, lines.join("\n"));
    if (run === answers) assert.equal(lines.at(-1), joins(lines)[0]);
  }
});

await test("a deferred host prints its staged admit command before waiting for a gateway member", options, async () => {
  const gatewayMember = { ...answers, destination: { ...answers.destination, modelGatewayMachine: "member" } };
  for (const [platform, repositoryRoot] of [["win32", "C:\\Cairn's releases\\next"], ["darwin", "/Cairn's releases/next"]] as const) {
    const lines: string[] = [];
    const gateway = setupHostSteps({ deferLauncher: true, print: line => lines.push(line), printJoin: () => lines.push("join"),
      hostInstallArguments: () => Promise.resolve(cloud), runtime: () => ({
        gateway: { check: () => Promise.resolve({ state: "done-and-ours" } as const), login: () => assert.fail() },
        check: () => assert.fail(), install: () => assert.fail(), reachable: () => assert.fail(),
      }) }).find(step => step.id === "host-gateway")!;
    await gateway.action({ answers: gatewayMember, platform, repositoryRoot, environment: {} }, {
      human: async (_line, check) => {
        assert.equal(lines[0], "join");
        assert.equal(lines[1], "Replace 'cairn admit' with the command below.");
        const node = platform === "win32" ? `& '${process.execPath.replaceAll("'", "''")}'` : `'${process.execPath.replaceAll("'", "'\\''")}'`;
        assert.equal(lines[2], platform === "win32" ? `${node} 'C:\\Cairn''s releases\\next\\packages\\cli\\dist\\bin.js' admit`
          : `${node} '/Cairn'\\''s releases/next/packages/cli/dist/bin.js' admit`);
        assert.equal((await check()).state, "done-and-ours");
      }, secret: () => assert.fail(), terminal: () => assert.fail(),
    }, signal);
  }
});

await test("answers mode stops before signing in to an installed gateway that reads absent", options, async testContext => {
  const root = await mkdtemp(join(tmpdir(), "setup-host-gateway-"));
  testContext.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const paths = resolveHostInstallPaths(environment, answers.nodeId);
  const containerId = "a".repeat(64);
  await writeInstallRecord(paths.recordPath, { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null,
    modelGateway: { balancers: ["claude"], resources: [{ kind: "container", name: "teamclaude", image: TEAMCLAUDE_IMAGE,
      volume: "teamclaude-data", ports: [3456], containerId, created: true }],
      publicCaPath: join(paths.cairnState, "model-gateway", "teamclaude-ca.pem") } });
  const local = { ...answers, gatewayKinds: ["claude"], destination: { ...answers.destination, modelGatewayMachine: answers.nodeId },
    cloudflare: { ...answers.cloudflare!, relayHostname: "relay.example.test" } } satisfies SetupAnswers;
  const context = { answers: local, environment, platform: "darwin" as const, repositoryRoot: root };
  const print = () => undefined;
  let logins = 0;
  const calls: (readonly string[])[] = [];
  const ports = JSON.stringify({ "3456/tcp": [{ HostIp: "127.0.0.1", HostPort: "3456" }] });
  const mounts = JSON.stringify([{ Type: "volume", Name: "teamclaude-data", Destination: "/data", RW: true }]);
  const entrypoint = '["docker-entrypoint.sh","teamclaude"]', command = '["server","--headless"]';
  const docker: ModelGatewayDockerAdapter = {
    hostPath: path => Promise.resolve(path),
    run: args => {
      calls.push(args);
      if (args[0] === "container" && args[1] === "ls") return Promise.resolve({ exitCode: 0, stdout: "teamclaude" });
      if (args[0] === "container" && args[1] === "inspect") {
        return Promise.resolve({ exitCode: 0, stdout: [containerId, TEAMCLAUDE_IMAGE, "unless-stopped", "bridge", ports, mounts,
          "true", "false", command, entrypoint, ports, `sha256:${"a".repeat(64)}`, "null", "running"].join("|") });
      }
      if (args[0] === "image" && args[1] === "inspect") return Promise.resolve({ exitCode: 0, stdout: `${entrypoint}|${command}|${JSON.stringify([MODEL_GATEWAY_IMAGES.claude.repoDigest])}` });
      assert.fail(`Unexpected Docker call: ${args.join(" ")}`);
    },
  };
  const steps = setupHostSteps({ hostInstallArguments: () => Promise.resolve(cloud), print,
    printJoin: () => assert.fail("A local gateway does not need a join line."),
    runtime: () => createSetupHostRuntime({ ...context, docker, deferLauncher: true }, print, {
      hostCheck: () => Promise.resolve({ state: "done-and-ours" }),
      login: () => { logins += 1; return Promise.resolve(0); },
      install: () => assert.fail("An installed gateway must use login."),
    }) });
  const result = await runSetupSteps(steps.filter(step => step.id === "host-gateway"), context, { mode: "answers", isTTY: false, print });
  assert.equal(logins, 0);
  assert.equal(result.exitCode, 3, JSON.stringify(result));
  assert.equal(result.reason, "Complete gateway sign-in in this terminal.");
  assert.ok(calls.some(([command, subcommand]) => command === "container" && subcommand === "inspect"));
  assert.ok(calls.every(([command, subcommand]) =>
    command === "container" && (subcommand === "ls" || subcommand === "inspect") || command === "image" && subcommand === "inspect"));
});

await test("install runs without checking again, prints no join line, and refuses an aborted signal", options, async () => {
  const lines: string[] = [];
  let calls = 0, checks = 0;
  let state: "absent" | "done-and-ours" = "absent";
  const context = { answers, environment: {}, platform: "darwin" as const, repositoryRoot: "/checkout" };
  const steps = setupHostSteps({ hostInstallArguments: () => Promise.resolve(cloud), print: (line) => lines.push(line), printJoin: () => assert.fail("Only the end of setup prints the join line."), runtime: () => ({
    check: () => { checks += 1; return Promise.resolve({ state }); },
    install: (request, ready) => { calls += 1; assert.equal(request.role, "host"); ready(); state = "done-and-ours"; return Promise.resolve(); },
    reachable: () => Promise.resolve({ state: "done-and-ours" }),
  }) });
  const handoffs = { human: () => Promise.resolve(), terminal: () => Promise.resolve(), secret: () => Promise.resolve() };
  await steps[0]!.action(context, handoffs, signal);
  assert.deepEqual([calls, checks], [1, 0]);
  assert.equal((await steps[0]!.check(context, signal)).state, "done-and-ours");
  assert.deepEqual(lines, []);
  const aborted = new AbortController(); aborted.abort();
  await assert.rejects(steps[0]!.action(context, handoffs, aborted.signal));
  assert.equal(calls, 1);
  assert.equal(steps[0]!.applies({ ...context, answers: { ...answers, role: "member" } }), false);
  const local = { ...context, answers: { ...answers, destination: { ...answers.destination, modelGatewayMachine: "host" }, cloudflare: { ...answers.cloudflare!, relayHostname: "relay.example.test" } } };
  await assert.rejects(steps[0]!.action(local, handoffs, signal), /Complete gateway sign-in in this terminal/u);
  let task: string | undefined;
  await steps[0]!.action(local, { ...handoffs, terminalTask: async (instruction: string, operation: () => Promise<void>) => { task = instruction; await operation(); } }, signal);
  assert.equal(task, "Complete gateway sign-in in this terminal.");
  assert.equal(calls, 2);
});

await test("reachability requires the selected Access team login and the connector's own denial marker", options, async () => {
  const request = setupHostRequest(answers, cloud);
  let status = reachabilityCapture.liveBrowser.status;
  let location = capturedLocation;
  let connectorReady = true;
  let connectorCalls = 0;
  const fetcher: typeof fetch = (url, init) => {
    assert.equal(url, "https://browser.example.test"); assert.equal(init?.redirect, "manual"); assert.equal(init?.signal, signal);
    return Promise.resolve(new Response(null, { status, headers: { location } }));
  };
  const connector = (input: { url: string }) => { connectorCalls += 1; assert.equal(input.url, answers.destination.uplinkUrl); return Promise.resolve(connectorReady); };
  const check = () => checkHostReachability(answers, request, signal, fetcher, connector, resolvedNames);
  assert.equal((await check()).state, "done-and-ours");
  connectorReady = false; assert.equal((await check()).state, "absent");
  for (const bad of [capturedLocation.replace("tester.cloudflareaccess.com", "other.cloudflareaccess.com"), capturedLocation.replace("https:", "http:"), capturedLocation.replace("/cdn-cgi/access/login/", "/"), capturedLocation.replace("https://", "https://user@")]) {
    location = bad; assert.equal((await check()).state, "conflicting");
  }
  assert.equal(connectorCalls, 2);
  status = 200; assert.equal((await check()).state, "absent");
  assert.equal((await checkHostReachability(answers, request, signal, () => Promise.reject(new Error("network")), connector, resolvedNames)).state, "unknown");
  assert.equal((await checkHostReachability(answers, request, signal, () => Promise.resolve(new Response(null, { status: 302 })), connector, resolvedNames)).state, "absent");
});

await test("setup waits for new host names up to the ceiling, then stops with a names message", options, async () => {
  let clock = 0;
  let failures = 3;
  const lookup = () => failures-- > 0 ? Promise.reject(Object.assign(new Error(), { code: failures % 2 === 0 ? "EAI_AGAIN" : "ENOTFOUND" })) : Promise.resolve();
  const names = { ...resolvedNames, lookup, now: () => clock, wait: (milliseconds: number) => { clock += milliseconds; return Promise.resolve(); }, ceilingMilliseconds: 20_000 };
  assert.equal(await waitForHostNames(answers, signal, names), true);
  failures = Infinity; clock = 0;
  assert.deepEqual([await waitForHostNames(answers, signal, names), clock], [false, 20_000]);
  assert.deepEqual(await checkHostReachability(answers, setupHostRequest(answers, cloud), signal, () => assert.fail("fetched before the names resolve"), () => Promise.resolve(true), { ...names, ceilingMilliseconds: 0 }), { state: "absent", cloudflareMissing: true });
  assert.equal(await waitForHostNames(answers, signal, { ...names, lookup: () => Promise.reject(Object.assign(new Error(), { code: "ECONNREFUSED" })) }), true);
  const looked: string[] = [];
  const webhookHostname = `webhooks.${answers.cloudflare!.domain}`;
  assert.equal(await waitForHostNames({ ...answers, cloudflare: { ...answers.cloudflare!, webhookHostname } }, signal, { ...names, lookup: (name: string) => { looked.push(name); return Promise.resolve(); } }), true);
  assert.ok(looked.includes(webhookHostname), looked.join(", "));
  const step = setupHostSteps({ hostInstallArguments: () => Promise.resolve(cloud), print: () => undefined, printJoin: () => undefined, runtime: () => ({ check: () => Promise.resolve({ state: "done-and-ours" }), install: () => Promise.resolve(), reachable: () => Promise.resolve({ state: "absent" }), namesResolve: () => Promise.resolve(false) }) }).find((candidate) => candidate.id === "host-reachability")!;
  await assert.rejects(step.action({ answers, environment: {}, platform: "darwin", repositoryRoot: "/checkout" }, { human: () => Promise.resolve(), terminal: () => Promise.resolve(), secret: () => Promise.resolve() }, signal), /Host names do not resolve yet/u);
});

await test("captured M1 redirect without its trimmed audience conflicts; connector denial remains readable", options, async (testContext) => {
  const capture = reachabilityCapture;
  let refusal = capture.connector.refusal;
  const server = createServer();
  server.on("upgrade", (_request, socket) => { socket.end(`HTTP/1.1 ${capture.connector.connectorStatus} Forbidden\r\nx-cairn-refusal: ${refusal}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`); });
  testContext.after(() => new Promise<void>((resolve, reject) => { server.close((error) => { if (error) reject(error); else resolve(); }); }));
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert.ok(address !== null && typeof address !== "string");
  const request = { ...setupHostRequest(answers, cloud), accessTeamDomain: new URL(capture.browser.location).hostname };
  const connector = () => preflightAdmission({ signal, url: `ws://127.0.0.1:${address.port}/connector` });
  const reading = await checkHostReachability(answers, request, signal,
    () => Promise.resolve(new Response(null, { status: capture.browser.status, headers: { location: capture.browser.location } })),
    () => { assert.fail("The trimmed redirect has no verified audience."); }, resolvedNames);
  assert.equal(reading.state, "conflicting");
  assert.equal(await connector(), true);
  refusal = "unrecognized"; assert.equal(await connector(), false);
});

await test("real installer ownership distinguishes empty, installed, changed, unreadable and reset service state", { ...options, skip: process.platform === "win32" ? "A simulated macOS host install checks its directories by POSIX mode bits, which Windows does not have" : false }, async (testContext) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "setup-host-")));
  testContext.after(() => rm(root, { recursive: true, force: true }));
  const repositoryRoot = join(root, "repository"); await mkdir(repositoryRoot); await writeFile(join(repositoryRoot, ".nvmrc"), "22.23.4\n");
  const fixture = await prepareHostFixture({ docker: ABSENT_DOCKER, environment: { HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") }, platform: "darwin", repositoryRoot, runningNodeVersion: "22.23.4" });
  const context = { ...fixture.context, servicePrefix: HOST_INSTALL_SERVICE_PREFIX };
  const paths = resolveHostInstallPaths(context.environment, answers.nodeId);
  const credentialsPath = join(root, "credentials.json");
  await writeFile(credentialsPath, "{}", { mode: 0o600 });
  const request = setupHostRequest(answers, cloud.map((value) => value === "/private/credentials.json" ? credentialsPath : value));
  assert.equal((await checkSetupHost(request, context, signal)).state, "absent");
  let readyCalls = 0, installs = 0;
  const host = { hostInstallArguments: () => Promise.resolve(cloud), print: () => undefined, printJoin: () => undefined, runtime: () => ({
    check: () => checkSetupHost(request, context, signal), checkConfig: () => checkSetupHostConfig(request, context, signal),
    prepare: async () => { const result = await runHostInstall(request, fixture.context, "configuration"); assert.equal(result.status, "written", JSON.stringify(result)); },
    install: async () => { installs += 1; const result = await runInstall(request, { ...fixture.context, onHostReady: () => { readyCalls += 1; } }); assert.equal(result.status, "written", JSON.stringify(result)); },
    reachable: () => Promise.resolve({ state: "done-and-ours" as const }),
  }) };
  const steps = [setupHostConfigStep(host), ...(process.platform === "darwin" ? setupHostCorpusSteps(() => undefined) : []), setupHostSteps(host)[0]!];
  const setupContext = { ...context, answers, probeNodeVersion: (program: string) => {
    assert.equal(program, process.execPath);
    return Promise.resolve(process.version);
  } };
  const run = (steps: Parameters<typeof runSetupSteps<SetupAnswers>>[0]) => runSetupSteps(steps, setupContext, { mode: "answers", print: () => undefined });
  assert.equal((await run(steps.slice(0, 1))).exitCode, 0);
  assert.equal(fixture.launchctl.loaded.size, 0);
  assert.equal((await checkSetupHost(request, context, signal)).state, "absent");
  const pending = JSON.parse(await readFile(paths.recordPath, "utf8")) as { services: Record<string, { appliedDigest: string | null }> };
  assert.ok(Object.values(pending.services).every(saved => saved.appliedDigest === null));
  const resumed = await run(steps); assert.equal(resumed.exitCode, 0, JSON.stringify(resumed)); assert.equal(readyCalls, 1);
  const markers = (await readFile(receiptPath(context.environment, "darwin")!, "utf8")).trim().split("\n").map(line => JSON.parse(line) as { writer: string; kind?: string });
  assert.deepEqual(markers.filter(marker => marker.writer === "install-host" && ["begin", "end"].includes(marker.kind ?? "")).map(marker => marker.kind), ["begin", "end"]);
  const savedConfig = await readFile(paths.configPath, "utf8");
  assert.deepEqual(await run(steps), { exitCode: 0 }); assert.equal(installs, 1);
  assert.equal(await readFile(paths.configPath, "utf8"), savedConfig);
  const before = await treeBytes(root);
  const reading = await checkSetupHost(request, context, signal); assert.equal(reading.state, "done-and-ours", JSON.stringify(reading));
  assert.deepEqual(await treeBytes(root), before);
  const localPublisher = JSON.parse(await readFile(paths.publisherConfigPath, "utf8")) as Record<string, unknown>;
  await writeFile(paths.publisherConfigPath, JSON.stringify({ ...localPublisher, remoteUrl: "git@github.com:tester/corpus.git" }));
  assert.deepEqual(await checkSetupHost(request, context, signal), { state: "absent" }, "Resume must publish the local corpus config.");
  if (process.platform === "darwin") {
    const identity = await lstat(paths.authoringRoot, { bigint: true });
    const legacy = JSON.stringify({ version: 1, root: paths.authoringRoot, temporary: join(paths.cairnState, ".cairn-corpus-legacy"),
      device: String(identity.dev), inode: String(identity.ino), nodeId: answers.nodeId, completed: true, phase: "complete",
      template: createBootstrapTemplate(), remote: "historical", commit: "a".repeat(40), tree: "b".repeat(40) });
    await writeFile(paths.corpusBootstrapPath, legacy);
    const expected = await checkOlderCorpusInstall(fixture.context.environment);
    assert.equal(expected?.record.version, 1);
    const guarded = { ...fixture.context, host: { ...fixture.context.host, legacySetup: { expected } } };
    assert.equal((await runInstall(request, guarded)).status, "written");
    assert.equal(await readFile(paths.corpusBootstrapPath, "utf8"), legacy);
    const beforeLoss = await readFile(paths.configPath, "utf8");
    const publisherBeforeLoss = await readFile(paths.publisherConfigPath, "utf8");
    const repair = setupHostSteps({ ...host, repairCloudflare: () => rm(paths.corpusBootstrapPath), runtime: () => ({
      ...host.runtime(), reachable: () => Promise.resolve({ state: "absent", cloudflareMissing: true }),
      prepare: async () => {
        try {
          const result = await runHostInstall(request, guarded, "configuration");
          if (result.status === "refused") throw new SetupStepFailed(result.reason);
        }
        catch (error) { throw new SetupStepFailed((error as Error).message, { cause: error }); }
      },
    }) }).find(step => step.id === "host-reachability")!;
    assert.equal((await run([repair])).reason, LEGACY_CORPUS_CHANGED);
    assert.deepEqual(await runInstall(request, guarded), { status: "refused", reason: LEGACY_CORPUS_CHANGED });
    assert.equal(await readFile(paths.configPath, "utf8"), beforeLoss);
    assert.equal(await readFile(paths.publisherConfigPath, "utf8"), publisherBeforeLoss);
  } else assert.equal((await runInstall(request, fixture.context)).status, "written");
  assert.equal((JSON.parse(await readFile(paths.publisherConfigPath, "utf8")) as Record<string, unknown>).remoteUrl, undefined);
  const installedConfig = await readFile(paths.configPath, "utf8");
  const corpusOwned = JSON.parse(installedConfig) as { corpus?: Record<string, unknown> };
  await writeFile(paths.configPath, JSON.stringify({ ...corpusOwned, corpus: { ...corpusOwned.corpus, canonicalNodeId: "other-host" } }), { mode: 0o600 });
  assert.deepEqual(await checkSetupHost(request, context, signal), { state: "absent" }, "A corpus config change requires the services to read it again.");
  await writeFile(paths.configPath, installedConfig, { mode: 0o600 });
  const herdr = await fixture.launchctl.manager.inspect({ kind: "launchd", label: `${HOST_INSTALL_SERVICE_PREFIX}herdr` });
  assert.ok(herdr.status === "present");
  const definition = herdr.definitions[0]!;
  const savedDefinition = await readFile(definition.path, "utf8");
  assert.ok(savedDefinition.includes("</array>"));
  await writeFile(definition.path, savedDefinition.replace("</array>", "<string>--unexpected</string></array>"));
  assert.equal((await checkSetupHost(request, context, signal)).state, "conflicting");
  await writeFile(definition.path, savedDefinition);
  assert.deepEqual(await checkSetupHost({ ...request, uplinkHostname: "different.example.test" }, context, signal), { state: "conflicting", reason: "tunnel.uplinkHostname requires --overwrite" });
  await writeFile(paths.configPath, "{"); assert.equal((await checkSetupHost(request, context, signal)).state, "unknown");
  await writeFile(paths.configPath, installedConfig);
  fixture.launchctl.control.printOverride = () => ({ exitCode: 1, stdout: "", stderr: "permission denied" });
  assert.equal((await checkSetupHost(request, context, signal)).state, "unknown");
  delete fixture.launchctl.control.printOverride;
  await rm(paths.configPath);
  assert.equal((await checkSetupHost(request, context, signal)).state, "conflicting");
  await mkdir(dirname(paths.configPath), { recursive: true }); await writeFile(paths.configPath, installedConfig, { mode: 0o600 });
  const tunnel = await readFile(paths.tunnelConfigPath, "utf8"); await writeFile(paths.tunnelConfigPath, `${tunnel}\nchanged`);
  assert.equal((await checkSetupHost(request, context, signal)).state, "conflicting");
});

await test("setup sets the install's Herdr consent from its own option, keeps its own agent selection, and names setup when consent is missing", options, async () => {
  // One agent is selected while both CLIs are installed; setup's own resolver hides the other, so the Herdr it plans is setup's.
  const selected: SetupAnswers = { ...answers, agents: ["codex"] };
  const context = { answers: selected, environment: { HOME: tmpdir() }, platform: "win32" as const, repositoryRoot: tmpdir() };
  for (const consent of [true, false]) {
    const requests: Parameters<typeof runInstall>[0][] = [];
    const lines: string[] = [];
    const steps = setupHostSteps({ hostInstallArguments: () => Promise.resolve(cloud), print: () => undefined, printJoin: () => undefined, withoutCloudflare: true,
      ...(consent ? { restartHerdr: true } : {}),
      runtime: (input) => createSetupHostRuntime({ ...input, docker: ABSENT_DOCKER }, line => lines.push(line), { install: async (request, installation) => {
        requests.push(request);
        const deselected = await installation.host!.resolveCli!("claude");
        assert.equal(deselected.found === false && deselected.deselected === true, true, "setup resolves only its selected agent");
        return consent ? { status: "written", configPath: "/fixture", role: "host", nodeId: "host",
          herdrResume: [{ status: "defaulted", paneId: "w1:p1", name: "worker", reason: "bypass-denied" }] }
          : { status: "refused", reason: "Herdr would restart (definition changed), which ends its panes. Rerun the same command with --restart-herdr.",
            reasonCode: { code: "herdr-change-needs-herdr-track", cause: "definition-changed" } };
      } }) });
    const install = steps.find((step) => step.id === "host-install")!;
    const action = install.action({ answers: selected, environment: context.environment, platform: context.platform, repositoryRoot: context.repositoryRoot }, {} as never, signal);
    if (consent) await action;
    else {
      await assert.rejects(action, (error: unknown) => error instanceof SetupInstallRefused && error.reasonCode.cause === "definition-changed"
        && error.message === "herdr-change-needs-herdr-track (definition-changed): Herdr would restart (definition changed), which ends its panes. Rerun cairn setup with --restart-herdr.");
    }
    assert.equal(requests[0]?.restartHerdr, consent ? true : undefined);
    assert.deepEqual(lines, consent ? ["herdr-resume-defaulted (w1:p1): worker: bypass-denied"] : []);
  }
});

await test("deferred host setup names the installer when Herdr restart consent is missing", options, async () => {
  const context = { answers, environment: { HOME: tmpdir() }, platform: "win32" as const, repositoryRoot: tmpdir(), docker: ABSENT_DOCKER, deferLauncher: true };
  const runtime = createSetupHostRuntime(context, () => undefined, { install: () => Promise.resolve({ status: "refused",
    reason: "Herdr would restart (definition changed), which ends its panes. Rerun the same command with --restart-herdr.",
    reasonCode: { code: "herdr-change-needs-herdr-track", cause: "definition-changed" } }) });
  const steps = setupHostSteps({ hostInstallArguments: () => Promise.resolve(cloud), print: () => undefined, printJoin: () => undefined,
    withoutCloudflare: true, runtime: () => runtime });
  await assert.rejects(steps.find(step => step.id === "host-install")!.action(context, {} as never, signal),
    /Rerun install\.ps1 with --restart-herdr\.$/u);
});

const signInRows: readonly { name: string; readings: Partial<Record<"claude" | "codex", "done-and-ours" | "absent" | "unknown">>; installs: boolean; mode?: "interactive"; refused?: true }[] = [
  { name: "a signed-in Claude gateway installs", readings: { claude: "done-and-ours" }, installs: true },
  { name: "a signed-in Codex gateway installs", readings: { codex: "done-and-ours" }, installs: true },
  { name: "both gateways signed in install", readings: { claude: "done-and-ours", codex: "done-and-ours" }, installs: true },
  { name: "one missing sign-in stops", readings: { claude: "done-and-ours", codex: "absent" }, installs: false },
  { name: "a failed sign-in probe stops", readings: { claude: "unknown" }, installs: false },
  { name: "a refused unattended install fails though the host reads installed", readings: { claude: "done-and-ours" }, installs: true, refused: true },
  { name: "interactive setup keeps the terminal sign-in without probing first", readings: { claude: "done-and-ours" }, installs: true, mode: "interactive" },
];
for (const row of signInRows) await test(`local gateway setup: ${row.name}`, options, async () => {
  const kinds = Object.keys(row.readings) as ("claude" | "codex")[];
  const selected = { ...answers, gatewayKinds: kinds, destination: { ...answers.destination, modelGatewayMachine: "host" },
    cloudflare: { ...answers.cloudflare!, relayHostname: "relay.example.test" } } satisfies SetupAnswers;
  const context = { answers: selected, environment: { HOME: tmpdir() }, platform: "darwin" as const, repositoryRoot: "/checkout" };
  const lines: string[] = [];
  const probed: string[] = [];
  const prompts: unknown[] = [];
  let installed = false;
  let acceptsLiveCodex: boolean | undefined;
  let asks: boolean | undefined;
  let strict: boolean | undefined;
  const steps = setupHostSteps({ hostInstallArguments: () => Promise.resolve(cloud), print: (line) => lines.push(line), printJoin: () => undefined,
    runtime: () => createSetupHostRuntime({ ...context, docker: ABSENT_DOCKER }, () => undefined, {
      hostCheck: () => Promise.resolve({ state: installed ? "done-and-ours" : "absent" }),
      gatewayCheck: (_context, _request, probeSignal, unattended) => (strict = unattended, checkLocalSetupGateway({ selection: { nodeId: "host", balancers: kinds },
        installedHost: { state: "done-and-ours" }, signal: probeSignal,
        record: { balancers: kinds, resources: [{ kind: "volume", name: "gateway-data", created: true }], publicCaPath: join(tmpdir(), "ca.pem") },
        inspect: (_record, balancer) => { probed.push(balancer); const state = row.readings[balancer as "claude" | "codex"]!;
          return Promise.resolve(state === "unknown" ? { state, reason: "Cannot check gateway accounts." } : { state }); } })),
      install: async (_request, installContext) => {
        installed = true;
        acceptsLiveCodex = installContext.modelGatewayRuntime?.acceptLiveCodexSignIn;
        asks = installContext.modelGatewayRuntime?.askForSignIn;
        // The interactive prompt reads this process's stdin, so only an answers run is asked.
        if (row.mode === undefined) prompts.push(await installContext.modelGatewayRuntime?.loginPrompt?.("Add a company Claude account? [y/N] "));
        if (row.refused) return { status: "refused", reason: "The gateway port is taken." };
        return { status: "written", configPath: "/fixture", role: "host", nodeId: "host" };
      },
    }) });
  const mode = row.mode ?? "answers";
  // The handoffs a terminal gives: the sign-in task runs and nothing is probed.
  if (mode === "interactive") {
    const handoffs = { unattended: false, human: () => Promise.resolve(), terminal: () => Promise.resolve(), secret: () => Promise.resolve(),
      terminalTask: async (instruction: string, operation: () => Promise<void>) => { lines.push(instruction); probed.push("terminal"); await operation(); } };
    await steps[0]!.action(context, handoffs, signal);
    assert.deepEqual(probed, ["terminal"]);
    assert.deepEqual([acceptsLiveCodex, asks], [undefined, true]);
    return;
  }
  const result = await runSetupSteps([steps[0]!], context, { mode, isTTY: true, print: (line) => lines.push(line) });
  assert.equal(installed, row.installs, JSON.stringify(result));
  if (row.refused) {
    assert.equal(result.exitCode, 1, JSON.stringify(result));
    assert.match(String(result.reason), /The gateway port is taken\./u);
  } else if (row.installs) {
    assert.equal(result.exitCode, 0, JSON.stringify(result));
    assert.deepEqual(prompts, ["no"]);
    assert.equal(acceptsLiveCodex, true);
    assert.equal(strict, true);
    assert.deepEqual(probed.toSorted(), kinds.toSorted());
  } else {
    assert.equal(result.exitCode, 3, JSON.stringify(result));
    assert.equal(result.reason, "Complete gateway sign-in in this terminal.");
    assert.ok(probed.length > 0, "the stop came from a probe reading");
  }
});
