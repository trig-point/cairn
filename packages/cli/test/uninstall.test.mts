import { NO_LAUNCHD_JOBS } from "./support/fake-launchd.mts";
import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import { registerDarwinFixtureDirectory } from "../../../test-support/darwin-file-fixtures.mts";
import assert from "node:assert/strict";
import { chmod, link, lstat, mkdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { fileSymlinkSkip, linkDirectory } from "../../../test-support/symlink.mts";
import { dirname, join, win32 } from "node:path";
import { type ConnectorRevokeSelfReplyFrame } from "@cairn/contract/fleet";
import { resolveHostInstallPaths, resolveMemberInstallPaths, resolveSnapshotProducerPaths } from "@cairn/contract/install-config";
import { runInstall, runMemberInstall, runUninstallCommand } from "./support/isolated-install-commands.mts";
import { fixtureLaunchctl, deadSocket, SOCKET_FIXTURE_PARENT } from "./host-install-fixture.mts";
import { memberFixture, memberRequest, memberUninstallContext, replyPeer, signedReply, type SteppedAdmissionClock } from "./member-install-fixture.mts";
import { serviceName, type ServiceDefinition, type ServiceManager } from "@cairn/host-service";
import { type UninstallContext } from "../src/uninstall-plan.ts";
import { legacyActionLines } from "./support/windows-task-definitions.mts";
import { recordLauncherFiles } from "./support/windows-member-fixture.mts";
import { finishTests, test } from "./support/shared-test-powershell.mts";
import { request, sandbox, uninstallContext, uninstall, put, taskReading, herdrSockets, fakeGithub, plantCreated, ed25519PublicKey, type Fixture } from "./support/uninstall-fixture.mts";

void test("uninstall removes the failed host upgrade snapshot and keeps a user backup", async () => sandbox(async (fixture) => {
  const { context, paths } = fixture;
  const config = await readFile(paths.configPath, "utf8");
  const { sidecar } = JSON.parse(config) as { sidecar: { port: number } };
  const backup = `${paths.configPath}.pre-upgrade`;
  const cutover = `${paths.configPath}.local-cutover`;
  const staged = `${cutover}.${process.pid}.${randomUUID()}.tmp`;
  const userBackup = `${paths.configPath}.personal-backup`;
  const outcome = await runInstall({ ...request, overwrite: true, sidecarPort: sidecar.port + 1 }, {
    ...context, host: { ...context.host, readiness: () => Promise.resolve({ ready: false, reason: "fixture not ready" }) },
  });
  assert.equal(outcome.status, "refused");
  assert.ok(await readFile(backup, "utf8") === config, "Failed readiness keeps the previous config");
  await writeFile(userBackup, "user backup");
  for (const path of [cutover, staged]) await writeFile(path, config, { mode: 0o600 });
  assert.equal(await runUninstallCommand(["--yes"], uninstallContext(fixture)), 0, fixture.output.join("\n"));
  for (const path of [backup, cutover, staged]) await assert.rejects(readFile(path), { code: "ENOENT" });
  assert.equal(await readFile(userBackup, "utf8"), "user backup");
}));

void test("T1-T3: host uninstall removes recorded services and fixed material and identifies the GitHub key", async () => sandbox(async (fixture) => {
  const { paths } = fixture;
  const snapshot = join(paths.corpusHome, "snapshots", "a".repeat(40), "document.md");
  const lease = join(paths.corpusHome, "leases", "a".repeat(40), "123-reader");
  await put(snapshot, "snapshot bytes\n");
  await chmod(dirname(snapshot), 0o500);
  await put(lease, "");
  await put(join(paths.corpusHome, "fetch-status.json"), "{}\n");
  await linkDirectory(dirname(snapshot), join(paths.corpusHome, "current"));
  await put(paths.tunnelConfigPath, "tunnel: scratch\n");
  const publicKey = (await readFile(`${paths.keyPath}.pub`, "utf8")).trim();
  assert.equal(await uninstall(fixture), 0, fixture.output.join("\n"));
  assert.deepEqual([...fixture.launchctl.loaded], []);
  for (const label of ["cairn.sidecar", "cairn.connector", "cairn.herdr"]) assert.equal((await fixture.launchctl.manager.inspect({ kind: "launchd", label })).status, "absent");
  for (const path of [paths.configPath, paths.publisherConfigPath, paths.tunnelConfigPath, paths.credentialPath, paths.keyPath, `${paths.keyPath}.pub`, paths.recordPath, snapshot, lease, join(paths.corpusHome, "current"), join(paths.corpusHome, "fetch-status.json")]) await assert.rejects(readFile(path), { code: "ENOENT" });
  const output = fixture.output.join("\n");
  assert.ok(output.includes(publicKey));
  assert.match(output, /cairn-uninstall-host-corpus.*tester\/corpus.*settings\/keys/u);
  assert.match(output, /Cairn uninstall completed\./u);
  assert.ok(!fixture.output.includes("Local uninstall completed."));
}));

const MEMBER_KEY_CASES = { none: "with no setup answers, its recorded deploy key is deleted from the record's repository (CAI-3202)",
  clone: "with its snapshot clone kept, its key stays here and on GitHub (CAI-3202)" } as const;

for (const [variant, title] of Object.entries(MEMBER_KEY_CASES)) void test(`T1-T3 member: installed connector/herdr and machine material are removed; ${title}`, async () => {
  const fixture = await memberFixture(undefined, SOCKET_FIXTURE_PARENT);
  await registerDarwinFixtureDirectory(fixture.root);
  try {
    const root = await realpath(fixture.root);
    const environment = fixture.context.environment;
    const agents = join(root, "agents");
    const launchctl = fixtureLaunchctl(agents);
    const scheduler = fixture.windows?.scheduler;
    const qualify = (definitions: readonly ServiceDefinition[]) => {
      const launcher = definitions.find((definition) => definition.path.startsWith("launchers\\"));
      if (launcher === undefined) return definitions;
      const path = join(fixture.paths.cairnState, "launchers", win32.basename(launcher.path));
      return definitions.map((definition) => definition === launcher ? { ...definition, path }
        : { ...definition, text: [...definition.text.split("\n").filter((line) => !line.startsWith("Task/Actions/")), ...legacyActionLines(path)].join("\n") });
    };
    const manager: ServiceManager = scheduler === undefined ? launchctl.manager : {
      ...scheduler.manager,
      render: async (spec) => {
        const rendered = await scheduler.manager.render(spec);
        return rendered.status === "rendered" ? { ...rendered, definitions: qualify(rendered.definitions) } : rendered;
      },
      register: async (spec) => {
        const registered = await scheduler.manager.register(spec);
        const definitions = scheduler.tasks.get(serviceName(spec.target));
        if (definitions !== undefined) {
          const qualified = qualify(definitions);
          scheduler.tasks.set(serviceName(spec.target), qualified);
          for (const definition of qualified) if (!definition.path.startsWith("windows-task:")) await put(definition.path, definition.text);
        }
        return registered;
      },
    };
    const context = { ...fixture.context, environment, member: { ...fixture.context.member, manager } };
    fixture.control.admission = { kind: "admitted", nodeId: memberRequest.nodeId! };
    const installed = await runMemberInstall(memberRequest, context);
    assert.equal(installed.status, "written", installed.status === "refused" ? installed.reason : "");
    const paths = resolveMemberInstallPaths(environment, memberRequest.nodeId!);
    await put(paths.keyPath, "runtime-test-private-half\n");
    await put(`${paths.keyPath}.pub`, `${ed25519PublicKey(5, `cairn-${memberRequest.nodeId!}-corpus`)}\n`);
    const memberKey = (await readFile(`${paths.keyPath}.pub`, "utf8")).trim();
    const answers = join(dirname(paths.configPath), "setup-answers.json");
    if (variant === "clone") await put(answers, JSON.stringify({ role: "member", destination: { corpusRepository: request.corpusRepository } }));
    const host = resolveHostInstallPaths(environment, "");
    const producer = resolveSnapshotProducerPaths(host, process.platform);
    if (variant === "clone") {
      // As member install's snapshot producer does: its key pair is a hard link of the member's.
      await put(join(host.corpusHome, "repo", ".git", "HEAD"), "ref: refs/heads/main\n");
      await mkdir(dirname(producer.key), { recursive: true });
      for (const [from, to] of [[paths.keyPath, producer.key], [`${paths.keyPath}.pub`, producer.publicKey]] as const) await link(from, to);
    }
    const listed = { id: 5, title: `cairn-${memberRequest.nodeId!}-snapshot`, key: memberKey, read_only: true };
    await plantCreated(paths.cairnState, [listed], memberRequest.nodeId, "member");
    const github = fakeGithub([listed]);
    const sockets = fixture.windows === undefined ? await herdrSockets(paths.configPath) : [];
    for (const socket of sockets) await deadSocket(socket);
    fixture.output.length = 0;
    const runUninstall = () => runUninstallCommand(["--yes"], { environment, platform: fixture.context.platform, manager, agentsDirectory: agents, docker: ABSENT_DOCKER, discoverLaunchdLabels: NO_LAUNCHD_JOBS,
      ...(fixture.windows === undefined ? {} : { discoverWindowsTasks: (namePrefix: string) => {
        const tasks = [...fixture.windows!.scheduler.tasks.keys()].filter((name) => name.toLowerCase().startsWith(namePrefix.toLowerCase()));
        return Promise.resolve(tasks.length === 0 ? { outcome: "no-matching-tasks" as const, namePrefix, message: "no matching tasks" }
          : { outcome: "passed" as const, namePrefix, tasks: tasks.map(taskReading) });
      } }),
      print: (line) => fixture.output.push(line), github: github.client });
    assert.equal(await runUninstall(), 1, fixture.output.join("\n"));
    assert.deepEqual([...(fixture.windows?.scheduler.loaded ?? launchctl.loaded)], [], fixture.output.join("\n"));
    const keyFiles = [paths.keyPath, `${paths.keyPath}.pub`];
    for (const path of [paths.configPath, paths.credentialPath, ...variant === "clone" ? [] : keyFiles, paths.recordPath]) await assert.rejects(readFile(path), { code: "ENOENT" });
    for (const socket of sockets) await assert.rejects(lstat(socket), { code: "ENOENT" });
    if (variant === "clone") {
      for (const path of [...keyFiles, producer.key]) assert.ok((await lstat(path)).isFile(), path);
      assert.deepEqual([github.calls, github.keys], [[], [listed]], fixture.output.join("\n"));
      assert.ok(fixture.output.some((line) => line.includes(listed.title) && line.includes(memberKey)
        && line.includes("tester/corpus/settings/keys") && line.includes("kept checkout")), fixture.output.join("\n"));
      // With the install record gone, the rerun still finds the member key by its link to the kept snapshot key.
      fixture.output.length = 0;
      assert.equal(await runUninstall(), 0, fixture.output.join("\n"));
      for (const path of keyFiles) assert.ok((await lstat(path)).isFile(), path);
    } else {
      assert.ok(fixture.output.includes(`Deleted GitHub deploy key cairn-${memberRequest.nodeId!}-snapshot (id 5) from tester/corpus.`), fixture.output.join("\n"));
      assert.deepEqual(github.keys, []);
    }
  } finally { await fixture.close(); }
});

type RevokeResult = ConnectorRevokeSelfReplyFrame["result"];

const busyRevoke = { kind: "refused", reason: "lock-busy" } satisfies RevokeResult;

const committedRevoke = { kind: "committed", generation: 2 } satisfies RevokeResult;

const FIRST_REVOKE_ELAPSED = 3_000;

async function uninstallWithRevokeReplies(first: RevokeResult, retries: readonly [RevokeResult, ...RevokeResult[]], retryElapsed = 0,
  configure?: (clock: SteppedAdmissionClock) => Partial<UninstallContext>) {
  const fixture = await memberFixture();
  try {
    await registerDarwinFixtureDirectory(fixture.root);
    fixture.control.admission = { kind: "admitted", nodeId: memberRequest.nodeId!, modelGateway: { mode: "own-logins" } };
    const installed = await runMemberInstall(memberRequest, fixture.context);
    assert.equal(installed.status, "written", installed.status === "refused" ? installed.reason : "");
    if (fixture.windows !== undefined) await recordLauncherFiles(fixture.paths, fixture.windows.scheduler);
    let calls = 0;
    const peer = await replyPeer(fixture, (socket, requestId, secret) => {
      calls++;
      fixture.clock.step(calls === 1 ? FIRST_REVOKE_ELAPSED : retryElapsed);
      const result = calls === 1 ? first : retries[Math.min(calls - 2, retries.length - 1)]!;
      socket.end(`${JSON.stringify(signedReply(requestId, result, secret))}\n`);
    });
    try {
      fixture.output.length = 0;
      const progress: string[] = [];
      const exit = await runUninstallCommand(["--yes"], { ...memberUninstallContext(fixture), clock: fixture.clock,
        progress: { isTerminal: false, write: text => progress.push(text) }, ...configure?.(fixture.clock) });
      await assert.rejects(readFile(fixture.paths.configPath), { code: "ENOENT" });
      return { calls, exit, progress: progress.join(""), output: fixture.output, elapsed: fixture.clock.now() };
    } finally { await new Promise<void>((resolve) => peer.close(() => resolve())); }
  } finally { await fixture.close(); }
}

void test("member uninstall retries a busy host revoke and succeeds", async () => {
  const result = await uninstallWithRevokeReplies(busyRevoke, [committedRevoke]);
  assert.equal(result.exit, 0, result.output.join("\n"));
  assert.equal(result.calls, 2);
  assert.ok(result.output.includes("Registry revoked: member-node"));
  assert.match(result.progress, /Revoking member \(3s\)/u);
  assert.match(result.progress, /Waiting for host lock \(1s\)/u);
});

void test("member uninstall retries a duplicate after an unconfirmed revoke", async () => {
  const result = await uninstallWithRevokeReplies(busyRevoke, [
    { kind: "unconfirmed" }, busyRevoke, { kind: "refused", reason: "duplicate-request" }, committedRevoke,
  ]);
  assert.equal(result.exit, 0, result.output.join("\n"));
  assert.equal(result.calls, 5);
  assert.ok(result.output.includes("Registry revoked: member-node"));
});

void test("member uninstall reports unconfirmed when unconfirmed retries exhaust the budget", async () => {
  const result = await uninstallWithRevokeReplies(busyRevoke, [{ kind: "unconfirmed" }], 28_950);
  assert.equal(result.elapsed - FIRST_REVOKE_ELAPSED, 240_000);
  assert.equal(result.calls, 9);
  assert.equal(result.exit, 1);
  assert.ok(result.output.includes("Registry unconfirmed: member-node"));
  assert.match(result.progress, /Waiting for host lock \(240s\)/u);
});

void test("member uninstall keeps a committed retry when interrupted", async (context) => {
  const controller = new AbortController();
  const result = await uninstallWithRevokeReplies(busyRevoke, [committedRevoke], 0, clock => {
    const wait = clock.wait.bind(clock);
    context.mock.method(clock, "wait", (milliseconds: number, signal: AbortSignal) => {
      const removeListener = signal.removeEventListener.bind(signal);
      // Interrupt as the socket finishes handling the verified reply.
      context.mock.method(signal, "removeEventListener", (...args: Parameters<AbortSignal["removeEventListener"]>) => {
        removeListener(...args);
        controller.abort();
      });
      return wait(milliseconds, signal);
    });
    return { signal: controller.signal };
  });
  assert.ok(controller.signal.aborted);
  assert.equal(result.calls, 2);
  assert.equal(result.exit, 0);
  assert.ok(result.output.includes("Registry revoked: member-node"));
});

void test("member uninstall reports lock-busy when the retry window ends", async (context) => {
  const timeZone = process.env.TZ;
  process.env.TZ = "America/Los_Angeles";
  context.after(() => { if (timeZone === undefined) delete process.env.TZ; else process.env.TZ = timeZone; });
  const lastBusy = { ...busyRevoke, holder: { pid: 4217, command: "cairn admit", acquiredAt: "2026-11-20T18:35:05.000Z" } };
  const result = await uninstallWithRevokeReplies(busyRevoke, [lastBusy], 238_500);
  assert.equal(result.calls, 2);
  assert.equal(result.elapsed - FIRST_REVOKE_ELAPSED, 240_000);
  assert.equal(result.exit, 1);
  const refusal = result.output.indexOf("Registry refused: member-node");
  assert.deepEqual(result.output.slice(refusal, refusal + 3), [
    "Registry refused: member-node", "Host refusal: lock-busy (PID 4217, cairn admit, since Nov 20, 2026, 10:35:05 AM PST)", "On the host: cairn revoke member-node",
  ]);
});

void test("member uninstall does not retry another host refusal", async () => {
  const refusal = { kind: "refused", reason: "gateway-role" } satisfies RevokeResult;
  const result = await uninstallWithRevokeReplies(refusal, [committedRevoke]);
  assert.equal(result.calls, 1);
  assert.equal(result.exit, 1);
  assert.ok(result.output.includes("Host refusal: gateway-role"));
  const retry = await uninstallWithRevokeReplies(busyRevoke, [
    { kind: "unconfirmed" }, { kind: "refused", reason: "validation" }, committedRevoke,
  ]);
  assert.equal(retry.calls, 3);
  assert.equal(retry.exit, 1);
  assert.ok(retry.output.includes("Host refusal: validation"));
});

async function plantPersonal({ paths }: Fixture) {
  const cache = join(paths.home, ".cache", "cairn"), fleet = join(paths.cairnState, "fleet-revocation.json");
  const kept = [join(cache, "reviews.db"), join(cache, "reviews.db-wal"), `${fleet}.operator-asks`, `${fleet}.operator-rulings`, `${fleet}.tracked-work`];
  const images = `${fleet}.sent-images`, rebuilt = join(cache, "aidb-vec.db");
  for (const path of [...kept, rebuilt, join(images, "one.png")]) await put(path, "planted\n");
  return { kept, images, rebuilt, history: kept[0]!, folder: paths.cairnState };
}

void test("CAI-7539: the preview ends with what stays and what is deleted for good, the second right before the question", async () => sandbox(async (fixture) => {
  const planted = await plantPersonal(fixture);
  let asked: string[] = [];
  const ask = () => { asked = [...fixture.output]; return Promise.resolve(false); };
  assert.equal(await runUninstallCommand([], { ...uninstallContext(fixture), ask }), 1);
  const lists = asked.slice(asked.indexOf("Kept:"));
  assert.deepEqual(lists.filter((line) => !line.startsWith("  To delete them for good: ")), ["Kept:", `  Review history: ${planted.history}`,
    `  Asks, rulings, tracked work: ${planted.folder}`, "Deleted for good:", `  Chat and answer images: ${planted.images}`], asked.join("\n"));
  assert.ok(lists.some((line) => line.startsWith("  To delete them for good: ") && line.includes(planted.history)));
  assert.ok(!asked.includes(`Would remove ${planted.history}.`) && !asked.some((line) => line.startsWith(`Kept ${planted.history}`)));
}));

void test("CAI-7539: --yes names both lists before the first removal and leaves what a person entered", async () => sandbox(async (fixture) => {
  const planted = await plantPersonal(fixture);
  assert.equal(await uninstall(fixture), 0, fixture.output.join("\n"));
  const named = fixture.output.indexOf("Deleted for good:");
  assert.ok(named >= 0 && named < fixture.output.findIndex((line) => line.startsWith("Removed ")), fixture.output.join("\n"));
  for (const path of planted.kept) assert.equal(await readFile(path, "utf8"), "planted\n", path);
  for (const path of [planted.rebuilt, planted.images]) await assert.rejects(lstat(path), { code: "ENOENT" }, path);
}));

void test("CAI-7539: a machine with none of these files gets neither list", async () => sandbox(async (fixture) => {
  assert.equal(await uninstall(fixture), 0, fixture.output.join("\n"));
  assert.ok(!fixture.output.includes("Kept:") && !fixture.output.includes("Deleted for good:"), fixture.output.join("\n"));
}));

void test("CAI-7539: an images folder that cannot be read is named as such", async () => sandbox(async (fixture) => {
  const images = join(fixture.paths.cairnState, "fleet-revocation.json.sent-images");
  await put(images, "not a folder\n");
  assert.equal(await runUninstallCommand([], uninstallContext(fixture)), 1);
  assert.ok(fixture.output.some((line) => line.startsWith(`Could not check chat and answer images at ${images}: `)), fixture.output.join("\n"));
  assert.ok(!fixture.output.includes("Kept:") && !fixture.output.includes("Deleted for good:"), fixture.output.join("\n"));
}));

async function configure({ paths }: Fixture, history: string, fleetState?: string) {
  const config = JSON.parse(await readFile(paths.configPath, "utf8")) as { sidecar?: { fleet?: { statePath?: string } }; reviewHistory?: unknown };
  config.reviewHistory = { dataHostNodeId: request.nodeId, databasePath: history };
  if (fleetState !== undefined) config.sidecar!.fleet!.statePath = fleetState;
  await writeFile(paths.configPath, JSON.stringify(config));
}

async function intact(paths: readonly string[], output: readonly string[]) {
  for (const path of paths) assert.equal(await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => error.code), "planted\n", `${path}\n${output.join("\n")}`);
}

const fleetStores = (fleet: string) => [`${fleet}.operator-asks`, `${fleet}.operator-rulings`, `${fleet}.tracked-work`, `${fleet}.operator-ask-output`, `${fleet}.director-inbox.sqlite`, `${fleet}.agent-messages.sqlite`];

void test("CAI-7539: without an install record, a history the config puts in the cache folder stays", async () => sandbox(async (fixture) => {
  const cache = join(fixture.paths.home, ".cache", "cairn"), history = join(cache, "mine", "history.db"), rebuilt = join(cache, "aidb-vec.db");
  await configure(fixture, history);
  for (const path of [history, rebuilt]) await put(path, "planted\n");
  await rm(fixture.paths.recordPath);
  fixture.launchctl.loaded.clear();
  await rm(fixture.agents, { recursive: true });
  assert.equal(await uninstall(fixture), 0, fixture.output.join("\n"));
  await assert.rejects(lstat(rebuilt), { code: "ENOENT" });
  await intact([history], fixture.output);
}));

void test("CAI-7539: the run after a stopped one keeps what the removed config named, and a run with nothing left still lists it", async () => sandbox(async (fixture) => {
  const { paths, output } = fixture;
  const cache = join(paths.home, ".cache", "cairn"), history = join(cache, "history.db"), fleet = join(paths.cairnState, "connector", "fleet.json");
  const kept = [history, ...fleetStores(fleet)], rebuilt = join(cache, "aidb-vec.db");
  await configure(fixture, history, fleet);
  for (const path of [...kept, rebuilt]) await put(path, "planted\n");
  const print = (line: string) => { output.push(line); if (line === `Removed ${paths.recordPath}.`) throw new Error("stopped here"); };
  assert.equal(await uninstall(fixture, { print }), 1, output.join("\n"));
  for (const path of [paths.configPath, paths.recordPath]) await assert.rejects(lstat(path), { code: "ENOENT" }, path);
  assert.ok((await lstat(rebuilt)).isFile(), "the first run stopped before the cache folder");
  const note = join(cache, "kept-by-uninstall.json");
  await assert.doesNotReject(lstat(note), "the places are written down before the config goes");
  assert.equal(await uninstall(fixture), 0, output.join("\n"));
  await assert.rejects(lstat(rebuilt), { code: "ENOENT" });
  await intact(kept, output);
  output.length = 0;
  assert.equal(await uninstall(fixture), 0, output.join("\n"));
  assert.ok(output.includes("Kept:") && output.includes(`  Review history: ${history}`), output.join("\n"));
  await intact(kept, output);
  for (const path of kept) await rm(path);
  assert.equal(await uninstall(fixture), 0, output.join("\n"));
  await assert.rejects(lstat(note), { code: "ENOENT" }, "the note goes once the data is gone");
}));

void test("CAI-7539: uninstall changes nothing when it cannot write or read the file that names custom places", async () => sandbox(async (fixture) => {
  const { paths, output } = fixture;
  const cache = join(paths.home, ".cache", "cairn"), history = join(cache, "history.db"), rebuilt = join(cache, "aidb-vec.db"), note = join(cache, "kept-by-uninstall.json");
  await configure(fixture, history);
  for (const path of [history, rebuilt]) await put(path, "planted\n");
  const unchanged = async (reason: string) => {
    output.length = 0;
    const loaded = [...fixture.launchctl.loaded];
    assert.equal(await uninstall(fixture), 1, output.join("\n"));
    assert.ok(output.some((line) => line.startsWith(`Cairn uninstall incomplete: ${reason} ${note}, which `)), output.join("\n"));
    assert.ok(!output.some((line) => line.startsWith("Removed ")), output.join("\n"));
    assert.deepEqual([...fixture.launchctl.loaded], loaded);
    for (const path of [paths.configPath, paths.recordPath]) assert.ok((await lstat(path)).isFile(), path);
    await intact([history, rebuilt], output);
  };
  await put(note, "{ cut off");
  await unchanged("cannot read");
  await rm(note);
  if (process.platform === "win32") return; // A folder's mode stops no write there.
  await chmod(cache, 0o500);
  try { await unchanged("cannot write"); } finally { await chmod(cache, 0o700); }
}));

void test("CAI-7539: a file of custom places that names a folder, a path outside or one that is gone makes uninstall neither keep nor delete anything else", async () => sandbox(async (fixture) => {
  const cache = join(fixture.paths.home, ".cache", "cairn"), rebuilt = join(cache, "aidb-vec.db"), log = join(fixture.paths.cairnState, "logs", "old.log");
  const outside = join(fixture.root, "elsewhere", "history.db"), neighbour = join(dirname(outside), "notes.txt"), note = join(cache, "kept-by-uninstall.json");
  for (const path of [rebuilt, log, outside, neighbour]) await put(path, "planted\n");
  const places = [cache, fixture.paths.cairnState, outside, join(cache, "gone.db"), "relative.db"];
  await put(note, JSON.stringify({ histories: places, fleetStates: [...places, join(fixture.root, "gone", "fleet.json")] }));
  assert.equal(await uninstall(fixture), 0, fixture.output.join("\n"));
  await intact([outside, neighbour], fixture.output);
  for (const path of [cache, log, fixture.paths.configPath]) await assert.rejects(lstat(path), { code: "ENOENT" }, `${path}\n${fixture.output.join("\n")}`);
}));

void test("CAI-7539: with CAIRN_REVIEW_DB set, its history and the usual one both stay and are both named", async () => sandbox(async (fixture) => {
  const cache = join(fixture.paths.home, ".cache", "cairn"), usual = join(cache, "reviews.db"), named = join(cache, "by-variable.db");
  for (const path of [usual, named]) await put(path, "planted\n");
  assert.equal(await uninstall(fixture, { environment: { ...fixture.context.environment, CAIRN_REVIEW_DB: named } }), 0, fixture.output.join("\n"));
  await intact([usual, named], fixture.output);
  for (const path of [usual, named]) assert.ok(fixture.output.includes(`  Review history: ${path}`), path);
}));

void test("CAI-7539: asks, rulings and tracked work stay when the config puts them in the cache folder, and only the images beside them go", async () => sandbox(async (fixture) => {
  const cache = join(fixture.paths.home, ".cache", "cairn"), fleet = join(cache, "fleet.json"), image = `${fleet}.sent-images/one.png`;
  await configure(fixture, join(cache, "reviews.db"), fleet);
  for (const path of [...fleetStores(fleet), image]) await put(path, "planted\n");
  assert.equal(await uninstall(fixture), 0, fixture.output.join("\n"));
  await intact(fleetStores(fleet), fixture.output);
  await assert.rejects(lstat(image), { code: "ENOENT" });
  assert.ok(fixture.output.includes(`  Asks, rulings, tracked work, other agent records: ${cache}`), fixture.output.join("\n"));
  assert.ok(fixture.output.includes(`  Chat and answer images: ${dirname(image)}`), fixture.output.join("\n"));
}));

void test("CAI-7539: behind a linked cache folder the history stays reachable, and is named without a command that reaches it", async () => sandbox(async (fixture) => {
  const cache = join(fixture.paths.home, ".cache", "cairn"), elsewhere = join(fixture.root, "elsewhere", "cache");
  await put(join(elsewhere, "reviews.db"), "planted\n");
  await rm(cache, { recursive: true, force: true });
  await mkdir(dirname(cache), { recursive: true });
  await linkDirectory(elsewhere, cache);
  assert.equal(await uninstall(fixture), 0, fixture.output.join("\n"));
  await intact([join(cache, "reviews.db")], fixture.output);
  assert.ok(fixture.output.includes(`  Review history, behind a link: ${join(cache, "reviews.db")}`), fixture.output.join("\n"));
  assert.ok(!fixture.output.some((line) => line.includes("To delete them for good")), fixture.output.join("\n"));
}));

/** One place in the cache folder, all but the usual history named only by the config; behind a link it lies in `theirs`, beside a file of the person's own. */
const PLACES = ["usual history", "history", "fleet store", "images"] as const, WAYS = ["direct", "linked", "unreadable", "gone", "loop"] as const;
async function plantPlace(fixture: Fixture, kind: typeof PLACES[number], way: typeof WAYS[number]) {
  const cache = join(fixture.paths.home, ".cache", "cairn"), theirs = join(fixture.root, "theirs", "data"), fleet = join(cache, "fleet.json");
  const usual = join(cache, "reviews.db"), history = kind === "history" ? join(cache, "mine.db") : usual;
  await configure(fixture, history, fleet);
  const place = { "usual history": usual, history, "fleet store": `${fleet}.operator-asks`, images: `${fleet}.sent-images` }[kind];
  const own = join(theirs, "own.txt"), target = kind === "images" ? theirs : join(theirs, "store.db"), inside = (folder: string) => kind === "images" ? join(folder, "one.png") : folder;
  await put(own, "planted\n");
  // A login makes the walk compare files by identity, which follows links.
  await put(join(fixture.paths.home, ".claude", "settings.json"), "{}");
  await put(inside(way === "direct" ? place : target), "planted\n");
  await mkdir(cache, { recursive: true });
  const leadsTo = way === "loop" ? place : target;
  if (way !== "direct") await (kind === "images" ? linkDirectory(leadsTo, place) : symlink(leadsTo, place));
  if (way === "gone") await rm(inside(target));
  if (way === "gone" && kind === "images") await rename(theirs, `${theirs}-away`);
  return { cache, theirs, place, own: way === "gone" && kind === "images" ? join(`${theirs}-away`, "own.txt") : own, data: inside(place) };
}

void test("CAI-7539: history, fleet store and images stay with the links that lead to them, on the first and the second run", async () => {
  for (const kind of PLACES) for (const way of WAYS) {
    // Windows: a file link needs a right, a folder's mode stops no read, and a junction can't lead to itself.
    if (process.platform === "win32" && (way === "unreadable" || way === "loop" || way !== "direct" && kind !== "images" && fileSymlinkSkip !== false)) continue;
    await sandbox(async (fixture) => {
      const { cache, theirs, place, own, data } = await plantPlace(fixture, kind, way);
      const rebuilt = join(cache, "aidb-vec.db"), goes = kind === "images" && way === "direct";
      for (const run of ["first", "second"]) {
        await put(rebuilt, "planted\n");
        fixture.output.length = 0;
        if (way === "unreadable") await chmod(theirs, 0o000);
        try { assert.equal(await uninstall(fixture), 0, `${kind} ${way} ${run}\n${fixture.output.join("\n")}`); }
        finally { if (way === "unreadable") await chmod(theirs, 0o700); }
        const said = `${kind} ${way} ${run}\n${fixture.output.join("\n")}`;
        await assert.rejects(lstat(rebuilt), { code: "ENOENT" }, said);
        if (goes) await assert.rejects(lstat(place), { code: "ENOENT" }, said);
        else if (way !== "gone" && way !== "loop") await intact([data], fixture.output);
        await intact([own], fixture.output);
        if (way !== "direct") assert.ok((await lstat(place)).isSymbolicLink(), said);
        assert.equal(fixture.output.some((line) => line.includes(", behind a link: ")), way === "linked", said);
        assert.equal(fixture.output.some((line) => line.startsWith("Could not check ") && line.includes(place)), way === "unreadable", said);
        const commands = fixture.output.filter((line) => line.startsWith("  To delete ")).join("\n");
        assert.equal(commands.includes(place), way === "direct" && !goes, said);
        assert.ok(!commands.includes(theirs), said);
      }
    });
  }
});

void test("CAI-7539: what a host restore kept beside a store stays and is named with its files, and the pictures it kept are named as deleted", async () => sandbox(async (fixture) => {
  const cache = join(fixture.paths.home, ".cache", "cairn"), usual = join(fixture.paths.cairnState, "fleet-revocation.json"), custom = join(cache, "fleet.json");
  await configure(fixture, join(cache, "reviews.db"), custom);
  const kept = [`${usual}.operator-asks.changed-1`, `${usual}.operator-asks.changed-1-wal`, `${custom}.operator-rulings.changed-2`, `${custom}.tracked-work.original`, join(cache, "reviews.db.changed-1")];
  const pictures = [usual, custom].map((fleet) => `${fleet}.operator-asks.changed-1.sent-images`);
  for (const path of [...kept, ...pictures.map((folder) => join(folder, "one.png"))]) await put(path, "planted\n");
  for (const run of ["first", "second"]) {
    fixture.output.length = 0;
    assert.equal(await uninstall(fixture), 0, fixture.output.join("\n"));
    await intact(kept, fixture.output);
    const command = fixture.output.find((line) => line.startsWith("  To delete them for good: ")) ?? "";
    for (const path of kept) assert.ok(command.includes(`'${path}'`) && !fixture.output.some((line) => line.startsWith(`Kept ${path}`)), `${run} ${path}\n${fixture.output.join("\n")}`);
    for (const folder of pictures) {
      await assert.rejects(lstat(folder), { code: "ENOENT" }, folder);
      assert.equal(fixture.output.indexOf(`  Chat and answer images: ${folder}`) > fixture.output.indexOf("Deleted for good:"), run === "first", fixture.output.join("\n"));
    }
  }
}));

void test("CAI-7539: uninstall changes nothing when a path to a person's data is not a full one", async () => {
  for (const name of ["reviewHistory.databasePath", "sidecar.fleet.statePath", "CAIRN_REVIEW_DB"]) await sandbox(async (fixture) => {
    const { paths, output, launchctl } = fixture, rebuilt = join(paths.home, ".cache", "cairn", "aidb-vec.db"), relative = ".cache/cairn/mine.db";
    await put(rebuilt, "planted\n");
    if (name === "reviewHistory.databasePath") await configure(fixture, relative);
    if (name === "sidecar.fleet.statePath") await configure(fixture, rebuilt, relative);
    const loaded = [...launchctl.loaded];
    const environment = name === "CAIRN_REVIEW_DB" ? { ...fixture.context.environment, CAIRN_REVIEW_DB: relative } : fixture.context.environment;
    assert.equal(await uninstall(fixture, { environment }), 1, output.join("\n"));
    assert.ok(output.some((line) => line.startsWith(`Cairn uninstall incomplete: ${name} is not a full path: "${relative}".`)), output.join("\n"));
    assert.ok(!output.some((line) => line.startsWith("Removed ")), output.join("\n"));
    assert.deepEqual([...launchctl.loaded], loaded);
    for (const path of [paths.configPath, paths.recordPath]) assert.ok((await lstat(path)).isFile(), path);
    await intact([rebuilt], output);
  });
});

await finishTests();
