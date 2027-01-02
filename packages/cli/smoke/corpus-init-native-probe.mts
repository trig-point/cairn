#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";
import { createBootstrapTemplate } from "@cairn/corpus-core";
import { resolveCorpusWriteLockPath, resolveInboxPath } from "@cairn/corpus-core/backup-inputs";
import { configSchema } from "@cairn/contract/config";
import { preflightCorpusHome } from "@cairn/contract/corpus-home-policy";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { advertiseCorpus, corpusGitRunner, createCorpusCommit, gitOutput, pushCorpusCreateOnly, verifyGitTemplate } from "../src/corpus-git.ts";
import { exclusiveCorpusMove, writeTemplate } from "../src/corpus-files.ts";

type Receipt = { name: string; status: "PASS" | "FAIL" | "UNQUALIFIED"; detail: string };
type ChildResult = { code: number | null; stdout: string; stderr: string };
const { values } = parseArgs({ options: {
  "cross-device-parent": { type: "string" },
  "prove-red": { type: "boolean", default: false },
}, strict: true });
const repository = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const receipts: Receipt[] = [];
const scratch = await realpath(await mkdtemp(join(tmpdir(), "cairn N9 café ")));
const ownedScratch = [scratch];
const baseEnvironment: NodeJS.ProcessEnv = {};
for (const name of ["PATH", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "LANG"]) {
  if (process.env[name] !== undefined) baseEnvironment[name] = process.env[name];
}
Object.assign(baseEnvironment, { TEMP: scratch, TMP: scratch, TMPDIR: scratch, TURBO_CONCURRENCY: "2" });
const hangCeiling = 60_000;

function report(name: string, status: Receipt["status"], detail: string): void {
  receipts.push({ name, status, detail });
  console.log(`${status} ${name} ${detail}`);
}

async function check(name: string, action: () => Promise<void> | void): Promise<void> {
  try { await action(); }
  catch (error) { report(name, "FAIL", error instanceof Error ? error.message : String(error)); }
}

async function runChild(program: string, argumentsList: string[], environment: NodeJS.ProcessEnv, input = ""): Promise<ChildResult> {
  return new Promise((resolveResult, reject) => {
    const child = spawn(program, argumentsList, { cwd: repository, env: { ...environment }, stdio: "pipe", shell: false, windowsHide: true });
    let stdout = "";
    let stderr = "";
    const ceiling = setTimeout(() => { child.kill(); reject(new Error("CHILD_HANG_CEILING")); }, hangCeiling);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", (error) => { clearTimeout(ceiling); reject(error); });
    child.on("close", (code) => { clearTimeout(ceiling); resolveResult({ code, stdout, stderr }); });
    child.stdin.on("error", (error: NodeJS.ErrnoException) => { if (error.code !== "EPIPE") reject(error); });
    child.stdin.end(input);
  });
}

async function snapshot(directory: string): Promise<string> {
  const entries: unknown[] = [];
  for (const name of (await readdir(directory)).sort()) {
    const path = join(directory, name);
    const metadata = await lstat(path, { bigint: true });
    entries.push([name, metadata.dev.toString(), metadata.ino.toString(), metadata.mode.toString(),
      metadata.isDirectory() ? await snapshot(path) : createHash("sha256").update(await readFile(path)).digest("hex")]);
  }
  return JSON.stringify(entries);
}

async function localGit(): Promise<void> {
  const gitHome = join(scratch, "Git home café");
  await mkdir(gitHome);
  const environment = { ...baseEnvironment, HOME: gitHome, USERPROFILE: gitHome };
  const run = corpusGitRunner(environment);
  const empty = join(scratch, "empty Git template");
  const peer = join(scratch, "bare peer café.git");
  const bootstrap = join(scratch, "bootstrap checkout café");
  const competitor = join(scratch, "competing checkout café");
  await mkdir(empty);
  await mkdir(bootstrap);
  await mkdir(competitor);
  await gitOutput(run, ["-c", `init.templateDir=${empty}`, "init", "--bare", "--initial-branch=main", peer]);
  const template = createBootstrapTemplate();
  await writeTemplate(bootstrap, template);
  await writeTemplate(competitor, template);
  const initial = await createCorpusCommit(run, bootstrap, peer, empty, template);
  const competingBase = await createCorpusCommit(run, competitor, peer, empty, template);
  await gitOutput(run, ["-c", `core.hooksPath=${empty}`, "-c", "commit.gpgSign=false", "-C", competitor,
    "commit", "--allow-empty", "-m", "Competing main for native qualification"]);
  const competing = (await gitOutput(run, ["-C", competitor, "rev-parse", "HEAD"])).toString("utf8").trim();
  assert.notEqual(competing, initial.commit);
  assert.equal(await verifyGitTemplate(run, bootstrap, initial.commit, template), initial.tree);
  assert.equal(await verifyGitTemplate(run, competitor, competing, template), competingBase.tree);
  const independentNames = ["_global/personal/.gitkeep", "_inbox/.gitkeep", "_topics/.gitkeep", "aidb-conventions.md"];
  const actualNames = (await gitOutput(run, ["-C", bootstrap, "ls-tree", "-rz", "--name-only", initial.commit]))
    .toString("utf8").split("\0").filter(Boolean).sort();
  assert.deepEqual(actualNames, independentNames);
  const finalRoot = join(scratch, "untouched final root");
  const config = join(scratch, "untouched config.json");
  await writeFile(config, "{}\n");
  const configBefore = await readFile(config);
  assert.deepEqual(await advertiseCorpus(run, peer), []);
  await pushCorpusCreateOnly(run, competitor, competing);
  await assert.rejects(pushCorpusCreateOnly(run, bootstrap, initial.commit), /CORPUS_GIT_FAILED: create-only-push/u);
  const readback = (await gitOutput(run, ["-C", peer, "rev-parse", "refs/heads/main"])).toString("utf8").trim();
  assert.equal(readback, competing);
  assert.deepEqual(await readFile(config), configBefore);
  await assert.rejects(lstat(finalRoot), { code: "ENOENT" });
  report("local-main-race", "PASS", `competing=${competing} retained; create-only push refused; final/config unchanged; tree=${initial.tree}`);
  await gitOutput(run, ["-C", bootstrap, "push", "--force", "origin", `${initial.commit}:refs/heads/main`]);
  assert.equal((await gitOutput(run, ["-C", peer, "rev-parse", "refs/heads/main"])).toString("utf8").trim(), initial.commit);
  report("local-main-race-red-control", "PASS", "ordinary force push overwrote competing main on owned bare peer");
  report("native-git-template", "PASS", `native Git argv preserved spaces/Unicode; exact four paths; production verified modes/content; commit=${initial.commit}`);
}

async function moveControls(): Promise<void> {
  const source = join(scratch, "move source café");
  const destination = join(scratch, "move final café");
  await mkdir(source);
  await writeFile(join(source, "sentinel"), "source\n");
  const sourceIdentity = await lstat(source, { bigint: true });
  if (process.platform === "darwin") {
    await exclusiveCorpusMove(source, destination);
    const moved = await lstat(destination, { bigint: true });
    assert.equal(moved.dev, sourceIdentity.dev);
    assert.equal(moved.ino, sourceIdentity.ino);
    assert.equal(await realpath(destination), destination);
    assert.equal(await readFile(join(destination, "sentinel"), "utf8"), "source\n");
    await assert.rejects(lstat(source), { code: "ENOENT" });
    report("exclusive-move", "PASS", `production move retained device=${moved.dev} inode=${moved.ino}; source absent`);
  } else {
    const before = await snapshot(source);
    await assert.rejects(exclusiveCorpusMove(source, destination), /CORPUS_MOVE_PLATFORM_UNQUALIFIED/u);
    assert.equal(await snapshot(source), before);
    await assert.rejects(lstat(destination), { code: "ENOENT" });
    report("exclusive-move", "UNQUALIFIED", "CORPUS_MOVE_PLATFORM_UNQUALIFIED; source unchanged; destination absent");
  }
  for (const kind of ["empty", "nonempty", "file"] as const) {
    const retainedSource = join(scratch, `retained source ${kind}`);
    const retainedDestination = join(scratch, `existing destination ${kind}`);
    await mkdir(retainedSource);
    await writeFile(join(retainedSource, "sentinel"), "retained\n");
    if (kind === "file") await writeFile(retainedDestination, "existing\n");
    else {
      await mkdir(retainedDestination);
      if (kind === "nonempty") await writeFile(join(retainedDestination, "sentinel"), "existing\n");
    }
    const before = await lstat(retainedDestination, { bigint: true });
    const sourceBefore = await snapshot(retainedSource);
    const destinationBefore = kind === "file" ? await readFile(retainedDestination, "utf8") : await snapshot(retainedDestination);
    await assert.rejects(exclusiveCorpusMove(retainedSource, retainedDestination), /CORPUS_PATH_EXISTS/u);
    assert.equal((await lstat(retainedDestination, { bigint: true })).ino, before.ino);
    assert.equal(await snapshot(retainedSource), sourceBefore);
    if (kind === "file") assert.equal(await readFile(retainedDestination, "utf8"), destinationBefore);
    else assert.equal(await snapshot(retainedDestination), destinationBefore);
    report(`no-replacement-${kind}`, "PASS", "CORPUS_PATH_EXISTS; source and destination retained");
  }
  const symlinkSource = join(scratch, "symlink control source");
  const symlinkTarget = join(scratch, "symlink control target");
  const symlinkDestination = join(scratch, "symlink destination");
  await mkdir(symlinkSource);
  await mkdir(symlinkTarget);
  await writeFile(join(symlinkTarget, "sentinel"), "retained\n");
  await symlink(symlinkTarget, symlinkDestination, process.platform === "win32" ? "junction" : "dir");
  const linkBefore = await lstat(symlinkDestination, { bigint: true });
  const targetBefore = await snapshot(symlinkTarget);
  await assert.rejects(exclusiveCorpusMove(symlinkSource, symlinkDestination), /CORPUS_PATH_EXISTS/u);
  assert.equal((await lstat(symlinkDestination, { bigint: true })).ino, linkBefore.ino);
  assert.equal(await snapshot(symlinkTarget), targetBefore);
  assert.equal(await snapshot(symlinkSource), "[]");
  report("no-replacement-symlink", "PASS", "CORPUS_PATH_EXISTS; source, link identity and target retained");
  if (process.platform === "darwin") {
    const racingSource = join(scratch, "racing source café");
    const racingDestination = join(scratch, "racing destination café");
    await mkdir(racingSource);
    await writeFile(join(racingSource, "sentinel"), "source retained\n");
    const sourceBefore = await snapshot(racingSource);
    let competitorIdentity: Awaited<ReturnType<typeof lstat<"bigint">>> | undefined;
    const nativeMove = promisify(execFile);
    const racingMove = async (program: string, argumentsList: readonly string[]) => {
      const competitor = await runChild(process.execPath, ["-e", "require('node:fs').mkdirSync(process.argv[1]);", racingDestination], baseEnvironment);
      assert.equal(competitor.code, 0, competitor.stderr);
      competitorIdentity = await lstat(racingDestination, { bigint: true });
      return nativeMove(program, argumentsList);
    };
    await assert.rejects(exclusiveCorpusMove(racingSource, racingDestination, process.platform, racingMove as typeof nativeMove), /CORPUS_MOVE_REFUSED/u);
    assert.ok(competitorIdentity);
    assert.equal((await lstat(racingDestination, { bigint: true })).ino, competitorIdentity.ino);
    assert.equal(await snapshot(racingDestination), "[]");
    assert.equal(await snapshot(racingSource), sourceBefore);
    report("exclusive-move-racing-destination", "PASS", "independent child created destination after absence check; native kernel refused replacement; both identities retained");
  } else report("exclusive-move-racing-destination", "UNQUALIFIED", "production primitive unavailable on this native platform");
  await crossDeviceControl();
}

async function crossDeviceControl(): Promise<void> {
  if (values["cross-device-parent"] === undefined && process.platform !== "darwin") {
    report("cross-device-move", "UNQUALIFIED", "supply --cross-device-parent on an independently mounted scratch volume");
    return;
  }
  let foreignParent: string;
  let foreignDestination: string;
  if (values["cross-device-parent"] === undefined) {
    foreignParent = "/dev";
    foreignDestination = join(foreignParent, `${basename(scratch)} cross device absent`);
  } else {
    foreignParent = await realpath(await mkdtemp(join(resolve(values["cross-device-parent"]), "cairn N9 cross device ")));
    ownedScratch.push(foreignParent);
    console.log(`N9_SCRATCH ${foreignParent}`);
    foreignDestination = join(foreignParent, "absent destination");
  }
  const retainedSource = join(scratch, "cross device source");
  await mkdir(retainedSource);
  await writeFile(join(retainedSource, "sentinel"), "retained\n");
  const sourceIdentityBefore = await lstat(retainedSource, { bigint: true });
  assert.notEqual(sourceIdentityBefore.dev, (await lstat(foreignParent, { bigint: true })).dev, "cross-device fixture is on the same device");
  const before = await snapshot(retainedSource);
  await assert.rejects(lstat(foreignDestination), { code: "ENOENT" });
  await assert.rejects(exclusiveCorpusMove(retainedSource, foreignDestination), /CORPUS_MOVE_CROSS_DEVICE_OR_UNSAFE/u);
  assert.equal(await snapshot(retainedSource), before);
  assert.equal((await lstat(retainedSource, { bigint: true })).dev, sourceIdentityBefore.dev);
  assert.equal((await lstat(retainedSource, { bigint: true })).ino, sourceIdentityBefore.ino);
  await assert.rejects(lstat(foreignDestination), { code: "ENOENT" });
  report("cross-device-move", "PASS", "CORPUS_MOVE_CROSS_DEVICE_OR_UNSAFE precondition; source device/inode/tree retained; destination absent; native EXDEV syscall not observed");
}

async function nativeArgv(): Promise<void> {
  const argumentsList = ["path with spaces", "café 日本語", "embedded'quote", 'embedded"quote', "backslash\\tail"];
  const child = await runChild(process.execPath, ["-e", "process.stdout.write(JSON.stringify(process.argv.slice(1)))", "--", ...argumentsList], baseEnvironment);
  assert.equal(child.code, 0);
  assert.deepEqual(JSON.parse(child.stdout), values["prove-red"] ? ["deliberately incorrect argv oracle"] : argumentsList);
  report("native-argv", "PASS", "shell=false preserves spaces, Unicode, quotes and backslashes");
}

function receipt() {
  const home = realpathSync(homedir());
  const metadata = statSync(home, { bigint: true });
  const paths = resolveHostInstallPaths(process.env, "native-n9");
  const configPresent = existsSync(paths.configPath);
  const config = configPresent ? configSchema.parse(JSON.parse(readFileSync(paths.configPath, "utf8"))) : undefined;
  return {
    HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, home, device: metadata.dev.toString(), inode: metadata.ino.toString(),
    root: paths.authoringRoot, inbox: resolveInboxPath(process.env), state: paths.cairnState, config: paths.configPath,
    lock: resolveCorpusWriteLockPath(process.env), configStatus: configPresent ? "present" : "missing",
    canonicalNodeId: config?.corpus?.canonicalNodeId ?? null,
  };
}

async function reportHomePreflight(): Promise<void> {
  try {
    await preflightCorpusHome(process.env);
    console.log(JSON.stringify(receipt()));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

function observeHomeAtExit(): void {
  process.on("exit", () => {
    try { console.error(`N9_HOME_RECEIPT ${JSON.stringify(receipt())}`); }
    catch (error) { console.error(`N9_HOME_RECEIPT_UNAVAILABLE ${error instanceof Error ? error.message : String(error)}`); }
  });
}

async function homeProcesses(): Promise<void> {
  if (process.platform !== "win32") {
    report("native-win32-home", "UNQUALIFIED", `actual platform=${process.platform}; injected win32 policy is not native proof`);
    return;
  }
  const home = join(scratch, "home café");
  const differentHome = join(scratch, "different home 日本語");
  await mkdir(home);
  await mkdir(differentHome);
  const helper = join(scratch, "independent home child.mjs");
  const observer = join(scratch, "entrypoint observer.mjs");
  const policyUrl = pathToFileURL(join(repository, "packages/contract/dist/corpus-home-policy.js")).href;
  const pathsUrl = pathToFileURL(join(repository, "packages/contract/dist/install-config.js")).href;
  const configUrl = pathToFileURL(join(repository, "packages/contract/dist/config.js")).href;
  const lockUrl = pathToFileURL(join(repository, "packages/corpus-core/dist/backup-inputs.js")).href;
  const receiptCode = [
    "import { homedir } from 'node:os';",
    "import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';",
    `import { resolveHostInstallPaths } from ${JSON.stringify(pathsUrl)};`,
    `import { configSchema } from ${JSON.stringify(configUrl)};`,
    `import { resolveCorpusWriteLockPath, resolveInboxPath } from ${JSON.stringify(lockUrl)};`,
    receipt.toString(),
  ].join("\n");
  await writeFile(helper, [receiptCode, `import { preflightCorpusHome } from ${JSON.stringify(policyUrl)};`,
    reportHomePreflight.toString(), `await ${reportHomePreflight.name}();`].join("\n"));
  await writeFile(observer, [receiptCode, observeHomeAtExit.toString(), `${observeHomeAtExit.name}();`].join("\n"));
  const entrypoints = [
    { name: "install", args: [join(repository, "packages/cli/dist/bin.js"), "install", "--role", "host", "--node-id", "native-n9"], refusal: "Windows host install refuses before writing" },
    { name: "corpus", args: [join(repository, "packages/cli/dist/bin.js"), "corpus", "init"], refusal: "ENOENT" },
    { name: "backup", args: [join(repository, "packages/cli/dist/bin.js"), "backup", "init", "--role", "canonical", "--repository", "invalid-local-only", "--ssh-key", join(home, "absent backup key")], refusal: "repository-not-github-ssh" },
    { name: "mcp", args: [join(repository, "packages/mcp/dist/server.mjs")], refusal: undefined },
  ];
  for (const parentKind of ["USERPROFILE-only", "HOME-only"]) {
    await check(`${parentKind}-siblings`, async () => {
      const parent = Object.freeze({ ...baseEnvironment, [parentKind === "HOME-only" ? "HOME" : "USERPROFILE"]: home,
        XDG_CONFIG_HOME: join(home, "xdg config"), XDG_STATE_HOME: join(home, "xdg state") });
      const unchangedParent = JSON.stringify(parent);
      const expected = await runChild(process.execPath, [helper], parent);
      assert.equal(expected.code, 0, expected.stderr);
      const homeReceipt = JSON.parse(expected.stdout) as Record<string, unknown>;
      assert.equal(homeReceipt.HOME, await realpath(home));
      assert.equal(homeReceipt.USERPROFILE, await realpath(home));
      assert.equal(homeReceipt.home, await realpath(home));
      const metadata = await lstat(home, { bigint: true });
      assert.equal(homeReceipt.device, metadata.dev.toString());
      assert.equal(homeReceipt.inode, metadata.ino.toString());
      console.log(`RECEIPT ${parentKind} ${JSON.stringify(homeReceipt)}`);
      report(`home-child-${parentKind}`, "PASS", "real preflight ran before os.homedir; equal filesystem identity; parent unchanged");
      for (const entrypoint of entrypoints) {
        await check(`${parentKind}-${entrypoint.name}-boundary`, async () => {
          const before = await snapshot(home);
          const result = await runChild(process.execPath, ["--import", pathToFileURL(observer).href, ...entrypoint.args], parent,
            entrypoint.name === "mcp" ? `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
              protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "native-n9", version: "1" },
            } })}\n` : "");
          console.log(`RECEIPT ${parentKind}-${entrypoint.name} ${JSON.stringify(result)}`);
          assert.equal(JSON.stringify(parent), unchangedParent);
          const match = result.stderr.split("\n").find((line) => line.startsWith("N9_HOME_RECEIPT "));
          assert.ok(match, "actual entrypoint did not emit home receipt");
          assert.deepEqual(JSON.parse(match.slice("N9_HOME_RECEIPT ".length)), homeReceipt);
          if (entrypoint.refusal !== undefined) {
            assert.notEqual(result.code, 0);
            assert.ok((result.stdout + result.stderr).includes(entrypoint.refusal), entrypoint.refusal);
            assert.equal(await snapshot(home), before, "refused entrypoint wrote into home");
            report(`${parentKind}-${entrypoint.name}-preflight`, "PASS", `independent sibling home/paths/lock agree; refusal=${entrypoint.refusal}; no writes`);
            report(`${parentKind}-${entrypoint.name}-completion`, "UNQUALIFIED", `refusal=${entrypoint.refusal}; no initialized canonical corpus or saved backup job observed`);
          } else {
            assert.equal(result.code, 0, result.stderr);
            const responses = result.stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as {
              id?: unknown; result?: { serverInfo?: { name?: unknown } };
            });
            assert.ok(responses.some((response) => response.id === 1 && response.result?.serverInfo?.name === "cairn-aidb"));
            report(`${parentKind}-mcp-preflight`, "PASS", "built MCP stdio initialized; independent sibling home/paths/lock agree");
            report(`${parentKind}-mcp-write`, "UNQUALIFIED", "no initialized canonical corpus; same-host inbox write cannot qualify");
          }
        });
      }
    });
  }
  const invalidCases = [
    { name: "mismatch", environment: { HOME: home, USERPROFILE: differentHome }, code: "HOME_USERPROFILE_MISMATCH" },
    { name: "missing", environment: {}, code: "HOME_UNAVAILABLE" },
    { name: "empty", environment: { HOME: "" }, code: "HOME_INVALID" },
    { name: "blank", environment: { USERPROFILE: " " }, code: "HOME_INVALID" },
    { name: "relative", environment: { HOME: "relative-home" }, code: "HOME_INVALID" },
    { name: "absent", environment: { HOME: join(scratch, "absent home") }, code: "HOME_INVALID" },
    { name: "lock-override", environment: { HOME: home, USERPROFILE: home, CAIRN_CORPUS_WRITE_LOCK_DB: join(home, "foreign lock.db") }, code: "CORPUS_WRITE_LOCK_OVERRIDE" },
  ];
  for (const invalid of invalidCases) {
    for (const entrypoint of entrypoints) {
      await check(`${invalid.name}-${entrypoint.name}`, async () => {
        const before = await snapshot(home);
        const otherBefore = await snapshot(differentHome);
        const result = await runChild(process.execPath, entrypoint.args, { ...baseEnvironment, ...invalid.environment });
        console.log(`RECEIPT ${invalid.name}-${entrypoint.name} ${JSON.stringify(result)}`);
        assert.notEqual(result.code, 0);
        assert.ok((result.stdout + result.stderr).includes(invalid.code), `expected ${invalid.code}`);
        assert.equal(await snapshot(home), before);
        assert.equal(await snapshot(differentHome), otherBefore);
        report(`${invalid.name}-${entrypoint.name}`, "PASS", `${invalid.code}; independent entrypoint refused before home writes`);
      });
    }
  }
  report("malformed-inaccessible-home", "UNQUALIFIED", "no native inaccessible-directory/embedded-NUL process fixture executed");
}

console.log(`N9_RUNTIME ${JSON.stringify({ platform: process.platform, node: process.version, scratch, repository })}`);
try {
  await check("node-pin", () => { assert.equal(process.version, "v22.23.4"); report("node-pin", "PASS", process.version); });
  await check("native-argv-check", nativeArgv);
  await check("local-git-check", localGit);
  await check("filesystem-check", moveControls);
  await check("home-entrypoints-check", homeProcesses);
  report("native-ssh-wrapper", "UNQUALIFIED", "local bare Git proves no SSH/key/privacy crossing; no admitted remote used by this offline probe");
} finally {
  for (const path of ownedScratch.reverse()) {
    try { await rm(path, { recursive: true }); await assert.rejects(lstat(path), { code: "ENOENT" }); console.log(`CLEANUP ${path} removed`); }
    catch (error) { report("scratch-cleanup", "FAIL", String(error)); }
  }
}
const incomplete = receipts.some((receipt) => receipt.status !== "PASS");
console.log(`${incomplete ? "UNQUALIFIED" : "PASS"} N9_QUALIFICATION ${JSON.stringify(receipts)}`);
process.exitCode = incomplete ? 1 : 0;
