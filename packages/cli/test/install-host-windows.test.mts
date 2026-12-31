import { realpathSync } from "node:fs";
import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import assert from "node:assert/strict";
import { access, appendFile, link, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import { PROTOCOL_VERSION_MIN, PROTOCOL_VERSION_MAX, parseClientMessage } from "@cairn/contract";
import { MODEL_GATEWAY_IMAGES } from "@cairn/contract/fleet";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { BACKUP_GITHUB_SSH_USER, BACKUP_GITHUB_SSH_HOST, configSchema } from "@cairn/contract/config";
import { buildHostInstallConfig, resolveHostInstallPaths } from "@cairn/contract/install-config";
import { checkHostReadiness } from "../src/host-install-readiness.ts";
import { requiredHostServices } from "../src/host-install-services.ts";
import { windowsHostConfig, windowsHostPathProblem } from "../src/windows-host-config.ts";
import { createWindowsConfigWriteOperations, createWindowsTaskServiceManager, startWindowsScriptProcess, sweepWindowsPublicationTemps, withSharedPowerShell, type ServiceSpec } from "@cairn/host-service";
import { quote, runInSharedPowerShell } from "@cairn/host-service/windows-powershell";
import { ConfigPublicationError, nodeConfigWriteOperations, writeConfigFileAtomically } from "@cairn/contract/config-writer";
import { privateTempDirectory } from "../../../test-support/private-directory.mts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";
import { fixtureInstallPlatform, prepareHostFixture, treeBytes } from "./host-install-fixture.mts";
import { runHostInstall } from "../src/install-host.ts";
import { planHostConfig } from "../src/host-install-config.ts";
import { installPhases } from "../src/install-progress.ts";
import { legacyTaskText } from "./support/windows-task-definitions.mts";
// The product reports a path's long spelling; a Windows runner's temp folder is an 8.3 short spelling.
const scratchBase = process.platform === "win32" ? realpathSync.native(tmpdir()) : tmpdir();

const hostRequest = { role: "host", nodeId: "host", overwrite: true, browserOrigin: "https://browser.example.test",
  uplinkHostname: "uplink.example.test", reviewResearchHost: "host" } as const;

for (const failure of ["confirmed-refused", "unconfirmed"] as const) {
  void test(`host reports a ${failure} model-gateway record write`, async context => {
    const root = await privateTempDirectory(join(scratchBase, "cairn-host-gateway-record-"));
    context.after(() => rm(root, { recursive: true, force: true }));
    let gatewayWriting = false;
    let priorRecord: string | undefined;
    const fixture = await prepareHostFixture({
      platform: fixtureInstallPlatform, repositoryRoot: join(root, "release"), runningNodeVersion: "v22.23.4",
      environment: { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") },
      host: { deferLauncher: true, modelRelayDigest: () => "a".repeat(64), tunnelStrays: () => Promise.resolve({ outcomes: [], reported: [] }) },
      docker: { ...ABSENT_DOCKER, run(args) {
        if (args[0] === "image") return Promise.resolve({ exitCode: 0, stdout: args.includes("{{json .RepoDigests}}")
          ? JSON.stringify([MODEL_GATEWAY_IMAGES.codex.repoDigest]) : '["/app/scripts/docker-entrypoint.sh"]|null|[]' });
        if (args[1] === "ls") return Promise.resolve({ exitCode: 0, stdout: "" });
        if (args[0] === "volume" && args[1] === "create") return Promise.resolve({ exitCode: 0, stdout: "codex-lb-data" });
        if (args[0] === "run") {
          gatewayWriting = true;
          return Promise.resolve({ exitCode: 0, stdout: "a".repeat(64) });
        }
        assert.fail(`Unexpected Docker operation ${args.join(" ")}`);
      } },
    });
    await writeFile(join(fixture.context.repositoryRoot, ".nvmrc"), "22.23.4\n");
    const paths = resolveHostInstallPaths(fixture.context.environment, hostRequest.nodeId);
    const operations = fixture.context.writeOperations ?? nodeConfigWriteOperations;
    const result = await runHostInstall({ ...hostRequest, modelGateway: true, modelGatewayMachine: "host", modelGatewayKinds: ["codex"],
      relayHostname: ["relay", "example", "test"].join(".") }, { ...fixture.context, writeOperations: {
      ...operations,
      async commitReplacing(source, path, baseline) {
        if (!gatewayWriting || path !== paths.recordPath) return operations.commitReplacing(source, path, baseline);
        priorRecord = await readFile(path, "utf8");
        if (failure === "unconfirmed") await operations.commitReplacing(source, path, baseline);
        throw new ConfigPublicationError(failure, "private fixture diagnostic");
      },
    } });
    assert.equal(result.status, "refused");
    assert.ok(priorRecord !== undefined, result.reason);
    assert.ok(result.reason.includes(paths.recordPath) && result.reason.includes(failure), result.reason);
    assert.match(result.reason, failure === "unconfirmed" ? /model gateway.*unconfirmed/iu : /model gateway.*incomplete/iu);
    assert.doesNotMatch(result.reason, /private fixture diagnostic/u);
    const saved = await readFile(paths.recordPath, "utf8");
    if (failure === "confirmed-refused") assert.equal(saved, priorRecord);
    else assert.match(saved, /"containerId": "a{64}"/u);
  });
}

async function nativeHostFixture(root: string, writeOperations = createWindowsConfigWriteOperations()) {
  const fixture = await prepareHostFixture({ docker: ABSENT_DOCKER, platform: "win32", repositoryRoot: join(root, "release"), runningNodeVersion: "v22.23.4",
    environment: { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") }, writeOperations });
  await writeFile(join(fixture.context.repositoryRoot, ".nvmrc"), "22.23.4\n");
  return { fixture, paths: resolveHostInstallPaths(fixture.context.environment, hostRequest.nodeId) };
}

function holdWithoutDeleteSharing(path: string) {
  const holder = startWindowsScriptProcess(`
$ErrorActionPreference = 'Stop'
$file = [IO.File]::Open(${quote(path)}, 'Open', 'Read', 'Read')
try { [Console]::WriteLine('held'); [void][Console]::ReadLine() }
finally { $file.Dispose() }
`);
  const closed = once(holder, "close");
  const lines = createInterface({ input: holder.stdout });
  const ready = Promise.race([once(lines, "line").then(([line]) => String(line)), closed.then(() => "holder exited")]);
  holder.stdin.on("error", () => undefined);
  return { ready, pid: holder.pid, release: async () => { lines.close(); holder.stdin.end(); await closed; } };
}

void test("a held config that is never released leaves the prior config, no backup, no marks, and names the holder", { skip: process.platform !== "win32" }, async context => {
  await withSharedPowerShell(async () => {
    const root = await privateTempDirectory(join(scratchBase, "cairn-host-held-"));
    context.after(() => rm(root, { recursive: true, force: true }));
    let now = 0;
    const operations = createWindowsConfigWriteOperations(undefined, { now: () => now, after: delay => { now += delay; return Promise.resolve(); } });
    const { fixture, paths } = await nativeHostFixture(root, operations);
    const initial = await runHostInstall(hostRequest, fixture.context, "configuration");
    assert.equal(initial.status, "written", initial.status === "refused" ? initial.reason : "");
    const priorConfig = await readFile(paths.configPath);
    const priorRecord = JSON.stringify({ ...JSON.parse(await readFile(paths.recordPath, "utf8")), pendingRestarts: [] });
    await writeConfigFileAtomically(paths.recordPath, priorRecord, { replaceExisting: true }, operations);
    const holder = holdWithoutDeleteSharing(paths.configPath);
    try {
      assert.equal(await holder.ready, "held");
      const outcome = await runHostInstall({ ...hostRequest, sidecarPort: 13931 }, fixture.context, "configuration");
      assert.equal(outcome.status, "refused");
      assert.ok(outcome.reason.includes(paths.configPath), outcome.reason);
      assert.match(outcome.reason, /(?:move|check baseline).*Win32 error (?:5|32)/u);
      assert.ok(outcome.reason.includes(`(PID ${holder.pid})`) || outcome.reason.includes("holder unknown"), outcome.reason);
      assert.deepEqual(await readFile(paths.configPath), priorConfig);
      const record = JSON.parse(await readFile(paths.recordPath, "utf8")) as { pendingRestarts: string[] };
      assert.deepEqual(record.pendingRestarts, [], "pending restarts were created before config verification");
      await assert.rejects(access(`${paths.configPath}.pre-upgrade`), { code: "ENOENT" });
    } finally { await holder.release(); }
  });
});

void test("a releasing Windows reader lets host config publication finish", { skip: process.platform !== "win32" }, async context => {
  await withSharedPowerShell(async () => {
    const root = await privateTempDirectory(join(scratchBase, "cairn-host-retry-"));
    context.after(() => rm(root, { recursive: true, force: true }));
    let release = () => Promise.resolve();
    let waits = 0;
    let now = 0;
    const operations = createWindowsConfigWriteOperations(undefined, { now: () => now, after: async delay => {
      now += delay;
      waits += 1;
      await release();
    } });
    const { fixture, paths } = await nativeHostFixture(root, operations);
    const initial = await runHostInstall(hostRequest, fixture.context, "configuration");
    assert.equal(initial.status, "written", initial.status === "refused" ? initial.reason : "");
    const holder = holdWithoutDeleteSharing(paths.configPath);
    release = holder.release;
    try {
      assert.equal(await holder.ready, "held");
      const result = await runHostInstall({ ...hostRequest, sidecarPort: 13931 }, fixture.context, "configuration");
      assert.equal(result.status, "written", result.status === "refused" ? result.reason : "");
      assert.equal(waits, 1);
      assert.equal(configSchema.parse(JSON.parse(await readFile(paths.configPath, "utf8"))).sidecar.port, 13931);
    } finally { await holder.release(); }
  });
});

for (const stop of ["absent Cairn", "publisher refused", "Cairn readback", "Cairn reply lost", "publisher reply lost", "tunnel refused", "record refused", "live pair changed"] as const) {
  void test(`Windows host stops publication at ${stop}`, { skip: process.platform !== "win32" }, async context => {
    await withSharedPowerShell(async () => {
      const root = await privateTempDirectory(join(scratchBase, "cairn-host-stop-"));
      context.after(() => rm(root, { recursive: true, force: true }));
      const operations = createWindowsConfigWriteOperations();
      const { fixture, paths } = await nativeHostFixture(root, operations);
      const first = stop === "absent Cairn";
      const publisher = stop.startsWith("publisher") || stop === "live pair changed";
      const refused = first || stop.endsWith("refused");
      const tunnel = stop === "tunnel refused";
      const destination = publicationDestination(paths, publisher, tunnel, stop === "record refused");
      const outcome = refused ? "confirmed-refused" : "unconfirmed";
      const tunnelCredentialsFile = join(root, "tunnel.json");
      if (tunnel) await operations.writeNewFile(tunnelCredentialsFile, "{}");
      const initialRequest = { ...hostRequest, ...(tunnel ? { tunnelId: randomUUID(), tunnelCredentialsFile } : {}) };
      const plan = { ...initialRequest, sidecarPort: 13931 };
      const backupPath = `${paths.configPath}.pre-upgrade`;
      if (!first) {
        const initial = await runHostInstall(initialRequest, fixture.context, "configuration");
        assert.equal(initial.status, "written", initial.status === "refused" ? initial.reason : "");
        await appendFile(paths.publisherConfigPath, "\n");
      }
      const prior = first ? undefined : await readFile(paths.configPath, "utf8");
      const previousPublisher = first ? undefined : await readFile(paths.publisherConfigPath, "utf8");
      const priorRecord = first ? undefined : await priorRecordForStop(paths.recordPath, stop, operations);
      const fail = () => new ConfigPublicationError(outcome, `${outcome}: ${stop === "Cairn readback" ? "readback" : "move"} at ${destination}, Win32 error 32, holder unknown`);
      const stopContext = { ...fixture.context, writeOperations: {
        ...operations,
        async commitWithoutReplacing(source, path, baseline) {
          if (first && path === destination) throw fail();
          await operations.commitWithoutReplacing(source, path, baseline);
        },
        async commitReplacing(source, path, baseline) {
          if (refused && path === destination) throw fail();
          await operations.commitReplacing(source, path, baseline);
          if (path !== destination) return;
          if (stop === "live pair changed") {
            const bytes = await readFile(paths.configPath, "utf8");
            await writeConfigFileAtomically(paths.configPath, bytes, { replaceExisting: true }, operations);
            return;
          }
          throw fail();
        },
      } } satisfies typeof fixture.context;
      const result = await runHostInstall(plan, stopContext, "configuration");
      assert.equal(result.status, "refused");
      if (stop !== "live pair changed") {
        assert.ok(result.reason.includes(destination), result.reason);
        assert.match(result.reason, /(?:move|readback).*Win32 error 32, holder unknown/u);
      }
      if (destination !== paths.recordPath && destination !== paths.tunnelConfigPath) assertReportedConfigPair(result.reason, paths, first);
      if (first) {
        for (const path of [paths.configPath, paths.publisherConfigPath, paths.recordPath, backupPath]) await assert.rejects(access(path), { code: "ENOENT" });
        return;
      }
      assert.equal(await readFile(paths.recordPath, "utf8"), priorRecord);
      assert.equal(await readFile(backupPath, "utf8"), prior);
      if (stop !== "publisher refused") return;
      assert.ok(result.reason.includes(paths.publisherConfigPath + " has prior bytes"), result.reason);
      assert.equal(await readFile(paths.publisherConfigPath, "utf8"), previousPublisher);
      const staged = `${paths.publisherConfigPath}.2147483647.${randomUUID()}.tmp`;
      await operations.writeNewFile(staged, "abandoned");
      const identity = (await stat(paths.configPath, { bigint: true })).ino;
      const refusedAgain = await runHostInstall(plan, stopContext, "configuration");
      assert.equal(refusedAgain.status, "refused");
      assertReportedConfigPair(refusedAgain.reason, paths, false);
      assert.ok(refusedAgain.reason.includes(paths.publisherConfigPath + " has prior bytes"), refusedAgain.reason);
      const rerun = await runHostInstall(plan, fixture.context, "configuration");
      assert.equal(rerun.status, "written", rerun.status === "refused" ? rerun.reason : "");
      assert.equal((await stat(paths.configPath, { bigint: true })).ino, identity);
      await assert.rejects(access(staged), { code: "ENOENT" });
      const rebuilt = JSON.parse(await readFile(paths.recordPath, "utf8")) as { pendingRestarts: string[] };
      assert.ok(rebuilt.pendingRestarts.includes("cairn.sidecar"));
    });
  });
}

async function priorRecordForStop(path: string, stop: string, operations: ReturnType<typeof createWindowsConfigWriteOperations>): Promise<string> {
  const text = await readFile(path, "utf8");
  const record = JSON.parse(text) as { pendingRestarts: string[] };
  assert.ok(record.pendingRestarts.length > 0);
  if (stop !== "publisher refused") return text;
  const cleared = JSON.stringify({ ...record, pendingRestarts: [] });
  await writeConfigFileAtomically(path, cleared, { replaceExisting: true }, operations);
  return cleared;
}

function assertReportedConfigPair(reason: string, paths: ReturnType<typeof resolveHostInstallPaths>, first: boolean) {
  assert.ok(reason.includes(paths.configPath) && reason.includes(paths.publisherConfigPath), reason);
  assert.ok(reason.includes(first ? "is absent" : "matches planned bytes"), reason);
}

function publicationDestination(paths: ReturnType<typeof resolveHostInstallPaths>, publisher: boolean, tunnel: boolean, record: boolean) {
  if (publisher) return paths.publisherConfigPath;
  if (tunnel) return paths.tunnelConfigPath;
  return record ? paths.recordPath : paths.configPath;
}

void test("Windows rerun repairs a safe loose ACL and keeps legacy and unverifiable stages", { skip: process.platform !== "win32" }, async context => {
  await withSharedPowerShell(async () => {
    const root = await privateTempDirectory(join(scratchBase, "cairn-host-repair-"));
    context.after(() => rm(root, { recursive: true, force: true }));
    const operations = createWindowsConfigWriteOperations();
    const { fixture, paths } = await nativeHostFixture(root, operations);
    const initial = await runHostInstall(hostRequest, fixture.context, "configuration");
    assert.equal(initial.status, "written", initial.status === "refused" ? initial.reason : "");
    const priorConfig = await readFile(paths.configPath, "utf8");
    const priorPublisher = await readFile(paths.publisherConfigPath, "utf8");
    const legacy = `${paths.configPath}.${randomUUID()}.rollback`;
    const unverifiable = `${paths.configPath}.2147483647.${randomUUID()}.tmp`;
    await link(paths.configPath, legacy);
    await writeFile(unverifiable, "unprotected stage");
    const publisherAcl = await runInSharedPowerShell("loosen-publisher-acl", `
$ErrorActionPreference = 'Stop'
$path = ${quote(paths.publisherConfigPath)}
$acl = [IO.File]::GetAccessControl($path)
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new('S-1-5-18'), 'Read', 'Allow'))
[IO.File]::SetAccessControl($path, $acl)
`);
    assert.ok(publisherAcl !== undefined && !("failure" in publisherAcl) && publisherAcl.exitCode === 0);
    assert.deepEqual(await operations.inspectPublishedFile!(paths.publisherConfigPath), { strict: false, links: 1 });
    const oldIdentity = (await stat(paths.publisherConfigPath, { bigint: true })).ino;
    const result = await runHostInstall(hostRequest, fixture.context, "configuration");
    assert.equal(result.status, "written", result.status === "refused" ? result.reason : "");
    assert.equal(await readFile(paths.configPath, "utf8"), priorConfig);
    assert.equal((await stat(paths.configPath)).nlink, 1);
    assert.equal(await readFile(legacy, "utf8"), priorConfig);
    assert.equal(await readFile(unverifiable, "utf8"), "unprotected stage");
    for (const path of [legacy, unverifiable]) assert.ok(fixture.warnings.some(warning => warning.includes(path)));
    assert.equal(await readFile(paths.publisherConfigPath, "utf8"), priorPublisher);
    assert.notEqual((await stat(paths.publisherConfigPath, { bigint: true })).ino, oldIdentity);
    const live = await operations.readSnapshot!(paths.publisherConfigPath, bytes => bytes.toString("utf8"));
    assert.ok(live.baseline !== null);
    assert.deepEqual(await operations.inspectPublishedFile!(paths.publisherConfigPath, live.baseline), { strict: true, links: 1 });
  });
});

void test("Windows staging sweep warns on a blocked stage and skips an absent parent", { skip: process.platform !== "win32" }, async context => {
  await withSharedPowerShell(async () => {
    const root = await privateTempDirectory(join(scratchBase, "cairn-host-sweep-"));
    context.after(() => rm(root, { recursive: true, force: true }));
    const target = join(root, "config.json");
    const stage = `${target}.2147483647.${randomUUID()}.tmp`;
    await createWindowsConfigWriteOperations().writeNewFile(stage, "blocked");
    const holder = holdWithoutDeleteSharing(stage);
    const warnings: string[] = [];
    let now = 0;
    try {
      assert.equal(await holder.ready, "held");
      await sweepWindowsPublicationTemps([join(root, "absent", "target.json"), target], warning => warnings.push(warning), {
        now: () => now, after: delay => { now += delay; return Promise.resolve(); },
      });
      assert.ok(now > 0);
      assert.equal(await readFile(stage, "utf8"), "blocked");
      assert.equal(warnings.length, 1);
      assert.ok(warnings[0]!.includes(stage));
    } finally { await holder.release(); }
  });
});

void test("Windows default host config carries both named pipes and the Task Scheduler connector", () => {
  const environment = { HOME: process.cwd() };
  const windowsHome = ["C:", "\\Users\\Windows User"].join("");
  const original = buildHostInstallConfig({ nodeId: "host", browserOrigin: ["https", ":", "//browser.example.test"].join(""), uplinkHostname: ["uplink", ".example.test"].join(""), tunnelName: "cairn", reviewResearchHostNodeId: "host", environment, repositoryRoot: process.cwd(), nodeProgram: process.execPath, connectorLabel: "cairn.connector" });
  const config = windowsHostConfig(original, `${windowsHome}\\.config\\herdr`, "cairn.connector");
  assert.equal(configSchema.safeParse(config).success, true);
  const pipePrefix = ["//", ".", "/pipe/"].join("");
  assert.equal(decodeURIComponent(new URL(config.daemon.stateFeedUrl).pathname), `${pipePrefix}${windowsHome.replaceAll("\\", "/")}/.config/herdr/herdr.sock`);
  assert.equal(decodeURIComponent(new URL(config.connector!.daemon.clientSocketUrl).pathname), `${pipePrefix}${windowsHome.replaceAll("\\", "/")}/.config/herdr/herdr-client.sock`);
  assert.deepEqual(config.connector!.supervisor, { kind: "windows-task", taskName: "cairn.connector" });
  assert.equal(config.daemon.session, undefined);
  assert.notEqual(original.daemon.stateFeedUrl, config.daemon.stateFeedUrl);
  for (const path of [undefined, "", "relative", "/posix/home", "C:relative"]) assert.ok(windowsHostPathProblem(path, "HOME"));
  for (const path of [windowsHome, windowsHome.replaceAll("\\", "/")]) assert.equal(windowsHostPathProblem(path, "HOME"), undefined);
  for (const path of [["\\\\server", "\\share\\home"].join(""), ["\\\\server", "\\share"].join("")]) {
    assert.match(windowsHostPathProblem(path, "HOME")!, /Windows scheduled tasks need a local drive path/u);
  }
});

void test("Windows elevated administrator host install refuses before private writes or the lock database", async () => {
  const root = await mkdtemp(join(scratchBase, "cairn-windows-elevated-"));
  try {
    let tokenProbes = 0;
    const fixture = await prepareHostFixture({ docker: ABSENT_DOCKER, platform: "win32", repositoryRoot: join(root, "release"), runningNodeVersion: "v22.23.4", environment: { HOME: root }, host: {
      windowsTokenRunner: () => { tokenProbes += 1; return Promise.resolve({ exitCode: 0, stdout: "True\r\n", stderr: "" }); },
      privatePublication: () => { assert.fail("elevated token must refuse before private directory writes"); return Promise.resolve(); },
    } });
    const before = await treeBytes(root);
    const outcome = await runHostInstall({ role: "host", nodeId: "host", overwrite: false }, fixture.context);
    assert.equal(outcome.status, "refused");
    if (outcome.status === "refused") assert.match(outcome.reason, /elevated administrator installer cannot verify Limited task pipe access/u);
    assert.equal(tokenProbes, 1);
    assert.deepEqual(await treeBytes(root), before);
    await assert.rejects(access(resolveHostInstallPaths(fixture.context.environment, "host").lockPath), { code: "ENOENT" });
  } finally { await rm(root, { recursive: true, force: true }); }
});

void test("host configuration refuses an invalid live release before writing", async (context) => {
  const root = await mkdtemp(join(scratchBase, "cairn-host-release-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const timing: string[] = [];
  const fixture = await prepareHostFixture({ docker: ABSENT_DOCKER, platform: fixtureInstallPlatform, repositoryRoot: join(root, "release"),
    phases: installPhases("setup host-config:", timing.push.bind(timing)),
    runningNodeVersion: "v22.23.4", environment: { HOME: root, XDG_STATE_HOME: join(root, "state"), XDG_CONFIG_HOME: join(root, "config") } });
  await writeFile(join(fixture.context.repositoryRoot, "packages", "sidecar", "package.json"), "{");
  const host = { ...fixture.context.host };
  delete host.releaseDigest;
  const before = await treeBytes(root);
  const result = await runHostInstall({ role: "host", nodeId: "host", overwrite: false }, { ...fixture.context, host }, "configuration");
  assert.equal(result.status, "refused");
  assert.match(result.reason, /sidecar runtime release closure unreadable or invalid/u);
  assert.ok(timing.some(line => line.includes("setup host-config: release files path=built-targets-and-service-closures result=invalid")));
  assert.deepEqual(await treeBytes(root), before);
});

void test("Windows readiness requires enabled running tasks and the real sidecar HTTP and subscribed feed", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  const root = await mkdtemp(join(scratchBase, "cairn-windows-ready-"));
  const server = createServer((request, response) => response.end(request.url === "/" ? "<html>ready</html>" : '{"accessVerification":"local"}'));
  const sockets = new WebSocketServer({ server });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening", { signal: context.signal });
    const address = server.address();
    assert.ok(address !== null && typeof address !== "string");
    const raw = buildHostInstallConfig({ nodeId: "smoke-host", browserOrigin: "https://browser.example.test", uplinkHostname: "uplink.example.test", tunnelName: "cairn", reviewResearchHostNodeId: "host", environment: { HOME: root }, repositoryRoot: root, nodeProgram: process.execPath, connectorLabel: "cairn.connector" });
    const config = configSchema.parse({ ...raw, sidecar: { ...raw.sidecar, port: address.port, webBuildDirectory: root, authToken: "cai2224-readiness-token" } });
    await writeFile(join(root, "index.html"), "<html>ready</html>");
    const frames = JSON.parse(await readFile(new URL("fixtures/host-feed/available.json", import.meta.url), "utf8")) as unknown[];
    let subscribed = false;
    sockets.on("connection", (socket) => socket.on("message", (bytes) => {
      const text = Array.isArray(bytes) ? Buffer.concat(bytes).toString("utf8") : bytes instanceof ArrayBuffer ? Buffer.from(bytes).toString("utf8") : bytes.toString("utf8");
      const message = parseClientMessage(JSON.parse(text));
      if (message.type === "hello") socket.send(JSON.stringify({ type: "hello.ack", requestId: message.requestId, protocolVersion: PROTOCOL_VERSION_MAX, protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX }, ownerId: randomUUID(), capabilities: [] }));
      if (message.type === "agent.feed.subscribe") { subscribed = true; socket.send(JSON.stringify(frames[0])); }
    }));
    const service: ServiceSpec = { target: { kind: "windows-task", taskName: "cairn.connector" }, program: "C:\\node\\node.exe", arguments: [], workingDirectory: "C:\\release", environment: {}, agentCommands: [], run: { kind: "always" } };
    const inspected = Promise.withResolvers<void>();
    let running = false;
    const manager = createWindowsTaskServiceManager({ platform: "win32", launcherDirectory: "C:\\scratch\\launchers", runTool: () => {
      inspected.resolve();
      return Promise.resolve({ exitCode: 0, stdout: `cairn-task-result:${JSON.stringify({ status: "present", definition: legacyTaskText("C:\\scratch\\launchers\\cairn.connector.ps1"), launcher: "launcher", enabled: true, running, jobActive: running ? 1 : 0 })}\r\n`, stderr: "" });
    } });
    const result = checkHostReadiness({ config, manager, agentKinds: ["claude", "codex"], services: [service], logDirectory: root, print: () => {}, waitForRetry: () => { running = true; return Promise.resolve(); } });
    await inspected.promise;
    assert.equal(running, false);
    assert.deepEqual(await result, { ready: true });
    assert.equal(subscribed, true);
  } finally {
    for (const socket of sockets.clients) socket.terminate();
    await new Promise<void>((settle) => sockets.close(() => settle()));
    if (server.listening) await new Promise<void>((settle, reject) => server.close((error) => error === undefined ? settle() : reject(error)));
    await rm(root, { recursive: true, force: true });
  }
});

void test("Windows host service specs reuse the plane, default herdr and connector without a first-run backup", async () => {
  const root = await mkdtemp(join(scratchBase, "cairn-host-windows-"));
  try {
    const environment = { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
    const input = buildHostInstallConfig({ nodeId: "host", browserOrigin: ["https", ":", "//browser.example.test"].join(""), uplinkHostname: ["uplink", ".example.test"].join(""), tunnelName: "cairn", reviewResearchHostNodeId: "host", environment, repositoryRoot: ["C:", "\\release"].join(""), nodeProgram: ["C:", "\\node\\node.exe"].join(""), connectorLabel: "cairn.connector" });
    const config = configSchema.parse(input);
    const configText = JSON.stringify(input);
    const problems: string[] = [];
    await writeFile(join(root, "codex.exe"), "fake native executable");
    const resolveCli = (command: string) => Promise.resolve({ found: true as const, command, directory: root });
    const context = { docker: ABSENT_DOCKER, resolveCli, environment, platform: "win32" as const, repositoryRoot: "C:\\release", runningNodeVersion: "v22.23.4", nodeProgram: "C:\\node\\node.exe", servicePrefix: "cairn.", releaseDigest: () => "a".repeat(64), connectorDigest: () => "b".repeat(64) };
    const services = await requiredHostServices(config, configText, undefined, resolveHostInstallPaths(environment, "host"), context, "C:\\tools\\herdr.exe", problems, { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null });
    assert.deepEqual(problems, []);
    assert.deepEqual(services.map((entry) => entry.spec.target), ["sidecar", "herdr", "connector"].map((name) => ({ kind: "windows-task", taskName: `cairn.${name}` })));
    assert.equal(services[0]!.spec.arguments[0], "C:\\release\\packages\\sidecar\\dist\\bin.js");
    assert.deepEqual([services[1]!.spec.program, ...services[1]!.spec.arguments, services[1]!.spec.pathLead], ["C:\\tools\\herdr.exe", "server", "C:\\node"]);
    assert.equal(services[2]!.spec.arguments[0], "C:\\release\\packages\\connector\\dist\\bin.js");
    assert.ok(services.every((entry) => entry.spec.run.kind === "always"));
    const request = { role: "host" as const, nodeId: "host", overwrite: true, browserOrigin: "https://browser.example.test", uplinkHostname: "uplink.example.test", reviewResearchHost: "host", corpusRepository: `${BACKUP_GITHUB_SSH_USER}@${BACKUP_GITHUB_SSH_HOST}:tester/corpus.git` };
    const paths = resolveHostInstallPaths(environment, "host");
    const planned = await planHostConfig(request, { ...context, servicePrefix: "CAIRN." }, paths, problems);
    assert.ok(planned !== undefined);
    assert.deepEqual(planned.config.connector!.supervisor, { kind: "windows-task", taskName: "cairn.connector" });
    await mkdir(dirname(paths.configPath), { recursive: true });
    const inherited = buildHostInstallConfig({ nodeId: "host", browserOrigin: request.browserOrigin, uplinkHostname: request.uplinkHostname, tunnelName: "cairn", reviewResearchHostNodeId: "host", environment, repositoryRoot: context.repositoryRoot, nodeProgram: context.nodeProgram, connectorLabel: "cairn.connector", session: "secondary" });
    assert.equal(configSchema.safeParse(inherited).success, true);
    await writeFile(paths.configPath, JSON.stringify(inherited));
    const before = await treeBytes(root);
    assert.equal(await planHostConfig(request, context, paths, problems), undefined);
    assert.match(problems.at(-1)!, /remove daemon.session/u);
    assert.deepEqual(await treeBytes(root), before);
    const tunneled = await requiredHostServices(config, configText, { text: "tunnel bytes", program: "C:\\tools\\cloudflared.exe" }, resolveHostInstallPaths(environment, "host"), context, "C:\\tools\\herdr.exe", problems, { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null });
    assert.deepEqual(tunneled.at(-1)!.spec.target, { kind: "windows-task", taskName: "cairn.tunnel" });
    assert.equal(tunneled.at(-1)!.spec.program, "C:\\tools\\cloudflared.exe");
  } finally { await rm(root, { recursive: true, force: true }); }
});
